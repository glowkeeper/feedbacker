/** The workspace's steps: their order, each one's status, and the locks on Review and Export. */

import { expect, test } from "vitest";
import type { Overview, SubmissionRow } from "../src/app/overview.ts";
import { MARKING_STEPS, markingStates, MODERATION, moderationStates, MODERATION_STEPS, navigationFor, progressOf, progressText, statusWord, stepList, stepNumbers, type NavEntry } from "../src/app/steps.ts";

function row(id: string, fields: Partial<SubmissionRow> = {}): SubmissionRow {
  return {
    id,
    pseudonym: `[${id}]`,
    band: null,
    original: "done",
    anonymised: "done",
    approved: "done",
    marking: "done",
    markingImported: true,
    reading: "missing",
    judged: 0,
    judgedStep: "missing",
    verdict: null,
    overall: "missing",
    feedback: "missing",
    approval: "missing",
    verdictStale: false,
    review: null,
    problem: null,
    problems: { original: null, marking: null, reading: null, review: null },
    ...fields,
  };
}

function overview(submissions: SubmissionRow[], fields: Partial<Overview> = {}): Overview {
  return {
    request: { module: null, programme: null, cohortSize: null, kind: "written" },
    rubric: "done",
    kind: fields.kind !== undefined ? fields.kind : fields.request === null ? null : (fields.request?.kind ?? "written"),
    noRubric: false,
    quizText: null,
    quizReport: null,
    quizJudged: false,
    quizMarksExport: null,
    quizSheets: null,
    criteria: 4,
    rubricProblem: null,
    brief: { imported: "missing", approved: "missing", problem: null },
    quiz: { imported: "missing", attempts: 0, questions: 0, findings: 0, decided: 0, asked: false, suggestions: 0, suggestionsDecided: 0, responses: 0, marked: 0, lost: 0, drafted: 0, approved: 0, problem: null },
    submissions,
    problem: null,
    ...fields,
  };
}

const notReady = { reasons: [{ text: "sub-001 [STUDENT_A]: not reviewed yet", area: "review" as const }], current: false };
const ready = { reasons: [], current: false };

test("the steps are in working order, the rubric before the submissions, with related steps grouped", () => {
  expect(stepList(MODERATION_STEPS).map((s) => s.id)).toEqual(["overview", "request", "rubric", "brief", "quiz", "quizchecks", "quizai", "quizmarking", "quizfeedback", "quizreport", "quizexport", "originals", "marking", "anonymisation", "reading", "review", "export"]);
  const groups = MODERATION_STEPS.flatMap((e) => ("group" in e ? [[e.group, e.steps.map((s) => s.label)]] : []));
  expect(groups).toEqual([
    ["Assessment", ["Rubric", "Brief"]],
    ["Quiz", ["Quiz", "Quiz checks", "Quiz and the AI", "Quiz marking", "Quiz feedback", "Quiz report", "Quiz export"]],
    ["Submissions", ["Original files", "Original marking"]],
  ]);
});

test("in an empty workspace, Review and Export wait for the request, and nothing is started", () => {
  const states = moderationStates(overview([], { request: null, rubric: "missing", criteria: 0 }), { reasons: [{ text: "record the moderation request first", area: null }], current: false });
  expect(states.get("review")!.locked).toEqual([{ text: "Record the moderation request", goTo: "request" }]);
  expect(states.get("export")!.locked).toEqual([{ text: "Record the moderation request", goTo: "request" }]);
  expect(states.get("overview")).toMatchObject({ status: null, locked: null });
  for (const id of ["request", "rubric", "brief", "originals", "marking", "anonymisation", "reading"] as const) expect(states.get(id)).toMatchObject({ status: "missing", locked: null });
});

test("Review says what is left, each with the step where it is done", () => {
  const o = overview(
    [row("sub-001"), row("sub-002", { original: "missing", anonymised: "missing", approved: "missing", marking: "missing", markingImported: false }), row("sub-003", { approved: "missing" })],
    { rubric: "missing" },
  );
  expect(moderationStates(o, notReady).get("review")!.locked).toEqual([
    { text: "Save the source rubric", goTo: "rubric" },
    { text: "Import the original files of 1 more submission", goTo: "originals" },
    { text: "Import the original marking of 1 more submission, so that each has a marking record that loads", goTo: "marking" },
    { text: "Approve the anonymised text of 2 more submissions", goTo: "anonymisation" },
  ]);
});

