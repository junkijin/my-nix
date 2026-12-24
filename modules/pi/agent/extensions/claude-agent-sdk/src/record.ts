import type * as cc from "@anthropic-ai/claude-agent-sdk";
import type * as ai from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";

export const ENTRIES = "claude-agent-sdk.entries";
export const MARK = "claude-agent-sdk.mark";

export interface Entries {
  session: string;
  at: number;
  entries: cc.SessionStoreEntry[];
}

export interface Mark {
  session: string;
  uuid: string;
  digest: string;
}

export interface Recorded {
  session: string;
  uuid: string;
  entries: cc.SessionStoreEntry[];
  covers: number;
}

export const digest = (value: unknown) =>
  createHash("sha1").update(JSON.stringify(value)).digest("hex");

export function extend(before: string, message: ai.Message) {
  const { role, content } = message;
  const blocks =
    typeof content === "string" ? [{ type: "text", text: content }] : content;
  const result = role === "toolResult" && [message.toolCallId, message.isError];
  return digest([before, role, blocks, result]);
}

export function digests(messages: readonly ai.Message[]) {
  let last = "";
  return messages.map((message) => (last = extend(last, message)));
}

export function find(
  branch: readonly SessionEntry[],
  conversation: readonly string[],
): Recorded | undefined {
  const sessions = new Map<string, cc.SessionStoreEntry[]>();
  const marks = new Map<string, Mark>();
  for (const entry of branch) {
    if (entry.type !== "custom") continue;
    if (entry.customType === MARK) {
      const mark = entry.data as Mark;
      marks.set(mark.digest, mark);
    } else if (entry.customType === ENTRIES) {
      const { session, at, entries } = entry.data as Entries;
      const had = sessions.get(session) ?? [];
      // Claude Code silently drops what comes before a gap.
      if (at > had.length) had.length = 0;
      else had.splice(at, had.length, ...entries);
      sessions.set(session, had);
    }
  }
  for (let covers = conversation.length; covers > 0; covers--) {
    const mark = marks.get(conversation[covers - 1]!);
    if (!mark) continue;
    const { session, uuid } = mark;
    const all = sessions.get(session) ?? [];
    const end = all.findIndex((entry) => entry.uuid === uuid) + 1;
    if (end) return { session, uuid, entries: all.slice(0, end), covers };
  }
  return undefined;
}
