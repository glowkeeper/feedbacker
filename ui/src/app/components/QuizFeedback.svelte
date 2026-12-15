<script lang="ts">
  import { approveQuizFeedback, editQuizFeedback, exportQuizStudentFiles, planQuizFeedback, runQuizFeedback, type FeedbackPlan, type Workspace } from "../../core/index.ts";
  import { problemsOf } from "../forms.ts";
  import { asDone } from "../messages.ts";
  import type { AppProxy } from "../platform.ts";
  import { quizFeedbackView, type FeedbackRow, type QuestionFeedback, type QuizFeedbackView } from "../quizFeedbackView.ts";
  import type { StepState } from "../steps.ts";
  import Problems from "./Problems.svelte";
  import QuizAsk from "./QuizAsk.svelte";
  import Status from "./Status.svelte";
  import StepScreen from "./StepScreen.svelte";
  import TableRegion from "./TableRegion.svelte";
  import Waiting from "./Waiting.svelte";

  let { workspace, proxy, step, onChanged }: { workspace: Workspace; proxy: AppProxy; step: StepState | undefined; onChanged: () => void | Promise<void> } = $props();

  let view = $state<QuizFeedbackView | null>(null);
  let busy = $state(false);
  let problems: string[] = $state([]);
  let message: string | null = $state(null);
  let keysReleased = $state(false); // whether the correct answers have been released to students
  let current = $state(0); // the question on screen
  let texts: Record<string, string> = $state({}); // each draft as it is being edited
  const drafted: Record<string, string> = {}; // the words each box started from: a box is replaced only when the stored words change, never while it holds the educator's edits
  let reidentified = $state(false); // name the sheets by external identifier: personal data, so confirmed each time
  let screen: StepScreen;

  const keyOf = (q: QuestionFeedback, r: FeedbackRow) => `${q.question_id}/${r.submission_id}`;

  async function refresh() {
    view = await quizFeedbackView(workspace);
    for (const q of view.questions) {
      for (const r of q.rows) {
        const k = keyOf(q, r);
        if (drafted[k] === r.text) continue;
        drafted[k] = r.text;
        texts[k] = r.text;
      }
    }
    current = Math.min(current, Math.max(view.questions.length - 1, 0));
  }

  $effect(() => {
    refresh().catch((err) => (problems = problemsOf(err)));
  });

  const everyApproved = $derived(view !== null && view.drafted > 0 && view.approved === view.drafted);

  /** What has changed is read again, and the steps with it. */
  const kept = async () => void (await Promise.all([onChanged(), refresh()]));

  /** Do something that changes what is recorded, then read the workspace again; one thing at a time. */
  async function run(what: () => Promise<string>) {
    if (busy) return; // buttons stay enabled while busy, so focus isn't lost from them
    busy = true;
    problems = [];
    message = null;
    try {
      const done = await what();
      await kept();
      message = done; // announced once everything is updated
    } catch (err) {
      problems = problemsOf(err);
    } finally {
      busy = false;
    }
  }

  /** Keep what the box says if it differs from what is stored, in the educator's words. */
  async function saveWords(q: QuestionFeedback, r: FeedbackRow) {
    const words = texts[keyOf(q, r)];
    if (words.trim() !== r.text) await editQuizFeedback(workspace, r.submission_id, q.question_id, words);
  }

  const save = (q: QuestionFeedback, r: FeedbackRow) =>
    run(async () => {
      await saveWords(q, r);
      return `Kept your words for ${r.submission_id} on ${q.question}. Approve it when it is ready.`;
    });

  /** Approve a draft in the words the box holds now. */
  async function approveRow(q: QuestionFeedback, r: FeedbackRow) {
    await saveWords(q, r);
    await approveQuizFeedback(workspace, r.submission_id, q.question_id);
  }

  const approve = (q: QuestionFeedback, r: FeedbackRow) =>
    run(async () => {
      await approveRow(q, r);
      return `Approved the feedback for ${r.submission_id} on ${q.question}.`;
    });

  const approveAll = (q: QuestionFeedback) =>
    run(async () => {
      const waiting = q.rows.filter((r) => !r.approved);
      for (const r of waiting) await approveRow(q, r);
      return `Approved ${waiting.length} draft${waiting.length === 1 ? "" : "s"} on ${q.question}.`;
    });

  /** Every draft that isn't approved yet, on every question, in the words its box holds now. */
  const approveEverything = () =>
    run(async () => {
      let n = 0;
      for (const q of view!.questions) {
        for (const r of q.rows) {
          if (r.approved) continue;
          await approveRow(q, r);
          n++;
        }
      }
      return n ? `Approved ${n} draft${n === 1 ? "" : "s"} on every question.` : "Every draft is already approved.";
    });

  const exportSheets = (event: SubmitEvent) => {
    event.preventDefault();
    return run(async () => {
      const { paths, students } = await exportQuizStudentFiles(workspace, { reidentified, confirmed: reidentified });
      reidentified = false; // confirmed each time
      return `Wrote ${students} sheet${students === 1 ? "" : "s"} (${paths.length} files). Only feedback you approved is in them.`;
    }).then(() => {
      if (!problems.length) return screen.shown();
    });
  };

  const move = (by: number) => {
    if (view) current = Math.min(Math.max(current + by, 0), view.questions.length - 1);
  };
