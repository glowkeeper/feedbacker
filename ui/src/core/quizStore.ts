/**
 * An online quiz in a workspace: the quiz as `quiz.json` and each student's
 * attempt as `quiz-attempts/<id>.json`, made by importing the Moodle attempt
 * reviews (quizImport.ts). The records hold the students' answers and the
 * quiz's questions and key, so they are private to the workspace.
 */

import { ownerOf } from "./assessment.ts";
import { isExternalId, newKeyEntry } from "./request.ts";
import { replaceRecords } from "./replaceRecords.ts";
import { assembleQuiz, QuizImportError, readAttemptReview, type ParsedAttempt, type QuizImportWarning } from "./quizImport.ts";
import { checkQuizMarking, type QuizMarkingChecks } from "./quizChecks.ts";
import { FindingDecision, Quiz, QuizAttempt, QuizFindingDecisions } from "./models.ts";
import { withEntries, WorkspaceError, type KeyEntry, type Workspace } from "./workspace.ts";
import type { ByteSource } from "./zip.ts";

export const QUIZ = "quiz.json";
export const QUIZ_ATTEMPTS = "quiz-attempts";
export const QUIZ_FINDINGS = "quiz-findings.json";
export const quizAttemptPath = (submissionId: string) => `${QUIZ_ATTEMPTS}/${submissionId}.json`;

export interface QuizImportResult {
  quiz: Quiz;
  attempts: QuizAttempt[];
  warnings: QuizImportWarning[];
  /** Files that could not be read, and why; the rest were still imported. */
  failed: [string, string][];
}

/** The attempt files in the workspace, by file name. */
async function attemptFiles(ws: Workspace): Promise<string[]> {
  if (!(await ws.exists(QUIZ_ATTEMPTS))) return [];
  const entries = await ws.fs.list(QUIZ_ATTEMPTS);
  return entries.filter((e) => e.kind === "file" && e.name.endsWith(".json")).map((e) => e.name);
}

/** Read each PDF; one that can't be read, or isn't named by a student ID, is reported and the others go ahead. */
async function readAll(sources: ByteSource[]) {
  const parsed: ParsedAttempt[] = [];
  const failed: [string, string][] = [];
  for (const source of sources) {
    try {
      const attempt = await readAttemptReview(source.name, await source.read(0, source.size));
      if (!isExternalId(attempt.submission_id)) throw new QuizImportError(`'${source.name}' is not named by a student ID (letters and digits only)`);
      parsed.push(attempt);
    } catch (err) {
      failed.push([source.name, err instanceof Error ? err.message : String(err)]);
    }
  }
  if (!parsed.length) throw new QuizImportError(`None of the files could be read: ${failed.map(([n, why]) => `${n}: ${why}`).join("; ")}`);
  return { parsed, failed };
}

/**
 * A student's ID is read from the file name and goes only into the pseudonym key, as for a cohort or a sample; the
 * records carry the submission ID, the same for the student's essay or report in this workspace. The key only gains information.
 */
async function useSubmissionIds(ws: Workspace, parsed: ParsedAttempt[]): Promise<void> {
  const ids = parsed.map((a) => a.submission_id);
  const twice = ids.find((id, i) => ids.indexOf(id) !== i);
  if (twice) throw new QuizImportError(`Two files are named for the student ID '${twice}'; each student's attempt needs its own.`);
  const key = await ws.readKey();
  const entries: KeyEntry[] = [...key.entries];
  for (const attempt of parsed) {
    let entry = entries.find((e) => e.external_id === attempt.submission_id);
    if (!entry) entries.push((entry = newKeyEntry(entries, attempt.submission_id)));
    attempt.submission_id = entry.submission_id;
  }
  if (entries.length !== key.entries.length) await ws.writeKey(withEntries(key, entries));
}

/**
 * Import the attempt reviews in `sources` (one PDF for each student, named by the student's ID) as the workspace's quiz.
 * Nothing is written unless at least one file is read; a file that can't be read is reported and the others go ahead.
 */
export async function importQuizReviews(ws: Workspace, sources: ByteSource[], options: { replace?: boolean; now?: Date } = {}): Promise<QuizImportResult> {
  const pdfs = sources.filter((s) => /\.pdf$/i.test(s.name));
  if (!pdfs.length) throw new QuizImportError("Choose the attempt reviews: one PDF for each student, named by the student's ID.");
  if ((await ws.exists(QUIZ)) && !options.replace) throw new WorkspaceError("a quiz is already imported; use replace to import it again");
  const { parsed, failed } = await readAll(pdfs);
  await useSubmissionIds(ws, parsed);
  const assembled = assembleQuiz(parsed, { quizId: "quiz", actor: ownerOf(ws), now: options.now });
  await replaceRecords(ws, { folder: QUIZ_ATTEMPTS, records: new Map(assembled.attempts.map((a) => [`${a.submission_id}.json`, a])), index: { path: QUIZ, data: assembled.quiz } });
  // Decisions were made on the marks of the quiz that was there, so they don't carry over to another import.
  if (await ws.exists(QUIZ_FINDINGS)) await ws.fs.remove(QUIZ_FINDINGS);
  await ws.secure();
  return { ...assembled, failed };
}

