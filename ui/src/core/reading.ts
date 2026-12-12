/**
 * The AI reading: an evidence-cited second reading per criterion (ADR 0003),
 * reaching the AI only through the local proxy (ADR 0004).
 *
 * Maintainer decisions (2026-09-25):
 *
 * - default model Claude Sonnet 5, configurable per run;
 * - a per-run spend limit of $5, with a worst-case estimate the moderator
 *   confirms (the estimate may be above the limit: the run then stops at the
 *   limit, decided 2026-09-27);
 * - if the AI declines on safety grounds, the same approved request is
 *   sent once to a fallback AI (Claude Opus 5), and both calls are recorded;
 * - the brief is part of every request unless the moderator explicitly opts out.
 *
 * Only approved anonymised text is sent. Each request is rebuilt from the
 * current approved material immediately before sending, and it must equal the
 * request the moderator confirmed; otherwise nothing is sent for that
 * submission. The AI never sees the original marker's marks or comments.
 * Every call, including refused and failed ones, leaves a call record and its
 * raw response.
 *
 * Nothing here knows the provider or holds a key: the proxy holds the key,
 * knows the provider and its prices, checks every request against the rules
 * on what the AI may be sent, and enforces the spend limit (proxy/README.md).
 */

import * as z from "zod";
import { matchesOn, type RedactionMatch } from "./redactions.ts";
import { cantBeSent, type IdentifierMatch, identifiersInRequest } from "./identifiers.ts";
import { type ApprovedFigures, approvedBriefText, approvedFigures, approvedText, requireApproved, requireApprovedBrief, requireComplete, type SentFigure, UnapprovedText } from "./boundary.ts";
import { imageSize } from "./imageSize.ts";
import { BRIEF } from "./brief.ts";
import { loadRubric } from "./marking.ts";
import { AISuggestion, type Approval, EvidenceQuote, ModelCall, type Rubric, TokenUsage } from "./models.ts";
import { PROMPTS } from "./prompts.ts";
import { formatNumber, roundTo } from "./strings.ts";
import { listSubmissions, submissionsName } from "./cohort.ts";
import { sha256Text } from "./text.ts";
import { type ProxyHealth, ProviderError, ProxyRefusal, type Workspace, WorkspaceError } from "./workspace.ts";

export const PROMPT_VERSION = "reading-v4"; // a moderation's second reading
export const MARKING_PROMPT_VERSION = "marking-v4"; // a marking workspace's proposals, framed for the educator

/** The instructions a workspace's readings are sent with: a moderation's second reading, or a marking workspace's proposals. */
export const promptFor = (ws: Workspace) => (ws.manifest.workspace_type === "marking" ? MARKING_PROMPT_VERSION : PROMPT_VERSION);
export const DEFAULT_MODEL = "claude-sonnet-5";
export const FALLBACK_MODEL = "claude-opus-5";
export const DEFAULT_CAP_USD = 5.0;
export const MAX_OUTPUT_TOKENS = 16000; // also the output bound used in every estimate
const CHARS_PER_TOKEN = 3; // conservative: overestimates input tokens
export const READINGS = "readings";

/** A reading run cannot start or must stop. Messages never contain the API key (the proxy holds it). */
export class ReadingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadingError";
  }
}

// --- Structured output ---------------------------------------------------------------------

export const CriterionReadingOut = z.strictObject({
  criterion_id: z.string(),
  suggested_level_id: z.string().nullable(),
  rationale: z.string(),
  evidence: z.array(z.string()),
  draft_comment: z.string(),
  missing_evidence: z.boolean(),
});
export const ReadingOut = z.strictObject({ criteria: z.array(CriterionReadingOut) });
export type ReadingOut = z.output<typeof ReadingOut>;

/** The JSON Schema the AI must follow (without "$schema", whose URL the proxy would take for a leak). */
export const OUTPUT_SCHEMA: Record<string, unknown> = (() => {
  const { $schema: _, ...schema } = z.toJSONSchema(ReadingOut) as Record<string, unknown>;
  return schema;
})();

// --- The proxy, as the reading sees it ----------------------------------------------------------

export interface ReadingBlock {
  kind: "rubric" | "brief" | "guide" | "submission" | "marking" | "feedback" | "rubric_image" | "quiz"; // "quiz": one question and its answers, alone (quizEquivalence.ts); "rubric_image": a rubric transcription request's only block, the image of a rubric (rubricReading.ts);  "guide" and "marking": the educator's feedback guide and marking, in a drafting request (drafting.ts); "marking" and "feedback" in a suggestion request (suggestEdit.ts)
  heading: string;
  text: string;
  approved_sha256: string | null;
  /** A submission's approved figures, each sent after its placeholder (ADR 0007); only for a submission that has figures. */
  figures?: SentFigure[];
  /** Its figures that aren't sent, each marked so where it was. */
  figures_not_sent?: string[];
}

/** Exactly what the proxy is asked to send: the rules on what the AI may be sent (proxy/README.md). */
export interface ReadingRequest {
  model: string;
  max_output_tokens: number;
  prompt: { version: string; instructions: string };
  blocks: ReadingBlock[];
  output_schema: Record<string, unknown>;
}

export type Outcome = "complete" | "refused" | "truncated" | "unparsed";

export interface ProxyResponse {
  outcome: Outcome;
  parsed: unknown;
  model_reported: string | null;
  request_id: string | null;
  stop_reason: string | null;
  usage: unknown;
  raw_json: string;
  provider: string;
  request_sha256: string;
  cost_usd: number;
}

/** The proxy's reading API (HttpProxyClient implements it). The batch calls are in batch.ts. */
export interface ReadingProxy {
  health(): Promise<ProxyHealth>;
  openRun(limitUsd: number, estimateUsd: number): Promise<{ id: string }>;
  read(runId: string, request: ReadingRequest): Promise<unknown>;
  /** `workspace` is the workspace's registration with the proxy, which holds one waiting batch per workspace. */
  sendBatch(runId: string, requests: ReadingRequest[], workspace: string): Promise<unknown>;
  batchStatus(batchId: string): Promise<unknown>;
  batchResults(batchId: string): Promise<unknown>;
  cancelBatch(batchId: string): Promise<unknown>;
}

// --- Requests --------------------------------------------------------------------------------------

/** A stable, readable rendering of the source rubric (identical for every call). */
export function renderRubric(rubric: Rubric): string {
  const lines = [`Rubric: ${rubric.title} (version ${rubric.version})`];
  for (const c of rubric.criteria) {
    const weight = c.weight ? `, weight ${formatNumber(c.weight)}%` : "";
    lines.push(`\nCriterion id: ${c.id}\nTitle: ${c.title}${weight}`);
    if (c.description) lines.push(`Description: ${c.description}`);
    for (const lv of c.levels) {
      const points = lv.points !== null ? `, ${formatNumber(lv.points)} points` : "";
      lines.push(`- Level id: ${lv.id} | ${lv.label}${points}: ${lv.descriptor}`);
    }
  }
  return lines.join("\n");
}

