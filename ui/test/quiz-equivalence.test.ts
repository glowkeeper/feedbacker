/**
 * Asking the AI whether different answers deserve equal credit (ADR 0017), through the real proxy to a scripted fake
 * API: what is shown and sent (one question and its answers, never a mark or a student's ID), the check against what was
 * confirmed, what is kept and decided, and what is never trusted. No test contacts the API.
 */

import { readFileSync, readdirSync } from "node:fs";
import { beforeEach, expect, test } from "vitest";
import { fakeAnthropic, type Reply } from "../../proxy/test/fakeAnthropic.ts";
import {
  bytesSource, checkImportedQuiz, decideFinding, exportQuizReport, toMarkdown, EQUAL_CREDIT_PROMPT_VERSION, EqualCreditError, IdentifiersFound, importQuizReviews, loadCheckedQuiz, loadQuizAttempts, planEqualCredit,
  quizAttemptPath, runEqualCredit, updateRules, WorkspaceError, type Workspace,
} from "../src/core/index.ts";
import { newWorkspace } from "./proxyHarness.ts";

const DIR = new URL("../../fixtures/synthetic/quiz-moodle-01/", import.meta.url);
const sources = () => readdirSync(DIR).filter((f) => f.endsWith(".pdf")).map((f) => bytesSource(f, new Uint8Array(readFileSync(new URL(f, DIR)))));

const says = (groups: unknown[]) => (): Reply => ({
  message: { model: "claude-sonnet-5", content: [{ type: "text", text: JSON.stringify({ groups }) }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 } },
  requestId: "req_equal",
});

let ws: Workspace;
let client: Awaited<ReturnType<typeof newWorkspace>>["client"];
let replies: ((body: any) => Reply)[];
let sent: any[];
beforeEach(async () => {
  replies = [];
  const fake = fakeAnthropic(replies);
  sent = fake.sent;
  ({ ws, client } = await newWorkspace("equal-1", { provider: fake.provider }));
  await importQuizReviews(ws, sources());
});

test("the plan is one request for each short-answer question with answers that differ from its key, shown exactly as sent", async () => {
  const plan = await planEqualCredit(ws, client);
  expect(plan.asks.map((a) => a.question_number)).toEqual([1, 6, 7]);
  for (const ask of plan.asks) {
    expect(ask.request.prompt.version).toBe(EQUAL_CREDIT_PROMPT_VERSION);
    expect(ask.request.blocks.map((b) => b.kind)).toEqual(["quiz"]);
    expect(ask.request.blocks[0].text).toBe(ask.text);
  }
  expect(plan.asks[0].text).toBe(
    "Question 1, worth 5 marks.\nThe question: Name the pigment that makes most leaves look green.\nHow partial credit is given: (not given)\n\nThe key, and the distinct answers students gave:\nKEY: chlorophyll\nA1: carotene\nA2: chlorophyl",
  );
  expect(plan.cost).toBeGreaterThan(0);
});

test("what is sent holds no mark, no student ID and no count", async () => {
  const text = (await planEqualCredit(ws, client)).asks.map((a) => a.text).join("\n");
  expect(text).not.toMatch(/sub-\d|S2701|\bmark(ed)?: \d|\b\d+ students/i);
});

test("each suggestion names the answers compared, the reason and the evidence, and is kept with its call", async () => {
  replies.push(says([{ answers: ["KEY", "A2"], reason: "'chlorophyl' is a misspelling of 'chlorophyll'.", evidence: ["key", "answer_wording"] }]), says([]), says([]));
  const plan = await planEqualCredit(ws, client);
  const result = await runEqualCredit(ws, plan, { proxy: client });
  expect(sent).toHaveLength(3);
  expect(result.suggestions).toHaveLength(1);
  const [suggestion] = result.suggestions;
  expect(suggestion).toMatchObject({ question_id: "q01", id: "equivalence:q01:chlorophyl|key", evidence: ["key", "answer_wording"] });
  expect(suggestion.answers.map((a) => [a.ref, a.normal, a.sent])).toEqual([["KEY", null, "chlorophyll"], ["A2", "chlorophyl", "chlorophyl"]]);
  expect(suggestion.call).toMatchObject({ prompt_version: EQUAL_CREDIT_PROMPT_VERSION, rubric_version: null, approval_id: null, approved_text_sha256: null });
  expect((await loadCheckedQuiz(ws)).equivalences).toHaveLength(1);
});

