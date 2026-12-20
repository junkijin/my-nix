import type {
  SDKAssistantMessage,
  SDKPartialAssistantMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  calculateCost,
  ToolCallArgumentsStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type JsonObject,
  type Model,
} from "@earendil-works/pi-ai";
import { fallbackCost } from "./cc.ts";
import { isNarration, SYNTHETIC_MODEL } from "./convert.ts";

type Block = AssistantMessage["content"][number];
type StreamEvent = SDKPartialAssistantMessage["event"];
type ApiMessage = SDKAssistantMessage["message"];

type Usage =
  | ApiMessage["usage"]
  | Extract<StreamEvent, { type: "message_delta" }>["usage"];

export type StreamObserver = (event: StreamEvent) => void | Promise<void>;

const kindOf = (block: Block) =>
  block.type === "toolCall" ? "toolcall" : block.type;

const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A progress update, shown and recorded as the text it is. It keeps its
 *  signature so that convert.ts can send back the block Claude sent. */
function narration(
  thinking: string | undefined,
  signature: string | undefined,
): Block | undefined {
  return thinking?.trim() && isNarration(signature)
    ? { type: "text", text: thinking, textSignature: signature }
    : undefined;
}

export class Turn {
  readonly output: AssistantMessage;
  ended = false;
  toolCalls: string[] = [];

  private started = false;
  private open = new Map<
    number,
    { block: Block; args?: ToolCallArgumentsStream }
  >();
  private messageStart = 0;
  private streamId: string | undefined;
  private streamed = new Set<string>();
  private fallbackId: string | undefined;
  private refusalExplanation: string | null | undefined;
  private pricedAs: Model<Api>;

  private stream: AssistantMessageEventStream;
  private model: Model<Api>;
  private offeredTools: ReadonlySet<string>;
  readonly observe: StreamObserver | undefined;

