/** Say that no rubric was supplied, and ask the AI to suggest a marking scheme from the marks given (ADR 0017), on the synthetic quiz. */

import { readFileSync, readdirSync } from "node:fs";
import { beforeEach, expect, test } from "vitest";
import { fakeAnthropic, type Reply } from "../../proxy/test/fakeAnthropic.ts";
import { approveQuizText,
  adoptScheme, bytesSource, chooseNoRubric, clearNoRubric, dropScheme, exportQuizReport, importQuizReviews, loadCheckedQuiz, loadQuizAttempts, planEqualCredit, planSchemeSuggestions, QuizAskError,
  quizAttemptPath, runSchemeSuggestions, SCHEME_PROMPT_VERSION, toMarkdown, WorkspaceError, type Workspace,
} from "../src/core/index.ts";
import { newWorkspace } from "./proxyHarness.ts";

const DIR = new URL("../../fixtures/synthetic/quiz-moodle-01/", import.meta.url);
const sources = () => readdirSync(DIR).filter((f) => f.endsWith(".pdf")).map((f) => bytesSource(f, new Uint8Array(readFileSync(new URL(f, DIR)))));

const says = (scheme: unknown = { scheme: "Full marks for the key; half for a near miss.", evidence: ["key", "marks_given"], not_clear: "" }) => (): Reply => ({
  message: { model: "claude-sonnet-5", content: [{ type: "text", text: JSON.stringify(scheme) }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 } },
  requestId: "req_scheme",
});

let ws: Workspace;
let client: Awaited<ReturnType<typeof newWorkspace>>["client"];
let replies: ((body: any) => Reply)[];
let sent: any[];
beforeEach(async () => {
  replies = [];
  const fake = fakeAnthropic(replies);
  sent = fake.sent;
  ({ ws, client } = await newWorkspace("scheme-1", { provider: fake.provider }));
  await importQuizReviews(ws, sources());
  await approveQuizText(ws); // nothing about the answers is sent until their anonymised text is approved
});

test("the AI is not asked for a scheme until it is said that no rubric was supplied", async () => {
  await expect(planSchemeSuggestions(ws, client)).rejects.toBeInstanceOf(QuizAskError);
  expect(sent).toEqual([]);
});

test("no rubric can't be said when there is a rubric", async () => {
  await ws.writeJson("rubric.json", {});
  await expect(chooseNoRubric(ws)).rejects.toBeInstanceOf(WorkspaceError);
});

test("saying it, and taking it back", async () => {
  await chooseNoRubric(ws, "Marked from the key alone.");
  expect((await loadCheckedQuiz(ws)).noRubric?.note).toBe("Marked from the key alone.");
  await clearNoRubric(ws);
  expect((await loadCheckedQuiz(ws)).noRubric).toBeNull();
});

test("the plan is a request for each question with part marks or an essay, with the marks and comments, and none for a student", async () => {
  await chooseNoRubric(ws);
  const plan = await planSchemeSuggestions(ws, client);
  expect(plan.asks.length).toBeGreaterThan(0);
  for (const ask of plan.asks) {
    expect(ask.request.prompt.version).toBe(SCHEME_PROMPT_VERSION);
    expect(ask.request.blocks.map((b) => b.kind)).toEqual(["quiz"]);
    expect(ask.request.blocks[0].text).toBe(ask.text);
    expect(ask.text).toContain("Marks given:");
  }
  const everyone = (await loadQuizAttempts(ws)).map((a) => a.submission_id);
  const all = plan.asks.map((a) => a.text).join("\n");
  for (const id of everyone) expect(all).not.toContain(id);
  expect(sent).toEqual([]); // planning sends nothing
});

