/**
 * Nothing about a quiz's answers goes to the AI until the educator has approved their anonymised text, and only while that approval
 * stands: it lapses when an answer, the rules or the pseudonym key change what the text becomes. No test contacts the API.
 */

import { readFileSync, readdirSync } from "node:fs";
import { beforeEach, expect, test } from "vitest";
import { fakeAnthropic } from "../../proxy/test/fakeAnthropic.ts";
import {
  approveQuizText, bytesSource, importQuizReviews, loadQuizAttempts, planEqualCredit, planSchemeSuggestions, chooseNoRubric, QuizAskError, quizAttemptPath, quizTextState, updateRules, withdrawQuizTextApproval, type Workspace,
} from "../src/core/index.ts";
import { newWorkspace } from "./proxyHarness.ts";

const DIR = new URL("../../fixtures/synthetic/quiz-moodle-01/", import.meta.url);
const sources = () => readdirSync(DIR).filter((f) => f.endsWith(".pdf")).map((f) => bytesSource(f, new Uint8Array(readFileSync(new URL(f, DIR)))));

let ws: Workspace;
let client: Awaited<ReturnType<typeof newWorkspace>>["client"];
beforeEach(async () => {
  const fake = fakeAnthropic([]);
  ({ ws, client } = await newWorkspace("anon-1", { provider: fake.provider }));
  await importQuizReviews(ws, sources());
});

test("there is no state while there is no quiz, and a quiz's text starts unapproved", async () => {
  const empty = (await newWorkspace("anon-0")).ws;
  expect(await quizTextState(empty)).toBeNull();
  const state = (await quizTextState(ws))!;
  expect(state.status).toBe("none");
  expect(state.texts).toBeGreaterThan(0);
});

test("nothing is planned, for any kind of question to the AI, until the text is approved", async () => {
  await expect(planEqualCredit(ws, client)).rejects.toThrow(/approve the quiz's anonymised text/);
  await chooseNoRubric(ws);
  await expect(planSchemeSuggestions(ws, client)).rejects.toThrow(QuizAskError);
  await approveQuizText(ws);
  expect((await quizTextState(ws))!.status).toBe("approved");
  expect((await planEqualCredit(ws, client)).asks.length).toBeGreaterThan(0);
});

test("the approval lapses when an answer changes what the text becomes, and again when the rules do", async () => {
  await approveQuizText(ws);
  const [attempt] = await loadQuizAttempts(ws);
  const answer = attempt.responses.find((r) => r.question_id === "q01" || r.question_id === "q06")!;
  answer.response = "ask j.pike@example.com";
  await ws.writeJson(quizAttemptPath(attempt.submission_id), attempt);
  expect((await quizTextState(ws))!.status).toBe("stale");
  await expect(planEqualCredit(ws, client)).rejects.toThrow(/changed since you approved/);
  await approveQuizText(ws);
  expect((await quizTextState(ws))!.status).toBe("approved");
  await updateRules(ws, { redact: { ask: "WORD" } });
  expect((await quizTextState(ws))!.status).toBe("stale");
});

test("what is flagged is what the rules redact, with what was there shown for the educator's screen, and reading it keeps nothing", async () => {
  const [attempt] = await loadQuizAttempts(ws);
  const answer = attempt.responses.find((r) => r.question_id === "q01" || r.question_id === "q06")!;
  answer.response = "mail j.pike@example.com";
  await ws.writeJson(quizAttemptPath(attempt.submission_id), attempt);
  const before = JSON.stringify(await ws.readKey());
  const state = (await quizTextState(ws))!;
  const flagged = state.flagged.find((f) => f.submission_id === attempt.submission_id && f.field === "answer")!;
  expect(flagged.anonymised).toContain("[EMAIL_1]");
  expect(flagged.replacements).toEqual([{ placeholder: "[EMAIL_1]", kind: "email", value: "j.pike@example.com" }]);
  expect(JSON.stringify(await ws.readKey())).toBe(before);
});

test("an approval can be taken back", async () => {
  await approveQuizText(ws);
  await withdrawQuizTextApproval(ws);
  expect((await quizTextState(ws))!.status).toBe("none");
});