test("marking imported but not confirmed doesn't lock Review, so a submission can be reviewed blind", () => {
  const states = moderationStates(overview([row("sub-001"), row("sub-002", { marking: "attention" })]), notReady);
  expect(states.get("review")!.locked).toBeNull();
  expect(states.get("marking")!.status).toBe("attention");
});

test("Export stays locked with the record's reasons until it is ready, and is done once an approval matches the workspace", () => {
  const o = overview([row("sub-001", { judgedStep: "done", judged: 4, verdict: "agree" })]);
  expect(moderationStates(o, notReady).get("export")!.locked).toEqual([{ text: "sub-001 [STUDENT_A]: not reviewed yet", goTo: "review" }]);
  expect(moderationStates(o, ready).get("export")).toMatchObject({ status: "missing", locked: null });
  expect(moderationStates(o, { reasons: [], current: true }).get("export")).toMatchObject({ status: "done", locked: null });
  expect(moderationStates(o, ready).get("review")).toMatchObject({ status: "done", locked: null });
});

test("a step locks again when the workspace changes under it", () => {
  const prepared = overview([row("sub-001"), row("sub-002")]);
  expect(moderationStates(prepared, notReady).get("review")!.locked).toBeNull();
  // Changing the rules cleared sub-002's approval.
  const changed = overview([row("sub-001"), row("sub-002", { approved: "missing" })]);
  expect(moderationStates(changed, notReady).get("review")!.locked).toEqual([{ text: "Approve the anonymised text of 1 more submission", goTo: "anonymisation" }]);
  expect(moderationStates(changed, ready).get("export")!.locked).toEqual([{ text: "Approve the anonymised text of 1 more submission", goTo: "anonymisation" }]);
});

test("statuses: done when every submission is, needing attention when some are; a brief imported is done, and approving it is Anonymisation's", () => {
  const o = overview([row("sub-001", { reading: "done", judgedStep: "attention", judged: 2 }), row("sub-002", { reading: "missing", approved: "missing" })], {
    brief: { imported: "done", approved: "missing", problem: null },
  });
  const states = moderationStates(o, notReady);
  expect(states.get("originals")!.status).toBe("done");
  expect(states.get("reading")!.status).toBe("attention");
  expect(states.get("anonymisation")!.status).toBe("attention");
  expect(states.get("brief")!.status).toBe("done"); // imported: approving it is the Anonymisation step's, which is still open (above)
  expect(states.get("review")!.status).toBe("attention");
  // A verdict given on earlier marking leaves the review needing attention.
  const stale = overview([row("sub-001", { judgedStep: "done", judged: 4, verdict: "agree", verdictStale: true })]);
  expect(moderationStates(stale, notReady).get("review")!.status).toBe("attention");
});

test("a marking record that doesn't load doesn't count as imported, so Review stays locked", () => {
  const states = moderationStates(overview([row("sub-001"), row("sub-002", { marking: "attention", markingImported: false, problem: "marking/sub-002--marker.json is not a valid marking record" })]), notReady);
  expect(states.get("review")!.locked).toEqual([{ text: "Import the original marking of 1 more submission, so that each has a marking record that loads", goTo: "marking" }]);
});

test("each of Export's reasons goes to the step where it is put right; one with no single place has no button", () => {
  const o = overview([row("sub-001"), row("sub-002", { marking: "attention" })]);
  const readiness = {
    reasons: [
      { text: "sub-001 [STUDENT_A]: still to judge: Implementation", area: "review" as const },
      { text: "sub-002 [STUDENT_B]: the marker marking isn't confirmed", area: "marking" as const },
      { text: "sub-002 [STUDENT_B]: your comments on its criteria contain something to redact", area: "anonymisation" as const },
      { text: "sub-002 [STUDENT_B]: the AI reading is of an earlier text", area: "reading" as const },
      { text: "the record doesn't validate: …", area: null },
    ],
    current: false,
  };
  expect(moderationStates(o, readiness).get("export")!.locked!.map((r) => r.goTo)).toEqual(["review", "marking", "anonymisation", "reading", null]);
});

test("a workspace's navigation comes from its type", () => {
  const ws = { manifest: { name: "w" } } as unknown as Parameters<typeof navigationFor>[0];
  expect(navigationFor(ws)).toBe(MODERATION);
  expect(MODERATION.label).toBe("Moderation steps");
  expect(MODERATION.entries).toBe(MODERATION_STEPS);
});