test("a suggestion is kept as a suggestion, and is the scheme only once adopted", async () => {
  await chooseNoRubric(ws);
  const plan = await planSchemeSuggestions(ws, client);
  replies.push(...plan.asks.map(() => says()));
  const result = await runSchemeSuggestions(ws, plan, { proxy: client });
  expect(result.stopped).toBeNull();
  expect(result.suggestions).toHaveLength(plan.asks.length);
  const id = result.suggestions[0].question_id;
  let checked = await loadCheckedQuiz(ws);
  expect(checked.schemes?.suggestions).toHaveLength(plan.asks.length);
  expect(checked.schemes?.adopted).toEqual([]);
  const before = (await planEqualCredit(ws, client).catch(() => null))?.asks.map((a) => a.text).join("\n") ?? "";
  expect(before).not.toContain("Full marks for the key");
  const adopted = await adoptScheme(ws, id);
  expect(adopted.adopted[0]).toMatchObject({ question_id: id, edited: false });
  expect((await exportQuizReport(ws)).blocks).toBeTruthy();
  await dropScheme(ws, id);
  checked = await loadCheckedQuiz(ws);
  expect(checked.schemes?.adopted).toEqual([]);
});

test("the report says no rubric was supplied, and labels a scheme as the AI's suggestion", async () => {
  await chooseNoRubric(ws, "Marked from the key alone.");
  const plan = await planSchemeSuggestions(ws, client);
  replies.push(...plan.asks.map(() => says()));
  const { suggestions } = await runSchemeSuggestions(ws, plan, { proxy: client });
  await adoptScheme(ws, suggestions[0].question_id, "Full marks for the key; one for a near miss.");
  const text = toMarkdown((await exportQuizReport(ws)).blocks);
  expect(text).toContain("No rubric was supplied");
  expect(text).toContain("Marked from the key alone.");
  expect(text).toContain("adopted, with the educator's changes");
  expect(text).toContain("They are not what the marker used");
  expect(text).toContain("not adopted");
});

test("without that statement the report has no such section", async () => {
  expect(toMarkdown((await exportQuizReport(ws)).blocks)).not.toContain("No rubric was supplied");
});

test("only a scheme the AI suggested can be adopted", async () => {
  await chooseNoRubric(ws);
  await expect(adoptScheme(ws, "q02")).rejects.toBeInstanceOf(WorkspaceError);
});

test("an adopted scheme is sent as the question's own in an equal-credit request, and a source's own is never replaced", async () => {
  await chooseNoRubric(ws);
  const plan = await planSchemeSuggestions(ws, client);
  replies.push(...plan.asks.map(() => says({ scheme: "ADOPTEDSCHEME half for a near miss.", evidence: ["key"], not_clear: "" })));
  await runSchemeSuggestions(ws, plan, { proxy: client });
  // Make question 2 one the equal-credit request asks about, and question 5 one whose source gave a scheme.
  const quiz = JSON.parse((await ws.fs.readText("quiz.json"))!);
  Object.assign(quiz.questions.find((q: any) => q.id === "q02"), { type: "short_answer", key: "pigments" });
  await ws.writeJson("quiz.json", quiz, { private: true });
  await adoptScheme(ws, "q02");
  const asked = (await planEqualCredit(ws, client)).asks.find((a) => a.question_id === "q02")!;
  expect(asked.text).toContain("How partial credit is given: ADOPTEDSCHEME half for a near miss.");
  quiz.questions.find((q: any) => q.id === "q02").scheme = "The source's own scheme.";
  await ws.writeJson("quiz.json", quiz, { private: true });
  const again = (await planEqualCredit(ws, client)).asks.find((a) => a.question_id === "q02")!;
  expect(again.text).toContain("How partial credit is given: The source's own scheme.");
  expect(again.text).not.toContain("ADOPTEDSCHEME");
});

test("a question the source gave a scheme for is not asked about", async () => {
  await chooseNoRubric(ws);
  const quiz = JSON.parse((await ws.fs.readText("quiz.json"))!);
  quiz.questions.find((q: any) => q.id === "q05").scheme = "Half for each right part.";
  await ws.writeJson("quiz.json", quiz, { private: true });
  expect((await planSchemeSuggestions(ws, client)).asks.map((a) => a.question_number)).toEqual([2]);
});

