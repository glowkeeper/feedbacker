/** The checks on a quiz's marking, run on the synthetic quiz and the faults planted in it. */

import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { assembleQuiz, checkImportedQuiz, checkQuizMarking, decideFinding, EDUCATOR, importQuizReviews, loadFindingDecisions, readAttemptReview, bytesSource, WorkspaceError, type Quiz, type QuizAttempt, type Workspace } from "../src/core/index.ts";
import { newWorkspace } from "./proxyHarness.ts";

const DIR = new URL("../../fixtures/synthetic/quiz-moodle-01/", import.meta.url);
const pdfs = () => readdirSync(DIR).filter((f) => f.endsWith(".pdf"));
const planted: { faults: { id: string; question: string; students: string[] }[] } = JSON.parse(readFileSync(new URL("planted.json", DIR), "utf8"));

/** The question (or questions, one for each version) that each of the synthetic quiz's questions is, by the name planted.json gives it. */
const QUESTIONS: Record<string, string[]> = { tf: ["q03"], gas: ["q04", "q08"], parts: ["q05"], loss: ["q06", "q07"], green: ["q01"], autumn: ["q02"] };

let quiz: Quiz;
let attempts: QuizAttempt[];
beforeAll(async () => {
  const parsed = await Promise.all(pdfs().map((f) => readAttemptReview(f, new Uint8Array(readFileSync(new URL(f, DIR))))));
  ({ quiz, attempts } = assembleQuiz(parsed, { quizId: "quiz", actor: EDUCATOR }));
});

/** The question a planted fault is on: the version that all its students answered. */
const questionOf = (fault: { question: string; students: string[] }) =>
  QUESTIONS[fault.question].find((id) => fault.students.every((s) => attempts.find((a) => a.submission_id === s)!.responses.some((r) => r.question_id === id)))!;

const found = (kind: string) => checkQuizMarking(quiz, attempts).findings.filter((f) => f.kind === kind);
const students = (f: { compared: { submission_id: string }[] }) => f.compared.map((c) => c.submission_id).sort();

test("every planted case of equal answers marked differently is found, and nothing else", () => {
  const expected = planted.faults.filter((f) => f.id === "same-answer-different-marks");
  expect(expected.length).toBe(5);
  const findings = found("equal_answers_unequal_marks");
  expect(findings.map((f) => [f.question_id, students(f)])).toEqual(expect.arrayContaining(expected.map((f) => [questionOf(f), [...f.students].sort()])));
  expect(findings).toHaveLength(expected.length);
});

test("every planted answer that matched the key and lost marks is found, and nothing else", () => {
  const expected = planted.faults.filter((f) => f.id === "key-lost-marks");
  const findings = found("key_answer_lost_marks");
  for (const fault of expected) {
    const finding = findings.find((f) => f.question_id === questionOf(fault))!;
    expect(students(finding)).toEqual(expect.arrayContaining(fault.students));
  }
  expect(findings.flatMap(students).sort()).toEqual(expected.flatMap((f) => f.students).sort());
});

test("a finding names the question, the answers compared and their marks", () => {
  const gas = found("equal_answers_unequal_marks").find((f) => f.question_id === "q04")!;
  expect(gas).toMatchObject({ question_number: 4, max_mark: 5, id: "equal_answers_unequal_marks:q04:carbon dioxide" });
  expect(gas.compared.map((c) => [c.submission_id, c.mark]).sort()).toEqual([["S2701001", 5], ["S2701003", 0], ["S2701005", 5], ["S2701006", 5]]);
});

test("case, spacing, a closing full stop and the order of options do not make answers different", () => {
  const changed = structuredClone(attempts);
  const response = changed[0].responses.find((r) => r.question_id === "q05")!;
  Object.assign(response, { response: " STIGMA ;  anther.", mark: 2.5 });
  const finding = checkQuizMarking(quiz, changed).findings.find((f) => f.question_id === "q05" && f.kind === "equal_answers_unequal_marks")!;
  expect(students(finding)).toContain("S2701001");
  expect(finding.id).toBe("equal_answers_unequal_marks:q05:anther; stigma");
});

