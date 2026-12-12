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
import { sha256Bytes } from "./extract.ts";
import { QuestionType, Quiz, QuizAttempt, type Actor } from "./models.ts";
import { escapeRegExp, fold, parseNumber } from "./strings.ts";

// --- What a file gives -----------------------------------------------------------------------------------------------

export interface ParsedStep {
  step: number;
  time: string | null;
  action: string;
  state: string | null;
  raw_mark: string | null;
  mark: number | null;
}

export interface ParsedQuestion {
  /** Where it came in this student's attempt (questions are shuffled). */
  position: number;
  text: string;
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
const ROW_TOLERANCE = 3;
const HEADER_BELOW = 30; // top of the printed date and title line is ~18; nothing of the review is above this
const FOOTER_ABOVE = 562; // the printed address and page number are at ~573
/** The content column starts this far to the right of the word "Question". */
const CONTENT_OFFSET = 85;
/** Closer to the start of a question than this (above it), and a line is still its own. */
const START_SLACK = 6;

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
    if (anchor && anchor.page === w.page && w.top - anchor.top <= ROW_TOLERANCE) {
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

interface Start {
  page: number;
  top: number;
  number: number;
}

const LABEL_NUMBER = /^\d+$/;

/** The question a word belongs to: the last one that began at or above it. */
function owner(starts: Start[], page: number, top: number): number {
  let found = -1;
  for (let i = 0; i < starts.length; i++) {
    const s = starts[i];
    if (s.page < page || (s.page === page && s.top - START_SLACK <= top)) found = i;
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

function bodyOf(rows: Placed[][], hasHistory: boolean): Body {
  const base = rows.length ? Math.min(...rows.map((r) => r[0].x0)) : 0;
  const formulation: string[] = [];
  const options: string[] = [];
  const key: string[] = [];
  const comment: string[] = [];
  const answer: string[] = [];
  const truefalse: string[] = [];
  let mode: "text" | "options" | "answer" | "key" | "comment" = "text";
  let selected: "one" | "more" | null = null;
  let answerSeen = false;
  let wordCount = false;
  let plural = false;
  for (const row of rows) {
    const text = rowText(row);
    let m: RegExpExecArray | null;
    if (/^Word count: \d+$/.test(text) && mode === "text") {
      wordCount = true;
    } else if ((m = SELECT.exec(text))) {
      selected = m[1] ? "more" : "one";
      mode = "options";
    } else if ((m = KEY.exec(text))) {
      plural = m[1] === "answers";
      if (m[2]) key.push(m[2]);
      mode = "key";
    } else if (YOURS.test(text)) {
      mode = "key"; // between the options or answer and the key; nothing to keep
    } else if ((m = COMMENT.exec(text))) {
      if (m[1]) comment.push(m[1]);
      mode = "comment";
    } else if ((m = ANSWER.exec(text)) && mode !== "comment") {
      answerSeen = true;
      if (m[1]) answer.push(m[1]);
      mode = "answer";
    } else if (mode === "text" && /^(True|False)$/.test(text) && row[0].x0 >= base + 8) {
      truefalse.push(text);
    } else if ((m = OPTION.exec(text)) && (mode === "text" || mode === "options")) {
      options.push(m[1]);
      mode = "options";
    } else if (mode === "text") {
      formulation.push(text);
    } else if (mode === "options") {
      if (options.length) options[options.length - 1] += ` ${text}`;
      else formulation.push(text);
    } else if (mode === "answer") {
      answer.push(text);
    } else if (mode === "key") {
      key.push(text);
    } else {
      comment.push(text);
    }
  }
  const several = selected === "more" || plural;
  let type: QuestionType;
  if (truefalse.length >= 2) type = "true_false";
  else if (options.length) type = several ? "multiple_answer" : "multiple_choice";
  else if (answerSeen || key.length) type = "short_answer";
  else type = "other"; // refined once the response and state are known: see readAttemptReview
  return {
    text: joined(formulation),
    type,
    options: options.map((o) => o.trim()),
    key: key.length ? joined(key) : null,
    answerLine: answerSeen ? joined(answer) : null,
    comment: comment.length ? joined(comment) : null,
    wordCount,
  };
}

const squash = (text: string) => text.replace(/\s+/g, " ").trim();

/** An essay's answer is printed after its wording; the wording is what comes before it. */
function withoutResponse(text: string, response: string): string {
  const start = squash(response).slice(0, 30);
  const at = start ? squash(text).lastIndexOf(start) : -1;
  return at > 0 ? squash(text).slice(0, at).trim() : text;
}

/**
 * A gap-filling question prints the student's choices in its sentence, the
 * right answer in [brackets] after a wrong one, and the choices on offer last.
 * What is the same for everyone is the sentence with the choices taken out.
 */
function gapTemplate(text: string, response: string): string {
  const stop = text.lastIndexOf(".");
  let sentence = squash((stop > 0 ? text.slice(0, stop + 1) : text).replace(/\s*\[[^\]]*\]\s*/g, " "));
  for (const pick of response.split(/\s+/).filter(Boolean)) sentence = withBlank(sentence, pick);
  return sentence;
}

/** The first whole-word occurrence of what the student typed, replaced by a blank. */
function withBlank(text: string, answer: string): string {
  const pick = squash(answer);
  return squash(text).replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(pick)}(?![\\p{L}\\p{N}])`, "u"), "____");
}

const INFO = /^Question (\d+) (.*?)\s*(?:Mark ([\d.]+) out of|Marked out of) ([\d.]+)/;

export async function readAttemptReview(fileName: string, bytes: Uint8Array): Promise<ParsedAttempt> {
  const submission = fileName.replace(/^.*[\\/]/, "").replace(/\.pdf$/i, "");
  let pdf: PdfDocument;
  try {
    pdf = await PdfDocument.open(bytes);
  } catch (err) {
    throw new QuizImportError(`'${fileName}' could not be read as a PDF: ${err instanceof Error ? err.message : String(err)}`);
  }
  const all: Placed[] = [];
  const header: Placed[] = [];
  const footer: Placed[] = [];
  for (let n = 1; n <= pdf.pageCount; n++) {
    const content = await pdf.page(n);
    for (const word of extractWords(content.chars)) {
      const w = place(word, n);
      if (!w) continue;
      if (w.top < HEADER_BELOW) {
        if (n === 1) header.push(w);
      } else if (w.top > FOOTER_ABOVE) footer.push(w);
      else all.push(w);
    }
  }
  const warnings: string[] = [];

  // The page title: "<date> <time> <title>:Attempt review | <site>"
  const titleLine = rowText(inRows(header)[0] ?? []);
  const titleMatch = /^\d{1,2}\/\d{1,2}\/\d{4},?\s+\d{1,2}:\d{2}(?::\d{2})?\s+(.*?):\s*Attempt review/.exec(titleLine) ?? /^(.*?):\s*Attempt review/.exec(titleLine);
  if (!titleMatch) throw new QuizImportError(`'${fileName}' does not look like a Moodle attempt review (no 'Attempt review' title).`);
  const { quiz: quizTitle, group } = splitTitle(titleMatch[1].trim());
  const attemptRef = /attempt=(\d+)/.exec(rowText(footer.sort((a, b) => a.x0 - b.x0)))?.[1] ?? null;

  // The cover: labels on the left, values on the right.
  const card = new Map<string, string>();
  for (const row of inRows(all.filter((w) => w.page === 1))) {
    const label = CARD_LABELS.find((l) => l === row[0].text);
    if (label) card.set(label, rowText(row.slice(1)));
  }
  const grade = /^([\d.]+) out of ([\d.]+)$/.exec(card.get("Grade") ?? "");

  // Where the columns split: from the first "Question N" label. The number is set larger than the word, so it sits a little higher.
  const labels = all
    .filter((w) => w.text === "Question" && w.page > 1)
    .flatMap((q) => {
      const number = all.find((n) => n.page === q.page && LABEL_NUMBER.test(n.text) && n.x0 > q.x1 - 1 && n.x0 < q.x1 + 40 && Math.abs(n.top - q.top) <= 8);
      return number ? [{ q, number }] : [];
    });
  if (!labels.length) throw new QuizImportError(`'${fileName}' has no questions I can recognise; is it a Moodle attempt review?`);
  const questionX = labels[0].q.x0;
  const contentX = questionX + CONTENT_OFFSET;

  const starts: Start[] = labels
    .filter(({ q }) => Math.abs(q.x0 - questionX) < 8)
    .map(({ q, number }) => ({ page: q.page, top: Math.min(q.top, number.top), number: Number(number.text) }));
  const info: Placed[] = [];
  const content: Placed[] = [];
  for (const w of all) (w.x0 < contentX ? info : content).push(w);
  const infoBy: Placed[][] = starts.map(() => []);
  const contentBy: Placed[][] = starts.map(() => []);
  for (const w of info) {
    const i = owner(starts, w.page, w.top);
    if (i >= 0) infoBy[i].push(w);
  }
  for (const w of content) {
    const i = owner(starts, w.page, w.top);
    if (i >= 0) contentBy[i].push(w);
  }

  const questions: ParsedQuestion[] = [];
  for (const [i, start] of starts.entries()) {
    const label = labels.find((l) => l.q.page === start.page && Math.min(l.q.top, l.number.top) === start.top);
    const rest = infoBy[i].filter((w) => w !== label?.q && w !== label?.number);
    const heading = joined([`Question ${start.number}`, ...inRows(rest).map(rowText)]);
    const m = INFO.exec(heading);
    if (!m) {
      warnings.push(`question ${start.number}: its heading could not be read ('${heading.slice(0, 60)}')`);
      continue;
    }
    const rows = inRows(contentBy[i]);
    const split = rows.findIndex((r) => rowText(r).startsWith("Response history"));
    const hasHistory = split >= 0;
    const body = bodyOf(split >= 0 ? rows.slice(0, split) : rows, hasHistory);
    const history = hasHistory ? historyOf(rows.slice(split + 1).flat()) : [];
    const saved = [...history].reverse().find((s) => s.action.startsWith("Saved:"));
    const response = saved ? saved.action.slice("Saved:".length).trim() || null : (body.answerLine || null);
    const mark = m[3] ? parseNumber(m[3]) : null;
    let { text, type } = body;
    if (type === "other") {
      if (body.wordCount) {
        type = "essay";
        if (response) text = withoutResponse(text, response);
      } else if (response) {
        type = "fill_blanks"; // an answer, no key, no options, no word count: words dropped into gaps
        text = gapTemplate(text, response);
      } else if (m[2].trim() === "Complete" || /needs? grading|requires? grading/i.test(m[2])) type = "essay"; // a manually graded question left empty
    }
    if (type === "short_answer" && response && body.answerLine === null) text = withBlank(text, response); // the answer is typed into the sentence
    if (!text) warnings.push(`question ${start.number}: no wording found`);
    questions.push({
      position: start.number,
      text,
      type,
      options: body.options,
      key: body.key,
      response,
      state: m[2].trim() || null,
      mark,
      raw_mark: m[3] ? `${m[3]} out of ${m[4]}` : null,
      max_mark: parseNumber(m[4]),
      comment: body.comment,
      history,
    });
  }
  if (!questions.length) throw new QuizImportError(`'${fileName}' has no questions I can read.`);

  return {
    submission_id: submission,
    attempt_ref: attemptRef,
    sha256: sha256Bytes(bytes),
    quiz_title: quizTitle,
    group_label: group,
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

const TOTAL_TOLERANCE = 0.005;

export function assembleQuiz(parsed: ParsedAttempt[], options: { quizId: string; version?: string; actor: Actor; now?: Date }): AssembledQuiz {
  if (!parsed.length) throw new QuizImportError("There are no attempts to assemble.");
  const warnings: QuizImportWarning[] = [];
  const warn = (submission_id: string | null, message: string) => warnings.push({ submission_id, message });
  const now = (options.now ?? new Date()).toISOString();
  const attempts = [...parsed].sort((a, b) => (a.submission_id < b.submission_id ? -1 : a.submission_id > b.submission_id ? 1 : 0));
  for (let i = 1; i < attempts.length; i++) {
    if (attempts[i].submission_id === attempts[i - 1].submission_id) {
      throw new QuizImportError(`Two files have the same ID '${attempts[i].submission_id}'; each student's attempt needs its own.`);
    }
  }
  for (const a of attempts) for (const w of a.warnings) warn(a.submission_id, w);