test("the educator accepts or rejects a suggestion, and the record says which", async () => {
  replies.push(says([{ answers: ["KEY", "A2"], reason: "A misspelling.", evidence: ["key"] }]), says([]), says([]));
  const { suggestions } = await runEqualCredit(ws, await planEqualCredit(ws, client), { proxy: client });
  await decideFinding(ws, suggestions[0].id, "rejected");
  expect((await checkImportedQuiz(ws)).decisions.get(suggestions[0].id)).toBe("rejected");
  await expect(decideFinding(ws, "equivalence:q01:nothing", "accepted")).rejects.toBeInstanceOf(WorkspaceError);
});

test("a group the AI names badly is left out with a warning, and is never kept", async () => {
  replies.push(
    says([
      { answers: ["KEY", "A9"], reason: "Not sent.", evidence: ["key"] },
      { answers: ["A1"], reason: "Only one.", evidence: ["key"] },
      { answers: ["KEY", "A2"], reason: "A misspelling.", evidence: ["key"] },
      { answers: ["A2", "A1"], reason: "Already used.", evidence: ["key"] },
    ]),
    says([]),
    says([]),
  );
  const result = await runEqualCredit(ws, await planEqualCredit(ws, client), { proxy: client });
  expect(result.suggestions.map((s) => s.id)).toEqual(["equivalence:q01:chlorophyl|key"]);
  expect(result.warnings).toHaveLength(3);
});

test("a reply that isn't what was asked for gives no suggestions, ends the run, and is still paid for and recorded", async () => {
  replies.push(() => ({ message: { model: "claude-sonnet-5", content: [{ type: "text", text: JSON.stringify({ nonsense: true }) }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } } }), says([]), says([]));
  const result = await runEqualCredit(ws, await planEqualCredit(ws, client), { proxy: client });
  expect(result.suggestions).toEqual([]);
  expect(result.stopped).toContain("unparsed");
  expect(result.spentUsd).toBeGreaterThan(0);
  expect(sent).toHaveLength(1); // the later questions were not asked
});

test("asking again replaces that question's suggestions, and a decision stays with the same answers", async () => {
  const group = [{ answers: ["KEY", "A2"], reason: "A misspelling.", evidence: ["key"] }];
  replies.push(says(group), says([]), says([]), says(group), says([]), says([]));
  const first = await runEqualCredit(ws, await planEqualCredit(ws, client), { proxy: client });
  await decideFinding(ws, first.suggestions[0].id, "accepted");
  await runEqualCredit(ws, await planEqualCredit(ws, client), { proxy: client });
  const checks = await loadCheckedQuiz(ws);
  expect(checks.equivalences).toHaveLength(1);
  expect(checks.decisions.get(first.suggestions[0].id)).toBe("accepted");
});

test("an answer is anonymised as a submission's text is before it is shown or sent", async () => {
  const [attempt] = await loadQuizAttempts(ws);
  attempt.responses.find((r) => r.question_id === "q06" || r.question_id === "q01")!.response = "mail j.pike@example.com";
  await ws.writeJson(quizAttemptPath(attempt.submission_id), attempt);
  const text = (await planEqualCredit(ws, client)).asks.map((a) => a.text).join("\n");
  expect(text).toContain("mail [EMAIL_1]");
  expect(text).not.toContain("j.pike");
});

