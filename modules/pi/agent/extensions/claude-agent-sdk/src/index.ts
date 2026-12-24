import type * as cc from "@anthropic-ai/claude-agent-sdk";
import * as ai from "@earendil-works/pi-ai/compat";
import * as pi from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { models, queryOptions, temporaryConfig } from "./cc.ts";
import * as convert from "./convert.ts";
import * as record from "./record.ts";

const PROVIDER = "claude-agent-sdk";
const BASH_TIMEOUT_S = 120;
const INTERRUPT_TIMEOUT_MS = 2000;
const FORCE_CLOSE_AFTER_MS = 5000;
/** Worded so that pi retries the call. */
const STALLED = "Claude Code's stream was interrupted and sent again";

type StreamEvent = cc.SDKPartialAssistantMessage["event"];
type Tool = ai.Tool<{ type: "object" }>;
type Call = {
  systemPrompt: string;
  tools: Tool[];
  messages: convert.Message[];
  digests: string[];
};

interface Session {
  cwd: string;
  branch: () => pi.SessionEntry[];
  save: (type: string, data: record.Entries | record.Mark) => void;
}
const sessions = new Map<string, Session>();
const queries = new Map<string, Query>();

const anthropic = ai.anthropicMessagesApi();
const encoder = new TextEncoder();

/** Claude Code drops a tool whose schema is not a plain object and then
 *  answers calls to it itself. */
const servable = (tools: readonly ai.Tool[]) =>
  tools.filter((tool): tool is Tool => {
    const schema: { type?: unknown } = tool.parameters ?? {};
    const union = ["anyOf", "oneOf", "allOf"].some((key) => key in schema);
    return schema.type === "object" && !union;
  });

/** The SDK's own tool helper wants Zod, and the round trip through it flattens
 *  nested schemas. */
async function toolServer(
  tools: readonly Tool[],
): Promise<Record<string, cc.McpSdkServerConfigWithInstance>> {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { CallToolRequestSchema, ListToolsRequestSchema } =
    await import("@modelcontextprotocol/sdk/types.js");
  const instance = new McpServer(
    { name: "pi", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  instance.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map(({ name, description, parameters }) => ({
      name,
      description,
      inputSchema: parameters,
    })),
  }));
  // With a result, Claude Code would call the API again before it is stopped.
  const unanswered = new Promise<never>(() => {});
  instance.server.setRequestHandler(CallToolRequestSchema, () => unanswered);
  return { pi: { type: "sdk", name: "pi", instance } };
}

async function relay(
  from: ai.AssistantMessageEventStream,
  to: ai.AssistantMessageEventStream,
  onAnswer: (answer: ai.AssistantMessage) => void,
) {
  for await (const event of from) {
    if (event.type === "done") onAnswer(event.message);
    to.push(event);
  }
  to.end();
}

class Turn {
  ended = false;
  responseId?: string;
  stopReason?: string | null;
  onAnswer?: (answer: ai.AssistantMessage) => void;
  private body?: ReadableStreamDefaultController<Uint8Array>;

  constructor(
    out: ai.AssistantMessageEventStream,
    model: ai.Model<ai.Api>,
    { signal, onProviderStreamEvent }: ai.SimpleStreamOptions = {},
  ) {
    const body = new ReadableStream({ start: (c) => void (this.body = c) });
    const asResponse = async () => new Response(body);
    const client = { beta: { messages: { create: () => ({ asResponse }) } } };
    const options = { client, signal, onProviderStreamEvent };
    const context = ai.normalizeContext({ messages: [] });
    const answer = anthropic.stream(model, context, options);
    void relay(answer, out, (message) => this.onAnswer?.(message));
  }

  send(event: StreamEvent): void {
    if (this.ended) return;
    if (event.type === "message_start") this.responseId = event.message.id;
    if (event.type === "message_delta")
      this.stopReason = event.delta.stop_reason;
    const data = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    this.body?.enqueue(encoder.encode(data));
    if (event.type === "message_stop") this.end();
  }

  end(error?: string): void {
    if (this.ended) return;
    this.ended = true;
    if (error === undefined) this.body?.close();
    else this.body?.error(new Error(error));
  }
}

class Query {
  settled = Promise.resolve();

