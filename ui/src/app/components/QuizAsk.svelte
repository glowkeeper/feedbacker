<script lang="ts" generics="P extends QuizPlan<QuizAsk>, Made">
  /**
   * Asking the AI one thing about a quiz, in the three moves every request has: plan what would be sent, check it, confirm and send. The plan shows each
   * question's request exactly as it would be sent, with a worst-case cost; nothing is sent until it is confirmed, and an identifier found is listed and
   * never sent. What the run kept, why it stopped if it did, and what it spent are said afterwards.
   */
  import { DEFAULT_CAP_USD, sentFigures, DEFAULT_MODEL, type ProxyHealth, type QuizAsk, type QuizPlan, type QuizRun, IdentifiersFound, type IdentifierMatch, type Workspace } from "../../core/index.ts";
  import { parseMark, problemsOf } from "../forms.ts";
  import { asking, done, info, type Message } from "../messages.ts";
  import type { AppProxy } from "../platform.ts";
  import FoundIdentifiers from "./FoundIdentifiers.svelte";
  import Problems from "./Problems.svelte";
  import Status from "./Status.svelte";
  import TableRegion from "./TableRegion.svelte";
  import Waiting from "./Waiting.svelte";

  /** The pictures a request carries, by hash (never the image), as the plan says them: the educator approved each on the Anonymisation step. */
  const sentPictures = (ask: QuizAsk) => {
    const sent = sentFigures(ask.request);
    return sent.length ? sent.map((f) => `${f.placeholder} (${f.approved_sha256.slice(0, 8)}…)`).join(", ") : "None";
  };

  let {
    id,
    workspace,
    proxy,
    what,
    sends,
    plan: makePlan,
    run: sendPlan,
    onKept,
    blocked = null,
  }: {
    /** Makes this request's ids unique on the screen. */
    id: string;
    workspace: Workspace;
    proxy: AppProxy;
    /** What is asked for, in the words of the buttons: "equal credit". */
    what: string;
    /** What is sent and what comes back, in a sentence. */
    sends: string;
    plan: (options: { model: string; capUsd: number }) => Promise<P>;
    run: (plan: P) => Promise<QuizRun<Made>>;
    /** After a run kept something: the screen reads what is recorded again. */
    onKept: () => void | Promise<void>;
    /** Why asking can't be done yet, if it can't. */
    blocked?: string | null;
  } = $props();

  const words = $derived(asking(what));
  const usd = (n: number) => `$${n.toFixed(4)}`;

  let health: ProxyHealth | null = $state(null);
  let model = $state(DEFAULT_MODEL);
  let limit = $state(String(DEFAULT_CAP_USD));
  let busy = $state(false);
  let problems: string[] = $state([]);
  let message: Message | null = $state(null);
  let sending: string | null = $state(null);
  let plan: P | null = $state(null);
  let result: QuizRun<Made> | null = $state(null);
  let found: IdentifierMatch[] = $state([]);
  let planHeading: HTMLHeadingElement | undefined = $state();
  let resultHeading: HTMLHeadingElement | undefined = $state();

  $effect(() => {
    proxy.health().then(
      (h) => (health = h),
      (err) => (problems = problemsOf(err)),
    );
  });
  $effect(() => {
    if (plan) planHeading?.focus();
  });
  $effect(() => {
    if (result) resultHeading?.focus();
  });

  async function makeThePlan(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return; // buttons stay enabled while busy, so focus isn't lost from them
    busy = true;
    problems = [];
    message = null;
    plan = null;
    result = null;
    found = [];
    try {
      plan = await makePlan({ model, capUsd: parseMark(limit, "the spend limit") ?? DEFAULT_CAP_USD });
    } catch (err) {
      if (err instanceof IdentifiersFound) found = err.matches;
      problems = problemsOf(err);
    } finally {
      busy = false;
    }
  }

  function dontSend() {
    if (busy) return;
    plan = null;
    message = info("Nothing was sent.");
  }

  async function confirmAndRun() {
    if (!plan || busy) return;
    busy = true;
    problems = [];
    sending = words.waiting("Each question can take a minute or more. Keep this page open until it has finished.");
    try {
      result = await sendPlan(plan);
      plan = null;
      await onKept();
      message = done(`Spent ${usd(result.spentUsd)}. What came back is a suggestion, never a mark.`);
    } catch (err) {
      problems = problemsOf(err);
    } finally {
      busy = false;
      sending = null;
    }
  }
</script>

<Status {message} />
<Problems {problems} />
{#if found.length}<FoundIdentifiers id={`${id}-identifiers`} {workspace} groups={[["What would be sent", found]]} what="Text" />{/if}

{#if blocked}
  <p class="hint">{blocked}</p>
{:else}
  <form onsubmit={makeThePlan}>
    <p class="hint">{sends}</p>
    <fieldset class="group">
      <legend>The run</legend>
      <label for={`${id}-model`}>Model</label>
      <select id={`${id}-model`} bind:value={model}>
        {#each Object.keys(health?.prices ?? { [DEFAULT_MODEL]: null }) as m (m)}<option value={m}>{m}</option>{/each}
      </select>
      <label for={`${id}-limit`}>Spend limit for this run (USD)</label>
      <input id={`${id}-limit`} type="text" inputmode="decimal" bind:value={limit} />
    </fieldset>
    <button type="submit" aria-disabled={busy}>{words.plan}</button>
  </form>
{/if}

{#if plan}
  <section aria-labelledby={`${id}-plan-heading`}>
    <h3 id={`${id}-plan-heading`} tabindex="-1" bind:this={planHeading}>{words.check}</h3>
    <TableRegion label={`What would be sent: ${what}`}>
      <table>
        <caption>One request for each question, exactly as it would be sent, through the local proxy. Open a row to read it in full.</caption>
        <thead><tr><th scope="col">Question</th><th scope="col">Left out</th><th scope="col">Pictures sent</th><th scope="col">What is sent</th></tr></thead>
        <tbody>
          {#each plan.asks as ask (ask.key)}
            <tr>
              <th scope="row">{ask.label}</th>
              <td>{ask.left_out ? `${ask.left_out} answers beyond the most given` : "Nothing"}</td>
              <td>{sentPictures(ask)}</td>
              <td>
                <details>
                  <summary>Show exactly what is sent for {ask.label}</summary>
                  <pre>{ask.text}</pre>
                </details>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </TableRegion>
    <p>
      With {plan.model}, at most <strong>{usd(plan.cost)}</strong> in all, a worst case that assumes every reply is as long as it can be. The run stops at the ${plan.capUsd} limit{plan.cost > plan.capUsd ? `, which is less than this: raise it to send every question` : ""}.
    </p>
    <div class="actions">
      <button type="button" onclick={confirmAndRun} aria-disabled={busy}>Confirm and send</button>
      <button type="button" onclick={dontSend} aria-disabled={busy}>Don't send</button>
    </div>
    <Waiting active={sending !== null} text={sending ?? ""} />
  </section>
{/if}

{#if result}
  <section aria-labelledby={`${id}-result-heading`}>
    <h3 id={`${id}-result-heading`} tabindex="-1" bind:this={resultHeading}>What came back</h3>
    <p>Kept {result.suggestions.length} suggestion{result.suggestions.length === 1 ? "" : "s"}. Spent {usd(result.spentUsd)}.</p>
    {#if result.stopped}
      <Problems problems={[`The run stopped before every question was asked: ${result.stopped}. What was made before it is kept; ask again to go on.`]} />
    {/if}
    {#if result.warnings.length}<Problems problems={result.warnings} title="Please check:" kind="note" />{/if}
  </section>
{/if}
