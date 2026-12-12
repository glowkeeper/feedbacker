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

import { acceptedResponses, type QuizFinding } from "./quizChecks.ts";
import { writeExportsTogether } from "./exports.ts";
import { writeDocx } from "./docxWriter.ts";
import type { AnswerEquivalence, EquivalenceEvidence, FindingDecision, Quiz, QuizAttempt, QuizNoRubric, QuizQuestion, QuizRecommendations, QuizSchemes, SchemeEvidence } from "./models.ts";
import { formatNumber } from "./strings.ts";
import { toMarkdown, type SummaryBlock } from "./summary.ts";
import { loadCheckedQuiz } from "./quizStore.ts";
import { WorkspaceError, type Workspace } from "./workspace.ts";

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
  "Disputed synonyms: answers that are different but might deserve equal credit are for the marker's judgement, and are not recommended for change here.",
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
}

/** What each kind of finding says, in words. */
export const FINDING_KIND: Record<QuizFinding["kind"], string> = {
  equal_answers_unequal_marks: "Equal answers, different marks",
  key_answer_lost_marks: "Answer matching the key lost marks",
};

function findingRows(questions: Map<string, QuizQuestion>, findings: QuizFinding[], decisions: Map<string, FindingDecision>): string[][] {
  return findings.map((f) => [questionLabel(questions.get(f.question_id)!), FINDING_KIND[f.kind], String(f.compared.length), decisions.get(f.id) ?? "not decided"]);
}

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
  const comments = recommendations?.design_comments?.trim();
  const variance = quizVariance(quiz, attempts);
  const questions = new Map(quiz.questions.map((q) => [q.id, q]));
  return [
    { kind: "heading", level: 1, text: `Moderation of the quiz: ${quiz.title}` },
    { kind: "paragraph", lines: [[RECOMMENDATIONS_NOT_AMENDMENTS]] },
    ...rubricBlocks(questions, noRubric, schemes),
    { kind: "heading", level: 2, text: "How marks fell on each question" },
    { kind: "paragraph", lines: [[VARIANCE_IS_A_PATTERN]] },
    {
      kind: "table",
      caption: "Marks on each question, for everyone and for each group that met it",
      head: ["Question", "Group", "Responses", "Full marks", "Partial marks", "No marks", "Not marked"],
      rows: variance.map((v) => [questionLabel(questions.get(v.question_id)!), v.group ?? "All", String(v.students), String(v.full), String(v.partial), String(v.none), String(v.unmarked)]),
    },
    { kind: "heading", level: 2, text: "Recommended corrections" },
    corrections.length
      ? { kind: "table", caption: "Corrections recommended, each on a finding the educator accepted", head: ["Student", "Question", "Recorded mark", "Proposed mark", "Reason", "Source page"], rows: corrections }
      : { kind: "paragraph", lines: [["No corrections are recommended."]] },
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

/** Export the report as Markdown and Word into `exports/`, both or neither. */
export async function exportQuizReport(ws: Workspace): Promise<{ paths: string[]; blocks: SummaryBlock[] }> {
  const { quiz, attempts, checks, equivalences, decisions, recommendations, noRubric, schemes } = await loadCheckedQuiz(ws);
  const blocks = quizReportBlocks({ quiz, attempts, findings: checks.findings, equivalences, decisions, recommendations, noRubric, schemes });
  const title = blocks[0].kind === "heading" ? blocks[0].text : quiz.title;
  const paths = await writeExportsTogether(ws, [
    ["quiz-report", "md", toMarkdown(blocks)],
    ["quiz-report", "docx", writeDocx(blocks, title)],
  ]);
  return { paths, blocks };
}
