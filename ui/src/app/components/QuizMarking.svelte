<script lang="ts">
  import { acceptAllProposals, markAcceptedEqualCredit, planMarkProposals, runMarkProposals, type MarkPlan, type Workspace } from "../../core/index.ts";
  import { FormProblem, parseMark, problemsOf } from "../forms.ts";
  import { asDone } from "../messages.ts";
  import type { AppProxy } from "../platform.ts";
  import { markAnswer, quizMarkingView, unmarkAnswer, type AnswerGroup, type QuestionMarking, type QuizMarkingView } from "../quizMarkingView.ts";
  import type { StepState } from "../steps.ts";
  import Problems from "./Problems.svelte";
  import QuestionFigures from "./QuestionFigures.svelte";
  import QuizAsk from "./QuizAsk.svelte";
  import Status from "./Status.svelte";
  import StepScreen from "./StepScreen.svelte";
  import TableRegion from "./TableRegion.svelte";
  import Waiting from "./Waiting.svelte";

  let { workspace, proxy, step, onChanged }: { workspace: Workspace; proxy: AppProxy; step: StepState | undefined; onChanged: () => void | Promise<void> } = $props();

  let view = $state<QuizMarkingView | null>(null);
  let busy = $state(false);
  let problems: string[] = $state([]);
  let message: string | null = $state(null);
  let current = $state(0); // the question on screen
  let drafts: Record<string, { mark: string; comment: string }> = $state({}); // each answer's mark and comment, as typed
  const stored: Record<string, string> = {}; // each answer's mark and comment as last recorded: a box is replaced only when these change, never while it holds the educator's edits
  let screen: StepScreen;

  const keyOf = (q: QuestionMarking, g: AnswerGroup) => `${q.question_id}/${g.normal}`;

  async function refresh() {
    view = await quizMarkingView(workspace);
    for (const q of view.questions) {
      for (const g of q.groups) {
        const k = keyOf(q, g);
        // Your mark starts as the AI's proposal, or else the mark that came with the quiz, so agreeing is one click; it is replaced when your own mark or the proposal changes
        const recorded = `${g.own === null ? "" : `${g.own}|${g.comment}`}#${g.proposal?.proposed_mark ?? g.recommended?.mark ?? g.originalMark ?? ""}`;
        if (stored[k] === recorded && drafts[k]) continue;
        stored[k] = recorded;
        drafts[k] = g.own !== null ? { mark: String(g.own), comment: g.comment } : { mark: String(g.proposal?.proposed_mark ?? g.recommended?.mark ?? g.originalMark ?? ""), comment: "" };
      }
    }
    current = Math.min(current, Math.max(view.questions.length - 1, 0));
  }

  $effect(() => {
    refresh().catch((err) => (problems = problemsOf(err)));
  });

  const everyMarked = $derived(view !== null && view.questions.every((q) => q.marked === q.responses));

  /** What has changed is read again, and the steps with it. */
  const kept = async () => void (await Promise.all([onChanged(), refresh()]));

  /** Do something that changes what is recorded, then read the workspace again; one thing at a time. */
  async function run(what: () => Promise<string>): Promise<boolean> {
    if (busy) return false; // buttons stay enabled while busy, so focus isn't lost from them
    busy = true;
    problems = [];
    message = null;
    try {
      const done = await what();
      await kept();
      message = done; // announced once everything is updated
      return true;
    } catch (err) {
      problems = problemsOf(err);
      return false;
    } finally {
      busy = false;
    }
  }

  const students = (n: number) => `${n} student${n === 1 ? "" : "s"}`;

  /** Record one answer's mark as typed. An unchanged AI proposal is accepted as such, so the record shows it came from the AI. */
  async function record(q: QuestionMarking, g: AnswerGroup, n: number): Promise<string> {
    const draft = drafts[keyOf(q, g)];
    const given = parseMark(draft.mark, `your mark for answer ${n}`);
    if (given === null) throw new FormProblem([`give your mark for answer ${n}`]);
    // Saving replaces any mark already given to this answer; an unchanged proposal keeps the record of where it came from.
    const proposed = g.proposal && given === g.proposal.proposed_mark && !draft.comment.trim() ? g.proposal.id : null;
    await markAnswer(workspace, q.question_id, g.students, given, draft.comment.trim() || null, proposed);
    return `Marked ${students(g.students.length)} ${given} out of ${q.max_mark} on ${q.question}, answer ${n}. ${view?.marking ? "Moodle's automatic marks" : "The original marker's marks"} are not changed.`;
  }

  const mark = (q: QuestionMarking, g: AnswerGroup, n: number) => run(() => record(q, g, n));

  /** Every answer, on the given questions, that has no mark of yours yet and has one filled in, recorded together. */
  const markRest = async (questions: QuestionMarking[]) => {
    const saved = await run(async () => {
      let answers = 0;
      let responses = 0;
      for (const q of questions) {
        for (const [i, g] of q.groups.entries()) {
          if (g.marked >= g.students.length || !drafts[keyOf(q, g)]?.mark.trim()) continue;
          await record(q, g, i + 1);
          answers++;
          responses += g.students.length - g.marked;
        }
      }
      if (!answers) throw new FormProblem(["no answer has a mark filled in and still needs one"]);
      return `Saved ${answers} ${answers === 1 ? "mark" : "marks"} as filled in, covering ${students(responses)}.`;
    });
    if (saved && questions.length === 1) move(1); // saving one question's marks goes on to the next
  };

  const takeBack = (q: QuestionMarking, g: AnswerGroup, n: number) =>
    run(async () => {
      await unmarkAnswer(workspace, q.question_id, g.students);
      drafts[keyOf(q, g)] = { mark: "", comment: "" };
      return `Took back your marks on ${q.question}, answer ${n}.`;
    });

  const markEqualCredit = () =>
    run(async () => {
      const { answers, responses } = await markAcceptedEqualCredit(workspace);
      return responses
        ? `Marked ${students(responses)} with the ${answers} ${answers === 1 ? "answer" : "answers"} you accepted as equal to the key, with full marks. Responses you had already marked were not changed.`
        : "Every response with those answers was already marked by you, so nothing was changed.";
    });

  /** How many answers the AI proposed a mark for, with responses the educator hasn't marked, and how many responses those are. */
  const pending = $derived(view ? view.questions.flatMap((q) => q.groups).filter((g) => g.proposal && g.marked < g.students.length) : []);
  const acceptEveryProposal = () =>
    run(async () => {
      const { answers, responses } = await acceptAllProposals(workspace);
      return responses ? `Marked ${students(responses)} with the ${answers} ${answers === 1 ? "mark" : "marks"} the AI proposed. Responses you had already marked were not changed. Change any of them below.` : "Every response the AI proposed a mark for was already marked by you.";
    });

  const move = (by: number) => {
    if (view) current = Math.min(Math.max(current + by, 0), view.questions.length - 1);
  };
