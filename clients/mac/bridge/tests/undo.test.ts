import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { perform, type DesktopServices } from "../service.js";
import { changes, checkpoint, restore } from "../undo.js";

/** What others do at the same time, right after a file was copied, and how often a folder was read. */
const meanwhile = vi.hoisted(() => ({ copied: (() => undefined) as (to: string) => void, opened: (() => undefined) as (path: string) => void, reads: 0 }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, createReadStream: (path: string) => fs.createReadStream(path).once("open", () => meanwhile.opened(path)) };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    copyFile: async (from: string, to: string, mode?: number) => {
      await fs.copyFile(from, to, mode);
      meanwhile.copied(to);
    },
    readdir: (...args: Parameters<typeof fs.readdir>) => {
      meanwhile.reads += 1;
      return fs.readdir(...args);
    },
  };
});

let base: string;
let root: string;
let services: DesktopServices;
const put = (path: string, text: string | Buffer, mode = 0o644) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text, { mode });
};
const read = (path: string) => readFileSync(join(root, path), "utf8");
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, encoding: "utf8" });

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "ctxfile-undo-")));
  root = join(base, "shop");
  mkdirSync(root);
  services = { clientHome: base, cacheDir: join(base, "cache"), request: () => Promise.reject(new Error("offline")) };
});
afterEach(() => {
  meanwhile.copied = meanwhile.opened = () => undefined;
  rmSync(base, { recursive: true, force: true });
});

const take = async () => (await perform({ action: "checkpoint", root }, services)).checkpoint;
const see = (checkpoint?: string) => perform({ action: "changes", root, checkpoint }, services);
const back = (checkpoint?: string, again?: boolean) => perform({ action: "restore", root, checkpoint, ...(again ? { again } : {}) }, services);

/** What an agent might do to the project below. */
function work() {
  put("src/cart.ts", "export const total = 2;\n");
  rmSync(join(root, "old/readme.txt"));
  rmSync(join(root, "old"), { recursive: true });
  put("src/new/deep.ts", "new\n");
  chmodSync(join(root, "run.sh"), 0o755);
  rmSync(join(root, "link"));
  symlinkSync("src/new/deep.ts", join(root, "link"));
}
const everything = [
  { path: "link", kind: "changed" },
  { path: "old/readme.txt", kind: "removed" },
  { path: "run.sh", kind: "changed" },
  { path: "src/cart.ts", kind: "changed" },
  { path: "src/new/deep.ts", kind: "added" },
];
function project() {
  put("src/cart.ts", "export const total = 1;\r\n");
  put("old/readme.txt", "old\n");
  put("run.sh", "#!/bin/sh\n");
  put("logo.bin", Buffer.from([0, 255, 13, 10, 128]));
  symlinkSync("src/cart.ts", join(root, "link"));
}

