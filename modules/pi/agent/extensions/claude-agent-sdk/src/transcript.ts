// Claude Code documents where a session's transcript is and that it can be
// moved, copied and resumed, not what an entry in it looks like. What is relied
// on here: `user` and `assistant` entries carry an API message, and they chain
// to each other and to the attachments between them by `parentUuid`. Claude
// Code resumes from the entry stamped latest.
//
// The transcript may be behind pi's history (a query that died never wrote its
// last step), ahead (an aborted turn pi threw away) or different (pi
// compacted, branched or edited). Keeping Claude Code's own entries, rather
// than rewriting them from pi's messages, is what keeps the prompt cache: they
// carry context Claude Code attached on the way out that pi never saw. Where
// the comparison is unsure it cuts earlier, which costs cache and nothing else.
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  recordedUnits,
  sameUnit,
  toolUses,
  type Block,
  type Unit,
} from "./convert.ts";
import type { SessionState } from "./state.ts";

type Sdk = typeof import("@anthropic-ai/claude-agent-sdk");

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

/** Nothing reads it back. */
const CC_VERSION = "2.1.321";

function sessionFile(sessionId: string, cwd: string): string {
  let real = cwd;
  try {
    real = realpathSync(cwd);
  } catch {
    /* Claude Code falls back to the raw path too */
  }
  real = real.normalize("NFC");

  let name = real.replace(/[^a-zA-Z0-9]/g, "-");
  if (name.length > 200) {
    let hash = 0;
    for (let i = 0; i < real.length; i++)
      hash = ((hash << 5) - hash + real.charCodeAt(i)) | 0;
    name = `${name.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
  }
  const config = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  return join(config, "projects", name, `${sessionId}.jsonl`);
}

/** A process that died can leave a half-written line. Whatever is added after
 *  it would run on from the fragment and be lost with it. */
function readSession(sessionId: string, cwd: string) {
  let text: string;
  try {
    text = readFileSync(sessionFile(sessionId, cwd), "utf8");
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

const CHAINED = new Set(["user", "assistant", "attachment", "system"]);

const isChainLink = (entry: Entry): entry is Entry & { uuid: string } =>
  typeof entry.uuid === "string" && CHAINED.has(entry.type);

/** Writes the units after `base`, as Claude Code would have. */
function addUnits(
  sessionId: string,
  cwd: string,
  base: readonly Entry[],
  units: readonly Unit[],
): number {
  const added: Entry[] = [];
  let parentUuid = base.findLast(isChainLink)?.uuid ?? null;
  let clock = Math.max(
    Date.now(),
    ...base.map((entry) =>
      entry.timestamp ? Date.parse(entry.timestamp) + 1 : 0,
    ),
  );
  const add = (type: "user" | "assistant", message: Entry["message"]) => {
    const uuid = randomUUID();
    added.push({
      parentUuid,
      isSidechain: false,
      type,
      message,
      uuid,
      timestamp: new Date(clock++).toISOString(),
      userType: "external",
      entrypoint: "sdk-ts",
      cwd,
      sessionId,
      version: CC_VERSION,
      gitBranch: "HEAD",
    });
    parentUuid = uuid;
  };

  for (const unit of units) {
    if (unit.kind === "user") {
      add("user", { role: "user", content: unit.content });
      continue;
    }
    const calls = toolUses(unit.blocks);
    add("assistant", {
      model: unit.model,
      id: unit.id,
      type: "message",
      role: "assistant",
      content: unit.blocks,
      stop_reason: calls.length ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    const results = calls.flatMap(
      ({ id }) => unit.results.get(id)?.block ?? [],
    );
    if (results.length) add("user", { role: "user", content: results });
  }

  if (added.length) {
    const path = sessionFile(sessionId, cwd);
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, added.map((e) => `${JSON.stringify(e)}\n`).join(""));
  }
  return added.length;
}

/** Copying and deleting are the SDK's forkSession and deleteSession: which
 *  entries a copy may carry and what belongs to a session are its business. */
export const dropSession = (sdk: Sdk, sessionId: string, cwd: string) =>
  sdk.deleteSession(sessionId, { dir: cwd }).catch(() => {});

export async function reconcile(
  previous: SessionState | null,
  units: readonly Unit[],
  want: Omit<SessionState, "ccSessionId" | "owned">,
  sdk: Sdk,
) {
  const usable =
    previous !== null &&
    previous.cwd === want.cwd &&
    previous.model === want.model;
  const reusable = usable ? previous : null;
  const { entries, torn } = reusable
    ? readSession(reusable.ccSessionId, want.cwd)
    : { entries: [], torn: false };

  // An interrupted turn leaves a marker such as "[Request interrupted by user]"
  // in the transcript. pi has nothing to match it, so the match stops before it.
  const recorded = recordedUnits(entries);
  let matchedUnits = 0;
  for (const unit of units) {
    const held = recorded[matchedUnits];
    if (!held || !sameUnit(unit, held)) break;
    matchedUnits++;
  }
  const lastMatch = recorded[matchedUnits - 1];
  let keptEntries = lastMatch ? lastMatch.lastEntryIndex + 1 : 0;
  const isMessage = (entry: Entry | undefined) =>
    entry?.type === "user" || entry?.type === "assistant";
  while (
    lastMatch &&
    keptEntries < entries.length &&
    !isMessage(entries[keptEntries])
  )
    keptEntries++;

  const extend =
    lastMatch && keptEntries === entries.length && reusable?.owned && !torn;
  const action = extend
    ? matchedUnits === units.length
      ? "reuse"
      : "append"
    : lastMatch || units.length
      ? "rewrite"
      : "fresh";
  const plan = { action, matchedUnits, keptEntries };
  const rest = units.slice(matchedUnits);

  if (reusable && extend) {
    addUnits(reusable.ccSessionId, want.cwd, entries, rest);
    return { state: reusable, resume: true, plan };
  }

  let sessionId: string = randomUUID();
  let base: Entry[] = [];
  const cut = entries.slice(0, keptEntries).findLast(isChainLink);
  if (reusable && cut) {
    const upToMessageId =
      cut === entries.findLast(isChainLink) ? undefined : cut.uuid;
    const fork = await sdk.forkSession(reusable.ccSessionId, {
      dir: want.cwd,
      ...(upToMessageId ? { upToMessageId } : {}),
    });
    sessionId = fork.sessionId;
    base = readSession(sessionId, want.cwd).entries;
  }

  const added = addUnits(sessionId, want.cwd, base, rest);
  if (previous?.owned) await dropSession(sdk, previous.ccSessionId, want.cwd);

  return {
    state: { ...want, ccSessionId: sessionId, owned: true },
    resume: base.length + added > 0,
    plan,
  };
}
