<script lang="ts">
  import { tick } from "svelte";
  import { chooseReviewMode, criterionMax, entryMark, outOfOf, quickMarks, recordJudgement, recordSubmissionMark, reveal, showProposals, takesMark, type Criterion, type Level, type ReviewMode, type Workspace } from "../../core/index.ts";
  import { formatNumber } from "../../core/strings.ts";
  import { parseMark, problemsOf } from "../forms.ts";
  import { loadMarkingWork, provisionalText, type MarkingWork } from "../markingWork.ts";
  import { asDone } from "../messages.ts";
  import { criterionStatus, passageAt, reviewChoices, type Passage } from "../review.ts";
  import type { StepState } from "../steps.ts";
  import GradeScaleSettings from "./GradeScaleSettings.svelte";
  import Problems from "./Problems.svelte";
  import Status from "./Status.svelte";
  import StepScreen from "./StepScreen.svelte";
  import TakeProposals from "./TakeProposals.svelte";

  let { workspace, step, onChanged }: { workspace: Workspace; step: StepState | undefined; onChanged: () => void | Promise<void> } = $props();

  let choices: { id: string; label: string }[] = $state([]);
  let proposalsShown = $state(false); // the cohort's proposals are shown only when the educator asks, so none is seen before they choose a review mode
  let chosen = $state("");
  let marking: MarkingWork | null = $state(null);
  let drafts: Record<string, { level: string; mark: string; levelFromAi: boolean; comment: string; fromAi: boolean }> = $state({});
  let overallDraft = $state({ mark: "", comment: "" });
  let overallTouched = false; // once the educator types an overall mark, it is no longer filled in from their criterion marks
  let busy = $state(false);
  let revealing = $state(false);
  let revealProblems: string[] = $state([]);
  /** Choosing to see the cohort's proposals is kept for each submission listed (they are then reviewed openly), so it holds after leaving the screen, and none can be chosen blind after being seen. */
  async function showCohortProposals() {
    if (revealing) return;
    revealing = true;
    revealProblems = [];
    try {
      await showProposals(workspace);
      proposalsShown = true;
      await onChanged();
    } catch (err) {
      revealProblems = problemsOf(err);
    } finally {
      revealing = false;
    }
  }
  let problems: string[] = $state([]);
  // A grade scale saved makes every mark listed for taking in a set out of date: the list is read afresh, and the confirmation that it was read starts again.
  let scaleVersion = $state(0);
  async function changedScale() {
    scaleVersion += 1;
    await onChanged();
  }
  let message: string | null = $state(null);
  // The outcome of recording a criterion or the overall mark, beside its button.
  let recordProblem: { id: string; problems: string[] } | null = $state(null);
  // What taking the AI's proposal did, said beside its buttons: the level it chooses is further down the pane, and may be out of view.
  let tookNote: { id: string; text: string } | null = $state(null);
  let overallNote: string | null = $state(null);
  let overallProblems: string[] = $state([]);
  let heading: HTMLHeadingElement | undefined = $state();
  let frame: HTMLElement | undefined = $state();
  let opened = $state(0); // bumped when a submission is opened, to move focus to it
  let page = $state(""); // the criterion shown in the right-hand pane
  let pageOf = "";
  let pageHeading: HTMLHeadingElement | undefined = $state();
  let overallHeading: HTMLHeadingElement | undefined = $state();
  let highlight: { passage: Passage; what: string } | null = $state(null);
  let highlighted: HTMLElement | undefined = $state();
  let textPane: HTMLElement | undefined = $state();

  $effect(() => {
    reviewChoices(workspace).then(
      (c) => {
        choices = c;
        chosen ||= c[0]?.id ?? "";
      },
      (err) => (problems = problemsOf(err)),
    );
  });
  $effect(() => {
    if (!opened) return;
    heading?.focus({ preventScroll: true });
    frame?.scrollIntoView({ block: "start" });
  });
  $effect(() => {
    if (!highlight || !highlighted || !textPane) return;
    if (getComputedStyle(textPane).overflowY === "auto") textPane.scrollTo({ top: Math.max(0, highlighted.offsetTop - textPane.clientHeight / 2) });
    else highlighted.scrollIntoView({ block: "center" });
  });

  async function openSubmission(id: string) {
    if (busy) return; // buttons stay enabled while busy, so focus isn't lost from them
    busy = true;
    problems = [];
    message = null;
    try {
      chosen = id;
      show(await loadMarkingWork(workspace, id));
    } catch (err) {
      marking = null;
      problems = problemsOf(err);
    } finally {
      busy = false;
    }
  }
  function open(event: SubmitEvent) {
    event.preventDefault();
    void openSubmission(chosen);
  }

  /** A criterion's mark as the box shows it: the one recorded, or the level's points. */
  function markText(c: Criterion, entry: { level_id: string; mark: number | null } | null): string {
    if (!entry) return "";
    const mark = entryMark(c, entry);
    return mark === null ? "" : formatNumber(mark);
  }
  const prefill = (w: MarkingWork) => (w.implied === null ? "" : formatNumber(w.implied));

  /** Show a submission afresh, each criterion's form starting from what is recorded. */
  function show(w: MarkingWork) {
    const r = w.review;
    marking = w;
    recordProblem = null;
    tookNote = null; // another submission's has the same criteria: what was taken on one isn't said on the next
    overallNote = null;
    overallProblems = [];
    const revising = r.mode === "blind" && r.revealedAt !== null;
    drafts = Object.fromEntries(
      r.rubric.criteria.map((c) => {
        const j = r.judgements.get(c.id);
        const entry = revising ? (j?.revised ?? j?.first ?? null) : (j?.first ?? null);
        return [
          c.id,
          {
            level: entry?.level_id ?? "",
            mark: markText(c, entry),
            levelFromAi: (entry?.level_from_suggestion ?? null) !== null && entry?.level_from_suggestion === r.readings.get(c.id)?.id,
            comment: entry?.comment ?? "",
            fromAi: entry?.comment_derived_from_ai ?? false,
          },
        ];
      }),
    );
    overallTouched = false;
    overallDraft = { mark: w.overall ? formatNumber(w.overall.mark) : prefill(w), comment: w.overall?.comment ?? "" };
    if (pageOf !== r.id || !r.rubric.criteria.some((c) => c.id === page)) {
      page = r.rubric.criteria[0]?.id ?? "";
      pageOf = r.id;
      highlight = null;
    }
    opened += 1;
  }

  /**
   * Move to another page, with focus on its heading; or, going on from a recorded level (`toWork`), on where the next one starts: the
   * button that takes the AI's proposed level, or else the levels.
   */
  async function turnTo(id: string, toWork = false) {
    page = id;
    if (!toWork) message = null; // what the last action said is not about this page
    await tick();
    const start = toWork ? (document.getElementById(`take-${id}`) ?? document.querySelector<HTMLElement>(`input[name="level-${id}"]`)) : null;
    (start ?? pageHeading)?.focus();
  }
  const toOverall = () => overallHeading?.focus();

  async function act(what: (w: MarkingWork) => Promise<string>) {
    if (!marking || busy) return;
    busy = true;
    problems = [];
    message = null;
    try {
      const done = await what(marking);
      await onChanged();
      show(await loadMarkingWork(workspace, marking.review.id));
      message = done;
    } catch (err) {
      problems = problemsOf(err);
    } finally {
      busy = false;
    }
  }
  const choose = (mode: ReviewMode) =>
    act(async (w) => {
      await chooseReviewMode(workspace, w.review.id, mode);
      return mode === "blind" ? `Marking ${w.review.id} blind: the AI's proposals stay hidden until you reveal them.` : `Marking ${w.review.id} with the AI's proposals shown.`;
    });
  const revealAll = () =>
    act(async () => {
      await reveal(workspace, marking!.review.id);
      return "Revealed the AI's proposals. Your levels are kept as you recorded them; you may record a revision of any criterion.";
    });

  const markedLevel = (c: Criterion) => {
    const l = c.levels.find((x) => x.id === drafts[c.id]?.level);
    return l && takesMark(l) ? l : null;
  };
  const markRule = (c: Criterion, l: Level, picks: number[]) =>
    l.min_mark !== null || l.max_mark !== null
      ? `Within ${l.label}: a mark from ${l.min_mark ?? 0} to ${l.max_mark ?? criterionMax(c) ?? "the maximum"}${picks.length ? `, for example ${picks.join(", ")}` : ""}.`
      : `Within ${l.label}: ${picks.join(", ")}, or another mark nearer ${l.label} than any other level.`;
  function chooseLevel(c: Criterion, levelId: string, fromAi: boolean) {
    drafts[c.id].level = levelId;
    drafts[c.id].levelFromAi = fromAi;
    drafts[c.id].mark = markText(c, { level_id: levelId, mark: null });
  }
  /** Take the AI's proposed level, in one action; it is recorded as taken from the proposal while it is unchanged. */
  function takeProposal(c: Criterion, levelId: string) {
    chooseLevel(c, levelId, true);
    tookNote = { id: c.id, text: `Your level is now ${levelLabel(c, levelId)}, taken from the AI's proposal. Check it below, then record.` };
  }

  /**
   * Take the AI's proposed level and record it, then go on: one action for a criterion where the proposal is what you would mark. The mark is the level's
   * own, a note you have written (or started from the AI's draft) is kept, and it is recorded as taken from the proposal, exactly as taking it and recording it apart would.
   */
  async function takeProposalAndRecord(c: Criterion, levelId: string, next: string | null) {
    chooseLevel(c, levelId, true);
    await record(c, next);
  }

  /** Start the comment from the AI's draft, in one action; it is recorded as derived from the AI however much it is changed. */
  function startFromDraft(c: Criterion, text: string) {
    drafts[c.id].comment = text;
    drafts[c.id].fromAi = true;
    tookNote = { id: c.id, text: "Your note now starts from the AI's draft. Read it below, change what you need to, then record." };
  }
  function writeOwn(c: Criterion) {
    drafts[c.id].comment = "";
    drafts[c.id].fromAi = false;
    document.getElementById(`comment-${c.id}`)?.focus();
  }

  /** Record a criterion, then go on to the next one (or the overall mark, after the last). */
  async function record(c: Criterion, next: string | null) {
    if (!marking || busy) return;
    const draft = drafts[c.id];
    busy = true;
    recordProblem = null;
    tookNote = null;
    problems = [];
    message = null;
    try {
      if (!draft.level) throw new Error(`choose your level for ${c.title} first`);
      const suggested = marking.review.readings.get(c.id)?.suggested_level_id ?? null;
      const j = await recordJudgement(workspace, marking.review.id, c.id, {
        levelId: draft.level,
        mark: parseMark(draft.mark, `your mark for ${c.title}`),
        levelFromAi: draft.levelFromAi && draft.level === suggested,
        comment: draft.comment,
        derivedFromAi: draft.fromAi && draft.comment.trim() !== "",
      });
      const kept = drafts; // drafts for other criteria are kept
      const w = await loadMarkingWork(workspace, marking.review.id);
      marking = w;
      drafts = kept;
      const entry = j.revised ?? j.first;
      drafts[c.id].comment = entry.comment ?? "";
      drafts[c.id].fromAi = entry.comment_derived_from_ai;
      drafts[c.id].mark = markText(c, entry);
      if (!w.overall && !overallTouched) overallDraft.mark = prefill(w); // kept in step with the criterion marks until typed over
      await onChanged();
      message = `Recorded ${c.title}: ${c.levels.find((l) => l.id === entry.level_id)?.label ?? entry.level_id}${entry.mark !== null ? `, ${formatNumber(entry.mark)}` : ""}.`;
      busy = false;
      if (next) await turnTo(next, true);
      else toOverall();
    } catch (err) {
      recordProblem = { id: c.id, problems: problemsOf(err) };
    } finally {
      busy = false;
    }
  }

  /** Record the overall mark, then open the next submission: one action where there were two. Stays if it couldn't be recorded. */
  async function saveOverallAndGo(id: string) {
    if (await saveOverall()) await openSubmission(id);
  }

  /** Record the overall mark; whether it was recorded. */
  async function saveOverall(): Promise<boolean> {
    if (!marking || busy) return false;
    busy = true;
    overallNote = null;
    overallProblems = [];
    try {
      const mark = parseMark(overallDraft.mark, "your overall mark");
      if (mark === null) throw new Error("give your overall mark");
      const m = await recordSubmissionMark(workspace, marking.review.id, { mark, comment: overallDraft.comment });
      const kept = drafts;
      marking = await loadMarkingWork(workspace, marking.review.id);
      drafts = kept;
      overallDraft.comment = m.comment ?? "";
      overallDraft.mark = formatNumber(m.mark); // as it was saved ("60.0" is recorded as 60), so what is shown is what is recorded
      await onChanged();
      overallNote = `Recorded your overall mark for ${marking.review.id}: ${formatNumber(m.mark)}.`;
      return true;
    } catch (err) {
      overallProblems = problemsOf(err);
      return false;
    } finally {
      busy = false;
    }
  }

  const levelLabel = (c: Criterion, id: string | null) => (id === null ? "no level" : (c.levels.find((l) => l.id === id)?.label ?? id));
  const when = (iso: string) => new Date(iso).toLocaleString();
