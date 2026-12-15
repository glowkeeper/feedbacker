<script lang="ts">
  import { tick } from "svelte";
  import TableRegion from "./TableRegion.svelte";
  import { compareWithEmbedded, importRubric, loadAssessment, loadRequest, loadCriteriaMap, loadEmbeddedRubric, loadRubric, RUBRIC, RUBRIC_PROPOSAL, type ProposalRecord, type Rubric, type Workspace } from "../../core/index.ts";
  import { fileSource } from "../../platform/fileSource.ts";
  import { formatNumber } from "../../core/strings.ts";
  import { problemsOf, totalWeight, weightsFrom } from "../forms.ts";
  import Problems from "./Problems.svelte";
  import RubricFromImage from "./RubricFromImage.svelte";
  import Status from "./Status.svelte";
  import { done, info, type Message } from "../messages.ts";
  import { levelsText, weightNote, weightsInNames } from "../rubricView.ts";
  import type { AppProxy } from "../platform.ts";
  import type { StepState } from "../steps.ts";
  import NoRubric from "./NoRubric.svelte";
  import StepScreen from "./StepScreen.svelte";

  let { workspace, proxy, step, onChanged }: { workspace: Workspace; proxy: AppProxy; step: StepState | undefined; onChanged: () => void | Promise<void> } = $props();

  // An online quiz may have had no rubric, which is said here; the rubric form below is for one that had.
  let quizKind = $state(false);
  $effect(() => {
    (workspace.manifest.workspace_type === "marking" ? loadAssessment(workspace).then((a) => a?.assessment_kind) : loadRequest(workspace).then((r) => r.assessment_kind)).then((k) => (quizKind = k === "quiz"), () => (quizKind = false));
  });

  let file: File | null = $state(null);
  let title = $state("");
  let version = $state("1");
  let sheet = $state("");
  let weights: Record<string, string> = $state({}); // a box per criterion in the preview, starting from the file's weights
  let replace = $state(false);
  let busy = $state(false);
  let problems: string[] = $state([]);
  let saveProblems: string[] = $state([]); // why saving failed, shown beside the Save button, with the preview (and what was entered in it) kept
  let warnings: string[] = $state([]);
  let preview = $state<Rubric | null>(null);
  let message: Message | null = $state(null); // not saving is neutral (info)
  let screen: StepScreen;
  let previewHeading: HTMLHeadingElement | undefined = $state();
  let saved = $state<Rubric | null>(null);
  let began = $state<ProposalRecord | null>(null); // the saved rubric began as the AI's proposal, if it did
  let readProblem: string | null = $state(null);
  // The saved rubric against the one the marked views carry: null while no marked view carrying one is imported.
  let compared = $state<{ views: number; lines: string[] } | null | undefined>(undefined); // undefined until it has been read
  const savedTotal = $derived(saved ? saved.criteria.reduce((sum, c) => sum + (c.weight ?? 0), 0) : 0);

  $effect(() => {
    read();
  });

  async function read() {
    try {
      saved = (await workspace.exists(RUBRIC)) ? await loadRubric(workspace) : null;
      // Only a record of the image this rubric was entered from: any other belongs to a rubric it replaced.
      const record = saved && (await workspace.exists(RUBRIC_PROPOSAL)) ? ((await workspace.readJson(RUBRIC_PROPOSAL)) as ProposalRecord) : null;
      began = record && saved?.provenance.source === `image:sha256:${record.image_sha256}` ? record : null;
      const embedded = saved ? await loadEmbeddedRubric(workspace) : null;
      compared = saved && embedded ? { views: embedded.views, lines: compareWithEmbedded(saved, embedded, await loadCriteriaMap(workspace)) } : null;
      readProblem = null;
    } catch (err) {
      saved = null;
      readProblem = err instanceof Error ? err.message : String(err);
    }
  }
  $effect(() => previewHeading?.focus());

  /** Close the preview; focus was in it, so it moves to the screen's heading rather than being lost. */
  async function closePreview() {
    const open = preview !== null;
    preview = null;
    await tick();
    if (open) screen.focusHeading();
  }

  async function run(confirm: boolean) {
    if (!file || busy) return; // buttons stay enabled while busy, so focus isn't lost from them
    busy = true;
    problems = [];
    saveProblems = [];
    warnings = []; // the previous file's warnings belong to it
    message = null;
    try {
      const result = await importRubric(workspace, fileSource(file), {
        title: title.trim() || null,
        version: version.trim() || "1",
        sheet: sheet.trim() || null,
        weights: confirm && preview ? weightsFrom(weights, new Map(preview.criteria.map((c) => [c.id, c.title]))) : new Map(),
        confirm,
        replace,
      });
      warnings = result.warnings;
      if (result.written) {
        replace = false;
        await onChanged(); // the status is read again, so it changes with what is recorded
        await read();
        // Everything changes together: the preview goes, the message and what is saved appear, and focus moves to it.
        preview = null;
        message = done(`Saved the rubric "${result.rubric.title}" (version ${result.rubric.version}): ${result.rubric.criteria.length} criteria.`);
        await screen.shown();
      } else {
        preview = result.rubric;
        weights = Object.fromEntries(result.rubric.criteria.map((c) => [c.id, c.weight === null ? "" : formatNumber(c.weight)]));
      }
    } catch (err) {
      if (confirm && preview) saveProblems = problemsOf(err); // keep the preview, so the named box can be corrected in place
      else {
        problems = problemsOf(err);
        await closePreview();
      }
    } finally {
      busy = false;
    }
  }

  const weightTotal = $derived(totalWeight(weights));

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    return run(false);
  };

  /** Close the preview without saving, and say so. */
  async function dontSave() {
    if (busy) return;
    await closePreview();
    message = info("The rubric wasn't saved.");
  }
  // The weights the criteria's names seem to carry, to point out a box that differs; never used as the weights.
  const named = $derived(preview ? weightsInNames(preview.criteria) : new Map<string, number>());
