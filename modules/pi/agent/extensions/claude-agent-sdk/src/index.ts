// pi's history goes to Claude Code as a transcript to resume, kept in memory
// and handed over through the SDK's session store. Claude Code's answer comes
// back through pi-ai's own reader of Anthropic's stream. Of what pi-ai asks of
// a provider, three things are not done, because the request is Claude Code's
// to build and send (see AGENTS.md): `onPayload`, `onResponse` and `headers`.
import type * as cc from "@anthropic-ai/claude-agent-sdk";
import * as ai from "@earendil-works/pi-ai/compat";
import * as pi from "@earendil-works/pi-coding-agent";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { compatOf, models, queryOptions, temporaryConfig } from "./cc.ts";
import * as convert from "./convert.ts";

const { PROVIDER } = convert;
/** Every call answered by a cold start, to check that one always is right. */
const COLD_ONLY = process.env.CLAUDE_CODE_PROVIDER_COLD === "1";
const BASH_TIMEOUT_S = 120;
const INTERRUPT_TIMEOUT_MS = 2000;
const FORCE_CLOSE_AFTER_MS = 5000;
const MAX_RESUME_PROMPT_CHARS = 32_000;
/** Claude Code replaces a larger result with a preview and a file path. pi's
 *  tools have already truncated what they return. */
const MAX_RESULT_CHARS = 500_000;
/** Not documented. */
const TOOL_USE_ID = "claudecode/toolUseId";
/** Worded so that pi retries the call. */
const STALLED = "Claude Code's stream was interrupted and sent again";

type StreamEvent = cc.SDKPartialAssistantMessage["event"];
type Tool = ai.Tool<{ type: "object" }>;
type Call = { systemPrompt: string; tools: Tool[]; messages: ai.Message[] };

/** A pi session: where it runs, and the transcript its last call left. Only
 *  this process holds the transcript, so a restarted pi, or a session it
 *  forks, starts with one rewritten from pi's history. What Claude Code told
 *  the model by itself is kept in the pi session and put back there: without
 *  it the request would differ and miss the prompt cache. */
interface Session {
  cwd: string;
  transcript?: { id: string; model: string };
  notes: () => convert.Notes[];
  save: (notes: convert.Notes) => void;
}
const NOTES = `${PROVIDER}.notes`;
const sessions = new Map<string, Session>();
const transcripts = new Map<string, convert.Entry[]>();
const queries = new Map<string, LiveQuery>();

const store: cc.SessionStore = {
  load: async ({ sessionId, subpath }) =>
    (!subpath && transcripts.get(sessionId)) || null,
  append: async ({ sessionId, subpath }, entries) => {
    if (subpath) return;
    const transcript = transcripts.get(sessionId) ?? [];
    transcripts.set(sessionId, transcript);
    transcript.push(...entries);
  },
};

const anthropic = ai.anthropicMessagesApi();
const encoder = new TextEncoder();
const digest = (value: unknown) =>
  createHash("sha1").update(JSON.stringify(value)).digest("hex");

/** Claude Code drops a tool whose schema is not a plain object and then
 *  answers calls to it itself. The tools come from other extensions too. */
const servable = (tools: readonly ai.Tool[]) =>
  tools.filter((tool): tool is Tool => {
    const schema: { type?: unknown } = tool.parameters ?? {};
    const union = ["anyOf", "oneOf", "allOf"].some((key) => key in schema);
    return schema.type === "object" && !union;
  });

/** Schemas are served as pi declares them (TypeBox is JSON Schema at runtime).
 *  The SDK's own tool helper wants Zod, and the round trip through it flattens
 *  nested schemas. */
async function toolServer(
  tools: readonly Tool[],
  onCall: (toolUseId: string) => Promise<CallToolResult>,
): Promise<Record<string, cc.McpSdkServerConfigWithInstance>> {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { CallToolRequestSchema, ListToolsRequestSchema } =
    await import("@modelcontextprotocol/sdk/types.js");
  const instance = new McpServer(
    { name: "pi", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  const _meta = { "anthropic/maxResultSizeChars": MAX_RESULT_CHARS };
  instance.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map(({ name, description, parameters: inputSchema }) => ({
      ...{ name, description, inputSchema, _meta },
    })),
  }));
  instance.server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    const id = params._meta?.[TOOL_USE_ID];
    if (typeof id === "string") return onCall(id);
    throw new Error(`tools/call for ${params.name} carries no ${TOOL_USE_ID}`);
  });
  return { pi: { type: "sdk", name: "pi", instance } };
}

/** A progress update is shown and recorded as the text it is. It keeps its
 *  signature so that convert.ts can send back the block Claude sent. */
