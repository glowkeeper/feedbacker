/**
 * What the Quiz feedback screen shows, read from the workspace: the feedback drafted for each student on each question they
 * lost marks on, with the student's answer and the educator's mark beside it, so it can be edited and approved.
 */

import { educatorMarks, feedbackOf, loadCheckedQuiz, questionLabel, type Workspace } from "../core/index.ts";
import { responseKey } from "./quizChecksView.ts";
import { NO_ANSWER } from "./quizMarkingView.ts";

export interface FeedbackRow {
  submission_id: string;
  answer: string;
  mark: number;
  text: string;
  edited: boolean;
  approved: boolean;
}

export interface QuestionFeedback {
  question_id: string;
  question: string;
  max_mark: number;
  rows: FeedbackRow[];
}

export interface QuizFeedbackView {
  questions: QuestionFeedback[];
  drafted: number;
  approved: number;
  /** Whether the educator has marked anything, which feedback is written for. */
  marked: number;
}

export async function quizFeedbackView(ws: Workspace): Promise<QuizFeedbackView> {
  const { quiz, attempts } = await loadCheckedQuiz(ws);
  const [marks, items] = await Promise.all([educatorMarks(ws, quiz), feedbackOf(ws, quiz)]);
  const own = new Map(marks.map((m) => [responseKey(m.submission_id, m.question_id), m.mark]));
  const answers = new Map(attempts.flatMap((a) => a.responses.map((r): [string, string] => [responseKey(a.submission_id, r.question_id), r.response?.trim() || NO_ANSWER])));
  const questions = [...quiz.questions]
    .sort((a, b) => a.number - b.number)
    .map((q): QuestionFeedback => ({
      question_id: q.id,
      question: questionLabel(q),
      max_mark: q.max_mark,
      rows: items
        .filter((i) => i.question_id === q.id)
        .sort((a, b) => a.submission_id.localeCompare(b.submission_id))
        .map((i) => ({ submission_id: i.submission_id, answer: answers.get(responseKey(i.submission_id, q.id)) ?? "", mark: own.get(responseKey(i.submission_id, q.id)) ?? 0, text: i.text, edited: i.edited, approved: i.approved })),
    }))
    .filter((q) => q.rows.length);
  return { questions, drafted: items.length, approved: items.filter((i) => i.approved).length, marked: marks.length };
}