export interface ApprovedText {
  text: string;
  sha256: string;
}

/**
 * Stable content first (instructions, rubric, brief), so it can be cached. A submission with figures carries them: those
 * sent, and those not; a submission without has neither, so its request is as it always was.
 */
export function buildRequest(rubric: Rubric, brief: ApprovedText | null, pseudonym: string, submission: ApprovedText, model: string, promptVersion = PROMPT_VERSION, figures: ApprovedFigures | null = null): ReadingRequest {
  const withFigures = figures && figures.sent.length + figures.notSent.length ? { figures: figures.sent, figures_not_sent: figures.notSent } : {};
  return {
    model,
    max_output_tokens: MAX_OUTPUT_TOKENS,
    prompt: { version: promptVersion, instructions: PROMPTS[promptVersion] },
    blocks: [
      { kind: "rubric", heading: "RUBRIC", text: renderRubric(rubric), approved_sha256: null },
      { kind: "brief", heading: "ASSESSMENT BRIEF", text: brief ? brief.text : "(No brief was provided.)", approved_sha256: brief ? brief.sha256 : null },
      { kind: "submission", heading: `SUBMISSION ${pseudonym}`, text: submission.text, approved_sha256: submission.sha256, ...withFigures },
    ],
    output_schema: OUTPUT_SCHEMA,
  };
}

const withModel = (request: ReadingRequest, model: string): ReadingRequest => ({ ...request, model });
const codePoints = (s: string) => [...s].length;

/**
 * Worst case for one call, as the proxy reserves it: input overestimated at
 * 3 characters a token (the instructions, each block as sent, and the output
 * schema, which is billed as input too), and output at its maximum.
 */
/**
 * The worst case for one call: input overestimated (3 characters a token),
 * every input token billed as a cache write (the dearest way, as the proxy
 * reserves it), and output at its maximum.
 */
export function estimate(prices: ProxyHealth["prices"], request: ReadingRequest): [number, number, number] {
  const tokensIn = Math.ceil(inputChars(request) / CHARS_PER_TOKEN) + sentFigures(request).length * IMAGE_TOKENS;
  const tokensOut = request.max_output_tokens;
  const p = prices[request.model];
  return [tokensIn, tokensOut, (tokensIn * p.input * (p.cache_write ?? 1) + tokensOut * p.output) / 1_000_000];
}

/** The most a figure can cost, in input tokens, at the provider's highest resolution (ADR 0007), as the proxy reserves it. */
export const IMAGE_TOKENS = 4784;
/** The provider's limits on images (ADR 0007): base64 characters an image, images a request, pixels a side (and with many images), and a request's size. */
export const FIGURE_LIMITS = { base64: 10 * 1024 * 1024, perRequest: 100, pixels: 8000, manyImages: 20, manyPixels: 2000, requestBytes: 32 * 1024 * 1024, batchBytes: 32 * 1024 * 1024 }; // batchBytes: the proxy's limit on a batch's body
export const sentFigures = (request: ReadingRequest) => request.blocks.flatMap((b) => b.figures ?? []);
/** A string's size as it is sent: UTF-8 bytes, not characters. */
const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;
/**
 * Instructions written before figures could be sent (ADR 0007). A request with one of them, rebuilt to collect a batch
 * sent with it, keeps its original shape: no figures, and nothing marked as not sent.
 */
const TEXT_ONLY_PROMPTS = new Set(["reading-v2", "marking-v1", "marking-v2"]);

/** What in a request goes beyond the provider's limits on images, a problem each, naming the figure to leave out. */
export function figureLimitProblems(request: ReadingRequest): string[] {
  const figures = sentFigures(request);
  if (!figures.length) return [];
  const out: string[] = [];
  const L = FIGURE_LIMITS;
  if (figures.length > L.perRequest) out.push(`${figures.length} figures, more than the ${L.perRequest} the AI can be sent at once; leave some out`);
  const max = figures.length > L.manyImages ? L.manyPixels : L.pixels;
  for (const f of figures) {
    if (f.data.length > L.base64) out.push(`${f.placeholder} is larger than the ${L.base64 / 1024 / 1024} MB the AI accepts; leave it out`);
    const size = imageSize(Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0)));
    if (!size) out.push(`${f.placeholder}'s image can't be read; leave it out`);
    else if (size.width > max || size.height > max) out.push(`${f.placeholder} is ${size.width}×${size.height} pixels, more than the ${max} a side the AI accepts${max === L.manyPixels ? ` with more than ${L.manyImages} figures` : ""}; leave it out`);
  }
  const bytes = utf8Bytes(JSON.stringify(request));
  if (bytes > L.requestBytes) out.push(`with its figures, the request is ${(bytes / 1024 / 1024).toFixed(1)} MB, more than the ${L.requestBytes / 1024 / 1024} MB the AI accepts; leave some figures out`);
  return out;
}

/** How a submission's approved figures are sent: all of them (refused if they go beyond the AI's limits), those that fit, or none. */
export type FigureChoice = "all" | "fit" | "none";

/** A figure that doesn't fit the AI's limits, and why, in a phrase. */
export interface FigureLeftOut {
  placeholder: string;
  why: string;
}

/** What to say of a submission whose figures go beyond what the AI can be sent: how many, how many fit, and which don't. */
export interface FigureLimitInfo {
  /** The figures that could be sent (approved, and in a format the AI accepts). */
  total: number;
  /** How many would be sent if the moderator chooses those that fit. */
  fit: number;
  /** Those that don't fit, in the order of the text, each with why. */
  left: FigureLeftOut[];
}

const bytesOf = (data: string) => Uint8Array.from(atob(data), (c) => c.charCodeAt(0));

/**
 * The figures that fit the AI's limits (ADR 0007), taken in the order of the text, a figure being left out only where it would break a limit: each within
 * 10 MB and 8000 pixels a side; at most 100 in a request, and, once there are more than 20, each within 2000 pixels a side; and the request within 32 MB.
 * The count-dependent limits and the request's size are weighed together: it is the larger of two selections, either of any size up to 100 figures within 2000
 * pixels a side, or up to 20 figures of any size within 8000, each filled in the text's order within the request's size (a figure that would not fit the
 * size is skipped, and a later, smaller one may still be sent). With as many in each, the one that keeps the earlier figures. `restBytes` is the request's
 * size without any figure. The ones left out are marked as not sent where they were, as a figure the educator leaves out is.
 */
