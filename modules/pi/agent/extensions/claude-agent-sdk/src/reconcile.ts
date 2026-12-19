// Claude Code's transcript may be behind pi's history (a query that died never
// wrote its last step), ahead (an aborted turn pi threw away) or different (pi
// compacted, branched or edited).
//
// Keeping Claude Code's own entries, rather than rewriting them from pi's
// messages, is what keeps the prompt cache: they carry context Claude Code
// attached on the way out that pi never saw. Where the comparison is unsure it
// cuts earlier, which costs cache and nothing else.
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
  owned: boolean;
}

export type Action = "fresh" | "reuse" | "append" | "rewrite";

export interface Plan {
  action: Action;
  matchedUnits: number;
  keptEntries: number;
}

const isMessage = (entry: Entry | undefined) =>
  entry?.type === "user" || entry?.type === "assistant";

export function plan(
  units: readonly Unit[],
  entries: readonly Entry[],
  mayExtend: boolean,
): Plan {
  const recorded = recordedUnits(entries);
  let matchedUnits = 0;
  let lastMatch: Recorded | undefined;

  // An interrupted turn leaves a marker such as "[Request interrupted by user]"
  // in the transcript. pi has nothing to match it, so the match stops before it.
  for (const unit of units) {
    const held = recorded[matchedUnits];
    if (!held || !sameUnit(unit, held)) break;
    lastMatch = held;
    matchedUnits++;
  }

  if (!lastMatch)
    return {
      action: units.length ? "rewrite" : "fresh",
      matchedUnits: 0,
      keptEntries: 0,
    };

  let keptEntries = lastMatch.lastEntryIndex + 1;
  while (keptEntries < entries.length && !isMessage(entries[keptEntries]))
    keptEntries++;

  const nothingAfter = keptEntries === entries.length;
  if (nothingAfter && mayExtend)
    return {
      action: matchedUnits === units.length ? "reuse" : "append",
      matchedUnits,
      keptEntries,
    };
  return { action: "rewrite", matchedUnits, keptEntries };
}

/** Copying and deleting are the SDK's forkSession and deleteSession: which
 *  entries a copy may carry and what belongs to a session are its business. */
export interface Transcripts {
  read(sessionId: string): { entries: Entry[]; torn: boolean };
  add(sessionId: string, entries: readonly Entry[]): void;
  fork(sessionId: string, upToMessageId: string | undefined): Promise<string>;
  drop(sessionId: string): Promise<void>;
}

export interface Reconciled {
  state: SessionState;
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
    previous.model === want.model;
  const reusable = usable ? previous : null;
  const { entries, torn } = reusable
    ? transcripts.read(reusable.ccSessionId)
    : { entries: [], torn: false };

  const decided = plan(
    units,
    entries,
    reusable !== null && reusable.owned && !torn,
  );
  const rest = units.slice(decided.matchedUnits);

  if (reusable && (decided.action === "reuse" || decided.action === "append")) {
    const draft = new Draft(reusable.ccSessionId, want.cwd, entries);
    importUnits(draft, rest);
    transcripts.add(reusable.ccSessionId, draft.added);
    return { state: reusable, resume: true, plan: decided };
  }

  let sessionId: string = randomUUID();
  let base: Entry[] = [];
  const cut = entries.slice(0, decided.keptEntries).findLast(isChainLink);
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
