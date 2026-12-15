/**
 * Asking the AI to draft feedback for a student on a quiz, question by question (ADR 0017). It explains the error; it
 * does not release a key that students haven't been given. A draft is the educator's to edit and approve (quizStore.ts).
 *
 * What is sent, one student at a time and only when the educator asks: the instructions (`quiz-feedback-v1`), then one
 * block: whether the correct answers are released to students, and for each question the student lost marks on (by the
 * educator's own marks): its wording, its key, the student's answer, the marks the educator gave, and the educator's
 * comment, anonymised as a submission's text is. The key is sent because an explanation of an error needs it; where the
 * answers are not released, the instructions say not to state it and the draft is checked for it afterwards, and an
 * item that gives it away is left out. Never another student's work, a student's ID, or a rubric. The educator sees
 * exactly what will be sent before confirming. A response that already has feedback the educator edited or approved is
 * not asked again.
 */

import * as z from "zod";
import { identifierMatches } from "./identifiers.ts";
import { type ModelCall, type QuestionType, type Quiz, QuizFeedbackItem, type QuizQuestion } from "./models.ts";
import { PROMPTS } from "./prompts.ts";
import { type AskInput, noWebAddresses, planAsks, runAsks, type QuizAsk, type QuizAskKind, type QuizPlan, type QuizRun } from "./quizAsk.ts";
import { normalAnswer } from "./quizChecks.ts";
import { keepQuizFeedback } from "./quizStore.ts";
import { type ProxyResponse, type ReadingProxy, type ReadingRequest } from "./reading.ts";
import { escapeRegExp, formatNumber } from "./strings.ts";
import { sha256Text } from "./text.ts";
import type { Workspace } from "./workspace.ts";

export const QUIZ_FEEDBACK_PROMPT_VERSION = "quiz-feedback-v1";
/** A few sentences for each question the student lost marks on. */
// The AI may think before it answers, and thinking counts against this cap: 2,000 once went entirely on thinking and left no answer. So it leaves room for both; the worst-case cost shown before anything is sent is worked out from it.
const MAX_OUTPUT_TOKENS = 8000;

const FeedbackOut = z.strictObject({ items: z.array(z.strictObject({ question: z.string(), feedback: z.string() })) });
const OUTPUT_SCHEMA = {
  type: "object",
  properties: { items: { type: "array", items: { type: "object", properties: { question: { type: "string" }, feedback: { type: "string" } }, required: ["question", "feedback"], additionalProperties: false } } },
  required: ["items"],
  additionalProperties: false,
};

/** One student's request, as it would be sent. */
export interface FeedbackAsk extends QuizAsk {
  submission_id: string;
  /** The questions asked about, by the name they have in the request. */
  questions: { ref: string; question_id: string }[];
  /** The questions' own words and keys, as sent: the quiz's, so anonymising can't change them. */
  fixed_text: string;
  /** The student's answers and the educator's comments, as sent. */
  student_text: string;
}

export interface FeedbackPlan extends QuizPlan<FeedbackAsk> {
  /** Whether the correct answers were said to be released to students. */
  keysReleased: boolean;
}
export type FeedbackRun = QuizRun<QuizFeedbackItem>;

const HEADING = "FEEDBACK FOR ONE STUDENT";

/** Each question this student lost marks on, by the educator's marks, that has no feedback the educator has taken hold of. */
function lost(input: AskInput, submissionId: string) {
  const marks = new Map(input.marks.filter((m) => m.submission_id === submissionId).map((m) => [m.question_id, m]));
  const taken = new Set(input.feedback.filter((f) => f.submission_id === submissionId && (f.edited || f.approved)).map((f) => f.question_id));
  return input.quiz.questions
    .filter((q) => !taken.has(q.id) && marks.has(q.id) && marks.get(q.id)!.mark < q.max_mark)
    .sort((a, b) => a.number - b.number)
    .map((q) => ({ q, mark: marks.get(q.id)! }));
}

function askFor(input: AskInput, submissionId: string, keysReleased: boolean, redact: (text: string) => string, model: string): FeedbackAsk | null {
  const questions = lost(input, submissionId);
  if (!questions.length) return null;
  const responses = input.attempts.find((a) => a.submission_id === submissionId)?.responses ?? [];
  const fixed: string[] = [];
  const student: string[] = [];
  const parts = questions.map(({ q, mark }, i) => {
    const ref = `Q${i + 1}`;
    const answer = responses.find((r) => r.question_id === q.id)?.response?.trim() || "(no answer)";
    const comment = mark.comment?.trim();
    const own = [`The question: ${noWebAddresses(q.text.replace(/\s+/gu, " ").trim())}`, `The key: ${noWebAddresses(q.key?.trim() || "(not given)")}`];
    const theirs = [`The student's answer: ${redact(answer)}`, `Marks given: ${formatNumber(mark.mark)} of ${formatNumber(q.max_mark)}`, ...(comment ? [`The educator's comment: ${redact(comment)}`] : [])];
    fixed.push(...own);
    student.push(...theirs);
    return `${ref}: Question ${q.number}.\n${[...own, ...theirs].join("\n")}`;
  });
  const text = `The correct answers have been released to students: ${keysReleased ? "yes" : "no"}.\n\n${parts.join("\n\n")}`;
  const request: ReadingRequest = {
    model,
    max_output_tokens: MAX_OUTPUT_TOKENS,
    prompt: { version: QUIZ_FEEDBACK_PROMPT_VERSION, instructions: PROMPTS[QUIZ_FEEDBACK_PROMPT_VERSION] },
    blocks: [{ kind: "quiz", heading: HEADING, text, approved_sha256: sha256Text(text) }],
    output_schema: OUTPUT_SCHEMA,
  };
  return { key: `feedback-${submissionId}`, label: `student ${submissionId}`, left_out: 0, submission_id: submissionId, questions: questions.map(({ q }, i) => ({ ref: `Q${i + 1}`, question_id: q.id })), fixed_text: fixed.join("\n"), student_text: student.join("\n"), text, request };
}

