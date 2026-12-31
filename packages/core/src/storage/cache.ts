import { existsSync } from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import type { ContextObject } from "../engine/types.js";
import { isWithin, realPath } from "../paths.js";
import { dataFolders } from "../permissions.js";
import { lookInto, openDatabase } from "./database.js";

/** As many as the dashboard shows of a project. */
const KEPT = 20;
/** Room that deleted snapshots leave in the file is given back from here on, in bytes. */
const MUCH_ROOM = 8 * 1024 * 1024;

export class SnapshotCache {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    this.db = openDatabase(dbPath);
    this.db.pragma("journal_mode = WAL");
    // agent_id namespaces entries per AI-employee identity;
    // v1 has a single implicit agent, "default".
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        root TEXT NOT NULL,
        agent_id TEXT NOT NULL DEFAULT 'default',
        created_at INTEGER NOT NULL,
        json TEXT NOT NULL
      );
    `);
    // Migrate pre-agent_id / pre-config_fp databases (CREATE IF NOT EXISTS keeps old shapes).
    const columns = this.db.prepare("PRAGMA table_info(snapshots)").all() as { name: string }[];
    if (!columns.some((c) => c.name === "agent_id")) {
      this.db.exec("ALTER TABLE snapshots ADD COLUMN agent_id TEXT NOT NULL DEFAULT 'default'");
    }
    if (!columns.some((c) => c.name === "config_fp")) {
      this.db.exec("ALTER TABLE snapshots ADD COLUMN config_fp TEXT NOT NULL DEFAULT ''");
    }
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_snapshots_root_agent_created ON snapshots (root, agent_id, created_at DESC)"
    );
  }

  save(root: string, ctx: ContextObject, configFingerprint = "", agentId = "default"): void {
    this.db
      .prepare("INSERT INTO snapshots (root, agent_id, config_fp, created_at, json) VALUES (?, ?, ?, ?, ?)")
      .run(root, agentId, configFingerprint, Date.now(), JSON.stringify(ctx));
    // Of every project: earlier versions kept them all.
    this.db
      .prepare(
        `DELETE FROM snapshots WHERE id IN (SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (PARTITION BY root, agent_id ORDER BY created_at DESC, id DESC) AS place FROM snapshots
         ) WHERE place > ?)`
      )
      .run(KEPT);
    const size = (name: string): number => Number(this.db.pragma(name, { simple: true }));
    if (size("freelist_count") * size("page_size") > MUCH_ROOM) this.compact();
  }

  /** Deletes the snapshots of a project, or of all, so that nothing of them stays in the file. Those of a folder around it can hold its chats too. */
  forget(root?: string): void {
    // Also when another ctxfile keeps the file from being made smaller, what was deleted is written over.
    this.db.pragma("secure_delete = ON");
    const remove = this.db.prepare("DELETE FROM snapshots WHERE root = ?");
    const { length } = concerned(this.db, root).map((name) => remove.run(name));
    if (length > 0) this.compact();
  }

  private compact(): void {
    try {
      this.db.exec("VACUUM");
      this.db.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // Another ctxfile is at it; the next one makes up for it.
    }
  }

  latest(root: string, maxAgeMs: number, configFingerprint = "", agentId = "default"): ContextObject | null {
    const row = this.db
      .prepare(
        "SELECT created_at, json FROM snapshots WHERE root = ? AND agent_id = ? AND config_fp = ? ORDER BY created_at DESC, id DESC LIMIT 1"
      )
      .get(root, agentId, configFingerprint) as { created_at: number; json: string } | undefined;
    return this.rowToContext(row, maxAgeMs);
  }

  /** Like `latest`, but matches any config_fp sharing the given prefix
      (e.g. the static-config portion of a `{ staticFingerprint, hints }`
      fingerprint) instead of requiring an exact match. Uses `substr` rather
      than `LIKE` because fingerprints are JSON and may contain `_`/`%`,
      which `LIKE` treats as wildcards. */
  latestByPrefix(root: string, maxAgeMs: number, fpPrefix: string, agentId = "default"): ContextObject | null {
    const row = this.db
      .prepare(
        "SELECT created_at, json FROM snapshots WHERE root = ? AND agent_id = ? AND substr(config_fp, 1, length(?)) = ? ORDER BY created_at DESC, id DESC LIMIT 1"
      )
      .get(root, agentId, fpPrefix, fpPrefix) as { created_at: number; json: string } | undefined;
    return this.rowToContext(row, maxAgeMs);
  }

  private rowToContext(row: { created_at: number; json: string } | undefined, maxAgeMs: number): ContextObject | null {
    if (!row) return null;
    if (Date.now() - row.created_at > maxAgeMs) return null;
    try {
      return JSON.parse(row.json) as ContextObject;
    } catch {
      // Corrupt row (partial write, disk error): treat as a cache miss rather
      // than crashing the server on the next get_context.
      return null;
    }
  }

  /** Newest-first snapshot summaries for the UI freshness timeline. Corrupt rows are skipped. */
  recent(root: string, limit = 20, agentId = "default"): { createdAt: number; tokensUsed: number }[] {
    const rows = this.db
      .prepare(
        "SELECT created_at, json FROM snapshots WHERE root = ? AND agent_id = ? ORDER BY created_at DESC, id DESC LIMIT ?"
      )
      .all(root, agentId, limit) as { created_at: number; json: string }[];
    return rows.flatMap((row) => {
      try {
        const ctx = JSON.parse(row.json) as ContextObject;
        return [{ createdAt: row.created_at, tokensUsed: ctx.meta.tokensUsed }];
      } catch {
        return [];
      }
    });
  }

  close(): void {
    this.db.close();
  }
}

/** Snapshots hold what the user has just removed, closed or made private, so they go too: of this project, or of all.
    A project can have kept its data elsewhere before, and so can a folder around it. */
export function forgetSnapshots(cacheDir: string, root?: string, homedir?: string): void {
  for (const folder of new Set([cacheDir, ...dataFolders(homedir)])) forgetIn(folder, root);
}

/** The projects in this file whose snapshots can hold something of `root`, whatever way they were opened by. */
function concerned(db: Database.Database, root?: string): string[] {
  const names = (db.prepare("SELECT DISTINCT root FROM snapshots").all() as { root: string }[]).map((row) => row.root);
  return names.filter((name) => root === undefined || name === root || isWithin(realPath(root), realPath(name)));
}

/** All that a snapshot has ever been kept with, the last two only since later versions. */
const COLUMNS = ["id", "root", "created_at", "json", "agent_id", "config_fp"];

/** Whether this is ctxfile's own file, and there is something to delete. */
function hasSome(file: string, root?: string): boolean {
  try {
    return lookInto(file, (db, columns) => {
      const found = columns("snapshots");
      return COLUMNS.slice(0, 4).every((name) => found.includes(name)) && found.every((name) => COLUMNS.includes(name)) && concerned(db, root).length > 0;
    });
  } catch {
    return false;
  }
}

function forgetIn(folder: string, root?: string): void {
  const file = path.join(folder, "cache.db");
  if (!existsSync(file) || !hasSome(file, root)) return;
  try {
    const cache = new SnapshotCache(file);
    try {
      cache.forget(root);
    } finally {
      cache.close();
    }
  } catch (error) {
    console.error(`ctxfile: could not clear the saved snapshots: ${error instanceof Error ? error.message : String(error)}`);
  }
}
