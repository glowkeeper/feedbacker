# 0017: Marking and moderating online quizzes, by question

- **Status:** Accepted (maintainer decision, 2026-12-12; scope, scheme visibility, total checks and build order agreed)
- **Date:** 2026-12-12
- **Amends:** 0007 (figures that belong to a question, not to a student)

In this record, **the AI** means the AI service Feedbacker sends material to, through the local proxy.

## Context

Feedbacker has assumed one kind of assessment: a student's piece of work, marked against a rubric of criteria and levels. A real moderation of an online quiz in Moodle (20 questions of several types, two teaching groups, one marker, about 56 attempts) showed a different shape:

- **There was no rubric or marking scheme.** The basis for partial credit lived in the answer key and in the marker's manual decisions on short-answer and essay questions. Institutional regulations require a rubric.
- **The risks sit in the question, not the student.** A key that is too narrow, equal answers marked differently, and different partial-credit rules for different multiple-answer questions each affect everyone who met that question. Sampling scripts finds them slowly; looking across the whole cohort, question by question, finds them directly.
- **The input is a Moodle attempt review**, one document per student, with each question's text, the response, the mark, the key, the marker's comment, and a response history that records any manual grading, with time and comment.
- **Versions differ.** Teaching groups saw the same question families with different tasks, so marks are not directly comparable between them.

Marking such a quiz has the same shape: the short-answer and essay questions need marks proposed and checked across the whole cohort.

## Decision

**Feedbacker marks and moderates online quizzes, as a capability alongside its marking and moderation of written work.** The educator remains responsible for every mark, and nothing here changes a mark by itself.

**1. The unit is the question.** An assessment may be a quiz: a set of questions, each with its own type, marks, key and, where there is one, scheme. Each attempt is a student's responses to them.

**2. Moodle attempt reviews are imported.** Each question's text, response, mark, key, comment and response history are read, and the history is kept as the traceability record it already is: who graded what, when, and with what comment. Original marks are imported, never inferred.

**3. "No rubric supplied" is an explicit choice** on the rubric step, and the absence is a finding carried into the moderation report. Where it is chosen, the AI may be asked to **suggest a marking scheme** from the questions, keys, and the marks and comments the marker gave. A suggestion is labelled as one, is never presented as what the marker used, and becomes the scheme only if the educator adopts it.

**4. Consistency is checked across the whole cohort, question by question.** Code groups normalised responses by question and finds where equal answers received different marks and where correct-looking answers lost marks. The AI judges whether two different answers deserve the same mark (an exact term, an expansion, a plural or case variation, an executable command that meets the task). It highlights; it does not decide. The educator accepts or rejects each finding.

**5. Variance is reported.** For each question: how many scored full, partial and nothing, overall and by teaching group, so that a question nearly everyone passed, or one on which the groups differ, is visible. It is reported as a pattern, never as proof that one version was easier.

**6. Moderation output is a schedule of recommendations**, not amendments: student, question, recorded mark, proposed mark, reason and source page, with the exclusions stated (disputed synonyms, speculative re-marking, retrospective changes to scoring policy). The variance table and the moderator's comments on the design of the quiz, such as how much it asks students to recall rather than explain, go in the same report. The moderator's comments are their own words.

**7. Figures that belong to a question are question material.** A diagram in a question stem is the same in every attempt and is not a student's work, so it carries no personal data. It is held once, by hash, approved once for the whole quiz, and sent only where a question needs it. A figure a student produced is still reviewed figure by figure under 0007. The educator can leave any figure out.

**8. Feedback drafted for a quiz works question by question, and does not release keys.** Where an assessment's correct answers are not published, drafted feedback explains the error without stating the key, and the question bank is treated as sensitive assessment material.

## Options considered

| Option | Decision |
| --- | --- |
| Treat a quiz as a rubric with one criterion per question | **Rejected.** It hides question-level patterns, and a missing rubric would block the import. |
| Sample scripts as for written work | **Rejected for quizzes.** A fault in a question affects everyone; the whole cohort is checked by question, and a sample is still available for reading. |
| Code only, with no AI | **Rejected.** Grouping is code, but whether two different answers deserve equal credit is a judgement the AI is suited to. |
| Review every question figure per script | **Rejected.** The figure is identical across scripts and holds no student data. |
| Draft a marking scheme and apply it | **Rejected.** A suggested scheme is the educator's to adopt. |

## Decision test

