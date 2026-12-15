/**
 * Reading Moodle quiz attempt reviews: the pages a teacher saves (usually
 * printed to PDF from the browser) for each student's attempt. Each file
 * becomes a `ParsedAttempt`, and a cohort of them is assembled into one `Quiz`
 * and a `QuizAttempt` for each student.
 *
 * The pages are read by where the words sit, not by the order they come in
 * the file, because the order is not reliable. A question has an information
 * column on the left (its number, state, mark) and a content column on the
 * right (the wording, the options, the key, the comment, then a history table
 * of everything the student and the marker did). The student's name is on the
 * cover; it is never read into the result, and the student is identified by
 * the file name alone.
 *
 * Nothing here is sent anywhere. The key and the question wording are
 * sensitive assessment material.
 */

import { PdfDocument } from "./pdf/pdfDocument.ts";
import { extractWords, type Word } from "./pdf/text.ts";
import { MIN_FIGURE_PT, sha256Bytes } from "./extract.ts";
import { encodePng } from "./png.ts";
import { QuestionType, Quiz, QuizAttempt, type Actor, type QuizFigure, type QuizGroup, type QuizQuestion } from "./models.ts";
import { clip, fold, parseNumber } from "./strings.ts";

// --- What a file gives -----------------------------------------------------------------------------------------------

export interface ParsedStep {
  step: number;
  time: string | null;
  action: string;
  state: string | null;
  raw_mark: string | null;
  mark: number | null;
}

/** A picture printed in a question, as a PNG. */
export interface ParsedFigure extends QuizFigure {
  bytes: Uint8Array;
}

export interface ParsedQuestion {
  /** Where it came in this student's attempt (questions are shuffled). */
  position: number;
  /** The page of the review it starts on. */
  page: number;
  text: string;
  /** Whether the wording has the student's own answer in it, so it differs from one student to the next. */
  inline: boolean;
  /** A gap to fill's sentence as printed, the right answer in [brackets] after a wrong one; null for any other question. */
  sentence?: string | null;
  type: QuestionType;
  options: string[];
  key: string | null;
  response: string | null;
  state: string | null;
  mark: number | null;
  raw_mark: string | null;
  max_mark: number | null;
  comment: string | null;
  history: ParsedStep[];
  /** The pictures in the question, in the order they are printed. */
  figures?: ParsedFigure[];
}

export interface ParsedAttempt {
  submission_id: string;
  /** Moodle's own number for the attempt, from the page footer. */
  attempt_ref: string | null;
  sha256: string;
  quiz_title: string;
  group_label: string | null;
  raw_started: string | null;
  raw_completed: string | null;
  duration_seconds: number | null;
  raw_grade: string | null;
  reported_grade: number | null;
  reported_max_grade: number | null;
  questions: ParsedQuestion[];
  warnings: string[];
}

export class QuizImportError extends Error {
  override name = "QuizImportError";
}

// --- Words in place -----------------------------------------------------------------------------------------------------

interface Placed {
  text: string;
  x0: number;
  x1: number;
  top: number;
  page: number;
}

const LIGATURES: Record<string, string> = { "ﬀ": "ff", "ﬃ": "ffi", "ﬄ": "ffl", "ﬁ": "fi", "ﬂ": "fl", "ﬆ": "st", "ﬅ": "st" };
const PRIVATE_USE = /[\uE000-\uF8FF\u25A0-\u25FF\u2713\u2714\u2717\u2718]/gu; // the radio and tick icons Moodle prints as glyphs
/**
 * Where things sit on a printed review. Distances across the page are fractions of its width or height, so a
 * different paper size or print scale reads the same; the rest are small distances between lines of text, in points.
 */
const LAYOUT = {
  /** Words in a row whose tops are this close are one row. */
  rowTolerance: 3,
  /** The printed date and title line is in the top of the page, and the address and page number in the bottom. */
  headerBelow: 0.05,
  footerAbove: 0.944,
  /** The content column starts this far right of the word "Question" (the information column is to its left). */
  contentOffset: 0.1,
  /** A word this far above where a question starts is still that question's. */
  startSlack: 6,
  /** The number after "Question" is set larger than the word, so it can sit this far above it, and this far to its right. */
  numberAbove: 8,
  numberRight: 40,
  /** "Question" labels are in one column when their left edges are this close. */
  sameColumn: 8,
  /** True and False, and an essay's answer, are set in from the question's own text by this much. */
  indent: 8,
} as const;

function place(word: Word, page: number): Placed | null {
  const text = [...word.chars].map((c) => LIGATURES[c.text] ?? c.text).join("").replace(PRIVATE_USE, "");
  return text ? { text, x0: word.x0, x1: word.x1, top: word.top, page } : null;
}

