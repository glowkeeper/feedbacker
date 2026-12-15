/**
 * Feedbacker's structured representation.
 *
 * These zod schemas are the single source of truth for Feedbacker's data
 * contract (ADR 0004). `contract/feedbacker.schema.json` is generated from
 * them, and `contract/conformance.json` holds the cases the models are checked
 * against (`npm run conformance`). Field names, defaults, rules and error messages are as
 * they have always been.
 *
 * Three kinds of judgement are kept deliberately separate and cannot be
 * confused:
 *
 * - `OriginalAssessment`: what the original marker awarded;
 * - `AISuggestion`: a model's second reading, which is never a decision;
 * - `ModeratorJudgement`: the moderator's own judgement, first and revised.
 *
 * Each carries a distinct `kind` discriminator, forbids unknown fields, and
 * records provenance.
 */

import * as z from "zod";
import { entryMarkProblem } from "./marks.ts";
import { codePointLength, instant, isWellFormed, normaliseTimestamp, sha256Text } from "./text.ts";

export const SCHEMA_VERSION = "0.1.0";

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const Identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const Pseudonym = z.string().regex(/^\[[A-Z]+_[A-Z0-9]+\]$/);
const NonEmptyText = z.string().min(1);
const NonNegativeInt = z.int().min(0);
/**
 * A timezone-aware ISO 8601 timestamp; naive timestamps are rejected. It is
 * normalised to one form, so every record writes timestamps the same way.
 */
export const Timestamp = z.iso.datetime({ offset: true }).overwrite(normaliseTimestamp);

/** A field that may be omitted or null, and is written as null. */
const optional = <T extends z.ZodType>(schema: T) => schema.nullable().default(null);

// --- Provenance ------------------------------------------------------------

export const ActorKind = z.enum(["moderator", "original_marker", "educator", "model", "system"]); // educator: marking their own cohort
export type ActorKind = z.output<typeof ActorKind>;

/** Who or what performed a step. Labels are roles, never real names. */
export const Actor = z.strictObject({
  kind: ActorKind,
  label: NonEmptyText.describe("Role label or model identifier, e.g. 'moderator' or a model ID."),
});
export type Actor = z.output<typeof Actor>;

export const Transformation = z.enum([
  "imported",
  "extracted",
  "anonymised",
  "approved",
  "entered",
  "generated",
  "recorded",
  "revised",
  "exported",
]);
export type Transformation = z.output<typeof Transformation>;

/** How a record came to exist. */
export const Provenance = z.strictObject({
  source: NonEmptyText.describe(
    "What the record was derived from, e.g. 'file:sha256:<hash>' or 'manual entry'.",
  ),
  transformation: Transformation,
  actor: Actor,
  timestamp: Timestamp,
  input_hashes: z.array(Sha256).default([]).describe("Hashes of the inputs this record depends on."),
});
export type Provenance = z.output<typeof Provenance>;

// --- Helpers ---------------------------------------------------------------

function collectUnique(values: string[], what: string, errors: string[]): void {
  const seen = new Set<string>();
  for (const v of values) {
    if (seen.has(v)) errors.push(`duplicate ${what} '${v}'`);
    seen.add(v);
  }
}

/** Report a rule failure on the record as a whole. */
function fail(ctx: z.core.$RefinementCtx, message: string): void {
  ctx.addIssue({ code: "custom", message });
}

// --- Rubric ----------------------------------------------------------------

/**
 * One rubric level. Use `points` for a single value (e.g. Turnitin rubrics)
 * or `min_mark`/`max_mark` for a band. `label` is kept exactly as written.
 */
export const Level = z
  .strictObject({
    id: Identifier,
    label: NonEmptyText,
    descriptor: NonEmptyText,
    points: optional(z.number().min(0)),
    min_mark: optional(z.number().min(0)),
    max_mark: optional(z.number().min(0)),
  })
  .superRefine((level, ctx) => {
    if (level.min_mark !== null && level.max_mark !== null && level.min_mark > level.max_mark) {
      fail(ctx, `level '${level.id}': min_mark ${shown(level.min_mark)} exceeds max_mark ${shown(level.max_mark)}`);
    }
  });
export type Level = z.output<typeof Level>;

export const Criterion = z
  .strictObject({
    id: Identifier,
    title: NonEmptyText,
    description: z.string().default(""),
    weight: optional(z.number().positive()).describe("Percentage weight."),
    max_points: optional(z.number().positive()),
    levels: z.array(Level).min(1),
  })
  .superRefine((criterion, ctx) => {
    const errors: string[] = [];
    collectUnique(criterion.levels.map((l) => l.id), `criterion '${criterion.id}' level`, errors);
    if (errors.length) fail(ctx, errors.join("; "));
  });
export type Criterion = z.output<typeof Criterion>;

export const levelIds = (criterion: Criterion): Set<string> => new Set(criterion.levels.map((l) => l.id));

export const Rubric = z
  .strictObject({
    kind: z.literal("rubric").default("rubric"),
    id: Identifier,
    version: NonEmptyText,
    title: NonEmptyText,
    criteria: z.array(Criterion).min(1),
    provenance: Provenance,
  })
  .superRefine((rubric, ctx) => {
    const errors: string[] = [];
    collectUnique(rubric.criteria.map((c) => c.id), "rubric criterion", errors);
    if (errors.length) fail(ctx, errors.join("; "));
  });
export type Rubric = z.output<typeof Rubric>;

export const criterionOf = (rubric: Rubric, criterionId: string): Criterion | undefined =>
  rubric.criteria.find((c) => c.id === criterionId);

// --- Submission ------------------------------------------------------------

export const SourceFormat = z.enum(["docx", "pdf"]);
export type SourceFormat = z.output<typeof SourceFormat>;

/**
 * Which file a submission's text comes from: `marked_view` (the marked version
 * with feedback, e.g. a Turnitin current view) or `original` (the student's
 * original file, optional and often cleaner to extract).
 */
export const SourceKind = z.enum(["marked_view", "original"]);
export type SourceKind = z.output<typeof SourceKind>;

export const BlockKind = z.enum(["heading", "paragraph", "table_row", "figure"]);
export type BlockKind = z.output<typeof BlockKind>;

/** A structural unit of extracted text; offsets index into `Extract.text` in code points. */
export const Block = z
  .strictObject({
    kind: BlockKind,
    start: NonNegativeInt,
    end: NonNegativeInt,
    level: optional(z.int().min(0)).describe("Heading level, if a heading."),
    page: optional(z.int().min(1)).describe("Page number, for PDFs."),
  })
  .superRefine((block, ctx) => {
    if (block.end < block.start) fail(ctx, `block end ${block.end} is before start ${block.start}`);
  });
export type Block = z.output<typeof Block>;

/** Where a figure was in the extracted text: `[FIGURE_1]`, `[FIGURE_2]`…, numbered in document order. */
export const FIGURE_PLACEHOLDER = /^\[FIGURE_[1-9][0-9]*\]$/;

/**
 * A figure (an embedded image) of a source file, marked in the extracted text by its placeholder, a block of its own.
 * Its bytes are kept in the workspace's private area; a figure whose bytes weren't extracted has no media type, hash or size.
 */
export const Figure = z
  .strictObject({
    placeholder: z.string().regex(FIGURE_PLACEHOLDER),
    page: optional(z.int().min(1)).describe("Page number, for PDFs."),
    alt_text: z.boolean().default(false).describe("Whether its author's alternative text follows it in the text, as the paragraph after its placeholder (\"Alt text: …\")."),
    width_pt: z.number().min(0).describe("Its width on the page, in points, to one decimal place."),
    height_pt: z.number().min(0).describe("Its height on the page, in points, to one decimal place."),
    media_type: optional(z.string().regex(/^image\/[a-z0-9.+-]+$/)).describe("The image's media type: a docx image's own, PNG for a PDF's; null if its bytes weren't extracted."),
    sha256: optional(Sha256).describe("Of its bytes; null if they weren't extracted."),
    bytes: optional(NonNegativeInt).describe("Its size; null if its bytes weren't extracted."),
  })
  .superRefine((f, ctx) => {
    if ([f.media_type, f.sha256, f.bytes].some((v) => v === null) !== [f.media_type, f.sha256, f.bytes].every((v) => v === null)) fail(ctx, "a figure's media type, hash and size are all given, or none is");
  });
export type Figure = z.output<typeof Figure>;

/** Text extracted locally from a source file. Never sent to a model. */
export const Extract = z
  .strictObject({
    text: z.string(),
    source_sha256: Sha256,
    blocks: z.array(Block).default([]),
    warnings: z.array(z.string()).default([]),
    figures: z.array(Figure).default([]).describe("Each figure, in document order, as its block marks it in the text."),
    provenance: Provenance,
  })
  .superRefine((extract, ctx) => {
    const length = codePointLength(extract.text);
    for (const b of extract.blocks) {
      if (b.end > length) fail(ctx, `block ${b.start}-${b.end} extends beyond the extracted text`);
    }
    const marked = extract.blocks.filter((b) => b.kind === "figure");
    if (marked.length !== extract.figures.length) fail(ctx, `${marked.length} figure block(s) for ${extract.figures.length} figure(s)`);
    const points = marked.length ? Array.from(extract.text) : [];
    extract.figures.forEach((f, i) => {
      if (f.placeholder !== `[FIGURE_${i + 1}]`) fail(ctx, `figure ${i + 1} is marked ${f.placeholder}`);
      const b = marked[i];
      if (b && (points.slice(b.start, b.end).join("") !== f.placeholder || b.page !== f.page)) fail(ctx, `figure ${i + 1}'s block isn't its placeholder, on its page`);
    });
  });
export type Extract = z.output<typeof Extract>;

export const Redaction = z
  .strictObject({
    start: NonNegativeInt,
    end: NonNegativeInt,
    replacement: Pseudonym,
    reason: NonEmptyText,
  })
  .superRefine((r, ctx) => {
    if (r.end <= r.start) fail(ctx, `redaction end ${r.end} must be after start ${r.start}`);
  });
export type Redaction = z.output<typeof Redaction>;

/** Redacted text. Offsets in `redactions` refer to the extract text. */
export const AnonymisedText = z
  .strictObject({
    text: z.string(),
    text_sha256: Sha256,
    redactions: z.array(Redaction).default([]),
    provenance: Provenance,
  })
  .superRefine((anonymised, ctx) => {
    // Text that can't be encoded as UTF-8 can't be hashed.
    if (!isWellFormed(anonymised.text)) return fail(ctx, "anonymised text contains a lone surrogate and cannot be encoded as UTF-8");
    // The approval gate relies on this hash, so it must describe the text.
    if (sha256Text(anonymised.text) !== anonymised.text_sha256) {
      fail(ctx, "anonymised text does not match text_sha256");
    }
  });
