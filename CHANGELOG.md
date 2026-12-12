# Changelog

What changes in each version of Feedbacker. The app and the proxy share one version number, shown in the app's footer and when the proxy starts.

Feedbacker uses [semantic versioning](https://semver.org/). While the version starts with 0, any release may change how Feedbacker works. Each entry says so plainly when a release:

- changes what the AI is sent, or the instructions it is given;
- changes a workspace's files in a way that older or newer versions can't read;
- changes what an educator has to do, or check.

## Unreleased

- **Online quizzes can be imported** (a new optional Quiz step, in marking and moderation). Choose a Moodle quiz's attempt reviews, one PDF for each student, and Feedbacker reads each question, the student's answer, the mark and comment Moodle recorded, and the history of any manual grading, all on this computer. The student's name on the cover is never kept. A total that doesn't match the grade Moodle reports is pointed out and never changed. Nothing is sent to the AI, and nothing else uses the quiz yet.
- **A quiz's marking can be checked across the whole cohort, question by question.** From the imported quiz alone, Feedbacker finds where equal answers earned different marks and where an answer that matches the key lost marks, and shows how each multiple-answer question gave partial credit. Each finding is yours to accept or reject; nothing changes a mark. No AI is used and nothing is sent.
- **A quiz can be reported on.** From the imported quiz and the checks on its marking, Feedbacker builds a report (Markdown and Word) with how many scored full, partial and no marks on each question, for everyone and for each group; the corrections you recommend, each on a finding you accepted, with the recorded mark, the proposed mark, your reason and the page of the review; what the report leaves out and why; and your own comments on the quiz's design. It says plainly that every number is a recommendation, never an amendment, and that a difference between groups is a pattern, not proof that one version was easier. Your reasons and comments are anonymised as a verdict's comment is. Your decisions and recommendations belong to the reviews they were made on: importing the same ones again keeps them, and importing different ones leaves them behind. Quizzes imported before this need importing again to have each response's page. Nothing is sent to the AI.
- **A Quiz checks step shows how a quiz was marked, and lets you decide on it** (a new optional step after Quiz, in moderation and marking). It shows how many responses scored full, partial and no marks on each question, and each finding with the responses compared and the marks they earned. You accept or reject each finding; on an accepted one you can recommend the mark a response should have had, with your reason (nothing changes a recorded mark), and write your own comments on the quiz's design. The moderation report (Markdown and Word) is exported from the screen.
- **A Quiz and the AI step asks the AI about a quiz, and records what you decide** (a new optional step after Quiz checks, in moderation and marking; what is sent is as described in the next two entries). You can say that no rubric was supplied, with a note. You can ask the AI whether different answers deserve equal credit, and, once you have said no rubric was supplied, for a marking scheme the marker seems to have used. For each you see exactly what would be sent, question by question, and the most it could cost, and nothing is sent until you confirm; anything that looks like an identifier is listed and never sent. What comes back is labelled as the AI's: you accept or reject each suggestion of equal credit, one at a time, and adopt a scheme (in your own words if you change it) or drop it. A run that stops says why and keeps what it had made.
- **A quiz can be marked, and feedback written, from two new steps** (Quiz marking and Quiz feedback, optional, after Quiz and the AI, in marking and moderation). Quiz marking shows one question at a time with each different answer as a row, so one mark covers every student who gave it; the original marker's marks sit beside yours and are never changed. The AI can propose a mark for each different answer: you see exactly what would be sent and the most it could cost, nothing goes until you confirm, and accepting a proposal marks only the responses you haven't marked. Quiz feedback does the same for drafts of feedback (with a setting for whether the correct answers have been released), which you can change, then approve one at a time or for a whole question; it also writes the student sheets, and names them by external identifier only when you confirm it, each time. The Quiz checks step can now be run over your own marks, to read and put right in your own marking; there is nothing to decide there.
- **A quiz can be marked, with the AI's help** (changes what the AI is sent, and adds new instructions, `quiz-mark-v1` and `quiz-feedback-v1`, for you to review). You record your own mark on each response, apart from any imported marks, which are never changed; the checks on a quiz's marking can be run over your marks. The AI can propose a mark for each distinct answer to a short-answer, gap-to-fill or essay question that has a key or a scheme: Feedbacker shows exactly what would be sent (the question, its key, the scheme and one anonymised answer; no other answer and no mark) and, once you confirm, asks. A proposal is never a mark: accepting it marks only the responses with that answer that you haven't marked. The AI can also draft feedback for each student on the questions you marked below full marks, from the question, its key, their answer and your marks and comment (anonymised); where the correct answers aren't released, a draft that states the key is left out. You edit and approve each item. Feedbacker also writes a feedback sheet for each student (Markdown and Word, named by submission ID): each question they answered, their answer, the marks and the feedback, with the original marker's marks and comments beside yours when the quiz is being moderated. Only feedback you approved is in it, and never a key. A sheet named by the student's external identifier (personal data, like the re-identified summary) is made only when you confirm it.
- **A quiz can be marked "no rubric supplied", and the AI can suggest a marking scheme** (changes what the AI is sent, and adds new instructions, `quiz-scheme-v1`, for you to review). The educator says that no rubric was supplied, and the quiz's report says so. Then, for each essay or question that earned part marks and has no scheme from its source, Feedbacker shows exactly what would be sent (the question, its key, and each distinct answer anonymised, with the marks the marker gave it and the marker's anonymised comments; no student's ID) and, once you confirm, asks the AI to suggest the scheme the marker appears to have used. A suggestion is labelled as one and is never what the marker used; it becomes a question's scheme only if you adopt it, with any changes of your own, and it is then used in the report and in the equal-credit request, and never shown to students.
- **The AI can be asked whether different quiz answers deserve equal credit** (changes what the AI is sent, and adds new instructions, `quiz-equal-credit-v1`, for you to review). For each short-answer or gap-to-fill question, Feedbacker shows exactly what it would send, with a worst-case cost, and sends nothing until you confirm: the question's wording, its **key**, how partial credit is given, what it is worth, and the distinct answers students gave, anonymised as a submission's text is. It sends no marks, no student's ID and no count of who gave which answer. The AI suggests groups of answers that may deserve the same credit, with a reason and what it relied on; you accept or reject each, and nothing changes a mark. The suggestions belong to the reviews they were made on. A record of an AI call no longer has to have a rubric (a quiz has none); a call has all three rubric fields or none.
- The Python core and its command line are removed. Everything they did, the app does; nothing a workspace holds has changed. Workspaces made earlier open as before.
- Marks round a half up (62.5 gives 63), where they rounded to the nearest even number (62.5 gave 62). Numbers show as written in plain digits: 85, not 85.0.
- Names in scripts with no capital letters, such as Chinese, are now redacted when a name has a single part.

## 0.2.0 (8 October 2026)

A home screen that shows your work, workspaces made by name, and the website's look throughout. Nothing changes in what the AI is sent or the instructions it is given, and workspaces made with 0.1.0 open as they are.

### What changes for you

- **Your work** replaces the start form. It lists your workspaces under Marking and Moderation, each with when it was started, its keep-for period, how far it has got (for example "3 of 7 steps done. Next: Marking: 12 of 40 submissions marked"), and Continue. Each workspace's overview shows the same progress.
- **New work is made by name**, such as "CS101 2026", not by typing a folder's path. Feedbacker keeps every workspace in one folder, `~/Feedbacker/workspaces`, which the proxy creates if it is missing.
- **The first time** you continue or start some work, your browser asks you to choose that folder, once; on a later visit it may ask for your permission again with one click. Feedbacker checks it is the right folder before using it.
- **A workspace whose folder has gone** is listed under Can't be found, and can be removed from the list; that deletes nothing.
- **The app looks like the website**: its colours, type, wordmark and icon. Each part of a screen is a panel, and the marking and review screens gather where a submission stands into one box. Every screen still passes the measured WCAG 2.2 AA checks.
- **A header and a footer**: Your work, Marking and Moderation at the top; links to the user guide, how data is handled, responsible use, accessibility, reporting a problem and the website at the bottom, with the version.

### Also

- Feedbacker is now licensed under the Apache License 2.0, which adds an explicit patent licence and asks for attribution. Versions up to and including 0.1.0 remain under CC0 1.0 Universal.
- The proxy has a workspaces folder (`--workspaces`, default `~/Feedbacker/workspaces`), made readable only by you when it starts, and lists the registered workspaces from their manifests alone; it never reads their records. The decision is recorded as ADR 0008.
- The website has a walkthrough of both workflows, made from the synthetic coursework, and an announcement.
- The manual check against the real AI no longer leaves its throwaway workspaces registered.

## 0.1.0 (6 October 2026)

The first release: marking a cohort with feedback, and moderation, on your own computer, with the AI's help and your judgement throughout.

### Marking a cohort, with feedback

- Import a cohort's submissions from the bulk download of Turnitin or Canvas: typed Word and PDF files.
- Anonymise them on your computer: students' names, IDs and contact details are replaced, by rules you can add to. You review and approve each submission, and choose which of its images, if any, may be sent.
- Mark each submission against the rubric. You can ask the AI to suggest a level for each criterion, with its reasons and quotes from the work, and see its suggestions before you mark, or only after (blind). A provisional mark from its suggestions is calculated, and kept apart from yours.
- The AI drafts feedback from your own marks and comments, and from a feedback guide you write and approve. Feedbacker checks each draft against your marking, and flags, for example, praise the mark doesn't support, or a missing next step. The AI can suggest an edit to a flagged piece of feedback.
- Compare the cohort's feedback side by side, approve exactly what each student receives, and copy or export it (text, Markdown, and a CSV of marks).

### Moderation

- Record the moderation request: the sample, and how the cohort's marks were spread.
- Import the sampled students' work, the rubric (CSV, JSON, or an Excel or Word grid) and the brief, and anonymise them as above.
- Import the original marker's marks and comments from Turnitin's marked views, or enter them by hand.
- Ask for the AI's own independent reading of each piece. Mark each piece yourself, with or without seeing the original marks first, then compare yourself, the original marker and the AI, criterion by criterion, and record your verdicts.
- Approve and export the moderation record as JSON, Markdown and Word, with a copy that restores the Turnitin IDs if you ask for it.

### Throughout

- Nothing is sent to the AI (Anthropic's Claude, with your own API key) unless it has been anonymised and you have approved it, and confirmed the request. In the browser app, a small program on your computer, the Feedbacker proxy, holds the key, is the app's only route to the AI, sets a spending limit for each run, and keeps a log of what it sends, without the text. The Python command line follows the same approval rules, but its AI reading calls Anthropic directly, with the same key file, so the proxy doesn't log it.
- Every AI contribution records which AI made it, the instructions it was given, and what it was sent.
- Every screen is checked against the measured WCAG 2.2 AA checks, and every control can be reached from the keyboard.
- A Python command line covers the setup steps of both, and is the reference the browser app is checked against.

See [responsible use and known limits](docs/responsible-use.md) before using it.