/** Words into rows in reading order: by page, then top (within a small tolerance), then left to right. */
function inRows(words: Placed[]): Placed[][] {
  const sorted = [...words].sort((a, b) => a.page - b.page || a.top - b.top || a.x0 - b.x0);
  const rows: Placed[][] = [];
  let anchor: Placed | null = null;
  for (const w of sorted) {
    if (anchor && anchor.page === w.page && w.top - anchor.top <= LAYOUT.rowTolerance) {
      rows[rows.length - 1].push(w);
    } else {
      rows.push([w]);
      anchor = w;
    }
  }
  for (const r of rows) r.sort((a, b) => a.x0 - b.x0);
  return rows;
}

const rowText = (row: Placed[]) => row.map((w) => w.text).join(" ");
const joined = (rows: string[]) => rows.join(" ").replace(/\s+/g, " ").trim();

// --- Reading one file ---------------------------------------------------------------------------------------------------

const CARD_LABELS = ["Status", "Started", "Completed", "Duration", "Grade"] as const;

function seconds(text: string): number | null {
  let total = 0;
  let any = false;
  for (const [pattern, factor] of [[/(\d+)\s*days?/, 86400], [/(\d+)\s*hours?/, 3600], [/(\d+)\s*mins?/, 60], [/(\d+)\s*secs?/, 1]] as const) {
    const m = pattern.exec(text);
    if (m) {
      total += Number(m[1]) * factor;
      any = true;
    }
  }
  return any ? total : null;
}

/** "Group 2 - Wednesday" at the end of the page title says which version the student sat. */
function splitTitle(title: string): { quiz: string; group: string | null } {
  const m = /^(.*?)\s+-\s+(Group\s+\S+(?:\s+-\s+[^-]+)?)$/.exec(title);
  return m ? { quiz: m[1].trim(), group: m[2].trim() } : { quiz: title, group: null };
}

/** A "Question N" label: the word, and the number beside it. */
interface Label {
  word: Placed;
  number: Placed;
  page: number;
  top: number;
}

interface Start {
  page: number;
  top: number;
  number: number;
  label: Label;
}

const LABEL_NUMBER = /^\d+$/;

/** The question a word belongs to: the last one that began at or above it. */
function owner(starts: Start[], page: number, top: number): number {
  let found = -1;
  for (let i = 0; i < starts.length; i++) {
    const s = starts[i];
    if (s.page < page || (s.page === page && s.top - LAYOUT.startSlack <= top)) found = i;
  }
  return found;
}

/** The columns of a question's history table, found from its header row. */
const COLUMNS = ["Step", "Time", "Action", "State", "Marks"] as const;

function historyOf(words: Placed[]): ParsedStep[] {
  const steps: { step: number; cells: Placed[][] }[] = [];
  let columns: number[] | null = null;
  for (const row of inRows(words)) {
    const header = COLUMNS.map((name) => row.find((w) => w.text === name));
    if (header.every((h) => h)) {
      columns = header.map((h) => h!.x0);
      continue;
    }
    for (const w of row) {
      if (!columns) continue; // a row before any header: its columns are unknown
      let c = 0;
      for (let i = 0; i < columns.length; i++) if (w.x0 >= columns[i] - 6) c = i;
      if (c === 0) {
        if (LABEL_NUMBER.test(w.text)) steps.push({ step: Number(w.text), cells: [[], [], [], [], []] });
        continue;
      }
      if (steps.length) steps[steps.length - 1].cells[c].push(w);
    }
  }
  return steps.map(({ step, cells }) => {
    const text = (i: number) => joined(inRows(cells[i]).map(rowText));
    const marks = text(4);
    return {
      step,
      time: text(1) || null,
      action: text(2),
      state: text(3) || null,
      raw_mark: marks || null,
      mark: marks ? parseNumber(marks) : null,
    };
  });
}

interface Body {
  text: string;
  type: QuestionType;
  options: string[];
  key: string | null;
  answerLine: string | null;
  comment: string | null;
  /** Moodle prints 'Word count: N' under an essay answer. */
  wordCount: boolean;
}

const KEY = /^The correct (answers?) (?:is|are):?\s*(.*)$/;
const YOURS = /^Your answer is (?:correct|incorrect|partially correct)\.?$/;
const COMMENT = /^Comment:\s*(.*)$/;
const ANSWER = /^Answer:\s*(.*)$/;
const SELECT = /^Select one( or more)?:?$/;
const OPTION = /^[a-z]\.\s+(.*)$/;

type Mode = "text" | "options" | "answer" | "key" | "comment";

