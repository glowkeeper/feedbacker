/**
 * Builds a synthetic set of Moodle-style quiz attempt reviews: the printed
 * pages a teacher saves for each student. Everything here is invented (the
 * quiz, the students, the answers); only the page layout follows the shape
 * of a real Moodle review, so that the importer has something realistic to
 * read. Run `node scripts/quiz/make_moodle_quiz.ts` to rebuild the PDFs
 * (needs a local Chrome); they are committed so tests need no browser.
 *
 * With `--unmarked` it builds the same attempts as they arrive before any marking by hand: closed questions carry
 * Moodle's automatic marks, typed answers and essays "Requires grading" with no mark, and the grade is "Not yet graded".
 *
 * The set has deliberate faults, listed in `planted.json`, for the checks that
 * come later to find: equal answers marked differently, a correct answer
 * that lost its marks, a total that does not add up.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { chromePath } from "../chrome.ts";

type Kind = "true_false" | "multiple_choice" | "multiple_answer" | "short_answer" | "essay";
interface Family {
  id: string;
  kind: Kind;
  /** The wording each group saw. */
  text: Record<"a" | "b", string>;
  options?: string[];
  key: string;
  version: Record<"a" | "b", number>;
}

const UNMARKED = process.argv.includes("--unmarked");
/** Left for a person to mark when the attempts are printed before marking. */
const awaitsMarking = (f: Family) => UNMARKED && (f.kind === "short_answer" || f.kind === "essay");
const MAX = 5;
const TITLE = (g: "a" | "b") => (g === "a" ? "Group 1 - Tuesday" : "Group 2 - Wednesday");
const QUIZ = (g: "a" | "b") => `In-Class Test - Week 4 - GRW1010 - Spring 2027 - ${TITLE(g)}`;

const FAMILIES: Family[] = [
  { id: "tf", kind: "true_false", text: { a: "Plants take in most of their water through their leaves.", b: "Plants take in most of their water through their leaves." }, key: "False", version: { a: 1, b: 1 } },
  {
    id: "gas",
    kind: "multiple_choice",
    text: { a: "Which gas do plants absorb during photosynthesis?", b: "Which gas do plants take in so that photosynthesis can happen?" },
    options: ["Carbon dioxide", "Nitrogen", "Oxygen", "Helium", "Hydrogen"],
    key: "Carbon dioxide",
    version: { a: 1, b: 2 },
  },
  { id: "parts", kind: "multiple_answer", text: { a: "Select the two parts of a flower that make pollen or catch it.", b: "Select the two parts of a flower that make pollen or catch it." }, options: ["Anther", "Root", "Stigma", "Stem", "Bark"], key: "Anther, Stigma", version: { a: 1, b: 1 } },
  { id: "loss", kind: "short_answer", text: { a: "What is the name of the process by which water leaves a plant through its leaves?", b: "Name the process that moves water out of a plant through small openings in its leaves." }, key: "transpiration", version: { a: 1, b: 3 } },
  { id: "green", kind: "short_answer", text: { a: "Name the pigment that makes most leaves look green.", b: "Name the pigment that makes most leaves look green." }, key: "chlorophyll", version: { a: 1, b: 1 } },
  { id: "autumn", kind: "essay", text: { a: "In two or three sentences, explain why leaves change colour in autumn.", b: "In two or three sentences, explain why leaves change colour in autumn." }, key: "", version: { a: 1, b: 1 } },
];

/** [answer, mark, comment?] per family, in family order. */
type Row = [string, number, string?];
interface Student {
  id: string;
  name: string;
  group: "a" | "b";
  rows: Row[];
  /** The grade Moodle reports, where it differs from the question marks. */
  reportedGrade?: number;
}

