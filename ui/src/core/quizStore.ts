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
import { acceptedResponses, checkQuizMarking, normalAnswer, type QuizMarkingChecks } from "./quizChecks.ts";
import { AnswerEquivalence, EducatorMark, FindingDecision, Quiz, QuizAttempt, QuizCorrection, QuizEquivalences, QuizFeedback, QuizFeedbackItem, QuizFindingDecisions, QuizMarks, type MarkProposal, QuizNoRubric, QuizProposals, QuizRecommendations, QuizSchemes, type SuggestedScheme } from "./models.ts";
import { RUBRIC } from "./rubric.ts";
import { redactor } from "./anonymise.ts";
import { withEntries, WorkspaceError, type KeyEntry, type Workspace } from "./workspace.ts";
import type { ByteSource } from "./zip.ts";

export const QUIZ = "quiz.json";
export const QUIZ_ATTEMPTS = "quiz-attempts";
/** The pictures the quiz shows, each as `<sha256>.png`. */
export const QUIZ_FIGURES = "quiz-figures";
export const QUIZ_FINDINGS = "quiz-findings.json";
export const QUIZ_RECOMMENDATIONS = "quiz-recommendations.json";
export const QUIZ_EQUIVALENCES = "quiz-equivalences.json";
export const QUIZ_NO_RUBRIC = "quiz-no-rubric.json";
export const QUIZ_TEXT_APPROVAL = "quiz-text-approval.json";
export const QUIZ_FIGURE_APPROVAL = "quiz-figure-approval.json";
export const QUIZ_SCHEMES = "quiz-schemes.json";
export const QUIZ_MARKS = "quiz-marks.json";
export const QUIZ_PROPOSALS = "quiz-proposals.json";
export const QUIZ_FEEDBACK = "quiz-feedback.json";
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
  for (const [sha, bytes] of assembled.figureFiles) await ws.writeBytes(`${QUIZ_FIGURES}/${sha}.png`, bytes);
  await ws.secure();
  return { ...assembled, failed };
}

/** A picture a question shows, as a PNG; null if it is not there. */
export const loadQuizFigure = (ws: Workspace, sha256: string): Promise<Uint8Array | null> => (/^[0-9a-f]{64}$/.test(sha256) ? ws.readBytes(`${QUIZ_FIGURES}/${sha256}.png`) : Promise.resolve(null));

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
export const loadFindingDecisions = (ws: Workspace): Promise<QuizFindingDecisions | null> => loadRecord(ws, QUIZ_FINDINGS, QuizFindingDecisions, "decisions on the quiz's findings");

export const loadRecommendations = (ws: Workspace): Promise<QuizRecommendations | null> => loadRecord(ws, QUIZ_RECOMMENDATIONS, QuizRecommendations, "recommendations");

/** The AI's suggestions of equal credit, or none while there are none. */
export const loadEquivalences = (ws: Workspace): Promise<QuizEquivalences | null> => loadRecord(ws, QUIZ_EQUIVALENCES, QuizEquivalences, "the AI's suggestions on the quiz's answers");

/** The educator's statement that no rubric was supplied, or none while there is none. */
export const loadNoRubric = (ws: Workspace): Promise<QuizNoRubric | null> => loadRecord(ws, QUIZ_NO_RUBRIC, QuizNoRubric, "that no rubric was supplied");

/** The schemes the AI suggested and the educator adopted, or none while there are none. */
export const loadSchemes = (ws: Workspace): Promise<QuizSchemes | null> => loadRecord(ws, QUIZ_SCHEMES, QuizSchemes, "the quiz's suggested schemes");

const sameHashes = (a: string[], b: string[]) => a.length === b.length && [...a].sort().every((h, i) => h === [...b].sort()[i]);

/**
 * Decisions and recommendations belong to the marks they were made on: the quiz's input hashes are the reviews it was
 * imported from. Importing different reviews leaves them behind, unused; importing the same ones again keeps them.
 */
export const madeOn = <T extends { quiz_id: string; provenance: { input_hashes: string[] } }>(record: T | null, quiz: Quiz): T | null =>
  record && record.quiz_id === quiz.id && sameHashes(record.provenance.input_hashes, quiz.provenance.input_hashes) ? record : null;

