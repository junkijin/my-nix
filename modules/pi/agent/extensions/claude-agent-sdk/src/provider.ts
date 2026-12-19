// Of what pi-ai asks of a provider, three things are not done, because the
// request is Claude Code's to build and send (see AGENTS.md): `onPayload`,
// `onResponse` and `headers`.
import type {
  Options,
  Query,
  SDKResultMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  createAssistantMessageEventStream,
  getCurrentSystemMessage,
  getCurrentTools,
  getSystemMessageText,
  type Api,
  type AssistantMessageEventStream,
  type Context,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type Tool,
} from "@earendil-works/pi-ai";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createHash, randomUUID } from "node:crypto";
import { baseQueryOptions, isSlashText, resumeEnv } from "./cc.ts";
import { mcpResult, piUnits, type Unit, type UserUnit } from "./convert.ts";
import { reconcile, type Transcripts } from "./reconcile.ts";
import {
  bashToolShellFor,
  cwdFor,
  debug,
  loadState,
  saveState,
} from "./state.ts";
import { createToolServer, servable, type ServableTool } from "./tools.ts";
import {
  appendSession,
  readSession,
  sessionFile,
  type Block,
} from "./transcript.ts";
import { Turn, type StreamObserver } from "./turn.ts";

const digest = (value: unknown) =>
  createHash("sha1").update(JSON.stringify(value)).digest("hex");
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const COLD_ONLY = process.env.CLAUDE_CODE_PROVIDER_COLD === "1";

const INTERRUPT_TIMEOUT_MS = 2000;
const FORCE_CLOSE_AFTER_MS = 5000;
const MAX_STDERR_CHARS = 4000;
const MAX_RESUME_PROMPT_CHARS = 32_000;

function closeQuietly(query: Query): void {
  try {
    query.close();
  } catch {}
}

const isFromSubagent = (message: object) =>
  "parent_tool_use_id" in message && Boolean(message.parent_tool_use_id);

interface Call {
  systemPrompt: string | undefined;
  tools: Tool[];
  messages: Message[];
}

function unfold(context: Context): Call {
  const messages = context.messages.filter(
    (message) => message.role !== "system",
  );
  if (messages.length === context.messages.length)
    return {
      systemPrompt: context.systemPrompt,
      tools: context.tools ?? [],
      messages,
    };

  const head = getCurrentSystemMessage(context.messages);
  return {
    systemPrompt: head ? getSystemMessageText(head) || undefined : undefined,
    tools: getCurrentTools(context.messages),
    messages,
  };
}

function resultError(message: SDKResultMessage): string | undefined {
  if (message.subtype === "success")
    return message.is_error
      ? message.result || "Claude Code reported an error"
      : undefined;
  if (Array.isArray(message.errors) && message.errors.length)
    return message.errors.map(String).join("\n");
  return `Claude Code failed: ${message.subtype ?? "unknown result"}`;
}

class LiveQuery {
  readonly key: string;
  readonly detached: boolean;

  turn: Turn | null = null;
  offeredTools: ReadonlySet<string> = new Set();

  dead = false;
  finished = false;
  query: Query | undefined;
  settled: Promise<void> = Promise.resolve();
  stderr = "";

  private pendingToolCalls = new Set<string>();
  private waitingCalls = new Map<string, (result: CallToolResult) => void>();
  private resultsBeforeCall = new Map<string, CallToolResult>();

  private historyDigests: string[] = [];
  private lastResponseId: string | undefined;

  private inputGate = Promise.withResolvers<void>();
  private closeInput = () => this.inputGate.resolve();
  private unbind = () => {};

  constructor(key: string, detached: boolean) {
    this.key = key;
    this.detached = detached;
  }

  /** stdin stays open after the prompt: Claude Code reaches the tool server through it. */
  async *input(
    content: string | Block[] | undefined,
  ): AsyncGenerator<SDKUserMessage> {
    if (content !== undefined)
      yield {
        type: "user",
        message: { role: "user", content },
        parent_tool_use_id: null,
      };
    await this.inputGate.promise;
  }