const GOOD_ESSAY = "Chlorophyll breaks down as days shorten, so the yellow and orange pigments underneath show through.";
const WEAK_ESSAY = "Because it gets cold and the leaves die.";
const STUDENTS: Student[] = [
  { id: "S2701001", name: "Alex Fernley", group: "a", rows: [["False", 5], ["Carbon dioxide", 5], ["Anther; Stigma", 5], ["transpiration", 5], ["chlorophyll", 5], [GOOD_ESSAY, 5, "Clear and complete."]] },
  { id: "S2701002", name: "Bryn Oakes", group: "a", rows: [["True", 0], ["Nitrogen", 0], ["Anther; Root", 2.5], ["Transpiration", 5], ["chlorophyl", 5], [WEAK_ESSAY, 2.5, "Mentions cold but not the pigments."]] },
  { id: "S2701003", name: "Cass Whitlow", group: "a", rows: [["False", 5], ["Carbon dioxide", 0], ["Anther; Stigma", 5], ["transpiration.", 0], ["Chlorophyll", 5], [GOOD_ESSAY, 5, "Good."]] },
  { id: "S2701004", name: "Dana Marlow", group: "a", rows: [["False", 5], ["Oxygen", 0], ["Stigma; Stem", 2.5], ["evaporation", 0], ["chlorophyll", 5], ["", 0]] },
  { id: "S2701005", name: "Eli Thornby", group: "a", rows: [["True", 0], ["Carbon dioxide", 5], ["Anther; Stigma", 5], ["transpiration", 5], ["carotene", 0], [WEAK_ESSAY, 5, "ok"]] },
  { id: "S2701006", name: "Fern Aldous", group: "a", rows: [["False", 5], ["Carbon dioxide", 5], ["Stigma; Stem", 0], ["Transpiration", 5], ["chlorophyll", 5], [GOOD_ESSAY, 5, "Good."]], reportedGrade: 27.5 },
  { id: "S2701007", name: "Gus Pemberly", group: "a", rows: [["False", 5], ["Helium", 0], ["Anther; Stigma", 5], ["transpiration", 5], ["chlorophyll", 5], [WEAK_ESSAY, 2.5, "Mentions cold but not the pigments."]] },
  { id: "S2701008", name: "Hope Lindqvist", group: "b", rows: [["False", 5], ["Carbon dioxide", 5], ["Anther; Stigma", 5], ["transpiration", 5], ["chlorophyll", 5], [GOOD_ESSAY, 5, "Clear and complete."]] },
  { id: "S2701009", name: "Ivo Randle", group: "b", rows: [["True", 0], ["Carbon dioxide", 5], ["Stigma; Stem", 2.5], ["Transpiration", 5], ["chlorophyll", 5], [WEAK_ESSAY, 2.5, "Mentions cold but not the pigments."]] },
  { id: "S2701010", name: "Jules Penhale", group: "b", rows: [["False", 5], ["Oxygen", 0], ["Anther; Stigma", 5], ["Transpiration", 0], ["chlorophyll", 5], [GOOD_ESSAY, 5, "Good."]] },
  { id: "S2701011", name: "Kit Barrowdale", group: "b", rows: [["False", 5], ["Carbon dioxide", 5], ["Anther; Stem", 0], ["evaporation", 0], ["", 0], ["", 0]] },
  { id: "S2701012", name: "Lou Haverley", group: "b", rows: [["False", 5], ["Nitrogen", 0], ["Anther; Stigma", 5], ["transpiration", 5], ["chlorophyll", 5], [WEAK_ESSAY, 2.5, "Mentions cold but not the pigments."]] },
];

/** Answers that are the same but for capitals, spaces and a full stop at the end. */
const normal = (answer: string) => answer.trim().toLowerCase().replace(/\.$/, "");

/** What Moodle gives a closed question by itself: all or nothing for one answer, a half for each right pick and minus a half for each wrong one for several. */
function automaticMark(f: Family, answer: string): number {
  if (!answer) return 0;
  if (f.kind !== "multiple_answer") return normal(answer) === normal(f.key) ? MAX : 0;
  const key = f.key.split(",").map(normal);
  const picks = answer.split(";").map(normal);
  const net = picks.reduce((t, p) => t + (key.includes(p) ? MAX / 2 : -MAX / 2), 0);
  return Math.min(MAX, Math.max(0, net));
}
if (UNMARKED) for (const s of STUDENTS) s.rows = s.rows.map((row, i) => (awaitsMarking(FAMILIES[i]) ? row : [row[0], automaticMark(FAMILIES[i], row[0]), row[2]]));

/** The students who met the same question: both groups if the wording is the same, else each group on its own. */
const askedTogether = (f: Family): ("a" | "b")[][] => (f.text.a === f.text.b ? [["a", "b"]] : [["a"], ["b"]]);

/**
 * The faults in the data, found from it, so that what is listed cannot differ from what is printed: the same answer
 * marked differently on a question, the key chosen and not credited, a total that is not the questions' sum, and a
 * comment that does not explain a mark.
 */