test("each step's reason gives its own problem, not another step's", () => {
  const broken = row("sub-001", {
    original: "attention",
    marking: "attention",
    markingImported: false,
    problem: "the original doesn't load",
    problems: { original: "the original doesn't load", marking: "the marking record doesn't load", reading: null, review: null },
  });
  const states = moderationStates(overview([broken]), notReady);
  expect(states.get("originals")!.reason).toBe("the original doesn't load");
  expect(states.get("marking")!.reason).toBe("the marking record doesn't load");
});

test("every step's status line says why, in the navigation's words", () => {
  const o = overview(
    [
      row("sub-001", { reading: "done", judgedStep: "done", judged: 4, verdict: "agree" }),
      row("sub-002", { marking: "attention", approved: "missing", anonymised: "done" }),
    ],
    { brief: { imported: "done", approved: "done", problem: null } },
  );
  const states = moderationStates(o, notReady);
  const line = (id: Parameters<typeof states.get>[0]) => `${statusWord(states.get(id))}: ${states.get(id)!.reason}`;
  expect(line("marking")).toBe("Needs attention: 2 of 2 sampled submissions imported; 1 confirmed");
  expect(line("anonymisation")).toBe("Needs attention: 2 of 3 texts approved");
  expect(line("reading")).toBe("Needs attention: 1 of 2 sampled submissions read");
  expect(states.get("review")!.reason).toBe("1 of 2 sampled submissions reviewed, with a current verdict");
  // Export: not ready, ready, then approved and current.
  expect(states.get("export")!.reason).toBe("not ready to approve yet");
  const prepared = overview([row("sub-001", { judgedStep: "done", judged: 4, verdict: "agree" })]);
  expect(moderationStates(prepared, { reasons: [], current: false }).get("export")!.reason).toBe("nothing approved yet; everything is ready for you to approve");
  expect(moderationStates(prepared, { reasons: [], current: true }).get("export")!.reason).toBe("approved, and nothing has changed since");
});

test("progress counts the required steps done, and names the next with its own reason, the same wherever it is shown", () => {
  const empty = progressOf(MODERATION_STEPS, moderationStates(overview([], { request: null, rubric: "missing" }), ready));
  expect(progressText(empty)).toBe("0 of 7 steps done. Next: Moderation request: no moderation request recorded yet.");
  // Everything up to the review is done: the next step is Review, with how many are reviewed.
  const toReview = progressOf(MODERATION_STEPS, moderationStates(overview([row("sub-001"), row("sub-002")]), notReady));
  expect(toReview).toMatchObject({ done: 5, total: 7, next: { heading: "Review" } });
  expect(progressText(toReview)).toBe("5 of 7 steps done. Next: Review: 0 of 2 sampled submissions reviewed, with a current verdict.");
});

test("a marking workspace's progress names how many are marked when marking is next", () => {
  const rows = [row("sub-001", { judgedStep: "done", overall: "done" }), row("sub-002")];
  const states = markingStates(overview(rows), { title: "Coursework 1" } as never, null);
  expect(progressText(progressOf(MARKING_STEPS, states))).toBe("4 of 7 steps done. Next: Marking: 1 of 2 submissions marked.");
});

test("a locked next step says what it waits on; optional steps aren't counted", () => {
  const states = markingStates(overview([], { rubric: "missing" }), null, null);
  const p = progressOf(MARKING_STEPS, states);
  expect(p.total).toBe(7); // the brief and the AI's proposals are optional
  expect(progressText(p)).toBe("0 of 7 steps done. Next: The assessment: no assessment recorded yet.");
});

test("once every required step is done, it says so", () => {
  const states = new Map(stepList(MODERATION_STEPS).map((s) => [s.id, { status: "done" as const, reason: null, locked: null }]));
  expect(progressText(progressOf(MODERATION_STEPS, states))).toBe("All 7 steps done.");
});

// --- What to do now ---------------------------------------------------------------------------------------

const rowsOf = (n: number, fields: Partial<SubmissionRow> | ((i: number) => Partial<SubmissionRow>) = {}) =>
  Array.from({ length: n }, (_, i) => row(`sub-${String(i + 1).padStart(3, "0")}`, typeof fields === "function" ? fields(i) : fields));
const marked = { judgedStep: "done", overall: "done" } as const;
const nextOf = (rows: SubmissionRow[], step: "mark" | "feedback" | "export") => markingStates(overview(rows), null, null).get(step)!.next ?? null;

