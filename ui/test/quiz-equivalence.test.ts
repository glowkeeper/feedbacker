/**
 * Asking the AI whether different answers deserve equal credit (ADR 0017), through the real proxy to a scripted fake
 * API: what is shown and sent (one question and its answers, never a mark or a student's ID), the check against what was
 * confirmed, what is kept and decided, and what is never trusted. No test contacts the API.
 */

import { readFileSync, readdirSync } from "node:fs";
import { beforeEach, expect, test } from "vitest";
import { fakeAnthropic, type Reply } from "../../proxy/test/fakeAnthropic.ts";
import { markAcceptedEqualCredit, equalCreditPending, loadMarks, markResponse, ownMarkRows, quizJudgementSuggestion, setModeratorJudgement, quizReportBlocks, approveQuizText,
  bytesSource, checkImportedQuiz, decideFinding, exportQuizReport, toMarkdown, EQUAL_CREDIT_PROMPT_VERSION, QuizAskError, IdentifiersFound, importQuizReviews, loadCheckedQuiz, loadQuizAttempts, planEqualCredit,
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
  await approveQuizText(ws); // nothing about the answers is sent until their anonymised text is approved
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

test("answers accepted as equal to the key earn full marks, without the AI, and a mark already given is not changed", async () => {
  replies.push(says([{ answers: ["KEY", "A2"], reason: "A misspelling.", evidence: ["key"] }]), says([]), says([]));
  const { suggestions } = await runEqualCredit(ws, await planEqualCredit(ws, client), { proxy: client });
  expect(await equalCreditPending(ws)).toEqual({ answers: 0, responses: 0 }); // nothing is marked until the suggestion is accepted
  await decideFinding(ws, suggestions[0].id, "accepted");
  const { responses } = await equalCreditPending(ws);
  expect(responses).toBeGreaterThan(0);
  const calls = sent.length;
  const done = await markAcceptedEqualCredit(ws);
  expect(sent).toHaveLength(calls); // the educator's decision carried through: nobody is asked
  expect(done).toEqual({ answers: 1, responses });
  const marks = (await loadMarks(ws))!.marks;
  expect(marks).toHaveLength(responses);
  expect(marks.every((m) => m.mark === 5 && m.from_proposal === suggestions[0].id)).toBe(true);
  expect(await markAcceptedEqualCredit(ws)).toEqual({ answers: 1, responses: 0 }); // again changes nothing
});

test("where the educator's marks differ from the recorded ones, the report lists them as recommendations, with the reason", async () => {
  replies.push(says([{ answers: ["KEY", "A2"], reason: "A misspelling.", evidence: ["key"] }]), says([]), says([]));
  const { suggestions } = await runEqualCredit(ws, await planEqualCredit(ws, client), { proxy: client });
  await decideFinding(ws, suggestions[0].id, "accepted");
  for (const attempt of await loadQuizAttempts(ws)) {
    for (const r of attempt.responses) if (r.question_id === "q01" && r.response?.trim().toLowerCase() === "chlorophyl") r.mark = 0; // the marker gave it nothing
    await ws.writeJson(quizAttemptPath(attempt.submission_id), attempt);
  }
  await approveQuizText(ws); // the answers were rewritten
  await markAcceptedEqualCredit(ws);
  const { blocks } = await exportQuizReport(ws);
  const table = blocks.find((b) => b.kind === "table" && b.caption.startsWith("Corrections recommended from the educator's own marking"));
  expect(table).toBeTruthy();
  if (table?.kind === "table") {
    expect(table.rows.length).toBeGreaterThan(0);
    for (const row of table.rows) {
      expect(row[2]).not.toBe("5"); // only where the recorded mark differs from the educator's
      expect(row[3]).toBe("5");
      expect(row[4]).toBe("The educator accepted this answer as deserving the same credit as the key.");
    }
  }
});

test("the report lists the same wrong answer given by two or more students, from the educator's own marks", async () => {
  const { quiz, attempts } = await loadCheckedQuiz(ws);
  const q = quiz.questions.find((x) => x.type === "short_answer")!;
  const byAnswer = new Map<string, string[]>();
  for (const a of attempts) {
    const r = a.responses.find((x) => x.question_id === q.id);
    if (r?.response?.trim()) byAnswer.set(r.response.trim().toLowerCase(), [...(byAnswer.get(r.response.trim().toLowerCase()) ?? []), a.submission_id]);
  }
  const [answer, students] = [...byAnswer].sort((x, y) => y[1].length - x[1].length)[0];
  expect(students.length).toBeGreaterThan(1);
  for (const id of students) await markResponse(ws, { submission_id: id, question_id: q.id, mark: 0 });
  const { blocks } = await exportQuizReport(ws);
  const table = blocks.find((b) => b.kind === "table" && b.caption.startsWith("The commonest answers that lost marks"));
  expect(table?.kind === "table" && table.rows.some((r) => r[2].toLowerCase() === answer && r[3] === String(students.length) && r[4] === "0")).toBe(true);
});

test("a web address in a question's wording is sent as a placeholder, not refused", async () => {
  const quiz = (await loadCheckedQuiz(ws)).quiz;
  quiz.questions[0].text += " Visit https://example.com/page first.";
  quiz.questions[0].key = `${quiz.questions[0].key} https://key.example/page`;
  await ws.writeJson("quiz.json", quiz);
  await approveQuizText(ws);
  const plan = await planEqualCredit(ws, client);
  const ask = plan.asks.find((x) => x.question_number === quiz.questions[0].number)!;
  expect(ask.question_text).toContain("[web address]");
  expect(ask.question_text).not.toContain("example.com");
  expect(ask.question_text).not.toContain("key.example");
});

test("the report gives grade bands, the students whose total changes, each group, the marker's comments and the moderator's judgement", async () => {
  const { quiz, attempts } = await loadCheckedQuiz(ws);
  const lost = (r: { question_id: string; mark?: number | null }) => (r.mark ?? 0) < quiz.questions.find((q) => q.id === r.question_id)!.max_mark;
  const first = attempts.find((a) => a.responses.some(lost))!;
  const response = first.responses.find(lost)!;
  const max = quiz.questions.find((q) => q.id === response.question_id)!.max_mark;
  await markResponse(ws, { submission_id: first.submission_id, question_id: response.question_id, mark: max });
  await setModeratorJudgement(ws, { marks_agreement: "broadly", feedback_agreement: "partly" });
  const { blocks } = await exportQuizReport(ws);
  const table = (start: string) => blocks.find((b) => b.kind === "table" && b.caption.startsWith(start));
  const bands = table("Students in each grade band");
  expect(bands?.kind === "table" && bands.rows.map((r) => r[0])).toEqual(["70+", "60–69", "50–59", "40–49", "0–39"]);
  const changed = table("Students whose total changes");
  expect(changed?.kind === "table" && changed.rows.map((r) => r[0])).toEqual([first.submission_id]);
  expect(changed?.kind === "table" && Number(changed.rows[0][4])).toBeGreaterThan(0);
  expect(table("Each group that sat a version")?.kind).toBe("table");
  expect(table("Responses that lost marks")?.kind).toBe("table");
  const judgement = table("As the moderation form asks");
  expect(judgement?.kind === "table" && judgement.rows.map((r) => r[1])).toEqual(["Broadly", "Partly"]);
});

test("the report suggests the moderator's judgement from the figures, and says what they are", async () => {
  const suggestion = await quizJudgementSuggestion(ws);
  expect(["yes", "broadly", "no"]).toContain(suggestion.marks.value);
  expect(["yes", "partly", "no"]).toContain(suggestion.feedback.value);
  expect(suggestion.marks.reason).toMatch(/of \d+ responses/);
  expect(suggestion.feedback.reason).toMatch(/can't say whether|No response/);
});

test("a mark saved over an earlier one replaces it, keeping where an unchanged proposal came from", async () => {
  const { quiz, attempts } = await loadCheckedQuiz(ws);
  const q = quiz.questions[0];
  const id = attempts[0].submission_id;
  await markResponse(ws, { submission_id: id, question_id: q.id, mark: 0 });
  await markResponse(ws, { submission_id: id, question_id: q.id, mark: q.max_mark, from_proposal: "proposal:x" });
  const mine = (await loadMarks(ws))!.marks.filter((m) => m.submission_id === id && m.question_id === q.id);
  expect(mine).toHaveLength(1);
  expect(mine[0].mark).toBe(q.max_mark);
  expect(mine[0].from_proposal).toBe("proposal:x");
});

test("a response marked again after a recommendation is in the report with both marks, not hidden by the recommendation", async () => {
  const { quiz, attempts } = await loadCheckedQuiz(ws);
  const lost = (r: { question_id: string; mark?: number | null }) => (r.mark ?? 0) < quiz.questions.find((x) => x.id === r.question_id)!.max_mark;
  const a = attempts.find((x) => x.responses.some(lost))!;
  const r = a.responses.find(lost)!;
  const max = quiz.questions.find((x) => x.id === r.question_id)!.max_mark;
  const rows = ownMarkRows(quiz, attempts, [{ submission_id: a.submission_id, question_id: r.question_id, mark: max - 0.5, comment: null, from_proposal: null, marked_at: "2026-12-15T00:00:00Z" }], { kind: "quiz_recommendations", quiz_id: quiz.id, corrections: [{ submission_id: a.submission_id, question_id: r.question_id, proposed_mark: max, reason: "x" }], design_comments: null, marks_agreement: null, feedback_agreement: null } as any);
  expect(rows.some((row) => row[4].startsWith("Differs from the"))).toBe(true);
});

test("a suggestion that is rejected, or has no key in it, marks nothing", async () => {
  replies.push(says([{ answers: ["KEY", "A2"], reason: "A misspelling.", evidence: ["key"] }]), says([]), says([]));
  const { suggestions } = await runEqualCredit(ws, await planEqualCredit(ws, client), { proxy: client });
  await decideFinding(ws, suggestions[0].id, "rejected");
  expect(await markAcceptedEqualCredit(ws)).toEqual({ answers: 0, responses: 0 });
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
  await approveQuizText(ws);
  const text = (await planEqualCredit(ws, client)).asks.map((a) => a.text).join("\n");
  expect(text).toContain("mail [EMAIL_1]");
  expect(text).not.toContain("j.pike");
});

test("an answer the rules were told to leave alone but that looks like an identifier stops the plan, and nothing is sent", async () => {
  const [attempt] = await loadQuizAttempts(ws);
  attempt.responses.find((r) => r.question_id === "q06" || r.question_id === "q01")!.response = "j.pike@example.com";
  await ws.writeJson(quizAttemptPath(attempt.submission_id), attempt);
  await updateRules(ws, { ignore: ["j.pike@example.com"] });
  await approveQuizText(ws);
  await expect(planEqualCredit(ws, client)).rejects.toBeInstanceOf(IdentifiersFound);
  expect(sent).toEqual([]);
});

test("what is sent is checked against what was confirmed", async () => {
  const plan = await planEqualCredit(ws, client);
  await updateRules(ws, { redact: { carotene: "TERM" } }); // the anonymisation now changes an answer
  await expect(runEqualCredit(ws, plan, { proxy: client })).rejects.toBeInstanceOf(QuizAskError);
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
  await approveQuizText(ws);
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
