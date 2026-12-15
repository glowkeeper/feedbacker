/** What the Quiz marking and Quiz feedback screens show: answers grouped, who gave each, the marks beside each other, and the drafts. */

import { readFileSync, readdirSync } from "node:fs";
import { beforeEach, expect, test } from "vitest";
import { fakeAnthropic, type Reply } from "../../proxy/test/fakeAnthropic.ts";
import { approveQuizText, approveQuizFeedback, bytesSource, importQuizReviews, loadQuizAttempts, markResponse, planQuizFeedback, runQuizFeedback, type Workspace } from "../src/core/index.ts";
import { quizChecksView } from "../src/app/quizChecksView.ts";
import { quizFeedbackView } from "../src/app/quizFeedbackView.ts";
import { markAnswer, quizMarkingView, unmarkAnswer } from "../src/app/quizMarkingView.ts";
import { newWorkspace } from "./proxyHarness.ts";

const DIR = new URL("../../fixtures/synthetic/quiz-moodle-01/", import.meta.url);

const says = (body: unknown) => (): Reply => ({
  message: { model: "claude-sonnet-5", content: [{ type: "text", text: JSON.stringify(body) }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 } },
  requestId: "req_view",
});

let ws: Workspace;
let client: Awaited<ReturnType<typeof newWorkspace>>["client"];
let replies: ((body: any) => Reply)[];
beforeEach(async () => {
  replies = [];
  ({ ws, client } = await newWorkspace("marking-view-1", { provider: fakeAnthropic(replies).provider }));
  await importQuizReviews(ws, readdirSync(DIR).filter((f) => f.endsWith(".pdf")).map((f) => bytesSource(f, new Uint8Array(readFileSync(new URL(f, DIR))))));
  await approveQuizText(ws); // nothing about the answers is sent until their anonymised text is approved
});

const question = async (id: string) => (await quizMarkingView(ws)).questions.find((q) => q.question_id === id)!;

test("each different answer is one row, with everyone who gave it, and the original marker's marks beside it", async () => {
  const q = await question("q01");
  expect(q.groups.reduce((n, g) => n + g.students.length, 0)).toBe(q.responses);
  expect(q.groups.length).toBeLessThan(q.responses);
  expect(q.groups.every((g) => g.own === null && g.marked === 0)).toBe(true);
  expect(q.groups.some((g) => g.original !== "none recorded")).toBe(true);
});

test("marking an answer marks everyone who gave it, and leaves the original marks alone", async () => {
  const before = JSON.stringify(await loadQuizAttempts(ws));
  const g = (await question("q01")).groups[0];
  await markAnswer(ws, "q01", g.students, 2, "Partly right.");
  const after = (await question("q01")).groups.find((x) => x.normal === g.normal)!;
  expect(after).toMatchObject({ own: 2, marked: g.students.length, comment: "Partly right." });
  expect(JSON.stringify(await loadQuizAttempts(ws))).toBe(before);
  await unmarkAnswer(ws, "q01", g.students);
  expect((await question("q01")).groups.find((x) => x.normal === g.normal)).toMatchObject({ own: null, marked: 0 });
});

test("a answer marked for only some of the students says so, and has no single mark", async () => {
  const g = (await question("q01")).groups.find((x) => x.students.length > 1)!;
  await markResponse(ws, { submission_id: g.students[0], question_id: "q01", mark: 1 });
  expect((await question("q01")).groups.find((x) => x.normal === g.normal)).toMatchObject({ own: null, marked: 1 });
});

test("the checks can be run over the educator's own marks, which have nothing to decide on", async () => {
  expect((await quizChecksView(ws)).ownMarks).toBe(0);
  const q = await question("q01");
  const [a, b] = q.groups.find((x) => x.students.length > 1)!.students;
  await markResponse(ws, { submission_id: a, question_id: "q01", mark: 5 });
  await markResponse(ws, { submission_id: b, question_id: "q01", mark: 1 });
  const own = await quizChecksView(ws, true);
  expect(own.ownMarks).toBe(2);
  expect(own.variance).toEqual([]);
  expect(own.findings.some((f) => f.question_id === "q01" && f.rows.some((r) => r.submission_id === a))).toBe(true);
  expect(own.findings.every((f) => f.decision === null)).toBe(true);
});

test("the drafts are shown with the student's answer and the educator's mark, and count as approved once they are", async () => {
  expect(await quizFeedbackView(ws)).toMatchObject({ questions: [], drafted: 0, approved: 0, marked: 0 });
  const g = (await question("q01")).groups[0];
  await markAnswer(ws, "q01", [g.students[0]], 0, "Wrong pigment.");
  await approveQuizText(ws);
  const plan = await planQuizFeedback(ws, client);
  replies.push(says({ items: [{ question: "Q1", feedback: "Think about the main pigment in leaves." }] }));
  await runQuizFeedback(ws, plan, { proxy: client });
  let view = await quizFeedbackView(ws);
  expect(view).toMatchObject({ drafted: 1, approved: 0, marked: 1 });
  expect(view.questions[0].rows[0]).toMatchObject({ submission_id: g.students[0], answer: g.answer, mark: 0, approved: false });
  await approveQuizFeedback(ws, g.students[0], "q01");
  view = await quizFeedbackView(ws);
  expect(view.approved).toBe(1);
});

test("marking an answer is all or nothing: a mark that is too high marks no one", async () => {
  const g = (await question("q01")).groups.find((x) => x.students.length > 1)!;
  await expect(markAnswer(ws, "q01", g.students, 99, null)).rejects.toThrow(/more than the question's/);
  expect((await question("q01")).groups.find((x) => x.normal === g.normal)).toMatchObject({ own: null, marked: 0 });
});

test("feedback drafted from a mark and its comment is taken back when only the comment changes", async () => {
  const g = (await question("q01")).groups[0];
  await markAnswer(ws, "q01", [g.students[0]], 0, "Wrong pigment.");
  await approveQuizText(ws);
  replies.push(says({ items: [{ question: "Q1", feedback: "Think about the main pigment in leaves." }] }));
  await runQuizFeedback(ws, await planQuizFeedback(ws, client), { proxy: client });
  await approveQuizFeedback(ws, g.students[0], "q01");
  await markAnswer(ws, "q01", [g.students[0]], 0, "Wrong pigment.");
  expect((await quizFeedbackView(ws)).approved).toBe(1); // nothing changed, so the draft stands
  await markAnswer(ws, "q01", [g.students[0]], 0, "Named carotene, not chlorophyll.");
  expect((await quizFeedbackView(ws)).drafted).toBe(0);
});