export function fitFigures(figures: ApprovedFigures, restBytes: number): { figures: ApprovedFigures; info: FigureLimitInfo } {
  const L = FIGURE_LIMITS;
  const mb = (n: number) => `${n / 1024 / 1024} MB`;
  const left = new Map<string, string>();
  const usable: { f: SentFigure; w: number; h: number; at: number }[] = [];
  for (const [at, f] of figures.sent.entries()) {
    const size = f.data.length > L.base64 ? null : imageSize(bytesOf(f.data));
    if (f.data.length > L.base64) left.set(f.placeholder, `larger than the ${mb(L.base64)} the AI accepts`);
    else if (!size) left.set(f.placeholder, "its image can't be read");
    else if (size.width > L.pixels || size.height > L.pixels) left.set(f.placeholder, `${size.width}×${size.height} pixels, more than the ${L.pixels} a side the AI accepts`);
    else usable.push({ f, w: size.width, h: size.height, at });
  }
  // Each figure in turn, kept if it is within the count and, once kept ones plus it would break the request's size, skipped (a rejected figure adds nothing).
  const take = (candidates: typeof usable, most: number, countWhy: string) => {
    const kept: typeof usable = [];
    const why = new Map<string, string>();
    let bytes = restBytes;
    for (const c of candidates) {
      const add = JSON.stringify(c.f).length + 1;
      if (kept.length >= most) why.set(c.f.placeholder, countWhy);
      else if (bytes + add > L.requestBytes) why.set(c.f.placeholder, `the request would be more than the ${mb(L.requestBytes)} the AI accepts`);
      else {
        kept.push(c);
        bytes += add;
      }
    }
    return { kept, why };
  };
  const small = usable.filter(({ w, h }) => w <= L.manyPixels && h <= L.manyPixels);
  const many = take(small, L.perRequest, `more than the ${L.perRequest} figures the AI can be sent at once`);
  const few = take(usable, Math.min(L.manyImages, L.perRequest), `with figures larger than ${L.manyPixels} pixels a side, the AI accepts at most ${L.manyImages} figures`);
  // The larger selection; as many in each, the one with the earlier figures (and the one within 2000 pixels, if they are the same figures).
  const earlier = (a: typeof usable, b: typeof usable) => {
    for (let i = 0; i < a.length; i++) if (a[i].at !== b[i].at) return a[i].at < b[i].at;
    return true;
  };
  const useMany = many.kept.length !== few.kept.length ? many.kept.length > few.kept.length : earlier(many.kept, few.kept);
  const chosen = useMany ? many.kept : few.kept;
  if (useMany) {
    for (const [p, w] of many.why) left.set(p, w);
    for (const { f, w, h } of usable) if (!small.some((s) => s.f === f)) left.set(f.placeholder, `${w}×${h} pixels, more than the ${L.manyPixels} a side the AI accepts with more than ${L.manyImages} figures`);
  } else for (const [p, w] of few.why) left.set(p, w);
  const sent = chosen.map(({ f }) => f);
  const leftOut = figures.sent.filter((f) => left.has(f.placeholder)).map((f) => ({ placeholder: f.placeholder, why: left.get(f.placeholder)! }));
  return {
    figures: {
      sent,
      notSent: [...figures.notSent, ...leftOut.map((l) => l.placeholder)],
      notes: [...figures.notes, ...leftOut.map((l) => `${l.placeholder} isn't sent: ${l.why}`)],
    },
    info: { total: figures.sent.length, fit: sent.length, left: leftOut },
  };
}

/** A sentence for a submission whose figures go beyond the AI's limits: how many there are, how many fit, and why not all, for the moderator to choose how to read it. */
export function figureLimitSentence(info: FigureLimitInfo): string {
  const L = FIGURE_LIMITS;
  const why = new Set<string>();
  for (const { why: w } of info.left) {
    if (w.includes("figures the AI can be sent at once")) why.add(`the AI can be sent at most ${L.perRequest} images at once`);
    else if (w.includes("pixels a side the AI accepts with more than") || w.startsWith("with figures larger than")) why.add(`with more than ${L.manyImages} images each must be within ${L.manyPixels} pixels a side`);
    else if (w.includes("pixels, more than the")) why.add(`each image must be within ${L.pixels} pixels a side`);
    else if (w.startsWith("larger than")) why.add(`each image must be within ${L.base64 / 1024 / 1024} MB`);
    else if (w.startsWith("the request would be")) why.add(`the request must be within ${L.requestBytes / 1024 / 1024} MB`);
    else why.add("some images can't be read");
  }
  return `it has ${info.total} figure${info.total === 1 ? "" : "s"} to send, and ${info.left.length} can't be sent with the rest (${[...why].join("; ")}): ${info.fit} fit`;
}

/** A submission's approved figures as the choice says (all, those that fit, or none), and how the choice came out. */
async function figuresFor(
  ws: Workspace,
  submissionId: string,
  choice: FigureChoice,
  build: (figures: ApprovedFigures) => ReadingRequest,
): Promise<{ figures: ApprovedFigures; info: FigureLimitInfo | null; baseNotes: string[] }> {
  if (choice === "none") {
    const none = await approvedFigures(ws, submissionId, false);
    return { figures: none, info: null, baseNotes: none.notes };
  }
  const all = await approvedFigures(ws, submissionId, true);
  if (choice === "all") return { figures: all, info: null, baseNotes: all.notes };
  const fitted = fitFigures(all, restBytes(all, build));
  return { ...fitted, baseNotes: all.notes };
}

/** The size of a request without any of its figures (those that would be sent are marked as not sent): what is left of the AI's limit for them. */
const restBytes = (figures: ApprovedFigures, build: (figures: ApprovedFigures) => ReadingRequest) =>
  utf8Bytes(JSON.stringify(build({ sent: [], notSent: [...figures.notSent, ...figures.sent.map((f) => f.placeholder)], notes: [] })));

const blockChars = (b: ReadingBlock) => {
  let text = b.text;
  for (const p of b.figures_not_sent ?? []) text = text.replace(p, `${p} (figure not sent)`); // as the proxy marks it
  return codePoints(`${b.heading}\n\n${text}`);
};
const inputChars = (request: ReadingRequest) =>
  codePoints(request.prompt.instructions) + request.blocks.reduce((n, b) => n + blockChars(b), 0) + codePoints(JSON.stringify(request.output_schema));

/**
 * The most a run could cost if the provider caches the shared prefix (the
 * instructions, rubric and brief, the same for every submission): the first
 * reading writes it to the cache, and each later one reads it at the cache
 * price. Still a worst case for everything else (output at its maximum, a
 * fallback for each). Only an indication: the provider caches a prefix only
 * once it is long enough, and for five minutes; in a batch, only as it can.
 * `share` is the batch's share of the price, for a batch plan.
 */