</script>

<StepScreen title="Marking" {step}>
  {#snippet how()}
    <p>
      Mark each submission: a level and a mark for each criterion of the rubric, with a note if you want one, then an overall mark and note. Choose for each submission
      whether to see the AI's proposals while you mark, or to mark blind and see them only once you have recorded a level for every criterion. A proposal is
      never a mark: take it or ignore it. Your notes are your own: the student doesn't see them (the student's feedback is written on Feedback), and they are
      anonymised when they are saved. When you ask for feedback drafts, the notes can be sent to the AI, once you have seen exactly what would be sent and confirmed it.
    </p>
  {/snippet}
  {#snippet messages()}
    {#if !marking}
      <Status message={asDone(message)} />
      <Problems {problems} />
    {/if}
  {/snippet}
  {#snippet work()}
    {#if choices.length && !marking}
      {#if proposalsShown}
        {#key scaleVersion}
          <TakeProposals {workspace} {onChanged} onOpen={(id) => void openSubmission(id)} />
        {/key}
      {:else}
        <section aria-labelledby="take-proposals-ask-heading">
          <h2 id="take-proposals-ask-heading">Take the AI's proposals for many at once</h2>
          <p>
            This shows the AI's proposed levels for every submission you have not marked and have not chosen to mark blind, so that you can take them in one action. Seeing them first
            means you cannot then mark those submissions blind. If you want to mark any blind, choose that for it below first.
          </p>
          <button type="button" aria-disabled={revealing} onclick={showCohortProposals}>Show the AI's proposals for the cohort</button>
          {#if revealing}<p>Setting each submission to be reviewed openly, then showing the proposals…</p>{/if}
          <Problems problems={revealProblems} />
        </section>
      {/if}
    {/if}
    {#if !marking}<GradeScaleSettings {workspace} onChanged={changedScale} />{/if}
    {#if choices.length}
      <form class="inline" onsubmit={open}>
        <label for="mark-id">Submission</label>
        <select id="mark-id" bind:value={chosen}>
          {#each choices as c (c.id)}<option value={c.id}>{c.label}</option>{/each}
        </select>
        <button type="submit" aria-disabled={busy}>Mark this submission</button>
      </form>
    {:else}
      <p>Import the cohort's submissions first.</p>
    {/if}

    {#if marking}
      {@const w = marking}
      {@const r = w.review}
      {@const marked = r.rubric.criteria.filter((c) => r.judgements.has(c.id) && !r.stale.has(c.id)).length}
      {@const provisional = provisionalText(w)}
      {@const taken = r.rubric.criteria.some((c) => Boolean((r.judgements.get(c.id)?.revised ?? r.judgements.get(c.id)?.first)?.taken_in_set)) || Boolean(w.overall?.taken_in_set)}
      <div class="review-frame" bind:this={frame}>
        <div class="review-head">
          <h2 tabindex="-1" bind:this={heading}>Marking {r.id} {r.pseudonym}</h2>
          <Status message={asDone(message)} />
          <Problems {problems} />
          {#if taken}
            <p class="hint">Some of these marks were taken from the AI's proposals with others in one action, and have not been looked at one by one. Read each, and record it again if you change it.</p>
          {/if}
          {#if r.mode !== null || provisional || r.notes.length}
            <!-- Where this submission's marking stands, together in one quiet block. -->
            <div class="at-a-glance">
              {#if r.mode !== null}
                <p class="review-progress">
                  {r.mode === "open" ? "Proposals shown" : r.revealedAt === null ? "Marking blind, proposals not yet revealed" : "Marked blind, proposals revealed"}; {marked} of {r.rubric.criteria.length} criteria marked{w.overall ? `; your overall mark ${formatNumber(w.overall.mark)}` : ""}.
                </p>
              {/if}
              {#if provisional}<p class="provisional">{provisional}</p>{/if}
              {#if r.notes.length}
                <ul class="notes">
                  {#each r.notes as note (note)}<li>{note}</li>{/each}
                </ul>
              {/if}
            </div>
          {/if}
          {#if r.problems.length}<Problems problems={r.problems} title="Please check:" />{/if}

          {#if r.mode === null && r.text !== null}
            <section aria-labelledby="mode-heading">
              <h3 id="mode-heading">Will you see the AI's proposals while you mark?</h3>
              <p>Choose before anything else is shown; the choice can't be changed. Blind marking hides the proposals until you have recorded a level for every criterion.</p>
              <div class="actions">
                <button type="button" onclick={() => choose("open")}>Show the proposals</button>
                <button type="button" onclick={() => choose("blind")}>Mark blind</button>
              </div>
            </section>
          {/if}

          {#if r.mode === "blind"}
            {#if r.revealedAt === null}
              <p class="reveal">
                When you have marked every criterion, reveal the AI's proposals, in one action.
                <button type="button" onclick={revealAll}>Reveal the AI's proposals</button>
              </p>
            {:else}
              <p class="done">Revealed {when(r.revealedAt)}. Your levels are kept as you recorded them; a revision is recorded beside each.</p>
            {/if}
          {/if}

          {#if r.mode !== null}
            <nav aria-label={`Criteria of ${r.id}`} class="criteria-nav">
              <ol>
                {#each r.rubric.criteria as c, i (c.id)}
                  {@const state = criterionStatus(r, c, "Marked")}
                  <li>
                    <button type="button" aria-current={page === c.id ? "step" : undefined} aria-describedby={`cstate-${c.id}`} onclick={() => turnTo(c.id)}>{i + 1}. {c.title}</button>
                    <span id={`cstate-${c.id}`} class={state.kind}>{state.text}</span>
                  </li>
                {/each}
                <li>
                  <button type="button" aria-describedby="cstate-overall" onclick={toOverall}>Overall mark<span class="visually-hidden">, below</span></button>
                  <span id="cstate-overall" class={w.overall ? (w.overallStale ? "attention" : "done") : "missing"}
                    >{w.overall ? `${w.overallStale ? "Out of date" : "Recorded"}: ${formatNumber(w.overall.mark)}` : "Not yet recorded"}</span
                  >
                </li>
              </ol>
            </nav>
          {/if}
        </div>

        {#if r.mode !== null}
          {@const order = r.rubric.criteria.map((c) => c.id)}
          {@const at = order.indexOf(page)}
          {@const previous = at > 0 ? order[at - 1] : null}
          {@const next = at >= 0 && at < order.length - 1 ? order[at + 1] : null}
          {@const titleOf = (id: string) => r.rubric.criteria.find((c) => c.id === id)?.title ?? id}
          <div class="review">
            <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
            <section aria-labelledby="text-heading" class="pane review-text" tabindex="0" bind:this={textPane}>
              <h3 id="text-heading">The submission (approved anonymised text)</h3>
              <p class="visually-hidden" role="status">{highlight ? `Highlighted in the submission: ${highlight.what}` : ""}</p>
              {#if r.text !== null}
                {@const h = highlight?.passage}
                <pre class="text" aria-label={`The text of ${r.id}`}>{#if h}{h.before}<mark bind:this={highlighted}>{h.match}</mark>{h.after}{:else}{r.text}{/if}</pre>
                {#if highlight}<p><button type="button" onclick={() => (highlight = null)}>Clear the highlight</button></p>{/if}
              {:else}
                <p class="missing">Not available until the submission is anonymised and approved.</p>
              {/if}
              {#if r.brief !== null}
                <details>
                  <summary>The assessment brief</summary>
                  <pre class="text" aria-label="The assessment brief">{r.brief}</pre>
                </details>
              {/if}
            </section>

            <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
            <section aria-labelledby="page-heading" class="pane review-criterion" tabindex="0">
              {#each r.rubric.criteria as c, i (c.id)}
                {#if page === c.id}
                  {@const proposal = r.readings.get(c.id)}
                  {@const recorded = r.judgements.get(c.id)}
                  {@const outOfDate = r.stale.has(c.id)}
                  {@const revising = r.mode === "blind" && r.revealedAt !== null}
                  <section class="criterion" aria-labelledby="page-heading">
                    <h3 id="page-heading" tabindex="-1" bind:this={pageHeading}>{i + 1}. {c.title}{c.weight !== null ? ` (${c.weight}%)` : ""}</h3>
                    <div class="pager actions">
                      {#if previous}<button type="button" onclick={() => turnTo(previous)}>Previous<span class="visually-hidden"> criterion, {titleOf(previous)}</span></button>{/if}
                      {#if next}<button type="button" onclick={() => turnTo(next)}>Next: {titleOf(next)}</button>{:else}<button type="button" onclick={toOverall}>Next: Overall mark<span class="visually-hidden">, below</span></button>{/if}
                    </div>
                    {#if c.description}<p class="hint">{c.description}</p>{/if}
                    <p class={outOfDate ? "attention" : recorded ? "done" : "missing"}>
                      {#if !recorded}
                        Not yet marked
                      {:else}
                        Your level: {levelLabel(c, recorded.first.level_id)}{recorded.first.mark !== null ? `, ${formatNumber(recorded.first.mark)}` : ""}{recorded.first.level_from_suggestion ? " (the AI's proposed level)" : ""}{recorded.first.comment_derived_from_ai ? "; note adapted from the AI's draft" : ""}{#if recorded.revised}; revised after the reveal to {levelLabel(c, recorded.revised.level_id)}{recorded.revised.mark !== null ? `, ${formatNumber(recorded.revised.mark)}` : ""}{/if}
                      {/if}
                      {#if outOfDate}
                        <br /><strong>Out of date:</strong> marked against an earlier approved text or source rubric. Check your level and record it again.
                      {/if}
                    </p>

                    {#if r.shown}
                      <h4>AI proposal <span class="hint">(never a mark)</span></h4>
                      {#if proposal && r.figuresNotSeen.length}<p class="hint">It did not see {r.figuresNotSeen.length === 1 ? "this figure" : "these figures"}: {r.figuresNotSeen.join(", ")}.</p>{/if}
                      {#if proposal}
                        <p>Proposed level: {levelLabel(c, proposal.suggested_level_id)}{proposal.missing_evidence ? " (the AI found little evidence)" : ""}</p>
                        {#if proposal.rationale}<p>{proposal.rationale}</p>{/if}
                        {#if proposal.evidence.length}
                          <ul class="evidence">
                            {#each proposal.evidence as e, k (k)}
                              {@const found = r.text !== null && e.verified ? passageAt(r.text, e.text, e.start, e.end) : null}
                              <li>
                                <span class="quote">“{e.text}”</span>
                                <span class={e.verified ? "done" : "attention"}>{e.verified ? "Found in the submission" : "Not found in the submission: check it"}</span>
                                {#if found}
                                  <button type="button" class="show-passage" onclick={() => (highlight = { passage: found, what: `quote ${k + 1} of the AI proposal for ${c.title}` })}
                                    >Show in the text<span class="visually-hidden"> for quote {k + 1} of the AI proposal for {c.title}</span></button
                                  >
                                {/if}
                              </li>
                            {/each}
                          </ul>
                        {/if}
                        {#if proposal.draft_comment}<p><span class="where">AI draft note:</span> {proposal.draft_comment}</p>{/if}
                        {#if drafts[c.id] && (proposal.suggested_level_id !== null || proposal.draft_comment)}
                          {@const levelId = proposal.suggested_level_id}
                          {@const draftText = proposal.draft_comment}
                          <div class="actions">
                            {#if levelId !== null}
                              <button type="button" id={`take-${c.id}`} onclick={() => takeProposal(c, levelId)}>Take the proposed level<span class="visually-hidden"> for {c.title}</span></button>
                              <button type="button" onclick={() => takeProposalAndRecord(c, levelId, next)} disabled={r.text === null}>Take the proposed level and record<span class="visually-hidden"> for {c.title}</span></button>
                            {/if}
                            {#if draftText}<button type="button" onclick={() => startFromDraft(c, draftText)}>Start from the AI's draft note<span class="visually-hidden"> on {c.title}</span></button>{/if}
                          </div>
                          <Status message={asDone(tookNote?.id === c.id ? tookNote.text : null)} />
                        {/if}
                      {:else}
                        <p class="missing">None</p>
                      {/if}
                    {/if}

                    {#if drafts[c.id]}
                      <fieldset class="judge">
                        <legend>{revising ? `Your revised level for ${c.title} (optional)` : `Your level for ${c.title}`}</legend>
                        {#each c.levels as l (l.id)}
                          <label class="level">
                            <input type="radio" name={`level-${c.id}`} value={l.id} bind:group={drafts[c.id].level} onchange={() => chooseLevel(c, l.id, false)} />
                            <span><strong>{l.label}</strong>{l.points !== null ? ` (${l.points})` : ""} <span class="hint">{l.descriptor}</span></span>
                          </label>
                        {/each}
                        {#if markedLevel(c)}
                          {@const chosenLevel = markedLevel(c)!}
                          {@const picks = quickMarks(c, chosenLevel)}
                          <div class="mark-row">
                            <label for={`mark-${c.id}`}>Your mark for {c.title}</label>
                            <span class="hint" id={`mark-hint-${c.id}`}>{markRule(c, chosenLevel, picks)}</span>
                            <div class="actions">
                              {#each picks as m (m)}
                                <button type="button" aria-label={`${formatNumber(m)} for ${c.title}`} aria-pressed={drafts[c.id].mark.trim() === formatNumber(m)} onclick={() => (drafts[c.id].mark = formatNumber(m))}>{formatNumber(m)}</button>
                              {/each}
                              <input id={`mark-${c.id}`} class="mark" type="text" inputmode="decimal" bind:value={drafts[c.id].mark} aria-describedby={`mark-hint-${c.id}`} />
                            </div>
                          </div>
                        {/if}
                        {#if drafts[c.id].levelFromAi && drafts[c.id].level === proposal?.suggested_level_id}
                          <p class="hint">The level is the AI's proposal: it will be recorded as taken from it unless you choose another.</p>
                        {/if}
                        <label for={`comment-${c.id}`}>Your note on {c.title} (optional; it is anonymised)</label>
                        <textarea
                          id={`comment-${c.id}`}
                          rows="3"
                          bind:value={drafts[c.id].comment}
                          oninput={() => {
                            if (!drafts[c.id].comment.trim()) drafts[c.id].fromAi = false; // emptied: whatever is written next is the educator's own
                          }}
                          aria-describedby={drafts[c.id].fromAi ? `derived-${c.id}` : undefined}
                        ></textarea>
                        {#if drafts[c.id].fromAi && drafts[c.id].comment.trim()}
                          <p class="hint" id={`derived-${c.id}`}>
                            Adapted from the AI's draft: it is recorded as derived from it, however much you change it.
                            <button type="button" onclick={() => writeOwn(c)}>Clear and write my own<span class="visually-hidden"> note on {c.title}</span></button>
                          </p>
                        {/if}
                        <div>
                          <button type="button" onclick={() => record(c, next)} disabled={r.text === null}>
                            {outOfDate ? "Record it again" : "Record"}{next ? " and go to the next criterion" : " and go to the overall mark"}<span class="visually-hidden">, from {c.title}</span>
                          </button>
                        </div>
                        <Problems problems={recordProblem?.id === c.id ? (recordProblem?.problems ?? []) : []} />
                      </fieldset>
                    {/if}
                  </section>
                {/if}
              {/each}
            </section>
          </div>
        {/if}
      </div>

      {#if r.mode !== null}
        <section aria-labelledby="overall-heading" class="comparison">
          <h3 id="overall-heading" tabindex="-1" bind:this={overallHeading}>Overall mark: {r.id} {r.pseudonym}</h3>
          <p class={w.overallStale ? "attention" : w.overall ? "done" : "missing"}>
            {#if w.overall}
              Your overall mark: {formatNumber(w.overall.mark)}{outOfOf(w.overall) !== w.scale.out_of ? `, given out of ${formatNumber(outOfOf(w.overall))} (the grade scale is now out of ${formatNumber(w.scale.out_of)})` : ""} (recorded {when(w.overall.provenance.timestamp)}){w.overallStale ? "; given on other criterion marks than there are now: check it again" : ""}
            {:else}
              No overall mark yet
            {/if}
          </p>
          {#if provisional}<p class="provisional">{provisional}. Your mark is the one that counts.</p>{/if}
          <fieldset class="judge">
            <legend>Your overall mark for {r.id}</legend>
            <label for="overall-mark">Overall mark</label>
            <p class="hint" id="overall-mark-hint">
              {#if w.implied !== null}
                Your criterion marks imply {formatNumber(w.impliedWorked ?? w.implied)}{w.impliedWorked !== w.implied ? `, rounded to ${formatNumber(w.implied)} by the grade scale` : ""}{w.overall ? "" : ", so it starts from that"}; change it if you need to. Both are recorded.{#if w.scale.out_of !== 100} The overall mark is out of {formatNumber(w.scale.out_of)}.{/if}
              {:else}
                Once every criterion is marked (and the rubric has weights), it starts from the overall your criterion marks imply.
              {/if}
            </p>
            <input id="overall-mark" type="text" inputmode="decimal" bind:value={overallDraft.mark} aria-describedby="overall-mark-hint" oninput={() => (overallTouched = true)} />
            <label for="overall-comment">Your note on the overall mark (optional; it is anonymised)</label>
            <p class="hint" id="overall-note-hint">
              Your own note, for your record: the student doesn't see it. It can be used when drafting the feedback, once you have confirmed what is sent.
            </p>
            <textarea id="overall-comment" rows="3" bind:value={overallDraft.comment} aria-describedby="overall-note-hint"></textarea>
            <div class="actions">
              <button type="button" onclick={saveOverall} disabled={r.text === null}>{w.overall ? "Change the overall mark" : "Record the overall mark"}</button>
              {#if w.next}
                {@const following = w.next}
                {@const unrecorded = !w.overall || Number(overallDraft.mark.trim()) !== w.overall.mark || (w.overall.comment ?? "") !== overallDraft.comment}
                {#if unrecorded}
                  <button type="button" onclick={() => saveOverallAndGo(following.id)} disabled={r.text === null}>Record and go to the next submission: {following.label}</button>
                {:else}
                  <button type="button" onclick={() => openSubmission(following.id)}>Next submission: {following.label}</button>
                {/if}
              {/if}
            </div>
            <Status message={asDone(overallNote)} />
            <Problems problems={overallProblems} />
          </fieldset>
        </section>
      {/if}
    {/if}
  {/snippet}
</StepScreen>