function plantedFaults() {
  const faults: { id: string; question: string; group?: string; students: string[]; note: string }[] = [];
  FAMILIES.forEach((f, fi) => {
    for (const groups of askedTogether(f)) {
      const group = groups.length === 1 ? groups[0] : undefined;
      const rows = STUDENTS.filter((s) => groups.includes(s.group) && s.rows[fi][0]).map((s) => ({ id: s.id, answer: normal(s.rows[fi][0]), mark: s.rows[fi][1] }));
      for (const answer of new Set(rows.map((r) => r.answer))) {
        const same = rows.filter((r) => r.answer === answer);
        if (new Set(same.map((r) => r.mark)).size > 1) {
          faults.push({ id: "same-answer-different-marks", question: f.id, group, students: same.map((r) => r.id), note: `'${answer}' earned ${same.map((r) => `${r.mark} (${r.id})`).join(", ")}` });
        }
      }
    }
    if (f.kind === "essay") return;
    for (const s of STUDENTS) {
      if (normal(s.rows[fi][0]) === normal(f.key) && s.rows[fi][1] < MAX) faults.push({ id: "key-lost-marks", question: f.id, students: [s.id], note: `chose the key answer and was given ${s.rows[fi][1]}` });
    }
  });
  for (const s of STUDENTS) {
    const sum = s.rows.reduce((t, r) => t + r[1], 0);
    if (s.reportedGrade !== undefined && s.reportedGrade !== sum) faults.push({ id: "total-differs", question: "attempt", students: [s.id], note: `the questions add up to ${sum} but Moodle reports ${s.reportedGrade}` });
    s.rows.forEach(([answer, mark, comment], fi) => {
      if (comment !== undefined && comment.length <= 3 && mark > 0) faults.push({ id: "comment-does-not-explain", question: FAMILIES[fi].id, students: [s.id], note: `${mark} marks, with the comment '${comment}'` });
    });
  }
  return faults;
}

// --- Page ---------------------------------------------------------------------------------------------------------------

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const num = (n: number) => n.toFixed(1);
const stateOf = (answer: string, mark: number) => (!answer ? "Not answered" : mark >= MAX ? "Correct" : mark === 0 ? "Incorrect" : "Partially correct");
const pad2 = (n: number) => String(n).padStart(2, "0");
const clock = (m: number) => `${pad2(16 + Math.floor(m / 60))}:${pad2(m % 60)}:${pad2((m * 7) % 60)}`;

function history(f: Family, answer: string, mark: number, comment: string | undefined, offset: number): string {
  const manual = (f.kind === "essay" || f.kind === "short_answer") && !UNMARKED;
  const waiting = awaitsMarking(f) && answer;
  const rows: [string, string, string][] = [["Started", "Not yet answered", ""]];
  if (answer) rows.push([`Saved: ${answer}`, "Answer saved", ""]);
  if (waiting) rows.push(["Attempt finished", "Requires grading", ""]);
  else rows.push(["Attempt finished", f.kind === "essay" ? "Complete" : stateOf(answer, mark), f.kind === "essay" ? "" : num(mark)]);
  if (manual && comment) rows.push([`Manually graded ${mark} with comment: ${comment} A. Marker`, stateOf(answer, mark), num(mark)]);
  const body = rows
    .map(([action, state, marks], i) => {
      const day = i === rows.length - 1 && manual && comment ? "04/02/27" : "05/01/27";
      return `<tr><td>${i + 1}</td><td>${day},<br>${clock(offset + i * 11)}</td><td>${esc(action)}</td><td>${esc(state)}</td><td>${marks}</td></tr>`;
    })
    .join("");
  return `<h3>Response history</h3><table class="h"><tr><th>Step</th><th>Time</th><th>Action</th><th>State</th><th>Marks</th></tr>${body}</table>`;
}

function question(student: Student, f: Family, row: Row, n: number): string {
  const [answer, mark, comment] = row;
  const g = student.group;
  const essay = f.kind === "essay";
  const waiting = awaitsMarking(f) && answer;
  const state = waiting ? "Requires grading" : essay ? (answer ? "Complete" : "Not answered") : stateOf(answer, mark);
  const marked = waiting ? "Marked out of " : `${answer || essay ? "Mark" : "Marked"} ${answer || essay ? `${num(mark)} out of ` : "out of "}`;
  const info = `<div class="info"><p class="n">Question <span>${n}</span></p><p>${state}</p><p>${marked}${num(MAX)}</p><p>v${f.version[g]} (latest)</p></div>`;
  const options = (f.options ?? []).map((o, i) => `<p class="opt">${"abcde"[i]}. ${esc(o)}</p>`).join("");
  let content = `<p>${esc(f.text[g])}</p>`;
  if (essay && answer) content += `<p class="answer">${esc(answer)}</p><p>Word count: ${answer.split(/\s+/).length}</p>`; // the answer is printed under the question
  if (f.kind === "true_false") content += `<p class="tf">True</p><p class="tf">False</p>`;
  if (f.kind === "multiple_choice") content += `<p>Select one:</p>${options}`;
  if (f.kind === "multiple_answer") content += `<p>Select one or more:</p>${options}`;
  if (f.kind === "short_answer" && answer) content += `<p>Answer: ${esc(answer)}</p>`;
  if (f.kind !== "essay" && answer && !awaitsMarking(f)) content += `<p>Your answer is ${stateOf(answer, mark).toLowerCase()}.</p>`;
  if (f.kind !== "essay") content += `<p>The correct ${f.kind === "multiple_answer" ? "answers are" : "answer is"}: ${esc(f.key)}</p>`;
  if (comment && !UNMARKED) content += `<p>Comment:</p><p>${esc(comment)}</p>`;
  const offset = 27 + n * 4;
  return `<section class="q">${info}<div class="content">${content}${history(f, answer, mark, comment, offset)}</div></section>`;
}

