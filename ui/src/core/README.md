# Feedbacker core (TypeScript)

This is the browser core from [ADR 0004](../../../docs/decisions/0004-typescript-browser-core-and-local-proxy.md). It has no UI or DOM dependencies. It was written first in Python and ported, and the Python core has since been retired: this is the only implementation.

## Data contract

- `models.ts` defines the contract as zod schemas. **It is the source of truth.**
- `npm run contract` generates `contract/feedbacker.schema.json` from those schemas.
- **Conformance cases.** `contract/conformance.json` lists cases, each marked valid or invalid, and `contract/conformance.expected.json` holds what each valid case must parse to. `npm run conformance` rewrites the expected outputs, so a change to what the models write shows in review.
- **Offsets count Unicode code points**, not UTF-16 units. Use `codePointLength`, never `.length`, for anything stored as an offset.
- **Timestamps** are timezone-aware ISO 8601 strings, normalised to one form: seconds always present, a fraction of six digits (truncated) or none if zero, and a zero offset written `Z`. Ordering checks use `instant`, a bigint count of microseconds, which is exact at any date.
- **Text that can't be encoded as UTF-8** (a lone surrogate) can't be hashed. `sha256Text` throws, and anonymised text containing it is rejected.
- **`serialiseRecord` validates before it serialises**, so nothing invalid is written.

## Workspace

- **`workspace.ts`**: the manifest, the pseudonym key (with `tokenFor` and `withEntries`), the layout of files, and JSON written in one stable form.
- **`fs.ts`** is the folder as the core sees it: relative paths only, nothing outside the folder. `MemoryFileSystem` serves tests.
- **The browser side lives in `ui/src/platform/`**, outside the core: `BrowserFileSystem` wraps a File System Access API folder handle, and `handleStore.ts` keeps that handle, and only that, in IndexedDB.
- **Creating and opening.** A browser can't see a folder's path or set permissions, so the local proxy creates or registers a workspace **by path**, and the educator then picks that folder. `openWorkspace` opens it only if the proxy confirms its registration **and** the folder proves it is the registered one, by reading back a one-time value the proxy wrote into it. So a copy is refused, even while the original is in place.
- **Permissions.** After a private write, the core asks the proxy to confirm again, which restores the permissions the browser couldn't set: 700 for folders, 600 for files.
- **Exports** go only into `exports/`, as `<name>.feedbacker-export.<ext>`. There is no "save elsewhere".
- **Deletion** is one action, and needs the workspace's name typed to confirm.

## Extraction, archives and inspection

- **`extract.ts`**: docx and PDF text, with heading, paragraph and table-row blocks, offsets in code points, and page numbers for PDFs. Document metadata is never read.
- **`pdf/`** is the character and line layer: pdf.js's operator list, rebuilt as pdfminer and pdfplumber would read it. `pdfDocument.ts` opens files and gives metadata keys (never values) and annotation types.
- **`docx.ts`** reads .docx following python-docx 1.2's rules: paragraph text from runs and hyperlinks, heading levels from style names, merged table cells, inline image counts, and headers and footers per section. The zip and XML are read directly, with **fflate** and **saxes**, rather than through a converter, which would lose table structure.
- **`zip.ts`** reads archives by byte range: listing reads only the end of the file; a member is inflated only when asked for and checked against its CRC-32; names decode as UTF-8 when flagged, otherwise code page 437; zip64 is supported; encrypted members are refused.
- **`archive.ts`**: sampled identifiers matched as whole tokens across zips and single files. Problems are described by name shape only.
- **`structure.ts`**: structure-only inspection, with letters replaced by `a` and digits by `9`.
- **In the browser**, `ui/src/platform/pdfWorker.ts` loads pdf.js's worker from the app's own origin. `npm run check:browser` runs extraction, inspection and sample selection in Chrome under the proxy's Content Security Policy and checks every result matches Node's.

## Request and originals

- **`request.ts`**: the sample's identifiers are checked and trimmed, and every problem is reported together. Each identifier gets a stable submission ID and pseudonym, never reassigned or reused. External identifiers go only into the pseudonym key, written before `request.json`.
- **`originals.ts`**: sampled files are taken from bulk downloads, and nothing else is opened. Each file is stored under its submission ID in `sources/originals/`, with its record in `submissions/`. Real file names go only into the key. Each submission is imported completely or not at all.
- **`cohort.ts`**: a marking workspace imports every submission in the platform's bulk download, reading each student's ID from the file's name (Turnitin's or Canvas's form). `listSubmissions` is the one way to list a workspace's submissions.
- The workspace reads and writes bytes as well as text; after a batch of private writes, `secure()` asks the proxy to tighten permissions once.

