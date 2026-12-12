/**
 * An online quiz in a workspace: the quiz as `quiz.json` and each student's
 * attempt as `quiz-attempts/<id>.json`, made by importing the Moodle attempt
 * reviews (quizImport.ts). The records hold the students' answers and the
 * quiz's questions and key, so they are private to the workspace.
 */

import { ownerOf } from "./assessment.ts";
import { assembleQuiz, QuizImportError, readAttemptReview, type QuizImportWarning } from "./quizImport.ts";
import { Quiz, QuizAttempt } from "./models.ts";
import { WorkspaceError, type Workspace } from "./workspace.ts";
import type { ByteSource } from "./zip.ts";

export const QUIZ = "quiz.json";
export const QUIZ_ATTEMPTS = "quiz-attempts";
export const quizAttemptPath = (submissionId: string) => `${QUIZ_ATTEMPTS}/${submissionId}.json`;

export interface QuizImportResult {
  quiz: Quiz;
  attempts: QuizAttempt[];
  warnings: QuizImportWarning[];
  /** Files that could not be read, and why; the rest were still imported. */
  failed: [string, string][];
}

/**
 * Import the attempt reviews in `sources` (one PDF for each student, named by the student's ID) as the workspace's quiz.
 * Nothing is written unless at least one file is read; a file that can't be read is reported and the others go ahead.
 */
export async function importQuizReviews(ws: Workspace, sources: ByteSource[], options: { replace?: boolean; now?: Date } = {}): Promise<QuizImportResult> {
  const pdfs = sources.filter((s) => /\.pdf$/i.test(s.name));
  if (!pdfs.length) throw new QuizImportError("Choose the attempt reviews: one PDF for each student, named by the student's ID.");
  if ((await ws.exists(QUIZ)) && !options.replace) throw new WorkspaceError("a quiz is already imported; use replace to import it again");
  const parsed = [];
  const failed: [string, string][] = [];
  for (const source of pdfs) {
    try {
      parsed.push(await readAttemptReview(source.name, await source.read(0, source.size)));
    } catch (err) {
      failed.push([source.name, err instanceof Error ? err.message : String(err)]);
    }
  }
  if (!parsed.length) throw new QuizImportError(`None of the files could be read: ${failed.map(([n, why]) => `${n}: ${why}`).join("; ")}`);
  const assembled = assembleQuiz(parsed, { quizId: "quiz", actor: ownerOf(ws), now: options.now });
  if (options.replace) for (const e of await ws.fs.list(QUIZ_ATTEMPTS).catch(() => [])) if (e.kind === "file") await ws.fs.remove(`${QUIZ_ATTEMPTS}/${e.name}`);
  for (const a of assembled.attempts) await ws.writeJson(quizAttemptPath(a.submission_id), a);
  await ws.writeJson(QUIZ, assembled.quiz); // last: a quiz without its attempts is never left behind
  await ws.secure();
  return { ...assembled, failed };
}

export async function loadQuiz(ws: Workspace): Promise<Quiz | null> {
  if (!(await ws.exists(QUIZ))) return null;
  const parsed = Quiz.safeParse(await ws.readJson(QUIZ));
  if (!parsed.success) throw new WorkspaceError(`${QUIZ} is not a valid record of the quiz`);
  return parsed.data;
}

export async function loadQuizAttempts(ws: Workspace): Promise<QuizAttempt[]> {
  const out: QuizAttempt[] = [];
  for (const e of await ws.fs.list(QUIZ_ATTEMPTS).catch(() => [])) {
    if (e.kind !== "file" || !e.name.endsWith(".json")) continue;
    const parsed = QuizAttempt.safeParse(await ws.readJson(`${QUIZ_ATTEMPTS}/${e.name}`));
    if (!parsed.success) throw new WorkspaceError(`${QUIZ_ATTEMPTS}/${e.name} is not a valid record of an attempt`);
    out.push(parsed.data);
  }
  return out.sort((a, b) => (a.submission_id < b.submission_id ? -1 : 1));
}