describe.each([["with Git", true], ["without Git", false]])("taking back an agent's changes %s", (_, versioned) => {
  beforeEach(() => {
    project();
    if (!versioned) return;
    git("init", "-q");
    // Git would turn the line endings around, so this has to work without its help.
    put(".gitattributes", "* text=auto eol=lf\n");
    git("add", "-A");
    git("commit", "-qm", "start");
  });

  it("names what changed, puts it back exactly, and can do it again", async () => {
    const id = await take();
    work();
    expect(await see(id)).toEqual({ changes: everything, changed: 5 });
    const status = versioned ? git("status", "--porcelain") : "";
    expect(await back(id)).toEqual({ kept: [] });
    expect(read("src/cart.ts")).toBe("export const total = 1;\r\n");
    expect(read("old/readme.txt")).toBe("old\n");
    expect(statSync(join(root, "run.sh")).mode & 0o111).toBe(0);
    expect(readlinkSync(join(root, "link"))).toBe("src/cart.ts");
    expect(existsSync(join(root, "src/new"))).toBe(false);
    if (versioned) expect(git("status", "--porcelain")).toBe("");
    expect(await back(id, true)).toEqual({ kept: [] });
    expect(read("src/cart.ts")).toBe("export const total = 2;\n");
    expect(existsSync(join(root, "old"))).toBe(false);
    expect(statSync(join(root, "run.sh")).mode & 0o111).toBe(0o111);
    if (versioned) expect(git("status", "--porcelain")).toBe(status);
  });

  it("leaves alone what someone changed since", async () => {
    const id = await take();
    work();
    await see(id);
    put("src/cart.ts", "mine\n");
    put("src/new/deep.ts", "mine too\n");
    put("old/readme.txt", "back in another way\n");
    expect(await back(id)).toEqual({ kept: ["old/readme.txt", "src/cart.ts", "src/new/deep.ts"] });
    expect([read("src/cart.ts"), read("src/new/deep.ts"), read("old/readme.txt")]).toEqual(["mine\n", "mine too\n", "back in another way\n"]);
    expect(readlinkSync(join(root, "link"))).toBe("src/cart.ts");
  });

  it("isn't fooled by a file that got its old time back, and keeps nothing when nothing changed", async () => {
    const { mtime } = statSync(join(root, "src/cart.ts"));
    let id = await take();
    put("src/cart.ts", "export const total = 7;\r\n");
    utimesSync(join(root, "src/cart.ts"), mtime, mtime);
    expect((await see(id)).changes).toEqual([{ path: "src/cart.ts", kind: "changed" }]);
    id = await take();
    put("src/cart.ts", "export const total = 7;\r\n");
    expect(await see(id)).toEqual({ changes: [], changed: 0 });
    expect(readdirSync(join(base, "cache/undo"))).toHaveLength(1);
  });

  it("never copies or names files no agent may open", async () => {
    put(".env", "KEY=hunter2");
    put("deploy.pem", "hunter2");
    const id = await take();
    const found = (text: string) => spawnSync("grep", ["-rq", text, join(base, "cache/undo")]).status === 0;
    expect([found("total = 1"), found("hunter2"), found("deploy.pem")]).toEqual([true, false, false]);
    put(".env", "KEY=changed");
    expect((await see(id)).changes).toEqual([]);
  });

  it("writes nothing outside the project when a folder became a link", async () => {
    const id = await take();
    put("src/cart.ts", "changed\n");
    await see(id);
    renameSync(join(root, "src"), join(base, "elsewhere"));
    symlinkSync(join(base, "elsewhere"), join(root, "src"));
    expect(await back(id)).toEqual({ kept: ["src/cart.ts"] });
    expect(readFileSync(join(base, "elsewhere/cart.ts"), "utf8")).toBe("changed\n");
  });
});

describe("an agent that turns the project around", () => {
  it("replaces a file by a folder with its name, and a folder by a file", async () => {
    put("a", "file\n");
    put("b/c/deep.ts", "deep\n");
    const id = await take();
    rmSync(join(root, "a"));
    put("a/b/new.ts", "new\n");
    rmSync(join(root, "b"), { recursive: true });
    put("b", "now a file\n");
    expect((await see(id)).changes?.map(({ path, kind }) => path + " " + kind)).toEqual(["a removed", "a/b/new.ts added", "b added", "b/c/deep.ts removed"]);
    expect(await back(id)).toEqual({ kept: [] });
    expect([read("a"), read("b/c/deep.ts")]).toEqual(["file\n", "deep\n"]);
    expect(await back(id, true)).toEqual({ kept: [] });
    expect([read("a/b/new.ts"), read("b")]).toEqual(["new\n", "now a file\n"]);
  });

  it("keeps the old file set aside when something else is in the new folder by now", async () => {
    put("a", "file\n");
    const id = await take();
    rmSync(join(root, "a"));
    put("a/new.ts", "new\n");
    await see(id);
    put("a/mine.ts", "mine\n");
    expect(await back(id)).toEqual({ kept: ["a"] });
    expect(read("a/mine.ts")).toBe("mine\n");
  });

  it("only changes who may read a file", async () => {
    put("notes.txt", "x\n", 0o644);
    const id = await take();
    chmodSync(join(root, "notes.txt"), 0o666);
    expect(await see(id)).toEqual({ changed: 1, changes: [{ path: "notes.txt", kind: "changed" }] });
    // The user closes it by hand. Undo must not open it again.
    chmodSync(join(root, "notes.txt"), 0o600);
    expect(await back(id)).toEqual({ kept: ["notes.txt"] });
    expect(statSync(join(root, "notes.txt")).mode & 0o777).toBe(0o600);
  });

  it("puts a link in place of a folder, and nothing behind it is read or copied", async () => {
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "cart.ts"), "somebody else's\n");
    put("src/cart.ts", "ours\n");
    git("init", "-q");
    git("add", "-A");
    const id = await take();
    rmSync(join(root, "src"), { recursive: true });
    symlinkSync(outside, join(root, "src"));
    expect((await see(id)).changes).toEqual([{ path: "src", kind: "added" }, { path: "src/cart.ts", kind: "removed" }]);
    expect(spawnSync("grep", ["-rq", "somebody else", join(base, "cache/undo")]).status).toBe(1);
    expect(await back(id)).toEqual({ kept: [] });
    expect([read("src/cart.ts"), readFileSync(join(outside, "cart.ts"), "utf8")]).toEqual(["ours\n", "somebody else's\n"]);
    // The same when the link was there before.
    const before = await take();
    rmSync(join(root, "src"), { recursive: true });
    symlinkSync(outside, join(root, "src"));
    git("status");
    expect(await take()).toBeDefined();
    expect(spawnSync("grep", ["-rq", "somebody else", join(base, "cache/undo")]).status).toBe(1);
    expect(before).toBeDefined();
  });
});

