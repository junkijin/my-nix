import type * as cc from "@anthropic-ai/claude-agent-sdk";
import type { StreamOptions } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import * as conversation from "./conversation.ts";
import { type ApiRequest, environment, isolate, queryOptions } from "./settings.ts";

/** Where the answers of a pi session are kept. */
export interface Notebook {
  branch: () => readonly SessionEntry[];
  add: (answer: conversation.Answer) => void;
}

/** By pi's session id. */
export const notebooks = new Map<string, Notebook>();

/** Requests whose process and temporary files are not gone yet. */
export type Running = Map<Promise<void>, AbortController>;

type Reply = cc.SDKAssistantMessage["message"]["content"];

interface Question {
  request: ApiRequest;
  env: Record<string, string | undefined>;
  signal: AbortSignal;
  /** The recorded part of the conversation, if any, and what comes after it. */
  recorded?: conversation.Recorded;
  past: conversation.Message[];
  prompt: conversation.Block[];
  keep?: (answer: Omit<conversation.Answer, "digest">, reply: Reply) => void;
}

/** A `fetch` for the Messages API that has Claude Code make the request. */
export function claudeCode(options: StreamOptions, running: Running): typeof fetch {
  return async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as ApiRequest;
    const env = environment(request, new Headers(init?.headers), options);
    const ending = new AbortController();
    const signals = init?.signal ? [init.signal, ending.signal] : [ending.signal];
    const signal = AbortSignal.any(signals);

    const messages = request.messages.filter((m) => m.role !== "system");
    const digests = conversation.digests(messages);
    const { sessionId = "", cacheRetention, disableContinuation } = options;
    const notebook = cacheRetention === "none" ? undefined : notebooks.get(sessionId);
    const keep: Question["keep"] = (answer, reply) => {
      const asked = digests.at(-1) ?? "";
      const digest = conversation.extend(asked, "assistant", reply);
      if (digest !== asked) notebook?.add({ ...answer, digest });
    };

    const attempt = async (
      recorded?: conversation.Recorded,
      asText = false,
    ): Promise<Response> => {
      signal.throwIfAborted();
      const rest = conversation.split(messages.slice(recorded?.covers ?? 0));
      // Recording a picture, Claude Code tells the model where it is stored. Not
      // recorded, it is part of the past next time, if the SDK takes one.
      const quiet = disableContinuation || (!asText && conversation.hasPictures(rest));
      const answer = new Answer();
      const question: Question = {
        request,
        env,
        signal,
        recorded,
        ...(asText ? conversation.told(rest) : rest),
        ...(notebook && !quiet && { keep }),
      };
      const done = relay(question, answer)
        .catch((error) => answer.fail(signal.aborted ? signal.reason : error))
        .finally(() => running.delete(done));
      running.set(done, ending);
      try {
        return await answer.response.promise;
      } catch (error) {
        if (signal.aborted) throw error;
        // What a later SDK has announced for a prompt that brings its past.
        if (error instanceof TypeError && !asText) return attempt(recorded, true);
        // A recording that cannot be used must not end the conversation.
        if (recorded) return attempt(undefined, asText);
        const message = error instanceof Error ? error.message : String(error);
        return refusal({ status: 400, type: "invalid_request_error", message });
      }
    };
    return attempt(notebook && conversation.find(notebook.branch(), digests));
  };
}

interface Failure {
  status: number;
  type: string;
  message: string;
  headers?: Record<string, string>;
}

const errorEvent = ({ type, message }: Failure) => ({
  type: "error",
  error: { type, message },
});

const refusal = (failure: Failure) => Response.json(errorEvent(failure), failure);

/** How the API ends an answer that the model refuses to give. */
const refusedEvent = (refused: cc.SDKModelRefusalNoFallbackMessage) => ({
  type: "message_delta",
  delta: {
    stop_reason: "refusal",
    stop_details: {
      type: "refusal",
      category: refused.api_refusal_category ?? null,
      explanation: refused.api_refusal_explanation ?? null,
    },
  },
});

/** The answer the way the API gives it. */
class Answer {
  private static encoder = new TextEncoder();
  private body?: ReadableStreamDefaultController<Uint8Array>;
  readonly response = Promise.withResolvers<Response>();

  get begun() {
    return this.body !== undefined;
  }

  begin() {
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (this.body = c) });
    const headers = { "content-type": "text/event-stream" };
    this.response.resolve(new Response(body, { headers }));
  }

  send(
    event:
      | cc.SDKPartialAssistantMessage["event"]
      | ReturnType<typeof errorEvent | typeof refusedEvent>,
  ) {
    const text = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    this.body?.enqueue(Answer.encoder.encode(text));
  }

  end() {
    this.send({ type: "message_stop" });
    this.body?.close();
  }

  refuse(failure: Failure) {
    if (!this.body) return this.response.resolve(refusal(failure));
    this.send(errorEvent(failure));
    this.body.close();
  }

  fail(error: unknown) {
    if (this.body) this.body.error(error);
    else this.response.reject(error);
  }
}

/** Settles the answer's response once the answer begins or the API refuses, and
 *  rejects if Claude Code itself fails before that. */
