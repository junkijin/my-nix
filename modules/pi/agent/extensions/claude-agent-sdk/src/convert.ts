// pi's history is turned into transcript entries, and both it and Claude
// Code's transcript are compared in units: a user message, or a step (an
// assistant message with the results of its tool calls), so the conversation
// can be cut between any two without leaving a tool call unanswered.
//
// Claude Code documents how to resume a transcript, not what an entry in it
// looks like. What is relied on here: `user` and `assistant` entries carry an
// API message, and they chain to each other and to the attachments between
// them by `parentUuid`. Claude Code resumes from the entry stamped latest.
import type * as cc from "@anthropic-ai/claude-agent-sdk";
import * as ai from "@earendil-works/pi-ai/compat";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createHash, randomUUID } from "node:crypto";

export const PROVIDER = "claude-agent-sdk";

/** The model of Claude Code's own messages, such as an error it also reports as the result. */
export const SYNTHETIC_MODEL = "<synthetic>";

/** What Claude Code tells the model when it resumes a session that ends at a
 *  tool result and we gave it nothing else to say. */
const RESUME_NOTE = "Continue from where you left off.";

/** The answer Claude Code invents for a message left without one, when the
 *  next is sent. */
const NO_REPLY = "No response requested.";

/** Nothing reads it back. */
const CC_VERSION = "2.1.321";

/** Field 8, 9 bytes long, holding `narration`. */
const NARRATION = Buffer.from("\x42\x09narration", "latin1");

const NO_RESULT = "[no tool result recorded]";
/** What pi's history holds for an empty result, which Claude Code records in
 *  its own way. */
const NO_OUTPUT = ["(no output)", "Tool failed with no output", NO_RESULT, ""];

const MEDIA_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
type MediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

type UserContent = cc.SDKUserMessage["message"]["content"];
export type Block = Exclude<UserContent, string>[number];
export type Content = string | Block[];
type Result = Extract<Block, { type: "tool_result" }>;
type Image = Extract<Block, { type: "image" }>;
type ToolUse = Extract<Block, { type: "tool_use" }>;
type Text = { type: "text"; text: string };
export type Entry = cc.SessionStoreEntry & {
  isSidechain?: boolean;
  isMeta?: boolean;
  attachment?: { type: string; [key: string]: unknown };
  message?: {
    id?: string;
    model?: string;
    content?: Content;
    [key: string]: unknown;
  };
};

const text = (text: string): Text => ({ type: "text", text });

/** Without the notes where Claude Code tells the model it saved an image. */
const textOf = (content: string | { type: string; text?: unknown }[]) =>
  typeof content === "string"
    ? content
    : content
        .flatMap((b) => (b.type === "text" && !isImageNote(b) ? [b.text] : []))
        .join("\n");

export const toolUses = (content?: Content) =>
  Array.isArray(content)
    ? content.filter((b): b is ToolUse => b.type === "tool_use")
    : [];

const sanitizeId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_");

const isChainLink = (entry: Entry): entry is Entry & { uuid: string } =>
  !!entry.uuid &&
  ["user", "assistant", "attachment", "system"].includes(entry.type);

/** Claude Code saves each image it is given and tells the model where. */
const isImageNote = (b: { type: string; text?: unknown }) =>
  b.type === "text" && /^\[Image: source: [^\]]*\]$/.test(String(b.text));

/** A change to the system prompt or the tools. Claude Code sends the text of an
 *  attachment it does not know as a system message, in the place it has. */
const UPDATE = `${PROVIDER}.update`;
const isUpdate = ({ attachment }: Entry) => attachment?.type === UPDATE;

function update(message: ai.SystemMessage): Entry {
  const { toolsAdded = [], toolsRemoved = [] } = message;
  const replaced = new Set(toolsAdded.map(({ name }) => name));
  const content = [
    ai.renderSystemMessageUpdate(message),
    ...toolsRemoved
      .filter(({ name }) => !replaced.has(name))
      .map(({ name }) => `Removed tool "${name}".`),
    ...toolsAdded.map((t) => `Updated tool "${t.name}":\n\n${t.description}`),
  ];
  const text = content.filter(Boolean).join("\n\n");
  return {
    type: "attachment",
    attachment: { type: UPDATE, text },
    rendered: [{ content: text }],
    renderedRole: "system",
  };
}