function bodyOf(rows: Placed[][]): Body {
  const base = rows.length ? Math.min(...rows.map((r) => r[0].x0)) : 0;
  const lines: Record<Mode, string[]> = { text: [], options: [], answer: [], key: [], comment: [] };
  const truefalse: string[] = [];
  let mode: Mode = "text";
  let several = false;
  let answerSeen = false;
  let wordCount = false;
  let indentedRun = 0; // the rows at the end of the wording that are set in
  for (const row of rows) {
    const text = rowText(row);
    let m: RegExpExecArray | null;
    if (/^Word count: \d+$/.test(text) && mode === "text") {
      wordCount = true;
    } else if ((m = SELECT.exec(text))) {
      several = Boolean(m[1]);
      mode = "options";
    } else if ((m = KEY.exec(text))) {
      several ||= m[1] === "answers";
      if (m[2]) lines.key.push(m[2]);
      mode = "key";
    } else if (YOURS.test(text)) {
      mode = "key"; // between the options or answer and the key; nothing to keep
    } else if ((m = COMMENT.exec(text))) {
      if (m[1]) lines.comment.push(m[1]);
      mode = "comment";
    } else if ((m = ANSWER.exec(text)) && mode !== "comment") {
      answerSeen = true;
      if (m[1]) lines.answer.push(m[1]);
      mode = "answer";
    } else if (mode === "text" && /^(True|False)$/.test(text) && row[0].x0 >= base + LAYOUT.indent) {
      truefalse.push(text);
    } else if ((m = OPTION.exec(text)) && (mode === "text" || mode === "options")) {
      lines.options.push(m[1]);
      mode = "options";
    } else if (mode === "options" && lines.options.length) {
      lines.options[lines.options.length - 1] += ` ${text}`; // an option that wraps
    } else {
      lines[mode === "options" ? "text" : mode].push(text);
      if (mode === "text") indentedRun = row[0].x0 >= base + LAYOUT.indent ? indentedRun + 1 : 0;
    }
  }
  if (wordCount) lines.text.length -= Math.min(indentedRun, lines.text.length - 1); // an essay's answer is printed set in, under its wording
  const key = lines.key.length ? joined(lines.key) : null;
  return {
    text: joined(lines.text),
    type: typeOf({ truefalse: truefalse.length >= 2, options: lines.options.length > 0, several, answered: answerSeen || key !== null }),
    options: lines.options.map((o) => o.trim()),
    key,
    answerLine: answerSeen ? joined(lines.answer) : null,
    comment: lines.comment.length ? joined(lines.comment) : null,
    wordCount,
  };
}

/** What the layout shows. A question with none of it is `other` until its response and state say more (see `settle`). */
function typeOf(seen: { truefalse: boolean; options: boolean; several: boolean; answered: boolean }): QuestionType {
  if (seen.truefalse) return "true_false";
  if (seen.options) return seen.several ? "multiple_answer" : "multiple_choice";
  return seen.answered ? "short_answer" : "other";
}

/** Moodle's state for an answer that waits for a person to mark it. */
const AWAITS_MARKING = /needs? grading|requires? grading/i;
const INFO = /^Question (\d+) (.*?)\s*(?:Mark ([\d.]+) out of|Marked out of) ([\d.]+)/;

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

interface Words {
  /** The width of a page. */
  width: number;
  /** The review's words, without the page header and footer. */
  body: Placed[];
  /** The title line, on the first page. */
  header: Placed[];
  footer: Placed[];
  /** The pictures big enough to be figures, with where they sit. */
  pictures: (ParsedFigure & { page: number; x0: number; top: number })[];
}

async function readWords(fileName: string, bytes: Uint8Array): Promise<Words> {
  let pdf: PdfDocument;
  try {
    pdf = await PdfDocument.open(bytes);
  } catch (err) {
    throw new QuizImportError(`'${fileName}' could not be read as a PDF: ${errorMessage(err)}`);
  }
  const words: Words = { width: 0, body: [], header: [], footer: [], pictures: [] };
  for (let n = 1; n <= pdf.pageCount; n++) {
    const page = await pdf.page(n);
    words.width = page.width;
    const pictures = page.images.filter((im) => !im.mask && im.x1 - im.x0 >= MIN_FIGURE_PT && im.bottom - im.top >= MIN_FIGURE_PT);
    for (const im of pictures) {
      const pixels = im.pixels ? await im.pixels() : null;
      if (!pixels) continue;
      const bytes = encodePng(pixels.width, pixels.height, pixels.kind, pixels.data);
      words.pictures.push({ page: n, x0: im.x0, top: im.top, bytes, sha256: sha256Bytes(bytes), width: pixels.width, height: pixels.height });
    }
    for (const word of extractWords(page.chars)) {
      const w = place(word, n);
      if (!w) continue;
      if (w.top < LAYOUT.headerBelow * page.height) {
        if (n === 1) words.header.push(w);
      } else if (w.top > LAYOUT.footerAbove * page.height) words.footer.push(w);
      else words.body.push(w);
    }
  }
  return words;
}