export type AnonymisedText = z.output<typeof AnonymisedText>;

/** The explicit approval of anonymised text for the AI, by whoever works the workspace: its moderator, or the educator marking. */
/** A figure an approval covers: its placeholder, and the hash of its image (null if its bytes weren't extracted). */
export const ApprovedFigure = z.strictObject({
  placeholder: z.string().regex(FIGURE_PLACEHOLDER),
  sha256: optional(Sha256),
});
export type ApprovedFigure = z.output<typeof ApprovedFigure>;

/**
 * A record written before the confirmation was said as "read" has it under its old name; the old name is still accepted when a record is loaded,
 * and the record is written under the new one the next time it is saved.
 */
const renamedFrom = (old: string, now: string) => (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value) && old in value && !(now in value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k === old ? now : k, v])) : value;

/** How a text came to be approved as one of a set, reviewed by exception: what the set was, and what became of this text in it. */
export const ReviewedSet = z.preprocess(
  renamedFrom("skimmed_unflagged", "read_unflagged"),
  z
  .strictObject({
    size: z.int().min(1).describe("How many texts were in the set approved in the one action."),
    flagged: z.int().min(0).describe("How many of them the app had flagged as likely to hold something to redact."),
    flagged_this: z.boolean().describe("Whether this text was one of the flagged."),
    opened_this: z.boolean().describe("Whether the educator had opened this text's review, as it then was, before approving."),
    read_unflagged: z.boolean().describe("Whether the educator confirmed they had read the texts that were not flagged."),
  })
  .superRefine((set, ctx) => {
    if (set.flagged > set.size) fail(ctx, "a set can't have more flagged texts than texts");
    if (set.flagged_this && set.flagged < 1) fail(ctx, "a flagged text is one of the flagged");
    if (set.flagged_this && !set.opened_this) fail(ctx, "a flagged text is approved in a set only once it has been opened");
  }),
);
export type ReviewedSet = z.output<typeof ReviewedSet>;

export const Approval = z
  .strictObject({
    id: Identifier,
    approved_text_sha256: Sha256,
    figures: z.array(ApprovedFigure).default([]).describe("The figures approved with the text: every one not excluded, in order, with its hash."),
    approved_by: Actor,
    approved_at: Timestamp,
    made_in_set: optional(ReviewedSet).describe("Set when the text was approved with others in one action, after review by exception; null when it was approved on its own."),
  })
  .superRefine((approval, ctx) => {
    if (approval.approved_by.kind !== "moderator" && approval.approved_by.kind !== "educator") {
      fail(ctx, "approval must be given by the moderator or the educator");
    }
  });
export type Approval = z.output<typeof Approval>;

/**
 * One sampled submission, identified only by a pseudonym. The original file
 * name is deliberately absent: it may identify the student.
 */
/** A figure the educator chose not to send, with their reason if they gave one. It stays in the workspace, and its placeholder in the text. */
export const ExcludedFigure = z.strictObject({
  placeholder: z.string().regex(FIGURE_PLACEHOLDER),
  reason: optional(NonEmptyText),
});
export type ExcludedFigure = z.output<typeof ExcludedFigure>;

/** The figures an approval of this extract must cover: every one not excluded, with its hash, in order. */
export const includedFigures = (extract: Extract | null, excluded: ExcludedFigure[]): ApprovedFigure[] => {
  const out = new Set(excluded.map((e) => e.placeholder));
  return (extract?.figures ?? []).filter((f) => !out.has(f.placeholder)).map((f) => ({ placeholder: f.placeholder, sha256: f.sha256 }));
};

const submissionFields = z.strictObject({
  kind: z.literal("submission").default("submission"),
  id: Identifier,
  pseudonym: Pseudonym,
  source_kind: SourceKind,
  source_format: SourceFormat,
  source_sha256: Sha256,
  extract: optional(Extract),
  anonymised: optional(AnonymisedText),
  excluded_figures: z.array(ExcludedFigure).default([]).describe("Figures the educator chose not to send; every other figure is included."),
  approval: optional(Approval),
  provenance: Provenance.describe(
    "How the submission entered the workspace (e.g. imported from a bulk download).",
  ),
});

export const Submission = submissionFields.superRefine((sub, ctx) => {
  const where = `submission '${sub.id}'`;
  if (sub.extract && sub.extract.source_sha256 !== sub.source_sha256) {
    return fail(ctx, `${where}: extract source hash does not match the submission`);
  }
  if (sub.anonymised && !sub.extract) return fail(ctx, `${where}: anonymised text requires an extract`);
  const figures = new Set((sub.extract?.figures ?? []).map((f) => f.placeholder));
  const excluded = sub.excluded_figures.map((e) => e.placeholder);
  if (excluded.some((p) => !figures.has(p)) || new Set(excluded).size !== excluded.length) fail(ctx, `${where}: an excluded figure isn't one of its figures, or is excluded twice`);
  if (sub.approval) {
    if (!sub.anonymised) return fail(ctx, `${where}: approval requires anonymised text`);
    if (sub.approval.approved_text_sha256 !== sub.anonymised.text_sha256) {
      fail(ctx, `${where}: approval does not match the anonymised text hash`);
    }
    if (sub.extract && JSON.stringify(sub.approval.figures) !== JSON.stringify(includedFigures(sub.extract, sub.excluded_figures))) {
      fail(ctx, `${where}: approval does not cover exactly the figures included now`);
    }
  }
});
export type Submission = z.output<typeof Submission>;

/**
 * A submission as a moderation record carries it: without its extract. The
 * extract is the original text, which may name the student; a record is
 * pseudonymous, so it carries only the approved anonymised text, its
 * redactions and its approval, which stand without the extract (maintainer
 * decision, 2026-09-27).
 */
export const RecordSubmission = submissionFields
  .extend({
    // Null in the schema too, so a schema-only consumer can't accept a record carrying the original text.
    extract: z.null({ error: "a moderation record carries no extract (the original text)" }).default(null),
    listed_band: optional(z.string()).describe("The grade band the request listed it under, as written."),
  })
  .superRefine((sub, ctx) => {
    const where = `submission '${sub.id}'`;
    if (sub.approval) {
      if (!sub.anonymised) return fail(ctx, `${where}: approval requires anonymised text`);
      if (sub.approval.approved_text_sha256 !== sub.anonymised.text_sha256) {
        fail(ctx, `${where}: approval does not match the anonymised text hash`);
      }
    }
  });
export type RecordSubmission = z.output<typeof RecordSubmission>;

// --- Assessment brief ------------------------------------------------------

/**
 * The assessment brief. Confidential assessment material, not student data.
 * It follows the submission pipeline: extracted locally, redacted (staff
 * names and contact details), and explicitly approved by the moderator before
 * it may be given to a model (maintainer decision, 2026-09-25).
 */
/** A stretch of the brief's extracted text, in code points: `start` up to, not including, `end`. */
export const BriefRange = z.strictObject({ start: NonNegativeInt, end: NonNegativeInt });
export type BriefRange = z.output<typeof BriefRange>;

export const Brief = z
  .strictObject({
    kind: z.literal("brief").default("brief"),
    source_format: SourceFormat,
    source_sha256: Sha256,
    extract: Extract,
    selection: optional(z.array(BriefRange).min(1)).describe(
      "The parts of the extracted text this assessment uses, when the brief covers several: only these are anonymised, approved and sent. Null: the whole brief.",
    ),
    anonymised: optional(AnonymisedText),
    approval: optional(Approval),
    provenance: Provenance,
  })
  .superRefine((brief, ctx) => {
    if (brief.extract.source_sha256 !== brief.source_sha256) {
      return fail(ctx, "brief: extract source hash does not match the brief");
    }
    if (brief.selection) {
      const length = codePointLength(brief.extract.text);
      let previous = 0;
      for (const r of brief.selection) {
        if (r.end <= r.start) return fail(ctx, `brief: selected range ${r.start}-${r.end} is empty`);
        if (r.end > length) return fail(ctx, `brief: selected range ${r.start}-${r.end} extends beyond the extracted text`);
        if (r.start < previous) return fail(ctx, "brief: selected ranges must be in order and not overlap");
        previous = r.end;
      }
    }
    if (brief.approval) {
      if (!brief.anonymised) return fail(ctx, "brief: approval requires anonymised text");
      if (brief.approval.approved_text_sha256 !== brief.anonymised.text_sha256) {
        fail(ctx, "brief: approval does not match the anonymised text hash");
      }
    }
  });
export type Brief = z.output<typeof Brief>;

// --- The rubric a marked view carries ----------------------------------------------------------------------------------

/** A level as the marked view prints it: its label (with its points in brackets) and its points. */
export const EmbeddedLevel = z.strictObject({ label: NonEmptyText, points: z.number().min(0) });
export type EmbeddedLevel = z.output<typeof EmbeddedLevel>;

/** A criterion as the marked view prints it. */
export const EmbeddedCriterion = z.strictObject({
  name: NonEmptyText,
  weight: z.number().min(0),
  max_points: z.number().min(0),
  levels: z.array(EmbeddedLevel),
});
export type EmbeddedCriterion = z.output<typeof EmbeddedCriterion>;

/**
 * The rubric the marking platform printed on its marked views, kept exactly as shown, to compare the source rubric with. It is never the source
 * rubric, and holds no student's mark (the total printed beside a rubric's name is the student's, and is not kept).
 */
export const EmbeddedRubric = z.strictObject({
  kind: z.literal("embedded_rubric").default("embedded_rubric"),
  max: optional(z.number().min(0)).describe("The rubric's maximum as printed."),
  criteria: z.array(EmbeddedCriterion).min(1),
  views: z.int().min(1).describe("How many of the imported marked views carried this rubric."),
  differing: z.int().min(0).default(0).describe("How many marked views carried a rubric that differed from this one (the first's), which is kept."),
  provenance: Provenance,
});
export type EmbeddedRubric = z.output<typeof EmbeddedRubric>;

// --- Original marker -------------------------------------------------------

/**
 * The marker's mark for one criterion. `raw_label` and `raw_score` keep the
 * marker's wording exactly as found (e.g. "2:2 (68)", "68 / 100"). `level_id`
 * is null when it could not be mapped to a rubric level; that is a valid
 * state, never guessed.
 */