## Rubric import

- **`rubric.ts`** imports CSV, JSON, and grids in an xlsx sheet or a docx table. Labels are kept exactly as written, every problem is reported together, and grids are previewed until the educator confirms them.
- **Reading rules.** `csv.ts` reads CSV with `"` quoting and doubled quotes; numbers are plain digits (`parseNumber` in `strings.ts`); JSON is read as JSON.
- **`xlsx.ts`** reads a worksheet's values as openpyxl 3.1 does in read-only, data-only mode. No xlsx library is used: SheetJS's npm package has unfixed advisories, ExcelJS is large, and a rubric grid needs under 300 lines. A date or time cell is a problem, not a value.

## Anonymisation and the approval gate

- **`anonymise.ts`** redacts each imported submission and the brief: students' names from the pseudonym key, other names and organisations, IDs, emails, URLs and phone numbers, and any extra values the educator marks. Tokens are stable across the workspace. Real values live only in the private pseudonym key and `anonymisation/rules.json`. An approval survives a rerun only if the text is unchanged.
- **`boundary.ts`** is the gate every call to the AI must pass. It reloads the approval from the workspace and accepts only exactly the approved text, before any proxy or network call.
- **Matching.** Redaction matches names and values in any case and as whole words only. `strings.ts` gives the pieces: a word is any letter, mark, number or underscore (`\p{L}\p{M}\p{N}_`), a digit is any decimal digit, and `ignoreCase` matches whatever the case, treating the Turkish dotted and dotless i as i. A single part of a name is redacted unless it starts with a lowercase letter, so names in scripts with no case (Chinese, for example) are redacted too. Values are compared folded for case (`fold`, so ß matches SS).
- **Chrome and Node** use different Unicode versions, so `npm run check:browser` checks that they redact the same texts the same way.

## The assessment brief

`brief.ts`: `importBrief`, `loadBrief` and `saveBrief`. The brief is extracted locally, document metadata is never read, and it is stored under a content-addressed name beside any previous one. The record is written last, so a failure leaves the previous brief intact. Anonymisation, approval and the gate treat it like a submission.

## Marking and marked views

- **`markedView.ts`** reads a marked "current view" (e.g. Turnitin Feedback Studio): the Submission ID, word count and grade, the general comment, the inline comments with their pages and positions, and each criterion's weight, score and selected level, found by relative darkness in any colour space. It relies on text cues and relative colour, never on positions or theme colours, and anything it can't read becomes a warning, never a guess.
- **`marking.ts`** imports marked views from bulk zips or single files and maps each onto the **source rubric**. A criterion maps by name, by a unique word-boundary prefix, or by the educator's explicit mapping. A level is set only when the score equals its points exactly. Disagreements are noted, never reconciled. Records stay unconfirmed until the educator confirms them, and corrections keep the previous record in `marking/history/`.

## The AI reading

- **`reading.ts`**: an evidence-cited second reading per criterion, reached **only through the local proxy**. The core doesn't know the provider, the key or the prices; it asks the proxy (`GET /api/health`) and sends each request to `POST /api/runs/:id/read`.
- **Planning** sends nothing. It builds each request from the approved material and gives a worst-case estimate. Immediately before sending, the request is rebuilt, passes the gate, and must equal what the educator confirmed.
- **Refusals and failures.** If the AI declines, the same request goes once to the fallback, and both calls are recorded. A rejected key, no key or no run stops the run; a server error or a request the proxy refuses fails that submission only.
- **Results.** Quotes are verified verbatim, with offsets in code points; levels and criteria the rubric doesn't have are flagged, not trusted. Every call leaves a call record and its raw response, and each run leaves a log, all private.
- **`prompts.ts`** is generated from the Markdown files in `ui/prompts/` by `npm run prompts`; edit those, not it.
- **Checks.** `test/reading.test.ts` runs end to end against the real proxy code and a scripted fake API, so no test contacts the real API. `node scripts/manual-reading.ts "<proxy address>" [--confirm]` is the manual check against the real proxy and model, with synthetic material; nothing is sent without `--confirm`, and the run is capped at $1.

## Known limits

- Timestamps taken from the clock have millisecond precision, because a JavaScript `Date` has no finer.
- Whole-number fields accept values up to 2^53 − 1; offsets, counts and page numbers never approach it.
- Only upright, left-to-right text is read in marked views; rotated pages aren't handled.
- In an Incognito-style browser context, recalling the folder handle from IndexedDB can fail. Use a normal profile.