const identifiersIn = (ask: FeedbackAsk) => [...identifierMatches(ask.fixed_text, "question"), ...identifierMatches(ask.student_text, "quiz")];

function parse(data: unknown): ProxyResponse {
  const response = data as ProxyResponse;
  if (response.outcome !== "complete") return { ...response, parsed: null };
  const parsed = FeedbackOut.safeParse(response.parsed);
  return parsed.success ? { ...response, parsed: parsed.data } : { ...response, outcome: "unparsed", parsed: null };
}

/** The questions whose keys are words the student wrote, which a draft can state: a choice's key is one of the options on the page, so it turns up in any sentence and is for the educator to read for. */
const WORDS_FOR_KEYS: QuestionType[] = ["short_answer", "fill_blanks", "essay"];

/** Whether feedback states a question's key: any of its options, as a whole word or phrase, however it is capitalised. */
function statesKey(q: QuizQuestion, feedback: string): boolean {
  if (!q.key?.trim() || !WORDS_FOR_KEYS.includes(q.type)) return false;
  return normalAnswer(q, q.key).split("; ").filter(Boolean).some((option) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(option)}(?![\\p{L}\\p{N}])`, "iu").test(feedback));
}

/** The feedback that is the AI's to draft: for a question it was asked about, once, with words, and (where keys aren't released) not giving the key away. The others are left out, and say why. */
function validItems(out: z.output<typeof FeedbackOut>, ask: FeedbackAsk, quiz: Quiz, keysReleased: boolean, warnings: string[]) {
  const asked = new Map(ask.questions.map((x) => [x.ref, x.question_id]));
  const done = new Set<string>();
  const kept: { question_id: string; text: string }[] = [];
  for (const item of out.items) {
    const questionId = asked.get(item.question.trim());
    const q = quiz.questions.find((x) => x.id === questionId);
    const why = !q ? "named a question that was not sent" : done.has(q.id) ? "wrote twice for one question" : !item.feedback.trim() ? "had no words" : !keysReleased && statesKey(q, item.feedback) ? "gave the key away" : null;
    if (why || !q) {
      warnings.push(`${ask.label}: feedback was left out because it ${why}`);
      continue;
    }
    done.add(q.id);
    kept.push({ question_id: q.id, text: item.feedback.trim() });
  }
  return kept;
}

function feedbackKind(keysReleased: boolean): QuizAskKind<FeedbackAsk, QuizFeedbackItem> {
  return {
    promptVersion: QUIZ_FEEDBACK_PROMPT_VERSION,
    usesAdoptedSchemes: false,
  usesFigures: false, // never to a student: a draft starts from the educator's marks and comments (ADR 0007)
    nothingToAsk: "no student has a question the educator marked below full marks that has no feedback the educator has taken hold of, so there is nothing to draft",
    build: (input, redact, model) => input.attempts.flatMap((a) => askFor(input, a.submission_id, keysReleased, redact, model) ?? []),
    identifiers: identifiersIn,
    parse,
    async keep(ws: Workspace, quiz: Quiz, ask: FeedbackAsk, response: ProxyResponse, call: ModelCall, when: Date, warnings: string[]) {
      const items = validItems(response.parsed as z.output<typeof FeedbackOut>, ask, quiz, keysReleased, warnings).map((i) => QuizFeedbackItem.parse({ submission_id: ask.submission_id, ...i, edited: false, approved: false, call }));
      if (!items.length) return []; // the call and its cost are kept, and each item left out has said why
      await keepQuizFeedback(ws, quiz, items, when);
      return items;
    },
  };
}

/** Everything that would be sent, one request for each student with something to explain, with a worst-case cost; sends nothing. */
export async function planQuizFeedback(ws: Workspace, proxy: ReadingProxy, options: { model?: string; capUsd?: number; keysReleased?: boolean } = {}): Promise<FeedbackPlan> {
  const keysReleased = options.keysReleased ?? false;
  return { ...(await planAsks(ws, proxy, feedbackKind(keysReleased), options)), keysReleased };
}

/** Send a confirmed plan: every request rebuilt and checked against what was confirmed first, then each student asked about in turn. */
export const runQuizFeedback = (ws: Workspace, plan: FeedbackPlan, options: { proxy: ReadingProxy; now?: () => Date }): Promise<FeedbackRun> => runAsks(ws, plan, feedbackKind(plan.keysReleased), options);
