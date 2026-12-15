/**
 * What the Quiz checks screen shows, read from the workspace: how marks fell on each question, each finding with the
 * responses it compares and the educator's decision, the corrections they have recommended on the responses of the
 * findings they accepted, and their own comments on the quiz's design.
 */

import { checkOwnMarking, educatorMarks, FINDING_KIND, loadCheckedQuiz, questionLabel, quizVariance, type FindingDecision, type QuizCorrection, type VarianceRow, type QuizFigure, type Workspace } from "../core/index.ts";

/** What a response is known by on this screen: who made it, and to which question. */
export const responseKey = (submissionId: string, questionId: string) => `${submissionId}/${questionId}`;

export interface FindingRow {
  submission_id: string;
  answer: string;
  mark: number;
  correction: QuizCorrection | null;
}

export interface FindingView {
  id: string;
  question_id: string;
  question: string;
  text: string; // the question as written, in full
  key: string | null; // the correct answer, as the source gives it
  figures: QuizFigure[]; // the pictures the question shows
  question_number: number;
  kind: string;
  max_mark: number;
  decision: FindingDecision | null;
  rows: FindingRow[];
}

export interface VarianceView extends VarianceRow {
  question: string;
}

export interface QuizChecksView {
  title: string;
  variance: VarianceView[];
  findings: FindingView[];
  corrections: number;
  designComments: string;
  /** How many responses the educator has marked: the checks can be run over those. */
  ownMarks: number;
}

/**
 * What the screen shows: the checks over the original marker's marks, which the educator decides on and recommends corrections to; or, with `own`,
 * the same checks over the educator's own marks, to read and put right in their own marking, with nothing to decide.
 */
export async function quizChecksView(ws: Workspace, own = false): Promise<QuizChecksView> {
  const loaded = await loadCheckedQuiz(ws);
  const { quiz, attempts } = loaded;
  const ownMarks = (await educatorMarks(ws, quiz)).length;
  const checks = own ? await checkOwnMarking(ws) : loaded.checks;
  const decisions = own ? new Map<string, FindingDecision>() : loaded.decisions;
  const recommendations = own ? null : loaded.recommendations;
  const questions = new Map(quiz.questions.map((q) => [q.id, q]));
  const corrections = new Map((recommendations?.corrections ?? []).map((c) => [responseKey(c.submission_id, c.question_id), c]));
  // A correction belongs to a response, and stands while any accepted finding holds that response. So a finding shows the corrections
  // on its responses only if it is accepted, or if no accepted finding holds them (left behind by a rejection, only to be taken back).
  const held = new Set(checks.findings.filter((f) => decisions.get(f.id) === "accepted").flatMap((f) => f.compared.map((c) => responseKey(c.submission_id, f.question_id))));
  const shownOn = (f: { id: string }, key: string) => decisions.get(f.id) === "accepted" || !held.has(key);
  return {
    title: quiz.title,
    variance: own ? [] : quizVariance(quiz, attempts).map((v) => ({ ...v, question: questionLabel(questions.get(v.question_id)!) })),
    findings: checks.findings.map((f) => ({
      id: f.id,
      question_id: f.question_id,
      question: questionLabel(questions.get(f.question_id)!),
      text: questions.get(f.question_id)!.text.replace(/[ \t]+/gu, " ").trim(),
      key: questions.get(f.question_id)!.key?.trim() || null,
      figures: questions.get(f.question_id)!.figures,
      question_number: f.question_number,
      kind: FINDING_KIND[f.kind],
      max_mark: f.max_mark,
      decision: decisions.get(f.id) ?? null,
      rows: f.compared.map((c) => {
        const key = responseKey(c.submission_id, f.question_id);
        return { submission_id: c.submission_id, answer: c.response, mark: c.mark, correction: shownOn(f, key) ? (corrections.get(key) ?? null) : null };
      }),
    })),
    corrections: corrections.size,
    designComments: recommendations?.design_comments ?? "",
    ownMarks,
  };
}
