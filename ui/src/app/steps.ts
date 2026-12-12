/**
 * The workspace's steps: their order and grouping in the navigation,
 * each one's status, and the locks on Review and Export. A workspace's type
 * supplies its step list; moderation is the only one so far. Everything is
 * worked out from the overview and the record's readiness, as the workspace
 * is now, so a step that becomes unready locks again and says why.
 */

import { loadAssessment, type AssessmentDetails, type RecordArea, type RecordProblem, type Workspace } from "../core/index.ts";
import { loadExportState } from "./exportStep.ts";
import { loadOverview, type Overview, type Step } from "./overview.ts";

export type StepId = "overview" | "request" | "assessment" | "cohort" | "rubric" | "brief" | "quiz" | "quizchecks" | "quizai" | "quizmarking" | "quizfeedback" | "originals" | "marking" | "anonymisation" | "reading" | "review" | "mark" | "feedback" | "export";

export interface StepDef {
  id: StepId;
  label: string; // its name in the navigation
  heading: string; // its screen's heading, which is also the page title (WCAG 2.4.2)
  optional?: boolean;
}

/** A step on its own, or a named group of steps that belong together. */
export type NavEntry = { step: StepDef } | { group: string; steps: StepDef[] };

/** Moderation, in working order. The rubric comes before the submissions: importing the original marking maps the marker's criteria onto it. */
export const MODERATION_STEPS: NavEntry[] = [
  { step: { id: "overview", label: "Overview", heading: "Moderation overview" } },
  { step: { id: "request", label: "Request", heading: "Moderation request" } },
  {
    group: "Assessment",
    steps: [
      { id: "rubric", label: "Rubric", heading: "Source rubric" },
      { id: "brief", label: "Brief", heading: "Assessment brief", optional: true },
      { id: "quiz", label: "Quiz", heading: "Online quiz", optional: true },
      { id: "quizchecks", label: "Quiz checks", heading: "Checks on the quiz's marking", optional: true },
      { id: "quizai", label: "Quiz and the AI", heading: "Asking the AI about the quiz", optional: true },
      { id: "quizmarking", label: "Quiz marking", heading: "Marking the quiz", optional: true },
      { id: "quizfeedback", label: "Quiz feedback", heading: "Feedback on the quiz", optional: true },
    ],
  },
  {
    group: "Submissions",
    steps: [
      { id: "originals", label: "Original files", heading: "Original submissions" },
      { id: "marking", label: "Original marking", heading: "Original marking" },
    ],
  },
  { step: { id: "anonymisation", label: "Anonymisation", heading: "Anonymisation" } },
  { step: { id: "reading", label: "AI reading", heading: "AI reading", optional: true } },
  { step: { id: "review", label: "Review", heading: "Review" } },
  { step: { id: "export", label: "Export", heading: "Export" } },
];

export const stepList = (entries: NavEntry[]): StepDef[] => entries.flatMap((e) => ("step" in e ? [e.step] : e.steps));

/** Something still to do before a locked step opens, and the step where it is done (if there is one place). */
export interface Reason {
  text: string;
  goTo: StepId | null;
}

/** What to do now on a step's screen: a sentence, and where to go when the next thing is on another step. */
export interface Next {
  text: string;
  goTo: StepId | null;
  goLabel: string | null; // "Go to Export"
}

export interface StepState {
  status: Step | null; // null for a step with nothing to finish (the overview)
  reason: string | null; // why it has that status, in a few words, as its screen says it
  locked: Reason[] | null; // why it can't be opened yet; null when it can
  next?: Next | null; // what to do now, in words that follow where the work has got to; none when there is nothing to say
}

const WORDS: Record<Step, string> = { done: "Done", attention: "Needs attention", missing: "Not started" };

/** A step's status in a word, as the navigation and its screen both say it; null for a step with no status. */
export function statusWord(state: StepState | undefined, optional = false): string | null {
  if (!state) return null;
  if (state.locked) return "Locked";
  if (state.status === null) return null;
  return state.status === "missing" && optional ? "Optional" : WORDS[state.status];
}

/** What the Export step's readiness says: why the record can't be approved yet (each with where it is put right), and whether an approval matches the workspace. */
export interface Readiness {
  reasons: RecordProblem[];
  current: boolean;
}

