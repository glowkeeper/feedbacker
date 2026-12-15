/**
 * Asking the AI about a quiz, one request at a time and only when the educator asks (ADR 0017). What differs between
 * the kinds of request (what is sent for a question, and what is made of the answer) is each kind's own; the rest is
 * here, once: the plan the educator confirms (every request as it would be sent, with a worst-case cost), the check
 * just before sending that each request is still the one confirmed, the spend limit, and the record of every call.
 *
 * Nothing is sent by planning. A call that fails, or comes back unusable, is recorded and ends the run; what was kept
 * from the questions asked before it stays.
 */

import { redactor } from "./anonymise.ts";
import { failedCall } from "./drafting.ts";
import { IdentifiersFound, type IdentifierMatch } from "./identifiers.ts";
import type { EducatorMark, ModelCall, Quiz, QuizAttempt, QuizFeedbackItem, QuizQuestion } from "./models.ts";
import { quizTextState } from "./quizAnonymisation.ts";
import { figureFields, figureHashOf, type QuestionFigures, questionFigures } from "./quizFigures.ts";
import { educatorMarks, feedbackOf, loadQuiz, loadQuizAttempts, QUIZ_CALLS, withAdoptedSchemes } from "./quizStore.ts";
import { callRecord, type CallInputs, DEFAULT_CAP_USD, DEFAULT_MODEL, estimate, figureLimitProblems, freePath, priceOf, type ProxyResponse, ReadingError, type ReadingProxy, type ReadingRequest, requestKey, stampOf } from "./reading.ts";
import { formatNumber, roundTo } from "./strings.ts";
import { sha256Text } from "./text.ts";
import { ProviderError, ProxyRefusal, WorkspaceError, type Workspace } from "./workspace.ts";

/** The most distinct answers sent for one question: more than this is more than anyone reads, and costs more. */
export const MAX_ANSWERS = 100;

/** The most given of the distinct answers to a question, when there are too many, in the order they are compared (which says nothing of how many gave each), and how many were left out. */
export function mostGiven<T extends { count: number }>(distinct: Iterable<[string, T]>): { kept: [string, T][]; left_out: number } {
  const all = [...distinct];
  const kept = all.sort(([a, x], [b, y]) => y.count - x.count || a.localeCompare(b)).slice(0, MAX_ANSWERS).sort(([a], [b]) => a.localeCompare(b));
  return { kept, left_out: all.length - kept.length };
}

/** The first lines of a question's block: how many marks it is worth, and its wording. */
/**
 * A question's own wording is the quiz's, not a student's, so the rules never redact it; but a web address in it (a company's site named in a
 * scenario, say) is refused before every request all the same. It is put as "[web address]" in what is sent, which the educator sees in the plan.
 */
export const noWebAddresses = (text: string): string => text.replace(/\b(?:https?:\/\/|www\.)[^\s<>"']+/giu, "[web address]");

export const questionLines = (q: QuizQuestion): string[] => [`Question ${q.number}, worth ${formatNumber(q.max_mark)} marks.`, `The question: ${noWebAddresses(q.text.replace(/\s+/gu, " ").trim())}`];

/** The block a request about a question is: its text, as approved, with the question's pictures the educator approved (ADR 0017), after their placeholders. */
export const quizBlock = (heading: string, text: string, figures: QuestionFigures | undefined) => ({ kind: "quiz" as const, heading, text, approved_sha256: sha256Text(text), ...figureFields(figures) });

/** Where something the AI made came from: the call, the request it answered, and when. */
export const modelCallProvenance = (call: ModelCall, request: ReadingRequest, when: Date) => ({
  source: `model call ${call.request_id || call.request_sha256.slice(0, 16)}`,
  transformation: "generated" as const,
  actor: { kind: "model" as const, label: call.model_reported || call.model_requested },
  timestamp: when.toISOString(),
  input_hashes: [requestKey(request)],
});

export class QuizAskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuizAskError";
  }
}

/** One request, as it would be sent: about a question, or an answer to one, or a student's. */
export interface QuizAsk {
  /** Names the call's record, and is unique among the requests of a run. */
  key: string;
  /** Says what the request is about, to the educator: "question 3". */
  label: string;
  /** The question a request is about, where it is about one: its pictures are named by their place in it. */
  question_id?: string;
  /** The distinct answers beyond the most the AI is sent, left out. */
  left_out: number;
  /** Exactly what is sent. */
  text: string;
  request: ReadingRequest;
}

export interface QuizPlan<A extends QuizAsk> {
  model: string;
  capUsd: number;
  provider: string | null;
  asks: A[];
  /** A worst case, over every question. */
  cost: number;
}

export interface QuizRun<Made> {
  suggestions: Made[];
  warnings: string[];
  spentUsd: number;
  /** Why the run ended before every question was asked, if it did; what was made before is kept. */
  stopped: string | null;
}