test("on Marking, what to do now follows how many are marked, and offers the AI's proposals only when there are some", () => {
  expect(nextOf([], "mark")).toBeNull();
  expect(nextOf(rowsOf(3), "mark")!.text).toBe("Nothing is marked yet. Choose a submission below and mark it.");
  expect(nextOf(rowsOf(3, { reading: "done" }), "mark")!.text).toBe("Nothing is marked yet. Choose a submission below and mark it or show the AI's proposals for the cohort and take them in one action.");
  expect(nextOf(rowsOf(3, (i) => (i === 0 ? marked : {})), "mark")!.text).toBe("2 of 3 still need marking. Choose the next below.");
  expect(nextOf(rowsOf(3, marked), "mark")).toEqual({ text: "All 3 are marked. Feedback is next.", goTo: "feedback", goLabel: "Go to Feedback" });
});

test("on Feedback, what to do now follows how many have feedback, and says how many are not marked", () => {
  expect(nextOf(rowsOf(3), "feedback")).toBeNull(); // nothing is marked: the step is not open
  expect(nextOf(rowsOf(2, marked), "feedback")!.text).toBe("No feedback is recorded yet. Ask the AI for first drafts below (optional), then record them or write your own, one submission at a time.");
  expect(nextOf(rowsOf(3, (i) => (i === 0 ? { ...marked, feedback: "done" } : i === 1 ? marked : {})), "feedback")!.text).toBe(
    "1 of 3 have their feedback recorded; 2 still need it. Work through the list below, or record the AI's drafts for many at once. 1 submission is not marked yet.",
  );
  expect(nextOf(rowsOf(2, { ...marked, feedback: "done" }), "feedback")).toEqual({ text: "All 2 have their feedback recorded. Next, read what each student will receive and approve it.", goTo: "export", goLabel: "Go to Export" });
});

test("on Export, what to do now follows how many are ready to approve and how many are approved", () => {
  expect(nextOf(rowsOf(3), "export")!.text).toBe("Nothing is ready to approve yet: the rest still need their feedback.");
  expect(nextOf(rowsOf(3, (i) => (i === 0 ? { feedback: "done", approval: "done" } : { feedback: "done" })), "export")!.text).toBe("2 are ready to approve (1 approved so far). Read what each student will receive and approve it, or approve many at once.");
  expect(nextOf(rowsOf(1, { feedback: "done" }), "export")!.text).toBe("1 is ready to approve. Read what each student will receive and approve it, or approve many at once.");
  expect(nextOf(rowsOf(2, { feedback: "done", approval: "done" }), "export")!.text).toBe("All 2 are approved. Export them, and copy each student's marks and feedback to the marking platform.");
});

test("asking the AI about a quiz opens once a quiz is imported, and is done when each suggestion of equal credit is decided", () => {
  const ask = (quiz: Partial<Overview["quiz"]>) => moderationStates(overview([], { quiz: { imported: "done", attempts: 12, questions: 8, findings: 0, decided: 0, asked: false, suggestions: 0, suggestionsDecided: 0, responses: 0, marked: 0, lost: 0, drafted: 0, approved: 0, problem: null, ...quiz } }), ready).get("quizai")!;
  expect(moderationStates(overview([]), ready).get("quizai")).toMatchObject({ locked: [{ text: "Import the quiz", goTo: "quiz" }] });
  expect(ask({})).toMatchObject({ status: "missing", locked: null, reason: "the AI has not been asked about equal credit" });
  expect(ask({ asked: true })).toMatchObject({ status: "done", reason: "the AI found no answers that deserve equal credit" });
  expect(ask({ asked: true, suggestions: 3 })).toMatchObject({ status: "missing", reason: "0 of 3 suggestions of equal credit decided" });
  expect(ask({ asked: true, suggestions: 3, suggestionsDecided: 1 })).toMatchObject({ status: "attention" });
  expect(ask({ asked: true, suggestions: 3, suggestionsDecided: 3 })).toMatchObject({ status: "done" });
  expect(ask({ imported: "attention", problem: "quiz.json is not a valid record" })).toMatchObject({ status: "attention", reason: "quiz.json is not a valid record" });
});

