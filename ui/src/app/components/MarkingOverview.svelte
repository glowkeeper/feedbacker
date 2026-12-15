<script lang="ts">
  import { loadAssessment, recordAssessment, type AssessmentDetails, type Workspace } from "../../core/index.ts";
  import { loadOverview, type Overview } from "../overview.ts";
  import Status from "./Status.svelte";
  import { asFailed } from "../messages.ts";
  import StepScreen from "./StepScreen.svelte";

  /** How far the workspace has got, in the words the home screen uses (null while it is read). */
  let { workspace, progress = null, onChanged = () => {} }: { workspace: Workspace; progress?: string | null; onChanged?: () => void | Promise<void> } = $props();

  let assessment = $state<AssessmentDetails | null>(null);
  let overview = $state<Overview | null>(null);
  let problem: string | null = $state(null);
  let read = $state(false);

  // The first thing to say: what is being marked, and its title; the rest of the workspace follows from the kind.
  let title = $state("");
  let kind: "written" | "quiz" = $state("written");
  let busy = $state(false);
  let formProblem: string | null = $state(null);
  async function load() {
    const [a, o] = await Promise.all([loadAssessment(workspace), loadOverview(workspace)]);
    assessment = a;
    overview = o;
    read = true;
  }
  async function begin(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    busy = true;
    formProblem = null;
    try {
      await recordAssessment(workspace, { title, module: "", programme: "", kind });
      await onChanged();
      await load();
    } catch (err) {
      formProblem = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  }

  $effect(() => {
    Promise.all([loadAssessment(workspace), loadOverview(workspace)]).then(
      ([a, o]) => {
        assessment = a;
        overview = o;
        read = true;
      },
      (err: Error) => (problem = err.message),
    );
  });
  const label = { done: "Done", missing: "Not yet", attention: "Needs attention" } as const;
  const rows = $derived(overview?.submissions ?? []);
  const imported = $derived(rows.filter((r) => r.original === "done").length);
  // Every text that is anonymised and approved, as the Anonymisation step counts them: the submissions, and the brief if there is one.
  const texts = $derived(rows.length + (overview?.brief.imported === "done" ? 1 : 0));
  const approved = $derived(rows.filter((r) => r.approved === "done").length + (overview?.brief.approved === "done" ? 1 : 0));
</script>

<StepScreen title="Marking overview" step={undefined} recorded={read}>
  {#snippet how()}
    <p>
      The marking at a glance. So far that is the assessment, what it is marked against, and the cohort's submissions and their anonymisation; the AI's
      suggested levels, your marks and the feedback appear here as each of those steps is built. The steps above say what each still needs.
    </p>
  {/snippet}
  {#snippet messages()}
    {#if progress}<p class="progress">{progress}</p>{/if}
    <Status message={asFailed(problem)} />
    {#if !read && !problem}<p>Reading the workspace…</p>{/if}
  {/snippet}
  {#snippet record()}
    <dl class="steps">
      <dt>Assessment</dt>
      <dd class={assessment ? "" : "missing"}>{assessment ? `${assessment.title}${assessment.module ? `, ${assessment.module}` : ""}` : "Not recorded yet"}</dd>
      {#if assessment}<dt>Kind of assessment</dt><dd>{assessment.assessment_kind === "quiz" ? "An online quiz" : "Written work"}</dd>{/if}
      <dt>Rubric</dt>
      <dd class={overview?.rubric ?? "missing"}>{overview ? label[overview.rubric] : "—"}{overview?.rubric === "done" ? ` (${overview.criteria} criteria)` : ""}</dd>
      <dt>Brief</dt>
      <dd class={overview?.brief.imported ?? "missing"}>
        {overview ? (overview.brief.imported === "done" ? "Imported" : label[overview.brief.imported]) : "—"}
      </dd>
      {#if assessment?.assessment_kind === "quiz" && overview}
        {@const q = overview.quiz}
        <dt>Quiz</dt>
        <dd class={q.imported}>{q.imported === "done" ? `${q.attempts} attempts, ${q.questions} questions` : q.problem ? `Needs attention: ${q.problem}` : "Not imported yet"}</dd>
        <dt>Marked</dt>
        <dd class={q.responses && q.marked === q.responses ? "done" : q.marked ? "attention" : "missing"}>{q.responses ? `${q.marked} of ${q.responses} responses` : "—"}</dd>
        <dt>Feedback</dt>
        <dd class={q.drafted && q.approved === q.drafted ? "done" : q.drafted ? "attention" : "missing"}>{q.drafted ? `${q.approved} of ${q.drafted} drafts approved` : "None drafted yet"}</dd>
      {:else}
        <dt>Submissions</dt>
        <dd class={overview?.problem ? "attention" : rows.length ? (imported === rows.length ? "done" : "attention") : "missing"}>
          {overview?.problem ? `Needs attention: ${overview.problem}` : rows.length ? `${imported} of ${rows.length} imported` : "None imported yet"}
        </dd>
        <dt>Anonymisation</dt>
        <dd class={texts ? (approved === texts ? "done" : approved ? "attention" : "missing") : "missing"}>
          {texts ? `${approved} of ${texts} texts approved` : "—"}
        </dd>
      {/if}
    </dl>
  {/snippet}
  {#snippet actions()}
    {#if read && !assessment}
      <form onsubmit={begin}>
        <h2>What are you marking?</h2>
        <label for="begin-title">Title</label>
        <input id="begin-title" type="text" bind:value={title} required />
        <label for="begin-kind">Kind of assessment</label>
        <select id="begin-kind" bind:value={kind}>
          <option value="written">Written work, marked against a rubric</option>
          <option value="quiz">An online quiz, marked question by question</option>
        </select>
        <p class="hint">This decides which steps the workspace shows. You can add the module and programme, or change any of this, on the Assessment tab.</p>
        {#if formProblem}<p role="alert">{formProblem}</p>{/if}
        <button type="submit" aria-disabled={busy}>Record the assessment</button>
      </form>
    {/if}
  {/snippet}
</StepScreen>
