<script lang="ts">
  import { csvRows, exportQuizMarks, exportQuizReport, exportQuizStudentFiles, loadQuizAttempts, quizMarksState, quizMarksTables, quizReportPreview, quizReportState, quizSheetPreview, quizSheetsState, type SummaryBlock, type Workspace } from "../../core/index.ts";
  import { listExports } from "../exportStep.ts";
  import { problemsOf } from "../forms.ts";
  import { asDone } from "../messages.ts";
  import { loadOverview, type Overview } from "../overview.ts";
  import type { StepState } from "../steps.ts";
  import Problems from "./Problems.svelte";
  import Status from "./Status.svelte";
  import StepScreen from "./StepScreen.svelte";
  import SummaryPreview from "./SummaryPreview.svelte";
  import Waiting from "./Waiting.svelte";

  let { workspace, step, onChanged }: { workspace: Workspace; step: StepState | undefined; onChanged: () => void | Promise<void> } = $props();

  const marking = $derived(workspace.manifest.workspace_type === "marking");
  let busy = $state(false);
  let problems: string[] = $state([]);
  let message: string | null = $state(null);
  let reidentified = $state(false); // name the students by external identifier: personal data, so confirmed each time
  let screen: StepScreen;

  type Written = "nothing" | "none" | "current" | "stale";
  let overview = $state<Overview | null>(null);
  let written = $state<{ report: Written; marks: Written; sheets: Written } | null>(null);

  // What is written, and how far the work has got, read again whenever the steps are (a mark, a decision or an export changes them).
  $effect(() => {
    void step?.status;
    void step?.reason;
    Promise.all([loadOverview(workspace), quizReportState(workspace), quizMarksState(workspace), quizSheetsState(workspace)]).then(
      ([o, report, marks, sheets]) => ((overview = o), (written = { report, marks, sheets })),
      (err) => (problems = problemsOf(err)),
    );
  });

  // The files this step writes, where they are: read again with the rest, so they are listed whenever they exist, not only just after writing.
  let files = $state<{ name: string; path: string; reidentified: boolean }[]>([]);
  const folder = $derived(`${workspace.registration.path}/exports`);
  $effect(() => {
    void step?.status;
    void step?.reason;
    listExports(workspace).then(
      (all) => (files = all.filter((f) => f.name.startsWith("quiz-"))),
      (err) => (problems = problemsOf(err)),
    );
  });

  // What would be written, to read first: the report when moderating, the marks tables, and a student's sheet.
  let preview = $state<SummaryBlock[] | null>(null);
  let students = $state<string[]>([]);
  let student = $state("");
  const table = (caption: string, csv: string): SummaryBlock => {
    const [head, ...rows] = csvRows(csv);
    return { kind: "table", caption, head, rows };
  };
  let reads = 0; // the latest read is the one shown, whatever order they finish in
  $effect(() => {
    void step?.status;
    void step?.reason;
    const chosen = student;
    const read = ++reads;
    Promise.all([marking ? Promise.resolve<SummaryBlock[]>([]) : quizReportPreview(workspace), quizMarksTables(workspace), loadQuizAttempts(workspace), chosen ? quizSheetPreview(workspace, chosen) : Promise.resolve<SummaryBlock[]>([])]).then(
      ([report, tables, attempts, sheet]) => {
        if (read !== reads) return;
        students = (attempts ?? []).map((a) => a.submission_id).sort();
        const given = written?.marks !== "nothing";
        preview = [
          ...report,
          ...(given || marking
            ? [table("Marks tables, first file: your marks for each student, a column for each question, and the total of what you have marked", tables.byStudent), table("Marks tables, second file: each mark you gave, with its comment and where it came from", tables.byResponse)]
            : []),
          ...sheet,
        ];
      },
      () => {
        if (read === reads) preview = null;
      },
    );
  });

  const q = $derived(overview?.quiz ?? null);
  const word = (state: Written | undefined, needed = true) =>
    state === "current" ? "Written, and up to date" : state === "stale" ? "Written, but out of date: something has changed since" : state === "nothing" ? (needed ? "Nothing to write yet" : "Not needed") : "Not written yet";

  async function exportEverything(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return; // the button stays enabled while busy, so focus isn't lost from it
    busy = true;
    problems = [];
    message = null;
    try {
      const wrote: string[] = [];
      // The pseudonymous files are always written: they are what the step checks. A copy with real IDs is written beside them, when asked and confirmed.
      if (!marking) {
        await exportQuizReport(workspace);
        wrote.push("the report");
      }
      if (marking || written?.marks !== "nothing") {
        await exportQuizMarks(workspace);
        wrote.push("the marks tables");
      }
      await exportQuizStudentFiles(workspace);
      wrote.push("the student sheets");
      if (reidentified) {
        if (marking || written?.marks !== "nothing") await exportQuizMarks(workspace, { reidentified: true, confirmed: true });
        await exportQuizStudentFiles(workspace, { reidentified: true, confirmed: true });
        wrote.push("a copy of the tables and sheets with real IDs (personal data)");
      }
      reidentified = false; // confirmed each time
      message = `Wrote ${wrote.join(", ")} into this workspace's exports folder: ${folder}`;
      await onChanged();
      await screen.shown();
    } catch (err) {
      problems = problemsOf(err);
    } finally {
      busy = false;
    }
  }
