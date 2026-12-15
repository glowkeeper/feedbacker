/**
 * Asking the AI to propose a mark for an answer to a quiz question, against the key or the scheme (ADR 0017). A
 * proposal is never a mark: the educator reads each, and accepts it (quizStore.ts), when it becomes their mark on
 * the responses with that answer that they haven't marked, or marks as they see fit.
 *
 * What is sent, one distinct answer at a time and only when the educator asks: the instructions (`quiz-mark-v1`),
 * then one block: the question's wording, its key, how partial credit is given if that is known (the source's, or one
 * the educator adopted), what it is worth, and the answer, anonymised as a submission's text is. Never another answer, a
 * mark anyone gave, a student's ID, how many gave the answer, or a rubric. The educator sees exactly what will be sent
 * before confirming. A question with neither a key nor a scheme is not asked: there is nothing to propose against.
 */

import * as z from "zod";
import { identifierMatches } from "./identifiers.ts";
import { MarkProposal, type ModelCall, type Quiz, type QuizQuestion, type QuestionType, ProposalEvidence } from "./models.ts";
import { PROMPTS } from "./prompts.ts";
import { figureLines, type QuestionFigures } from "./quizFigures.ts";
import { type AskInput, modelCallProvenance, mostGiven, planAsks, QuizAskError, noWebAddresses, questionLines, quizBlock, runAsks, type QuizAsk, type QuizAskKind, type QuizPlan, type QuizRun } from "./quizAsk.ts";
import { normalAnswer } from "./quizChecks.ts";
import { keepProposals } from "./quizStore.ts";
import { type ProxyResponse, type ReadingProxy, type ReadingRequest } from "./reading.ts";
import { sha256Text } from "./text.ts";
import type { Workspace } from "./workspace.ts";

export const QUIZ_MARK_PROMPT_VERSION = "quiz-mark-v1";
/** What a mark and its reason need. */
// The AI may think before it answers, and thinking counts against this cap: 2,000 once went entirely on thinking and left no answer. So it leaves room for both; the worst-case cost shown before anything is sent is worked out from it.
const MAX_OUTPUT_TOKENS = 4000;
/** The questions whose answers are words, or more, that are marked against a key or a scheme. */
const MARKED_TYPES: QuestionType[] = ["short_answer", "fill_blanks", "essay"];

const MarkOut = z.strictObject({ mark: z.number(), reason: z.string(), evidence: z.array(ProposalEvidence) });
const OUTPUT_SCHEMA = {
  type: "object",
  properties: { mark: { type: "number" }, reason: { type: "string" }, evidence: { type: "array", items: { type: "string", enum: ProposalEvidence.options } } },
  required: ["mark", "reason", "evidence"],
  additionalProperties: false,
};

/** One answer's request, as it would be sent. */
export interface MarkAsk extends QuizAsk {
  question_id: string;
  question_number: number;
  max_mark: number;
  /** The answer as the checks compare it, and as sent. */
  normal: string;
  sent: string;
  /** The question's own words, key and scheme, as sent: the quiz's, so anonymising can't change them. */
  question_text: string;
}

export type MarkPlan = QuizPlan<MarkAsk>;
export type MarkRun = QuizRun<MarkProposal>;

const proposalId = (questionId: string, normal: string) => `proposal:${questionId}:${normal}`;

const questionText = (q: QuizQuestion, figures: QuestionFigures | undefined) =>
  [...questionLines(q), ...figureLines(figures), `The key: ${noWebAddresses(q.key?.trim() || "(not given)")}`, `How partial credit is given: ${noWebAddresses(q.scheme?.trim() || "(not given)")}`, "", "The answer:"].join("\n");

/** The distinct answers to a question, by how they are compared, with an example of each and how many gave it. An answer whose every response the educator has marked is left out: a proposal for it would mark nothing. */
function distinctAnswers(q: QuizQuestion, input: AskInput) {
  const marked = new Set(input.marks.map((m) => `${m.submission_id}/${m.question_id}`));
  const found = new Map<string, { text: string; count: number; unmarked: number }>();
  for (const attempt of input.attempts) {
    const response = attempt.responses.find((r) => r.question_id === q.id)?.response;
    if (!response?.trim()) continue;
    const normal = normalAnswer(q, response);
    const seen = found.get(normal) ?? { text: response.trim(), count: 0, unmarked: 0 };
    seen.count++;
    if (!marked.has(`${attempt.submission_id}/${q.id}`)) seen.unmarked++;
    found.set(normal, seen);
  }
  return new Map([...found].filter(([, d]) => d.unmarked > 0));
}