/** How many messages the leading prompt and tool list stand for. As in pi-ai's
 *  own provider, later changes to them go where they were made, which keeps
 *  the prompt cache, if the model takes that. Claude Code can only list a new
 *  tool, or a new schema, up front. */
export function leading(messages: readonly ai.Message[], inPlace = false) {
  let end = 0;
  messages.forEach((message, i) => {
    if (message.role !== "system") return;
    const listed = ai
      .getCurrentTools(messages.slice(0, end))
      .map((tool) => JSON.stringify([tool.name, tool.parameters]));
    const isListed = ({ name, parameters }: ai.Tool) =>
      listed.includes(JSON.stringify([name, parameters]));
    if (!end || !inPlace || !(message.toolsAdded ?? []).every(isListed))
      end = i + 1;
  });
  return end;
}

/** What Claude Code tells the model by itself around a user message:
 *  attachments, such as the user's email address, where it saved the images,
 *  and NO_REPLY. */
const isNote = ({ type, isMeta, message }: Entry) => {
  const said = message && textOf(message.content ?? "");
  return (
    type === "attachment" ||
    (!!isMeta && said === "") ||
    (message?.model === SYNTHETIC_MODEL && said === NO_REPLY)
  );
};

/** Notes as the pi session keeps them, with the message they belong to. */
export type Notes = { after: string; notes: Entry[] };

/** The notes among new entries. In a tool's result, one follows each image. */
export function* notesIn(entries: Entry[], asked?: ai.Message) {
  if (asked?.role === "user")
    yield { after: `user:${asked.timestamp}`, notes: entries.filter(isNote) };
  for (const { message } of entries)
    for (const b of Array.isArray(message?.content) ? message.content : [])
      if (b.type === "tool_result" && Array.isArray(b.content)) {
        const notes = b.content.filter(isImageNote) as Text[];
        yield { after: `tool:${b.tool_use_id}`, notes };
      }
}

/** Claude 5 models send the notes they write for the user between tool calls
 *  (progress updates) as signed thinking blocks, which summarized thinking
 *  cannot tell from reasoning. Only the signature can: field 2 → 1 → 8 of the
 *  protobuf names the block kind, `narration` for a note. Undocumented; if it
 *  moves, the notes show as thinking again. */
export const isNarration = (signature?: string): signature is string =>
  !!signature && Buffer.from(signature, "base64").includes(NARRATION);

/** Text and the images the API takes. An image it refuses would fail this call
 *  and every later one, since the history is sent again each time. */
function piContent<I>(
  content: ai.UserMessage["content"],
  image: (data: string, mediaType: MediaType) => I,
): (Text | I)[] {
  const blocks = typeof content === "string" ? [text(content)] : content;
  return blocks.flatMap((b): (Text | I)[] => {
    if (b.type === "text") return b.text ? [text(b.text)] : [];
    if (!b.data || !b.mimeType) return [];
    if (!MEDIA_TYPES.includes(b.mimeType))
      return [text(`[unsupported image: ${b.mimeType}]`)];
    return [image(b.data, b.mimeType as MediaType)];
  });
}

export const apiContent = (content: ai.UserMessage["content"]) =>
  piContent<Image>(content, (data, media_type) => ({
    type: "image",
    source: { type: "base64", media_type, data },
  }));

export function mcpResult(message: ai.ToolResultMessage): CallToolResult {
  const content = piContent(message.content, (data, mimeType) => ({
    type: "image" as const,
    data,
    mimeType,
  }));
  return {
    content: content.length ? content : [text("")],
    ...(message.isError && { isError: true }),
  };
}

function assistantBlocks(message: ai.AssistantMessage, model: string) {
  // Thinking is replayed only with a signature this account's Claude issued for this model.
  const replay = message.provider === PROVIDER && message.model === model;
  return message.content.flatMap((b): Block[] => {
    // A progress update pi shows as text goes back as the signed block it came as.
    if (b.type === "text" && replay && isNarration(b.textSignature))
      return [
        { type: "thinking", thinking: b.text, signature: b.textSignature },
      ];
    if (b.type === "text") return b.text ? [text(b.text)] : [];
    if (b.type === "toolCall") {
      const input = b.arguments ?? {};
      return [{ type: "tool_use", id: sanitizeId(b.id), name: b.name, input }];
    }
    const signature = replay ? b.thinkingSignature : undefined;
    if (!signature) return [];
    if (b.redacted) return [{ type: "redacted_thinking", data: signature }];
    return [{ type: "thinking", thinking: b.thinking ?? "", signature }];
  });
}

