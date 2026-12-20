// pi keeps custom entries from the model and copies them into a fork. So a
// restarted pi resumes the same Claude Code session, and a fork starts from its
// parent's. Losing the pointer only costs a rewrite from pi's history.
import {
  getShellConfig,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";

const STATE_ENTRY = "claude-code-session";

export interface SessionState {
  ccSessionId: string;
  cwd: string;
  model: string;
  owned: boolean;
}

type Pointer = Omit<SessionState, "owned"> & { piSessionId: string };

interface Session {
  cwd?: string;
  bashToolShell?: string;
  save?: (pointer: Pointer) => void;
  state?: SessionState | null;
}

const sessions = new Map<string, Session>();

function pointerIn(entry: SessionEntry): Pointer | undefined {
  if (entry.type !== "custom" || entry.customType !== STATE_ENTRY) return;
  const data: unknown = entry.data;
  const fields = ["ccSessionId", "cwd", "model", "piSessionId"];
  if (
    typeof data === "object" &&
    data !== null &&
    fields.every((field) => typeof Reflect.get(data, field) === "string")
  )
    return data as Pointer;
}

function bashToolShell(ctx: ExtensionContext): string | undefined {
  try {
    const settings = SettingsManager.create(ctx.cwd, undefined, {
      projectTrusted: ctx.isProjectTrusted(),
    });
    return getShellConfig(settings.getShellPath()).shell;
  } catch {
    return undefined;
  }
}

/** The last pointer written wins, whichever branch it is on: it names the
 *  Claude Code session used last. */
export function bindSession(ctx: ExtensionContext, pi: ExtensionAPI): void {
  const piSessionId = ctx.sessionManager.getSessionId();
  let state = sessions.get(piSessionId)?.state;
  if (state === undefined) {
    const entries = ctx.sessionManager.getEntries();
    const pointer = entries.map(pointerIn).findLast(Boolean);
    // Field by field: an entry from an earlier version carries more than these.
    state = pointer && {
      ccSessionId: pointer.ccSessionId,
      cwd: pointer.cwd,
      model: pointer.model,
      owned: pointer.piSessionId === piSessionId,
    };
  }
  sessions.set(piSessionId, {
    cwd: ctx.cwd,
    bashToolShell: bashToolShell(ctx),
    save: (pointer) => pi.appendEntry(STATE_ENTRY, pointer),
    state: state ?? null,
  });
}

export function unbindSession(piSessionId: string): void {
  sessions.delete(piSessionId);
}

export function sessionFor(piSessionId: string | undefined) {
  const session = (piSessionId && sessions.get(piSessionId)) || {};
  return {
    cwd: session.cwd ?? process.cwd(),
    bashToolShell: session.bashToolShell,
    state: session.state ?? null,
  };
}

export function saveState(piSessionId: string, state: SessionState): void {
  const session = sessions.get(piSessionId) ?? {};
  if (session.state === state) return;
  sessions.set(piSessionId, { ...session, state });

  const { owned: _owned, ...pointer } = state;
  // A session that is going away may no longer take entries; the state in
  // memory still serves it.
  try {
    session.save?.({ ...pointer, piSessionId });
  } catch {}
}