  begin(
    turn: Turn,
    messages: readonly Message[],
    signal: AbortSignal | undefined,
  ): void {
    this.turn = turn;
    this.historyDigests = messages.map(digest);

    this.unbind();
    this.unbind = () => {};
    if (!signal) return;

    const abortWhileAnswering = () => {
      if (this.turn === turn) this.abort();
    };
    if (signal.aborted) return abortWhileAnswering();
    signal.addEventListener("abort", abortWhileAnswering, { once: true });
    this.unbind = () =>
      signal.removeEventListener("abort", abortWhileAnswering);
  }

  accepts(messages: readonly Message[]): boolean {
    if (COLD_ONLY) return false;
    if (this.dead || this.finished || this.turn || !this.pendingToolCalls.size)
      return false;

    const known = this.historyDigests.length;
    if (messages.length !== known + 1 + this.pendingToolCalls.size)
      return false;

    const answer = messages[known];
    if (
      answer?.role !== "assistant" ||
      answer.responseId !== this.lastResponseId
    )
      return false;

    const results = messages.slice(known + 1);
    if (!results.every((message) => message.role === "toolResult"))
      return false;

    const ids = new Set(results.map((message) => message.toolCallId));
    if (
      ids.size !== this.pendingToolCalls.size ||
      ![...ids].every((id) => this.pendingToolCalls.has(id))
    )
      return false;

    return this.historyDigests.every(
      (seen, index) => seen === digest(messages[index]),
    );
  }

  deliver(messages: readonly Message[]): void {
    const results = messages.slice(-this.pendingToolCalls.size);
    this.pendingToolCalls.clear();

    for (const message of results) {
      if (message.role !== "toolResult") continue;
      const waiting = this.waitingCalls.get(message.toolCallId);
      this.waitingCalls.delete(message.toolCallId);
      if (waiting) waiting(mcpResult(message));
      else this.resultsBeforeCall.set(message.toolCallId, mcpResult(message));
    }
  }

  onToolCall = (id: string): Promise<CallToolResult> => {
    const early = this.resultsBeforeCall.get(id);
    if (early) {
      this.resultsBeforeCall.delete(id);
      return Promise.resolve(early);
    }

    if (this.turn?.arrivedWhole(id)) {
      this.turn.endForTools();
      this.waitForTools();
    }

    return new Promise((resolve) => {
      this.waitingCalls.set(id, resolve);
    });
  };

  waitForTools(): void {
    if (!this.turn) return;
    this.pendingToolCalls = new Set(this.turn.toolCalls);
    this.lastResponseId = this.turn.output.responseId;
    this.turn = null;

    if (this.detached) this.fail("No call can continue this query");
  }

  appendStderr = (data: string): void => {
    this.stderr = (this.stderr + data).slice(-MAX_STDERR_CHARS);
  };

  finish(error: string | undefined, text: string | undefined): void {
    if (error) this.turn?.fail(error);
    else this.turn?.finish(text);
    this.turn = null;
    this.finished = true;
    this.closeInput();
  }

  private abort(): void {
    this.end("Operation aborted", true);
  }

  fail(message: string): void {
    this.end(message);
  }

  private end(message: string, aborted = false): void {
    if (this.dead) return;
    this.dead = true;

    this.turn?.fail(message, aborted);
    this.turn = null;
    void this.shutdown();
  }

  /** close() alone lets the turn go on and call the API again; interrupt()
   *  first ends it in about 40ms with no further call (Claude Code 2.1.321). */
  private async shutdown(): Promise<void> {
    const query = this.query;
    if (query && !this.finished)
      await Promise.race([
        query.interrupt().catch(() => {}),
        sleep(INTERRUPT_TIMEOUT_MS),
      ]);
    this.closeInput();

    if (!query) return;
    const forceClose = setTimeout(
      () => closeQuietly(query),
      FORCE_CLOSE_AFTER_MS,
    );
    void this.settled.finally(() => clearTimeout(forceClose));
  }

