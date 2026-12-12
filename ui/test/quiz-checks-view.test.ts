/** What the Quiz checks screen shows: a correction belongs to a response, so only the findings that hold it show it. */

import { readFileSync, readdirSync } from "node:fs";
import { beforeEach, expect, test } from "vitest";
import { bytesSource, checkImportedQuiz, decideFinding, importQuizReviews, recommendCorrection, type Workspace } from "../src/core/index.ts";
import { quizChecksView } from "../src/app/quizChecksView.ts";
import { newWorkspace } from "./proxyHarness.ts";

const DIR = new URL("../../fixtures/synthetic/quiz-moodle-01/", import.meta.url);

let ws: Workspace;
beforeEach(async () => {
  ({ ws } = await newWorkspace());
  await importQuizReviews(ws, readdirSync(DIR).filter((f) => f.endsWith(".pdf")).map((f) => bytesSource(f, new Uint8Array(readFileSync(new URL(f, DIR))))));
});

/** Two findings on one question that compare the same response, and that response. */
async function overlapping() {
  const { findings } = await checkImportedQuiz(ws);
  for (const a of findings) {
    const b = findings.find((o) => o.id !== a.id && o.question_id === a.question_id && o.compared.some((c) => a.compared.some((x) => x.submission_id === c.submission_id)));
    if (b) return { a, b, submission: b.compared.find((c) => a.compared.some((x) => x.submission_id === c.submission_id))!.submission_id };
  }
  throw new Error("the fixture has no two findings on one response");
}

const correctionOn = async (findingId: string, submission: string) =>
  (await quizChecksView(ws)).findings.find((f) => f.id === findingId)!.rows.find((r) => r.submission_id === submission)!.correction;

test("a rejected finding doesn't show a correction that an accepted finding holds", async () => {
  const { a, b, submission } = await overlapping();
  await decideFinding(ws, a.id, "accepted");
  await decideFinding(ws, b.id, "rejected");
  await recommendCorrection(ws, { submission_id: submission, question_id: a.question_id, proposed_mark: 1, reason: "Because." });
  expect(await correctionOn(a.id, submission)).not.toBeNull();
  expect(await correctionOn(b.id, submission)).toBeNull();
});

test("a correction left behind when its finding is rejected is shown there, to be taken back", async () => {
  const { a, submission } = await overlapping();
  await decideFinding(ws, a.id, "accepted");
  await recommendCorrection(ws, { submission_id: submission, question_id: a.question_id, proposed_mark: 1, reason: "Because." });
  await decideFinding(ws, a.id, "rejected");
  expect(await correctionOn(a.id, submission)).not.toBeNull();
});
