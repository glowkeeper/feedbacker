<script lang="ts">
  import { approvedFigureHashes, approveQuizFigures, figureDescriptions, loadQuiz, quizPictures, type Workspace } from "../../core/index.ts";
  import { problemsOf } from "../forms.ts";
  import { asDone } from "../messages.ts";
  import Problems from "./Problems.svelte";
  import QuestionFigures from "./QuestionFigures.svelte";
  import Status from "./Status.svelte";

  /**
   * The pictures in the quiz's questions, approved once for the whole quiz, not script by script: a picture in a question is the same in
   * every attempt and is not a student's work. Only a picture ticked here is ever sent to the AI, and only with a request about marking
   * its question, never with feedback to a student. Nothing is ticked until the educator does it.
   */
  let { workspace, onChanged, stamp }: { workspace: Workspace; onChanged: () => void | Promise<void>; stamp: string } = $props();

  let pictures = $state<ReturnType<typeof quizPictures>>([]);
  let approved = $state<Set<string>>(new Set()); // what is recorded
  let chosen = $state<Record<string, boolean>>({}); // what the boxes hold
  let said = $state<Record<string, string>>({}); // what the educator says each picture shows
  let saidBefore = $state<Record<string, string>>({}); // as recorded
  let busy = $state(false);
  let problems: string[] = $state([]);
  let message: string | null = $state(null);

  async function refresh() {
    const quiz = await loadQuiz(workspace);
    pictures = quiz ? quizPictures(quiz) : [];
    approved = quiz ? await approvedFigureHashes(workspace, quiz) : new Set();
    chosen = Object.fromEntries(pictures.map((p) => [p.sha256, approved.has(p.sha256)]));
    const described = await figureDescriptions(workspace);
    said = Object.fromEntries(pictures.map((p) => [p.sha256, described.get(p.sha256) ?? ""]));
    saidBefore = { ...said };
  }
  $effect(() => {
    void stamp;
    refresh().catch((err) => (problems = problemsOf(err)));
  });

  const changed = $derived(pictures.some((p) => (chosen[p.sha256] ?? false) !== approved.has(p.sha256) || (said[p.sha256] ?? "").trim() !== (saidBefore[p.sha256] ?? "").trim()));
  const wording = (questions: number[]) => `${questions.length === 1 ? "question" : "questions"} ${questions.join(", ")}`;

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    busy = true;
    problems = [];
    message = null;
    try {
      const hashes = pictures.filter((p) => chosen[p.sha256]).map((p) => p.sha256);
      await approveQuizFigures(workspace, hashes, said);
      await Promise.all([onChanged(), refresh()]);
      message = hashes.length ? `Approved ${hashes.length} picture${hashes.length === 1 ? "" : "s"} for sending to the AI with the questions that show ${hashes.length === 1 ? "it" : "them"}.` : "No picture will be sent to the AI.";
    } catch (err) {
      problems = problemsOf(err);
    } finally {
      busy = false;
    }
  }
</script>

{#if pictures.length}
  <section aria-labelledby="quiz-pictures-heading">
    <h2 id="quiz-pictures-heading">The pictures in the quiz's questions</h2>
    <Status message={asDone(message)} />
    <Problems {problems} />
    <p>
      {pictures.length === 1 ? "A question shows a picture" : `${pictures.length} pictures are shown in the questions`}. A picture in a question is the same in every attempt and is not a
      student's work, so you approve it once here, not script by script. An approved picture is sent to the AI only with a request about marking its question (whether answers deserve equal
      credit, a scheme, a proposed mark), never with feedback to a student, and each request records which were sent. Nothing is sent until you tick it. Redaction can't see inside a picture,
      so look at each for a name, an email address or anything else that identifies a person or an institution before you tick it.
    </p>
    <p>
      The attempt reviews give no description of a picture, so the app can't describe one. If you can't see a picture, have someone look at it with you before you tick it. What you write about
      each, below, is its description on the screens that show it: it stays in this workspace and is never sent.
    </p>
    <form onsubmit={save}>
      {#each pictures as p, i (p.sha256)}
        <div class="criterion">
          <h3>Picture {i + 1}, shown in {wording(p.questions)}</h3>
          <QuestionFigures {workspace} figures={[{ sha256: p.sha256, width: p.width, height: p.height }]} />
          <label for={`picture-said-${i}`}>What picture {i + 1} shows (optional)</label>
          <textarea id={`picture-said-${i}`} rows="2" bind:value={said[p.sha256]}></textarea>
          <label class="check"><input type="checkbox" bind:checked={chosen[p.sha256]} /> Send picture {i + 1} to the AI with {wording(p.questions)}</label>
        </div>
      {/each}
      <button type="submit" aria-disabled={busy || !changed}>Save the pictures I have chosen</button>
    </form>
  </section>
{/if}
