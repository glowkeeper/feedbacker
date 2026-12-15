/**
 * A feedback sheet for each student on a quiz (ADR 0017), as Markdown and Word: for each question they answered, their
 * answer, the marks, and the feedback. It holds the educator's own marks and approved feedback and, when the quiz is
 * being moderated, the original marker's marks and comments beside them, each labelled for what it is. Nothing a
 * student isn't to see is in it: never a key, never an AI draft the educator hasn't approved, never another student.
 *
 * Students are known by their submission ID, as in every other export. A sheet with the external identifier in its name
 * and heading (which is personal data, like the re-identified summary) is made only when the educator confirms, each time.
 */

import { writeDocx } from "./docxWriter.ts";
import type { EducatorMark, Quiz, QuizAttempt, QuizFeedbackItem, QuizQuestion } from "./models.ts";
import { REIDENTIFIED_NOTICE } from "./reidentify.ts";
import { exportedState, writeExportsTogether } from "./exports.ts";
import { educatorMarks, feedbackOf, loadQuiz, loadQuizAttempts } from "./quizStore.ts";
import { formatNumber } from "./strings.ts";
import { toMarkdown, type SummaryBlock } from "./summary.ts";
import { WorkspaceError, type Workspace } from "./workspace.ts";

/** Everything a sheet is made from. */
export interface StudentSheetInput {
  quiz: Quiz;
  attempt: QuizAttempt;
  marks: EducatorMark[];
  feedback: QuizFeedbackItem[];
  /** Whose marks the imported ones are: the original marker's when moderating, Moodle's own marking when the quiz is being marked. Defaults to the original marker. */
  imported?: ImportedMarks;
}

/** How the marks that came with the quiz are named on a sheet. */
export interface ImportedMarks {
  total: string;
  mark: string;
  comment: string;
}
export const ORIGINAL_MARKER: ImportedMarks = { total: "Original marker", mark: "Original marker's mark", comment: "Original marker's comment" };
export const MOODLE_MARKING: ImportedMarks = { total: "Moodle's automatic marking", mark: "Moodle's automatic mark", comment: "Moodle's comment" };
const EDUCATOR = "Educator";
const sum = (marks: number[]) => marks.reduce((total, m) => total + m, 0);

/** The original marker's total, and how many responses it is of when some were left unmarked. */
function markerTotal(rows: { response: QuizAttempt["responses"][number] }[], worth: number, label: string): string {
  const marked = rows.flatMap((r) => (r.response.mark === null ? [] : [r.response.mark]));
  const total = `${label}: ${formatNumber(sum(marked))} out of ${formatNumber(worth)}`;
  return marked.length === rows.length ? `${total}.` : `${total} (${marked.length} of ${rows.length} responses marked).`;
}

/** The educator's total, once every response is marked; until then, how far the marking has got. */
function educatorTotal(rows: { question: QuizQuestion }[], own: Map<string, EducatorMark>, worth: number): string {
  const marked = rows.filter((r) => own.has(r.question.id));
  if (marked.length < rows.length) return `${EDUCATOR}: marking is not finished (${marked.length} of ${rows.length} responses marked).`;
  return `${EDUCATOR}: ${formatNumber(sum(marked.map((r) => own.get(r.question.id)!.mark)))} out of ${formatNumber(worth)}.`;
}

/** The sheet's outline, for one student, under the name the file is known by. */
export function studentSheetBlocks({ quiz, attempt, marks, feedback, imported = ORIGINAL_MARKER }: StudentSheetInput, name: string): SummaryBlock[] {
  const own = new Map(marks.filter((m) => m.submission_id === attempt.submission_id).map((m) => [m.question_id, m]));
  const approved = new Map(feedback.filter((f) => f.submission_id === attempt.submission_id && f.approved).map((f) => [f.question_id, f.text]));
  const rows = attempt.responses
    .map((response) => ({ response, question: quiz.questions.find((q) => q.id === response.question_id) }))
    .filter((r): r is { response: QuizAttempt["responses"][number]; question: QuizQuestion } => r.question !== undefined)
    .sort((a, b) => a.question.number - b.question.number);
  const hasMarker = rows.some((r) => r.response.mark !== null);
  const hasEducator = own.size > 0;
  const worth = sum(rows.map((r) => r.question.max_mark));
  const mark = (n: number | null | undefined) => (n === null || n === undefined ? "not marked" : formatNumber(n));
  const totals = [
    ...(hasMarker ? [markerTotal(rows, worth, imported.total)] : []),
    ...(hasEducator ? [educatorTotal(rows, own, worth)] : []),
  ];
  return [
    { kind: "heading", level: 1, text: `Feedback on the quiz: ${quiz.title}` },
    { kind: "paragraph", lines: [[`Student ${name}`]] },
    { kind: "heading", level: 2, text: "Marks" },
    {
      kind: "table",
      caption: "Marks on each question",
      head: ["Question", ...(hasMarker ? [imported.mark] : []), ...(hasEducator ? [`${EDUCATOR}'s mark`] : []), "Out of"],
      rows: rows.map((r) => [`Question ${r.question.number}`, ...(hasMarker ? [mark(r.response.mark)] : []), ...(hasEducator ? [mark(own.get(r.question.id)?.mark)] : []), formatNumber(r.question.max_mark)]),
    },
    { kind: "paragraph", lines: totals.length ? totals.map((t) => [t]) : [["No marks have been recorded yet."]] },
    ...rows.flatMap(({ response, question }): SummaryBlock[] => {
      const markers = response.comment?.trim();
      const educators = own.get(question.id)?.comment?.trim();
      const comments = [
        ...(markers ? [`${imported.comment}: ${markers}`] : []),
        ...(educators ? [`${EDUCATOR}'s comment: ${educators}`] : []),
        ...(approved.has(question.id) ? [`Feedback: ${approved.get(question.id)}`] : []),
      ];
      return [
        { kind: "heading", level: 2, text: `Question ${question.number}` },
        { kind: "paragraph", lines: [[question.text.replace(/\s+/gu, " ").trim()]] },
        { kind: "paragraph", lines: [[`Your answer: ${response.response?.trim() || "(no answer)"}`]] },
        ...(comments.length ? [{ kind: "paragraph", lines: comments.map((c) => [c]) } as SummaryBlock] : []),
      ];
    }),
  ];
}