  private readonly turn: Turn;
  private readonly detached: boolean;
  private query?: cc.Query;
  private dead = false;
  private finished = false;
  private stderr = "";
  private lastRecorded?: { id: string; uuid: string };
  private responded = false;
  private inputGate = Promise.withResolvers<void>();

  constructor(turn: Turn, detached: boolean, signal?: AbortSignal) {
    this.turn = turn;
    this.detached = detached;
    const abort = () => this.fail("Operation aborted");
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  }

  /** stdin stays open after the prompt: Claude Code reaches the tool server through it. */
  private async *input(
    content: convert.Block[],
  ): AsyncGenerator<cc.SDKUserMessage> {
    const message = { role: "user" as const, content };
    yield { type: "user", message, parent_tool_use_id: null };
    await this.inputGate.promise;
  }

  private async consume(query: cc.Query) {
    this.query = query;
    const { turn } = this;
    for await (const message of query) {
      const subagent =
        "parent_tool_use_id" in message && message.parent_tool_use_id;
      if (this.dead || subagent) continue;
      if (message.type === "stream_event") {
        this.responded = true;
        const { event } = message;
        if (event.type === "message_start" && turn.responseId)
          this.fail(STALLED);
        turn.send(event);
        // Claude Code would go on: wait for the tools, or tell the model to
        // resume.
        if (turn.ended && turn.stopReason === "tool_use")
          this.fail("Stopped at the tool calls");
        if (turn.ended && turn.stopReason === "max_tokens")
          this.fail("Stopped at the output limit");
      } else if (message.type === "assistant") {
        // A message whose stream stalled can also arrive whole.
        this.responded = true;
        const { id, model } = message.message;
        this.lastRecorded = { id, uuid: message.uuid };
        if (model !== convert.SYNTHETIC_MODEL && id !== turn.responseId)
          this.fail(STALLED);
      } else if (message.type === "result") {
        const success = message.subtype === "success";
        const error = success ? message.result : message.errors?.join("\n");
        if (!success || message.is_error) {
          const reason = error || `Claude Code failed: ${message.subtype}`;
          if (!this.responded) throw new Error(reason);
          turn.end(reason);
        } else if (!turn.responseId) turn.end("Claude Code answered by itself");
        this.finished = true;
        this.inputGate.resolve();
      }
    }
    const stderr = this.stderr.trim().slice(-500);
    this.fail(`Claude Code exited before finishing${stderr && `: ${stderr}`}`);
  }

  fail(message: string) {
    if (this.dead || this.finished) return;
    this.dead = true;
    this.turn.end(message);
    void this.shutdown();
  }

  /** close() alone lets the turn go on and call the API again (Claude Code
   *  2.1.321). */
  private async shutdown() {
    const query = this.query;
    const interrupted = query?.interrupt().catch(() => {});
    await Promise.race([interrupted, sleep(INTERRUPT_TIMEOUT_MS)]);
    this.inputGate.resolve();
    if (query) setTimeout(() => query.close(), FORCE_CLOSE_AFTER_MS).unref();
  }

  async stop() {
    this.fail("Replaced by a newer request");
    this.inputGate.resolve();
    await this.settled;
  }

  async start(
    previous: Query | undefined,
    model: ai.Model<ai.Api>,
    call: Call,
    options: ai.SimpleStreamOptions | undefined,
  ) {
    await previous?.stop();
    const session = sessions.get(options?.sessionId ?? "");
    const recorded = session && record.find(session.branch(), call.digests);
    const run = (recorded?: record.Recorded) =>
      this.run(model, call, options, session, recorded);
    try {
      await run(recorded);
    } catch (error) {
      if (!recorded || this.responded || this.dead) throw error;
      await run();
    }
  }

