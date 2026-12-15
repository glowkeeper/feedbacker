/**
 * What the Quiz marking screen shows, read from the workspace: for each question, its distinct answers, who gave each, the
 * marks the original marker gave them (shown apart, never changed), the educator's own marks, and the AI's proposed mark for
 * each answer. Marking is by answer: marking an answer marks every student who gave it.
 */

import { equalCreditPending, educatorMarks, loadCheckedQuiz, loadProposals, normalAnswer, withAdoptedSchemes, questionLabel, markResponses, unmarkResponses, type MarkProposal, type Quiz, type QuizFigure, type Workspace } from "../core/index.ts";
import { responseKey } from "./quizChecksView.ts";
import { formatNumber } from "../core/strings.ts";

export interface AnswerGroup {
  normal: string;
  /** The answer as the first student gave it. */
  answer: string;
  students: string[];
  /** The marks the original marker gave these responses, as words: "5", "2.5 or 5", "none recorded". */
  original: string;
  /** That mark as a number, when every student with this answer got the same one; the starting point for the educator's mark when the AI proposes none. */
  originalMark: number | null;
  /** The educator's mark if every student with this answer has the same one, and how many have been marked. */
  own: number | null;
  marked: number;
  comment: string;
  proposal: MarkProposal | null;
  /** What the educator recommended for these responses on the checks screen, if they gave every student here the same mark and a reason. */
  recommended: { mark: number; reason: string } | null;
}

export interface QuestionMarking {
  question_id: string;
  question: string;
  text: string; // the question as written, in full
  key: string | null;
  figures: QuizFigure[]; // the pictures the question shows
  group: string | null; // the teaching group that sat it, when only one did
  number: number;
  max_mark: number;
  groups: AnswerGroup[];
  /** Responses the educator has marked, of all of them. */
  marked: number;
  responses: number;
}

export interface QuizMarkingView {
  title: string;
  /** Whether the quiz is being marked, not moderated: the marks that came with it are then Moodle's automatic ones, not an original marker's, and there are no checks on someone else's marking. */
  marking: boolean;
  questions: QuestionMarking[];
  /** Whether any question has a key or a scheme to propose a mark against, so asking the AI has something to do. */
  canPropose: boolean;
  /** Answers the educator accepted as deserving the same credit as the key, and how many responses with them they haven't marked yet. */
  equalCredit: { answers: number; responses: number };
}

export const NO_ANSWER = "(no answer)";

/** The marks that came with the quiz, said once each, lowest first. */
function originalWords(marks: (number | null)[], marking: boolean): string {
  const given = [...new Set(marks.filter((m): m is number => m !== null))].sort((a, b) => a - b);
  return given.length ? given.map(formatNumber).join(" or ") : marking ? "not marked" : "none recorded";
}

export async function quizMarkingView(ws: Workspace): Promise<QuizMarkingView> {
  const { quiz, attempts, recommendations } = await loadCheckedQuiz(ws);
  const marking = ws.manifest.workspace_type === "marking";
  const recommended = new Map((marking ? [] : (recommendations?.corrections ?? [])).map((c) => [responseKey(c.submission_id, c.question_id), c]));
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
        original: originalWords(g.original, marking),
        originalMark: new Set(g.original).size === 1 ? g.original[0] : null,
        own: g.own.length === g.students.length && new Set(g.own).size === 1 ? g.own[0] : null,
        marked: g.own.length,
        comment: g.comments.size === 1 ? [...g.comments][0] : "",
        proposal: proposals.get(`proposal:${q.id}:${normal}`) ?? null,
        recommended: (() => {
          const given = g.students.map((s) => recommended.get(responseKey(s, q.id)));
          const first = given[0];
          return first && given.every((c) => c && c.proposed_mark === first.proposed_mark) ? { mark: first.proposed_mark, reason: first.reason } : null;
        })(),
      }));
      return { question_id: q.id, question: questionLabel(q), text: q.text.replace(/[ \t]+/gu, " ").trim(), key: q.key?.trim() || null, figures: q.figures, group: q.group_id ? (quiz.groups.find((g) => g.id === q.group_id)?.label ?? null) : null, number: q.number, max_mark: q.max_mark, groups, marked: groups.reduce((n, g) => n + g.marked, 0), responses: groups.reduce((n, g) => n + g.students.length, 0) };
    });
  return { title: quiz.title, marking, questions, canPropose: canPropose(asked), equalCredit: await equalCreditPending(ws) };
}

/** Whether a question could have a mark proposed: one that is answered in words, against a key or a scheme. */
const canPropose = (quiz: Quiz) => quiz.questions.some((q) => ["short_answer", "fill_blanks", "essay"].includes(q.type) && (q.key?.trim() || q.scheme?.trim()));

/** Mark every student who gave an answer with the same mark and comment, in one write. */
export const markAnswer = (ws: Workspace, questionId: string, students: string[], mark: number, comment: string | null, fromProposal: string | null = null) =>
  markResponses(ws, students.map((submission_id) => ({ submission_id, question_id: questionId, mark, comment, from_proposal: fromProposal })));

/** Take back the educator's mark from every student who gave an answer. */
export const unmarkAnswer = (ws: Workspace, questionId: string, students: string[]) => unmarkResponses(ws, students, questionId);
