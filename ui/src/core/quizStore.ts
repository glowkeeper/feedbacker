/**
 * An online quiz in a workspace: the quiz as `quiz.json` and each student's
 * attempt as `quiz-attempts/<id>.json`, made by importing the Moodle attempt
 * reviews (quizImport.ts). The records hold the students' answers and the
 * quiz's questions and key, so they are private to the workspace.
 */

import { ownerOf } from "./assessment.ts";
import { isExternalId, pseudonymFor } from "./request.ts";
import { assembleQuiz, QuizImportError, readAttemptReview, type QuizImportWarning } from "./quizImport.ts";
import { Quiz, QuizAttempt } from "./models.ts";
import { byExternalId, withEntries, WorkspaceError, type KeyEntry, type Workspace } from "./workspace.ts";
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
      const attempt = await readAttemptReview(source.name, await source.read(0, source.size));
      if (!isExternalId(attempt.submission_id)) throw new QuizImportError(`'${source.name}' is not named by a student ID (letters and digits only)`);
      parsed.push(attempt);
    } catch (err) {
      failed.push([source.name, err instanceof Error ? err.message : String(err)]);
    }
  }
  if (!parsed.length) throw new QuizImportError(`None of the files could be read: ${failed.map(([n, why]) => `${n}: ${why}`).join("; ")}`);

  // A student's ID is read from the file name and goes only into the pseudonym key, as for a cohort or a sample;
  // the records carry the submission ID, which is the same for the student's essay or report in this workspace.
  const key = await ws.readKey();
  const entries: KeyEntry[] = [...key.entries];
  for (const attempt of parsed) {
    const external = attempt.submission_id;
    let entry = byExternalId(key, external) ?? entries.find((e) => e.external_id === external);
    if (!entry) {
      entry = { submission_id: `sub-${String(entries.length + 1).padStart(3, "0")}`, pseudonym: pseudonymFor(entries.length), external_id: external, platform_id: null, names: [], source_files: {} };
      entries.push(entry);
    }
    attempt.submission_id = entry.submission_id;
  }
  const assembled = assembleQuiz(parsed, { quizId: "quiz", actor: ownerOf(ws), now: options.now });
  if (entries.length !== key.entries.length) await ws.writeKey(withEntries(key, entries)); // the key only gains information

  // The previous quiz is kept until the new one is written, and put back if writing it fails.
  const previous = { quiz: await ws.exists(QUIZ) ? await ws.readJson(QUIZ) : null, attempts: new Map<string, unknown>() };
  for (const e of await ws.fs.list(QUIZ_ATTEMPTS).catch(() => [])) if (e.kind === "file") previous.attempts.set(e.name, await ws.readJson(`${QUIZ_ATTEMPTS}/${e.name}`));
  try {
    for (const a of assembled.attempts) await ws.writeJson(quizAttemptPath(a.submission_id), a);
    await ws.writeJson(QUIZ, assembled.quiz); // last: a quiz without its attempts is never left behind
    const wanted = new Set(assembled.attempts.map((a) => `${a.submission_id}.json`));
    for (const name of previous.attempts.keys()) if (!wanted.has(name)) await ws.fs.remove(`${QUIZ_ATTEMPTS}/${name}`);
  } catch (err) {
    const undo: Promise<unknown>[] = [];
    for (const a of assembled.attempts) {
      const old = previous.attempts.get(`${a.submission_id}.json`);
      undo.push(old === undefined ? ws.fs.remove(quizAttemptPath(a.submission_id)) : ws.writeJson(quizAttemptPath(a.submission_id), old));
    }
    for (const [name, old] of previous.attempts) undo.push(ws.writeJson(`${QUIZ_ATTEMPTS}/${name}`, old));
    undo.push(previous.quiz === null ? ws.fs.remove(QUIZ) : ws.writeJson(QUIZ, previous.quiz));
    await Promise.allSettled(undo);
    throw err;
  }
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
