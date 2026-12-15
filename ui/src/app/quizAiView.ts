/**
 * What the "Quiz and the AI" screen shows, read from the workspace: whether it has been said that no rubric was supplied,
 * the AI's suggestions of equal credit with the educator's decision on each, and the schemes the AI suggested with the
 * ones the educator adopted. Everything here is labelled as the AI's, apart from what the educator decided or wrote.
 */

import { quizTextState, type QuizTextStatus, answerWords, EQUIVALENCE_EVIDENCE, loadCheckedQuiz, notClearWords, questionLabel, RUBRIC, SCHEME_EVIDENCE_WORDS, type FindingDecision, type QuizFigure, type Workspace } from "../core/index.ts";

export interface EqualCreditView {
  id: string;
  question: string;
  text: string; // the question as written, in full
  key: string | null;
  figures: QuizFigure[]; // the pictures the question shows
  /** The answers the AI says deserve the same credit, as it was sent them; the key is said to be. */
  answers: string[];
  reason: string;
  relied_on: string;
  decision: FindingDecision | null;
}

export interface SchemeView {
  question_id: string;
  question: string;
  text: string;
  key: string | null;
  figures: QuizFigure[];
  suggestion: string;
  relied_on: string;
  not_clear: string;
  /** The scheme the educator adopted, if they did, and whether they changed the AI's words. */
  adopted: { text: string; edited: boolean } | null;
}

export interface QuizAiView {
  /** Whether a rubric is held, which makes it untrue that none was supplied. */
  rubricSupplied: boolean;
  textApproval: QuizTextStatus; // whether the quiz's anonymised text is approved, which the AI is not asked anything without
  noRubric: { note: string | null } | null;
  /** Whether the AI has been asked about equal credit, which it may have been without suggesting anything. */
  equalCreditAsked: boolean;
  equalCredit: EqualCreditView[];
  schemes: SchemeView[];
}

export async function quizAiView(ws: Workspace): Promise<QuizAiView> {
  const [{ quiz, decisions, equivalences, equivalencesAsked, noRubric, schemes }, rubricSupplied] = await Promise.all([loadCheckedQuiz(ws), ws.exists(RUBRIC)]);
  const questions = new Map(quiz.questions.map((q) => [q.id, q]));
  const adopted = new Map((schemes?.adopted ?? []).map((a) => [a.question_id, a]));
  // A suggestion for a question the quiz no longer has can't be shown, or decided on.
  const known = <T extends { question_id: string }>(items: T[]) => items.filter((x) => questions.has(x.question_id));
  return {
    rubricSupplied,
    textApproval: (await quizTextState(ws))?.status ?? "none",
    noRubric: noRubric ? { note: noRubric.note ?? null } : null,
    equalCreditAsked: equivalencesAsked,
    equalCredit: known(equivalences).map((e) => ({
      id: e.id,
      question: questionLabel(questions.get(e.question_id)!),
      text: questions.get(e.question_id)!.text.replace(/[ \t]+/gu, " ").trim(),
      key: questions.get(e.question_id)!.key?.trim() || null,
      figures: questions.get(e.question_id)!.figures,
      answers: e.answers.map(answerWords),
      reason: e.reason,
      relied_on: e.evidence.map((x) => EQUIVALENCE_EVIDENCE[x]).join(", "),
      decision: decisions.get(e.id) ?? null,
    })),
    schemes: known(schemes?.suggestions ?? [])
      .map((s) => ({ s, q: questions.get(s.question_id)! }))
      .sort((a, b) => a.q.number - b.q.number)
      .map(({ s, q }) => {
        const taken = adopted.get(s.question_id);
        return { question_id: s.question_id, question: questionLabel(q), text: q.text.replace(/[ \t]+/gu, " ").trim(), key: q.key?.trim() || null, figures: q.figures, suggestion: s.text, relied_on: s.evidence.map((x) => SCHEME_EVIDENCE_WORDS[x]).join(", "), not_clear: notClearWords(s), adopted: taken ? { text: taken.text, edited: taken.edited } : null };
      }),
  };
}