/** The step where each part of the record is put right. */
const AREA_STEP: Record<RecordArea, StepId> = { rubric: "rubric", anonymisation: "anonymisation", marking: "marking", review: "review", reading: "reading" };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Done when every one is done, not started when none has begun, and needing attention otherwise. */
function across(steps: Step[]): Step {
  if (steps.length && steps.every((s) => s === "done")) return "done";
  if (steps.every((s) => s === "missing")) return "missing";
  return "attention";
}

/** What Review needs: the request and rubric, and every sampled submission's original, approved text and imported marking. */
function reviewReasons(o: Overview): Reason[] {
  const reasons: Reason[] = [];
  if (!o.request) return [{ text: "Record the moderation request", goTo: "request" }];
  if (o.rubric !== "done") reasons.push({ text: o.rubric === "attention" ? "Fix the source rubric, which doesn't load" : "Save the source rubric", goTo: "rubric" });
  const rows = o.submissions;
  const originals = rows.filter((r) => r.original !== "done").length;
  // Marking needs a record that loads, not a confirmed one: a submission reviewed blind keeps its marking unconfirmed until the reveal.
  const marking = rows.filter((r) => !r.markingImported).length;
  const approved = rows.filter((r) => r.approved !== "done").length;
  if (originals) reasons.push({ text: `Import the original files of ${plural(originals, "more submission", "more submissions")}`, goTo: "originals" });
  if (marking) reasons.push({ text: `Import the original marking of ${plural(marking, "more submission", "more submissions")}, so that each has a marking record that loads`, goTo: "marking" });
  if (approved) reasons.push({ text: `Approve the anonymised text of ${plural(approved, "more submission", "more submissions")}`, goTo: "anonymisation" });
  return reasons;
}

/** "k of n <things> <done>", for a reason. */
const ofAll = (k: number, n: number, things: string, done: string) => `${k} of ${n} ${things} ${done}`;

/** The quiz step: optional, since most assessments are not an online quiz. */
function quizState(o: Overview): StepState {
  const q = o.quiz;
  return {
    status: q.imported,
    reason: q.problem ?? (q.imported === "missing" ? "no quiz imported; it is optional, for an assessment that is an online quiz" : `${plural(q.attempts, "attempt", "attempts")}, ${plural(q.questions, "question", "questions")}`),
    locked: null,
  };
}

/** The checks on a quiz's marking: they open once a quiz is imported, and are done when each finding has been decided (or there are none). */
function quizChecksState(o: Overview): StepState {
  const { imported, findings, decided } = o.quiz;
  if (imported === "attention") return { status: "attention", reason: o.quiz.problem, locked: null };
  if (imported !== "done") return { status: "missing", reason: null, locked: [{ text: "Import the quiz", goTo: "quiz" }] };
  if (!findings) return { status: "done", reason: "the checks found nothing to look at", locked: null };
  return { status: decided === findings ? "done" : decided ? "attention" : "missing", reason: `${decided} of ${plural(findings, "finding", "findings")} decided`, locked: null };
}

/** Asking the AI about a quiz: it opens once a quiz is imported, and is done when each suggestion of equal credit has been decided; asking is the educator's choice. */
function quizAiState(o: Overview): StepState {
  const { imported, asked, suggestions, suggestionsDecided } = o.quiz;
  if (imported === "attention") return { status: "attention", reason: o.quiz.problem, locked: null };
  if (imported !== "done") return { status: "missing", reason: null, locked: [{ text: "Import the quiz", goTo: "quiz" }] };
  if (!asked) return { status: "missing", reason: "the AI has not been asked about equal credit", locked: null };
  if (!suggestions) return { status: "done", reason: "the AI found no answers that deserve equal credit", locked: null };
  return { status: suggestionsDecided === suggestions ? "done" : suggestionsDecided ? "attention" : "missing", reason: `${suggestionsDecided} of ${plural(suggestions, "suggestion", "suggestions")} of equal credit decided`, locked: null };
}

