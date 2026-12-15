/** Marking a quiz (ADR 0017): the educator's own marks, the AI's proposed marks, and feedback by question, on the synthetic quiz. */

import { readFileSync, readdirSync } from "node:fs";
import { beforeEach, expect, test } from "vitest";
import { fakeAnthropic, type Reply } from "../../proxy/test/fakeAnthropic.ts";
import { approveQuizText,
  acceptAllProposals, acceptProposal, approveQuizFeedback, bytesSource, checkOwnMarking, exportQuizStudentFiles, keepQuizFeedback, loadCheckedQuiz, normalAnswer, studentSheetBlocks, toMarkdown, editQuizFeedback, importQuizReviews, loadMarks, loadProposals, loadQuizAttempts, loadQuizFeedback, markResponse, planMarkProposals, planQuizFeedback,
  QUIZ_FEEDBACK_PROMPT_VERSION, QUIZ_MARK_PROMPT_VERSION, runMarkProposals, runQuizFeedback, unmarkResponse, WorkspaceError, type Workspace,
} from "../src/core/index.ts";
import { newWorkspace } from "./proxyHarness.ts";

const DIR = new URL("../../fixtures/synthetic/quiz-moodle-01/", import.meta.url);
const sources = () => readdirSync(DIR).filter((f) => f.endsWith(".pdf")).map((f) => bytesSource(f, new Uint8Array(readFileSync(new URL(f, DIR)))));

const says = (body: unknown) => (): Reply => ({
  message: { model: "claude-sonnet-5", content: [{ type: "text", text: JSON.stringify(body) }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 } },
  requestId: "req_marking",
});
const proposes = (mark: number) => says({ mark, reason: "It names the pigment.", evidence: ["key", "answer_wording"] });

let ws: Workspace;
let client: Awaited<ReturnType<typeof newWorkspace>>["client"];
let replies: ((body: any) => Reply)[];
let sent: any[];
beforeEach(async () => {
  replies = [];
  const fake = fakeAnthropic(replies);
  sent = fake.sent;
  ({ ws, client } = await newWorkspace("marking-1", { provider: fake.provider }));
  await importQuizReviews(ws, sources());
  await approveQuizText(ws); // nothing about the answers is sent until their anonymised text is approved
});

const responseTo = async (questionId: string) => (await loadQuizAttempts(ws)).flatMap((a) => a.responses.filter((r) => r.question_id === questionId && r.response?.trim()).map((r) => ({ id: a.submission_id, answer: r.response!.trim() })));

// --- The educator's own marks ----------------------------------------------------------------------------------

test("the educator's mark is kept apart from the imported one, and can be taken back", async () => {
  const [first] = await responseTo("q01");
  const before = (await loadQuizAttempts(ws)).find((a) => a.submission_id === first.id)!.responses.find((r) => r.question_id === "q01")!.mark;
  await markResponse(ws, { submission_id: first.id, question_id: "q01", mark: 1, comment: "Mail pat@example.com" });
  expect((await loadMarks(ws))!.marks[0]).toMatchObject({ submission_id: first.id, mark: 1 });
  expect(JSON.stringify(await loadMarks(ws))).not.toContain("pat@example.com");
  expect((await loadQuizAttempts(ws)).find((a) => a.submission_id === first.id)!.responses.find((r) => r.question_id === "q01")!.mark).toBe(before);
  await unmarkResponse(ws, first.id, "q01");
  expect((await loadMarks(ws))!.marks).toEqual([]);
});

test.each([
  ["more than the question is worth", { question_id: "q01", mark: 99 }],
  ["negative", { question_id: "q01", mark: -1 }],
  ["on a response that was not made", { question_id: "q99", mark: 1 }],
])("a mark %s is refused", async (_, input) => {
  const [first] = await responseTo("q01");
  await expect(markResponse(ws, { submission_id: first.id, ...input })).rejects.toBeInstanceOf(WorkspaceError);
});

test("the checks run over the educator's own marks: with none given there is nothing to find", async () => {
  expect((await checkOwnMarking(ws)).findings).toEqual([]);
});

test("equal answers the educator gave different marks are a finding", async () => {
  const byAnswer = new Map<string, string[]>();
  for (const r of await responseTo("q01")) byAnswer.set(r.answer.toLowerCase(), [...(byAnswer.get(r.answer.toLowerCase()) ?? []), r.id]);
  const [ids] = [...byAnswer.values()].filter((v) => v.length >= 2);
  await markResponse(ws, { submission_id: ids[0], question_id: "q01", mark: 5 });
  await markResponse(ws, { submission_id: ids[1], question_id: "q01", mark: 0 });
  expect((await checkOwnMarking(ws)).findings.map((f) => f.kind)).toContain("equal_answers_unequal_marks");
});

