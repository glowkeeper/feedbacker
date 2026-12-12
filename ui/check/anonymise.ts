/**
 * The anonymisation scenario for the browser check, shared by the page
 * (run in Chrome) and the runner (run in Node): both must redact these texts
 * the same way.
 */

import { AnonymisationRules, apply, detect, PseudonymKey } from "../src/core/index.ts";

const TEXTS = [
  "Avery Quill wrote this. Quill, Avery agreed. QUILL signed. A quill pen.",
  "İlkay ŞAHIN and ılkay met Sam at Straße GmbH; mail zoë@exämple.co.uk, call +44 (0)20 7946 0123.",
  "🙂🙂 S0000101 and 100200301 at https://example.org/x. then WWW.Example.org, Jo-Jo and Jo Li.",
];

export function runRedactions(): unknown[] {
  return TEXTS.map((text) => {
    const key = PseudonymKey.parse({
      entries: [
        { submission_id: "sub-001", pseudonym: "[STUDENT_A]", external_id: "100200301", names: ["QUILL AVERY", "Jo Li"] },
        { submission_id: "sub-002", pseudonym: "[STUDENT_B]", external_id: "100200302", names: ["ılkay şahin"] },
      ],
    });
    const rules = AnonymisationRules.parse({ names: ["ſam"], organisations: ["STRASSE GMBH"] });
    const [out, redactions] = apply(text, detect(text, key, rules), key);
    return { out, redactions, tokens: key.tokens };
  });
}
