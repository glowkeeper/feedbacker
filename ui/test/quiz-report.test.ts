/** The report on a quiz's marking: variance, recommended corrections, exclusions and the educator's comments. */

import { readFileSync, readdirSync } from "node:fs";
import { beforeEach, expect, test } from "vitest";
import {
  bytesSource, checkImportedQuiz, decideFinding, exportQuizReport, importQuizReviews, loadCheckedQuiz, loadRecommendations, quizReportBlocks, quizVariance,
  recommendCorrection, removeCorrection, setDesignComments, toMarkdown, VARIANCE_IS_A_PATTERN, WorkspaceError, type Workspace,
} from "../src/core/index.ts";
import { newWorkspace } from "./proxyHarness.ts";

const DIR = new URL("../../fixtures/synthetic/quiz-moodle-01/", import.meta.url);
const sources = () => readdirSync(DIR).filter((f) => f.endsWith(".pdf")).map((f) => bytesSource(f, new Uint8Array(readFileSync(new URL(f, DIR)))));

let ws: Workspace;
beforeEach(async () => {
  ({ ws } = await newWorkspace());
  await importQuizReviews(ws, sources());
});

/** The first finding on a question, accepted, and the first response in it. */
async function acceptOn(questionId: string, kind = "equal_answers_unequal_marks") {
  const finding = (await checkImportedQuiz(ws)).findings.find((f) => f.question_id === questionId && f.kind === kind)!;
  await decideFinding(ws, finding.id, "accepted");
  return { finding, response: finding.compared[0] };
}

test("variance counts full, partial and no marks on each question, and for each group that met it", async () => {
  const { quiz, attempts } = await loadCheckedQuiz(ws);
  const rows = quizVariance(quiz, attempts).filter((r) => r.question_id === "q05");
  expect(rows.map((r) => [r.group, r.students, r.full, r.partial, r.none, r.unmarked])).toEqual([
    [null, 12, 7, 3, 2, 0],
    ["Group 1 - Tuesday", 7, 4, 2, 1, 0],
    ["Group 2 - Wednesday", 5, 3, 1, 1, 0],
  ]);
});

test("a question only one group met is counted once", async () => {
  const { quiz, attempts } = await loadCheckedQuiz(ws);
  expect(quizVariance(quiz, attempts).filter((r) => r.question_id === "q04")).toHaveLength(1);
});

test("a response with no mark recorded is counted apart", async () => {
  const { quiz, attempts } = await loadCheckedQuiz(ws);
  const [all] = quizVariance(quiz, attempts).filter((r) => r.question_id === "q01");
  expect(all.unmarked).toBe(1);
  expect(all.full + all.partial + all.none + all.unmarked).toBe(all.students);
});

test("a correction is recommended only on a response in an accepted finding", async () => {
  const finding = (await checkImportedQuiz(ws)).findings[0];
  const input = { submission_id: finding.compared[0].submission_id, question_id: finding.question_id, proposed_mark: 5, reason: "Equal to the full-mark answers." };
  await expect(recommendCorrection(ws, input)).rejects.toBeInstanceOf(WorkspaceError);
  await decideFinding(ws, finding.id, "rejected");
  await expect(recommendCorrection(ws, input)).rejects.toBeInstanceOf(WorkspaceError);
  await decideFinding(ws, finding.id, "accepted");
  await recommendCorrection(ws, input);
  expect((await loadRecommendations(ws))!.corrections).toHaveLength(1);
});

test("a proposed mark can't be more than the question is worth", async () => {
  const { finding, response } = await acceptOn("q04");
  await expect(recommendCorrection(ws, { submission_id: response.submission_id, question_id: finding.question_id, proposed_mark: 6, reason: "x" })).rejects.toThrow("more than");
});

test("recommending again for the same response replaces it", async () => {
  const { finding, response } = await acceptOn("q04");
  const input = { submission_id: response.submission_id, question_id: finding.question_id, reason: "Equal answers." };
  await recommendCorrection(ws, { ...input, proposed_mark: 5 });
  await recommendCorrection(ws, { ...input, proposed_mark: 2.5 });
  expect((await loadRecommendations(ws))!.corrections.map((c) => c.proposed_mark)).toEqual([2.5]);
});

