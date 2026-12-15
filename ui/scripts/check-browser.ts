/**
 * Build the browser check page, serve it under the proxy's own Content
 * Security Policy, and run it in headless Chrome: workspace writes and reads
 * through the File System Access API, the handle remembered in IndexedDB
 * across a reload, and deletion in one action; then extraction and rubric
 * import in Chrome, compared with the same runs in Node.
 *
 *   node scripts/check-browser.ts   (needs Chrome or Chromium; set CHROME_PATH if not found)
 *   SLOW=4 node scripts/check-browser.ts   (Chrome's processor slowed four times, to find steps that only pass on a fast computer)
 *   WALKTHROUGH=<dir> node scripts/check-browser.ts   (also saves the website's walkthrough screenshots, 1280 by 800, of
 *                                           the screens listed in WALKTHROUGH_SCREENS, synthetic material only)
 *   WIDE=1 node scripts/check-browser.ts   (every screen in a wide font: Verdana (macOS, Windows) or DejaVu Sans (most Linux,
 *                                           and what CI's Linux used), whichever is installed, refusing to run if neither is.
 *                                           It finds layout problems that only show with wider fonts. It lifts the app's
 *                                           Content Security Policy to add the font, so the normal run checks the policy)
 */

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Locator } from "playwright-core";
import { CSP } from "../../proxy/src/security.ts";
import { auditScreen, spacingChecks } from "./a11y-audit.ts";
import { chromePath } from "./chrome.ts";
import { runExtraction, SAMPLED, ZIP } from "../check/extraction.ts";
import { runRubricImports } from "../check/rubric.ts";
import { runRedactions } from "../check/anonymise.ts";
import { bytesSource, parseMarkedView, VERSION } from "../src/core/index.ts";
import { docx, makeZip, para, table, textPdf } from "../test/builders.ts";

const here = fileURLToPath(new URL("..", import.meta.url));
const out = join(here, "dist-check");
execFileSync("npx", ["vite", "build", "check", "--outDir", out, "--emptyOutDir", "--logLevel", "error", "--base", "./"], {
  cwd: here,
  stdio: "inherit",
});

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
};
const PACK = fileURLToPath(new URL("../../fixtures/synthetic/pack-01/", import.meta.url));
// A bulk download: two sampled students, one who isn't, and macOS noise (all fictional).
const sampleZip = makeZip({
  "100200301 - QUILL AVERY - report.docx": readFileSync(join(PACK, "submissions/sub-a.docx")),
  "late/100200303 - PIKE JORDAN - report.pdf": readFileSync(join(PACK, "submissions/sub-b.pdf")),
  "100200399 - OTHER STUDENT - report.docx": readFileSync(join(PACK, "submissions/sub-c.docx")),
  "__MACOSX/._100200301 - QUILL AVERY - report.docx": "x",
});
// A marking cohort's bulk download: two students, the platform's report, and a file whose name carries no ID (all fictional).
/**
 * The website's walkthrough (site/walkthrough.html): which screens, saved as which file, scrolled to which part (a CSS
 * selector; the top of the page if none). Marking a cohort from Home to the approved export, then moderation.
 */
/** The synthetic pack's students' names, and each the other way round as file names give it: none may be in a walkthrough picture. */
const SEEDED_NAMES = Object.values(JSON.parse(readFileSync(join(PACK, "seeded-identifiers.json"), "utf8")) as Record<string, { names?: string[] }>)
  .flatMap((s) => s.names ?? [])
  .filter((n) => n.includes(" ")) // full names; a lone first name (a fictional volunteer) is left as the rules leave it
  .flatMap((n) => [n, n.split(" ").reverse().join(" ")]);