</script>

<StepScreen bind:this={screen} title="Marking the quiz" {step} optional recorded={view !== null && view.questions.some((q) => q.marked)} complete={everyMarked} change="Mark more">
  {#snippet how()}
    <p>
      You mark the quiz one question at a time. Students who gave the same answer are one row, so one mark covers them all. {view?.marking ? "The marks Moodle gave automatically" : "The marks the original marker gave"} are shown beside
      yours and are never changed; yours are kept apart. The AI can propose a mark for each different answer to a question that has a key or a scheme: a proposal is never a mark,
      and accepting one marks only the responses you haven't marked yourself. For each proposal you see exactly what would be sent (the question, its key, the scheme and one
      anonymised answer; no other answer and no mark), and nothing is sent until you confirm.
    </p>
  {/snippet}
  {#snippet messages()}
    <Status message={asDone(message)} />
    <Problems {problems} />
  {/snippet}
  {#snippet record()}
    {@const v = view!}
    {@const marked = v.questions.reduce((n, q) => n + q.marked, 0)}
    {@const total = v.questions.reduce((n, q) => n + q.responses, 0)}
    <dl class="steps">
      <dt>Quiz</dt><dd>{v.title}</dd>
      <dt>Responses you have marked</dt><dd class={everyMarked ? "done" : "attention"}>{marked} of {total}</dd>
    </dl>
  {/snippet}
  {#snippet work()}
    {#if view}
      {#if view.equalCredit.answers}
        <section aria-labelledby="equal-marks-heading">
          <h2 id="equal-marks-heading">Answers you accepted as equal to the key</h2>
          <p>
            You accepted {view.equalCredit.answers} {view.equalCredit.answers === 1 ? "answer" : "answers"} as deserving the same credit as the key, so each earns the question's full marks.
            {view.equalCredit.responses
              ? `${students(view.equalCredit.responses)} with those answers ${view.equalCredit.responses === 1 ? "isn't" : "aren't"} marked by you yet.`
              : "Every response with those answers is already marked by you."}
            No AI is asked: it is your decision carried through. Where your mark differs from the recorded one, it is a recommendation in the report.
          </p>
          {#if view.equalCredit.responses}<div class="actions"><button type="button" aria-disabled={busy} onclick={markEqualCredit}>Mark them with full marks</button></div>{/if}
        </section>
      {/if}

      <section aria-labelledby="propose-heading">
        <h2 id="propose-heading">Marks the AI proposes</h2>
        <QuizAsk
          id="propose"
          {workspace}
          {proxy}
          what="mark proposals"
          sends="For each different answer to a question with a key or a scheme: the question's wording, its key and scheme, and that one answer, anonymised. No other answer, no marks, no student's ID."
          blocked={view.canPropose ? null : "No short-answer, gap-to-fill or essay question has a key or a scheme to propose a mark against."}
          plan={(o) => planMarkProposals(workspace, proxy, o)}
          run={(p: MarkPlan) => runMarkProposals(workspace, p, { proxy })}
          onKept={kept}
        />
        {#if pending.length}
          <p>
            The AI proposed a mark for {pending.length} {pending.length === 1 ? "answer" : "answers"} you haven't marked ({students(pending.reduce((n, g) => n + g.students.length - g.marked, 0))}).
            You can take them all, and change any below.
          </p>
          <div class="actions"><button type="button" aria-disabled={busy} onclick={acceptEveryProposal}>Accept all the AI's proposed marks</button></div>
        {/if}
      </section>

      <section aria-labelledby="marks-heading">
        <h2 id="marks-heading">Your marks</h2>
        <p>
          Every answer's mark starts filled in, from the AI's proposal{view.marking ? ", or else the mark Moodle gave automatically" : ", your recommendation on the checks screen, or the original marker's mark"}. Read each question and change what you disagree with, or save the lot
          now and change any afterwards.
        </p>
        <div class="actions"><button type="button" aria-disabled={busy} onclick={() => markRest(view!.questions)}>Save all the marks on every question</button></div>
        <div class="actions">
          <button type="button" aria-disabled={current === 0} onclick={() => move(-1)}>Previous question</button>
          <span aria-live="polite">Question {current + 1} of {view.questions.length}</span>
          <button type="button" aria-disabled={current === view.questions.length - 1} onclick={() => move(1)}>Next question</button>
        </div>
        {#each view.questions.slice(current, current + 1) as q (q.question_id)}
          <section class="criterion" aria-labelledby="question-heading">
            <h3 id="question-heading">{q.question}</h3>
            <p class="question-text">{q.text}</p>
            <QuestionFigures {workspace} figures={q.figures} />
            {#if q.key}<p>Key: {q.key}</p>{/if}
            <p>Worth {q.max_mark}. You have marked {q.marked} of {q.responses} responses{q.group ? `: only ${q.group} was set this question, so the others have none` : ""}.</p>
            <p class="hint">
              Each row is one different answer. Type the mark it deserves out of {q.max_mark} (it starts as the AI's proposal, else {view.marking ? "the mark Moodle gave automatically" : "your recommendation from the checks, else the original marker's mark"}: change it where you disagree) and save it: that marks every student who gave that answer.
              {#if q.groups.some((g) => g.marked < g.students.length)}<button type="button" aria-disabled={busy} onclick={() => markRest([q])}>Save all the marks on this question</button>{/if}
            </p>
            <TableRegion label={`Answers to ${q.question}`}>
              <table>
                <caption>The different answers, how many students gave each, {view.marking ? "the mark Moodle gave automatically" : "the mark the original marker gave"}, the AI's proposal if there is one, and your mark (which starts as the AI's proposal, {view.marking ? "or else Moodle's mark" : "your recommendation from the checks, or the original marker's mark, in that order"})</caption>
                <thead>
                  <tr><th scope="col">Answer</th><th scope="col">Students</th><th scope="col">{view.marking ? "Moodle's mark" : "Original marker"}</th><th scope="col">The AI's proposal</th>{#if !view.marking}<th scope="col">Your recommendation from the checks</th>{/if}<th scope="col">Your mark</th><th scope="col">Your comment</th><th scope="col">Actions</th></tr>
                </thead>
                <tbody>
                  {#each q.groups as g, i (g.normal)}
                    {@const n = i + 1}
                    {@const draft = drafts[keyOf(q, g)]}
                    <tr>
                      <th scope="row">{n}. {g.answer}</th>
                      <td>{g.students.length}</td>
                      <td>{g.original}</td>
                      <td>
                        {#if g.proposal}
                          {g.proposal.proposed_mark} of {q.max_mark}. {g.proposal.reason}
                        {:else}
                          None
                        {/if}
                      </td>
                      {#if !view.marking}<td>{#if g.recommended}{g.recommended.mark} of {q.max_mark}. {g.recommended.reason}{:else}None{/if}</td>{/if}
                      <td>
                        {#if draft}<input type="text" inputmode="decimal" size="5" aria-label={`Your mark for answer ${n}`} bind:value={draft.mark} />{/if}
                        {#if g.marked && g.marked < g.students.length}<p class="hint">You have marked {g.marked} of {g.students.length}.</p>{/if}
                      </td>
                      <td>{#if draft}<input type="text" aria-label={`Your comment for answer ${n}`} bind:value={draft.comment} />{/if}</td>
                      <td>
                        <button type="button" aria-disabled={busy} onclick={() => mark(q, g, n)}>{g.marked >= g.students.length ? "Change" : "Save"} mark for answer {n}</button>
                        {#if g.marked}<button type="button" aria-disabled={busy} onclick={() => takeBack(q, g, n)}>Take back my marks for answer {n}</button>{/if}
                      </td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </TableRegion>
            {#if q.groups.some((g) => g.marked < g.students.length)}<div class="actions"><button type="button" aria-disabled={busy} onclick={() => markRest([q])}>Save all the marks on this question</button></div>{/if}
          </section>
        {/each}
      </section>
    {/if}
  {/snippet}
  {#snippet actions()}
    <Waiting active={busy} text="Working…" />
  {/snippet}
</StepScreen>
