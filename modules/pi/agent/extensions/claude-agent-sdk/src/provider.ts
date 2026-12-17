// The provider: every call from pi is answered by a Claude Code query.
//
// Three routes.
//   one-shot  a prompt alone, with no history and no tools, as pi's summary
//             calls are. No session.
//   warm      a query is waiting on tool calls and this call brings exactly
//             their results. They are handed over and the query goes on.
//   cold      everything else. Any query still alive is stopped, the session's
//             transcript is reconciled with pi's history, and a new query
//             resumes from it.
//
// Warm is an optimisation. A cold start is correct for every call, so anything
// unexpected about a waiting query is answered by stopping it.
//
// A call is a session's next step only when it names the session and may leave
// something behind. One that names none, or asks for no cache or no
// continuation (a summary, a cache refresh, a question on the side), is
// answered beside the session: from a copy of its transcript where the history
// matches, with its query left running and nothing kept afterwards.
//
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
  cwdFor,
  debug,
  loadState,
  saveState,
  toolShellFor,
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

/** CLAUDE_CODE_PROVIDER_COLD=1 answers every call with a cold start, to exercise that route. */
const COLD_ONLY = process.env.CLAUDE_CODE_PROVIDER_COLD === "1";

const INTERRUPT_TIMEOUT_MS = 2000;
const FORCE_CLOSE_AFTER_MS = 5000;
const MAX_STDERR_CHARS = 4000;
const MAX_RESUME_PROMPT_CHARS = 32_000;

function closeQuietly(query: Query): void {
  try {
    query.close();
  } catch {
    /* already closed */
  }
}

const isFromSubagent = (message: object) =>
  "parent_tool_use_id" in message && Boolean(message.parent_tool_use_id);

interface Call {
  systemPrompt: string | undefined;
  tools: Tool[];
  /** The conversation, without pi's prompt-state system messages. */
  messages: Message[];
}

/** pi hands a provider its prompt and tools folded into system messages. */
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

/** One Claude Code process and the pi calls it serves. */
class LiveQuery {
  readonly key: string;
  /** Answers one call beside its session, or with none. No later call can reach it. */
  readonly detached: boolean;
  turn: Turn | null = null;
  offeredTools: ReadonlySet<string> = new Set();
  /** Aborted, failed or replaced. Nothing it still produces is used. */
  dead = false;
  /** Reported its result; the process is on its way out. */
  finished = false;
  query: Query | undefined;
  /** Settles when the process is gone and its transcript is at rest. */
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
    // Only a call that is still being answered can abort the query: a signal
    // that fires later belongs to a call whose turn already ended.
    const onAbort = () => {
      if (this.turn === turn) this.abort();
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    this.unbind = () => signal.removeEventListener("abort", onAbort);
  }

  /** Whether `messages` is this query's own conversation, grown by the answer
   *  it gave and one result for each tool call it is waiting on. */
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

  /** Claude Code calls a tool. The answer is pi's result for that call. */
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
    // The results would arrive as a call of their own, which starts cold.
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

  /** Asks the process to leave. Interrupting ends the turn in progress, so no
   *  further request is made; with its input closed the process then exits.
   *  close() alone lets the turn go on and call the API again; interrupt()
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

  /** Ends the query and waits until its process is gone. */
  async stop(): Promise<void> {
    this.unbind();
    if (this.finished) this.closeInput();
    else this.fail("Replaced by a newer request");
    await this.settled;
  }
}

const queries = new Map<string, LiveQuery>();

/** Runs the query to its end, feeding its output to whichever turn is current.
 *  The messages end when the process does, so returning means it is gone. */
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

/** What the user said since the model last spoke is the prompt; the rest is history. */
function splitPrompt(units: Unit[]): {
  history: Unit[];
  prompt: UserUnit | undefined;
} {
  const last = units.at(-1);
  return last?.kind === "user"
    ? { history: units.slice(0, -1), prompt: last }
    : { history: units, prompt: undefined };
}

/** Loaded on first use: the SDK is most of what this extension would add to pi's startup. */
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
    fork: async (sessionId, upTo) =>
      (
        await sdk.forkSession(sessionId, {
          dir: cwd,
          ...(upTo ? { upToMessageId: upTo } : {}),
        })
      ).sessionId,
    drop: (sessionId) =>
      sdk.deleteSession(sessionId, { dir: cwd }).catch(() => {}),
  };
  // Beside the session, its transcript is read as a fork reads its parent's:
  // copied from, never added to.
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

    // A history that ends at a tool result is resumed as an interrupted turn,
    // with the user's message as the text to resume it with. That text travels
    // in the environment and is read as typed input, so images, very long
    // messages and text that begins with a slash cannot go that way and are
    // sent as an ordinary prompt.
    const tail = history.at(-1);
    const endsAtToolResult = tail?.kind === "step" && tail.calls.length > 0;
    const resumeTurn =
      endsAtToolResult &&
      !prompt?.images &&
      (prompt?.text.length ?? 0) < MAX_RESUME_PROMPT_CHARS &&
      !(prompt && isSlashText(prompt.text));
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
        toolShell: toolShellFor(piSessionId),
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
    // Started through the SDK, not spawned: the system prompt reaches the
    // process only after it is up, and a resumed turn that starts earlier goes
    // out with Claude Code's default prompt. The SDK passes --await-initialize
    // to prevent that; a hand-spawned process does not get it.
    await consume(
      live,
      sdk.query({ prompt: live.input(stdin), options: sdkOptions }),
    );
  } finally {
    // What was written for this call alone goes with it.
    if (live.detached) await transcripts.drop(state.ccSessionId);
  }
}

/** A prompt alone, as pi's compaction and branch summaries are: one prompt, one answer, nothing kept. */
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
      toolShell: toolShellFor(options?.sessionId),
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

/** The pi session a call is the next step of. `cacheRetention: "none"` and
 *  `disableContinuation` both say the call leaves the session as it was. */
const continuedSession = (options: SimpleStreamOptions | undefined) =>
  options?.cacheRetention === "none" || options?.disableContinuation
    ? undefined
    : options?.sessionId;

/** A pi session is closing: its query, if one is waiting, has nobody left to answer it. */
export async function stopSession(piSessionId: string): Promise<void> {
  await queries.get(piSessionId)?.stop();
}