test("quiz marking opens once a quiz is imported, and feedback once something is marked", () => {
  const states = (quiz: Partial<Overview["quiz"]>) => moderationStates(overview([], { quiz: { imported: "done", attempts: 12, questions: 8, findings: 0, decided: 0, asked: false, suggestions: 0, suggestionsDecided: 0, responses: 96, marked: 0, lost: 0, drafted: 0, approved: 0, problem: null, ...quiz } }), ready);
  expect(moderationStates(overview([]), ready).get("quizmarking")).toMatchObject({ locked: [{ text: "Import the quiz", goTo: "quiz" }] });
  expect(states({}).get("quizmarking")).toMatchObject({ status: "missing", reason: "0 of 96 responses marked", locked: null });
  expect(states({ marked: 10 }).get("quizmarking")).toMatchObject({ status: "attention", reason: "10 of 96 responses marked" });
  expect(states({ marked: 96 }).get("quizmarking")).toMatchObject({ status: "done" });
  expect(states({}).get("quizfeedback")).toMatchObject({ locked: [{ text: "Mark some responses", goTo: "quizmarking" }] });
  expect(states({ marked: 3 }).get("quizfeedback")).toMatchObject({ status: "missing", reason: "no feedback drafted yet", locked: null });
  expect(states({ marked: 3, lost: 3, drafted: 4, approved: 1 }).get("quizfeedback")).toMatchObject({ status: "attention", reason: "1 of 4 drafts approved" });
  expect(states({ marked: 3, lost: 3, drafted: 4, approved: 4 }).get("quizfeedback")).toMatchObject({ status: "done" });
});

test("the quiz checks open once a quiz is imported, and are done when every finding is decided", () => {
  const checks = (quiz: Partial<Overview["quiz"]>) => moderationStates(overview([], { quiz: { imported: "done", attempts: 12, questions: 8, findings: 0, decided: 0, asked: false, suggestions: 0, suggestionsDecided: 0, responses: 0, marked: 0, lost: 0, drafted: 0, approved: 0, problem: null, ...quiz } }), ready).get("quizchecks")!;
  expect(moderationStates(overview([]), ready).get("quizchecks")).toMatchObject({ locked: [{ text: "Import the quiz", goTo: "quiz" }] });
  expect(checks({})).toMatchObject({ status: "done", locked: null, reason: "the checks found nothing to look at" });
  expect(checks({ findings: 3 })).toMatchObject({ status: "missing", reason: "0 of 3 findings decided" });
  expect(checks({ findings: 3, decided: 2 })).toMatchObject({ status: "attention", reason: "2 of 3 findings decided" });
  expect(checks({ findings: 3, decided: 3 })).toMatchObject({ status: "done" });
  expect(checks({ findings: 1, decided: 0 }).reason).toBe("0 of 1 finding decided");
  expect(checks({ imported: "attention", problem: "quiz.json is not a valid record" })).toMatchObject({ status: "attention", reason: "quiz.json is not a valid record", locked: null });
});

test("a quiz's report step is done once the judgement is recorded; its export step, once everything is written and still current", () => {
  const imported = { imported: "done" as const, attempts: 12, questions: 8, findings: 0, decided: 0, asked: false, suggestions: 0, suggestionsDecided: 0, responses: 0, marked: 0, lost: 0, drafted: 0, approved: 0, problem: null };
  const states = (fields: Partial<Overview>) => moderationStates(overview([], { request: { module: null, programme: null, cohortSize: null, kind: "quiz" }, quiz: imported, ...fields }), ready);
  expect(states({ quizJudged: false }).get("quizreport")).toMatchObject({ status: "missing", required: true });
  expect(states({ quizJudged: true }).get("quizreport")).toMatchObject({ status: "done" });
  const exported = (quizReport: Overview["quizReport"], quizMarksExport: Overview["quizMarksExport"] = "nothing", quizSheets: Overview["quizSheets"] = "none") => states({ quizReport, quizMarksExport, quizSheets }).get("quizexport");
  expect(exported("none")).toMatchObject({ status: "missing", required: true });
  expect(exported("stale")).toMatchObject({ status: "attention" });
  expect(exported("current")).toMatchObject({ status: "done" });
  expect(exported("current", "stale")).toMatchObject({ status: "attention" }); // marks given since the tables were written
  expect(exported("current", "current", "stale")).toMatchObject({ status: "attention" });
  expect(exported("current", "none")).toMatchObject({ status: "attention", reason: expect.stringContaining("the marks tables") });
});

