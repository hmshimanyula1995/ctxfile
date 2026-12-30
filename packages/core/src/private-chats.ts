import { existsSync } from "node:fs";
import path from "node:path";
import type { UnnamedSave } from "./ingest.js";
import { dataFoldersBelow } from "./permissions.js";
import { IngestStore } from "./storage/ingest-store.js";

/** What was saved into private threads, by which the chats it came from are kept back. */
export interface Saved {
  /** The sessions. */
  ids: string[];
  /** Saves that don't say which chat they are from. */
  unnamed: UnnamedSave[];
}

export const privateIn = (store: IngestStore, root: string): Saved => ({ ids: store.privateSessionIds(root), unnamed: store.unnamedPrivateSaves(root) });

/** The same from a data folder. Fails when it can't be read, so that nothing is given out by mistake. */
export function privateAt(data: string, root: string): Saved {
  const file = path.join(data, "ingest.db");
  if (!existsSync(file)) return { ids: [], unnamed: [] };
  const store = new IngestStore(file);
  try {
    return privateIn(store, root);
  } finally {
    store.close();
  }
}

export const together = (...saved: Saved[]): Saved => ({ ids: saved.flatMap(({ ids }) => ids), unnamed: saved.flatMap(({ unnamed }) => unnamed) });

/** Of the folders in a project that keep their data in a place of their own. Their chats are about the project too. */
export const privateBelow = (root: string, homedir?: string): Saved => together(...dataFoldersBelow(root, homedir).map((folder) => privateAt(folder.data, folder.root)));
