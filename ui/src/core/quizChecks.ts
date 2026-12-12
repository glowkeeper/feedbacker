/**
 * Checks on how a quiz was marked, across the whole cohort, question by question. They read the import alone: no AI
 * is used, and nothing is sent anywhere. They find
 *
 * - equal answers that earned different marks, and
 * - answers that match the key but lost marks,
 *
 * and show how each multiple-answer question gave partial credit, so that the rules can be compared. A finding is only
 * a place to look: the educator accepts or rejects it, and nothing here changes a mark.
 *
 * Answers are the same when they are the same after folding case, collapsing spaces, dropping closing punctuation and,
 * for a multiple-answer question, ordering the options. An answer left blank, or given no mark, is not compared.
 * The key is the one correct answer the quiz holds; an answer that the marker accepted
 * as another way of saying it shows as an answer that earned full marks, and so as a difference when others lost marks.
 * A multiple-answer question with no key has no partial-credit table. An option that itself holds a comma or semicolon can't be told from two options, and is counted as two. Different spellings or wordings are not equal here; whether they deserve the same mark is for the educator.
 */

import { fold } from "./strings.ts";
import type { FindingDecision, Quiz, QuizAttempt, QuizQuestion, QuestionType } from "./models.ts";

export type FindingKind = "equal_answers_unequal_marks" | "key_answer_lost_marks";

/** One student's answer to a question, and the mark it earned. */
export interface ComparedResponse {
  submission_id: string;
  response: string;
  mark: number;
}

export interface QuizFinding {
  /** Stable from one run to the next, so that the educator's decision on it stays with it. */
  id: string;
  kind: FindingKind;
  question_id: string;
  question_number: number;
  max_mark: number;
  compared: ComparedResponse[];
}

/** How many answers of a multiple-answer question were right and wrong, and the marks they earned. */
export interface PartialCreditRow {
  correct: number;
  wrong: number;
  marks: number[];
  attempts: number;
}

export interface PartialCredit {
  question_id: string;
  question_number: number;
  max_mark: number;
  /** How partial credit is given, as the source writes it, if it does. */
  scheme: string | null;
  /** The options that are right. */
  correct_options: number;
  rows: PartialCreditRow[];
}

export interface QuizMarkingChecks {
  findings: QuizFinding[];
  partial_credit: PartialCredit[];
}

/** The options of a multiple-answer question are listed with a semicolon (a response) or a comma (the key). */
const OPTION_SEPARATOR = /[;,]/u;

const tidy = (answer: string) => fold(answer.normalize("NFC")).trim().replace(/\s+/gu, " ").replace(/[\s.,;:!?]+$/u, "");

/** The options in an answer to a question: the answer itself, or each option of a multiple-answer one. */
const optionsOf = (q: QuizQuestion, answer: string): string[] => {
  const options = (q.type === "multiple_answer" ? answer.split(OPTION_SEPARATOR) : [answer]).map(tidy).filter((o) => o !== "");
  return [...new Set(options)];
};

/** An answer in a form that is the same for the same answer: its options, sorted, so that the order they were picked in doesn't matter. */
export const normalAnswer = (q: QuizQuestion, answer: string): string => optionsOf(q, answer).sort().join("; ");

function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** Every answer that was given and marked, by the question it answers: one pass over the attempts. */
function markedResponses(attempts: QuizAttempt[]): Map<string, ComparedResponse[]> {
  const byQuestion = new Map<string, ComparedResponse[]>();
  for (const attempt of attempts) {
    for (const r of attempt.responses) {
      if (r.response === null || r.response.trim() === "" || r.mark === null) continue;
      const rows = byQuestion.get(r.question_id) ?? [];
      rows.push({ submission_id: attempt.submission_id, response: r.response, mark: r.mark });
      byQuestion.set(r.question_id, rows);
    }
  }
  return byQuestion;
}

const finding = (kind: FindingKind, q: QuizQuestion, subject: string, compared: ComparedResponse[]): QuizFinding => ({
  id: `${kind}:${q.id}:${subject}`,
  kind,
  question_id: q.id,
  question_number: q.number,
  max_mark: q.max_mark,
  compared,
});

const differentMarks = (rows: ComparedResponse[]) => new Set(rows.map((r) => r.mark)).size > 1;

function equalAnswersUnequalMarks(q: QuizQuestion, rows: ComparedResponse[]): QuizFinding[] {
  const groups = groupBy(rows, (r) => normalAnswer(q, r.response));
  return [...groups].filter(([, same]) => differentMarks(same)).map(([answer, same]) => finding("equal_answers_unequal_marks", q, answer, same));
}

const FREE_TEXT: QuestionType[] = ["essay", "other"];

function keyAnswerLostMarks(q: QuizQuestion, rows: ComparedResponse[]): QuizFinding[] {
  if (q.key === null || FREE_TEXT.includes(q.type)) return []; // a free-text question's key is a model answer, which a student's answer is not expected to match
  const key = normalAnswer(q, q.key);
  const lost = rows.filter((r) => normalAnswer(q, r.response) === key && r.mark < q.max_mark);
  return lost.length ? [finding("key_answer_lost_marks", q, "key", lost)] : [];
}

/** How many of an answer's options are right, and how many wrong. */
function countRight(options: string[], right: Set<string>): { correct: number; wrong: number } {
  const correct = options.filter((o) => right.has(o)).length;
  return { correct, wrong: options.length - correct };
}

function partialCredit(q: QuizQuestion, key: string, rows: ComparedResponse[]): PartialCredit {
  const right = new Set(optionsOf(q, key));
  const counted = rows.map((r) => ({ ...countRight(optionsOf(q, r.response), right), mark: r.mark }));
  const cells = groupBy(counted, (c) => `${c.correct}/${c.wrong}`);
  const out: PartialCreditRow[] = [...cells.values()].map((same) => ({
    correct: same[0].correct,
    wrong: same[0].wrong,
    marks: [...new Set(same.map((c) => c.mark))].sort((a, b) => a - b),
    attempts: same.length,
  }));
  out.sort((a, b) => b.correct - a.correct || a.wrong - b.wrong);
  return { question_id: q.id, question_number: q.number, max_mark: q.max_mark, scheme: q.scheme, correct_options: right.size, rows: out };
}

/** Check how the quiz was marked, question by question, across all its attempts. */
export function checkQuizMarking(quiz: Quiz, attempts: QuizAttempt[]): QuizMarkingChecks {
  const findings: QuizFinding[] = [];
  const partial_credit: PartialCredit[] = [];
  const marked = markedResponses(attempts);
  for (const q of [...quiz.questions].sort((a, b) => a.number - b.number)) {
    const rows = marked.get(q.id) ?? [];
    findings.push(...equalAnswersUnequalMarks(q, rows), ...keyAnswerLostMarks(q, rows));
    if (q.type === "multiple_answer" && q.key !== null) partial_credit.push(partialCredit(q, q.key, rows));
  }
  return { findings, partial_credit };
}

/** The responses in a finding the educator accepted, as "<submission ID>/<question ID>": the only ones a correction can be on. */
export const acceptedResponses = (findings: QuizFinding[], decisions: Map<string, FindingDecision>): Set<string> =>
  new Set(findings.filter((f) => decisions.get(f.id) === "accepted").flatMap((f) => f.compared.map((c) => `${c.submission_id}/${f.question_id}`)));