</script>

<StepScreen bind:this={screen} title="Feedback on the quiz" {step} optional recorded={view !== null && view.drafted > 0} complete={everyApproved} change="Write the sheets again">
  {#snippet how()}
    <p>
      The AI can draft feedback for each student on the questions you marked below full marks. For each student you see exactly what would be sent (the questions and their keys, the
      student's answers and your marks and comments, anonymised) and the most it could cost, and nothing is sent until you confirm. A draft is never feedback until you approve it,
      and you can change its words first. Where the correct answers have not been released to students, a draft that states one is left out. The student sheets hold, for each
      student, each question they answered, their answer, the marks and your approved feedback, and never a key or a draft you haven't approved.
    </p>
  {/snippet}
  {#snippet messages()}
    <Status message={asDone(message)} />
    <Problems {problems} />
  {/snippet}
  {#snippet record()}
    {@const v = view!}
    <dl class="steps">
      <dt>Drafts</dt><dd>{v.drafted}</dd>
      <dt>Approved</dt><dd class={everyApproved ? "done" : "attention"}>{v.approved} of {v.drafted}</dd>
    </dl>
  {/snippet}
  {#snippet work()}
    {#if view}
      <section aria-labelledby="draft-heading">
        <h2 id="draft-heading">Feedback the AI drafts</h2>
        <label class="check"><input type="checkbox" bind:checked={keysReleased} /> The correct answers have been released to students</label>
        <QuizAsk
          id="feedback"
          {workspace}
          {proxy}
          what="feedback drafts"
          sends="For each student with a question marked below full marks: those questions and their keys, the student's answers and your marks and comments, anonymised. No other student, no original marker's marks."
          blocked={view.marked ? null : "Mark some responses before asking the AI to draft feedback on them."}
          plan={(o) => planQuizFeedback(workspace, proxy, { ...o, keysReleased })}
          run={(p: FeedbackPlan) => runQuizFeedback(workspace, p, { proxy })}
          onKept={kept}
        />
      </section>

      <section aria-labelledby="review-heading">
        <h2 id="review-heading">Review the drafts</h2>
        {#if !view.questions.length}
          <p>There are no drafts yet.</p>
        {:else}
          {#if view.approved < view.drafted}
            <div class="actions">
              <button type="button" aria-disabled={busy} onclick={approveEverything}>Approve every draft on every question ({view.drafted - view.approved} waiting)</button>
            </div>
          {/if}
          <div class="actions">
            <button type="button" aria-disabled={current === 0} onclick={() => move(-1)}>Previous question</button>
            <span aria-live="polite">Question {current + 1} of {view.questions.length}</span>
            <button type="button" aria-disabled={current === view.questions.length - 1} onclick={() => move(1)}>Next question</button>
          </div>
          {#each view.questions.slice(current, current + 1) as q (q.question_id)}
            <section class="criterion" aria-labelledby="feedback-question-heading">
              <h3 id="feedback-question-heading">{q.question}</h3>
              {#if q.rows.some((r) => !r.approved)}<div class="actions"><button type="button" aria-disabled={busy} onclick={() => approveAll(q)}>Approve every draft on this question</button></div>{/if}
              <TableRegion label={`Drafts on ${q.question}`}>
                <table>
                  <caption>The AI's drafts, with the student's answer and your mark out of {q.max_mark}; change the words if you like, then approve</caption>
                  <thead><tr><th scope="col">Student</th><th scope="col">Their answer</th><th scope="col">Your mark</th><th scope="col">The draft</th><th scope="col">Actions</th></tr></thead>
                  <tbody>
                    {#each q.rows as r (r.submission_id)}
                      {@const k = keyOf(q, r)}
                      <tr>
                        <th scope="row">{r.submission_id}</th>
                        <td>{r.answer}</td>
                        <td>{r.mark}</td>
                        <td>
                          <textarea rows="3" aria-label={`Feedback for ${r.submission_id}`} bind:value={texts[k]}></textarea>
                          <p class="hint">{r.approved ? "Approved" : r.edited ? "In your words, not approved" : "The AI's draft, not approved"}</p>
                        </td>
                        <td>
                          <button type="button" aria-disabled={busy} onclick={() => save(q, r)}>Keep my words for {r.submission_id}</button>
                          <button type="button" aria-disabled={busy} onclick={() => approve(q, r)}>Approve {r.submission_id}</button>
                        </td>
                      </tr>
                    {/each}
                  </tbody>
                </table>
              </TableRegion>
            </section>
          {/each}
        {/if}
      </section>
    {/if}
  {/snippet}
  {#snippet actions()}
    <form onsubmit={exportSheets}>
      <p class="hint">One sheet for each student, covering all the questions they answered (not one per question), as Markdown and Word, in this workspace's exports: their answers, the marks and your approved feedback. Never a key, and never a draft you haven't approved. Exporting again replaces the earlier sheets, so do it again only after approving or changing feedback.</p>
      <label class="check"><input type="checkbox" bind:checked={reidentified} /> Name the sheets with each student's real ID (e.g. A00050332) instead of sub-001: this is personal data, so it is confirmed each time</label>
      <button type="submit" aria-disabled={busy}>Export the student sheets</button>
    </form>
    <Waiting active={busy} text="Working…" />
  {/snippet}
</StepScreen>
