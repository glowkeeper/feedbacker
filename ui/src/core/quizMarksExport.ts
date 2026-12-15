/**
 * The educator's marks on a quiz, as tables to open in a spreadsheet or to copy marks from: one row for each student with
 * a column for each question and a total, and one row for each mark with its comment and where it came from (the educator's
 * own entry, or the AI's proposal they accepted). Only the educator's own marks are in them: never the marks the quiz
 * arrived with, never a key, never an AI proposal not accepted. Students are known by their submission ID, unless the
 * educator confirms asking for their external identifiers, which is personal data and is confirmed each time.
 */

import { exportedState, writeExportsTogether } from "./exports.ts";
import type { EducatorMark } from "./models.ts";
import { educatorMarks, loadQuiz, loadQuizAttempts } from "./quizStore.ts";
import { formatNumber } from "./strings.ts";
import { WorkspaceError, type Workspace } from "./workspace.ts";

/** One field of a CSV file: quoted when it needs to be, and a leading character a spreadsheet would run as a formula made harmless. */
function field(value: string | number): string {
  const text = typeof value === "number" ? formatNumber(value) : /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
const line = (values: (string | number)[]) => values.map(field).join(",");

export interface QuizMarksTables {
  /** A row for each student: their marks by question, and the total of those marked. */
  byStudent: string;
  /** A row for each mark given. */
  byResponse: string;
}

/** The tables, for the students named as `name` gives (by default their submission ID). */
export async function quizMarksTables(ws: Workspace, name: (submissionId: string) => string = (id) => id): Promise<QuizMarksTables> {
  const quiz = await loadQuiz(ws);
  if (!quiz) throw new WorkspaceError("import the quiz before exporting its marks");
  const [attempts, marks] = await Promise.all([loadQuizAttempts(ws), educatorMarks(ws, quiz)]);
  const questions = [...quiz.questions].sort((a, b) => a.number - b.number);
  const given = new Map<string, EducatorMark>(marks.map((m) => [`${m.submission_id}/${m.question_id}`, m]));
  const students = [...attempts].sort((a, b) => a.submission_id.localeCompare(b.submission_id));

  const byStudent = [
    line(["Student", ...questions.map((q) => `Question ${q.number}`), "Total marked", "Out of", "Responses marked", "Responses"]),
    ...students.map((a) => {
      const asked = new Map(a.responses.map((r) => [r.question_id, r]));
      const mine = questions.map((q) => (asked.has(q.id) ? given.get(`${a.submission_id}/${q.id}`) : undefined));
      const outOf = questions.reduce((t, q) => t + (asked.has(q.id) ? q.max_mark : 0), 0);
      const marked = mine.filter((m): m is EducatorMark => m !== undefined);
      return line([name(a.submission_id), ...mine.map((m) => (m ? m.mark : "")), marked.reduce((t, m) => t + m.mark, 0), outOf, marked.length, asked.size]);
    }),
  ].join("\n");

  const byResponse = [
    line(["Student", "Question", "Mark", "Out of", "Comment", "Source", "Marked at"]),
    ...students.flatMap((a) =>
      questions.flatMap((q) => {
        const m = given.get(`${a.submission_id}/${q.id}`);
        return m && a.responses.some((r) => r.question_id === q.id)
          ? [line([name(a.submission_id), `Question ${q.number}`, m.mark, q.max_mark, m.comment ?? "", m.from_proposal ? "AI proposal, accepted" : "Educator", m.marked_at])]
          : [];
      }),
    ),
  ].join("\n");
  return { byStudent: `${byStudent}\n`, byResponse: `${byResponse}\n` };
}

/** Write the two tables, all or none. */
export async function exportQuizMarks(ws: Workspace, options: { reidentified?: boolean; confirmed?: boolean } = {}): Promise<{ paths: string[]; students: number }> {
  if (options.reidentified && options.confirmed !== true) {
    throw new WorkspaceError("a table that names the student by their external identifier is personal data; it is made only when you confirm it");
  }
  const external = new Map<string, string>();
  if (options.reidentified) for (const entry of (await ws.readKey()).entries) external.set(entry.submission_id, entry.external_id.trim());
  const name = (id: string) => {
    if (!options.reidentified) return id;
    const found = external.get(id);
    if (!found) throw new WorkspaceError(`the pseudonym key has no identifier for ${id}`); // never a guess, and never a pseudonym where an identifier was asked for
    return found;
  };
  const tables = await quizMarksTables(ws, name);
  const suffix = options.reidentified ? "-reidentified" : ""; // the export list marks a re-identified file as personal data by this
  const paths = await writeExportsTogether(ws, tableFiles(tables, suffix));
  return { paths, students: tables.byStudent.trim().split("\n").length - 1 };
}

const tableFiles = (tables: QuizMarksTables, suffix = ""): [string, string, string][] => [
  [`quiz-marks-by-student${suffix}`, "csv", tables.byStudent],
  [`quiz-marks-by-response${suffix}`, "csv", tables.byResponse],
];

/** Whether the marks tables are written and are what the workspace would write now; "nothing" when the educator has given no marks, so there is nothing to write. */
export async function quizMarksState(ws: Workspace): Promise<"nothing" | "none" | "current" | "stale"> {
  const quiz = await loadQuiz(ws);
  if (!quiz || !(await educatorMarks(ws, quiz)).length) return "nothing";
  return exportedState(ws, tableFiles(await quizMarksTables(ws)));
}