/** The same sheet, titled and labelled as holding the student's external identifier. */
export function reidentifiedSheetBlocks(blocks: SummaryBlock[]): SummaryBlock[] {
  const [title, ...rest] = blocks;
  return [title, { kind: "paragraph", lines: [[REIDENTIFIED_NOTICE]] }, ...rest];
}

/** A name safe in a file's name: an identifier as written, with anything else made an underscore. */
const fileSafe = (text: string) => text.replace(/[^\p{L}\p{N}._-]/gu, "_");

/** What a sheet is written as, for each student: the file's name, its Markdown, and its Word file made when it is wanted (making one takes a moment). */
async function sheetFiles(ws: Workspace, options: { reidentified?: boolean }) {
  const quiz = await loadQuiz(ws);
  if (!quiz) throw new WorkspaceError("import the quiz before writing its feedback sheets");
  const [attempts, marks, feedback] = await Promise.all([loadQuizAttempts(ws), educatorMarks(ws, quiz), feedbackOf(ws, quiz)]);
  const external = new Map<string, string>();
  if (options.reidentified) {
    for (const entry of (await ws.readKey()).entries) external.set(entry.submission_id, entry.external_id.trim());
  }
  const named = attempts.map((attempt) => {
    const name = options.reidentified ? external.get(attempt.submission_id) : attempt.submission_id;
    if (!name) throw new WorkspaceError(`the pseudonym key has no identifier for ${attempt.submission_id}`); // never a guess, and never a pseudonym where an identifier was asked for
    return { attempt, name };
  });
  if (new Set(named.map((n) => fileSafe(n.name).normalize("NFC").toLowerCase())).size !== named.length) throw new WorkspaceError("two students' sheets would have the same file name (a file system may treat names that differ only in capitals as the same); name them differently first");
  const imported = ws.manifest.workspace_type === "marking" ? MOODLE_MARKING : ORIGINAL_MARKER;
  return named.map(({ attempt, name }) => {
    const plain = studentSheetBlocks({ quiz, attempt, marks, feedback, imported }, name);
    const blocks = options.reidentified ? reidentifiedSheetBlocks(plain) : plain;
    const file = `quiz-feedback-${fileSafe(name)}${options.reidentified ? "-reidentified" : ""}`; // the export list marks a re-identified file as personal data by this
    return { file, id: attempt.submission_id, blocks, markdown: toMarkdown(blocks), word: () => writeDocx(blocks, `Feedback on the quiz: ${quiz.title}`) };
  });
}

/** What one student's sheet would say now, to read before it is written. */
export async function quizSheetPreview(ws: Workspace, submissionId: string): Promise<SummaryBlock[]> {
  const sheet = (await sheetFiles(ws, {})).find((s) => s.id === submissionId);
  if (!sheet) throw new WorkspaceError(`no student ${submissionId} in the quiz`);
  return sheet.blocks;
}

/** Whether the students' sheets are written, and are what the workspace would write now. */
export async function quizSheetsState(ws: Workspace): Promise<"none" | "current" | "stale"> {
  const sheets = await sheetFiles(ws, {});
  return exportedState(ws, sheets.flatMap((s): [string, string, string | Uint8Array][] => [[s.file, "md", s.markdown], [s.file, "docx", new Uint8Array()]]));
}

/**
 * Write a sheet for each student who made an attempt, as Markdown and Word, all or none. The students are named by
 * their submission IDs, unless `reidentified` is asked for, which restores their external identifiers from the pseudonym
 * key and must be confirmed each time. Only feedback the educator approved is in a sheet.
 */
export async function exportQuizStudentFiles(ws: Workspace, options: { reidentified?: boolean; confirmed?: boolean } = {}): Promise<{ paths: string[]; students: number }> {
  if (options.reidentified && options.confirmed !== true) {
    throw new WorkspaceError("a sheet that names the student by their external identifier is personal data; it is made only when you confirm it");
  }
  const sheets = await sheetFiles(ws, options);
  const files = sheets.flatMap((s): [string, string, string | Uint8Array][] => [[s.file, "md", s.markdown], [s.file, "docx", s.word()]]);
  return { paths: await writeExportsTogether(ws, files), students: sheets.length };
}