  private async run(
    model: ai.Model<ai.Api>,
    call: Call,
    options: ai.SimpleStreamOptions | undefined,
    session: Session | undefined,
    recorded: record.Recorded | undefined,
  ) {
    const sdk = await import("@anthropic-ai/claude-agent-sdk");
    const cwd = session?.cwd ?? process.cwd();
    const id = recorded?.session ?? randomUUID();
    let save = this.detached ? undefined : session?.save;
    let at = recorded?.entries.length ?? 0;
    const trySave: Session["save"] = (type, data) => {
      try {
        save?.(type, data);
      } catch {
        save = undefined;
      }
    };
    this.turn.onAnswer = (answer) => {
      const { id: responseId, uuid } = this.lastRecorded ?? {};
      if (!uuid || responseId !== answer.responseId) return;
      const digest = record.extend(call.digests.at(-1) ?? "", answer);
      trySave(record.MARK, { session: id, uuid, digest });
    };
    const sessionStore: cc.SessionStore = {
      load: async ({ subpath }) => (!subpath && recorded?.entries) || null,
      append: async ({ subpath }, entries) => {
        if (subpath) return;
        trySave(record.ENTRIES, { session: id, at, entries });
        at += entries.length;
      },
    };
    let configDir: string | undefined;
    try {
      const { systemPrompt } = call;
      const stderr = (data: string) =>
        (this.stderr = (this.stderr + data).slice(-4000));
      const sdkOptions: cc.Options = {
        ...queryOptions(model, options, { systemPrompt, cwd, stderr }),
        ...(call.tools.length && {
          mcpServers: await toolServer(call.tools),
        }),
        ...(recorded
          ? { resume: id, resumeSessionAt: recorded.uuid, sessionStore }
          : save
            ? { sessionId: id, sessionStore }
            : { persistSession: false }),
        ...((recorded || save) && { sessionStoreFlush: "eager" }),
      };
      // The store only mirrors a local transcript. To resume, the SDK keeps that
      // in a directory of its own.
      if (!recorded && save) {
        sdkOptions.env = await temporaryConfig(sdkOptions.env);
        configDir = sdkOptions.env.CLAUDE_CONFIG_DIR;
      }
      if (this.dead) return;

      const content = convert.prompt(call.messages, recorded?.covers ?? 0);
      const prompt = this.input(content);
      const query = sdk.query({ prompt, options: sdkOptions });
      await this.consume(query).finally(() => query.close());
    } finally {
      if (configDir)
        await rm(configDir, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

/** `onPayload`, `onResponse` and `headers` are left out: the request is Claude
 *  Code's to build and send. */
function streamClaudeCode(
  model: ai.Model<ai.Api>,
  context: ai.Context,
  options?: ai.SimpleStreamOptions,
): ai.AssistantMessageEventStream {
  const out = ai.createAssistantMessageEventStream();
  const { messages: all } = ai.normalizeContext(context);
  const messages = convert.replayed(all);
  const call = {
    systemPrompt: ai.getCurrentSystemPrompt(all),
    tools: servable(ai.getCurrentTools(all)),
    messages,
    digests: record.digests(messages),
  };
  const session =
    options?.cacheRetention === "none" || options?.disableContinuation
      ? undefined
      : options?.sessionId;
  const key = session ?? randomUUID();
  const turn = new Turn(out, model, options);

  const previous = queries.get(key);
  const query = new Query(turn, session === undefined, options?.signal);
  queries.set(key, query);
  query.settled = query
    .start(previous, model, call, options)
    .catch((error) =>
      query.fail(error instanceof Error ? error.message : String(error)),
    )
    .finally(() => queries.get(key) === query && queries.delete(key));
  return out;
}

export default function (api: pi.ExtensionAPI) {
  api.on("session_start", (_event, ctx) => {
    const { sessionManager, cwd } = ctx;
    const id = sessionManager.getSessionId();
    sessions.set(id, {
      cwd,
      branch: () => sessionManager.getBranch(),
      save: (type, data) => void api.appendEntry(type, data),
    });
  });

  api.on("session_shutdown", async (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    await queries.get(id)?.stop();
    sessions.delete(id);
  });

  // Claude expects a shell command to time out.
  api.on("tool_call", (event, ctx) => {
    if (
      ctx.model?.provider === PROVIDER &&
      pi.isToolCallEventType("bash", event)
    )
      event.input.timeout ??= BASH_TIMEOUT_S;
  });

  api.registerProvider(PROVIDER, {
    name: "Claude Agent SDK",
    baseUrl: PROVIDER,
    apiKey: "not-used",
    api: PROVIDER,
    models: models(),
    streamSimple: streamClaudeCode,
  });

  // For extensions that call pi-ai directly instead of going through pi's registry.
  const stream = streamClaudeCode;
  ai.registerApiProvider({ api: PROVIDER, stream, streamSimple: stream });
}
