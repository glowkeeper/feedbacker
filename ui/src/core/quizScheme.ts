/**
 * Asking the AI to suggest how a quiz question's marks were given, when no rubric was supplied (ADR 0017). The marker
 * gave marks, and sometimes comments, to the answers; a scheme that would give those marks is worked back from them. It
 * is a suggestion: labelled as one, never presented as what the marker used, and it becomes the scheme for the question
 * only if the educator adopts it (quizStore.ts). An adopted scheme stays internal: it is in the report and in what the
 * AI is asked about the answers, never in anything a student sees.
 *
 * What is sent, one question at a time, and only when the educator asks and has said that no rubric was supplied: the
 * instructions (`quiz-scheme-v1`), then one block: the question's wording, its key, what it is worth, and each distinct
 * answer anonymised as a submission's text is, with the marks it earned and the marker's comments on it, anonymised
 * likewise. Never a student's ID, how many gave an answer, a rubric, a submission, or another question. The educator
 * sees exactly what will be sent before confirming. A question already given a scheme by its source is not asked.
 *
 * Asked about: an essay, and any question some answer earned part of the marks for. A question marked only in full
 * or with nothing has no scheme to work back to.
 */

import * as z from "zod";
import { identifierMatches } from "./identifiers.ts";
import { type ModelCall, type Quiz, type QuizAttempt, type QuizQuestion, SchemeEvidence, SuggestedScheme } from "./models.ts";
import { PROMPTS } from "./prompts.ts";
import { figureLines, type QuestionFigures } from "./quizFigures.ts";
import { type AskInput, modelCallProvenance, mostGiven, planAsks, noWebAddresses, questionLines, quizBlock, QuizAskError, type QuizAsk, type QuizAskKind, type QuizPlan, type QuizRun, runAsks } from "./quizAsk.ts";
import { normalAnswer } from "./quizChecks.ts";
import { keepSchemeSuggestion, loadQuiz, noRubricSupplied } from "./quizStore.ts";
import { type ProxyResponse, type ReadingProxy, type ReadingRequest } from "./reading.ts";
import { formatNumber } from "./strings.ts";
import { sha256Text } from "./text.ts";
import type { Workspace } from "./workspace.ts";

export const SCHEME_PROMPT_VERSION = "quiz-scheme-v1";
/** What a scheme and what it is unclear about need: a short paragraph each. */
// The AI may think before it answers, and thinking counts against this cap: 2,000 once went entirely on thinking and left no answer. So it leaves room for both; the worst-case cost shown before anything is sent is worked out from it.
const MAX_OUTPUT_TOKENS = 8000;

/** What the AI returns. */
const SchemeOut = z.strictObject({ scheme: z.string(), evidence: z.array(SchemeEvidence), not_clear: z.string() });
const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    scheme: { type: "string" },
    evidence: { type: "array", items: { type: "string", enum: SchemeEvidence.options } },
    not_clear: { type: "string" },
  },
  required: ["scheme", "evidence", "not_clear"],
  additionalProperties: false,
};

/** One question's request, as it would be sent. */
export interface SchemeAsk extends QuizAsk {
  question_id: string;
  question_number: number;
  /** The question's own words and key, as sent: the quiz's, so anonymising can't change them. */
  question_text: string;
  /** The answers with their marks and comments, as sent. */
  answers_text: string;
}

export type SchemePlan = QuizPlan<SchemeAsk>;
export type SchemeResult = QuizRun<SuggestedScheme>;

const header = (q: QuizQuestion, figures: QuestionFigures | undefined) =>
  [...questionLines(q), ...figureLines(figures), `The key: ${noWebAddresses(q.key?.trim() || "(not given)")}`, "", "The distinct answers students gave, with the marks and comments the marker gave them:"].join("\n");

/** What the marker gave to the responses that were one answer: the distinct marks, lowest first, and the distinct comments. */
interface Given {
  text: string;
  count: number;
  marks: Set<number>;
  comments: Set<string>;
}

function givenTo(q: QuizQuestion, attempts: QuizAttempt[]): Map<string, Given> {
  const found = new Map<string, Given>();
  for (const attempt of attempts) {
    const r = attempt.responses.find((x) => x.question_id === q.id);
    if (!r || r.response === null || r.response.trim() === "") continue;
    const normal = normalAnswer(q, r.response);
    const seen = found.get(normal) ?? { text: r.response.trim(), count: 0, marks: new Set<number>(), comments: new Set<string>() };
    seen.count++;
    if (r.mark !== null) seen.marks.add(r.mark);
    if (r.comment?.trim()) seen.comments.add(r.comment.replace(/\s+/gu, " ").trim());
    found.set(normal, seen);
  }
  return found;
}

/** Whether there is a scheme to work back to: an essay, or some answer given part of the marks. */
const hasPartMarks = (q: QuizQuestion, attempts: QuizAttempt[]) =>
  q.type === "essay" || attempts.some((a) => a.responses.some((r) => r.question_id === q.id && r.mark !== null && r.mark > 0 && r.mark < q.max_mark));

