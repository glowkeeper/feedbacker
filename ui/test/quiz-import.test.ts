/**
 * Reading Moodle attempt reviews, with the invented set in
 * fixtures/synthetic/quiz-moodle-01 (rebuilt by scripts/quiz/make_moodle_quiz.ts).
 */

import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { Quiz, QuizAttempt, assembleQuiz, readAttemptReview, QuizImportError, type ParsedAttempt } from "../src/core/index.ts";

const DIR = new URL("../../fixtures/synthetic/quiz-moodle-01/", import.meta.url);
const files = readdirSync(DIR).filter((f) => f.endsWith(".pdf")).sort();
const bytes = (f: string) => new Uint8Array(readFileSync(new URL(f, DIR)));
const actor = { kind: "system", label: "import" } as const;

let parsed: ParsedAttempt[];
const all = async () => (parsed ??= await Promise.all(files.map((f) => readAttemptReview(f, bytes(f)))));

describe("one attempt review", () => {
  test("reads the cover, the groups and every question", async () => {
    const [first] = await all();
    expect(first).toMatchObject({
      submission_id: "S2701001",
      quiz_title: "In-Class Test - Week 4 - GRW1010 - Spring 2027",
      group_label: "Group 1 - Tuesday",
      duration_seconds: 2376,
      reported_grade: 30,
      reported_max_grade: 30,
      raw_grade: "30.0 out of 30.0",
    });
    expect(first.questions).toHaveLength(6);
    expect(first.warnings).toEqual([]);
  });

  test("never keeps the student's name", async () => {
    const text = JSON.stringify(await all());
    for (const name of ["Fernley", "Oakes", "Whitlow", "Alex"]) expect(text).not.toContain(name);
  });

  test("reads each kind of question from how it is laid out", async () => {
    const [first] = await all();
    const byText = (start: string) => first.questions.find((q) => q.text.startsWith(start))!;
    expect(byText("Plants take in")).toMatchObject({ type: "true_false", response: "False", key: "False" });
    expect(byText("Which gas")).toMatchObject({ type: "multiple_choice", response: "Carbon dioxide", options: expect.arrayContaining(["Helium"]) });
    expect(byText("Select the two")).toMatchObject({ type: "multiple_answer", response: "Anther; Stigma", key: "Anther, Stigma" });
    expect(byText("What is the name")).toMatchObject({ type: "short_answer", response: "transpiration", mark: 5, max_mark: 5 });
  });

  test("an essay's wording is separated from the answer printed after it", async () => {
    const [first] = await all();
    const essay = first.questions.find((q) => q.type === "essay")!;
    expect(essay.text).toBe("In two or three sentences, explain why leaves change colour in autumn.");
    expect(essay.response).toMatch(/^Chlorophyll breaks down/);
    expect(essay.comment).toBe("Clear and complete.");
  });

  test("keeps the response history, including the marker's manual grading", async () => {
    const [first] = await all();
    const essay = first.questions.find((q) => q.type === "essay")!;
    expect(essay.history.map((h) => h.step)).toEqual([1, 2, 3, 4]);
    expect(essay.history[3]).toMatchObject({ action: "Manually graded 5 with comment: Clear and complete. A. Marker", mark: 5 });
  });

  test("an unanswered question has no response", async () => {
    const dana = (await all()).find((a) => a.submission_id === "S2701004")!;
    const essay = dana.questions.find((q) => q.text.startsWith("In two or three"))!;
    expect(essay).toMatchObject({ response: null, state: "Not answered", type: "other" }); // on its own it can't be told from a layout not recognised

  });

  test("questions are in each student's own order", async () => {
    const orders = (await all()).map((a) => a.questions.map((q) => q.text.slice(0, 12)).join("|"));
    expect(new Set(orders).size).toBeGreaterThan(1);
  });

  test("something that is not an attempt review is refused", async () => {
    await expect(readAttemptReview("x.pdf", new Uint8Array([1, 2, 3]))).rejects.toBeInstanceOf(QuizImportError);
  });
});

