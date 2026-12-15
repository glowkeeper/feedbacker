<script lang="ts">
  import QuizFiguresApproval from "./QuizFiguresApproval.svelte";
  import QuizTextApproval from "./QuizTextApproval.svelte";
  import { tick } from "svelte";
  import TableRegion from "./TableRegion.svelte";
  import { addIdentifiersToRules, anonymiseAll, approve, approveSet, excludeAllFigures, includedFigureCounts, loadRules, setFigureExcluded, updateRules, type AnonymisationRules, type IdentifierMatch, type Workspace } from "../../core/index.ts";
  import { markSegments, recordsToReview, redactionsFrom, REDACTION_KINDS, reviewOf, type RecordStatus, type RedactionRow, type Review, type ReviewFigure } from "../anonymisation.ts";
  import { parseList, problemsOf } from "../forms.ts";
  import Problems from "./Problems.svelte";
  import IdentifierMatches from "./IdentifierMatches.svelte";
  import RowsEditor from "./RowsEditor.svelte";
  import Status from "./Status.svelte";
  import { asDone } from "../messages.ts";
  import type { StepState } from "../steps.ts";
  import StepScreen from "./StepScreen.svelte";
  import Waiting from "./Waiting.svelte";

  let { workspace, step, onChanged }: { workspace: Workspace; step: StepState | undefined; onChanged: () => void | Promise<void> } = $props();

  let rules = $state<AnonymisationRules | null>(null);
  let rulesSummary: HTMLElement | undefined = $state(); // the rules form folds away once there are rules: focus goes to its summary
  let rulesOpen = $state(false); // opened when the rules are first read and there are none; never closed by reading, so it stays as the moderator left it
  let rulesRead = false;
  let records: RecordStatus[] = $state([]);
  let names = $state("");
  let organisations = $state("");
  const blankRedaction = () => [{ text: "", kind: REDACTION_KINDS[0].value }];
  let redact: Record<string, string>[] = $state(blankRedaction());
  let ignore = $state("");
  let busy = $state(false);
  // How many figures are included, in how many texts, for the one action that excludes them all.
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  let figureCounts = $state({ texts: 0, figures: 0, approvedTexts: 0 });
  let working: string | null = $state(null); // what is being done, said beside the button while it is
  let problems: string[] = $state([]);
  let message: string | null = $state(null);
  let reviewing: Review | null = $state(null);
  let showValues = $state(false);
  let screen: StepScreen;
  let reviewHeading: HTMLHeadingElement | undefined = $state();

  async function refresh() {
    rules = await loadRules(workspace);
    if (!rulesRead && rules.names.length + rules.organisations.length + Object.keys(rules.redact).length + rules.ignore.length === 0) rulesOpen = true; // no rules yet
    rulesRead = true;
    records = await recordsToReview(workspace);
    figureCounts = await includedFigureCounts(workspace);
  }

  $effect(() => {
    refresh().catch((err) => (problems = problemsOf(err)));
  });
  // Every text is anonymised and approved: nothing more to do here unless something changes.
  const complete = $derived(records.length > 0 && records.every((r) => r.anonymised && r.approved && !r.problem));

  async function run(what: () => Promise<string>, doing: string | null = null) {
    if (busy) return; // buttons stay enabled while busy, so focus isn't lost from them
    busy = true;
    working = doing;
    problems = [];
    message = null;
    try {
      const done = await what();
      await onChanged(); // the status is read again, so it changes with what is recorded
      await refresh();
      message = done; // announced once everything is updated and the buttons work again
    } catch (err) {
      problems = problemsOf(err);
    } finally {
      busy = false;
      working = null;
    }
  }

  const addRules = (event: SubmitEvent) => {
    event.preventDefault();
    return run(async () => {
      await updateRules(workspace, { names: parseList(names), organisations: parseList(organisations), redact: redactionsFrom(redact as unknown as RedactionRow[]), ignore: parseList(ignore) });
      names = organisations = ignore = "";
      redact = blankRedaction();
      rulesOpen = false; // there are rules now: the form folds away, and focus goes to its summary
      queueMicrotask(() => rulesSummary?.focus());
      return "Added to the rules. Anonymise again to apply them.";
    });
  };

  const anonymiseEverything = async () => {
    const result = await anonymiseAll(workspace);
    reviewing = null;
    const lines = Object.entries(result.counts).map(([id, counts]) => {
      const total = Object.values(counts).reduce((n, c) => n + c, 0);
      return `${id}: ${total} redaction(s); ${result.approvalKept[id] ? "approval kept (the text is unchanged)" : "needs approval"}`;
    });
    // Comments stored earlier (the marker's, and yours) are brought up to the current rules too.
    const comments = result.commentsUpdated.length
      ? ` Comments anonymised again with the current rules, in ${result.commentsUpdated.length} record(s): ${result.commentsUpdated.join(", ")}.`
      : "";
    return `Anonymised. ${lines.join(". ")}.${comments}`;
  };
  const anonymise = () => run(anonymiseEverything, "Anonymising every text on this computer…");

  async function excludeFigures() {
    await run(async () => {
      const done = await excludeAllFigures(workspace);
      const left = done.approvedTexts ? ` ${count(done.approvedTexts, "text is", "texts are")} approved already and left as ${done.approvedTexts === 1 ? "it was" : "they were"}: open its review to change its figures, which clears its approval.` : "";
      // A review that is open shows what is on disk now: its figures ticked as not sent, and its warning saying so.
      if (reviewing) reviewing = await reviewOf(workspace, reviewing.id, showValues).catch(() => null);
      return `Excluded ${count(done.figures, "figure", "figures")} in ${count(done.texts, "text", "texts")}, so none of them will be sent to the AI.${left}`;
    }, "Excluding the figures…");
    // The section, and the button that had focus, go once no figure is included: focus moves to the screen's heading, not lost.
    await tick();
    if (!figureCounts.figures) screen.focusHeading();
  }


  // What still looks like an identifier is added to the rules in one action; anonymising again applies it, and the text is then approved again.
  const addFound = (matches: IdentifierMatch[]) =>
    run(async () => {
      const n = await addIdentifiersToRules(workspace, matches);
      return `Added ${n} value${n === 1 ? "" : "s"} to the rules. Press Anonymise now to apply ${n === 1 ? "it" : "them"}, then review and approve this text again.`;
    });

  // Added and anonymised again in one action; the text is shown again as it now is, to be approved (an approval is never carried over a change of text).
  const addAndAnonymise = (matches: IdentifierMatch[]) =>
    run(async () => {
      const id = reviewing?.id;
      const n = await addIdentifiersToRules(workspace, matches);
      const done = await anonymiseEverything();
      if (id) {
        reviewing = await reviewOf(workspace, id, showValues);
        seen[id] = reviewing.sha256; // shown as it now is
        opened += 1; // focus goes to the review, as it is now
      }
      return `Added ${n} value${n === 1 ? "" : "s"} to the rules. ${done}`;
    });

  // The texts whose review has been opened this session, by ID, with the hash of the text as opened: what a set approval counts as opened is a review of the text as it now is.
  let seen: Record<string, string> = $state({});
  const waiting = $derived(records.filter((r) => r.anonymised && !r.approved && !r.problem));
  const waitingFlagged = $derived(waiting.filter((r) => r.flags.length));
  const waitingOpened = $derived(waitingFlagged.filter((r) => r.sha256 !== null && seen[r.id] === r.sha256));
  // The unflagged texts as the list now shows them, each with the hash of its text.
  const unflagged = $derived(Object.fromEntries(waiting.filter((r) => !r.flags.length && r.sha256 !== null).map((r) => [r.id, r.sha256!])));
  // The educator's confirmation that they read the unflagged texts: of those texts as they were listed when they ticked. It lapses when they change (a rule, anonymising again).
  let read: Record<string, string> | null = $state(null);
  $effect(() => {
    if (read !== null && JSON.stringify(read) !== JSON.stringify(unflagged)) read = null;
  });

  /** Approve the texts waiting, as one set reviewed by exception: the unflagged, once read, and the flagged that have been opened. The rest are said. */
  async function approveReviewed() {
    await run(async () => {
      const result = await approveSet(workspace, { opened: { ...seen }, read: read ? { ...read } : null });
      read = null;
      if (reviewing) reviewing = await reviewOf(workspace, reviewing.id, showValues).catch(() => null); // a review open shows whether its text is now approved
      const left = result.skipped.length ? ` Not approved: ${result.skipped.map((s) => `${s.label} (${s.why})`).join("; ")}.` : "";
      return `Approved ${result.approved.length} of the ${result.size} text(s) waiting, as one reviewed set (${result.flagged} flagged).${left}`;
    }, "Approving the texts in the set…");
    // The button goes once nothing is waiting: focus moves to the screen's heading, not lost.
    await tick();
    if (!waiting.length) screen.focusHeading();
  }

  async function open(id: string) {
    if (busy) return; // the button stays focusable while busy (aria-disabled), so it must not act
    problems = [];
    message = null;
    showValues = false;
    reasons = {}; // nothing typed for another text carries over
    wordChoices = {};
    try {
      reviewing = await reviewOf(workspace, id, false);
      seen[id] = reviewing.sha256;
      opened += 1;
    } catch (err) {
      reviewing = null; // never leave another text's review on screen
      problems = problemsOf(err);
    }
  }

  // Read the box's own state: the change handler can run before the binding updates.
  // Nothing else can be pressed while the values load, so an approval can't overlap the reload.
  async function toggleValues(checked: boolean) {
    showValues = checked;
    if (!reviewing) return;
    busy = true;
    try {
      reviewing = await reviewOf(workspace, reviewing.id, checked);
    } catch (err) {
      problems = problemsOf(err);
    } finally {
      busy = false;
    }
  }

  let opened = $state(0); // bumped when a text is opened, to move focus to it; not when it is reloaded (approving, showing values)
  $effect(() => {
    if (opened) reviewHeading?.focus();
  });

  // Each figure's image, shown from memory: made when a text is opened, and released when another is (or this screen closes).
  let figureUrls: Record<string, string> = $state({});
  $effect(() => {
    const urls: Record<string, string> = {};
    for (const f of reviewing?.figures ?? []) if (f.bytes && f.mediaType) urls[f.placeholder] = URL.createObjectURL(new Blob([f.bytes as BlobPart], { type: f.mediaType }));
    figureUrls = urls;
    return () => Object.values(urls).forEach((u) => URL.revokeObjectURL(u));
  });
  // Reasons being typed, by submission and figure (every submission has a [FIGURE_1]); cleared once used, or when another text is opened.
  let reasons: Record<string, string> = $state({});
  const reasonKey = (f: ReviewFigure) => `${reviewing?.id}|${f.placeholder}`;
  const figureOf = (placeholder: string) => reviewing?.figures.find((f) => f.placeholder === placeholder) ?? null;
  const figureName = (f: ReviewFigure) => `${f.placeholder}${f.page !== null ? `, page ${f.page}` : ""}`;

  /** Include or exclude a figure (with the reason typed, if any): a change to what is included clears the approval. */
  const setExcluded = (f: ReviewFigure, excluded: boolean) =>
    run(async () => {
      const id = reviewing!.id;
      const before = reviewing!.approvedAt;
      const key = reasonKey(f);
      const updated = await setFigureExcluded(workspace, id, f.placeholder, excluded, excluded ? (reasons[key] ?? f.reason) : null);
      delete reasons[key];
      reviewing = await reviewOf(workspace, id, showValues);
      const cleared = before !== null && updated.approval === null ? " The approval was cleared: approve the text and its figures again." : "";
      return `${excluded ? `${f.placeholder} won't be sent` : `${f.placeholder} will be sent with the text`}.${cleared}`;
    });
  const saveReason = (f: ReviewFigure) =>
    run(async () => {
      const key = reasonKey(f);
      await setFigureExcluded(workspace, reviewing!.id, f.placeholder, true, reasons[key] ?? null);
      delete reasons[key];
      reviewing = await reviewOf(workspace, reviewing!.id, showValues);
      return `Saved why ${f.placeholder} isn't sent.`;
    });

  const approveCurrent = () =>
    reviewing?.approvedAt ||
    run(async () => {
      const id = reviewing!.id;
      await approve(workspace, id);
      reviewing = await reviewOf(workspace, id, showValues);
      const included = reviewing!.figures.filter((f) => !f.excluded).length;
      return `Approved ${reviewing!.label}: exactly this text${included ? `, and its ${included} included figure(s),` : ""} may be sent to the AI.`;
    });

  /** Why the text being reviewed is flagged, as the list says it. */
  const why = $derived(reviewing ? (records.find((r) => r.id === reviewing!.id)?.flags ?? []) : []);

  /** The capitalised words in the text under review that nothing explains: only while the list was made from this very text. */
  const strange = $derived.by(() => {
    const row = reviewing ? records.find((r) => r.id === reviewing!.id) : null;
    return row && reviewing && row.sha256 === reviewing.sha256 ? row.unexplained : null;
  });
  const shownSegments = $derived.by(() => {
    const r = reviewing as Review | null;
    return r ? (strange ? markSegments(r.segments, strange.spans, strange.citedSpans) : r.segments) : [];
  });

  // What the educator chooses for each such word, by the word as written: nothing unless they say so.
  type WordChoice = "" | "person" | "organisation" | "fine";
  let wordChoices: Record<string, WordChoice> = $state({});
  const chosen = $derived(Object.entries(wordChoices).filter(([, c]) => c !== ""));

  /** Add what was chosen to the rules; where a name was chosen, anonymise again, so the text is shown as it now is (and must be approved again). */
  const applyWordChoices = () => {
    if (!reviewing || !chosen.length) return;
    return run(async () => {
      const id = reviewing!.id;
      const pick = (kind: WordChoice) => chosen.filter(([, c]) => c === kind).map(([w]) => w);
      const [people, organisations, fine] = [pick("person"), pick("organisation"), pick("fine")];
      await updateRules(workspace, { names: people, organisations, ignore: fine });
      const redacted = people.length + organisations.length;
      const done = redacted ? await anonymiseEverything() : "";
      wordChoices = {};
      reviewing = await reviewOf(workspace, id, showValues);
      seen[id] = reviewing.sha256; // shown as it now is
      opened += 1;
      const said = [
        redacted ? `${count(redacted, "word is", "words are")} now redacted in every text` : "",
        fine.length ? `${count(fine.length, "word is", "words are")} no longer flagged as a possible name` : "",
      ].filter(Boolean);
      return `${said.join("; ")}.${redacted ? ` ${done} A text that changed needs approving again.` : ""}`;
    }, "Applying your choices…");
  };

  /** What to look for, for each kind of reason. */
  const lookFor = (reason: string): string => {
    if (reason.startsWith("something that looks like an identifier")) return "Look at what is listed under what looks like an identifier, below, and add it to the rules to redact it.";
    if (reason.includes("capitalised words")) return "Read the text for the name of a person, a place or an organisation that wasn't replaced; add any you find to the rules.";
    if (reason.includes("of a name that Feedbacker holds")) return "Find the name's part in the text, in lowercase, and check it is an ordinary word and not the student's name.";
    if (reason.includes("nothing was replaced") || reason.includes("fewer replacements")) return "Read the text for anything that identifies the student or anyone else; it may name no one, or something may have been missed.";
    if (reason.includes("included figure")) return "Look at each figure below for a name, an email, a username, a file path, an organisation or a face; leave out any that shows one.";
    return "Read the text with this in mind.";
  };

  /** The next flagged text still waiting, after the one being reviewed (and round to the start): where "approve and open the next" goes. */
  const nextFlagged = $derived.by(() => {
    if (!reviewing) return null;
    const here = records.findIndex((r) => r.id === reviewing!.id);
    const after = [...records.slice(here + 1), ...records.slice(0, Math.max(here, 0))];
    return after.find((r) => r.anonymised && !r.approved && !r.problem && r.flags.length > 0) ?? null;
  });

  // Approve what is shown (if it isn't approved already), then open the next flagged text, so each is read and approved in one press. If the approval fails, or
  // the text changed, it stays here and says why. Opening the next counts it as opened, as it does from the list.
  async function approveAndOpenNext() {
    if (!reviewing || busy) return;
    const next = nextFlagged;
    await approveCurrent();
    if (!reviewing?.approvedAt || !next) return;
    const said = message;
    await open(next.id);
    if (said && !problems.length) message = `${said} ${next.label} is shown next, to read and approve.`;
  }