/** The page title is "<date> <time> <title>:Attempt review | <site>"; the footer holds Moodle's number for the attempt. */
function readTitle(fileName: string, { header, footer }: Words) {
  const line = rowText(inRows(header)[0] ?? []);
  const match = /^\d{1,2}\/\d{1,2}\/\d{4},?\s+\d{1,2}:\d{2}(?::\d{2})?\s+(.*?):\s*Attempt review/.exec(line) ?? /^(.*?):\s*Attempt review/.exec(line);
  if (!match) throw new QuizImportError(`'${fileName}' does not look like a Moodle attempt review (no 'Attempt review' title).`);
  const attempt = /attempt=(\d+)/.exec(rowText([...footer].sort((a, b) => a.x0 - b.x0)))?.[1] ?? null;
  return { ...splitTitle(match[1].trim()), attempt };
}

/** The cover: labels on the left, values on the right. */
function readCard(body: Placed[]): Map<string, string> {
  const card = new Map<string, string>();
  for (const row of inRows(body.filter((w) => w.page === 1))) {
    const label = CARD_LABELS.find((l) => l === row[0].text);
    if (label) card.set(label, rowText(row.slice(1)));
  }
  return card;
}

/** Each "Question N" label (the word, and its number) in page order, which the file's own order is not. */
function findLabels(body: Placed[]): Label[] {
  const numbers = body.filter((w) => LABEL_NUMBER.test(w.text));
  return body
    .filter((w) => w.text === "Question" && w.page > 1)
    .flatMap((word) => {
      const number = numbers.find((n) => n.page === word.page && n.x0 > word.x1 - 1 && n.x0 < word.x1 + LAYOUT.numberRight && Math.abs(n.top - word.top) <= LAYOUT.numberAbove);
      return number ? [{ word, number, page: word.page, top: Math.min(word.top, number.top) }] : [];
    })
    .sort((a, b) => a.page - b.page || a.top - b.top);
}

/** Each word to the question it belongs to: those left of the content column say how it went, those right say what it was. */
function bucket(words: Placed[], starts: Start[]): Placed[][] {
  const out = starts.map(() => [] as Placed[]);
  for (const w of words) out[owner(starts, w.page, w.top)]?.push(w);
  return out;
}

/**
 * A gap-fill question prints its sentence with the student's choices in it, the right answer in [brackets] after a wrong
 * one, and then the choices on offer, shuffled for each student. Only the sentence is the question.
 */
const sentenceCut = (text: string) => {
  const stop = text.lastIndexOf(".");
  return stop > 0 ? text.slice(0, stop + 1) : text;
};
function sentenceOf(text: string): string {
  return sentenceCut(text).replace(/\s*\[[^\]]*\]\s*/g, " ").trim();
}

/** What the type, the text and the response say once the response is known: some layouts can only be told apart by it. */
function settle(body: Body, response: string | null, state: string): { type: QuestionType; text: string } {
  const { type, text } = body;
  if (type === "other") {
    if (body.wordCount) return { type: "essay", text };
    if (response) return { type: "fill_blanks", text: sentenceOf(text) }; // an answer, no key, no options, no word count: words dropped into gaps
    if (state === "Complete" || AWAITS_MARKING.test(state)) return { type: "essay", text }; // manually graded, and left empty
  }
  return { type, text };
}

function readQuestion(start: Start, info: Placed[], content: Placed[], figures: ParsedFigure[], warnings: string[]): ParsedQuestion | null {
  const heading = joined([`Question ${start.number}`, ...inRows(info.filter((w) => w !== start.label.word && w !== start.label.number)).map(rowText)]);
  const m = INFO.exec(heading);
  if (!m) {
    warnings.push(`question ${start.number}: its heading could not be read ('${clip(heading, 60)}')`);
    return null;
  }
  const rows = inRows(content);
  const split = rows.findIndex((r) => rowText(r).startsWith("Response history"));
  const body = bodyOf(split >= 0 ? rows.slice(0, split) : rows);
  const history = split >= 0 ? historyOf(rows.slice(split + 1).flat()) : [];
  const saved = [...history].reverse().find((s) => s.action.startsWith("Saved:"));
  const response = saved ? saved.action.slice("Saved:".length).trim() || null : body.answerLine || null;
  const state = m[2].trim();
  const { type, text } = settle(body, response, state);
  // The student's own words are in the wording of a gap to fill, and of an answer typed into a sentence.
  const inline = type === "fill_blanks" || (type === "short_answer" && body.answerLine === null);
  if (!text) warnings.push(`question ${start.number}: no wording found`);
  return {
    position: start.number,
    page: start.page,
    text,
    inline,
    sentence: type === "fill_blanks" ? sentenceCut(body.text) : null,
    type,
    options: body.options,
    key: body.key,
    response,
    state: state || null,
    mark: m[3] ? parseNumber(m[3]) : null,
    raw_mark: m[3] ? `${m[3]} out of ${m[4]}` : null,
    max_mark: parseNumber(m[4]),
    comment: body.comment,
    history,
    figures,
  };
}

