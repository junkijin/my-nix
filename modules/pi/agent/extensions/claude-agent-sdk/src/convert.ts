// pi's messages as the content of a user message, the one form the Agent SDK
// takes. What no SDK session covers cannot go as the messages it was, since the
// SDK takes none of the assistant's; it goes as text, in the user message that
// follows it.
import type * as cc from "@anthropic-ai/claude-agent-sdk";
import type * as ai from "@earendil-works/pi-ai";

/** The model of Claude Code's own messages, such as an error it also reports as the result. */
export const SYNTHETIC_MODEL = "<synthetic>";

const MEDIA_TYPES = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
] as const;

type UserContent = cc.SDKUserMessage["message"]["content"];
export type Block = Exclude<UserContent, string>[number];
type Image = Extract<Block, { type: "image" }>;
type Text = { type: "text"; text: string };
export type Message = Exclude<ai.Message, ai.SystemMessage>;

const text = (text: string): Text => ({ type: "text", text });

/** Text and the images the API takes. An image it refuses would fail this call
 *  and every later one, since the history is sent again each time. */
function apiContent(content: ai.UserMessage["content"]) {
  const blocks = typeof content === "string" ? [text(content)] : content;
  return blocks.flatMap((b): (Text | Image)[] => {
    if (b.type === "text") return b.text ? [text(b.text)] : [];
    const { data, mimeType } = b;
    if (!data || !mimeType) return [];
    const media_type = MEDIA_TYPES.find((type) => type === mimeType);
    if (!media_type) return [text(`[unsupported image: ${mimeType}]`)];
    return [{ type: "image", source: { type: "base64", media_type, data } }];
  });
}

const toolCalls = (message?: ai.Message) =>
  message?.role === "assistant"
    ? message.content.filter((b) => b.type === "toolCall")
    : [];

/** The conversation without what pi-ai's own providers leave out when they
 *  replay it: answers that failed, and the results of the calls in them. */
export function replayed(messages: readonly ai.Message[]): Message[] {
  const calls = new Set<string>();
  return messages.filter((message): message is Message => {
    if (message.role === "assistant") {
      if (["error", "aborted"].includes(message.stopReason)) return false;
      for (const { id } of toolCalls(message)) calls.add(id);
    }
    if (message.role === "toolResult") return calls.has(message.toolCallId);
    return message.role !== "system";
  });
}

/** A conversation as text, with its images in their places. Thinking is left
 *  out, as only the model that signed it may have it back. */
function transcript(messages: readonly Message[]): Block[] {
  const parts = messages.flatMap((message): Block[] => {
    if (message.role === "user")
      return [text("<user>"), ...apiContent(message.content), text("</user>")];
    if (message.role === "toolResult") {
      const status = message.isError ? ' status="error"' : "";
      return [
        text(`<tool_result name="${message.toolName}"${status}>`),
        ...apiContent(message.content),
        text("</tool_result>"),
      ];
    }
    const said = message.content.flatMap((b) => {
      if (b.type === "text") return b.text ? [text(b.text)] : [];
      if (b.type !== "toolCall") return [];
      const input = JSON.stringify(b.arguments ?? {});
      return [text(`<tool_call name="${b.name}">${input}</tool_call>`)];
    });
    if (!said.length) return [];
    return [text("<assistant>"), ...said, text("</assistant>")];
  });
  return [
    text("This is the conversation so far. You are the assistant in it."),
    text("<conversation>"),
    ...parts,
    text("</conversation>"),
  ];
}

/** Text blocks next to each other as one. */
function joined(blocks: readonly Block[]) {
  const out: Block[] = [];
  for (const block of blocks) {
    const last = out.at(-1);
    if (block.type === "text" && last?.type === "text")
      out[out.length - 1] = text(`${last.text}\n${block.text}`);
    else out.push(block);
  }
  return out;
}

/** What to send to a session that covers the first messages: the results of
 *  the calls it ends with, which the API wants first, then the rest. */
export function prompt(messages: readonly Message[], covered: number): Block[] {
  const rest = messages.slice(covered);
  const results = toolCalls(messages[covered - 1]).map(({ id }): Block => {
    const at = rest.findIndex(
      (m) => m.role === "toolResult" && m.toolCallId === id,
    );
    const result = at < 0 ? undefined : rest.splice(at, 1)[0];
    const missing = result?.role !== "toolResult";
    return {
      type: "tool_result",
      tool_use_id: id,
      content: missing
        ? [text("[no tool result recorded]")]
        : apiContent(result.content),
      ...((missing || result.isError) && { is_error: true }),
    };
  });
  const said = rest.findLastIndex(({ role }) => role !== "user") + 1;
  const asked = rest
    .slice(said)
    .flatMap((m) => (m.role === "user" ? apiContent(m.content) : []));
  const told = said ? joined(transcript(rest.slice(0, said))) : [];
  if (told.length)
    told.push(text(asked.length ? "It goes on:" : "Go on from where it ends."));
  const blocks = [...results, ...told, ...asked];
  return blocks.length ? blocks : [text("Continue.")];
}