  constructor(
    stream: AssistantMessageEventStream,
    model: Model<Api>,
    offeredTools: ReadonlySet<string>,
    observe?: StreamObserver,
  ) {
    this.stream = stream;
    this.model = model;
    this.pricedAs = model;
    this.offeredTools = offeredTools;
    this.observe = observe;
    this.output = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };
  }

  private get content(): Block[] {
    return this.output.content;
  }

  private push(event: AssistantMessageEvent): void {
    if (!this.started) {
      this.started = true;
      this.stream.push({ type: "start", partial: this.output });
    }
    this.stream.push(event);
  }

  private pushStart(contentIndex: number, block: Block): void {
    const type = `${kindOf(block)}_start` as const;
    this.push({ type, contentIndex, partial: this.output });
  }

  private pushDelta(contentIndex: number, block: Block, delta: string): void {
    const type = `${kindOf(block)}_delta` as const;
    this.push({ type, contentIndex, delta, partial: this.output });
  }

  private pushEnd(contentIndex: number, block: Block): void {
    const partial = this.output;
    if (block.type === "toolCall")
      return this.push({
        type: "toolcall_end",
        contentIndex,
        toolCall: block,
        partial,
      });
    const type = `${block.type}_end` as const;
    const content = block.type === "text" ? block.text : block.thinking;
    this.push({ type, contentIndex, content, partial });
  }

  private pushWhole(contentIndex: number, block: Block): void {
    this.pushStart(contentIndex, block);
    if (block.type === "text") this.pushDelta(contentIndex, block, block.text);
    else if (block.type === "thinking" && !block.redacted)
      this.pushDelta(contentIndex, block, block.thinking);
    this.pushEnd(contentIndex, block);
  }

  /** Claude Code answers a call to a tool we do not serve by itself, and never
   *  waits for pi to run it. */
  private piBlock(block: ApiMessage["content"][number]): Block | undefined {
    switch (block.type) {
      case "text":
        return { type: "text", text: block.text };
      case "thinking":
        return (
          narration(block.thinking, block.signature) ?? {
            type: "thinking",
            thinking: block.thinking ?? "",
            thinkingSignature: block.signature ?? "",
          }
        );
      case "redacted_thinking":
        return {
          type: "thinking",
          thinking: "",
          thinkingSignature: block.data ?? "",
          redacted: true,
        };
      case "tool_use":
        if (!this.offeredTools.has(block.name)) return undefined;
        return {
          type: "toolCall",
          id: block.id,
          name: block.name,
          arguments: isJsonObject(block.input) ? block.input : {},
        };
    }
    return undefined;
  }

  private usage(usage: Usage | null | undefined): void {
    if (!usage) return;

    const u = this.output.usage;
    u.input = usage.input_tokens ?? u.input;
    u.output = usage.output_tokens ?? u.output;
    u.cacheRead = usage.cache_read_input_tokens ?? u.cacheRead;
    u.cacheWrite = usage.cache_creation_input_tokens ?? u.cacheWrite;
    // message_delta carries it too, though the SDK types it on message_start only.
    const creation = "cache_creation" in usage ? usage.cache_creation : null;
    if (creation?.ephemeral_1h_input_tokens != null)
      u.cacheWrite1h = creation.ephemeral_1h_input_tokens;
    if (usage.output_tokens_details?.thinking_tokens != null)
      u.reasoning = usage.output_tokens_details.thinking_tokens;

    u.totalTokens = u.input + u.output + u.cacheRead + u.cacheWrite;
    calculateCost(this.pricedAs, u);
  }

  private answeredBy(responseModel: string | undefined): void {
    if (!responseModel || responseModel === this.model.id) return;
    this.output.responseModel = responseModel;

    const cost = fallbackCost(this.model, responseModel);
    this.pricedAs = cost
      ? { ...this.model, id: responseModel, cost }
      : this.model;
  }

  private stopped(
    reason: string | null | undefined,
    explanation: string | null | undefined,
  ): void {
    if (!reason) return;
    this.output.rawStopReason = reason;
    this.refusalExplanation = explanation;
  }

  /** What a stalled message left is replaced by its retry or by its whole delivery. */
  private beginMessage(
    id: string | undefined,
    streaming: boolean,
    replace: boolean,
  ): void {
    if (replace) this.dropUnfinished(this.messageStart);
    this.messageStart = this.content.length;
    this.streamId = streaming ? id : undefined;
    this.fallbackId = streaming ? undefined : id;
    this.toolCalls = [];
    this.output.responseId ??= id;
  }

  private dropUnfinished(from = this.content.length): void {
    const unfinished = new Set(
      [...this.open.values()].map((entry) => entry.block),
    );
    this.output.content = this.content.filter(
      (block, index) => index < from && !unfinished.has(block),
    );
    this.open.clear();
  }

  streamEvent(event: StreamEvent): void {
    if (this.ended) return;

    switch (event.type) {
      case "message_start":
        // A second start with blocks still open is Claude Code retrying a stalled stream.
        this.beginMessage(event.message?.id, true, this.open.size > 0);
        this.answeredBy(event.message?.model);
        this.usage(event.message?.usage);
        return;

      case "content_block_start": {
        const block = this.piBlock(event.content_block);
        if (!block) return;
        this.content.push(block);
        const args =
          block.type === "toolCall" ? new ToolCallArgumentsStream() : undefined;
        this.open.set(event.index, { block, args });
        this.pushStart(this.content.length - 1, block);
        return;
      }

      case "content_block_delta": {
        const { block, args } = this.open.get(event.index) ?? {};
        if (!block) return;
        const index = this.content.indexOf(block);
        const delta = event.delta;

        if (delta.type === "text_delta" && block.type === "text") {
          block.text += delta.text;
          this.pushDelta(index, block, delta.text);
        } else if (
          delta.type === "thinking_delta" &&
          block.type === "thinking"
        ) {
          block.thinking += delta.thinking;
          this.pushDelta(index, block, delta.thinking);
        } else if (
          delta.type === "signature_delta" &&
          block.type === "thinking"
        )
          block.thinkingSignature =
            (block.thinkingSignature ?? "") + delta.signature;
        else if (
          delta.type === "input_json_delta" &&
          block.type === "toolCall" &&
          args
        ) {
          block.arguments = args.append(delta.partial_json ?? "");
          this.pushDelta(index, block, delta.partial_json ?? "");
        }
        return;
      }

      case "content_block_stop": {
        const { block, args } = this.open.get(event.index) ?? {};
        if (!block) return;
        this.open.delete(event.index);
        const index = this.content.indexOf(block);

        // A progress update streams as thinking until its signature, which
        // comes last; then text takes its place.
        const note =
          block.type === "thinking" &&
          narration(block.thinking, block.thinkingSignature);
        if (note) {
          this.content[index] = note;
          return this.pushWhole(index, note);
        }
        if (block.type === "toolCall") {
          if (args?.text) Object.assign(block, args.finish());
          this.toolCalls.push(block.id);
        }
        this.pushEnd(index, block);
        return;
      }

      case "message_delta":
        this.stopped(
          event.delta?.stop_reason,
          event.delta?.stop_details?.explanation,
        );
        this.usage(event.usage);
        return;

      case "message_stop":
        if (this.streamId) this.streamed.add(this.streamId);
        this.dropUnfinished();

        // Claude Code would go on to tell the model to resume and ask again,
        // several times.
        if (this.output.rawStopReason === "max_tokens") return this.finish();
        if (this.toolCalls.length) this.endForTools();
        return;
    }
  }

  /** Normally an echo of what was just streamed. When Claude Code gave up on a
   *  stalled stream it is the only delivery: the message arrives whole, one
   *  block at a time, under a new id. */
  assistant(message: ApiMessage): void {
    const id: string | undefined = message?.id;
    if (
      this.ended ||
      !id ||
      message.model === SYNTHETIC_MODEL ||
      id === this.streamId ||
      this.streamed.has(id)
    )
      return;

    if (id !== this.fallbackId) this.beginMessage(id, false, true);
    this.answeredBy(message.model);
    this.usage(message.usage);
    this.stopped(message.stop_reason, message.stop_details?.explanation);

    for (const apiBlock of message.content ?? []) {
      const block = this.piBlock(apiBlock);
      if (!block) continue;
      this.content.push(block);
      if (block.type === "toolCall") this.toolCalls.push(block.id);
      this.pushWhole(this.content.length - 1, block);
    }
  }

  /** A message that arrived without a stream has no message_stop to end the
   *  turn on; Claude Code calling the tool is the only sign it is complete. A
   *  streamed message is different: Claude Code calls its tools while later
   *  blocks are still arriving. */
  arrivedWhole(id: string): boolean {
    return this.fallbackId !== undefined && this.toolCalls.includes(id);
  }

  endForTools(): void {
    this.end("toolUse");
  }

  /** Refusals are worded as pi-ai words them for Anthropic's API. */
  finish(resultText?: string): void {
    if (this.ended) return;
    const stop = this.output.rawStopReason;
    if (stop === "refusal")
      return this.fail(
        this.refusalExplanation || "The model refused to complete the request",
      );
    if (stop === "sensitive")
      return this.fail("Provider stopped with: sensitive");

    this.dropUnfinished();
    if (!this.content.length && resultText)
      this.content.push({ type: "text", text: resultText });
    this.end(stop === "max_tokens" ? "length" : "stop");
  }

  fail(message: string, aborted = false): void {
    this.end(aborted ? "aborted" : "error", message);
  }

  private end(
    reason: "stop" | "length" | "toolUse" | "error" | "aborted",
    errorMessage?: string,
  ): void {
    if (this.ended) return;
    if (reason !== "toolUse") this.dropUnfinished();
    this.output.stopReason = reason;
    if (errorMessage !== undefined) this.output.errorMessage = errorMessage;
    this.ended = true;
    this.push(
      reason === "error" || reason === "aborted"
        ? { type: "error", reason, error: this.output }
        : { type: "done", reason, message: this.output },
    );
    this.stream.end();
  }
}
