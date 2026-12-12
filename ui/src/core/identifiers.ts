/**
 * What looks like a direct identifier in text that is about to be sent, found here so the moderator can be told exactly what, and where.
 *
 * The proxy refuses a request whose text matches one of these patterns (proxy/src/boundary.ts: the same patterns, which a test keeps identical), and
 * says only the kind and the count, never the text, so that its refusals and logs can't carry what it is there to keep out. The app has the approved
 * text itself, so it runs the patterns before sending and shows what they found on the moderator's own screen only: never sent, never logged, never in a
 * refusal. The moderator can then add what was found to the anonymisation rules, anonymise and approve again, and plan again.
 */

import { fold } from "./strings.ts";
import { patternSpans } from "./redactionPatterns.ts";

/**
 * What a phone number looks like, for the check before a request (the same as the proxy's, proxy/src/boundary.ts, which a test keeps identical): a plus, or a zero that isn't the tail of a longer number, then 9 to 14 more digits in groups.
 * - Spaced: groups of 2 or more digits, with single spaces, hyphens or brackets between them ("+44 (0)20 7946 0958", "07700 900123", "020-7946-0958"),
 *   and one lone digit allowed straight after the country code or leading zero ("+33 1 23 45 67 89").
 * - Dotted: groups of 2 to 4 digits with dots between them ("01.23.45.67.89", "+44.20.7946.0958"), as the only separator after the first group.
 * A number with a decimal point (0.156, 2.23), or a run of single digits or short groups (0 4 2 7 1 9 3 5 8), is a score or a count, not a phone number.
 * The whole run of digits and separators must be the phone number, at both ends, so a fragment of a longer run (the end of a row of results, a number
 * with a decimal point after it) is never taken: it isn't after a word character, nor after a digit and a full stop or comma (a decimal point, a thousands
 * separator) or spaces or brackets (the middle of a run), and nothing numeric follows it, including a decimal point and digits.
 */
const PHONE_NOT_AFTER = String.raw`(?<!\w)(?<!\d[.,])(?<!\d[ ()-]+)`;
const PHONE_SPACED_DIGITS = String.raw`(?:[ ()-]*\d)`;
const PHONE_DOTTED_DIGITS = String.raw`(?:[ .]?\d)`;
const PHONE = new RegExp(
  [
    String.raw`(?:\+(?=${PHONE_SPACED_DIGITS}{9,14}\b(?![ ()-]*\d)(?!\.\d))\d{1,5}|${PHONE_NOT_AFTER}0(?=${PHONE_SPACED_DIGITS}{9,14}\b(?![ ()-]*\d)(?!\.\d))\d{0,4})(?:[ ()-]*\d)?(?:[ ()-]*\d{2,10}){1,6}\b(?![ ()-]*\d)(?!\.\d)`,
    String.raw`(?:\+(?=${PHONE_DOTTED_DIGITS}{9,14}\b(?![ .]?\d))\d{1,4}|${PHONE_NOT_AFTER}0(?=${PHONE_DOTTED_DIGITS}{9,14}\b(?![ .]?\d))\d{0,3})(?: \d{2,4})?(?:\.\d{2,4}){2,5}\b(?![ .]?\d)`,
  ].join("|"),
  "g",
);