async function relay(
  from: ai.AssistantMessageEventStream,
  to: ai.AssistantMessageEventStream,
) {
  for await (const event of from) {
    const block =
      event.type === "thinking_end" &&
      event.partial.content[event.contentIndex];
    if (
      event.type === "thinking_end" &&
      block &&
      block.type === "thinking" &&
      block.thinking.trim() &&
      convert.isNarration(block.thinkingSignature)
    ) {
      const { contentIndex, partial } = event;
      const { thinking: text, thinkingSignature: textSignature } = block;
      partial.content[contentIndex] = { type: "text", text, textSignature };
      to.push({ type: "text_start", contentIndex, partial });
      to.push({ type: "text_delta", contentIndex, delta: text, partial });
      to.push({ type: "text_end", contentIndex, content: text, partial });
    } else to.push(event);
  }
  to.end();
}

/** One call's answer. Claude Code passes on the events of Anthropic's stream;
 *  they go, as the server-sent events they came as, to pi-ai's reader of that
 *  stream, so that pi sees the answer as it would from Anthropic's API. */
class Turn {
  ended = false;
  responseId?: string;
  stopReason?: string | null;
  toolCalls: { id: string; name: string }[] = [];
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
    void relay(anthropic.stream(model, context, options), out);
  }

  send(event: StreamEvent): void {
    if (this.ended) return;
    const block = event.type === "content_block_start" && event.content_block;
    if (block && block.type === "tool_use") this.toolCalls.push(block);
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

/** A Claude Code process, which waits on pi between turns that call tools. */
class LiveQuery {
  readonly detached: boolean;
  readonly offeredTools: ReadonlySet<string>;
  turn?: Turn;
  dead = false;
  finished = false;
  settled = Promise.resolve();

  private query?: cc.Query;
  private stderr = "";
  private streamed = new Set<string>();
  /** pi may answer a call before Claude Code makes it. */
  private results = new Map<string, PromiseWithResolvers<CallToolResult>>();
  private waitingOn: string[] = [];
  private known = 0;
  private knownDigest = "";
  private lastResponseId?: string;
  private inputGate = Promise.withResolvers<void>();

  constructor(detached: boolean, offeredTools: ReadonlySet<string>) {
    this.detached = detached;
    this.offeredTools = offeredTools;
  }

  /** stdin stays open after the prompt: Claude Code reaches the tool server through it. */
  async *input(content?: convert.Content): AsyncGenerator<cc.SDKUserMessage> {
    const message = { role: "user" as const, content: content ?? "" };
    if (content !== undefined)
      yield { type: "user", message, parent_tool_use_id: null };
    await this.inputGate.promise;
  }

  begin(turn: Turn, call: Call, signal?: AbortSignal) {
    this.turn = turn;
    this.known = call.messages.length;
    this.knownDigest = digest(call);
    this.waitingOn = [];
    const abort = () => this.turn === turn && this.fail("Operation aborted");
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  }

  /** Whether the call is the last one, its answer and the results of the tool
   *  calls this query waits on; if so, they go to it. */
  continue(turn: Turn, call: Call, signal?: AbortSignal) {
    const [answer, ...results] = call.messages.slice(this.known);
    const messages = call.messages.slice(0, this.known);
    const ids = new Set(
      results.map((m) => m.role === "toolResult" && m.toolCallId),
    );
    const accepted =
      !COLD_ONLY &&
      this.waitingOn.length > 0 &&
      answer?.role === "assistant" &&
      answer.responseId === this.lastResponseId &&
      results.length === ids.size &&
      ids.size === this.waitingOn.length &&
      this.waitingOn.every((id) => ids.has(id)) &&
      digest({ ...call, messages }) === this.knownDigest;
    if (!accepted) return false;

    this.begin(turn, call, signal);
    for (const message of results)
      if (message.role === "toolResult")
        this.resultFor(message.toolCallId).resolve(convert.mcpResult(message));
    return true;
  }

  private resultFor(id: string) {
    const result =
      this.results.get(id) ?? Promise.withResolvers<CallToolResult>();
    this.results.set(id, result);
    return result;
  }

  /** The messages end when the process does, so returning means it is gone. */
  private async consume(query: cc.Query) {
    this.query = query;
    for await (const message of query) {
      const turn = this.turn;
      const subagent =
        "parent_tool_use_id" in message && message.parent_tool_use_id;
      if (this.dead || subagent) continue;
      if (message.type === "stream_event") {
        const { event } = message;
        // Claude Code retries a stalled stream, which pi's reading of it does
        // not follow, and may go on without waiting for pi.
        if (event.type === "message_start") {
          if (!turn || turn.responseId) this.fail(STALLED);
          this.streamed.add(event.message.id);
        }
        turn?.send(event);
        if (turn?.ended && turn.stopReason === "tool_use") {
          this.waitingOn = turn.toolCalls.map((call) => call.id);
          this.lastResponseId = turn.responseId;
          this.turn = undefined;
          // A tool pi does not serve, Claude Code answers itself and goes on.
          const names = turn.toolCalls.map((call) => call.name);
          const served = names.every((name) => this.offeredTools.has(name));
          if (this.detached || !served)
            this.fail("No call can continue this query");
        }
        // Claude Code would now tell the model to resume, and ask again.
        if (turn?.ended && turn.stopReason === "max_tokens")
          this.fail("Stopped at the output limit");
      } else if (message.type === "assistant") {
        // A message whose stream stalled can also arrive whole.
        const { id, model } = message.message;
        if (model !== convert.SYNTHETIC_MODEL && !this.streamed.has(id))
          this.fail(STALLED);
      } else if (message.type === "result") {
        const success = message.subtype === "success";
        const error = success ? message.result : message.errors?.join("\n");
        if (!success || message.is_error)
          turn?.end(error || `Claude Code failed: ${message.subtype}`);
        else if (!turn?.responseId) turn?.end("Claude Code answered by itself");
        this.finished = true;
        this.turn = undefined;
        this.waitingOn = [];
        this.inputGate.resolve();
      }
    }
    const stderr = this.stderr.trim().slice(-500);
    this.fail(`Claude Code exited before finishing${stderr && `: ${stderr}`}`);
  }

  fail(message: string) {
    if (this.dead || this.finished) return;
    this.dead = true;
    this.turn?.end(message);
    this.turn = undefined;
    this.waitingOn = [];
    void this.shutdown();
  }

  /** close() alone lets the turn go on and call the API again; interrupt()
   *  first ends it in about 40ms with no further call (Claude Code 2.1.321). */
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
    previous: LiveQuery | undefined,
    model: ai.Model<ai.Api>,
    call: Call,
    options: ai.SimpleStreamOptions | undefined,
  ) {
    await previous?.stop();
    const sdk = await import("@anthropic-ai/claude-agent-sdk");
    const session = sessions.get(options?.sessionId ?? "");
    const saved = session?.notes() ?? [];
    const notes = new Map(saved.map(({ after, notes }) => [after, notes]));
    const asked = call.messages.at(-1);
    // Sent again, it gets new ones.
    if (asked?.role === "user") notes.delete(`user:${asked.timestamp}`);
    const history = convert.piEntries(call.messages, model.id, notes);
    const last = asked?.role === "user" ? history.pop() : undefined;
    const prompt = last?.message?.content;
    const { cwd = process.cwd(), transcript: held } = session ?? {};

    // The transcript held is extended where all of it matches; otherwise what
    // matches is copied. A call of its own copies it whatever the match, to
    // leave it as it was. Which entries a copy may carry is the SDK's
    // forkSession's business.
    const own = held?.model === model.id ? held.id : undefined;
    const recorded = (own && transcripts.get(own)) || [];
    const { rest, whole, fork } = convert.reconcile(recorded, history);
    let id = own;
    if (!id || !whole || this.detached) {
      const copy = { ...fork, dir: cwd, sessionStore: store };
      id = fork ? (await sdk.forkSession(own!, copy)).sessionId : randomUUID();
      transcripts.set(id, transcripts.get(id) ?? []);
      if (!this.detached) transcripts.delete(held?.id ?? "");
    }
    const transcript = transcripts.get(id)!;
    transcript.push(...convert.chain(transcript, rest, id, cwd));
    if (session && !this.detached) session.transcript = { id, model: model.id };
    const sessionStore: cc.SessionStore = {
      ...store,
      append: async (key, entries) => {
        await store.append(key, entries);
        if (this.detached) return;
        // Later calls of this query follow a tool's result, not the prompt.
        const prompt = this.known === call.messages.length ? asked : undefined;
        try {
          for (const { after, notes: added } of convert.notesIn(
            entries,
            prompt,
          )) {
            if (!added.length) continue;
            // They may come in parts; the last record of a message counts.
            notes.set(after, [...(notes.get(after) ?? []), ...added]);
            session?.save({ after, notes: notes.get(after)! });
          }
        } catch {} // The SDK would append the entries again.
      },
    };
    let configDir: string | undefined;
    try {
      // The text to resume with travels in the environment, where Claude Code
      // reads it as typed input. There it answers "/name isn't available"
      // itself for each command name it knows, even with
      // `--disable-slash-commands`; only a prompt sent as a message is exempt
      // (`verbatimPrompts`).
      const tail = history.findLast(({ message }) => message)?.message?.content;
      // An empty prompt goes as a placeholder, but leaves nothing to resume
      // with, so Claude Code says what it says by itself.
      const blank =
        asked?.role === "user" && !convert.apiContent(asked.content).length;
      const typed =
        typeof prompt === "string" ? (blank ? "" : prompt) : undefined;
      const fits =
        typed !== undefined &&
        typed.length < MAX_RESUME_PROMPT_CHARS &&
        !typed.trimStart().startsWith("/");
      const atToolResult =
        Array.isArray(tail) && tail[0]?.type === "tool_result";
      const resumeTurn = atToolResult && (prompt === undefined || fits);
      const resume = transcript.length > 0;
      const { systemPrompt } = call;
      const stderr = (data: string) =>
        (this.stderr = (this.stderr + data).slice(-4000));
      const sdkOptions: cc.Options = {
        ...queryOptions(model, options, {
          systemPrompt,
          cwd,
          stderr,
          resume: resumeTurn ? (typed ?? "") : undefined,
        }),
        ...(call.tools.length && {
          mcpServers: await toolServer(
            call.tools,
            (id) => this.resultFor(id).promise,
          ),
        }),
        // A call of its own with no history has nothing to keep.
        ...(resume
          ? { resume: id, sessionStore }
          : this.detached
            ? { persistSession: false }
            : { sessionId: id, sessionStore }),
        sessionStoreFlush: "eager",
      };
      // The store needs a local transcript to mirror. To resume, the SDK keeps
      // that in a directory of its own, which it deletes.
      if (!resume && !this.detached) {
        sdkOptions.env = await temporaryConfig(sdkOptions.env);
        configDir = sdkOptions.env.CLAUDE_CONFIG_DIR;
      }
      if (this.dead) return;

      // Not spawned by hand: the system prompt reaches the process only after
      // it is up, and a resumed turn that starts earlier goes out with Claude
      // Code's default prompt. The SDK passes --await-initialize to prevent that.
      const input = this.input(
        resumeTurn ? undefined : (prompt ?? "Continue."),
      );
      const query = sdk.query({ prompt: input, options: sdkOptions });
      // A stopped query ends its messages with an error; so does one that
      // reported its own.
      await this.consume(query).finally(() => query.close());
    } finally {
      if (this.detached) transcripts.delete(id);
      if (configDir)
        await rm(configDir, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

function streamClaudeCode(
  model: ai.Model<ai.Api>,
  context: ai.Context,
  options?: ai.SimpleStreamOptions,
): ai.AssistantMessageEventStream {
  const out = ai.createAssistantMessageEventStream();
  const { messages } = ai.normalizeContext(context);
  const inPlace = compatOf(model)?.supportsMidConvoSystemMessages;
  const end = convert.leading(messages, inPlace);
  const lead = messages.slice(0, end);
  const call = {
    systemPrompt: ai.getCurrentSystemPrompt(lead),
    tools: servable(ai.getCurrentTools(lead)),
    messages: [
      ...lead.filter((message) => message.role !== "system"),
      ...messages.slice(end),
    ],
  };
  // A call that must leave the session as it was gets a query of its own.
  const session =
    options?.cacheRetention === "none" || options?.disableContinuation
      ? undefined
      : options?.sessionId;
  const key = session ?? randomUUID();
  const turn = new Turn(out, model, options);

  const waiting = queries.get(key);
  if (waiting?.continue(turn, call, options?.signal)) return out;

  const offeredTools = new Set(call.tools.map((tool) => tool.name));
  const live = new LiveQuery(session === undefined, offeredTools);
  queries.set(key, live);
  live.begin(turn, call, options?.signal);
  live.settled = live
    .start(waiting, model, call, options)
    .catch((error) =>
      live.fail(error instanceof Error ? error.message : String(error)),
    )
    .finally(() => queries.get(key) === live && queries.delete(key));
  return out;
}

export default function (api: pi.ExtensionAPI) {
  api.on("session_start", (_event, ctx) => {
    const { sessionManager, cwd } = ctx;
    const id = sessionManager.getSessionId();
    sessions.set(id, {
      ...sessions.get(id),
      cwd,
      notes: () =>
        sessionManager
          .getEntries()
          .flatMap((entry) =>
            entry.type === "custom" && entry.customType === NOTES
              ? [entry.data as convert.Notes]
              : [],
          ),
      save: (notes) => void api.appendEntry(NOTES, notes),
    });
  });

  api.on("session_shutdown", async (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    await queries.get(id)?.stop();
    transcripts.delete(sessions.get(id)?.transcript?.id ?? "");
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