const blind = (folder: string) => {
  writeFileSync(join(folder, "case"), "");
  const found = existsSync(join(folder, "CASE"));
  rmSync(join(folder, "case"));
  return found;
};
// On a Mac, and here with CASE_BLIND set to a folder on such a disk.
const place = process.env.CASE_BLIND ?? tmpdir();
it.skipIf(!blind(place)).each([[true], [false]])("follows a file whose name only changes its capitals (Git: %s)", async (versioned) => {
  rmSync(base, { recursive: true, force: true });
  base = realpathSync(mkdtempSync(join(place, "ctxfile-undo-")));
  root = join(base, "shop");
  mkdirSync(root);
  put("src/cart.ts", "ours\n");
  if (versioned) {
    git("init", "-q");
    git("add", "-A");
  }
  const id = await take();
  renameSync(join(root, "src/cart.ts"), join(root, "src/Cart.ts"));
  const { changes } = await see(id);
  expect(changes?.map(({ path, kind }) => path + " " + kind).sort()).toEqual(["src/Cart.ts added", "src/cart.ts removed"]);
  expect(await back(id)).toEqual({ kept: [] });
  expect([readdirSync(join(root, "src")), read("src/cart.ts")]).toEqual([["cart.ts"], "ours\n"]);
  expect(await back(id, true)).toEqual({ kept: [] });
  expect([readdirSync(join(root, "src")), read("src/Cart.ts")]).toEqual([["Cart.ts"], "ours\n"]);
});

it.skipIf(!blind(place)).each([[true], [false]])("follows a folder whose name only changes its capitals (Git: %s)", async (versioned) => {
  rmSync(base, { recursive: true, force: true });
  base = realpathSync(mkdtempSync(join(place, "ctxfile-undo-")));
  root = join(base, "shop");
  mkdirSync(root);
  put("src/deep/cart.ts", "ours\n");
  put("src/kept.ts", "same\n");
  // Not in any list, so it stays where it is and keeps the folder from going.
  put("src/.env", "KEY=1\n");
  if (versioned) {
    git("init", "-q");
    git("add", "-A");
  }
  const id = await take();
  renameSync(join(root, "src"), join(root, "Src"));
  put("Src/deep/cart.ts", "theirs\n");
  await see(id);
  expect(await back(id)).toEqual({ kept: [] });
  expect(readdirSync(root).filter((name) => name !== ".git")).toEqual(["src"]);
  expect([read("src/deep/cart.ts"), read("src/kept.ts"), read("src/.env")]).toEqual(["ours\n", "same\n", "KEY=1\n"]);
  expect(await back(id, true)).toEqual({ kept: [] });
  expect(readdirSync(root).filter((name) => name !== ".git")).toEqual(["Src"]);
  expect([read("Src/deep/cart.ts"), read("Src/kept.ts"), read("Src/.env")]).toEqual(["theirs\n", "same\n", "KEY=1\n"]);
});