const user = (content: Content): Entry => ({
  type: "user",
  message: { role: "user", content },
});

/** pi's history as Claude Code would record it, with the notes it added, but
 *  not yet chained. Leaves out what pi-ai's own providers leave out when they
 *  replay history. */
export function piEntries(
  messages: readonly ai.Message[],
  model: string,
  notes: ReadonlyMap<string, Entry[]>,
) {
  const entries: Entry[] = [];
  let unanswered: string[] = [];
  const answer = (id: string, isError: boolean, content: Result["content"]) => {
    unanswered = unanswered.filter((call) => call !== id);
    const block: Result = { tool_use_id: id, type: "tool_result", content };
    entries.push(user([isError ? { ...block, is_error: true } : block]));
  };
  // The API rejects a tool call left unanswered.
  const answerAll = () =>
    unanswered.forEach((id) => answer(id, true, [text(NO_RESULT)]));

  for (const [i, message] of messages.entries()) {
    if (message.role === "system") entries.push(update(message));
    else if (message.role === "toolResult") {
      const id = sanitizeId(message.toolCallId);
      const saved = [...(notes.get(`tool:${id}`) ?? [])] as Text[];
      const blocks = apiContent(message.content).flatMap((b) =>
        b.type === "image" ? [b, ...saved.splice(0, 1)] : [b],
      );
      const empty = text(NO_OUTPUT[message.isError ? 1 : 0]!);
      if (unanswered.includes(id))
        answer(id, message.isError, blocks.length ? blocks : [empty]);
    } else if (message.role === "user") {
      answerAll();
      const blocks = apiContent(message.content);
      const images = blocks.some((b) => b.type === "image");
      // Of messages sent together, the last is the one the notes came with.
      const together = messages[i + 1]?.timestamp === message.timestamp;
      const own = (!together && notes.get(`user:${message.timestamp}`)) || [];
      entries.push(
        ...own.filter(({ type }) => type === "assistant"),
        user(images ? blocks : textOf(blocks) || "[empty]"),
        ...own.filter(({ type }) => type !== "assistant"),
      );
    } else if (message.role === "assistant") {
      const failed = ["error", "aborted"].includes(message.stopReason);
      const content = failed ? [] : assistantBlocks(message, model);
      if (!content.length) continue;
      answerAll();
      unanswered = toolUses(content).map((b) => b.id);
      const hash = createHash("sha256").update(JSON.stringify(content));
      entries.push({
        type: "assistant",
        message: {
          model: message.model,
          id:
            message.responseId ?? `msg_imp_${hash.digest("hex").slice(0, 24)}`,
          type: "message",
          role: "assistant",
          content,
          stop_reason: unanswered.length ? "tool_use" : "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      });
    }
  }
  answerAll();
  return entries;
}

interface Unit {
  /** A step's message id. */
  id?: string;
  blocks: Block[];
  results: Map<string, { text: string; isError: boolean }>;
  /** The index of its last entry. */
  end: number;
}

function units(entries: readonly Entry[]): Unit[] {
  const units: Unit[] = [];
  entries.forEach((entry, end) => {
    const { type, message, isSidechain, isMeta } = entry;
    const last = units.at(-1);
    if (isSidechain || message?.model === SYNTHETIC_MODEL) return;
    if (isUpdate(entry)) {
      const blocks = [text(String(entry.attachment?.text))];
      units.push({ blocks, results: new Map(), end });
      return;
    }
    if (last && isNote(entry)) last.end = end;
    if (!message || isNote(entry)) return;
    const content = message.content ?? [];
    const blocks = typeof content === "string" ? [text(content)] : content;
    const step = last?.id === undefined ? undefined : last;

    if (type === "assistant") {
      // Claude Code writes each block of a message as an entry of its own. An
      // id nothing matches stands in for a missing one.
      const id = message.id ?? "";
      if (step?.id !== id || step.results.size)
        units.push({ id, blocks: [...blocks], results: new Map(), end });
      else {
        step.blocks.push(...blocks);
        step.end = end;
      }
    } else if (type === "user") {
      for (const b of blocks) {
        if (b.type !== "tool_result" || !step) continue;
        const result = { text: textOf(b.content ?? ""), isError: !!b.is_error };
        if (!step.results.has(b.tool_use_id))
          step.results.set(b.tool_use_id, result);
        step.end = end;
      }
      const rest = blocks.filter((b) => b.type !== "tool_result");
      const noted = isMeta && textOf(rest) === RESUME_NOTE;
      if (rest.length && !noted)
        units.push({ blocks: rest, results: new Map(), end });
    }
  });
  return units;
}

/** Tool results are compared loosely where Claude Code is known to store its
 *  own rendering: a placeholder for an empty result, and a preview plus a file
 *  path for an oversized one. The tool names count too: a session from when
 *  the tools carried a server prefix is not what pi holds now. */
function same(pi: Unit, recorded: Unit): boolean {
  const key = ({ id, blocks }: Unit) =>
    JSON.stringify([
      id,
      textOf(blocks),
      blocks.filter((b) => b.type === "image").length,
      toolUses(blocks).map((b) => [b.id, b.name]),
    ]);
  return (
    key(pi) === key(recorded) &&
    [...pi.results].every(([id, ours]) => {
      const theirs = recorded.results.get(id);
      return (
        theirs?.isError === ours.isError &&
        (theirs.text === ours.text ||
          NO_OUTPUT.includes(ours.text) ||
          theirs.text.startsWith("<persisted-output>"))
      );
    })
  );
}

/** What of Claude Code's transcript pi's history keeps. Keeping Claude Code's
 *  entries, rather than rewriting them from pi's messages, is what keeps the
 *  prompt cache: they carry context Claude Code attached on the way out that
 *  pi never saw. The transcript may be behind the history (a query that died
 *  never wrote its last step), ahead (an aborted turn pi threw away) or
 *  different (pi compacted, branched or edited). An interrupted turn leaves a
 *  marker such as "[Request interrupted by user]", which pi has nothing to
 *  match, so the match stops before it. Where the comparison is unsure it cuts
 *  earlier, which costs cache and nothing else. `whole` is whether all of the
 *  transcript is kept, `fork` where a copy of what is kept ends, and `rest` the
 *  history after it. */
export function reconcile(recorded: Entry[], history: Entry[]) {
  const [theirs, ours] = [units(recorded), units(history)];
  const matches = (i: number) =>
    !!ours[i] && !!theirs[i] && same(ours[i], theirs[i]);
  let matched = 0;
  while (matches(matched)) matched++;
  let kept = (theirs[matched - 1]?.end ?? -1) + 1;
  const isMessage = (entry: Entry) =>
    ["user", "assistant"].includes(entry.type) || isUpdate(entry);
  while (matched && kept < recorded.length && !isMessage(recorded[kept]!))
    kept++;

  const cut = recorded.slice(0, kept).findLast(isChainLink);
  const last = recorded.findLast(isChainLink);
  return {
    rest: history.slice((ours[matched - 1]?.end ?? -1) + 1),
    whole: matched > 0 && kept === recorded.length,
    fork: cut && (cut === last ? {} : { upToMessageId: cut.uuid }),
  };
}

/** Entries to add after `base`, chained as Claude Code would have written them. */
export function chain(
  base: Entry[],
  rest: Entry[],
  sessionId: string,
  cwd: string,
): Entry[] {
  const stamps = base.map((e) => Date.parse(e.timestamp ?? "") + 1 || 0);
  let clock = Math.max(Date.now(), ...stamps);
  let parentUuid = base.findLast(isChainLink)?.uuid ?? null;
  const [userType, entrypoint, version] = ["external", "sdk-ts", CC_VERSION];
  return rest.map((entry) => {
    const [uuid, timestamp] = [randomUUID(), new Date(clock++).toISOString()];
    const link = { parentUuid, isSidechain: false, uuid, timestamp };
    parentUuid = uuid;
    return {
      ...entry,
      ...link,
      userType,
      entrypoint,
      cwd,
      sessionId,
      version,
      gitBranch: "HEAD",
    };
  });
}