export const OriginalCriterionMark = z.strictObject({
  criterion_id: Identifier,
  level_id: optional(Identifier),
  mark: optional(z.number().min(0)),
  raw_criterion: optional(z.string()).describe("The criterion's name in the marker's system, as written."),
  raw_label: optional(z.string()),
  raw_score: optional(z.string()),
  comment: optional(z.string()),
});
export type OriginalCriterionMark = z.output<typeof OriginalCriterionMark>;

/**
 * An inline comment the marker attached to a passage of the work. Positions
 * are approximate: `page` is the page of the marked report, and `position` is
 * the marker's height on that page (0 = top, 1 = bottom). `anchor_text` is
 * only ever an approximate match, never presented as exact.
 */
export const Annotation = z.strictObject({
  text: NonEmptyText,
  number: optional(z.int().min(1)).describe("The marker's comment number."),
  criterion_label: optional(z.string()).describe("The criterion tag on the comment, as written."),
  anchor_text: optional(z.string()).describe("An approximate passage the comment refers to, if known."),
  page: optional(z.int().min(1)),
  position: optional(z.number().min(0).max(1)),
});
export type Annotation = z.output<typeof Annotation>;

export const ImportRoute = z.enum([
  "turnitin_bulk_zip",
  "turnitin_current_view",
  "canvas_rubric",
  "spreadsheet",
  "request_document",
  "manual",
]);
export type ImportRoute = z.output<typeof ImportRoute>;

/** What an original marker awarded. Never sent to a model. */
export const OriginalAssessment = z
  .strictObject({
    kind: z.literal("original_assessment").default("original_assessment"),
    submission_id: Identifier,
    marker_label: NonEmptyText.default("marker").describe(
      "Role label, e.g. 'first marker' or 'agreed'; never a name.",
    ),
    import_route: ImportRoute,
    criterion_marks: z.array(OriginalCriterionMark).default([]),
    overall_mark: optional(z.number().min(0)),
    raw_overall: optional(z.string()),
    raw_rubric_total: optional(z.string()).describe(
      "The marker's rubric total exactly as written, if separate.",
    ),
    overall_comment: optional(z.string()),
    annotations: z.array(Annotation).default([]),
    import_notes: z
      .array(z.string())
      .default([])
      .describe(
        "Things found on import for the moderator to judge, e.g. a selected level that disagrees " +
          "with the awarded score, or a criterion that could not be mapped.",
      ),
    unmapped_criteria: z
      .array(z.string())
      .default([])
      .describe("The marker's criterion names this import could not map to the source rubric, exactly as written."),
    confirmed_by: optional(Actor),
    confirmed_at: optional(Timestamp),
    provenance: Provenance,
  })
  .superRefine((a, ctx) => {
    if ((a.confirmed_by === null) !== (a.confirmed_at === null)) {
      return fail(ctx, "confirmation needs both confirmed_by and confirmed_at");
    }
    if (a.confirmed_by && a.confirmed_by.kind !== "moderator") {
      return fail(ctx, "original assessment must be confirmed by the moderator");
    }
    const errors: string[] = [];
    collectUnique(
      a.criterion_marks.map((m) => m.criterion_id),
      `original assessment '${a.submission_id}' criterion`,
      errors,
    );
    if (errors.length) return fail(ctx, errors.join("; "));
    if (a.provenance.actor.kind !== "original_marker" && a.provenance.actor.kind !== "moderator") {
      fail(ctx, "original assessment must be recorded from the original marker or entered by the moderator");
    }
  });
export type OriginalAssessment = z.output<typeof OriginalAssessment>;

// --- Quiz ------------------------------------------------------------------

export const QuestionType = z.enum([
  "multiple_choice",
  "multiple_answer",
  "true_false",
  "fill_blanks",
  "short_answer",
  "essay",
  "other",
]);
export type QuestionType = z.output<typeof QuestionType>;

/** A version of a quiz some students sat, e.g. a teaching group's. */
export const QuizGroup = z.strictObject({ id: Identifier, label: NonEmptyText });
export type QuizGroup = z.output<typeof QuizGroup>;

/**
 * One question of a quiz. `family_id` ties the versions of a question that
 * different groups saw; `group_id` says which group saw this version (null:
 * all). `type` is `other` when the question's own type is not one Feedbacker
 * knows, and `raw_type` keeps it as written. `key` and `scheme` are held as
 * written and are sensitive assessment material.
 */
/** A picture in a question, kept in the workspace as `quiz-figures/<sha256>.png`. */
export const QuizFigure = z.strictObject({ sha256: Sha256, width: z.int().positive(), height: z.int().positive() });
export type QuizFigure = z.output<typeof QuizFigure>;

export const QuizQuestion = z.strictObject({
  id: Identifier,
  number: z.int().min(1).describe("Its position in the quiz."),
  family_id: optional(Identifier),
  group_id: optional(Identifier),
  type: QuestionType,
  raw_type: optional(z.string()),
  text: NonEmptyText,
  max_mark: z.number().positive(),
  key: optional(z.string()).describe("The correct answer, as the source gives it."),
  scheme: optional(z.string()).describe("How partial credit is given, as written."),
  figures: z.array(QuizFigure).default([]).describe("The pictures the question shows, in order, as the source printed them; the wording may refer to them."),
});
export type QuizQuestion = z.output<typeof QuizQuestion>;

/** An online quiz: its questions, and the groups that sat different versions. */
export const Quiz = z
  .strictObject({
    kind: z.literal("quiz").default("quiz"),
    id: Identifier,
    version: NonEmptyText,
    title: NonEmptyText,
    groups: z.array(QuizGroup).default([]),
    questions: z.array(QuizQuestion).min(1),
    provenance: Provenance,
  })
  .superRefine((quiz, ctx) => {
    const errors: string[] = [];
    collectUnique(quiz.groups.map((g) => g.id), "quiz group", errors);
    collectUnique(quiz.questions.map((q) => q.id), "quiz question", errors);
    const groups = new Set(quiz.groups.map((g) => g.id));
    for (const q of quiz.questions) {
      if (q.group_id !== null && !groups.has(q.group_id)) {
        errors.push(`quiz question '${q.id}' names group '${q.group_id}', which the quiz does not have`);
      }
    }
    collectUnique(quiz.questions.map((q) => `${q.group_id ?? ""}/${q.number}`), "quiz question number (per group)", errors);
    if (errors.length) fail(ctx, errors.join("; "));
  });
export type Quiz = z.output<typeof Quiz>;

/** One step in a response's history, as Moodle records it. `time` is as written: it carries no timezone. */
export const ResponseStep = z.strictObject({
  step: z.int().min(1),
  time: optional(z.string()),
  action: NonEmptyText.describe("As written, including any comment and the name of whoever graded."),
  state: optional(z.string()),
  mark: optional(z.number().min(0)),
  raw_mark: optional(z.string()).describe("The mark exactly as written, e.g. '2.5 out of 5.0'."),
});
export type ResponseStep = z.output<typeof ResponseStep>;

/**
 * A student's response to one question, and what the marker awarded. `mark`
 * is null when none was recorded; `raw_mark`, `state` and `response` keep the
 * source's wording exactly.
 */
export const QuestionResponse = z.strictObject({
  question_id: Identifier,
  position: optional(z.int().min(1)).describe("Where the question came in this student's attempt, when questions are shuffled."),
  page: optional(z.int().min(1)).describe("The page of the source review the question starts on."),
  response: optional(z.string()),
  state: optional(z.string()).describe("e.g. 'Partially correct', as written."),
  mark: optional(z.number().min(0)),
  raw_mark: optional(z.string()),
  comment: optional(z.string()).describe("The marker's comment, as written."),
  history: z.array(ResponseStep).default([]),
});
export type QuestionResponse = z.output<typeof QuestionResponse>;

/**
 * One student's attempt at a quiz, with the marks the original marker gave.
 * `reported_grade` is the grade the source reports, kept apart from the
 * question marks so that a difference can be shown, never silently settled.
 * Never sent to a model.
 */
export const QuizAttempt = z
  .strictObject({
    kind: z.literal("quiz_attempt").default("quiz_attempt"),
    submission_id: Identifier,
    quiz_id: Identifier,
    group_id: optional(Identifier),
    raw_started: optional(z.string()),
    raw_completed: optional(z.string()),
    duration_seconds: optional(z.number().min(0)),
    reported_grade: optional(z.number().min(0)),
    reported_max_grade: optional(z.number().positive()),
    raw_grade: optional(z.string()),
    responses: z.array(QuestionResponse).default([]),
    provenance: Provenance,
  })
  .superRefine((attempt, ctx) => {
    const errors: string[] = [];
    collectUnique(attempt.responses.map((r) => r.question_id), `quiz attempt '${attempt.submission_id}' response to question`, errors);
    if (errors.length) fail(ctx, errors.join("; "));
  });
export type QuizAttempt = z.output<typeof QuizAttempt>;

export const FindingDecision = z.enum(["accepted", "rejected"]);
export type FindingDecision = z.output<typeof FindingDecision>;

/**
 * The educator's decision on each finding of the checks on a quiz's marking (quizChecks.ts): accepted as a fault to
 * deal with, or rejected. A finding is named by its `finding_id`, which stays the same while the marks it rests on do.
 * Nothing here changes a mark.
 */
export const QuizFindingDecisions = z
  .strictObject({
    kind: z.literal("quiz_finding_decisions").default("quiz_finding_decisions"),
    quiz_id: Identifier,
    decisions: z.array(z.strictObject({ finding_id: NonEmptyText, decision: FindingDecision, decided_at: Timestamp })).default([]),
    provenance: Provenance,
  })
  .superRefine((record, ctx) => {
    const errors: string[] = [];
    collectUnique(record.decisions.map((d) => d.finding_id), "decision on a finding", errors);
    if (errors.length) fail(ctx, errors.join("; "));
  });
export type QuizFindingDecisions = z.output<typeof QuizFindingDecisions>;

/** One mark the educator recommends changing, on one student's response. The recorded mark and the source page are read from the attempt, not repeated here. */
export const QuizCorrection = z.strictObject({
  submission_id: Identifier,
  question_id: Identifier,
  proposed_mark: z.number().min(0),
  reason: NonEmptyText,
});
export type QuizCorrection = z.output<typeof QuizCorrection>;

/**
 * What the educator recommends after checking a quiz's marking: the marks they propose to change, and their own
 * comments on the design of the quiz. These are recommendations, never amendments: no recorded mark is changed.
 */