export function cachedEstimate(prices: ProxyHealth["prices"], readings: PlannedReading[], share = 1): number {
  let total = 0;
  readings.filter((r) => !r.reuse).forEach((r, i) => {
    const p = prices[r.request.model];
    const prefix = Math.ceil((codePoints(r.request.prompt.instructions) + r.request.blocks.filter((b) => b.kind !== "submission").reduce((n, b) => n + blockChars(b), 0)) / CHARS_PER_TOKEN);
    const rest = Math.max(0, r.tokensIn - prefix);
    const prefixRate = i === 0 ? (p.cache_write ?? 1) : (p.cache_read ?? 1);
    total += ((prefix * p.input * prefixRate + rest * p.input + r.tokensOut * p.output) / 1_000_000) * share + r.fallbackCost;
  });
  return total;
}

/**
 * How many tokens a reply typically has, by the instructions it was sent with, as measured on real runs (the proxy's log, 2026-11-12: seventeen
 * readings averaged about 6,800; ninety-one proposals for one cohort averaged about 7,950, with a median of 7,910 and a longest of 12,400). The estimate they
 * give is a guide and not a limit, and is worth checking as more runs are made. Worked out from that run's average tokens, an estimate made this way comes to
 * about a sixth above what it cost, because it takes no account of the shared instructions being read from the provider's cache.
 */
export const TYPICAL_OUTPUT_TOKENS: Record<string, number> = { [PROMPT_VERSION]: 6800, [MARKING_PROMPT_VERSION]: 7900 };
const TYPICAL_OUTPUT_OTHER = 5000;
/** Real text is about four characters a token, where the worst case assumes three; an image is typically about a third of its most. */
const TYPICAL_CHARS_PER_TOKEN = 4;
const TYPICAL_IMAGE_TOKENS = 1600;

/**
 * What one reading would likely cost, as a guide: the input at its real size, and a typical reply, not the longest it could be, and no fallback. `share` is the
 * batch's share of the price, for a batch plan. Not a limit: the limit is judged on the worst case, which is always above it.
 */
export function likelyCost(prices: ProxyHealth["prices"], reading: PlannedReading, share = 1): number {
  if (reading.reuse) return 0;
  const p = prices[reading.request.model];
  const tokensIn = Math.ceil(inputChars(reading.request) / TYPICAL_CHARS_PER_TOKEN) + sentFigures(reading.request).length * TYPICAL_IMAGE_TOKENS;
  const tokensOut = Math.min(TYPICAL_OUTPUT_TOKENS[reading.request.prompt.version] ?? TYPICAL_OUTPUT_OTHER, reading.request.max_output_tokens);
  return ((tokensIn * p.input + tokensOut * p.output) / 1_000_000) * share;
}

export const likelyEstimate = (prices: ProxyHealth["prices"], readings: PlannedReading[], share = 1) => readings.reduce((n, r) => n + likelyCost(prices, r, share), 0);

// --- Planning ----------------------------------------------------------------------------------------

export interface PlannedReading {
  submissionId: string;
  pseudonym: string;
  request: ReadingRequest;
  tokensIn: number;
  tokensOut: number;
  cost: number; // primary call, worst case (0 when reused)
  fallbackCost: number; // fallback call, worst case (0 when the fallback is off, or reused)
  reuse: Reusable | null; // an earlier reading of exactly this request, used instead of calling the AI
  /** How its figures are sent: all, those that fit the AI's limits (in the order of the text), or none. */
  figureChoice: FigureChoice;
  /** With the choice of those that fit: the figures left out so the rest fit, each with why. Marked as not sent in the request, and recorded. */
  figureLeft: FigureLeftOut[];
  figureNotes: string[]; // included figures that aren't sent, and why (their format, say)
}

/**
 * An earlier reading of exactly the same request: the same submission, its
 * same approved text, the same rubric and brief as sent, the same prompt
 * version and model. Reused only for that submission, never another.
 */
export interface Reusable {
  key: string; // requestKey of the request it answered
  model: string;
  from: string; // the call it came from: its request ID, or the proxy's request hash
  suggestions: AISuggestion[];
  warnings: string[]; // what the original reading warned the moderator of, shown again on reuse
}

export const REUSE = `${READINGS}/reuse`;

/** The key of a request: a hash of everything in it (model, prompt, rubric, brief, submission and their approvals, output schema). */
export const requestKey = (request: ReadingRequest) => sha256Text(JSON.stringify(request));

const ReuseEntry = z.strictObject({
  key: z.string(),
  submission_id: z.string(),
  model: z.string(),
  from: z.string().min(1),
  suggestions: z.array(AISuggestion),
  warnings: z.array(z.string()),
});

async function reusable(ws: Workspace, submissionId: string, request: ReadingRequest): Promise<Reusable | null> {
  const key = requestKey(request);
  const path = `${REUSE}/${key}.json`;
  if (!(await ws.exists(path))) return null;
  const parsed = ReuseEntry.safeParse(await ws.readJson(path).catch(() => null));
  // Never another submission's reading, and never one made for another request: the entry names both, and they must match (it fails closed).
  if (!parsed.success) return null;
  const e = parsed.data;
  if (e.key !== key || e.submission_id !== submissionId || e.model !== request.model || e.suggestions.some((s) => s.submission_id !== submissionId)) return null;
  return { key, model: e.model, from: e.from, suggestions: e.suggestions, warnings: e.warnings };
}

export interface Plan {
  provider: string | null; // the proxy's provider, as it reports it
  model: string;
  capUsd: number;
  fallbackModel: string | null;
  withBrief: boolean;
  /** Each submission's approved figures are sent with it (ADR 0007). */
  withFigures: boolean;
  /** Sent as one batch at the batch price (batch.ts), rather than one request at a time. */
  batch: boolean;
  readings: PlannedReading[];
  skipped: Map<string, string>;
  /**
   * For a submission left out because what would be sent looks like it holds a direct identifier: exactly what was found and where (identifiers.ts), shown
   * to the moderator, who can add it to the anonymisation rules. Never sent, never logged.
   */
  identifiers: Map<string, IdentifierMatch[]>;
  /** For a submission left out because its figures go beyond what the AI can be sent: how many there are, how many fit, and which don't, for the moderator to choose how to read it. */
  figureLimits: Map<string, FigureLimitInfo>;
  /** For a submission left out because the rules or key now redact more of its approved text: exactly what and where (redactions.ts), for the screen only. */
  redactions: Map<string, RedactionMatch[]>;
}

/** At most: every call at its worst case, including a fallback for each. */
export const estimatedCost = (plan: Plan) => plan.readings.reduce((n, r) => n + r.cost + r.fallbackCost, 0);

/** At most, without the fallback: every first call at its worst case. This is what the limit is judged on. */
export const worstCaseCost = (plan: Plan) => plan.readings.reduce((n, r) => n + r.cost, 0);

export const readingPath = (submissionId: string) => `${READINGS}/${submissionId}.json`;

