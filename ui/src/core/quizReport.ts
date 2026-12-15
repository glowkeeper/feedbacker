/**
 * The report on a quiz's marking: how marks fell on each question, the corrections the educator recommends, what the
 * report leaves out and why, and the educator's own comments on the quiz's design. It is built from the imported quiz,
 * the checks on its marking (quizChecks.ts) and the educator's recommendations, and rendered as Markdown and Word
 * through the same outline as the moderation summary.
 *
 * - Every number in it is a recommendation, never an amendment: no recorded mark is changed, and the report says so.
 * - The counts of marks are a pattern. The report never says that one version of a question was easier.
 * - Students appear only by submission ID. The quiz's title and the questions' wording are the quiz's own, as the source gives them.
 */

import { acceptedResponses, normalAnswer, type QuizFinding } from "./quizChecks.ts";
import { writeExportsTogether } from "./exports.ts";
import { writeDocx } from "./docxWriter.ts";
import type { AnswerEquivalence, EducatorMark, EquivalenceEvidence, FindingDecision, Quiz, QuizAttempt, QuizNoRubric, QuizQuestion, QuizRecommendations, QuizSchemes, SchemeEvidence } from "./models.ts";
import { formatNumber } from "./strings.ts";
import { toMarkdown, type SummaryBlock } from "./summary.ts";
import { educatorMarks, loadCheckedQuiz } from "./quizStore.ts";
import { EXPORTS, WorkspaceError, type Workspace } from "./workspace.ts";

/** How the marks on a question fell. A response with no mark recorded is counted apart. */
export interface VarianceRow {
  question_id: string;
  question_number: number;
  /** The teaching group's label, or null for everyone who answered. */
  group: string | null;
  students: number;
  full: number;
  partial: number;
  none: number;
  unmarked: number;
}

/** A question's text as one short line. */
const QUESTION_LABEL_LENGTH = 60;
export function questionLabel(q: QuizQuestion): string {
  const letters = [...q.text.replace(/\s+/gu, " ").trim()];
  return `Q${q.number}: ${letters.slice(0, QUESTION_LABEL_LENGTH).join("")}${letters.length > QUESTION_LABEL_LENGTH ? "…" : ""}`;
}

function tally(q: QuizQuestion, marks: (number | null)[], group: string | null): VarianceRow {
  const row: VarianceRow = { question_id: q.id, question_number: q.number, group, students: marks.length, full: 0, partial: 0, none: 0, unmarked: 0 };
  for (const mark of marks) {
    if (mark === null) row.unmarked++;
    else if (mark >= q.max_mark) row.full++;
    else if (mark > 0) row.partial++;
    else row.none++;
  }
  return row;
}

/** For each question: how many scored full, partial and nothing, for everyone, and for each group when more than one group met it. */
export function quizVariance(quiz: Quiz, attempts: QuizAttempt[]): VarianceRow[] {
  const label = new Map(quiz.groups.map((g) => [g.id, g.label]));
  const rows: VarianceRow[] = [];
  const answers = new Map<string, { group: string | null; mark: number | null }[]>();
  for (const a of attempts) {
    for (const r of a.responses) {
      const list = answers.get(r.question_id) ?? [];
      list.push({ group: a.group_id, mark: r.mark });
      answers.set(r.question_id, list);
    }
  }
  for (const q of [...quiz.questions].sort((a, b) => a.number - b.number)) {
    const answered = answers.get(q.id) ?? [];
    rows.push(tally(q, answered.map((r) => r.mark), null));
    const groups = [...new Set(answered.map((r) => r.group).filter((g): g is string => g !== null))];
    if (groups.length < 2) continue;
    for (const g of groups) rows.push(tally(q, answered.filter((r) => r.group === g).map((r) => r.mark), label.get(g) ?? g));
  }
  return rows;
}

const RECOMMENDATIONS_NOT_AMENDMENTS =
  "Every mark in this report is a recommendation, not an amendment. No recorded mark has been changed; the marker decides what is changed.";

export const VARIANCE_IS_A_PATTERN =
  "These counts show how marks fell on each question. A difference between the groups is a pattern to look at, not evidence that one version of a question was easier: the groups sat different versions and may differ in other ways.";