it("sets nothing aside when Git can't tell what to leave out", async () => {
  mkdirSync(join(root, ".git"));
  put(".gitignore", "data/\n");
  put("data/customers.csv", "years of work\n");
  expect(await perform({ action: "checkpoint", root }, services)).toEqual({ error: "undo" });
  expect(readdirSync(join(base, "cache/undo"))).toEqual([]);
});

it("never takes files for new that it passed over at first", async () => {
  // Without Git, folders filled by tools are left out. With Git they belong to the project unless it ignores them.
  put("a.ts", "x\n");
  put("node_modules/lib/index.js", "years of patches\n");
  const id = await take();
  git("init", "-q");
  put("node_modules/lib/new.js", "new\n");
  expect((await see(id)).changes).toEqual([]);
  expect(await back(id)).toEqual({ error: "undo" });
  expect(read("node_modules/lib/index.js")).toBe("years of patches\n");
});

it("counts what it sets aside, and doesn't stop early because of what it leaves out", async () => {
  const store = join(base, "undo");
  for (const name of [".env", ".env.a", ".env.b", "a", "b", "c"]) put(name, "x");
  expect(await checkpoint(root, store, { files: 2, bytes: 99 })).toBeUndefined();
  const id = (await checkpoint(root, store, { files: 3, bytes: 99 }))!;
  for (const name of ["d", "e", "f", "g", "h"]) put(name, "x");
  await expect(changes(id, root, store, { files: 3, bytes: 99 })).rejects.toThrow(/Too many/);
});

it("isn't held up by a file that is written to all the time", async () => {
  put("a.ts", "x\n");
  put("server.log", "0\n");
  const script = "const fs = require('node:fs'); for (;;) fs.appendFileSync('server.log', '1\\n')";
  const writer = spawn(process.execPath, ["-e", script], { cwd: root, stdio: "ignore" });
  try {
    while (read("server.log").length < 100) await new Promise((resolve) => setTimeout(resolve, 5));
    const id = await take();
    expect(id).toBeDefined();
    put("a.ts", "y\n");
    expect((await see(id)).changes).toContainEqual({ path: "a.ts", kind: "changed" });
    const { kept } = await back(id);
    expect(kept?.every((path) => path === "server.log")).toBe(true);
    expect(read("a.ts")).toBe("x\n");
  } finally {
    writer.kill("SIGKILL");
  }
  expect(read("server.log").startsWith("0\n1\n")).toBe(true);
});

it("never replaces what someone saves while a file is made ready", async () => {
  put("a.ts", "one\n");
  put("gone.ts", "one\n");
  const id = await take();
  put("a.ts", "two\n");
  rmSync(join(root, "gone.ts"));
  expect((await see(id)).changed).toBe(2);
  meanwhile.copied = (to) => {
    if (to.includes(".ctxfile-")) for (const name of ["a.ts", "gone.ts"]) put(name, "newer\n");
  };
  expect(await back(id)).toEqual({ kept: ["a.ts", "gone.ts"] });
  expect([read("a.ts"), read("gone.ts")]).toEqual(["newer\n", "newer\n"]);
  expect(readdirSync(root).sort()).toEqual(["a.ts", "gone.ts"]);
});

it("notices a file that is replaced while it is read", async () => {
  for (const name of ["changed.ts", "removed.ts"]) put(name, "one\n");
  rmSync(join(root, "removed.ts"));
  const id = await take();
  put("changed.ts", "two\n");
  put("removed.ts", "two\n");
  expect((await see(id)).changed).toBe(2);
  let count = 0;
  meanwhile.opened = (path) => {
    // The first time everything is only compared.
    if (!path.startsWith(root) || (count += 1) <= 2) return;
    writeFileSync(join(base, "newer"), "newer\n");
    renameSync(join(base, "newer"), path);
  };
  expect(await back(id)).toEqual({ kept: ["changed.ts", "removed.ts"] });
  expect([read("changed.ts"), read("removed.ts")]).toEqual(["newer\n", "newer\n"]);
});

