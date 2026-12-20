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
  type ToolCall,
} from "@earendil-works/pi-ai";
import { fallbackCost } from "./cc.ts";
import { isNarration, SYNTHETIC_MODEL } from "./convert.ts";

type Block = AssistantMessage["content"][number];
type TextBlock = Extract<Block, { type: "text" }>;

type StreamEvent = SDKPartialAssistantMessage["event"];
type ApiMessage = SDKAssistantMessage["message"];
type StopReason = ApiMessage["stop_reason"];

type UsageUpdate = {
  [
    Count in
      | "input_tokens"
      | "output_tokens"
      | "cache_read_input_tokens"
      | "cache_creation_input_tokens"
  ]?: number | null;
} & {
  cache_creation?: { ephemeral_1h_input_tokens?: number | null } | null;
  output_tokens_details?: { thinking_tokens?: number | null } | null;
};

export type StreamObserver = (event: StreamEvent) => void | Promise<void>;

/** Worded as pi-ai words these stops for Anthropic's API. */
function refusal(
  reason: StopReason | undefined,
  explanation: string | null | undefined,
): string | undefined {
  if (reason === "refusal")
    return explanation || "The model refused to complete the request";
  // Not in the SDK's types yet.
  if ((reason as string | undefined) === "sensitive")
    return "Provider stopped with: sensitive";
  return undefined;
}

const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A progress update, shown and recorded as the text it is. It keeps its
 *  signature so that convert.ts can send back the block Claude sent. */
function narration(
  thinking: string | undefined,
  signature: string | undefined,
): TextBlock | undefined {
  return thinking?.trim() && isNarration(signature)
    ? { type: "text", text: thinking, textSignature: signature }
    : undefined;
}

