# Architecture decision records

Each record captures one significant decision, its context, the options
considered, and its consequences. Every record applies the decision test in
[`docs/ARCHITECTURE.md`](../ARCHITECTURE.md).

Records are numbered and never renumbered. A superseded record stays in place
and is marked with the record that replaces it.

| Record | Title | Status |
| --- | --- | --- |
| [0001](0001-local-first-file-workspace.md) | Local-first, file-based moderation workspace | Accepted; amended by 0004 and 0012 |
| [0002](0002-python-core-typescript-ui.md) | Python core with a TypeScript UI and one data contract | Superseded by 0004 |
| [0003](0003-provider-boundary-and-spend-control.md) | Provider boundary, prompt versioning, and spend control | Accepted; key and spend in the proxy under 0004; the proxy's ceiling is opt-in |
| [0004](0004-typescript-browser-core-and-local-proxy.md) | TypeScript browser core, folder workspace, and a local thin proxy | Accepted; amended by 0008, 0014 and the retirement of the Python core |
| [0005](0005-model-cost-reduction.md) | Reducing model cost: prompt caching, batching, and exact-match reuse | Accepted |
| [0006](0006-what-the-ai-may-be-sent-when-drafting-feedback.md) | What the AI may be sent when drafting feedback | Accepted; amended 2026-10-05 (suggesting an edit) and by 0011 |
| [0007](0007-sending-figures-to-the-ai.md) | Sending a submission's figures to the AI | Accepted |
| [0008](0008-workspaces-by-name-in-one-folder.md) | Workspaces made by name, in one folder, and a home screen that shows them | Accepted; amended by 0010 and 0013 |
| [0009](0009-sending-a-rubrics-image-to-the-ai.md) | Sending the image of a rubric to the AI, to propose a transcription | Accepted |
| [0010](0010-modules-group-assessments.md) | Modules group assessments, and hold once what they share | Accepted |
| [0011](0011-suggesting-a-comment-for-a-verdict.md) | Suggesting a comment for the moderator's verdict | Accepted |
| [0012](0012-approving-by-exception.md) | Approving many anonymised texts by exception, in one recorded action | Accepted |
| [0013](0013-moving-a-workspace-into-the-workspaces-folder.md) | A workspace kept elsewhere can be moved into the workspaces folder | Accepted |
| [0014](0014-installable-desktop-app.md) | An installable desktop app, in an Electron window | Proposed |
| [0015](0015-recording-ai-drafts-in-a-set.md) | Recording the AI's unflagged drafts for a cohort in one action, by exception | Accepted |
| [0016](0016-taking-ai-proposals-as-marks-in-a-set.md) | Taking the AI's proposed levels for many submissions in one action, by exception | Accepted |
| [0017](0017-marking-and-moderating-online-quizzes.md) | Marking and moderating online quizzes, by question | Proposed; amends 0007 |
