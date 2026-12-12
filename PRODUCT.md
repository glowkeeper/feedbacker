# Product direction

## Status

Where Feedbacker is going: what is built, in what order, and the evidence required
before moving on. [`docs/PROJECT.md`](docs/PROJECT.md) defines what Feedbacker is
and must never do.

## Governing principle

Build the smallest useful thing well. What comes after it is a direction, not
a commitment, until its outcome, its boundaries, and the evidence needed before
moving on have been agreed.

Each part of the direction below records:

- the outcome it delivers;
- why it is valuable on its own;
- what is explicitly inside and outside its scope;
- what must be shown before moving on;
- any product, privacy, governance, or operational constraints it introduces.

## Feedbacker's purpose, and why this generation began with moderation

Feedbacker began years ago as a tool to help markers write meaningful,
consistent feedback for marked coursework. That earlier generation is preserved
on the `legacy/v1-feedback-generator` branch, and it never included moderation.
Marking and feedback remain Feedbacker's purpose.

This generation rebuilds Feedbacker as a workflow, governance and assessment
layer around AI (`docs/PROJECT.md`). Its first use case is moderation, only
because that was the maintainer's first real need for it: they were asked to
moderate some marking. Moderation was a sound place to start:

- **A human already owns every mark.** The AI can only offer a second reading
  for the moderator to check, and the moderator's own judgement is the
  reference against which AI assistance is measured.
- **The work was real.** A real moderation doubled as the test of the
  product.
- **It built what marking needs.** Extraction, anonymisation behind an
  approval gate, the local proxy, provenance and the review interface all
  carry over to marking.

Marking and feedback, now built, brought this generation back to
Feedbacker's original purpose.

## Distribution

Decided by the maintainer on 2026-09-26 ([ADR 0004](docs/decisions/0004-typescript-browser-core-and-local-proxy.md)):

- **A personal tool first.** An educator can use Feedbacker alone, in their
  browser, without installing a Python toolchain or depending on anyone else's
  service.
- **The institutional route stays open.** An institution can serve the same
  app and run the same Feedbacker proxy with its own key and choice of AI.
  The maintainer doesn't have to operate anything for that to work.
- **Never a hosted service holding assessment data.** Real material lives only
  on the educator's machine or the institution's own infrastructure. Beyond
  that goes only what the rules below on what the AI may be sent permit, and only
  through a Feedbacker proxy the educator or institution controls.

## Moderation

**Status: built.** It was used on a real moderation and evaluated, as recorded
in [`docs/moderation-evaluation.md`](docs/moderation-evaluation.md) (2026-09-29). Its interface was then simplified.

### Outcome

A moderator working alone on their own machine takes a moderation request and
a small sample of typed, already-marked submissions. Two bulk downloads cover
the whole class:

- the **original files**, which give the student's text;
- the **marked versions**, for example Turnitin "current view" PDFs, which give
  the grade, rubric levels, and comments. Their report pages are images, so
  they cannot supply the student's text.

They:

1. import the sampled submissions and their original marking, and anonymise
   them locally;
2. review each submission against the rubric alongside the original marking and
   an AI reading that cites evidence, recording their own judgement and a
   verdict on the marking;
3. export a moderation record they have approved.

### Decisions

- **One user, working locally.** The moderator is the only user. There are no
  accounts, hosted server, database, or multi-user features.
  - The app runs in the moderator's browser, served by a local Feedbacker
    proxy that also holds the API key.
  - The workspace is a folder of files on the moderator's machine or a
    university share.
- **Typed documents only.** Submissions are docx or pdf. There is no OCR or
  handwriting support.
- **Two files per submission, and only the sample.** The original file gives
  the text and the marked version gives the marking. From each bulk download,
  only the sampled submissions are imported. Other students' files are never
  opened.
- **Prepare the text before the AI sees it.** Text is extracted by code, and the rubric is
  imported into a structured representation, before the AI is involved.