export async function loadQuiz(ws: Workspace): Promise<Quiz | null> {
  if (!(await ws.exists(QUIZ))) return null;
  const parsed = Quiz.safeParse(await ws.readJson(QUIZ));
  if (!parsed.success) throw new WorkspaceError(`${QUIZ} is not a valid record of the quiz`);
  return parsed.data;
}

export async function loadQuizAttempts(ws: Workspace): Promise<QuizAttempt[]> {
  const out: QuizAttempt[] = [];
  for (const name of await attemptFiles(ws)) {
    const parsed = QuizAttempt.safeParse(await ws.readJson(`${QUIZ_ATTEMPTS}/${name}`));
    if (!parsed.success) throw new WorkspaceError(`${QUIZ_ATTEMPTS}/${name} is not a valid record of an attempt`);
    out.push(parsed.data);
  }
  return out.sort((a, b) => a.submission_id.localeCompare(b.submission_id));
}

/** The educator's decisions on the findings of the checks on the quiz's marking, or none while there are none. */
export async function loadFindingDecisions(ws: Workspace): Promise<QuizFindingDecisions | null> {
  if (!(await ws.exists(QUIZ_FINDINGS))) return null;
  const parsed = QuizFindingDecisions.safeParse(await ws.readJson(QUIZ_FINDINGS));
  if (!parsed.success) throw new WorkspaceError(`${QUIZ_FINDINGS} is not a valid record of decisions on the quiz's findings`);
  return parsed.data;
}

/** The imported quiz, the checks on how it was marked, and the educator's decisions so far. */
async function checkedQuiz(ws: Workspace) {
  const quiz = await loadQuiz(ws);
  if (!quiz) throw new WorkspaceError("import the quiz before checking how it was marked");
  const checks = checkQuizMarking(quiz, await loadQuizAttempts(ws));
  const record = await loadFindingDecisions(ws);
  // Decisions made on another quiz are not this quiz's.
  const decisions = record && record.quiz_id === quiz.id ? record.decisions : [];
  return { quiz, checks, decisions };
}

/** Check how the imported quiz was marked, with the educator's decision (if any) beside each finding. */
export async function checkImportedQuiz(ws: Workspace): Promise<QuizMarkingChecks & { decisions: Map<string, FindingDecision> }> {
  const { checks, decisions } = await checkedQuiz(ws);
  return { ...checks, decisions: new Map(decisions.map((d) => [d.finding_id, d.decision])) };
}

/** Record that the educator accepts or rejects a finding, replacing an earlier decision on it. Only a finding the checks now make can be decided. */
export function decideFinding(ws: Workspace, findingId: string, decision: FindingDecision, now: Date = new Date()): Promise<QuizFindingDecisions> {
  return afterEarlierDecisions(ws, () => recordDecision(ws, findingId, decision, now));
}

/** Decisions on one workspace go one after another, so that each is made on the file the one before wrote. */
const lastDecision = new WeakMap<Workspace, Promise<unknown>>();
function afterEarlierDecisions<T>(ws: Workspace, run: () => Promise<T>): Promise<T> {
  const result = (lastDecision.get(ws) ?? Promise.resolve()).then(run, run);
  lastDecision.set(ws, result.catch(() => undefined));
  return result;
}

async function recordDecision(ws: Workspace, findingId: string, decision: FindingDecision, now: Date): Promise<QuizFindingDecisions> {
  const { quiz, checks, decisions } = await checkedQuiz(ws);
  if (!checks.findings.some((f) => f.id === findingId)) throw new WorkspaceError(`the checks make no finding '${findingId}'`);
  const others = decisions.filter((d) => d.finding_id !== findingId);
  const record = QuizFindingDecisions.parse({
    quiz_id: quiz.id,
    decisions: [...others, { finding_id: findingId, decision, decided_at: now.toISOString() }],
    provenance: { source: "manual entry", transformation: "recorded", actor: ownerOf(ws), timestamp: now.toISOString() },
  });
  await ws.writeJson(QUIZ_FINDINGS, record, { private: true });
  return record;
}
