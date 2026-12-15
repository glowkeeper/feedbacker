/**
 * Every pseudonymous export of the approved record at once: the
 * structured record (JSON) and the summary (Markdown and Word), rendered from
 * one approved record, so the three always describe the same moderation, and
 * written all or nothing: if any write, or making them private, fails, none
 * of the three is left behind.
 */

import { serialiseRecord } from "./contract.ts";
import { writeDocx } from "./docxWriter.ts";
import { ModerationRecord } from "./models.ts";
import { currentApprovedRecord } from "./record.ts";
import { summaryBlocks, toMarkdown } from "./summary.ts";
import { EXPORTS, type Workspace } from "./workspace.ts";

/** Write exports together, all or nothing: if any write, or making them private, fails, none is left behind. Each is [name, extension, content]. */
export async function writeExportsTogether(ws: Workspace, files: [string, string, string | Uint8Array][]): Promise<string[]> {
  const where = ([name, ext]: [string, string, ...unknown[]]) => `${EXPORTS}/${name}.feedbacker-export.${ext}`;
  // What an earlier export left, so that a failed one doesn't destroy the last usable export.
  const before = await Promise.all(files.map(async (f) => [where(f), await ws.fs.readBytes(where(f))] as const));
  const paths: string[] = [];
  try {
    for (const [name, ext, content] of files) paths.push(await ws.writeExport(name, ext, content));
    await ws.secure();
  } catch (err) {
    // Every file, not only those written: a write that failed part-way may have left one.
    for (const [path, bytes] of before) await (bytes ? ws.fs.writeBytes(path, bytes) : ws.fs.remove(path)).catch(() => {});
    await ws.secure().catch(() => {});
    throw err;
  }
  return paths;
}

export async function exportApproved(ws: Workspace, now?: Date): Promise<{ paths: string[]; record: ModerationRecord }> {
  const record = await currentApprovedRecord(ws, now); // one snapshot, checked once
  const blocks = summaryBlocks(record);
  const title = blocks[0].kind === "heading" ? blocks[0].text : record.id;
  const files: [string, string, string | Uint8Array][] = [
    [`${record.id}-record`, "json", serialiseRecord(ModerationRecord, record, "moderation record")],
    [`${record.id}-summary`, "md", toMarkdown(blocks)],
    [`${record.id}-summary`, "docx", writeDocx(blocks, title)],
  ];
  return { paths: await writeExportsTogether(ws, files), record };
}

/**
 * Whether files like these have been exported ("none"), and whether those exported are what the workspace would write now
 * ("current") or have fallen behind it ("stale", which includes one of the files missing). Text is compared as written; a
 * Word file only has to be there, since it is made from the same content as its text twin.
 */
export async function exportedState(ws: Workspace, files: [string, string, string | Uint8Array][]): Promise<"none" | "current" | "stale"> {
  let found = 0;
  let same = true;
  for (const [name, ext, content] of files) {
    const path = `${EXPORTS}/${name}.feedbacker-export.${ext}`;
    const have = typeof content === "string" ? await ws.fs.readText(path) : await ws.fs.readBytes(path);
    if (have === null) {
      same = false;
      continue;
    }
    found++;
    if (typeof content === "string" && have !== content) same = false;
  }
  return found === 0 ? "none" : same && found === files.length ? "current" : "stale";
}