export const QuizRecommendations = z
  .strictObject({
    kind: z.literal("quiz_recommendations").default("quiz_recommendations"),
    quiz_id: Identifier,
    corrections: z.array(QuizCorrection).default([]),
    design_comments: optional(z.string()).describe("The educator's own words on how the quiz is designed."),
    marks_agreement: optional(z.enum(["yes", "broadly", "no"])).describe("Whether the moderator agrees with the marks awarded."),
    feedback_agreement: optional(z.enum(["yes", "partly", "no"])).describe("Whether the moderator is content with the quality of the original marker's feedback."),
    provenance: Provenance,
  })
  .superRefine((record, ctx) => {
    const errors: string[] = [];
    collectUnique(record.corrections.map((c) => `${c.submission_id}/${c.question_id}`), "correction of a response", errors);
    if (errors.length) fail(ctx, errors.join("; "));
  });
export type QuizRecommendations = z.output<typeof QuizRecommendations>;

// --- AI suggestion ---------------------------------------------------------

export const ProducedBy = z.enum(["live", "batch", "cache"]);
export type ProducedBy = z.output<typeof ProducedBy>;

export const TokenUsage = z.strictObject({
  input_tokens: NonNegativeInt.default(0),
  output_tokens: NonNegativeInt.default(0),
  cache_read_tokens: NonNegativeInt.default(0),
  cache_write_tokens: NonNegativeInt.default(0),
});
export type TokenUsage = z.output<typeof TokenUsage>;

/** The instructions of the requests that have no rubric to be made against: a quiz's. */
const CALLS_WITHOUT_A_RUBRIC = /^quiz-/;

/** Provenance for one model call (ADR 0003). */
export const ModelCall = z
  .strictObject({
    provider: NonEmptyText,
    model_requested: NonEmptyText,
    model_reported: optional(z.string()),
    request_id: optional(z.string()),
    prompt_version: NonEmptyText,
    rubric_version: optional(NonEmptyText).describe("The rubric the call was made against: null for a call that has none (a quiz's)."),
    approval_id: optional(Identifier),
    approved_text_sha256: optional(Sha256),
    brief_approval_id: optional(Identifier).describe(
      "The approved brief included in the request, if any.",
    ),
    brief_sha256: optional(Sha256),
    figures: z.array(ApprovedFigure).default([]).describe("The submission's figures sent with it (ADR 0007), each with its hash."),
    figures_not_sent: z
      .array(z.string())
      .default([])
      .describe("The placeholders of the submission's figures that were not sent with it: left out by the educator, in a format the AI can't be sent, or beyond its limits."),
    fallback_from: optional(z.string()).describe(
      "The AI that declined, when this call is the recorded fallback.",
    ),
    request_sha256: Sha256,
    response_sha256: optional(Sha256),
    stop_reason: optional(z.string()),
    usage: TokenUsage.default(() => TokenUsage.parse({})),
    produced_by: ProducedBy,
    cached_from_request_id: optional(z.string()),
    timestamp: Timestamp,
    error: optional(z.string()),
  })
  .superRefine((call, ctx) => {
    const rubricFields = [call.rubric_version, call.approval_id, call.approved_text_sha256];
    const present = rubricFields.filter((f) => f !== null).length;
    if (present !== 0 && present !== rubricFields.length) return fail(ctx, "a call has all of rubric_version, approval_id and approved_text_sha256, or none of them");
    if (present === 0 && !CALLS_WITHOUT_A_RUBRIC.test(call.prompt_version)) return fail(ctx, `a call made with '${call.prompt_version}' is made against an approved rubric and text`);
    if ((call.brief_approval_id === null) !== (call.brief_sha256 === null)) {
      return fail(ctx, "a brief in the call needs both brief_approval_id and brief_sha256");
    }
    if (call.produced_by === "cache" && !call.cached_from_request_id) {
      fail(ctx, "a cached result must link to the originating request");
    }
  });
export type ModelCall = z.output<typeof ModelCall>;

// --- AI judgement of a quiz's answers ---------------------------------------

export const EquivalenceEvidence = z.enum(["key", "question_wording", "scheme", "answer_wording"]);
export type EquivalenceEvidence = z.output<typeof EquivalenceEvidence>;

/**
 * The AI's suggestion that different answers to one question deserve the same credit. It highlights and does not decide:
 * the educator accepts or rejects it, and nothing changes a mark. `normal` is an answer as the checks compare it (null
 * for the key), `sent` is the anonymised text the AI was sent for it, and `ref` is the name it had in the request.
 */
export const AnswerEquivalence = z.strictObject({
  id: NonEmptyText.describe("Stable for the same answers to the same question, so a decision stays with it."),
  question_id: Identifier,
  answers: z.array(z.strictObject({ ref: NonEmptyText, normal: optional(z.string()), sent: z.string() })).min(2),
  reason: NonEmptyText,
  evidence: z.array(EquivalenceEvidence).min(1).describe("What the AI says it relied on."),
  call: ModelCall,
  provenance: Provenance,
});
export type AnswerEquivalence = z.output<typeof AnswerEquivalence>;

/** The AI's suggestions on a quiz's answers, for the reviews the quiz was imported from. */
export const QuizEquivalences = z
  .strictObject({
    kind: z.literal("quiz_equivalences").default("quiz_equivalences"),
    quiz_id: Identifier,
    suggestions: z.array(AnswerEquivalence).default([]),
    provenance: Provenance,
  })
  .superRefine((record, ctx) => {
    const errors: string[] = [];
    collectUnique(record.suggestions.map((x) => x.id), "suggestion of equal credit", errors);
    if (errors.length) fail(ctx, errors.join("; "));
  });
export type QuizEquivalences = z.output<typeof QuizEquivalences>;

// --- A quiz marked without a rubric ------------------------------------------

/**
 * The educator's statement that no rubric was supplied for a quiz (ADR 0017): it was marked from its key alone, or from
 * the marker's own sense of it. The report says so. It belongs to the quiz, not to the reviews it was imported from.
 */
export const QuizNoRubric = z.strictObject({
  kind: z.literal("quiz_no_rubric").default("quiz_no_rubric"),
  quiz_id: optional(Identifier).describe("The quiz it was said of, if one was imported when it was said; without one, it is said of the assessment."),
  note: optional(z.string()).describe("The educator's own words on how the quiz was marked."),
  provenance: Provenance,
});
export type QuizNoRubric = z.output<typeof QuizNoRubric>;

/**
 * The educator's approval of the quiz's anonymised text: every answer a student wrote and every comment on one, as the rules and the
 * pseudonym key redact them. It records a hash of exactly what was approved, so it stands only while that text is unchanged.
 */
export const QuizTextApproval = z.strictObject({
  kind: z.literal("quiz_text_approval").default("quiz_text_approval"),
  approved_text_sha256: Sha256,
  texts: z.int().min(0).describe("How many pieces of text were approved."),
  flagged: z.int().min(0).describe("How many of them had something redacted, and so were for the educator to review."),
  provenance: Provenance,
});
export type QuizTextApproval = z.output<typeof QuizTextApproval>;

/**
 * The pictures in the quiz's questions that the educator approved for sending to the AI, by hash. A picture in a question is the same
 * in every attempt and is not a student's work, so it is approved once for the whole quiz; any picture not listed is never sent.
 */
export const QuizFigureApproval = z.strictObject({
  kind: z.literal("quiz_figure_approval").default("quiz_figure_approval"),
  quiz_id: Identifier.describe("The quiz these were approved for: an approval is not carried to another quiz."),
  figures: z.array(Sha256).describe("The pictures approved for sending, each by the hash of its image."),
  descriptions: z.array(z.strictObject({ sha256: Sha256, text: z.string() })).default([]).describe("What the educator says each picture shows, for the screens that show it. It stays in the workspace and is never sent."),
  provenance: Provenance,
});
export type QuizFigureApproval = z.output<typeof QuizFigureApproval>;

export const SchemeEvidence = z.enum(["key", "question_wording", "marks_given", "marker_comments", "answer_wording"]);
export type SchemeEvidence = z.output<typeof SchemeEvidence>;

/**
 * A scheme the AI suggests for how a question's marks were given, worked back from the key, the answers and the marks
 * and comments the marker gave. It is a suggestion, never what the marker used: it becomes the scheme only if the
 * educator adopts it.
 */
export const SuggestedScheme = z.strictObject({
  question_id: Identifier,
  text: NonEmptyText,
  evidence: z.array(SchemeEvidence).min(1).describe("What the AI says it relied on."),
  not_clear: optional(z.string()).describe("What the AI says the marks and comments do not make clear."),
  call: ModelCall,
  provenance: Provenance,
});
export type SuggestedScheme = z.output<typeof SuggestedScheme>;

/** A scheme the educator has adopted for a question, as they left it. It is internal: never shown to students. */
export const AdoptedScheme = z.strictObject({
  question_id: Identifier,
  text: NonEmptyText,
  edited: z.boolean().describe("Whether the educator changed the AI's wording before adopting it."),
  adopted_at: Timestamp,
});
export type AdoptedScheme = z.output<typeof AdoptedScheme>;

/** The schemes suggested for a quiz's questions, and the ones adopted, for the reviews the quiz was imported from. */
export const QuizSchemes = z
  .strictObject({
    kind: z.literal("quiz_schemes").default("quiz_schemes"),
    quiz_id: Identifier,
    suggestions: z.array(SuggestedScheme).default([]),
    adopted: z.array(AdoptedScheme).default([]),
    provenance: Provenance,
  })
  .superRefine((record, ctx) => {
    const errors: string[] = [];
    collectUnique(record.suggestions.map((x) => x.question_id), "suggested scheme for a question", errors);
    collectUnique(record.adopted.map((x) => x.question_id), "adopted scheme for a question", errors);
    if (errors.length) fail(ctx, errors.join("; "));
  });
export type QuizSchemes = z.output<typeof QuizSchemes>;

// --- Marking a quiz ------------------------------------------------------------

/**
 * A mark the educator gave a student's response, kept apart from the marks imported with the attempt (which are the
 * original marker's). `from_proposal` names the AI's proposal it was made from, if it was; the mark is the educator's
 * either way.
 */
export const EducatorMark = z.strictObject({
  submission_id: Identifier,
  question_id: Identifier,
  mark: z.number().min(0),
  comment: optional(z.string()),
  from_proposal: optional(NonEmptyText),
  marked_at: Timestamp,
});
export type EducatorMark = z.output<typeof EducatorMark>;

