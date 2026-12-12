/**
 * The conformance cases (`contract/conformance.json`) and what each valid case
 * must produce (`contract/conformance.expected.json`), held in the repository
 * so a change to what the models write shows up in review.
 *
 *   node scripts/conformance.ts          write the expected outputs
 *   node scripts/conformance.ts --check  fail if they are out of date
 */

import { readFileSync, writeFileSync } from "node:fs";
import {
  ApprovedFeedbackSet,
  CONTRACT_TYPES,
  GradeScale,
  PseudonymKey,
  RecordSubmission,
  ReviewedSet,
  TakenInSet,
  WorkspaceManifest,
} from "../src/core/index.ts";

const ROOT = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8");
const clone = <T>(value: T): T => structuredClone(value);

export type Step = string | number;
type Op =
  | { op: "set"; path: Step[]; value: unknown }
  | { op: "remove"; path: Step[] }
  | { op: "duplicate"; path: Step[]; index: number };

/** Contract records, plus the workspace's own files. */
export const TYPES = { ...CONTRACT_TYPES, ApprovedFeedbackSet, GradeScale, ReviewedSet, TakenInSet, RecordSubmission, WorkspaceManifest, PseudonymKey };

export interface Case {
  name: string;
  type: keyof typeof TYPES;
  valid: boolean;
  fixture?: string;
  data?: unknown;
  select?: Step[];
  patch?: Op[];
}

/** Negative indexes count from the end. */
const at = (container: any, step: Step) =>
  Array.isArray(container) && typeof step === "number" && step < 0 ? container.length + step : step;

/** The case's input: a fixture or inline data, narrowed by `select`, then patched in order. */
export function buildCase(c: Case): unknown {
  let data: any = clone(c.fixture ? JSON.parse(read(c.fixture)) : c.data);
  for (const step of c.select ?? []) data = data[at(data, step)];
  for (const op of c.patch ?? []) {
    let container = data;
    for (const step of op.path.slice(0, -1)) container = container[at(container, step)];
    const key = at(container, op.path[op.path.length - 1]);
    if (op.op === "set") container[key] = clone(op.value);
    else if (op.op === "remove") Array.isArray(container) ? container.splice(key as number, 1) : delete container[key];
    else container[key].push(clone(container[key][at(container[key], op.index)]));
  }
  return data;
}

export const loadCases = (): Case[] => (JSON.parse(read("contract/conformance.json")) as { cases: Case[] }).cases;

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}

/** What each valid case parses to, in one stable text. A case the models do not accept as the file says is an error. */
export function render(): string {
  const expected: Record<string, unknown> = {};
  for (const c of loadCases()) {
    const result = TYPES[c.type].safeParse(buildCase(c));
    if (result.success !== c.valid) throw new Error(`${c.name}: the models ${result.success ? "accept" : "reject"} it, but the case says valid=${c.valid}`);
    if (result.success) expected[c.name] = result.data;
  }
  return JSON.stringify(sortKeys(expected), null, 2) + "\n";
}

if (import.meta.main) {
  const OUT = new URL("contract/conformance.expected.json", ROOT);
  const text = render();
  if (process.argv.includes("--check")) {
    const same = readFileSync(OUT, "utf8") === text;
    console.log(same ? "conformance outputs are up to date" : "conformance outputs are out of date: run `npm run conformance`");
    process.exit(same ? 0 : 1);
  }
  writeFileSync(OUT, text);
  console.log(`wrote ${OUT.pathname}`);
}
