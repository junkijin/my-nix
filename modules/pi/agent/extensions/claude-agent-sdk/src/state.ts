// What the provider remembers between calls: which Claude Code session a pi
// session uses, and where that pi session runs.
//
// The pointer is kept in the pi session itself, as a custom entry. pi does
// not show such entries to the model, hides them in /tree, and copies them when
// a session is forked. So a restarted pi resumes the same Claude Code session,
// a fork starts from its parent's, and there is no state of ours beside pi's.
// Losing the pointer only costs a rewrite from pi's history.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import {
  getAgentDir,
  type CustomEntry,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { SessionState } from "./reconcile.ts";

export const STATE_ENTRY = "claude-code-session";

/** The entry's data: the state, and the pi session that wrote it. In a fork
 *  that is the parent, which is how a fork knows the session is not its own. */
type Pointer = Omit<SessionState, "owned"> & { piSessionId: string };

const POINTER_FIELDS = {
  ccSessionId: "string",
  cwd: "string",
  model: "string",
  piSessionId: "string",
} satisfies { [Field in keyof Pointer]: "string" };

function isPointerEntry(entry: SessionEntry): entry is CustomEntry<Pointer> {
  if (entry.type !== "custom" || entry.customType !== STATE_ENTRY) return false;
  const data: unknown = entry.data;
  return (
    typeof data === "object" &&
    data !== null &&
    Object.entries(POINTER_FIELDS).every(
      ([field, type]) => typeof Reflect.get(data, field) === type,
    )
  );
}

const states = new Map<string, SessionState | null>();
const savers = new Map<string, (pointer: Pointer) => void>();
const cwds = new Map<string, string>();
const toolShells = new Map<string, string>();

/** A pi session has started in this process. `entries` is everything in its
 *  file; the last pointer written is the one in force, whichever branch it is
 *  on, because it names the Claude Code session used last. */
export function bindSession(
  piSessionId: string,
  cwd: string,
  toolShell: string | undefined,
  entries: readonly SessionEntry[],
  save: (pointer: Pointer) => void,
): void {
  cwds.set(piSessionId, cwd);
  if (toolShell) toolShells.set(piSessionId, toolShell);
  else toolShells.delete(piSessionId);
  savers.set(piSessionId, save);
  if (states.has(piSessionId)) return;
  const pointer = entries.findLast(isPointerEntry)?.data;
  if (!pointer) return void states.set(piSessionId, null);
  // Field by field: an entry from an earlier version carries more than these.
  const { ccSessionId, cwd: sessionCwd, model, piSessionId: writer } = pointer;
  states.set(piSessionId, {
    ccSessionId,
    cwd: sessionCwd,
    model,
    owned: writer === piSessionId,
  });
}

export function unbindSession(piSessionId: string): void {
  states.delete(piSessionId);
  savers.delete(piSessionId);
  cwds.delete(piSessionId);
  toolShells.delete(piSessionId);
}

export const loadState = (piSessionId: string): SessionState | null =>
  states.get(piSessionId) ?? null;

export function saveState(piSessionId: string, state: SessionState): void {
  if (states.get(piSessionId) === state) return;
  states.set(piSessionId, state);
  const { owned: _owned, ...pointer } = state;
  // A session that is going away may no longer take entries. The state in memory still serves it.
  try {
    savers.get(piSessionId)?.({ ...pointer, piSessionId });
  } catch {
    /* not saved */
  }
}

export const cwdFor = (piSessionId: string | undefined) =>
  (piSessionId ? cwds.get(piSessionId) : undefined) ?? process.cwd();

/** The shell pi's bash tool runs commands in, resolved when the session started. */
export const toolShellFor = (piSessionId: string | undefined) =>
  piSessionId ? toolShells.get(piSessionId) : undefined;

const DEBUG = process.env.CLAUDE_CODE_PROVIDER_DEBUG === "1";

/** CLAUDE_CODE_PROVIDER_DEBUG=1 logs each call's routing to claude-code-debug.log in pi's agent directory. */
export function debug(...parts: unknown[]): void {
  if (!DEBUG) return;
  appendFileSync(
    join(getAgentDir(), "claude-code-debug.log"),
    `${new Date().toISOString()} ${parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")}\n`,
  );
}
