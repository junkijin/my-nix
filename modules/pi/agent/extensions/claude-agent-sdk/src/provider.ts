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
  getCurrentSystemPrompt,
  getCurrentTools,
  normalizeContext,
  type Api,
  type AssistantMessageEventStream,
  type Context,
  type Message,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { queryOptions } from "./cc.ts";
import { mcpResult, piUnits, toolUses, type Block } from "./convert.ts";
import { saveState, sessionFor } from "./state.ts";
import { createToolServer, servable, type ServableTool } from "./tools.ts";
import { dropSession, reconcile } from "./transcript.ts";
import { Turn, type StreamObserver } from "./turn.ts";

const DEBUG = process.env.CLAUDE_CODE_PROVIDER_DEBUG === "1";
const COLD_ONLY = process.env.CLAUDE_CODE_PROVIDER_COLD === "1";

const INTERRUPT_TIMEOUT_MS = 2000;
const FORCE_CLOSE_AFTER_MS = 5000;
const MAX_STDERR_CHARS = 4000;
const MAX_RESUME_PROMPT_CHARS = 32_000;

function debug(...parts: unknown[]): void {
  if (!DEBUG) return;
  appendFileSync(
    join(getAgentDir(), "claude-code-debug.log"),
    `${new Date().toISOString()} ${parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")}\n`,
  );
}

