# Feedbacker

Feedbacker helps educators in higher education use AI to help them mark and moderate coursework against a rubric and brief.

- **Marking and feedback:** mark a whole cohort against the rubric, with the AI's proposed levels if you want them, and write feedback that matches your marks: the AI drafts it from your own marks and comments, Feedbacker checks it against them, and you approve exactly what each student receives.
- **Moderation:** re-mark a sample of already-marked work, compare your judgement with the original marker's and with an AI second reading, and record your verdicts in a moderation record.

**What it never does:** set a mark, release anything you haven't approved, or hold assessment material on a hosted service. It runs on your computer, and sends the AI only what you have approved, when you confirm it: Feedbacker's instructions, the rubric, and the submission's anonymised text and the figures you have reviewed; and, when the AI drafts or suggests an edit to feedback, your own anonymised marks, comments, feedback guide or feedback for that one student. Never the names, IDs or original files. See [how data is handled](docs/data-handling.md#what-may-leave-the-machine).

**Who it is for:** lecturers, tutors and module leaders who mark and moderate; and the learning technologists and data protection officers who decide whether they may.

![The marking screen: an anonymised submission on the left, and on the right the rubric's levels for one criterion, with a mark chosen and a comment.](site/screenshots/04-marking.png)

**See it in use:** [marking and moderation, step by step](https://feedbacker.education/walkthrough), with the made-up coursework that comes with Feedbacker.

## Where it stands

Both workflows are built and have been used for real, on the maintainer's own marking and moderation: see the evaluations of [moderation](docs/moderation-evaluation.md) and of [marking and feedback](docs/marking-evaluation.md).

[The changelog](CHANGELOG.md) says what each version changes; the app shows which version you have.

Not yet: an installer (setting it up takes some technical steps, below); team marking and calibration across markers; AI providers other than Anthropic's; marking platforms other than Turnitin and Canvas.

**Known limits:** Chrome or Edge only; one AI provider (Anthropic's Claude, with your own API key); bulk downloads from Turnitin and Canvas; typed `.docx` and `.pdf` work (no OCR); one educator per workspace; marks read against the UK higher-education scale. See [responsible use and known limits](docs/responsible-use.md).

## Before you use it

- [Responsible use and known limits](docs/responsible-use.md): who is responsible for what, and what Feedbacker is not for.
- [For institutions](docs/institutions.md): data protection, the AI provider and governance, in plain language.
- [Accessibility statement](docs/accessibility.md): how Feedbacker is checked against WCAG 2.2 AA, and its known limits.
- [Security policy](SECURITY.md): how to report a vulnerability privately.
- [How data is handled](docs/data-handling.md), in full.

## Getting started

You need Chrome or Edge, [Node.js](https://nodejs.org/) 24, an [Anthropic API key](https://console.anthropic.com/), and a terminal.

```sh
# Get the code, and put your API key in a private file (one line: ANTHROPIC_API_KEY=…)
git clone https://github.com/glowkeeper/feedbacker.git
mkdir -p ~/Feedbacker && touch ~/Feedbacker/.env && chmod 600 ~/Feedbacker/.env
nano ~/Feedbacker/.env        # not echo, so the key stays out of your shell history

# Build the app, then start the local Feedbacker proxy, which serves it
cd feedbacker/ui && npm install && npm run build
cd ../proxy && npm install && npm start
```

The proxy prints "API key: configured" and an address with a session token: open that exact address in Chrome or Edge. The first time, Feedbacker asks you to choose the folder it keeps your work in (`~/Feedbacker/workspaces`, which the proxy creates); after that, **Your work** lists everything you have started. Then follow the runbook: [marking a cohort](docs/runbook.md#18-marking-a-cohort), or [a moderation](docs/runbook.md), step by step. Try it first with the synthetic files in [`fixtures/synthetic/`](fixtures/synthetic/).

On macOS and Linux, the proxy refuses to use a key file that others can read (you set its permissions, with `chmod 600` above), and it keeps your workspaces readable only by you. Neither applies on Windows: there, keep the key file and your workspaces somewhere only you can read.

## How it works

Feedbacker is a TypeScript app that runs in your browser, served by a small local program, the Feedbacker proxy, which holds the API key and is the only way anything leaves your computer ([ADR 0004](docs/decisions/0004-typescript-browser-core-and-local-proxy.md)). Your work lives in a workspace: a folder on your computer. It is a personal tool first, with an institutional route kept open, and never a hosted service holding assessment data.

- [Project definition](docs/PROJECT.md): what Feedbacker is, and must never do.
- [Product direction](PRODUCT.md): what is built, and what may come next.
- [Architecture principles](docs/ARCHITECTURE.md) and [decision records](docs/decisions/).
- [`proxy/README.md`](proxy/README.md): the proxy's options, API and security.

The website, [feedbacker.education](https://feedbacker.education/), is in `site/` and is deployed to GitHub Pages. The previous feedback-generation application is preserved on the `legacy/v1-feedback-generator` branch.

## Development

Requires Node.js 24.

```sh
# The app and its core: tests, typecheck, and the app in Chrome under the proxy's CSP
cd ui
npm install
npm test && npm run typecheck
(cd tools/svelte-check && npm install) && npm run check:svelte   # the app's Svelte components (svelte-check needs TypeScript 6, kept apart)
npm run check:browser
# check:browser also fails if any button press shows no response, and holds the fastest paths to a press budget (a student marked, written up and approved; a cohort by exception), counted in the page; raise one only on purpose, with the reason, in the change that needs the press
npm run check:site          # the website (site/), against the same WCAG 2.2 AA checks as the app
WALKTHROUGH=../site/screenshots npm run check:browser   # remake the website's walkthrough pictures (it fails if a student's name would show)
node scripts/site-preview-image.ts   # remake the website's link-preview image (site/preview.png)

# The website's documentation pages (site/) are generated from the documents they
# show (docs/, this README's Getting started, SECURITY.md, LICENSE), and every page
# names the stylesheet and script with a version taken from their contents (so a
# browser that kept an old copy asks for the new one). After changing a document,
# the stylesheet or the script, write the pages again and commit them; a test
# fails when one is out of date.
npm run site:docs

# Data contract (ADR 0004): the zod models in ui/src/core/models.ts own it.
# After changing them, or contract/conformance.json, regenerate the schema and
# the expected outputs. Commit what changes.
npm run contract && npm run conformance
npm run contract:check && npm run conformance:check

# The prompts (ui/prompts/*.md) are the text the AI is sent; src/core/prompts.ts is
# generated from them. After editing one, regenerate it.
npm run prompts

# The local proxy: tests, typecheck (see proxy/README.md to run it)
cd ../proxy
npm install
npm test && npm run typecheck
```

Every pull request, and every push to `main`, runs these automatically (`.github/workflows/checks.yml`): the proxy, and the app with its contract. The browser checks (`check:browser` and `check:site`) run in Chrome on your computer: run them before opening a pull request that changes the app or the website, normally, with Chrome slowed (`SLOW=4 npm run check:browser`), and with a wide font (`WIDE=1 npm run check:browser`, which finds layout problems that only show with wider fonts, such as Linux's; it uses Verdana or DejaVu Sans, whichever is installed, and says so if neither is), and say so in the pull request. Nothing in CI contacts the AI. Tests use only the synthetic fixtures in `fixtures/synthetic/`. Never add real assessment material to the repository (see [data handling](docs/data-handling.md)).

### Checks against the real AI

`ui/scripts/manual-reading.ts` checks the AI reading against the real proxy and AI, end to end, with synthetic material only (the app's own checks use a stand-in proxy). It prints the worst-case estimate, and sends nothing without `--confirm`; the run is capped at $1. It works in a throwaway workspace, which it deletes, and the proxy forgets, when it finishes (`--keep` keeps it). With `--marking`, it asks for a marking workspace's proposals and prints the provisional marks; with `--feedback`, it marks two synthetic submissions high and low and drafts their feedback, to compare; with `--suggest`, it records two pieces of feedback that the checks flag and asks the AI to suggest an edit to each; with `--figures`, it sends a synthetic report's approved charts with the proposals:

```sh
cd ui
node scripts/manual-reading.ts "http://127.0.0.1:8765/#token=…"             # the estimate
node scripts/manual-reading.ts "http://127.0.0.1:8765/#token=…" --confirm   # the reading
```

## Contributing

Contributions are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to propose a change, set up and run the checks, and open a pull request; [AGENTS.md](AGENTS.md) is the guide every change follows. Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md). Never share real students' work or marks: use the synthetic material in `fixtures/synthetic/`.

## Maintainer

[Steve Huckle](https://huckle.studio/)

## Licence

[Apache License 2.0](LICENSE): see also [NOTICE](NOTICE). Versions up to and including 0.1.0 were released under CC0 1.0 Universal.
