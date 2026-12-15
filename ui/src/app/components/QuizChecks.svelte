<script lang="ts">
  import { decideFinding, recommendCorrection, removeCorrection, setDesignComments, type FindingDecision, type Workspace } from "../../core/index.ts";
  import { FormProblem, parseMark, problemsOf } from "../forms.ts";
  import { asDone } from "../messages.ts";
  import { quizChecksView, responseKey as key, type FindingView, type QuizChecksView } from "../quizChecksView.ts";
  import type { StepState } from "../steps.ts";
  import Problems from "./Problems.svelte";
  import QuestionFigures from "./QuestionFigures.svelte";
  import Status from "./Status.svelte";
  import StepScreen from "./StepScreen.svelte";
  import TableRegion from "./TableRegion.svelte";
  import Waiting from "./Waiting.svelte";

  let { workspace, step, onChanged }: { workspace: Workspace; step: StepState | undefined; onChanged: () => void | Promise<void> } = $props();

  let view = $state<QuizChecksView | null>(null);
  let busy = $state(false);
  let problems: string[] = $state([]);
  let message: string | null = $state(null);
  let comments = $state("");
  let commentsRead = false; // the saved comments fill the box once; after that the box holds what is being typed
  let drafts: Record<string, { mark: string; reason: string }> = $state({}); // a proposed mark and its reason, for each response, as typed
  const marking = $derived(workspace.manifest.workspace_type === "marking"); // marking a quiz: there is no other marker's work to check, only your own
  let ownChosen = $state(false);
  const own = $derived(marking || ownChosen); // whether the checks are over the educator's own marks, in place of the original marker's
  let screen: StepScreen;

  let reads = 0; // the latest read is the one shown, whatever order they finish in
  async function refresh() {
    const read = ++reads;
    const next = await quizChecksView(workspace, own);
    if (read !== reads) return;
    view = next;
    if (!commentsRead) comments = view.designComments;
    commentsRead = true;
    for (const f of view.findings) {
      for (const r of f.rows) {
        const k = key(r.submission_id, f.question_id);
        drafts[k] = r.correction ? { mark: String(r.correction.proposed_mark), reason: r.correction.reason } : (drafts[k] ?? { mark: "", reason: "" });
      }
    }
  }

  $effect(() => {
    refresh().catch((err) => (problems = problemsOf(err)));
  });

  /** Corrections are made on an accepted finding; on any other, one left behind can only be taken back. */
  const accepted = (f: FindingView) => f.decision === "accepted";
  const showsCorrections = (f: FindingView) => accepted(f) || f.rows.some((r) => r.correction);

  let current = $state(0); // the finding on screen
  const move = (by: number) => {
    if (view) current = Math.min(Math.max(current + by, 0), view.findings.length - 1);
  };

  const everyDecided = $derived(view !== null && !own && view.findings.every((f) => f.decision !== null));

  /** Do something that changes what is recorded, then read the workspace again; one thing at a time. */
  async function run(what: () => Promise<string>) {
    if (busy) return; // buttons stay enabled while busy, so focus isn't lost from them
    busy = true;
    problems = [];
    message = null;
    try {
      const done = await what();
      await onChanged(); // the status is read again, so it changes with what is recorded
      await refresh();
      message = done; // announced once everything is updated
    } catch (err) {
      problems = problemsOf(err);
    } finally {
      busy = false;
    }
  }

  const decide = (f: FindingView, decision: FindingDecision) =>
    run(async () => {
      await decideFinding(workspace, f.id, decision);
      return `${decision === "accepted" ? "Accepted" : "Rejected"} the finding on ${f.question}.`;
    });

  const recommend = (f: FindingView, submissionId: string) =>
    run(async () => {
      const draft = drafts[key(submissionId, f.question_id)];
      const mark = parseMark(draft.mark, `the proposed mark for ${submissionId}`);
      if (mark === null) throw new FormProblem([`give the proposed mark for ${submissionId}`]);
      await recommendCorrection(workspace, { submission_id: submissionId, question_id: f.question_id, proposed_mark: mark, reason: draft.reason });
      return `Recommended a mark of ${mark} for ${submissionId} on ${f.question}. The recorded mark is not changed.`;
    });

  const takeBack = (f: FindingView, submissionId: string) =>
    run(async () => {
      await removeCorrection(workspace, submissionId, f.question_id);
      drafts[key(submissionId, f.question_id)] = { mark: "", reason: "" };
      return `Took back the recommendation for ${submissionId} on ${f.question}.`;
    });

  const saveComments = (event: SubmitEvent) => {
    event.preventDefault();
    return run(async () => {
      await setDesignComments(workspace, comments.trim() || null);
      return comments.trim() ? "Saved your comments on the design of the quiz." : "Cleared your comments on the design of the quiz.";
    });
  };

