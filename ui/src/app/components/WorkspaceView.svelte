<script lang="ts">
  import { setContext, tick } from "svelte";
  import type { Workspace } from "../../core/index.ts";
  import type { AppProxy, Notice, Platform } from "../platform.ts";
  import { progressOf, progressText, statusWord, stepList, stepNumbers, type NavEntry, type Navigation, type StepDef, type StepId, type StepState } from "../steps.ts";
  import AnonymisationView from "./AnonymisationView.svelte";
  import ModuleBar from "./ModuleBar.svelte";
  import DeleteWorkspace from "./DeleteWorkspace.svelte";
  import MarkingView from "./MarkingView.svelte";
  import ReadingView from "./ReadingView.svelte";
  import ReviewView from "./ReviewView.svelte";
  import ExportView from "./ExportView.svelte";
  import BriefImport from "./BriefImport.svelte";
  import QuizAi from "./QuizAi.svelte";
  import QuizChecks from "./QuizChecks.svelte";
  import QuizExport from "./QuizExport.svelte";
  import QuizReport from "./QuizReport.svelte";
  import QuizMarking from "./QuizMarking.svelte";
  import QuizFeedback from "./QuizFeedback.svelte";
  import QuizImport from "./QuizImport.svelte";
  import OriginalsImport from "./OriginalsImport.svelte";
  import OverviewView from "./OverviewView.svelte";
  import AssessmentForm from "./AssessmentForm.svelte";
  import CohortImport from "./CohortImport.svelte";
  import MarkingWork from "./MarkingWork.svelte";
  import FeedbackView from "./FeedbackView.svelte";
  import MarkingExport from "./MarkingExport.svelte";
  import type { EditRequest } from "../feedbackWork.ts";
  import MarkingOverview from "./MarkingOverview.svelte";
  import RequestForm from "./RequestForm.svelte";
  import RubricImport from "./RubricImport.svelte";
  import Waiting from "./Waiting.svelte";

  let {
    workspace,
    navigation,
    proxy,
    platform,
    onOpen,
    onClose,
    onDeleted,
  }: {
    workspace: Workspace;
    navigation: Navigation;
    proxy: AppProxy;
    platform: Platform;
    /** Open another workspace of the module this one is in (the module itself, or another assessment). */
    onOpen: (ws: Workspace) => void;
    onClose: () => void;
    onDeleted: (what: Notice) => void;
  } = $props();

  // The steps of this workspace's type, as its navigation supplies them.
  const allEntries = $derived(navigation.entries);
  // Steps the kind of assessment doesn't use are left out, and a group with none left goes too.
  const shown = (s: StepDef) => !states?.get(s.id)?.hidden;
  const entries = $derived(allEntries.flatMap((e): NavEntry[] => ("step" in e ? (shown(e.step) ? [e] : []) : e.steps.some(shown) ? [{ ...e, steps: e.steps.filter(shown) }] : [])));
  const numbers = $derived(stepNumbers(entries)); // each step's place in the working order, drawn beside it
  const byId = $derived(new Map(stepList(allEntries).map((s) => [s.id, s])));

  let section = $state<StepId | "delete">("overview");
  /** A piece of feedback to edit, asked for from Export: the Feedback screen takes it when it opens. */
  let editing = $state<EditRequest | null>(null);
  async function edit(request: EditRequest) {
    editing = request;
    await go("feedback");
  }
  let version = $state(0); // bumped after a change, so the overview and the steps read the workspace again
  /**
   * Something changed: the overview and the steps read the workspace again. It resolves once the steps are read, so a
   * screen that waits for it shows its status and what it recorded together.
   */
  async function changed() {
    version += 1;
    await tick(); // the effect below starts the new reading
    await pending;
    await tick();
  }

  // Each step's status and lock, read from the workspace as it is now. If the states can't be read, every step but the first is locked, with why.
  let states = $state<Map<StepId, StepState> | null>(null);
  let pending: Promise<Map<StepId, StepState>> = Promise.resolve(new Map()); // the latest reading, which go() waits for
  $effect(() => {
    void version;
    const reading = navigation.states(workspace).catch((err: Error) => {
      const locked = [{ text: `The workspace couldn't be read to check this step: ${err.message}`, goTo: null }];
      return new Map<StepId, StepState>(stepList(entries).map((s, i) => [s.id, { status: null, reason: null, locked: i === 0 ? null : locked }]));
    });
    pending = reading;
    reading.then((s) => {
      if (pending === reading) states = s; // a later reading wins
    });
  });

  setContext("go-to-step", (id: StepId) => void go(id)); // for a screen that says what to do next, and where
  /** The step being opened, said while the workspace is read to open it (which takes a while in a large one: nothing else changes until then). */
  let opening = $state<string | null>(null);
  /** Open a step once its lock is known, so a step chosen straight after a change is judged on the workspace as it now is. */
  async function go(id: StepId | "delete") {
    if (id !== "delete") {
      // Said only if it takes a moment, so that an instant change of screen is not announced as a wait.
      const label = byId.get(id)?.label ?? null;
      const timer = setTimeout(() => (opening = label), 150);
      try {
        states = await pending;
      } finally {
        clearTimeout(timer);
        opening = null;
      }
    }
    section = id;
  }

  const progress = $derived(states ? progressText(progressOf(entries, states)) : null); // as the home screen shows it
  const locked = $derived(section === "delete" ? null : (states?.get(section)?.locked ?? null));
  const statusText = (s: StepDef) => statusWord(states?.get(s.id), s.optional);
  /** A group shown as one item says how far its required steps have got, or that it is optional when it has none. */
  function groupWord(steps: StepDef[]): string {
    const own = steps.filter((s) => !s.optional || states?.get(s.id)?.required);
    const kinds = own.map((s) => (states?.get(s.id)?.locked ? "missing" : (states?.get(s.id)?.status ?? "missing")));
    if (!own.length) return "Optional";
    return kinds.every((k) => k === "done") ? "Done" : kinds.every((k) => k === "missing") ? "Not started" : "Needs attention";
  }

  const heading = (id: StepId | "delete") => (id === "delete" ? "Delete this workspace" : byId.get(id)!.heading);
  let lockedHeading: HTMLHeadingElement | undefined = $state();
  $effect(() => {
    document.title = `${locked ? `${byId.get(section as StepId)!.label} isn't available yet` : heading(section)} – ${workspace.manifest.name} – Feedbacker`;
  });
  $effect(() => {
    if (locked) lockedHeading?.focus();
  });