const digest = (value: unknown) =>
  createHash("sha1").update(JSON.stringify(value)).digest("hex");

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function closeQuietly(query: Query): void {
  try {
    query.close();
  } catch {}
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
  readonly offeredTools: ReadonlySet<string>;

  turn: Turn | null = null;
  dead = false;
  finished = false;
  settled: Promise<void> = Promise.resolve();

  private query: Query | undefined;
  private stderr = "";

  private pendingToolCalls = new Set<string>();
  /** pi may answer a call before Claude Code makes it. */
  private results = new Map<string, PromiseWithResolvers<CallToolResult>>();

  private historyDigests: string[] = [];
  private lastResponseId: string | undefined;

  private inputGate = Promise.withResolvers<void>();
  private closeInput = () => this.inputGate.resolve();
  private unbind = () => {};

  constructor(key: string, detached: boolean, offeredTools: Set<string>) {
    this.key = key;
    this.detached = detached;
    this.offeredTools = offeredTools;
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
      if (this.turn === turn) this.fail("Operation aborted", true);
    };
    if (signal.aborted) return abortWhileAnswering();
    signal.addEventListener("abort", abortWhileAnswering, { once: true });
    this.unbind = () =>
      signal.removeEventListener("abort", abortWhileAnswering);
  }

  /** Whether the messages are those of the last call, its answer and the
   *  results of the tool calls this query waits on. */
  accepts(messages: readonly Message[]): boolean {
    if (COLD_ONLY) return false;
    if (this.dead || this.finished || this.turn || !this.pendingToolCalls.size)
      return false;

    const known = this.historyDigests.length;
    const answer = messages[known];
    const results = messages.slice(known + 1);
    if (
      answer?.role !== "assistant" ||
      answer.responseId !== this.lastResponseId ||
      results.length !== this.pendingToolCalls.size
    )
      return false;

    const ids = new Set<string>();
    for (const message of results)
      if (message.role === "toolResult") ids.add(message.toolCallId);
    if (
      ids.size !== results.length ||
      ![...ids].every((id) => this.pendingToolCalls.has(id))
    )
      return false;

    return this.historyDigests.every(
      (seen, index) => seen === digest(messages[index]),
    );
  }

  /** Begins the turn the tool results continue. */
  deliver(
    turn: Turn,
    messages: readonly Message[],
    signal: AbortSignal | undefined,
  ): void {
    this.begin(turn, messages, signal);
    const results = messages.slice(-this.pendingToolCalls.size);
    this.pendingToolCalls.clear();
    for (const message of results)
      if (message.role === "toolResult")
        this.resultFor(message.toolCallId).resolve(mcpResult(message));
  }

  private resultFor(id: string): PromiseWithResolvers<CallToolResult> {
    let result = this.results.get(id);
    if (!result) {
      result = Promise.withResolvers();
      this.results.set(id, result);
    }
    return result;
  }

  onToolCall = (id: string): Promise<CallToolResult> => {
    if (this.turn?.arrivedWhole(id)) {
      this.turn.endForTools();
      this.waitForTools();
    }
    return this.resultFor(id).promise;
  };

  private waitForTools(): void {
    if (!this.turn) return;
    this.pendingToolCalls = new Set(this.turn.toolCalls);
    this.lastResponseId = this.turn.output.responseId;
    this.turn = null;

    if (this.detached) this.fail("No call can continue this query");
  }

  appendStderr = (data: string): void => {
    this.stderr = (this.stderr + data).slice(-MAX_STDERR_CHARS);
  };

  /** The messages end when the process does, so returning means it is gone. */
  async consume(query: Query): Promise<void> {
    this.query = query;
    try {
      for await (const message of query) {
        const fromSubagent =
          "parent_tool_use_id" in message && message.parent_tool_use_id;
        if (this.dead || fromSubagent) continue;

        if (message.type === "stream_event") {
          if (this.turn?.observe) await this.turn.observe(message.event);

          const turn = this.turn;
          turn?.streamEvent(message.event);
          const stop = turn?.ended ? turn.output.stopReason : undefined;
          if (stop === "toolUse") this.waitForTools();
          // Claude Code would now tell the model to resume, and ask again.
          else if (stop === "length") this.fail("Stopped at the output limit");
        } else if (message.type === "assistant") {
          this.turn?.assistant(message.message);
        } else if (message.type === "result") {
          const error = resultError(message);
          if (error) this.turn?.fail(error);
          else
            this.turn?.finish(
              message.subtype === "success" ? message.result : undefined,
            );
          this.turn = null;
          this.finished = true;
          this.closeInput();
        }
      }

      if (!this.finished)
        this.fail(
          `Claude Code exited before finishing${this.stderr ? `: ${this.stderr.trim().slice(-500)}` : ""}`,
        );
    } catch (error) {
      // A stopped query ends its messages with an error; so does one that reported its own.
      if (!this.finished) this.fail(errorText(error));
    } finally {
      closeQuietly(query);
    }
  }

  fail(message: string, aborted = false): void {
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
        new Promise((resolve) => setTimeout(resolve, INTERRUPT_TIMEOUT_MS)),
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

interface Call {
  systemPrompt: string;
  tools: ServableTool[];
  messages: Message[];
}

async function startQuery(
  live: LiveQuery,
  previous: LiveQuery | undefined,
  model: Model<Api>,
  call: Call,
  options: SimpleStreamOptions | undefined,
  oneShot: boolean,
): Promise<void> {
  await previous?.stop();
  const sdk = await import("@anthropic-ai/claude-agent-sdk");

  const units = piUnits(call.messages, model.id);
  const last = units.at(-1);
  const prompt = last?.kind === "user" ? last : undefined;
  const history = prompt ? units.slice(0, -1) : units;

  const piSessionId = options?.sessionId;
  const { cwd, state: held } = sessionFor(piSessionId);
  const setup = (resume?: { text?: string }) =>
    queryOptions(
      model,
      call.systemPrompt,
      options,
      cwd,
      live.appendStderr,
      resume,
    );

  if (oneShot) {
    if (!prompt)
      throw new Error("claude-agent-sdk: a one-off call needs a user message");
    debug("one-shot", { chars: prompt.text.length });
    if (live.dead) return;
    const options = { ...setup(), persistSession: false, maxTurns: 1 };
    return live.consume(
      sdk.query({ prompt: live.input(prompt.content), options }),
    );
  }
  if (live.dead) return;

  const { state, resume, plan } = await reconcile(
    held && live.detached ? { ...held, owned: false } : held,
    history,
    { cwd, model: model.id },
    sdk,
  );
  if (piSessionId && !live.detached) saveState(piSessionId, state);

  try {
    if (live.dead) return;

    // The text to resume with travels in the environment, where Claude Code
    // reads it as typed input. There it answers "/name isn't available" itself
    // for each command name it knows, even with `--disable-slash-commands`;
    // only a prompt sent as a message is exempt (`verbatimPrompts`).
    const tail = history.at(-1);
    const endsAtToolResult =
      tail?.kind === "step" && toolUses(tail.blocks).length > 0;
    const fitsResumeText =
      !prompt ||
      (!prompt.images &&
        prompt.text.length < MAX_RESUME_PROMPT_CHARS &&
        !prompt.text.trimStart().startsWith("/"));
    const resumeTurn = endsAtToolResult && fitsResumeText;
    debug("cold", live.key, plan, {
      session: state.ccSessionId,
      resume,
      resumeTurn,
      units: history.length,
    });

    const sdkOptions: Options = {
      ...setup(resumeTurn ? { text: prompt?.text } : undefined),
      ...(call.tools.length
        ? { mcpServers: await createToolServer(call.tools, live.onToolCall) }
        : {}),
      ...(resume
        ? { resume: state.ccSessionId }
        : { sessionId: state.ccSessionId }),
    };
    if (live.dead) return;

    // Not spawned by hand: the system prompt reaches the process only after it
    // is up, and a resumed turn that starts earlier goes out with Claude Code's
    // default prompt. The SDK passes --await-initialize to prevent that.
    const stdin = resumeTurn ? undefined : (prompt?.content ?? "Continue.");
    await live.consume(
      sdk.query({ prompt: live.input(stdin), options: sdkOptions }),
    );
  } finally {
    if (live.detached) await dropSession(sdk, state.ccSessionId, cwd);
  }
}

export function streamClaudeCode(
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  const { messages: transcript } = normalizeContext(context);
  const call: Call = {
    systemPrompt: getCurrentSystemPrompt(transcript),
    tools: servable(getCurrentTools(transcript)),
    messages: transcript.filter((message) => message.role !== "system"),
  };
  // A call that must leave the session as it was gets a query of its own.
  const session =
    options?.cacheRetention === "none" || options?.disableContinuation
      ? undefined
      : options?.sessionId;
  const key = session ?? `call-${randomUUID()}`;
  const onEvent = options?.onProviderStreamEvent;
  const observe: StreamObserver | undefined =
    onEvent && ((event) => onEvent(event, model));

  const waiting = queries.get(key);
  if (waiting?.accepts(call.messages)) {
    debug("warm", key, { results: call.messages.length });
    const turn = new Turn(out, model, waiting.offeredTools, observe);
    waiting.deliver(turn, call.messages, options?.signal);
    return out;
  }

  const offeredTools = new Set(call.tools.map((tool) => tool.name));
  const live = new LiveQuery(key, session === undefined, offeredTools);
  queries.set(key, live);
  const turn = new Turn(out, model, offeredTools, observe);
  live.begin(turn, call.messages, options?.signal);

  const oneShot =
    live.detached &&
    !call.tools.length &&
    call.messages.every((message) => message.role === "user");
  live.settled = startQuery(live, waiting, model, call, options, oneShot)
    .catch((error) => live.fail(errorText(error)))
    .finally(() => {
      if (queries.get(key) === live) queries.delete(key);
    });

  return out;
}

export async function stopSession(piSessionId: string): Promise<void> {
  await queries.get(piSessionId)?.stop();
}