test("an answer the rules were told to leave alone but that looks like an identifier stops the plan, and nothing is sent", async () => {
  const [attempt] = await loadQuizAttempts(ws);
  attempt.responses.find((r) => r.question_id === "q06" || r.question_id === "q01")!.response = "j.pike@example.com";
  await ws.writeJson(quizAttemptPath(attempt.submission_id), attempt);
  await updateRules(ws, { ignore: ["j.pike@example.com"] });
  await expect(planEqualCredit(ws, client)).rejects.toBeInstanceOf(IdentifiersFound);
  expect(sent).toEqual([]);
});

test("what is sent is checked against what was confirmed", async () => {
  const plan = await planEqualCredit(ws, client);
  await updateRules(ws, { redact: { carotene: "TERM" } }); // the anonymisation now changes an answer
  await expect(runEqualCredit(ws, plan, { proxy: client })).rejects.toBeInstanceOf(EqualCreditError);
  expect(sent).toEqual([]);
});

test("a failed question ends the run, and what was made before it is kept and counted", async () => {
  replies.push(says([{ answers: ["KEY", "A2"], reason: "A misspelling.", evidence: ["key"] }]), () => ({ status: 401 }));
  const result = await runEqualCredit(ws, await planEqualCredit(ws, client), { proxy: client });
  expect(result.suggestions).toHaveLength(1);
  expect(result.spentUsd).toBeGreaterThan(0);
  expect(result.stopped).toContain("question 6");
  expect((await loadCheckedQuiz(ws)).equivalences).toHaveLength(1);
});

test("answers are sent in an order that says nothing of how many gave each", async () => {
  const attempts = (await loadQuizAttempts(ws)).slice(0, 4);
  const answers = ["zeta", "zeta", "zeta", "alpha"]; // zeta is the most given
  for (const [i, a] of attempts.entries()) {
    a.responses.find((r) => r.question_id === "q01")!.response = answers[i];
    await ws.writeJson(quizAttemptPath(a.submission_id), a);
  }
  const first = (await planEqualCredit(ws, client)).asks.find((a) => a.question_id === "q01")!;
  expect(first.answers_text.indexOf("alpha")).toBeLessThan(first.answers_text.indexOf("zeta"));
});

test("an identifier in the question's own words can't be put right by the rules, and says so", async () => {
  const quiz = (await loadCheckedQuiz(ws)).quiz;
  await ws.writeJson("quiz.json", { ...quiz, questions: quiz.questions.map((q) => (q.id === "q01" ? { ...q, text: `${q.text} Write to j.pike@example.com.` } : q)) });
  const err = await planEqualCredit(ws, client).catch((e) => e);
  expect(err).toBeInstanceOf(IdentifiersFound);
  expect(err.matches.map((m: { where: string }) => m.where)).toEqual(["question"]);
  expect(err.message).toContain("corrected and imported again");
});

test("a suggestion, and the decision on it, are in the report", async () => {
  replies.push(says([{ answers: ["KEY", "A2"], reason: "A misspelling.", evidence: ["key"] }]), says([]), says([]));
  const { suggestions } = await runEqualCredit(ws, await planEqualCredit(ws, client), { proxy: client });
  await decideFinding(ws, suggestions[0].id, "accepted");
  const text = toMarkdown((await exportQuizReport(ws)).blocks);
  expect(text).toContain("What the AI suggested about answers");
  expect(text).toMatch(/the key \(chlorophyll\); chlorophyl \| A misspelling\. \| the key \| accepted/);
});

test("suggestions belong to the reviews they were made on", async () => {
  replies.push(says([{ answers: ["KEY", "A2"], reason: "A misspelling.", evidence: ["key"] }]), says([]), says([]));
  await runEqualCredit(ws, await planEqualCredit(ws, client), { proxy: client });
  await importQuizReviews(ws, sources().slice(0, 8), { replace: true });
  expect((await loadCheckedQuiz(ws)).equivalences).toEqual([]);
});
