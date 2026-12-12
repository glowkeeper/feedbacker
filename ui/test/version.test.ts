/** One version for the app and the proxy, and the changelog's latest entry is for it. */

import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { VERSION } from "../src/core/index.ts";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const npm = (folder: string) => {
  const lock = JSON.parse(read(`${folder}/package-lock.json`));
  return [JSON.parse(read(`${folder}/package.json`)).version, lock.version, lock.packages[""].version];
};
test("the app and the proxy have the same version, in their packages and their lock files", () => {
  expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  const versions = [...npm("ui"), ...npm("proxy")];
  expect(versions).toHaveLength(6);
  expect(new Set(versions)).toEqual(new Set([VERSION]));
});

test("the changelog's latest released entry is for this version", () => {
  expect(/^## (?!Unreleased)(\S+)/m.exec(read("CHANGELOG.md"))?.[1]).toBe(VERSION);
});
