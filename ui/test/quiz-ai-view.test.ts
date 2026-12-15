/** What the "Quiz and the AI" screen shows: the statement that no rubric was supplied, the AI's suggestions, and what the educator decided. */

import { readFileSync, readdirSync } from "node:fs";
import { beforeEach, expect, test } from "vitest";
import { fakeAnthropic, type Reply } from "../../proxy/test/fakeAnthropic.ts";
import { approveQuizText, adoptScheme, bytesSource, chooseNoRubric, decideFinding, importQuizReviews, planEqualCredit, planSchemeSuggestions, runEqualCredit, runSchemeSuggestions, type Workspace } from "../src/core/index.ts";
import { quizAiView } from "../src/app/quizAiView.ts";
import { newWorkspace } from "./proxyHarness.ts";

const DIR = new URL("../../fixtures/synthetic/quiz-moodle-01/", import.meta.url);

const reply = (answer: unknown) => (): Reply => ({
  message: { model: "claude-sonnet-5", content: [{ type: "text", text: JSON.stringify(answer) }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 } },
  requestId: "req_view",
});

let ws: Workspace;
let client: Awaited<ReturnType<typeof newWorkspace>>["client"];
let replies: ((body: any) => Reply)[];
beforeEach(async () => {
  replies = [];
  ({ ws, client } = await newWorkspace("view-1", { provider: fakeAnthropic(replies).provider }));
  await importQuizReviews(ws, readdirSync(DIR).filter((f) => f.endsWith(".pdf")).map((f) => bytesSource(f, new Uint8Array(readFileSync(new URL(f, DIR))))));
  await approveQuizText(ws); // nothing about the answers is sent until their anonymised text is approved
});

test("nothing has been said or asked on a quiz just imported", async () => {
  expect(await quizAiView(ws)).toEqual({ rubricSupplied: false, textApproval: "approved", noRubric: null, equalCreditAsked: false, equalCredit: [], schemes: [] });
});

test("a run that suggested nothing still shows that the AI was asked", async () => {
  replies.push(reply({ groups: [] }), reply({ groups: [] }), reply({ groups: [] }));
  await runEqualCredit(ws, await planEqualCredit(ws, client), { proxy: client });
  const view = await quizAiView(ws);
  expect(view.equalCreditAsked).toBe(true);
  expect(view.equalCredit).toEqual([]);
});

test("a suggestion of equal credit shows the key as the key, what it relied on, and the decision once made", async () => {
  replies.push(reply({ groups: [{ answers: ["KEY", "A2"], reason: "A misspelling.", evidence: ["key", "answer_wording"] }] }), reply({ groups: [] }), reply({ groups: [] }));
  await runEqualCredit(ws, await planEqualCredit(ws, client), { proxy: client });
  const [e] = (await quizAiView(ws)).equalCredit;
  expect(e.answers[0]).toMatch(/^the key \(/);
  expect(e.relied_on).toBe("the key, the answers' wording");
  expect(e.decision).toBeNull();
  await decideFinding(ws, e.id, "accepted");
  expect((await quizAiView(ws)).equalCredit[0].decision).toBe("accepted");
});

test("a suggested scheme shows as adopted only once the educator adopts it, and in their words if they changed it", async () => {
  await chooseNoRubric(ws, "Marked from the key alone.");
  const plan = await planSchemeSuggestions(ws, client);
  replies.push(...plan.asks.map(() => reply({ scheme: "Full marks for the key.", evidence: ["key"], not_clear: "" })));
  await runSchemeSuggestions(ws, plan, { proxy: client });
  let view = await quizAiView(ws);
  expect(view.noRubric).toEqual({ note: "Marked from the key alone." });
  expect(view.schemes.length).toBe(plan.asks.length);
  expect(view.schemes.every((s) => s.adopted === null && s.not_clear === "nothing")).toBe(true);
  await adoptScheme(ws, view.schemes[0].question_id, "Full marks for the key, and half for a near miss.");
  view = await quizAiView(ws);
  expect(view.schemes[0].adopted).toEqual({ text: "Full marks for the key, and half for a near miss.", edited: true });
});

test("a suggested scheme is left out once it is no longer said that no rubric was supplied", async () => {
  await chooseNoRubric(ws);
  const plan = await planSchemeSuggestions(ws, client);
  replies.push(...plan.asks.map(() => reply({ scheme: "Full marks for the key.", evidence: ["key"], not_clear: "" })));
  await runSchemeSuggestions(ws, plan, { proxy: client });
  await ws.fs.remove("quiz-no-rubric.json");
  expect((await quizAiView(ws)).schemes).toEqual([]);
});