</script>

{#snippet item(s: StepDef)}
  {@const status = statusText(s)}
  {#if numbers.has(s.id)}<span class="step-number" aria-hidden="true">{numbers.get(s.id)}</span>{/if}
  <button type="button" aria-current={section === s.id ? "page" : undefined} aria-describedby={status ? `step-status-${s.id}` : undefined} onclick={() => go(s.id)}
    >{s.label}</button
  >
  {#if status}<span class="step-status {states?.get(s.id)?.locked ? 'locked' : states?.get(s.id)?.status}" id={`step-status-${s.id}`}>{status}</span>{/if}
{/snippet}

<div class="workspace-head">
  <p class="where">{workspace.manifest.workspace_type === "marking" ? "Marking" : "Moderation"} workspace <strong>{workspace.manifest.name}</strong> at <code>{workspace.registration.path}</code></p>
  <p class="actions">
    <button type="button" onclick={onClose}>Close this workspace</button>
    <button type="button" aria-current={section === "delete" ? "page" : undefined} onclick={() => go("delete")}>Delete this workspace…</button>
  </p>
  {#if workspace.module}<ModuleBar {workspace} {platform} {onOpen} />{/if}
</div>
<div class="workspace-bar">
  <nav aria-label={navigation.label}>
    <ol class="steps-nav">
      {#each entries as entry ("step" in entry ? entry.step.id : entry.group)}
        {#if "step" in entry}
          <li class="step">{@render item(entry.step)}</li>
        {:else if entry.tabs}
          {@const current = entry.steps.some((s) => s.id === section)}
          {@const word = groupWord(entry.steps)}
          <li class="step">
            <button type="button" aria-current={current ? "page" : undefined} onclick={() => go(current ? (section as StepId) : entry.steps[0].id)}>{entry.group}</button>
            <span class="step-status {word === 'Done' ? 'done' : word === 'Needs attention' ? 'attention' : word === 'Not started' ? 'missing' : ''}">{word}</span>
          </li>
        {:else}
          <li class="step-group">
            <span class="group-name" id={`step-group-${entry.group}`}>{entry.group}</span>
            <ol aria-labelledby={`step-group-${entry.group}`}>
              {#each entry.steps as s (s.id)}<li class="step">{@render item(s)}</li>{/each}
            </ol>
          </li>
        {/if}
      {/each}
    </ol>
  </nav>
  {#each entries as entry ("step" in entry ? entry.step.id : entry.group)}
    {#if "group" in entry && entry.tabs && entry.steps.some((s) => s.id === section)}
      <nav aria-label={`${entry.group} steps`} class="tabs-nav">
        <ol class="steps-nav">
          {#each entry.steps as s (s.id)}
            {@const status = statusText(s)}
            <li class="step">
              {#if numbers.has(s.id)}<span class="step-number" aria-hidden="true">{numbers.get(s.id)}</span>{/if}
              <button type="button" aria-current={section === s.id ? "page" : undefined} aria-describedby={status ? `step-status-${s.id}` : undefined} onclick={() => go(s.id)}>{s.tab ?? s.label}</button>
              {#if status}<span class="step-status {states?.get(s.id)?.locked ? 'locked' : states?.get(s.id)?.status}" id={`step-status-${s.id}`}>{status}</span>{/if}
            </li>
          {/each}
        </ol>
      </nav>
    {/if}
  {/each}
</div>

<Waiting active={opening !== null} text={`Opening ${opening}: reading the workspace…`} />

{#if locked}
  {@const step = byId.get(section as StepId)!}
  <h1 tabindex="-1" bind:this={lockedHeading}>{step.label} isn't available yet</h1>
  <p>{step.label} opens when this is done:</p>
  <ul class="locked-reasons">
    {#each locked as reason, i (i)}
      <li>
        {reason.text}{#if reason.goTo}{" "}<button type="button" onclick={() => go(reason.goTo!)}>Go to {byId.get(reason.goTo)!.label}</button>{/if}
      </li>
    {/each}
  </ul>
{:else if section === "overview"}
  {#key version}
    {#if workspace.manifest.workspace_type === "marking"}<MarkingOverview {workspace} {progress} onChanged={changed} />{:else}<OverviewView {workspace} {progress} />{/if}
  {/key}
{:else if section === "assessment"}
  <AssessmentForm {workspace} step={states?.get("assessment")} onChanged={changed} />
{:else if section === "cohort"}
  <CohortImport {workspace} step={states?.get("cohort")} onChanged={changed} />
{:else if section === "request"}
  <RequestForm {workspace} step={states?.get("request")} onChanged={changed} />
{:else if section === "originals"}
  <OriginalsImport {workspace} step={states?.get("originals")} onChanged={changed} />
{:else if section === "rubric"}
  <RubricImport {workspace} {proxy} step={states?.get("rubric")} onChanged={changed} />
{:else if section === "brief"}
  <BriefImport {workspace} step={states?.get("brief")} onChanged={changed} />
{:else if section === "quiz"}
  <QuizImport {workspace} step={states?.get("quiz")} onChanged={changed} />
{:else if section === "quizchecks"}
  <QuizChecks {workspace} step={states?.get("quizchecks")} onChanged={changed} />
{:else if section === "quizreport"}
  <QuizReport {workspace} step={states?.get("quizreport")} onChanged={changed} />
{:else if section === "quizexport"}
  <QuizExport {workspace} step={states?.get("quizexport")} onChanged={changed} />
{:else if section === "quizai"}
  <QuizAi {workspace} {proxy} step={states?.get("quizai")} onChanged={changed} />
{:else if section === "quizmarking"}
  <QuizMarking {workspace} {proxy} step={states?.get("quizmarking")} onChanged={changed} />
{:else if section === "quizfeedback"}
  <QuizFeedback {workspace} {proxy} step={states?.get("quizfeedback")} onChanged={changed} />
{:else if section === "anonymisation"}
  <AnonymisationView {workspace} step={states?.get("anonymisation")} onChanged={changed} />
{:else if section === "marking"}
  <MarkingView {workspace} step={states?.get("marking")} onChanged={changed} />
{:else if section === "reading"}
  <ReadingView {workspace} {proxy} step={states?.get("reading")} onChanged={changed} />
{:else if section === "feedback"}
  <FeedbackView {workspace} {proxy} step={states?.get("feedback")} onChanged={changed} edit={editing} onEditTaken={() => (editing = null)} onBackToExport={() => go("export")} />
{:else if section === "mark"}
  <MarkingWork {workspace} step={states?.get("mark")} onChanged={changed} />
{:else if section === "review"}
  <ReviewView {workspace} {proxy} step={states?.get("review")} onChanged={changed} />
{:else if section === "export"}
  {#if workspace.manifest.workspace_type === "marking"}
    <MarkingExport {workspace} step={states?.get("export")} onChanged={changed} onEdit={edit} />
  {:else}
    <ExportView {workspace} {proxy} step={states?.get("export")} onChanged={changed} />
  {/if}
{:else if section === "delete"}
  <DeleteWorkspace {workspace} {onDeleted} />
{/if}
