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
import { redactor } from "./anonymise.ts";
import { IdentifiersFound, identifierMatches } from "./identifiers.ts";
import { AnswerEquivalence, EquivalenceEvidence, type ModelCall, type Quiz, type QuizAttempt, type QuizQuestion, type QuestionType } from "./models.ts";
import { failedCall } from "./drafting.ts";
import { PROMPTS } from "./prompts.ts";
import { normalAnswer } from "./quizChecks.ts";
import { keepSuggestions, loadQuiz, loadQuizAttempts, QUIZ_CALLS } from "./quizStore.ts";
import { callRecord, type CallInputs, DEFAULT_CAP_USD, DEFAULT_MODEL, estimate, freePath, priceOf, type ProxyResponse, ReadingError, type ReadingProxy, type ReadingRequest, requestKey, stampOf } from "./reading.ts";
import { formatNumber, roundTo } from "./strings.ts";
import { sha256Text } from "./text.ts";
import { ProviderError, ProxyRefusal, WorkspaceError, type Workspace } from "./workspace.ts";

export const EQUAL_CREDIT_PROMPT_VERSION = "quiz-equal-credit-v1";
/** What one question's groups, with their reasons, need: a few sentences each. */
const MAX_OUTPUT_TOKENS = 2000;
/** The most distinct answers sent for one question: more than this is more than anyone reads, and costs more. */
const MAX_ANSWERS = 100;
/** The questions whose answers are words that can mean the same as the key. */
const ASKED_TYPES: QuestionType[] = ["short_answer", "fill_blanks"];
const KEY_REF = "KEY";

export class EqualCreditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EqualCreditError";
  }
}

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
export interface EqualCreditAsk {
  question_id: string;
  question_number: number;
  answers: SentAnswer[];
  /** The distinct answers beyond the most the AI is sent, left out. */
  left_out: number;
  /** The question's own words, its key and how partial credit is given, as sent: the quiz's, so anonymising can't change them. */
  question_text: string;
  /** The answers, as sent. */
  answers_text: string;
  /** Exactly what is sent. */
  text: string;
  request: ReadingRequest;
}

export interface EqualCreditPlan {
  model: string;
  capUsd: number;
  provider: string | null;
  asks: EqualCreditAsk[];
  /** A worst case, over every question. */
  cost: number;
}

const ANSWERS_HEADING = "The key, and the distinct answers students gave:";

/** The question's own words, and its key. */
const questionText = (q: QuizQuestion) =>
  [`Question ${q.number}, worth ${formatNumber(q.max_mark)} marks.`, `The question: ${q.text.replace(/\s+/gu, " ").trim()}`, `How partial credit is given: ${q.scheme?.trim() || "(not given)"}`, "", ANSWERS_HEADING, `${KEY_REF}: ${q.key!.trim()}`].join("\n");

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