/** What a report like this leaves out, and why. */
const EXCLUSIONS = [
  "Disputed synonyms: answers that are different but might deserve equal credit are for the marker's judgement, and are not recommended for change here unless the educator accepted them as deserving the same credit as the key, or marked them.",
  "Speculative re-marking: a mark is recommended only where this report's checks found an inconsistency, and the educator accepted it.",
  "Retrospective changes to the scoring policy: how marks were meant to be given is not changed, only where marks differ from it.",
];

const mark = (n: number | null) => (n === null ? "none recorded" : formatNumber(n));

function correctionRows(quiz: Quiz, attempts: QuizAttempt[], recommendations: QuizRecommendations | null, allowed: Set<string>): string[][] {
  const questions = new Map(quiz.questions.map((q) => [q.id, q]));
  const rows: string[][] = [];
  for (const c of recommendations?.corrections ?? []) {
    if (!allowed.has(`${c.submission_id}/${c.question_id}`)) throw new WorkspaceError(`the correction of ${c.submission_id}'s response to question '${c.question_id}' is not on an accepted finding: accept the finding again, or take the correction back`);
        const response = attempts.find((a) => a.submission_id === c.submission_id)?.responses.find((r) => r.question_id === c.question_id);
    rows.push([c.submission_id, questionLabel(questions.get(c.question_id)!), mark(response?.mark ?? null), formatNumber(c.proposed_mark), c.reason, response?.page ? String(response.page) : "not recorded"]);
  }
  return rows;
}

interface ReportInput {
  quiz: Quiz;
  attempts: QuizAttempt[];
  findings: QuizFinding[];
  equivalences: AnswerEquivalence[];
  decisions: Map<string, FindingDecision>;
  recommendations: QuizRecommendations | null;
  /** Said by the educator: no rubric was supplied for the quiz. */
  noRubric: QuizNoRubric | null;
  schemes: QuizSchemes | null;
  /** The educator's own marks, where they marked the quiz: a mark that differs from the recorded one is a recommendation too. */
  ownMarks?: EducatorMark[];
}

/** What each kind of finding says, in words. */
export const FINDING_KIND: Record<QuizFinding["kind"], string> = {
  equal_answers_unequal_marks: "Equal answers, different marks",
  key_answer_lost_marks: "Answer matching the key lost marks",
};

function findingRows(questions: Map<string, QuizQuestion>, findings: QuizFinding[], decisions: Map<string, FindingDecision>): string[][] {
  return findings.map((f) => [questionLabel(questions.get(f.question_id)!), FINDING_KIND[f.kind], String(f.compared.length), decisions.get(f.id) ?? "not decided"]);
}

/** Where the educator's own mark differs from the recorded one, and no recommendation already says so: the same schedule, from marking by answer. */
export function ownMarkRows(quiz: Quiz, attempts: QuizAttempt[], ownMarks: EducatorMark[], recommendations: QuizRecommendations | null): string[][] {
  const questions = new Map(quiz.questions.map((q) => [q.id, q]));
  const recommended = new Map((recommendations?.corrections ?? []).map((c) => [`${c.submission_id}/${c.question_id}`, c.proposed_mark]));
  const rows: string[][] = [];
  for (const m of ownMarks) {
    const key = `${m.submission_id}/${m.question_id}`;
    const response = attempts.find((a) => a.submission_id === m.submission_id)?.responses.find((r) => r.question_id === m.question_id);
    // A recommendation already says it, unless the educator has since marked the response differently: then both are shown, and the difference said.
    if (recommended.get(key) === m.mark || !questions.has(m.question_id) || (response?.mark ?? null) === m.mark) continue;
    const earlier = recommended.get(key);
    const why = m.comment?.trim() || (m.from_proposal?.startsWith("proposal:") ? "The educator marked it, accepting the AI's proposed mark." : m.from_proposal ? "The educator accepted this answer as deserving the same credit as the key." : "The educator marked it.");
    const reason = (earlier !== undefined ? `Differs from the ${formatNumber(earlier)} recommended on the checks: the educator has marked it again since. ` : "") + why;
    rows.push([m.submission_id, questionLabel(questions.get(m.question_id)!), mark(response?.mark ?? null), formatNumber(m.mark), reason, response?.page ? String(response.page) : "not recorded"]);
  }
  return rows.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
}