test("the marker's comments are anonymised before they are sent", async () => {
  await chooseNoRubric(ws);
  const [attempt] = await loadQuizAttempts(ws);
  attempt.responses.find((x) => x.question_id === "q02")!.comment = "Good; ask pat@example.com about it.";
  await ws.writeJson(quizAttemptPath(attempt.submission_id), attempt, { private: true });
  await approveQuizText(ws);
  const text = (await planSchemeSuggestions(ws, client)).asks.map((a) => a.text).join("\n");
  expect(text).not.toContain("pat@example.com");
  expect(text).toContain("The marker's comment: Good; ask");
});

test("a plan confirmed, then changed by a comment, is refused and nothing is sent", async () => {
  await chooseNoRubric(ws);
  const plan = await planSchemeSuggestions(ws, client);
  const [attempt] = await loadQuizAttempts(ws);
  attempt.responses.find((x) => x.question_id === "q02")!.comment = "Changed after confirming.";
  await ws.writeJson(quizAttemptPath(attempt.submission_id), attempt, { private: true });
  await expect(runSchemeSuggestions(ws, plan, { proxy: client })).rejects.toBeInstanceOf(QuizAskError);
  expect(sent).toEqual([]);
});

test("a reply that is not a scheme with what it relied on is kept out, and the run stops", async () => {
  await chooseNoRubric(ws);
  const plan = await planSchemeSuggestions(ws, client);
  replies.push(says({ scheme: "  ", evidence: [], not_clear: "" }));
  const result = await runSchemeSuggestions(ws, plan, { proxy: client });
  expect(result.suggestions).toEqual([]);
  expect(result.stopped).toContain("question");
  expect((await loadCheckedQuiz(ws)).schemes).toBeNull();
});

test("an adopted scheme is used only while it stands that no rubric was supplied", async () => {
  await chooseNoRubric(ws);
  const plan = await planSchemeSuggestions(ws, client);
  replies.push(...plan.asks.map(() => says({ scheme: "ADOPTEDSCHEME", evidence: ["key"], not_clear: "" })));
  await runSchemeSuggestions(ws, plan, { proxy: client });
  const quiz = JSON.parse((await ws.fs.readText("quiz.json"))!);
  Object.assign(quiz.questions.find((q: any) => q.id === "q02"), { type: "short_answer", key: "pigments" });
  await ws.writeJson("quiz.json", quiz, { private: true });
  await adoptScheme(ws, "q02");
  const sentToTheAi = async () => (await planEqualCredit(ws, client)).asks.find((a) => a.question_id === "q02")!.text;
  expect(await sentToTheAi()).toContain("ADOPTEDSCHEME");
  await ws.writeJson("rubric.json", {}); // a rubric is supplied after all
  expect(await sentToTheAi()).not.toContain("ADOPTEDSCHEME");
  await expect(planSchemeSuggestions(ws, client)).rejects.toBeInstanceOf(QuizAskError);
  await ws.fs.remove("rubric.json");
  await clearNoRubric(ws);
  expect(await sentToTheAi()).not.toContain("ADOPTEDSCHEME");
});

test("adopting a suggestion as it is, is not an edit; the AI's own record keeps saying where it came from", async () => {
  await chooseNoRubric(ws);
  const plan = await planSchemeSuggestions(ws, client);
  replies.push(...plan.asks.map(() => says()));
  await runSchemeSuggestions(ws, plan, { proxy: client });
  const record = await adoptScheme(ws, "q02", "  Full marks for the key; half for a near miss.  ");
  expect(record.adopted[0].edited).toBe(false);
  expect(record.provenance.transformation).toBe("generated");
});

test("the report stops saying no rubric was supplied once a rubric is", async () => {
  await chooseNoRubric(ws);
  await ws.writeJson("rubric.json", {});
  expect((await loadCheckedQuiz(ws)).noRubric).toBeNull();
  expect(toMarkdown((await exportQuizReport(ws)).blocks)).not.toContain("No rubric was supplied");
});
