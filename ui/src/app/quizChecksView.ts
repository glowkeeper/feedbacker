/**
 * What the Quiz checks screen shows, read from the workspace: how marks fell on each question, each finding with the
 * responses it compares and the educator's decision, the corrections they have recommended on the responses of the
 * findings they accepted, and their own comments on the quiz's design.
 */

import { FINDING_KIND, loadCheckedQuiz, questionLabel, quizVariance, type FindingDecision, type QuizCorrection, type VarianceRow, type Workspace } from "../core/index.ts";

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
}

export async function quizChecksView(ws: Workspace): Promise<QuizChecksView> {
  const { quiz, attempts, checks, decisions, recommendations } = await loadCheckedQuiz(ws);
  const questions = new Map(quiz.questions.map((q) => [q.id, q]));
  const corrections = new Map((recommendations?.corrections ?? []).map((c) => [responseKey(c.submission_id, c.question_id), c]));
  return {
    title: quiz.title,
    variance: quizVariance(quiz, attempts).map((v) => ({ ...v, question: questionLabel(questions.get(v.question_id)!) })),
    findings: checks.findings.map((f) => ({
      id: f.id,
      question_id: f.question_id,
      question: questionLabel(questions.get(f.question_id)!),
      question_number: f.question_number,
      kind: FINDING_KIND[f.kind],
      max_mark: f.max_mark,
      decision: decisions.get(f.id) ?? null,
      rows: f.compared.map((c) => ({ submission_id: c.submission_id, answer: c.response, mark: c.mark, correction: corrections.get(responseKey(c.submission_id, f.question_id)) ?? null })),
    })),
    corrections: corrections.size,
    designComments: recommendations?.design_comments ?? "",
  };
}
