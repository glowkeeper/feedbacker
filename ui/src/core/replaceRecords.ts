/**
 * Replacing a set of records as one unit: a folder of files and the one file that names them. The new files are
 * written first and the named file last, so it is never left pointing at records that aren't there; files of the
 * previous set that are no longer wanted are removed after; and if anything fails, the previous set is put back.
 */

import type { Workspace } from "./workspace.ts";

export interface RecordSet {
  /** The folder the records are in. */
  folder: string;
  /** The records, by file name. */
  records: Map<string, unknown>;
  /** The file that names them, written last. */
  index: { path: string; data: unknown };
}

const inFolder = (folder: string, name: string) => `${folder}/${name}`;

async function readJsonFiles(ws: Workspace, folder: string): Promise<Map<string, unknown>> {
  const found = new Map<string, unknown>();
  if (!(await ws.exists(folder))) return found; // no folder is no records; a folder that can't be listed is an error
  for (const e of await ws.fs.list(folder)) if (e.kind === "file" && e.name.endsWith(".json")) found.set(e.name, await ws.readJson(inFolder(folder, e.name)));
  return found;
}

export async function replaceRecords(ws: Workspace, next: RecordSet): Promise<void> {
  const previousIndex = (await ws.exists(next.index.path)) ? await ws.readJson(next.index.path) : null;
  const previous = await readJsonFiles(ws, next.folder);
  try {
    for (const [name, data] of next.records) await ws.writeJson(inFolder(next.folder, name), data);
    await ws.writeJson(next.index.path, next.index.data);
    for (const name of previous.keys()) if (!next.records.has(name)) await ws.fs.remove(inFolder(next.folder, name));
  } catch (err) {
    const undo = [...next.records.keys()].filter((name) => !previous.has(name)).map((name) => ws.fs.remove(inFolder(next.folder, name)));
    for (const [name, data] of previous) undo.push(ws.writeJson(inFolder(next.folder, name), data));
    undo.push(previousIndex === null ? ws.fs.remove(next.index.path) : ws.writeJson(next.index.path, previousIndex));
    await Promise.allSettled(undo);
    throw err;
  }
}