  async stop(): Promise<void> {
    this.unbind();
    if (this.finished) this.closeInput();
    else this.fail("Replaced by a newer request");
    await this.settled;
  }
}

const queries = new Map<string, LiveQuery>();

/** The messages end when the process does, so returning means it is gone. */
async function consume(live: LiveQuery, query: Query): Promise<void> {
  live.query = query;
  try {
    for await (const message of query) {
      if (live.dead || isFromSubagent(message)) continue;

      if (message.type === "stream_event") {
        if (live.turn?.observe) await live.turn.observe(message.event);

        const turn = live.turn;
        turn?.streamEvent(message.event);
        if (turn?.endedForTools) live.waitForTools();
        // Claude Code would now tell the model to resume, and ask again.
        else if (turn?.endedAtLimit) live.fail("Stopped at the output limit");
      } else if (message.type === "assistant") {
        live.turn?.assistant(message.message);
      } else if (message.type === "result") {
        live.finish(
          resultError(message),
          message.subtype === "success" ? message.result : undefined,
        );
      }
    }

    if (!live.finished)
      live.fail(
        `Claude Code exited before finishing${live.stderr ? `: ${live.stderr.trim().slice(-500)}` : ""}`,
      );
  } catch (error) {
    // A stopped query ends its messages with an error; so does one that reported its own.
    if (!live.finished)
      live.fail(error instanceof Error ? error.message : String(error));
  } finally {
    closeQuietly(query);
  }
}

function splitPrompt(units: Unit[]): {
  history: Unit[];
  prompt: UserUnit | undefined;
} {
  const last = units.at(-1);
  return last?.kind === "user"
    ? { history: units.slice(0, -1), prompt: last }
    : { history: units, prompt: undefined };
}

const loadSdk = () => import("@anthropic-ai/claude-agent-sdk");

async function startQuery(
  live: LiveQuery,
  previous: LiveQuery | undefined,
  tools: ServableTool[],
  model: Model<Api>,
  call: Call,
  options: SimpleStreamOptions | undefined,
): Promise<void> {
  await previous?.stop();
  const sdk = await loadSdk();
  if (live.dead) return;

  const { history, prompt } = splitPrompt(piUnits(call.messages, model.id));

  const piSessionId = options?.sessionId;
  const cwd = cwdFor(piSessionId);
  const want = { cwd, model: model.id };
  const transcripts: Transcripts = {
    read: (sessionId) => readSession(sessionFile(sessionId, cwd)),
    add: (sessionId, entries) =>
      appendSession(sessionFile(sessionId, cwd), entries),
    fork: async (sessionId, upToMessageId) =>
      (
        await sdk.forkSession(sessionId, {
          dir: cwd,
          ...(upToMessageId ? { upToMessageId } : {}),
        })
      ).sessionId,
    drop: (sessionId) =>
      sdk.deleteSession(sessionId, { dir: cwd }).catch(() => {}),
  };

  const held = piSessionId ? loadState(piSessionId) : null;
  const { state, resume, plan } = await reconcile(
    held && live.detached ? { ...held, owned: false } : held,
    history,
    want,
    transcripts,
  );
  if (piSessionId && !live.detached) saveState(piSessionId, state);

  try {
    if (live.dead) return;

    const tail = history.at(-1);
    const endsAtToolResult = tail?.kind === "step" && tail.calls.length > 0;
    // The text to resume with travels in the environment, where Claude Code
    // reads it as typed input.
    const fitsResumeText =
      !prompt ||
      (!prompt.images &&
        prompt.text.length < MAX_RESUME_PROMPT_CHARS &&
        !isSlashText(prompt.text));
    const resumeTurn = endsAtToolResult && fitsResumeText;
    const stdin = resumeTurn ? undefined : (prompt?.content ?? "Continue.");
    debug("cold", live.key, plan, {
      session: state.ccSessionId,
      resume,
      resumeTurn,
      units: history.length,
    });

    const sdkOptions: Options = {
      ...baseQueryOptions({
        cwd,
        model,
        systemPrompt: call.systemPrompt,
        options,
        resume: resumeTurn ? resumeEnv(prompt?.text) : undefined,
        bashToolShell: bashToolShellFor(piSessionId),
        stderr: live.appendStderr,
      }),
      ...(tools.length
        ? { mcpServers: await createToolServer(tools, live.onToolCall) }
        : {}),
      ...(resume
        ? { resume: state.ccSessionId }
        : { sessionId: state.ccSessionId }),
    };
    if (live.dead) return;

    // Not spawned by hand: the system prompt reaches the process only after it
    // is up, and a resumed turn that starts earlier goes out with Claude Code's
    // default prompt. The SDK passes --await-initialize to prevent that.
    await consume(
      live,
      sdk.query({ prompt: live.input(stdin), options: sdkOptions }),
    );
  } finally {
    if (live.detached) await transcripts.drop(state.ccSessionId);
  }
}