const WALKTHROUGH_SCREENS: Record<string, { file: string; at?: string }> = {
  Home: { file: "01-home" },
  "The cohort's submissions": { file: "02-submissions", at: "section:has(> h2) table" },
  "Anonymisation (figures)": { file: "03-anonymisation", at: "#review-heading" },
  "Marking (open)": { file: "04-marking", at: ".review-frame" },
  "Feedback (guide)": { file: "05-feedback-guide" },
  "Feedback (a flag)": { file: "06-feedback-flag", at: "#write-heading" },
  "Feedback (suggested edit)": { file: "07-suggested-edit", at: ".suggestion" },
  "Feedback (across the cohort)": { file: "08-across-the-cohort", at: "#cohort-feedback-heading" },
  "Export (what a student receives)": { file: "09-what-a-student-receives", at: "#receive-heading" },
  "Export (approved and exported)": { file: "10-exported" },
  "Review (open, a quote highlighted)": { file: "11-moderation-review", at: ".review-frame" },
  "Review (blind, revealed and revised)": { file: "12-moderation-blind", at: ".review-frame" },
  "Overview (complete)": { file: "13-moderation-overview" },
  "Export (approved, with the summary)": { file: "14-moderation-summary" },
};
const cohortZip = makeZip({
  "100200401 - MARSH RILEY - report.docx": readFileSync(join(PACK, "submissions/sub-c.docx")), // named as its fictional student, so the name is redacted
  "100200402 - FENN SASHA - report.pdf": readFileSync(join(PACK, "figures/report-with-figures.pdf")), // with charts, to review
  "manifest.txt": "The requested files are now available",
  "reading list.docx": "never opened",
});
// Marked views for the sample above (the replica under each sampled ID, fictional), and one other.
const viewsZip = makeZip({
  "100200301 - QUILL AVERY - report.docx.pdf": readFileSync(join(PACK, "marked-view-replica.pdf")),
  "100200303 - PIKE JORDAN - report.docx.pdf": readFileSync(join(PACK, "marked-view-replica.pdf")),
  "100200399 - OTHER STUDENT - report.docx.pdf": "never opened",
  "download_report.txt": "Failed file count: 0\n",
});
// A request document (all fictional): the module's context and the students it lists, one of whom submitted nothing.
const requestDocument = docx({
  body:
    para("Moderation Form") +
    table([
      ["Programme of Study", "BSc Fictional Computing"],
      ["Module Title (and code if applicable)", "Fictional Module 101"],
      ["Module Convener", "Dr Ash Thornfield"],
      ["Total number of students on this module", "12"],
    ]) +
    table([
      ["Student ID", "Name", "Assessment Title/Code", "Initial Mark", "Agreed Mark"],
      ["S0000001", "Quill Avery", "Report (60%)", "68%", "68"],
      ["S0000003", "Pike Jordan", "Report (60%)", "62%", ""],
      ["100200302", "Marsh Riley", "Report (60%)", "NS", ""],
      ["A 1", "Fenn Sasha", "Report (60%)", "55%", ""], // an ID that can't be recorded: it can't be ticked
    ]),
});
// A request document for a module (all fictional): the same three students in two assessments, one of whom submitted nothing in the first. A PDF, as a Word document saved as a PDF would give it: the rows and columns are recovered from where the text sits.
const moduleRequestPdf = (() => {
  const columns = [60, 140, 260, 400, 470];
  const line = (y: number, values: string[], at = columns) => values.flatMap((text, i) => (text ? [{ text, x: at[i], y, size: 10 }] : []));
  const context = [["Programme of Study", "BSc Fictional Computing"], ["Module Title (and code if applicable)", "Fictional Module 102"], ["Module Convener", "Dr Ash Thornfield"], ["Total number of students on this module", "3"]];
  const table = [
    ["Student ID", "Name", "Assessment Title/Code", "Initial Mark", "Agreed Mark"],
    ["S0000011", "Quill Avery", "Report (60%)", "68%", "68"],
    ["S0000012", "Pike Jordan", "Report (60%)", "62%", ""],
    ["S0000013", "Marsh Riley", "Report (60%)", "NS", ""],
    ["S0000011", "Quill Avery", "Case study (40%)", "70%", ""],
    ["S0000012", "Pike Jordan", "Case study (40%)", "50%", ""],
    ["S0000013", "Marsh Riley", "Case study (40%)", "40%", ""],
  ];
  // The table runs on to a second page with its header repeated.
  return textPdf([
    [...context.flatMap((r, i) => line(800 - i * 16, r, [60, 300])), ...table.slice(0, 4).flatMap((r, i) => line(700 - i * 16, r))],
    [table[0], ...table.slice(4)].flatMap((r, i) => line(760 - i * 16, r)),
  ]);
})();
const server = createServer((req, res) => {
  const path = normalize(new URL(req.url ?? "/", "http://x").pathname).replace(/^(\.\.[/\\])+/, "");
  if (path === "/favicon.ico") return void res.writeHead(204).end(); // Chrome asks for one unprompted
  try {
    const body =
      path === "/zips/sample.zip"
        ? sampleZip
        : path === "/zips/views.zip"
          ? viewsZip
        : path.startsWith("/pack/")
          ? readFileSync(join(PACK, path.slice("/pack/".length)))
          : readFileSync(join(out, path === "/" ? "index.html" : path));
    res.writeHead(200, { "Content-Type": TYPES[extname(path)] ?? "text/html; charset=utf-8", "Content-Security-Policy": CSP });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as { port: number };

// A normal (persistent) profile, as the moderator's browser is. In Playwright's
// default incognito-style context, reading a folder handle back from
// IndexedDB crashes the page (seen with Chrome 153 and its headless shell).
const profile = mkdtempSync(join(tmpdir(), "feedbacker-chrome-"));
const viewsFolder = mkdtempSync(join(tmpdir(), "feedbacker-views-")); // marked views unzipped into a folder, for the folder import
const wide = process.env.WIDE === "1";
const browser = await chromium.launchPersistentContext(profile, { executablePath: chromePath(), bypassCSP: wide });
let failures = 0;
try {
  const page = browser.pages()[0] ?? (await browser.newPage());
  if (wide) {
    await page.addInitScript(() =>
      document.addEventListener("DOMContentLoaded", () => {
        const style = document.createElement("style");
        style.textContent = '* { font-family: Verdana, "DejaVu Sans", monospace !important; }';
        document.head.append(style);
      }),
    );
  }
  /**
   * Whether a wide font is installed: text measured in it differs from the same text in a fallback, which it can only
   * if the font is there (extra letter spacing or a larger size didn't find what these fonts' shapes do).
   */
  const wideFontInstalled = () =>
    page.evaluate(() => {
      const width = (font: string) => {
        const context = document.createElement("canvas").getContext("2d")!;
        context.font = `32px ${font}`;
        return context.measureText("mmmmmmmmmmlliWW").width;
      };
      return ["Verdana", '"DejaVu Sans"'].filter((font) => width(`${font}, monospace`) !== width("monospace"));
    });
  if (wide) {
    const fonts = await wideFontInstalled();
    if (!fonts.length) {
      console.log("FAIL WIDE=1 needs a wide font: Verdana (macOS, Windows) or DejaVu Sans (on Linux, the fonts-dejavu package); neither is installed");
      process.exit(1);
    }
    console.log(`NOTE every screen in ${fonts[0].replaceAll('"', "")}, a wide font`);
  }
  const slow = Number(process.env.SLOW ?? 1);
  if (slow > 1) await (await browser.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: slow });
  const problems: string[] = [];
  page.on("pageerror", (err) => problems.push(err.message));
  page.on("console", (msg) => msg.type() === "error" && problems.push(msg.text()));
  // Presses are counted in the page as they happen, for the press budgets: a click on a control that is not disabled or busy (a button, link, summary, tick box or radio button,
  // which a key press on one makes too), and a choice in a list. Typing in a box is not a press.
  await page.addInitScript(() => {
    const w = window as unknown as { __presses: string[] };
    w.__presses = [];
    const control = 'button, a[href], summary, input[type="checkbox"], input[type="radio"], [role="button"]';
    window.addEventListener(
      "click",
      (e) => {
        const el = e.target instanceof Element ? e.target.closest(control) : null;
        if (!el || (el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") return;
        w.__presses.push((el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 70));
      },
      true,
    );
    window.addEventListener("change", (e) => e.target instanceof HTMLSelectElement && w.__presses.push(`(chose in a list) ${e.target.id}`), true);
  });

  // What every real button press visibly does, recorded in the page and sent out as each completes: a press must show something (a message, a change on the screen, a box
  // filled in, a busy state, a new screen) within a moment, so no button can be silent. A press followed at once by another is not judged: what it did can't be told apart.
  const responses: { label: string; screen: string; where: string; verdict: string; kinds: string[] }[] = [];
  await page.exposeBinding("__pressResponse", (_source, r) => void responses.push(r));
  await page.addInitScript((window_ms) => {
    type S = { live: string; main: string; values: string; active: string; scroll: number; busy: number; disabled: number; heading: string };
    const snap = (): S => {
      const a = document.activeElement as HTMLElement | null;
      return {
        live: [...document.querySelectorAll('[role="status"], [role="alert"], [aria-live]')].map((e) => (e as HTMLElement).innerText.trim()).filter(Boolean).join(" | "),
        main: (document.querySelector("main") as HTMLElement | null)?.innerText ?? document.body.innerText,
        values: [...document.querySelectorAll("main input, main textarea, main select")].map((e) => ((e as HTMLInputElement).type === "checkbox" || (e as HTMLInputElement).type === "radio" ? String((e as HTMLInputElement).checked) : (e as HTMLInputElement).value)).join("|"),
        active: a ? `${a.tagName}:${(a.getAttribute("aria-label") || a.textContent || a.id || "").trim().slice(0, 40)}` : "",
        scroll: Math.round(scrollY),
        busy: document.querySelectorAll('[aria-busy="true"]').length,
        disabled: document.querySelectorAll('button[aria-disabled="true"], button:disabled').length,
        heading: document.querySelector("main h1, h1")?.textContent ?? "",
      };
    };
    const changes = (before: S, now: S) => {
      const k: string[] = [];
      if (now.live !== before.live) k.push("message");
      if (now.main !== before.main) k.push("screen text");
      if (now.values !== before.values) k.push("a box changed");
      if (now.heading !== before.heading) k.push("new screen");
      if (now.active !== before.active) k.push("focus moved");
      if (now.busy !== before.busy || now.disabled !== before.disabled) k.push("busy state");
      if (Math.abs(now.scroll - before.scroll) > 40) k.push("scrolled");
      return k;
    };
    type M = { label: string; where: string; screen: string; wasDisabled: boolean; before: S; kinds: Set<string>; timers: number[]; done: boolean };
    let pending: M | null = null;
    const finish = (m: M, overlapped: boolean) => {
      if (m.done) return;
      m.done = true;
      m.timers.forEach(clearTimeout);
      changes(m.before, snap()).forEach((x) => m.kinds.add(x));
      const k = [...m.kinds];
      const verdict = m.wasDisabled ? "disabled" : k.length ? "ok" : overlapped ? "unclear" : "SILENT";
      (window as unknown as { __pressResponse: (r: unknown) => void }).__pressResponse({ label: m.label, where: m.where, screen: m.screen, verdict, kinds: k });
    };
    window.addEventListener(
      "click",
      (e) => {
        const el = e.target instanceof Element ? e.target.closest('button, [role="button"]') : null;
        if (!el) return;
        if (pending) finish(pending, true);
        const sec = el.closest("section, form, fieldset, details");
        const m: M = {
          label: (el.getAttribute("aria-label") || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 90),
          where: (sec?.querySelector("h1, h2, h3, legend, summary")?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60),
          screen: (document.querySelector("main h1, h1")?.textContent ?? "").trim().slice(0, 60),
          wasDisabled: (el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true",
          before: snap(),
          kinds: new Set(),
          timers: [],
          done: false,
        };
        pending = m;
        for (const t of [30, 100, 300, 600]) m.timers.push(window.setTimeout(() => changes(m.before, snap()).forEach((x) => m.kinds.add(x)), t));
        m.timers.push(
          window.setTimeout(() => {
            finish(m, false);
            if (pending === m) pending = null;
          }, window_ms),
        );
      },
      true,
    );
  }, Math.round(1200 * Number(process.env.SLOW ?? 1)));
  for (const step of ["1", "2"]) {
    await page.goto(`http://127.0.0.1:${port}/?step=${step}`);
    await page.waitForFunction(() => (window as any).__result, null, { timeout: 15_000 });
    for (const [name, ok, detail] of (await page.evaluate(() => (window as any).__result)) as [string, boolean, string?][]) {
      if (!ok) failures++;
      console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? `: ${detail}` : ""}`);
    }
  }
  // Extraction in Chrome (pdf.js in its worker, zips read through File slices),
  // compared with the same scenario in Node.
  await page.goto(`http://127.0.0.1:${port}/?step=3`);
  await page.waitForFunction(() => (window as any).__extraction, null, { timeout: 60_000 });
  const inChrome = (await page.evaluate(() => (window as any).__extraction)) as Record<string, unknown>;
  const ms = (await page.evaluate(() => (window as any).__extractionMs)) as number;
  const inNode = await runExtraction(async (name) => {
    const bytes = name === ZIP ? sampleZip : new Uint8Array(readFileSync(join(PACK, name)));
    return { bytes, source: bytesSource(name, bytes) };
  });
  for (const name of Object.keys(inNode)) {
    const same = JSON.stringify(inChrome[name]) === JSON.stringify(inNode[name]);
    if (!same) failures++;
    console.log(`${same ? "PASS" : "FAIL"} extraction in Chrome matches Node: ${name}`);
    if (!same) console.log(`    chrome: ${JSON.stringify(inChrome[name]).slice(0, 300)}\n    node:   ${JSON.stringify(inNode[name]).slice(0, 300)}`);
  }
  // Matching Node isn't enough on its own: both could fail the same way. Every
  // file must extract, except the marked view, which must be refused.
  const outcomes = Object.entries(inChrome)
    .filter(([name]) => name !== ZIP)
    .map(([name, r]) => [name, "error" in ((r as any).extract ?? {}) ? "refused" : `${(r as any).extract.blocks.length} blocks`]);
  const expected = outcomes.every(([name, o]) => (name === "marked-view-replica.pdf" ? o === "refused" : o.endsWith("blocks") && !o.startsWith("0 ")));
  if (!expected) failures++;
  console.log(`${expected ? "PASS" : "FAIL"} every file extracted in Chrome, and the marked view was refused: ${outcomes.map(([n, o]) => `${n.split("/").at(-1)} ${o}`).join(", ")}`);
  const zip = inChrome[ZIP] as { matched: Record<string, string>; ignored: number };
  const selected = Object.keys(zip.matched).sort().join(",") === SAMPLED.slice(0, 2).join(",") && zip.ignored === 1;
  if (!selected) failures++;
  console.log(`${selected ? "PASS" : "FAIL"} the zip gave up only the two sampled members, leaving one other file unopened`);
  // Rubric import in Chrome (xlsx and docx grids read through File slices), compared with Node.
  const rubricsInChrome = (await page.evaluate(() => (window as any).__rubrics)) as Record<string, unknown>;
  const rubricsInNode = await runRubricImports(async (name) => bytesSource(name, new Uint8Array(readFileSync(join(PACK, name)))));
  for (const name of Object.keys(rubricsInNode)) {
    const same = JSON.stringify(rubricsInChrome[name]) === JSON.stringify(rubricsInNode[name]) && !("error" in (rubricsInNode[name] as object));
    if (!same) failures++;
    console.log(`${same ? "PASS" : "FAIL"} rubric import in Chrome matches Node: ${name}`);
  }
  // The marked-view parser in Chrome (pdf.js in its worker), compared with Node.
  const viewInChrome = await page.evaluate(() => (window as any).__markedView);
  const viewInNode = await parseMarkedView(new Uint8Array(readFileSync(join(PACK, "marked-view-replica.pdf"))));
  const viewSame = JSON.stringify(viewInChrome) === JSON.stringify(viewInNode) && viewInNode.warnings.length === 0;
  if (!viewSame) failures++;
  console.log(`${viewSame ? "PASS" : "FAIL"} the marked view parses in Chrome exactly as in Node`);
  // Anonymisation: Chrome and Node must redact the same texts the same way.
  const redactionsSame = JSON.stringify(await page.evaluate(() => (window as any).__redactions)) === JSON.stringify(runRedactions());
  if (!redactionsSame) failures++;
  console.log(`${redactionsSame ? "PASS" : "FAIL"} redaction in Chrome matches Node`);
  console.log(`(extraction of ${Object.keys(inNode).length - 1} files and the zip took ${ms.toFixed(0)} ms in Chrome)`);
  console.log(`Chrome ${browser.browser()?.version() ?? ""}, served with the proxy's Content Security Policy`);
  // The app, operated from the keyboard (and file inputs): open an empty
  // workspace, set up a moderation step by step, and see it in the overview.
  await page.goto(`http://127.0.0.1:${port}/app.html`);
  await page.waitForFunction(() => (window as any).__appReady, null, { timeout: 30_000 });
  const heading = async () => page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
  // A busy screen ignores presses (its buttons stay focusable, marked aria-disabled), and can still be finishing after what
  // the check waited for has appeared: so a press waits for its button to be ready, then presses it regardless.
  const press = async (name: string) => {
    const button = page.getByRole("button", { name, exact: true });
    await button.focus();
    await button.and(page.locator(':not([aria-disabled="true"])')).waitFor({ timeout: 15_000 }).catch(() => undefined);
    await page.keyboard.press("Enter");
  };
  // Each step's screen, and the heading that must take focus when it opens.
  const HEADINGS: Record<string, string> = {
    Overview: "Moderation overview",
    Request: "Moderation request",
    "Original files": "Original submissions",
    Rubric: "Source rubric",
    Brief: "Assessment brief",
    Quiz: "Online quiz",
    "Quiz checks": "Checks on the quiz's marking",
    "Quiz and the AI": "Asking the AI about the quiz",
    "Quiz marking": "Marking the quiz",
    "Quiz feedback": "Feedback on the quiz",
    "Quiz report": "The report on the quiz's marking",
    "Quiz export": "Export the quiz's marks and feedback",
    Anonymisation: "Anonymisation",
    "Original marking": "Original marking",
    "AI reading": "AI reading",
    Review: "Review",
    Export: "Export",
  };
  const unfocused: string[] = [];
  // The quiz's steps are tabs under one "Quiz" item.
  const QUIZ_TABS: Record<string, string> = { Quiz: "Import", "Quiz checks": "Checks", "Quiz and the AI": "The AI", "Quiz marking": "Marking", "Quiz feedback": "Feedback", "Quiz report": "Report", "Quiz export": "Export" };
  const step = async (name: string) => {
    if (QUIZ_TABS[name]) {
      await press("Quiz");
      const tab = page.getByRole("navigation", { name: "Quiz steps" }).getByRole("button", { name: QUIZ_TABS[name], exact: true });
      // Opening the group may have opened this tab already; pressing it then would do nothing.
      if ((await tab.getAttribute("aria-current")) !== "page") {
        await tab.focus();
        await page.keyboard.press("Enter");
      }
    } else await press(name);
    const focused = await page
      .waitForFunction((h) => document.activeElement?.textContent?.trim() === h, HEADINGS[name], { timeout: 5_000 })
      .then(() => true, () => false);
    if (!focused) unfocused.push(name);
  };
  // Open a disclosure by its summary, from the keyboard, unless it is open already (options, and folded actions).
  const disclose = async (summary: string) => {
    const details = page.locator("details", { has: page.locator(":scope > summary", { hasText: summary }) }).first();
    if (await details.evaluate((d) => (d as HTMLDetailsElement).open)) return;
    await details.locator(":scope > summary").focus();
    await page.keyboard.press("Enter");
  };
  // The comparison and verdict follow the review window: its button in the list of criteria goes down to them.
  const toComparison = async () => {
    await page.getByRole("button", { name: /^Comparison and verdict/ }).focus();
    await page.keyboard.press("Enter");
  };
  const status = () => page.locator('[role="status"]').filter({ hasText: /\S/ }).first().innerText(); // the first that says something: the screen's, not a region that is empty until something is being waited for
  // Whether something is shown, waiting for it: a screen can show its heading before what it loads.
  const shown = (what: Locator) => what.waitFor({ timeout: 15_000 }).then(() => true, () => false);
  // Whether something has gone, waiting for it: a screen can still be updating after what the check waited for appeared.
  const vanished = (what: Locator) => what.first().waitFor({ state: "detached", timeout: 15_000 }).then(() => true, () => false);
  const appNotes: string[] = [];
  const expectStep = async (what: string, ok: () => Promise<boolean>) => {
    const passed = await ok().catch(async (err: Error) => {
      const shown = (await page.locator("main").innerText().catch(() => "")).replace(/\s+/g, " ");
      const messages = (await page.locator('[role="status"], [role="alert"]').allInnerTexts().catch(() => [])).filter((t) => t.trim()).join(" | ").replace(/\s+/g, " ");
      appNotes.push(`${what} stopped: ${err.message.split("\n")[0]} (${err.message.match(/waiting for (.*)/)?.[1] ?? ""}); the messages say: ${messages.slice(-400)}; the page shows: ${shown.slice(-600)}`);
      return false;
    });
    if (!passed) appNotes.push(`${what}: ${(await status().catch(() => "")) || (await page.locator('[role="alert"]').allInnerTexts()).join(" / ")}`);
    return passed;
  };

  // How long the stand-in AI takes to answer: nothing, unless a check sets it, to see that the screen says the AI is working.
  const aiDelay = (ms: number) => page.evaluate((n) => (window as unknown as { __setAiDelay: (ms: number) => void }).__setAiDelay(n), ms);
  /** Whether the screen says, in a region announced to screen readers, that the AI is working. */
  const saysWorking = (text: RegExp) => page.locator('.status[role="status"][aria-live="polite"] p.message.info', { hasText: text }).first().isVisible();

  const a11y: string[] = [];
  // SCREENSHOTS=<folder> also saves each audited screen, for showing a change on its pull request (synthetic data only).
  const shots = process.env.SCREENSHOTS;
  const walkthrough = process.env.WALKTHROUGH;
  /**
   * The synthetic pack's students' names anywhere on the page: in its text, and in what is typed in its boxes, which a
   * page's text leaves out (a textarea's or input's current value).
   */
  const namesOnScreen = async () => {
    const text = await page.evaluate(() =>
      [document.body.innerText, ...[...document.querySelectorAll("input, textarea")].map((el) => (el as HTMLInputElement | HTMLTextAreaElement).value)].join("\n").toLowerCase(),
    );
    return SEEDED_NAMES.filter((n) => text.includes(n.toLowerCase()));
  };
  /** One screen of the website's walkthrough, as the window shows it at 1280 by 800, scrolled to what it is about. */
  const walkthroughShot = async ({ file, at }: { file: string; at?: string }) => {
    const size = page.viewportSize();
    await page.setViewportSize({ width: 1280, height: 800 });
    const focused = await page.evaluateHandle(() => document.activeElement);
    await page.evaluate((selector) => {
      (document.activeElement as HTMLElement | null)?.blur(); // no focus outline in the picture
      if (selector) {
        document.querySelector(selector)?.scrollIntoView({ block: "start" });
        window.scrollBy(0, -32); // a little of what is above it, for context
      } else window.scrollTo(0, 0);
    }, at ?? null);
    const seen = await namesOnScreen();
    if (seen.length) {
      console.log(`FAIL the walkthrough picture ${file} would show a student's name: ${seen.join(", ")}`);
      failures++;
    }
    await page.screenshot({ path: `${walkthrough}/${file}.png` });
    await focused.evaluate((el) => (el as HTMLElement | null)?.focus({ preventScroll: true })); // as it was, for the checks that follow
    if (size) await page.setViewportSize(size);
  };
  const audit = async (screen: string) => {
    // Taken before the audit, which resizes the window to check reflow.
    if (shots) await page.screenshot({ path: `${shots}/${screen.replace(/[^\w]+/g, "-").replace(/^-|-$/g, "").toLowerCase()}.png`, fullPage: !screen.startsWith("Review (") }); // the review is sized to the window, so it is taken as the window shows it
    if (walkthrough && WALKTHROUGH_SCREENS[screen]) await walkthroughShot(WALKTHROUGH_SCREENS[screen]);
    a11y.push(...(await auditScreen(page, screen)));
  };
  // Home (ADR 0008): the pages, a word on what Feedbacker is, and nothing that isn't built yet. The workspaces
  // folder isn't asked for until it is needed, so progress waits for it.
  const homeFocused =
    (await heading()) === "Home" &&
    JSON.stringify(await page.getByRole("navigation", { name: "Feedbacker" }).getByRole("button").allInnerTexts()) === JSON.stringify(["Home", "Marking", "Moderation"]) &&
    (await shown(page.getByText("Continue to see how far it has got.").first())) &&
    (await page.getByRole("navigation", { name: "About Feedbacker" }).getByRole("link").count()) === 6 &&
    !/calibration/i.test(await page.locator("main").innerText());
  // A workspace whose folder has gone is set apart, and can be removed from the list, deleting nothing.
  const lostShown = (await page.locator("#lost-heading + p + ul").getByRole("heading", { name: "gone" }).count()) === 1;
  await audit("Home (the folder not yet chosen)");
  await press("Remove from the list: gone");
  await page.getByRole("status").filter({ hasText: "Removed gone from the list. Nothing was deleted." }).waitFor({ timeout: 15_000 });
  const lostRemoved = await page.getByRole("heading", { name: "Can't be found" }).waitFor({ state: "detached", timeout: 15_000 }).then(() => true, () => false);
  // New work by name: a name that can't name a folder is refused, with why; a good one asks for the folder (the stand-in
  // "chooses" it), starts the work and opens it.
  await press("New marking");
  await page.getByRole("heading", { name: "Marking", level: 1 }).waitFor({ timeout: 15_000 });
  const nameFocused = await page.evaluate(() => document.activeElement?.id === "new-name");
  await page.locator("#new-name").fill("../elsewhere");
  await press("Start the marking");
  await page.getByText("a name can have only letters, digits, spaces, hyphens, underscores and full stops").waitFor({ timeout: 15_000 });
  const chosenTimes = () => page.evaluate(() => (window as unknown as { __chosen?: number }).__chosen ?? 0);
  const notAskedYet = (await chosenTimes()) === 0; // a name that can't be used asks nothing
  await audit("Marking (a name refused)");
  await page.locator("#new-name").fill("CS101 2026");
  await press("Start the marking");
  await page.getByRole("heading", { name: "Marking overview" }).waitFor({ timeout: 15_000 });
  const startedNew = (await page.locator(".workspace-head").innerText()).startsWith("Marking workspace CS101 2026") && (await chosenTimes()) === 1;
  // Its overview says how far it has got, in the same words as Home.
  const overviewProgress = await shown(page.locator("p.progress").filter({ hasText: "0 of 2 steps done. Next: The assessment: no assessment recorded yet." }));
  await press("Close this workspace");
  await page.getByRole("heading", { name: "Marking", level: 1 }).waitFor({ timeout: 15_000 });
  const closedToList = await shown(page.locator("#list-heading + ul").getByRole("heading", { name: "CS101 2026" }));
  // Home now shows how far each has got, under its kind.
  await press("Home");
  await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });
  await page.getByText("0 of 7 steps done. Next: Moderation request: no moderation request recorded yet.").waitFor({ timeout: 15_000 });
  const listedOk =
    (await page.locator("#marking-heading + ul").getByRole("heading", { name: "mark-check" }).count()) === 1 &&
    (await page.locator("#moderation-heading + ul").getByRole("heading", { name: "app-check" }).count()) === 1 &&
    (await page.getByText("Started 27 September 2026; kept for 90 days after the work is finished.").count()) === 1;
  await audit("Home");
  // A workspace kept somewhere else says what Continue will do (here, the folder has never been shown to this browser), and
  // says so on the button; the move is offered. Choosing its folder opens it, and Home then says nothing more about it.
  const elseNote = await shown(page.getByText("Stored somewhere else, at /Users/moderator/Feedbacker/datavis. Continue asks you to choose that folder, once on this computer."));
  const elseButtons =
    (await page.getByRole("button", { name: "Choose its folder to continue datavis" }).count()) === 1 &&
    (await page.getByRole("button", { name: "Move into the workspaces folder: datavis" }).count()) === 1 &&
    (await page.getByRole("button", { name: /^(Continue|Move) (mark-check|app-check|CS101 2026)/ }).count()) >= 3 &&
    (await page.getByRole("button", { name: /^Move into the workspaces folder: (mark-check|app-check|CS101 2026)/ }).count()) === 0; // those are in the workspaces folder already
  await audit("Home (a workspace kept elsewhere)");
  await press("Choose its folder to continue datavis");
  await page.getByRole("heading", { name: "Moderation overview" }).waitFor({ timeout: 15_000 });
  const elseChosen = (await page.evaluate(() => (window as unknown as { __chosenElsewhere?: number }).__chosenElsewhere ?? 0)) === 1 && (await page.locator(".workspace-head").innerText()).startsWith("Moderation workspace datavis");
  await press("Close this workspace");
  await page.getByRole("heading", { name: "Moderation", level: 1 }).waitFor({ timeout: 15_000 });
  await press("Home");
  await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });
  const elseQuiet =
    (await shown(page.getByText("Stored somewhere else, at /Users/moderator/Feedbacker/datavis."))) &&
    (await page.locator("li.work").filter({ hasText: "/Users/moderator/Feedbacker/datavis" }).getByText("Continue asks you to choose that folder").count()) === 0 && // this card; the other kept elsewhere still asks
    (await page.getByRole("button", { name: "Continue datavis" }).count()) === 1;
  // Moving it in: the proxy renames the folder and it keeps its registration; the browser forgets the stale folder it remembered, and nothing more is asked.
  await press("Move into the workspaces folder: datavis");
  await page.getByRole("status").filter({ hasText: "Moved datavis into the workspaces folder, from /Users/moderator/Feedbacker/datavis. Nothing inside it was changed." }).waitFor({ timeout: 15_000 });
  await page.getByRole("button", { name: "Move into the workspaces folder: datavis" }).waitFor({ state: "detached", timeout: 15_000 }); // the list is read again
  const elseMoved =
    (await page.getByText("Stored somewhere else, at /Users/moderator/Feedbacker/datavis").count()) === 0 &&
    (await page.getByRole("button", { name: /^Move into the workspaces folder: datavis/ }).count()) === 0 &&
    (await page.evaluate(() => JSON.stringify((window as unknown as { __forgotHandle?: string[] }).__forgotHandle ?? []))) === JSON.stringify(["ws-datavis"]);
  // The other kept elsewhere has a folder name already used in the workspaces folder: it is offered a name of its own before anything is sent,
  // and moved in under it, with its folder's name and its recorded name matching.
  const nameField = page.getByLabel("Its name in the workspaces folder");
  const clashShown =
    (await shown(page.getByText("A workspace called app-mark is already in the workspaces folder. Give this one another name there."))) &&
    (await nameField.count()) === 1 &&
    (await nameField.inputValue()) === "app-mark 2";
  await audit("Home (a workspace needing a name of its own)");
  await nameField.fill("archive review");
  await press("Move into the workspaces folder: archive");
  await page.getByRole("status").filter({ hasText: "Moved archive into the workspaces folder as archive review, from /Users/moderator/Archive/app-mark. Its name was updated to match; nothing else inside it was changed." }).waitFor({ timeout: 15_000 });
  await page.getByRole("button", { name: "Move into the workspaces folder: archive" }).waitFor({ state: "detached", timeout: 15_000 });
  const clashMoved = (await page.getByRole("heading", { name: "archive review" }).count()) === 1 && (await page.getByText("Stored somewhere else").count()) === 0 && (await nameField.count()) === 0;
  const elseParts = { elseNote, elseButtons, elseChosen, elseQuiet, elseMoved, clashShown, clashMoved };
  if (!Object.values(elseParts).every(Boolean)) appNotes.push(`elsewhere parts: ${JSON.stringify(elseParts)}`);
  await press("Continue app-check");
  await page.getByRole("heading", { name: "Moderation overview" }).waitFor({ timeout: 15_000 });
  const homeParts = { homeFocused, lostShown, lostRemoved, nameFocused, notAskedYet, startedNew, overviewProgress, closedToList, listedOk };
  if (!Object.values(homeParts).every(Boolean)) appNotes.push(`home parts: ${JSON.stringify(homeParts)}`);
  const chooserFocused = Object.values(homeParts).every(Boolean) && Object.values(elseParts).every(Boolean);
  const emptyOk = (await shown(page.getByText("No moderation request has been recorded yet."))) && (await heading()) === "Moderation overview";
  await audit("Overview (empty)");

  await step("Request");
  // The request document is read for the module's context and the students it lists; ticking students makes the sample.
  await page.locator("#request-document").setInputFiles({ name: "request.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: Buffer.from(requestDocument) });
  await press("Read the document");
  const documentOk = await expectStep("request document", async () => {
    await page.getByText("Read the request document: 4 student row(s) in 1 assessment(s); filled in programme, module, cohort size.").waitFor({ timeout: 15_000 });
    const filled = (await page.locator("#module").inputValue()) === "Fictional Module 101" && (await page.locator("#cohort").inputValue()) === "12" && (await page.locator("#programme").inputValue()) === "BSc Fictional Computing";
    const flagged = (await page.locator("main").innerText()).includes("the table lists 4 students, but the document gives a cohort size of 12");
    const rows = await page.getByRole("table", { name: /^The students listed/ }).locator("tbody tr").allInnerTexts();
    const listed =
      rows.length === 4 &&
      rows[2].includes("No submission") &&
      (await page.getByRole("checkbox", { name: "In the sample: row 3" }).isDisabled()) &&
      (await page.getByRole("checkbox", { name: "In the sample: row 4" }).isDisabled()) && // its ID can't be recorded
      rows[3].includes("so it can't be ticked");
    // A scheme suggests the sample (a tenth of the 3 who submitted, rounded up: one, the highest mark), and says how it was chosen; ticking another by hand says so.
    await press("Suggest a sample");
    const suggestedOk = (await page.locator("#sample-0-ids").inputValue()) === "S0000001" && (await page.locator("#note").inputValue()).startsWith("Target 10% of the 3 who submitted (1), rounded up, chosen as a spread across the bands");
    // Editing the IDs in the sample table directly is an adjustment too, and restoring them takes it back.
    await page.locator("#sample-0-ids").fill("S0000003");
    const editedOk = (await page.locator("#note").inputValue()).endsWith(" Then adjusted by hand.");
    await page.locator("#sample-0-ids").fill("S0000001");
    const restoredOk = !(await page.locator("#note").inputValue()).includes("adjusted by hand");
    await page.getByRole("checkbox", { name: "In the sample: row 1" }).check();
    await page.getByRole("checkbox", { name: "In the sample: row 2" }).check();
    const adjustedOk = (await page.locator("#note").inputValue()).endsWith(" Then adjusted by hand.");
    const sampled = (await page.locator("#sample-0-ids").inputValue()) === "S0000001, S0000003" && (await page.getByText("2 of the 3 who submitted ticked (67%).").count()) === 1;
    await audit("Request (read from the request document)");
    // Reading a document again clears the sample the last one's ticks made, so it can't be recorded under the new one.
    await press("Read the document");
    await page.getByText("0 of the 3 who submitted ticked (0%).").waitFor({ timeout: 15_000 });
    const cleared = (await page.locator("#note").inputValue()) === "" && (await page.locator("#sample-0-ids").inputValue()) === "" && !(await page.getByRole("checkbox", { name: "In the sample: row 1" }).isChecked());
    await page.getByRole("checkbox", { name: "In the sample: row 1" }).check();
    await page.getByRole("checkbox", { name: "In the sample: row 2" }).check();
    // Staff named in the document are never shown.
    const noStaff = !(await page.locator("main").innerText()).includes("Thornfield");
    const parts = { filled, flagged, listed, suggestedOk, editedOk, restoredOk, adjustedOk, sampled, cleared, noStaff };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`request document parts: ${JSON.stringify({ ...parts, rows })}`);
    return Object.values(parts).every(Boolean);
  });
  // The sample a row per band: a second row is added from the keyboard, and focus moves into it.
  await page.locator("#sample-0-band").fill("60-69");
  await page.locator("#sample-0-ids").fill("S0000001");
  await press("Add another band of the sample");
  const rowFocused = await page.evaluate(() => document.activeElement?.id === "sample-1-band");
  await page.locator("#sample-1-ids").fill("S0000003");
  await page.locator("#bands-0-label").fill("60-69");
  await page.locator("#bands-0-count").fill("12");
  await page.locator("#module").fill("Fictional Module 101");
  await press("Record the request");
  const requestOk = await expectStep("request", async () => {
    await page.getByText("Recorded the request: 2 sampled submissions").waitFor({ timeout: 15_000 });
    if (!rowFocused) appNotes.push("request: focus didn't move into the added row");
    // What's recorded: the status line agrees with the navigation, each pseudonym is beside its real ID, and the form is folded away.
    await page.getByRole("heading", { name: "What's recorded" }).waitFor({ timeout: 15_000 });
    const recordedFocused = (await heading()) === "What's recorded";
    // Read at once, not waited for: the status changes together with what is recorded.
    const said = (await page.locator(".step-line").innerText()) === "Done: 2 sampled submissions, Fictional Module 101.";
    const sample = await page.getByRole("table", { name: /^The sample/ }).locator("tbody tr").allInnerTexts();
    const matched = sample[0] === "sub-001\t[STUDENT_A]\tS0000001\t60-69" && sample[1] === "sub-002\t[STUDENT_B]\tS0000003\tNot listed";
    const folded = (await page.locator("details.step-form > summary").innerText()) === "Change the request" && !(await page.locator("#sample-0-band").isVisible());
    // Changing it starts from what is recorded.
    await page.locator("details.step-form > summary").focus();
    await page.keyboard.press("Enter");
    const prefilled = (await page.locator("#sample-0-ids").inputValue()) === "S0000001" && (await page.locator("#module").inputValue()) === "Fictional Module 101";
    await page.locator("details.step-form > summary").focus();
    await page.keyboard.press("Enter"); // folded again
    const parts = { rowFocused, recordedFocused, said, matched, folded, prefilled };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`request parts: ${JSON.stringify({ ...parts, sample })}`);
    return Object.values(parts).every(Boolean);
  });

  await audit("Request");
  await step("Original files");
  // Before anything is imported: every sampled submission is listed as not yet imported, and the form stays open.
  const originalsTable = page.getByRole("table", { name: /^Each sampled submission's original file/ });
  await originalsTable.waitFor({ timeout: 15_000 }); // read when the screen opens
  const beforeRows = await originalsTable.locator("tbody tr").allInnerTexts();
  const listedBefore = beforeRows.length === 2 && beforeRows.every((r) => r.includes("\tNot yet\t")) && (await page.locator("details.step-form").count()) === 0;
  if (!listedBefore) appNotes.push(`originals before import: ${JSON.stringify(beforeRows)}`);
  await page.locator("#originals").setInputFiles({ name: "sample.zip", mimeType: "application/zip", buffer: Buffer.from(sampleZip) });
  // The request's student IDs aren't in the files' names, so nothing is found; the students are matched to the files by name instead.
  await press("Import the originals");
  const notFound = await shown(page.getByText("no file found for [STUDENT_A] (sub-001)"));
  await press("Match the students by name");
  const proposed = await shown(page.getByRole("table", { name: /^The sampled students whose ID is in no file name/ }));
  const proposals = await page.getByRole("table", { name: /^The sampled students whose ID is in no file name/ }).locator("tbody tr").allInnerTexts();
  const byName = proposals.length === 2 && proposals.every((r) => r.includes("Matched by name"));
  await audit("Original files (match the students by name)");
  await press("Confirm these matches");
  await page.getByText("Recorded 2 match(es).").waitFor({ timeout: 15_000 });
  await press("Import the originals");
  const originalsOk = await expectStep("originals", async () => {
    if (!(notFound && proposed && byName)) appNotes.push(`name matching: ${JSON.stringify({ notFound, proposed, byName, proposals })}`);
    await page.getByText("Imported 2 of the sampled originals").waitFor({ timeout: 30_000 });
    const notOpened = (await status()).includes("1 other file(s) in the download were not opened");
    // What's recorded: each sampled original, imported, with its format; the form folded away.
    const rows = await page.getByRole("table", { name: /^Each sampled submission's original file/ }).locator("tbody tr").allInnerTexts();
    const listed = rows.length === 2 && rows.every((r) => r.includes("\tImported\t"));
    const folded = (await page.locator("details.step-form > summary").innerText()) === "Import the originals again";
    if (!(notOpened && listed && folded)) appNotes.push(`originals parts: ${JSON.stringify({ notOpened, listed, folded, rows })}`);
    return listedBefore && notOpened && listed && folded && notFound && proposed && byName;
  });

  await audit("Originals");
  await step("Rubric");
  // An image of a rubric can be typed into a grid beside it, with what departs from the rubric's pattern flagged; this one isn't saved.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  await page.locator("#rubric-image").setInputFiles({ name: "rubric.png", mimeType: "image/png", buffer: png });
  await page.locator("#criterion-0-title").fill("Fictional criterion");
  await page.locator("#criterion-0-weight").fill("40");
  // The pattern is tucked away for typing the grid yourself: it isn't offered until it is opened.
  const patternHidden = (await page.getByRole("button", { name: "Fill criterion 1's level labels from the pattern" }).count()) === 0;
  await page.locator("summary", { hasText: "Typing it yourself? Start a criterion's levels from a pattern" }).click();
  await press("Fill criterion 1's level labels from the pattern");
  const imageFilled = patternHidden && (await page.locator("#levels-0-0-label").inputValue()) === "Excellent (32-40)" && (await page.locator("#levels-0-7-label").inputValue()) === "Not done (0-7.6)";
  const imageFlagged = await shown(page.getByText("The weights add up to 40, not 100."));
  await audit("Rubric (entered from an image)");
  // The AI can be asked to read the image: what would be sent is shown, and sent only when confirmed; what comes back fills the grid as a proposal.
  await page.getByRole("checkbox", { name: "Replace what I have typed" }).check();
  await press("Plan the image reading");
  await page.getByRole("heading", { name: "Check what will be sent" }).waitFor({ timeout: 15_000 });
  const planShown = (await page.getByText("Nothing else: no student's text, marks or names, and nothing from the brief.").count()) === 1 && (await page.getByText(/^Model claude-sonnet-5\. At most \$\d/).count()) === 1;
  await audit("Rubric (what would be sent)");
  await aiDelay(1500);
  await press("Confirm and send the image");
  await page.getByText(/^Asking the AI for the image reading/).waitFor({ timeout: 15_000 });
  const rubricWaiting = await saysWorking(/^Asking the AI for the image reading/);
  // "Don't send it" now only closes the plan: the request is on its way, and the message stays until it ends.
  await press("Don't send it");
  const rubricStays = await saysWorking(/^Asking the AI for the image reading/);
  await page.getByText(/^The AI read the image and proposed 2 criteria/).waitFor({ timeout: 15_000 });
  const rubricWaitingGone = (await page.getByText(/^Asking the AI for the image reading/).count()) === 0;
  await aiDelay(0);
  const aiProposed = (await page.locator("#criterion-0-title").inputValue()) === "Criterion one" && (await page.locator("#criterion-1-weight").inputValue()) === "40" && (await page.locator("#levels-1-1-descriptor").inputValue()) === "Weak work.";
  const labelled = (await page.getByText(/^This grid is the AI's proposal \(read by claude-sonnet-5\)\./).count()) === 1;
  await audit("Rubric (the AI's proposal)");
  // The grid changed (or the image) while the AI is reading: its answer replaces nothing unless asked, and the chooser is locked meanwhile.
  await page.evaluate(() => {
    const w = window as unknown as { __rubricGate?: Promise<void>; __rubricOpen?: () => void };
    w.__rubricGate = new Promise<void>((resolve) => (w.__rubricOpen = resolve));
  });
  await page.getByRole("checkbox", { name: "Replace what I have typed" }).check();
  await press("Plan the image reading");
  await page.getByRole("heading", { name: "Check what will be sent" }).waitFor({ timeout: 15_000 });
  await press("Confirm and send the image");
  const chooserLocked = await page.locator("#rubric-image").isDisabled();
  await page.locator("#image-title").fill("Changed meanwhile");
  await page.evaluate(() => (window as unknown as { __rubricOpen: () => void }).__rubricOpen());
  await page.getByText(/^You changed the grid while the AI was reading/).waitFor({ timeout: 15_000 });
  const heldKept = (await page.locator("#image-title").inputValue()) === "Changed meanwhile"; // nothing was overwritten
  await press("Drop the proposal");
  const heldGone = (await page.getByText(/^You changed the grid while the AI was reading/).count()) === 0 && (await page.locator("#image-title").inputValue()) === "Changed meanwhile";
  await page.evaluate(() => delete (window as unknown as { __rubricGate?: unknown }).__rubricGate);
  await page.locator("#rubric-file").setInputFiles(join(PACK, "rubric-grid.xlsx"));
  await press("Read the rubric");
  const rubricOk = await expectStep("rubric", async () => {
    await page.getByRole("heading", { name: "Check the rubric before saving it" }).waitFor({ timeout: 15_000 });
    const previewFocused = (await heading()) === "Check the rubric before saving it";
    const labelsShown = await shown(page.getByRole("rowheader", { name: "Exceptional (100)" }).first());
    // The grid gives no weights: one is entered per criterion, by its title, and the total is kept up to date.
    const boxes = page.getByRole("group", { name: "Criterion weights" }).getByRole("textbox");
    const n = await boxes.count();
    for (let i = 0; i < n; i++) await boxes.nth(i).fill(String(100 / n));
    const totalled = await shown(page.getByText("Total: 100%"));
    // A mistyped weight is refused beside the Save button; the preview stays open with everything entered, to correct in place.
    await boxes.nth(0).fill("inf");
    const untotalled = await shown(page.getByText("Total: a weight isn't a number yet."));
    await press("Save this rubric");
    await page.getByText("The rubric wasn't saved:").waitFor({ timeout: 15_000 });
    const kept = (await boxes.count()) === n && (await boxes.nth(n - 1).inputValue()) === String(100 / n);
    await boxes.nth(0).fill(String(100 / n));
    await audit("Rubric (preview)");
    await press("Save this rubric");
    await page.getByText("Saved the rubric").waitFor({ timeout: 15_000 });
    const savedFocused = (await heading()) === "What's recorded"; // the preview closed, so focus moved to what was saved
    const savedShown =
      (await page.getByRole("table", { name: /^Each criterion, its weight and its levels/ }).innerText()).includes("25%") &&
      (await page.locator("details.levels > summary").count()) === n &&
      (await page.locator("details.step-form > summary").innerText()) === "Import the rubric again";
    const weighted = await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle("app-ws");
      const rubric = JSON.parse(await (await (await dir.getFileHandle("rubric.json")).getFile()).text());
      return rubric.criteria.every((c: { weight: number | null }) => c.weight !== null);
    });
    if (!(n > 0 && totalled && untotalled && kept && weighted && savedFocused && savedShown && imageFilled && imageFlagged && planShown && aiProposed && rubricWaiting && rubricStays && rubricWaitingGone && labelled && chooserLocked && heldKept && heldGone)) appNotes.push(`rubric parts: ${JSON.stringify({ n, totalled, untotalled, kept, weighted, savedFocused, savedShown, imageFilled, imageFlagged, planShown, aiProposed, rubricWaiting, rubricStays, rubricWaitingGone, labelled, chooserLocked, heldKept, heldGone })}`);
    return previewFocused && labelsShown && savedFocused && savedShown && n > 0 && totalled && untotalled && kept && weighted && imageFilled && imageFlagged && planShown && aiProposed && rubricWaiting && rubricStays && rubricWaitingGone && labelled && chooserLocked && heldKept && heldGone;
  });

  await step("Brief");
  await page.locator("#brief-file").setInputFiles(join(PACK, "brief.docx"));
  await press("Import the brief");
  const briefOk = await expectStep("brief", async () => {
    await page.getByText("Imported the brief").waitFor({ timeout: 15_000 });
    // Imported is done, as for the submissions: anonymising and approving the brief is on Anonymisation, which counts it, and nothing here sends you there.
    const said = (await page.locator(".step-line").innerText()) === "Done: imported."; // at once: no lag
    const way = (await page.getByRole("button", { name: "Go to Anonymisation" }).count()) === 0 && (await page.getByText(/Anonymise and approve it/).count()) === 0;
    if (!(said && way)) appNotes.push(`brief parts: ${JSON.stringify({ said, way, line: await page.locator(".step-line").innerText() })}`);
    // The brief can be cut to the part that applies: two of its sections, with the chosen text beside the whole; then all of it again.
    await page.getByRole("checkbox", { name: /^Overview \(/ }).check();
    await page.getByRole("checkbox", { name: /^Tasks \(/ }).check();
    await press("Use these parts");
    await page.getByText("This assessment now uses only the parts you chose.").waitFor({ timeout: 15_000 });
    const usedText = await page.getByRole("region", { name: "What this assessment uses" }).innerText();
    const wholeText = await page.getByRole("region", { name: "The whole brief" }).innerText();
    const cut = (await page.getByText(/^Using: 2 chosen part\(s\), \d+ of \d+ words\.$/).count()) === 1 && usedText.includes("Overview") && usedText.includes("Tasks") && !usedText.includes("Contact") && wholeText.includes("Contact");
    await audit("Brief (parts chosen)");
    await press("Use all of the brief");
    await page.getByText("This assessment now uses all of the brief.").waitFor({ timeout: 15_000 });
    const whole = (await page.getByText("Using: all of the brief.").count()) === 1 && (await page.getByRole("region", { name: "What this assessment uses" }).innerText()).includes("Contact");
    if (!(cut && whole)) appNotes.push(`brief selection: ${JSON.stringify({ cut, whole })}`);
    return said && way && cut && whole;
  });

  await audit("Brief");

  // Before anything is approved, a plan says there is nothing to read, with no estimate to confirm; closing it moves focus to the heading.
  await step("AI reading");
  const nothingOk = await expectStep("nothing to read", async () => {
    // The brief isn't approved yet: said in the app's terms.
    await press("Plan the reading");
    await page.getByText('the brief has not been anonymised; review and approve it under Anonymisation, or untick "Include the approved brief" to read without it').waitFor({ timeout: 15_000 });
    await page.getByRole("checkbox", { name: "Include the approved brief (recommended)" }).uncheck();
    await press("Plan the reading");
    await page.getByRole("heading", { name: "Nothing to read yet" }).waitFor({ timeout: 15_000 });
    const focusedFirst = (await heading()) === "Nothing to read yet";
    const noConfirm = (await page.getByRole("button", { name: "Confirm and send" }).count()) === 0;
    const why = (await page.getByText("Not included:").count()) === 1;
    await audit("AI reading (nothing to read)");
    await press("Close");
    await page.getByText("Nothing was sent.").waitFor({ timeout: 15_000 });
    const back = (await heading()) === "AI reading";
    if (!(focusedFirst && noConfirm && why && back)) appNotes.push(`nothing to read parts: ${JSON.stringify({ focusedFirst, noConfirm, why, back })}`);
    return focusedFirst && noConfirm && why && back;
  });
  await step("Anonymisation");
  // The walkthrough's name guard sees a name typed in a box, which the page's text leaves out (a textarea here).
  await page.locator("#rule-names").fill("Jordan Pike");
  const guardSeesBoxes = (await namesOnScreen()).includes("Jordan Pike");
  if (!guardSeesBoxes) failures++;
  console.log(`${guardSeesBoxes ? "PASS" : "FAIL"} the walkthrough's name guard sees a student's name typed in a box`);
  // The spacing audit finds controls stacked with no space between them even when others come between them in the page (here, two columns:
  // each button's neighbour in the page is its row's other button, not the one under it), and leaves alone what it promises to: a row,
  // spaced controls, a closed disclosure, and a control in a scrolling pane that is cut off. (Styled through the CSSOM, which the CSP allows.)
  await page.evaluate(() => {
    const make = (parent: Element, text: string, css: Partial<CSSStyleDeclaration> = {}) => {
      const b = document.createElement("button");
      b.textContent = text;
      Object.assign(b.style, { margin: "0", display: "block", height: "30px", width: "150px", boxSizing: "border-box", ...css });
      parent.appendChild(b);
      return b;
    };
    const root = document.createElement("div");
    root.id = "spacing-fixture";
    const grid = document.createElement("div");
    Object.assign(grid.style, { display: "grid", gridTemplateColumns: "200px 200px", gap: "0 20px" });
    for (const t of ["A1", "B1", "A2", "B2"]) make(grid, t); // page order across the rows; A1 and A2 (and B1 and B2) touch, one under the other
    const row = document.createElement("div");
    Object.assign(row.style, { display: "flex", gap: "0", marginTop: "40px" });
    for (const t of ["n-row-1", "n-row-2", "n-row-3"]) make(row, t, { width: "80px" }); // side by side
    const spaced = document.createElement("div");
    Object.assign(spaced.style, { marginTop: "40px" });
    make(spaced, "n-spaced-1");
    make(spaced, "n-spaced-2", { marginTop: "8px" }); // 8 px apart
    const closed = document.createElement("details");
    closed.appendChild(document.createElement("summary")).textContent = "closed";
    make(closed, "n-closed-1");
    make(closed, "n-closed-2"); // touching, but not shown
    const pane = document.createElement("div");
    Object.assign(pane.style, { overflow: "auto", height: "40px", width: "200px", marginTop: "40px" });
    make(pane, "n-pane-1");
    make(pane, "n-pane-2"); // touching, and cut off by the pane
    root.append(grid, row, spaced, closed, pane);
    document.querySelector("main")!.appendChild(root);
  });
  const stacked = await spacingChecks(page);
  await page.evaluate(() => document.getElementById("spacing-fixture")?.remove());
  const spacingAuditOk =
    stacked.some((s) => s.includes('"A1"') && s.includes('"A2"')) && stacked.some((s) => s.includes('"B1"') && s.includes('"B2"')) && !stacked.some((s) => s.includes('"n-'));
  if (!spacingAuditOk) failures++;
  console.log(`${spacingAuditOk ? "PASS" : "FAIL"} the spacing audit finds controls stacked with no space even when others come between them in the page, and ignores a row, spaced controls, a closed disclosure and a cut-off control${spacingAuditOk ? "" : `: ${JSON.stringify(stacked)}`}`);
  await page.locator("#rule-names").fill("Morgan Ellis");
  await press("Add to the rules");
  const anonymisedOk = await expectStep("anonymisation", async () => {
    await page.getByText("Added to the rules").waitFor({ timeout: 15_000 });
    await press("Anonymise now");
    await page.getByText("Anonymised. sub-001:").waitFor({ timeout: 30_000 });
    return true;
  });
  const reviewOk = await expectStep("review", async () => {
    await press("Review sub-001 [STUDENT_A]");
    await page.getByRole("heading", { name: "Review sub-001 [STUDENT_A]" }).waitFor({ timeout: 15_000 });
    const focused = (await heading()) === "Review sub-001 [STUDENT_A]";
    const text = await page.getByRole("region", { name: "The anonymised text of sub-001 [STUDENT_A]" }).innerText();
    // No real value anywhere on the page until the moderator asks for them.
    // (The student's name, QUILL AVERY; the fictional text also has a username, aquill99, which only a rule redacts.)
    const hiddenFirst = text.includes("[STUDENT_A]") && !/avery/i.test(await page.locator("main").innerText());
    await page.getByRole("checkbox", { name: "Show the real values" }).focus();
    await page.keyboard.press("Space");
    await page.getByText("These are real names and details").waitFor({ timeout: 15_000 });
    const shownOnRequest = await page
      .locator("main table")
      .last()
      .getByRole("cell", { name: /avery/i })
      .first()
      .waitFor({ timeout: 15_000 })
      .then(() => true, () => false);
    await audit("Anonymisation (review, real values shown)");
    await press("Approve this text for the AI");
    await page.getByText("Approved sub-001 [STUDENT_A]: exactly this text").waitFor({ timeout: 15_000 });
    const approvedKept = (await heading()) === "Approved"; // focus stays on the button, now done
    await press("Review The brief");
    await page.getByRole("heading", { name: "Review The brief" }).waitFor({ timeout: 15_000 });
    const briefHidden = !(await page.locator("main").innerText()).includes("Morgan Ellis");
    await press("Approve this text for the AI");
    await page.getByText("Approved The brief").waitFor({ timeout: 15_000 });
    if (!(focused && hiddenFirst && shownOnRequest && briefHidden && approvedKept)) appNotes.push(`review parts: ${JSON.stringify({ focused, hiddenFirst, shownOnRequest, briefHidden, approvedKept })}`);
    return focused && hiddenFirst && shownOnRequest && briefHidden && approvedKept;
  });

  await step("Original marking");
  const views = { name: "views.zip", mimeType: "application/zip", buffer: Buffer.from(viewsZip) };
  mkdirSync(join(viewsFolder, "GradeMark"), { recursive: true });
  for (const [name, bytes] of Object.entries({
    "100200301 - QUILL AVERY - report.docx.pdf": readFileSync(join(PACK, "marked-view-replica.pdf")),
    "100200303 - PIKE JORDAN - report.docx.pdf": readFileSync(join(PACK, "marked-view-replica.pdf")),
    "100200399 - OTHER STUDENT - report.docx.pdf": "never opened",
    "manifest.txt": "Failed file count: 0\n",
    ".DS_Store": "noise",
  })) writeFileSync(join(viewsFolder, "GradeMark", name), bytes);
  await page.locator("#views").setInputFiles(views);
  await press("Import the marking");
  const markingOk = await expectStep("marking", async () => {
    await page.getByText("Imported the marking for 2 sampled submission(s)").waitFor({ timeout: 30_000 });
    // The marker's criterion that didn't match the rubric is offered by name; its rubric criterion is chosen, and the marking is imported again.
    const match = page.getByRole("combobox", { name: "The marker's “PROFESSIONALISM”" });
    await match.waitFor({ timeout: 15_000 });
    await audit("Original marking (match the marker's criteria)");
    await match.focus();
    await match.selectOption({ label: "Reflection and professional practice" });
    // The second time, from a folder the download was unzipped into (nested, with its report and a system file beside the marked views).
    await page.locator("#views-folder").setInputFiles(viewsFolder);
    await page.getByRole("checkbox", { name: /^Replace marking already imported/ }).check();
    await press("Import the marking");
    await page.getByText("Imported the marking for 2 sampled submission(s)").waitFor({ timeout: 30_000 });
    const matched = await vanished(match); // matched, so no longer offered
    await press("Check the marker marking of sub-001 [STUDENT_A]");
    await page.getByRole("heading", { name: "The marking of sub-001 (marker)" }).waitFor({ timeout: 15_000 });
    const focused = (await heading()) === "The marking of sub-001 (marker)";
    // The check: a table by criterion title, with what the import noted under "Please check:", and nothing left out.
    const summary = await page.locator('section[aria-labelledby="summary-heading"]').innerText();
    const byTitle = summary.includes("Requirements and design") && !summary.includes("requirements-and-design");
    await audit("Original marking (check)");
    await press("Confirm this marking");
    await page.getByText("Confirmed the original marking of sub-001 (marker)").waitFor({ timeout: 15_000 });
    const confirmedKept = (await heading()) === "Confirmed"; // focus stays on the button, now done
    // Every record loads and nothing is left to match, so the actions are folded away; hand entry is folded too.
    const folded = (await page.locator("details.step-form > summary").first().innerText()) === "Import or enter marking again";
    await page.locator("summary", { hasText: "Import or enter marking again" }).focus();
    await page.keyboard.press("Enter");
    // The request's marks (it listed some) can't replace marking already recorded without saying so.
    await press("Use the request's marks as the original marking");
    // An open check is closed as soon as marking is about to be replaced, so records can't be confirmed unseen.
    const checkClosed = (await page.getByRole("heading", { name: "The marking of sub-001 (marker)" }).count()) === 0;
    const requestMarksRefused = await shown(page.getByText(/^marking already recorded \(sub-001 \(marker\), sub-002 \(marker\)\); use replace/));
    await page.locator("summary", { hasText: "Enter or correct marking by hand" }).focus();
    await page.keyboard.press("Enter");
    // An empty entry is refused, and so is replacing the imported record without saying so.
    await press("Enter the marking");
    await page.getByText("enter an overall mark, a mark for at least one criterion, or a comment; nothing was entered").waitFor({ timeout: 15_000 });
    await page.locator("#entry-overall").fill("50");
    await press("Enter the marking");
    await page.getByText(/^sub-001 already has marking imported from its marked view for the marker;/).waitFor({ timeout: 15_000 });
    await page.locator("#entry-overall").fill("");
    const importedKept = (await page.getByRole("button", { name: "Check the marker marking of sub-001 [STUDENT_A]" }).count()) === 1;
    // A second marker's record, entered by hand, is listed beside the imported one.
    // (sub-002's marking is left unconfirmed, so it can be reviewed blind below.)
    await page.locator("#entry-id").selectOption("sub-001");
    await page.locator("#entry-marker").fill("second marker");
    await page.locator("#entry-overall").fill("58");
    await page.getByRole("textbox", { name: "Implementation", exact: true }).fill("58");
    await press("Enter the marking");
    await page.getByText("Entered the marking of sub-001 (second marker)").waitFor({ timeout: 15_000 });
    const listed = (await page.getByRole("button", { name: "Check the second marker marking of sub-001 [STUDENT_A]" }).count()) === 1;
    if (!confirmedKept) appNotes.push("marking: focus left the confirm button");
    if (!matched) appNotes.push("marking: the matched criterion is still offered");
    const checked = byTitle && summary.includes("Not yet") && summary.includes("between Good (65) and Very good (75)") && summary.includes("Please check:");
    if (!(checked && folded)) appNotes.push(`marking check: ${JSON.stringify({ byTitle, folded, summary: summary.slice(0, 300) })}`);
    return matched && listed && focused && confirmedKept && importedKept && checked && folded && requestMarksRefused && checkClosed;
  });
  // The rubric the imported marked views carry is compared with the saved rubric, and the differences are listed in words.
  const comparedOk = await expectStep("rubric compared", async () => {
    await step("Rubric");
    await page.getByRole("heading", { name: "Compared with the marked views' rubric", level: 3 }).waitFor({ timeout: 15_000 });
    await page.getByText(/It differs from the saved rubric in\s+\d+\s+ways?;\s+nothing was changed/).waitFor({ timeout: 15_000 }); // once the rubric the views carry has been read
    const text = await page.locator("main").innerText();
    const listed = /It differs from the saved rubric in\s+\d+\s+ways?/.test(text) && text.includes("the marked views give a maximum of 100, and the rubric gives none") && text.includes("nothing was changed");
    if (!listed) appNotes.push(`rubric compared: ${text.slice(text.indexOf("Compared with"), text.indexOf("Compared with") + 400).replace(/\n/g, " / ")}`);
    await audit("Rubric (compared with the marked views')");
    return listed;
  });

  await step("AI reading");
  const readingOk = await expectStep("reading", async () => {
    await press("Plan the reading");
    await page.getByRole("heading", { name: "Check what will be sent: the reading" }).waitFor({ timeout: 15_000 });
    const planFocused = (await heading()) === "Check what will be sent: the reading";
    const planned = await page.locator("main table").last().innerText();
    await audit("AI reading (plan)");
    const skippedShown = (await page.getByText("sub-002: sub-002 has not been approved for the AI").count()) > 0;
    await press("Confirm and send");
    await page.getByRole("heading", { name: "What came back" }).waitFor({ timeout: 30_000 });
    const resultFocused = (await heading()) === "What came back";
    const came = await page.locator("main").innerText();
    await audit("AI reading (results)");
    return planFocused && planned.includes("sub-001") && !planned.includes("sub-002") && skippedShown && resultFocused && came.includes("sub-001: read");
  });

  // A rule added after approval: nothing of the text it now covers is sent until it is anonymised and approved again.
  await step("Anonymisation");
  const lateRuleOk = await expectStep("late rule", async () => {
    // Rules exist, so their form is folded away: opened to add one.
    const rulesFolded = !(await page.locator("#rule-names").isVisible());
    if (!rulesFolded) appNotes.push("late rule: the rules form wasn't folded away once rules existed");
    await disclose("Add to the rules");
    await page.locator("#rule-redact-0-text").fill("risky"); // a word in sub-001's text
    await page.locator("#rule-redact-0-kind").selectOption("PROJECT");
    await press("Add to the rules");
    await page.getByText("Added to the rules").waitFor({ timeout: 15_000 });
    await step("AI reading");
    await disclose("More options");

    await page.getByRole("checkbox", { name: "Read again submissions already read" }).check();
    await press("Plan the reading");
    await page.getByText(/sub-001: sub-001: its approved text contains something the anonymisation rules or pseudonym key now redact/).waitFor({ timeout: 15_000 });
    // The reasons never name the value; it is listed, with where it is, in its own table on the educator's screen only.
    const valueHidden = !/risky/i.test((await page.locator(".problems, .notes-box").allInnerTexts()).join(" "));
    const matches = await page.locator("section.identifier-matches mark").allInnerTexts();
    const redactionsListed = matches.length > 0 && matches.every((m) => m.toLowerCase() === "risky") && (await page.getByRole("heading", { name: "What the rules now redact", level: 3 }).count()) === 1 &&
      (await page.getByRole("checkbox", { name: /^Keep / }).count()) === 0; // a value the educator asked to redact is not offered to keep
    // Anonymised and approved again, it is read again (so what follows reviews the current text).
    await step("Anonymisation");
    await press("Anonymise now");
    await page.getByText(/sub-001: \d+ redaction\(s\); needs approval/).waitFor({ timeout: 30_000 });
    await press("Review sub-001 [STUDENT_A]");
    await page.getByRole("heading", { name: "Review sub-001 [STUDENT_A]" }).waitFor({ timeout: 15_000 });
    await press("Approve this text for the AI");
    await page.getByText("Approved sub-001 [STUDENT_A]").waitFor({ timeout: 15_000 });
    await step("AI reading");
    await disclose("More options");

    await page.getByRole("checkbox", { name: "Read again submissions already read" }).check();
    await press("Plan the reading");
    await page.getByRole("heading", { name: "Check what will be sent: the reading" }).waitFor({ timeout: 15_000 });
    const plannedAgain = (await page.locator("main table").last().innerText()).includes("sub-001");
    await press("Confirm and send");
    await page.getByRole("heading", { name: "What came back" }).waitFor({ timeout: 30_000 });
    const parts = { valueHidden, redactionsListed, plannedAgain };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`late rule parts: ${JSON.stringify(parts)}`);
    return Object.values(parts).every(Boolean);
  });

  // A batch: sent, waited for, checked and collected from the keyboard; the waiting section survives leaving the screen.
  const batchOk = await expectStep("batch", async () => {
    await step("AI reading");
    await disclose("More options");

    await page.getByRole("checkbox", { name: "Read again submissions already read" }).check();
    await page.getByRole("checkbox", { name: "Ask the AI again even where nothing has changed" }).check();
    await page.getByRole("checkbox", { name: "Send as one batch, at half the price" }).check();
    await press("Plan the reading");
    await page.getByRole("heading", { name: "Check what will be sent: the reading" }).waitFor({ timeout: 15_000 });
    const priced = (await page.locator("main").innerText()).includes("Sent as one batch");
    await audit("AI reading (batch plan)");
    await aiDelay(1500);
    await press("Confirm and send the batch");
    await page.getByRole("heading", { name: "Waiting for a batch" }).waitFor({ timeout: 15_000 });
    // The plan has gone, but the provider is still being asked how far the batch has got, and the screen says so until it has answered.
    await page.getByText(/^Asking the AI how far the batch has got/).waitFor({ timeout: 15_000 });
    const batchChecking = await saysWorking(/^Asking the AI how far the batch has got/);
    await page.getByText(/Still in progress|It has finished/).waitFor({ timeout: 15_000 });
    const batchCheckedGone = (await page.getByText(/^Asking the AI how far the batch has got/).count()) === 0;
    const waitingFocused = (await heading()) === "Waiting for a batch";
    // Each message carries its own kind: sent is done, even after "Nothing was sent." above (info).
    const sentDone = (await page.locator(".message.done").filter({ hasText: "as one batch" }).count()) === 1;
    await audit("AI reading (batch waiting)");
    await step("Overview");
    await step("AI reading");
    // Opened again with the batch waiting, the check is made on its own, and the screen says so while it is.
    await page.getByText(/^Asking the AI how far the batch has got/).waitFor({ timeout: 15_000 });
    const batchReopened = await saysWorking(/^Asking the AI how far the batch has got/);
    await aiDelay(0);
    await page.getByText(/Still in progress|It has finished/).waitFor({ timeout: 15_000 });
    const kept = (await page.getByRole("heading", { name: "Waiting for a batch" }).count()) === 1;
    let progressInfo = true; // checking only reports progress: info, whatever came before
    if ((await page.getByRole("button", { name: "Check now", exact: true }).count()) > 0) {
      await press("Check now");
      await page.getByRole("button", { name: "Collect the results", exact: true }).waitFor({ timeout: 15_000 });
      progressInfo = (await page.locator(".message.info").count()) === 1 && (await page.locator(".message.done").count()) === 0;
    }
    await press("Collect the results");
    await page.getByRole("heading", { name: "What came back" }).waitFor({ timeout: 30_000 });
    const collected = (await heading()) === "What came back" && (await page.locator("main").innerText()).includes("sub-001: read");
    const gone = await vanished(page.getByRole("heading", { name: "Waiting for a batch" }));
    const parts = { priced, batchChecking, batchCheckedGone, batchReopened, waitingFocused, sentDone, kept, progressInfo, collected, gone };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`batch parts: ${JSON.stringify(parts)}`);
    return Object.values(parts).every(Boolean);
  });

  // Review is locked while sub-002's text isn't approved: the step says so, and its screen lists what is left, with the way there.
  const lockedOk = await expectStep("review locked", async () => {
    const statusShown = (await page.locator("#step-status-review").innerText()) === "Locked";
    await press("Review");
    await page.waitForFunction(() => document.activeElement?.textContent === "Review isn't available yet", null, { timeout: 15_000 });
    const reason = (await page.getByText("Approve the anonymised text of 1 more submission").count()) === 1;
    await audit("Review (locked)");
    await press("Go to Anonymisation");
    await page.waitForFunction(() => document.activeElement?.textContent === "Anonymisation", null, { timeout: 15_000 });
    await press("Review sub-002 [STUDENT_B]");
    await page.getByRole("heading", { name: "Review sub-002 [STUDENT_B]" }).waitFor({ timeout: 15_000 });
    await press("Approve this text for the AI");
    await page.getByText("Approved sub-002 [STUDENT_B]").waitFor({ timeout: 15_000 });
    const unlocked = await page.waitForFunction(() => document.querySelector("#step-status-review")?.textContent !== "Locked", null, { timeout: 15_000 }).then(() => true, () => false);
    const parts = { statusShown, reason, unlocked };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`review locked parts: ${JSON.stringify(parts)}`);
    return Object.values(parts).every(Boolean);
  });

  await step("Review");
  const judgedOk = await expectStep("judgement", async () => {
    await press("Review this submission");
    await page.getByRole("heading", { name: "Reviewing sub-001 [STUDENT_A]" }).waitFor({ timeout: 15_000 });
    // Nothing but the choice is shown until the moderator chooses how to review.
    const choiceFirst = !(await page.locator("main").innerText()).includes("Suggested level:");
    await press("Review openly");
    await page.getByText("Reviewing sub-001 openly.").waitFor({ timeout: 15_000 });
    const focused = (await heading()) === "Reviewing sub-001 [STUDENT_A]";
    const shown = await page.locator("main").innerText();
    // The text, brief, both markers' marking and the AI reading, together; no real name.
    const together =
      shown.includes("[STUDENT_A]") &&
      !/avery/i.test(shown) &&
      (await page.getByText("The assessment brief").count()) === 1 &&
      shown.includes("second marker:") &&
      shown.includes("Suggested level:");
    const first = page.locator("fieldset.judge").first();
    // Two panes: the submission and one criterion; a quote the AI reading found is shown in the text, highlighted, and focus stays put.
    const panes = (await page.locator("div.review > section.pane").count()) === 2 && (await page.locator("div.review fieldset.judge").count()) === 1;
    // On a wide window the review fills it, brought to its top on opening: each pane scrolls on its own, and never the page.
    const layout = await page.evaluate(() => {
      const frame = (document.querySelector(".review-frame") as HTMLElement).getBoundingClientRect();
      const text = document.querySelector(".review-text") as HTMLElement;
      const style = getComputedStyle(text);
      return { top: frame.top, height: frame.height, window: window.innerHeight, overflow: style.overflowY, overscroll: style.overscrollBehaviorY, scrolls: text.scrollHeight > text.clientHeight };
    });
    const fitted = Math.abs(layout.top) < 2 && Math.abs(layout.height - layout.window) < 2 && layout.overflow === "auto" && layout.overscroll === "contain" && layout.scrolls;
    if (!fitted) appNotes.push(`fitted: ${JSON.stringify(layout)}`);
    const show = page.getByRole("button", { name: /^Show in the text for quote 1 of the AI reading of / });
    await show.focus();
    const scrolledBefore = await page.evaluate(() => window.scrollY); // before the highlight, so any page movement it causes is seen
    await page.keyboard.press("Enter");
    const markShown = await page.locator(".review-text mark").waitFor({ timeout: 5_000 }).then(() => true, () => false);
    const pageStill = (await page.evaluate(() => window.scrollY)) === scrolledBefore; // only the text pane moved
    const quoteKept = markShown && (await page.evaluate(() => document.activeElement?.textContent ?? "")).startsWith("Show in the text");
    const highlightSaid = (await page.locator(".review-text [role=status]").innerText()).startsWith("Highlighted in the submission: quote 1");
    await audit("Review (open, a quote highlighted)");
    // Starting from the AI reading chooses its suggested level and puts its draft into the comment, adapted from the keyboard;
    // both are recorded as taken from the AI.
    await page.getByRole("button", { name: /^Start from the AI reading for / }).first().click();
    const levelChosen = (await first.locator("input[type=radio]:checked").count()) === 1 && (await first.getByText("The level is the AI's suggestion").count()) === 1;
    const toComment = await first.locator("textarea").inputValue();
    const startSaid = (await first.locator("xpath=..").getByText("Started from the AI reading: your level is now").count()) === 1; // said beside the button, as the level it chose is further down
    await first.locator("textarea").focus();
    await page.keyboard.press("End");
    await page.keyboard.type(" The design is clear.");
    const adapting = (await first.getByText("Adapted from the AI's draft").count()) === 1;
    // The mark starts at the level's points; the lowest quick pick moves it within the level, from the keyboard.
    const markBox = first.locator("input.mark");
    const startMark = await markBox.inputValue();
    const pick = first.locator(".mark-row button").first();
    const pickedMark = ((await pick.textContent()) ?? "").trim();
    const pickNamed = (await pick.getAttribute("aria-label")) === `${pickedMark} for Requirements and design`;
    await pick.focus();
    await page.keyboard.press("Enter");
    const moved = pickNamed && startMark !== "" && pickedMark !== startMark && (await markBox.inputValue()) === pickedMark && (await pick.getAttribute("aria-pressed")) === "true";
    const button = first.getByRole("button", { name: /^Record the judgement of / });
    const name = (await button.textContent()) ?? "";
    await button.focus();
    await page.keyboard.press("Enter");
    await page.getByText(/^Recorded your judgement of /).waitFor({ timeout: 15_000 });
    const stayed = (await page.evaluate(() => document.activeElement?.id ?? "")).startsWith("start-"); // on to the next criterion, with focus on where it starts
    await page.getByText(/^Recorded your judgement of .*: Exceptional/).waitFor({ timeout: 15_000 }); // said at the top, where the next criterion is seen from
    await page.locator("nav.criteria-nav button").first().click(); // back to the first, to see what it records
    await page.getByRole("heading", { name: /^1\. / }).waitFor({ timeout: 15_000 });
    const status = await first.locator("xpath=..").innerText();
    const recorded = status.includes("Your judgement:");
    const derived = startSaid && toComment === "Consider the brief." && adapting && status.includes("comment adapted from the AI draft") && levelChosen && status.includes("level taken from the AI suggestion");
    // The comparison, on the page after the last criterion: the judged criterion beside both markers and the AI, with differences in words.
    await toComparison();
    const named = (await page.getByRole("heading", { name: "Comparison: sub-001 [STUDENT_A]" }).count()) === 1;
    const pageFocused = (await heading()) === "Comparison: sub-001 [STUDENT_A]" && (await page.locator(".review-frame .comparison").count()) === 0; // below the panes, not in them
    const table = await page.getByRole("region", { name: "Comparison table" }).innerText();
    const compared = named && table.includes("The second marker") && /Agrees with your (level|mark)|Differs: /.test(table) && table.includes("Not yet judged") && moved && table.includes(`, mark ${pickedMark}`);
    if (!moved || !table.includes(`, mark ${pickedMark}`)) appNotes.push(`mark: ${JSON.stringify({ startMark, pickedMark, moved })}`);
    // The verdict, from the keyboard.
    await page.getByRole("radio", { name: /^Generous/ }).focus();
    await page.keyboard.press("Space");
    await page.locator("#verdict-mark").fill("58");
    await page.getByRole("button", { name: "Record the verdict" }).focus();
    await page.keyboard.press("Enter");
    await page.getByText("Recorded your verdict on sub-001: Generous.").waitFor({ timeout: 15_000 });
    const verdictStayed = (await page.evaluate(() => document.activeElement?.textContent?.trim())) === "Change the verdict";
    const verdictShown = (await page.getByText(/^Your verdict: Generous; suggested mark 58/).count()) === 1;
    // Its outcome is said beside the button, in the comparison and verdict, below the review window: not under the review's heading, out of view.
    const verdictNoted = (await page.locator(".comparison [role=status]", { hasText: "Recorded your verdict" }).innerText()).includes("Recorded your verdict on sub-001: Generous.");
    await audit("Review (open, judged, verdict)");
    const parts = { choiceFirst, focused, together, panes, fitted, markShown, pageStill, quoteKept, highlightSaid, stayed, recorded, derived, pageFocused, compared, verdictStayed, verdictShown, verdictNoted };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`judgement parts: ${JSON.stringify(parts)}`);
    return Object.values(parts).every(Boolean);
  });

  // Blind review of sub-002 (its text approved above): choose blind, and nothing of the marking or the reading shows until the reveal.
  const blindOk = await expectStep("blind review", async () => {
    await step("Review");
    await page.locator("#review-id").selectOption("sub-002");
    await press("Review this submission");
    await page.getByRole("heading", { name: "Reviewing sub-002 [STUDENT_B]" }).waitFor({ timeout: 15_000 });
    await press("Review blind");
    await page.getByText("Reviewing sub-002 blind").waitFor({ timeout: 15_000 });
    const blindFocused = (await heading()) === "Reviewing sub-002 [STUDENT_B]";
    const before = await page.locator("div.review").innerText(); // the review itself, not the step navigation
    const hiddenBefore =
      !/Original marking|AI reading|marker's marking overall|Suggested level/.test(before) && (await page.locator("main").innerText()).includes("0 of 4 criteria judged");
    await audit("Review (blind, before the reveal)");
    // The Original marking screen withholds it too.
    await step("Original marking");
    await page.getByText("Hidden until the reveal (reviewed blind)").waitFor({ timeout: 15_000 });
    const checkWithheld = await page.getByRole("button", { name: "Check the marker marking of sub-002 [STUDENT_B]" }).isDisabled();
    await audit("Original marking (blind withheld)");
    await step("Review");
    await page.locator("#review-id").selectOption("sub-002");
    await press("Review this submission");
    await page.getByRole("heading", { name: "Reviewing sub-002 [STUDENT_B]" }).waitFor({ timeout: 15_000 });
    // The reveal is refused until every criterion is judged.
    await press("Reveal the original marking and the AI reading");
    await page.getByText(/still to judge:/).waitFor({ timeout: 15_000 });
    // One criterion at a time: judge it, then Next, which moves focus to the next criterion's heading.
    const sets = page.locator("fieldset.judge");
    let nextFocused = true;
    for (let i = 0; i < 4; i++) {
      await sets.first().getByRole("radio").first().focus();
      await page.keyboard.press("Space");
      await sets.first().getByRole("button", { name: /^Record the judgement of / }).focus();
      await page.keyboard.press("Enter");
      await page.getByText(/^Recorded your judgement of /).waitFor({ timeout: 15_000 });
      await page.getByText(`${i + 1} of 4 criteria judged`).waitFor({ timeout: 15_000 });
      // Recording goes on to the next criterion, with focus on where it starts (its levels, as nothing of the AI's is shown yet).
      if (i < 3) nextFocused &&= await page.waitForFunction((n) => (document.activeElement?.getAttribute("name") ?? "").startsWith("level-") && (document.getElementById("page-heading")?.textContent ?? "").startsWith(`${n}. `), i + 2, { timeout: 5_000 }).then(() => true, () => false);
    }
    const stillHidden = !(await page.locator("main").innerText()).includes("marker's marking overall");
    await press("Reveal the original marking and the AI reading");
    await page.getByText("Revealed the original marking and the AI reading.").waitFor({ timeout: 15_000 });
    const revealFocused = (await heading()) === "Reviewing sub-002 [STUDENT_B]";
    const after = await page.locator("main").innerText();
    const shownAfter = after.includes("The marker's marking overall") && after.includes("marker:");
    // Back to the first criterion, from the list of criteria, to revise it.
    await page.locator("nav.criteria-nav button").first().focus();
    await page.keyboard.press("Enter");
    const first = sets.first();
    await first.getByRole("radio").nth(1).focus();
    await page.keyboard.press("Space");
    await first.getByRole("button", { name: /^Record a revision of / }).focus();
    await page.keyboard.press("Enter");
    await page.getByText(/^Recorded your revision of /).waitFor({ timeout: 15_000 });
    await page.locator("nav.criteria-nav button").first().click(); // recording went on to the next criterion: back to the first
    await page.getByRole("heading", { name: /^1\. / }).waitFor({ timeout: 15_000 });
    const bothKept = (await first.locator("xpath=..").innerText()).includes("revised after the reveal to");
    await toComparison();
    const revisedCompared = (await page.getByRole("region", { name: "Comparison table" }).innerText()).includes("(revised from ");
    await audit("Review (blind, revealed and revised)");
    const parts = { blindFocused, hiddenBefore, checkWithheld, nextFocused, stillHidden, revealFocused, shownAfter, bothKept, revisedCompared };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`blind parts: ${JSON.stringify(parts)}`);
    return Object.values(parts).every(Boolean);
  });

  await step("Overview");
  const sample = page.getByRole("table", { name: /^Each sampled submission/ });
  await sample.waitFor({ timeout: 15_000 });
  const rows = await sample.locator("tbody tr").allInnerTexts();
  const bySubmission = page.getByRole("table", { name: "Agreement by submission" });
  await bySubmission.waitFor({ timeout: 15_000 });
  const agreed = await bySubmission.locator("tbody tr").allInnerTexts();
  const byCriterion = await page.getByRole("table", { name: "Agreement by criterion" }).locator("tbody tr").allInnerTexts();
  // The cohort the request document listed, without its students: who submitted, how many are sampled, and what doesn't agree.
  const overviewText = (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const cohortShown =
    (await page.getByRole("heading", { name: "The cohort the request listed" }).count()) === 1 &&
    overviewText.includes("4 student(s) listed: 3 submitted, 1 with no submission. 2 of the 3 who submitted (67%) are in the sample.") &&
    overviewText.includes("The request gives a cohort size of 12, but its table lists 4 students for this assessment.") &&
    overviewText.includes("The request's band labels couldn't be read, so the rows aren't banded.") &&
    !overviewText.includes("Quill Avery") && // the rows carry no name or ID
    !overviewText.includes("S0000001");
  if (!cohortShown) appNotes.push(`cohort view: ${JSON.stringify(overviewText.slice(overviewText.indexOf("The cohort the request listed"), overviewText.indexOf("The cohort the request listed") + 700))}`);
  await audit("Overview (complete)");
  // The shared layout: "How this step works", no status line of its own, and no list repeating the steps' statuses.
  const shared =
    (await page.locator("summary", { hasText: "How this step works" }).count()) === 1 &&
    (await page.locator(".step-line").count()) === 0 &&
    (await page.locator("main dl.steps").count()) === 0;
  const banner = await page.locator(".workspace-head").innerText(); // the workspace's name and path, beside its menu
  const overviewOk =
    banner.includes("/Users/moderator/Feedbacker/workspaces/app-check") &&
    rows.length === 2 &&
    rows[0].includes("[STUDENT_A]") &&
    rows[0].includes("60-69") &&
    /Done/.test(rows[0]) &&
    shared &&
    /Done\s+Done\s+Done\s+Done\s+Done/.test(rows[0]) && // original, anonymised, approved, marking (confirmed), reading
    rows[1].split("\t")[5] === "Not confirmed" && // sub-002's marking, imported and left for after the reveal
    rows[0].includes("1 of 4 criteria (open)") &&
    rows[1].includes("4 of 4 criteria (blind, revealed)") &&
    rows[0].split("\t")[8] === "Generous" &&
    // Agreement: sub-001 compares its one judged criterion with both markers; sub-002 all four, once revealed.
    /^sub-001 \[STUDENT_A\]\t1\t\d+ agree/.test(agreed[0]) &&
    agreed[0].endsWith("Generous") &&
    /^sub-002 \[STUDENT_B\]\t4\t/.test(agreed[1]) &&
    byCriterion.length === 4 &&
    cohortShown &&
    byCriterion.every((r) => /\t\d+\t/.test(r)) &&
    // A small sample says how many comparisons the figures rest on, and that they are too few to show a pattern.
    /^Based on 2 of 2 submission\(s\) with something to compare: \d+ comparison\(s\) with the original marking and \d+ with the AI suggestion\. The sample is small \(2 submissions\): these counts describe those submissions only, and are too few to show a pattern in the marking\.$/.test((await page.locator("#agreement-basis").innerText()).replace(/\s+/g, " "));
  // Export (locked until ready): it opens only once the record is ready, and until then its screen lists what is left; then the moderation is completed, approved and exported from the keyboard.
  const exportOk = await expectStep("export", async () => {
    await press("Export");
    await page.waitForFunction(() => document.activeElement?.textContent === "Export isn't available yet", null, { timeout: 15_000 });
    const listed = (await page.getByText(/^sub-001 \[STUDENT_A\]: still to judge: /).count()) === 1;
    const notAnError = (await page.getByText("This couldn't be done:").count()) === 0;
    // Each reason goes to the step where it is put right: judging on Review, confirming on Original marking.
    const linked = (await page.getByRole("button", { name: "Go to Review" }).count()) > 0 && (await page.getByRole("button", { name: "Go to Original marking" }).count()) > 0;
    await audit("Export (locked)");
    // Complete the moderation: sub-001's other criteria, sub-002's verdict, and its marking confirmed after the reveal.
    await step("Review");
    await press("Review this submission");
    await page.getByRole("heading", { name: "Reviewing sub-001 [STUDENT_A]" }).waitFor({ timeout: 15_000 });
    const sets = page.locator("fieldset.judge");
    for (let i = 1; i < 4; i++) {
      await page.locator("nav.criteria-nav button").nth(i).focus();
      await page.keyboard.press("Enter");
      await sets.first().getByRole("radio").first().focus();
      await page.keyboard.press("Space");
      await sets.first().getByRole("button", { name: /^Record the judgement of / }).focus();
      await page.keyboard.press("Enter");
      await page.getByText(/^Recorded your judgement of /).waitFor({ timeout: 15_000 });
    }
    // The verdict was given before these marks, so it is flagged; given again, it is current.
    await press("Review this submission");
    await page.waitForFunction(() => document.activeElement?.textContent === "Reviewing sub-001 [STUDENT_A]", null, { timeout: 15_000 }); // opened, focus on its heading
    await page.getByText(/^Your verdict was recorded against earlier marking, an earlier approved text or rubric, or other marks of yours/).waitFor({ timeout: 15_000 });
    await toComparison();
    // The AI can suggest a verdict and a comment: what would be sent is shown (never the submission), a suggestion is not chosen for the moderator, and what is used is recorded as from the AI.
    // A number in a judgement that the anonymisation rules don't cover stops the suggestion, and what was found is listed, on this screen only; changed, it can be asked for.
    const setComment = (comment: string) => page.evaluate((c) => (window as unknown as { __setJudgementComment: (s: string, c: string) => Promise<void> }).__setJudgementComment("sub-001", c), comment);
    await setComment("Ring +1 555 010 0001 about this.");
    await press("Plan the verdict and comment");
    await page.getByRole("heading", { name: "What looks like an identifier", level: 3 }).waitFor({ timeout: 15_000 });
    const verdictMarks = await page.locator("mark").allInnerTexts();
    const verdictFoundOk =
      JSON.stringify(verdictMarks) === JSON.stringify(["+1 555 010 0001"]) &&
      (await page.getByRole("heading", { name: "Check what will be sent: the verdict and comment" }).count()) === 0 &&
      (await page.getByRole("button", { name: "Add the ticked ones to the anonymisation rules" }).count()) === 1;
    if (!verdictFoundOk) appNotes.push(`verdict found: ${JSON.stringify(verdictMarks)} ${(await page.locator("section.identifier-matches table").allInnerTexts()).join(" | ").replace(/\s+/g, " ")}`);
    await audit("Review (verdict suggestion: what looks like an identifier)");
    await setComment("My view, now without a number.");
    await press("Plan the verdict and comment");
    await page.getByRole("heading", { name: "Check what will be sent: the verdict and comment" }).waitFor({ timeout: 15_000 });
    const sentText = await page.getByLabel("The moderation of this submission, as it will be sent").innerText();
    const verdictShown = sentText.startsWith("The original marker") && sentText.includes("The AI reading's rationale:") && (await page.locator("main").innerText()).replace(/\s+/g, " ").includes("Nothing else: not the submission's text");
    if (!verdictShown) appNotes.push(`verdict plan: ${sentText.slice(0, 200).replace(/\n/g, " / ")}`);
    const commentBefore = await page.locator("#verdict-comment").inputValue();
    const checkedBefore = await page.getByRole("radio", { name: /^Generous/ }).isChecked();
    await audit("Review (verdict suggestion: what will be sent)");
    // While the AI answers, the screen says it is working (announced, with how long); it goes when the answer comes.
    await aiDelay(7000);
    await page.getByRole("button", { name: /^Confirm and send/ }).focus();
    await page.keyboard.press("Enter");
    await page.getByText(/^Asking the AI for the verdict and comment/).waitFor({ timeout: 15_000 });
    const verdictWaiting = await saysWorking(/^Asking the AI for the verdict and comment/);
    await audit("Review (verdict suggestion: waiting for the AI)");
    await page.getByRole("heading", { name: "The AI's suggestion" }).waitFor({ timeout: 30_000 });
    const verdictWaitingGone = (await page.getByText(/^Asking the AI for the verdict and comment/).count()) === 0;
    await aiDelay(0);
    const notChosen = (await page.getByRole("radio", { name: /^Generous/ }).isChecked()) === checkedBefore && (await page.locator("#verdict-comment").inputValue()) === commentBefore; // nothing was chosen or filled in for the moderator
    await audit("Review (verdict suggestion)");
    await press("Use the AI's verdict");
    await press("Use the AI's comment");
    const used = (await page.getByRole("radio", { name: /^Generous/ }).isChecked()) && (await page.locator("#verdict-comment").inputValue()).startsWith("Marked too high overall");
    await press("Change the verdict");
    await page.getByText("Recorded your verdict on sub-001: Generous.").waitFor({ timeout: 15_000 });
    const recordedFromAi = await page.evaluate(async () => {
      const d = await (await navigator.storage.getDirectory()).getDirectoryHandle("app-ws");
      const f = await (await (await d.getDirectoryHandle("verdicts")).getFileHandle("sub-001.json")).getFile();
      const v = JSON.parse(await f.text());
      return v.verdict_taken_from_ai === true && v.comment_derived_from_ai === true;
    });
    const suggestionParts = { verdictShown, notChosen, used, recordedFromAi };
    if (!Object.values(suggestionParts).every(Boolean)) appNotes.push(`verdict suggestion parts: ${JSON.stringify(suggestionParts)}`);
    if (!Object.values(suggestionParts).every(Boolean)) throw new Error("the verdict suggestion didn't work as expected");
    await page.locator("#review-id").selectOption("sub-002");
    await press("Review this submission");
    await page.getByRole("heading", { name: "Reviewing sub-002 [STUDENT_B]" }).waitFor({ timeout: 15_000 });
    await toComparison();
    await page.getByRole("radio", { name: /^Agree/ }).focus();
    await page.keyboard.press("Space");
    await press("Record the verdict");
    await page.getByText("Recorded your verdict on sub-002: Agree.").waitFor({ timeout: 15_000 });
    await step("Original marking");
    await press("Check the marker marking of sub-002 [STUDENT_B]");
    await page.getByRole("heading", { name: "The marking of sub-002 (marker)" }).waitFor({ timeout: 15_000 });
    await press("Confirm this marking");
    await page.getByText("Confirmed the original marking of sub-002 (marker)").waitFor({ timeout: 15_000 });

    await step("Export");
    // The status line says it is ready, as the steps do, where a section of its own used to.
    const ready = (await page.locator(".step-line").innerText()) === "Not started: nothing approved yet; everything is ready for you to approve.";
    const previewed = await page.getByRole("heading", { name: "The summary, as it would be approved" }).waitFor({ timeout: 15_000 }).then(() => true, () => false); // read when the screen opens
    // An AI reading holding an address the rules cover keeps the record from being approved: exactly what it is, and where, is listed (on this screen only);
    // kept (it isn't an address to hide), it needs no new reading, and the record is ready again.
    const setReading = (text: string) => page.evaluate((t) => (window as unknown as { __setReadingRationale: (s: string, t: string) => Promise<string> }).__setReadingRationale("sub-001", t), text);
    const readingBefore = await setReading("It compares well; ask helpdesk@example.org about it.");
    await step("Review");
    await step("Export");
    await page.getByRole("heading", { name: "What the rules now redact", level: 2 }).waitFor({ timeout: 15_000 });
    const redactionShown =
      JSON.stringify(await page.locator("mark").allInnerTexts()) === JSON.stringify(["helpdesk@example.org"]) &&
      (await page.getByRole("cell", { name: /^the AI reading's reasoning on / }).count()) === 1 &&
      (await page.getByRole("button", { name: "Approve the moderation record" }).count()) === 1; // still there, and refused until it is put right
    await audit("Export (what the rules now redact)");
    await page.getByRole("checkbox", { name: "Keep helpdesk@example.org" }).check();
    await press("Keep the ticked ones");
    await page.getByText(/^Kept 1 value in the record: added to the values not to redact\./).waitFor({ timeout: 15_000 });
    const redactionKept = (await page.getByRole("heading", { name: "What the rules now redact" }).count()) === 0 && (await page.locator(".step-line").innerText()).includes("everything is ready");
    if (!redactionKept) appNotes.push(`redaction kept: ${(await page.locator(".step-line").innerText()).slice(0, 200)} / ${(await page.locator(".notes-box").allInnerTexts()).join(" | ").replace(/\s+/g, " ").slice(0, 500)}`);
    await setReading(readingBefore);
    // The AI can suggest the overall comment from the verdicts: what would be sent is shown (the sample's verdicts alone), nothing is filled in, and what is used is recorded as from the AI.
    const overallBefore = await page.locator("#overall-comment").inputValue();
    await press("Plan the overall comment");
    await page.getByRole("heading", { name: "Check what will be sent: the overall comment" }).waitFor({ timeout: 15_000 });
    const overallSent = await page.getByLabel("The moderation of the sample, as it will be sent").innerText();
    const overallShown = overallSent.startsWith("The moderation of 2 sampled submissions.") && overallSent.includes("Verdict: generous") && !overallSent.includes("Study Buddy");
    if (!overallShown) appNotes.push(`overall plan: ${overallSent.slice(0, 300).replace(/\n/g, " / ")}`);
    await audit("Export (overall comment suggestion: what will be sent)");
    await aiDelay(1500);
    await page.getByRole("button", { name: /^Confirm and send/ }).focus();
    await page.keyboard.press("Enter");
    await page.getByText(/^Asking the AI for the overall comment/).waitFor({ timeout: 15_000 });
    const overallWaiting = await saysWorking(/^Asking the AI for the overall comment/);
    await page.getByRole("heading", { name: "The AI's suggested overall comment" }).waitFor({ timeout: 15_000 });
    const overallWaitingGone = (await page.getByText(/^Asking the AI for the overall comment/).count()) === 0;
    await aiDelay(0);
    const overallNotFilled = (await page.locator("#overall-comment").inputValue()) === overallBefore;
    await press("Use the AI's comment");
    const overallUsed = (await page.locator("#overall-comment").inputValue()).startsWith("Two submissions were sampled");
    await page.locator("#overall-comment").fill("Marking was broadly consistent with the rubric.");
    // What is approved is what was shown: a verdict's comment changes behind the page's back (a record finishing late), so pressing Approve approves nothing,
    // says why, and shows what there is now (and keeps what was typed); pressed again, it approves what is shown.
    await page.evaluate(() => (window as unknown as { __reviseVerdictComment: (id: string, comment: string) => Promise<void> }).__reviseVerdictComment("sub-001", "Revised behind the page's back."));
    await press("Approve the moderation record");
    await page.getByText(/the moderation has changed since the summary was shown here, so nothing was approved/).waitFor({ timeout: 15_000 });
    await page.getByText("Revised behind the page's back.").first().waitFor({ timeout: 15_000 }); // the refusal is said first, and what there is now is read after it
    const heldBack =
      (await page.getByText(/^Approved the moderation record on /).count()) === 0 &&
      (await page.locator("#overall-comment").inputValue()) === "Marking was broadly consistent with the rubric." && // what was typed is kept
      (await page.getByText("Revised behind the page's back.").count()) >= 1; // and what is shown is what there is now
    if (!heldBack) appNotes.push(`approve held back: ${JSON.stringify({ heldBack })}`);
    await press("Approve the moderation record");
    await page.getByText(/^Approved the moderation record on /).waitFor({ timeout: 15_000 });
    const approvedKept = (await heading()) === "Approve the moderation record"; // focus stays on the button
    const overallRecorded = await page.evaluate(async () => {
      const d = await (await navigator.storage.getDirectory()).getDirectoryHandle("app-ws");
      const f = await (await (await d.getDirectoryHandle("record")).getFileHandle("record.json")).getFile();
      return JSON.parse(await f.text()).overall_comment_derived_from_ai === true;
    });
    if (!(overallShown && overallNotFilled && overallUsed && overallRecorded)) appNotes.push(`overall comment parts: ${JSON.stringify({ overallShown, overallNotFilled, overallUsed, overallRecorded })}`);
    const approvedShown = (await page.locator("details > summary", { hasText: "The approved summary" }).count()) === 1; // folded away under what is recorded
    await audit("Export (approved, with the summary)");
    await press("Export the record and summary");
    await page.getByText("Wrote exports/app-check-record.feedbacker-export.json, exports/app-check-summary.feedbacker-export.md, exports/app-check-summary.feedbacker-export.docx, pseudonymous.").waitFor({ timeout: 15_000 });
    // The re-identified copy is confirmed each time: asking shows what it will contain, with focus on the question; declining makes nothing.
    await press("Make a re-identified copy");
    await page.waitForFunction(() => document.activeElement?.textContent === "Make a re-identified copy?", null, { timeout: 15_000 });
    const explained =
      (await page.getByText('beside the pseudonymous ones, with "-reidentified" in their names: the summary').count()) === 1 &&
      (await page.getByText("Turnitin ID in place of their pseudonym. They contain personal data").count()) === 1;
    await audit("Export (confirm the re-identified copy)");
    await press("Make the copy");
    await page.getByText(/^Wrote the re-identified copy: exports\/app-check-summary-reidentified\.feedbacker-export\.md, /).waitFor({ timeout: 15_000 });
    const backOnButton = (await heading()) === "Make a re-identified copy";
    await press("Make a re-identified copy");
    await page.waitForFunction(() => document.activeElement?.textContent === "Make a re-identified copy?", null, { timeout: 15_000 });
    await press("Don't make it");
    await page.getByText("No re-identified copy was made.").waitFor({ timeout: 15_000 });
    const askedAgain = explained && backOnButton && (await vanished(page.getByRole("heading", { name: "Make a re-identified copy?" }))) && (await heading()) === "Make a re-identified copy";
    const parts = { heldBack, listed, notAnError, linked, verdictFoundOk, verdictWaiting, verdictWaitingGone, redactionShown, redactionKept, ready, previewed, approvedKept, approvedShown, askedAgain, overallShown, overallNotFilled, overallUsed, overallRecorded, overallWaiting, overallWaitingGone };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`export parts: ${JSON.stringify(parts)}`);
    return Object.values(parts).every(Boolean);
  });

  // Deleting the workspace: only with its name typed; then the folder is gone, the proxy has forgotten it, and the chooser says so.
  const deleteOk = await expectStep("delete", async () => {
    await press("Delete this workspace…"); // beside Close this workspace, in sight
    await page.waitForFunction(() => document.activeElement?.textContent === "Delete this workspace", null, { timeout: 15_000 });
    // The exports are listed with their full paths, the re-identified copies marked, before anything can be deleted.
    await page.locator(".export-list li").first().waitFor({ timeout: 15_000 });
    const listed = await page.locator(".export-list li").allInnerTexts();
    const exportsListed =
      listed.length === 5 && // the record and summary (3), and the re-identified copy (2)
      listed.every((l) => l.startsWith("/Users/moderator/Feedbacker/workspaces/app-check/exports/")) &&
      listed.filter((l) => l.endsWith("(a re-identified copy: it contains personal data)")).length === 2;
    await page.locator("#confirm-name").fill("app-chec");
    await press("Delete this workspace permanently");
    await page.getByText("type the workspace's name, app-check, exactly, to confirm deleting it").waitFor({ timeout: 15_000 });
    // The right name alone isn't enough while there are exports: they must be ticked as kept.
    await page.locator("#confirm-name").fill("app-check");
    await press("Delete this workspace permanently");
    await page.getByText('tick "I have kept the exports I need" first: they are deleted with the workspace').waitFor({ timeout: 15_000 });
    const keptAfterTypo = await page.evaluate(async () => {
      for await (const name of (await navigator.storage.getDirectory()).keys()) if (name === "app-ws") return true;
      return false;
    });
    await audit("Delete this workspace (with the exports listed)");
    await page.getByRole("checkbox", { name: "I have kept the exports I need" }).check();
    await press("Delete this workspace permanently");
    await page.getByRole("heading", { name: "Home" }).waitFor({ timeout: 15_000 });
    const chooserFocused = (await heading()) === "Home";
    // Told in the status region, so it is announced as well as shown.
    await page.getByRole("status").filter({ hasText: /^Deleted the workspace app-check: its folder, \/Users\/moderator\/Feedbacker\/workspaces\/app-check, and everything in it/ }).waitFor({ timeout: 15_000 });
    const told = true;
    const gone = await page.evaluate(async () => {
      for await (const name of (await navigator.storage.getDirectory()).keys()) if (name === "app-ws") return false;
      return true;
    });
    const forgotten = (await page.evaluate(() => (window as unknown as { __forgotten?: string[] }).__forgotten))?.at(-1) === "ws-app";
    await page.getByRole("heading", { name: "mark-check" }).waitFor({ timeout: 15_000 }); // the list has been read again
    const unlisted = (await page.getByRole("heading", { name: "app-check" }).count()) === 0;
    await audit("Home (after deleting)");
    const parts = { exportsListed, keptAfterTypo, chooserFocused, told, gone, forgotten, unlisted };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`delete parts: ${JSON.stringify(parts)}`);
    return Object.values(parts).every(Boolean);
  });

  // An online quiz is moderated in a workspace of its own, started here: with no request recorded yet, every step shows.
  await press("New moderation");
  await page.getByRole("heading", { name: "Moderation", level: 1 }).waitFor({ timeout: 15_000 });
  await page.locator("#new-name").fill("quiz-check");
  await press("Start the moderation");
  await page.getByRole("heading", { name: "Moderation overview" }).waitFor({ timeout: 15_000 });
  // An online quiz: the attempt reviews of an invented Moodle quiz, one PDF for each student.
  // Done before the request is recorded, while every step shows: the request later says this is written work, which puts the quiz away.
  await step("Request");
  await page.locator("#kind").selectOption("quiz");
  await press("Record the request");
  await page.getByText("Recorded the request for an online quiz").waitFor({ timeout: 15_000 });
  await step("Quiz");
  const QUIZ_DIR = fileURLToPath(new URL("../../fixtures/synthetic/quiz-moodle-01/", import.meta.url));
  await page.locator("#quiz-files").setInputFiles(readdirSync(QUIZ_DIR).filter((f) => f.endsWith(".pdf")).map((f) => join(QUIZ_DIR, f)));
  await press("Import the quiz");
  const quizOk = await expectStep("quiz", async () => {
    await page.getByText("Imported 12 attempts at a quiz of 8 questions.").waitFor({ timeout: 30_000 });
    const table = await page.getByRole("region", { name: "The quiz's questions" }).innerText();
    const shown = table.includes("Name the pigment") && table.includes("Group 1 - Tuesday") && table.includes("Everyone");
    const warned = (await page.getByText(/sub-\d+: the questions add up to 25 out of 30/).count()) === 1;
    const kept = !(await page.locator("main").innerText()).includes("Fernley"); // the student's name on the cover is never kept or shown
    if (!(shown && warned && kept)) appNotes.push(`quiz parts: ${JSON.stringify({ shown, warned, kept })}`);
    await audit("Quiz");
    return shown && warned && kept;
  });

  // The checks on the quiz's marking: how marks fell, each finding decided from the keyboard, a mark recommended on an accepted one, comments, and the report.
  await step("Quiz checks");
  const quizChecksOk = await expectStep("quiz checks", async () => {
    const variance = await page.getByRole("region", { name: "Marks on each question" }).innerText();
    const tableShown = variance.includes("Name the pigment") && variance.includes("Partial marks");
    const accept = page.getByRole("button", { name: /^Accept this finding, on Q2: / }).first();
    // One finding shows at a time: move on until the one on Q2 is there.
    const paged = (await page.getByText(/^Finding 1 of \d+$/).count()) === 1;
    for (let n = 0; n < 12 && (await accept.count()) === 0; n++) await press("Next finding");
    await accept.focus();
    await page.keyboard.press("Enter");
    const accepted = await shown(page.getByText(/Accepted the finding on Q2/).first());
    const pressed = (await accept.getAttribute("aria-pressed")) === "true";
    // The submissions are named as the import numbered them: the first box says which one the finding starts with.
    const first = (await page.locator('main input[aria-label^="Proposed mark for "]').first().getAttribute("aria-label", { timeout: 5_000 }))!.replace("Proposed mark for ", "");
    await page.getByLabel(`Proposed mark for ${first}`).fill("5");
    await page.getByLabel(`Reason for ${first}`).fill("The same answer as one that had full marks.");
    await press(`Recommend this mark for ${first}`);
    const recommended = await shown(page.getByText(new RegExp(`Recommended a mark of 5 for ${first} on Q2`)));
    await page.getByLabel(/For example, how much it asks/).fill("Mostly recall.");
    await press("Save my comments");
    const commented = await shown(page.getByText("Saved your comments on the design of the quiz."));
    if (!(tableShown && paged && accepted && pressed && recommended && commented)) appNotes.push(`quiz checks parts: ${JSON.stringify({ tableShown, paged, accepted, pressed, recommended, commented })}`);
    await audit("Quiz checks");
    return tableShown && paged && accepted && pressed && recommended && commented;
  });

  // Nothing about the quiz's answers goes to the AI until their anonymised text is approved, on the Anonymisation step.
  await step("Anonymisation");
  const quizTextOk = await expectStep("quiz text approval", async () => {
    await press("Approve the quiz's anonymised text");
    const approved = await shown(page.getByText(/Approved the quiz's anonymised text/));
    if (!approved) appNotes.push("quiz text approval: not approved");
    await audit("Anonymisation (quiz text)");
    return approved;
  });

  // Asking the AI about the quiz: what would be sent read and confirmed, and equal credit decided.
  await step("Quiz and the AI");
  const quizAiOk = await expectStep("quiz and the AI", async () => {
    // This assessment has a rubric, so it can't be said that none was supplied, and no scheme is suggested (the unit tests cover those).
    // No rubric has been imported yet, so it can be said that none was supplied (and that is taken back below); until it is, no scheme is suggested.
    const schemesBlocked = await shown(page.getByText(/Say that no rubric was supplied, above, before asking the AI to suggest a s/));
    const noRubric = page.getByRole("checkbox", { name: "No rubric was supplied" });
    await noRubric.focus();
    await page.keyboard.press("Space");
    const said = await shown(page.getByText("Said so").first());
    await press("Plan equal credit");
    await page.getByRole("heading", { name: "Check what will be sent: equal credit" }).waitFor({ timeout: 15_000 });
    await disclose("Show exactly what is sent for question 1");
    const sentShown = (await page.locator("pre").first().innerText()).includes("KEY:");
    await press("Confirm and send");
    const kept = await shown(page.getByRole("heading", { name: "What came back" }).first());
    await page.getByRole("button", { name: /^Accept this suggestion, on / }).first().focus();
    await page.keyboard.press("Enter");
    const accepted = await shown(page.getByText(/Accepted the suggestion of equal credit on /));
    if (!(schemesBlocked && said && sentShown && kept && accepted)) appNotes.push(`quiz and the AI parts: ${JSON.stringify({ schemesBlocked, said, sentShown, kept, accepted })}`);
    await audit("Quiz and the AI");
    await noRubric.focus();
    await page.keyboard.press("Space"); // taken back: the rubric is imported later
    return schemesBlocked && said && sentShown && kept && accepted;
  });

  // Marking the quiz: an answer marked for everyone who gave it, the AI's proposals planned and confirmed, one accepted; then feedback drafted and approved; the checks over my own marks.
  await step("Quiz marking");
  const quizMarkingOk = await expectStep("quiz marking", async () => {
    await page.getByLabel("Your mark for answer 1").fill("3");
    const markButton = page.getByRole("button", { name: "Save mark for answer 1" });
    await markButton.focus();
    await page.keyboard.press("Enter");
    const marked = await shown(page.getByText(/^Marked \d+ students? 3 out of /));
    await press("Plan mark proposals");
    await page.getByRole("heading", { name: "Check what will be sent: mark proposals" }).waitFor({ timeout: 15_000 });
    await press("Confirm and send");
    const proposed = await shown(page.getByRole("heading", { name: "What came back" }).first());
    await press("Accept all the AI's proposed marks");
    const accepted = await shown(page.getByText(/the AI proposed|already marked by you/).first());
    if (!(marked && proposed && accepted)) appNotes.push(`quiz marking parts: ${JSON.stringify({ marked, proposed, accepted })}`);
    await audit("Quiz marking");
    return marked && proposed && accepted;
  });
  await step("Quiz feedback");
  const quizFeedbackOk = await expectStep("quiz feedback", async () => {
    await press("Plan feedback drafts");
    await page.getByRole("heading", { name: "Check what will be sent: feedback drafts" }).waitFor({ timeout: 15_000 });
    await press("Confirm and send");
    const drafted = await shown(page.getByRole("heading", { name: "What came back" }).first());
    const approveAll = page.getByRole("button", { name: /^Approve every draft on every question/ });
    await approveAll.focus();
    await page.keyboard.press("Enter");
    const approved = await shown(page.getByText(/^Approved \d+ drafts? on every question/));
    if (!(drafted && approved)) appNotes.push(`quiz feedback parts: ${JSON.stringify({ drafted, approved })}`);
    await audit("Quiz feedback");
    return drafted && approved;
  });
  await step("Quiz checks");
  const ownChecksOk = await expectStep("quiz checks over my marks", async () => {
    await page.getByRole("radio", { name: "My own marks" }).check();
    const said = await shown(page.getByText(/These are the same checks, over the marks you gave on Quiz marking/));
    await page.getByRole("radio", { name: "The original marker's marks" }).check();
    return said;
  });

  // The report: read on the screen, with the judgement that heads it.
  await step("Quiz report");
  const quizReportOk = await expectStep("quiz report", async () => {
    const read = await shown(page.getByRole("heading", { name: "Totals and grade bands" }));
    await audit("Quiz report");
    return read;
  });

  // The export, last: the report, the marks and the sheets written together, and the step done once they are.
  await step("Quiz export");
  const quizExportOk = await expectStep("quiz export", async () => {
    await press("Export the report, the marks and the sheets");
    const exported = await shown(page.getByText(/^Wrote the report, the marks tables, the student sheets into this workspace's exports folder: /).or(page.getByText(/^Wrote the report, the student sheets into this workspace's exports folder: /)));
    const done = await shown(page.getByText(/Done: the report and the student sheets written, and up to date|Done: the report and the marks tables and the student sheets written, and up to date/));
    if (!(exported && done)) appNotes.push(`quiz export parts: ${JSON.stringify({ exported, done })}`);
    await audit("Quiz export");
    return exported && done;
  });

  await press("Close this workspace");
  await page.getByRole("heading", { name: "Moderation", level: 1 }).waitFor({ timeout: 15_000 });
  await press("Home");
  await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });

  // A marking workspace: its type shown, its own steps, and its assessment recorded.
  const markingWorkspaceOk = await expectStep("marking workspace", async () => {
    await press("Continue mark-check");
    await page.getByRole("heading", { name: "Marking overview" }).waitFor({ timeout: 15_000 });
    const typed = (await page.locator(".workspace-head").innerText()).startsWith("Marking workspace mark-check");
    const steps = await page.getByRole("navigation", { name: "Marking steps" }).getByRole("button").allInnerTexts();
    const ownSteps = JSON.stringify(steps) === JSON.stringify(["Overview", "Details", "Rubric", "Brief"]); // before the kind is said, only the steps every kind shares
    await audit("Marking overview");
    await press("Details");
    await page.getByRole("heading", { name: "The assessment" }).waitFor({ timeout: 15_000 });
    const notYet = (await page.locator(".step-line").innerText()) === "Not started: no assessment recorded yet.";
    await page.locator("#assessment-title").fill("Coursework 1: a web application");
    await page.locator("#assessment-module").fill("Fictional Module 101");
    await press("Record the assessment");
    await page.getByRole("heading", { name: "What's recorded" }).waitFor({ timeout: 15_000 });
    const recorded =
      (await page.locator(".step-line").innerText()) === "Done: Coursework 1: a web application." &&
      (await heading()) === "What's recorded" &&
      (await page.locator("details.step-form > summary").innerText()) === "Change the assessment";
    await audit("The assessment (recorded)");

    // The cohort: every submission in the download, and the file whose name carries no ID listed, not guessed at.
    await press("Submissions");
    await page.getByRole("heading", { name: "The cohort's submissions" }).waitFor({ timeout: 15_000 });
    const noCohort = (await page.locator(".step-line").innerText()) === "Not started: no submissions imported yet.";
    await page.locator("#cohort-files").setInputFiles({ name: "cohort_1.zip", mimeType: "application/zip", buffer: Buffer.from(cohortZip) });
    await press("Import the submissions");
    await page.getByText("Imported 2 submissions").waitFor({ timeout: 30_000 });
    const cohortRows = await page.getByRole("table", { name: /^Each submission in the cohort/ }).locator("tbody tr").allInnerTexts();
    const cohort =
      (await page.locator(".step-line").innerText()) === "Done: 2 submissions imported." &&
      (await status()).includes("1 download report was not opened") &&
      (await shown(page.getByText("These files weren't imported (the others were):"))) &&
      !/reading list|MARSH|Riley/i.test(await page.locator("main").innerText()) && // no real name on the page; the real ID is in the table
      cohortRows.length === 2 &&
      cohortRows[0].startsWith("sub-001 [STUDENT_A]\t100200401\tImported") &&
      (await page.locator("details.step-form > summary").innerText()) === "Import more submissions";
    await audit("The cohort's submissions");

    // Anonymisation works from the cohort.
    await press("Anonymisation");
    await page.getByRole("heading", { name: "Anonymisation", level: 1 }).waitFor({ timeout: 15_000 });
    const toAnonymise = (await page.locator(".step-line").innerText()) === "Not started: 0 of 2 texts approved.";
    await press("Anonymise now");
    await page.getByText("Anonymised. sub-001:").waitFor({ timeout: 30_000 });
    const anonymised = (await page.getByRole("button", { name: "Review sub-002 [STUDENT_B]" }).count()) === 1;
    await audit("Anonymisation (marking)");
    await press("Review sub-001 [STUDENT_A]");
    await press("Approve this text for the AI");
    await page.getByText("Approved sub-001 [STUDENT_A]").waitFor({ timeout: 15_000 });
    // sub-002's report has charts: each is shown where it was in the text, under the policy's blob: images, and can be kept back.
    await press("Review sub-002 [STUDENT_B]");
    await page.getByRole("img", { name: "Figure [FIGURE_1], page 1, from the submission" }).waitFor({ timeout: 15_000 });
    const figuresShown =
      (await page.locator(".review-figure img").evaluateAll((imgs) => imgs.map((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0))).join() === "true,true,true" &&
      (await page.getByText("Redaction can't see inside an image.").count()) === 1;
    await audit("Anonymisation (figures)");
    await page.getByRole("checkbox", { name: "Don't send [FIGURE_2]" }).check();
    await page.getByText("[FIGURE_2] won't be sent.").waitFor({ timeout: 15_000 });
    await page.getByRole("textbox", { name: "Why not (optional)" }).fill("It shows a colleague's name");
    await page.getByRole("button", { name: "Save the reason for [FIGURE_2]" }).click();
    await page.getByText("Saved why [FIGURE_2] isn't sent.").waitFor({ timeout: 15_000 });
    const figureKept = (await page.locator(".review-figure.excluded figcaption").innerText()) === "[FIGURE_2], page 1 (not sent)";
    await audit("Anonymisation (a figure not sent)");
    await press("Approve this text and its figures for the AI");
    await page.getByText("Approved sub-002 [STUDENT_B]: exactly this text, and its 2 included figure(s), may be sent to the AI.").waitFor({ timeout: 15_000 });

    // Marking is locked until the rubric is saved; then the AI proposes levels (from the stand-in proxy).
    const marking = () => page.getByRole("navigation", { name: "Marking steps" });
    await marking().getByRole("button", { name: "Marking", exact: true }).click();
    const lockedFirst = (await page.getByText("Save the source rubric").count()) === 1;
    await marking().getByRole("button", { name: "Rubric", exact: true }).click();
    await page.locator("#rubric-file").setInputFiles(join(PACK, "rubric.csv"));
    await press("Read the rubric");
    await page.locator(".step-line").getByText("Done").waitFor({ timeout: 15_000 });
    const levelsDescribed = (await page.getByRole("table", { name: /^Each criterion, its weight and its levels/ }).innerText()).includes("9 levels, from FAIL (20) to 1ST (85)");
    await marking().getByRole("button", { name: "AI proposals", exact: true }).click();
    await page.getByRole("heading", { name: "AI proposals", level: 1 }).waitFor({ timeout: 15_000 });
    await page.getByRole("checkbox", { name: /brief/i }).uncheck().catch(() => {}); // there is no brief here
    await press("Plan the reading");
    await page.getByRole("heading", { name: "Check what will be sent: the reading" }).waitFor({ timeout: 15_000 });
    // sub-002's approved figures go with it (the one kept back doesn't); sub-001 has none.
    const planRows = await page.getByRole("table", { name: /^What would be sent/ }).locator("tbody tr").allInnerTexts();
    const figuresPlanned = planRows.some((r) => r.startsWith("sub-001 [STUDENT_A]\tNone\t")) && planRows.some((r) => r.startsWith("sub-002 [STUDENT_B]\t2 sent, 1 not sent\t"));
    await audit("AI proposals (with figures)");
    // With more figures than the AI can be sent (the limit lowered to 1), the submission is left out with how many fit, and the educator chooses: those that fit, or none.
    const setLimit = (n: number) => page.evaluate((limit) => (window as unknown as { __setFigureLimit: (n: number) => void }).__setFigureLimit(limit), n);
    await setLimit(1);
    await press("Don't send");
    await press("Plan the reading");
    await page.getByRole("heading", { name: "Figures beyond what the AI can be sent", level: 3 }).waitFor({ timeout: 15_000 });
    const limitSaid = (await page.locator("main").innerText()).replace(/\s+/g, " ").includes("sub-002: it has 2 figures to send, and 1 can't be sent with the rest (the AI can be sent at most 1 images at once): 1 fit; choose how to read it");
    await disclose("The 1 figure of sub-002 that can't be sent with the rest");
    const leftListed = (await page.getByText("[FIGURE_3]: more than the 1 figures the AI can be sent at once").count()) === 1;
    await audit("AI proposals (figures beyond what the AI can be sent)");
    await press("Read sub-002 with the 1 figure that fits");
    await page.getByRole("heading", { name: "Check what will be sent: the reading" }).waitFor({ timeout: 15_000 });
    const fitRows = await page.getByRole("table", { name: /^What would be sent/ }).locator("tbody tr").allInnerTexts();
    const limitChosen = fitRows.some((r) => r.startsWith("sub-002 [STUDENT_B]\t1 sent, 2 not sent\t")) && (await page.getByText("sub-002: 1 figure left out so the rest fit; 1 figure is sent, in the text's order").count()) === 1;
    await audit("AI proposals (the figures that fit)");
    await aiDelay(1500);
    await press("Confirm and send");
    await page.getByText(/^Asking the AI for the reading/).first().waitFor({ timeout: 15_000 });
    const proposalsWaiting = await saysWorking(/^Asking the AI for the reading/);
    await page.getByRole("heading", { name: "What came back" }).waitFor({ timeout: 30_000 });
    const proposalsWaitingGone = (await page.getByText(/^Asking the AI for the reading/).count()) === 0;
    await aiDelay(0);
    const proposed = (await page.locator("main").innerText()).includes("Open a submission on Marking to see its proposals.");
    await audit("AI proposals (results)");
    await setLimit(100); // as it was

    // Open marking: the proposals and the provisional mark are shown; the proposed level is taken in one action.
    await marking().getByRole("button", { name: "Marking", exact: true }).click();
    await page.getByRole("heading", { name: "Marking", level: 1 }).waitFor({ timeout: 15_000 });
    await press("Mark this submission");
    await page.getByRole("heading", { name: "Marking sub-001 [STUDENT_A]" }).waitFor({ timeout: 15_000 });
    await press("Show the proposals");
    await page.getByText("Proposals shown;").waitFor({ timeout: 15_000 });
    const provisionalShown = (await page.locator("p.provisional").first().innerText()).startsWith("No provisional mark: the AI proposed no level");
    await page.getByRole("button", { name: /^Take the proposed level/ }).first().focus();
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: /^Start from the AI's draft note/ }).first().focus();
    await page.keyboard.press("Enter");
    const drafted = (await page.locator("fieldset.judge textarea").first().inputValue()) === "Consider the brief." && (await page.getByText("Your note now starts from the AI's draft").count()) === 1; // said beside the button, as the note is further down
    await audit("Marking (open)");
    const criteria = await page.getByRole("navigation", { name: "Criteria of sub-001" }).getByRole("button").count(); // and "Overall mark"
    for (let i = 0; i < criteria - 1; i++) {
      // The first criterion has a proposal, taken above and its note started: it is taken again and recorded in one action, which records the same.
      if (i === 0) await page.getByRole("button", { name: /^Take the proposed level and record/ }).focus();
      else {
        await page.locator("fieldset.judge input[type=radio]").nth(2).check();
        await page.getByRole("button", { name: /^Record and go to the (next criterion|overall mark)/ }).focus();
      }
      await page.keyboard.press("Enter");
      await page.getByText(/^Recorded /).first().waitFor({ timeout: 15_000 });
    }
    const atOverall = (await heading()).startsWith("Overall mark: sub-001");
    const prefilled = (await page.locator("#overall-mark").inputValue()) !== "";
    await page.locator("#overall-comment").fill("A clear piece of work.");
    await press("Record the overall mark");
    await page.getByText("Recorded your overall mark for sub-001").waitFor({ timeout: 15_000 });
    // Each criterion and the overall mark say what was recorded, under their buttons.
    const statuses = (await page.locator("#cstate-overall").innerText()).startsWith("Recorded: ") && (await page.locator("nav.criteria-nav li > span").first().innerText()).startsWith("Marked: ");
    await page.getByRole("navigation", { name: "Criteria of sub-001" }).getByRole("button").first().click(); // the criterion whose proposal was taken
    await page.getByText("(the AI's proposed level); note adapted from the AI's draft").waitFor({ timeout: 15_000 });
    const takenFromAi = true;
    await audit("Marking (overall)");

    // Blind marking of the next submission, in one action: nothing of the AI's shows until every level is recorded.
    await press("Next submission: sub-002 [STUDENT_B]");
    await page.getByRole("heading", { name: "Marking sub-002 [STUDENT_B]" }).waitFor({ timeout: 15_000 });
    await press("Mark blind");
    await page.getByText("Marking blind, proposals not yet revealed").waitFor({ timeout: 15_000 });
    const hidden = (await page.getByRole("heading", { name: /^AI proposal/ }).count()) === 0 && (await page.locator("p.provisional").count()) === 0 && (await page.getByText(/It did not see/).count()) === 0; // nor which figures it did not see
    for (let i = 0; i < criteria - 1; i++) {
      await page.locator("fieldset.judge input[type=radio]").nth(3).check();
      await page.getByRole("button", { name: /^Record and go to the (next criterion|overall mark)/ }).focus();
      await page.keyboard.press("Enter");
      await page.getByText(/^Recorded /).first().waitFor({ timeout: 15_000 });
    }
    await press("Reveal the AI's proposals");
    await page.getByText("Revealed the AI's proposals").waitFor({ timeout: 15_000 });
    const revealed = (await page.locator("p.provisional").count()) > 0;
    // Revealed, each proposal says which figures the AI was not sent (the one left out, and the one that didn't fit), so a proposed level is not taken as if it had seen them.
    const unseenSaid = (await page.getByText("It did not see these figures: [FIGURE_2], [FIGURE_3].").count()) > 0;
    await audit("Marking (blind, revealed)");
    const markStatus = await page.locator(".step-line").innerText();

    // Feedback: drafted from the educator's marking (shown exactly as it will be sent), then adapted and recorded.
    // What the screen loads as it opens is answered late here, as on a slow computer: held until the guide has been typed and
    // saved, then released. What was typed, and then what was saved, must not be replaced when it arrives.
    type Late = { realGetDirectoryHandle: typeof FileSystemDirectoryHandle.prototype.getDirectoryHandle; opening: boolean; held: number; release: () => void };
    await page.evaluate(() => {
      const late = window as unknown as Late;
      const get = FileSystemDirectoryHandle.prototype.getDirectoryHandle;
      const gate = new Promise<void>((r) => (late.release = r));
      Object.assign(late, { realGetDirectoryHandle: get, opening: true, held: 0 });
      FileSystemDirectoryHandle.prototype.getDirectoryHandle = async function (name: string, options?: FileSystemGetDirectoryOptions) {
        const found = get.call(this, name, options); // looked up now, but answered late
        if (name === "feedback" && !options?.create && late.opening) {
          late.held++;
          await found.catch(() => undefined);
          await gate;
        }
        return found;
      };
    });
    await marking().getByRole("button", { name: "Feedback", exact: true }).click();
    await page.getByRole("heading", { name: "Feedback", level: 1 }).waitFor({ timeout: 15_000 });
    // A feedback guide: saved (anonymised, a new version), then approved, and so sent with every draft.
    await page.locator("#guide-text").fill("A 2:1 needs to hear that its requirements are clear. Next time, rank them.");
    await page.evaluate(() => Object.assign(window, { opening: false })); // the guide's load, begun as its panel opened, is held; saving isn't
    await press("Save the guide");
    await page.getByText(/^Saved version 1 of the guide, anonymised/).waitFor({ timeout: 15_000 });
    const lateLoadHeld = await page.evaluate(async () => {
      const late = window as unknown as Late;
      const held = late.held;
      FileSystemDirectoryHandle.prototype.getDirectoryHandle = late.realGetDirectoryHandle;
      late.release();
      await new Promise((r) => setTimeout(r)); // after every step the released loads take: they don't wait on anything else
      return held > 0;
    });
    await press("Approve this guide for the AI");
    await page.getByText("Version 1, approved: it is sent with every draft").waitFor({ timeout: 15_000 });
    await audit("Feedback (guide)");
    // The praise words the checks look for: said as what they are (checked in the feedback, against its mark), each list with the mark it is flagged below.
    await page.getByText("Praise words, and what is checked", { exact: true }).click();
    const praiseExplained =
      (await shown(page.getByText(/Feedback is flagged if it praises more than its mark deserves/))) &&
      (await shown(page.getByLabel("Words that suit first-class (70 and above) work, flagged on a mark below 70%"))) &&
      (await shown(page.getByLabel("Words that suit third (40–49) work, flagged on a mark below 40%")));
    await audit("Feedback (praise words)");
    await page.getByText("Praise words, and what is checked", { exact: true }).click(); // as it was
    await press("Plan the drafts");
    await page.getByRole("heading", { name: "Check what will be sent" }).waitFor({ timeout: 15_000 });
    const planFocused = (await heading()) === "Check what will be sent: the drafts";
    // Planning says it sent nothing, and what to do next.
    const planSaysNothingSent = await shown(page.getByText("Nothing has been sent yet. Read what would be sent, then press Confirm and send, or Don't send."));
    // sub-002 is marked blind with no overall mark yet: its criteria are drafted, and the summary is said to be left out.
    const guideInPlan = (await page.locator("main").innerText()).includes("with version 1 of your feedback guide (the same for every submission)");
    const shownAsSent =
      (await page.getByText(/^What will be sent of your marking of sub-00[12]/).count()) === 2 &&
      (await page.getByText("sub-002/overall: record the overall mark first").count()) === 1;
    if (!shownAsSent) appNotes.push(`feedback plan: ${(await page.locator("main").innerText()).slice(-1200).replace(/\n/g, " / ")}`);
    await audit("Feedback (plan)");
    await aiDelay(1500);
    await press("Confirm and send");
    await page.getByText(/^Asking the AI for the drafts/).first().waitFor({ timeout: 15_000 });
    const draftsWaiting = await saysWorking(/^Asking the AI for the drafts/);
    // It says so beside the button that was pressed (in the Draft section), not at the top of the page, which is out of sight from there.
    const waitingBeside = await page.locator('section[aria-labelledby="draft-heading"]').getByText(/^Asking the AI for the drafts/).first().isVisible();
    // Once confirmed it is sent: the plan is gone (it would still say nothing has been sent, and could be confirmed twice), and focus stays in this part of the screen.
    const planGoneOnSending = (await page.getByText("Nothing has been sent yet.").count()) === 0 && (await page.getByRole("button", { name: "Confirm and send" }).count()) === 0 && (await heading()) === "Draft feedback (optional)";
    await page.getByRole("heading", { name: "What came back" }).waitFor({ timeout: 30_000 });
    const draftsWaitingGone = (await page.getByText(/^Asking the AI for the drafts/).count()) === 0;
    await aiDelay(0);
    const draftedFor = (await page.locator("main").innerText()).includes("Drafted for 2 submission(s)");
    if (!draftedFor) appNotes.push(`feedback result: ${(await page.locator("main").innerText()).slice(-900).replace(/\n/g, " / ")}`);
    // What came back says what to do with the drafts, and opens each submission's from where it is said.
    const draftsOffered = (await shown(page.getByText("These are drafts, not yet your feedback. Read each one, change it as you need to, and record it."))) && (await page.getByRole("button", { name: "Read and edit the drafts for sub-001 [STUDENT_A]" }).count()) === 1;
    await press("Read and edit the drafts for sub-001 [STUDENT_A]");
    await page.getByRole("heading", { name: "Feedback for sub-001 [STUDENT_A]" }).waitFor({ timeout: 15_000 });
    // Each box starts from its draft, but nothing is saved until it is recorded.
    const startedFromDraft =
      (await page.locator("fieldset.judge textarea").first().inputValue()).startsWith("You set this out clearly.") &&
      (await page.getByText(/^Not yet recorded: the AI's draft is in the box/).count()) > 0;
    await page.getByRole("button", { name: /^Record the feedback/ }).first().focus();
    await page.keyboard.press("Enter");
    await page.getByText(/^Recorded the feedback on .+, adapted from the AI's draft\.$/).waitFor({ timeout: 15_000 });
    // A change after recording is said to be unsaved, never shown as recorded.
    await page.locator("fieldset.judge textarea").first().fill("A changed draft. Next time, go further.");
    const unsavedShown = (await page.getByText("Changed, not yet recorded: record it to keep your changes").count()) === 1;
    // The second criterion was marked in the 2:1 range: "excellent" is flagged, and is kept by accepting it with a reason.
    await page.locator("fieldset.judge textarea").nth(1).fill("Excellent work. Next time, go further.");
    await page.getByRole("button", { name: /^Record the feedback/ }).nth(1).focus();
    await page.keyboard.press("Enter");
    await page.getByText(/^Check: "Excellent" is praise for first-class/).waitFor({ timeout: 15_000 });
    await page.getByText("Recorded the feedback on Implementation, adapted from the AI's draft.").waitFor({ timeout: 15_000 }); // recording has finished
    // A flag on a criterion's feedback is a warning: said, and holding nothing up.
    const flagged = (await page.getByText(/1 warning on a criterion, which hold nothing up/).count()) === 1;
    const draftAgainOffered =
      (await page.getByRole("button", { name: /^Plan another draft, avoiding "excellent"/i }).count()) === 1 &&
      (await page.getByRole("button", { name: /^Plan another draft\s*: / }).count()) >= 5; // on every criterion and the overall, even with a current draft
    const quickReasons = (await page.getByRole("button", { name: /^Accept: Not praise here: it says what is missing/ }).count()) === 1;
    await audit("Feedback (a flag)");
    // A suggested edit for the flag: what will be sent is shown first (the feedback and its flag, no submission), then the suggestion beside the feedback.
    await page.getByRole("button", { name: /^Plan the edit for this flag\s*: Implementation$/ }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: "Check what will be sent: the edit" }).waitFor({ timeout: 15_000 });
    const suggestPlanned =
      (await heading()) === "Check what will be sent: the edit" &&
      (await page.getByLabel("Your feedback on Implementation and its flags, as they will be sent").innerText()).startsWith("Excellent work. Next time, go further.\n\nWhat Feedbacker's checks flagged in it:");
    await audit("Feedback (suggestion planned)");
    await page.getByRole("button", { name: /^Confirm and send\s*: suggest an edit to Implementation$/ }).focus();
    await page.keyboard.press("Enter");
    await page.getByText(/^The AI suggested an edit/).waitFor({ timeout: 15_000 });
    const suggestionShown =
      (await heading()) === "The AI's suggested edit" &&
      /Clear work\. Next time, go further\.\s+No flags on the suggested edit\./.test(await page.getByRole("group", { name: "The AI's suggested edit" }).innerText()) &&
      (await page.locator("fieldset.judge textarea").nth(1).inputValue()) === "Excellent work. Next time, go further."; // the feedback is unchanged
    if (!suggestionShown) appNotes.push(`suggestion: focus "${await heading()}"; ${(await page.locator("main").innerText()).slice(-1500).replace(/\n/g, " / ")}`);
    await audit("Feedback (suggested edit)");
    await page.getByRole("button", { name: /^Don't use it/ }).click(); // kept as it is, below, by accepting the flag
    // The cohort's feedback, side by side by level, each with a way back to editing it.
    await page.locator("summary").filter({ hasText: /^Implementation/ }).click();
    const cohortShown = (await page.getByRole("table", { name: /^Implementation: each student's feedback, grouped by your level/ }).count()) === 1;
    await audit("Feedback (across the cohort)");
    // From the reason box, Tab to the button and press Enter, as at the keyboard.
    await page.getByRole("textbox", { name: "Reason for keeping it" }).first().fill("The brief asks for this exact word");
    await page.keyboard.press("Tab");
    const onAccept = (await heading()).startsWith("Accept with this reason");
    await page.keyboard.press("Enter");
    await page.getByText(/Accepted: "Excellent" is praise .+ Your reason: The brief asks for this exact word/).waitFor({ timeout: 15_000 });
    await page.getByText("Accepted the flag on Implementation, with your reason.").waitFor({ timeout: 15_000 }); // accepting has finished
    // The cohort's table is read again behind the screen, a moment after accepting finished.
    const accepted = await page
      .waitForFunction(
        () => [...document.querySelectorAll("table")].some((t) => /^Each submission's recorded feedback and its flags/.test(t.caption?.textContent ?? "") && t.innerText.includes("sub-001 [STUDENT_A]\t2\t0\t1")),
        null,
        { timeout: 15_000 },
      )
      .then(() => true, () => false);
    await audit("Feedback (writing)");

    // The rest of sub-001's feedback, recorded as it stands (the first box holds the changed draft from above).
    // In one action: the pieces still in their boxes are all recorded, and the next submission is opened (nothing is left flagged here, so it goes on).
    const manyOffered = (await page.getByRole("button", { name: /^Record all 4 pieces of feedback$/ }).count()) === 1;
    await page.getByRole("button", { name: "Record all and go to the next submission: sub-002 [STUDENT_B]", exact: true }).click();
    await page.getByRole("heading", { name: "Feedback for sub-002 [STUDENT_B]" }).waitFor({ timeout: 15_000 });
    await page.locator("#feedback-id").selectOption({ label: "sub-001 [STUDENT_A]" });
    await press("Write this submission's feedback");
    await page.getByRole("heading", { name: "Feedback for sub-001 [STUDENT_A]" }).waitFor({ timeout: 15_000 });
    const allRecorded =
      manyOffered &&
      (await page.getByText(/^Not yet recorded/).count()) === 0 && // every piece was recorded
      (await page.getByRole("button", { name: /^Record all/ }).count()) === 0 && // and nothing is left to record all of
      (await page.getByRole("button", { name: "Next submission: sub-002 [STUDENT_B]", exact: true }).count()) === 1;
    if (!allRecorded) appNotes.push(`record all: ${JSON.stringify({ manyOffered })}`);
    // A failure part-way: two pieces are changed and recorded together, the second save fails. The first stays recorded and is shown so, the failed one is named
    // and keeps what was typed, and Record all then offers only that one (it doesn't record the first again); once saving works, it records it.
    const boxes = page.locator("fieldset.judge textarea");
    await boxes.nth(3).fill(`${await boxes.nth(3).inputValue()} Thanks.`);
    await boxes.nth(4).fill(`${await boxes.nth(4).inputValue()} Thanks.`);
    await page.evaluate(() => (window as unknown as { __failFeedbackAfter: (n: number | null) => void }).__failFeedbackAfter(1));
    await page.getByRole("button", { name: "Record all 2 pieces of feedback", exact: true }).click();
    await page.getByText(/the overall feedback couldn't be recorded: the disk is full\. The piece before it was recorded\. The rest are still in their boxes\./).waitFor({ timeout: 15_000 });
    const partway =
      (await page.getByRole("button", { name: "Record all 1 piece of feedback", exact: true }).count()) === 1 && // only the one that failed is left
      (await boxes.nth(4).inputValue()).endsWith(" Thanks.") && // and it keeps what was typed
      (await page.getByText(/^Recorded 1 piece of feedback on sub-001/).count()) === 1; // the first was recorded, and is said so
    await page.evaluate(() => (window as unknown as { __failFeedbackAfter: (n: number | null) => void }).__failFeedbackAfter(null));
    await page.getByRole("button", { name: "Record all 1 piece of feedback", exact: true }).click();
    await page.getByText(/^Recorded 1 piece of feedback on sub-001/).waitFor({ timeout: 15_000 });
    const partwayDone = partway && (await page.getByRole("button", { name: /^Record all/ }).count()) === 0;
    if (!partwayDone) appNotes.push(`record all, partway: ${JSON.stringify({ partway })}`);
    // The overall feedback is called that, not "Overall": its box, its legend, and what recording it says.
    // A refresh that fails after something was done says so beside it, and what was done stands (here, the checks' praise words can't be read).
    const unreadable = "the feedback guide's folder can't be read";
    // The screen reads the cohort again a moment after each record, one refresh at a time: the one the last action started is let finish, so the read that is made to fail is the one this action starts.
    await page.waitForTimeout(3000);
    await page.evaluate(() => (window as unknown as { __failGuideRead: (fails: boolean) => void }).__failGuideRead(true));
    await page.getByRole("button", { name: "Record the feedback on Requirements and design", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.getByText(new RegExp(`^Recorded the feedback on Requirements and design, adapted from the AI's draft\\. It was done, but the checks couldn't be refreshed: ${unreadable}`)).waitFor({ timeout: 15_000 });
    const staleBeside = (await page.locator("fieldset.judge").getByText(unreadable).count()) === 1 && (await page.getByText(unreadable).count()) === 1; // beside the row, and not also at the top
    // Once they can be read, the next action leaves nothing of it.
    await page.evaluate(() => (window as unknown as { __failGuideRead: (fails: boolean) => void }).__failGuideRead(false));
    await page.getByRole("button", { name: "Record the feedback on Requirements and design", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.getByText(/^Recorded the feedback on Requirements and design, adapted from the AI's draft\.$/).waitFor({ timeout: 15_000 });
    const staleGone = (await page.getByText(/couldn't be refreshed/).count()) === 0;
    const overallNamed = (await shown(page.getByLabel("Your overall feedback (it is anonymised)"))) && (await page.getByRole("group", { name: "Overall feedback" }).count()) === 1 && (await page.getByText(/Your feedback on Overall/).count()) === 0;

    // Drafting a recorded criterion again from its row: its box held the old draft unchanged, so the new draft takes its
    // place (saved only when recorded), and focus comes back to that box.
    await page.getByRole("button", { name: /^Plan another draft\s*: Testing and evaluation$/ }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: "Check what will be sent" }).waitFor({ timeout: 15_000 });
    await press("Confirm and send");
    await page.getByText("Drafted Testing and evaluation again: the new draft is in the box. Read it, change it as you need to, and record it.").waitFor({ timeout: 30_000 });
    const backInBox = (await page.evaluate(() => document.activeElement?.id ?? "")) === "feedback-testing-and-evaluation";
    const newDraftUnrecorded = (await page.getByText(/^Not yet recorded: the AI's new draft is in the box/).count()) === 1;
    // Its checks are of the new text in the box, not the old recorded text.
    const liveChecks = (await page.getByText("No flags on the text in the box. Record it to keep it.").count()) === 1;
    await audit("Feedback (drafted again)");
    await page.getByRole("button", { name: "Record the feedback on Testing and evaluation", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.getByText(/^Recorded the feedback on Testing and evaluation/).waitFor({ timeout: 15_000 });

    // Opening the screen when the checks can't be read says so at the top, and only until they can be read: opened again once they can, nothing of it is left.
    await page.evaluate(() => (window as unknown as { __failGuideRead: (fails: boolean) => void }).__failGuideRead(true));
    await marking().getByRole("button", { name: "Overview", exact: true }).click();
    await page.getByRole("heading", { name: "Marking overview" }).waitFor({ timeout: 15_000 });
    await marking().getByRole("button", { name: "Feedback", exact: true }).click();
    await page.getByRole("heading", { name: "Feedback", level: 1 }).waitFor({ timeout: 15_000 });
    await page.getByText(unreadable).first().waitFor({ timeout: 15_000 });
    const loadAtTop = (await page.getByText(unreadable).evaluateAll((els) => els.filter((el) => !el.closest("section")).length)) === 1; // at the top (the guide's own panel says its own problem too)
    await page.evaluate(() => (window as unknown as { __failGuideRead: (fails: boolean) => void }).__failGuideRead(false));
    await marking().getByRole("button", { name: "Overview", exact: true }).click();
    await page.getByRole("heading", { name: "Marking overview" }).waitFor({ timeout: 15_000 });
    await marking().getByRole("button", { name: "Feedback", exact: true }).click();
    await page.getByRole("heading", { name: "Feedback", level: 1 }).waitFor({ timeout: 15_000 });
    await page.getByRole("heading", { name: "Write the feedback" }).waitFor({ timeout: 15_000 });
    const loadCleared = (await page.getByText(unreadable).count()) === 0;

    // Export: read exactly what the student receives, approve it, copy it, and export.
    await marking().getByRole("button", { name: "Export", exact: true }).click();
    await page.getByRole("heading", { name: "Export", level: 1 }).waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: /^Read what they receive\s*: sub-001 \[STUDENT_A\]$/ }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: "What sub-001 [STUDENT_A] will receive" }).waitFor({ timeout: 15_000 });
    const receiveFocused = (await heading()) === "What sub-001 [STUDENT_A] will receive";
    const readyShown = (await page.getByText("Ready to approve").count()) > 0;
    await audit("Export (what a student receives)");
    // A piece of feedback can be edited from where it is read: its submission opens on Feedback with that piece's box focused, saying where it came
    // from and how to go back; and back on Export, it is read again before it is approved.
    const approveSaid = (await shown(page.getByText("Approving releases exactly this mark and feedback, to be copied or exported, and shows the next submission that is ready. Any later change clears the approval."))) && (await page.getByRole("button", { name: /^Approve\s*: sub-001 \[STUDENT_A\]$/ }).count()) === 1;
    await page.getByRole("button", { name: "Edit this feedback on Testing and evaluation", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: "Feedback for sub-001 [STUDENT_A]" }).waitFor({ timeout: 15_000 });
    const editOpened = (await page.evaluate(() => document.activeElement?.id ?? "")) === "feedback-testing-and-evaluation";
    const editSaid = await shown(page.getByText("You came here from Export. Changing feedback clears this submission's approval: record your change, then go back to Export to read it and approve it again."));
    const overallToo = await (async () => {
      await page.getByRole("button", { name: "Back to Export", exact: true }).click();
      await page.getByRole("heading", { name: "Export", level: 1 }).waitFor({ timeout: 15_000 });
      await page.getByRole("button", { name: /^Read what they receive\s*: sub-001 \[STUDENT_A\]$/ }).click();
      await page.getByRole("heading", { name: "What sub-001 [STUDENT_A] will receive" }).waitFor({ timeout: 15_000 });
      await page.getByRole("button", { name: /^Edit this feedback\s*: the overall feedback$/ }).click();
      await page.getByRole("heading", { name: "Feedback for sub-001 [STUDENT_A]" }).waitFor({ timeout: 15_000 });
      return (await page.evaluate(() => document.activeElement?.id ?? "")) === "feedback-overall";
    })();
    await page.getByRole("button", { name: "Back to Export", exact: true }).click();
    await page.getByRole("heading", { name: "Export", level: 1 }).waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: /^Read what they receive\s*: sub-001 \[STUDENT_A\]$/ }).click();
    await page.getByRole("heading", { name: "What sub-001 [STUDENT_A] will receive" }).waitFor({ timeout: 15_000 });
    // What is approved is what was shown: the overall feedback changes behind the page's back (a record finishing late), so pressing Approve approves
    // nothing, says why, and shows what there is now; read again, it is approved.
    await page.evaluate(() => (window as unknown as { __changeFeedback: (id: string, target: string, text: string) => Promise<void> }).__changeFeedback("sub-001", "overall", "A clear piece of work. Next time, test more widely. (Changed behind the page's back.)"));
    await page.getByRole("button", { name: /^Approve\s*: sub-001 \[STUDENT_A\]$/ }).focus();
    await page.keyboard.press("Enter");
    await page.getByText(/has changed since it was shown here, so nothing was approved/).waitFor({ timeout: 15_000 });
    const approvedShown =
      (await page.getByText(/^Approved sub-001/).count()) === 0 &&
      (await shown(page.getByText("A clear piece of work. Next time, test more widely. (Changed behind the page's back.)").first())) && // what is shown is what there is now (the list of what is ready shows it too)
      (await page.getByRole("button", { name: /^Approve\s*: sub-001 \[STUDENT_A\]$/ }).count()) === 1; // and it can be read and approved
    const editLoop = approveSaid && editOpened && editSaid && overallToo && approvedShown;
    if (!editLoop) appNotes.push(`export edit: ${JSON.stringify({ approveSaid, editOpened, editSaid, overallToo, approvedShown })}`);
    await page.getByRole("button", { name: /^Approve\s*: sub-001 \[STUDENT_A\]$/ }).focus();
    await page.keyboard.press("Enter");
    await page.getByText(/^Approved sub-001: exactly what is shown is what its student receives/).waitFor({ timeout: 15_000 });
    await press("Copy all the feedback");
    // Copying is asynchronous: whether it worked (or why not) is said once the clipboard has answered.
    const copiedSaid = await page
      .getByText(/^(Copied all the feedback to the clipboard|Couldn't copy all the feedback)/)
      .waitFor({ timeout: 15_000 })
      .then(() => true, () => false);
    await press("Export the approved feedback and marks");
    await page.getByText(/^Exported 1 approved submission\(s\)/).waitFor({ timeout: 15_000 });
    await press("Make a re-identified copy");
    await page.getByRole("heading", { name: "Make a re-identified copy?" }).waitFor({ timeout: 15_000 });
    const askedFirst = (await heading()) === "Make a re-identified copy?";
    await audit("Export (re-identified copy, asked first)");
    await press("Make the copy");
    await page.getByText(/^Wrote the re-identified copy: .+-marks-reidentified\.feedbacker-export\.csv/).waitFor({ timeout: 15_000 });
    await audit("Export (approved and exported)");
    const parts = { partwayDone, allRecorded, editLoop, praiseExplained, staleBeside, staleGone, loadAtTop, loadCleared, overallNamed, planSaysNothingSent, waitingBeside, planGoneOnSending, draftsOffered, lateLoadHeld, typed, ownSteps, notYet, recorded, noCohort, cohort, toAnonymise, anonymised, figuresShown, figureKept, figuresPlanned, limitSaid, leftListed, limitChosen, proposalsWaiting, proposalsWaitingGone, draftsWaiting, draftsWaitingGone, unseenSaid, lockedFirst, levelsDescribed, proposed, provisionalShown, drafted, atOverall, prefilled, statuses, takenFromAi, hidden, revealed, planFocused, shownAsSent, draftedFor, startedFromDraft, unsavedShown, flagged, onAccept, accepted, guideInPlan, cohortShown, draftAgainOffered, quickReasons, suggestPlanned, suggestionShown, backInBox, newDraftUnrecorded, liveChecks, receiveFocused, readyShown, copiedSaid, askedFirst };
    if (!markStatus.startsWith("Needs attention: 1 of 2 submissions marked")) appNotes.push(`marking status: ${markStatus}`);
    if (!Object.values(parts).every(Boolean)) appNotes.push(`marking workspace parts: ${JSON.stringify({ ...parts, steps, cohortRows })}`);
    return Object.values(parts).every(Boolean);
  });

  // A module groups assessments (ADR 0010): made along with its first assessment, with its key chosen once; more assessments added, from the
  // module and from the moderation page; the request document read once into it; the brief held once and taken by an assessment, whose
  // anonymisation rules are the module's; the module's marks; and deleting the module deletes its assessments.
  const moduleOk = await expectStep("module", async () => {
    await press("Moderation");
    await page.getByRole("heading", { name: "Moderation", level: 1 }).waitFor({ timeout: 15_000 });
    await page.locator("#new-name").fill("Report");
    await page.locator("#new-module").selectOption({ label: "A new module…" });
    await page.locator("#new-module-name").fill("CS102 2026");
    const keyOff = !(await page.getByRole("checkbox", { name: /^Share one pseudonym key/ }).isChecked());
    const keyWarned = (await page.locator("#shared-key-hint").innerText()).includes("can't change it later");
    await audit("Moderation (new, in a new module)");
    await press("Start the moderation");
    await page.getByRole("heading", { name: "Moderation overview" }).waitFor({ timeout: 15_000 });
    const opened = (await page.locator(".workspace-head").innerText()).startsWith("Moderation workspace Report");
    await press("Close this workspace");
    await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });
    const underModule = await shown(page.locator("#modules-heading + ul").getByRole("heading", { name: "Report", level: 4 }));
    // A second assessment, from the moderation page, in the module that now exists.
    await press("Moderation");
    await page.getByRole("heading", { name: "Moderation", level: 1 }).waitFor({ timeout: 15_000 });
    await page.locator("#new-name").fill("Case study");
    await page.locator("#new-module").selectOption({ label: "CS102 2026" });
    await press("Start the moderation");
    await page.getByRole("heading", { name: "Moderation overview" }).waitFor({ timeout: 15_000 });
    await press("Close this workspace");
    await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });
    // The moderation page lists a module's assessments under its name.
    await press("Moderation");
    await page.getByRole("heading", { name: "Moderation", level: 1 }).waitFor({ timeout: 15_000 });
    const grouped = (await shown(page.locator("#list-heading + ul").getByRole("heading", { name: "CS102 2026", level: 3 }))) && (await page.locator("#list-heading + ul h4").allInnerTexts()).join("|") === "Report|Case study";
    await audit("Moderation (with a module)");
    await press("Home");
    await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });
    await press("Open the module CS102 2026");
    await page.getByRole("heading", { name: "CS102 2026", level: 1 }).waitFor({ timeout: 15_000 });
    const moduleOpened = (await heading()) === "CS102 2026" && (await page.locator("main").innerText()).includes("A module groups its assessments and holds once what they share");
    // Its assessments come first; the rest is reachable by name, one section at a time.
    const sectionNames = await page.getByRole("navigation", { name: "The module's sections" }).getByRole("button").allInnerTexts();
    const assessmentsFirst = JSON.stringify(sectionNames) === JSON.stringify(["Assessments", "Shared settings", "Request document", "Brief", "Module marks"]) && (await page.getByRole("heading", { name: "Assessments", level: 2 }).count()) === 1 && (await page.getByRole("heading", { name: "The brief", level: 2 }).count()) === 0;
    await audit("Module (assessments)");
    // A marking assessment, from the module's own page.
    await page.locator("#assessment-name").fill("Class test");
    await page.locator("#assessment-type").selectOption("marking");
    await press("Add the assessment");
    await page.getByText(new RegExp("^Made the assessment Class test in CS102 2026")).waitFor({ timeout: 15_000 });
    const addedThree = (await shown(page.getByRole("heading", { name: "Class test", level: 3 }))) && (await page.locator("#assessments-heading + ul h3").count()) === 3; // the list is read again once it is added
    // The request document, a PDF here, is read once: what it found is shown before anything is kept; no name or ID is kept.
    await press("Request document");
    const sectionFocused = (await heading()) === "The request document";
    await audit("Module (request document)");
    await page.locator("#module-request-document").setInputFiles({ name: "request.pdf", mimeType: "application/pdf", buffer: Buffer.from(moduleRequestPdf) });
    await press("Read the document");
    await page.getByText("Read the request document. Check what it found below").waitFor({ timeout: 15_000 });
    const found = (await page.locator("main").innerText()).includes("Report (60%): 3 student(s), 2 who submitted");
    await press("Keep this cohort in the module");
    await page.getByText(/^Kept the cohort in the module/).waitFor({ timeout: 15_000 });
    await press("Module marks");
    await page.getByRole("table", { name: /^Each student's marks/ }).waitFor({ timeout: 15_000 });
    await audit("Module (module marks)");
    const marks = await page.getByRole("table", { name: /^Each student's marks/ }).locator("tbody tr").allInnerTexts();
    const cells = marks.map((r) => r.split("\t").map((c) => c.trim()));
    // The original marker's and the internal moderator's module marks are filled for those who submitted both; the moderator's is blank until they have marked.
    const marksOk =
      cells.length === 3 &&
      cells[0].join("|") === "Student 1|68 · 68 · —|70 · 70 · —|68.8|68.8|—" &&
      cells[1].join("|") === "Student 2|62 · 62 · —|50 · 50 · —|57.2|57.2|—" &&
      cells[2].join("|") === "Student 3|No submission|40 · 40 · —|—|—|—";
    await press("Shared settings");
    const sharedSaid = (await page.locator("main").innerText()).includes("Separate for each assessment.");
    await audit("Module (shared settings)");
    const contextFilled = (await page.locator("#module-programme").inputValue()) === "BSc Fictional Computing" && (await page.locator("#module-title").inputValue()) === "Fictional Module 102";
    const noStaff = !(await page.locator("main").innerText()).includes("Thornfield");
    await press("Brief");
    // A file chosen in a section is gone with its chooser: after visiting another section, the chooser is empty and nothing is imported from it.
    await page.locator("#module-brief-file").setInputFiles(join(PACK, "brief.docx"));
    await press("Shared settings");
    await press("Brief");
    await press("Import the brief");
    await page.getByText("Choose the brief first.").waitFor({ timeout: 15_000 });
    const staleFileGone = (await page.getByText(/^Imported the brief/).count()) === 0;
    await page.locator("#module-brief-file").setInputFiles(join(PACK, "brief.docx"));
    await press("Import the brief");
    await page.getByText(/^Imported the brief \(docx, \d+ blocks of text\) into the module/).waitFor({ timeout: 15_000 });
    await audit("Module");
    // An assessment takes the module's brief, and its anonymisation rules are the module's.
    await press("Assessments");
    await press("Continue Report");
    await page.getByRole("heading", { name: "Moderation overview" }).waitFor({ timeout: 15_000 });
    // From an assessment, the module and its other assessments are one step away, and so is closing the workspace.
    const bar = page.getByRole("navigation", { name: "The module CS102 2026" });
    await bar.getByRole("button", { name: "Case study", exact: true }).waitFor({ timeout: 15_000 }); // the module's other assessments are listed
    const barShown =
      JSON.stringify((await bar.getByRole("button").allInnerTexts()).sort()) === JSON.stringify(["Back to the module CS102 2026", "Case study", "Class test"]) &&
      (await bar.locator('[aria-current="page"]').innerText()) === "Report (this one)" &&
      (await page.getByRole("button", { name: "Close this workspace" }).isVisible());
    await audit("Moderation overview (in a module)");
    await press("Case study");
    await page.locator(".workspace-head .where", { hasText: "Moderation workspace Case study" }).waitFor({ timeout: 15_000 });
    await page.waitForFunction(() => /overview$/.test(document.activeElement?.textContent ?? ""), null, { timeout: 15_000 }); // the screen has opened, and has taken focus // the other assessment has opened, not only the one before it
    const siblingOpened = (await page.locator(".workspace-head").innerText()).startsWith("Moderation workspace Case study");
    await press("Back to the module CS102 2026");
    await page.getByRole("heading", { name: "CS102 2026", level: 1 }).waitFor({ timeout: 15_000 });
    await press("Continue Report");
    await page.getByRole("heading", { name: "Moderation overview" }).waitFor({ timeout: 15_000 });
    // A marking assessment opens with its own steps, and a moderation again with its own: nothing of the one before is left in the screen.
    await press("Class test");
    await page.locator(".workspace-head .where", { hasText: "Marking workspace Class test" }).waitFor({ timeout: 15_000 });
    await page.waitForFunction(() => /overview$/.test(document.activeElement?.textContent ?? ""), null, { timeout: 15_000 }); // the screen has opened, and has taken focus
    const markingOpened = (await page.getByRole("heading", { name: "Marking overview" }).count()) === 1 && (await page.getByRole("heading", { name: "Moderation overview" }).count()) === 0 && (await page.getByRole("button", { name: "Review", exact: true }).count()) === 0;
    await press("Report");
    await page.locator(".workspace-head .where", { hasText: "Moderation workspace Report" }).waitFor({ timeout: 15_000 });
    await page.waitForFunction(() => /overview$/.test(document.activeElement?.textContent ?? ""), null, { timeout: 15_000 }); // the screen has opened, and has taken focus
    const moderationAgain = (await page.getByRole("heading", { name: "Moderation overview" }).count()) === 1 && (await page.getByRole("button", { name: "Review", exact: true }).count()) === 1;
    // Closing the workspace while another is opening ends the opening: it doesn't open over where you went.
    await aiDelay(1500);
    await press("Case study");
    await press("Close this workspace");
    await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });
    await page.waitForTimeout(2500);
    const closeHolds = (await page.getByRole("heading", { name: "Home", level: 1 }).count()) === 1 && (await page.locator(".workspace-head").count()) === 0;
    await aiDelay(0);
    await press("Open the module CS102 2026");
    await page.getByRole("heading", { name: "CS102 2026", level: 1 }).waitFor({ timeout: 15_000 });
    await press("Continue Report");
    await page.getByRole("heading", { name: "Moderation overview" }).waitFor({ timeout: 15_000 });
    // The assessment started with the module's brief, taken when it was opened, without importing it again; its part is the educator's to choose.
    await step("Brief");
    const offered = (await page.getByRole("button", { name: "Use the module's brief" }).count()) === 0; // nothing to take: it is taken already
    const taken = await shown(page.getByText("This assessment has the module's brief, taken from the module when it was opened, without importing it again."));
    await audit("Brief (from the module)");
    // The request step uses the module's cohort as it holds it: this assessment's students, its weighting, and the bands, filled in without reading the document again.
    await step("Request");
    await page.getByRole("heading", { name: "From the module's request document", level: 2 }).waitFor({ timeout: 15_000 });
    const cohortUsed =
      (await page.locator("main").innerText()).replace(/\s+/g, " ").includes("Report (60%): 3 student(s), worth 60% (this assessment)") &&
      (await page.locator("#cohort").inputValue()) === "3" &&
      (await page.getByRole("heading", { name: "Read the request document again, to tick the sample", level: 2 }).count()) === 1;
    await audit("Request (from the module's request document)");
    // Reading the document again, to tick the sample, doesn't refill what was checked: the module's context stays as it was.
    await page.locator("#programme").fill("A programme the educator checked");
    await page.locator("#request-document").setInputFiles({ name: "request.pdf", mimeType: "application/pdf", buffer: Buffer.from(moduleRequestPdf) });
    await press("Read the document");
    await page.getByText(/^Read the request document: .*the module's context you checked is unchanged/).waitFor({ timeout: 15_000 });
    const contextKept = (await page.locator("#programme").inputValue()) === "A programme the educator checked" && (await page.locator("#cohort").inputValue()) === "3";
    await step("Anonymisation");
    const sharedRules = await shown(page.getByText("These rules belong to the module and are shared by all its assessments"));
    await press("Close this workspace");
    await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });
    await audit("Home (with a module)");
    // Deleting the module deletes its assessments; the proxy forgets them all.
    // Two assessments with an export of the same name: each is listed by its own path, and deleting needs them ticked as kept.
    await page.evaluate(async () => {
      const module = await (await navigator.storage.getDirectory()).getDirectoryHandle("CS102 2026");
      for (const assessment of ["Report", "Case study"]) {
        const folder = await (await (await module.getDirectoryHandle(assessment)).getDirectoryHandle("exports", { create: true })).getFileHandle("summary.feedbacker-export.md", { create: true });
        const writable = await folder.createWritable();
        await writable.write("synthetic");
        await writable.close();
      }
    });
    await press("Open the module CS102 2026");
    await page.getByRole("heading", { name: "CS102 2026", level: 1 }).waitFor({ timeout: 15_000 });
    await press("Delete this module…");
    await page.waitForFunction(() => document.activeElement?.textContent === "Delete this module", null, { timeout: 15_000 });
    const named = (await page.locator("main").innerText()).replace(/\s+/g, " ").match(/every assessment in the module \((.*?)\)/)?.[1]?.split(", ").sort().join(", ") === "Case study, Class test, Report";
    await page.locator(".export-list li").first().waitFor({ timeout: 15_000 });
    const listedExports = (await page.locator(".export-list li").allInnerTexts()).sort();
    const bothListed = listedExports.length === 2 && listedExports[0].includes("/CS102 2026/Case study/exports/") && listedExports[1].includes("/CS102 2026/Report/exports/"); // the same name, told apart by path
    await page.locator("#confirm-name").fill("CS102 2026");
    await page.getByRole("checkbox", { name: "I have kept the exports I need" }).check();
    await press("Delete this module permanently");
    await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });
    await page.getByRole("status").filter({ hasText: /^Deleted the module CS102 2026/ }).waitFor({ timeout: 15_000 });
    const gone = await page.evaluate(async () => {
      for await (const name of (await navigator.storage.getDirectory()).keys()) if (name === "CS102 2026") return false;
      return true;
    });
    const unlisted = (await page.getByRole("heading", { name: "CS102 2026" }).count()) === 0;
    const parts = { keyOff, keyWarned, opened, underModule, grouped, moduleOpened, assessmentsFirst, sectionFocused, sharedSaid, barShown, siblingOpened, markingOpened, moderationAgain, closeHolds, staleFileGone, cohortUsed, contextKept, addedThree, found, marksOk, contextFilled, noStaff, offered, taken, sharedRules, named, bothListed, gone, unlisted };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`module parts: ${JSON.stringify({ ...parts, cells })}`);
    return Object.values(parts).every(Boolean);
  });

  // What looks like an identifier in what would be sent is shown, exactly and with where it is, and can be added to the anonymisation rules in one action.
  const identifiersOk = await expectStep("identifiers", async () => {
    // Two numbers the anonymisation rules don't cover (only UK ones are), but the proxy's check refuses; and a row of results, which it doesn't take for a phone number.
    const TABLE = "The numbers were +1 555 010 0001 for the first run and +1 555 010 0002 for the second.";
    const RESULTS = "The scores were 0.156 0.20 0.206 0.00 0 for the first run and 00 2.23 1 14 1.28 for the second.";
    const leaky = docx({ body: para("Report") + para(TABLE) + para(RESULTS) + para("The end.") });
    await page.evaluate(([d, r]) => (window as unknown as { __makeLeaky: (a: string, b: string) => Promise<void> }).__makeLeaky(d, r), [Buffer.from(leaky).toString("base64"), readFileSync(join(PACK, "rubric.csv")).toString("base64")]);
    // Opening a workspace and closing it reads the list again, with the new moderation in it.
    await press("Continue mark-check");
    await page.getByRole("heading", { name: "Marking overview" }).waitFor({ timeout: 15_000 });
    await press("Close this workspace");
    await page.getByRole("heading", { name: "Marking", level: 1 }).waitFor({ timeout: 15_000 });
    await press("Home");
    await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });
    await press("Continue Leaky");
    await page.getByRole("heading", { name: "Moderation overview" }).waitFor({ timeout: 15_000 });
    await step("AI reading");
    await page.getByRole("checkbox", { name: /^Include the approved brief/ }).uncheck(); // this one has no brief
    await press("Plan the reading");
    await page.getByRole("heading", { name: "What looks like an identifier", level: 3 }).waitFor({ timeout: 15_000 });
    const marked = await page.locator("mark").allInnerTexts();
    const shownExactly = JSON.stringify(marked) === JSON.stringify(["+1 555 010 0001", "+1 555 010 0002"]); // the row of results is not among them
    const said = (await page.locator("main").innerText()).includes("sub-001: can't be sent, because it may identify someone: the submission contains a phone number (2 times)");
    const nothingToSend = (await page.getByRole("button", { name: "Confirm and send" }).count()) === 0;
    await audit("AI reading (what looks like an identifier)");
    // Each is ticked to be redacted; untick one, and only the other is added.
    const boxes = page.getByRole("checkbox", { name: /^Redact / });
    const ticked = (await boxes.count()) === 2 && (await boxes.evaluateAll((all) => all.every((b) => (b as HTMLInputElement).checked)));
    await boxes.nth(1).uncheck();
    await press("Add the ticked ones to the anonymisation rules");
    await page.getByText(/^Added 1 value to the anonymisation rules/).waitFor({ timeout: 15_000 });
    const inRules = await page.evaluate(async () => {
      const d = await (await navigator.storage.getDirectory()).getDirectoryHandle("Leaky");
      const f = await (await (await d.getDirectoryHandle("anonymisation")).getFileHandle("rules.json")).getFile();
      return Object.keys(JSON.parse(await f.text()).redact).sort();
    });
    const added = JSON.stringify(inRules) === JSON.stringify(["+1 555 010 0001"]);
    // The same matches are found at review time, in the list of texts and in the review, before any reading is planned; added there, they are covered once anonymised again.
    await step("Anonymisation");
    await page.getByRole("heading", { name: "Anonymisation", level: 1 }).waitFor({ timeout: 15_000 });
    const counted = (await page.getByRole("row", { name: /sub-001/ }).first().innerText()).includes("2 found");
    await press("Review sub-001 [STUDENT_A]");
    await page.getByRole("heading", { name: "What looks like an identifier", level: 3 }).waitFor({ timeout: 15_000 });
    const reviewMarked = JSON.stringify(await page.locator("mark").allInnerTexts()) === JSON.stringify(["+1 555 010 0001", "+1 555 010 0002"]);
    await audit("Anonymisation (what looks like an identifier)");
    // With none ticked nothing is done; ticking one adds it, and the text is then anonymised again and shown as it is, to be approved.
    const reviewBoxes = page.getByRole("checkbox", { name: /^Redact / });
    await reviewBoxes.nth(0).uncheck();
    await reviewBoxes.nth(1).uncheck();
    const nothingTicked = await reviewBoxes.evaluateAll((all) => all.every((b) => !(b as HTMLInputElement).checked));
    await press("Add the ticked ones and anonymise again");
    const noneDone = (await page.getByText(/^Anonymised\. /).count()) === 0;
    await reviewBoxes.nth(1).check();
    await press("Add the ticked ones and anonymise again");
    await page.getByText(/^Added 1 value to the rules\. Anonymised\. /).waitFor({ timeout: 30_000 });
    const covered = (await page.getByRole("row", { name: /sub-001/ }).first().innerText()).includes("None");
    await page.getByRole("heading", { name: /^Review sub-001/ }).waitFor({ timeout: 15_000 });
    const refocused = await page.evaluate(() => document.activeElement?.textContent?.startsWith("Review sub-001") === true);
    const parts = { shownExactly, said, nothingToSend, ticked, added, counted, reviewMarked, nothingTicked, noneDone, refocused, covered };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`identifier parts: ${JSON.stringify({ ...parts, marked, inRules })}`);
    return Object.values(parts).every(Boolean);
  });

  // More matches than are shown at first: the rest are not added unless shown, and can be ticked or not like the others.
  const manyOk = await expectStep("many identifiers", async () => {
    // Numbers the anonymisation rules don't cover (only UK numbers are), but the proxy's check refuses.
    const numbers = Array.from({ length: 33 }, (_, i) => `+1 555 010 ${String(i + 1).padStart(4, "0")}.`).join(" ");
    const many = docx({ body: para("Report") + para(`Contacts: ${numbers}`) + para("The scores were 0.156 0.20 0.206 0.00 0 for the first run.") });
    await page.evaluate(([d, r]) => (window as unknown as { __makeLeaky: (a: string, b: string, c: string) => Promise<void> }).__makeLeaky(d, r, "Many"), [Buffer.from(many).toString("base64"), readFileSync(join(PACK, "rubric.csv")).toString("base64")]);
    await press("Close this workspace");
    await page.getByRole("heading", { name: "Moderation", level: 1 }).waitFor({ timeout: 15_000 });
    await press("Home");
    await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });
    await press("Continue Many");
    await page.getByRole("heading", { name: "Moderation overview" }).waitFor({ timeout: 15_000 });
    await step("Anonymisation");
    await page.getByRole("heading", { name: "Anonymisation", level: 1 }).waitFor({ timeout: 15_000 });
    await press("Review sub-001 [STUDENT_A]");
    await page.getByRole("heading", { name: "What looks like an identifier", level: 3 }).waitFor({ timeout: 15_000 });
    const boxes = page.getByRole("checkbox", { name: /^Redact / });
    const firstShown = (await boxes.count()) === 30;
    // Untick every one shown: the three not shown are not added, so there is nothing to add.
    for (let i = 0; i < 30; i++) await boxes.nth(i).uncheck();
    const disabled = await page.getByRole("button", { name: "Add the ticked ones and anonymise again" }).getAttribute("aria-disabled");
    await press("Show all 33");
    const allShown = (await boxes.count()) === 33;
    const defaults = await boxes.evaluateAll((all) => all.map((b) => (b as HTMLInputElement).checked));
    const rest = JSON.stringify(defaults.slice(30)) === JSON.stringify([true, true, true]); // the three not shown at first are ticked like the others
    await audit("Anonymisation (more matches than are shown at first)");
    await boxes.nth(30).uncheck();
    await boxes.nth(32).uncheck(); // only the one in the middle of those not shown at first stays ticked
    await press("Add the ticked ones and anonymise again");
    await page.getByText(/^Added 1 value to the rules\. Anonymised\. /).waitFor({ timeout: 30_000 });
    const left = (await page.getByRole("row", { name: /sub-001/ }).first().innerText()).includes("32 found"); // only the ticked number was added: the 32 others are left
    const parts = { firstShown, disabled: disabled === "true", allShown, rest, left };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`many identifiers parts: ${JSON.stringify({ ...parts, disabledIs: disabled, defaults: defaults.slice(28) })}`);
    return Object.values(parts).every(Boolean);
  });

  // A module and its assessments with the longest names (64 characters, no spaces) still fit a narrow screen: the bar's names break within their buttons.
  const narrowOk = await expectStep("narrow names", async () => {
    const moduleName = `Longmodulename${"x".repeat(50)}`;
    const names = [`Longassessmentname${"y".repeat(46)}`, `Anotherlongassessment${"z".repeat(43)}`];
    await page.evaluate(([m, a]) => (window as unknown as { __makeLongNames: (m: string, a: string[]) => Promise<void> }).__makeLongNames(m as string, a as string[]), [moduleName, names] as const);
    await press("Close this workspace");
    await page.getByRole("heading", { name: "Moderation", level: 1 }).waitFor({ timeout: 15_000 });
    await press("Home");
    await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });
    await press(`Open the module ${moduleName}`);
    await page.getByRole("heading", { name: moduleName, level: 1 }).waitFor({ timeout: 15_000 });
    await audit("Module (the longest names)");
    await press(`Continue ${names[0]}`);
    await page.getByRole("heading", { name: "Moderation overview" }).waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: names[1], exact: true }).waitFor({ timeout: 15_000 });
    await audit("Moderation overview (in a module with the longest names)");
    return true;
  });

  // A set of texts is approved by exception: the flagged are looked at, the rest read and confirmed, and one action approves what was reviewed.
  const setOk = await expectStep("approve by exception", async () => {
    const students: [string, string, string][] = [
      ["100200301", "QUILL AVERY", "Quill Avery built the planner. Avery tested it with users, and Quill Avery wrote this report for the module. Quill reflected on it."],
      ["100200302", "PIKE JORDAN", "Pike Jordan built a game. Jordan tested it too, and Pike Jordan wrote this. Pike was pleased. Ring +1 555 010 0001 about it."],
      ["100200303", "MARSH RILEY", "Marsh Riley used Python with Django and Flask, then Kubernetes and Terraform for deployment. Marsh Riley wrote this. Riley tested it."],
      ["100200304", "FENN SASHA", "Fenn Sasha built a small shop. Sasha tested it, and Fenn Sasha wrote this report. Fenn enjoyed it."],
    ];
    const zip = makeZip(Object.fromEntries(students.map(([id, who, text]) => [`${id} - ${who} . - a.docx`, docx({ body: para(text) })])));
    await page.evaluate(([z, ids]) => (window as unknown as { __makeSet: (a: string, b: string[]) => Promise<void> }).__makeSet(z as string, ids as string[]), [Buffer.from(zip).toString("base64"), students.map((x) => x[0])] as const);
    await press("Close this workspace"); // an assessment in a module: back to Home
    await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });
    await press("Continue Set");
    await page.getByRole("heading", { name: "Moderation overview" }).waitFor({ timeout: 15_000 });
    await step("Anonymisation");
    await page.getByRole("heading", { name: "Approve by exception", level: 2 }).waitFor({ timeout: 15_000 });
    const rowText = (id: string) => page.getByRole("row", { name: new RegExp(`^${id}`) }).first().innerText();
    const flagged =
      (await rowText("sub-002")).includes("something that looks like an identifier is still in it: a phone number") &&
      (await rowText("sub-003")).includes("5 different capitalised words") &&
      (await rowText("sub-001")).includes("None") &&
      (await rowText("sub-001")).includes("4 student");
    const counted = (await page.getByText("4 text(s) waiting for approval: 2 not flagged; 2 flagged, of which 0 have been opened.").count()) === 1;
    await audit("Anonymisation (approve by exception)");
    // Not without the confirmation that the unflagged were read.
    await press("Approve the reviewed set");
    await page.getByText(/confirm that you have read the texts that are not flagged/).waitFor({ timeout: 15_000 });
    const refused = (await page.getByRole("row", { name: /^sub-001/ }).first().innerText()).includes("Not yet");
    // Confirmed: the unflagged are approved, the flagged are not, and are said.
    await page.getByRole("checkbox", { name: "I have read the texts that are not flagged" }).check();
    await press("Approve the reviewed set");
    await page.getByText(/^Approved 2 of the 4 text\(s\) waiting, as one reviewed set \(2 flagged\)\. Not approved: sub-002 \[STUDENT_B\] \(it is flagged, and its review hasn't been opened as it now is\); sub-003/).waitFor({ timeout: 15_000 });
    const partly = (await rowText("sub-001")).includes("Approved") && (await rowText("sub-004")).includes("Approved") && !(await rowText("sub-002")).includes("Approved");
    // Opened, a flagged text is approved by the next action (and no confirmation is asked for: nothing unflagged is waiting).
    await press("Review sub-002 [STUDENT_B]");
    await page.getByRole("heading", { name: "Review sub-002 [STUDENT_B]" }).waitFor({ timeout: 15_000 });
    const opened = (await page.getByText("2 flagged, of which 1 has been opened.").count()) === 1 && (await page.getByRole("checkbox", { name: "I have read the texts that are not flagged" }).count()) === 0;
    await press("Approve the reviewed set");
    await page.getByText(/^Approved 1 of the 2 text\(s\) waiting, as one reviewed set \(2 flagged\)\. Not approved: sub-003/).waitFor({ timeout: 15_000 });
    const recorded = await page.evaluate(async () => {
      const d = await (await navigator.storage.getDirectory()).getDirectoryHandle("Set");
      const file = async (id: string) => JSON.parse(await (await (await (await d.getDirectoryHandle("submissions")).getFileHandle(`${id}.json`)).getFile()).text());
      return [(await file("sub-001")).approval.made_in_set, (await file("sub-002")).approval.made_in_set, (await file("sub-003")).approval];
    });
    const recordedOk =
      JSON.stringify(recorded[0]) === JSON.stringify({ size: 4, flagged: 2, flagged_this: false, opened_this: false, read_unflagged: true }) &&
      JSON.stringify(recorded[1]) === JSON.stringify({ size: 2, flagged: 2, flagged_this: true, opened_this: true, read_unflagged: false }) && // nothing unflagged was waiting, so nothing was confirmed
      recorded[2] === null;
    // The last text waiting is approved, and the button goes with it: focus moves to the screen's heading, not lost.
    await press("Review sub-003 [STUDENT_C]");
    await page.getByRole("heading", { name: "Review sub-003 [STUDENT_C]" }).waitFor({ timeout: 15_000 });
    await press("Approve the reviewed set");
    await page.getByText(/^Approved 1 of the 1 text\(s\) waiting, as one reviewed set \(1 flagged\)\./).waitFor({ timeout: 15_000 });
    const focusKept = await page.evaluate(() => document.activeElement?.tagName === "H1" && document.activeElement.textContent === "Anonymisation");
    const parts = { flagged, counted, refused, partly, opened, recordedOk, focusKept };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`approve by exception parts: ${JSON.stringify({ ...parts, recorded })}`);
    return Object.values(parts).every(Boolean);
  });


  // What many students will receive is approved by exception, in a cohort of a hundred: the flagged are opened, the rest read and confirmed, one action approves
  // what was reviewed, a submission changed after the list was shown is left out, and each approval records the set.
  const feedbackSetOk = await expectStep("approve many marked at once", async () => {
    const count = 100;
    // A hundred submissions take a while to read and approve in the browser: what is waited for is given longer, and a press waits for the screen to finish.
    const LONG = 120_000;
    const pressWhenReady = async (name: string) => {
      const button = page.getByRole("button", { name, exact: true });
      await button.focus();
      await button.and(page.locator(':not([aria-disabled="true"])')).waitFor({ timeout: LONG });
      await page.keyboard.press("Enter");
    };
    const firsts = ["Avery", "Jordan", "Riley", "Casey", "Sasha", "Morgan", "Taylor", "Quinn", "Reese", "Drew"];
    const lasts = ["Quill", "Pike", "Marsh", "Rowan", "Fenn", "Hale", "Voss", "Lark", "Wren", "Blythe"];
    const files = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`${100200000 + i + 1} - ${firsts[i % 10].toUpperCase()} ${lasts[Math.floor(i / 10)].toUpperCase()} . - a.docx`, docx({ body: para(`Report ${i + 1}.`) })]),
    );
    const folder = await page.evaluate(
      ([z, r, n]) => (window as unknown as { __makeMarkedCohort: (a: string, b: string, c: number, d: number[], e: number[]) => Promise<string> }).__makeMarkedCohort(z as string, r as string, n as number, [3, 7], [11]),
      [Buffer.from(makeZip(files)).toString("base64"), readFileSync(join(PACK, "rubric.csv")).toString("base64"), count] as const,
    );
    const changeBehindTheBack = (id: string, text: string) =>
      page.evaluate(([f, i, t]) => (window as unknown as { __changeFeedbackIn: (a: string, b: string, c: string, d: string) => Promise<void> }).__changeFeedbackIn(f, i, "overall", t), [folder, id, text] as const);
    await press("Close this workspace");
    await press("Home");
    await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: LONG });
    await press("Continue Large marking");
    await page.getByRole("heading", { name: "Marking overview" }).waitFor({ timeout: LONG });
    await page.getByRole("navigation", { name: "Marking steps" }).getByRole("button", { name: "Export", exact: true }).click();
    await page.getByRole("heading", { name: "Export", level: 1 }).waitFor({ timeout: LONG });
    await page.getByRole("heading", { name: "Approve many at once", level: 2 }).waitFor({ timeout: LONG });
    await page.getByRole("table", { name: /^Each submission ready to approve/ }).waitFor({ timeout: LONG });
    // 3 and 7 have a much shorter piece; 10 and 11 have the same overall feedback.
    const intro = await page.locator('section[aria-labelledby="set-heading"] > p').allInnerTexts();
    const counted = intro.length === 2 && intro[0].startsWith("100 submissions ready to approve.") && intro[1] === "4 flagged, of which 0 have been opened; 96 not flagged.";
    const rowOf = (id: string) => page.getByRole("table", { name: /^Each submission ready to approve/ }).getByRole("row", { name: new RegExp(`^${id} `) });
    const flagged = (await rowOf("sub-003").innerText()).includes("much shorter than the rest") && (await rowOf("sub-011").innerText()).includes("nearly the same feedback") && (await rowOf("sub-001").innerText()).includes("Not needed");
    await audit("Export (approve many at once, a hundred submissions)");
    // Not without the confirmation that the rest were read.
    await pressWhenReady("Approve the reviewed set");
    await page.getByText(/confirm that you have read the submissions that are not flagged/).waitFor({ timeout: LONG });
    const refused = (await page.getByText(/^Approved 96/).count()) === 0 && (await page.getByText("100 submissions ready to approve.").count()) === 1;
    // A submission changed after the list was shown is not approved by the confirmation. The screen finishes reading first, or it would show the change.
    await page.getByRole("button", { name: "Approve the reviewed set", exact: true }).and(page.locator(':not([aria-disabled="true"])')).waitFor({ timeout: LONG });
    await page.getByRole("checkbox", { name: "I have read the submissions that are not flagged" }).check();
    await changeBehindTheBack("sub-050", "A different overall piece of feedback for the fiftieth student, written after the list was shown. Next time, check the sources.");
    await pressWhenReady("Approve the reviewed set");
    await page.getByText(/^Approved 95 submissions of 100 waiting; not approved: sub-003 \[[^\]]+\]: it is flagged/).waitFor({ timeout: LONG });
    const changedHeld = (await page.getByText(/sub-050 \[[^\]]+\]: what its student will receive isn't what you confirmed you had read/).count()) === 1;
    const partly = (await rowOf("sub-001").count()) === 0 && (await rowOf("sub-050").count()) === 1 && (await rowOf("sub-003").count()) === 1;
    // The ones left are opened, one by one, and approved; the last one waiting takes the button with it, and focus goes to the heading.
    const left = [3, 7, 10, 11];
    for (const n of left) {
      const id = `sub-${String(n).padStart(3, "0")}`;
      await page.getByRole("button", { name: new RegExp(`^Open it\\s*: ${id} `) }).focus();
      await page.keyboard.press("Enter");
      await page.getByRole("heading", { name: new RegExp(`^What ${id} `) }).waitFor({ timeout: LONG });
    }
    const opened = (await page.getByText("4 flagged, of which 4 have been opened; 1 not flagged.").count()) === 1;
    // The confirmation lapsed when sub-050 changed: it is asked for again, though every flagged submission has been opened.
    await pressWhenReady("Approve the reviewed set");
    await page.getByText(/confirm that you have read the submissions that are not flagged/).waitFor({ timeout: LONG });
    const askedAgain = (await rowOf("sub-003").count()) === 1;
    await page.getByRole("checkbox", { name: "I have read the submissions that are not flagged" }).check();
    await pressWhenReady("Approve the reviewed set");
    await page.getByText(/^Approved 5 submissions of 5 waiting\./).waitFor({ timeout: LONG });
    const focusKept = await page.evaluate(() => document.activeElement?.tagName === "H2" && document.activeElement.textContent === "Approve many at once");
    const nothingLeft = (await page.getByText("Nothing is waiting to be approved.").count()) === 1;
    const recorded = await page.evaluate(async (f) => {
      const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle(f)).getDirectoryHandle("feedback");
      const file = async (id: string) => JSON.parse(await (await (await d.getFileHandle(`${id}--approval.json`)).getFile()).text()).made_in_set;
      return [await file("sub-001"), await file("sub-003"), await file("sub-050")];
    }, folder);
    const recordedOk =
      JSON.stringify(recorded[0]) === JSON.stringify({ size: 100, flagged: 4, flagged_this: false, opened_this: false, read_unflagged: true }) &&
      JSON.stringify(recorded[1]) === JSON.stringify({ size: 5, flagged: 4, flagged_this: true, opened_this: true, read_unflagged: true }) &&
      JSON.stringify(recorded[2]) === JSON.stringify({ size: 5, flagged: 4, flagged_this: false, opened_this: false, read_unflagged: true });
    const parts = { counted, flagged, refused, changedHeld, partly, opened, askedAgain, focusKept, nothingLeft, recordedOk };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`approve many marked at once parts: ${JSON.stringify({ ...parts, recorded, intro: intro.map((t) => t.slice(0, 80)) })}`);
    return Object.values(parts).every(Boolean);
  });

  // Every included figure is left out of what is sent in one action, so the texts that were flagged only for their figures have nothing left to look at.
  const figuresOk = await expectStep("exclude every figure at once", async () => {
    const pdf = readFileSync(join(PACK, "figures", "report-with-figures.pdf"));
    const zip = makeZip({ "100200301 - QUILL AVERY . - report.pdf": pdf, "100200302 - PIKE JORDAN . - report.pdf": pdf });
    const ids: string[] = ["100200301", "100200302"];
    await page.evaluate(([z, ids]) => (window as unknown as { __makeSet: (a: string, b: string[], c: string) => Promise<void> }).__makeSet(z as string, ids as string[], "Figures"), [Buffer.from(zip).toString("base64"), ids] as const);
    await press("Close this workspace");
    await press("Home");
    await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });
    await press("Continue Figures");
    await page.getByRole("heading", { name: "Moderation overview" }).waitFor({ timeout: 15_000 });
    await step("Anonymisation");
    await page.getByRole("heading", { name: "Figures", level: 2 }).waitFor({ timeout: 15_000 });
    const offered = (await page.getByText(/^6 figures are included in 2 texts\./).count()) === 1;
    const flaggedFor = (await page.getByRole("row", { name: /^sub-001 / }).first().innerText()).includes("3 included figures");
    await audit("Anonymisation (figures)");
    await press("Don't send any of the figures");
    await page.getByText("Excluded 6 figures in 2 texts, so none of them will be sent to the AI.").waitFor({ timeout: 15_000 });
    const gone = await page.getByRole("heading", { name: "Figures", level: 2 }).waitFor({ state: "detached", timeout: 15_000 }).then(() => true, () => false);
    const unflagged = !(await page.getByRole("row", { name: /^sub-001 / }).first().innerText()).includes("included figure");
    // Its review says none of its figures will be sent, and not that every one is.
    await press("Review sub-001 [STUDENT_A]");
    await page.getByRole("heading", { name: "Review sub-001 [STUDENT_A]" }).waitFor({ timeout: 15_000 });
    const saysNone = (await shown(page.getByText(/^None of this text's figures will be sent to the AI/))) && (await page.getByText("Redaction can't see inside an image.").count()) === 0;
    const parts = { offered, flaggedFor, gone, unflagged, saysNone };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`exclude every figure parts: ${JSON.stringify(parts)}`);
    return Object.values(parts).every(Boolean);
  });

  // A flagged text is approved and the next flagged one opened in one press: each is read, then approved, without going back to the list.
  const nextOk = await expectStep("approve and open the next flagged text", async () => {
    const pdf = readFileSync(join(PACK, "figures", "report-with-figures.pdf"));
    const zip = makeZip({ "100200301 - QUILL AVERY . - report.pdf": pdf, "100200302 - PIKE JORDAN . - report.pdf": pdf, "100200303 - MARSH RILEY . - report.pdf": pdf });
    const ids: string[] = ["100200301", "100200302", "100200303"];
    await page.evaluate(([z, i]) => (window as unknown as { __makeSet: (a: string, b: string[], c: string) => Promise<void> }).__makeSet(z as string, i as string[], "Next"), [Buffer.from(zip).toString("base64"), ids] as const);
    await press("Close this workspace");
    await press("Home");
    await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });
    await press("Continue Next");
    await page.getByRole("heading", { name: "Moderation overview" }).waitFor({ timeout: 15_000 });
    await step("Anonymisation");
    await press("Review sub-001 [STUDENT_A]");
    await page.getByRole("heading", { name: "Review sub-001 [STUDENT_A]" }).waitFor({ timeout: 15_000 });
    const offered = (await page.getByRole("button", { name: "Approve this text and open the next flagged text", exact: true }).count()) === 1;
    // The review says why the text is flagged, and what to look for.
    const whySaid = (await shown(page.getByRole("heading", { name: "Why this text is flagged", level: 3 }))) && (await page.getByText(/^3 included figures, which are sent with the text/).count()) === 1 && (await page.getByText(/^Look at each figure below for a name/).count()) === 1;
    await audit("Anonymisation (review, with the next flagged text offered)");
    await press("Approve this text and open the next flagged text");
    await page.getByRole("heading", { name: "Review sub-002 [STUDENT_B]" }).waitFor({ timeout: 15_000 });
    const movedOn = (await heading()) === "Review sub-002 [STUDENT_B]" && (await shown(page.getByText(/^Approved sub-001 \[STUDENT_A\]: .*sub-002 \[STUDENT_B\] is shown next, to read and approve\./)));
    const approved = (await page.getByRole("row", { name: /^sub-001 / }).first().innerText()).includes("Approved");
    // Again, and on the last of them: no next, so only the plain approval is offered.
    await press("Approve this text and open the next flagged text");
    await page.getByRole("heading", { name: "Review sub-003 [STUDENT_C]" }).waitFor({ timeout: 15_000 });
    const lastHasNone = (await page.getByRole("button", { name: /and open the next flagged text$/ }).count()) === 0 && (await page.getByRole("button", { name: "Approve this text and its figures for the AI", exact: true }).count()) === 1;
    const parts = { offered, whySaid, movedOn, approved, lastHasNone };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`approve and open the next parts: ${JSON.stringify(parts)}`);
    return Object.values(parts).every(Boolean);
  });

  // The words a text holds that nothing explains are listed and highlighted in its review, and each can be dealt with there: redacted as a name or organisation, or said not to be a name.
  const wordsOk = await expectStep("unexplained words in a review", async () => {
    const students: [string, string, string][] = [
      ["100200301", "QUILL AVERY", "Quill Avery built the planner. Avery tested it with users, and Quill Avery wrote this report for the module. Quill reflected on it."],
      ["100200302", "PIKE JORDAN", "Pike Jordan built a game. Jordan tested it too, and Pike Jordan wrote this. Pike was pleased."],
      ["100200303", "MARSH RILEY", "Marsh Riley used Python with Django and Flask, then Kubernetes and Terraform for deployment. Marsh Riley wrote this. Riley tested it."],
      ["100200304", "FENN SASHA", "Fenn Sasha built a small shop. Sasha tested it, and Fenn Sasha wrote this report. Fenn enjoyed it."],
    ];
    const zip = makeZip(Object.fromEntries(students.map(([id, who, text]) => [`${id} - ${who} . - a.docx`, docx({ body: para(text) })])));
    await page.evaluate(([z, i]) => (window as unknown as { __makeSet: (a: string, b: string[], c: string) => Promise<void> }).__makeSet(z as string, i as string[], "Words"), [Buffer.from(zip).toString("base64"), students.map((x) => x[0])] as const);
    await press("Close this workspace");
    await press("Home");
    await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });
    await press("Continue Words");
    await page.getByRole("heading", { name: "Moderation overview" }).waitFor({ timeout: 15_000 });
    await step("Anonymisation");
    await press("Review sub-003 [STUDENT_C]");
    await page.getByRole("heading", { name: "Capitalised words Feedbacker doesn't know", level: 3 }).waitFor({ timeout: 15_000 });
    const listed = (await page.getByText(/5 words in this text, highlighted in it below/).count()) === 1 && (await page.getByRole("combobox", { name: /^What to do with / }).count()) === 5;
    const marked = (await page.locator("div.text mark.unknown-word").allInnerTexts()).sort().join(",") === "Django,Flask,Kubernetes,Python,Terraform";
    await audit("Anonymisation (review, with words nothing explains)");
    for (const w of ["Python", "Django", "Flask"]) await page.getByRole("combobox", { name: `What to do with ${w}`, exact: true }).selectOption("fine");
    await page.getByRole("combobox", { name: "What to do with Kubernetes", exact: true }).selectOption("organisation");
    await press("Apply these choices");
    await page.getByText(/^1 word is now redacted in every text; 3 words are no longer flagged as a possible name\./).waitFor({ timeout: 30_000 });
    // Redacted where it was, the others left as they were, and only the one word still listed: the text is no longer flagged for it.
    const text = await page.locator("div.text").innerText();
    const applied = !text.includes("Kubernetes") && text.includes("Python") && (await page.locator("div.text mark.unknown-word").allInnerTexts()).join(",") === "Terraform" && (await page.getByRole("heading", { name: "Why this text is flagged" }).count()) === 0;
    const parts = { listed, marked, applied };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`unexplained words parts: ${JSON.stringify(parts)}`);
    return Object.values(parts).every(Boolean);
  });

  // The AI's proposals are taken for a cohort of a hundred in one action, after the list is read: listed with the criteria left for the educator, refused without the confirmation,
  // recorded taken from the AI in a set (each level, and the overall mark where every criterion had a proposal), and not for the criterion with none.
  const takeOk = await expectStep("take the AI's proposals for many at once", async () => {
    const count = 100;
    const firsts = ["Avery", "Jordan", "Riley", "Casey", "Sasha", "Morgan", "Taylor", "Quinn", "Reese", "Drew"];
    const lasts = ["Quill", "Pike", "Marsh", "Rowan", "Fenn", "Hale", "Voss", "Lark", "Wren", "Blythe"];
    const files = Object.fromEntries(Array.from({ length: count }, (_, i) => [`${100200000 + i + 1} - ${firsts[i % 10].toUpperCase()} ${lasts[Math.floor(i / 10)].toUpperCase()} . - a.docx`, docx({ body: para(`Report ${i + 1}.`) })]));
    const LONG = 180_000;
    const folder = await page.evaluate(
      ([z, r, n]) => (window as unknown as { __makeProposedCohort: (a: string, b: string, c: number, d: number) => Promise<string> }).__makeProposedCohort(z as string, r as string, n as number, 25),
      [Buffer.from(makeZip(files)).toString("base64"), readFileSync(join(PACK, "rubric.csv")).toString("base64"), count] as const,
    );
    await press("Close this workspace");
    await press("Home");
    await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });
    await press("Continue Proposed cohort");
    await page.getByRole("heading", { name: "Marking overview" }).waitFor({ timeout: 15_000 });
    await page.getByRole("navigation", { name: "Marking steps" }).getByRole("button", { name: "Marking", exact: true }).click();
    await press("Show the AI's proposals for the cohort"); // the cohort's proposals are shown only when asked for
    await page.getByRole("heading", { name: "Take the AI's proposals for many at once", level: 2 }).waitFor({ timeout: 15_000 });
    await page.getByRole("table", { name: /^Each submission whose proposals can be taken/ }).waitFor({ timeout: LONG });
    const intro = await page.locator('section[aria-labelledby="take-heading"] > p').first().innerText();
    const listed = intro.startsWith("100 submissions have an AI proposal that can be taken") && intro.includes("4 submissions have a criterion the AI proposed no level for");
    const rowOf = (id: string) => page.getByRole("table", { name: /^Each submission whose proposals can be taken/ }).getByRole("row", { name: new RegExp(`^${id} `) });
    const gapShown = (await rowOf("sub-025").innerText()).includes("the AI found too little evidence") && (await rowOf("sub-001").innerText()).includes("None");
    await audit("Marking (take the AI's proposals, a hundred submissions)");
    // Not without the confirmation that the list was read.
    await page.getByRole("button", { name: "Take these proposals as my marks", exact: true }).and(page.locator(':not([aria-disabled="true"])')).waitFor({ timeout: LONG });
    await press("Take these proposals as my marks");
    await page.getByText(/confirm that you have read the proposals listed/).waitFor({ timeout: LONG });
    const refused = (await page.getByText(/^Took the proposals of/).count()) === 0;
    await page.getByRole("button", { name: "Take these proposals as my marks", exact: true }).and(page.locator(':not([aria-disabled="true"])')).waitFor({ timeout: LONG });
    await page.getByRole("checkbox", { name: /I have read these proposals/ }).check();
    await press("Take these proposals as my marks");
    await page.getByText(/^Took the proposals of 100 submissions of 100 listed, 4 of them have a criterion the AI proposed no level for\./).waitFor({ timeout: LONG });
    const focusKept = await page.evaluate(() => document.activeElement?.tagName === "H2" && document.activeElement.textContent === "Take the AI's proposals for many at once");
    const none = (await page.getByText("No submission's proposals can be taken now.").count()) === 1;
    const recorded = await page.evaluate(async (f) => {
      const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle(f)).getDirectoryHandle("judgements");
      const read = async (name: string) => JSON.parse(await (await (await d.getFileHandle(name)).getFile()).text());
      const full = await read("sub-001.json");
      const gap = await read("sub-025.json");
      const mark = await read("sub-001--mark.json");
      let gapMark = "none";
      try {
        await d.getFileHandle("sub-025--mark.json");
        gapMark = "recorded";
      } catch {
        gapMark = "none";
      }
      return { levels: full.length, set: full[0].first.taken_in_set, fromAi: full.every((j: any) => j.first.level_from_suggestion !== null), overall: mark.taken_in_set, gapLevels: gap.length, gapMark };
    }, folder);
    const recordedOk = JSON.stringify(recorded.set) === JSON.stringify({ size: 100, flagged: 4, read: true }) && recorded.fromAi && JSON.stringify(recorded.overall) === JSON.stringify({ size: 100, flagged: 4, read: true }) && recorded.levels === recorded.gapLevels + 1 && recorded.gapMark === "none";
    const parts = { listed, gapShown, refused, focusKept, none, recordedOk };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`take the proposals parts: ${JSON.stringify({ ...parts, recorded, intro: intro.slice(0, 120) })}`);
    return Object.values(parts).every(Boolean);
  });

  // When the AI proposed no level for the same criterion in every submission (what it needs may be in figures that were left out), that is said once, and each
  // provisional mark that can't be worked out says why.
  const sharedGapOk = await expectStep("take the AI's proposals when every submission has the same gap", async () => {
    const files = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`${100300000 + i + 1} - ${["AVERY", "JORDAN", "RILEY", "CASEY", "SASHA"][i]} ${["QUILL", "PIKE", "MARSH", "ROWAN", "FENN"][i]} . - a.docx`, docx({ body: para(`Report ${i + 1}.`) })]));
    const gapFolder = await page.evaluate(
      ([z, r]) => (window as unknown as { __makeProposedCohort: (a: string, b: string, c: number, d: number, e: string) => Promise<string> }).__makeProposedCohort(z as string, r as string, 5, 1, "Shared gap"),
      [Buffer.from(makeZip(files)).toString("base64"), readFileSync(join(PACK, "rubric.csv")).toString("base64")] as const,
    );
    await press("Close this workspace");
    await press("Home");
    await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });
    await press("Continue Shared gap");
    await page.getByRole("heading", { name: "Marking overview" }).waitFor({ timeout: 15_000 });
    await page.getByRole("navigation", { name: "Marking steps" }).getByRole("button", { name: "Marking", exact: true }).click();
    await press("Show the AI's proposals for the cohort");
    const table = page.getByRole("table", { name: /^Each submission whose proposals can be taken/ });
    await table.waitFor({ timeout: 60_000 });
    const intro = await page.locator('section[aria-labelledby="take-heading"] > p').first().innerText();
    const saidOnce = /Every submission listed has no proposed level for [^:]+: the AI found too little evidence/.test(intro) && !intro.includes("have a criterion the AI proposed no level for");
    const why = /Not worked out: .+ has no proposed level/.test(await table.getByRole("row", { name: /^sub-001 / }).innerText());
    // Each has a suggestion, nothing is chosen until the educator says, and one button chooses every suggestion; taken, they are recorded as accepted as suggested.
    const empty = (await page.locator('select[id^="fill-"]').evaluateAll((els) => els.map((e) => (e as HTMLSelectElement).value))).every((v) => v === "");
    const suggestedSaid = (await page.getByText(/^Suggested: .+, from the 3 other criteria, which average \d+% of their maximum\. Not from the work\./).count()) === 5;
    await press("Use the suggestions for all");
    const chosen = (await page.locator('select[id^="fill-"]').evaluateAll((els) => els.map((e) => (e as HTMLSelectElement).value))).every((v) => v !== "");
    const worked = (await table.getByRole("row", { name: /^sub-001 / }).innerText()).includes("Worked out from every level, when taken");
    await audit("Marking (take the AI's proposals, with the suggestions chosen)");
    await page.getByRole("checkbox", { name: /I have read these proposals/ }).check();
    await press("Take these proposals as my marks");
    await page.getByText(/^Took the proposals of 5 submissions of 5 listed, 5 of them have a criterion the AI proposed no level for; 5 levels accepted as suggested from the other criteria and 0 levels chosen by you were recorded for those\./).waitFor({ timeout: 60_000 });
    const recorded = await page.evaluate(async (f) => {
      const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle(f)).getDirectoryHandle("judgements");
      const read = async (name: string) => JSON.parse(await (await (await d.getFileHandle(name)).getFile()).text());
      const judgements = await read("sub-001.json");
      const accepted = judgements.filter((j: any) => j.first.level_from_other_criteria === true);
      const mark = await read("sub-001--mark.json");
      return { levels: judgements.length, accepted: accepted.length, acceptedSet: accepted[0]?.first.taken_in_set, noAi: accepted.every((j: any) => j.first.level_from_suggestion === null), overall: mark.taken_in_set };
    }, gapFolder);
    const recordedOk = recorded.levels === 4 && recorded.accepted === 1 && recorded.noAi && JSON.stringify(recorded.acceptedSet) === JSON.stringify({ size: 5, flagged: 5, read: true }) && JSON.stringify(recorded.overall) === JSON.stringify({ size: 5, flagged: 5, read: true });
    const parts = { saidOnce, why, empty, suggestedSaid, chosen, worked, recordedOk };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`shared gap parts: ${JSON.stringify({ ...parts, recorded, intro: intro.slice(0, 200) })}`);
    return Object.values(parts).every(Boolean);
  });

  // The AI's drafts of feedback are recorded for a cohort of a hundred in one action, after the list is read: every piece listed in full with the flagged ones held back (and not
  // recorded), refused without the confirmation, and each piece recorded from its draft, in a set, unopened.
  const draftsOk = await expectStep("record the AI's drafts for many at once", async () => {
    const count = 100;
    const firsts = ["Avery", "Jordan", "Riley", "Casey", "Sasha", "Morgan", "Taylor", "Quinn", "Reese", "Drew"];
    const lasts = ["Quill", "Pike", "Marsh", "Rowan", "Fenn", "Hale", "Voss", "Lark", "Wren", "Blythe"];
    const files = Object.fromEntries(Array.from({ length: count }, (_, i) => [`${100400000 + i + 1} - ${firsts[i % 10].toUpperCase()} ${lasts[Math.floor(i / 10)].toUpperCase()} . - a.docx`, docx({ body: para(`Report ${i + 1}.`) })]));
    const LONG = 180_000;
    const folder = await page.evaluate(
      ([z, r, n]) => (window as unknown as { __makeDraftedCohort: (a: string, b: string, c: number, d: number) => Promise<string> }).__makeDraftedCohort(z as string, r as string, n as number, 25),
      [Buffer.from(makeZip(files)).toString("base64"), readFileSync(join(PACK, "rubric.csv")).toString("base64"), count] as const,
    );
    await press("Close this workspace");
    await press("Home");
    await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: 15_000 });
    await press("Continue Drafted cohort");
    await page.getByRole("heading", { name: "Marking overview" }).waitFor({ timeout: 15_000 });
    await page.getByRole("navigation", { name: "Marking steps" }).getByRole("button", { name: "Feedback", exact: true }).click();
    await page.getByRole("heading", { name: "Record the AI's drafts for many at once", level: 2 }).waitFor({ timeout: 15_000 });
    await page.getByRole("table", { name: /^Each submission with drafts that can be recorded/ }).waitFor({ timeout: LONG });
    const intro = await page.locator('section[aria-labelledby="record-drafts-heading"] > p').first().innerText();
    const listed = intro.startsWith("496 pieces of feedback, in 100 submissions, have an AI draft that can be recorded") && intro.includes("4 submissions have a draft that is flagged");
    await audit("Feedback (record the AI's drafts, a hundred submissions)");
    const button = page.getByRole("button", { name: "Record these drafts as my feedback", exact: true });
    await button.and(page.locator(':not([aria-disabled="true"])')).waitFor({ timeout: LONG });
    await press("Record these drafts as my feedback");
    await page.getByText(/confirm that you have read the drafts listed/).waitFor({ timeout: LONG });
    const refused = (await page.getByText(/^Recorded \d+ pieces/).count()) === 0;
    await button.and(page.locator(':not([aria-disabled="true"])')).waitFor({ timeout: LONG });
    await page.getByRole("checkbox", { name: /I have read these drafts/ }).check();
    await press("Record these drafts as my feedback");
    await page.getByText(/^Recorded 496 pieces of feedback for 100 submissions of 100 listed; 4 of them have a flagged draft held back for you to record by hand\./).waitFor({ timeout: LONG });
    const focusKept = await page.evaluate(() => document.activeElement?.tagName === "H2" && document.activeElement.textContent === "Record the AI's drafts for many at once");
    const recorded = await page.evaluate(async (f) => {
      const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle(f)).getDirectoryHandle("feedback");
      const read = async (name: string) => JSON.parse(await (await (await d.getFileHandle(name)).getFile()).text());
      const full = await read("sub-001.json");
      const held = await read("sub-025.json");
      return { pieces: full.length, set: full[0].recorded_in_set, fromAi: full.every((x: any) => x.derived_from_ai === true && x.from_draft !== null), heldPieces: held.length };
    }, folder);
    const recordedOk = recorded.pieces === 5 && recorded.fromAi && JSON.stringify(recorded.set) === JSON.stringify({ size: 100, flagged: 4, read: true }) && recorded.heldPieces === 4;
    const parts = { listed, refused, focusKept, recordedOk };
    if (!Object.values(parts).every(Boolean)) appNotes.push(`record the drafts parts: ${JSON.stringify({ ...parts, recorded, intro: intro.slice(0, 160) })}`);
    return Object.values(parts).every(Boolean);
  });

  // The fastest ways through a cohort stay as fast as they were made, counted and not estimated. A press is one activation of a control, counted in the page as it happens
  // (a click on a button, link, summary, tick box or radio button, which a key press on it makes too, and a choice in a list), not a press that a busy screen ignored;
  // typing in a box is not a press. Two paths, each on workspaces made for it, with nothing flagged and no text edited:
  //   one student at a time, accepting the AI's proposals and drafts: marking, feedback, then approval, counted for a student in the middle of a cohort (each screen opens
  //   the next student as it goes, so only the first student of a cohort costs a press more); and
  //   the whole cohort by exception, in one action on each of the three screens, counted for a cohort of twenty (so a cohort's size can't add presses).
  // The budgets are what they are now. Raise one only on purpose, with the reason, in the same change as whatever needs the press.
  const BUDGET = {
    student: { marking: 5, feedback: 1, approval: 1 }, // each criterion's "Take the proposed level and record" (four), then the overall; "Record all and go to the next"; "Approve" (which opens the next)
    cohort: { take: 3, record: 2, approve: 2 }, // show the proposals, tick, take; tick, record; tick, approve
  };
  const pressBudgetOk = await expectStep("press budget", async () => {
    const LONG = 120_000;
    const resetPresses = () => page.evaluate(() => void ((window as unknown as { __presses: string[] }).__presses = []));
    const presses = () => page.evaluate(() => (window as unknown as { __presses: string[] }).__presses.slice());
    const firsts = ["Avery", "Jordan", "Riley", "Casey", "Sasha", "Morgan", "Taylor", "Quinn", "Reese", "Drew"];
    const lasts = ["Quill", "Pike", "Marsh", "Rowan", "Fenn", "Hale", "Voss", "Lark", "Wren", "Blythe"];
    const zipOf = (count: number) =>
      Buffer.from(
        makeZip(Object.fromEntries(Array.from({ length: count }, (_, i) => [`${100200000 + i + 1} - ${firsts[i % 10].toUpperCase()} ${lasts[Math.floor(i / 10)].toUpperCase()} . - a.docx`, docx({ body: para(`Report ${i + 1}.`) })]))),
      ).toString("base64");
    const rubric = readFileSync(join(PACK, "rubric.csv")).toString("base64");
    type Hooks = {
      __makeProposedCohort: (a: string, b: string, c: number, d: number, e: string) => Promise<string>;
      __makeDraftedCohort: (a: string, b: string, c: number, d: number, e: string) => Promise<string>;
      __makeMarkedCohort: (a: string, b: string, c: number, d: number[], e: number[], f: string) => Promise<string>;
    };
    const make = (hook: keyof Hooks, name: string, count: number) =>
      page.evaluate(
        ([h, z, r, n, nm]) => {
          const hooks = window as unknown as Hooks;
          return h === "__makeMarkedCohort" ? hooks.__makeMarkedCohort(z as string, r as string, n as number, [], [], nm as string) : hooks[h as "__makeProposedCohort"](z as string, r as string, n as number, 1000_000, nm as string);
        },
        [hook, zipOf(count), rubric, count, name] as const,
      );
    const open = async (name: string, step: string, heading: string) => {
      await press("Close this workspace");
      await press("Home");
      await page.getByRole("heading", { name: "Home", level: 1 }).waitFor({ timeout: LONG });
      await press(`Continue ${name}`);
      await page.getByRole("heading", { name: "Marking overview" }).waitFor({ timeout: LONG });
      await page.getByRole("navigation", { name: "Marking steps" }).getByRole("button", { name: step, exact: true }).click();
      await page.getByRole("heading", { name: heading, level: 1 }).waitFor({ timeout: LONG });
    };
    const ready = (name: string) => page.getByRole("button", { name, exact: true }).and(page.locator(':not([aria-disabled="true"])')).waitFor({ timeout: LONG });
    const counted: Record<string, string[]> = {};

    // One student at a time. Marking: the cohort's proposals are shown once, then each student is four criteria and the overall; the second student is counted.
    await make("__makeProposedCohort", "Budget marking", 4);
    await open("Budget marking", "Marking", "Marking");
    await press("Show the AI's proposals for the cohort");
    await page.getByRole("table", { name: /^Each submission whose proposals can be taken/ }).waitFor({ timeout: LONG });
    await press("Mark this submission");
    const markOne = async (id: string, next: string) => {
      await page.getByRole("heading", { name: new RegExp(`^Marking ${id}`) }).waitFor({ timeout: LONG });
      await resetPresses();
      for (let i = 0; i < 4; i++) {
        await page.getByRole("button", { name: /^Take the proposed level and record/ }).first().focus();
        await page.keyboard.press("Enter");
        await page.getByText(/^Recorded /).first().waitFor({ timeout: LONG });
      }
      await page.getByRole("heading", { name: new RegExp(`^Overall mark: ${id}`) }).waitFor({ timeout: LONG });
      await press(`Record and go to the next submission: ${next}`);
      return presses();
    };
    await markOne("sub-001", "sub-002 [STUDENT_B]");
    counted["a student's marking"] = await markOne("sub-002", "sub-003 [STUDENT_C]");

    // Feedback: the AI's drafts are in the boxes; all are recorded and the next student is opened in one press.
    await make("__makeDraftedCohort", "Budget feedback", 4);
    await open("Budget feedback", "Feedback", "Feedback");
    await press("Write this submission's feedback");
    const recordOne = async (id: string, next: string) => {
      await page.getByRole("heading", { name: new RegExp(`^Feedback for ${id}`) }).waitFor({ timeout: LONG });
      await ready(`Record all and go to the next submission: ${next}`);
      await resetPresses();
      await press(`Record all and go to the next submission: ${next}`);
      await page.getByRole("heading", { name: new RegExp(`^Feedback for ${next.slice(0, 7)}`) }).waitFor({ timeout: LONG });
      return presses();
    };
    await recordOne("sub-001", "sub-002 [STUDENT_B]");
    counted["a student's feedback"] = await recordOne("sub-002", "sub-003 [STUDENT_C]");

    // Approval: each student's feedback is read, and approving opens the next to be read.
    await make("__makeMarkedCohort", "Budget export", 4);
    await open("Budget export", "Export", "Export");
    await page.getByRole("button", { name: /^Read what they receive/ }).first().focus();
    await page.keyboard.press("Enter");
    const approveOne = async (id: string, next: string) => {
      await page.getByRole("button", { name: new RegExp(`^Approve\\s*: ${id} `) }).waitFor({ timeout: LONG });
      await ready(`Approve : ${id} [${id === "sub-001" ? "STUDENT_A" : "STUDENT_B"}]`).catch(() => undefined);
      await resetPresses();
      await page.getByRole("button", { name: new RegExp(`^Approve\\s*: ${id} `) }).focus();
      await page.keyboard.press("Enter");
      await page.getByRole("button", { name: new RegExp(`^Approve\\s*: ${next} `) }).waitFor({ timeout: LONG });
      return presses();
    };
    await approveOne("sub-001", "sub-002");
    counted["a student's approval"] = await approveOne("sub-002", "sub-003");

    // The whole cohort by exception, a cohort of twenty with nothing flagged: the proposals taken, the drafts recorded, the feedback approved.
    await make("__makeProposedCohort", "Budget take", 20);
    await open("Budget take", "Marking", "Marking");
    await resetPresses();
    await press("Show the AI's proposals for the cohort");
    await page.getByRole("table", { name: /^Each submission whose proposals can be taken/ }).waitFor({ timeout: LONG });
    await ready("Take these proposals as my marks");
    await page.getByRole("checkbox", { name: /I have read these proposals/ }).check();
    await press("Take these proposals as my marks");
    await page.getByText(/^Took the proposals of 20 submissions of 20 listed/).waitFor({ timeout: LONG });
    counted["a cohort's marks taken"] = await presses();

    await make("__makeDraftedCohort", "Budget record", 20);
    await open("Budget record", "Feedback", "Feedback");
    await ready("Record these drafts as my feedback");
    await resetPresses();
    await page.getByRole("checkbox", { name: /I have read these drafts/ }).check();
    await press("Record these drafts as my feedback");
    await page.getByText(/^Recorded 100 pieces of feedback for 20 submissions of 20 listed/).waitFor({ timeout: LONG });
    counted["a cohort's drafts recorded"] = await presses();

    await make("__makeMarkedCohort", "Budget approve", 20);
    await open("Budget approve", "Export", "Export");
    await page.getByRole("table", { name: /^Each submission ready to approve/ }).waitFor({ timeout: LONG });
    await ready("Approve the reviewed set");
    await resetPresses();
    await page.getByRole("checkbox", { name: "I have read the submissions that are not flagged" }).check();
    await press("Approve the reviewed set");
    await page.getByText(/^Approved 20 submissions of 20 waiting/).waitFor({ timeout: LONG });
    counted["a cohort's feedback approved"] = await presses();

    const budgets: [string, number][] = [
      ["a student's marking", BUDGET.student.marking],
      ["a student's feedback", BUDGET.student.feedback],
      ["a student's approval", BUDGET.student.approval],
      ["a cohort's marks taken", BUDGET.cohort.take],
      ["a cohort's drafts recorded", BUDGET.cohort.record],
      ["a cohort's feedback approved", BUDGET.cohort.approve],
    ];
    const over = budgets.filter(([what, budget]) => counted[what].length > budget);
    const summary = budgets.map(([what, budget]) => `${what} ${counted[what].length} of ${budget}`).join("; ");
    console.log(`    presses: ${summary}`);
    if (over.length) appNotes.push(`press budget exceeded: ${over.map(([what]) => `${what}: ${counted[what].join(" / ")}`).join("; ")}`);
    return over.length === 0;
  });
  if (!pressBudgetOk) failures++;
  console.log(`${pressBudgetOk ? "PASS" : "FAIL"} the fastest paths stay within their press budgets: a student marked, written up and approved in ${BUDGET.student.marking + BUDGET.student.feedback + BUDGET.student.approval} presses, and a cohort's marks taken, drafts recorded and feedback approved in ${BUDGET.cohort.take + BUDGET.cohort.record + BUDGET.cohort.approve}, whatever its size`);

  const focusOk = unfocused.length === 0;
  const appOk = chooserFocused && emptyOk && documentOk && requestOk && originalsOk && rubricOk && briefOk && quizOk && quizChecksOk && quizAiOk && quizMarkingOk && quizFeedbackOk && ownChecksOk && quizTextOk && quizReportOk && quizExportOk && anonymisedOk && nothingOk && reviewOk && markingOk && comparedOk && readingOk && lateRuleOk && batchOk && lockedOk && judgedOk && blindOk && overviewOk && exportOk && deleteOk && markingWorkspaceOk && moduleOk && identifiersOk && manyOk && narrowOk && setOk && feedbackSetOk && figuresOk && nextOk && wordsOk && takeOk && sharedGapOk && draftsOk && focusOk;
  if (!appOk) failures++;
  console.log(`${appOk ? "PASS" : "FAIL"} the app sets up a moderation from the keyboard: request, originals, a previewed grid rubric, the brief, anonymisation with review (real values only on request) and approval, the original marking (import, check, confirm, enter by hand) and the AI reading (plan, confirm, send), refused for a text a later rule covers until it is anonymised and approved again, and read again as a batch (sent, left, checked and collected); then reviews one submission openly, records a judgement, adapts the AI draft into its comment, compares it and records a verdict, and another blind (hidden until every criterion is judged, then revealed and revised); the overview shows each step and the agreement across the sample; then the moderation is completed, approved and exported, with a re-identified copy on confirmation; and finally the workspace is deleted, only once its exports are listed and ticked as kept and its name is typed; a module is made, its assessments added, its request document read once and its brief held once, and its marks shown at three levels; focus moves to each step's heading`);
  if (!appOk) console.log(`    agreement: ${JSON.stringify(agreed)} ${JSON.stringify(byCriterion)}`);
  if (!appOk) console.log(`    steps: ${JSON.stringify({ chooserFocused, emptyOk, documentOk, requestOk, originalsOk, rubricOk, briefOk, quizOk, quizChecksOk, quizAiOk, quizMarkingOk, quizFeedbackOk, ownChecksOk, quizTextOk, quizReportOk, quizExportOk, anonymisedOk, nothingOk, reviewOk, markingOk, comparedOk, readingOk, lateRuleOk, batchOk, lockedOk, judgedOk, blindOk, overviewOk, exportOk, deleteOk, moduleOk, identifiersOk, manyOk, narrowOk, setOk, feedbackSetOk, figuresOk, nextOk, wordsOk, takeOk, sharedGapOk, draftsOk, unfocused })}\n    ${appNotes.join("\n    ")}\n    rows: ${JSON.stringify(rows)}`);

  // If the proxy stops answering after a screen has rendered, focus moves to the error's heading.
  await page.goto(`http://127.0.0.1:${port}/app.html?health=fail`);
  await page.getByRole("heading", { name: "The proxy can't be reached" }).waitFor({ timeout: 15_000 });
  const errorFocused = (await heading()) === "The proxy can't be reached";
  if (!errorFocused) failures++;
  console.log(`${errorFocused ? "PASS" : "FAIL"} if the proxy stops answering, focus moves to the error screen's heading`);
  await audit("Proxy error");

  // WCAG 2.2 AA, as far as it can be measured, on every screen above.
  const a11yOk = a11y.length === 0;
  if (!a11yOk) failures++;
  console.log(`${a11yOk ? "PASS" : "FAIL"} every screen meets the measured WCAG 2.2 AA checks (headings, names, contrast, target size, keyboard and focus, reflow at 320 px, text spacing)`);
  for (const issue of a11y) console.log(`    ${issue}`);

  // The built app, served by the real proxy (its own process, no key), from the address it prints.
  execFileSync("npx", ["vite", "build", "--logLevel", "error"], { cwd: here, stdio: "inherit" });
  const proxyData = mkdtempSync(join(tmpdir(), "feedbacker-proxy-"));
  const proxyProcess = spawn(process.execPath, ["src/main.ts", "--port", "0", "--app", join(here, "dist"), "--data", proxyData, "--workspaces", join(proxyData, "workspaces")], {
    cwd: join(here, "..", "proxy"),
    env: { ...process.env, ANTHROPIC_API_KEY: "", FEEDBACKER_ENV: join(proxyData, "none.env") },
  });
  try {
    const address = await new Promise<string>((resolve, reject) => {
      let output = "";
      proxyProcess.stdout.on("data", (chunk) => {
        output += chunk;
        const m = /Open: (http:\/\/127\.0\.0\.1:\d+\/#token=[\w-]+)/.exec(output);
        if (m) resolve(m[1]);
      });
      proxyProcess.on("exit", () => reject(new Error(`the proxy stopped: ${output}`)));
    });
    const response = await page.goto(address);
    const csp = (await response?.headerValue("content-security-policy")) ?? "";
    await page.getByText("Proxy connected; API key not configured").waitFor({ timeout: 15_000 });
    const realOk = csp === CSP && !page.url().includes("token") && (await shown(page.getByRole("heading", { name: "Home" })));
    if (!realOk) failures++;
    console.log(`${realOk ? "PASS" : "FAIL"} the real proxy serves the built app under its CSP; the app takes the session token from the address, removes it, and reaches the proxy`);
    // The version is shown, and the app and the proxy agree on it (they are built from the same commit here).
    const versionOk = (await page.locator(".app-footer").innerText()).includes(`Feedbacker ${VERSION}.`) && !(await page.getByText(/^The proxy is version /).count());
    if (!versionOk) failures++;
    console.log(`${versionOk ? "PASS" : "FAIL"} the app shows its version (${VERSION}), the same as the proxy's`);
  } finally {
    proxyProcess.kill();
    rmSync(proxyData, { recursive: true, force: true });
  }

  // Every button press showed a response, and none was silent.
  {
    const judged = responses.filter((r) => r.verdict === "ok" || r.verdict === "SILENT");
    const silent = responses.filter((r) => r.verdict === "SILENT");
    const responseOk = silent.length === 0 && judged.length > 100;
    if (!responseOk) failures++;
    console.log(`${responseOk ? "PASS" : "FAIL"} every button press shows a response: ${judged.length} presses judged, ${silent.length} silent`);
    for (const r of silent.slice(0, 12)) console.log(`    silent: "${r.label}" on ${r.screen} (${r.where})`);
  }

  if (problems.length) {
    failures++;
    console.log(`FAIL console errors or policy violations:\n  ${problems.join("\n  ")}`);
  } else {
    console.log("PASS no console errors or policy violations");
  }
} finally {
  await browser.close();
  server.close();
  rmSync(profile, { recursive: true, force: true });
  rmSync(viewsFolder, { recursive: true, force: true });
}
process.exit(failures ? 1 : 0);
