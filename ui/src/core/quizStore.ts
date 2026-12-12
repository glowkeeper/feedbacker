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
import { acceptedResponses, checkQuizMarking, type QuizMarkingChecks } from "./quizChecks.ts";
import { AnswerEquivalence, FindingDecision, Quiz, QuizAttempt, QuizCorrection, QuizEquivalences, QuizFindingDecisions, QuizRecommendations } from "./models.ts";
import { redactor } from "./anonymise.ts";
import { withEntries, WorkspaceError, type KeyEntry, type Workspace } from "./workspace.ts";
import type { ByteSource } from "./zip.ts";

export const QUIZ = "quiz.json";
export const QUIZ_ATTEMPTS = "quiz-attempts";
export const QUIZ_FINDINGS = "quiz-findings.json";
export const QUIZ_RECOMMENDATIONS = "quiz-recommendations.json";
export const QUIZ_EQUIVALENCES = "quiz-equivalences.json";
/** The record of each call made about the quiz's answers, and what came back. */
export const QUIZ_CALLS = "quiz-calls";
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

export async function loadRecommendations(ws: Workspace): Promise<QuizRecommendations | null> {
  if (!(await ws.exists(QUIZ_RECOMMENDATIONS))) return null;
  const parsed = QuizRecommendations.safeParse(await ws.readJson(QUIZ_RECOMMENDATIONS));
  if (!parsed.success) throw new WorkspaceError(`${QUIZ_RECOMMENDATIONS} is not a valid record of recommendations`);
  return parsed.data;
}

/** The AI's suggestions of equal credit, or none while there are none. */
export async function loadEquivalences(ws: Workspace): Promise<QuizEquivalences | null> {
  if (!(await ws.exists(QUIZ_EQUIVALENCES))) return null;
  const parsed = QuizEquivalences.safeParse(await ws.readJson(QUIZ_EQUIVALENCES));
  if (!parsed.success) throw new WorkspaceError(`${QUIZ_EQUIVALENCES} is not a valid record of the AI's suggestions on the quiz's answers`);
  return parsed.data;
}

const sameHashes = (a: string[], b: string[]) => a.length === b.length && [...a].sort().every((h, i) => h === [...b].sort()[i]);

/**
 * Decisions and recommendations belong to the marks they were made on: the quiz's input hashes are the reviews it was
 * imported from. Importing different reviews leaves them behind, unused; importing the same ones again keeps them.
 */
const madeOn = <T extends { quiz_id: string; provenance: { input_hashes: string[] } }>(record: T | null, quiz: Quiz): T | null =>
  record && record.quiz_id === quiz.id && sameHashes(record.provenance.input_hashes, quiz.provenance.input_hashes) ? record : null;

/** The imported quiz, the checks on how it was marked, and the educator's decisions and recommendations so far. */
export async function loadCheckedQuiz(ws: Workspace) {
  const quiz = await loadQuiz(ws);
  if (!quiz) throw new WorkspaceError("import the quiz before checking how it was marked");
  const attempts = await loadQuizAttempts(ws);
  const decided = madeOn(await loadFindingDecisions(ws), quiz)?.decisions ?? [];
  return {
    quiz,
    attempts,
    checks: checkQuizMarking(quiz, attempts),
    decided,
    decisions: new Map(decided.map((d): [string, FindingDecision] => [d.finding_id, d.decision])),
    recommendations: madeOn(await loadRecommendations(ws), quiz),
    equivalences: madeOn(await loadEquivalences(ws), quiz)?.suggestions ?? [],
  };
}

/** Check how the imported quiz was marked, with the educator's decision (if any) beside each finding. */
export async function checkImportedQuiz(ws: Workspace): Promise<QuizMarkingChecks & { decisions: Map<string, FindingDecision> }> {
  const { checks, decisions } = await loadCheckedQuiz(ws);
  return { ...checks, decisions };
}

/** Record that the educator accepts or rejects a finding, replacing an earlier decision on it. Only a finding the checks now make can be decided. */
export function decideFinding(ws: Workspace, findingId: string, decision: FindingDecision, now: Date = new Date()): Promise<QuizFindingDecisions> {
  return inTurn(ws, () => recordDecision(ws, findingId, decision, now));
}

/** Changes to a workspace's quiz records go one after another, so that each is made on the file the one before wrote. */
const lastInTurn = new WeakMap<Workspace, Promise<unknown>>();
function inTurn<T>(ws: Workspace, run: () => Promise<T>): Promise<T> {
  const result = (lastInTurn.get(ws) ?? Promise.resolve()).then(run, run);
  lastInTurn.set(ws, result.catch(() => undefined));
  return result;
}