export async function readAttemptReview(fileName: string, bytes: Uint8Array): Promise<ParsedAttempt> {
  const words = await readWords(fileName, bytes);
  const title = readTitle(fileName, words);
  const card = readCard(words.body);
  const grade = /^([\d.]+) out of ([\d.]+)$/.exec(card.get("Grade") ?? "");

  // The columns split from the first "Question N" label.
  const labels = findLabels(words.body);
  if (!labels.length) throw new QuizImportError(`'${fileName}' has no questions I can recognise; is it a Moodle attempt review?`);
  const questionX = labels[0].word.x0;
  const contentX = questionX + LAYOUT.contentOffset * words.width;
  const starts: Start[] = labels
    .filter((l) => Math.abs(l.word.x0 - questionX) < LAYOUT.sameColumn)
    .map((label) => ({ page: label.page, top: label.top, number: Number(label.number.text), label }));
  const info = bucket(words.body.filter((w) => w.x0 < contentX), starts);
  const content = bucket(words.body.filter((w) => w.x0 >= contentX), starts);

  // Pictures in the content column belong to the question they sit under, top to bottom.
  const shown = starts.map(() => [] as (typeof words.pictures)[number][]);
  for (const pic of words.pictures) if (pic.x0 >= contentX - 1) shown[owner(starts, pic.page, pic.top)]?.push(pic);
  const figuresOf = (i: number): ParsedFigure[] =>
    shown[i].sort((a, b) => a.page - b.page || a.top - b.top || a.x0 - b.x0).map(({ bytes, sha256, width, height }) => ({ bytes, sha256, width, height }));

  const warnings: string[] = [];
  const questions = starts.flatMap((start, i) => readQuestion(start, info[i], content[i], figuresOf(i), warnings) ?? []);
  if (!questions.length) throw new QuizImportError(`'${fileName}' has no questions I can read.`);
  return {
    submission_id: fileName.replace(/^.*[\\/]/, "").replace(/\.pdf$/i, ""),
    attempt_ref: title.attempt,
    sha256: sha256Bytes(bytes),
    quiz_title: title.quiz,
    group_label: title.group,
    raw_started: card.get("Started") ?? null,
    raw_completed: card.get("Completed") ?? null,
    duration_seconds: seconds(card.get("Duration") ?? ""),
    raw_grade: card.get("Grade") ?? null,
    reported_grade: grade ? parseNumber(grade[1]) : null,
    reported_max_grade: grade ? parseNumber(grade[2]) : null,
    questions,
    warnings,
  };
}

// --- A cohort into one quiz ------------------------------------------------------------------------------------------

export interface QuizImportWarning {
  submission_id: string | null;
  message: string;
}

export interface AssembledQuiz {
  quiz: Quiz;
  attempts: QuizAttempt[];
  warnings: QuizImportWarning[];
  /** The pictures the quiz shows, by hash. */
  figureFiles: Map<string, Uint8Array>;
}

const slug = (text: string) => fold(text).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "group";
/** Two versions of a question are one question when their wording is the same, whatever the order of the options. */
const identity = (text: string) => fold(text).replace(/\s*([\u2013\u2014-])\s*/g, "$1").replace(/\s+/g, " ").trim();

function commonest<T>(values: T[]): T | null {
  const counts = new Map<string, { value: T; n: number }>();
  for (const v of values) {
    const k = JSON.stringify(v);
    const e = counts.get(k);
    if (e) e.n++;
    else counts.set(k, { value: v, n: 1 });
  }
  let best: { value: T; n: number } | null = null;
  for (const e of counts.values()) if (!best || e.n > best.n) best = e;
  return best ? best.value : null;
}

/** Two inline questions are one when this share of their words are the same. */
const SAME_QUESTION = 0.8;

const wordsOf = (text: string) => text.split(/\s+/).filter(Boolean);

const same = (a: string, b: string) => fold(a) === fold(b);

/** For each word of `a`, where it is in `b` in a longest run of words they share, in order; null where it is not. */
function align(a: string[], b: string[]): (number | null)[] {
  const run = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) run[i][j] = same(a[i], b[j]) ? run[i + 1][j + 1] + 1 : Math.max(run[i + 1][j], run[i][j + 1]);
  const at: (number | null)[] = a.map(() => null);
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (same(a[i], b[j])) at[i++] = j++;
    else if (run[i + 1][j] >= run[i][j + 1]) i++;
    else j++;
  }
  return at;
}

/** Where a response's words first run in a question's wording, as the positions of its words. */
function responseAt(words: string[], response: string | null): Set<number> {
  const typed = response ? wordsOf(response) : [];
  const start = typed.length ? words.findIndex((_, i) => typed.every((t, k) => words[i + k] !== undefined && same(words[i + k], t))) : -1;
  return new Set(start < 0 ? [] : typed.map((_, k) => start + k));
}

interface Inline {
  question: ParsedQuestion;
  attempt: string;
}