/** Marking a quiz: it opens once a quiz is imported, and is done when every response has the educator's mark. */
function quizMarkingState(o: Overview): StepState {
  const { imported, responses, marked } = o.quiz;
  if (imported === "attention") return { status: "attention", reason: o.quiz.problem, locked: null };
  if (imported !== "done") return { status: "missing", reason: null, locked: [{ text: "Import the quiz", goTo: "quiz" }] };
  return { status: responses && marked >= responses ? "done" : marked ? "attention" : "missing", reason: `${marked} of ${plural(responses, "response", "responses")} marked`, locked: null };
}

/** Feedback on a quiz is written for the marks the educator gave, so it opens once some are given; it is done when every draft is approved. */
function quizFeedbackState(o: Overview): StepState {
  const { imported, marked, drafted, approved } = o.quiz;
  if (imported === "attention") return { status: "attention", reason: o.quiz.problem, locked: null };
  if (imported !== "done") return { status: "missing", reason: null, locked: [{ text: "Import the quiz", goTo: "quiz" }] };
  if (!marked) return { status: "missing", reason: null, locked: [{ text: "Mark some responses", goTo: "quizmarking" }] };
  if (!drafted) return { status: "missing", reason: "no feedback drafted yet", locked: null };
  return { status: approved === drafted ? "done" : approved ? "attention" : "missing", reason: `${approved} of ${plural(drafted, "draft", "drafts")} approved`, locked: null };
}

/** Each step's status, why, and whether it is locked, from the workspace as it is now. */
export function moderationStates(o: Overview, readiness: Readiness): Map<StepId, StepState> {
  const rows = o.submissions;
  const n = rows.length;
  const count = (test: (r: (typeof rows)[number]) => boolean) => rows.filter(test).length;
  const open = (status: Step | null, reason: string | null): StepState => ({ status, reason, locked: null });
  // Each step's reason gives that step's own problem, never another's (a submission can have several).
  const problemOf = (step: keyof (typeof rows)[number]["problems"]) => rows.find((r) => r.problems[step])?.problems[step] ?? null;
  // Imported is done, as for the submissions: anonymising and approving the brief is the Anonymisation step's, which counts it with the submissions' texts.
  const brief: Step = o.brief.imported;
  const anonymised: Step[] = rows.map((r) => (r.approved === "done" ? "done" : r.anonymised === "done" ? "attention" : "missing"));
  if (o.brief.imported === "done") anonymised.push(o.brief.approved === "done" ? "done" : "attention");
  const reviewed: Step[] = rows.map((r) => (r.judgedStep === "done" && r.verdict && !r.verdictStale ? "done" : r.judgedStep === "missing" && !r.verdict ? "missing" : "attention"));
  const toReview = reviewReasons(o);
  const toExport = toReview.length ? toReview : readiness.reasons.map((r) => ({ text: r.text, goTo: r.area ? AREA_STEP[r.area] : null }));
  const originals: Step = n ? across(rows.map((r) => r.original)) : "missing";
  const marking: Step = n ? across(rows.map((r) => r.marking)) : "missing";
  const texts = n + (o.brief.imported === "done" ? 1 : 0);
  const approvedTexts = count((r) => r.approved === "done") + (o.brief.approved === "done" ? 1 : 0);
  return new Map<StepId, StepState>([
    ["overview", open(null, null)],
    [
      "request",
      open(
        o.problem ? "attention" : o.request ? "done" : "missing",
        o.problem ?? (o.request ? `${plural(n, "sampled submission", "sampled submissions")}${o.request.module ? `, ${o.request.module}` : ""}` : "no moderation request recorded yet"),
      ),
    ],
    [
      "rubric",
      open(o.rubric, o.rubric === "done" ? `${plural(o.criteria, "criterion", "criteria")}` : o.rubric === "attention" ? (o.rubricProblem ?? "the rubric doesn't load") : "no source rubric saved yet"),
    ],
    [
      "brief",
      open(
        brief,
        o.brief.problem ??
          (o.brief.imported === "missing"
            ? "no brief imported; it is optional, but the AI reading and your review use it"
            : "imported"),
      ),
    ],
    ["quiz", quizState(o)],
    ["quizchecks", quizChecksState(o)],
    ["quizai", quizAiState(o)],
    ["quizmarking", quizMarkingState(o)],
    ["quizfeedback", quizFeedbackState(o)],
    [
      "originals",
      open(
        originals,
        !n ? "record the moderation request first" : (problemOf("original") ?? ofAll(count((r) => r.original === "done"), n, "sampled submissions", "imported")),
      ),
    ],
    [
      "marking",
      open(
        marking,
        !n
          ? "record the moderation request first"
          : (problemOf("marking") ??
            `${ofAll(count((r) => r.markingImported), n, "sampled submissions", "imported")}; ${count((r) => r.marking === "done")} confirmed`),
      ),
    ],
    // The brief can be anonymised before the request is recorded, so the step counts whatever texts there are.
    ["anonymisation", texts ? open(across(anonymised), ofAll(approvedTexts, texts, "texts", "approved")) : open("missing", "record the moderation request first")],
    ["reading", open(n ? across(rows.map((r) => r.reading)) : "missing", !n ? "record the moderation request first" : ofAll(count((r) => r.reading === "done"), n, "sampled submissions", "read"))],
    ["review", { status: n ? across(reviewed) : "missing", reason: n ? ofAll(reviewed.filter((s) => s === "done").length, n, "sampled submissions", "reviewed, with a current verdict") : null, locked: toReview.length ? toReview : null }],
    ["export", { status: readiness.current ? "done" : "missing", reason: readiness.current ? "approved, and nothing has changed since" : toExport.length ? "not ready to approve yet" : "nothing approved yet; everything is ready for you to approve", locked: toExport.length ? toExport : null }],
  ]);
}