  const title = commonest(attempts.map((a) => a.quiz_title)) ?? "Quiz";
  for (const a of attempts) if (a.quiz_title !== title) warn(a.submission_id, `its title is '${a.quiz_title}', not '${title}'`);

  const labels = [...new Set(attempts.map((a) => a.group_label).filter((g): g is string => g !== null))];
  const groups = labels.map((label) => ({ id: slug(label), label }));
  const ids = new Set<string>();
  for (const g of groups) {
    let id = g.id;
    for (let n = 2; ids.has(id); n++) id = `${g.id}-${n}`;
    ids.add(id);
    g.id = id;
  }
  const groupOf = (a: ParsedAttempt) => groups.find((g) => g.label === a.group_label)?.id ?? null;

  // Questions, in the order they first appear
  interface Seen {
    key: string;
    text: string;
    types: QuestionType[];
    marks: number[];
    keys: string[];
    groups: Set<string | null>;
  }
  const seen = new Map<string, Seen>();
  for (const a of attempts) {
    for (const q of [...a.questions].sort((x, y) => x.position - y.position)) {
      const key = identity(q.text);
      let s = seen.get(key);
      if (!s) seen.set(key, (s = { key, text: q.text, types: [], marks: [], keys: [], groups: new Set() }));
      s.types.push(q.type);
      if (q.max_mark !== null) s.marks.push(q.max_mark);
      if (q.key !== null) s.keys.push(q.key);
      s.groups.add(groupOf(a));
    }
  }
  const width = Math.max(2, String(seen.size).length);
  const questionId = new Map<string, string>();
  const questions = [...seen.values()].map((s, i) => {
    const id = `q${String(i + 1).padStart(width, "0")}`;
    questionId.set(s.key, id);
    // A question left empty can look like no type at all, so "other" only counts when nothing better was seen.
    const known = s.types.filter((t) => t !== "other");
    const type = commonest(known.length ? known : s.types) ?? "other";
    if (new Set(known).size > 1) warn(null, `question ${i + 1} ('${s.text.slice(0, 40)}') was read as more than one type; taken as ${type}`);
    if (type === "other") warn(null, `question ${i + 1} ('${s.text.slice(0, 40)}') has a layout I don't recognise, so its type is left as 'other'; check it against the attempt review`);
    const max = commonest(s.marks);
    if (max === null) throw new QuizImportError(`Question ${i + 1} ('${s.text.slice(0, 40)}') has no maximum mark.`);
    if (new Set(s.marks).size > 1) warn(null, `question ${i + 1} is out of different marks in different attempts; taken as ${max}`);
    const only = s.groups.size === 1 && groups.length > 1 ? [...s.groups][0] : null;
    return {
      id,
      number: i + 1,
      family_id: null,
      group_id: only,
      type,
      raw_type: type === "other" ? "layout not recognised" : null,
      text: s.text,
      max_mark: max,
      key: commonest(s.keys),
      scheme: null,
    };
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

  const maxOf = new Map(quiz.questions.map((q) => [q.id, q.max_mark]));
  const out = attempts.map((a) => {
    const responses = [];
    const taken = new Set<string>();
    for (const q of [...a.questions].sort((x, y) => x.position - y.position)) {
      const id = questionId.get(identity(q.text))!;
      if (taken.has(id)) {
        warn(a.submission_id, `question ${q.position} has the same wording as an earlier question in this attempt and was left out`);
        continue;
      }
      taken.add(id);
      if (q.mark === null && q.state !== "Not answered") warn(a.submission_id, `question ${q.position} has no mark recorded`);
      responses.push({
        question_id: id,
        position: q.position,
        response: q.response,
        state: q.state,
        mark: q.mark,
        raw_mark: q.raw_mark,
        comment: q.comment,
        history: q.history.map((s) => ({ step: s.step, time: s.time, action: s.action || "(blank)", state: s.state, mark: s.mark, raw_mark: s.raw_mark })),
      });
    }
    // Totals: the questions' marks against the grade Moodle reports, scaled when the quiz is reported out of something else.
    const sum = responses.reduce((t, r) => t + (r.mark ?? 0), 0);
    const outOf = responses.reduce((t, r) => t + (maxOf.get(r.question_id) ?? 0), 0);
    if (a.reported_grade !== null && a.reported_max_grade !== null && outOf > 0) {
      const scaled = (sum * a.reported_max_grade) / outOf;
      if (Math.abs(scaled - a.reported_grade) > TOTAL_TOLERANCE) {
        warn(a.submission_id, `the questions add up to ${fmt(sum)} out of ${fmt(outOf)} but the grade reported is ${a.reported_grade} out of ${a.reported_max_grade}`);
      }
    } else if (a.reported_grade === null) warn(a.submission_id, "no grade was reported on the cover");
    return QuizAttempt.parse({
      submission_id: a.submission_id,
      quiz_id: quiz.id,
      group_id: groupOf(a),
      raw_started: a.raw_started,
      raw_completed: a.raw_completed,
      duration_seconds: a.duration_seconds,
      reported_grade: a.reported_grade,
      reported_max_grade: a.reported_max_grade,
      raw_grade: a.raw_grade,
      responses,
      provenance: { source: `file:sha256:${a.sha256}`, transformation: "imported", actor: options.actor, timestamp: now, input_hashes: [a.sha256] },
    });
  });
  // A question almost nobody saw may be one question with different answers typed into its wording.
  if (out.length >= 10) {
    const seenBy = new Map<string, number>();
    for (const a of out) for (const r of a.responses) seenBy.set(r.question_id, (seenBy.get(r.question_id) ?? 0) + 1);
    for (const q of quiz.questions) {
      const n = seenBy.get(q.id) ?? 0;
      if (n <= 2) warn(null, `question ${q.number} ('${q.text.slice(0, 50)}') is in only ${n} of ${out.length} attempts; if it is one question with different answers printed in its wording, it needs merging`);
    }
  }
  return { quiz, attempts: out, warnings };
}

const fmt = (n: number) => String(Math.round(n * 1000) / 1000);
