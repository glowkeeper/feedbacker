/**
 * Asking the AI whether different answers to a quiz question deserve the same credit (ADR 0017). The checks in
 * quizChecks.ts group answers that are equal after tidying; whether two that differ mean the same (an exact term and
 * its expansion, a spelling or a plural, a command that does the task) is a judgement the AI is suited to. It highlights;
 * the educator accepts or rejects each suggestion, and nothing changes a mark.
 *
 * What is sent, one question at a time and only when the educator asks: the instructions (`quiz-equal-credit-v1`), then
 * one block: the question's wording, its key, how partial credit is given if that was written, what it is worth, and the
 * distinct answers students gave, anonymised as a submission's text is. Never a mark, a student's ID, how many gave an
 * answer, a rubric, a submission, or another question. The educator sees exactly what will be sent before confirming;
 * each request is rebuilt just before it is sent, and must equal the one confirmed. Importing makes no request.
 *
 * A suggestion is kept in `quiz-equivalences.json` for the reviews the quiz was imported from, with the call that made
 * it. Only questions of a short answer or a gap to fill are asked: a choice has fixed answers, and an essay is judged
 * as a whole.
 */

import * as z from "zod";
import { identifierMatches } from "./identifiers.ts";
import { AnswerEquivalence, EquivalenceEvidence, type ModelCall, type Quiz, type QuizAttempt, type QuizQuestion, type QuestionType } from "./models.ts";
import { PROMPTS } from "./prompts.ts";
import { normalAnswer } from "./quizChecks.ts";
import { figureLines, type QuestionFigures } from "./quizFigures.ts";
import { type AskInput, modelCallProvenance, mostGiven, planAsks, noWebAddresses, questionLines, quizBlock, type QuizAsk, type QuizAskKind, type QuizPlan, type QuizRun, runAsks } from "./quizAsk.ts";
import { keepSuggestions } from "./quizStore.ts";
import { type ProxyResponse, type ReadingProxy, type ReadingRequest } from "./reading.ts";
import { sha256Text } from "./text.ts";
import type { Workspace } from "./workspace.ts";

export const EQUAL_CREDIT_PROMPT_VERSION = "quiz-equal-credit-v1";
/** What one question's groups, with their reasons, need: a few sentences each. */
// The AI may think before it answers, and thinking counts against this cap: 2,000 once went entirely on thinking and left no answer. So it leaves room for both; the worst-case cost shown before anything is sent is worked out from it.
const MAX_OUTPUT_TOKENS = 10_000;
/** The questions whose answers are words that can mean the same as the key. */
const ASKED_TYPES: QuestionType[] = ["short_answer", "fill_blanks"];
const KEY_REF = "KEY";

/** What the AI returns: groups of answers it says deserve the same credit. */
export const EqualCreditOut = z.strictObject({
  groups: z.array(z.strictObject({ answers: z.array(z.string()), reason: z.string(), evidence: z.array(EquivalenceEvidence) })),
});
const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    groups: {
      type: "array",
      items: {
        type: "object",
        properties: {
          answers: { type: "array", items: { type: "string" } },
          reason: { type: "string" },
          evidence: { type: "array", items: { type: "string", enum: EquivalenceEvidence.options } },
        },
        required: ["answers", "reason", "evidence"],
        additionalProperties: false,
      },
    },
  },
  required: ["groups"],
  additionalProperties: false,
};

/** An answer as the AI is sent it: its name in the request, how the checks see it, and its anonymised text. */
interface SentAnswer {
  ref: string;
  normal: string | null;
  sent: string;
}

/** One question's request, as it would be sent. */
export interface EqualCreditAsk extends QuizAsk {
  question_id: string;
  question_number: number;
  answers: SentAnswer[];
  /** The question's own words, its key and how partial credit is given, as sent: the quiz's, so anonymising can't change them. */
  question_text: string;
  /** The answers, as sent. */
  answers_text: string;
}

export type EqualCreditPlan = QuizPlan<EqualCreditAsk>;

const ANSWERS_HEADING = "The key, and the distinct answers students gave:";