test("the report has the table of marks, the schedule with the recorded mark and page, the exclusions and the comments", async () => {
  const { finding } = await acceptOn("q04");
  const lost = finding.compared.find((c) => c.mark === 0)!;
  await recommendCorrection(ws, { submission_id: lost.submission_id, question_id: "q04", proposed_mark: 5, reason: "The same answer as the full-mark answers." });
  await setDesignComments(ws, "Too much of the quiz asks for recall.\nOne question had two possible keys.");
  const { paths, blocks } = await exportQuizReport(ws);
  expect(paths).toHaveLength(2);
  const text = toMarkdown(blocks);
  expect(text).toContain("not an amendment");
  expect(text).toContain(VARIANCE_IS_A_PATTERN);
  expect(text).toMatch(new RegExp(`\\| ${lost.submission_id} \\| Q4: Which gas do plants absorb[^|]*\\| 0 \\| 5 \\| The same answer as the full-mark answers\\. \\| \\d+ \\|`));
  expect(text).toContain("Disputed synonyms");
  expect(text).toContain("Too much of the quiz asks for recall.");
  expect(text).not.toMatch(/S2701\d{3}/);
});

test("the report never says one version was easier", async () => {
  const text = toMarkdown((await exportQuizReport(ws)).blocks);
  expect(text.match(/easier/g)).toHaveLength(1); // only in the sentence that says it can't be concluded
  expect(text).toContain("not evidence that one version of a question was easier");
});

test("with nothing recommended the report says so", async () => {
  const text = toMarkdown((await exportQuizReport(ws)).blocks);
  expect(text).toContain("No corrections are recommended.");
  expect(text).toContain("None recorded.");
});

test("a correction whose finding is no longer accepted stops the report", async () => {
  const { finding, response } = await acceptOn("q04");
  await recommendCorrection(ws, { submission_id: response.submission_id, question_id: "q04", proposed_mark: 5, reason: "x" });
  await decideFinding(ws, finding.id, "rejected");
  await expect(exportQuizReport(ws)).rejects.toThrow("not on an accepted finding");
});

test("a correction can be taken back, and the report works again", async () => {
  const { finding, response } = await acceptOn("q04");
  await recommendCorrection(ws, { submission_id: response.submission_id, question_id: "q04", proposed_mark: 5, reason: "x" });
  await decideFinding(ws, finding.id, "rejected");
  await expect(exportQuizReport(ws)).rejects.toThrow("take the correction back");
  await removeCorrection(ws, response.submission_id, "q04");
  expect((await loadRecommendations(ws))!.corrections).toEqual([]);
  await exportQuizReport(ws);
});

test("a blank reason or a negative mark is refused clearly", async () => {
  const { finding, response } = await acceptOn("q04");
  const input = { submission_id: response.submission_id, question_id: finding.question_id, proposed_mark: 5, reason: "x" };
  await expect(recommendCorrection(ws, { ...input, reason: "   " })).rejects.toBeInstanceOf(WorkspaceError);
  await expect(recommendCorrection(ws, { ...input, proposed_mark: -1 })).rejects.toBeInstanceOf(WorkspaceError);
});

test("recommendations belong to the marks they were made on: other reviews leave them behind, the same ones keep them", async () => {
  await setDesignComments(ws, "Comment.");
  await importQuizReviews(ws, sources(), { replace: true });
  expect((await loadCheckedQuiz(ws)).recommendations?.design_comments).toBe("Comment.");
  await importQuizReviews(ws, sources().slice(0, 8), { replace: true });
  expect((await loadCheckedQuiz(ws)).recommendations).toBeNull();
});

test("a failed export leaves the last one as it was", async () => {
  const { paths } = await exportQuizReport(ws);
  const before = await ws.fs.readBytes(paths[0]);
  const real = ws.writeExport.bind(ws);
  ws.writeExport = async (name, ext, content) => {
    if (ext === "docx") throw new Error("disk full");
    return real(name, ext, content);
  };
  await setDesignComments(ws, "Changed.");
  await expect(exportQuizReport(ws)).rejects.toThrow("disk full");
  ws.writeExport = real;
  expect(await ws.fs.readBytes(paths[0])).toEqual(before);
  expect(await ws.fs.readBytes(paths[1])).not.toBeNull();
});

test("the blocks can be built without a workspace", async () => {
  const { quiz, attempts, checks } = await loadCheckedQuiz(ws);
  const blocks = quizReportBlocks({ quiz, attempts, findings: checks.findings, equivalences: [], decisions: new Map(), recommendations: null, noRubric: null, schemes: null });
  expect(blocks[0]).toMatchObject({ kind: "heading", level: 1 });
});