async function relay(question: Question, answer: Answer) {
  const { request, signal, recorded, past, prompt, keep } = question;
  const sdk = await import("@anthropic-ai/claude-agent-sdk");
  const options = await queryOptions(request);
  const { cwd, env, remove } = await isolate(question.env, recorded);
  const session = recorded?.session ?? randomUUID();
  const entries: cc.SessionStoreEntry[] = [];
  const sessionStore: cc.SessionStore = {
    // It is a file already. The SDK would write another, and leave that when pi
    // quits before it is done.
    load: async () => null,
    append: async ({ subpath }, added) => {
      if (!subpath) entries.push(...added);
    },
  };

  const over = Promise.withResolvers<void>();
  /** Set while Claude Code takes in a message of the past. */
  let taken: (() => void) | undefined;
  async function* input(): AsyncGenerator<cc.SDKUserMessage> {
    for (const message of past) {
      if (message.role === "assistant") {
        yield told(message, request.model);
        continue;
      }
      // Claude Code queues these, so what follows would overtake them.
      const { promise, resolve } = Promise.withResolvers<void>();
      taken = resolve;
      yield { ...user(message.content), shouldQuery: false };
      await promise;
    }
    yield user(prompt);
    // Claude Code reaches the tool server and the hook through its input.
    await over.promise;
  }

  let query: cc.Query | undefined;
  // Closing alone would let the model write on for another two seconds.
  const stop = () => {
    query?.interrupt().catch(() => {});
    query?.close();
  };
  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", stop, { once: true });
    query = sdk.query({
      prompt: input(),
      options: {
        ...options,
        cwd,
        env: { ...env, CLAUDE_CODE_SKIP_PROMPT_HISTORY: keep ? undefined : "1" },
        sessionStore,
        ...(recorded
          ? { resume: session, resumeSessionAt: recorded.uuid }
          : { sessionId: session }),
      },
    });

    const reply: Reply = [];
    /** The entry the reply ends with. */
    let uuid: string | undefined;
    let interfered = false;
    let error: cc.SDKAssistantMessageError | undefined;
    let limit: cc.SDKRateLimitInfo | undefined;

    for await (const message of query) {
      if (message.type === "stream_event") {
        const { event } = message;
        if (event.type === "message_start") {
          // It asks again by itself. What pi asked for is complete.
          if (answer.begun) {
            stop();
            return answer.end();
          }
          answer.begin();
        }
        // Claude Code also ends a stream that broke off, and only then says so.
        if (event.type !== "message_stop") answer.send(event);
      } else if (message.type === "system" && message.subtype === "model_refusal_no_fallback") {
        // Claude Code takes the stop reason out of the stream, and says this instead.
        answer.send(refusedEvent(message));
      } else if (message.type === "assistant") {
        error = message.error;
        if (!answer.begun || error) continue;
        reply.push(...message.message.content);
        uuid = message.uuid;
      } else if (message.type === "user") {
        // It answered a call it could make nothing of. pi will answer it, too.
        interfered = true;
      } else if (message.type === "rate_limit_event") {
        limit = message.rate_limit_info;
      } else if (message.type === "result") {
        if (taken && !message.is_error) {
          taken();
          taken = undefined;
          continue;
        }
        const failure = failureOf(message, error, limit, sdk.USAGE_LIMIT_ERROR_PREFIXES);
        if (failure) {
          // The API may object to what is recorded.
          const suspect = failure.status === 400 && message.terminal_reason !== "prompt_too_long";
          if (recorded && suspect && !answer.begun) throw new Error(failure.message);
          return answer.refuse(failure);
        }
        if (!answer.begun) break;
        const end = entries.findIndex((entry) => entry.uuid === uuid) + 1;
        if (uuid && end && !interfered)
          keep?.({ session, after: recorded?.uuid, entries: entries.slice(0, end), uuid }, reply);
        return answer.end();
      }
    }
    throw new Error("Claude Code ended without an answer");
  } finally {
    signal.removeEventListener("abort", stop);
    over.resolve();
    query?.close();
    await remove();
  }
}

const user = (content: conversation.Message["content"]): cc.SDKUserMessage => ({
  type: "user",
  message: { role: "user", content },
  parent_tool_use_id: null,
});

/** The SDK still takes these in a prompt, though its types do not say so. */
const told = ({ content }: conversation.Message, model: string) =>
  ({
    type: "assistant",
    message: {
      id: `msg_${randomUUID()}`,
      type: "message",
      role: "assistant",
      model,
      content,
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
    parent_tool_use_id: null,
    session_id: "",
    uuid: randomUUID(),
  }) as unknown as cc.SDKUserMessage;

/** What the API answered, from what Claude Code makes of it. */
function failureOf(
  message: cc.SDKResultMessage,
  error: cc.SDKAssistantMessageError | undefined,
  limit: cc.SDKRateLimitInfo | undefined,
  usageLimits: readonly string[],
): Failure | undefined {
  if (message.subtype === "error_during_execution")
    throw new Error(message.errors.join("\n") || "Claude Code failed");
  if (message.subtype !== "success" || !message.is_error) return undefined;

  const { result: text, api_error_status, terminal_reason } = message;
  // Not in the SDK's types.
  const { api_error_type } = message as { api_error_type?: string };
  const signedOut = error === "authentication_failed";
  // Without a status, the connection failed or Claude Code would not ask.
  const status =
    api_error_status ?? (signedOut ? 401 : terminal_reason === "api_error" ? 502 : 400);
  const type =
    api_error_type ??
    (signedOut ? "authentication_error" : status >= 500 ? "api_error" : "invalid_request_error");
  if (!usageLimits.some((prefix) => text.startsWith(prefix)))
    return { status, type, message: text };

  // It takes hours to reset. The words and the header keep pi from trying again.
  const headers: Record<string, string> = { "x-should-retry": "false" };
  if (limit?.resetsAt) {
    const seconds = Math.ceil(limit.resetsAt - Date.now() / 1000);
    headers["retry-after"] = String(Math.max(0, seconds));
  }
  return { status, type, message: `${text} (quota exceeded)`, headers };
}