/** The question's own words, and its key. */
const questionText = (q: QuizQuestion, figures: QuestionFigures | undefined) =>
  [...questionLines(q), ...figureLines(figures), `How partial credit is given: ${noWebAddresses(q.scheme?.trim() || "(not given)")}`, "", ANSWERS_HEADING, `${KEY_REF}: ${noWebAddresses(q.key!.trim())}`].join("\n");

interface Distinct {
  text: string;
  count: number;
}

/** The distinct answers to a question that differ from its key, by how they are compared, with an example of each and how many gave it. */
function distinctAnswers(q: QuizQuestion, responses: string[]): Map<string, Distinct> {
  const key = normalAnswer(q, q.key!);
  const found = new Map<string, Distinct>();
  for (const response of responses) {
    const normal = normalAnswer(q, response);
    if (normal === "" || normal === key) continue;
    const seen = found.get(normal);
    if (seen) seen.count++;
    else found.set(normal, { text: response.trim(), count: 1 });
  }
  return found;
}

function buildAsk(q: QuizQuestion, responses: string[], redact: (text: string) => string, model: string, figures: QuestionFigures | undefined): EqualCreditAsk | null {
  const distinct = [...distinctAnswers(q, responses)];
  if (!distinct.length) return null;
  const { kept, left_out } = mostGiven(distinct);
  const given: SentAnswer[] = kept.map(([normal, d], i) => ({ ref: `A${i + 1}`, normal, sent: redact(d.text) }));
  const answers: SentAnswer[] = [{ ref: KEY_REF, normal: null, sent: noWebAddresses(q.key!.trim()) }, ...given];
  const question_text = questionText(q, figures);
  const answers_text = given.map((a) => `${a.ref}: ${a.sent}`).join("\n");
  const text = `${question_text}\n${answers_text}`;
  const request: ReadingRequest = {
    model,
    max_output_tokens: MAX_OUTPUT_TOKENS,
    prompt: { version: EQUAL_CREDIT_PROMPT_VERSION, instructions: PROMPTS[EQUAL_CREDIT_PROMPT_VERSION] },
    blocks: [quizBlock(`QUESTION ${q.number} AND THE ANSWERS TO IT`, text, figures)],
    output_schema: OUTPUT_SCHEMA,
  };
  return { key: `equal-${q.id}`, label: `question ${q.number}`, question_id: q.id, question_number: q.number, answers, left_out, question_text, answers_text, text, request };
}

/** What looks like an identifier in a request: in the question's own words (which anonymising can't change), and in the answers (which it can). */
const identifiersIn = (ask: EqualCreditAsk) => [...identifierMatches(ask.question_text, "question"), ...identifierMatches(ask.answers_text, "quiz")];

/** Every question's response that was given, by question, in one pass over the attempts. */
function responsesByQuestion(attempts: QuizAttempt[]): Map<string, string[]> {
  const byQuestion = new Map<string, string[]>();
  for (const attempt of attempts) {
    for (const r of attempt.responses) {
      if (r.response === null || r.response.trim() === "") continue;
      const given = byQuestion.get(r.question_id) ?? [];
      given.push(r.response);
      byQuestion.set(r.question_id, given);
    }
  }
  return byQuestion;
}

export type EqualCreditResult = QuizRun<AnswerEquivalence>;

/** Why a group is not the AI's to suggest, if it isn't: it must name two or more of the answers it was sent, each in no other group, with a reason and what it relied on. */
const problemsWith: [(g: z.output<typeof EqualCreditOut>["groups"][number], refs: string[], sent: Map<string, SentAnswer>, used: Set<string>) => boolean, string][] = [
  [(_, refs) => refs.length < 2, "named fewer than two answers"],
  [(_, refs, sent) => refs.some((r) => !sent.has(r)), "named an answer that was not sent"],
  [(_, refs, __, used) => refs.some((r) => used.has(r)), "used an answer already in another group"],
  [(g) => !g.reason.trim(), "gave no reason"],
  [(g) => !g.evidence.length, "named no evidence"],
];