</script>

<StepScreen bind:this={screen} title="Anonymisation" {step} recorded={rules !== null} {complete} change="Change the rules or anonymise again">
  {#snippet how()}
    <p>
      Names, identifiers, emails, links and phone numbers are replaced with tokens such as <code>[STUDENT_A]</code> on this computer. Automated redaction can
      miss things, so review each text and approve it: only approved text is ever sent to a model. Add anything the redaction might miss to the rules first,
      then anonymise; rules added later still apply everywhere, but a text they change has to be approved again.
    </p>
  {/snippet}
  {#snippet messages()}
    <Status message={asDone(message)} />
    <Problems {problems} />
  {/snippet}
  {#snippet record()}
    {@const r = rules!}
    <dl class="steps">
      <dt>Other people's names</dt>
      <dd>{r.names.length}</dd>
      <dt>Organisations</dt>
      <dd>{r.organisations.length}</dd>
      <dt>Extra values</dt>
      <dd>{Object.keys(r.redact).length}</dd>
      <dt>Values kept</dt>
      <dd>{r.ignore.length}</dd>
    </dl>
    <p class="hint">The rules hold real values, so they are kept in the workspace's private folder and not shown here.</p>
    {#if workspace.module}
      <p class="hint">
        These rules belong to the module and are shared by all its assessments: what you add here applies in each, and each then needs to anonymise again.
        {workspace.module.manifest.shared_key ? "The pseudonym key is shared too, so a student has the same pseudonym in every assessment." : "Each assessment has its own pseudonym key."}
      </p>
    {/if}
    {#if records.length}
      {#if figureCounts.figures}
        <section aria-labelledby="figures-heading">
          <h2 id="figures-heading">Figures</h2>
          <p>
            {count(figureCounts.figures, "figure is", "figures are")} included in {count(figureCounts.texts, "text", "texts")}. An included figure is sent to the AI with its text, and redaction can't see inside an
            image, so a text with one is flagged for you to open and look at it. If you don't mean to send figures to the AI, exclude them all here: they stay in the workspace, and you can include one
            again from its text's review. Texts approved already are left as they are.
          </p>
          <button type="button" onclick={excludeFigures} aria-disabled={busy}>Don't send any of the figures</button>
          <Waiting active={busy && working === "Excluding the figures…"} text={working ?? ""} />
        </section>
      {/if}
      <TableRegion label="Texts to anonymise and approve">
        <table>
          <caption>Each text, and whether it is anonymised and approved</caption>
          <thead><tr><th scope="col">Text</th><th scope="col">Anonymised</th><th scope="col">Replaced</th><th scope="col">Flagged</th><th scope="col">Looks like an identifier</th><th scope="col">Approved</th><th scope="col"><span class="visually-hidden">Action</span></th></tr></thead>
          <tbody>
            {#each records as record (record.id)}
              <tr>
                <th scope="row">{record.label}</th>
                <td class={record.anonymised ? "done" : "missing"}>{record.anonymised ? "Done" : "Not yet"}</td>
                <td>{record.anonymised ? record.replaced : "Not yet"}</td>
                <td class={record.flags.length ? "attention" : "done"}>{record.anonymised ? (record.flags.length ? record.flags.join("; ") : "None") : "Not yet"}</td>
                <td class={record.identifiers ? "missing" : "done"}>{record.anonymised ? (record.identifiers ? `${record.identifiers} found` : "None") : "Not yet"}</td>
                <td class={record.approved ? "done" : "missing"}>{record.approved ? "Approved" : "Not yet"}</td>
                <td><button type="button" onclick={() => open(record.id)} disabled={!record.anonymised} aria-disabled={busy} aria-label={`Review ${record.label}`}>Review</button></td>
              </tr>
              {#if record.problem}
                <tr><td colspan="7" class="error">{record.label}: {record.problem}</td></tr>
              {/if}
            {/each}
          </tbody>
        </table>
      </TableRegion>
      {#if waiting.length}
        <section aria-labelledby="set-heading">
          <h2 id="set-heading">Approve by exception</h2>
          <p>
            Open the review of each text that is flagged, and look at it properly. Read the rest in the list above, which says what was replaced in each. Then approve what you have
            reviewed in one action. Each text is still approved on its own, by its own text, and its approval records that it was one of a set, and whether it was flagged and
            opened. A flagged text you haven't opened is not approved by it.
          </p>
          <p>
            {waiting.length} text(s) waiting for approval: {waiting.length - waitingFlagged.length} not flagged; {waitingFlagged.length} flagged, of which {waitingOpened.length}
            {waitingOpened.length === 1 ? "has" : "have"} been opened.
          </p>
          <div class="fields">
            {#if waiting.length > waitingFlagged.length}
              <label class="check"
                ><input type="checkbox" checked={read !== null} onchange={(e) => (read = e.currentTarget.checked ? { ...unflagged } : null)} /> I have read the texts that are not flagged</label
              >
            {/if}
            <button type="button" aria-disabled={busy} onclick={approveReviewed}>Approve the reviewed set</button>
          </div>
          <Waiting active={busy && working === "Approving the texts in the set…"} text={working ?? ""} />
        </section>
      {/if}
    {/if}
  {/snippet}
  {#snippet outcome()}
    {#if reviewing}
      <section aria-labelledby="review-heading">
        <h2 id="review-heading" tabindex="-1" bind:this={reviewHeading}>Review {reviewing.label}</h2>
        <p>
          {reviewing.approvedAt ? `Approved ${reviewing.approvedAt}.` : "Not approved yet."} {reviewing.replacements.length} replacement(s).{reviewing.figures.length
            ? ` ${reviewing.figures.length} figure(s), ${reviewing.figures.filter((f) => !f.excluded).length} to be sent.`
            : ""}
        </p>

        {#if why.length}
          <section aria-labelledby="why-flagged-heading" class="why-flagged">
            <h3 id="why-flagged-heading">Why this text is flagged</h3>
            <ul>
              {#each why as reason (reason)}
                <li>{reason}. <span class="hint">{lookFor(reason)}</span></li>
              {/each}
            </ul>
          </section>
        {/if}

        {#if strange}
          <section aria-labelledby="unknown-heading" class="unknown-words">
            <h3 id="unknown-heading">Capitalised words Feedbacker doesn't know</h3>
            <p>
              These were not replaced: they are what is left in the text for you to check. {count(strange.words.length, "word", "words")} in this text, highlighted in it below: not in your rules, the key, the brief or the rubric, and not used in three or more other texts.
              {#if strange.words.some((w) => w.cited)}{count(strange.words.filter((w) => w.cited).length, "of them is", "of them are")} only ever part of a citation (a name before a year, or anything in the reference list: an author, a journal, a place, a publisher), which is public, so
                {strange.words.filter((w) => w.cited).length === 1 ? "it isn't" : "they aren't"} counted toward flagging this text; {strange.words.filter((w) => w.cited).length === 1 ? "it is" : "they are"} shown with a dotted line, and listed last.{/if}
              None of them is removed unless you choose to. A tutor, a student, a company or a university may not be public. Choose a person or an organisation (or a place) to
              redact it in every text, which changes any text that holds it, so those need approving again; or choose "Not a name" to stop it being flagged. This list is on your screen only.
            </p>
            <TableRegion label="Capitalised words Feedbacker doesn't know">
              <table>
                <caption>Each word, how often it is in this text and in how many other texts, and what to do with it</caption>
                <thead><tr><th scope="col">Word</th><th scope="col">In this text</th><th scope="col">In other texts</th><th scope="col">Counted toward the flag</th><th scope="col">What to do</th></tr></thead>
                <tbody>
                  {#each strange.words as w (w.word)}
                    <tr>
                      <th scope="row">{w.word}</th>
                      <td>{w.count}</td>
                      <td>{w.alsoIn}</td>
                      <td>{w.cited ? "No: part of a citation" : "Yes"}</td>
                      <td>
                        <select aria-label={`What to do with ${w.word}`} value={wordChoices[w.word] ?? ""} onchange={(e) => (wordChoices[w.word] = e.currentTarget.value as WordChoice)}>
                          <option value="">Leave it</option>
                          <option value="person">A person's name: redact it</option>
                          <option value="organisation">An organisation or place: redact it</option>
                          <option value="fine">Not a name: stop flagging it</option>
                        </select>
                      </td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </TableRegion>
            <button type="button" onclick={applyWordChoices} aria-disabled={busy || !chosen.length}>Apply these choices</button>
            <Waiting active={busy && working === "Applying your choices…"} text={working ?? ""} />
          </section>
        {/if}

        <h3>Anonymised text{reviewing.figures.length ? " and figures" : ""}</h3>
        {#if reviewing.figureProblems.length}
          <Problems problems={reviewing.figureProblems} title="These figures aren't the images that were extracted, so this text can't be approved until each is imported again or not sent:" />
        {/if}
        {#if reviewing.figures.some((f) => !f.excluded)}
          <p class="warning" role="note">
            Redaction can't see inside an image. Check each figure for a name, an email, a username, a file path, an organisation or a face; if one shows
            something that identifies anyone, don't send it. Every figure is sent with the text unless you say so.
          </p>
        {:else if reviewing.figures.length}
          <p class="hint" role="note">None of this text's figures will be sent to the AI: every one is left out. Include a figure below if you want the AI to see it.</p>
        {/if}
        <!-- Scrollable, so it must be reachable from the keyboard. -->
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="text" tabindex="0" role="region" aria-label={`The anonymised text of ${reviewing.label}`}>
          {#each shownSegments as segment, i (i)}
            {#if segment.kind === "text"}{#if segment.mark}<mark class={["unknown-word", segment.mark === "cited" && "cited"]}>{segment.text}</mark>{:else}<span class="text-run">{segment.text}</span>{/if}{:else}
              {@const f = figureOf(segment.placeholder)!}
              <figure class={["review-figure", f.excluded && "excluded"]}>
                <figcaption>{figureName(f)}{f.excluded ? " (not sent)" : ""}</figcaption>
                {#if figureUrls[f.placeholder]}
                  <img src={figureUrls[f.placeholder]} alt={f.alt ? `Figure ${figureName(f)}: ${f.alt}` : `Figure ${figureName(f)}, from the submission (no description given)`} />
                {:else}
                  <p class="hint">This figure can't be shown here: {f.problem}.</p>
                {/if}
                <div class="fields">
                  <label class="check"
                    ><input
                      type="checkbox"
                      checked={f.excluded}
                      aria-disabled={busy}
                      onchange={(e) => {
                        const box = e.currentTarget as HTMLInputElement;
                        if (busy) box.checked = f.excluded;
                        else setExcluded(f, box.checked);
                      }}
                    /> Don't send {f.placeholder}</label
                  >
                  {#if f.excluded}
                    <label for={`reason-${i}`}>Why not (optional)</label>
                    <input id={`reason-${i}`} type="text" value={reasons[reasonKey(f)] ?? f.reason ?? ""} oninput={(e) => (reasons[reasonKey(f)] = (e.currentTarget as HTMLInputElement).value)} />
                    <button type="button" aria-disabled={busy} onclick={() => saveReason(f)}>Save the reason<span class="visually-hidden"> for {f.placeholder}</span></button>
                  {/if}
                </div>
              </figure>
            {/if}
          {/each}
        </div>

        <IdentifierMatches
          id="review-identifiers"
          groups={[[reviewing.label, reviewing.identifiers]]}
          what="Text"
          advice="These are in the anonymised text, and the proxy would refuse to send them."
          added={null}
          {busy}
          ignore={rules?.ignore ?? []}
          onAdd={addFound}
          onAddAndAnonymise={addAndAnonymise}
        />

        <h3>Replacements</h3>
        <label class="check"><input
            type="checkbox"
            checked={showValues}
            aria-disabled={busy}
            onchange={(e) => {
              const box = e.currentTarget as HTMLInputElement;
              if (busy) box.checked = showValues; // busy: it stays as it was, and nothing is loaded meanwhile
              else toggleValues(box.checked);
            }}
          /> Show the real values</label>
        {#if showValues}
          <p class="warning" role="note">These are real names and details. Look, but don't copy, paste or share them anywhere.</p>
        {/if}
        <TableRegion label="What was replaced">
          <table>
            <caption>What was replaced, in order</caption>
            <thead><tr><th scope="col">Token</th><th scope="col">Kind</th>{#if showValues}<th scope="col">Real value</th>{/if}</tr></thead>
            <tbody>
              {#each reviewing.replacements as r, i (i)}
                <tr><td><code>{r.replacement}</code></td><td>{r.reason}</td>{#if showValues}<td>{r.original}</td>{/if}</tr>
              {/each}
            </tbody>
          </table>
        </TableRegion>

        <div class="actions">
          <button type="button" onclick={approveCurrent} aria-disabled={busy || reviewing.approvedAt !== null}>
            {reviewing.approvedAt ? "Approved" : reviewing.figures.some((f) => !f.excluded) ? "Approve this text and its figures for the AI" : "Approve this text for the AI"}
          </button>
          {#if nextFlagged}
            <button type="button" onclick={approveAndOpenNext} aria-disabled={busy}>{reviewing.approvedAt ? "Open the next flagged text" : "Approve this text and open the next flagged text"}</button>
          {/if}
        </div>
      </section>
    {/if}
  {/snippet}
  {#snippet actions()}
    <QuizTextApproval {workspace} {onChanged} stamp={JSON.stringify([rules, records])} />
    <QuizFiguresApproval {workspace} {onChanged} stamp={JSON.stringify([rules, records])} />
    <details class="step-form" bind:open={rulesOpen}>
      <summary bind:this={rulesSummary}>Add to the rules</summary>
      <form onsubmit={addRules}>
        <fieldset class="group">
          <legend>Redact</legend>
          <label for="rule-names">Add other people's names (one per line)</label>
          <textarea id="rule-names" rows="2" bind:value={names}></textarea>
          <label for="rule-orgs">Add organisations (one per line)</label>
          <textarea id="rule-orgs" rows="2" bind:value={organisations}></textarea>
          <RowsEditor
            id="rule-redact"
            legend="Add extra values to redact"
            hint="Anything else that identifies someone, such as a username or project name, and what kind of thing it is: its token then says so, for example [USERNAME_1]."
            columns={[
              { key: "text", label: "Value" },
              { key: "kind", label: "Kind", options: REDACTION_KINDS },
            ]}
            bind:rows={redact}
            addLabel="Add another value"
            rowName="value"
          />
        </fieldset>
        <fieldset class="group">
          <legend>Do not redact</legend>
          <label for="rule-ignore">Add values that should not be redacted (one per line)</label>
          <p class="hint" id="rule-ignore-hint">
            This only stops a value being replaced. It doesn't change what can be sent to the AI: text that still holds an email address, a web address, a phone number or a number
            of seven or more digits is refused when it is sent, whatever is here.
          </p>
          <textarea id="rule-ignore" rows="2" bind:value={ignore} aria-describedby="rule-ignore-hint"></textarea>
        </fieldset>
        <button type="submit" aria-disabled={busy}>Add to the rules</button>
      </form>
    </details>
    <p>Anonymises every imported submission and the brief. An approval is kept only if its text is unchanged.</p>
    <button type="button" onclick={anonymise} aria-disabled={busy}>Anonymise now</button>
    <Waiting active={busy && working?.startsWith("Anonymising") === true} text={working ?? ""} />
  {/snippet}
</StepScreen>
