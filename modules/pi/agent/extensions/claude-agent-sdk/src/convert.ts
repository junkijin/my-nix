// The API merges consecutive user messages anyway. A step carries the results
// of its tool calls, so the conversation can be cut between any two units
// without leaving a tool call unanswered.
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  AssistantMessage,
  Message,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createHash } from "node:crypto";
import type { Entry } from "./transcript.ts";

export type Block = Exclude<
  SDKUserMessage["message"]["content"],
  string
>[number];
type TextBlock = Extract<Block, { type: "text" }>;
type ImageBlock = Extract<Block, { type: "image" }>;
type ToolResultBlock = Extract<Block, { type: "tool_result" }>;
type ResultContent = Exclude<
  ToolResultBlock["content"],
  string | undefined
>[number];
export const PROVIDER = "claude-agent-sdk";

/** The model of Claude Code's own messages, such as an error it also reports as the result. */
export const SYNTHETIC_MODEL = "<synthetic>";

/** What Claude Code tells the model when it resumes a session that ends at a
 *  tool result and we gave it nothing else to say. */
const RESUME_NOTE = "Continue from where you left off.";

/** Claude Code saves each image it is given and tells the model where. */
const isImageNote = (block: Block | ResultContent) =>
  block.type === "text" && /^\[Image: source: [^\]]*\]$/.test(block.text);

interface ToolResult {
  text: string;
  block: ToolResultBlock;
}

export interface UserUnit {
  kind: "user";
  text: string;
  images: number;
  content: string | Block[];
}

export interface Step {
  kind: "step";
  id: string;
  model: string;
  blocks: Block[];
  results: Map<string, ToolResult>;
}

export type Unit = UserUnit | Step;
type Recorded = Unit & { lastEntryIndex: number };

const sanitizeId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_");

const textOf = (blocks: readonly (Block | ResultContent)[]) =>
  blocks
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");

export const toolUses = (blocks: readonly Block[]) =>
  blocks.filter((b) => b.type === "tool_use");

const callsOf = (step: Step) => toolUses(step.blocks).map((b) => b.id);

/** The bytes of the first length-delimited `field` in a protobuf message. */
function protoField(buf: Buffer, field: number): Buffer | undefined {
  let pos = 0;
  const varint = (): number => {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = buf[pos++];
      if (byte === undefined || shift > 49) throw new RangeError("bad varint");
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
  };

  while (pos < buf.length) {
    const key = varint();
    const wire = key % 8;
    if (wire === 0) varint();
    else if (wire === 1) pos += 8;
    else if (wire === 5) pos += 4;
    else if (wire !== 2) return undefined;
    else {
      const length = varint();
      if (pos + length > buf.length) return undefined;
      if (Math.floor(key / 8) === field) return buf.subarray(pos, pos + length);
      pos += length;
    }
  }
  return undefined;
}

/** Claude 5 models send the notes they write for the user between tool calls
 *  (progress updates) as signed thinking blocks, which summarized thinking
 *  cannot tell from reasoning. Only the signature can: field 2 → 1 → 8 of the
 *  protobuf names the block kind, `narration` for a note. Undocumented; if it
 *  moves, the notes show as thinking again. */
export function isNarration(
  signature: string | undefined,
): signature is string {
  if (!signature) return false;
  try {
    let kind: Buffer | undefined = Buffer.from(signature, "base64");
    for (const field of [2, 1, 8]) kind = kind && protoField(kind, field);
    return kind?.toString("utf8") === "narration";
  } catch {
    return false;
  }
}

const MEDIA_TYPES = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
] as const;
type MediaType = (typeof MEDIA_TYPES)[number];

/** Text and the images the API takes. An image it refuses would fail this call
 *  and every later one, since the history is sent again each time. */
