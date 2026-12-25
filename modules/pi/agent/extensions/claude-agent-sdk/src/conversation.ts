import type * as cc from "@anthropic-ai/claude-agent-sdk";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";

type Content = Exclude<cc.SDKUserMessage["message"]["content"], string>;
type Reply = cc.SDKAssistantMessage["message"]["content"];
export type Block = Content[number];

/** A message as the Messages API takes it. */
export interface Message {
  role: "user" | "assistant";
  content: string | Block[];
}

/** One answer, as Claude Code recorded it: pi keeps these in its session. */
export interface Answer {
  /** Claude Code's session. */
  session: string;
  /** The `uuid` of the answer it went on from, unless the session began here. */
  after?: string;
  entries: cc.SessionStoreEntry[];
  /** The entry the answer ends with. */
  uuid: string;
  /** Of the conversation up to and including the answer. */
  digest: string;
}

/** A recorded session, up to the answer to go on from. */
export interface Recorded {
  session: string;
  uuid: string;
  entries: cc.SessionStoreEntry[];
  /** How many messages of the conversation it holds. */
  covers: number;
}

export const ANSWER = "claude-agent-sdk.answer";

const blocks = (content: Message["content"]): Block[] =>
  typeof content === "string" ? [{ type: "text", text: content }] : content;

/** What a message says. pi-ai's cache marks move from request to request and
 *  thinking goes missing when the model changes, but it is the same message. */
function said(content: Message["content"] | Reply): unknown[] {
  if (typeof content === "string") return said(blocks(content));
  return content.flatMap((block): unknown[] => {
    if (block.type === "text") return block.text.trim() ? [block.text] : [];
    if (block.type === "image") return [block.source];
    if (block.type === "tool_use") return [[block.id, block.name, block.input]];
    if (block.type !== "tool_result") return [];
    const { tool_use_id, is_error = false, content = [] } = block;
    return [[tool_use_id, is_error, said(content as Block[])]];
  });
}

export function extend(digest: string, role: string, content: Message["content"] | Reply) {
  const words = said(content);
  if (!words.length) return digest;
  const text = JSON.stringify([digest, role, words]);
  return createHash("sha256").update(text).digest("base64url");
}

/** The digest of the conversation up to each of its messages. */
export function digests(messages: readonly Message[]): string[] {
  let last = "";
  return messages.map(({ role, content }) => (last = extend(last, role, content)));
}

/** The longest beginning of the conversation that ends with a recorded answer. */
export function find(
  branch: readonly SessionEntry[],
  conversation: readonly string[],
): Recorded | undefined {
  const answers = branch.flatMap((entry) =>
    entry.type === "custom" && entry.customType === ANSWER ? [entry.data as Answer] : [],
  );
  const byDigest = new Map(answers.map((answer) => [answer.digest, answer]));
  const covers = conversation.findLastIndex((digest) => byDigest.has(digest)) + 1;
  if (!covers) return undefined;
  const last = byDigest.get(conversation[covers - 1]!)!;

  const byUuid = new Map(answers.map((answer) => [answer.uuid, answer]));
  const recorded = [last];
  for (let { after } = last; after; { after } = recorded[0]!) {
    const before = byUuid.get(after);
    if (!before) return undefined;
    recorded.unshift(before);
  }
  const { session, uuid } = last;
  return { session, uuid, entries: recorded.flatMap(({ entries }) => entries), covers };
}

/** Claude Code sets cache marks of its own, and the API allows only four. */
const unmarked = (message: Message): Message & { content: Block[] } => ({
  role: message.role,
  content: blocks(message.content).map((block) => {
    const { cache_control, ...rest } = block as Block & { cache_control?: unknown };
    return rest as Block;
  }),
});

/** Splits what is not recorded into the past, which ends with the assistant, and
 *  the user's side since then, which is what to answer. */
export function split(messages: readonly Message[]) {
  const rest = messages.map(unmarked);
  const past = rest.splice(0, rest.findLastIndex(({ role }) => role === "assistant") + 1);
  const prompt = rest.flatMap(({ content }) => content);
  if (!prompt.length) prompt.push({ type: "text", text: "Continue from where you left off." });
  return { past, prompt };
}

export const hasPictures = ({ past, prompt }: ReturnType<typeof split>) =>
  [...past.flatMap(({ content }) => content), ...prompt].some(({ type }) => type === "image");

/** The same with the past told in the prompt, for an SDK that takes no history. */
export function told({ past, prompt }: ReturnType<typeof split>): ReturnType<typeof split> {
  if (!past.length) return { past, prompt };
  const text = (text: string): Block => ({ type: "text", text });
  const tell = (block: Block): Block[] => {
    if (block.type === "text" || block.type === "image") return [block];
    if (block.type === "tool_use") {
      const { id, name, input } = block;
      return [text(`<tool_call id="${id}" name="${name}">${JSON.stringify(input)}</tool_call>`)];
    }
    if (block.type !== "tool_result") return [];
    const { tool_use_id, is_error, content = [] } = block;
    return [
      text(`<tool_result id="${tool_use_id}"${is_error ? ' error="true"' : ""}>`),
      ...blocks(content as Message["content"]).flatMap(tell),
      text("</tool_result>"),
    ];
  };
  return {
    past: [],
    prompt: [
      text("This is the conversation so far. You are the assistant in it.\n<conversation>"),
      ...past.flatMap(({ role, content }) => [
        text(`<${role}>`),
        ...content.flatMap(tell),
        text(`</${role}>`),
      ]),
      text("</conversation>\nIt goes on:"),
      ...prompt.flatMap((block) => (block.type === "tool_result" ? tell(block) : [block])),
    ],
  };
}