/** What a request is built from: the quiz, its attempts, the educator's marks and the feedback drafted so far. */
export interface AskInput {
  quiz: Quiz;
  attempts: QuizAttempt[];
  marks: EducatorMark[];
  feedback: QuizFeedbackItem[];
  /** Each question's pictures as they may be sent with a request about it; empty for a kind of request that is never sent them. */
  figures: Map<string, QuestionFigures>;
}

/** What is particular to one kind of request. */
export interface QuizAskKind<A extends QuizAsk, Made> {
  promptVersion: string;
  /** Refuses, before anything is planned or sent, if the educator hasn't done what asking requires. */
  precondition?(ws: Workspace): Promise<void>;
  /** Whether a scheme the educator adopted is sent as the question's own. */
  usesAdoptedSchemes: boolean;
  /** Whether the question's pictures the educator approved go with the request: about a question's marking, not feedback to a student (ADR 0017). */
  usesFigures: boolean;
  /** Said when no question has anything to ask. */
  nothingToAsk: string;
  /** Every question's request as it would be sent, the answers made anonymous by `redact`. */
  build(input: AskInput, redact: (text: string) => string, model: string): A[];
  /** What looks like an identifier in a request, which makes it unsendable. */
  identifiers(ask: A): IdentifierMatch[];
  /** The AI's answer, checked: anything that isn't what was asked for is unparsed, never trusted. */
  parse(data: unknown): ProxyResponse;
  /** Keep what a complete answer comes to for one request, and say what was left out of it. */
  keep(ws: Workspace, quiz: Quiz, ask: A, response: ProxyResponse, call: ModelCall, when: Date, warnings: string[]): Promise<Made[]>;
}

/** The quiz to ask about, with the schemes the educator adopted if the request is to use them. */
async function loadedQuiz(ws: Workspace, kind: { usesAdoptedSchemes: boolean }): Promise<Quiz> {
  const quiz = await loadQuiz(ws);
  if (!quiz) throw new QuizAskError("import the quiz before asking the AI about it");
  return kind.usesAdoptedSchemes ? withAdoptedSchemes(ws, quiz) : quiz;
}

/** Every question's request as it would be sent now, and the anonymiser that made them, which keeps what it made. */
async function currentAsks<A extends QuizAsk, Made>(ws: Workspace, quiz: Quiz, kind: QuizAskKind<A, Made>, model: string) {
  const redact = await redactor(ws);
  const figures = kind.usesFigures ? await questionFigures(ws, quiz) : new Map<string, QuestionFigures>();
  const input = { quiz, attempts: await loadQuizAttempts(ws), marks: await educatorMarks(ws, quiz), feedback: await feedbackOf(ws, quiz), figures };
  const asks = kind.build(input, (t) => redact.text(t) ?? "", model);
  const found = asks.flatMap((a) => kind.identifiers(a));
  if (found.length) throw new IdentifiersFound(found); // listed on the screen, never sent
  return { asks, redact };
}

/** Everything that would be sent, one request for each question that has something to ask, with a worst-case cost; sends nothing. */
/** Nothing about a quiz's answers is sent until the educator has approved its anonymised text, and while that approval stands. */
async function requireQuizTextApproved(ws: Workspace): Promise<void> {
  const state = await quizTextState(ws);
  if (!state) return; // no quiz: what asks for one says so
  if (state.status === "none") throw new QuizAskError("approve the quiz's anonymised text on the Anonymisation step before anything is sent to the AI");
  if (state.status === "stale") throw new QuizAskError("the quiz's text, the anonymisation rules or the pseudonym key have changed since you approved its anonymised text; approve it again on the Anonymisation step");
}

export async function planAsks<A extends QuizAsk, Made>(ws: Workspace, proxy: ReadingProxy, kind: QuizAskKind<A, Made>, options: { model?: string; capUsd?: number } = {}): Promise<QuizPlan<A>> {
  const model = options.model ?? DEFAULT_MODEL;
  await requireQuizTextApproved(ws);
  await kind.precondition?.(ws);
  const { prices, provider } = await proxy.health();
  try {
    priceOf(prices, model);
  } catch (err) {
    if (err instanceof ReadingError) throw new QuizAskError(err.message);
    throw err;
  }
  const { asks } = await currentAsks(ws, await loadedQuiz(ws, kind), kind, model);
  if (!asks.length) throw new QuizAskError(kind.nothingToAsk);
  // A picture beyond what the AI accepts isn't resized or dropped for the educator: they leave it out, or change what is approved.
  const tooMuch = asks.flatMap((a) => figureLimitProblems(a.request).map((p) => `${a.label}: ${p}`));
  if (tooMuch.length) throw new QuizAskError(`${tooMuch.join("; ")}. Leave those pictures out of what you approve, on the Anonymisation step`);
  const cost = asks.reduce((total, a) => total + estimate(prices, a.request)[2], 0);
  return { model, capUsd: options.capUsd ?? DEFAULT_CAP_USD, provider, asks, cost };
}

