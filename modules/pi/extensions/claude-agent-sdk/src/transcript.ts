// Claude Code's session files: where they are, how to read one, and how to
// write entries it will resume from.
//
// Claude Code documents where a session's transcript is and that it can be
// moved, copied and resumed, not what an entry in it looks like. What is relied
// on here: `user` and `assistant` entries carry an API message, and they chain
// to each other and to the attachments between them by `parentUuid`. Claude
// Code resumes from the entry stamped latest. Copying and deleting sessions is
// left to the SDK (see reconcile.ts); only reading and adding is done here.
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

/** A content block of an API message, as the SDK takes one in a prompt. */
export type Block = Exclude<
  SDKUserMessage["message"]["content"],
  string
>[number];
export type TextBlock = Extract<Block, { type: "text" }>;
export type ImageBlock = Extract<Block, { type: "image" }>;
export type ToolResultBlock = Extract<Block, { type: "tool_result" }>;

/** An entry, as far as it is relied on here. Whatever else Claude Code wrote
 *  in it is carried along unread. Nothing checks a file against this: it is
 *  what `readSession` takes each line to be. */
export interface Entry {
  type: string;
  uuid?: string;
  timestamp?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  message?: {
    id?: string;
    model?: string;
    content?: string | Block[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** Written by the bundled Claude Code. Our entries carry it too; nothing reads it back. */
const CC_VERSION = "2.1.321";

/** ~/.claude/projects/<the working directory, every other character a dash>. */
function projectDir(cwd: string): string {
  let real = cwd;
  try {
    real = realpathSync(cwd);
  } catch {
    /* Claude Code falls back to the raw path too */
  }
  real = real.normalize("NFC");
  const name = real.replace(/[^a-zA-Z0-9]/g, "-");
  const projects = join(
    process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
    "projects",
  );
  if (name.length <= 200) return join(projects, name);
  let hash = 0;
  for (let i = 0; i < real.length; i++)
    hash = ((hash << 5) - hash + real.charCodeAt(i)) | 0;
  return join(projects, `${name.slice(0, 200)}-${Math.abs(hash).toString(36)}`);
}

export function sessionFile(sessionId: string, cwd: string): string {
  return join(projectDir(cwd), `${sessionId}.jsonl`);
}

/** Every complete entry in the file; none when there is no file. A process
 *  that died can leave a half-written line. That line is not an entry, and
 *  `torn` says the file must not be added to: whatever came next would run on
 *  from the fragment and be lost with it. */
export function readSession(path: string): {
  entries: Entry[];
  torn: boolean;
} {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return { entries: [], torn: false };
    throw error;
  }
  const entries: Entry[] = [];
  let torn = text.length > 0 && !text.endsWith("\n");
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      torn = true;
    }
  }
  return { entries, torn };
}

export function appendSession(path: string, added: readonly Entry[]): void {
  if (!added.length) return;
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(
    path,
    added.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
  );
}

const CHAINED = new Set(["user", "assistant", "attachment", "system"]);

export const isChainLink = (entry: Entry): entry is Entry & { uuid: string } =>
  typeof entry.uuid === "string" && CHAINED.has(entry.type);

/** Builds the entries to add after `base`: chained to its last link, stamped after it. */
export class Draft {
  readonly added: Entry[] = [];
  private sessionId: string;
  private cwd: string;
  private parent: string | null;
  private clock: number;

  constructor(sessionId: string, cwd: string, base: readonly Entry[] = []) {
    this.sessionId = sessionId;
    this.cwd = cwd;
    this.parent = base.findLast(isChainLink)?.uuid ?? null;
    this.clock = Math.max(
      Date.now(),
      ...base.map((entry) =>
        entry.timestamp ? Date.parse(entry.timestamp) + 1 : 0,
      ),
    );
  }

  private entry(
    type: "user" | "assistant",
    message: NonNullable<Entry["message"]>,
  ): void {
    const uuid = randomUUID();
    this.added.push({
      parentUuid: this.parent,
      isSidechain: false,
      type,
      message,
      uuid,
      timestamp: new Date(this.clock++).toISOString(),
      userType: "external",
      entrypoint: "sdk-ts",
      cwd: this.cwd,
      sessionId: this.sessionId,
      version: CC_VERSION,
      gitBranch: "HEAD",
    });
    this.parent = uuid;
  }

  user(content: string | Block[]): void {
    this.entry("user", { role: "user", content });
  }

  assistant(id: string, model: string, content: Block[]): void {
    this.entry("assistant", {
      model,
      id,
      type: "message",
      role: "assistant",
      content,
      stop_reason: content.some((block) => block.type === "tool_use")
        ? "tool_use"
        : "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  }
}