describe("a cohort", () => {
  const build = async () => assembleQuiz(await all(), { quizId: "quiz-moodle-01", actor, now: new Date("2027-02-01T00:00:00Z") });

  test("becomes one quiz and an attempt for each student, valid against the contract", async () => {
    const { quiz, attempts } = await build();
    expect(Quiz.parse(quiz)).toEqual(quiz);
    expect(attempts).toHaveLength(12);
    for (const a of attempts) expect(QuizAttempt.parse(a)).toEqual(a);
    expect(quiz.title).toBe("In-Class Test - Week 4 - GRW1010 - Spring 2027");
    expect(quiz.groups.map((g) => g.label)).toEqual(["Group 1 - Tuesday", "Group 2 - Wednesday"]);
  });

  test("a question both groups saw is one question; the versions that differ are separate and say who saw them", async () => {
    const { quiz } = await build();
    const wording = (start: string) => quiz.questions.filter((q) => q.text.startsWith(start));
    expect(wording("Plants take in")).toHaveLength(1);
    expect(wording("Plants take in")[0].group_id).toBeNull();
    const gas = quiz.questions.filter((q) => /gas/.test(q.text));
    expect(gas.map((q) => q.group_id).sort()).toEqual(["group-1-tuesday", "group-2-wednesday"]);
    expect(quiz.questions).toHaveLength(8);
  });

  test("the same question has the same id in every student's attempt, wherever it came", async () => {
    const { quiz, attempts } = await build();
    const id = quiz.questions.find((q) => q.text.startsWith("Name the pigment"))!.id;
    const positions = attempts.map((a) => a.responses.find((r) => r.question_id === id)!.position);
    expect(new Set(positions).size).toBeGreaterThan(1);
  });

  test("a question left empty by some students still takes the type the others show", async () => {
    const { quiz, warnings } = await build();
    expect(quiz.questions.find((q) => q.text.startsWith("In two or three"))!.type).toBe("essay");
    expect(warnings.filter((w) => /layout I don't recognise/.test(w.message))).toEqual([]);
  });

  test("keeps the marks the original marker gave", async () => {
    const { quiz, attempts } = await build();
    const id = quiz.questions.find((q) => q.text.startsWith("What is the name"))!.id;
    const marks = Object.fromEntries(attempts.map((a) => [a.submission_id, a.responses.find((r) => r.question_id === id)?.mark]));
    expect(marks.S2701002).toBe(5); // 'Transpiration'
    expect(marks.S2701003).toBe(0); // 'transpiration.'
  });

  test("a total that does not add up is a warning, never a change", async () => {
    const { attempts, warnings } = await build();
    expect(warnings).toEqual([expect.objectContaining({ submission_id: "S2701006", message: expect.stringMatching(/add up to 25 out of 30.*27\.5 out of 30/) })]);
    expect(attempts.find((a) => a.submission_id === "S2701006")!.reported_grade).toBe(27.5);
  });

  test("an answer typed into a sentence is not part of the question, however it differs between students", () => {
    const question = (text: string, response: string | null) => ({ position: 1, page: 2, text, inline: true, type: "short_answer" as const, options: [], key: "CPU", response, state: "Correct", mark: 5, raw_mark: "5.0 out of 5.0", max_mark: 5, comment: null, history: [] });
    const attempt = (id: string, text: string, response: string | null): ParsedAttempt => ({
      submission_id: id, attempt_ref: null, sha256: id.padEnd(64, "0"), quiz_title: "Quiz", group_label: null, raw_started: null, raw_completed: null, duration_seconds: null,
      raw_grade: null, reported_grade: 5, reported_max_grade: 5, questions: [question(text, response)], warnings: [],
    });
    const sentence = (answer: string) => `The ${answer} is the computing component that performs arithmetic and logical operations in the model.`;
    const { quiz } = assembleQuiz([attempt("a1", sentence("CPU"), "CPU"), attempt("a2", sentence("ALU"), "ALU"), attempt("a3", sentence("Central pro"), "Central processing unit"), attempt("a4", sentence("").replace("  ", " "), null)], { quizId: "q", actor });
    expect(quiz.questions.map((q) => q.text)).toEqual(["The ____ is the computing component that performs arithmetic and logical operations in the model."]);
  });

  test("the blank stays when every student gave the same answer", () => {
    const question = (text: string, response: string) => ({ position: 1, page: 2, text, inline: true, type: "short_answer" as const, options: [], key: "CPU", response, state: "Correct", mark: 5, raw_mark: "5.0 out of 5.0", max_mark: 5, comment: null, history: [] });
    const attempt = (id: string, text: string, response: string): ParsedAttempt => ({
      submission_id: id, attempt_ref: null, sha256: id.padEnd(64, "0"), quiz_title: "Quiz", group_label: null, raw_started: null, raw_completed: null, duration_seconds: null,
      raw_grade: null, reported_grade: 5, reported_max_grade: 5, questions: [question(text, response)], warnings: [],
    });
    const text = "The CPU is the computing component that performs arithmetic and logical operations in the model.";
    const { quiz } = assembleQuiz([attempt("a1", text, "CPU"), attempt("a2", text, "CPU")], { quizId: "q", actor });
    expect(quiz.questions.map((q) => q.text)).toEqual(["The ____ is the computing component that performs arithmetic and logical operations in the model."]);
  });

  test("a question's pictures are kept once, however many attempts showed them", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const figure = { bytes, sha256: "a".repeat(64), width: 10, height: 8 };
    const question = (figures: (typeof figure)[]) => ({ position: 1, page: 2, text: "Look at the diagram. What is it?", inline: false, type: "short_answer" as const, options: [], key: "tree", response: "tree", state: "Correct", mark: 5, raw_mark: "5.0 out of 5.0", max_mark: 5, comment: null, history: [], figures });
    const attempt = (id: string, figures: (typeof figure)[]): ParsedAttempt => ({
      submission_id: id, attempt_ref: null, sha256: id.padEnd(64, "0"), quiz_title: "Quiz", group_label: null, raw_started: null, raw_completed: null, duration_seconds: null,
      raw_grade: null, reported_grade: 5, reported_max_grade: 5, questions: [question(figures)], warnings: [],
    });
    const { quiz, figureFiles } = assembleQuiz([attempt("a1", [figure]), attempt("a2", [figure]), attempt("a3", [figure])], { quizId: "q", actor });
    expect(quiz.questions[0].figures).toEqual([{ sha256: "a".repeat(64), width: 10, height: 8 }]);
    expect([...figureFiles.keys()]).toEqual(["a".repeat(64)]);
  });

  test("two questions with the same wording but different diagrams are two questions", () => {
    const fig = (c: string) => ({ bytes: new Uint8Array([1]), sha256: c.repeat(64), width: 5, height: 5 });
    const question = (figures: ReturnType<typeof fig>[]) => ({ position: 1, page: 2, text: "Look at the diagram. What is it?", inline: false, type: "short_answer" as const, options: [], key: "tree", response: "tree", state: "Correct", mark: 5, raw_mark: "5.0 out of 5.0", max_mark: 5, comment: null, history: [], figures });
    const attempt = (id: string, figures: ReturnType<typeof fig>[]): ParsedAttempt => ({
      submission_id: id, attempt_ref: null, sha256: id.padEnd(64, "0"), quiz_title: "Quiz", group_label: null, raw_started: null, raw_completed: null, duration_seconds: null,
      raw_grade: null, reported_grade: 5, reported_max_grade: 5, questions: [question(figures)], warnings: [],
    });
    const { quiz } = assembleQuiz([attempt("a1", [fig("a")]), attempt("a2", [fig("b")])], { quizId: "q", actor });
    expect(quiz.questions).toHaveLength(2);
    expect(quiz.questions.map((q) => q.figures[0].sha256).sort()).toEqual(["a".repeat(64), "b".repeat(64)]);
  });

  test("the blank is shown even when the first student to be read gave no answer", () => {
    const question = (text: string, response: string | null) => ({ position: 1, page: 2, text, inline: true, type: "short_answer" as const, options: [], key: "ALU", response, state: "Correct", mark: 5, raw_mark: "5.0 out of 5.0", max_mark: 5, comment: null, history: [] });
    const attempt = (id: string, text: string, response: string | null): ParsedAttempt => ({
      submission_id: id, attempt_ref: null, sha256: id.padEnd(64, "0"), quiz_title: "Quiz", group_label: null, raw_started: null, raw_completed: null, duration_seconds: null,
      raw_grade: null, reported_grade: 5, reported_max_grade: 5, questions: [question(text, response)], warnings: [],
    });
    const rest = "is the computing component that performs arithmetic and logical operations in the Von Neumann model.";
    const { quiz } = assembleQuiz([attempt("a1", `The ${rest}`, null), attempt("a2", `The ALU ${rest}`, "ALU"), attempt("a3", `The arithmetic ${rest}`, "arithmetic")], { quizId: "q", actor });
    expect(quiz.questions.map((q) => q.text)).toEqual([`The ____ ${rest}`]);
  });

  test("a gap to fill is answered by gap, not by the history's list of words, and its key is read from the brackets", () => {
    const text = (one: string, two: string) => `A computer ${one} is a group of computers that talk to each other through a physical connection and shared ${two} .`;
    const attempt = (id: string, sentence: string, mark: number): ParsedAttempt => ({
      submission_id: id, attempt_ref: null, sha256: id.length.toString(16).padEnd(64, "0"), quiz_title: "Quiz", group_label: null, raw_started: null, raw_completed: null, duration_seconds: null,
      raw_grade: null, reported_grade: mark, reported_max_grade: 5, warnings: [],
      questions: [{
        position: 1, page: 2, text: sentence.replace(/\s*\[[^\]]*\]\s*/g, " ").trim(), sentence, inline: true, type: "fill_blanks" as const, options: [], key: null,
        response: "network communication", // the history gives the two words, in no order that says which gap each is in
        state: "Partially correct", mark, raw_mark: `${mark} out of 5`, max_mark: 5, comment: null, history: [],
      }],
    });
    const { quiz, attempts } = assembleQuiz(
      [
        attempt("swapped", text("communication [network]", "network [protocols]"), 0),
        attempt("half", text("network", "communication [protocols]"), 2.5),
        attempt("right", text("network", "protocols"), 5),
      ],
      { quizId: "q", actor },
    );
    expect(quiz.questions).toHaveLength(1);
    expect(quiz.questions[0].key).toBe("network; protocols");
    const response = (id: string) => attempts.find((a) => a.submission_id === id)!.responses[0].response;
    expect(response("swapped")).toBe("communication; network");
    expect(response("half")).toBe("network; communication");
    expect(response("swapped")).not.toBe(response("half"));
  });

  test("two questions of one attempt are never merged, however alike their wording", () => {
    const question = (position: number, text: string) => ({ position, page: 2, text, inline: true, type: "short_answer" as const, options: [], key: null, response: "x", state: "Correct", mark: 5, raw_mark: "5.0 out of 5.0", max_mark: 5, comment: null, history: [] });
    const one: ParsedAttempt = {
      submission_id: "a1", attempt_ref: null, sha256: "a1".padEnd(64, "0"), quiz_title: "Quiz", group_label: null, raw_started: null, raw_completed: null, duration_seconds: null, raw_grade: null, reported_grade: 10, reported_max_grade: 10,
      questions: [question(1, "Name the process that moves water out through the leaves of a plant."), question(2, "Name the process that moves water in through the roots of a plant.")], warnings: [],
    };
    expect(assembleQuiz([one], { quizId: "q", actor }).quiz.questions).toHaveLength(2);
  });

  test("two files with the same id are refused", async () => {
    const [a] = await all();
    expect(() => assembleQuiz([a, a], { quizId: "q", actor })).toThrow(QuizImportError);
  });
});