async function recordDecision(ws: Workspace, findingId: string, decision: FindingDecision, now: Date): Promise<QuizFindingDecisions> {
  const { quiz, checks, decided, equivalences } = await loadCheckedQuiz(ws);
  const known = [...checks.findings.map((f) => f.id), ...equivalences.map((e) => e.id)];
  if (!known.includes(findingId)) throw new WorkspaceError(`the checks and the AI's suggestions make no finding '${findingId}'`);
  const others = decided.filter((d) => d.finding_id !== findingId);
  const record = QuizFindingDecisions.parse({
    quiz_id: quiz.id,
    decisions: [...others, { finding_id: findingId, decision, decided_at: now.toISOString() }],
    provenance: { source: "manual entry", transformation: "recorded", actor: ownerOf(ws), timestamp: now.toISOString(), input_hashes: quiz.provenance.input_hashes },
  });
  await ws.writeJson(QUIZ_FINDINGS, record, { private: true });
  return record;
}

/** What the educator has recommended so far; a part left out stays as it is. */
interface Recommended {
  corrections: QuizCorrection[];
  design_comments: string | null;
}

/** Write the recommendations, with the educator's free text anonymised as a verdict's comment is. */
async function writeRecommendations(ws: Workspace, change: (current: Recommended) => Recommended, now: Date) {
  const quiz = await loadQuiz(ws);
  if (!quiz) throw new WorkspaceError("import the quiz before recommending changes to it");
  const recommendations = madeOn(await loadRecommendations(ws), quiz);
  const next = change({ corrections: recommendations?.corrections ?? [], design_comments: recommendations?.design_comments ?? null });
  const redact = await redactor(ws);
  const record = QuizRecommendations.parse({
    quiz_id: quiz.id,
    corrections: next.corrections.map((c) => ({ ...c, reason: redact.text(c.reason.trim()) })),
    design_comments: redact.text(next.design_comments?.trim() || null),
    provenance: { source: "manual entry", transformation: "recorded", actor: ownerOf(ws), timestamp: now.toISOString(), input_hashes: quiz.provenance.input_hashes },
  });
  await redact.keep();
  await ws.writeJson(QUIZ_RECOMMENDATIONS, record, { private: true });
  return record;
}

const without = (corrections: QuizCorrection[], submissionId: string, questionId: string) => corrections.filter((c) => c.submission_id !== submissionId || c.question_id !== questionId);

/**
 * Recommend a mark for a student's response, replacing an earlier recommendation on it. It must be on a response in an
 * accepted finding, and within the question's marks. It does not change the recorded mark.
 */
export function recommendCorrection(ws: Workspace, input: QuizCorrection, now: Date = new Date()): Promise<QuizRecommendations> {
  return inTurn(ws, async () => {
    const { quiz, checks, decisions } = await loadCheckedQuiz(ws);
    const question = quiz.questions.find((q) => q.id === input.question_id);
    if (!question || !acceptedResponses(checks.findings, decisions).has(`${input.submission_id}/${input.question_id}`)) {
      throw new WorkspaceError("only a response in a finding you have accepted can be recommended for a change");
    }
    if (!(input.proposed_mark >= 0)) throw new WorkspaceError("the proposed mark can't be negative");
    if (input.proposed_mark > question.max_mark) throw new WorkspaceError(`the proposed mark is more than the question's ${question.max_mark}`);
    if (!input.reason.trim()) throw new WorkspaceError("give the reason for the proposed mark");
    return writeRecommendations(ws, (r) => ({ ...r, corrections: [...without(r.corrections, input.submission_id, input.question_id), input] }), now);
  });
}

/** Set the educator's own comments on the design of the quiz; none clears them. */
export function setDesignComments(ws: Workspace, comments: string | null, now: Date = new Date()): Promise<QuizRecommendations> {
  return inTurn(ws, () => writeRecommendations(ws, (r) => ({ ...r, design_comments: comments }), now));
}

/** Take back the recommendation on a student's response; nothing happens if there is none. */
export function removeCorrection(ws: Workspace, submissionId: string, questionId: string, now: Date = new Date()): Promise<QuizRecommendations> {
  return inTurn(ws, () => writeRecommendations(ws, (r) => ({ ...r, corrections: without(r.corrections, submissionId, questionId) }), now));
}

/** Keep the AI's suggestions for one question in place of its earlier ones, and no other question's. */
export function keepSuggestions(ws: Workspace, quiz: Quiz, questionId: string, suggestions: AnswerEquivalence[], when: Date): Promise<void> {
  return inTurn(ws, async () => {
    const before = madeOn(await loadEquivalences(ws), quiz)?.suggestions ?? [];
    const record = QuizEquivalences.parse({
      quiz_id: quiz.id,
      suggestions: [...before.filter((s) => s.question_id !== questionId), ...suggestions],
      provenance: { source: "model calls", transformation: "generated", actor: ownerOf(ws), timestamp: when.toISOString(), input_hashes: quiz.provenance.input_hashes },
    });
    await ws.writeJson(QUIZ_EQUIVALENCES, record, { private: true });
  });
}