export interface Material {
  rubric: Rubric;
  brief: ApprovedText | null;
  briefApproval: Approval | null;
}

export async function currentMaterial(ws: Workspace, withBrief: boolean): Promise<Material> {
  const rubric = await loadRubric(ws);
  if (!withBrief) return { rubric, brief: null, briefApproval: null };
  if (!(await ws.exists(BRIEF))) {
    throw new ReadingError("no brief has been imported; import and approve it ('brief import'), or run with --no-brief to read without one");
  }
  try {
    const [text, approval] = await approvedBriefText(ws);
    await requireComplete(ws, "the brief", text);
    return { rubric, brief: { text, sha256: approval.approved_text_sha256 }, briefApproval: approval };
  } catch (err) {
    if (err instanceof UnapprovedText) throw new ReadingError(`${err.message}; approve it ('anonymise approve WORKSPACE brief') before reading`);
    throw err;
  }
}

export function priceOf(prices: ProxyHealth["prices"], model: string) {
  if (!Object.hasOwn(prices, model)) {
    throw new ReadingError(`no price is known for model '${model}', so the spend limit cannot be enforced; known models: ${Object.keys(prices).join(", ")}`);
  }
  return prices[model];
}

export interface PlanOptions {
  model?: string;
  capUsd?: number;
  fallback?: boolean;
  withBrief?: boolean;
  /** Send each submission's approved figures with it (ADR 0007); by default, yes. */
  withFigures?: boolean;
  /**
   * For a submission whose figures go beyond what the AI can be sent: send those that fit ("fit": in the order of the text, within the limits), or none
   * ("none"). Without a choice, such a submission is left out, and the plan says how many figures it has and how many fit.
   */
  figureChoices?: Record<string, FigureChoice>;
  replace?: boolean;
  /** Ask the AI again even where an earlier reading of exactly the same request could be reused. */
  rereadUnchanged?: boolean;
  /**
   * Send the run as one batch, at the batch price, with results within a day
   *. A batch has no automatic fallback: a reading the AI declines is
   * reported, and can then be read one at a time, with the fallback.
   */
  batch?: boolean;
}

/** Everything that would be sent, with a worst-case estimate. Sends nothing. */
export async function planReadings(ws: Workspace, proxy: ReadingProxy, submissionIds: string[] | null = null, options: PlanOptions = {}): Promise<Plan> {
  const model = options.model ?? DEFAULT_MODEL;
  const capUsd = options.capUsd ?? DEFAULT_CAP_USD;
  const fallback = options.fallback ?? true;
  const withBrief = options.withBrief ?? true;
  const withFigures = options.withFigures ?? true;
  if (!(capUsd > 0)) throw new ReadingError("the spend limit must be greater than 0");
  const { prices, provider, batch: canBatch } = await proxy.health();
  const batch = options.batch ?? false;
  if (batch && !canBatch) throw new ReadingError("the proxy's provider can't send a batch; read one submission at a time instead");
  const price = priceOf(prices, model);
  const share = batch ? (price.batch ?? 1) : 1; // the batch's share of the standard price
  if (fallback) priceOf(prices, FALLBACK_MODEL);
  const { rubric, brief } = await currentMaterial(ws, withBrief);
  const sample = await listSubmissions(ws);
  const known = new Map(sample.map((s) => [s.submission_id, s]));
  const plan: Plan = { provider, model, capUsd, fallbackModel: fallback ? FALLBACK_MODEL : null, withBrief, withFigures, batch, readings: [], skipped: new Map(), identifiers: new Map(), figureLimits: new Map(), redactions: new Map() };
  for (const id of submissionIds?.length ? submissionIds : sample.map((s) => s.submission_id)) {
    const s = known.get(id);
    if (!s) {
      plan.skipped.set(id, `not in ${submissionsName(ws)}`);
      continue;
    }
    if ((await ws.exists(readingPath(id))) && !options.replace) {
      plan.skipped.set(id, "already read; use replace to read again");
      continue;
    }
    let submission: ApprovedText;
    let figures: ApprovedFigures;
    let baseNotes: string[];
    let fitInfo: FigureLimitInfo | null;
    const choice: FigureChoice = withFigures ? (options.figureChoices?.[id] ?? "all") : "none";
    const build = (f: ApprovedFigures) => buildRequest(rubric, brief, s.pseudonym, submission, model, promptFor(ws), f);
    try {
      const [text, approval] = await approvedText(ws, id);
      await requireComplete(ws, id, text); // left out of the plan if anonymisation is no longer complete
      submission = { text, sha256: approval.approved_text_sha256 };
      ({ figures, info: fitInfo, baseNotes } = await figuresFor(ws, id, choice, build)); // and if an approved figure's image has changed
    } catch (err) {
      if (err instanceof UnapprovedText || err instanceof WorkspaceError) {
        plan.skipped.set(id, err.message);
        if (matchesOn(err).length) plan.redactions.set(id, matchesOn(err));
        continue;
      }
      throw err;
    }
    const request = build(figures);
    const limits = figureLimitProblems(request);
    if (limits.length) {
      if (choice === "all") {
        // Beyond what the AI can be sent: say how many there are and how many fit, and leave the choice (those that fit, or none) to the moderator.
        const { info } = fitFigures(figures, restBytes(figures, build));
        plan.skipped.set(id, `${figureLimitSentence(info)}; choose how to read it`);
        plan.figureLimits.set(id, info);
      } else plan.skipped.set(id, limits.join("; "));
      continue;
    }
    // What looks like an identifier is found here, so the moderator is told exactly what and where; the proxy would refuse it, saying only the kind.
    const found = identifiersInRequest(request);
    if (found.length) {
      plan.skipped.set(id, cantBeSent(found));
      plan.identifiers.set(id, found);
      continue;
    }
    const [tokensIn, tokensOut, standard] = estimate(prices, request);
    const cost = standard * share;
    const fallbackCost = fallback && !batch ? estimate(prices, withModel(request, FALLBACK_MODEL))[2] : 0;
    // An earlier reading of exactly this request (or of its fallback's) is reused, at no cost, unless asked to read again.
    const reuse = options.rereadUnchanged
      ? null
      : ((await reusable(ws, id, request)) ?? (fallback ? await reusable(ws, id, withModel(request, FALLBACK_MODEL)) : null));
    plan.readings.push({ submissionId: id, pseudonym: s.pseudonym, request, tokensIn, tokensOut, cost: reuse ? 0 : cost, fallbackCost: reuse ? 0 : fallbackCost, reuse, figureNotes: baseNotes, figureChoice: choice, figureLeft: fitInfo?.left ?? [] });
  }
  // A batch goes to the proxy whole, as one body (ProxyClient.sendBatch), within its size limit: figures can reach it.
  const batchBytes = batch ? utf8Bytes(JSON.stringify({ workspace: ws.registration.registration_id, requests: plan.readings.filter((r) => !r.reuse).map((r) => r.request) })) : 0;
  if (batchBytes > FIGURE_LIMITS.batchBytes) {
    throw new ReadingError(`with their figures, these readings come to ${(batchBytes / 1024 / 1024).toFixed(1)} MB, more than the ${FIGURE_LIMITS.batchBytes / 1024 / 1024} MB a batch can be; read them one at a time, or a few at a time`);
  }
  return plan;
}

