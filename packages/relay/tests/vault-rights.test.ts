import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createVault, deriveBlobId, encryptBlob, ingestInputSchema, IngestStore, openVaultSync, type VaultConfig } from "ctxfile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadRelayConfig } from "../src/config.js";
import { createRelayContext, startRelay, type RelayContext, type RunningRelay } from "../src/http.js";
import { APP_SCOPES, DEVICE_SCOPES, RelayDb } from "../src/store.js";
import { isThreadPrivate, loadView, unwrapDataKey, writeSession } from "../src/vault-view.js";
import { operator } from "./support/operator.js";

/** What a token may do with a vault, and how much a vault may take. */

const PASSPHRASE = "a-long-test-passphrase";
const ID = "0".repeat(32);
let dir: string;
let ctx: RelayContext;
let relay: RunningRelay;
let vault: VaultConfig;

beforeEach(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "cb-rights-"));
  ctx = createRelayContext(loadRelayConfig({ dataDir: dir, port: 0, registration: "open", maxVaultBytes: 100_000 }, {}));
  relay = await startRelay(ctx);
  vault = (
    await createVault({ relayUrl: relay.publicUrl, name: "mine", mode: "standard", passphrase: PASSPHRASE, kdf: { opsLimit: 1, memLimit: 8192 }, configPath: path.join(dir, "vault.json") })
  ).config;
});
afterEach(async () => {
  await relay.close();
  ctx.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const ask = (token: string, method: string, route: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(`${relay.publicUrl}${route}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const data = (bytes: number) => Buffer.alloc(bytes).toString("base64");
const put = (id: string, version: unknown, bytes: number) => ask(vault.token, "PUT", `/v1/blobs/${id}`, { version, data_b64: data(bytes) });

async function connected<T>(token: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: "chat", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${relay.publicUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  try {
    return await work(client);
  } finally {
    await client.close();
  }
}

/** What an app sees with this token, and why it may not look at tasks. */
const listed = (token: string): Promise<{ tools: string[]; refusal: string | null }> =>
  connected(token, async (client) => {
    const tools = (await client.listTools()).tools.map(({ name }) => name);
    const answer = await client.callTool({ name: "list_tasks", arguments: {} });
    return { tools, refusal: answer.isError ? JSON.stringify(answer.content) : null };
  });

describe("a token made for a chat app", () => {
  it("reads and saves, and can't take the vault away from its owner", async () => {
    const made = await operator("tokens", "create", "--vault", vault.vaultId, "--name", "chat", "--for", "app", "--data-dir", dir);
    const token = made.out.trim();
    expect(JSON.parse(ctx.db.resolveToken(token)!.scopes)).toEqual([...APP_SCOPES]);
    const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "chat", version: "1" } } };
    expect((await ask(token, "POST", "/mcp", initialize, { accept: "application/json, text/event-stream" })).status).toBe(200);

    const { tools } = await listed(token);
    expect(tools).toEqual(expect.arrayContaining(["list_tasks", "save_session"]));
    // Without the scopes for tasks it can't do anything with them, though it reads and saves.
    const narrow = (await operator("tokens", "create", "--vault", vault.vaultId, "--name", "chat", "--for", "app", "--scopes", "read:context,write:sessions", "--data-dir", dir)).out.trim();
    expect((await listed(narrow)).refusal).toMatch(/read:tasks/);
    expect((await listed(token)).refusal).toBeNull();

    const before = ctx.db.getVault(vault.vaultId);
    const wraps = { wrapped_passphrase_b64: "x", wrapped_recovery_b64: "y" };
    for (const [method, route, body, headers] of [
      ["DELETE", "/v1/vaults/me", undefined, { "x-ctxfile-confirm-delete": vault.vaultId }],
      ["POST", "/v1/vaults/rewrap", wraps],
      ["POST", "/v1/vaults/enroll-key", { data_key_b64: data(32) }],
      ["POST", "/v1/vaults/approver-keys", { key_id: "k", public_key_b64: "x" }],
      ["PUT", `/v1/blobs/${ID}`, { version: 1, data_b64: data(9) }],
      ["POST", "/v1/grants", { thread: "Launch" }],
      ["POST", "/v1/push/targets", { kind: "webhook", url: "https://example.com" }],
    ] as [string, string, unknown, Record<string, string>?][]) {
      const refused = await ask(token, method, route, body, headers);
      expect([route, refused.status]).toEqual([route, 403]);
      expect(await refused.text()).toContain("tokens create --for device");
    }
    expect(ctx.db.getVault(vault.vaultId)).toEqual(before);
    expect(await (await ask(token, "GET", "/v1/vaults/me")).json()).not.toHaveProperty("wrapped_passphrase_b64");
  });

  it("has to be asked for as one, so that nobody hands out the vault by mistake", async () => {
    const create = (...more: string[]) => operator("tokens", "create", "--vault", vault.vaultId, "--name", "x", ...more, "--data-dir", dir);
    for (const [more, told] of [
      [[], /--for app .* or --for device/],
      [["--for", "phone"], /--for is app or device/],
      [["--for", "device", "--scopes", "read:context"], /leave out --scopes/],
      [["--scopes", "read:context,manage:vault"], /unknown scope "manage:vault"/],
    ] as [string[], RegExp][]) {
      const refused = await create(...more);
      expect(refused).toMatchObject({ out: "", failed: true });
      expect(refused.told).toMatch(told);
    }
    const device = await create("--for", "device");
    expect(JSON.parse(ctx.db.resolveToken(device.out.trim())!.scopes)).toEqual([...DEVICE_SCOPES]);
    expect(device.told).toContain("can delete it");
    expect(JSON.parse(ctx.db.resolveToken((await create("--scopes", "read:context")).out.trim())!.scopes)).toEqual(["read:context"]);
    expect((await operator("tokens", "list", "--data-dir", dir)).out).toMatch(/vault  device  active[^]*vault  app  active/);
  });

  it("that is older than this difference goes on as before, once", async () => {
    const old = path.join(dir, "old");
    mkdirSync(old);
    const first = new RelayDb(old);
    const scopes = [["read:context", "write:sessions"], [...APP_SCOPES], ["read:context"]];
    const tokens = scopes.map((held, n) => first.createToken("v", `t${n}`, held));
    const grant = first.createToken("v", "grant:x", ["read:context", "write:sessions"], { kind: "grant" });
    first.db.pragma("user_version = 0");
    first.close();
    const held = (db: RelayDb, token: string) => (JSON.parse(db.resolveToken(token)!.scopes) as string[]).includes("manage:vault");
    const second = new RelayDb(old);
    expect([...tokens, grant].map((token) => held(second, token))).toEqual([true, true, false, false]);
    const app = second.createToken("v", "app", [...APP_SCOPES]);
    second.close();
    const third = new RelayDb(old);
    expect(held(third, app)).toBe(false);
    third.close();
  });
});

describe("a vault", () => {
  it("doesn't fill the disk for all others, and can always get smaller", async () => {
    const [a, b] = ["a".repeat(32), "b".repeat(32)];
    expect((await put(a, 1, 60_000)).status).toBe(200);
    const full = await put(b, 1, 60_000);
    expect(full.status).toBe(507);
    expect(await full.text()).toMatch(/this vault is full.*CTXFILE_RELAY_MAX_VAULT_MB/);
    expect((await put(a, 2, 90_000)).status).toBe(200);
    expect((await put(a, 3, 100_001)).status).toBe(507);
    expect((await put(a, 4, 10)).status).toBe(200);
    expect((await put(b, 2, 60_000)).status).toBe(200);
    // The count is kept up, and a write that fails doesn't change it.
    const { stored_bytes, real } = ctx.db.db
      .prepare("SELECT stored_bytes, (SELECT SUM(LENGTH(data) + 200) FROM blobs WHERE vault_id = vaults.id) AS real FROM vaults WHERE id = ?")
      .get(vault.vaultId) as { stored_bytes: number; real: number };
    expect(stored_bytes).toBe(real);
    // Empty records take room too.
    let status = 200;
    for (let n = 0; n < 110 && status === 200; n += 1) status = (await put(n.toString(16).padStart(32, "c"), 1, 390)).status;
    expect(status).toBe(507);
    expect(loadRelayConfig({ dataDir: dir }, {}).maxVaultBytes).toBe(512 * 1024 * 1024);
    expect(loadRelayConfig({ dataDir: dir }, { CTXFILE_RELAY_MAX_VAULT_MB: "0" }).maxVaultBytes).toBe(0);
    expect(() => loadRelayConfig({ dataDir: dir }, { CTXFILE_RELAY_MAX_VAULT_MB: "much" })).toThrow(/number of megabytes/);
  });

  it("that is full still takes deletions, and says how much stayed behind", async () => {
    const desk = new IngestStore(path.join(dir, "full.db"));
    const save = (id: string, thread: string, size: number) =>
      desk.ingest("/work/app", ingestInputSchema.parse({ ctxfile_ingest_schema: "2", source: { harness: "cursor" }, session: { session_id: id, summary: "s", transcript: "t".repeat(size), thread } }), Date.now(), "save_session");
    const sync = async () => (await openVaultSync(vault, PASSPHRASE, desk, "/work/app")).sync();
    const told = vi.spyOn(console, "error").mockImplementation(() => undefined);
    save("big", "One", 90_000);
    expect(await sync()).not.toHaveProperty("noRoom");
    save("next", "Two", 60_000);
    expect(await sync()).toMatchObject({ noRoom: 1 });
    // The new thread comes first, and has no room before the deletion went out.
    save("small", "Three", 100);
    expect(desk.remove("/work/app", desk.list("/work/app").find((s) => s.sessionId === "big")!.id)).toBe(true);
    expect(await sync()).not.toHaveProperty("noRoom");
    const names = (await loadView(ctx.db, ctx.keyring, ctx.db.getVault(vault.vaultId)!)).sessions.map((s) => s.sessionId).sort();
    expect(names).toEqual(["next", "small"]);
    told.mockRestore();
    desk.close();
  });

  it("that is full still takes what is small, and changes of it even longer", async () => {
    const [big, small] = ["a".repeat(32), "b".repeat(32)];
    expect((await put(big, 1, 99_800)).status).toBe(200);
    expect((await put(small, 1, 5_000)).status).toBe(507);
    // The record of a thread, for example, and then its private mark.
    expect((await put(small, 1, 300)).status).toBe(200);
    let n = 0;
    while (n < 20 && (await put(n.toString(16).padStart(32, "c"), 1, 390)).status === 200) n += 1;
    expect(n).toBe(9);
    expect((await put(small, 2, 311)).status).toBe(200);
    expect((await put(big, 2, 99_811)).status).toBe(200);
    // Not without end, though.
    let size = 311;
    while (size < 20_000 && (await put(small, size, size + 500)).status === 200) size += 500;
    expect(size).toBeLessThan(8_000);
  });

  it("says which part of a save it kept when there was no room for the rest", async () => {
    expect((await put(ID, 1, 10)).status).toBe(200);
    const [name, summary] = ["save_session", "Planned the launch."];
    // Room for the session, and not for twenty rules as well.
    ctx.db.db.prepare("UPDATE vaults SET stored_bytes = ? WHERE id = ?").run(106_250 - 3_000, vault.vaultId);
    const user_directives = Array.from({ length: 20 }, (_, n) => `Rule ${n}: always ask the team first.`);
    const saved = await connected(vault.token, (client) => client.callTool({ name, arguments: { summary, user_directives } }));
    expect(saved.isError).toBeFalsy();
    expect(JSON.stringify(saved.content)).toMatch(/Saved session.*to the vault/s);
    expect(JSON.stringify(saved.content)).toContain("not all of the user's instructions in this save were kept");
    const refused = await connected(vault.token, (client) => client.callTool({ name, arguments: { summary: summary.repeat(500) } }));
    expect(refused.isError).toBe(true);
    expect((await loadView(ctx.db, ctx.keyring, ctx.db.getVault(vault.vaultId)!)).sessions).toHaveLength(1);
  });

  it("never holds a session of a thread that it has no record of", async () => {
    const row = ctx.db.getVault(vault.vaultId)!;
    const record = await deriveBlobId(unwrapDataKey(ctx.keyring, row), "thread:new");
    const outcomes = new Set<string>();
    expect((await put(ID, 1, 10)).status).toBe(200);
    for (let room = 100; room <= 2_000; room += 100) {
      for (const { id } of ctx.db.listBlobs(row.id)) ctx.db.db.prepare("DELETE FROM blobs WHERE vault_id = ? AND id = ?").run(row.id, id);
      ctx.db.db.prepare("UPDATE vaults SET stored_bytes = ? WHERE id = ?").run(106_250 - room, row.id);
      const input = { harness: "claude", session_id: "s", door: "save_session" as const, summary: "s", key_decisions: [], files_touched: [], open_items: [], gotchas: [], artifacts: [], handoff: false, thread_title: "New" };
      const saved = await writeSession(ctx.db, ctx.keyring, row, input).then(() => true, () => false);
      expect((await loadView(ctx.db, ctx.keyring, row)).sessions).toHaveLength(saved ? 1 : 0);
      // Nor an empty thread for what couldn't be saved.
      expect(ctx.db.getBlob(row.id, record) !== null).toBe(saved);
      if (!saved) expect(ctx.db.db.prepare("SELECT stored_bytes FROM vaults WHERE id = ?").get(row.id)).toEqual({ stored_bytes: 106_250 - room });
      outcomes.add(String(saved));
    }
    expect(outcomes.size).toBe(2);
  });

  it("takes no version that nothing could follow", async () => {
    for (const version of [Number.MAX_SAFE_INTEGER, 1e300, -1, 1.5, "1", null]) expect((await put(ID, version, 9)).status).toBe(400);
    expect((await put(ID, Date.now() + 86_400_000, 9)).status).toBe(200);
  });

  it("answers a request with the wrong kinds of values, instead of failing", async () => {
    const good = { name: "x", mode: "strict", salt_b64: "c2FsdA==", wrapped_passphrase_b64: "x", wrapped_recovery_b64: "y" };
    for (const wrong of [{ name: 7 }, { salt_b64: {} }, { wrapped_passphrase_b64: ["x"] }, { wrapped_recovery_b64: "y".repeat(5_000) }, { kdf: { ops_limit: "many" } }]) {
      expect((await fetch(`${relay.publicUrl}/v1/vaults`, { method: "POST", body: JSON.stringify({ ...good, ...wrong }) })).status).toBe(400);
    }
    expect((await ask(vault.token, "POST", "/v1/vaults/rewrap", { wrapped_passphrase_b64: 1, wrapped_recovery_b64: {} })).status).toBe(400);
    expect((await ask(vault.token, "POST", "/v1/vaults/enroll-key", { data_key_b64: 5 })).status).toBe(400);
  });

  it("counts a thread as private when its record can't be read", async () => {
    const desk = new IngestStore(path.join(dir, "ingest.db"));
    const save = (id: string, thread: string) =>
      desk.ingest("/work/app", ingestInputSchema.parse({ ctxfile_ingest_schema: "2", source: { harness: "cursor" }, session: { session_id: id, summary: `about ${thread}`, thread } }), Date.now(), "save_session");
    save("a", "Website");
    save("b", "Launch");
    await (await openVaultSync(vault, PASSPHRASE, desk, "/work/app")).sync();
    desk.close();
    const row = ctx.db.getVault(vault.vaultId)!;
    const key = unwrapDataKey(ctx.keyring, row);
    const blobId = await deriveBlobId(key, "thread:launch");
    const version = ctx.db.getBlobMeta(row.id, blobId)!.version;
    const seen = async () => (await loadView(ctx.db, ctx.keyring, row)).sessions.map((s) => s.summary).sort();
    expect(await seen()).toEqual(["about Launch", "about Website"]);
    // Damaged, and from a version of ctxfile that this relay doesn't know yet.
    for (const [n, record] of [new Uint8Array(40), await encryptBlob(key, new TextEncoder().encode('{"kind":"thread","shape":"new"}'), blobId)].entries()) {
      ctx.db.putBlob(row.id, blobId, { id: blobId, version: version + n + 1, deleted: false }, record);
      expect(await seen()).toEqual(["about Website"]);
      expect(await isThreadPrivate(ctx.db, ctx.keyring, row, "Launch")).toBe(true);
    }
    expect(await isThreadPrivate(ctx.db, ctx.keyring, row, "Website")).toBe(false);
  });

  it("leaves no names behind when it is deleted", async () => {
    await ask(vault.token, "POST", "/v1/grants", { thread: "Fire Bob" });
    ctx.db.audit({ vaultId: vault.vaultId, actor: "grant:Fire Bob", action: "mcp.save_session", detail: { thread: "Fire Bob", session: "bob-1", harness: "cursor" } });
    ctx.db.audit({ vaultId: vault.vaultId, actor: "Anna's tablet", action: "blob.push", detail: { id: "0a" } });
    ctx.db.audit({ vaultId: "another", actor: "cli", action: "token.create", detail: { name: "stays" } });
    expect(ctx.db.deleteVault(vault.vaultId, "Anna's laptop")).toBe(true);
    const rows = ctx.db.auditRows(vault.vaultId);
    expect(JSON.stringify(rows)).not.toMatch(/bob|anna/i);
    expect(rows.map((r) => [r.actor, r.action])).toContainEqual(["grant", "mcp.save_session"]);
    expect(rows[0]).toMatchObject({ actor: "token", action: "vault.delete" });
    expect(ctx.db.auditRows("another")[0]!.detail).toContain("stays");
  });
});