/** The commonest answers that lost marks on each question, from the educator's own marks: the same wrong answer given by two or more students. Essays are left out, as their answers are each a student's own words. */
const COMMON_ERRORS_PER_QUESTION = 5;
function commonErrorRows(quiz: Quiz, attempts: QuizAttempt[], ownMarks: EducatorMark[]): string[][] {
  const given = new Map(ownMarks.map((m) => [`${m.submission_id}/${m.question_id}`, m.mark]));
  const rows: string[][] = [];
  for (const q of [...quiz.questions].sort((a, b) => a.number - b.number)) {
    if (q.type === "essay") continue;
    const found = new Map<string, { answer: string; marks: number[] }>();
    for (const a of attempts) {
      const r = a.responses.find((x) => x.question_id === q.id);
      const own = r ? given.get(`${a.submission_id}/${q.id}`) : undefined;
      if (!r || own === undefined || own >= q.max_mark) continue;
      const normal = normalAnswer(q, r.response ?? "");
      const g = found.get(normal) ?? { answer: r.response?.trim() || "(no answer)", marks: [] };
      g.marks.push(own);
      found.set(normal, g);
    }
    [...found.values()]
      .filter((g) => g.marks.length >= 2)
      .sort((a, b) => b.marks.length - a.marks.length || a.answer.localeCompare(b.answer))
      .slice(0, COMMON_ERRORS_PER_QUESTION)
      .forEach((g) => {
        const lo = Math.min(...g.marks);
        const hi = Math.max(...g.marks);
        rows.push([questionLabel(q), q.key?.trim() || "no key recorded", g.answer, String(g.marks.length), lo === hi ? formatNumber(lo) : `${formatNumber(lo)} to ${formatNumber(hi)}`]);
      });
  }
  return rows;
}

const BANDS: [string, number][] = [["70+", 70], ["60–69", 60], ["50–59", 50], ["40–49", 40], ["0–39", 0]];
const bandOf = (percent: number) => BANDS.find(([, lowest]) => percent >= lowest)![0];
const oneDecimal = (n: number) => Math.round(n * 10) / 10;

/** Each student's total over the questions in their version of the quiz, as a percentage: as recorded, and with the educator's own mark wherever they gave one. */
function studentTotals(quiz: Quiz, attempts: QuizAttempt[], ownMarks: EducatorMark[]) {
  const maxOf = new Map(quiz.questions.map((q) => [q.id, q.max_mark]));
  const own = new Map(ownMarks.map((m) => [`${m.submission_id}/${m.question_id}`, m.mark]));
  return attempts.map((a) => {
    let out = 0;
    let first = 0;
    let moderated = 0;
    for (const r of a.responses) {
      const max = maxOf.get(r.question_id);
      if (max === undefined) continue;
      out += max;
      first += r.mark ?? 0;
      moderated += own.get(`${a.submission_id}/${r.question_id}`) ?? r.mark ?? 0;
    }
    const percent = (n: number) => (out ? oneDecimal((n / out) * 100) : 0);
    return { submission_id: a.submission_id, group: a.group_id ?? null, first: percent(first), moderated: percent(moderated) };
  });
}

const mean = (values: number[]) => (values.length ? oneDecimal(values.reduce((s, v) => s + v, 0) / values.length) : 0);

