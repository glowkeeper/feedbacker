/**
 * The quiz's anonymised text, and the educator's approval of it. Nothing about a quiz's answers goes to the AI until it has been
 * approved, as a submission's text isn't: every answer a student wrote and every comment on one is redacted by the rules and the
 * pseudonym key, the ones with something redacted are listed for review, and the educator approves the whole of it. The approval records
 * a hash of exactly that text, so it stands only while the answers, the rules and the key leave it unchanged.
 */

import { ownerOf } from "./assessment.ts";
import { apply, detect, loadRules } from "./anonymise.ts";
import { QuizTextApproval, type Quiz, type QuizAttempt } from "./models.ts";
import { educatorMarks, inTurn, loadQuiz, loadQuizAttempts, QUIZ_TEXT_APPROVAL } from "./quizStore.ts";
import { sha256Text } from "./text.ts";
import { WorkspaceError, type PseudonymKey, type Workspace } from "./workspace.ts";

/** The question types whose answers are words a student wrote; a choice is one of the quiz's own options. */
const WRITTEN = new Set(["short_answer", "fill_blanks", "essay"]);

export type TextField = "answer" | "marker's comment" | "your comment";

/** A piece of text the AI could be sent, as it was written. */
export interface QuizText {
  id: string;
  submission_id: string;
  question_id: string;
  question: number;
  field: TextField;
  text: string;
}

/** What the quiz has that a student or a marker wrote, in a fixed order. */
export async function quizTexts(ws: Workspace, quiz: Quiz, attempts: QuizAttempt[]): Promise<QuizText[]> {
  const number = new Map(quiz.questions.map((q) => [q.id, q] as const));
  const out: QuizText[] = [];
  const add = (submission_id: string, question_id: string, field: TextField, text: string | null | undefined) => {
    const q = number.get(question_id);
    if (q && text?.trim()) out.push({ id: `${submission_id}/${question_id}/${field}`, submission_id, question_id, question: q.number, field, text });
  };
  for (const a of [...attempts].sort((x, y) => x.submission_id.localeCompare(y.submission_id))) {
    for (const r of [...a.responses].sort((x, y) => (x.position ?? 0) - (y.position ?? 0))) {
      if (WRITTEN.has(number.get(r.question_id)?.type ?? "")) add(a.submission_id, r.question_id, "answer", r.response);
      add(a.submission_id, r.question_id, "marker's comment", r.comment);
    }
  }
  for (const m of await educatorMarks(ws, quiz)) add(m.submission_id, m.question_id, "your comment", m.comment);
  return out;
}

export interface Replacement {
  placeholder: string;
  kind: string;
  value: string; // what was there, shown on the educator's screen only
}

export interface FlaggedText {
  id: string;
  submission_id: string;
  question: number;
  field: TextField;
  anonymised: string;
  replacements: Replacement[];
}

export type QuizTextStatus = "none" | "approved" | "stale";

export interface QuizTextState {
  texts: number;
  /** The pieces of text with something redacted, for the educator to review. */
  flagged: FlaggedText[];
  /** The hash of all the anonymised text, which an approval is of. */
  sha256: string;
  status: QuizTextStatus;
  approvedAt: string | null;
}

/** The text anonymised as it is now, without keeping anything it adds to the key. */
function anonymised(texts: QuizText[], key: PseudonymKey, rules: Awaited<ReturnType<typeof loadRules>>): { all: [string, string][]; flagged: FlaggedText[] } {
  const all: [string, string][] = [];
  const flagged: FlaggedText[] = [];
  for (const t of texts) {
    const spans = detect(t.text, key, rules);
    const [text, made] = apply(t.text, spans, key);
    all.push([t.id, text]);
    if (spans.length) {
      const points = [...t.text];
      flagged.push({
        id: t.id,
        submission_id: t.submission_id,
        question: t.question,
        field: t.field,
        anonymised: text,
        replacements: spans.map((s, i) => ({ placeholder: made[i]?.replacement ?? "", kind: s.kind.toLowerCase(), value: points.slice(s.start, s.end).join("") })),
      });
    }
  }
  return { all, flagged };
}

/** What the quiz's text is now, and whether the educator's approval still stands; null where there is no quiz. */
export async function quizTextState(ws: Workspace): Promise<QuizTextState | null> {
  const quiz = await loadQuiz(ws);
  if (!quiz) return null;
  const texts = await quizTexts(ws, quiz, await loadQuizAttempts(ws));
  const key = structuredClone(await ws.readKey()); // reading is not keeping: a token this makes is not written
  const { all, flagged } = anonymised(texts, key, await loadRules(ws));
  const sha256 = sha256Text(JSON.stringify(all));
  const approval = (await ws.exists(QUIZ_TEXT_APPROVAL)) ? QuizTextApproval.safeParse(await ws.readJson(QUIZ_TEXT_APPROVAL)).data : undefined;
  return {
    texts: texts.length,
    flagged,
    sha256,
    status: !approval ? "none" : approval.approved_text_sha256 === sha256 ? "approved" : "stale",
    approvedAt: approval?.provenance.timestamp ?? null,
  };
}

/** Approve the quiz's anonymised text as it is now. */
export function approveQuizText(ws: Workspace, now: Date = new Date()): Promise<QuizTextApproval> {
  return inTurn(ws, async () => {
    const quiz = await loadQuiz(ws);
    if (!quiz) throw new WorkspaceError("import the quiz before approving its anonymised text");
    // The tokens the reviewed text needs are kept now, so what is sent later is what was reviewed.
    const texts = await quizTexts(ws, quiz, await loadQuizAttempts(ws));
    const key = await ws.readKey();
    const known = key.tokens.length;
    const { all, flagged } = anonymised(texts, key, await loadRules(ws));
    if (key.tokens.length !== known) await ws.writeKey(key);
    const record = QuizTextApproval.parse({
      approved_text_sha256: sha256Text(JSON.stringify(all)),
      texts: texts.length,
      flagged: flagged.length,
      provenance: { source: "manual entry", transformation: "approved", actor: ownerOf(ws), timestamp: now.toISOString(), input_hashes: quiz.provenance.input_hashes },
    });
    await ws.writeJson(QUIZ_TEXT_APPROVAL, record, { private: true });
    return record;
  });
}

/** Take back the approval; nothing happens if there is none. */
export function withdrawQuizTextApproval(ws: Workspace): Promise<void> {
  return inTurn(ws, async () => {
    if (await ws.exists(QUIZ_TEXT_APPROVAL)) await ws.fs.remove(QUIZ_TEXT_APPROVAL);
  });
}