</script>

  {#snippet importing()}
    <form onsubmit={submit}>
      <fieldset class="group">
        <legend>The file</legend>
        <label for="rubric-file">Rubric file (csv, json, xlsx or docx; for an image, see below)</label>
        <input id="rubric-file" type="file" accept=".csv,.json,.xlsx,.docx" onchange={(e) => (file = (e.currentTarget as HTMLInputElement).files?.[0] ?? null)} required />
        <label for="rubric-sheet">Spreadsheet sheet (optional; otherwise the first)</label>
        <input id="rubric-sheet" type="text" bind:value={sheet} />
      </fieldset>
      <fieldset class="group">
        <legend>About the rubric</legend>
        <label for="rubric-title">Title (optional; otherwise from the file)</label>
        <input id="rubric-title" type="text" bind:value={title} />
        <label for="rubric-version">Version</label>
        <input id="rubric-version" type="text" bind:value={version} />
      </fieldset>
      <label class="check"><input type="checkbox" bind:checked={replace} /> Replace the rubric already imported</label>
      <button type="submit" aria-disabled={busy}>Read the rubric</button>
    </form>
    <RubricFromImage {workspace} {proxy} exists={saved !== null} onSaved={async () => { await onChanged(); await read(); await screen.shown(); }} />
  {/snippet}

<StepScreen bind:this={screen} title="Source rubric" {step} recorded={saved !== null} change="Import the rubric again">
  {#snippet how()}
    <p>
      Import the rubric the marking should follow: CSV or JSON, or a grid in a spreadsheet (xlsx) or Word table (docx), with criteria down the first
      column and levels across the first row, each header following one layout: <code>Excellent (85)</code>, or marks and a band such as <code>78, 75, 72 (1st)</code> (a level with several marks is worth the middle one). A criterion's weight can end its name, as in <code>Method (25%)</code>. A grid is shown for you to check before it is saved, with notes on how it was read. Import it before the
      original marking, which is mapped onto it.
    </p>
  {/snippet}
  {#snippet messages()}
    <Status {message} />
    <Problems {problems} />
    {#if warnings.length}<Problems problems={warnings} title="Notes, including how it was read (the rubric was still read):" kind="note" />{/if}
    {#if readProblem}<Problems problems={[readProblem]} title="The saved rubric can't be read:" />{/if}
  {/snippet}
  {#snippet record()}
    {@const r = saved!}
    <p>"{r.title}" (version {r.version}): {r.criteria.length} criteria. Labels are kept exactly as written.</p>
    {#if r.provenance.source.startsWith("image:")}
      <p>Entered from an image of the rubric, kept with it as its source ({r.provenance.source.slice(0, 20)}…).</p>
    {/if}
    {#if began}
      <p>It began as the AI's proposal ({began.model}, {began.at.slice(0, 10)}), which you checked against the image and saved.</p>
    {/if}
    <TableRegion label="The saved rubric's criteria">
      <table>
        <caption>Each criterion, its weight and its levels</caption>
        <thead><tr><th scope="col">Criterion</th><th scope="col">Weight</th><th scope="col">Levels</th></tr></thead>
        <tbody>
          {#each r.criteria as c (c.id)}
            <tr>
              <th scope="row">{c.title}</th>
              <td class={c.weight === null ? "attention" : ""}>{c.weight === null ? "Not set" : `${formatNumber(c.weight)}%`}</td>
              <td>{levelsText(c)}</td>
            </tr>
          {/each}
        </tbody>
        <tfoot><tr><th scope="row">Total</th><td>{formatNumber(savedTotal)}%</td><td></td></tr></tfoot>
      </table>
    </TableRegion>
    {#if r.criteria.some((c) => c.weight === null)}
      <p class="hint">Overall marks from levels need every criterion's weight: import the rubric again and enter them in the check before saving.</p>
    {/if}
    {#each r.criteria as criterion (criterion.id)}
      <details class="levels">
        <summary>Levels of {criterion.title}</summary>
        <TableRegion label={`Saved levels of ${criterion.title}`}>
          <table>
            <caption>{criterion.title}</caption>
            <thead><tr><th scope="col">Level</th><th scope="col">Points</th><th scope="col">Descriptor</th></tr></thead>
            <tbody>
              {#each criterion.levels as level (level.id)}
                <tr><th scope="row">{level.label}</th><td>{level.points ?? "—"}</td><td>{level.descriptor}</td></tr>
              {/each}
            </tbody>
          </table>
        </TableRegion>
      </details>
    {/each}
    {#if compared !== undefined}<h3>Compared with the marked views' rubric</h3>{/if}
    {#if compared === undefined}
      <!-- not read yet -->
    {:else if compared === null}
      <p>There is nothing to compare with: no marked view imported carries a rubric (the marking may have been done elsewhere, or not imported yet). Marked views that do are imported on Original marking, and the platform's own copy of the rubric is then compared here.</p>
    {:else if compared.lines.length === 0}
      <p class="done">The rubric on {compared.views === 1 ? "the marked view" : `${compared.views} marked views`} says what the saved rubric says: no differences in criteria, weights, maxima or levels.</p>
    {:else}
      <p>
        The marked views carry the marking platform's own copy of the rubric, kept as shown (never as the source rubric). It differs from the saved rubric in {compared.lines.length}
        {compared.lines.length === 1 ? "way" : "ways"}; nothing was changed. Check each against the rubric you entered.
      </p>
      <ul class="notes">
        {#each compared.lines as line, i (i)}<li>{line}</li>{/each}
      </ul>
    {/if}
  {/snippet}
  {#snippet outcome()}
    {#if preview}
      <section aria-labelledby="preview-heading">
        <h2 id="preview-heading" tabindex="-1" bind:this={previewHeading}>Check the rubric before saving it</h2>
        <p>"{preview.title}" (version {preview.version}): {preview.criteria.length} criteria. Labels are kept exactly as written.</p>
        <fieldset>
          <legend>Criterion weights</legend>
          <p class="hint" id="weights-hint">
            A criterion's weight is its share of the overall mark, as a percentage, one per criterion. They start from the file; enter any it doesn't give. They are needed to work out an overall mark from levels.
          </p>
          <div class="per-criterion">
            {#each preview.criteria as c, i (c.id)}
              {@const note = weightNote(named.get(c.id), weights[c.id] ?? "")}
              <label for={`weight-${i}`}>Weight of {c.title}</label>
              <span class="with-unit"
                ><input id={`weight-${i}`} type="text" inputmode="decimal" bind:value={weights[c.id]} aria-describedby={note ? `weights-hint weight-note-${i}` : "weights-hint"} /><span
                  aria-hidden="true">%</span
                ></span
              >
              {#if note}<p class="row-note attention" id={`weight-note-${i}`}>{note}</p>{/if}
            {/each}
          </div>
          <p aria-live="polite">
            {#if weightTotal === null}
              Total: a weight isn't a number yet.
            {:else if weightTotal === 0}
              No weights entered.
            {:else}
              Total: {formatNumber(weightTotal)}%{Math.abs(weightTotal - 100) > 1e-9 ? " (they usually add up to 100%)" : ""}
            {/if}
          </p>
        </fieldset>
        {#each preview.criteria as criterion (criterion.id)}
          <TableRegion label={`Levels of ${criterion.title}`}>
            <table>
              <caption>{criterion.title}</caption>
              <thead><tr><th scope="col">Level</th><th scope="col">Points</th><th scope="col">Descriptor</th></tr></thead>
              <tbody>
                {#each criterion.levels as level (level.id)}
                  <tr><th scope="row">{level.label}</th><td>{level.points ?? "—"}</td><td>{level.descriptor}</td></tr>
                {/each}
              </tbody>
            </table>
          </TableRegion>
        {/each}
        <Problems problems={saveProblems} title="The rubric wasn't saved:" />
        <div class="actions">
          <button type="button" onclick={() => run(true)} aria-disabled={busy}>Save this rubric</button>
          <button type="button" onclick={dontSave} aria-disabled={busy}>Don't save it</button>
        </div>
      </section>
    {/if}
  {/snippet}
  {#snippet actions()}
    {#if quizKind}<NoRubric {workspace} {onChanged} />{/if}
    {#if quizKind}<details><summary>The quiz had a rubric: import it</summary>{@render importing()}</details>{:else}{@render importing()}{/if}
  {/snippet}
</StepScreen>