/** The imported quiz, the checks on how it was marked, and the educator's decisions and recommendations so far. */
export async function loadCheckedQuiz(ws: Workspace) {
  const quiz = await loadQuiz(ws);
  if (!quiz) throw new WorkspaceError("import the quiz before checking how it was marked");
  const attempts = await loadQuizAttempts(ws);
  const noRubric = (await noRubricSupplied(ws, quiz)) ? await loadNoRubric(ws) : null;
  const asked = madeOn(await loadEquivalences(ws), quiz);
  const decided = madeOn(await loadFindingDecisions(ws), quiz)?.decisions ?? [];
  return {
    quiz,
    attempts,
    checks: checkQuizMarking(quiz, attempts),
    decided,
    decisions: new Map(decided.map((d): [string, FindingDecision] => [d.finding_id, d.decision])),
    recommendations: madeOn(await loadRecommendations(ws), quiz),
    equivalences: asked?.suggestions ?? [],
    equivalencesAsked: asked !== null, // a run that found nothing still records that the AI was asked
    noRubric,
    schemes: noRubric ? madeOn(await loadSchemes(ws), quiz) : null, // suggested schemes belong to the statement that no rubric was supplied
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
export function inTurn<T>(ws: Workspace, run: () => Promise<T>): Promise<T> {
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
  marks_agreement?: "yes" | "broadly" | "no" | null;
  feedback_agreement?: "yes" | "partly" | "no" | null;
}

/** Write the recommendations, with the educator's free text anonymised as a verdict's comment is. */
async function writeRecommendations(ws: Workspace, change: (current: Recommended) => Recommended, now: Date) {
  const quiz = await loadQuiz(ws);
  if (!quiz) throw new WorkspaceError("import the quiz before recommending changes to it");
  const recommendations = madeOn(await loadRecommendations(ws), quiz);
  const next = change({ corrections: recommendations?.corrections ?? [], design_comments: recommendations?.design_comments ?? null, marks_agreement: recommendations?.marks_agreement ?? null, feedback_agreement: recommendations?.feedback_agreement ?? null });
  const redact = await redactor(ws);
  const record = QuizRecommendations.parse({
    quiz_id: quiz.id,
    corrections: next.corrections.map((c) => ({ ...c, reason: redact.text(c.reason.trim()) })),
    design_comments: redact.text(next.design_comments?.trim() || null),
    marks_agreement: next.marks_agreement ?? null,
    feedback_agreement: next.feedback_agreement ?? null,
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

/** The moderator's overall judgement, as the moderation form asks for it; null takes one back. */
export function setModeratorJudgement(ws: Workspace, judgement: { marks_agreement?: "yes" | "broadly" | "no" | null; feedback_agreement?: "yes" | "partly" | "no" | null }, now: Date = new Date()): Promise<QuizRecommendations> {
  return inTurn(ws, () =>
    writeRecommendations(
      ws,
      (r) => {
        const next = { ...r };
        for (const key of ["marks_agreement", "feedback_agreement"] as const) {
          if (judgement[key] === undefined) continue;
          (next as Record<string, unknown>)[key] = judgement[key];
        }
        return next;
      },
      now,
    ),
  );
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

/** Whether it stands that no rubric was supplied for the quiz: the educator said so, and none has been supplied since. */
export async function noRubricSupplied(ws: Workspace, quiz: Quiz): Promise<boolean> {
  const said = await loadNoRubric(ws);
  return !!said && (!said.quiz_id || said.quiz_id === quiz.id) && !(await ws.exists(RUBRIC));
}

/**
 * The quiz as the AI is asked about it: where the source gave no scheme for a question, the one the educator adopted,
 * for as long as it stands that no rubric was supplied. The source's own scheme always wins.
 */
export async function withAdoptedSchemes(ws: Workspace, quiz: Quiz): Promise<Quiz> {
  if (!(await noRubricSupplied(ws, quiz))) return quiz;
  const adopted = new Map((madeOn(await loadSchemes(ws), quiz)?.adopted ?? []).map((a) => [a.question_id, a.text]));
  return { ...quiz, questions: quiz.questions.map((q) => (q.scheme?.trim() ? q : { ...q, scheme: adopted.get(q.id) ?? q.scheme })) };
}

/** Say that no rubric was supplied for the quiz. It can't be said when a rubric is. */
export function chooseNoRubric(ws: Workspace, note: string | null = null, now: Date = new Date()): Promise<QuizNoRubric> {
  return inTurn(ws, async () => {
    const quiz = await loadQuiz(ws);
    if (await ws.exists(RUBRIC)) throw new WorkspaceError("a rubric has been supplied, so it can't be said that none was");
    const redact = await redactor(ws);
    const record = QuizNoRubric.parse({
      ...(quiz ? { quiz_id: quiz.id } : {}),
      note: redact.text(note?.trim() || null),
      provenance: { source: "manual entry", transformation: "recorded", actor: ownerOf(ws), timestamp: now.toISOString(), input_hashes: quiz?.provenance.input_hashes ?? [] },
    });
    await redact.keep();
    await ws.writeJson(QUIZ_NO_RUBRIC, record, { private: true });
    return record;
  });
}

/** Take back the statement that no rubric was supplied; nothing happens if it wasn't made. */
export function clearNoRubric(ws: Workspace): Promise<void> {
  return inTurn(ws, async () => {
    if (await ws.exists(QUIZ_NO_RUBRIC)) await ws.fs.remove(QUIZ_NO_RUBRIC);
  });
}

/** What the educator has of the schemes so far, to change one part of. */
const schemesOf = async (ws: Workspace, quiz: Quiz) => madeOn(await loadSchemes(ws), quiz);

async function writeSchemes(ws: Workspace, quiz: Quiz, next: Pick<QuizSchemes, "suggestions" | "adopted" | "provenance">) {
  const record = QuizSchemes.parse({ quiz_id: quiz.id, ...next });
  await ws.writeJson(QUIZ_SCHEMES, record, { private: true });
  return record;
}

/** Keep the AI's suggested scheme for one question in place of its earlier one; the schemes the educator adopted stay as they are. */
export function keepSchemeSuggestion(ws: Workspace, quiz: Quiz, suggestion: SuggestedScheme, when: Date): Promise<void> {
  return inTurn(ws, async () => {
    const before = await schemesOf(ws, quiz);
    const others = (before?.suggestions ?? []).filter((s) => s.question_id !== suggestion.question_id);
    const provenance = { source: "model calls", transformation: "generated" as const, actor: ownerOf(ws), timestamp: when.toISOString(), input_hashes: quiz.provenance.input_hashes };
    await writeSchemes(ws, quiz, { suggestions: [...others, suggestion], adopted: before?.adopted ?? [], provenance });
  });
}

/**
 * Adopt the AI's suggested scheme for a question as the scheme for it, in the educator's own words if they give any,
 * replacing an earlier one. The wording is anonymised as a comment is. Only a question the AI suggested a scheme for can be adopted.
 */
export function adoptScheme(ws: Workspace, questionId: string, words: string | null = null, now: Date = new Date()): Promise<QuizSchemes> {
  return inTurn(ws, async () => {
    const quiz = await loadQuiz(ws);
    if (!quiz) throw new WorkspaceError("import the quiz before adopting a scheme for it");
    const before = await schemesOf(ws, quiz);
    const suggestion = before?.suggestions.find((s) => s.question_id === questionId);
    if (!before || !suggestion) throw new WorkspaceError("only a scheme the AI has suggested can be adopted");
    const redact = await redactor(ws);
    const changed = Boolean(words?.trim()) && words!.trim() !== suggestion.text;
    const text = redact.text(changed ? words!.trim() : suggestion.text) ?? suggestion.text;
    await redact.keep();
    const adopted = [...before.adopted.filter((a) => a.question_id !== questionId), { question_id: questionId, text, edited: changed, adopted_at: now.toISOString() }];
    return writeSchemes(ws, quiz, { ...before, adopted }); // what the AI wrote keeps the record of where it came from; each adoption has its own time
  });
}

/** Take back the adopted scheme for a question; nothing happens if there is none. */
export function dropScheme(ws: Workspace, questionId: string): Promise<void> {
  return inTurn(ws, async () => {
    const quiz = await loadQuiz(ws);
    const before = quiz && (await schemesOf(ws, quiz));
    if (!quiz || !before?.adopted.some((a) => a.question_id === questionId)) return;
    await writeSchemes(ws, quiz, { ...before, adopted: before.adopted.filter((a) => a.question_id !== questionId) });
  });
}

// --- Marking the quiz ---------------------------------------------------------------------------------------------

/** Read a record of the quiz's, or none while there is none. */
async function loadRecord<T>(ws: Workspace, path: string, schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } }, what: string): Promise<T | null> {
  if (!(await ws.exists(path))) return null;
  const parsed = schema.safeParse(await ws.readJson(path));
  if (!parsed.success) throw new WorkspaceError(`${path} is not a valid record of ${what}`);
  return parsed.data;
}

/** The educator's own marks, or none while there are none. */
export const loadMarks = (ws: Workspace) => loadRecord(ws, QUIZ_MARKS, QuizMarks, "the educator's marks on the quiz");
/** The AI's proposed marks, or none while there are none. */
export const loadProposals = (ws: Workspace) => loadRecord(ws, QUIZ_PROPOSALS, QuizProposals, "the AI's proposed marks on the quiz");
/** The feedback drafted for the quiz's questions, or none while there is none. */
export const loadQuizFeedback = (ws: Workspace) => loadRecord(ws, QUIZ_FEEDBACK, QuizFeedback, "the feedback drafted on the quiz");

const manualProvenance = (ws: Workspace, quiz: Quiz, when: Date) => ({ source: "manual entry", transformation: "recorded" as const, actor: ownerOf(ws), timestamp: when.toISOString(), input_hashes: quiz.provenance.input_hashes });
const modelProvenance = (ws: Workspace, quiz: Quiz, when: Date) => ({ source: "model calls", transformation: "generated" as const, actor: ownerOf(ws), timestamp: when.toISOString(), input_hashes: quiz.provenance.input_hashes });

export async function educatorMarks(ws: Workspace, quiz: Quiz) {
  return madeOn(await loadMarks(ws), quiz)?.marks ?? [];
}

/** The feedback drafted so far on this quiz. */
export async function feedbackOf(ws: Workspace, quiz: Quiz) {
  return madeOn(await loadQuizFeedback(ws), quiz)?.items ?? [];
}




async function writeMarks(ws: Workspace, quiz: Quiz, marks: QuizMarks["marks"], when: Date) {
  const record = QuizMarks.parse({ quiz_id: quiz.id, marks, provenance: manualProvenance(ws, quiz, when) });
  await ws.writeJson(QUIZ_MARKS, record, { private: true });
  return record;
}

/** The mark a response can be given: a response that was made, to a question of the quiz, within what the question is worth. */
async function checkedMark(ws: Workspace, quiz: Quiz, submissionId: string, questionId: string, mark: number) {
  const question = quiz.questions.find((q) => q.id === questionId);
  const attempt = (await ws.exists(quizAttemptPath(submissionId))) ? QuizAttempt.safeParse(await ws.readJson(quizAttemptPath(submissionId))) : null;
  const response = attempt?.success ? attempt.data.responses.find((r) => r.question_id === questionId) : undefined;
  if (!question || !response) throw new WorkspaceError(`there is no response by ${submissionId} to question '${questionId}'`);
  if (!(mark >= 0)) throw new WorkspaceError("a mark can't be negative");
  if (mark > question.max_mark) throw new WorkspaceError(`the mark is more than the question's ${question.max_mark}`);
}

/** Feedback is written for the mark that was given: when that mark changes or is taken back, the feedback on the response goes, drafted or approved, for it explains what no longer stands. */
async function dropFeedbackOn(ws: Workspace, quiz: Quiz, responses: Set<string>) {
  const record = madeOn(await loadQuizFeedback(ws), quiz);
  if (!record?.items.some((i) => responses.has(`${i.submission_id}/${i.question_id}`))) return;
  await ws.writeJson(QUIZ_FEEDBACK, QuizFeedback.parse({ ...record, items: record.items.filter((i) => !responses.has(`${i.submission_id}/${i.question_id}`)) }), { private: true });
}

interface MarkInput {
  submission_id: string;
  question_id: string;
  mark: number;
  comment?: string | null;
  from_proposal?: string | null;
}

/**
 * Record the educator's marks on responses, each replacing an earlier one, all or none, in one write. The marks
 * imported with the attempts are not changed.
 */
export function markResponses(ws: Workspace, inputs: MarkInput[], now: Date = new Date()): Promise<QuizMarks> {
  return inTurn(ws, async () => {
    const quiz = await loadQuiz(ws);
    if (!quiz) throw new WorkspaceError("import the quiz before marking it");
    for (const input of inputs) await checkedMark(ws, quiz, input.submission_id, input.question_id, input.mark);
    const redact = await redactor(ws);
    const marks = new Map((await educatorMarks(ws, quiz)).map((m) => [`${m.submission_id}/${m.question_id}`, m]));
    const changed = new Set<string>();
    let commented = false;
    for (const input of inputs) {
      const comment = input.comment?.trim() || null;
      commented ||= comment !== null;
      const mark = EducatorMark.parse({ submission_id: input.submission_id, question_id: input.question_id, mark: input.mark, comment: redact.text(comment), from_proposal: input.from_proposal ?? null, marked_at: now.toISOString() });
      const key = `${mark.submission_id}/${mark.question_id}`;
      const old = marks.get(key);
      if (old && (old.mark !== mark.mark || (old.comment ?? null) !== (mark.comment ?? null))) changed.add(key); // feedback is written from the mark and the comment, so a change to either takes it back
      marks.set(key, mark);
    }
    if (commented) await redact.keep();
    const record = await writeMarks(ws, quiz, [...marks.values()], now);
    if (changed.size) await dropFeedbackOn(ws, quiz, changed);
    return record;
  });
}

/** Record the educator's mark on a response, replacing an earlier one. The mark imported with the attempt is not changed. */
export const markResponse = (ws: Workspace, input: MarkInput, now: Date = new Date()): Promise<QuizMarks> => markResponses(ws, [input], now);

/** Take back the educator's marks on one question from these students; nothing happens for a student with none. */
export function unmarkResponses(ws: Workspace, submissionIds: string[], questionId: string, now: Date = new Date()): Promise<void> {
  return inTurn(ws, async () => {
    const quiz = await loadQuiz(ws);
    if (!quiz) return;
    const taken = new Set(submissionIds.map((id) => `${id}/${questionId}`));
    const marks = await educatorMarks(ws, quiz);
    const kept = marks.filter((m) => !taken.has(`${m.submission_id}/${m.question_id}`));
    if (kept.length === marks.length) return;
    await writeMarks(ws, quiz, kept, now);
    await dropFeedbackOn(ws, quiz, taken);
  });
}

/** Take back the educator's mark on a response; nothing happens if there is none. */
export const unmarkResponse = (ws: Workspace, submissionId: string, questionId: string, now: Date = new Date()): Promise<void> => unmarkResponses(ws, [submissionId], questionId, now);

/** Keep the AI's proposed marks, each in place of an earlier one for the same answer. */
export function keepProposals(ws: Workspace, quiz: Quiz, proposals: MarkProposal[], when: Date): Promise<void> {
  return inTurn(ws, async () => {
    const before = madeOn(await loadProposals(ws), quiz)?.proposals ?? [];
    const replaced = new Set(proposals.map((p) => p.id));
    const record = QuizProposals.parse({ quiz_id: quiz.id, proposals: [...before.filter((p) => !replaced.has(p.id)), ...proposals], provenance: modelProvenance(ws, quiz, when) });
    await ws.writeJson(QUIZ_PROPOSALS, record, { private: true });
  });
}

/**
 * Accept the AI's proposed mark for an answer: it becomes the educator's mark on each response with that answer that
 * they haven't marked, and each says which proposal it came from. A mark they have given is never replaced. Returns
 * how many responses were marked.
 */
export function acceptProposal(ws: Workspace, proposalId: string, now: Date = new Date()): Promise<number> {
  return inTurn(ws, async () => {
    const quiz = await loadQuiz(ws);
    if (!quiz) throw new WorkspaceError("import the quiz before accepting a proposed mark");
    const proposal = madeOn(await loadProposals(ws), quiz)?.proposals.find((p) => p.id === proposalId);
    const question = quiz.questions.find((q) => q.id === proposal?.question_id);
    if (!proposal || !question) throw new WorkspaceError(`the AI has proposed no mark '${proposalId}'`);
    if (proposal.proposed_mark > question.max_mark) throw new WorkspaceError(`the proposed mark is more than the question's ${question.max_mark}`);
    const marked = await educatorMarks(ws, quiz);
    const has = new Set(marked.map((m) => `${m.submission_id}/${m.question_id}`));
    const added = (await loadQuizAttempts(ws)).flatMap((a) =>
      a.responses
        .filter((r) => r.question_id === proposal.question_id && r.response?.trim() && normalAnswer(question, r.response) === proposal.normal && !has.has(`${a.submission_id}/${r.question_id}`))
        .map((r) => EducatorMark.parse({ submission_id: a.submission_id, question_id: r.question_id, mark: proposal.proposed_mark, comment: null, from_proposal: proposal.id, marked_at: now.toISOString() })),
    );
    if (added.length) await writeMarks(ws, quiz, [...marked, ...added], now);
    return added.length;
  });
}

/** Accept every mark the AI proposed, for each answer's responses the educator hasn't marked; a mark they have given is never replaced. */
export async function acceptAllProposals(ws: Workspace, now: Date = new Date()): Promise<{ answers: number; responses: number }> {
  const quiz = await loadQuiz(ws);
  if (!quiz) throw new WorkspaceError("import the quiz before accepting proposed marks");
  let answers = 0;
  let responses = 0;
  for (const p of madeOn(await loadProposals(ws), quiz)?.proposals ?? []) {
    const n = await acceptProposal(ws, p.id, now);
    if (n) answers++;
    responses += n;
  }
  return { answers, responses };
}

/**
 * What follows from answers the educator accepted as deserving the same credit as the key: each of those answers earns the question's full
 * marks, on every response with that answer that they haven't already marked. It is their decision carried through, so no AI is asked; each
 * mark says which accepted suggestion it came from. An accepted suggestion that doesn't include the key says nothing about the mark, and is left alone.
 */
async function pendingEqualCredit(ws: Workspace, quiz: Quiz, now: Date): Promise<{ answers: number; marked: EducatorMark[]; added: EducatorMark[] }> {
  const decisions = new Map((madeOn(await loadFindingDecisions(ws), quiz)?.decisions ?? []).map((d) => [d.finding_id, d.decision]));
  const accepted = (madeOn(await loadEquivalences(ws), quiz)?.suggestions ?? []).filter((e) => decisions.get(e.id) === "accepted" && e.answers.some((a) => a.normal == null));
  const marked = await educatorMarks(ws, quiz);
  const has = new Set(marked.map((m) => `${m.submission_id}/${m.question_id}`));
  const attempts = await loadQuizAttempts(ws);
  const added: EducatorMark[] = [];
  let answers = 0;
  for (const e of accepted) {
    const question = quiz.questions.find((q) => q.id === e.question_id);
    if (!question) continue;
    for (const answer of e.answers) {
      if (answer.normal == null) continue; // the key itself
      answers++;
      for (const a of attempts) {
        for (const r of a.responses) {
          if (r.question_id !== question.id || !r.response?.trim() || normalAnswer(question, r.response) !== answer.normal || has.has(`${a.submission_id}/${r.question_id}`)) continue;
          has.add(`${a.submission_id}/${r.question_id}`);
          added.push(EducatorMark.parse({ submission_id: a.submission_id, question_id: r.question_id, mark: question.max_mark, comment: null, from_proposal: e.id, marked_at: now.toISOString() }));
        }
      }
    }
  }
  return { answers, marked, added };
}

/** How many answers, and how many responses of them not yet marked, the educator's accepted equal credit would mark. */
export async function equalCreditPending(ws: Workspace): Promise<{ answers: number; responses: number }> {
  const quiz = await loadQuiz(ws);
  if (!quiz) return { answers: 0, responses: 0 };
  const { answers, added } = await pendingEqualCredit(ws, quiz, new Date());
  return { answers, responses: added.length };
}

export function markAcceptedEqualCredit(ws: Workspace, now: Date = new Date()): Promise<{ answers: number; responses: number }> {
  return inTurn(ws, async () => {
    const quiz = await loadQuiz(ws);
    if (!quiz) throw new WorkspaceError("import the quiz before marking it");
    const { answers, marked, added } = await pendingEqualCredit(ws, quiz, now);
    if (added.length) await writeMarks(ws, quiz, [...marked, ...added], now);
    return { answers, responses: added.length };
  });
}

/** The checks on how the quiz was marked, run over the educator's own marks and not the imported ones: a response they haven't marked has no mark. */
export async function checkOwnMarking(ws: Workspace): Promise<QuizMarkingChecks> {
  const quiz = await loadQuiz(ws);
  if (!quiz) throw new WorkspaceError("import the quiz before checking how it was marked");
  const own = new Map((await educatorMarks(ws, quiz)).map((m) => [`${m.submission_id}/${m.question_id}`, m.mark]));
  const attempts = (await loadQuizAttempts(ws)).map((a) => ({ ...a, responses: a.responses.map((r) => ({ ...r, mark: own.get(`${a.submission_id}/${r.question_id}`) ?? null })) }));
  return checkQuizMarking(quiz, attempts);
}

/** Keep the feedback drafted, each item in place of an earlier one on the same response. */
export function keepQuizFeedback(ws: Workspace, quiz: Quiz, items: QuizFeedbackItem[], when: Date): Promise<void> {
  return inTurn(ws, async () => {
    const before = madeOn(await loadQuizFeedback(ws), quiz)?.items ?? [];
    // A response the educator has edited or approved since the request was made keeps their words.
    const theirs = new Set(before.filter((i) => i.edited || i.approved).map((i) => `${i.submission_id}/${i.question_id}`));
    const fresh = items.filter((i) => !theirs.has(`${i.submission_id}/${i.question_id}`));
    const replaced = new Set(fresh.map((i) => `${i.submission_id}/${i.question_id}`));
    const record = QuizFeedback.parse({ quiz_id: quiz.id, items: [...before.filter((i) => !replaced.has(`${i.submission_id}/${i.question_id}`)), ...fresh], provenance: modelProvenance(ws, quiz, when) });
    await ws.writeJson(QUIZ_FEEDBACK, record, { private: true });
  });
}

/** Change the feedback on a response, in the educator's words (anonymised as a comment is), or approve it as it is. Editing takes back an approval. */
function changeQuizFeedback(ws: Workspace, submissionId: string, questionId: string, change: (item: QuizFeedbackItem, redact: Awaited<ReturnType<typeof redactor>>) => QuizFeedbackItem, now: Date) {
  return inTurn(ws, async () => {
    const quiz = await loadQuiz(ws);
    const record = quiz && madeOn(await loadQuizFeedback(ws), quiz);
    const item = record?.items.find((i) => i.submission_id === submissionId && i.question_id === questionId);
    if (!quiz || !record || !item) throw new WorkspaceError(`no feedback has been drafted for ${submissionId} on question '${questionId}'`);
    const redact = await redactor(ws);
    const changed = QuizFeedbackItem.parse(change(item, redact));
    await redact.keep();
    const next = QuizFeedback.parse({ ...record, items: record.items.map((i) => (i === item ? changed : i)), provenance: { ...record.provenance, timestamp: now.toISOString() } });
    await ws.writeJson(QUIZ_FEEDBACK, next, { private: true });
    return changed;
  });
}

export const editQuizFeedback = (ws: Workspace, submissionId: string, questionId: string, words: string, now: Date = new Date()) =>
  !words.trim()
    ? Promise.reject(new WorkspaceError("the feedback can't be left empty"))
    : changeQuizFeedback(ws, submissionId, questionId, (item, redact) => ({ ...item, text: redact.text(words.trim()) ?? item.text, edited: true, approved: false }), now);

export const approveQuizFeedback = (ws: Workspace, submissionId: string, questionId: string, now: Date = new Date()) => changeQuizFeedback(ws, submissionId, questionId, (item) => ({ ...item, approved: true }), now);