/** The totals and the grade bands, for the moderation form's table of marks, and a summary for each group that sat a version of the quiz. */
function totalsBlocks(quiz: Quiz, attempts: QuizAttempt[], ownMarks: EducatorMark[]): SummaryBlock[] {
  const totals = studentTotals(quiz, attempts, ownMarks);
  if (!totals.length) return [];
  const changed = totals.filter((t) => t.moderated !== t.first).sort((a, b) => a.submission_id.localeCompare(b.submission_id));
  const labels = new Map(quiz.groups.map((g) => [g.id, g.label]));
  const groups = [...new Set(totals.map((t) => t.group))];
  const maxOf = new Map(quiz.questions.map((q) => [q.id, q.max_mark]));
  const share = (ids: Set<string | null>, test: (mark: number, max: number) => boolean) => {
    const rows = attempts.filter((a) => ids.has(a.group_id ?? null)).flatMap((a) => a.responses.filter((r) => maxOf.has(r.question_id)));
    return rows.length ? `${Math.round((rows.filter((r) => test(r.mark ?? 0, maxOf.get(r.question_id)!)).length / rows.length) * 100)}%` : "none";
  };
  return [
    { kind: "heading", level: 2, text: "Totals and grade bands" },
    { kind: "paragraph", lines: [["A student's total is their marks over all the questions in their version of the quiz, as a percentage; a question they left unanswered counts as no marks. \"With the educator's marks\" uses the educator's own mark wherever they gave one, and the recorded mark everywhere else. The quiz is only part of the module's mark, so these are percentages of the quiz."]] },
    {
      kind: "table",
      caption: "Students in each grade band, as recorded and with the educator's own marks",
      head: ["Band", "As recorded", "With the educator's marks"],
      rows: BANDS.map(([band]) => [band, String(totals.filter((t) => bandOf(t.first) === band).length), String(totals.filter((t) => bandOf(t.moderated) === band).length)]),
    },
    changed.length
      ? {
          kind: "table",
          caption: "Students whose total changes with the educator's own marks",
          head: ["Student", "Group", "As recorded (%)", "With the educator's marks (%)", "Change", "Band"],
          rows: changed.map((t) => [t.submission_id, t.group ? (labels.get(t.group) ?? t.group) : "All", String(t.first), String(t.moderated), `${t.moderated > t.first ? "+" : ""}${oneDecimal(t.moderated - t.first)}`, bandOf(t.first) === bandOf(t.moderated) ? "same band" : `${bandOf(t.first)} to ${bandOf(t.moderated)}`]),
        }
      : { kind: "paragraph", lines: [["No student's total changes with the educator's own marks, or none has been marked yet."]] },
    {
      kind: "table",
      caption: "Each group that sat a version of the quiz",
      head: ["Group", "Students", "Mean as recorded (%)", "Mean with the educator's marks (%)", "Responses with full marks", "Responses with partial marks", "Responses with no marks"],
      rows: groups.map((g) => {
        const these = totals.filter((t) => t.group === g);
        const ids = new Set([g]);
        return [g ? (labels.get(g) ?? g) : "All", String(these.length), String(mean(these.map((t) => t.first))), String(mean(these.map((t) => t.moderated))), share(ids, (m, max) => m >= max), share(ids, (m, max) => m > 0 && m < max), share(ids, (m) => m <= 0)];
      }),
    },
  ];
}

/** How many of the responses that lost marks have a comment from the original marker, for each question. */
function markerCommentRows(quiz: Quiz, attempts: QuizAttempt[]): string[][] {
  const rows: string[][] = [];
  for (const q of [...quiz.questions].sort((a, b) => a.number - b.number)) {
    const lost = attempts.flatMap((a) => a.responses.filter((r) => r.question_id === q.id && r.mark != null && r.mark < q.max_mark));
    if (!lost.length) continue;
    const commented = lost.filter((r) => r.comment?.trim()).length;
    rows.push([questionLabel(q), String(lost.length), String(commented), String(lost.length - commented)]);
  }
  return rows;
}

const AGREE: Record<string, string> = { yes: "Yes", broadly: "Broadly", partly: "Partly", no: "No" };

/** What the AI says it relied on, in words. */
export const EQUIVALENCE_EVIDENCE: Record<EquivalenceEvidence, string> = { key: "the key", question_wording: "the question's wording", scheme: "the scheme", answer_wording: "the answers' wording" };

/** How an answer is said where the AI's suggestions are shown, on the screen and in the report: the key is said to be the key. */
export const answerWords = (a: AnswerEquivalence["answers"][number]) => (a.normal === null ? `the key (${a.sent})` : a.sent);
/** What the AI says the marks and comments of a suggested scheme don't make clear. */
export const notClearWords = (s: { not_clear?: string | null }) => s.not_clear?.trim() || "nothing";

function equivalenceRows(questions: Map<string, QuizQuestion>, equivalences: AnswerEquivalence[], decisions: Map<string, FindingDecision>): string[][] {
  return equivalences.map((e) => [questionLabel(questions.get(e.question_id)!), e.answers.map(answerWords).join("; "), e.reason, e.evidence.map((x) => EQUIVALENCE_EVIDENCE[x]).join(", "), decisions.get(e.id) ?? "not decided"]);
}