/** What came back from a call, whatever it was, kept beside the quiz, with the raw response apart from it. */
async function recordCall(ws: Workspace, key: string, call: ModelCall, response: ProxyResponse | null, outcome: string, when: Date, request: ReadingRequest, quiz: Quiz, questionId: string | undefined) {
  const record = await freePath(ws, `${QUIZ_CALLS}/${key}--${stampOf(when)}`);
  // Which pictures went with the request, by placeholder and hash (never the image), and which did not.
  const figures = { sent: request.blocks.flatMap((b) => b.figures ?? []).map((f) => ({ placeholder: f.placeholder, sha256: f.approved_sha256 })), not_sent: request.blocks.flatMap((b) => b.figures_not_sent ?? []).map((placeholder) => ({ placeholder, sha256: questionId ? figureHashOf(quiz, questionId, placeholder) : null })) };
  try {
    await ws.writeJson(record, { outcome, figures, call }, { private: true });
    if (response) await ws.writeJson(record.replace(`${QUIZ_CALLS}/`, `${QUIZ_CALLS}/raw/`), JSON.parse(response.raw_json), { private: true });
  } finally {
    await ws.secure().catch(() => {});
  }
}

/** Ask the AI one request, and keep what it comes to. A failed call is recorded and ends the run. */
async function askOne<A extends QuizAsk, Made>(ws: Workspace, quiz: Quiz, kind: QuizAskKind<A, Made>, plan: QuizPlan<A>, ask: A, runId: string, proxy: ReadingProxy, now: () => Date, run: QuizRun<Made>) {
  const inputs: CallInputs = { provider: plan.provider ?? "unknown", prompt_version: kind.promptVersion, rubric_version: null, approval_id: null, approved_text_sha256: null, brief_approval_id: null, brief_sha256: null };
  let response: ProxyResponse;
  try {
    response = kind.parse(await proxy.read(runId, ask.request));
  } catch (err) {
    if (err instanceof ProviderError) {
      if (err.requestSha256) await recordCall(ws, ask.key, failedCall(inputs, plan.model, null, err, now(), "live"), null, "provider_error", now(), ask.request, quiz, ask.question_id);
      throw new QuizAskError(err.message);
    }
    if (err instanceof ProxyRefusal || err instanceof WorkspaceError) throw new QuizAskError(err.message);
    throw err;
  }
  const when = now();
  const call = callRecord(response, inputs, plan.model, null, when);
  await recordCall(ws, ask.key, call, response, response.outcome, when, ask.request, quiz, ask.question_id);
  run.spentUsd = roundTo(run.spentUsd + response.cost_usd, 6);
  if (response.outcome !== "complete") throw new QuizAskError(`nothing usable came back (${response.outcome}); ask again`); // the call and its cost are kept
  run.suggestions.push(...(await kind.keep(ws, quiz, ask, response, call, when, run.warnings)));
}

/** Send a confirmed plan: every request rebuilt and checked against what was confirmed first, then each request made in turn. */
export async function runAsks<A extends QuizAsk, Made>(ws: Workspace, plan: QuizPlan<A>, kind: QuizAskKind<A, Made>, options: { proxy: ReadingProxy; now?: () => Date }): Promise<QuizRun<Made>> {
  const now = options.now ?? (() => new Date());
  await requireQuizTextApproved(ws);
  await kind.precondition?.(ws);
  const quiz = await loadedQuiz(ws, kind);
  const { asks: current, redact } = await currentAsks(ws, quiz, kind, plan.model);
  if (JSON.stringify(current.map((a) => a.request)) !== JSON.stringify(plan.asks.map((a) => a.request))) {
    throw new QuizAskError("the quiz, or the anonymisation rules, changed after you confirmed what would be sent; nothing was sent, so ask again");
  }
  await redact.keep(); // any token made for what is sent is kept, so it is never given to something else
  const run: QuizRun<Made> = { suggestions: [], warnings: [], spentUsd: 0, stopped: null };
  let runId: string;
  try {
    runId = (await options.proxy.openRun(plan.capUsd, plan.cost)).id;
  } catch (err) {
    if (err instanceof ProxyRefusal) throw new QuizAskError(err.message);
    throw err;
  }
  for (const ask of current) {
    if (ask.left_out) run.warnings.push(`${ask.label}: ${ask.left_out} answers beyond the ${MAX_ANSWERS} most given were not sent`);
    try {
      await askOne(ws, quiz, kind, plan, ask, runId, options.proxy, now, run);
    } catch (err) {
      if (!(err instanceof QuizAskError)) throw err;
      run.stopped = `${ask.label}: ${err.message}`;
      break;
    }
  }
  return run;
}
