/**
 * Rules-based anonymisation, moderator review, approval, and the AI gate: the gate itself is tested here, including that a
 * refusal reaches no proxy or network.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, test } from "vitest";
import {
  anonymiseWorkspace,
  apply,
  approve,
  approvedText,
  bytesSource,
  detect,
  importOriginals,
  loadSubmission,
  namesFromFileName,
  PseudonymKey,
  recordRequest,
  requireApproved,
  reviewLines,
  RULES,
  UnapprovedText,
  updateRules,
  AnonymisationRules,
  type Detector,
  type Workspace,
} from "../src/core/index.ts";
import { fold } from "../src/core/strings.ts";
import { makeZip, PACK, packFile } from "./builders.ts";
import { newWorkspace } from "./proxyHarness.ts";

const SEEDED = JSON.parse(readFileSync(new URL("seeded-identifiers.json", PACK), "utf8"));
// Turnitin-style bulk names (fictional), so students' names come from file names.
const FILES: Record<string, [string, string, string]> = {
  "sub-a": ["100200301", "QUILL AVERY .", "docx"],
  "sub-b": ["100200302", "PIKE JORDAN", "pdf"],
  "sub-c": ["100200303", "MARSH RILEY", "docx"],
  "sub-d": ["100200304", "ROWAN CASEY", "pdf"],
};
const bulk = (name: string) =>
  bytesSource(
    name,
    makeZip(Object.fromEntries(Object.entries(FILES).map(([sid, [ext, who, fmt]]) => [`${ext} - ${who} - report.${fmt}`, packFile(`submissions/${sid}.${fmt}`)]))),
  );

let ws: Workspace;
let path: string;
let calls: string[];
beforeEach(async () => {
  ({ ws, path, calls } = await newWorkspace());
  await recordRequest(ws, Object.values(FILES).map(([ext]) => ({ external_id: ext })));
  await importOriginals(ws, bulk("originals_1.zip"));
});

const anonymised = async (id: string) => (await loadSubmission(ws, id)).anonymised!.text;

// --- Engine --------------------------------------------------------------------------------

test("names come from Turnitin-style file names", () => {
  expect(namesFromFileName("100200301 - QUILL AVERY . - x.docx", "100200301")).toEqual(["QUILL AVERY"]);
  expect(namesFromFileName("Quill_Avery_100200301.docx", "100200301")).toEqual([]);
  expect(namesFromFileName("100200301 - SOLO - x.docx", "100200301")).toEqual(["SOLO"]);
});

const keyWith = (name: string) =>
  PseudonymKey.parse({ entries: [{ submission_id: "sub-001", pseudonym: "[STUDENT_A]", external_id: "100200301", names: [name] }] });
const run = (text: string, key: PseudonymKey, rules: Partial<AnonymisationRules> = {}, extra: Detector[] = []) =>
  apply(text, detect(text, key, AnonymisationRules.parse(rules), extra), key)[0];

test("names match in either order, and single parts only when capitalised", () => {
  const text = "Avery Quill wrote this. Quill, Avery agreed. QUILL signed. A quill pen. Avery smiled.";
  expect(run(text, keyWith("QUILL AVERY"))).toBe(
    "[STUDENT_A] wrote this. [STUDENT_A] agreed. [STUDENT_A] signed. A quill pen. [STUDENT_A] smiled.",
  );
});

test("technical notation is not an email address, and real addresses (subdomains, plus signs, digits) still are", () => {
  const key = keyWith("Avery Quill");
  expect(run("The model reached mAP@0.5 of 0.71, AP@50 of 0.8 and recall@10, but not x@y.c9.", key)).toBe("The model reached mAP@0.5 of 0.71, AP@50 of 0.8 and recall@10, but not x@y.c9.");
  // No part of a longer run is taken as an address: the domain must end where the top-level domain does.
  const longer = "x@y.co9 x@y.co.5 x@y.co_1 x@y.co-a x@y.co.uk9 x@y.com.5.6";
  expect(run(longer, key)).toBe(longer);
  const real = ["avery.quill@example.com", "a+b@mail.example.co.uk", "j2.pike@sub-domain.example.org", "Zoë@exämple.ac.uk", "u@x1.io"];
  expect(run(real.join(" and "), key)).toBe("[EMAIL_1] and [EMAIL_2] and [EMAIL_3] and [EMAIL_4] and [EMAIL_5]");
  expect(run("Write to avery.quill@example.com. Or mAP@0.5.", key)).toBe("Write to [EMAIL_1]. Or mAP@0.5.");
});

test("every rule kind, with stable tokens", () => {
  const key = keyWith("Avery Quill");
  const rules = { names: ["Sam"], organisations: ["Northwind Widgets Ltd"], redact: { aquill99: "USERNAME" } };
  const text =
    "S0000101 avery.quill@example.com https://example.org/x. 07700 900123 " +
    "+44 7700 900124 100200301 Sam Northwind Widgets Ltd aquill99 avery.quill@example.com";
  expect(run(text, key, rules)).toBe("[ID_1] [EMAIL_1] [URL_1]. [PHONE_1] [PHONE_2] [ID_2] [PERSON_1] [ORG_1] [USERNAME_1] [EMAIL_1]");
  expect(Object.fromEntries(key.tokens.map((t) => [t.token, t.value]))["[ORG_1]"]).toBe("Northwind Widgets Ltd");
});

test("ignore keeps false positives", () => {
  expect(run("Build 20260115 by Quill", keyWith("Avery Quill"), { ignore: ["20260115"] })).toBe("Build 20260115 by [STUDENT_A]");
});

test("overlaps prefer the longest earliest span", () => {
  const key = keyWith("Avery Quill");
  expect(run("Avery Quill Studios", key, { organisations: ["Quill Studios"] })).toBe("[STUDENT_A] Studios");
  expect(run("Quill Studios", key, { organisations: ["Quill Studios"] })).toBe("[ORG_1]");
});

test("extra detectors plug in", () => {
  const fakeNer: Detector = (text) => {
    const i = text.indexOf("Taylor");
    return i >= 0 ? [{ start: i, end: i + 6, kind: "PERSON", value: "Taylor" }] : [];
  };
  expect(run("Thanks to Taylor.", keyWith("Avery Quill"), {}, [fakeNer])).toBe("Thanks to [PERSON_1].");
});

// --- Workspace: every planted identifier is removed ----------------------------------------

test("every seeded identifier is redacted", async () => {
  await updateRules(ws, { names: ["Sam"], organisations: ["Northwind Widgets Ltd", "Fabrikam Games"] });
  await anonymiseWorkspace(ws);
  let n = 0;
  for (const sid of Object.keys(FILES)) {
    const text = await anonymised(`sub-${String(++n).padStart(3, "0")}`);
    const seeded = SEEDED[sid];
    for (const value of [...seeded.names, ...seeded.student_ids, ...seeded.emails, ...seeded.urls, ...seeded.organisations]) {
      expect(text, `${sid}: ${value}`).not.toContain(value);
    }
    for (const part of seeded.names[0].split(" ")) expect(text, `${sid}: ${part}`).not.toContain(part);
  }
  expect(await anonymised("sub-001")).toContain("[STUDENT_A]");
});

test("names come only from the key, and the rules stay private", async () => {
  await anonymiseWorkspace(ws);
  expect((await ws.readKey()).entries[0].names).toEqual(["QUILL AVERY"]);
  await updateRules(ws, { names: ["Sam"] });
  expect(statSync(join(path, RULES)).mode & 0o777).toBe(0o600);
});

test("nothing happens without imports", async () => {
  const { ws: empty } = await newWorkspace("empty");
  await recordRequest(empty, [{ external_id: "100200301" }]);
  await expect(anonymiseWorkspace(empty)).rejects.toThrow("nothing to anonymise");
});

// --- Approval and the gate ---------------------------------------------------------------

test("approval records who, when, and the hash", async () => {
  await anonymiseWorkspace(ws);
  const approval = await approve(ws, "sub-001");
  const sub = await loadSubmission(ws, "sub-001");
  expect(approval.approved_by.kind).toBe("moderator");
  expect(approval.approved_text_sha256).toBe(sub.anonymised!.text_sha256);
  expect(await approvedText(ws, "sub-001")).toEqual([sub.anonymised!.text, approval]);
});

test("an unchanged rerun keeps the approval, but changes clear it", async () => {
  await anonymiseWorkspace(ws);
  await approve(ws, "sub-001");
  expect((await anonymiseWorkspace(ws)).approvalKept["sub-001"]).toBe(true);
  await updateRules(ws, { redact: { MoSCoW: "REDACTED" } });
  expect((await anonymiseWorkspace(ws)).approvalKept["sub-001"]).toBe(false);
  await expect(approvedText(ws, "sub-001")).rejects.toThrow("not been approved");
});

test("the gate refuses unanonymised, unapproved and modified text", async () => {
  await expect(approvedText(ws, "sub-001")).rejects.toThrow("not been anonymised");
  await anonymiseWorkspace(ws);
  await expect(approvedText(ws, "sub-002")).rejects.toThrow("not been approved");
  await approve(ws, "sub-002");
  const [text, approval] = await approvedText(ws, "sub-002");
  expect(await requireApproved(ws, "sub-002", text)).toEqual(approval); // the exact text passes
  await expect(requireApproved(ws, "sub-002", text + " ")).rejects.toThrow("nothing was sent");
  await expect(requireApproved(ws, "sub-002", text.replace("[STUDENT_B]", "Jordan Pike"))).rejects.toThrow(UnapprovedText);
});

test("the gate is bound to the submission", async () => {
  // An approval cannot be borrowed from another submission.
  await anonymiseWorkspace(ws);
  await approve(ws, "sub-001");
  const [text1] = await approvedText(ws, "sub-001");
  await expect(requireApproved(ws, "sub-002", text1)).rejects.toThrow("not been approved"); // sub-002 is unapproved
  await approve(ws, "sub-002");
  await expect(requireApproved(ws, "sub-002", text1)).rejects.toThrow("does not match"); // sub-001's text is not sub-002's
});

// --- Token persistence and short names ------------------------------------------------------

test("tokens survive request replacement and reimport", async () => {
  await updateRules(ws, { organisations: ["Northwind Widgets Ltd"] });
  await anonymiseWorkspace(ws);
  const before = (await ws.readKey()).tokens;
  expect(before.length).toBeGreaterThan(0);
  await recordRequest(ws, Object.values(FILES).map(([ext]) => ({ external_id: ext })), { replace: true });
  expect((await ws.readKey()).tokens).toEqual(before);
  await importOriginals(ws, bulk("again.zip"), { replace: true });
  expect((await ws.readKey()).tokens).toEqual(before);
  await anonymiseWorkspace(ws);
  expect((await ws.readKey()).tokens).toEqual(before); // nothing renumbered
});

test("short names and single names are redacted", () => {
  const text = "Jo presented. Li agreed. Jo Li and Li Jo. A jo-jo? No: 'li' stays lowercase.";
  expect(run(text, keyWith("LI JO"))).toBe(
    "[STUDENT_A] presented. [STUDENT_A] agreed. [STUDENT_A] and [STUDENT_A]. A jo-jo? No: 'li' stays lowercase.",
  );
  expect(run("Thanks, Ed.", keyWith("LI JO"), { names: ["Ed"] })).toBe("Thanks, [PERSON_1].");
  expect(run("Mononym Bo said.", keyWith("BO"))).toBe("Mononym [STUDENT_A] said.");
});

// --- What the review shows ----------------------

test("review without values shows no real values; with them, a warning first", async () => {
  await updateRules(ws, { names: ["Sam"], organisations: ["Northwind Widgets Ltd"], redact: { aquill99: "USERNAME" }, ignore: ["20260115"] });
  const result = await anonymiseWorkspace(ws);
  expect(result.counts["sub-001"]).toBeTruthy();
  const shown = (await reviewLines(ws, "sub-001", false)).join("\n");
  expect(shown).toContain("NOT APPROVED");
  expect(shown).not.toContain("REAL VALUES");
  expect(shown).not.toContain("Quill");
  expect(shown).toContain("[STUDENT_A]");
  expect((await reviewLines(ws, "sub-001", true)).join("\n")).toContain("Do not share");
  for (const id of ["sub-001", "sub-002"]) await approve(ws, id);
  expect((await reviewLines(ws, "sub-001", false))[0]).toContain("APPROVED");
});

test("a redaction kind must be 2–12 capital letters", async () => {
  await expect(updateRules(ws, { redact: { x: "lowercase" } })).rejects.toThrow("must be 2–12 capital letters");
});

test("a redaction kind ending in a newline is refused, when added or when read", async () => {
  await expect(updateRules(ws, { redact: { x: "AB\n" } })).rejects.toThrow("must be 2–12 capital letters");
  await ws.writeJson(RULES, { redact: { x: "AB\n" } }, { private: true });
  await expect(anonymiseWorkspace(ws)).rejects.toThrow("redaction kind 'AB\n' must be 2–12 capital letters");
});

// --- More cases -------------------------------------------------------------------

test("a refusal at the gate reaches no proxy or network", async () => {
  await anonymiseWorkspace(ws);
  const before = calls.length;
  await expect(approvedText(ws, "sub-001")).rejects.toThrow(UnapprovedText);
  await expect(requireApproved(ws, "sub-001", "anything")).rejects.toThrow(UnapprovedText);
  expect(calls.length).toBe(before);
});

test("case-insensitive matching: İ matches i, ı matches I, and ſ matches s", () => {
  // "ıSLA" starts lowercase, so the single part isn't kept.
  expect(run("İsla and ıSLA met Sam.", keyWith("Isla Moss"), { names: ["ſam"] })).toBe("[STUDENT_A] and ıSLA met [PERSON_1].");
  expect(run("ISLA and Isla Moss and İSLA MOSS", keyWith("ısla moss"))).toBe("[STUDENT_A] and [STUDENT_A] and [STUDENT_A]");
});

test("accented and non-Latin names are redacted, in any case, and only as whole words", () => {
  expect(run("José Álvarez wrote this. ÁLVAREZ, JOSÉ agreed.", keyWith("José Álvarez"))).toBe("[STUDENT_A] wrote this. [STUDENT_A] agreed.");
  expect(run("Иван Петров и ПЕТРОВ, ИВАН.", keyWith("Иван Петров"))).toBe("[STUDENT_A] и [STUDENT_A].");
  expect(run("Σοφία Παππά, ΠΑΠΠΆ Σοφία", keyWith("Σοφία Παππά"))).toBe("[STUDENT_A], [STUDENT_A]");
  expect(run("李明 wrote this.", keyWith("李明"))).toBe("[STUDENT_A] wrote this.");
  // a name inside a longer word is not a name
  expect(run("Zoëlle and Zoë met. Mozoë too.", keyWith("Zoë Hart"), { names: [] })).toBe("Zoëlle and [STUDENT_A] met. Mozoë too.");
});

test("identifiers are redacted whatever digits they are written in", () => {
  const key = keyWith("Avery Quill");
  expect(run("Student 100200301 and ١٠٠٢٠٠٣٠١ here.", key)).toBe("Student [ID_1] and [ID_2] here.");
});

test("offsets count code points, so text after emoji is redacted in the right place", async () => {
  const key = keyWith("Avery Quill");
  const text = "🙂🙂 Avery Quill 🙂 a@b.co";
  const spans = detect(text, key, AnonymisationRules.parse({}));
  expect(spans.map((s) => [s.start, s.end, s.value])).toEqual([[3, 14, "Avery Quill"], [17, 23, "a@b.co"]]);
  expect(apply(text, spans, key)[0]).toBe("🙂🙂 [STUDENT_A] 🙂 [EMAIL_1]");
});

test("tokens compare values folded for case (ß matches SS)", () => {
  const key = keyWith("Avery Quill");
  expect(run("Straße GmbH and STRASSE GMBH", key, { organisations: ["Straße GmbH", "STRASSE GMBH"] })).toBe("[ORG_1] and [ORG_1]");
});

test("ß and ss match each other, in any case, and Greek final sigma folds with sigma", () => {
  expect(run("STRASSE GMBH and Straße GmbH", keyWith("Avery Quill"), { organisations: ["Straße GmbH"] })).toBe("[ORG_1] and [ORG_1]");
  expect(run("STRASSE GMBH and Straße GmbH", keyWith("Avery Quill"), { organisations: ["STRASSE GMBH"] })).toBe("[ORG_1] and [ORG_1]");
  expect(fold("ΟΣ")).toBe(fold("οσ"));
  expect(fold("Όδυσσεύς")).toBe(fold("ΌΔΥΣΣΕΎΣ"));
});

test("an empty value to redact is refused clearly", async () => {
  await ws.writeJson(RULES, { redact: { "": "REDACTED" } }, { private: true });
  await expect(anonymiseWorkspace(ws)).rejects.toThrow("a value to redact is empty");
});

test("if a record can't be written, what was written is still made private", async () => {
  await anonymiseWorkspace(ws);
  const writeText = ws.fs.writeText.bind(ws.fs);
  ws.fs.writeText = async (p: string, t: string) => {
    if (p === "submissions/sub-003.json") throw new Error("disk full");
    return writeText(p, t);
  };
  await updateRules(ws, { names: ["Sam"] });
  await expect(anonymiseWorkspace(ws)).rejects.toThrow("disk full");
  expect(statSync(join(path, "submissions", "sub-001.json")).mode & 0o777).toBe(0o600);
});