export function emptyOutput(model: Model<Api>): AssistantMessage {
  return {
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

  private stopReason: StopReason | undefined;
  private refusalExplanation: string | null | undefined;

  private stream: AssistantMessageEventStream;
  private model: Model<Api>;
  private pricedAs: Model<Api>;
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
    this.output = emptyOutput(model);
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

  private pushText(contentIndex: number, text: string): void {
    this.push({ type: "text_start", contentIndex, partial: this.output });
    this.push({
      type: "text_delta",
      contentIndex,
      delta: text,
      partial: this.output,
    });
    this.push({
      type: "text_end",
      contentIndex,
      content: text,
      partial: this.output,
    });
  }

  /** Claude Code answers a call to a tool we do not serve by itself, and never
   *  waits for pi to run it. */
  private piToolName(name: string): string | undefined {
    return this.offeredTools.has(name) ? name : undefined;
  }

  private usage(usage: UsageUpdate | undefined): void {
    if (!usage) return;

    const u = this.output.usage;
    if (usage.input_tokens != null) u.input = usage.input_tokens;
    if (usage.output_tokens != null) u.output = usage.output_tokens;
    if (usage.cache_read_input_tokens != null)
      u.cacheRead = usage.cache_read_input_tokens;
    if (usage.cache_creation_input_tokens != null)
      u.cacheWrite = usage.cache_creation_input_tokens;
    if (usage.cache_creation?.ephemeral_1h_input_tokens != null)
      u.cacheWrite1h = usage.cache_creation.ephemeral_1h_input_tokens;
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
    reason: StopReason | undefined,
    explanation?: string | null,
  ): void {
    if (!reason) return;
    this.stopReason = reason;
    this.refusalExplanation = explanation;
    this.output.rawStopReason = reason;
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

  get endedForTools(): boolean {
    return this.ended && this.output.stopReason === "toolUse";
  }

  get endedAtLimit(): boolean {
    return this.ended && this.output.stopReason === "length";
  }

  streamEvent(event: StreamEvent): void {
    if (this.ended) return;

    switch (event.type) {
      case "message_start":
        // A second start with blocks still open is Claude Code retrying a stalled stream.
        if (this.open.size) this.dropUnfinished(this.messageStart);
        this.messageStart = this.content.length;
        this.streamId = event.message?.id;
        this.fallbackId = undefined;
        this.toolCalls = [];
        this.output.responseId ??= this.streamId;
        this.answeredBy(event.message?.model);
        this.usage(event.message?.usage);
        return;

      case "content_block_start": {
        const start = event.content_block;
        let block: Block | undefined;
        let args: ToolCallArgumentsStream | undefined;
        if (start.type === "text") block = { type: "text", text: "" };
        else if (start.type === "thinking")
          block = { type: "thinking", thinking: "", thinkingSignature: "" };
        else if (start.type === "redacted_thinking")
          block = {
            type: "thinking",
            thinking: "",
            thinkingSignature: start.data ?? "",
            redacted: true,
          };
        else if (start.type === "tool_use") {
          const name = this.piToolName(start.name);
          if (!name) return;
          block = { type: "toolCall", id: start.id, name, arguments: {} };
          args = new ToolCallArgumentsStream();
        }
        if (!block) return;

        this.content.push(block);
        this.open.set(event.index, { block, args });
        this.push({
          type:
            block.type === "toolCall"
              ? "toolcall_start"
              : `${block.type}_start`,
          contentIndex: this.content.length - 1,
          partial: this.output,
        });
        return;
      }

      case "content_block_delta": {
        const entry = this.open.get(event.index);
        if (!entry) return;

        const { block, args } = entry;
        const contentIndex = this.content.indexOf(block);
        const delta = event.delta;

        if (delta.type === "text_delta" && block.type === "text") {
          block.text += delta.text;
          this.push({
            type: "text_delta",
            contentIndex,
            delta: delta.text,
            partial: this.output,
          });
        } else if (
          delta.type === "thinking_delta" &&
          block.type === "thinking"
        ) {
          block.thinking += delta.thinking;
          this.push({
            type: "thinking_delta",
            contentIndex,
            delta: delta.thinking,
            partial: this.output,
          });
        } else if (
          delta.type === "signature_delta" &&
          block.type === "thinking"
        ) {
          block.thinkingSignature =
            (block.thinkingSignature ?? "") + delta.signature;
        } else if (
          delta.type === "input_json_delta" &&
          block.type === "toolCall" &&
          args
        ) {
          block.arguments = args.append(delta.partial_json ?? "");
          this.push({
            type: "toolcall_delta",
            contentIndex,
            delta: delta.partial_json ?? "",
            partial: this.output,
          });
        }
        return;
      }

      case "content_block_stop": {
        const entry = this.open.get(event.index);
        if (!entry) return;
        this.open.delete(event.index);

        const { block, args } = entry;
        const contentIndex = this.content.indexOf(block);
        if (block.type === "text")
          this.push({
            type: "text_end",
            contentIndex,
            content: block.text,
            partial: this.output,
          });
        else if (block.type === "thinking") {
          // Its signature comes last; until then a progress update streams as
          // thinking, and a text_start puts the text in its place.
          const note = narration(block.thinking, block.thinkingSignature);
          if (note) {
            this.content[contentIndex] = note;
            this.pushText(contentIndex, note.text);
          } else
            this.push({
              type: "thinking_end",
              contentIndex,
              content: block.thinking,
              partial: this.output,
            });
        } else if (block.type === "toolCall") {
          if (args?.text) Object.assign(block, args.finish());
          this.toolCalls.push(block.id);
          this.push({
            type: "toolcall_end",
            contentIndex,
            toolCall: block,
            partial: this.output,
          });
        }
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
        if (this.stopReason === "max_tokens") return this.finish();
        if (!this.toolCalls.length) return;
        this.endForTools();
        return;

      default:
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

    if (id !== this.fallbackId) {
      this.dropUnfinished(this.messageStart);
      this.messageStart = this.content.length;
      this.fallbackId = id;
      this.streamId = undefined;
      this.toolCalls = [];
      this.output.responseId ??= id;
    }

    this.answeredBy(message.model);
    this.usage(message.usage);
    this.stopped(message.stop_reason, message.stop_details?.explanation);

    for (const block of message.content ?? []) {
      const contentIndex = this.content.length;
      const note =
        block.type === "thinking"
          ? narration(block.thinking, block.signature)
          : undefined;
      if (note) {
        this.content.push(note);
        this.pushText(contentIndex, note.text);
      } else if (block.type === "text") {
        this.content.push({ type: "text", text: block.text });
        this.pushText(contentIndex, block.text);
      } else if (block.type === "thinking") {
        this.content.push({
          type: "thinking",
          thinking: block.thinking ?? "",
          thinkingSignature: block.signature ?? "",
        });
        this.push({
          type: "thinking_start",
          contentIndex,
          partial: this.output,
        });
        this.push({
          type: "thinking_delta",
          contentIndex,
          delta: block.thinking ?? "",
          partial: this.output,
        });
        this.push({
          type: "thinking_end",
          contentIndex,
          content: block.thinking ?? "",
          partial: this.output,
        });
      } else if (block.type === "redacted_thinking") {
        this.content.push({
          type: "thinking",
          thinking: "",
          thinkingSignature: block.data ?? "",
          redacted: true,
        });
        this.push({
          type: "thinking_start",
          contentIndex,
          partial: this.output,
        });
        this.push({
          type: "thinking_end",
          contentIndex,
          content: "",
          partial: this.output,
        });
      } else if (block.type === "tool_use") {
        const name = this.piToolName(block.name);
        if (!name) continue;

        const toolCall: ToolCall = {
          type: "toolCall",
          id: block.id,
          name,
          arguments: isJsonObject(block.input) ? block.input : {},
        };
        this.content.push(toolCall);
        this.toolCalls.push(block.id);
        this.push({
          type: "toolcall_start",
          contentIndex,
          partial: this.output,
        });
        this.push({
          type: "toolcall_end",
          contentIndex,
          toolCall,
          partial: this.output,
        });
      }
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
    if (this.ended) return;
    this.output.stopReason = "toolUse";
    this.end({ type: "done", reason: "toolUse", message: this.output });
  }

  finish(resultText?: string): void {
    if (this.ended) return;
    const refused = refusal(this.stopReason, this.refusalExplanation);
    if (refused) return this.fail(refused);

    this.dropUnfinished();
    if (!this.content.length && resultText)
      this.content.push({ type: "text", text: resultText });

    const reason = this.stopReason === "max_tokens" ? "length" : "stop";
    this.output.stopReason = reason;
    this.end({ type: "done", reason, message: this.output });
  }

  fail(message: string, aborted = false): void {
    if (this.ended) return;
    this.dropUnfinished();

    const reason = aborted ? "aborted" : "error";
    this.output.stopReason = reason;
    this.output.errorMessage = message;
    this.end({ type: "error", reason, error: this.output });
  }

  private end(
    event: Extract<AssistantMessageEvent, { type: "done" | "error" }>,
  ): void {
    this.ended = true;
    this.push(event);
    this.stream.end();
  }
}