// --- Proposed marks ---------------------------------------------------------------------------------------------

test("the plan is a request for each distinct answer to a question with a key or a scheme, and holds no mark and no student", async () => {
  const plan = await planMarkProposals(ws, client);
  expect([...new Set(plan.asks.map((a) => a.question_number))]).toEqual([1, 6, 7]); // the essay has neither a key nor a scheme
  for (const ask of plan.asks) {
    expect(ask.request.prompt.version).toBe(QUIZ_MARK_PROMPT_VERSION);
    expect(ask.request.blocks.map((b) => b.kind)).toEqual(["quiz"]);
    expect(ask.request.blocks[0].text).toBe(ask.text);
  }
  const all = plan.asks.map((a) => a.text).join("\n");
  for (const a of await loadQuizAttempts(ws)) expect(all).not.toContain(a.submission_id);
  expect(all).not.toContain("Marks given");
  expect(sent).toEqual([]);
});

test("a proposal is kept as one and is nobody's mark until accepted, and then only on responses not already marked", async () => {
  const plan = await planMarkProposals(ws, client);
  replies.push(...plan.asks.map(() => proposes(5)));
  const result = await runMarkProposals(ws, plan, { proxy: client });
  expect(result.stopped).toBeNull();
  expect((await loadProposals(ws))!.proposals).toHaveLength(plan.asks.length);
  expect(await loadMarks(ws)).toBeNull();
  const { quiz } = await loadCheckedQuiz(ws);
  const attempts = await loadQuizAttempts(ws);
  const withAnswer = (questionId: string, normal: string) => {
    const question = quiz.questions.find((q) => q.id === questionId)!;
    return attempts.filter((a) => a.responses.some((r) => r.question_id === questionId && r.response?.trim() && normalAnswer(question, r.response) === normal)).map((a) => a.submission_id);
  };
  // The answer given by the most students, so that there is more than one response to mark from it.
  const [proposal, everyone] = result.suggestions.map((p): [typeof p, string[]] => [p, withAnswer(p.question_id, p.normal)]).sort((x, y) => y[1].length - x[1].length)[0];
  expect(everyone.length).toBeGreaterThanOrEqual(2);
  await markResponse(ws, { submission_id: everyone[0], question_id: proposal.question_id, mark: 2 });
  expect(await acceptProposal(ws, proposal.id)).toBe(everyone.length - 1);
  const marks = (await loadMarks(ws))!.marks;
  expect(marks.find((m) => m.submission_id === everyone[0])).toMatchObject({ mark: 2, from_proposal: null });
  expect(marks.filter((m) => m.from_proposal === proposal.id).map((m) => m.submission_id).sort()).toEqual(everyone.slice(1).sort());
});

test("every proposed mark can be accepted at once, and a mark already given is not replaced", async () => {
  const plan = await planMarkProposals(ws, client);
  replies.push(...plan.asks.map(() => proposes(5)));
  const { suggestions } = await runMarkProposals(ws, plan, { proxy: client });
  const first = suggestions[0];
  const attempts = await loadQuizAttempts(ws);
  const question = (await loadCheckedQuiz(ws)).quiz.questions.find((q) => q.id === first.question_id)!;
  const holder = attempts.find((a) => a.responses.some((r) => r.question_id === first.question_id && r.response?.trim() && normalAnswer(question, r.response) === first.normal))!;
  await markResponse(ws, { submission_id: holder.submission_id, question_id: first.question_id, mark: 1 });
  const done = await acceptAllProposals(ws);
  expect(done.responses).toBeGreaterThan(0);
  const marks = (await loadMarks(ws))!.marks;
  expect(marks.find((m) => m.submission_id === holder.submission_id && m.question_id === first.question_id)).toMatchObject({ mark: 1, from_proposal: null });
  expect(marks.filter((m) => m.from_proposal !== null).every((m) => m.mark === 5)).toBe(true);
  expect(await acceptAllProposals(ws)).toEqual({ answers: 0, responses: 0 });
});

test("a reply with no reason is not trusted", async () => {
  const plan = await planMarkProposals(ws, client);
  replies.push(says({ mark: 1, reason: " ", evidence: ["key"] }));
  const result = await runMarkProposals(ws, plan, { proxy: client });
  expect(result.suggestions).toEqual([]);
  expect(result.stopped).not.toBeNull();
});

// --- Feedback ---------------------------------------------------------------------------------------------------

async function markedDown() {
  const [first] = await responseTo("q01");
  await markResponse(ws, { submission_id: first.id, question_id: "q01", mark: 0, comment: "Named the wrong pigment." });
  await approveQuizText(ws); // the educator's comment is text that would be sent
  return first;
}

