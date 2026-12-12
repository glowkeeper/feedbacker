/** An online quiz in a workspace: imported from attempt reviews, stored privately, read back, replaced only on request. */

import { readFileSync, readdirSync } from "node:fs";
import { beforeEach, expect, test } from "vitest";
import { bytesSource, importQuizReviews, loadQuiz, loadQuizAttempts, QUIZ, QuizImportError, WorkspaceError, type Workspace } from "../src/core/index.ts";
import { loadOverview } from "../src/app/overview.ts";
import { newWorkspace } from "./proxyHarness.ts";

const DIR = new URL("../../fixtures/synthetic/quiz-moodle-01/", import.meta.url);
const sources = () => readdirSync(DIR).filter((f) => f.endsWith(".pdf")).map((f) => bytesSource(f, new Uint8Array(readFileSync(new URL(f, DIR)))));
let ws: Workspace;
beforeEach(async () => {
  ({ ws } = await newWorkspace());
});

test("importing stores the quiz and each attempt, and they read back", async () => {
  const result = await importQuizReviews(ws, sources());
  expect(result.attempts).toHaveLength(12);
  expect((await loadQuiz(ws))!.questions).toHaveLength(8);
  const attempts = await loadQuizAttempts(ws);
  expect(attempts.map((a) => a.submission_id)).toEqual(result.attempts.map((a) => a.submission_id));
  expect(attempts[0].provenance.actor.kind).toBe("moderator");
});

test("students are known by their submission ID; the platform ID goes only into the key", async () => {
  const result = await importQuizReviews(ws, sources());
  expect(result.attempts.map((a) => a.submission_id)).toEqual(Array.from({ length: 12 }, (_, i) => `sub-${String(i + 1).padStart(3, "0")}`));
  expect(JSON.stringify(await loadQuizAttempts(ws))).not.toContain("S2701");
  expect(JSON.stringify(result.warnings)).not.toContain("S2701");
  expect((await ws.readKey()).entries.map((e) => e.external_id)).toContain("S2701006");
  // the same student keeps the same submission ID when the quiz is imported again
  const again = await importQuizReviews(ws, sources(), { replace: true });
  expect(again.attempts.map((a) => a.submission_id)).toEqual(result.attempts.map((a) => a.submission_id));
});

test("a failed replacement leaves the previous quiz as it was", async () => {
  await importQuizReviews(ws, sources());
  const before = JSON.stringify(await loadQuizAttempts(ws));
  const real = ws.writeJson.bind(ws);
  let n = 0;
  ws.writeJson = async (path: string, data: unknown, o?: { private?: boolean }) => {
    if (path.startsWith("quiz-attempts/") && ++n === 3) throw new Error("disk full");
    return real(path, data, o);
  };
  await expect(importQuizReviews(ws, sources().slice(0, 5), { replace: true })).rejects.toThrow("disk full");
  ws.writeJson = real;
  expect(JSON.stringify(await loadQuizAttempts(ws))).toBe(before);
  expect((await loadQuiz(ws))!.questions).toHaveLength(8);
});

test("what is stored never holds a student's name", async () => {
  await importQuizReviews(ws, sources());
  const text = JSON.stringify(await loadQuizAttempts(ws));
  expect(text).not.toMatch(/Fernley|Oakes|Whitlow/);
});

test("a quiz already imported is not replaced unless asked", async () => {
  await importQuizReviews(ws, sources());
  await expect(importQuizReviews(ws, sources())).rejects.toBeInstanceOf(WorkspaceError);
  const fewer = sources().slice(0, 4);
  await importQuizReviews(ws, fewer, { replace: true });
  expect(await loadQuizAttempts(ws)).toHaveLength(4);
});

test("a file that can't be read is reported and the others still go in", async () => {
  const result = await importQuizReviews(ws, [...sources(), bytesSource("broken.pdf", new Uint8Array([1, 2, 3]))]);
  expect(result.failed.map(([name]) => name)).toEqual(["broken.pdf"]);
  expect(result.attempts).toHaveLength(12);
});

test("nothing is written when nothing can be read", async () => {
  await expect(importQuizReviews(ws, [bytesSource("broken.pdf", new Uint8Array([1]))])).rejects.toBeInstanceOf(QuizImportError);
  await expect(importQuizReviews(ws, [bytesSource("notes.txt", new Uint8Array([1]))])).rejects.toBeInstanceOf(QuizImportError);
  expect(await ws.exists(QUIZ)).toBe(false);
});

test("the overview says whether a quiz is imported", async () => {
  expect((await loadOverview(ws)).quiz.imported).toBe("missing");
  await importQuizReviews(ws, sources());
  expect((await loadOverview(ws)).quiz).toMatchObject({ imported: "done", attempts: 12, questions: 8 });
});

test("a folder that can't be listed stops a replacement; it isn't taken for an empty one", async () => {
  await importQuizReviews(ws, sources());
  const before = JSON.stringify(await loadQuizAttempts(ws));
  const real = ws.fs.list.bind(ws.fs);
  ws.fs.list = async () => {
    throw new Error("permission denied");
  };
  await expect(importQuizReviews(ws, sources().slice(0, 3), { replace: true })).rejects.toThrow("permission denied");
  ws.fs.list = real;
  expect(JSON.stringify(await loadQuizAttempts(ws))).toBe(before);
});
