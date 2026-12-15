<script lang="ts">
  import { exportQuizReport, loadRecommendations, quizJudgementSuggestion, quizReportPreview, type JudgementSuggestion, setModeratorJudgement, type SummaryBlock, type Workspace } from "../../core/index.ts";
  import { problemsOf } from "../forms.ts";
  import Problems from "./Problems.svelte";
  import Status from "./Status.svelte";
  import { asDone } from "../messages.ts";
  import type { StepState } from "../steps.ts";
  import StepScreen from "./StepScreen.svelte";
  import SummaryPreview from "./SummaryPreview.svelte";
  import Waiting from "./Waiting.svelte";

  let { workspace, step, onChanged }: { workspace: Workspace; step: StepState | undefined; onChanged: () => void | Promise<void> } = $props();

  let busy = $state(false);
  let problems: string[] = $state([]);
  let done: string | null = $state(null);
  let marksAgreement = $state("");
  let feedbackAgreement = $state("");
  let suggestion: JudgementSuggestion | null = $state(null);
  let judgementRead = false; // the saved judgement fills the boxes once; after that they hold what is being chosen

  $effect(() => {
    if (judgementRead) return;
    judgementRead = true;
    Promise.all([loadRecommendations(workspace), quizJudgementSuggestion(workspace)]).then(([r, s]) => {
      suggestion = s;
      marksAgreement = r?.marks_agreement ?? "";
      feedbackAgreement = r?.feedback_agreement ?? "";
    }, (err) => (problems = problemsOf(err)));
  });

  const saveJudgement = async (event: SubmitEvent) => {
    event.preventDefault();
    if (busy) return; // buttons stay enabled while busy, so focus isn't lost from them
    busy = true;
    problems = [];
    done = null;
    try {
      await setModeratorJudgement(workspace, { marks_agreement: (marksAgreement || null) as "yes" | "broadly" | "no" | null, feedback_agreement: (feedbackAgreement || null) as "yes" | "partly" | "no" | null });
      done = "Saved your judgement. It is in the report.";
      await onChanged();
    } catch (err) {
      problems = problemsOf(err);
    } finally {
      busy = false;
    }
  };

  let preview: SummaryBlock[] | null = $state(null);
  let previewProblem: string | null = $state(null);

  // The report as it would be exported now: read again whenever what it is made from changes (the step's state is read again then too).
  $effect(() => {
    void step?.status;
    void step?.reason;
    void done;
    quizReportPreview(workspace).then(
      (blocks) => ((preview = blocks), (previewProblem = null)),
      (err) => ((preview = null), (previewProblem = problemsOf(err).join(" "))),
    );
  });

  const exportReport = async (event: SubmitEvent) => {
    event.preventDefault();
    if (busy) return; // buttons stay enabled while busy, so focus isn't lost from them
    busy = true;
    problems = [];
    done = null;
    try {
      const { paths } = await exportQuizReport(workspace);
      done = `Exported the report: ${paths.join(" and ")}.`;
      await onChanged();
    } catch (err) {
      problems = problemsOf(err);
    } finally {
      busy = false;
    }
  };
</script>

<StepScreen title="The report on the quiz's marking" {step} optional recorded={step?.status === "done"} complete={step?.status === "done"} change="Export the report again">
  {#snippet how()}
    <p>
      The report is written as Markdown and Word into this workspace's exports: how marks fell, your recommendations, what the checks found and your comments on the quiz's
      design. It names students by submission number only. Export it again whenever you change a decision or a mark: this step shows when the exported report is out of date.
    </p>
  {/snippet}
  {#snippet work()}
    <section aria-labelledby="judgement-heading">
      <h2 id="judgement-heading">Your judgement, as the moderation form asks</h2>
      {#if suggestion}
        <p>
          The report suggests: {suggestion.marks.value === "yes" ? "Yes" : suggestion.marks.value === "broadly" ? "Broadly" : "No"} on the marks, and {suggestion.feedback.value === "yes" ? "Yes" : suggestion.feedback.value === "partly" ? "Partly" : "No"} on the feedback.
          {suggestion.marks.reason} {suggestion.feedback.reason} They are only suggestions: you decide.
        </p>
        <div class="actions">
          <button type="button" aria-disabled={busy} onclick={() => ((marksAgreement = suggestion!.marks.value), (feedbackAgreement = suggestion!.feedback.value))}>Use the suggestions</button>
        </div>
      {/if}
      <form onsubmit={saveJudgement}>
        <label for="marks-agreement">Do you agree with the marks awarded?</label>
        <select id="marks-agreement" bind:value={marksAgreement}>
          <option value="">Not stated</option>
          <option value="yes">Yes</option>
          <option value="broadly">Broadly</option>
          <option value="no">No</option>
        </select>
        <label for="feedback-agreement">Are you content with the quality of the feedback provided?</label>
        <select id="feedback-agreement" bind:value={feedbackAgreement}>
          <option value="">Not stated</option>
          <option value="yes">Yes</option>
          <option value="partly">Partly</option>
          <option value="no">No</option>
        </select>
        <button type="submit" aria-disabled={busy}>Save my judgement</button>
      </form>
    </section>

    <section aria-labelledby="read-heading">
      <h2 id="read-heading">Read the report</h2>
      {#if preview}
        <p class="hint">This is the report as it would be exported now.</p>
        <SummaryPreview blocks={preview} />
      {:else if previewProblem}
        <p>The report can't be shown yet: {previewProblem}</p>
      {/if}
    </section>
  {/snippet}
  {#snippet actions()}
    <form onsubmit={exportReport}>
      <button type="submit" aria-disabled={busy}>Export the report</button>
    </form>
    <Waiting active={busy} text="Working…" />
  {/snippet}
  {#snippet messages()}
    <Status message={done ? asDone(done) : null} />
    <Problems {problems} />
  {/snippet}
</StepScreen>