function buildAsk(q: QuizQuestion, given: Map<string, Given>, redact: (text: string) => string, model: string, figures: QuestionFigures | undefined): SchemeAsk | null {
  if (!given.size) return null;
  const { kept, left_out } = mostGiven(given);
  const answers_text = kept
    .map(([, g], i) => {
      const marks = [...g.marks].sort((a, b) => a - b).map(formatNumber).join(", ");
      const comments = [...g.comments].sort().map((c) => `  The marker's comment: ${redact(c)}`);
      return [`A${i + 1}: ${redact(g.text)}`, `  Marks given: ${marks || "none recorded"}`, ...comments].join("\n");
    })
    .join("\n");
  const question_text = header(q, figures);
  const text = `${question_text}\n${answers_text}`;
  const request: ReadingRequest = {
    model,
    max_output_tokens: MAX_OUTPUT_TOKENS,
    prompt: { version: SCHEME_PROMPT_VERSION, instructions: PROMPTS[SCHEME_PROMPT_VERSION] },
    blocks: [quizBlock(`QUESTION ${q.number}, AND THE MARKS GIVEN TO ITS ANSWERS`, text, figures)],
    output_schema: OUTPUT_SCHEMA,
  };
  return { key: `scheme-${q.id}`, label: `question ${q.number}`, question_id: q.id, question_number: q.number, left_out, question_text, answers_text, text, request };
}

/** Every question's request as it would be sent: those without a scheme from the source, that have part marks or are essays. */
const buildAsks = ({ quiz, attempts, figures }: AskInput, redact: (text: string) => string, model: string) =>
  quiz.questions
    .filter((q) => !q.scheme?.trim() && hasPartMarks(q, attempts))
    .sort((a, b) => a.number - b.number)
    .flatMap((q) => buildAsk(q, givenTo(q, attempts), redact, model, figures.get(q.id)) ?? []);

/** What looks like an identifier in a request: in the question's own words (which anonymising can't change), and in the answers and comments (which it can). */
const identifiersIn = (ask: SchemeAsk) => [...identifierMatches(ask.question_text, "question"), ...identifierMatches(ask.answers_text, "quiz")];

/** The AI's output must be a scheme with what it relied on; anything else is unparsed, never trusted. */
function parseSchemeResponse(data: unknown): ProxyResponse {
  const response = data as ProxyResponse;
  if (response.outcome !== "complete") return { ...response, parsed: null };
  const parsed = SchemeOut.safeParse(response.parsed);
  const usable = parsed.success && parsed.data.scheme.trim() !== "" && parsed.data.evidence.length > 0;
  return usable ? { ...response, parsed: parsed.data } : { ...response, outcome: "unparsed", parsed: null };
}

async function keep(ws: Workspace, quiz: Quiz, ask: SchemeAsk, response: ProxyResponse, call: ModelCall, when: Date) {
  const out = response.parsed as z.output<typeof SchemeOut>;
  const made = SuggestedScheme.safeParse({
    question_id: ask.question_id,
    text: out.scheme.trim(),
    evidence: [...new Set(out.evidence)],
    not_clear: out.not_clear.trim() || null,
    call,
    provenance: modelCallProvenance(call, ask.request, when),
  });
  if (!made.success) throw new QuizAskError("the scheme that came back could not be kept; ask again"); // the call and its cost are kept
  await keepSchemeSuggestion(ws, quiz, made.data, when);
  return [made.data];
}

const kind: QuizAskKind<SchemeAsk, SuggestedScheme> = {
  promptVersion: SCHEME_PROMPT_VERSION,
  precondition,
  usesAdoptedSchemes: false,
  usesFigures: true,
  nothingToAsk: "every question that was given part marks, or is an essay, already has a scheme from its source, or has no answers, so there is nothing to ask",
  build: buildAsks,
  identifiers: identifiersIn,
  parse: parseSchemeResponse,
  keep,
};

/** The AI is asked for a scheme only when it has been said that no rubric was supplied: otherwise there is a rubric to mark against. */
async function precondition(ws: Workspace) {
  const quiz = await loadQuiz(ws);
  if (quiz && !(await noRubricSupplied(ws, quiz))) throw new QuizAskError("say that no rubric was supplied before asking the AI to suggest a marking scheme (and a rubric supplied since makes that untrue)");
}

/** Everything that would be sent, one request for each question that has marks to work back from, with a worst-case cost; sends nothing. */
export const planSchemeSuggestions = (ws: Workspace, proxy: ReadingProxy, options: { model?: string; capUsd?: number } = {}): Promise<SchemePlan> => planAsks(ws, proxy, kind, options);

/** Send a confirmed plan: every request rebuilt and checked against what was confirmed first, then each question asked in turn. */
export const runSchemeSuggestions = (ws: Workspace, plan: SchemePlan, options: { proxy: ReadingProxy; now?: () => Date }): Promise<SchemeResult> => runAsks(ws, plan, kind, options);