/** The educator's own marks on a quiz's responses, for the reviews the quiz was imported from. */
export const QuizMarks = z
  .strictObject({
    kind: z.literal("quiz_marks").default("quiz_marks"),
    quiz_id: Identifier,
    marks: z.array(EducatorMark).default([]),
    provenance: Provenance,
  })
  .superRefine((record, ctx) => {
    const errors: string[] = [];
    collectUnique(record.marks.map((m) => `${m.submission_id}/${m.question_id}`), "mark on a response", errors);
    if (errors.length) fail(ctx, errors.join("; "));
  });
export type QuizMarks = z.output<typeof QuizMarks>;

export const ProposalEvidence = z.enum(["key", "scheme", "question_wording", "answer_wording"]);
export type ProposalEvidence = z.output<typeof ProposalEvidence>;

/**
 * The mark the AI proposes for an answer, against the key or the scheme. It is never a mark: it becomes the educator's
 * only when they accept it, and applies to every response with the same answer (`normal`, as the checks compare it)
 * that they haven't marked. `sent` is the anonymised answer the AI was sent.
 */
export const MarkProposal = z.strictObject({
  id: NonEmptyText.describe("Stable for the same answer to the same question."),
  question_id: Identifier,
  normal: z.string(),
  sent: z.string(),
  proposed_mark: z.number().min(0),
  reason: NonEmptyText,
  evidence: z.array(ProposalEvidence).min(1).describe("What the AI says it relied on."),
  call: ModelCall,
  provenance: Provenance,
});
export type MarkProposal = z.output<typeof MarkProposal>;

/** The AI's proposed marks on a quiz's answers, for the reviews the quiz was imported from. */
export const QuizProposals = z
  .strictObject({
    kind: z.literal("quiz_proposals").default("quiz_proposals"),
    quiz_id: Identifier,
    proposals: z.array(MarkProposal).default([]),
    provenance: Provenance,
  })
  .superRefine((record, ctx) => {
    const errors: string[] = [];
    collectUnique(record.proposals.map((x) => x.id), "proposed mark", errors);
    if (errors.length) fail(ctx, errors.join("; "));
  });
export type QuizProposals = z.output<typeof QuizProposals>;

/**
 * Feedback drafted for one student on one question they lost marks on. It is a draft until the educator approves it;
 * `edited` says whether the educator changed the AI's words. `call` is the call that drafted it.
 */
export const QuizFeedbackItem = z.strictObject({
  submission_id: Identifier,
  question_id: Identifier,
  text: NonEmptyText,
  edited: z.boolean(),
  approved: z.boolean(),
  call: ModelCall,
});
export type QuizFeedbackItem = z.output<typeof QuizFeedbackItem>;

/** The feedback drafted on a quiz's questions, for the reviews the quiz was imported from. */
export const QuizFeedback = z
  .strictObject({
    kind: z.literal("quiz_feedback").default("quiz_feedback"),
    quiz_id: Identifier,
    items: z.array(QuizFeedbackItem).default([]),
    provenance: Provenance,
  })
  .superRefine((record, ctx) => {
    const errors: string[] = [];
    collectUnique(record.items.map((i) => `${i.submission_id}/${i.question_id}`), "feedback on a response", errors);
    if (errors.length) fail(ctx, errors.join("; "));
  });
export type QuizFeedback = z.output<typeof QuizFeedback>;

export const EvidenceQuote = z.strictObject({
  text: NonEmptyText,
  verified: z
    .boolean()
    .describe("True only if the quote was found verbatim in the approved anonymised text."),
  start: optional(NonNegativeInt),
  end: optional(NonNegativeInt),
});
export type EvidenceQuote = z.output<typeof EvidenceQuote>;

/** A model's second reading for one criterion. A suggestion, never a mark. */
export const AISuggestion = z
  .strictObject({
    kind: z.literal("ai_suggestion").default("ai_suggestion"),
    id: Identifier,
    submission_id: Identifier,
    criterion_id: Identifier,
    suggested_level_id: optional(Identifier).describe("Null when the AI could not suggest a level."),
    rationale: z.string().default(""),
    evidence: z.array(EvidenceQuote).default([]),
    draft_comment: optional(z.string()),
    missing_evidence: z.boolean().default(false),
    call: ModelCall,
    provenance: Provenance,
  })
  .superRefine((s, ctx) => {
    if (s.provenance.actor.kind !== "model") fail(ctx, "an AI suggestion's provenance actor must be a model");
  });
export type AISuggestion = z.output<typeof AISuggestion>;

// --- Moderator judgement ---------------------------------------------------

export const ReviewMode = z.enum(["open", "blind"]);
export type ReviewMode = z.output<typeof ReviewMode>;

/** How a mark came to be taken from the AI's proposals as one of a set, without being opened: what the set was. */
export const TakenInSet = z.preprocess(
  renamedFrom("skimmed", "read"),
  z
  .strictObject({
    size: z.int().min(1).describe("How many submissions were in the set taken in the one action."),
    flagged: z.int().min(0).describe("How many of them had a criterion with no proposed level, left for the educator to mark."),
    read: z.boolean().describe("Whether the educator confirmed they had read the list of what was taken."),
  })
  .superRefine((set, ctx) => {
    if (set.flagged > set.size) fail(ctx, "a set can't have more flagged submissions than submissions");
    if (!set.read) fail(ctx, "marks are taken in a set only once the educator has confirmed they read the list");
  }),
);
export type TakenInSet = z.output<typeof TakenInSet>;

export const JudgementEntry = z
  .strictObject({
    level_id: Identifier,
    mark: optional(z.number().min(0)).describe("The moderator's mark for the criterion, within the level: its points unless moved. Null in a judgement recorded before marks, which counts as the level's points."),
    comment: optional(z.string()),
    comment_derived_from_ai: z.boolean().default(false).describe("True if the comment was adapted from an AI draft."),
    level_from_suggestion: optional(Identifier).describe("The id of the AI suggestion whose level was taken, unchanged; null if the level is the moderator's own."),
    level_from_other_criteria: z.boolean().default(false).describe("True if the level is the one suggested from the educator's other criteria, and accepted as suggested: not from the work, and not from the AI."),
    taken_in_set: optional(TakenInSet).describe("Set when the level was taken from the AI's proposal, or accepted as suggested from the other criteria, with others in one action, without being opened; the mark stays until the educator records it again. Null otherwise."),
    recorded_at: Timestamp,
  })
  .superRefine((e, ctx) => {
    if (e.taken_in_set && !e.level_from_suggestion && !e.level_from_other_criteria) fail(ctx, "a level taken in a set is taken from an AI suggestion, or suggested from the other criteria");
    if (e.level_from_other_criteria && e.level_from_suggestion) fail(ctx, "a level is taken from an AI suggestion or suggested from the other criteria, not both");
  });
export type JudgementEntry = z.output<typeof JudgementEntry>;

/**
 * The moderator's own judgement for one criterion.
 *
 * In `open` review (the default, matching usual moderation practice) the
 * original marks, comments, and AI reading are visible throughout, and only
 * `first` is recorded.
 *
 * In `blind` review, `first` is recorded before the original marks and AI
 * reading are revealed; `revised` is optional and recorded after the reveal.
 * Both are kept.
 */
export const ModeratorJudgement = z
  .strictObject({
    kind: z.literal("moderator_judgement").default("moderator_judgement"),
    submission_id: Identifier,
    criterion_id: Identifier,
    mode: ReviewMode.default("open"),
    first: JudgementEntry,
    revealed_at: optional(Timestamp),
    revised: optional(JudgementEntry),
    provenance: Provenance,
    revised_provenance: optional(Provenance).describe("What the revision was made against; `provenance` stays the first judgement's. Null in a revision recorded before it existed."),
  })
  .superRefine((j, ctx) => {
    // Made by whoever works the workspace: its moderator, or the educator marking.
    if (j.provenance.actor.kind !== "moderator" && j.provenance.actor.kind !== "educator") {
      return fail(ctx, "a judgement's provenance actor must be the moderator or the educator");
    }
    const where = `judgement '${j.submission_id}/${j.criterion_id}'`;
    if (j.revised_provenance) {
      if (!j.revised) return fail(ctx, `${where}: revised provenance without a revision`);
      if (j.revised_provenance.actor.kind !== j.provenance.actor.kind) return fail(ctx, `${where}: a revision must be made by whoever made the judgement`);
    }
    if (j.mode === "open") {
      if (j.revealed_at || j.revised) fail(ctx, `${where}: open review has no reveal or revision`);
      return;
    }
    // A null instant means a timestamp already failed its own check.
    const first = instant(j.first.recorded_at);
    const revealed = j.revealed_at === null ? null : instant(j.revealed_at);
    if (first !== null && revealed !== null && first >= revealed) {
      return fail(ctx, `${where}: first judgement must be recorded before the reveal`);
    }
    if (j.revised) {
      if (!j.revealed_at) return fail(ctx, `${where}: a revision is only possible after the reveal`);
      const revised = instant(j.revised.recorded_at);
      if (revised !== null && revealed !== null && revised <= revealed) {
        fail(ctx, `${where}: revision must be recorded after the reveal`);
      }
    }
  });
export type ModeratorJudgement = z.output<typeof ModeratorJudgement>;

// --- Submission verdict ----------------------------------------------------

export const Verdict = z.enum(["agree", "generous", "harsh", "inconsistent"]);
export type Verdict = z.output<typeof Verdict>;

/** The moderator's overall view of how one submission was marked. */
export const SubmissionVerdict = z
  .strictObject({
    kind: z.literal("submission_verdict").default("submission_verdict"),
    submission_id: Identifier,
    verdict: Verdict,
    suggested_mark: optional(z.number().min(0)),
    criteria_mark: optional(z.number().min(0)).describe("The overall mark the moderator's criterion marks implied when the verdict was recorded; null if it couldn't be worked out."),
    comment: optional(z.string()),
    verdict_taken_from_ai: z.boolean().default(false).describe("True if the verdict was taken from the AI's suggestion, and left as it was."),
    comment_derived_from_ai: z.boolean().default(false).describe("True if the comment began as the AI's suggestion, however much it was changed."),
    provenance: Provenance,
  })
  .superRefine((v, ctx) => {
    if (v.provenance.actor.kind !== "moderator") {
      fail(ctx, "a submission verdict's provenance actor must be the moderator");
    }
  });
export type SubmissionVerdict = z.output<typeof SubmissionVerdict>;

