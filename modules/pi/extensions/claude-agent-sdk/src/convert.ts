// One vocabulary for both sides of the comparison.
//
// pi's messages and Claude Code's records are each read into the same two unit
// kinds: a user unit (consecutive user messages, which the API merges anyway)
// and a step (one assistant message with the results of its tool calls). A step
// is atomic, so any boundary between units is a place the conversation can be
// cut without leaving a tool call unanswered.
import { createHash } from "node:crypto";
import type {
  AssistantMessage,
  Message,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type {
  Block,
  Draft,
  Entry,
  ImageBlock,
  TextBlock,
  ToolResultBlock,
} from "./transcript.ts";

export const PROVIDER = "claude-agent-sdk";
/** Claude Code offers the server's tools under their own names (see CLAUDE_AGENT_SDK_MCP_NO_PREFIX in cc.ts). */
export const MCP_SERVER = "pi";

/** What Claude Code tells the model when it resumes a session that ends at a
 *  tool result and we gave it nothing else to say. Not part of pi's history. */
export const RESUME_NOTE = "Continue from where you left off.";

/** The model of a message Claude Code writes for itself, such as an error it also reports as the result. */
export const SYNTHETIC_MODEL = "<synthetic>";

/** Claude Code saves each image it is given and tells the model where. Also not part of pi's history. */
const IMAGE_NOTE = /^\[Image: source: [^\]]*\]$/;
const isImageNote = (block: Block | ResultContent) =>
  block.type === "text" && IMAGE_NOTE.test(block.text);

export interface ToolResult {
  text: string;
  isError: boolean;
  block: ToolResultBlock;
}
/** What a tool result holds when it is not plain text. */
type ResultContent = Exclude<
  ToolResultBlock["content"],
  string | undefined
>[number];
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
  text: string;
  calls: string[];
  results: Map<string, ToolResult>;
  blocks: Block[];
}
export type Unit = UserUnit | Step;
export type Recorded = Unit & { lastEntryIndex: number };

const sanitizeId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_");

type MediaType = Extract<
  ImageBlock["source"],
  { type: "base64" }
>["media_type"];
const MEDIA_TYPES = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
] as const satisfies readonly MediaType[];

/** The image's type if the API takes it. One it refuses would fail this call
 *  and every later one, since the history is sent again each time. */
const mediaType = (mimeType: string): MediaType | undefined =>
  MEDIA_TYPES.find((type) => type === mimeType);
const unsupportedImageNote = (mimeType: string) =>
  `[unsupported image: ${mimeType}]`;

function contentBlocks(
  content: UserMessage["content"],
): (TextBlock | ImageBlock)[] {
  if (typeof content === "string")
    return content ? [{ type: "text", text: content }] : [];
  const blocks: (TextBlock | ImageBlock)[] = [];
  for (const block of content ?? []) {
    if (block.type === "text" && block.text)
      blocks.push({ type: "text", text: block.text });
    else if (block.type === "image" && block.data && block.mimeType) {
      const media_type = mediaType(block.mimeType);
      blocks.push(
        media_type
          ? {
              type: "image",
              source: { type: "base64", media_type, data: block.data },
            }
          : { type: "text", text: unsupportedImageNote(block.mimeType) },
      );
    }
  }
  return blocks;
}

const textOf = (blocks: readonly (Block | ResultContent)[]) =>
  blocks
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
const imagesIn = (blocks: readonly Block[]) =>
  blocks.filter((b) => b.type === "image").length;

function userUnit(blocks: Block[]): UserUnit {
  const text = textOf(blocks);
  const images = imagesIn(blocks);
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
    if (block.type === "text" && block.text)
      blocks.push({ type: "text", text: block.text });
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

function toolResult(message: ToolResultMessage): ToolResult {
  const blocks = contentBlocks(message.content);
  const placeholder: TextBlock = {
    type: "text",
    text: message.isError ? "Tool failed with no output" : "(no output)",
  };
  const content = blocks.length ? blocks : [placeholder];
  return {
    text: textOf(blocks),
    isError: Boolean(message.isError),
    block: {
      tool_use_id: sanitizeId(message.toolCallId),
      type: "tool_result",
      content,
      ...(message.isError ? { is_error: true } : {}),
    },
  };
}

/** pi's history as units. Follows pi-ai's own replay rules: an assistant
 *  message that ended in an error or abort is not part of the conversation, and
 *  neither is a tool result with no call to answer. */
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
        text: textOf(blocks),
        calls: blocks.filter((b) => b.type === "tool_use").map((b) => b.id),
        results: new Map(),
        blocks,
      };
      units.push(step);
    } else if (message.role === "toolResult") {
      const id = sanitizeId(message.toolCallId);
      if (step?.calls.includes(id) && !step.results.has(id))
        step.results.set(id, toolResult(message));
    }
  }
  // The API rejects a tool call left unanswered.
  for (const unit of units) {
    if (unit.kind !== "step") continue;
    for (const id of unit.calls) {
      if (!unit.results.has(id))
        unit.results.set(id, {
          text: "",
          isError: true,
          block: {
            tool_use_id: id,
            type: "tool_result",
            content: [{ type: "text", text: "[no tool result recorded]" }],
            is_error: true,
          },
        });
    }
  }
  return units;
}

