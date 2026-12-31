import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { createSnapshotService } from "../src/engine/service.js";
import { chatsOfUnnamedSaves, ingestInputSchema } from "../src/ingest.js";
import { allowSettings, setSessionSources, settingsRequest } from "../src/permissions.js";
import { privateAt } from "../src/private-chats.js";
import { createRuntime, type Runtime } from "../src/runtime.js";
import { createServerForRuntime } from "../src/server.js";
import { IngestStore } from "../src/storage/ingest-store.js";
import { closeRuntime } from "./support/runtime.js";

const PRIVATE = "Surprise party";
const SECRET = /Ordered the cake|Hide the presents/;

describe("a private thread", () => {
  let home: string;
  let root: string;
  let runtime: Runtime;
  let config: ReturnType<typeof loadConfig>;
  const clients: Client[] = [];
  const ask = vi.fn((_context: string, _question: string) => Promise.resolve("TITLE: Ship a release\nPROMPT: Run the checks, then tag the release and publish it."));

  async function connect(surface: "stdio" | "http") {
    const server = createServerForRuntime(config, runtime, { surface, local: { homedir: home, env: {}, providers: () => [{ name: "a", ask }] } });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    const client = new Client({ name: "agent", version: "0" });
    await client.connect(local);
    clients.push(client);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      return { text: JSON.stringify([result.content, result.structuredContent]), failed: result.isError === true };
    };
    return { client, call };
  }
  const store = () => runtime.ingest!;
  const mark = (isPrivate: boolean) => store().setThreadPrivate(root, store().listThreads(root).find(({ title }) => title === PRIVATE)!.id, isPrivate);

  beforeEach(async () => {
    home = mkdtempSync(path.join(os.tmpdir(), "cb-private-home-"));
    root = mkdtempSync(path.join(os.tmpdir(), "cb-private-"));
    execFileSync("git", ["init", "-b", "main"], { cwd: root, stdio: "pipe" });
    writeFileSync(path.join(root, ".ctxfile.json"), JSON.stringify({ consult: { providers: [{ type: "anthropic" }] } }));
    config = loadConfig({ root, env: {}, homedir: home });
    allowSettings(config, settingsRequest(config)!.hash, home);
    runtime = createRuntime(config, { homedir: home, summarizer: null });
    ask.mockClear();
    const { call } = await connect("stdio");
    await call("save_session", { thread: "Work", session_id: "report", summary: "Wrote the report." });
    await call("save_session", { thread: PRIVATE, session_id: "cake", summary: "Ordered the cake." });
    await call("post_task", { thread: PRIVATE, title: "Hide the presents", instructions: "Quietly.", assignee: "any" });
    // The snapshot from before is in the cache when it becomes private.
    expect((await call("get_context")).text).toMatch(SECRET);
    mark(true);
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
    closeRuntime(runtime);
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  it("is in no snapshot any more, wherever it goes", async () => {
    for (const surface of ["stdio", "http"] as const) {
      const { client, call } = await connect(surface);
      const texts = [
        (await call("get_context")).text,
        JSON.stringify(await client.readResource({ uri: "context://current" })),
        JSON.stringify(await client.getPrompt({ name: "load-context" })),
      ];
      for (const text of texts) {
        expect(text).toContain("Wrote the report.");
        expect(text).not.toMatch(SECRET);
        expect(text).not.toContain(PRIVATE);
      }
    }
    mark(false);
    expect((await (await connect("http")).call("get_context")).text).toContain("Ordered the cake.");
  });

  it("isn't in a snapshot either when the tool that held the chat is read directly", async () => {
    writeFileSync(path.join(root, ".aider.chat.history.md"), "# aider chat started at 2026-01-01 10:00:00\n\n#### the velvet plan\n\nhello\n");
    setSessionSources(root, ["aider"], home);
    const { call } = await connect("stdio");
    expect((await call("get_context")).text).toContain("velvet plan");
    const [chat] = (await runtime.service.getContext("full")).sessions!.filter(({ source }) => source === "aider");
    await call("save_session", { thread: PRIVATE, session_id: chat!.sessionId, harness: "aider", summary: "The plan." });
    expect((await call("get_context")).text).not.toContain("velvet plan");
  });

  it("keeps back the chats it can be from when a save doesn't say which one it is", async () => {
    const now = Date.now();
    const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
    const chat = (sessionId: string, from: number, to: number, source = "claude-code") => ({ source, sessionId, startedAt: at(from), lastActiveAt: at(to), turnCount: 1, digest: `chat ${sessionId}` });
    const chats = [chat("yesterday", -1500, -1400), chat("this-one", -20, 1), chat("since-then", 5, 6), chat("elsewhere", -20, 1, "codex")];
    runtime.service = createSnapshotService(config, {
      cache: runtime.cache, summarizer: null, ingest: store(), homedir: home,
      connectors: [{ name: "chats", isEnabled: () => true, snapshot: () => Promise.resolve({ sessions: chats }) }],
    });
    const { call } = await connect("stdio");
    expect((await call("get_context")).text).toContain("chat this-one"); // now in the cache as well
    const saved = await call("save_session", { thread: PRIVATE, harness: "claude-code", summary: "Not for others." });
    expect(saved.text).toContain("can't tell which chat it is from. It keeps back every Claude Code chat");
    const { text } = await call("get_context");
    expect(text).not.toContain("chat this-one");
    for (const other of ["yesterday", "since-then", "elsewhere"]) expect(text).toContain(`chat ${other}`);
    // Removing what was saved doesn't open the chat.
    const removed = store().list(root).find((session) => session.summary === "Not for others.")!;
    expect(store().remove(root, removed.id, now + 60 * 60_000)).toBe(true);
    const after = (await call("get_context")).text;
    expect(after).not.toContain("chat this-one");
    expect(after).toContain("chat since-then");
    // One that says so concerns no other chat, and needs no word about it.
    expect((await call("save_session", { thread: PRIVATE, harness: "codex", session_id: "x", summary: "Me neither." })).text).not.toContain("Tell the user");
    expect((await call("save_session", { thread: PRIVATE, harness: "cursor", summary: "Nor me." })).text).toContain("every Cursor chat about this project from now on");
    expect((await call("ingest_context", { ctxfile_ingest_schema: "2", source: { harness: "custom:new-tool" }, session: { thread: PRIVATE, summary: "Me too." } })).text).toContain("can still show up");
    expect((await call("save_session", { thread: "Work", harness: "claude-code", summary: "For everyone." })).text).not.toContain("Tell the user");
  });

  it("remembers when each chat was saved that got the very same words", () => {
    const input = ingestInputSchema.parse({ ctxfile_ingest_schema: "2", source: { harness: "codex" }, session: { summary: "Fixed the build.", thread: PRIVATE } });
    const other = ingestInputSchema.parse({ ctxfile_ingest_schema: "2", source: { harness: "codex" }, session: { session_id: "named", summary: "Fixed it.", thread: PRIVATE } });
    const times = [1_000, 2_000, 3_000];
    const { id } = times.map((at) => store().ingest(root, input, at)).at(-1)!;
    const named = store().ingest(root, other, 5_000).id;
    const saved = () => store().unnamedPrivateSaves(root).flatMap(({ harness, at }) => (harness === "codex" ? [at] : []));
    expect(saved()).toEqual(times);
    expect(store().remove(root, id, 9_000)).toBe(true);
    expect(saved()).toEqual(times);
    // The same words again, for everyone this time. They get the old record, and the private chats stay what they are.
    const again = store().ingest(root, ingestInputSchema.parse({ ...input, session: { ...input.session, thread: "Work" } }), 9_500);
    expect(again.id).toBe(id);
    expect(saved()).toEqual(times);
    // As when the vault has another session under the same id: then no mark of the deletion is left.
    const db = new Database(path.join(config.cacheDir, "ingest.db"));
    db.prepare("UPDATE ingest_sessions SET other_at = 1, deleted = 0 WHERE id IN (?, ?)").run(id, named);
    for (const one of [id, named]) expect(store().remove(root, one, 10_000)).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM ingest_sessions WHERE id IN (?, ?)").get(id, named)).toEqual({ n: 0 });
    db.close();
    expect(saved()).toEqual(times);
    expect(store().privateSessionIds(root)).toContain("named");
    mark(false);
    expect(saved()).toEqual([]);
  });

  it("isn't looked for in a file of another program that has the same name", () => {
    const folder = path.join(home, "theirs");
    mkdirSync(folder);
    const file = path.join(folder, "ingest.db");
    const db = new Database(file);
    db.exec("CREATE TABLE ingest_sessions (root TEXT, session_id TEXT)");
    db.close();
    const before = readFileSync(file, "latin1");
    expect(privateAt(folder, root)).toEqual({ ids: [], unnamed: [] });
    expect(readFileSync(file, "latin1")).toBe(before);
    // One that is damaged is something else: it can hold private threads.
    writeFileSync(file, "no database any more");
    expect(() => privateAt(folder, root)).toThrow();
    expect(readFileSync(file, "utf8")).toBe("no database any more");
  });

  it("finds the times that an earlier version kept with the old words", () => {
    const file = path.join(home, "older.db");
    const input = ingestInputSchema.parse({ ctxfile_ingest_schema: "2", source: { harness: "codex" }, session: { summary: "Fixed the build.", thread: PRIVATE } });
    const times = [1_000, 2_000, 3_000];
    const before = new IngestStore(file);
    const ids = times.map((at) => before.ingest(root, input, at));
    before.setThreadPrivate(root, ids[0]!.threadId!, true);
    before.close();
    const db = new Database(file);
    db.exec("DROP TABLE unnamed_saves; DROP TABLE removed_saves");
    db.close();
    const now = new IngestStore(file);
    const saved = () => now.unnamedPrivateSaves(root).map(({ at }) => at);
    expect(saved()).toEqual(times);
    expect(now.remove(root, ids[0]!.id)).toBe(true);
    expect(saved()).toEqual(times);
    now.close();
  });

  it("counts the last chat before a save when none was going on, and any that doesn't say when it began", () => {
    const chat = (sessionId: string, startedAt: string | null, lastActiveAt: string | null) => ({ source: "cursor", sessionId, startedAt, lastActiveAt, turnCount: 1, digest: "" });
    const found = (chats: ReturnType<typeof chat>[]) => [...chatsOfUnnamedSaves(chats, [{ harness: "cursor", at: Date.parse("2026-01-02T12:00:00Z") }])];
    expect(found([chat("old", "2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z"), chat("last", "2026-01-02T08:00:00Z", "2026-01-02T09:00:00Z")])).toEqual(["last"]);
    expect(found([chat("unknown", null, "2026-01-05T09:00:00Z"), chat("later", "2026-01-03T08:00:00Z", null)])).toEqual(["unknown"]);
    expect(found([])).toEqual([]);
    // A new one that could have been going on doesn't bring the last one back.
    const last = chat("last", null, "2026-01-02T11:00:00Z");
    expect(found([last])).toEqual(["last"]);
    expect(found([last, chat("new", null, "2026-01-02T13:00:00Z")]).sort()).toEqual(["last", "new"]);
    expect(found([last, chat("sure", "2026-01-02T11:30:00Z", "2026-01-02T13:00:00Z")])).toEqual(["sure"]);
  });

  it("leaves out every chat when ctxfile can't tell which are private", async () => {
    writeFileSync(path.join(root, ".aider.chat.history.md"), "# aider chat started at 2026-01-01 10:00:00\n\n#### the velvet plan\n\nhello\n");
    setSessionSources(root, ["aider"], home);
    mark(false);
    const { call } = await connect("stdio");
    expect((await call("get_context")).text).toContain("velvet plan"); // now in the cache as well
    const list = vi.spyOn(store(), "privateSessionIds").mockImplementation(() => {
      throw new Error("the store is damaged");
    });
    const without = await call("get_context");
    expect(without.failed).toBe(false);
    expect(without.text).not.toMatch(/velvet plan|Ordered the cake/);
    list.mockRestore();
    expect((await call("get_context")).text).toContain("velvet plan");
  });

  it("stays out when the saved sessions can't be read", async () => {
    writeFileSync(path.join(root, ".aider.chat.history.md"), "# aider chat started at 2026-01-01 10:00:00\n\n#### the velvet plan\n\nhello\n");
    setSessionSources(root, ["aider"], home);
    const { call } = await connect("stdio");
    const [chat] = (await runtime.service.getContext("full")).sessions!.filter(({ source }) => source === "aider");
    await call("save_session", { thread: PRIVATE, session_id: chat!.sessionId, harness: "aider", summary: "The plan." });
    vi.spyOn(store(), "listPublic").mockImplementation(() => {
      throw new Error("the store is damaged");
    });
    const { failed, text } = await call("get_context");
    expect(failed).toBe(false);
    expect(text).not.toContain("velvet plan");
  });

  it("keeps the rules that were stated there on this computer", async () => {
    const here = await connect("stdio");
    await here.call("save_session", { thread: PRIVATE, session_id: "rules", summary: "Rules.", user_directives: ["Never mention candles"] });
    await here.call("save_session", { thread: "Work", session_id: "work", summary: "Rules.", user_directives: ["Always run the tests"] });
    const remote = await connect("http");
    expect((await remote.call("get_context")).text).toMatch(/pending[\\"]+:1/);
    store().memory.approveAllPending(root);
    expect((await here.call("get_context")).text).toContain("Never mention candles");
    expect((await remote.call("get_context")).text).toContain("Always run the tests");
    expect((await remote.call("get_context")).text).not.toContain("candles");
  });

  it("isn't picked up on its own, only by its name", async () => {
    const { call } = await connect("stdio");
    const assumed = await call("continue_thread");
    expect(assumed.text).toContain("Wrote the report.");
    expect(assumed.text).not.toMatch(SECRET);
    // Something like its name isn't enough.
    expect((await call("continue_thread", { thread: "party" })).text).not.toMatch(SECRET);
    expect((await call("continue_thread", { thread: "surprise party" })).text).toContain("Ordered the cake.");
    expect((await call("list_threads")).text).toContain(PRIVATE);
  });

  it("asks for a name when every thread is private", async () => {
    const { call } = await connect("stdio");
    store().setThreadPrivate(root, store().listThreads(root).find(({ title }) => title === "Work")!.id, true);
    const answer = await call("continue_thread");
    expect(answer.failed).toBe(true);
    expect(answer.text).toContain("private");
    expect(answer.text).not.toMatch(SECRET);
  });

  it("goes to no model, not even when an agent knows its name", async () => {
    const { call } = await connect("stdio");
    await call("distill_playbook");
    expect(JSON.stringify(ask.mock.calls)).toContain("Wrote the report.");
    expect(JSON.stringify(ask.mock.calls)).not.toContain("Ordered the cake.");
    ask.mockClear();
    // A part of its name finds nothing, and doesn't bring up the rest of it.
    expect((await call("distill_playbook", { thread: "party" })).text).not.toMatch(new RegExp(`${PRIVATE}|private`));
    expect(await call("distill_playbook", { thread: PRIVATE })).toEqual({ text: expect.stringContaining("is private") as string, failed: true });
    expect(ask).not.toHaveBeenCalled();
  });

  it("doesn't exist for who is connected over HTTP", async () => {
    const [task] = store().tasks.list(root);
    const { call } = await connect("http");
    for (const [name, args] of [
      ["continue_thread", {}],
      ["continue_thread", { thread: "anything" }],
      ["list_threads", {}],
      ["list_tasks", { assignee: "all" }],
      ["get_context", {}],
    ] as const) {
      const { text } = await call(name, args);
      expect(text, name).not.toMatch(SECRET);
      expect(text, name).not.toContain(PRIVATE);
      expect(text, name).not.toContain("1 task waiting");
    }
    expect(await call("continue_thread", { thread: PRIVATE })).toMatchObject({ failed: true });
    expect(await call("list_tasks", { task_id: task!.task_id })).toMatchObject({ failed: true });
    expect(await call("update_task", { task_id: task!.task_id, action: "claim" })).toMatchObject({ failed: true });
    expect(store().tasks.get(root, task!.task_id)?.state).toBe("proposed");
    // Going on in a session without saying its thread doesn't give the name away.
    const saved = await call("save_session", { continues_from: "cake", summary: "More." });
    expect(saved.failed).toBe(false);
    expect(saved.text).not.toContain(PRIVATE);
    // On this computer it all works as before.
    const here = await connect("stdio");
    expect((await here.call("list_tasks", { assignee: "all" })).text).toContain("Hide the presents");
    expect((await here.call("update_task", { task_id: task!.task_id, action: "claim" })).failed).toBe(false);
  });
});