/** The most points a grade scale can have to step through: a finer step than this is more likely a slip than a scale. */
export const MAX_GRADE_POINTS = 2000;

/**
 * The scale the educator's overall mark is given on, and the grade points it is rounded to. The overall is worked out
 * from the criteria as a share of the whole, so it can be given out of any number (100 for a percentage); a rounding
 * rule then proposes the nearest grade point, rounding up when exactly halfway. It only proposes: the overall stays the
 * educator's, who can enter any mark.
 */
export const GradeScale = z
  .strictObject({
    out_of: z.number().gt(0).default(100).describe("What the overall mark is out of: 100 for a percentage."),
    rounding: z.enum(["none", "step", "pattern", "list"]).default("none").describe("How the overall worked out from the criteria is rounded: not at all; to a multiple of a step; to marks that end in given digits in every block of marks (such as 2, 5 and 8 in every ten); or to a list of grade points."),
    step: optional(z.number().gt(0)).describe("For a step: the grade points are its multiples."),
    every: optional(z.number().gt(0)).describe("For a pattern: the size of the block of marks the pattern repeats in (10 for marks ending in a digit)."),
    at: z.array(z.number().min(0)).default([]).describe("For a pattern: the marks in each block that are grade points (2, 5 and 8 in every 10)."),
    points: z.array(z.number().min(0)).default([]).describe("For a list: the grade points."),
  })
  .superRefine((s, ctx) => {
    const unused = (name: string, used: boolean) => {
      if (used) fail(ctx, `${name} belongs to another kind of rounding`);
    };
    unused("a step", s.step !== null && s.rounding !== "step");
    unused("a block size", s.every !== null && s.rounding !== "pattern");
    unused("marks within a block", s.at.length > 0 && s.rounding !== "pattern");
    unused("a list of grade points", s.points.length > 0 && s.rounding !== "list");
    if (s.rounding === "step") {
      if (s.step === null) fail(ctx, "rounding to a step needs the step");
      else if (s.out_of / s.step > MAX_GRADE_POINTS) fail(ctx, `a step of ${s.step} on a scale out of ${s.out_of} has more than ${MAX_GRADE_POINTS} grade points`);
    }
    if (s.rounding === "pattern") {
      if (s.every === null || !s.at.length) fail(ctx, "rounding to a pattern needs the size of the block and the marks in it");
      else {
        if (s.at.some((a) => a >= s.every!)) fail(ctx, "each mark in a block must be less than the size of the block");
        if (new Set(s.at).size !== s.at.length) fail(ctx, "a mark in a block is listed twice");
        if (s.out_of / s.every > MAX_GRADE_POINTS) fail(ctx, `a block of ${s.every} on a scale out of ${s.out_of} has more than ${MAX_GRADE_POINTS} blocks`);
      }
    }
    if (s.rounding === "list") {
      if (!s.points.length) fail(ctx, "rounding to a list needs at least one grade point");
      if (new Set(s.points).size !== s.points.length) fail(ctx, "a grade point is listed twice");
      if (s.points.some((p) => p > s.out_of)) fail(ctx, `a grade point is above ${s.out_of}, what the mark is out of`);
    }
  });
export type GradeScale = z.output<typeof GradeScale>;

/** The educator's overall mark and comment for one submission they mark. */
export const SubmissionMark = z
  .strictObject({
    kind: z.literal("submission_mark").default("submission_mark"),
    submission_id: Identifier,
    mark: z.number().min(0).describe("The educator's overall mark."),
    criteria_mark: optional(z.number().min(0)).describe("The overall mark the educator's criterion marks implied when it was recorded, before any rounding; null if it couldn't be worked out."),
    grade_scale: optional(GradeScale).describe("The scale and rounding rule the workspace was set to when it was recorded, if any: the mark proposed from the criteria is criteria_mark rounded by it; null when the overall was given on the default scale with no rounding."),
    taken_in_set: optional(TakenInSet).describe("Set when the mark was taken as the one the AI-proposed levels imply, with others in one action, without being opened; the mark stays until the educator records it again. Null otherwise."),
    comment: optional(z.string()).describe("The overall comment, anonymised."),
    provenance: Provenance,
  })
  .superRefine((m, ctx) => {
    if (m.provenance.actor.kind !== "educator") fail(ctx, "a submission's mark must be given by the educator");
  });
export type SubmissionMark = z.output<typeof SubmissionMark>;

/**
 * The AI's draft of feedback for one criterion, or the overall summary (no criterion), drafted from the educator's
 * own marks and comments (ADR 0006), or, as a suggested edit, from their recorded feedback and the checks' flags on it.
 * A draft, never feedback: the educator adapts it, or writes their own.
 */
export const FeedbackDraft = z
  .strictObject({
    kind: z.literal("feedback_draft").default("feedback_draft"),
    id: Identifier,
    submission_id: Identifier,
    criterion_id: optional(Identifier).describe("Null for the overall summary."),
    text: NonEmptyText,
    drafted_from: Sha256.describe("A digest of the educator's marking it was drafted from: the criterion's level, mark and comment, or, for the overall summary, every criterion's and the overall mark and comment."),
    guide_version: optional(z.int().min(1)).describe("The version of the educator's feedback guide sent with it; null if none was."),
    edited_from: optional(Sha256).describe("For a suggested edit: the SHA-256 of the educator's recorded feedback it edits, sent with the checks' flags on it; null for a draft."),
    call: ModelCall,
    provenance: Provenance,
  })
  .superRefine((d, ctx) => {
    if (d.provenance.actor.kind !== "model") fail(ctx, "a feedback draft's provenance actor must be a model");
    if (d.edited_from !== null && d.guide_version !== null) fail(ctx, "a suggested edit is sent no feedback guide");
  });
export type FeedbackDraft = z.output<typeof FeedbackDraft>;

/**
 * The educator's feedback guide for the assessment: what each level of each criterion typically needs to hear, and
 * the common next steps. It is sent with every drafting request once approved, so drafts start from the same place.
 */
export const FeedbackGuide = z
  .strictObject({
    kind: z.literal("feedback_guide").default("feedback_guide"),
    version: z.int().min(1).describe("Raised each time the guide is saved."),
    text: NonEmptyText.describe("Anonymised, as the educator's comments are."),
    text_sha256: Sha256,
    approval: optional(Approval).describe("The educator's approval of exactly this text for the AI; null until given."),
    provenance: Provenance,
  })
  .superRefine((g, ctx) => {
    if (g.provenance.actor.kind !== "educator") fail(ctx, "a feedback guide must be written by the educator");
    if (sha256Text(g.text) !== g.text_sha256) fail(ctx, "the guide's text does not match text_sha256");
    if (g.approval && g.approval.approved_text_sha256 !== g.text_sha256) fail(ctx, "the guide's approval is of other text");
    if (g.approval && g.approval.approved_by.kind !== "educator") fail(ctx, "a feedback guide must be approved by the educator");
  });
export type FeedbackGuide = z.output<typeof FeedbackGuide>;

/** A check's flag the educator accepted for this text, with their reason: flags are never blocks. */
export const AcceptedFlag = z.strictObject({
  check: z.enum(["praise", "next_step", "other_mark", "token", "cut_off"]).describe("Which check raised it: praise above the mark's band, no next step, another mark or level named, an anonymised value (a token) the student would see, or text that ends mid-sentence."),
  detail: NonEmptyText.describe("What it found, e.g. the word or the mark named."),
  reason: NonEmptyText.describe("Why the educator keeps the text as it is."),
});
export type AcceptedFlag = z.output<typeof AcceptedFlag>;

/** The educator's feedback to the student on one criterion, or overall (no criterion): their own, or adapted from an AI draft. */
export const Feedback = z
  .strictObject({
    kind: z.literal("feedback").default("feedback"),
    submission_id: Identifier,
    criterion_id: optional(Identifier).describe("Null for the overall feedback."),
    text: NonEmptyText.describe("Anonymised, as the educator's comments are."),
    derived_from_ai: z.boolean().default(false).describe("True if it was adapted from an AI draft, however much it was changed."),
    from_draft: optional(Identifier).describe("The draft it was adapted from, when it was."),
    given_on: Sha256.describe("A digest of the educator's marking it was given on, as a draft's `drafted_from`."),
    accepted_flags: z.array(AcceptedFlag).default([]).describe("The checks' flags the educator accepted for this text, each with a reason; recording new text clears them."),
    recorded_in_set: optional(TakenInSet).describe("Set when the feedback was recorded from the AI's draft with others in one action, without being opened; it stays until the educator records the feedback again. Null otherwise."),
    provenance: Provenance,
  })
  .superRefine((f, ctx) => {
    if (f.provenance.actor.kind !== "educator") fail(ctx, "feedback must be given by the educator");
    if (f.from_draft !== null && !f.derived_from_ai) fail(ctx, "feedback adapted from a draft is derived from the AI");
    if (f.recorded_in_set && f.from_draft === null) fail(ctx, "feedback recorded in a set is recorded from an AI draft");
  });
export type Feedback = z.output<typeof Feedback>;

// --- Moderation context ----------------------------------------------------

export const BandCount = z.strictObject({ label: NonEmptyText, count: NonNegativeInt });
export type BandCount = z.output<typeof BandCount>;

/** Module-level context from the moderation request. Roles only, never names. */
export const ModerationContext = z.strictObject({
  programme: optional(z.string()).describe("Programme title, as written."),
  module: optional(z.string()).describe("Module title and code, as written."),
  staff_roles: z
    .array(NonEmptyText)
    .default([])
    .describe("Roles involved, e.g. 'module convener', 'marker'. Never names."),
  cohort_size: optional(NonNegativeInt),
  multiple_groups: optional(z.boolean()),
  band_distribution: z.array(BandCount).default([]).describe("Marked assessments per band, as reported."),
  sample_note: optional(z.string()).describe("How the sample was chosen."),
  provenance: Provenance.describe(
    "Where these values came from, e.g. entered from the moderation request.",
  ),
});
export type ModerationContext = z.output<typeof ModerationContext>;

// --- Moderation request ----------------------------------------------------

/**
 * One sampled submission, identified only by its pseudonymous ID. The external
 * identifier (e.g. a Turnitin submission ID) lives only in the pseudonym key.
 */
export const SampledSubmission = z.strictObject({
  submission_id: Identifier,
  pseudonym: Pseudonym,
  listed_band: optional(z.string()).describe("The grade band the request listed it under, as written."),
  initial_mark: optional(z.number().min(0).max(100)).describe("The original marker's mark, as the request listed it (a percentage)."),
  agreed_mark: optional(z.number().min(0).max(100)).describe("The mark agreed after the institution's own moderation, as the request listed it (a percentage)."),
});
export type SampledSubmission = z.output<typeof SampledSubmission>;