/**
 * A question with the student's own answer in its wording (a gap to fill, an answer typed into a sentence) reads
 * differently for each student, so the questions that are the same except for those words are found by comparing
 * them across the cohort: the question is the words they all have, with a blank where they differ, and where any
 * student's own answer is, even if every student gave the same one. A cohort's attempt has each question once, so
 * two questions of one attempt are never the same question.
 */
function withoutAnswers(attempts: ParsedAttempt[]): ParsedAttempt[] {
  const clusters: { type: QuestionType; first: string[]; members: Inline[] }[] = [];
  for (const a of attempts) {
    for (const question of a.questions.filter((q) => q.inline)) {
      const words = wordsOf(question.text);
      const alike = (c: (typeof clusters)[number]) => align(c.first, words).filter((i) => i !== null).length / Math.max(c.first.length, words.length) >= SAME_QUESTION;
      const found = clusters.find((c) => c.type === question.type && !c.members.some((m) => m.attempt === a.submission_id) && alike(c));
      if (found) {
        found.members.push({ question, attempt: a.submission_id });
        if (words.length > found.first.length) found.first = words; // a student who gave no answer leaves no gap in their sentence: the longest shows where the gap is
      } 
      else clusters.push({ type: question.type, first: words, members: [{ question, attempt: a.submission_id }] });
    }
  }
  const template = new Map<ParsedQuestion, string>();
  const gapped = new Map<ParsedQuestion, { response: string; key: string | null }>();
  for (const { first, members } of clusters) {
    const keep = first.map(() => true);
    for (const { question } of members) {
      const words = wordsOf(question.text);
      const typed = responseAt(words, question.response);
      align(first, words).forEach((at, i) => (keep[i] &&= at !== null && !typed.has(at)));
    }
    const text = first.reduce((out: string[], word, i) => (keep[i] ? [...out, word] : out.at(-1) === BLANK ? out : [...out, BLANK]), []).join(" ");
    for (const { question } of members) template.set(question, text);
    gapsOf(first, keep, text, members.map((m) => m.question), gapped);
  }
  return attempts.map((a) => ({
    ...a,
    questions: a.questions.map((q) => {
      const gaps = gapped.get(q);
      return { ...q, text: template.get(q) ?? q.text, ...(gaps ? { response: gaps.response, key: gaps.key ?? q.key } : {}) };
    }),
  }));
}

const BLANK = "____";

/** A sentence's words without its [bracketed] right answers, and each bracket's content by the index of the word it follows. */
function wordsAndKeys(sentence: string): { words: string[]; after: Map<number, string> } {
  const words: string[] = [];
  const after = new Map<number, string>();
  let last = 0;
  for (const m of sentence.matchAll(/\[([^\]]*)\]/g)) {
    words.push(...wordsOf(sentence.slice(last, m.index)));
    if (words.length) after.set(words.length - 1, m[1].trim());
    last = m.index + m[0].length;
  }
  words.push(...wordsOf(sentence.slice(last)));
  return { words, after };
}

const GAP_SEPARATOR = "; ";

/**
 * A gap to fill, answered by position. Moodle's history lists the words dropped in without saying which gap each went in, so two
 * students who swapped their words look alike; the sentence itself shows each word in its gap. Each answer is the words between the
 * words every student's sentence has, in order. The key is what Moodle prints in brackets after a wrong word, or, where every
 * student was right in a gap, the word they all gave. A question whose gaps can't be told apart this way keeps the history's answer.
 */
function gapsOf(first: string[], keep: boolean[], template: string, members: ParsedQuestion[], into: Map<ParsedQuestion, { response: string; key: string | null }>) {
  const blanks = wordsOf(template).filter((w) => w === BLANK).length;
  const read = members.flatMap((question) => {
    if (question.type !== "fill_blanks" || !question.sentence || !blanks) return [];
    const { words, after } = wordsAndKeys(question.sentence);
    const anchors = new Set(align(first, words).flatMap((at, i) => (keep[i] && at !== null ? [at] : [])));
    const runs: { answer: string; right: string | null }[] = [];
    for (let i = 0; i < words.length; i++) {
      if (anchors.has(i)) continue;
      let end = i;
      while (end + 1 < words.length && !anchors.has(end + 1)) end++;
      runs.push({ answer: words.slice(i, end + 1).join(" "), right: after.get(end) ?? null });
      i = end;
    }
    return runs.length === blanks ? [{ question, runs }] : [];
  });
  if (!read.length) return;
  const key = Array.from({ length: blanks }, (_, g) => {
    const printed = commonest(read.flatMap((r) => (r.runs[g].right !== null ? [r.runs[g].right!] : [])));
    return printed ?? commonest(read.map((r) => r.runs[g].answer));
  });
  const keyText = key.every((k) => k !== null) ? key.join(GAP_SEPARATOR) : null;
  for (const { question, runs } of read) into.set(question, { response: runs.map((r) => r.answer).join(GAP_SEPARATOR), key: keyText });
}

