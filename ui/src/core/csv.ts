/**
 * Comma-separated values: `"` quoting with doubled quotes, a line break inside
 * quotes kept, and `\n`, `\r\n` or `\r` ending a row. A blank line is an empty row.
 */

export class CsvError extends Error {}

const FIELD_LIMIT = 131072;

/** Every row of the text. */
export function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let fields: string[] = [];
  let field = "";
  let quoted = false; // inside quotes
  let started = false; // the row has anything yet
  const endField = () => {
    if (field.length > FIELD_LIMIT) throw new CsvError(`field larger than field limit (${FIELD_LIMIT})`);
    fields.push(field);
    field = "";
  };
  const endRow = () => {
    if (started) endField();
    rows.push(fields);
    fields = [];
    started = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') (field += '"'), i++;
      else quoted = false;
    } else if (c === '"' && field === "") {
      quoted = true;
      started = true;
    } else if (c === ",") {
      started = true;
      endField();
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      endRow();
    } else {
      field += c;
      started = true;
    }
  }
  if (quoted) throw new CsvError("unexpected end of data");
  if (started) endRow();
  return rows;
}

/**
 * Rows keyed by the first row's names, with blank lines skipped. Extra values
 * go under a `null` key and missing ones are `null`.
 */
export function csvDictRows(text: string): { fieldnames: string[] | null; rows: Map<string | null, string | string[] | null>[] } {
  const all = csvRows(text);
  const fieldnames = all.length ? all[0] : null;
  const rows = all
    .slice(1)
    .filter((row) => row.length > 0)
    .map((row) => {
      const names = fieldnames ?? [];
      const d = new Map<string | null, string | string[] | null>();
      names.forEach((name, i) => d.set(name, i < row.length ? row[i] : null));
      if (row.length > names.length) d.set(null, row.slice(names.length));
      return d;
    });
  return { fieldnames, rows };
}
