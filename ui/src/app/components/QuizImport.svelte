<script lang="ts">
  import { importQuizReviews, loadQuiz, loadQuizAttempts, type Quiz, type QuizAttempt, type QuizImportWarning, type Workspace } from "../../core/index.ts";
  import { fileSource } from "../../platform/fileSource.ts";
  import { problemsOf } from "../forms.ts";
  import Problems from "./Problems.svelte";
  import Status from "./Status.svelte";
  import { asDone } from "../messages.ts";
  import type { StepState } from "../steps.ts";
  import StepScreen from "./StepScreen.svelte";
  import TableRegion from "./TableRegion.svelte";
  import Waiting from "./Waiting.svelte";

  let { workspace, step, onChanged }: { workspace: Workspace; step: StepState | undefined; onChanged: () => void | Promise<void> } = $props();

  let files: File[] = $state([]);
  let replace = $state(false);
  let busy = $state(false);
  let problems: string[] = $state([]);
  let failed: [string, string][] = $state([]);
  let notes: QuizImportWarning[] = $state([]);
  let message: string | null = $state(null);
  let quiz = $state<Quiz | null>(null);
  let attempts: QuizAttempt[] = $state([]);
  let readProblem: string | null = $state(null);
  let screen: StepScreen;

  $effect(() => {
    read();
  });

  async function read() {
    try {
      quiz = await loadQuiz(workspace);
      attempts = quiz ? await loadQuizAttempts(workspace) : [];
      readProblem = null;
    } catch (err) {
      quiz = null;
      attempts = [];
      readProblem = err instanceof Error ? err.message : String(err);
    }
  }

  const groupLabel = (id: string | null) => (id === null ? "Everyone" : (quiz?.groups.find((g) => g.id === id)?.label ?? id));
  const seenBy = (questionId: string) => attempts.filter((a) => a.responses.some((r) => r.question_id === questionId)).length;

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return; // the button stays enabled while busy, so focus isn't lost from it
    if (!files.length) {
      problems = ["Choose the attempt reviews first: one PDF for each student."];
      return;
    }
    busy = true;
    problems = [];
    failed = [];
    notes = [];
    message = null;
    try {
      const result = await importQuizReviews(workspace, files.map(fileSource), { replace });
      replace = false;
      await onChanged(); // the status is read again, so it changes with what is recorded
      await read();
      failed = [...result.failed];
      notes = [...result.warnings];
      message = `Imported ${result.attempts.length} attempts at a quiz of ${result.quiz.questions.length} questions.`;
      await screen.shown();
    } catch (err) {
      problems = problemsOf(err);
    } finally {
      busy = false;
    }
  }
</script>

<StepScreen bind:this={screen} title="Online quiz" {step} optional recorded={quiz !== null} change="Import the quiz again">
  {#snippet how()}
    <p>
      If the assessment is an online quiz in Moodle, import its attempt reviews here: one PDF for each student (print each attempt review to PDF and
      name the file by the student's ID). Each is read on this computer. The student's name on the cover is never kept, and the answers and the quiz's
      questions and key stay in this workspace. The quiz is worked question by question: Feedbacker keeps each question, each student's answer, the mark
      and comment Moodle recorded, and the history of any manual grading. Where a total doesn't match the grade Moodle reports, you are told; nothing is changed.
    </p>
  {/snippet}
  {#snippet messages()}
    <Status message={asDone(message)} />
    <Problems {problems} />
    {#if failed.length}<Problems problems={failed.map(([name, why]) => `${name}: ${why}`)} title="These couldn't be read (the others were imported):" />{/if}
    {#if notes.length}
      <Problems problems={notes.map((w) => (w.submission_id ? `${w.submission_id}: ${w.message}` : w.message))} title="Please check (the quiz was still imported):" kind="note" />
    {/if}
    {#if readProblem}<Problems problems={[readProblem]} title="The quiz can't be read:" />{/if}
  {/snippet}
  {#snippet record()}
    {@const q = quiz!}
    <dl class="steps">
      <dt>Quiz</dt><dd>{q.title}</dd>
      <dt>Groups</dt><dd>{q.groups.length ? q.groups.map((g) => g.label).join("; ") : "None"}</dd>
      <dt>Attempts</dt><dd class="done">{attempts.length}</dd>
    </dl>
    <TableRegion label="The quiz's questions">
      <table>
        <caption>Each question, its type, its marks, who saw it and how many attempts include it</caption>
        <thead>
          <tr><th scope="col">Question</th><th scope="col">Type</th><th scope="col">Out of</th><th scope="col">Seen by</th><th scope="col">Attempts</th></tr>
        </thead>
        <tbody>
          {#each q.questions as question (question.id)}
            <tr>
              <th scope="row">{question.number}. {question.text.length > 90 ? `${question.text.slice(0, 90)}…` : question.text}</th>
              <td>{question.type.replace("_", " ")}</td>
              <td>{question.max_mark}</td>
              <td>{groupLabel(question.group_id)}</td>
              <td>{seenBy(question.id)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </TableRegion>
  {/snippet}
  {#snippet actions()}
    <form onsubmit={submit}>
      <label for="quiz-files">Attempt reviews (PDF)</label>
      <input id="quiz-files" type="file" multiple accept=".pdf" onchange={(e) => (files = [...((e.currentTarget as HTMLInputElement).files ?? [])])} />
      <label for="quiz-folder">Or a folder of them</label>
      <input id="quiz-folder" type="file" webkitdirectory onchange={(e) => (files = [...((e.currentTarget as HTMLInputElement).files ?? [])])} />
      <p class="hint" aria-live="polite">{files.length ? `${files.length} file(s) chosen.` : "Nothing chosen yet."}</p>
      <label class="check"><input type="checkbox" bind:checked={replace} /> Replace the quiz already imported</label>
      <button type="submit" aria-disabled={busy}>Import the quiz</button>
    </form>
    <Waiting active={busy} text="Importing the quiz: reading each attempt review on this computer…" />
  {/snippet}
</StepScreen>