- **Anonymise before anything is sent to the AI.**
  - Extracts are redacted locally.
  - The moderator reviews the redacted text and approves it before anything
    is sent to the AI.
  - The key linking pseudonyms to real names never leaves the machine.
  - Pseudonymised text is still treated as personal data while that key
    exists.
- **Open review by default, blind marking as an option.**
  - Moderation is normally open: the moderator reviews the original marks and
    comments, so they are visible throughout. Feedbacker supports that process
    as it is.
  - The moderator may choose **blind marking** for a submission. The original
    marks and the AI reading then stay hidden until the moderator has recorded
    their own judgement. After the reveal they may revise, and both the first
    and revised judgements are kept.
  - Every judgement records its mode, so the record and the evaluation always
    show what the moderator had seen.
  - AI readings are prepared in advance, so they are available immediately.
- **Original marking is imported, never inferred.** Marks, rubric levels,
  summary comments, and inline comments are imported from the marker's
  feedback, with manual entry as a fallback. The marker's labels and scores are
  kept exactly as written, and a mark that cannot be mapped to a rubric level
  stays unmapped rather than guessed.
- **Records stay separate.** Original marks, AI suggestions, and moderator
  judgements are stored separately and stay distinguishable in every view and
  export.
- **The AI is a second reader.** It proposes a level, quotes evidence, and
  drafts comments for each criterion. It never sees the original marks and
  never produces a decision.
- **The export is generic.** It is a readable moderation summary plus a
  structured audit record. Templates for specific institutional report forms
  are deferred.
- **What is sent to the AI is bounded.** What may and may not be sent is
  defined in "What the AI may be sent" below.
- **The brief is part of the moderation.** The assessment brief is imported,
  redacted, and approved like a submission. The AI reading sees the approved
  brief, and the moderator sees it alongside each submission.
- **Real material stays out of the repository.** Tests use committed synthetic
  fixtures.

### Excluded

Marking workflows for release to students, multiple markers, calibration,
institutional policy controls, hosted deployment, and form templates for
specific institutions.

### What had to be shown before moving on

The maintainer was to use it for a real moderation, and record an evaluation of
whether it saved time without compromising their judgement, and whether the AI
reading was useful, misleading, or neutral. Blind-marked judgements, with their
first and revised entries, provide the cleanest evidence for that evaluation.
This was done on 2026-09-29.

## Marking and feedback

**Status: built.** It was used on a real cohort and evaluated, as recorded in
[`docs/marking-evaluation.md`](docs/marking-evaluation.md) (2026-10-05).

### Outcome

An educator marks their own cohort of typed submissions against a rubric, and
Feedbacker helps them write meaningful, consistent feedback for it.

- **Proposals.** For each criterion, Feedbacker proposes a level, with evidence
  quoted from the submission, and calculates a provisional mark from those
  levels. The educator sees the proposals while they mark (open), or only
  after recording their own levels (blind), as in moderation's review. A
  provisional mark is calculated in code, never stated by the AI, and is
  always visibly distinct from the educator's own mark.
- **The educator's marks.** The educator enters their own mark and comment
  for each criterion, and an overall mark and comment, in Feedbacker.
- **Feedback from the educator's marks.** Feedbacker drafts feedback for each
  criterion, and overall, from the educator's marks and comments rather than
  from its own proposal. If the educator changes a criterion's mark, that
  criterion's feedback is flagged so it can be drafted again.
- **Consistent feedback.**
  - It matches the mark: work awarded 58% is never called "excellent".
  - It always says what to do next time.
  - Similar work at a similar level gets similar feedback across the cohort.
- **Approval and release.** The educator edits and approves every mark and
  every piece of feedback, then exports the approved feedback as text to paste
  into Turnitin, Canvas or another platform.

### Value

Helping markers write meaningful, consistent feedback for marked coursework is
Feedbacker's original purpose. A single educator marks a full cohort faster,
with feedback that matches their marks and that they have written or approved,
while every mark stays theirs.