/** A workspace type's navigation: its steps, what the navigation is called, and how each step's state is read from the workspace. */
export interface Navigation {
  label: string;
  entries: NavEntry[];
  states: (ws: Workspace) => Promise<Map<StepId, StepState>>;
}

export const MODERATION: Navigation = {
  label: "Moderation steps",
  entries: MODERATION_STEPS,
  states: async (ws) => {
    const [overview, readiness] = await Promise.all([loadOverview(ws), loadExportState(ws)]);
    return moderationStates(overview, readiness);
  },
};

/**
 * Marking, in working order: so far, what the assessment is and what it is marked against, the cohort's submissions
 * and their anonymisation, the AI's proposals, and the educator's marking. Feedback and export join as they are built,
 * so no step leads nowhere.
 */
export const MARKING_STEPS: NavEntry[] = [
  { step: { id: "overview", label: "Overview", heading: "Marking overview" } },
  {
    group: "Assessment",
    steps: [
      { id: "assessment", label: "Details", heading: "The assessment" },
      { id: "rubric", label: "Rubric", heading: "Source rubric" },
      { id: "brief", label: "Brief", heading: "Assessment brief", optional: true },
      { id: "quiz", label: "Quiz", heading: "Online quiz", optional: true },
      { id: "quizchecks", label: "Quiz checks", heading: "Checks on the quiz's marking", optional: true },
      { id: "quizai", label: "Quiz and the AI", heading: "Asking the AI about the quiz", optional: true },
      { id: "quizmarking", label: "Quiz marking", heading: "Marking the quiz", optional: true },
      { id: "quizfeedback", label: "Quiz feedback", heading: "Feedback on the quiz", optional: true },
    ],
  },
  { step: { id: "cohort", label: "Submissions", heading: "The cohort's submissions" } },
  { step: { id: "anonymisation", label: "Anonymisation", heading: "Anonymisation" } },
  { step: { id: "reading", label: "AI proposals", heading: "AI proposals", optional: true } },
  { step: { id: "mark", label: "Marking", heading: "Marking" } },
  { step: { id: "feedback", label: "Feedback", heading: "Feedback" } },
  { step: { id: "export", label: "Export", heading: "Export" } },
];

/** What Marking needs: the rubric, and at least one submission whose anonymised text is approved (the rest can follow). */
function markReasons(o: Overview): Reason[] {
  const reasons: Reason[] = [];
  if (o.rubric !== "done") reasons.push({ text: o.rubric === "attention" ? "Fix the source rubric, which doesn't load" : "Save the source rubric", goTo: "rubric" });
  if (!o.submissions.length) reasons.push({ text: "Import the cohort's submissions", goTo: "cohort" });
  else if (!o.submissions.some((r) => r.approved === "done")) reasons.push({ text: "Approve the anonymised text of at least one submission", goTo: "anonymisation" });
  return reasons;
}