function piContent<Image>(
  content: UserMessage["content"],
  image: (data: string, mediaType: MediaType) => Image,
): (TextBlock | Image)[] {
  if (typeof content === "string")
    return content ? [{ type: "text", text: content }] : [];

  const blocks: (TextBlock | Image)[] = [];
  for (const block of content ?? []) {
    if (block.type === "text" && block.text)
      blocks.push({ type: "text", text: block.text });
    else if (block.type === "image" && block.data && block.mimeType) {
      const mediaType = MEDIA_TYPES.find((type) => type === block.mimeType);
      blocks.push(
        mediaType
          ? image(block.data, mediaType)
          : { type: "text", text: `[unsupported image: ${block.mimeType}]` },
      );
    }
  }
  return blocks;
}

const contentBlocks = (
  content: UserMessage["content"],
): (TextBlock | ImageBlock)[] =>
  piContent(content, (data, media_type) => ({
    type: "image",
    source: { type: "base64", media_type, data },
  }));

export function mcpResult(message: ToolResultMessage): CallToolResult {
  const content = piContent(message.content, (data, mimeType) => ({
    type: "image" as const,
    data,
    mimeType,
  }));
  return {
    content: content.length ? content : [{ type: "text", text: "" }],
    ...(message.isError ? { isError: true } : {}),
  };
}

function userUnit(blocks: Block[]): UserUnit {
  const text = textOf(blocks);
  const images = blocks.filter((b) => b.type === "image").length;
  return {
    kind: "user",
    text,
    images,
    content: images ? blocks : text || "[empty]",
  };
}

function assistantBlocks(message: AssistantMessage, model: string): Block[] {
  // Thinking is replayed only with a signature this account's Claude issued for this model.
  const replayThinking =
    message.provider === PROVIDER && message.model === model;

  const blocks: Block[] = [];
  for (const block of message.content) {
    // A progress update pi shows as text goes back as the signed block it came as.
    if (block.type === "text" && block.text)
      blocks.push(
        replayThinking && isNarration(block.textSignature)
          ? {
              type: "thinking",
              thinking: block.text,
              signature: block.textSignature,
            }
          : { type: "text", text: block.text },
      );
    else if (
      block.type === "thinking" &&
      replayThinking &&
      block.thinkingSignature
    ) {
      blocks.push(
        block.redacted
          ? { type: "redacted_thinking", data: block.thinkingSignature }
          : {
              type: "thinking",
              thinking: block.thinking ?? "",
              signature: block.thinkingSignature,
            },
      );
    } else if (block.type === "toolCall") {
      blocks.push({
        type: "tool_use",
        id: sanitizeId(block.id),
        name: block.name,
        input: block.arguments ?? {},
      });
    }
  }
  return blocks;
}

function toolResult(
  id: string,
  text: string,
  isError: boolean | undefined,
  content: ToolResultBlock["content"],
): ToolResult {
  const block: ToolResultBlock = {
    tool_use_id: id,
    type: "tool_result",
    content,
  };
  return { text, block: isError ? { ...block, is_error: true } : block };
}

/** Leaves out what pi-ai's own providers leave out when they replay history. */
export function piUnits(messages: readonly Message[], model: string): Unit[] {
  const units: Unit[] = [];
  let step: Step | undefined;

  for (const message of messages) {
    if (message.role === "user") {
      const blocks = contentBlocks(message.content);
      const last = units.at(-1);
      if (last?.kind === "user") {
        const before: Block[] =
          typeof last.content !== "string"
            ? last.content
            : last.text
              ? [{ type: "text", text: last.text }]
              : [];
        units[units.length - 1] = userUnit([...before, ...blocks]);
      } else units.push(userUnit(blocks));
      step = undefined;
    } else if (message.role === "assistant") {
      if (message.stopReason === "error" || message.stopReason === "aborted")
        continue;
      const blocks = assistantBlocks(message, model);
      if (!blocks.length) continue;

      const id =
        message.responseId ??
        `msg_imp_${createHash("sha256").update(JSON.stringify(blocks)).digest("hex").slice(0, 24)}`;
      step = {
        kind: "step",
        id,
        model: message.model,
        blocks,
        results: new Map(),
      };
      units.push(step);
    } else if (message.role === "toolResult") {
      const id = sanitizeId(message.toolCallId);
      if (!step || !callsOf(step).includes(id) || step.results.has(id))
        continue;
      const blocks = contentBlocks(message.content);
      const empty = message.isError
        ? "Tool failed with no output"
        : "(no output)";
      const content = blocks.length
        ? blocks
        : [{ type: "text" as const, text: empty }];
      step.results.set(
        id,
        toolResult(id, textOf(blocks), message.isError, content),
      );
    }
  }

  // The API rejects a tool call left unanswered.
  for (const unit of units)
    if (unit.kind === "step")
      for (const id of callsOf(unit))
        if (!unit.results.has(id))
          unit.results.set(
            id,
            toolResult(id, "", true, [
              { type: "text", text: "[no tool result recorded]" },
            ]),
          );

  return units;
}