function page(student: Student, index: number): string {
  const g = student.group;
  const order = FAMILIES.map((_, i) => i);
  // a different order for each student, repeatably
  for (let i = order.length - 1; i > 0; i--) {
    const j = (index * 7 + i * 3) % (i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  const sum = student.rows.reduce((t, r) => t + r[1], 0);
  const grade = student.reportedGrade ?? sum;
  const total = FAMILIES.length * MAX;
  const questions = order.map((fi, n) => question(student, FAMILIES[fi], student.rows[fi], n + 1)).join("");
  const attemptId = 880100 + index;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${QUIZ(g)}</title><style>
  
  body { margin: 0; font-family: Arial, Helvetica, sans-serif; font-size: 10pt; color: #222 }
  .cover { position: relative; height: 520pt; break-after: page }
  .cover h2 { position: absolute; left: 396pt; top: 160pt; margin: 0; font-size: 12pt; font-weight: normal }
  .cover dl { position: absolute; left: 0; top: 215pt; margin: 0; width: 700pt }
  .cover dt { position: absolute; left: 376pt; width: 60pt; text-align: right }
  .cover dd { position: absolute; left: 442pt; margin: 0 }
  .body { margin: 40pt 0 0 330pt; width: 450pt }
  .q { display: flow-root; margin-bottom: 18pt }
  .info { float: left; width: 84pt; margin-left: 0 }
  .info p { margin: 0 0 4pt }
  .n { font-size: 11pt }
  .content { margin-left: 91pt }
  .content p { margin: 0 0 6pt }
  .content p.tf, .content p.answer { margin-left: 10pt }
  h3 { font-size: 11pt; margin: 14pt 0 6pt 0 }
  table.h { border-collapse: collapse; width: 100% } table.h th, table.h td { text-align: left; vertical-align: top; padding: 3pt 4pt 6pt 0; font-size: 9pt }
</style></head><body>
  <div class="cover">
    <h2>${esc(QUIZ(g))}</h2>
    <dl>
      <dt style="top:0">Status</dt><dd style="top:0">Finished</dd>
      <dt style="top:18pt">Started</dt><dd style="top:18pt">Tuesday, 5 January 2027, 4:27 PM</dd>
      <dt style="top:36pt">Completed</dt><dd style="top:36pt">Tuesday, 5 January 2027, 5:07 PM</dd>
      <dt style="top:54pt">Duration</dt><dd style="top:54pt">39 mins 36 secs</dd>
      <dt style="top:72pt">Grade</dt><dd style="top:72pt">${UNMARKED ? "Not yet graded" : `${num(grade)} out of ${num(total)}`}</dd>
    </dl>
    <p style="position:absolute;left:442pt;top:140pt;margin:0">${esc(student.name)}</p>
    <input type="hidden" value="${attemptId}">
  </div>
  <div class="body">${questions}</div>
</body></html>`;
}

const out = join(dirname(fileURLToPath(import.meta.url)), `../../../fixtures/synthetic/${UNMARKED ? "quiz-moodle-unmarked-01" : "quiz-moodle-01"}`);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ executablePath: chromePath() });
try {
  for (const [index, student] of STUDENTS.entries()) {
    const p = await browser.newPage();
    await p.setContent(page(student, index));
    await p.pdf({
      path: join(out, `${student.id}.pdf`),
      landscape: true,
      format: "A4",
      printBackground: true,
      displayHeaderFooter: true,
      margin: { top: "48px", bottom: "48px", left: "0", right: "0" },
      headerTemplate: `<div style="font-size:7pt;width:100%;padding-left:24pt;display:flex;gap:150pt"><span class="date"></span><span>${esc(QUIZ(student.group))}:Attempt review | Example University Moodle</span></div>`,
      footerTemplate: `<div style="font-size:7pt;width:100%;padding:0 24pt;display:flex;justify-content:space-between"><span>https://moodle.example.ac.uk/mod/quiz/review.php?attempt=${880100 + index}</span><span><span class="pageNumber"></span>/<span class="totalPages"></span></span></div>`,
    });
    await p.close();
  }
} finally {
  await browser.close();
}
if (!UNMARKED) writeFileSync(join(out, "planted.json"), `${JSON.stringify({ note: "Invented material. Faults put in on purpose for the checks to find.", faults: plantedFaults() }, null, 2)}\n`);
console.log(`wrote ${STUDENTS.length} attempt reviews to ${out}`);