test("an answer left blank, or not marked, is not compared", () => {
  const changed = structuredClone(attempts);
  const marked = changed.flatMap((a) => a.responses).filter((r) => r.question_id === "q01");
  marked.forEach((r) => Object.assign(r, { response: null }));
  expect(checkQuizMarking(quiz, changed).findings.filter((f) => f.question_id === "q01")).toEqual([]);
});

test("the partial credit given on a multiple-answer question is shown by how many options were right and wrong", () => {
  const { partial_credit } = checkQuizMarking(quiz, attempts);
  expect(partial_credit).toHaveLength(1);
  expect(partial_credit[0]).toMatchObject({ question_id: "q05", correct_options: 2, scheme: null });
  expect(partial_credit[0].rows).toEqual([
    { correct: 2, wrong: 0, marks: [5], attempts: 7 },
    { correct: 1, wrong: 1, marks: [0, 2.5], attempts: 5 },
  ]);
});

let ws: Workspace;
beforeEach(async () => {
  ({ ws } = await newWorkspace());
  await importQuizReviews(ws, pdfs().map((f) => bytesSource(f, new Uint8Array(readFileSync(new URL(f, DIR))))));
});

test("the educator accepts or rejects a finding, and can change their mind", async () => {
  const { findings } = await checkImportedQuiz(ws);
  const [first, second] = findings;
  await decideFinding(ws, first.id, "accepted");
  await decideFinding(ws, second.id, "rejected");
  await decideFinding(ws, first.id, "rejected");
  const checks = await checkImportedQuiz(ws);
  expect(checks.decisions.get(first.id)).toBe("rejected");
  expect(checks.decisions.get(second.id)).toBe("rejected");
  expect((await loadFindingDecisions(ws))!.decisions).toHaveLength(2);
});

test("a decision can only be on a finding the checks make, and no decision is made until then", async () => {
  expect(await loadFindingDecisions(ws)).toBeNull();
  await expect(decideFinding(ws, "key_answer_lost_marks:q99:key", "accepted")).rejects.toBeInstanceOf(WorkspaceError);
  expect(await loadFindingDecisions(ws)).toBeNull();
});

test("the marks are not changed by deciding", async () => {
  const before = JSON.stringify((await checkImportedQuiz(ws)).findings);
  await decideFinding(ws, (await checkImportedQuiz(ws)).findings[0].id, "accepted");
  expect(JSON.stringify((await checkImportedQuiz(ws)).findings)).toBe(before);
});

test("decisions belong to the marks they were made on: other reviews leave them behind, the same ones keep them", async () => {
  const files = pdfs().map((f) => bytesSource(f, new Uint8Array(readFileSync(new URL(f, DIR)))));
  await decideFinding(ws, (await checkImportedQuiz(ws)).findings[0].id, "accepted");
  await importQuizReviews(ws, files, { replace: true });
  expect((await checkImportedQuiz(ws)).decisions.size).toBe(1);
  await importQuizReviews(ws, files.slice(0, 8), { replace: true });
  expect((await checkImportedQuiz(ws)).decisions.size).toBe(0);
});

test("a question that asks for free text is not checked against its key", () => {
  const essay = { ...quiz, questions: quiz.questions.map((q) => (q.id === "q02" ? { ...q, key: "Because it gets cold and the leaves die." } : q)) };
  expect(checkQuizMarking(essay, attempts).findings.filter((f) => f.kind === "key_answer_lost_marks" && f.question_id === "q02")).toEqual([]);
});

test("decisions made at the same time are all kept", async () => {
  const { findings } = await checkImportedQuiz(ws);
  await Promise.all(findings.slice(0, 4).map((f) => decideFinding(ws, f.id, "accepted")));
  expect((await loadFindingDecisions(ws))!.decisions).toHaveLength(4);
});

test("decisions recorded for another quiz are not applied to this one", async () => {
  const { findings } = await checkImportedQuiz(ws);
  await decideFinding(ws, findings[0].id, "accepted");
  await ws.writeJson("quiz-findings.json", { ...(await loadFindingDecisions(ws)), quiz_id: "other" });
  expect((await checkImportedQuiz(ws)).decisions.size).toBe(0);
});

test("a multiple-answer question with no key has no partial-credit table", () => {
  const keyless = { ...quiz, questions: quiz.questions.map((q) => (q.id === "q05" ? { ...q, key: null } : q)) };
  expect(checkQuizMarking(keyless, attempts).partial_credit).toEqual([]);
});