// --- The cohort a request lists, kept without its students --------------------------------------------------------------

/**
 * One student's row of the cohort a request document lists, without the student: its number in that assessment's table, the marks,
 * and whether they submitted. No name and no ID is kept here (only the sampled students' go into the pseudonym key), so the cohort can
 * be shown, and a sample drawn from it, without holding who the others are.
 */
export const CohortLine = z.strictObject({
  row: z.int().min(1).describe("Its place in that assessment's table, from 1."),
  initial: optional(z.number().min(0).max(100)).describe("The original marker's mark, a percentage; null for a student with no submission or no mark."),
  agreed: optional(z.number().min(0).max(100)).describe("The mark after the partner's internal moderation, where the request gave one."),
  submitted: z.boolean().describe("False where the request says the student submitted nothing."),
  unreadable: z.array(z.enum(["initial", "agreed"])).default([]).describe("Which marks the request gave but could not be read as a mark (so they aren't taken for ones it left out). Never the text itself."),
});
export type CohortLine = z.output<typeof CohortLine>;

export const CohortGroup = z.strictObject({
  assessment: z.string().describe("The assessment as the request names it (for example \"Report (60%)\"); empty if it doesn't."),
  title: z.string(),
  weight: optional(z.number().min(0).max(100)).describe("Its weighting, a percentage, where the request's text gives one."),
  rows: z.array(CohortLine).default([]),
});
export type CohortGroup = z.output<typeof CohortGroup>;

/** A grade band as the request's band distribution labels it ("70+", "60-69"). */
export const CohortBand = z.strictObject({
  label: NonEmptyText,
  low: z.number().min(0).describe("The lowest mark in it."),
  high: optional(z.number().min(0)).describe("The highest mark in it; null for a band with no upper limit (\"70+\")."),
  count: optional(NonNegativeInt).describe("How many the request says are in it, where it gave one count."),
});
export type CohortBand = z.output<typeof CohortBand>;

/** A cohort row that is in the sample, and the submission it became. */
export const SampledLine = z.strictObject({ assessment: z.string(), row: z.int().min(1), submission_id: Identifier });
export type SampledLine = z.output<typeof SampledLine>;

/** A row of an assessment's table, to say which rows are one student. */
export const CohortRef = z.strictObject({ assessment: z.string(), row: z.int().min(1) });
export type CohortRef = z.output<typeof CohortRef>;

/** The cohort a request document listed, without its students, and which rows were sampled. */
export const RequestCohort = z
  .strictObject({
    kind: z.literal("request_cohort").default("request_cohort"),
    source_sha256: Sha256.describe("The request document it was read from, so a later reading of it can be checked to be the same."),
    assessments: z.array(CohortGroup).min(1),
    bands: z.array(CohortBand).default([]),
    sampled: z.array(SampledLine).default([]),
    links: z
      .array(z.array(CohortRef).min(2))
      .default([])
      .describe("Rows that are one student, across the assessments, so a module can follow a student without anyone's name or ID being kept."),
    provenance: Provenance,
  })
  .superRefine((cohort, ctx) => {
    const errors: string[] = [];
    const rows = new Map(cohort.assessments.map((a) => [a.assessment, new Map(a.rows.map((r) => [r.row, r]))]));
    const linked = cohort.links.flat();
    collectUnique(linked.map((l) => `${l.assessment}\u0000${l.row}`), "linked row", errors);
    for (const l of linked) if (!rows.get(l.assessment)?.has(l.row)) errors.push(`linked row ${l.row} of '${l.assessment}' is not in the cohort`);
    for (const a of cohort.assessments) collectUnique(a.rows.map((r) => String(r.row)), `row in '${a.assessment}'`, errors);
    collectUnique(cohort.sampled.map((s) => s.submission_id), "sampled submission", errors);
    collectUnique(cohort.sampled.map((s) => `${s.assessment}\u0000${s.row}`), "sampled row", errors);
    for (const s of cohort.sampled) {
      const row = rows.get(s.assessment)?.get(s.row);
      if (!row) errors.push(`sampled row ${s.row} of '${s.assessment}' is not in the cohort`);
      else if (!row.submitted) errors.push(`sampled row ${s.row} of '${s.assessment}' has no submission`);
    }
    if (errors.length) fail(ctx, "invalid request cohort: " + errors.join("; "));
  });
export type RequestCohort = z.output<typeof RequestCohort>;

/**
 * What kind of assessment is being moderated, which decides the steps the workspace shows. Written work is sampled and read script by script;
 * an online quiz is checked across every attempt, question by question, with no sample. Another kind (a presentation, say) is added here, and in
 * the steps each kind uses.
 */
export const AssessmentKind = z.enum(["written", "quiz"]);
export type AssessmentKind = z.output<typeof AssessmentKind>;

/** What the commissioning body asked to be moderated. */
export const ModerationRequest = z
  .strictObject({
    kind: z.literal("moderation_request").default("moderation_request"),
    context: ModerationContext,
    assessment_kind: AssessmentKind.default("written"),
    sample: z.array(SampledSubmission), // empty for a kind that checks the whole cohort, as an online quiz does
    provenance: Provenance,
  })
  .superRefine((request, ctx) => {
    const errors: string[] = [];
    collectUnique(request.sample.map((s) => s.submission_id), "sampled submission", errors);
    collectUnique(request.sample.map((s) => s.pseudonym), "sampled pseudonym", errors);
    if (request.assessment_kind === "written" && !request.sample.length) errors.push("written work needs a sample");
    if (request.assessment_kind === "quiz" && request.sample.length) errors.push("an online quiz is checked whole and has no sample");
    if (errors.length) fail(ctx, "invalid moderation request: " + errors.join("; "));
  });
export type ModerationRequest = z.output<typeof ModerationRequest>;

// --- Moderation record -----------------------------------------------------

/** Everything for one moderation, self-contained and pseudonymous. */
export const ModerationRecord = z
  .strictObject({
    kind: z.literal("moderation_record").default("moderation_record"),
    schema_version: z.literal(SCHEMA_VERSION).default(SCHEMA_VERSION),
    id: Identifier,
    context: optional(ModerationContext),
    rubric: Rubric,
    submissions: z.array(RecordSubmission).min(1),
    original_assessments: z.array(OriginalAssessment).default([]),
    ai_suggestions: z.array(AISuggestion).default([]),
    judgements: z.array(ModeratorJudgement).default([]),
    verdicts: z.array(SubmissionVerdict).default([]),
    overall_comment: optional(z.string()),
    overall_comment_derived_from_ai: z.boolean().default(false).describe("True if the overall comment began as the AI's suggestion, however much it was changed."),
    approved_by: optional(Actor),
    approved_at: optional(Timestamp),
    provenance: Provenance,
  })
  .superRefine((record, ctx) => {
    const errors: string[] = [];
    collectUnique(record.submissions.map((s) => s.id), "submission", errors);
    collectUnique(record.submissions.map((s) => s.pseudonym), "submission pseudonym", errors);
    const submissions = new Map(record.submissions.map((s) => [s.id, s]));

    const check = (where: string, submissionId: string, criterionId: string, ...levels: (string | null)[]) => {
      if (!submissions.has(submissionId)) errors.push(`${where}: unknown submission '${submissionId}'`);
      const criterion = criterionOf(record.rubric, criterionId);
      if (!criterion) {
        errors.push(`${where}: unknown criterion '${criterionId}'`);
        return;
      }
      const ids = levelIds(criterion);
      for (const level of levels) {
        if (level !== null && !ids.has(level)) {
          errors.push(`${where}: level '${level}' is not a level of criterion '${criterionId}'`);
        }
      }
    };

    collectUnique(
      record.original_assessments.map((a) => `${a.submission_id}/${a.marker_label}`),
      "original assessment",
      errors,
    );
    for (const a of record.original_assessments) {
      if (!submissions.has(a.submission_id)) {
        errors.push(`original assessment: unknown submission '${a.submission_id}'`);
      }
      for (const m of a.criterion_marks) {
        check(`original assessment '${a.submission_id}'`, a.submission_id, m.criterion_id, m.level_id);
      }
    }

    collectUnique(record.ai_suggestions.map((s) => s.id), "AI suggestion", errors);
    for (const s of record.ai_suggestions) {
      const where = `AI suggestion '${s.id}'`;
      check(where, s.submission_id, s.criterion_id, s.suggested_level_id);
      if (s.call.rubric_version !== record.rubric.version) {
        errors.push(`${where}: rubric version '${s.call.rubric_version}' does not match '${record.rubric.version}'`);
      }
      const sub = submissions.get(s.submission_id);
      if (sub) {
        if (!sub.approval) errors.push(`${where}: submission '${sub.id}' has no approval`);
        else if (
          s.call.approval_id !== sub.approval.id ||
          s.call.approved_text_sha256 !== sub.approval.approved_text_sha256
        ) {
          errors.push(`${where}: call does not match the submission's approval`);
        }
      }
    }

    collectUnique(
      record.judgements.map((j) => `${j.submission_id}/${j.criterion_id}`),
      "moderator judgement",
      errors,
    );
    for (const j of record.judgements) {
      const where = `judgement '${j.submission_id}/${j.criterion_id}'`;
      check(where, j.submission_id, j.criterion_id, j.first.level_id, j.revised ? j.revised.level_id : null);
      // Each mark must fit its level on the record's rubric.
      const criterion = criterionOf(record.rubric, j.criterion_id);
      for (const entry of [j.first, j.revised]) {
        const problem = criterion && entry ? entryMarkProblem(criterion, entry) : null;
        if (problem) errors.push(`${where}: ${problem}`);
      }
    }

    collectUnique(record.verdicts.map((v) => v.submission_id), "submission verdict", errors);
    for (const v of record.verdicts) {
      if (!submissions.has(v.submission_id)) errors.push(`submission verdict: unknown submission '${v.submission_id}'`);
    }

    if ((record.approved_by === null) !== (record.approved_at === null)) {
      errors.push("record approval needs both approved_by and approved_at");
    }
    if (record.approved_by && record.approved_by.kind !== "moderator") {
      errors.push("record must be approved by the moderator");
    }

    if (errors.length) fail(ctx, "invalid moderation record:\n- " + errors.join("\n- "));
  });