1. **Educator authority:** every finding and every proposed mark is accepted or rejected by the educator; a suggested scheme applies only if adopted.
2. **Explainable behaviour:** each finding names the question, the responses compared and the marks, and the AI's reason.
3. **Sensitive-data exposure:** responses are anonymised as other text is; question figures are approved once; keys and the question bank are held as sensitive.
4. **Institutional control:** the same proxy, provider interface, spend controls and egress log.
5. **Consistency:** the same question is judged the same way for every attempt, and the same finding is reported the same way in marking and in moderation.
6. **Accessible and sustainable:** no new service; the import reads files the educator already has.

## Consequences

- A quiz assessment type, with its schema and conformance cases in both cores.
- An import for Moodle attempt reviews, and a synthetic quiz set built from the real one (the same kinds of question, mark pattern and error, with new questions, answers and names), so that nothing real is in the public repository.
- Rubric step: "no rubric supplied"; the report states it.
- Moderation report: schedule of recommendations, variance table, moderator's comments.
- Marking: question-level proposals and the same cohort-wide check.
- Amendment to 0007 for question material; `PRODUCT.md`, `docs/data-handling.md` and the runbook describe it.
- New prompts (suggested scheme, equivalence of answers) are reviewed by the maintainer before use.

## Taken in building it