It reuses what moderation built:
- extraction;
- anonymisation and the approval gate;
- the proxy, with its batches and caching;
- rubric and brief import;
- judgements with marks within a level;
- open and blind review;
- record approval;
- local re-identification.

### Scope

- **In scope:**
  - one educator, working locally;
  - a whole cohort;
  - proposed levels and a provisional mark, seen openly or blind;
  - the educator's marks and comments, entered in Feedbacker;
  - feedback drafted from them, and drafted again when a mark changes;
  - checks, in code, that feedback matches its mark and says what to do next
    time;
  - consistency across the cohort;
  - explicit approval of each mark and piece of feedback;
  - export as text, to paste into the institution's own systems.
- **Excluded:**
  - multiple markers, and calibration (where calibration sits is still to be
    decided);
  - hosted deployment or accounts;
  - direct integration with a virtual learning environment, Turnitin or a
    student records system. Copy and paste is the start; integration may come
    later;
  - release of marks or feedback without approval;
  - the AI setting or stating a mark.

### What must be shown before moving on

The maintainer marks a real cohort with it and records an evaluation covering:

- time saved;
- how often proposals and drafts were edited or rejected;
- whether feedback matched the marks: how often the checks raised a flag, and
  how often a flag was overridden, and why;
- confirmation that no mark or feedback was released without explicit approval;
- a demonstrated need to coordinate with other markers.

## Team marking and calibration

**Status: a direction only.**

### Outcome

*Where calibration sits is still to be decided. A calibration exercise run
with files (a pack sent out, returns collected) may need no shared storage, and
so might come before the rest of this.*

Several markers work on one assessment. This adds calibration exercises,
moderation sampling, consistency signals across the cohort, and escalation
paths.

### Value

Assessment teams can see and resolve differences in interpretation between
markers before marks are released, rather than after.

### Scope

- **In scope:** shared storage; verified accounts and server-side spend
  controls; roles for markers and moderators; defined retention and
  deletion.
- **Excluded:** institution-wide policy administration; multiple
  institutions on one deployment (multi-tenancy).

This raises new privacy, security, and governance decisions, which must be
recorded before any of the work becomes Ready.

### What must be shown before moving on

A team has used it on a real assessment, and an institution needs governance
controls beyond what a single team can operate.

## Institutional governance

**Status: a direction only.**

### Outcome

Institutions control which AI services and models may be used, prompt and
policy versions, retention and deletion, deployment, and tenancy.

### Value

Institutions can adopt Feedbacker under their own responsible-AI and
data-protection policies.

### Scope

- **In scope:** institutional validation and explicit governance agreements.
- **Always excluded, whatever is built:** autonomous grading and unsupported
  claims of compliance.

### What must be shown before moving on

What comes after this is defined only once institutional use provides evidence
for it.

## What the AI may be sent

