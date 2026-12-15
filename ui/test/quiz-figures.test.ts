/** A question's picture goes to the AI only once approved for the whole quiz, only with a request about marking, and is recorded (ADR 0017). */

import { readFileSync, readdirSync } from "node:fs";
import { beforeEach, expect, test } from "vitest";
import { fakeAnthropic, type Reply } from "../../proxy/test/fakeAnthropic.ts";
import {
  approveQuizFigures, approveQuizText, figureDescriptions, bytesSource, encodePng, importQuizReviews, loadQuiz, planMarkProposals, planQuizFeedback, quizPictures, runMarkProposals, markResponse, loadQuizAttempts,
  sha256Bytes, QUIZ_FIGURES, QUIZ_MARK_PROMPT_VERSION, WorkspaceError, type Workspace,
} from "../src/core/index.ts";
import { newWorkspace } from "./proxyHarness.ts";

const DIR = new URL("../../fixtures/synthetic/quiz-moodle-01/", import.meta.url);
const sources = () => readdirSync(DIR).filter((f) => f.endsWith(".pdf")).map((f) => bytesSource(f, new Uint8Array(readFileSync(new URL(f, DIR)))));
const proposes = () => (): Reply => ({
  message: { model: "claude-sonnet-5", content: [{ type: "text", text: JSON.stringify({ mark: 5, reason: "It names the pigment.", evidence: ["key"] }) }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 } },
  requestId: "req_fig",
});

let ws: Workspace;
let client: Awaited<ReturnType<typeof newWorkspace>>["client"];
let replies: ((body: any) => Reply)[];
let sent: any[];
let picture: Uint8Array;
let hash: string;
let questionId: string; // the question that shows the picture
beforeEach(async () => {
  replies = [];
  const fake = fakeAnthropic(replies);
  sent = fake.sent;
  ({ ws, client } = await newWorkspace("figures-1", { provider: fake.provider }));
  await importQuizReviews(ws, sources());
  // The synthetic quiz has no pictures: give one question a small invented one, as the importer would keep it.
  picture = encodePng(2, 2, 2, new Uint8Array(12).fill(120));
  hash = sha256Bytes(picture);
  const quiz = (await loadQuiz(ws))!;
  const q = quiz.questions.find((x) => x.type === "short_answer" && x.key)!;
  questionId = q.id;
  q.figures = [{ sha256: hash, width: 2, height: 2 }];
  await ws.writeJson("quiz.json", quiz, { private: true });
  await ws.writeBytes(`${QUIZ_FIGURES}/${hash}.png`, picture);
  await ws.secure();
  await approveQuizText(ws);
});

const askFor = async () => (await planMarkProposals(ws, client)).asks.find((a) => a.question_id === questionId)!;

test("a picture no one approved is not sent, and the request says one was left out", async () => {
  const ask = await askFor();
  const [block] = ask.request.blocks;
  expect(block.figures ?? []).toEqual([]);
  expect(block.figures_not_sent).toEqual(["[FIGURE_1]"]);
  expect(block.text).toContain("A picture the question shows: [FIGURE_1]");
});

test("an approved picture goes with the request about its question, after its placeholder, and the call records it by hash", async () => {
  await approveQuizFigures(ws, [hash]);
  const plan = await planMarkProposals(ws, client);
  const ask = plan.asks.find((a) => a.question_id === questionId)!;
  expect(ask.request.blocks[0].figures).toMatchObject([{ placeholder: "[FIGURE_1]", media_type: "image/png", approved_sha256: hash }]);
  expect(plan.asks.filter((a) => a.question_id !== questionId).every((a) => !(a.request.blocks[0].figures ?? []).length)).toBe(true);
  replies.push(...plan.asks.map(() => proposes()));
  const result = await runMarkProposals(ws, plan, { proxy: client });
  expect(result.stopped).toBeNull();
  expect(JSON.stringify(sent)).toContain('"type":"image"');
  const recorded = (await ws.fs.list("quiz-calls")).filter((e) => e.kind === "file" && e.name.startsWith(`${ask.key}--`));
  expect(recorded.length).toBe(1);
  const record = (await ws.readJson(`quiz-calls/${recorded[0].name}`)) as any;
  expect(record.figures).toEqual({ sent: [{ placeholder: "[FIGURE_1]", sha256: hash }], not_sent: [] });
  expect(JSON.stringify(record)).not.toContain(Buffer.from(picture).toString("base64"));
});

