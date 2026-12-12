/**
 * The contract is generated, keeps judgement types distinct, and the conformance cases hold.
 */

import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { CONTRACT_TYPES, ContractError, serialiseRecord } from "../src/core/index.ts";
import { render } from "../scripts/contract.ts";
import { render as renderExpected, buildCase, loadCases, TYPES } from "../scripts/conformance.ts";
import { ROOT } from "./helpers.ts";

const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8");

test("the schema is up to date", () => {
  expect(render(), "run `npm run contract`").toBe(read("contract/feedbacker.schema.json"));
});

test("contract types have distinct kinds", () => {
  const kinds = Object.values(CONTRACT_TYPES).map((schema) => schema.shape.kind.parse(undefined));
  expect(new Set(kinds).size).toBe(kinds.length);
  for (const kind of ["ai_suggestion", "moderator_judgement", "original_assessment", "quiz", "quiz_attempt"]) expect(kinds).toContain(kind);
});

// --- Conformance cases -------------------------------------------------------

const cases = loadCases();
const expected = JSON.parse(read("contract/conformance.expected.json")) as Record<string, unknown>;

test("the expected outputs are up to date", () => {
  expect(renderExpected(), "run `npm run conformance`").toBe(read("contract/conformance.expected.json"));
});

describe("conformance cases", () => {
  test.each(cases.map((c) => [c.name, c] as const))("%s", (_, c) => {
    const result = TYPES[c.type].safeParse(buildCase(c));
    const detail = result.success ? "" : result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    expect(result.success, detail).toBe(c.valid);
    // What the models write is what the repository holds as expected.
    if (result.success) expect(result.data).toEqual(expected[c.name]);
  });

  test("every valid case has an expected output", () => {
    expect(Object.keys(expected).sort()).toEqual(cases.filter((c) => c.valid).map((c) => c.name).sort());
  });
});

// --- Serialising records --------------------------------------------------------

describe("serialising records", () => {
  const byName = (name: string) => cases.find((c) => c.name === name)!;

  test("writes what the repository expects, formatted as the workspace stores it", () => {
    const c = byName("example moderation record");
    const written = serialiseRecord(TYPES[c.type], buildCase(c));
    expect(written.endsWith("}\n")).toBe(true);
    expect(written.split("\n")[1]).toMatch(/^ {2}"kind": "moderation_record",$/);
    expect(JSON.parse(written)).toEqual(expected[c.name]);
  });

  test("normalises timestamps on the way out", () => {
    const c = byName("timestamps are written in one form");
    const written = JSON.parse(serialiseRecord(TYPES[c.type], buildCase(c)));
    expect(written.revealed_at).toBe("2026-01-15T09:20:00Z");
    expect(written.revised.recorded_at).toBe("2026-01-15T09:25:00.123456Z");
  });

  test("refuses to write an invalid record", () => {
    const c = byName("judgement from a model");
    expect(() => serialiseRecord(TYPES[c.type], buildCase(c), "judgement")).toThrow(ContractError);
    expect(() => serialiseRecord(TYPES[c.type], buildCase(c), "judgement")).toThrow(
      "invalid judgement:\n- a judgement's provenance actor must be the moderator or the educator",
    );
  });
});