// --- Running -----------------------------------------------------------------------------------------

export interface RunResult {
  read: Map<string, AISuggestion[]>;
  failed: Map<string, string>;
  notRun: Map<string, string>;
  warnings: Map<string, string[]>;
  fallbacks: string[];
  cached: string[]; // readings whose call read the shared prefix from the provider's cache
  reused: string[]; // readings reused from an earlier reading of exactly the same request, with no call
  spentUsd: number;
}

/** The request as it would be sent now, from the current approved material, with what the call record needs. */
export interface Current {
  provider: string;
  request: ReadingRequest;
  text: string;
  approval: Approval;
  briefApproval: Approval | null;
  rubric: Rubric;
  figures: SentFigure[]; // the figures sent with it
}

/**
 * Rebuild the request from the current approved material, pass the gate, and
 * require it to equal what the moderator confirmed. Throws otherwise, before
 * anything is sent.
 */
export async function rebuild(ws: Workspace, planned: PlannedReading, plan: Plan, model: string): Promise<Current> {
  const current = await currentRequest(ws, plan.withBrief, planned.submissionId, planned.pseudonym, model, plan.provider, promptFor(ws), plan.withFigures ? planned.figureChoice : "none");
  if (JSON.stringify(current.request) !== JSON.stringify(withModel(planned.request, model))) {
    throw new UnapprovedText("the submission, brief, or rubric changed after you confirmed the estimate; nothing was sent, so run the reading again");
  }
  return current;
}

/** The request for one submission from the current approved material, through the gate. Throws if it can't be sent. */
export async function currentRequest(
  ws: Workspace,
  withBrief: boolean,
  submissionId: string,
  pseudonym: string,
  model: string,
  provider: string | null,
  promptVersion = promptFor(ws),
  figureChoice: FigureChoice | boolean = "all",
): Promise<Current> {
  const choice: FigureChoice = figureChoice === true ? "all" : figureChoice === false ? "none" : figureChoice;
  const { rubric, brief, briefApproval } = await currentMaterial(ws, withBrief);
  const [text, approval] = await approvedText(ws, submissionId);
  await requireApproved(ws, submissionId, text);
  if (brief) await requireApprovedBrief(ws, brief.text);
  // Instructions written before figures could be sent: the request as it was then (a batch sent with them can still be collected).
  const build = (f: ApprovedFigures | null) => buildRequest(rubric, brief, pseudonym, { text, sha256: approval.approved_text_sha256 }, model, promptVersion, f);
  const figures = TEXT_ONLY_PROMPTS.has(promptVersion) ? null : (await figuresFor(ws, submissionId, choice, build)).figures;
  const request = build(figures);
  return { provider: provider ?? "unknown", request, text, approval, briefApproval, rubric, figures: figures?.sent ?? [] };
}

/** A compact UTC stamp (%Y%m%dT%H%M%S%f) (a Date has milliseconds, so the last three digits are 0). */
export const stampOf = (when: Date) => when.toISOString().replace(/[-:]/g, "").replace(/\.(\d{3})Z$/, "$1000");

/** The ISO form of a UTC time: microseconds only when not zero, and "+00:00". */
export function isoformat(when: Date): string {
  const [base, ms] = when.toISOString().replace("Z", "").split(".");
  return `${base}${ms === "000" ? "" : `.${ms}000`}+00:00`;
}

/** A path under `readings/`, with a suffix if the name is already taken (two writes in one millisecond). */
export async function freePath(ws: Workspace, base: string): Promise<string> {
  let path = `${base}.json`;
  for (let n = 2; await ws.exists(path); n++) path = `${base}-${n}.json`;
  return path;
}

/** The proxy refused a request for the spend limit: nothing more can be sent in this run. */
class SpendLimitReached extends Error {}

/** Called as each reading starts, so a screen can say which one it is on (it changes nothing that is sent or recorded). */
export type ReadingProgress = (progress: { submissionId: string; index: number; total: number }) => void;

export async function runReadings(ws: Workspace, plan: Plan, options: { proxy: ReadingProxy; now?: () => Date; onProgress?: ReadingProgress }): Promise<RunResult> {
  if (plan.batch) throw new ReadingError("this plan is for a batch; send it with sendBatch");
  const now = options.now ?? (() => new Date());
  const result: RunResult = { read: new Map(), failed: new Map(), notRun: new Map(), warnings: new Map(), fallbacks: [], cached: [], reused: [], spentUsd: 0 };
  const log: Record<string, unknown>[] = [];
  const started = now();
  try {
    let runId: string;
    try {
      runId = (await options.proxy.openRun(plan.capUsd, estimatedCost(plan))).id;
    } catch (err) {
      if (err instanceof ProxyRefusal || err instanceof WorkspaceError) throw new ReadingError(err.message);
      throw err;
    }
    for (const [i, planned] of plan.readings.entries()) {
      if (planned.cost > plan.capUsd - result.spentUsd) {
        for (const later of plan.readings.slice(i)) {
          result.notRun.set(later.submissionId, `the $${formatNumber(plan.capUsd)} spend limit would be exceeded ($${result.spentUsd.toFixed(2)} spent)`);
        }
        break;
      }
      options.onProgress?.({ submissionId: planned.submissionId, index: i, total: plan.readings.length });
      try {
        await readOne(ws, planned, plan, options.proxy, runId, result, log, now);
      } catch (err) {
        if (!(err instanceof SpendLimitReached)) throw err;
        // As when the limit is reached here: this submission and the rest are not run.
        for (const later of plan.readings.slice(i)) result.notRun.set(later.submissionId, err.message);
        break;
      }
    }
  } finally {
    await writeLog(ws, started, plan, result, log);
  }
  return result;
}

export function parseResponse(data: unknown): ProxyResponse {
  const response = data as ProxyResponse;
  if (response.outcome === "complete") {
    // The AI's output must be the reading's shape; anything else is unparsed, never trusted.
    const parsed = ReadingOut.safeParse(response.parsed);
    return parsed.success ? { ...response, parsed: parsed.data } : { ...response, outcome: "unparsed", parsed: null };
  }
  return { ...response, parsed: null };
}

/**
 * Reuse an earlier reading of exactly the same request, if the request as it
 * would be sent now still matches it (the gate is checked again, as for any
 * reading). Nothing is sent. The copies say they were produced from the cache
 * and link to the call they came from. Returns false to read it live instead.
 */
