/**
 * The pictures in a quiz's questions, and which of them may be sent to the AI (ADR 0017, which amends ADR 0007). A picture in a
 * question is the same in every attempt and holds no student's data, so it is approved once for the whole quiz, here, and not
 * script by script. Only a picture the educator approved is sent, only with a request about its question (equal credit, a
 * scheme, a proposed mark: never feedback), and only if the image kept still matches the hash approved. The educator can leave
 * any picture out, and each call records which were sent.
 */

import { ownerOf } from "./assessment.ts";
import { base64, type SentFigure } from "./boundary.ts";
import { sha256Bytes } from "./extract.ts";
import { QuizFigureApproval, type Quiz, type QuizQuestion } from "./models.ts";
import { inTurn, loadQuiz, loadQuizFigure, madeOn, QUIZ_FIGURE_APPROVAL } from "./quizStore.ts";
import { WorkspaceError, type Workspace } from "./workspace.ts";

/** What a question's pictures come to for one request: those sent, each after its placeholder, and those left out. */
export interface QuestionFigures {
  sent: SentFigure[];
  /** The placeholders of the pictures not sent: not approved, or left out. */
  notSent: string[];
}

/** A question's pictures are named by their place in it, as a submission's are: [FIGURE_1], [FIGURE_2]. */
export const placeholderOf = (index: number) => `[FIGURE_${index + 1}]`;

/** The educator's approval of pictures for this quiz; none if it was made for another (a quiz imported again from other files needs a fresh sign-off). */
export async function loadFigureApproval(ws: Workspace, quiz: Quiz): Promise<QuizFigureApproval | null> {
  if (!(await ws.exists(QUIZ_FIGURE_APPROVAL))) return null;
  const parsed = QuizFigureApproval.safeParse(await ws.readJson(QUIZ_FIGURE_APPROVAL));
  if (!parsed.success) throw new WorkspaceError(`${QUIZ_FIGURE_APPROVAL} is not a valid record of the approved pictures`);
  return madeOn(parsed.data, quiz);
}

/** The hashes of the pictures the educator approved for sending. */
export async function approvedFigureHashes(ws: Workspace, quiz: Quiz): Promise<Set<string>> {
  return new Set((await loadFigureApproval(ws, quiz))?.figures ?? []);
}

/** What the educator said each picture shows, by hash. */
export async function figureDescriptions(ws: Workspace): Promise<Map<string, string>> {
  const quiz = await loadQuiz(ws);
  const approval = quiz ? await loadFigureApproval(ws, quiz) : null;
  return new Map((approval?.descriptions ?? []).filter((d) => d.text.trim()).map((d) => [d.sha256, d.text.trim()]));
}

/** Every distinct picture in the quiz, by hash, with its size and the questions that show it. */
export function quizPictures(quiz: Quiz): { sha256: string; width: number; height: number; questions: number[] }[] {
  const found = new Map<string, { sha256: string; width: number; height: number; questions: number[] }>();
  for (const q of [...quiz.questions].sort((a, b) => a.number - b.number)) {
    for (const f of q.figures) {
      const seen = found.get(f.sha256) ?? { sha256: f.sha256, width: f.width, height: f.height, questions: [] };
      seen.questions.push(q.number);
      found.set(f.sha256, seen);
    }
  }
  return [...found.values()];
}

/**
 * Approve exactly these pictures for sending, in place of any approved before. Each must be one the quiz shows. What the educator says
 * each shows is kept with them, for the screens that show the pictures; it is never sent.
 */
export function approveQuizFigures(ws: Workspace, sha256s: string[], descriptions: Record<string, string> = {}, now: Date = new Date()): Promise<QuizFigureApproval> {
  return inTurn(ws, async () => {
    const quiz = await loadQuiz(ws);
    if (!quiz) throw new WorkspaceError("import the quiz before approving its pictures");
    const shown = new Set(quizPictures(quiz).map((p) => p.sha256));
    const unknown = sha256s.filter((h) => !shown.has(h));
    if (unknown.length) throw new WorkspaceError("a picture to approve isn't in the quiz");
    const record = QuizFigureApproval.parse({
      quiz_id: quiz.id,
      descriptions: Object.entries(descriptions).filter(([h, text]) => shown.has(h) && text.trim()).map(([sha256, text]) => ({ sha256, text: text.trim() })).sort((a, b) => a.sha256.localeCompare(b.sha256)),
      figures: [...new Set(sha256s)].sort(),
      provenance: { source: "manual entry", transformation: "approved", actor: ownerOf(ws), timestamp: now.toISOString(), input_hashes: quiz.provenance.input_hashes },
    });
    await ws.writeJson(QUIZ_FIGURE_APPROVAL, record, { private: true });
    return record;
  });
}

/**
 * Each question's pictures as they may be sent now: those approved, read from the workspace and checked against their hash, in a format
 * the AI accepts. Refused if an approved picture's image is missing or changed, since its approval no longer holds.
 */
export async function questionFigures(ws: Workspace, quiz: Quiz): Promise<Map<string, QuestionFigures>> {
  const approved = await approvedFigureHashes(ws, quiz);
  const out = new Map<string, QuestionFigures>();
  const bytesOf = new Map<string, string>();
  for (const q of quiz.questions) {
    if (!q.figures.length) continue;
    const figures: QuestionFigures = { sent: [], notSent: [] };
    for (const [i, f] of q.figures.entries()) {
      const placeholder = placeholderOf(i);
      if (!approved.has(f.sha256)) {
        figures.notSent.push(placeholder);
        continue;
      }
      let data = bytesOf.get(f.sha256);
      if (data === undefined) {
        const bytes = await loadQuizFigure(ws, f.sha256);
        if (!bytes || sha256Bytes(bytes) !== f.sha256) throw new WorkspaceError(`question ${q.number}'s picture isn't the image you approved (it is missing or changed); import the quiz again, or leave it out`);
        data = base64(bytes);
        bytesOf.set(f.sha256, data);
      }
      figures.sent.push({ placeholder, media_type: "image/png", data, approved_sha256: f.sha256 });
    }
    out.set(q.id, figures);
  }
  return out;
}

/** The lines that say where a question's pictures are in what is sent: each sent after its placeholder, and each not sent marked so. */
export const figureLines = (figures: QuestionFigures | undefined): string[] =>
  !figures ? [] : [...figures.sent.map((f) => `A picture the question shows, sent here: ${f.placeholder}`), ...figures.notSent.map((p) => `A picture the question shows: ${p}`)]; // a picture not sent is marked so where it was, as the request is rendered

/** A question's pictures in the block of a request about it: after its text, only the sent ones carrying their image. */
export const figureFields = (figures: QuestionFigures | undefined) => (figures && (figures.sent.length || figures.notSent.length) ? { figures: figures.sent, figures_not_sent: figures.notSent } : {});



/** The hash of the picture a placeholder stands for in a question, so a call's record can say which picture was withheld, not only that one was. */
export const figureHashOf = (quiz: Quiz, questionId: string, placeholder: string): string | null => quiz.questions.find((q) => q.id === questionId)?.figures[Number(/^\[FIGURE_(\d+)\]$/.exec(placeholder)?.[1]) - 1]?.sha256 ?? null;