function resultText({ content }: ToolResultBlock): string {
  if (typeof content === "string") return content;
  return Array.isArray(content)
    ? textOf(content.filter((block) => !isImageNote(block)))
    : "";
}

export function recordedUnits(entries: readonly Entry[]): Recorded[] {
  const units: Recorded[] = [];
  let step: (Step & { lastEntryIndex: number }) | undefined;

  for (const [index, entry] of entries.entries()) {
    if (entry.isSidechain || !entry.message) continue;
    const content = entry.message.content;

    if (entry.type === "assistant") {
      if (entry.message.model === SYNTHETIC_MODEL) continue;
      // An id nothing matches.
      const id = entry.message.id ?? "";
      const blocks: Block[] = Array.isArray(content) ? content : [];

      // Claude Code writes each block of a message as an entry of its own.
      if (step?.id === id && !step.results.size) step.blocks.push(...blocks);
      else {
        const model = entry.message.model ?? "";
        step = {
          kind: "step",
          id,
          model,
          blocks: [...blocks],
          results: new Map(),
          lastEntryIndex: index,
        };
        units.push(step);
      }
      step.lastEntryIndex = index;
    } else if (entry.type === "user") {
      const blocks: Block[] =
        typeof content === "string"
          ? [{ type: "text", text: content }]
          : Array.isArray(content)
            ? content
            : [];

      for (const block of blocks) {
        if (block.type !== "tool_result") continue;
        const id = block.tool_use_id;
        if (!step || !callsOf(step).includes(id) || step.results.has(id))
          continue;
        step.results.set(id, { text: resultText(block), block });
        step.lastEntryIndex = index;
      }

      const rest = blocks.filter((b) => b.type !== "tool_result");
      const noted =
        entry.isMeta &&
        (textOf(rest) === RESUME_NOTE || rest.every(isImageNote));
      if (!rest.length || noted) continue;
      units.push({ ...userUnit(rest), lastEntryIndex: index });
      step = undefined;
    }
  }

  return units;
}

/** Tool results are compared loosely where Claude Code is known to store its
 *  own rendering: a placeholder for an empty result, and a preview plus a file
 *  path for an oversized one. */
export function sameUnit(pi: Unit, recorded: Unit): boolean {
  if (pi.kind === "user" || recorded.kind === "user") {
    return (
      pi.kind === "user" &&
      recorded.kind === "user" &&
      pi.text === recorded.text &&
      pi.images === recorded.images
    );
  }

  // The names too: a session from when the tools carried a server prefix is
  // not what pi holds now.
  const names = (step: Step) => toolUses(step.blocks).map((b) => b.name);
  if (
    pi.id !== recorded.id ||
    textOf(pi.blocks) !== textOf(recorded.blocks) ||
    callsOf(pi).join() !== callsOf(recorded).join() ||
    names(pi).join() !== names(recorded).join()
  )
    return false;

  return callsOf(pi).every((id) => {
    const ours = pi.results.get(id);
    const theirs = recorded.results.get(id);
    return (
      ours !== undefined &&
      theirs !== undefined &&
      !ours.block.is_error === !theirs.block.is_error &&
      (ours.text === theirs.text ||
        ours.text === "" ||
        theirs.text.startsWith("<persisted-output>"))
    );
  });
}
