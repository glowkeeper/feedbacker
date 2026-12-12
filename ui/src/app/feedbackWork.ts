/**
 * What the educator sees when writing one submission's feedback: for each criterion, and then overall, their mark
 * and comment, the AI's current draft (if any), their feedback, and the AI's suggested edit to it (if any), each flagged when the marking it was made on has
 * changed since. Everything is read from the workspace; a record that doesn't load is reported, not skipped.
 */

import {
  approvedText,
  educatorMarking,
  feedbackFlags,
  checkCriterionFeedback,
  checkOverallFeedback,
  outOfOf,
  loadPraise,
  loadRubric,
  entryMark,
  isStale,
  loadDrafts,
  loadFeedback,
  loadSuggestions,
  targetOf,
  OVERALL,
  type EducatorMarking,
  type Feedback,
  type FeedbackDraft,
  type Flag,
  type Workspace,
} from "../core/index.ts";
import { draftsToRecord, type HeldPiece } from "../core/draftSet.ts";
import { formatNumber } from "../core/strings.ts";
import { sha256Text } from "../core/text.ts";
import { reviewChoices } from "./review.ts";

export interface FeedbackRow {
  target: string; // a criterion's id, or OVERALL
  title: string;
  marking: string | null; // the educator's mark and comment, in words; null while it can't be drafted from
  missing: string | null; // why it can't be drafted yet
  draft: FeedbackDraft | null;
  draftStale: boolean;
  feedback: Feedback | null;
  feedbackStale: boolean;
  flags: Flag[]; // the checks' flags on the recorded feedback, against the marks as they are now
  open: Flag[]; // those not accepted for this text
  blocking: Flag[]; // of those, the ones that hold it up; the rest are warnings
  check: (text: string) => Flag[]; // the same checks on any text, such as what is in the box before it is recorded
  suggestion: FeedbackDraft | null; // the latest suggested edit to the feedback as recorded, on the marking as it is now
}

export interface FeedbackWork {
  id: string;
  pseudonym: string;
  text: string;
  rows: FeedbackRow[];
  next: { id: string; label: string } | null;
}

/**
 * Whether a piece needs recording: its box holds text that isn't what is recorded (new, or changed), or what is recorded is out of date (the marking has
 * changed since), or it would be recorded from a different draft than the recorded one. Not text that isn't there, or a piece with no marking to be given on.
 */
export function needsRecording(row: { marking: string | null; feedback: { text: string; from_draft: string | null } | null; feedbackStale: boolean }, text: string, fromDraft: string | null): boolean {
  if (!row.marking || !text.trim()) return false;
  return !row.feedback || text !== row.feedback.text || row.feedbackStale || (fromDraft ?? null) !== (row.feedback.from_draft ?? null);
}

/**
 * What the boxes hold once pieces of feedback have been recorded from what they held (`sent`, with each one's draft): a box that still holds what was
 * sent takes the recorded text (as it was saved); one typed in, or started from another draft, while it was saving keeps what is there now, and is named,
 * because what is there isn't what was recorded.
 */
export function boxesAfterRecording(
  boxes: Record<string, string>,
  from: Record<string, string | null>,
  sent: Map<string, { text: string; from: string | null }>,
  recorded: Map<string, string>,
): { texts: Record<string, string>; changedWhileSaving: string[] } {
  const texts = { ...boxes };
  const changedWhileSaving: string[] = [];
  for (const [target, saved] of recorded) {
    const was = sent.get(target)!;
    if ((boxes[target] ?? "") === was.text && (from[target] ?? null) === was.from) texts[target] = saved;
    else changedWhileSaving.push(target);
  }
  return { texts, changedWhileSaving };
}

/** A piece of a submission's feedback to open for editing: a criterion (by its place in the rubric, and its title) or the overall. */
export type EditRequest = { submissionId: string; part: { criterion: number; title: string } | "overall" };

/** The row of the feedback screen that a request is for: the criterion's by its place (checked by its title, else found by it), or the overall. */
export function rowFor<R extends { target: string; title: string }>(rows: R[], part: EditRequest["part"]): R | null {
  if (part === "overall") return rows.find((r) => r.target === OVERALL) ?? null;
  const at = rows[part.criterion];
  return at && at.target !== OVERALL && at.title === part.title ? at : (rows.find((r) => r.target !== OVERALL && r.title === part.title) ?? null);
}