test("a call's record names a picture that was withheld by its hash, not only its placeholder", async () => {
  const plan = await planMarkProposals(ws, client);
  const ask = plan.asks.find((a) => a.question_id === questionId)!;
  replies.push(...plan.asks.map(() => proposes()));
  await runMarkProposals(ws, plan, { proxy: client });
  const name = (await ws.fs.list("quiz-calls")).find((e) => e.kind === "file" && e.name.startsWith(`${ask.key}--`))!.name;
  expect(((await ws.readJson(`quiz-calls/${name}`)) as any).figures).toEqual({ sent: [], not_sent: [{ placeholder: "[FIGURE_1]", sha256: hash }] });
});

test("an approval belongs to its quiz: the same picture in a quiz imported from other files needs a fresh sign-off", async () => {
  await approveQuizFigures(ws, [hash]);
  expect((await askFor()).request.blocks[0].figures).toHaveLength(1);
  const quiz = (await loadQuiz(ws))!;
  quiz.provenance.input_hashes = ["f".repeat(64)];
  await ws.writeJson("quiz.json", quiz, { private: true });
  await approveQuizText(ws);
  const [block] = (await askFor()).request.blocks;
  expect(block.figures ?? []).toEqual([]);
  expect(block.figures_not_sent).toEqual(["[FIGURE_1]"]);
});

test("what the educator says a picture shows is kept with the approval, is never sent, and belongs to the same quiz", async () => {
  await approveQuizFigures(ws, [hash], { [hash]: "  A tree of folders.  " });
  expect((await figureDescriptions(ws)).get(hash)).toBe("A tree of folders.");
  expect(JSON.stringify((await askFor()).request)).not.toContain("A tree of folders");
});

test("the approval is in the published contract, so the schema accepts what the app writes", async () => {
  const schema = JSON.parse(readFileSync(new URL("../../contract/feedbacker.schema.json", import.meta.url), "utf8"));
  expect(JSON.stringify(schema.oneOf)).toContain("QuizFigureApproval");
});

test("the educator can leave a picture out again, and then it is not sent", async () => {
  await approveQuizFigures(ws, [hash]);
  await approveQuizFigures(ws, []);
  expect((await askFor()).request.blocks[0].figures ?? []).toEqual([]);
});

test("feedback to a student is never sent a picture, even an approved one", async () => {
  await approveQuizFigures(ws, [hash]);
  const [attempt] = await loadQuizAttempts(ws);
  await markResponse(ws, { submission_id: attempt.submission_id, question_id: questionId, mark: 0 });
  const plan = await planQuizFeedback(ws, client);
  for (const ask of plan.asks) expect(ask.request.blocks.flatMap((b) => b.figures ?? [])).toEqual([]);
  expect(JSON.stringify(plan.asks.map((a) => a.request))).not.toContain("[FIGURE_");
});

test("an approved picture whose image changed is refused: its approval no longer holds", async () => {
  await approveQuizFigures(ws, [hash]);
  await ws.writeBytes(`${QUIZ_FIGURES}/${hash}.png`, new Uint8Array([1, 2, 3]));
  await expect(planMarkProposals(ws, client)).rejects.toBeInstanceOf(WorkspaceError);
  expect(sent).toEqual([]);
});

test("only a picture the quiz shows can be approved", async () => {
  await expect(approveQuizFigures(ws, ["0".repeat(64)])).rejects.toThrow(/isn't in the quiz/);
  expect(quizPictures((await loadQuiz(ws))!)).toEqual([{ sha256: hash, width: 2, height: 2, questions: expect.any(Array) }]);
});

test("the prompt in use is the marking one, unchanged by pictures", async () => {
  expect((await askFor()).request.prompt.version).toBe(QUIZ_MARK_PROMPT_VERSION);
});
