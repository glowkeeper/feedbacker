<script lang="ts">
  import {
    adoptScheme,
    chooseNoRubric,
    clearNoRubric,
    decideFinding,
    dropScheme,
    planEqualCredit,
    planSchemeSuggestions,
    runEqualCredit,
    runSchemeSuggestions,
    type EqualCreditPlan,
    type FindingDecision,
    type SchemePlan,
    type Workspace,
  } from "../../core/index.ts";
  import { problemsOf } from "../forms.ts";
  import { asDone } from "../messages.ts";
  import type { AppProxy } from "../platform.ts";
  import { quizAiView, type QuizAiView } from "../quizAiView.ts";
  import type { StepState } from "../steps.ts";
  import Problems from "./Problems.svelte";
  import QuizAsk from "./QuizAsk.svelte";
  import Status from "./Status.svelte";
  import StepScreen from "./StepScreen.svelte";
  import Waiting from "./Waiting.svelte";

  let { workspace, proxy, step, onChanged }: { workspace: Workspace; proxy: AppProxy; step: StepState | undefined; onChanged: () => void | Promise<void> } = $props();

  let view = $state<QuizAiView | null>(null);
  let busy = $state(false);
  let problems: string[] = $state([]);
  let message: string | null = $state(null);
  let note = $state(""); // the educator's words on how the quiz was marked, as typed
  let drafts: Record<string, string> = $state({}); // each question's scheme, as the educator has it (the AI's words, or their own)
  const suggested: Record<string, string> = {}; // the AI's words each draft started from: a draft is replaced only when the AI suggests something else, never while it holds the educator's edits
  let current = $state(0); // the suggestion of equal credit on screen
  let screen: StepScreen;

  async function refresh() {
    view = await quizAiView(workspace);
    for (const s of view.schemes) {
      if (suggested[s.question_id] === s.suggestion) continue;
      suggested[s.question_id] = s.suggestion;
      drafts[s.question_id] = s.adopted ? s.adopted.text : s.suggestion;
    }
    current = Math.min(current, Math.max(view.equalCredit.length - 1, 0));
  }

  $effect(() => {
    refresh().catch((err) => (problems = problemsOf(err)));
  });

  const everyDecided = $derived(view !== null && view.equalCreditAsked && view.equalCredit.every((e) => e.decision !== null));

  /** What has changed is read again, and the steps with it. */
  const kept = async () => void (await Promise.all([onChanged(), refresh()])); // the status is read again, so it changes with what is recorded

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

  const sayNoRubric = (event: SubmitEvent) => {
    event.preventDefault();
    return run(async () => {
      await chooseNoRubric(workspace, note.trim() || null);
      note = "";
      return "Recorded that no rubric was supplied for this quiz.";
    });
  };
  const withdrawNoRubric = () =>
    run(async () => {
      await clearNoRubric(workspace);
      return "Took back the statement that no rubric was supplied.";
    });

  const decide = (id: string, question: string, decision: FindingDecision) =>
    run(async () => {
      await decideFinding(workspace, id, decision);
      return `${decision === "accepted" ? "Accepted" : "Rejected"} the suggestion of equal credit on ${question}.`;
    });

  const adopt = (questionId: string, question: string) =>
    run(async () => {
      await adoptScheme(workspace, questionId, drafts[questionId]);
      return `Adopted the scheme for ${question}. It is used in the report and when the AI is asked about equal credit, and is never shown to students.`;
    });
  const drop = (questionId: string, question: string) =>
    run(async () => {
      await dropScheme(workspace, questionId);
      const suggestion = view?.schemes.find((s) => s.question_id === questionId)?.suggestion ?? "";
      drafts[questionId] = suggestion;
      return `Dropped the adopted scheme for ${question}.`;
    });

  const move = (by: number) => {
    if (view) current = Math.min(Math.max(current + by, 0), view.equalCredit.length - 1);
  };
</script>