async function oneShot(
  live: LiveQuery,
  model: Model<Api>,
  call: Call,
  options: SimpleStreamOptions | undefined,
): Promise<void> {
  const prompt = piUnits(call.messages, model.id).findLast(
    (unit) => unit.kind === "user",
  );
  if (!prompt)
    throw new Error("claude-agent-sdk: a one-off call needs a user message");

  const sdkOptions: Options = {
    ...baseQueryOptions({
      cwd: cwdFor(options?.sessionId),
      model,
      systemPrompt: call.systemPrompt,
      options,
      bashToolShell: bashToolShellFor(options?.sessionId),
      stderr: live.appendStderr,
    }),
    persistSession: false,
    maxTurns: 1,
  };
  debug("one-shot", { chars: prompt.text.length });

  const { query } = await loadSdk();
  if (live.dead) return;
  await consume(
    live,
    query({ prompt: live.input(prompt.content), options: sdkOptions }),
  );
}

export function streamClaudeCode(
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  const call = unfold(context);
  const session = continuedSession(options);
  const key = session ?? `call-${randomUUID()}`;
  const onEvent = options?.onProviderStreamEvent;
  const observe: StreamObserver | undefined =
    onEvent && ((event) => onEvent(event, model));

  const waiting = queries.get(key);
  if (waiting?.accepts(call.messages)) {
    debug("warm", key, { results: call.messages.length });
    waiting.begin(
      new Turn(out, model, waiting.offeredTools, observe),
      call.messages,
      options?.signal,
    );
    waiting.deliver(call.messages);
    return out;
  }

  const live = new LiveQuery(key, session === undefined);
  queries.set(key, live);

  const tools = servable(call.tools);
  const isOneShot =
    live.detached &&
    !tools.length &&
    call.messages.every((message) => message.role === "user");
  live.offeredTools = new Set(tools.map((tool) => tool.name));
  live.begin(
    new Turn(out, model, live.offeredTools, observe),
    call.messages,
    options?.signal,
  );

  const run = isOneShot
    ? oneShot(live, model, call, options)
    : startQuery(live, waiting, tools, model, call, options);
  live.settled = run
    .catch((error) =>
      live.fail(error instanceof Error ? error.message : String(error)),
    )
    .finally(() => {
      if (queries.get(key) === live) queries.delete(key);
    });

  return out;
}

function continuedSession(options: SimpleStreamOptions | undefined) {
  const leavesSessionAsItWas =
    options?.cacheRetention === "none" || options?.disableContinuation;
  return leavesSessionAsItWas ? undefined : options?.sessionId;
}

export async function stopSession(piSessionId: string): Promise<void> {
  await queries.get(piSessionId)?.stop();
}