/** Direct identifiers that anonymisation replaces with tokens such as [EMAIL_1] or [ID_1]; finding one means something slipped through (or is not one). */
export const IDENTIFIER_PATTERNS: [string, RegExp][] = [
  ["an email address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g],
  ["a web address", /\b(?:https?:\/\/|www\.)[^\s<>"']+/gi],
  ["a phone number", PHONE],
  // Student and submission IDs; not decimals such as 0.1234567.
  ["a long number (7 or more digits)", /(?<![\d.])\d{7,}(?!\.\d)/g],
];

/** The kind of token anonymisation gives each: [EMAIL_1], [URL_1], [PHONE_1], [ID_1]. */
export const IDENTIFIER_TOKEN_KINDS: Record<string, string> = {
  "an email address": "EMAIL",
  "a web address": "URL",
  "a phone number": "PHONE",
  "a long number (7 or more digits)": "ID",
};

export interface IdentifierMatch {
  /** What it looks like: "a phone number", … */
  kind: string;
  /** Exactly the text that matched. */
  value: string;
  /** A little of the text before and after it, for finding it. */
  before: string;
  after: string;
  /** Which part of what would be sent: "submission", "brief", "rubric", … */
  where: string;
  /** How far through that text it is, from 0 to 1. */
  position: number;
  /**
   * The values that redaction would take from where this is (an address that ends before a bracket, a student number with its letters): the values on the
   * ignore list that leave it alone. They are not always `value`, which is what the proxy's pattern found.
   */
  covers: string[];
}


/** Where a match can be put right by the anonymisation rules: the texts anonymisation makes. A rubric isn't one; it is corrected and imported again. */
export const redactableWhere = (where: string): boolean => ["submission", "brief", "text", "sample", "quiz"].includes(where);

/** For a match that the rules can't put right: what to do about it, in a sentence for the screen, and a clause for the message. */
const ELSEWHERE: Record<string, { note: string; clause: string }> = {
  rubric: { note: "A match in the rubric can't be redacted here, because the rubric is not anonymised: correct it, and import the rubric again.", clause: "a rubric is corrected and imported again" },
  marking: { note: "A match in your marking can't be redacted here: change that comment, and record it again.", clause: "your marking is changed and recorded again" },
  feedback: { note: "A match in your feedback can't be redacted here: change it, and record it again.", clause: "your feedback is changed and recorded again" },
  question: { note: "A match in a quiz question's wording, key or scheme can't be redacted here, because it is the quiz's own: correct it in the source, and import the quiz again.", clause: "the quiz is corrected and imported again" },
  guide: { note: "A match in the feedback guide can't be redacted here: change it, and save the guide again.", clause: "the guide is changed and saved again" },
};

/** What to do about the matches that the rules can't put right, one sentence for each place they are in. */
export const howToPutRight = (matches: IdentifierMatch[]): string[] => [...new Set(matches.filter((m) => !redactableWhere(m.where)).map((m) => ELSEWHERE[m.where]?.note).filter((n): n is string => Boolean(n)))];

const CONTEXT = 40;

/** Every match of an identifier pattern in `text`, in the order they come. */
export function identifierMatches(text: string, where = "text"): IdentifierMatch[] {
  const found: IdentifierMatch[] = [];
  const candidates = patternSpans(text);
  for (const [kind, pattern] of IDENTIFIER_PATTERNS) {
    for (const m of text.matchAll(pattern)) {
      const at = m.index ?? 0;
      found.push({
        covers: [...new Set(candidates.filter((c) => c.start < at + m[0].length && c.end > at).map((c) => c.value))],
        kind,
        value: m[0],
        before: text.slice(Math.max(0, at - CONTEXT), at).replace(/\s+/g, " "),
        after: text.slice(at + m[0].length, at + m[0].length + CONTEXT).replace(/\s+/g, " "),
        where,
        position: text.length ? at / text.length : 0,
      });
    }
  }
  return found.sort((a, b) => a.where.localeCompare(b.where) || a.position - b.position);
}

/** Why a request can't be sent, and where to go for what was found: the same words wherever a request is planned. */
export function cantBeSent(found: IdentifierMatch[]): string {
  const where = found.map((m) => m.where).filter((w, i, a) => a.indexOf(w) === i);
  const what = where.map((w) => `the ${w} contains ${describeIdentifiers(found.filter((m) => m.where === w))}`).join("; ");
  const elsewhere = [...new Set(found.filter((m) => !redactableWhere(m.where)).map((m) => ELSEWHERE[m.where]?.clause).filter(Boolean))];
  const rules = found.some((m) => redactableWhere(m.where));
  const todo = elsewhere.length ? `${elsewhere.join(", ")}${rules ? ", and the rest can be added to the anonymisation rules" : ""}` : "to add to the anonymisation rules";
  return `can't be sent, because it may identify someone: ${what}. What was found is listed below${elsewhere.length ? "; " : ", "}${todo}`;
}

/** The matches in what a request would send (each block as it is sent: its heading, a blank line, then its text), as the proxy checks it. */
export function identifiersInRequest(request: { blocks: { kind: string; heading: string; text: string }[] }): IdentifierMatch[] {
  return request.blocks.flatMap((b) => identifierMatches(`${b.heading}\n\n${b.text}`, b.kind));
}

/** A request that can't be sent because it may identify someone: what was found, for the screen to list. Nothing was sent. */
export class IdentifiersFound extends Error {
  matches: IdentifierMatch[];
  constructor(matches: IdentifierMatch[]) {
    super(cantBeSent(matches));
    this.name = "IdentifiersFound";
    this.matches = matches;
  }
}

/** In words, by kind and count, as the proxy would say it: "a phone number (8 times) and a long number (7 or more digits)". */
export function describeIdentifiers(matches: IdentifierMatch[]): string {
  const counts = IDENTIFIER_PATTERNS.map(([kind]) => [kind, matches.filter((m) => m.kind === kind).length] as const).filter(([, n]) => n > 0);
  return counts.map(([kind, n]) => (n === 1 ? kind : `${kind} (${n} times)`)).join(" and ");
}

/**
 * Whether the rules are told to leave this match alone: redaction would take something from where it is, and that is on the ignore list (compared as
 * redaction compares). That only stops it being redacted: the check before a request, and the proxy's, know nothing of the list and still refuse it.
 */
export const leftAlone = (match: IdentifierMatch, ignore: string[]): boolean => {
  const ignored = new Set(ignore.map(fold));
  return match.covers.some((value) => ignored.has(fold(value)));
};

/** The ignored values that leave these matches alone, as the ignore list holds them: to be taken off it when the matches are to be redacted. */
export const ignoredCovers = (matches: IdentifierMatch[]): string[] => [...new Set(matches.flatMap((m) => m.covers))];

/** The distinct texts that matched (ignoring case, as redaction does), for the anonymisation rules. */
export const valuesToRedact = (matches: IdentifierMatch[]): string[] => {
  const seen = new Set<string>();
  return matches.map((m) => m.value.trim()).filter((v) => v && !seen.has(fold(v)) && seen.add(fold(v)));
};