function resultText(content: ToolResultBlock["content"]): string {
  if (typeof content === "string") return content;
  return Array.isArray(content)
    ? textOf(content.filter((block) => !isImageNote(block)))
    : "";
}

/** A session file as units. Records that are neither side of the conversation
 *  (attachments, bookkeeping, Claude Code's own resume note) are passed over. */
export function recordedUnits(entries: readonly Entry[]): Recorded[] {
  const units: Recorded[] = [];
  let step: (Step & { lastEntryIndex: number }) | undefined;
  for (const [index, entry] of entries.entries()) {
    if (entry.isSidechain || !entry.message) continue;
    const content = entry.message.content;
    if (entry.type === "assistant") {
      if (entry.message.model === SYNTHETIC_MODEL) continue;
      // An entry without an id is a step of its own kind: pi has none to match it.
      const id = entry.message.id ?? "";
      const blocks: Block[] = Array.isArray(content) ? content : [];
      if (step && step.id === id && step.results.size === 0) {
        step.blocks.push(...blocks);
        step.lastEntryIndex = index;
      } else {
        step = {
          kind: "step",
          id,
          model: entry.message.model ?? "",
          text: "",
          calls: [],
          results: new Map(),
          blocks: [...blocks],
          lastEntryIndex: index,
        };
        units.push(step);
      }
      step.text = textOf(step.blocks);
      step.calls = step.blocks
        .filter((b) => b.type === "tool_use")
        .map((b) => b.id);
    } else if (entry.type === "user") {
      const blocks: Block[] =
        typeof content === "string"
          ? [{ type: "text", text: content }]
          : Array.isArray(content)
            ? content
            : [];
      const results = blocks.filter((b) => b.type === "tool_result");
      for (const block of results) {
        if (
          !step?.calls.includes(block.tool_use_id) ||
          step.results.has(block.tool_use_id)
        )
          continue;
        step.results.set(block.tool_use_id, {
          text: resultText(block.content),
          isError: Boolean(block.is_error),
          block,
        });
        step.lastEntryIndex = index;
      }
      const rest = blocks.filter((b) => b.type !== "tool_result");
      if (!rest.length) continue;
      if (
        entry.isMeta &&
        (textOf(rest) === RESUME_NOTE || rest.every(isImageNote))
      )
        continue;
      units.push({ ...userUnit(rest), lastEntryIndex: index });
      step = undefined;
    }
  }
  return units;
}

const callNames = (step: Step) =>
  step.blocks
    .filter((block) => block.type === "tool_use")
    .map((block) => block.name)
    .join();

/** Whether Claude Code holds what pi holds. Tool results are compared loosely
 *  where Claude Code is known to store its own rendering: a placeholder for an
 *  empty result, and a preview plus a file path for an oversized one. */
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
  if (
    pi.id !== recorded.id ||
    pi.text !== recorded.text ||
    pi.calls.join() !== recorded.calls.join() ||
    callNames(pi) !== callNames(recorded)
  )
    return false;
  return pi.calls.every((id) => {
    const ours = pi.results.get(id);
    const theirs = recorded.results.get(id);
    return (
      ours !== undefined &&
      theirs !== undefined &&
      ours.isError === theirs.isError &&
      (ours.text === theirs.text ||
        ours.text === "" ||
        theirs.text.startsWith("<persisted-output>"))
    );
  });
}

export function importUnits(draft: Draft, units: readonly Unit[]): void {
  for (const unit of units) {
    if (unit.kind === "user") draft.user(unit.content);
    else {
      draft.assistant(unit.id, unit.model, unit.blocks);
      // piUnits answers every call, with a placeholder where pi has no result.
      const results = unit.calls.flatMap(
        (id) => unit.results.get(id)?.block ?? [],
      );
      if (results.length) draft.user(results);
    }
  }
}

/** A pi tool result as the MCP reply Claude Code is waiting for. */
export function mcpResult(message: ToolResultMessage): CallToolResult {
  const content: CallToolResult["content"] = [];
  for (const block of message.content) {
    if (block.type === "text" && block.text)
      content.push({ type: "text", text: block.text });
    else if (block.type === "image" && block.data && block.mimeType)
      // The same substitution as in the history, so that what Claude Code
      // records of this result is what pi's history will be read as.
      content.push(
        mediaType(block.mimeType)
          ? { type: "image", data: block.data, mimeType: block.mimeType }
          : { type: "text", text: unsupportedImageNote(block.mimeType) },
      );
  }
  return {
    content: content.length ? content : [{ type: "text", text: "" }],
    ...(message.isError ? { isError: true } : {}),
  };
}