export const SCHEMES_ARE_SUGGESTIONS =
  "These schemes are the AI's suggestions, worked back from the marks and comments the marker gave. They are not what the marker used. A scheme is the scheme for a question only where the educator adopted it, and none is shown to students.";

export const SCHEME_EVIDENCE_WORDS: Record<SchemeEvidence, string> = { key: "the key", question_wording: "the question's wording", marks_given: "the marks given", marker_comments: "the marker's comments", answer_wording: "the answers' wording" };

function schemeRows(questions: Map<string, QuizQuestion>, schemes: QuizSchemes): string[][] {
  const adopted = new Map(schemes.adopted.map((a) => [a.question_id, a]));
  return schemes.suggestions
    .filter((s) => questions.has(s.question_id))
    .sort((a, b) => questions.get(a.question_id)!.number - questions.get(b.question_id)!.number)
    .map((s) => {
      const taken = adopted.get(s.question_id);
      const status = !taken ? "not adopted" : taken.edited ? "adopted, with the educator's changes" : "adopted";
      return [questionLabel(questions.get(s.question_id)!), (taken?.text ?? s.text).replace(/\s+/gu, " "), status, s.evidence.map((x) => SCHEME_EVIDENCE_WORDS[x]).join(", "), notClearWords(s)];
    });
}

/** What the report says about the rubric: that none was supplied, if the educator said so, and the schemes the AI suggested in its place. */
function rubricBlocks(questions: Map<string, QuizQuestion>, noRubric: QuizNoRubric | null, schemes: QuizSchemes | null): SummaryBlock[] {
  if (!noRubric) return [];
  const rows = schemes ? schemeRows(questions, schemes) : [];
  return [
    { kind: "heading", level: 2, text: "No rubric was supplied" },
    { kind: "paragraph", lines: [["No rubric was supplied for this quiz, so its marks were not checked against one. The checks in this report compare the marks given to answers that are equal, and to the key."]] },
    ...(noRubric.note?.trim() ? [{ kind: "paragraph", lines: [[`The educator's note: ${noRubric.note.trim()}`]] } as SummaryBlock] : []),
    rows.length
      ? { kind: "table", caption: "Marking schemes the AI suggested, and whether the educator adopted each", head: ["Question", "Scheme", "Status", "Relied on", "What is unclear"], rows }
      : { kind: "paragraph", lines: [["No marking scheme has been suggested."]] },
    ...(rows.length ? [{ kind: "paragraph", lines: [[SCHEMES_ARE_SUGGESTIONS]] } as SummaryBlock] : []),
  ];
}