test("an online quiz hides the written-work steps, written work hides the quiz steps, and a request not yet recorded hides neither", () => {
  const hidden = (states: ReturnType<typeof moderationStates>) => [...states].filter(([, s]) => s.hidden).map(([id]) => id);
  const quiz = moderationStates(overview([], { request: { module: null, programme: null, cohortSize: null, kind: "quiz" } }), ready);
  expect(hidden(quiz)).toEqual(["originals", "marking", "reading", "review", "export"]);
  const written = moderationStates(overview([]), ready);
  expect(hidden(written)).toEqual(["quiz", "quizchecks", "quizreport", "quizexport", "quizai", "quizmarking", "quizfeedback"]);
  expect(hidden(moderationStates(overview([], { request: null }), ready))).toEqual([]);
});

test("marking a quiz shows the quiz's tabs and not the cohort's written-work steps, and marking written work shows the reverse", () => {
  const hidden = (states: ReturnType<typeof markingStates>) => [...states].filter(([, s]) => s.hidden).map(([id]) => id);
  const quiz = markingStates(overview([], { request: null, kind: "quiz" }), { title: "In-class test" } as never, null);
  expect(hidden(quiz)).toEqual(["cohort", "reading", "mark", "feedback", "export"]);
  expect(quiz.get("quiz")!.required).toBe(true);
  expect(quiz.get("quizmarking")!.required).toBe(true);
  const written = markingStates(overview([], { request: null, kind: "written" }), { title: "Coursework" } as never, null);
  expect(hidden(written)).toEqual(["quiz", "quizchecks", "quizai", "quizmarking", "quizfeedback", "quizexport"]);
  // Until the kind is said, only the steps every kind shares show.
  const unsaid = markingStates(overview([], { request: null, kind: null }), null, null);
  expect([...unsaid].filter(([, s]) => !s.hidden).map(([id]) => id)).toEqual(["overview", "assessment", "rubric", "brief"]);
});

test("a quiz marked is exported when the marks tables and the sheets are both written and current, and the feedback and export steps are required", () => {
  const imported = { imported: "done" as const, attempts: 12, questions: 8, findings: 0, decided: 0, asked: false, suggestions: 0, suggestionsDecided: 0, responses: 10, marked: 10, lost: 10, drafted: 10, approved: 10, problem: null };
  const states = (fields: Partial<Overview>) => markingStates(overview([], { request: null, kind: "quiz", quiz: imported, ...fields }), { title: "Test" } as never, null);
  for (const id of ["quiz", "quizchecks", "quizmarking", "quizfeedback", "quizexport"] as const) expect(states({}).get(id)!.required).toBe(true);
  expect(states({}).get("quizai")!.required).not.toBe(true);
  expect(states({ quizMarksExport: "none", quizSheets: "none" }).get("quizexport")).toMatchObject({ status: "missing" });
  expect(states({ quizMarksExport: "current", quizSheets: "none" }).get("quizexport")).toMatchObject({ status: "attention" });
  expect(states({ quizMarksExport: "current", quizSheets: "current" }).get("quizexport")).toMatchObject({ status: "done" });
  expect(states({ quizMarksExport: "current", quizSheets: "stale" }).get("quizexport")).toMatchObject({ status: "attention" });
});

test("a quiz's tabs are numbered from 1, and any other assessment numbers its steps after the overview", () => {
  const ids = (entries: NavEntry[]) => [...stepNumbers(entries)].map(([id, n]) => `${n}:${id}`);
  expect(ids(MARKING_STEPS.filter((e) => "step" in e || e.tabs))).toEqual(["1:quiz", "2:quizchecks", "3:quizai", "4:quizmarking", "5:quizfeedback", "6:quizexport"]);
  const written = MARKING_STEPS.flatMap((e): NavEntry[] => ("step" in e ? [e] : e.tabs ? [] : [e]));
  expect(ids(written)[0]).toBe("1:assessment");
  expect(ids(written).at(-1)).toMatch(/:export$/);
});

test("feedback is done when every response is marked and none lost marks, since there is none to write", () => {
  const quiz = { imported: "done" as const, attempts: 3, questions: 2, findings: 0, decided: 0, asked: false, suggestions: 0, suggestionsDecided: 0, responses: 6, marked: 6, lost: 0, drafted: 0, approved: 0, problem: null };
  const feedback = (fields: Partial<typeof quiz>) => markingStates(overview([], { request: null, kind: "quiz", quiz: { ...quiz, ...fields } }), { title: "Test" } as never, null).get("quizfeedback");
  expect(feedback({})).toMatchObject({ status: "done" });
  expect(feedback({ lost: 2 })).toMatchObject({ status: "missing", reason: "no feedback drafted yet" });
  expect(feedback({ marked: 4 })).toMatchObject({ status: "missing" }); // not every response is marked yet
});