const goTo = (step: StepId, label: string): Pick<Next, "goTo" | "goLabel"> => ({ goTo: step, goLabel: `Go to ${label}` });
const stay: Pick<Next, "goTo" | "goLabel"> = { goTo: null, goLabel: null };
const submissions = (n: number) => `${n} ${n === 1 ? "submission" : "submissions"}`;

/** What to do now on Marking, from how many submissions are marked, and whether the AI has proposed levels for any. */
export function markNext(n: number, marked: number, proposed: number): Next | null {
  if (!n) return null;
  if (marked === n) return { text: `All ${n} are marked. Feedback is next.`, ...goTo("feedback", "Feedback") };
  const aiHelp = proposed ? " or show the AI's proposals for the cohort and take them in one action" : "";
  if (!marked) return { text: `Nothing is marked yet. Choose a submission below and mark it${aiHelp}.`, ...stay };
  return { text: `${n - marked} of ${n} still need marking. Choose the next below${aiHelp}.`, ...stay };
}

/** What to do now on Feedback, from how many are marked and how many have their feedback recorded. */
export function feedbackNext(n: number, marked: number, withFeedback: number): Next | null {
  if (!n || !marked) return null;
  if (withFeedback === n) return { text: `All ${n} have their feedback recorded. Next, read what each student will receive and approve it.`, ...goTo("export", "Export") };
  const unmarked = marked < n ? ` ${submissions(n - marked)} ${n - marked === 1 ? "is" : "are"} not marked yet.` : "";
  if (!withFeedback) return { text: `No feedback is recorded yet. Ask the AI for first drafts below (optional), then record them or write your own, one submission at a time.${unmarked}`, ...stay };
  return { text: `${withFeedback} of ${n} have their feedback recorded; ${n - withFeedback} still need it. Work through the list below, or record the AI's drafts for many at once.${unmarked}`, ...stay };
}

/** What to do now on Export, from how many are approved and how many are ready to be. */
export function exportNext(n: number, approved: number, ready: number): Next | null {
  if (!n) return null;
  if (approved === n) return { text: `All ${n} are approved. Export them, and copy each student's marks and feedback to the marking platform.`, ...stay };
  if (ready) return { text: `${ready} ${ready === 1 ? "is" : "are"} ready to approve${approved ? ` (${approved} approved so far)` : ""}. Read what each student will receive and approve it, or approve many at once.`, ...stay };
  return { text: "Nothing is ready to approve yet: the rest still need their feedback.", ...goTo("feedback", "Feedback") };
}