These rules apply to everything Feedbacker sends to the AI: the AI service it
uses, through the local proxy (at present Claude, through Anthropic's service).
They can be widened only by a recorded decision in `docs/decisions/`, and rule 1
cannot be removed.

1. **Only approved, anonymised text is sent.** Text may be sent to the AI only
   after it has been anonymised on the educator's machine and approved by them.
   Its hash must match the approval, and anything else is refused.
2. **What the AI may be sent.** By default, only:
   - the approved anonymised text of the one submission being read;
   - the approved anonymised assessment brief, with staff names and contact
     details redacted (maintainer decision, 2026-09-25);
   - the rubric's criteria and levels;
   - Feedbacker's versioned instructions to the AI.

   Anything more needs its own recorded decision, for a particular kind of
   request. **Drafting feedback** may also be sent the educator's own final
   marks and comments for that one submission, and their feedback guide for the
   assessment, anonymised and approved like a submission ([ADR
   0006](docs/decisions/0006-what-the-ai-may-be-sent-when-drafting-feedback.md),
   2026-10-04). **Suggesting an edit** to a piece of the educator's flagged
   feedback may be sent that recorded feedback, the checks' flags on it, and
   the educator's marking of that criterion, with the rubric and no submission
   (ADR 0006, amended 2026-10-05). **A reading or proposals** may also be sent
   the submission's figures (its images) that the educator reviewed and
   approved with its text, each in its place in the text, as approved ([ADR
   0007](docs/decisions/0007-sending-figures-to-the-ai.md), 2026-10-05). **A
   rubric transcription**, when the moderator asks for one, is sent the image
   of the rubric alone, with its instructions and nothing else ([ADR
   0009](docs/decisions/0009-sending-a-rubrics-image-to-the-ai.md),
   2026-10-27): module material, not a student's, and only a proposal for the
   moderator to check. **Suggesting a verdict**, when the moderator asks, may
   be sent the original marker's marks, the moderator's own levels, marks and
   comments and the AI reading's levels and rationales for one submission, with
   the rubric; and **suggesting an overall comment** may be sent the sample's
   verdicts, marks and the moderator's comments on them, alone ([ADR
   0011](docs/decisions/0011-suggesting-a-comment-for-a-verdict.md),
   2026-10-27): the moderator's and the AI's own judgements, not a student's
   text, each shown in full before it is sent. **Asking whether different
   quiz answers deserve equal credit**, when the educator asks, is sent one
   question at a time: its wording, its key, how partial credit is given, what
   it is worth, and the distinct answers students gave to it, anonymised, with
   no marks, no student's ID, no count of who gave which, and nothing else ([ADR
   0017](docs/decisions/0017-marking-and-moderating-online-quizzes.md)): the
   key is sent because the judgement needs it, and each request is shown in
   full before it is sent. **Asking for a marking scheme**, only where the
   educator has said no rubric was supplied, is sent one question at a time:
   its wording, its key, what it is worth, and each distinct answer, anonymised,
   with the marks the marker gave it and the marker's comments on it,
   anonymised, and no student's ID, no count and nothing else; the marker's
   marks and comments are sent here, and only here, because a scheme can only
   be worked back from them. Each request is shown in full before it is sent.
   **Asking for a proposed mark** is sent one distinct answer at a time: the
   question's wording, its key, how partial credit is given, what it is worth,
   and that one answer, anonymised, and nothing else: no other answer and no
   mark. **Asking for feedback on a quiz** is sent one student at a time, for the
   questions the educator marked below full marks: each question's wording and
   key, that student's answer and the educator's comment, anonymised, and the
   marks the educator gave; where the correct answers are not released the AI is
   told not to state them and a draft that does is left out. Each request is
   shown in full before it is sent.
3. **What the AI is never sent:**
   - original files or their metadata;
   - the pseudonym key;
   - real names or identifiers;
   - another student's material: their text, marks, comments or feedback.
4. **A reading of a submission stays independent.** When the AI reads a
   submission against the rubric (an AI reading in moderation, or suggesting
   levels in marking), it is never sent anyone's marks or comments on it: not
   the original marker's, not the moderator's, and not the educator's. In
   marking, the educator can see its suggestions first or go first, and can
   always disagree; their mark is the one that counts.
5. **Everything goes through one route.** Every request passes through
   Feedbacker's provider interface and then the local proxy, to an AI service
   whose terms exclude training on what it is sent. Each request records the
   AI used, the provider, the instructions' version, a hash of what was sent,
   the tokens used, and when.
6. **Local use relies on the educator's own key.**
   - The key is held only in the local proxy's configuration, never in the
     browser.
   - Spending is bounded by a cost estimate the educator confirms, a limit per
     run that the proxy enforces, and a limit set with the provider.

## Moving on

Moving from one part of the direction to the next is not automatic:

- Moderation led on to marking and feedback once real moderation use showed
  that AI-assisted second reading is worth building on.
- Marking and feedback leads on to team marking when marking use shows a need
  to coordinate across markers.
- Team marking leads on to institutional governance when an institution needs
  governance controls beyond what a single team can operate.

The project board holds independently deliverable work for what is being built
now. Later directions are context for decisions, not a list of work that must
eventually be done.