test("feedback is asked only for responses the educator marked below full marks, with their marks and the key, and says whether keys are released", async () => {
  await expect(planQuizFeedback(ws, client)).rejects.toThrow(/nothing to draft/);
  const first = await markedDown();
  const plan = await planQuizFeedback(ws, client);
  expect(plan.asks).toHaveLength(1);
  const [ask] = plan.asks;
  expect(ask.request.prompt.version).toBe(QUIZ_FEEDBACK_PROMPT_VERSION);
  expect(ask.text).toContain("released to students: no");
  expect(ask.text).toContain("The key: chlorophyll");
  expect(ask.text).toContain("Marks given: 0 of 5");
  expect(ask.text).toContain("The educator's comment: Named the wrong pigment.");
  expect(ask.text).not.toContain(first.id);
  expect((await planQuizFeedback(ws, client, { keysReleased: true })).asks[0].text).toContain("released to students: yes");
});

test("where keys are not released, feedback that gives the key away is left out and says why", async () => {
  await markedDown();
  const plan = await planQuizFeedback(ws, client);
  replies.push(says({ items: [{ question: "Q1", feedback: "The answer is Chlorophyll." }] }));
  const result = await runQuizFeedback(ws, plan, { proxy: client });
  expect(result.suggestions).toEqual([]);
  expect(result.warnings.join(" ")).toContain("gave the key away");
  expect(await loadQuizFeedback(ws)).toBeNull();
});

test("feedback is a draft, the educator can edit and approve it, and it is not asked for again once they have", async () => {
  const first = await markedDown();
  const plan = await planQuizFeedback(ws, client);
  replies.push(says({ items: [{ question: "Q1", feedback: "You named a pigment that is not the one that makes leaves green." }, { question: "Q9", feedback: "Stray." }] }));
  const result = await runQuizFeedback(ws, plan, { proxy: client });
  expect(result.suggestions).toHaveLength(1);
  expect(result.warnings.join(" ")).toContain("named a question that was not sent");
  expect((await loadQuizFeedback(ws))!.items[0]).toMatchObject({ submission_id: first.id, question_id: "q01", edited: false, approved: false });
  await editQuizFeedback(ws, first.id, "q01", "Think about which pigment is the main one. Ask pat@example.com.");
  const edited = (await loadQuizFeedback(ws))!.items[0];
  expect(edited).toMatchObject({ edited: true, approved: false });
  expect(edited.text).not.toContain("pat@example.com");
  await approveQuizFeedback(ws, first.id, "q01");
  expect((await loadQuizFeedback(ws))!.items[0].approved).toBe(true);
  await expect(planQuizFeedback(ws, client)).rejects.toThrow(/nothing to draft/);
});

test("a plan confirmed, then changed by a mark, is refused and nothing is sent", async () => {
  const first = await markedDown();
  const plan = await planQuizFeedback(ws, client);
  await markResponse(ws, { submission_id: first.id, question_id: "q01", mark: 1 });
  await expect(runQuizFeedback(ws, plan, { proxy: client })).rejects.toThrow(/changed/); // the mark took its comment with it, so the approved text no longer stands; either way nothing is sent
  expect(sent).toEqual([]);
});

test("feedback goes when the mark it was written for changes, and an empty edit is refused", async () => {
  const first = await markedDown();
  replies.push(says({ items: [{ question: "Q1", feedback: "Think about which pigment is the main one." }] }));
  await runQuizFeedback(ws, await planQuizFeedback(ws, client), { proxy: client });
  await expect(editQuizFeedback(ws, first.id, "q01", "  ")).rejects.toBeInstanceOf(WorkspaceError);
  expect((await loadQuizFeedback(ws))!.items).toHaveLength(1);
  await markResponse(ws, { submission_id: first.id, question_id: "q01", mark: 0, comment: "Named the wrong pigment." }); // the same mark and comment: the feedback stands
  expect((await loadQuizFeedback(ws))!.items).toHaveLength(1);
  await markResponse(ws, { submission_id: first.id, question_id: "q01", mark: 3 });
  expect((await loadQuizFeedback(ws))!.items).toEqual([]);
});