/** A marking workspace's steps: the assessment's details, then the rubric, brief and anonymisation as in moderation, from the cohort. */
export function markingStates(o: Overview, assessment: AssessmentDetails | null, assessmentProblem: string | null): Map<StepId, StepState> {
  const shared = moderationStates(o, { reasons: [], current: false }); // the rubric, the brief and anonymisation work as in moderation
  const rows = o.submissions;
  const n = rows.length;
  const open = (status: Step | null, reason: string | null): StepState => ({ status, reason, locked: null });
  const imported = rows.filter((r) => r.original === "done").length;
  const cohort = o.problem
    ? open("attention", o.problem)
    : n
      ? open(across(rows.map((r) => r.original)), rows.find((r) => r.problems.original)?.problems.original ?? `${plural(imported, "submission", "submissions")} imported`)
      : open("missing", "no submissions imported yet");
  const anonymisation = n || o.brief.imported === "done" ? shared.get("anonymisation")! : open("missing", "import the cohort's submissions first");
  const proposed = rows.filter((r) => r.reading === "done").length;
  const reading = n
    ? open(across(rows.map((r) => r.reading)), rows.find((r) => r.problems.reading)?.problems.reading ?? `${proposed} of ${n} submissions have proposals`)
    : open("missing", "import the cohort's submissions first");
  // Marked: a current level for every criterion, and a current overall mark.
  const marked: Step[] = rows.map((r) => (r.judgedStep === "done" && r.overall === "done" ? "done" : r.judgedStep === "missing" && r.overall === "missing" ? "missing" : "attention"));
  const toMark = markReasons(o);
  // Feedback is drafted from marking: it opens once a submission is marked (every criterion and the overall mark).
  const fullyMarked = marked.filter((m) => m === "done").length;
  const withFeedback = rows.filter((r) => r.feedback === "done").length;
  // Export: each submission approved on exactly what its student receives; it opens once one has its feedback.
  const approvedNow = rows.filter((r) => r.approval === "done").length;
  const exportState: StepState = {
    status: n ? across(rows.map((r) => r.approval)) : "missing",
    reason: n ? `${approvedNow} of ${n} submissions approved` : null,
    locked: rows.some((r) => r.feedback === "done") ? null : [{ text: "Give at least one submission its feedback: every criterion and the overall, with any flags accepted", goTo: "feedback" }],
    next: exportNext(n, approvedNow, rows.filter((r) => r.feedback === "done" && r.approval !== "done").length),
  };
  const feedback: StepState = {
    status: n ? across(rows.map((r) => r.feedback)) : "missing",
    reason: n ? `${withFeedback} of ${n} submissions have feedback` : null,
    locked: toMark.length ? toMark : fullyMarked ? null : [{ text: "Mark at least one submission: a level for every criterion, and the overall mark", goTo: "mark" }],
    next: feedbackNext(n, fullyMarked, withFeedback),
  };
  const mark: StepState = {
    status: n ? across(marked) : "missing",
    reason: n ? `${marked.filter((m) => m === "done").length} of ${n} submissions marked` : null,
    locked: toMark.length ? toMark : null,
    next: markNext(n, fullyMarked, proposed),
  };
  return new Map<StepId, StepState>([
    ["overview", open(null, null)],
    ["assessment", open(assessmentProblem ? "attention" : assessment ? "done" : "missing", assessmentProblem ?? (assessment ? assessment.title : "no assessment recorded yet"))],
    ["rubric", shared.get("rubric")!],
    ["quiz", quizState(o)],
    ["quizchecks", quizChecksState(o)],
    ["quizai", quizAiState(o)],
    ["quizmarking", quizMarkingState(o)],
    ["quizfeedback", quizFeedbackState(o)],
    ["brief", o.brief.imported === "missing" ? open("missing", "no brief imported; it is optional, but the AI's suggestions use it") : shared.get("brief")!],
    ["cohort", cohort],
    ["anonymisation", anonymisation],
    ["reading", reading],
    ["mark", mark],
    ["feedback", feedback],
    ["export", exportState],
  ]);
}

export const MARKING: Navigation = {
  label: "Marking steps",
  entries: MARKING_STEPS,
  states: async (ws) => {
    let assessment: AssessmentDetails | null = null;
    let problem: string | null = null;
    try {
      assessment = await loadAssessment(ws);
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    }
    return markingStates(await loadOverview(ws), assessment, problem);
  },
};

/** The navigation for a workspace, by its type. */
export const navigationFor = (ws: Workspace): Navigation => (ws.manifest.workspace_type === "marking" ? MARKING : MODERATION);

/** How far a workspace has got: its required steps done, and the next one to do, as the home screen and the overview both say it. */
export interface Progress {
  done: number;
  total: number;
  /** The first required step not yet done, with why (its own reason, or what it waits on); null once every one is done. */
  next: { heading: string; reason: string | null } | null;
}

/** A workspace's progress, from its steps' states: optional steps (and the overview) aren't counted. */
export function progressOf(entries: NavEntry[], states: Map<StepId, StepState>): Progress {
  const required = stepList(entries).filter((s) => s.id !== "overview" && !s.optional);
  const done = required.filter((s) => states.get(s.id)?.status === "done" && !states.get(s.id)?.locked).length;
  const first = required.find((s) => !(states.get(s.id)?.status === "done" && !states.get(s.id)?.locked));
  if (!first) return { done, total: required.length, next: null };
  const state = states.get(first.id);
  return { done, total: required.length, next: { heading: first.heading, reason: state?.locked?.[0]?.text ?? state?.reason ?? null } };
}

/** Progress in a sentence: "3 of 8 steps done. Next: Marking: 12 of 40 submissions marked." */
export function progressText(p: Progress): string {
  if (!p.next) return `All ${p.total} steps done.`;
  return `${p.done} of ${p.total} steps done. Next: ${p.next.heading}${p.next.reason ? `: ${p.next.reason}` : ""}.`;
}