/** The report's outline. Throws if a recommended correction is not on an accepted finding. */
export function quizReportBlocks(input: ReportInput): SummaryBlock[] {
  const { quiz, attempts, findings, equivalences, decisions, recommendations, noRubric, schemes } = input;
  const corrections = correctionRows(quiz, attempts, recommendations, acceptedResponses(findings, decisions));
  const own = ownMarkRows(quiz, attempts, input.ownMarks ?? [], recommendations);
  const errors = commonErrorRows(quiz, attempts, input.ownMarks ?? []);
  const markers = markerCommentRows(quiz, attempts);
  const comments = recommendations?.design_comments?.trim();
  const variance = quizVariance(quiz, attempts);
  const questions = new Map(quiz.questions.map((q) => [q.id, q]));
  return [
    { kind: "heading", level: 1, text: `Moderation of the quiz: ${quiz.title}` },
    { kind: "paragraph", lines: [[RECOMMENDATIONS_NOT_AMENDMENTS]] },
    { kind: "heading", level: 2, text: "The moderator's judgement" },
    {
      kind: "table",
      caption: "As the moderation form asks",
      head: ["Question", "Answer"],
      rows: [
        ["Does the moderator agree with the marks awarded?", recommendations?.marks_agreement ? AGREE[recommendations.marks_agreement] : "Not stated"],
        ["Is the moderator content with the quality of the feedback provided?", recommendations?.feedback_agreement ? AGREE[recommendations.feedback_agreement] : "Not stated"],
      ],
    },
    ...rubricBlocks(questions, noRubric, schemes),
    { kind: "heading", level: 2, text: "How marks fell on each question" },
    { kind: "paragraph", lines: [[VARIANCE_IS_A_PATTERN]] },
    {
      kind: "table",
      caption: "Marks on each question, for everyone and for each group that met it",
      head: ["Question", "Group", "Responses", "Full marks", "Partial marks", "No marks", "Not marked"],
      rows: variance.map((v) => [questionLabel(questions.get(v.question_id)!), v.group ?? "All", String(v.students), String(v.full), String(v.partial), String(v.none), String(v.unmarked)]),
    },
    ...totalsBlocks(quiz, attempts, input.ownMarks ?? []),
    { kind: "heading", level: 2, text: "Recommended corrections" },
    corrections.length
      ? { kind: "table", caption: "Corrections recommended, each on a finding the educator accepted", head: ["Student", "Question", "Recorded mark", "Proposed mark", "Reason", "Source page"], rows: corrections }
      : { kind: "paragraph", lines: [[own.length ? "No corrections are recommended on the checks' findings." : "No corrections are recommended."]] },
    ...(own.length
      ? [
          { kind: "paragraph", lines: [["Where the educator marked the answers themselves, the marks that differ from the recorded ones are recommended too."]] } as SummaryBlock,
          { kind: "table", caption: "Corrections recommended from the educator's own marking", head: ["Student", "Question", "Recorded mark", "Proposed mark", "Reason", "Source page"], rows: own } as SummaryBlock,
        ]
      : []),
    { kind: "heading", level: 2, text: "Common errors" },
    errors.length
      ? { kind: "table", caption: `The commonest answers that lost marks, from the educator's own marking: an answer given by two or more students, up to ${COMMON_ERRORS_PER_QUESTION} for each question`, head: ["Question", "Key", "Answer", "Students", "Educator's mark"], rows: errors }
      : { kind: "paragraph", lines: [["No answer that lost marks was given by two or more students in the educator's own marking, or none has been marked yet."]] },
    { kind: "heading", level: 2, text: "The original marker's comments" },
    markers.length
      ? { kind: "table", caption: "Responses that lost marks, and whether the original marker commented on them", head: ["Question", "Responses that lost marks", "With a comment", "Without a comment"], rows: markers }
      : { kind: "paragraph", lines: [["No response lost marks."]] },
    { kind: "heading", level: 2, text: "What the checks found" },
    findings.length
      ? { kind: "table", caption: "Findings, and the educator's decision on each", head: ["Question", "Finding", "Answers compared", "Decision"], rows: findingRows(questions, findings, decisions) }
      : { kind: "paragraph", lines: [["The checks found nothing to look at."]] },
    { kind: "heading", level: 2, text: "What the AI suggested about answers" },
    equivalences.length
      ? { kind: "table", caption: "Different answers the AI suggested may deserve the same credit, and the educator's decision on each", head: ["Question", "Answers compared", "Reason", "Relied on", "Decision"], rows: equivalenceRows(questions, equivalences, decisions) }
      : { kind: "paragraph", lines: [["No suggestions from the AI are recorded."]] },
    { kind: "heading", level: 2, text: "What this report leaves out" },
    { kind: "list", items: EXCLUSIONS },
    { kind: "heading", level: 2, text: "The moderator's comments on the design of the quiz" },
    { kind: "paragraph", lines: (comments ? comments.split(/\r?\n/u) : ["None recorded."]).map((line) => [line]) },
  ];
}

export interface JudgementSuggestion {
  marks: { value: "yes" | "broadly" | "no"; reason: string };
  feedback: { value: "yes" | "partly" | "no"; reason: string };
}

const MANUALLY_MARKED = new Set(["short_answer", "fill_blanks", "essay"]);
const percentOf = (part: number, whole: number) => (whole ? Math.round((part / whole) * 100) : 0);

/**
 * What the moderation so far suggests the moderator's two answers on the form should be, with the figures behind each. The moderator
 * decides: this only says what the evidence in the report points to. Marks: how much of the marking the report recommends changing
 * (under 2% of responses: yes; under 10%: broadly; more: no). Feedback: how many of the responses to written-answer questions that lost
 * marks have a comment from the marker (at least 75%: yes; at least 25%: partly; fewer: no); it can't say whether the comments are good.
 */
