import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { perform, type DesktopServices } from "../service.js";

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
afterEach(() => rmSync(base, { recursive: true, force: true }));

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
    expect(await see(id)).toEqual({ changes: everything });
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
    expect(await see(id)).toEqual({ changes: [{ path: "src/cart.ts", kind: "changed" }] });
    id = await take();
    put("src/cart.ts", "export const total = 7;\r\n");
    expect(await see(id)).toEqual({ changes: [] });
    expect(readdirSync(join(base, "cache/undo"))).toHaveLength(1);
  });

  it("never copies or names files no agent may open", async () => {
    put(".env", "KEY=hunter2");
    put("deploy.pem", "hunter2");
    const id = await take();
    const found = (text: string) => spawnSync("grep", ["-rq", text, join(base, "cache/undo")]).status === 0;
    expect([found("total = 1"), found("hunter2"), found("deploy.pem")]).toEqual([true, false, false]);
    put(".env", "KEY=changed");
    expect(await see(id)).toEqual({ changes: [] });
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

it("never takes files for new that Git ignored until the agent changed .gitignore", async () => {
  git("init", "-q");
  put(".gitignore", "data/\nnotes.local\n");
  put("data/customers.csv", "years of work\n");
  put("notes.local", "mine\n");
  const id = await take();
  put(".gitignore", "");
  put("data/more.csv", "also mine\n");
  expect(await see(id)).toEqual({ changes: [{ path: ".gitignore", kind: "changed" }] });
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