function buildAsk(q: QuizQuestion, responses: string[], redact: (text: string) => string, model: string): EqualCreditAsk | null {
  const distinct = [...distinctAnswers(q, responses)];
  if (!distinct.length) return null;
  // The most given are kept when there are too many, but they are sent in the order they are compared, which says nothing of how many gave each.
  const kept = distinct.sort(([a, x], [b, y]) => y.count - x.count || a.localeCompare(b)).slice(0, MAX_ANSWERS).sort(([a], [b]) => a.localeCompare(b));
  const given: SentAnswer[] = kept.map(([normal, d], i) => ({ ref: `A${i + 1}`, normal, sent: redact(d.text) }));
  const answers: SentAnswer[] = [{ ref: KEY_REF, normal: null, sent: q.key!.trim() }, ...given];
  const question_text = questionText(q);
  const answers_text = given.map((a) => `${a.ref}: ${a.sent}`).join("\n");
  const text = `${question_text}\n${answers_text}`;
  const request: ReadingRequest = {
    model,
    max_output_tokens: MAX_OUTPUT_TOKENS,
    prompt: { version: EQUAL_CREDIT_PROMPT_VERSION, instructions: PROMPTS[EQUAL_CREDIT_PROMPT_VERSION] },
    blocks: [{ kind: "quiz", heading: `QUESTION ${q.number} AND THE ANSWERS TO IT`, text, approved_sha256: sha256Text(text) }],
    output_schema: OUTPUT_SCHEMA,
  };
  return { question_id: q.id, question_number: q.number, answers, left_out: distinct.length - kept.length, question_text, answers_text, text, request };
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

/** Every question's request as it would be sent now, and the anonymiser that made them, which keeps what it made. */
async function currentAsks(ws: Workspace, quiz: Quiz, model: string) {
  const responses = responsesByQuestion(await loadQuizAttempts(ws));
  const redact = await redactor(ws);
  const asks = quiz.questions
    .filter((q) => ASKED_TYPES.includes(q.type) && q.key !== null)
    .sort((a, b) => a.number - b.number)
    .flatMap((q) => buildAsk(q, responses.get(q.id) ?? [], (t) => redact.text(t) ?? "", model) ?? []);
  const found = asks.flatMap(identifiersIn);
  if (found.length) throw new IdentifiersFound(found); // listed on the screen, never sent
  return { asks, redact };
}

async function loadedQuiz(ws: Workspace): Promise<Quiz> {
  const quiz = await loadQuiz(ws);
  if (!quiz) throw new EqualCreditError("import the quiz before asking the AI about its answers");
  return quiz;
}

/** Everything that would be sent, one request for each question that has answers different from its key, with a worst-case cost; sends nothing. */
export async function planEqualCredit(ws: Workspace, proxy: ReadingProxy, options: { model?: string; capUsd?: number } = {}): Promise<EqualCreditPlan> {
  const model = options.model ?? DEFAULT_MODEL;
  const { prices, provider } = await proxy.health();
  try {
    priceOf(prices, model);
  } catch (err) {
    if (err instanceof ReadingError) throw new EqualCreditError(err.message);
    throw err;
  }
  const { asks } = await currentAsks(ws, await loadedQuiz(ws), model);
  if (!asks.length) throw new EqualCreditError("no short-answer or gap-to-fill question has answers that differ from its key, so there is nothing to ask");
  const cost = asks.reduce((total, a) => total + estimate(prices, a.request)[2], 0);
  return { model, capUsd: options.capUsd ?? DEFAULT_CAP_USD, provider, asks, cost };
}

// --- Sending -------------------------------------------------------------------------------------------------

export interface EqualCreditResult {
  suggestions: AnswerEquivalence[];
  warnings: string[];
  spentUsd: number;
  /** Why the run ended before every question was asked, if it did; what was made before is kept. */
  stopped: string | null;
}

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
      provenance: {
        source: `model call ${call.request_id || call.request_sha256.slice(0, 16)}`,
        transformation: "generated",
        actor: { kind: "model", label: call.model_reported || call.model_requested },
        timestamp: when.toISOString(),
        input_hashes: [requestKey(request)],
      },
    });
  });
}

/** The AI's output must be groups it names; anything else is unparsed, never trusted. */
export function parseEqualCreditResponse(data: unknown): ProxyResponse {
  const response = data as ProxyResponse;
  if (response.outcome !== "complete") return { ...response, parsed: null };
  const parsed = EqualCreditOut.safeParse(response.parsed);
  return parsed.success ? { ...response, parsed: parsed.data } : { ...response, outcome: "unparsed", parsed: null };
}

