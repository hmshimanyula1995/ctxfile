import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingestInputSchema } from "../src/ingest.js";
import { forgetSnapshots, SnapshotCache } from "../src/storage/cache.js";
import { IngestStore } from "../src/storage/ingest-store.js";
import type { ContextObject } from "../src/engine/types.js";

function makeContext(root: string, plan: string | null = null): ContextObject {
  return {
    meta: {
      name: "ctxfile",
      version: "0.1.0",
      generatedAt: new Date().toISOString(),
      root,
      tokenBudget: 50_000,
      tokensUsed: 42,
      connectors: [],
    },
    plan,
    keyFiles: [],
    gitState: null,
    notionPages: [],
    sessionSummary: null,
  };
}

describe("SnapshotCache", () => {
  let dir: string;
  let dbPath: string;
  let cache: SnapshotCache;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cb-cache-"));
    dbPath = path.join(dir, "nested", "cache.db");
    cache = new SnapshotCache(dbPath);
  });

  afterEach(() => {
    cache.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("round-trips a snapshot", () => {
    const ctx = makeContext("/project/a", "the plan");
    cache.save("/project/a", ctx);
    const loaded = cache.latest("/project/a", 60_000);
    expect(loaded).toEqual(ctx);
  });

  it("returns null when no snapshot exists", () => {
    expect(cache.latest("/project/none", 60_000)).toBeNull();
  });

  it("returns null for stale snapshots", async () => {
    cache.save("/project/a", makeContext("/project/a"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(cache.latest("/project/a", 10)).toBeNull();
  });

  it("isolates snapshots per root", () => {
    cache.save("/project/a", makeContext("/project/a", "plan A"));
    cache.save("/project/b", makeContext("/project/b", "plan B"));
    expect(cache.latest("/project/a", 60_000)?.plan).toBe("plan A");
    expect(cache.latest("/project/b", 60_000)?.plan).toBe("plan B");
  });

  it("returns the most recent snapshot for a root", () => {
    cache.save("/project/a", makeContext("/project/a", "old"));
    cache.save("/project/a", makeContext("/project/a", "new"));
    expect(cache.latest("/project/a", 60_000)?.plan).toBe("new");
  });

  it("keeps the newest of each project, also where an earlier version kept them all", async () => {
    const { default: Database } = await import("better-sqlite3");
    const db = new Database(dbPath);
    const insert = db.prepare("INSERT INTO snapshots (root, created_at, json) VALUES (?, ?, ?)");
    db.transaction(() => {
      for (let i = 0; i < 100; i += 1) for (const root of ["/project/a", "/project/b"]) insert.run(root, i, JSON.stringify(makeContext(root, "x".repeat(100_000))));
    })();
    const size = () => statSync(dbPath).size;
    db.pragma("wal_checkpoint(TRUNCATE)");
    const before = size();
    cache.save("/project/a", makeContext("/project/a", "newest"));
    expect(db.prepare("SELECT root, COUNT(*) AS n FROM snapshots GROUP BY root").all()).toEqual([{ root: "/project/a", n: 20 }, { root: "/project/b", n: 20 }]);
    expect(cache.latest("/project/a", 60_000)?.plan).toBe("newest");
    expect(size()).toBeLessThan(before / 3);
    db.close();
  });

  it("leaves nothing of a project in the file that it should forget", () => {
    const at = (...names: string[]) => path.sep + path.join(...names);
    cache.save(at("project", "a"), makeContext(at("project", "a"), "the velvet plan"));
    cache.save(at("project", "b"), makeContext(at("project", "b"), "plan B"));
    // The folder around it can hold its chats, too.
    cache.save(at("project"), makeContext(at("project"), "the velvet plan, seen from above"));
    cache.save(at("proj"), makeContext(at("proj"), "plan C"));
    cache.forget(at("project", "a"));
    // Windows doesn't let anyone read the third file while it is in use. It holds no text.
    const files = readdirSync(path.dirname(dbPath)).filter((name) => !name.endsWith("-shm")).map((name) => readFileSync(path.join(path.dirname(dbPath), name), "latin1")).join("");
    expect(files).not.toContain("velvet plan");
    expect([cache.latest(at("project", "b"), 60_000)?.plan, cache.latest(at("proj"), 60_000)?.plan]).toEqual(["plan B", "plan C"]);
  });

  it.skipIf(process.platform === "win32")("doesn't open or change a file elsewhere that a link in the project's data folder leads to", () => {
    const folder = mkdtempSync(path.join(os.tmpdir(), "cb-cache-link-"));
    const target = path.join(folder, "theirs");
    writeFileSync(target, "");
    chmodSync(target, 0o644);
    for (const name of ["cache.db", "cache.db-wal"]) {
      const data = mkdtempSync(path.join(folder, "data-"));
      symlinkSync(target, path.join(data, name));
      expect(() => new SnapshotCache(path.join(data, "cache.db"))).toThrow(/is a link or a folder/);
      // Nor through one that leads nowhere yet.
      rmSync(path.join(data, name));
      symlinkSync(path.join(folder, "new"), path.join(data, name));
      expect(() => new SnapshotCache(path.join(data, "cache.db"))).toThrow(/is a link or a folder/);
    }
    expect([statSync(target).mode & 0o777, readFileSync(target, "utf8")]).toEqual([0o644, ""]);
    expect(existsSync(path.join(folder, "new"))).toBe(false);
    rmSync(folder, { recursive: true, force: true });
  });

  it("leaves a file alone that only has the same name", () => {
    const folder = mkdtempSync(path.join(os.tmpdir(), "cb-cache-other-"));
    const file = path.join(folder, "cache.db");
    const theirs = new Database(file);
    theirs.exec("CREATE TABLE snapshots (id INTEGER, root TEXT, created_at INTEGER, json TEXT, picture BLOB); INSERT INTO snapshots VALUES (1, '/work', 1, '{}', 'x')");
    theirs.close();
    if (process.platform !== "win32") chmodSync(file, 0o644);
    const before = [readFileSync(file, "latin1"), statSync(file).mode];
    forgetSnapshots(folder, "/work");
    forgetSnapshots(folder);
    expect([readFileSync(file, "latin1"), statSync(file).mode]).toEqual(before);
    writeFileSync(file, "no database at all");
    forgetSnapshots(folder);
    expect(readFileSync(file, "utf8")).toBe("no database at all");
    rmSync(folder, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")("goes whatever way the project was opened by", () => {
    const work = realpathSync(mkdtempSync(path.join(os.tmpdir(), "cb-cache-way-")));
    mkdirSync(path.join(work, "shop", "till"), { recursive: true });
    symlinkSync(path.join(work, "shop"), path.join(work, "alias"));
    for (const name of ["alias", "alias/till", "shop", "other"]) cache.save(path.join(work, name), makeContext(path.join(work, name), "the velvet plan"));
    cache.forget(path.join(work, "shop", "till"));
    expect(["alias", "alias/till", "shop", "other"].filter((name) => cache.latest(path.join(work, name), 60_000))).toEqual(["other"]);
    rmSync(work, { recursive: true, force: true });
  });

  it("goes from every place where ctxfile keeps data", () => {
    const [root, around] = [path.join(path.sep, "work", "shop", "till"), path.join(path.sep, "work", "shop")];
    // A home folder of its own, also when this runs without the set-up for all tests.
    const home = mkdtempSync(path.join(os.tmpdir(), "cb-cache-home-"));
    for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, home);
    const general = path.join(home, ".ctxfile");
    mkdirSync(general);
    const elsewhere = new SnapshotCache(path.join(general, "cache.db"));
    const store = new IngestStore(path.join(path.dirname(dbPath), "ingest.db"));
    try {
      for (const project of [around, path.sep, path.join(path.sep, "work", "other")]) elsewhere.save(project, makeContext(project, "the velvet plan"));
      const input = ingestInputSchema.parse({ ctxfile_ingest_schema: "2", source: { harness: "codex" }, session: { session_id: "x", summary: "s", thread: "Till" } });
      const { threadId } = store.ingest(root, input);
      expect(store.setThreadPrivate(root, threadId!, true)).toBe(true);
      // With nothing to delete, a file that can be large isn't written anew.
      const rewritten = vi.spyOn(Database.prototype, "exec");
      forgetSnapshots(general, path.join(path.sep, "nowhere"));
      expect(rewritten.mock.calls.flat()).not.toContain("VACUUM");
      rewritten.mockRestore();
      expect([around, path.sep, path.join(path.sep, "work", "other")].map((project) => elsewhere.latest(project, 60_000) !== null)).toEqual([false, false, true]);
    } finally {
      store.close();
      elsewhere.close();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("goes when the user removes a session, makes a thread private or saves into one", () => {
    const store = new IngestStore(path.join(path.dirname(dbPath), "ingest.db"));
    const root = "/project/a";
    const kept = () => cache.latest(root, 60_000) !== null;
    const save = (thread: string) => {
      const input = { ctxfile_ingest_schema: "2", source: { harness: "codex" }, session: { session_id: "s", summary: "x", thread } };
      const { id, threadId } = store.ingest(root, ingestInputSchema.parse(input));
      return { id, threadId: threadId! };
    };
    try {
      const { threadId } = save("Work");
      cache.save("/project/b", makeContext("/project/b"));
      const steps: [string, () => unknown, boolean][] = [
        ["saved", () => save("Work"), true],
        ["made private", () => store.setThreadPrivate(root, threadId, true), false],
        ["saved into the private one", () => save("Work"), false],
        ["shared again", () => store.setThreadPrivate(root, threadId, false), true],
        ["removed", () => store.remove(root, save("Work").id), false],
      ];
      for (const [name, step, stays] of steps) {
        cache.save(root, makeContext(root));
        step();
        expect(kept(), name).toBe(stays);
      }
      expect(cache.latest("/project/b", 60_000)).not.toBeNull();
    } finally {
      store.close();
    }
  });

  it("migrates a pre-agent_id database in place", async () => {
    const legacyPath = path.join(dir, "legacy.db");
    const { default: Database } = await import("better-sqlite3");
    const legacy = new Database(legacyPath);
    legacy.exec(
      "CREATE TABLE snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, root TEXT NOT NULL, created_at INTEGER NOT NULL, json TEXT NOT NULL)"
    );
    legacy
      .prepare("INSERT INTO snapshots (root, created_at, json) VALUES (?, ?, ?)")
      .run("/project/a", Date.now(), JSON.stringify(makeContext("/project/a", "legacy plan")));
    legacy.close();

    const migrated = new SnapshotCache(legacyPath);
    expect(migrated.latest("/project/a", 60_000)?.plan).toBe("legacy plan");
    migrated.save("/project/a", makeContext("/project/a", "post-migration"), "", "researcher");
    expect(migrated.latest("/project/a", 60_000, "", "researcher")?.plan).toBe("post-migration");
    migrated.close();
  });

  it("namespaces snapshots per agent id", () => {
    cache.save("/project/a", makeContext("/project/a", "default agent"));
    cache.save("/project/a", makeContext("/project/a", "researcher memory"), "", "researcher");
    expect(cache.latest("/project/a", 60_000)?.plan).toBe("default agent");
    expect(cache.latest("/project/a", 60_000, "", "researcher")?.plan).toBe("researcher memory");
    expect(cache.latest("/project/a", 60_000, "", "writer")).toBeNull();
  });

  it("misses the cache when the config fingerprint changes", () => {
    cache.save("/project/a", makeContext("/project/a", "budget 50k"), "fp-v1");
    expect(cache.latest("/project/a", 60_000, "fp-v1")?.plan).toBe("budget 50k");
    // A config change → different fingerprint → cache miss.
    expect(cache.latest("/project/a", 60_000, "fp-v2")).toBeNull();
  });

  it("latestByPrefix matches any config_fp sharing the given prefix", () => {
    const fp = JSON.stringify({ staticFingerprint: "abc", hints: { threadTags: ["x"] } });
    cache.save("/project/a", makeContext("/project/a", "hinted"), fp);
    const prefix = `{"staticFingerprint":${JSON.stringify("abc")}`;
    expect(cache.latestByPrefix("/project/a", 60_000, prefix)?.plan).toBe("hinted");
    // A different static fingerprint must not match.
    const otherPrefix = `{"staticFingerprint":${JSON.stringify("xyz")}`;
    expect(cache.latestByPrefix("/project/a", 60_000, otherPrefix)).toBeNull();
  });

  it("latestByPrefix treats JSON special characters (_ and %) as literal, not LIKE wildcards", () => {
    const fp = JSON.stringify({ staticFingerprint: "abc", hints: null });
    cache.save("/project/a", makeContext("/project/a", "literal-match"), fp);
    // A prefix containing `_`/`%`-like JSON punctuation must still match
    // exactly (substr, not LIKE) rather than acting as SQL wildcards.
    const prefix = `{"staticFingerprint":${JSON.stringify("abc")}`;
    expect(cache.latestByPrefix("/project/a", 60_000, prefix)?.plan).toBe("literal-match");
    // A prefix that only matches under LIKE-style wildcarding must NOT hit.
    expect(cache.latestByPrefix("/project/a", 60_000, "%")).toBeNull();
  });

  it("latestByPrefix returns the newest matching row", async () => {
    const fp = JSON.stringify({ staticFingerprint: "abc", hints: null });
    cache.save("/project/a", makeContext("/project/a", "old"), fp);
    await new Promise((resolve) => setTimeout(resolve, 20));
    cache.save("/project/a", makeContext("/project/a", "new"), fp);
    const prefix = `{"staticFingerprint":${JSON.stringify("abc")}`;
    // maxAge filtering shares the same SQL clause as latest(), covered above;
    // asserting a wall-clock window here would be flaky on loaded machines.
    expect(cache.latestByPrefix("/project/a", 60_000, prefix)?.plan).toBe("new");
  });

  it("treats a corrupt row as a cache miss instead of throwing", async () => {
    const corruptPath = path.join(dir, "corrupt.db");
    const c = new SnapshotCache(corruptPath);
    c.save("/project/a", makeContext("/project/a"));
    c.close();
    const { default: Database } = await import("better-sqlite3");
    const raw = new Database(corruptPath);
    raw.prepare("UPDATE snapshots SET json = ?").run("{not valid json");
    raw.close();
    const reopened = new SnapshotCache(corruptPath);
    expect(reopened.latest("/project/a", 60_000)).toBeNull();
    reopened.close();
  });

  it("recent() returns newest-first summaries and skips corrupt rows", async () => {
    const corruptPath = path.join(dir, "corrupt-recent.db");
    const c = new SnapshotCache(corruptPath);
    const root = "/proj";
    c.save(root, makeContext(root, "one"));
    c.save(root, makeContext(root, "two"));
    c.save("/other", makeContext("/other"));
    c.close();

    // Corrupt the oldest row for root "/proj" by updating it to invalid JSON
    const { default: Database } = await import("better-sqlite3");
    const raw = new Database(corruptPath);
    raw
      .prepare(
        "UPDATE snapshots SET json = ? WHERE root = ? ORDER BY created_at ASC LIMIT 1"
      )
      .run("{not valid json", root);
    raw.close();

    // Reopen and verify recent() skips the corrupt row
    const reopened = new SnapshotCache(corruptPath);
    const rows = reopened.recent(root, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tokensUsed).toBe(42);
    expect(reopened.recent(root, 1)).toHaveLength(1);
    expect(reopened.recent("/nowhere")).toEqual([]);
    reopened.close();
  });
});