- **A suggested scheme stays internal.** It is evidence for moderation and for the institution's regulations, and it describes marking already done, so it is not shown to students. A module leader may choose to publish an adopted scheme for a later run; that is theirs to decide.
- **Totals are checked on import.** Feedbacker compares each attempt's question marks with the grade Moodle reports, and flags any difference. It never changes either.
- **Questions are the same question by their wording.** Moodle shuffles the order of questions and of options for each student, and may draw a different version for each, so a question is recognised by its wording and a response records where it came in that student's attempt. An essay's answer is told from its wording by being set in. Where the student's own answer is printed in the wording (a gap to fill, an answer typed into a sentence), the questions that are the same except for those words are found by comparing them across the cohort, and the question is the words they all share. A question almost nobody saw is flagged, because it may still be one question with different answers in its wording.
- **Students are known by their submission ID.** The ID in a file's name goes only into the pseudonym key, as for a cohort or a sample, so a quiz attempt, an essay and a report of the same student share one submission ID.
- **Answers, comments and history are held as written, and are not sent anywhere.** Importing makes no request to the AI. Before any quiz text goes to the AI (the equivalence judgement, a suggested scheme, drafted feedback), it must pass the same redaction, review and approval as a submission's text; that comes with the first of those, not with the import.
- **The cohort-wide check is code only.** Answers are equal when they are the same after folding case, collapsing spaces, dropping closing punctuation and, for a multiple-answer question, ordering the options. A different spelling is a different answer here; whether two such answers deserve the same mark is the AI's judgement, later. A question is checked across everyone who met it. Each finding has a stable name, so the educator's accept or reject (kept in the workspace, never changing a mark) stays with it while the same quiz is checked; they belong to the reviews they were made on, so importing the same ones again keeps them and importing different ones leaves them behind unused. A free-text question (an essay) is not checked against its key.
- **The report is its own report.** A quiz has no sample and no approval, so its report is built from the imported quiz, the checks and the educator's recommendations, and exported as Markdown and Word through the same outline as the moderation summary, both or neither. The educator enters each proposed mark and its reason, only on a response in a finding they accepted; nothing proposes a mark for them, so a number cannot be mistaken for the marker's or the AI's. The recorded mark and the source page (where the question starts in the student's review) are read from the attempt, not copied. The reasons and design comments are anonymised as a verdict's comment is. The counts of full, partial and no marks are given for everyone and for each group that met the question, and the report never says one version was easier.
- **Asking the AI whether different answers deserve equal credit** (agreed with the maintainer on 2026-12-12). It is asked for one question at a time, only when the educator asks, and only for the questions whose answers are words that can mean the same as the key: a short answer or a gap to fill. A choice has fixed answers, and an essay is judged as a whole. What is sent is one block under the instructions `quiz-equal-credit-v1`: the question's wording, its **key** (sent, because the judgement needs it, and shown in full before it is sent), how partial credit is given if that was written, what the question is worth, and the distinct answers students gave, anonymised as a submission's text is. **No marks, no student's ID and no count of who gave which answer are sent**, so the judgement does not lean on how the marker scored them; matching answers to marks and students is done afterwards, in code. Answers that the checks already treat as equal are one answer, and an answer equal to the key is the key. The AI returns groups of answers (the key may be one) with a reason and what it relied on (the key, the question's wording, the scheme, or the answers' wording); a group that names an answer it was not sent, or a single answer, is dropped. The proxy accepts this request only as one `quiz` block alone, with a hash of what was approved, and refuses a `quiz` block under any other instructions. Each suggestion is kept with its call, for the reviews the quiz was imported from, and is accepted or rejected like a finding. A call record has no rubric, so its rubric version, approval and approved-text hash are all null, never filled in.
- **Saying no rubric was supplied, and a suggested scheme** (agreed with the maintainer on 2026-12-12). The educator says that no rubric was supplied for the quiz, which is refused if a rubric has been supplied; it is a record of its own, kept for the quiz across re-imports, and the report states it in a section of its own. Only then can the AI be asked for a scheme, one question at a time, for the questions that have no scheme from the source and either are essays or have an answer that earned part of the marks, since a question marked only in full or with nothing has no scheme to work back to. What is sent is one `quiz` block under `quiz-scheme-v1`: the question's wording, its key, what it is worth, and each distinct answer, anonymised, **with the marks it earned and the marker's comments on it, anonymised**; no student's ID and no count. This is the one request in which the marker's marks are sent, because a scheme can only be worked back from them. The AI returns a scheme, what it relied on and what the marks leave unclear; a reply with no scheme or no evidence is unusable and ends the run. A suggestion is kept, labelled as one, for the reviews the quiz was imported from. It is the scheme for the question only when the educator adopts it, in their own words if they edit it; the source's own scheme is never replaced. An adopted scheme is used in the report and as the question's scheme in the equal-credit request, and is never in anything a student sees. The asking, planning, confirming and recording that the equal-credit request and this one share are one module.
- **Marking a quiz** (agreed with the maintainer on 2026-12-12; the three parts are in one change). **The educator's marks are their own record**, `quiz-marks.json`, apart from the marks imported with an attempt (which are the original marker's, and are never changed); when a quiz is being marked there are none imported, and when it is being moderated both exist. A mark must be on a response that was made and within what the question is worth; its comment is anonymised as other comments are. The cohort-wide check can be run over the educator's own marks, where a response they haven't marked has none. **The AI proposes a mark for one distinct answer at a time** (`quiz-mark-v1`), for short-answer, gap-to-fill and essay questions that have a key or a scheme (the source's, or one the educator adopted): the question, its key, the scheme, what it is worth and that one answer, anonymised, **and no other answer and no mark anyone gave**, so a proposal does not lean on how the quiz was marked before. A proposal is never a mark: accepting it makes it the educator's mark on each response with that answer that they have not marked, and each such mark says which proposal it came from; a mark they have given is never replaced. A proposal above what the question is worth is refused. **Feedback is drafted one student at a time** (`quiz-feedback-v1`), for the questions the educator marked below full marks and has not yet taken hold of by editing or approving: the question, its key, the student's answer, the marks the educator gave and their comment. The key is sent because an explanation of an error needs it; the educator says whether the correct answers are released, and where they are not, the instructions say not to state the key and a draft that states it (as a whole word, in any of its options) is left out, with the reason, rather than shown (a backstop only: a paraphrase of a key would not be caught, so the educator still reads every item, and a short key such as 'true' will often cause an item to be left out). A draft is the educator's to edit and approve, and editing takes back an approval, and changing or taking back the mark a draft was written for removes the draft. A proposal is asked for only for an answer that has a response the educator hasn't marked, and one above what the question is worth is left out with a warning rather than ending the run. The proxy accepts these requests as it does the others, as one `quiz` block alone.
- **A sheet for each student** (agreed with the maintainer on 2026-12-12). Marking a quiz ends in a feedback sheet for each student, Markdown and Word, in the exports folder: each question the student answered with their answer, the marks and the feedback. When the quiz is being marked it holds the educator's marks and approved feedback; when it is being moderated it holds the original marker's marks and comments as well, each labelled, and a total for each set (the educator's only once every response is marked). It never holds a key, a draft the educator hasn't approved, or another student. Sheets are named by submission ID like every other export; a sheet named by the external identifier restores it from the pseudonym key, is labelled as personal data, and is made only on confirmation each time.
- **Order of building:**
  1. the Moodle import and the synthetic quiz set (everything else depends on them, and neither needs the AI);
  2. the cohort-wide check and the variance table, from the import alone;
  3. the AI's judgement of whether different answers deserve equal credit;
  4. "no rubric supplied" and the suggested scheme;
  5. marking of quiz questions.