function asksFor(q: QuizQuestion, input: AskInput, redact: (text: string) => string, model: string): MarkAsk[] {
  const { kept, left_out } = mostGiven(distinctAnswers(q, input));
  const question_text = questionText(q, input.figures.get(q.id));
  return kept.map(([normal, d], i) => {
    const sent = redact(d.text);
    const text = `${question_text}\n${sent}`;
    const request: ReadingRequest = {
      model,
      max_output_tokens: MAX_OUTPUT_TOKENS,
      prompt: { version: QUIZ_MARK_PROMPT_VERSION, instructions: PROMPTS[QUIZ_MARK_PROMPT_VERSION] },
      blocks: [quizBlock(`QUESTION ${q.number}, AND ONE ANSWER TO IT`, text, input.figures.get(q.id))],
      output_schema: OUTPUT_SCHEMA,
    };
    return { key: `${q.id}-answer-${i + 1}`, label: `question ${q.number}, answer ${i + 1}`, left_out: i === 0 ? left_out : 0, question_id: q.id, question_number: q.number, max_mark: q.max_mark, normal, sent, question_text, text, request };
  });
}

/** Every answer's request as it would be sent: for the questions marked against a key or a scheme, and with an answer. */
const buildAsks = (input: AskInput, redact: (text: string) => string, model: string) =>
  input.quiz.questions
    .filter((q) => MARKED_TYPES.includes(q.type) && (q.key?.trim() || q.scheme?.trim()))
    .sort((a, b) => a.number - b.number)
    .flatMap((q) => asksFor(q, input, redact, model));

/** What looks like an identifier in a request: in the question's own words (which anonymising can't change), and in the answer (which it can). */
const identifiersIn = (ask: MarkAsk) => [...identifierMatches(ask.question_text, "question"), ...identifierMatches(ask.sent, "quiz")];

/** The AI's output must be a mark with a reason and what it relied on; anything else is unparsed, never trusted. */
function parse(data: unknown): ProxyResponse {
  const response = data as ProxyResponse;
  if (response.outcome !== "complete") return { ...response, parsed: null };
  const parsed = MarkOut.safeParse(response.parsed);
  const usable = parsed.success && parsed.data.mark >= 0 && parsed.data.reason.trim() !== "" && parsed.data.evidence.length > 0;
  return usable ? { ...response, parsed: parsed.data } : { ...response, outcome: "unparsed", parsed: null };
}

async function keep(ws: Workspace, quiz: Quiz, ask: MarkAsk, response: ProxyResponse, call: ModelCall, when: Date, warnings: string[]) {
  const out = response.parsed as z.output<typeof MarkOut>;
  if (out.mark > ask.max_mark) {
    warnings.push(`${ask.label}: the proposal was left out because it was more than the question's ${ask.max_mark}`); // the call and its cost are kept
    return [];
  }
  const made = MarkProposal.safeParse({
    id: proposalId(ask.question_id, ask.normal),
    question_id: ask.question_id,
    normal: ask.normal,
    sent: ask.sent,
    proposed_mark: out.mark,
    reason: out.reason.trim(),
    evidence: [...new Set(out.evidence)],
    call,
    provenance: modelCallProvenance(call, ask.request, when),
  });
  if (!made.success) throw new QuizAskError("the proposal that came back could not be kept; ask again");
  await keepProposals(ws, quiz, [made.data], when);
  return [made.data];
}

const kind: QuizAskKind<MarkAsk, MarkProposal> = {
  promptVersion: QUIZ_MARK_PROMPT_VERSION,
  usesAdoptedSchemes: true,
  usesFigures: true,
  nothingToAsk: "no short-answer, gap-to-fill or essay question has both an answer and a key or a scheme, so there is nothing to propose a mark against",
  build: buildAsks,
  identifiers: identifiersIn,
  parse,
  keep,
};

/** Everything that would be sent, one request for each distinct answer, with a worst-case cost; sends nothing. */
export const planMarkProposals = (ws: Workspace, proxy: ReadingProxy, options: { model?: string; capUsd?: number } = {}): Promise<MarkPlan> => planAsks(ws, proxy, kind, options);

/** Send a confirmed plan: every request rebuilt and checked against what was confirmed first, then each answer asked about in turn. */
export const runMarkProposals = (ws: Workspace, plan: MarkPlan, options: { proxy: ReadingProxy; now?: () => Date }): Promise<MarkRun> => runAsks(ws, plan, kind, options);
