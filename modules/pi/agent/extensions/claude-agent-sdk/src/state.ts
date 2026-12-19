// pi keeps custom entries from the model and copies them into a fork. So a
// restarted pi resumes the same Claude Code session, and a fork starts from its
// parent's. Losing the pointer only costs a rewrite from pi's history.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import {
  getAgentDir,
  type CustomEntry,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { SessionState } from "./reconcile.ts";

export const STATE_ENTRY = "claude-code-session";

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
const bashToolShells = new Map<string, string>();

/** The last pointer written wins, whichever branch it is on: it names the
 *  Claude Code session used last. */
export function bindSession(
  piSessionId: string,
  cwd: string,
  bashToolShell: string | undefined,
  allEntries: readonly SessionEntry[],
  save: (pointer: Pointer) => void,
): void {
  cwds.set(piSessionId, cwd);
  if (bashToolShell) bashToolShells.set(piSessionId, bashToolShell);
  else bashToolShells.delete(piSessionId);
  savers.set(piSessionId, save);

  if (states.has(piSessionId)) return;
  const pointer = allEntries.findLast(isPointerEntry)?.data;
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
  bashToolShells.delete(piSessionId);
}

export const loadState = (piSessionId: string): SessionState | null =>
  states.get(piSessionId) ?? null;

export function saveState(piSessionId: string, state: SessionState): void {
  if (states.get(piSessionId) === state) return;
  states.set(piSessionId, state);

  const { owned: _owned, ...pointer } = state;
  // A session that is going away may no longer take entries; the state in
  // memory still serves it.
  try {
    savers.get(piSessionId)?.({ ...pointer, piSessionId });
  } catch {}
}

export const cwdFor = (piSessionId: string | undefined) =>
  (piSessionId ? cwds.get(piSessionId) : undefined) ?? process.cwd();

export const bashToolShellFor = (piSessionId: string | undefined) =>
  piSessionId ? bashToolShells.get(piSessionId) : undefined;

const DEBUG = process.env.CLAUDE_CODE_PROVIDER_DEBUG === "1";

export function debug(...parts: unknown[]): void {
  if (!DEBUG) return;
  appendFileSync(
    join(getAgentDir(), "claude-code-debug.log"),
    `${new Date().toISOString()} ${parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")}\n`,
  );
}
