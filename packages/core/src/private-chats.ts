import { existsSync } from "node:fs";
import path from "node:path";
import type { ResolvedConfig } from "./config.js";
import type { UnnamedSave } from "./ingest.js";
import { dataFoldersBelow } from "./permissions.js";
import { lookInto } from "./storage/database.js";
import { IngestStore } from "./storage/ingest-store.js";

/** What was saved into private threads, by which the chats it came from are kept back. */
export interface Saved {
  /** The sessions. */
  ids: string[];
  /** Saves that don't say which chat they are from. */
  unnamed: UnnamedSave[];
}

export const privateIn = (store: IngestStore, root: string): Saved => ({ ids: store.privateSessionIds(root), unnamed: store.unnamedPrivateSaves(root) });

/** Whether a database is ctxfile's own, by what every version of it has kept. Fails when it is damaged: then it can be. */
function isOwn(file: string): boolean {
  const found = lookInto(file, (_db, columns) => columns("ingest_sessions"));
  return ["root", "harness", "session_id", "reported_by", "key_decisions", "files_touched", "ingested_at"].every((name) => found.includes(name));
}

/** The same from a data folder. Fails when it can't be read, so that nothing is given out by mistake. */
export function privateAt(data: string, root: string): Saved {
  const file = path.join(data, "ingest.db");
  if (!existsSync(file) || !isOwn(file)) return { ids: [], unnamed: [] };
  const store = new IngestStore(file);
  try {
    return privateIn(store, root);
  } finally {
    store.close();
  }
}

export const together = (...saved: Saved[]): Saved => ({ ids: saved.flatMap(({ ids }) => ids), unnamed: saved.flatMap(({ unnamed }) => unnamed) });

/** Of the folders in a project that keep their data somewhere else than the project does. Their chats are about it too. */
export const privateBelow = ({ root, cacheDir, ownDir }: ResolvedConfig, homedir?: string): Saved =>
  together(...(cacheDir === ownDir ? [] : [privateAt(ownDir, root)]), ...dataFoldersBelow(root, homedir).map((folder) => privateAt(folder.data, folder.root)));
