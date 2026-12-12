/**
 * Small helpers for text and numbers, shared across the core: regular-expression
 * pieces, case folding, reading and showing numbers, and rounding.
 *
 * Regular-expression pieces are class bodies for the `u` flag, to go inside `[...]`.
 */

/** Whitespace. */
export const S = "\\s";
/** A decimal digit in any script: IDs and phone numbers are redacted whatever digits they are written in. */
export const D = "\\p{Nd}";
/** A letter, mark, number or underscore: a character that can be part of a word or a name. */
export const W = "\\p{L}\\p{M}\\p{N}_";

/** Whether a code point is a letter. */
export const isLetter = (c: number): boolean => /^\p{L}$/u.test(String.fromCodePoint(c));
/** Whether a code point is a lowercase letter. A letter in a script with no case (such as Chinese) is not. */
export const isLower = (c: number): boolean => /^\p{Ll}$/u.test(String.fromCodePoint(c));

/** Whether a string is not empty and is all whitespace. */
export const isSpace = (s: string): boolean => /^\s+$/u.test(s);

/** The words of a string: its runs of non-whitespace. */
export const splitWords = (s: string): string[] => s.split(/\s+/u).filter((w) => w !== "");

/** The lines of a string, split at any line break. */
export const splitLines = (s: string): string[] => s.split(/\r\n|[\r\n\v\f\x1c-\x1e\x85\u2028\u2029]/u);

/** A string folded for comparing without regard to case. */
export const fold = (s: string): string => s.toLowerCase().replaceAll("ß", "ss").replaceAll("i\u0307", "i").replaceAll("ı", "i");

/** A string as a regular-expression source (for the `u` flag) that matches it exactly. */
export const escapeRegExp = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

/**
 * A regular-expression source (for the `u` flag) that matches the string whatever its case, inside a pattern whose other
 * parts keep their case. The Turkish dotted and dotless i match i and I, as names written in either form should.
 */
export const ignoreCase = (s: string): string => `(?i:${escapeRegExp(s).replace(/[iIıİ]/g, "[iIıİ]")})`;

const NUMBER = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;
const INTEGER = /^[+-]?[0-9]+$/;

/** A number written in plain digits (surrounding whitespace allowed), or null if the text is not one. */
export function parseNumber(s: string): number | null {
  const t = s.trim();
  if (!NUMBER.test(t)) return null;
  const x = Number(t);
  return Number.isFinite(x) ? x : null;
}

/** A whole number written in plain digits (surrounding whitespace allowed), or null if the text is not one. */
export function parseInteger(s: string): bigint | null {
  const t = s.trim();
  return INTEGER.test(t) ? BigInt(t) : null;
}

/** A number as it is shown to people: at most six significant digits, without trailing zeros (62.5, 70, 0.333333). */
export function formatNumber(x: number): string {
  if (!Number.isFinite(x)) return String(x);
  return String(Number(x.toPrecision(6)));
}

/** Round to a number of decimal places, a half going away from zero (62.5 gives 63, 2.675 gives 2.68). */
export function roundTo(x: number, digits: number): number {
  if (!Number.isFinite(x) || x === 0) return x;
  const sign = x < 0 ? -1 : 1;
  const [mantissa, exponent = "0"] = String(Math.abs(x)).split("e");
  const shifted = Math.round(Number(`${mantissa}e${Number(exponent) + digits}`));
  return sign * Number(`${shifted}e${-digits}`);
}

/** Round to a whole number, a half going up. */
export const roundInt = (x: number): number => roundTo(x, 0);
