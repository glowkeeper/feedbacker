<script lang="ts">
  import { approveQuizText, quizTextState, withdrawQuizTextApproval, type QuizTextState, type Workspace } from "../../core/index.ts";
  import { problemsOf } from "../forms.ts";
  import { asDone } from "../messages.ts";
  import Problems from "./Problems.svelte";
  import Status from "./Status.svelte";
  import TableRegion from "./TableRegion.svelte";

  /**
   * The quiz's anonymised text, approved whole before anything about its answers goes to the AI. What the rules redact is listed for review,
   * with what was there (on this screen only); the rest of the text is approved as it stands. Changing an answer, the rules or the key
   * takes the approval back.
   */
  let { workspace, onChanged, stamp }: { workspace: Workspace; onChanged: () => void | Promise<void>; stamp: string } = $props();

  let current = $state<QuizTextState | null>(null);
  let busy = $state(false);
  let problems: string[] = $state([]);
  let message: string | null = $state(null);

  async function refresh() {
    current = await quizTextState(workspace);
  }
  $effect(() => {
    void stamp; // the rules or the texts changed
    refresh().catch((err) => (problems = problemsOf(err)));
  });

  async function run(what: () => Promise<string>) {
    if (busy) return;
    busy = true;
    problems = [];
    message = null;
    try {
      const done = await what();
      await Promise.all([onChanged(), refresh()]);
      message = done;
    } catch (err) {
      problems = problemsOf(err);
    } finally {
      busy = false;
    }
  }
  const approve = () => run(async () => (await approveQuizText(workspace), "Approved the quiz's anonymised text."));
  const withdraw = () => run(async () => (await withdrawQuizTextApproval(workspace), "Took back the approval of the quiz's anonymised text."));
</script>

{#if current}
  <section aria-labelledby="quiz-text-heading">
    <h2 id="quiz-text-heading">The quiz's answers and comments</h2>
    <Status message={asDone(message)} />
    <Problems {problems} />
    {#if current.status === "approved"}
      <p>Approved. Nothing in it has changed since, so the AI can be asked about the quiz.</p>
    {:else if current.status === "stale"}
      <p>You approved this before, but an answer, the rules or the pseudonym key has changed what the text becomes. Approve it again before the AI is asked anything about the quiz.</p>
    {:else}
      <p>Nothing about the quiz's answers goes to the AI until you approve its anonymised text here.</p>
    {/if}
    <p>
      {current.texts} pieces of text: every answer a student wrote, and the marker's comments and yours. {current.flagged.length} of them
      {current.flagged.length === 1 ? "has" : "have"} something redacted{current.flagged.length ? ", listed below to check" : ", so none needs checking"}; the rest has nothing the rules replace.
    </p>
    {#if current.flagged.length}
      <TableRegion label="The pieces of text with something redacted">
        <table>
          <caption>What the rules replace, and what was there (shown on this screen only)</caption>
          <thead>
            <tr><th scope="col">Question</th><th scope="col">Student</th><th scope="col">Text</th><th scope="col">As it will be sent</th><th scope="col">Replaced</th></tr>
          </thead>
          <tbody>
            {#each current.flagged as f (f.id)}
              <tr>
                <th scope="row">Q{f.question}</th>
                <td>{f.submission_id}</td>
                <td>{f.field}</td>
                <td>{f.anonymised}</td>
                <td>{f.replacements.map((r) => `${r.value} → ${r.placeholder}`).join("; ")}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </TableRegion>
    {/if}
    <p class="hint">Automated redaction can miss things. If a name or an identifier that should have been replaced is not, add it to the rules below, then check this again.</p>
    <div class="actions">
      {#if current.status === "approved"}
        <button type="button" aria-disabled={busy} onclick={withdraw}>Take back the approval</button>
      {:else}
        <button type="button" aria-disabled={busy} onclick={approve}>Approve the quiz's anonymised text</button>
      {/if}
    </div>
  </section>
{/if}