const TOTAL_TOLERANCE = 0.005;
/** A question this few attempts saw, in a cohort at least as big as `COHORT_FOR_RARE`, is worth a second look. */
const RARE = 2;
const COHORT_FOR_RARE = 10;

type Warn = (submission: string | null, message: string) => void;
type Options = { quizId: string; version?: string; actor: Actor; now?: Date };

const bySubmission = (a: ParsedAttempt, b: ParsedAttempt) => a.submission_id.localeCompare(b.submission_id);
/** Two questions with the same wording are one question only if they show the same pictures: a diagram can be what tells them apart. */
const questionKey = (q: ParsedQuestion) => `${identity(q.text)}|${(q.figures ?? []).map((f) => f.sha256).join(",")}`;

const inPosition = (a: ParsedAttempt) => [...a.questions].sort((x, y) => x.position - y.position);

/** Each group's label with an id of its own (two labels can make the same slug). */
function makeGroups(attempts: ParsedAttempt[]): QuizGroup[] {
  const labels = [...new Set(attempts.map((a) => a.group_label).filter((g): g is string => g !== null))];
  const taken = new Set<string>();
  return labels.map((label) => {
    let id = slug(label);
    for (let n = 2; taken.has(id); n++) id = `${slug(label)}-${n}`;
    taken.add(id);
    return { id, label };
  });
}

/** What every attempt showed of one question. */
interface Seen {
  key: string;
  text: string;
  types: QuestionType[];
  marks: number[];
  keys: string[];
  groups: Set<string | null>;
  /** The pictures the first attempt with any showed. */
  figures: ParsedFigure[];
}

/** The questions, in the order they first appear, each with what every attempt that saw it showed of it. */
function collectQuestions(attempts: ParsedAttempt[], groupOf: (a: ParsedAttempt) => string | null): Map<string, Seen> {
  const seen = new Map<string, Seen>();
  for (const a of attempts) {
    for (const q of inPosition(a)) {
      const key = questionKey(q);
      const s = seen.get(key) ?? { key, text: q.text, types: [], marks: [], keys: [], groups: new Set(), figures: [] };
      seen.set(key, s);
      s.types.push(q.type);
      if (q.max_mark !== null) s.marks.push(q.max_mark);
      if (q.key !== null) s.keys.push(q.key);
      if (!s.figures.length && q.figures?.length) s.figures = q.figures;
      s.groups.add(groupOf(a));
    }
  }
  return seen;
}

function buildQuestion(s: Seen, number: number, id: string, groupCount: number, warn: Warn): QuizQuestion {
  const name = `question ${number} ('${clip(s.text, 40)}')`;
  // A question left empty can look like no type at all, so "other" only counts when nothing better was seen.
  const known = s.types.filter((t) => t !== "other");
  const type = commonest(known.length ? known : s.types) ?? "other";
  if (new Set(known).size > 1) warn(null, `${name} was read as more than one type; taken as ${type}`);
  if (type === "other") warn(null, `${name} has no answer, key or options in any attempt, so its type could not be told and is left as 'other'; check it against the attempt review`);
  const max = commonest(s.marks);
  if (max === null) throw new QuizImportError(`${name} has no maximum mark.`);
  if (new Set(s.marks).size > 1) warn(null, `${name} is out of different marks in different attempts; taken as ${max}`);
  return {
    id,
    number,
    family_id: null,
    group_id: s.groups.size === 1 && groupCount > 1 ? [...s.groups][0] : null,
    type,
    raw_type: type === "other" ? "layout not recognised" : null,
    text: s.text,
    max_mark: max,
    key: commonest(s.keys),
    scheme: null,
    figures: s.figures.map(({ sha256, width, height }) => ({ sha256, width, height })),
  };
}

/** The questions' marks against the grade Moodle reports, scaled when the quiz is reported out of something else. */
function checkTotal(a: ParsedAttempt, responses: { question_id: string; mark: number | null; state: string | null }[], maxOf: Map<string, number>, warn: Warn) {
  if (responses.some((r) => r.mark === null && AWAITS_MARKING.test(r.state ?? ""))) return; // part of it is still to be marked, so there is no total yet
  if (a.reported_grade === null || a.reported_max_grade === null) return warn(a.submission_id, "no grade was reported on the cover");
  const sum = responses.reduce((t, r) => t + (r.mark ?? 0), 0);
  const outOf = responses.reduce((t, r) => t + (maxOf.get(r.question_id) ?? 0), 0);
  if (outOf > 0 && Math.abs((sum * a.reported_max_grade) / outOf - a.reported_grade) > TOTAL_TOLERANCE) {
    warn(a.submission_id, `the questions add up to ${fmt(sum)} out of ${fmt(outOf)} but the grade reported is ${a.reported_grade} out of ${a.reported_max_grade}`);
  }
}