/** The groups that are the AI's to suggest, each with the answers it names; the others are left out, and say why. */
function validGroups(out: z.output<typeof EqualCreditOut>, ask: EqualCreditAsk, warnings: string[]) {
  const sent = new Map(ask.answers.map((a) => [a.ref, a]));
  const used = new Set<string>();
  const kept = [];
  for (const g of out.groups) {
    const refs = [...new Set(g.answers)];
    const problem = problemsWith.find(([wrong]) => wrong(g, refs, sent, used));
    if (problem) {
      warnings.push(`question ${ask.question_number}: a group was left out because it ${problem[1]}`);
      continue;
    }
    refs.forEach((r) => used.add(r));
    kept.push({ ...g, answers: refs.map((r) => sent.get(r)!) });
  }
  return kept;
}

const idOf = (questionId: string, answers: SentAnswer[]) => `equivalence:${questionId}:${answers.map((a) => a.normal ?? "key").sort().join("|")}`;

function suggestionsFrom(out: z.output<typeof EqualCreditOut>, ask: EqualCreditAsk, call: ModelCall, request: ReadingRequest, when: Date, warnings: string[]): AnswerEquivalence[] {
  return validGroups(out, ask, warnings).map((g) => {
    return AnswerEquivalence.parse({
      id: idOf(ask.question_id, g.answers),
      question_id: ask.question_id,
      answers: g.answers,
      reason: g.reason.trim(),
      evidence: [...new Set(g.evidence)],
      call,
      provenance: modelCallProvenance(call, request, when),
    });
  });
}

/** The AI's output must be groups it names; anything else is unparsed, never trusted. */
function parseEqualCreditResponse(data: unknown): ProxyResponse {
  const response = data as ProxyResponse;
  if (response.outcome !== "complete") return { ...response, parsed: null };
  const parsed = EqualCreditOut.safeParse(response.parsed);
  return parsed.success ? { ...response, parsed: parsed.data } : { ...response, outcome: "unparsed", parsed: null };
}

/** Every question's request as it would be sent, for the questions whose answers differ from their key. */
const buildAsks = ({ quiz, attempts, figures }: AskInput, redact: (text: string) => string, model: string) => {
  const responses = responsesByQuestion(attempts);
  return quiz.questions
    .filter((q) => ASKED_TYPES.includes(q.type) && q.key !== null)
    .sort((a, b) => a.number - b.number)
    .flatMap((q) => buildAsk(q, responses.get(q.id) ?? [], redact, model, figures.get(q.id)) ?? []);
};

/** Keep the groups the AI suggested for one question, and say why any was left out. */
async function keep(ws: Workspace, quiz: Quiz, ask: EqualCreditAsk, response: ProxyResponse, call: ModelCall, when: Date, warnings: string[]) {
  const suggestions = suggestionsFrom(response.parsed as z.output<typeof EqualCreditOut>, ask, call, ask.request, when, warnings);
  await keepSuggestions(ws, quiz, ask.question_id, suggestions, when);
  return suggestions;
}

const kind: QuizAskKind<EqualCreditAsk, AnswerEquivalence> = {
  promptVersion: EQUAL_CREDIT_PROMPT_VERSION,
  usesAdoptedSchemes: true,
  usesFigures: true,
  nothingToAsk: "no short-answer or gap-to-fill question has answers that differ from its key, so there is nothing to ask",
  build: buildAsks,
  identifiers: identifiersIn,
  parse: parseEqualCreditResponse,
  keep,
};

/** Everything that would be sent, one request for each question that has answers different from its key, with a worst-case cost; sends nothing. */
export const planEqualCredit = (ws: Workspace, proxy: ReadingProxy, options: { model?: string; capUsd?: number } = {}): Promise<EqualCreditPlan> => planAsks(ws, proxy, kind, options);

/** Send a confirmed plan: every request rebuilt and checked against what was confirmed first, then each question asked in turn. */
export const runEqualCredit = (ws: Workspace, plan: EqualCreditPlan, options: { proxy: ReadingProxy; now?: () => Date }): Promise<EqualCreditResult> => runAsks(ws, plan, kind, options);