export async function reuseReading(ws: Workspace, planned: PlannedReading, plan: Plan, result: RunResult, log: Record<string, unknown>[], now: () => Date): Promise<boolean> {
  const reuse = planned.reuse!;
  const id = planned.submissionId;
  let current: Current;
  try {
    current = await rebuild(ws, planned, plan, reuse.model);
  } catch (err) {
    if (err instanceof UnapprovedText || err instanceof WorkspaceError || err instanceof ReadingError) {
      result.failed.set(id, err.message);
      return true;
    }
    throw err;
  }
  if (requestKey(current.request) !== reuse.key) return false; // something changed since planning: read it live
  const at = now().toISOString();
  const suggestions = reuse.suggestions.map((s) =>
    AISuggestion.parse({
      ...s,
      call: { ...s.call, produced_by: "cache", cached_from_request_id: reuse.from, request_id: null, usage: TokenUsage.parse({}), timestamp: at },
      provenance: { ...s.provenance, source: `reused from model call ${reuse.from}`, timestamp: at },
    }),
  );
  await store(ws, id, suggestions, now());
  log.push({ submission_id: id, model: reuse.model, outcome: "reused", request_id: reuse.from, usage: TokenUsage.parse({}), cost_usd: 0 });
  result.read.set(id, suggestions);
  result.reused.push(id);
  if (reuse.warnings.length) result.warnings.set(id, reuse.warnings); // what the moderator was warned of then, still true
  if (reuse.model !== plan.model) result.fallbacks.push(id); // it was the fallback AI's reading
  return true;
}

async function readOne(ws: Workspace, planned: PlannedReading, plan: Plan, proxy: ReadingProxy, runId: string, result: RunResult, log: Record<string, unknown>[], now: () => Date): Promise<void> {
  const id = planned.submissionId;
  if (planned.reuse && (await reuseReading(ws, planned, plan, result, log, now))) return;
  let model = plan.model;
  let fallbackFrom: string | null = null;
  let current: Current;
  let response: ProxyResponse;
  let call: ModelCall;
  while (true) {
    try {
      current = await rebuild(ws, planned, plan, model);
      response = parseResponse(await proxy.read(runId, current.request));
    } catch (err) {
      if (err instanceof UnapprovedText || err instanceof WorkspaceError || err instanceof ReadingError) {
        result.failed.set(id, err.message);
        return;
      }
      if (err instanceof ProviderError) {
        // The request was forwarded, so the failed call is recorded too.
        if (err.requestSha256) await recordFailedCall(ws, id, inputsOf(current!), model, fallbackFrom, err, log, now());
        if (err.fatal) throw new ReadingError(err.message);
        result.failed.set(id, err.message);
        return;
      }
      if (err instanceof ProxyRefusal) {
        // No key, or no run: nothing more can be sent. The spend limit: nothing
        // more fits in this run. Otherwise the proxy refused this request (e.g.
        // a possible identifier), and nothing was sent.
        if (err.type === "key" || err.type === "run") throw new ReadingError(err.message);
        if (err.type === "spend") throw new SpendLimitReached(err.message);
        result.failed.set(id, err.message);
        return;
      }
      throw err;
    }
    result.spentUsd += response.cost_usd;
    call = callRecord(response, inputsOf(current), model, fallbackFrom, now());
    await recordCall(ws, id, call, response, now());
    log.push({
      submission_id: id,
      model,
      outcome: response.outcome,
      request_id: response.request_id,
      usage: call.usage,
      cost_usd: roundTo(response.cost_usd, 6),
    });
    if (response.outcome === "refused" && plan.fallbackModel && fallbackFrom === null) {
      if (planned.fallbackCost > plan.capUsd - result.spentUsd) {
        result.failed.set(id, `${model} declined, and the fallback would exceed the spend limit`);
        return;
      }
      fallbackFrom = model;
      model = plan.fallbackModel;
      result.fallbacks.push(id);
      continue;
    }
    break;
  }
  if (response.outcome === "refused") {
    result.failed.set(id, `${model} declined to read this submission`);
    return;
  }
  if (response.outcome !== "complete") {
    result.failed.set(id, `the reading was incomplete (${response.outcome}, stop reason: ${response.stop_reason})`);
    return;
  }
  await keepReading(ws, id, response, current, call, result, now);
}

/** A complete reading: its suggestions stored, kept for reuse by exactly the same request, and reported. */
export async function keepReading(ws: Workspace, id: string, response: ProxyResponse, current: Current, call: ModelCall, result: RunResult, now: () => Date): Promise<void> {
  const [suggestions, warnings] = toSuggestions(response.parsed as ReadingOut, current, call, id, now());
  await store(ws, id, suggestions, now());
  // For this submission only. The reading is already stored, so failing to keep a copy for reuse only means it will be read live next time.
  const key = requestKey(current.request);
  await ws
    .writeJson(`${REUSE}/${key}.json`, { key, submission_id: id, model: call.model_requested, from: call.request_id || call.request_sha256, suggestions, warnings }, { private: true })
    .catch(() => {});
  result.read.set(id, suggestions);
  if (call.usage.cache_read_tokens > 0) result.cached.push(id); // from the call itself, whatever it suggested
  if (warnings.length) result.warnings.set(id, warnings);
}

/**
 * A call the proxy forwarded but the provider failed (a server error, a
 * rejected key): a call record with the error and no response, and a line in
 * the run log, so every forwarded request stays traceable. There is no raw
 * response to keep.
 */
/** What a call record says of the request: its provider, its instructions, and the rubric and approvals it was built from. */
export interface CallInputs {
  provider: string;
  prompt_version: string;
  /** Null for a call that has no rubric (a quiz's). */
  rubric_version: string | null;
  approval_id: string | null;
  approved_text_sha256: string | null;
  brief_approval_id: string | null;
  brief_sha256: string | null;
  /** The figures sent with it (ADR 0007): placeholder and hash. */
  figures?: { placeholder: string; sha256: string }[];
  /** The figures of the submission that were not sent with it, by placeholder. */
  figures_not_sent?: string[];
}

export const inputsOf = (current: Current): CallInputs => ({
  provider: current.provider,
  prompt_version: current.request.prompt.version,
  rubric_version: current.rubric.version,
  approval_id: current.approval.id,
  approved_text_sha256: current.approval.approved_text_sha256,
  brief_approval_id: current.briefApproval?.id ?? null,
  brief_sha256: current.briefApproval?.approved_text_sha256 ?? null,
  figures: current.figures.map((f) => ({ placeholder: f.placeholder, sha256: f.approved_sha256 })),
  figures_not_sent: current.request.blocks.find((b) => b.kind === "submission")?.figures_not_sent ?? [],
});