export function judgementSuggestion(input: ReportInput): JudgementSuggestion {
  const { quiz, attempts, findings, decisions, recommendations } = input;
  // A response counts once, however many rows of the report say something about it.
  const changed = new Set([...correctionRows(quiz, attempts, recommendations, acceptedResponses(findings, decisions)), ...ownMarkRows(quiz, attempts, input.ownMarks ?? [], recommendations)].map((row) => `${row[0]}/${row[1]}`));
  const corrections = changed.size;
  const responses = attempts.reduce((n, a) => n + a.responses.length, 0);
  const share = percentOf(corrections, responses);
  const totals = studentTotals(quiz, attempts, input.ownMarks ?? []);
  const bandChanges = totals.filter((t) => bandOf(t.first) !== bandOf(t.moderated)).length;
  const marks = corrections / Math.max(responses, 1) < 0.02 ? "yes" : corrections / Math.max(responses, 1) < 0.1 ? "broadly" : "no";
  const types = new Map(quiz.questions.map((q) => [q.id, q]));
  const lost = attempts.flatMap((a) => a.responses.filter((r) => {
    const q = types.get(r.question_id);
    return q && MANUALLY_MARKED.has(q.type) && r.mark != null && r.mark < q.max_mark;
  }));
  const commented = lost.filter((r) => r.comment?.trim()).length;
  const covered = lost.length ? commented / lost.length : 1;
  const feedback = covered >= 0.75 ? "yes" : covered >= 0.25 ? "partly" : "no";
  return {
    marks: { value: marks, reason: `The report recommends changing ${corrections} of ${responses} responses (${share}%), and ${bandChanges} ${bandChanges === 1 ? "student's total changes" : "students' totals change"} band.` },
    feedback: { value: feedback, reason: lost.length ? `The original marker commented on ${commented} of ${lost.length} responses to written-answer questions that lost marks (${percentOf(commented, lost.length)}%). This counts comments; it can't say whether they are good.` : "No response to a written-answer question lost marks." },
  };
}

/** The suggestion for the moderator's judgement, from what the workspace holds now. */
export async function quizJudgementSuggestion(ws: Workspace): Promise<JudgementSuggestion> {
  const { quiz, attempts, checks, equivalences, decisions, recommendations, noRubric, schemes } = await loadCheckedQuiz(ws);
  return judgementSuggestion({ quiz, attempts, findings: checks.findings, equivalences, decisions, recommendations, noRubric, schemes, ownMarks: await educatorMarks(ws, quiz) });
}

/** Export the report as Markdown and Word into `exports/`, both or neither. */
/** The report as it would be exported now, to read before (or after) exporting it. */
export const quizReportPreview = (ws: Workspace): Promise<SummaryBlock[]> => currentReportBlocks(ws);

async function currentReportBlocks(ws: Workspace): Promise<SummaryBlock[]> {
  const { quiz, attempts, checks, equivalences, decisions, recommendations, noRubric, schemes } = await loadCheckedQuiz(ws);
  return quizReportBlocks({ quiz, attempts, findings: checks.findings, equivalences, decisions, recommendations, noRubric, schemes, ownMarks: await educatorMarks(ws, quiz) });
}

/** Whether the report has been exported ("none"), and whether the exported one is the report the workspace would give now ("current") or has fallen behind it ("stale"). */
export async function quizReportState(ws: Workspace): Promise<"none" | "current" | "stale"> {
  const written = await ws.fs.readText(`${EXPORTS}/quiz-report.feedbacker-export.md`);
  const word = await ws.fs.readBytes(`${EXPORTS}/quiz-report.feedbacker-export.docx`);
  if (written === null && word === null) return "none";
  // Both files are the report: one missing is a report that needs exporting again.
  if (written === null || word === null) return "stale";
  return written === toMarkdown(await currentReportBlocks(ws)) ? "current" : "stale";
}

export async function exportQuizReport(ws: Workspace): Promise<{ paths: string[]; blocks: SummaryBlock[] }> {
  const blocks = await currentReportBlocks(ws);
  const title = blocks[0].kind === "heading" ? blocks[0].text : "Quiz report";
  const paths = await writeExportsTogether(ws, [
    ["quiz-report", "md", toMarkdown(blocks)],
    ["quiz-report", "docx", writeDocx(blocks, title)],
  ]);
  return { paths, blocks };
}