test("an answer whose every response the educator has marked is not asked about, and a mark too high for the question is left out without ending the run", async () => {
  const before = await planMarkProposals(ws, client);
  const everyone = (await loadQuizAttempts(ws)).filter((a) => a.responses.some((r) => r.question_id === "q01" && r.response?.trim()));
  for (const a of everyone) await markResponse(ws, { submission_id: a.submission_id, question_id: "q01", mark: 0 });
  const plan = await planMarkProposals(ws, client);
  expect(plan.asks.some((a) => a.question_number === 1)).toBe(false);
  expect(plan.asks.length).toBeLessThan(before.asks.length);
  replies.push(proposes(500), ...plan.asks.slice(1).map(() => proposes(1)));
  const result = await runMarkProposals(ws, plan, { proxy: client });
  expect(result.stopped).toBeNull();
  expect(result.suggestions).toHaveLength(plan.asks.length - 1);
  expect(result.warnings.join(" ")).toContain("more than the question's");
});

// --- A sheet for each student -----------------------------------------------------------------------------------

test("a sheet is written for each student, with the marker's marks and comments alone while nobody has marked, and no key", async () => {
  const { paths, students } = await exportQuizStudentFiles(ws);
  const attempts = await loadQuizAttempts(ws);
  expect(students).toBe(attempts.length);
  expect(paths).toHaveLength(attempts.length * 2);
  const [attempt] = attempts;
  const text = new TextDecoder().decode((await ws.fs.readBytes(paths.find((p) => p.includes(`quiz-feedback-${attempt.submission_id}.`) && p.endsWith(".md"))!))!);
  expect(text).toContain("Original marker's mark");
  expect(text).not.toContain("Educator's mark");
  expect(text).toContain("Your answer:");
  expect(text).not.toContain("The key");
});

test("a moderated quiz's sheet has both sets of marks, the educator's approved feedback only, and says when the educator's marking is unfinished", async () => {
  const first = await markedDown();
  replies.push(says({ items: [{ question: "Q1", feedback: "Think about which pigment is the main one." }] }));
  await runQuizFeedback(ws, await planQuizFeedback(ws, client), { proxy: client });
  const { quiz } = await loadCheckedQuiz(ws);
  const attempt = (await loadQuizAttempts(ws)).find((a) => a.submission_id === first.id)!;
  const sheet = async () => toMarkdown(studentSheetBlocks({ quiz, attempt, marks: (await loadMarks(ws))!.marks, feedback: (await loadQuizFeedback(ws))!.items }, first.id));
  let text = await sheet();
  expect(text).toContain("Original marker's mark");
  expect(text).toContain("Educator's mark");
  expect(text).toContain("marking is not finished (1 of");
  expect(text).not.toContain("Think about which pigment"); // a draft is not the student's to see
  expect(text).toContain("Educator's comment: Named the wrong pigment.");
  await approveQuizFeedback(ws, first.id, "q01");
  text = await sheet();
  expect(text).toContain("Feedback: Think about which pigment is the main one.");
});

test("a sheet that names the student by their external identifier is made only when confirmed, and then is named by it and labelled", async () => {
  await expect(exportQuizStudentFiles(ws, { reidentified: true })).rejects.toThrow(/confirm/);
  const { paths } = await exportQuizStudentFiles(ws, { reidentified: true, confirmed: true });
  const key = (await ws.readKey()).entries;
  expect(paths.some((p) => p.includes(`quiz-feedback-${key[0].external_id}-reidentified.`))).toBe(true);
  const { listExports } = await import("../src/app/exportStep.ts");
  expect((await listExports(ws)).every((e) => e.reidentified)).toBe(true); // the export list warns of each, as personal data
  const md = paths.find((p) => p.endsWith(".md"))!;
  expect(new TextDecoder().decode((await ws.fs.readBytes(md))!)).toContain("Re-identified copy");
});

test("an edit made while a run was in progress is not overwritten when its call returns", async () => {
  const first = await markedDown();
  replies.push(says({ items: [{ question: "Q1", feedback: "Think about which pigment is the main one." }] }));
  await runQuizFeedback(ws, await planQuizFeedback(ws, client), { proxy: client });
  const drafted = (await loadQuizFeedback(ws))!.items[0];
  await editQuizFeedback(ws, first.id, "q01", "My own words.");
  const { quiz } = await loadCheckedQuiz(ws);
  await keepQuizFeedback(ws, quiz, [{ ...drafted, text: "A later draft." }], new Date()); // what a call that returns after the edit would keep
  expect((await loadQuizFeedback(ws))!.items[0]).toMatchObject({ text: "My own words.", edited: true });
});

test("two students whose identifiers differ only in capitals would share a file name, so no sheets are written", async () => {
  const key = await ws.readKey();
  const [a, b] = key.entries;
  await ws.writeKey({ ...key, entries: [{ ...a, external_id: "A1" }, { ...b, external_id: "a1" }, ...key.entries.slice(2)] });
  await expect(exportQuizStudentFiles(ws, { reidentified: true, confirmed: true })).rejects.toThrow(/same file name/);
});