/**
 * The submissions that came back with at least one draft. A reply can be complete and still give none (every text blank, say),
 * and then there is nothing to read and edit: only a warning that no draft came back.
 */
export function submissionsWithDrafts(drafted: Map<string, readonly unknown[]>): string[] {
  return [...drafted].filter(([, drafts]) => drafts.length > 0).map(([id]) => id);
}

const comment = (c: string | null | undefined) => (c?.trim() ? `; your note: ${c.trim()}` : "; no note");

/** One submission's feedback, as it stands. */
export async function loadFeedbackWork(ws: Workspace, submissionId: string): Promise<FeedbackWork> {
  const m: EducatorMarking = await educatorMarking(ws, submissionId);
  const drafts = await loadDrafts(ws, submissionId);
  const given = await loadFeedback(ws, submissionId);
  const suggestions = await loadSuggestions(ws, submissionId);
  const checked = new Map((await feedbackFlags(ws, submissionId)).map((f) => [f.target, f]));
  const praise = await loadPraise(ws);
  /** The checks on a target's text, against its mark as it is now (none while it can't be checked). */
  const checkerOf = (target: string): ((text: string) => Flag[]) => {
    if (target === OVERALL) return m.overall ? (text) => checkOverallFeedback(text, m.overall!.mark, praise, outOfOf(m.overall!)) : () => [];
    const c = m.rubric.criteria.find((x) => x.id === target);
    const e = m.entries.get(target);
    return c && e ? (text) => checkCriterionFeedback(text, c, e.level_id, entryMark(c, e), praise) : () => [];
  };
  const row = (target: string, title: string, marking: string | null): FeedbackRow => {
    const criterionId = target === OVERALL ? null : target;
    const draft = drafts.find((d) => d.criterion_id === criterionId) ?? null;
    const feedback = given.find((f) => f.criterion_id === criterionId) ?? null;
    const recorded = feedback ? sha256Text(feedback.text) : null;
    const suggestion = suggestions.filter((x) => targetOf(x.criterion_id) === target && x.edited_from === recorded && x.drafted_from === m.basis.get(target)).at(-1) ?? null;
    return {
      target,
      title,
      marking: m.basis.has(target) ? marking : null,
      missing: m.missing.get(target) ?? null,
      draft,
      draftStale: draft !== null && isStale(m, criterionId, draft.drafted_from),
      feedback,
      feedbackStale: feedback !== null && isStale(m, criterionId, feedback.given_on),
      flags: checked.get(target)?.flags ?? [],
      open: checked.get(target)?.open ?? [],
      blocking: checked.get(target)?.blocking ?? [],
      check: checkerOf(target),
      suggestion,
    };
  };
  const rows = m.rubric.criteria.map((c) => {
    const e = m.entries.get(c.id);
    const mark = e ? entryMark(c, e) : null;
    return row(c.id, c.title, e ? `Your mark: ${mark === null ? (c.levels.find((l) => l.id === e.level_id)?.label ?? e.level_id) : formatNumber(mark)}${comment(e.comment)}` : null);
  });
  rows.push(row(OVERALL, "Overall", m.overall ? `Your overall mark: ${formatNumber(m.overall.mark)}${outOfOf(m.overall) === 100 ? "" : ` out of ${formatNumber(outOfOf(m.overall))}`}${comment(m.overall.comment)}` : null));
  const choices = await reviewChoices(ws);
  return { id: submissionId, pseudonym: m.pseudonym, text: (await approvedText(ws, submissionId))[0], rows, next: choices[choices.findIndex((c) => c.id === submissionId) + 1] ?? null };
}

/** A row's status, under its heading: its feedback, or what it still needs. */
export function feedbackStatus(row: FeedbackRow): { kind: "done" | "attention" | "missing"; text: string } {
  if (row.feedback && row.feedbackStale) return { kind: "attention", text: "Out of date: the marking has changed since; check it" };
  if (row.feedback && row.blocking.length) return { kind: "attention", text: `Recorded; ${row.blocking.length === 1 ? "1 flag" : `${row.blocking.length} flags`} to check` };
  if (row.feedback && row.open.length) return { kind: "done", text: `Recorded${row.feedback.derived_from_ai ? ", adapted from the AI's draft" : ""}; ${row.open.length === 1 ? "1 warning" : `${row.open.length} warnings`}, which hold nothing up` };
  if (row.feedback) return { kind: "done", text: `Recorded${row.feedback.derived_from_ai ? ", adapted from the AI's draft" : ""}${row.flags.length ? "; its flags are accepted" : ""}` };
  if (row.missing) return { kind: "missing", text: `Not yet: ${row.missing}` };
  return { kind: "missing", text: row.draft && !row.draftStale ? "Not yet: a draft is ready" : "Not yet" };
}