export type ModerationRecord = z.output<typeof ModerationRecord>;


// --- The contract ----------------------------------------------------------

/** The top-level record types, each with a distinct `kind`. */
// --- Assessment (marking) -----------------------------------------------------

/** What a marking workspace is marking: the assessment, as the educator enters it. Nothing in it identifies a student. */
export const AssessmentDetails = z.strictObject({
  kind: z.literal("assessment").default("assessment"),
  title: NonEmptyText.describe("The assessment's title, as written, e.g. 'Coursework 1: a web application'."),
  assessment_kind: AssessmentKind.default("written").describe("What is being marked, which decides the steps the workspace shows: written work against a rubric, or an online quiz marked by question."),
  module: optional(z.string()).describe("Module title and code, as written."),
  programme: optional(z.string()).describe("Programme title, as written."),
  provenance: Provenance.describe("Where these values came from, e.g. entered by the educator."),
});
export type AssessmentDetails = z.output<typeof AssessmentDetails>;

/** What a module's assessments have in common, held once in the module (ADR 0010): the programme and module, as written. Nothing in it identifies a student. */
export const ModuleContext = z.strictObject({
  kind: z.literal("module_context").default("module_context"),
  programme: optional(z.string()).describe("Programme title, as written."),
  module: optional(z.string()).describe("Module title and code, as written."),
  provenance: Provenance.describe("Where these values came from: entered by the moderator, or read from the moderation request."),
});
export type ModuleContext = z.output<typeof ModuleContext>;

/** One submission in a marking workspace's cohort, identified only by its pseudonymous ID; its real ID and name are only in the pseudonym key. */
export const CohortSubmission = z.strictObject({
  submission_id: Identifier,
  pseudonym: Pseudonym,
});
export type CohortSubmission = z.output<typeof CohortSubmission>;

/** Every submission a marking workspace marks, imported from the marking platform's bulk download: the whole cohort, not a sample. */
export const Cohort = z
  .strictObject({
    kind: z.literal("cohort").default("cohort"),
    submissions: z.array(CohortSubmission).min(1),
    provenance: Provenance.describe("The latest import that added to the cohort."),
  })
  .superRefine((cohort, ctx) => {
    const errors: string[] = [];
    collectUnique(cohort.submissions.map((s) => s.submission_id), "cohort submission", errors);
    collectUnique(cohort.submissions.map((s) => s.pseudonym), "cohort pseudonym", errors);
    if (errors.length) fail(ctx, "invalid cohort: " + errors.join("; "));
  });
export type Cohort = z.output<typeof Cohort>;

/** How a student's marks and feedback came to be approved as one of a set, reviewed by exception: what the set was, and what became of this submission in it. */
export const ApprovedFeedbackSet = z.preprocess(
  renamedFrom("skimmed_unflagged", "read_unflagged"),
  z
  .strictObject({
    size: z.int().min(1).describe("How many submissions were in the set approved in the one action."),
    flagged: z.int().min(0).describe("How many of them were exceptions: a cohort check flagged their feedback, so each had to be opened."),
    flagged_this: z.boolean().describe("Whether this submission was one of the exceptions."),
    opened_this: z.boolean().describe("Whether the educator had opened what this student will receive, as it then was, before approving."),
    read_unflagged: z.boolean().describe("Whether the educator confirmed they had read the submissions that were not exceptions."),
  })
  .superRefine((set, ctx) => {
    if (set.flagged > set.size) fail(ctx, "a set can't have more exceptions than submissions");
    if (set.flagged_this && set.flagged < 1) fail(ctx, "an exception is one of the exceptions");
    if (set.flagged_this && !set.opened_this) fail(ctx, "an exception is approved in a set only once it has been opened");
  }),
);
export type ApprovedFeedbackSet = z.output<typeof ApprovedFeedbackSet>;

/**
 * The educator's approval of exactly what one student will receive: every criterion's mark and feedback, and the
 * overall mark and feedback, as exported (and the flags accepted on them). A later change to any of it clears it.
 */
export const SubmissionApproval = z
  .strictObject({
    kind: z.literal("submission_approval").default("submission_approval"),
    submission_id: Identifier,
    content_sha256: Sha256.describe("A digest of what the student will receive, as it was approved."),
    approved_by: Actor,
    approved_at: Timestamp,
    made_in_set: optional(ApprovedFeedbackSet).describe("Set when this was approved with others in one action, after review by exception; null when it was approved on its own."),
  })
  .superRefine((a, ctx) => {
    if (a.approved_by.kind !== "educator") fail(ctx, "a submission's marks and feedback must be approved by the educator");
  });
export type SubmissionApproval = z.output<typeof SubmissionApproval>;

/** The provisional mark the AI's proposed levels implied for a submission (never a mark), or why there was none. */
export const ProvisionalMark = z.strictObject({
  submission_id: Identifier,
  mark: optional(z.number().min(0)),
  why_none: optional(z.string()).describe("Why no provisional mark could be worked out, when none could."),
});
export type ProvisionalMark = z.output<typeof ProvisionalMark>;

/**
 * Everything for one marked cohort, self-contained and pseudonymous: the assessment, rubric, cohort and feedback
 * guide; for each approved submission, the AI's proposals and the provisional mark they implied, the educator's
 * marks and comments, the AI's feedback drafts and suggested edits, the educator's feedback (with whether each was adapted from a draft),
 * and the approval, each with where it came from.
 */
export const MarkingRecord = z.strictObject({
  kind: z.literal("marking_record").default("marking_record"),
  schema_version: z.literal(SCHEMA_VERSION).default(SCHEMA_VERSION),
  id: Identifier,
  assessment: optional(AssessmentDetails),
  rubric: Rubric,
  cohort: Cohort,
  guide: optional(FeedbackGuide),
  ai_suggestions: z.array(AISuggestion).default([]),
  provisional_marks: z.array(ProvisionalMark).default([]),
  judgements: z.array(ModeratorJudgement).default([]),
  marks: z.array(SubmissionMark).default([]),
  drafts: z.array(FeedbackDraft).default([]),
  suggestions: z.array(FeedbackDraft).default([]).describe("The AI's suggested edits to the educator's feedback, each naming the feedback it edits; any number for a criterion."),
  feedback: z.array(Feedback).default([]),
  approvals: z.array(SubmissionApproval).default([]),
  exported_at: Timestamp,
}).superRefine((record, ctx) => {
  // Internally consistent, as a moderation record is: nothing twice, and nothing about a submission outside the cohort
  // or a criterion (or level) outside the rubric.
  const errors: string[] = [];
  const submissions = new Set(record.cohort.submissions.map((s) => s.submission_id));
  const known = (where: string, submissionId: string) => {
    if (!submissions.has(submissionId)) errors.push(`${where}: unknown submission '${submissionId}'`);
  };
  const check = (where: string, submissionId: string, criterionId: string | null, ...levels: (string | null)[]) => {
    known(where, submissionId);
    if (criterionId === null) return;
    const criterion = criterionOf(record.rubric, criterionId);
    if (!criterion) return void errors.push(`${where}: unknown criterion '${criterionId}'`);
    const ids = levelIds(criterion);
    for (const level of levels) if (level !== null && !ids.has(level)) errors.push(`${where}: level '${level}' is not a level of criterion '${criterionId}'`);
  };
  collectUnique(record.ai_suggestions.map((s) => s.id), "AI suggestion", errors);
  for (const s of record.ai_suggestions) check(`AI suggestion '${s.id}'`, s.submission_id, s.criterion_id, s.suggested_level_id);
  collectUnique(record.provisional_marks.map((p) => p.submission_id), "provisional mark", errors);
  for (const p of record.provisional_marks) known("provisional mark", p.submission_id);
  collectUnique(record.judgements.map((j) => `${j.submission_id}/${j.criterion_id}`), "judgement", errors);
  for (const j of record.judgements) check(`judgement '${j.submission_id}/${j.criterion_id}'`, j.submission_id, j.criterion_id, j.first.level_id, j.revised?.level_id ?? null);
  collectUnique(record.marks.map((m) => m.submission_id), "overall mark", errors);
  for (const m of record.marks) known("overall mark", m.submission_id);
  collectUnique(record.drafts.map((d) => d.id), "feedback draft", errors);
  collectUnique(record.drafts.map((d) => `${d.submission_id}/${d.criterion_id ?? "overall"}`), "feedback draft of a criterion", errors);
  for (const d of record.drafts) {
    check(`feedback draft '${d.id}'`, d.submission_id, d.criterion_id);
    if (d.edited_from !== null) errors.push(`feedback draft '${d.id}': a suggested edit belongs in suggestions`);
  }
  collectUnique([...record.drafts, ...record.suggestions].map((d) => d.id), "draft or suggested edit", errors);
  for (const d of record.suggestions) {
    check(`suggested edit '${d.id}'`, d.submission_id, d.criterion_id);
    if (d.edited_from === null) errors.push(`suggested edit '${d.id}': it doesn't name the feedback it edits`);
  }
  collectUnique(record.feedback.map((f) => `${f.submission_id}/${f.criterion_id ?? "overall"}`), "feedback", errors);
  for (const f of record.feedback) check(`feedback '${f.submission_id}/${f.criterion_id ?? "overall"}'`, f.submission_id, f.criterion_id);
  collectUnique(record.approvals.map((a) => a.submission_id), "approval", errors);
  for (const a of record.approvals) known("approval", a.submission_id);
  if (errors.length) fail(ctx, "inconsistent marking record: " + errors.join("; "));
});
export type MarkingRecord = z.output<typeof MarkingRecord>;

export const CONTRACT_TYPES = {
  AssessmentDetails,
  EmbeddedRubric,
  ModuleContext,
  Cohort,
  Rubric,
  Brief,
  Submission,
  OriginalAssessment,
  Quiz,
  QuizAttempt,
  QuizFindingDecisions,
  QuizRecommendations,
  QuizEquivalences,
  QuizNoRubric,
  QuizTextApproval,
  QuizFigureApproval,
  QuizSchemes,
  QuizMarks,
  QuizProposals,
  QuizFeedback,
  AISuggestion,
  ModeratorJudgement,
  SubmissionVerdict,
  SubmissionMark,
  FeedbackDraft,
  Feedback,
  FeedbackGuide,
  SubmissionApproval,
  MarkingRecord,
  ModerationRequest,
  RequestCohort,
  ModerationRecord,
} as const;
export type ContractTypeName = keyof typeof CONTRACT_TYPES;

/** A number as a message quotes it. */
const shown = String;