it("covers a repository inside the project, by its own rules", async () => {
  const start = (folder: string) => {
    execFileSync("git", ["init", "-q"], { cwd: join(root, folder) });
    execFileSync("git", ["add", "-A"], { cwd: join(root, folder) });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "start"], { cwd: join(root, folder) });
  };
  put("lib/a.ts", "one\n");
  put("lib/.gitignore", "out\n");
  put("lib/out/built.js", "built\n");
  start("lib");
  put("main.ts", "one\n");
  start(".");
  put("fresh/b.ts", "one\n");
  start("fresh");
  const id = await take();
  put("lib/a.ts", "two\n");
  put("lib/new.ts", "new\n");
  put("fresh/b.ts", "two\n");
  put("lib/out/built.js", "built again\n");
  expect((await see(id)).changes).toEqual([
    { path: "fresh/b.ts", kind: "changed" },
    { path: "lib/a.ts", kind: "changed" },
    { path: "lib/new.ts", kind: "added" },
  ]);
  expect(await back(id)).toEqual({ kept: [] });
  expect([read("lib/a.ts"), read("fresh/b.ts"), read("lib/out/built.js"), existsSync(join(root, "lib/new.ts"))]).toEqual(["one\n", "one\n", "built again\n", false]);
});

it("leaves the folders that were there, and gives those it makes again their old permissions", async () => {
  mkdirSync(join(root, "empty/deeper"), { recursive: true });
  put("private/key.txt", "x\n");
  chmodSync(join(root, "private"), 0o700);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const id = await take();
  put("empty/deeper/new.ts", "new\n");
  put("made/deep/new.ts", "new\n");
  chmodSync(join(root, "made"), 0o711);
  rmSync(join(root, "private"), { recursive: true });
  expect((await see(id)).changed).toBe(3);
  expect(await back(id)).toEqual({ kept: [] });
  expect(readdirSync(join(root, "empty/deeper"))).toEqual([]);
  expect(existsSync(join(root, "made"))).toBe(false);
  expect(statSync(join(root, "private")).mode & 0o777).toBe(0o700);
  expect(await back(id, true)).toEqual({ kept: [] });
  expect(existsSync(join(root, "private"))).toBe(false);
  expect(statSync(join(root, "made")).mode & 0o777).toBe(0o711);
});

it("doesn't put a file in the place of something that is no file", async () => {
  put("a.ts", "one\n");
  const id = await take();
  rmSync(join(root, "a.ts"));
  await see(id);
  execFileSync("mkfifo", [join(root, "a.ts")]);
  expect(await back(id)).toEqual({ kept: ["a.ts"] });
  expect(statSync(join(root, "a.ts")).isFIFO()).toBe(true);
});

it("doesn't look behind a link that took the place of a folder", async () => {
  git("init", "-q");
  put("old/a.ts", "one\n");
  put("b.ts", "one\n");
  git("add", "-A");
  rmSync(join(root, "old"), { recursive: true });
  // Reading this folder would fail, and with it everything else.
  symlinkSync("old", join(root, "old"));
  const id = await take();
  expect(id).toBeDefined();
  put("b.ts", "two\n");
  expect((await see(id)).changes).toEqual([{ path: "b.ts", kind: "changed" }]);
});

it("reads a folder once and not again for each of its files", async () => {
  for (let index = 0; index < 200; index += 1) put(`many/${index}.ts`, "x");
  meanwhile.reads = 0;
  await take();
  expect(meanwhile.reads).toBeLessThan(20);
});

it("shows no secret that is in the name of a file", async () => {
  const name = "note-sk-" + "s".repeat(30) + ".txt";
  const id = await take();
  put(name, "x\n");
  const { changes } = await see(id);
  expect(changes?.[0]?.path).toContain("[REDACTED");
  put(name, "changed again\n");
  const { kept } = await back(id);
  expect(kept?.[0]).toContain("[REDACTED");
  put(name, "x\n");
  expect(await back(id)).toEqual({ kept: [] });
  expect(existsSync(join(root, name))).toBe(false);
});