function buildAttempt(a: ParsedAttempt, quiz: Quiz, groupId: string | null, questionId: Map<string, string>, options: Options, now: string, warn: Warn): QuizAttempt {
  const responses = [];
  const taken = new Set<string>();
  for (const q of inPosition(a)) {
    const id = questionId.get(questionKey(q))!;
    if (taken.has(id)) {
      warn(a.submission_id, `question ${q.position} has the same wording as an earlier question in this attempt and was left out`);
      continue;
    }
    taken.add(id);
    if (q.mark === null && q.state !== "Not answered" && !AWAITS_MARKING.test(q.state ?? "")) warn(a.submission_id, `question ${q.position} has no mark recorded`);
    responses.push({
      question_id: id,
      position: q.position,
      page: q.page,
      response: q.response,
      state: q.state,
      mark: q.mark,
      raw_mark: q.raw_mark,
      comment: q.comment,
      history: q.history.map((s) => ({ step: s.step, time: s.time, action: s.action || "(blank)", state: s.state, mark: s.mark, raw_mark: s.raw_mark })),
    });
  }
  checkTotal(a, responses, new Map(quiz.questions.map((q) => [q.id, q.max_mark])), warn);
  return QuizAttempt.parse({
    submission_id: a.submission_id,
    quiz_id: quiz.id,
    group_id: groupId,
    raw_started: a.raw_started,
    raw_completed: a.raw_completed,
    duration_seconds: a.duration_seconds,
    reported_grade: a.reported_grade,
    reported_max_grade: a.reported_max_grade,
    raw_grade: a.raw_grade,
    responses,
    provenance: { source: `file:sha256:${a.sha256}`, transformation: "imported", actor: options.actor, timestamp: now, input_hashes: [a.sha256] },
  });
}

/** A question almost nobody saw may be one question with different answers typed into its wording. */
function warnRare(quiz: Quiz, attempts: QuizAttempt[], warn: Warn) {
  if (attempts.length < COHORT_FOR_RARE) return;
  const seenBy = new Map<string, number>();
  for (const a of attempts) for (const r of a.responses) seenBy.set(r.question_id, (seenBy.get(r.question_id) ?? 0) + 1);
  for (const q of quiz.questions) {
    const n = seenBy.get(q.id) ?? 0;
    if (n <= RARE) warn(null, `question ${q.number} ('${clip(q.text, 50)}') is in only ${n} of ${attempts.length} attempts; if it is one question with different answers printed in its wording, it needs merging`);
  }
}

export function assembleQuiz(parsed: ParsedAttempt[], options: Options): AssembledQuiz {
  if (!parsed.length) throw new QuizImportError("There are no attempts to assemble.");
  const warnings: QuizImportWarning[] = [];
  const warn: Warn = (submission_id, message) => warnings.push({ submission_id, message });
  const now = (options.now ?? new Date()).toISOString();
  const attempts = withoutAnswers([...parsed].sort(bySubmission));
  for (let i = 1; i < attempts.length; i++) {
    if (attempts[i].submission_id === attempts[i - 1].submission_id) {
      throw new QuizImportError(`Two files have the same ID '${attempts[i].submission_id}'; each student's attempt needs its own.`);
    }
  }
  for (const a of attempts) for (const w of a.warnings) warn(a.submission_id, w);

  const title = commonest(attempts.map((a) => a.quiz_title)) ?? "Quiz";
  for (const a of attempts) if (a.quiz_title !== title) warn(a.submission_id, `its title is '${a.quiz_title}', not '${title}'`);

  const groups = makeGroups(attempts);
  const groupOf = (a: ParsedAttempt) => groups.find((g) => g.label === a.group_label)?.id ?? null;
  const seen = collectQuestions(attempts, groupOf);
  const width = Math.max(2, String(seen.size).length);
  const questionId = new Map<string, string>();
  const questions = [...seen.values()].map((s, i) => {
    const id = `q${String(i + 1).padStart(width, "0")}`;
    questionId.set(s.key, id);
    return buildQuestion(s, i + 1, id, groups.length, warn);
  });

  const input_hashes = attempts.map((a) => a.sha256);
  const quiz = Quiz.parse({
    id: options.quizId,
    version: options.version ?? "1",
    title,
    groups,
    questions,
    provenance: { source: `quiz:sha256:${input_hashes[0]}+${input_hashes.length - 1}`, transformation: "imported", actor: options.actor, timestamp: now, input_hashes },
  });
  const out = attempts.map((a) => buildAttempt(a, quiz, groupOf(a), questionId, options, now, warn));
  warnRare(quiz, out, warn);
  const figureFiles = new Map([...seen.values()].flatMap((s) => s.figures.map((f): [string, Uint8Array] => [f.sha256, f.bytes])));
  return { quiz, attempts: out, warnings, figureFiles };
}

const fmt = (n: number) => String(Math.round(n * 1000) / 1000);
