/**
 * What the Quiz marking screen shows, read from the workspace: for each question, its distinct answers, who gave each, the
 * marks the original marker gave them (shown apart, never changed), the educator's own marks, and the AI's proposed mark for
 * each answer. Marking is by answer: marking an answer marks every student who gave it.
 */

import { educatorMarks, loadCheckedQuiz, loadProposals, normalAnswer, withAdoptedSchemes, questionLabel, markResponses, unmarkResponses, type MarkProposal, type Quiz, type Workspace } from "../core/index.ts";
import { responseKey } from "./quizChecksView.ts";
import { formatNumber } from "../core/strings.ts";

export interface AnswerGroup {
  normal: string;
  /** The answer as the first student gave it. */
  answer: string;
  students: string[];
  /** The marks the original marker gave these responses, as words: "5", "2.5 or 5", "none recorded". */
  original: string;
  /** The educator's mark if every student with this answer has the same one, and how many have been marked. */
  own: number | null;
  marked: number;
  comment: string;
  proposal: MarkProposal | null;
}

export interface QuestionMarking {
  question_id: string;
  question: string;
  number: number;
  max_mark: number;
  groups: AnswerGroup[];
  /** Responses the educator has marked, of all of them. */
  marked: number;
  responses: number;
}

export interface QuizMarkingView {
  title: string;
  questions: QuestionMarking[];
  /** Whether any question has a key or a scheme to propose a mark against, so asking the AI has something to do. */
  canPropose: boolean;
}

export const NO_ANSWER = "(no answer)";

/** The marks the original marker gave, said once each, lowest first. */
function originalWords(marks: (number | null)[]): string {
  const given = [...new Set(marks.filter((m): m is number => m !== null))].sort((a, b) => a - b);
  return given.length ? given.map(formatNumber).join(" or ") : "none recorded";
}

export async function quizMarkingView(ws: Workspace): Promise<QuizMarkingView> {
  const { quiz, attempts } = await loadCheckedQuiz(ws);
  const asked = await withAdoptedSchemes(ws, quiz); // the quiz as the AI is asked about it, with any scheme the educator adopted
  const own = new Map((await educatorMarks(ws, quiz)).map((m) => [responseKey(m.submission_id, m.question_id), m]));
  const proposals = new Map(((await loadProposals(ws))?.proposals ?? []).map((p) => [p.id, p]));
  const questions = [...quiz.questions]
    .sort((a, b) => a.number - b.number)
    .map((q): QuestionMarking => {
      const found = new Map<string, { answer: string; students: string[]; original: (number | null)[]; own: number[]; comments: Set<string> }>();
      for (const attempt of attempts) {
        const r = attempt.responses.find((x) => x.question_id === q.id);
        if (!r) continue;
        const blank = !r.response?.trim();
        const normal = blank ? "" : normalAnswer(q, r.response!);
        const g = found.get(normal) ?? { answer: blank ? NO_ANSWER : r.response!.trim(), students: [], original: [], own: [], comments: new Set<string>() };
        g.students.push(attempt.submission_id);
        g.original.push(r.mark);
        const mine = own.get(responseKey(attempt.submission_id, q.id));
        if (mine) {
          g.own.push(mine.mark);
          if (mine.comment) g.comments.add(mine.comment);
        }
        found.set(normal, g);
      }
      const groups = [...found].map(([normal, g]): AnswerGroup => ({
        normal,
        answer: g.answer,
        students: g.students,
        original: originalWords(g.original),
        own: g.own.length === g.students.length && new Set(g.own).size === 1 ? g.own[0] : null,
        marked: g.own.length,
        comment: g.comments.size === 1 ? [...g.comments][0] : "",
        proposal: proposals.get(`proposal:${q.id}:${normal}`) ?? null,
      }));
      return { question_id: q.id, question: questionLabel(q), number: q.number, max_mark: q.max_mark, groups, marked: groups.reduce((n, g) => n + g.marked, 0), responses: groups.reduce((n, g) => n + g.students.length, 0) };
    });
  return { title: quiz.title, questions, canPropose: canPropose(asked) };
}

/** Whether a question could have a mark proposed: one that is answered in words, against a key or a scheme. */
const canPropose = (quiz: Quiz) => quiz.questions.some((q) => ["short_answer", "fill_blanks", "essay"].includes(q.type) && (q.key?.trim() || q.scheme?.trim()));

/** Mark every student who gave an answer with the same mark and comment, in one write. */
export const markAnswer = (ws: Workspace, questionId: string, students: string[], mark: number, comment: string | null) =>
  markResponses(ws, students.map((submission_id) => ({ submission_id, question_id: questionId, mark, comment })));

/** Take back the educator's mark from every student who gave an answer. */
export const unmarkAnswer = (ws: Workspace, questionId: string, students: string[]) => unmarkResponses(ws, students, questionId);