it("goes nowhere else when the project's folder becomes a link", async () => {
  put("a.ts", "x\n");
  const id = await take();
  const elsewhere = join(base, "elsewhere");
  renameSync(root, elsewhere);
  symlinkSync(elsewhere, root);
  for (const answer of [await perform({ action: "checkpoint", root }, services), await see(id), await back(id)]) expect(answer).toEqual({ error: "undo" });
});

it("doesn't copy chats that a tool keeps in the project", async () => {
  put(".aider.chat.history.md", "hello\n");
  put("a.ts", "x\n");
  const id = await take();
  expect(spawnSync("grep", ["-rq", "hello", join(base, "cache/undo")]).status).toBe(1);
  put(".aider.chat.history.md", "hello again\n");
  expect((await see(id)).changes).toEqual([]);
});

it("copies no more than its limit, before and after", async () => {
  const store = join(base, "undo");
  put("a.txt", "12345");
  expect(await checkpoint(root, store, { files: 10, bytes: 4 })).toBeUndefined();
  expect(await checkpoint(root, store, { files: 0, bytes: 99 })).toBeUndefined();
  const id = (await checkpoint(root, store, { files: 10, bytes: 10 }))!;
  put("a.txt", "x");
  put("huge.txt", "y".repeat(50));
  expect((await changes(id, root, store, { files: 10, bytes: 10 })).map(({ path }) => path)).toEqual(["a.txt", "huge.txt"]);
  expect(spawnSync("grep", ["-rq", "yyy", store]).status).toBe(1);
  expect(await restore(id, root, store)).toEqual({ kept: [], lost: [] });
  expect([read("a.txt"), existsSync(join(root, "huge.txt"))]).toEqual(["12345", false]);
  // It wasn't copied, so it can't come back, and that is said.
  expect(await restore(id, root, store, true)).toEqual({ kept: [], lost: ["huge.txt"] });
});

it("clears away only what it made", async () => {
  const store = join(base, "cache/undo");
  const id = "7e9b1c52-4c0d-4e6b-9f6a-2b1d3c4e5f60";
  const old = new Date(Date.now() - 30 * 86_400_000);
  for (const name of [id, "7e9b1c52-4c0d-4e6b-9f6a-2b1d3c4e5f61", "mine"]) {
    mkdirSync(join(store, name, "before"), { recursive: true });
    if (name !== id) writeFileSync(join(store, name, "notes.txt"), "mine");
    utimesSync(join(store, name), old, old);
  }
  await take();
  expect(existsSync(join(store, id))).toBe(false);
  expect(existsSync(join(store, "mine/notes.txt")) && existsSync(join(store, "7e9b1c52-4c0d-4e6b-9f6a-2b1d3c4e5f61/notes.txt"))).toBe(true);
  rmSync(store, { recursive: true });
  mkdirSync(join(base, "elsewhere"));
  symlinkSync(join(base, "elsewhere"), store);
  expect(await perform({ action: "checkpoint", root }, services)).toEqual({ error: "undo" });
});

it("never takes files for new that Git ignored until the agent changed .gitignore", async () => {
  git("init", "-q");
  put(".gitignore", "data/\nnotes.local\n");
  put("data/customers.csv", "years of work\n");
  put("notes.local", "mine\n");
  const id = await take();
  put(".gitignore", "");
  put("data/more.csv", "also mine\n");
  expect((await see(id)).changes).toEqual([{ path: ".gitignore", kind: "changed" }]);
  expect(await back(id)).toEqual({ kept: [] });
  expect([read("data/customers.csv"), read("notes.local"), read(".gitignore")]).toEqual(["years of work\n", "mine\n", "data/\nnotes.local\n"]);
});

it("keeps the copies private, forgets them after a week, and refuses another project", async () => {
  project();
  const id = await take();
  work();
  await see(id);
  const store = join(base, "cache/undo");
  expect(statSync(store).mode & 0o077).toBe(0);
  const other = join(base, "other");
  mkdirSync(other);
  expect(await perform({ action: "restore", root: other, checkpoint: id }, services)).toEqual({ error: "undo" });
  const week = new Date(Date.now() - 8 * 86_400_000);
  utimesSync(join(store, id!), week, week);
  await take();
  expect(await back(id)).toEqual({ error: "undo" });
  expect(read("src/cart.ts")).toBe("export const total = 2;\n");
});