describe("attempts printed before marking by hand", () => {
  const DIR_UNMARKED = new URL("../../fixtures/synthetic/quiz-moodle-unmarked-01/", import.meta.url);
  const read = async () => {
    const names = readdirSync(DIR_UNMARKED).filter((f) => f.endsWith(".pdf")).sort();
    return Promise.all(names.map((f) => readAttemptReview(f, new Uint8Array(readFileSync(new URL(f, DIR_UNMARKED))))));
  };

  test("typed answers and essays are left without a mark, and closed questions keep Moodle's", async () => {
    const [, second] = await read();
    const by = (type: string) => second.questions.filter((q) => q.type === type);
    expect(by("essay").every((q) => q.mark === null && q.state === "Requires grading")).toBe(true);
    expect(by("short_answer").every((q) => q.mark === null && q.state === "Requires grading")).toBe(true);
    expect(by("multiple_choice")[0].mark).toBe(0);
    expect(second.raw_grade).toBe("Not yet graded");
  });

  test("assembling them raises no warning: a mark still to be given is not a fault", async () => {
    const assembled = assembleQuiz(await read(), { quizId: "unmarked", actor, now: new Date("2027-02-01T00:00:00Z") });
    expect(assembled.warnings).toEqual([]);
    expect(assembled.attempts).toHaveLength(12);
    const waiting = assembled.attempts.flatMap((a) => a.responses).filter((r) => r.mark === null && r.state === "Requires grading");
    expect(waiting.length).toBeGreaterThan(0);
  });
});
