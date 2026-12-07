// Makes the transcript Claude Code resumes from say what pi's history says.
//
// pi's history is the conversation. The session's transcript is what Claude
// Code made of it, and may be behind (a query that died never wrote its last
// step), ahead (an aborted turn pi threw away) or different (pi compacted,
// branched or edited). No bookkeeping survives between calls: every call
// compares the two and keeps the longest run of Claude Code's own entries that
// still matches.
//
// Keeping those entries, rather than rewriting them from pi's messages, is what
// keeps the prompt cache: they carry context Claude Code attached on the way
// out that pi never saw. Where the comparison is unsure it cuts earlier, which
// costs cache and nothing else.
import { randomUUID } from "node:crypto";
import {
  importUnits,
  recordedUnits,
  sameUnit,
  type Recorded,
  type Unit,
} from "./convert.ts";
import { Draft, isChainLink, type Entry } from "./transcript.ts";

export interface SessionState {
  ccSessionId: string;
  cwd: string;
  model: string;
  /** Claude Code records the system prompt with the session and keeps using it. */
  promptDigest: string;
  /** False for a session inherited from a forked pi session: its transcript belongs to the parent. */
  owned: boolean;
}

/** reuse: the transcript is the history. append: it is the history's beginning.
 *  rewrite: only part of it is, or none. fresh: there is no history. */
export type Action = "fresh" | "reuse" | "append" | "rewrite";

export interface Plan {
  action: Action;
  /** Leading units Claude Code already holds. */
  matched: number;
  /** Leading entries of the old transcript to keep. */
  keep: number;
}

const isMessage = (entry: Entry | undefined) =>
  entry?.type === "user" || entry?.type === "assistant";

export function plan(
  units: readonly Unit[],
  entries: readonly Entry[],
  mayExtend: boolean,
): Plan {
  const recorded = recordedUnits(entries);
  let matched = 0;
  let lastMatch: Recorded | undefined;
  // An interrupted turn leaves a marker such as "[Request interrupted by user]"
  // in the transcript. pi has nothing to match it, so the match stops before it.
  for (const unit of units) {
    const held = recorded[matched];
    if (!held || !sameUnit(unit, held)) break;
    lastMatch = held;
    matched++;
  }
  if (!lastMatch)
    return { action: units.length ? "rewrite" : "fresh", matched: 0, keep: 0 };

  // What Claude Code wrote between this unit and the next message belongs to this unit.
  let keep = lastMatch.lastEntryIndex + 1;
  while (keep < entries.length && !isMessage(entries[keep])) keep++;
  const nothingAfter = keep === entries.length;
  if (nothingAfter && mayExtend)
    return {
      action: matched === units.length ? "reuse" : "append",
      matched,
      keep,
    };
  return { action: "rewrite", matched, keep };
}

/** The sessions' transcripts. Reading and adding is ours (transcript.ts);
 *  copying and deleting is the SDK's forkSession and deleteSession, so which
 *  entries a copy may carry and what belongs to a session is its business. */
export interface Transcripts {
  read(sessionId: string): { entries: Entry[]; torn: boolean };
  add(sessionId: string, entries: readonly Entry[]): void;
  /** Copies the transcript up to and including the entry `upTo`, or all of it, into a new session; returns its id. */
  fork(sessionId: string, upTo: string | undefined): Promise<string>;
  drop(sessionId: string): Promise<void>;
}

export interface Reconciled {
  state: SessionState;
  /** False when there is nothing to resume and Claude Code starts the session itself. */
  resume: boolean;
  plan: Plan;
}

export async function reconcile(
  previous: SessionState | null,
  units: readonly Unit[],
  want: Omit<SessionState, "ccSessionId" | "owned">,
  transcripts: Transcripts,
): Promise<Reconciled> {
  const usable =
    previous !== null &&
    previous.cwd === want.cwd &&
    previous.model === want.model &&
    previous.promptDigest === want.promptDigest;
  const reusable = usable ? previous : null;
  const { entries, torn } = reusable
    ? transcripts.read(reusable.ccSessionId)
    : { entries: [], torn: false };
  const decided = plan(
    units,
    entries,
    reusable !== null && reusable.owned && !torn,
  );
  const rest = units.slice(decided.matched);

  if (reusable && (decided.action === "reuse" || decided.action === "append")) {
    const draft = new Draft(reusable.ccSessionId, want.cwd, entries);
    importUnits(draft, rest);
    transcripts.add(reusable.ccSessionId, draft.added);
    return { state: reusable, resume: true, plan: decided };
  }

  let sessionId: string = randomUUID();
  let base: Entry[] = [];
  const cut = entries.slice(0, decided.keep).findLast(isChainLink);
  if (reusable && cut) {
    sessionId = await transcripts.fork(
      reusable.ccSessionId,
      cut === entries.findLast(isChainLink) ? undefined : cut.uuid,
    );
    base = transcripts.read(sessionId).entries;
  }
  const draft = new Draft(sessionId, want.cwd, base);
  importUnits(draft, rest);
  transcripts.add(sessionId, draft.added);
  if (previous?.owned) await transcripts.drop(previous.ccSessionId);
  return {
    state: { ...want, ccSessionId: sessionId, owned: true },
    resume: base.length + draft.added.length > 0,
    plan: decided,
  };
}