<StepScreen bind:this={screen} title="Asking the AI about the quiz" {step} optional recorded={view !== null && Boolean(view.noRubric || view.equalCreditAsked || view.schemes.length)} complete={everyDecided} change="Ask again">
  {#snippet how()}
    <p>
      The checks on how a quiz was marked use no AI. Here you can ask it two things, only when you choose to. Whether different answers to a short-answer or gap-to-fill question
      deserve the same credit; and, if you say no rubric was supplied, what marking scheme the marker seems to have used. For each you see exactly what would be sent (the question's
      wording and its key, and the answers, anonymised) and the most it could cost, and nothing is sent until you confirm. No student's ID and no count of who gave which answer is sent.
      What comes back is the AI's suggestion, labelled as one: you accept or reject each, and adopt (in your own words if you like) or drop a scheme. Nothing changes a mark.
    </p>
  {/snippet}
  {#snippet messages()}
    <Status message={asDone(message)} />
    <Problems {problems} />
  {/snippet}
  {#snippet record()}
    {@const v = view!}
    <dl class="steps">
      <dt>No rubric supplied</dt><dd>{v.noRubric ? "Said so" : "Not said"}</dd>
      <dt>Suggestions of equal credit</dt><dd class={everyDecided ? "done" : v.equalCredit.length ? "attention" : ""}>{v.equalCreditAsked && !v.equalCredit.length ? "The AI suggested none" : `${v.equalCredit.filter((e) => e.decision).length} of ${v.equalCredit.length} decided`}</dd>
      <dt>Schemes suggested</dt><dd>{v.schemes.length}, {v.schemes.filter((s) => s.adopted).length} adopted</dd>
    </dl>
  {/snippet}
  {#snippet work()}
    {#if view}
      <section aria-labelledby="norubric-heading">
        <h2 id="norubric-heading">No rubric supplied</h2>
        {#if view.noRubric}
          <p>You said that no rubric was supplied for this quiz: it was marked from its key alone, or from the marker's own sense of it. The report says so.</p>
          {#if view.noRubric.note}<p>Your note: {view.noRubric.note}</p>{/if}
          <div class="actions"><button type="button" aria-disabled={busy} onclick={withdrawNoRubric}>Take back: no rubric was supplied</button></div>
        {:else if view.rubricSupplied}
          <p>A rubric is held for this assessment, so it can't be said that none was supplied.</p>
        {:else}
          <form onsubmit={sayNoRubric}>
            <label for="norubric-note">If the quiz had no rubric, say so, and how it was marked if you know (optional). It goes in the report in your words, anonymised.</label>
            <textarea id="norubric-note" rows="3" bind:value={note}></textarea>
            <button type="submit" aria-disabled={busy}>Say that no rubric was supplied</button>
          </form>
        {/if}
      </section>

      <section aria-labelledby="equal-heading">
        <h2 id="equal-heading">Different answers that may deserve equal credit</h2>
        <QuizAsk
          id="equal"
          {workspace}
          {proxy}
          what="equal credit"
          sends="Each short-answer or gap-to-fill question is sent alone: its wording, its key, how partial credit is given and the different answers students gave, anonymised. No marks, IDs or counts."
          plan={(o) => planEqualCredit(workspace, proxy, o)}
          run={(p: EqualCreditPlan) => runEqualCredit(workspace, p, { proxy })}
          onKept={kept}
        />
        {#if view.equalCredit.length}
          {@const e = view.equalCredit[current]}
          <div class="actions">
            <button type="button" aria-disabled={current === 0} onclick={() => move(-1)}>Previous suggestion</button>
            <span aria-live="polite">Suggestion {current + 1} of {view.equalCredit.length}</span>
            <button type="button" aria-disabled={current === view.equalCredit.length - 1} onclick={() => move(1)}>Next suggestion</button>
          </div>
          <section class="criterion" aria-labelledby="equal-suggestion-heading">
            <h3 id="equal-suggestion-heading">{e.question}</h3>
            <p>The AI suggests these answers deserve the same credit:</p>
            <ul>{#each e.answers as a, i (i)}<li>{a}</li>{/each}</ul>
            <p>Its reason: {e.reason}</p>
            <p>It relied on: {e.relied_on}. Decision: {e.decision ?? "not decided"}.</p>
            <div class="actions">
              <button type="button" aria-label={`Accept this suggestion, on ${e.question}`} aria-pressed={e.decision === "accepted"} aria-disabled={busy} onclick={() => decide(e.id, e.question, "accepted")}>Accept this suggestion</button>
              <button type="button" aria-label={`Reject this suggestion, on ${e.question}`} aria-pressed={e.decision === "rejected"} aria-disabled={busy} onclick={() => decide(e.id, e.question, "rejected")}>Reject this suggestion</button>
            </div>
          </section>
        {/if}
      </section>

      <section aria-labelledby="schemes-heading">
        <h2 id="schemes-heading">A marking scheme worked back from the marks</h2>
        <QuizAsk
          id="scheme"
          {workspace}
          {proxy}
          what="suggested schemes"
          sends="For each essay or question that earned part marks and has no scheme from its source: its wording, its key, and each different answer with the marks and comments the marker gave it, anonymised. No student's ID."
          blocked={view.noRubric ? null : view.rubricSupplied ? "A rubric is held for this assessment, so there is no scheme to suggest." : "Say that no rubric was supplied, above, before asking the AI to suggest a scheme."}
          plan={(o) => planSchemeSuggestions(workspace, proxy, o)}
          run={(p: SchemePlan) => runSchemeSuggestions(workspace, p, { proxy })}
          onKept={kept}
        />
        {#each view.schemes as s (s.question_id)}
          <section class="criterion" aria-labelledby={`scheme-${s.question_id}`}>
            <h3 id={`scheme-${s.question_id}`}>{s.question}</h3>
            <p>The AI's suggestion, worked back from the marks and comments the marker gave. It is not what the marker used.</p>
            <p>It relied on: {s.relied_on}. What it says the marks and comments don't make clear: {s.not_clear}.</p>
            <label for={`scheme-text-${s.question_id}`}>The scheme, in your words if you change it</label>
            <textarea id={`scheme-text-${s.question_id}`} rows="5" bind:value={drafts[s.question_id]}></textarea>
            <p>{s.adopted ? (s.adopted.edited ? "Adopted, in your words." : "Adopted, as the AI wrote it.") : "Not adopted."}</p>
            <div class="actions">
              <button type="button" aria-label={`${s.adopted ? "Adopt again" : "Adopt this scheme"} for ${s.question}`} aria-disabled={busy} onclick={() => adopt(s.question_id, s.question)}>{s.adopted ? "Adopt again" : "Adopt this scheme"}</button>
              {#if s.adopted}
                <button type="button" aria-label={`Drop the adopted scheme for ${s.question}`} aria-disabled={busy} onclick={() => drop(s.question_id, s.question)}>Drop the adopted scheme</button>
              {/if}
            </div>
          </section>
        {/each}
      </section>
    {/if}
  {/snippet}
  {#snippet actions()}
    <Waiting active={busy} text="Working…" />
  {/snippet}
</StepScreen>