export async function recordFailedCall(
  ws: Workspace,
  id: string,
  inputs: CallInputs,
  model: string,
  fallbackFrom: string | null,
  err: ProviderError,
  log: Record<string, unknown>[],
  when: Date,
  producedBy: "live" | "batch" = "live",
): Promise<void> {
  const call = ModelCall.parse({
    ...inputs,
    model_requested: model,
    model_reported: null,
    request_id: null,
    fallback_from: fallbackFrom,
    request_sha256: err.requestSha256,
    response_sha256: null,
    stop_reason: null,
    usage: TokenUsage.parse({}),
    produced_by: producedBy,
    timestamp: when.toISOString(),
    error: err.message,
  });
  const record = await freePath(ws, `${READINGS}/calls/${id}--${stampOf(when)}--${model}`);
  await ws.writeJson(record, { outcome: "provider_error", call }, { private: true });
  log.push({ submission_id: id, model, outcome: "provider_error", request_id: null, usage: call.usage, cost_usd: 0 });
}

export function callRecord(response: ProxyResponse, inputs: CallInputs, model: string, fallbackFrom: string | null, when: Date, producedBy: "live" | "batch" = "live"): ModelCall {
  return ModelCall.parse({
    ...inputs,
    provider: response.provider,
    model_requested: model,
    model_reported: response.model_reported,
    request_id: response.request_id,
    fallback_from: fallbackFrom,
    request_sha256: response.request_sha256, // the proxy's hash of exactly what it sent
    response_sha256: sha256Text(response.raw_json),
    stop_reason: response.stop_reason,
    usage: TokenUsage.parse(response.usage),
    produced_by: producedBy,
    timestamp: when.toISOString(),
    error: response.outcome === "complete" ? null : response.outcome,
  });
}

/** Every call, whatever its outcome, leaves its record and raw response. */
export async function recordCall(ws: Workspace, id: string, call: ModelCall, response: ProxyResponse, when: Date): Promise<void> {
  const stamp = `${stampOf(when)}--${call.model_requested}`;
  const record = await freePath(ws, `${READINGS}/calls/${id}--${stamp}`);
  await ws.writeJson(record, { outcome: response.outcome, call }, { private: true });
  const raw = record.replace(`${READINGS}/calls/`, `${READINGS}/raw/`);
  await ws.writeJson(raw, JSON.parse(response.raw_json), { private: true });
}

function toSuggestions(out: ReadingOut, current: Current, call: ModelCall, submissionId: string, when: Date): [AISuggestion[], string[]] {
  const rubric = current.rubric;
  const warnings: string[] = [];
  const byId = new Map(out.criteria.map((r) => [r.criterion_id, r]));
  const unknown = [...byId.keys()].filter((cid) => !rubric.criteria.some((c) => c.id === cid));
  if (unknown.length) warnings.push(`ignored readings for unknown criteria: ${unknown.join(", ")}`);
  const suggestions: AISuggestion[] = [];
  // One token for this call's reading: its suggestions' ids are its own, even if another call returns the same response.
  const reading = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, "0")).join("");
  rubric.criteria.forEach((criterion, index) => {
    const r = byId.get(criterion.id);
    if (!r) {
      warnings.push(`no reading returned for criterion '${criterion.id}'`);
      return;
    }
    let level = r.suggested_level_id;
    if (level !== null && !criterion.levels.some((l) => l.id === level)) {
      warnings.push(`criterion '${criterion.id}': suggested level '${level}' is not a level of this criterion, so no level is suggested`);
      level = null;
    }
    const evidence: EvidenceQuote[] = [];
    for (const quote of r.evidence) {
      if (!quote.trim()) continue;
      // Offsets count code points, as everywhere in the records.
      const at = current.text.indexOf(quote);
      const start = at >= 0 ? codePoints(current.text.slice(0, at)) : null;
      evidence.push(EvidenceQuote.parse({ text: quote, verified: at >= 0, start, end: start === null ? null : start + codePoints(quote) }));
    }
    const unverified = evidence.filter((e) => !e.verified).length;
    if (unverified) warnings.push(`criterion '${criterion.id}': ${unverified} quote(s) not found verbatim in the submission (kept, flagged as unverified)`);
    const inputs = new Set([call.approved_text_sha256, call.request_sha256, ...(call.brief_sha256 ? [call.brief_sha256] : [])]);
    suggestions.push(
      AISuggestion.parse({
        // Unique to this reading, so a later reading never reuses a suggestion's id.
        id: `ai-${submissionId}-${String(index + 1).padStart(2, "0")}-${reading}`,
        submission_id: submissionId,
        criterion_id: criterion.id,
        suggested_level_id: level,
        rationale: r.rationale,
        evidence,
        draft_comment: r.draft_comment || null,
        missing_evidence: r.missing_evidence || level === null,
        call,
        provenance: {
          source: `model call ${call.request_id || call.request_sha256.slice(0, 16)}`,
          transformation: "generated",
          actor: { kind: "model", label: call.model_reported || call.model_requested },
          timestamp: when.toISOString(),
          input_hashes: [...inputs].sort(),
        },
      }),
    );
  });
  return [suggestions, warnings];
}

async function store(ws: Workspace, id: string, suggestions: AISuggestion[], when: Date): Promise<void> {
  const path = readingPath(id);
  if (await ws.exists(path)) await ws.writeJson(await freePath(ws, `${READINGS}/history/${id}--${stampOf(when)}`), await ws.readJson(path), { private: true });
  await ws.writeJson(path, suggestions, { private: true });
}

export async function writeLog(ws: Workspace, started: Date, plan: Plan, result: RunResult, log: Record<string, unknown>[]): Promise<void> {
  await ws.writeJson(
    await freePath(ws, `${READINGS}/runs/${stampOf(started)}`),
    {
      started: isoformat(started),
      provider: plan.provider,
      model: plan.model,
      fallback_model: plan.fallbackModel,
      with_brief: plan.withBrief,
      cap_usd: plan.capUsd,
      estimated_usd: roundTo(estimatedCost(plan), 6),
      spent_usd: roundTo(result.spentUsd, 6),
      calls: log,
      read: [...result.read.keys()].sort(),
      failed: Object.fromEntries(result.failed),
      not_run: Object.fromEntries(result.notRun),
      fallbacks: result.fallbacks,
    },
    { private: true },
  );
}

export async function loadReadings(ws: Workspace, submissionId: string): Promise<AISuggestion[]> {
  const path = readingPath(submissionId);
  if (!(await ws.exists(path))) throw new WorkspaceError(`no AI reading for ${submissionId}`);
  const parsed = z.array(AISuggestion).safeParse(await ws.readJson(path)); // the workspace reports a file that isn't JSON
  if (!parsed.success) throw new WorkspaceError(`${path} is not a valid AI reading; run the reading again`);
  return parsed.data;
}