/** What came back from a call, whatever it was, kept beside the quiz, with the raw response apart from it. */
async function recordCall(ws: Workspace, questionId: string, call: ModelCall, response: ProxyResponse | null, outcome: string, when: Date) {
  const record = await freePath(ws, `${QUIZ_CALLS}/${questionId}--${stampOf(when)}`);
  try {
    await ws.writeJson(record, { outcome, call }, { private: true });
    if (response) await ws.writeJson(record.replace(`${QUIZ_CALLS}/`, `${QUIZ_CALLS}/raw/`), JSON.parse(response.raw_json), { private: true });
  } finally {
    await ws.secure().catch(() => {});
  }
}

const noRubric: Omit<CallInputs, "provider"> = { prompt_version: EQUAL_CREDIT_PROMPT_VERSION, rubric_version: null, approval_id: null, approved_text_sha256: null, brief_approval_id: null, brief_sha256: null };

/** Ask the AI about one question, and keep what it suggests. A failed call is recorded and ends the run. */
async function askOne(ws: Workspace, quiz: Quiz, plan: EqualCreditPlan, ask: EqualCreditAsk, runId: string, proxy: ReadingProxy, now: () => Date, result: EqualCreditResult) {
  const inputs: CallInputs = { provider: plan.provider ?? "unknown", ...noRubric };
  let response: ProxyResponse;
  try {
    response = parseEqualCreditResponse(await proxy.read(runId, ask.request));
  } catch (err) {
    if (err instanceof ProviderError) {
      if (err.requestSha256) await recordCall(ws, ask.question_id, failedCall(inputs, plan.model, null, err, now(), "live"), null, "provider_error", now());
      throw new EqualCreditError(err.message);
    }
    if (err instanceof ProxyRefusal || err instanceof WorkspaceError) throw new EqualCreditError(err.message);
    throw err;
  }
  const when = now();
  const call = callRecord(response, inputs, plan.model, null, when);
  await recordCall(ws, ask.question_id, call, response, response.outcome, when);
  result.spentUsd = roundTo(result.spentUsd + response.cost_usd, 6);
  if (response.outcome !== "complete") {
    result.warnings.push(`question ${ask.question_number}: no suggestions came back (${response.outcome}); ask again`);
    return;
  }
  const suggestions = suggestionsFrom(response.parsed as z.output<typeof EqualCreditOut>, ask, call, ask.request, when, result.warnings);
  await keepSuggestions(ws, quiz, ask.question_id, suggestions, when);
  result.suggestions.push(...suggestions);
}

/** Send a confirmed plan: every request rebuilt and checked against what was confirmed first, then each question asked in turn. */
export async function runEqualCredit(ws: Workspace, plan: EqualCreditPlan, options: { proxy: ReadingProxy; now?: () => Date }): Promise<EqualCreditResult> {
  const now = options.now ?? (() => new Date());
  const quiz = await loadedQuiz(ws);
  const { asks: current, redact } = await currentAsks(ws, quiz, plan.model);
  if (JSON.stringify(current.map((a) => a.request)) !== JSON.stringify(plan.asks.map((a) => a.request))) {
    throw new EqualCreditError("the quiz, or the anonymisation rules, changed after you confirmed what would be sent; nothing was sent, so ask again");
  }
  await redact.keep(); // any token made for what is sent is kept, so it is never given to something else
  const result: EqualCreditResult = { suggestions: [], warnings: [], spentUsd: 0, stopped: null };
  let runId: string;
  try {
    runId = (await options.proxy.openRun(plan.capUsd, plan.cost)).id;
  } catch (err) {
    if (err instanceof ProxyRefusal) throw new EqualCreditError(err.message);
    throw err;
  }
  for (const ask of current) {
    if (ask.left_out) result.warnings.push(`question ${ask.question_number}: ${ask.left_out} answers beyond the ${MAX_ANSWERS} most given were not sent`);
    try {
      await askOne(ws, quiz, plan, ask, runId, options.proxy, now, result);
    } catch (err) {
      if (!(err instanceof EqualCreditError)) throw err;
      result.stopped = `question ${ask.question_number}: ${err.message}`;
      break;
    }
  }
  return result;
}