</script>

<StepScreen bind:this={screen} title="Export the quiz's marks and feedback" {step} optional recorded={written !== null && [written.report, written.marks, written.sheets].some((w) => w === "current" || w === "stale")} complete={step?.status === "done"} change="Write them again">
  {#snippet how()}
    <p>
      This is where the quiz leaves the workspace, once the marking and the feedback are done. {marking
        ? "It writes your marks as two tables to open in a spreadsheet (a row for each student, and a row for each mark with its comment and where it came from), and a sheet for each student with their marks and the feedback you approved."
        : "It writes the report, with your judgement at the top, your own marks as two tables if you gave any, and a sheet for each student with their marks and any feedback you approved."}
      Only marks and feedback you gave are in them, never a key, and never an AI draft you haven't approved. Students are named by submission number. You can also have a copy with their real IDs written beside them,
      which is personal data and is confirmed each time. Write them again after any change: this step shows when what it wrote is out of date.
    </p>
  {/snippet}
  {#snippet messages()}
    <Status message={message ? asDone(message) : null} />
    <Problems {problems} />
  {/snippet}
  {#snippet work()}
    {#if preview}
      <section aria-labelledby="read-heading">
        <h2 id="read-heading">Read what will be written</h2>
        <p class="hint">{marking ? "" : "The report, then "}The marks tables as the two files would hold them. Choose a student to read their sheet as it would be written now.</p>
        <label for="sheet-student">A student's sheet</label>
        <select id="sheet-student" bind:value={student}>
          <option value="">None</option>
          {#each students as id (id)}<option value={id}>{id}</option>{/each}
        </select>
        <SummaryPreview blocks={preview} />
      </section>
    {/if}
  {/snippet}
  {#snippet record()}
    <dl class="steps">
      {#if q}
        <dt>Marked</dt><dd class={q.responses && q.marked === q.responses ? "done" : "attention"}>{q.marked} of {q.responses} responses</dd>
        <dt>Feedback</dt><dd class={q.drafted && q.approved === q.drafted ? "done" : "attention"}>{q.drafted ? `${q.approved} of ${q.drafted} drafts approved` : "none drafted"}</dd>
      {/if}
      {#if written}
        {#if !marking}<dt>The report</dt><dd class={written.report === "current" ? "done" : "attention"}>{word(written.report)}</dd>{/if}
        <dt>The marks tables</dt><dd class={written.marks === "current" ? "done" : "attention"}>{word(written.marks, marking)}</dd>
        <dt>The student sheets</dt><dd class={written.sheets === "current" ? "done" : "attention"}>{word(written.sheets)}</dd>
      {/if}
    </dl>
    <p>
      Where they are: <code>{folder}</code>{files.length ? `, ${files.length} quiz file${files.length === 1 ? "" : "s"}` : "; nothing is written there yet"}.
    </p>
    {#if files.length}
      <details>
        <summary>The files</summary>
        <ul>
          {#each files as f (f.name)}<li><code>{f.name}</code>{f.reidentified ? " (holds students' real IDs: personal data)" : ""}</li>{/each}
        </ul>
      </details>
    {/if}
    {#if q && q.responses > q.marked}
      <p class="hint">{q.responses - q.marked} responses are not marked. They are left blank in the tables, and the totals count only what you marked.</p>
    {/if}
    {#if q && q.drafted > q.approved}
      <p class="hint">{q.drafted - q.approved} drafts are not approved, so they are not in the sheets.</p>
    {/if}
  {/snippet}
  {#snippet actions()}
    <form onsubmit={exportEverything}>
      <label class="check"><input type="checkbox" bind:checked={reidentified} /> Also write a copy of the tables and the sheets with the students' real IDs (e.g. A00050332) beside the others: this is personal data, so it is confirmed each time</label>
      <button type="submit" aria-disabled={busy}>{marking ? "Export the marks and the sheets" : "Export the report, the marks and the sheets"}</button>
    </form>
    <Waiting active={busy} text="Working…" />
  {/snippet}
</StepScreen>