export interface CohortChecks {
  id: string;
  label: string;
  recorded: number; // pieces of feedback recorded (criteria and overall)
  open: number; // flags not accepted that hold the submission up
  warnings: number; // flags not accepted that are only warnings
  stale: number; // pieces given on marking that has since changed: they must be checked and recorded again before Export releases them
  accepted: number;
  problem: string | null; // its feedback can't be checked yet, and why
  held: HeldPiece[]; // AI drafts not recorded yet because a check flags them, with why
  pieces: number; // what a complete submission has: a piece for each criterion, and the overall
}

/** Every submission's checks, for the cohort's list: how many flags are open, and how many accepted. */
export async function cohortChecks(ws: Workspace): Promise<CohortChecks[]> {
  const out: CohortChecks[] = [];
  const found = ws.manifest.workspace_type === "marking" ? await draftsToRecord(ws) : { ready: [], notListed: [] };
  const held = new Map<string, HeldPiece[]>([...found.ready.map((r) => [r.id, r.held] as const), ...found.notListed.map((n) => [n.id, n.held ?? []] as const)]);
  const pieces = (await loadRubric(ws).catch(() => null))?.criteria.length ?? 0;
  for (const c of await reviewChoices(ws)) {
    const row: CohortChecks = { id: c.id, label: c.label, recorded: 0, open: 0, accepted: 0, warnings: 0, stale: 0, problem: null, held: held.get(c.id) ?? [], pieces: pieces + 1 };
    try {
      const flags = await feedbackFlags(ws, c.id);
      row.recorded = flags.length;
      row.open = flags.reduce((n, f) => n + f.blocking.length, 0);
      row.warnings = flags.reduce((n, f) => n + f.open.length - f.blocking.length, 0);
      row.accepted = flags.reduce((n, f) => n + f.flags.length - f.open.length, 0);
      row.stale = flags.filter((f) => f.stale).length;
    } catch (err) {
      row.problem = err instanceof Error ? err.message : String(err);
    }
    out.push(row);
  }
  return out;
}

/** A submission that needs the educator, and why, in words: what to open it for. */
export interface NeedsAttention {
  id: string;
  label: string;
  why: string[];
}

/**
 * The submissions that still need the educator on Feedback, in the cohort's order, and what for: an AI draft held back because a check flags it, a flag to
 * check that holds the submission up at Export, feedback recorded on marking that has since changed (so Export won't release it), or feedback started and not all recorded. A submission that can't be checked yet (it isn't marked) is
 * Marking's, and one with no feedback at all is not started: neither is listed here. A submission with nothing to say is not listed.
 */
export function needsAttention(cohort: CohortChecks[]): NeedsAttention[] {
  const out: NeedsAttention[] = [];
  for (const c of cohort) {
    if (c.problem) continue;
    const why: string[] = [];
    if (c.held.length) why.push(`${c.held.length === 1 ? "an AI draft is" : `${c.held.length} AI drafts are`} held back because a check flags ${c.held.length === 1 ? "it" : "them"}: ${c.held.map((h) => h.title).join(", ")}`);
    if (c.open) why.push(`${c.open === 1 ? "a flag" : `${c.open} flags`} to check or accept`);
    if (c.stale) why.push(`${c.stale === 1 ? "a piece of feedback is" : `${c.stale} pieces of feedback are`} out of date, as the marking has changed since: check ${c.stale === 1 ? "it" : "them"} and record ${c.stale === 1 ? "it" : "them"} again`);
    if (c.recorded > 0 && c.recorded < c.pieces) why.push(`${c.recorded} of ${c.pieces} pieces of feedback recorded`); // started and not finished; one not started is said by what to do now, not listed
    if (why.length) out.push({ id: c.id, label: c.label, why });
  }
  return out;
}