</script>

<StepScreen bind:this={screen} title="Checks on the quiz's marking" {step} optional recorded={view !== null} complete={marking || everyDecided}>
  {#snippet how()}
    {#if marking}
      <p>
        These checks look across the whole cohort, question by question, at the marks you have given. They find equal answers that earned different marks, and answers that
        match the key but lost marks. They are for you to read and to put right as you mark: change a mark on the Marking tab and the finding goes. Nothing here is decided or
        reported, and none of it is needed before you give feedback.
      </p>
    {:else}
    <p>
      The checks look across the whole cohort, question by question, at the marks the original marker gave. They find equal answers that earned different marks, and answers that
      match the key but lost marks. Nothing here changes a mark: a finding is only a place to look. Accept a finding you agree is a fault, or reject it; for each response in
      an accepted finding you can recommend the mark it should have had, with your reason. The report lists your recommendations beside how the marks fell, and says so plainly:
      they are recommendations, not amendments. Your own comments on how the quiz is designed go in the report in your words.
    </p>
    {/if}
  {/snippet}
  {#snippet messages()}
    <Status message={asDone(message)} />
    <Problems {problems} />
  {/snippet}
  {#snippet record()}
    {@const v = view!}
    <dl class="steps">
      <dt>Quiz</dt><dd>{v.title}</dd>
      {#if own}
        <dt>Findings in your own marks</dt><dd>{v.findings.length}</dd>
      {:else}
        <dt>Findings</dt><dd class={everyDecided ? "done" : "attention"}>{v.findings.filter((f) => f.decision).length} of {v.findings.length} decided</dd>
        <dt>Corrections recommended</dt><dd>{v.corrections}</dd>
      {/if}
    </dl>
  {/snippet}
  {#snippet work()}
    {#if view}
      {#if !marking && (view.ownMarks || own)}
        <fieldset class="group">
          <legend>Which marks to check</legend>
          <label class="check"><input type="radio" name="whose" checked={!own} onchange={() => ((ownChosen = false), (current = 0))} /> The original marker's marks</label>
          <label class="check"><input type="radio" name="whose" checked={own} onchange={() => ((ownChosen = true), (current = 0))} /> My own marks</label>
        </fieldset>
        {#if own}
          <p>
            These are the same checks, over the marks you gave on Quiz marking. They are for you to read and to put right in your own marking: change a mark there and the finding
            goes. Nothing here is decided or reported.
          </p>
        {/if}
      {/if}
      {#if !own}
      <section aria-labelledby="variance-heading">
        <h2 id="variance-heading">How marks fell on each question</h2>
        <p class="hint">These counts are a pattern to look at, not evidence that one version of a question was easier: groups that sat different versions may differ in other ways too.</p>
        <TableRegion label="Marks on each question">
          <table>
            <caption>Responses that scored full, partial and no marks on each question, for everyone and for each group that met it</caption>
            <thead>
              <tr><th scope="col">Question</th><th scope="col">Group</th><th scope="col">Responses</th><th scope="col">Full marks</th><th scope="col">Partial marks</th><th scope="col">No marks</th><th scope="col">Not marked</th></tr>
            </thead>
            <tbody>
              {#each view.variance as v, i (i)}
                <tr><th scope="row">{v.question}</th><td>{v.group ?? "All"}</td><td>{v.students}</td><td>{v.full}</td><td>{v.partial}</td><td>{v.none}</td><td>{v.unmarked}</td></tr>
              {/each}
            </tbody>
          </table>
        </TableRegion>
      </section>
      {/if}

      <section aria-labelledby="findings-heading">
        <h2 id="findings-heading">What the checks found</h2>
        {#if !view.findings.length}
          <p>The checks found nothing to look at.</p>
        {/if}
        {#if view.findings.length}
          <div class="actions">
            <button type="button" aria-disabled={current === 0} onclick={() => move(-1)}>Previous finding</button>
            <span aria-live="polite">Finding {current + 1} of {view.findings.length}</span>
            <button type="button" aria-disabled={current === view.findings.length - 1} onclick={() => move(1)}>Next finding</button>
          </div>
        {/if}
        {#each view.findings.slice(current, current + 1) as f (f.id)}
          <section class="criterion" aria-labelledby="finding-heading">
            <h3 id="finding-heading">{f.question}</h3>
            <p class="question-text">{f.text}</p>
            <QuestionFigures {workspace} figures={f.figures} />
            {#if f.key}<p>Key: {f.key}</p>{/if}
            <p>{f.kind}.{own ? "" : ` Decision: ${f.decision ?? "not decided"}.`}</p>
            <TableRegion label={`The responses compared on ${f.question}`}>
              <table>
                <caption>The responses compared, and the marks they earned out of {f.max_mark}{accepted(f) ? "; recommend a mark for any response that should have had another" : f.rows.some((r) => r.correction) ? "; this finding is not accepted, so its recommendations are left out of the report until you accept it or take them back" : ""}</caption>
                <thead>
                  <tr>
                    <th scope="col">Student</th><th scope="col">Answer</th><th scope="col">Mark</th>
                    {#if showsCorrections(f)}<th scope="col">Proposed mark</th><th scope="col">Reason</th><th scope="col">Recommendation</th>{/if}
                  </tr>
                </thead>
                <tbody>
                  {#each f.rows as r (r.submission_id)}
                    {@const k = key(r.submission_id, f.question_id)}
                    <tr>
                      <th scope="row">{r.submission_id}</th><td>{r.answer}</td><td>{r.mark}</td>
                      {#if accepted(f) && drafts[k]}
                        <td><input type="text" inputmode="decimal" size="5" aria-label={`Proposed mark for ${r.submission_id}`} bind:value={drafts[k].mark} /></td>
                        <td><input type="text" aria-label={`Reason for ${r.submission_id}`} bind:value={drafts[k].reason} /></td>
                        <td>
                          <button type="button" aria-label={`${r.correction ? "Change recommendation" : "Recommend this mark"} for ${r.submission_id}`} aria-disabled={busy} onclick={() => recommend(f, r.submission_id)}>{r.correction ? "Change recommendation" : "Recommend this mark"}</button>
                          {#if r.correction}<button type="button" aria-label={`Take it back: the recommendation for ${r.submission_id}`} aria-disabled={busy} onclick={() => takeBack(f, r.submission_id)}>Take it back</button>{/if}
                        </td>
                      {:else if r.correction}
                        <td>{r.correction.proposed_mark}</td><td>{r.correction.reason}</td>
                        <td><button type="button" aria-label={`Take it back: the recommendation for ${r.submission_id}`} aria-disabled={busy} onclick={() => takeBack(f, r.submission_id)}>Take it back</button></td>
                      {:else if showsCorrections(f)}
                        <td></td><td></td><td></td>
                      {/if}
                    </tr>
                  {/each}
                </tbody>
              </table>
            </TableRegion>
            {#if !own}<p class="hint">Accept if this is a real inconsistency: it goes in the report, and you can recommend a mark for each response. Reject if there is a good reason for the difference. Neither changes any mark.</p>{/if}
            {#if !own}<div class="actions">
              <button type="button" aria-label={`Accept this finding, on Q${f.question_number}: ${f.kind}`} aria-pressed={f.decision === "accepted"} aria-disabled={busy} onclick={() => decide(f, "accepted")}>Accept this finding</button>
              <button type="button" aria-label={`Reject this finding, on Q${f.question_number}: ${f.kind}`} aria-pressed={f.decision === "rejected"} aria-disabled={busy} onclick={() => decide(f, "rejected")}>Reject this finding</button>
            </div>{/if}
          </section>
        {/each}
      </section>

      {#if !own}
      <section aria-labelledby="design-heading">
        <h2 id="design-heading">Your comments on the design of the quiz</h2>
        <form onsubmit={saveComments}>
          <label for="design-comments">For example, how much it asks students to recall rather than explain. They go in the report in your own words, and are anonymised.</label>
          <textarea id="design-comments" rows="4" bind:value={comments}></textarea>
          <button type="submit" aria-disabled={busy}>Save my comments</button>
        </form>
      </section>
      {/if}
    {/if}
  {/snippet}
  {#snippet actions()}
    <Waiting active={busy} text="Working…" />
  {/snippet}
</StepScreen>
