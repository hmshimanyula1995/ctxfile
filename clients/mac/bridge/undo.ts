import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, existsSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { CLOSED_GIT_ENV, closedGit, type RunGit } from "ctxfile";
import { z } from "zod";
import { generated, isSecret } from "./protection.js";

/**
 * Takes back what an agent changed in a project. Before the agent starts, every file is set aside in the
 * user's ctxfile folder. Afterwards only the ones that changed are kept, for a week. The project and its
 * Git data stay as they are. Files that Git ignores and files no agent may open are left out.
 */

const [MOST_FILES, MOST_BYTES] = [30_000, 500_000_000];
const DAY = 86_400_000;

const file = z.object({ mode: z.number(), size: z.number(), changed: z.number(), link: z.string().optional(), copy: z.string().optional(), hash: z.string().optional() });
type File = z.infer<typeof file>;
const change = z.object({ path: z.string(), before: file.optional(), after: file.optional() });
type Change = z.infer<typeof change>;
const taken = z.object({ root: z.string(), files: z.record(z.string(), file), ignored: z.array(z.string()) });
const kept = z.object({ root: z.string(), changes: z.array(change) });

export type FileChange = { path: string; kind: "added" | "changed" | "removed" };

/** The user may be working in the same folder, so files come and go at any time. */
const absent = (error: unknown) => error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
async function unlessGone<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    if (absent(error)) return;
    throw error;
  }
}

/** A few at a time: one by one takes long, and all at once opens too many files. */
async function each<T>(items: Iterable<T>, work: (item: T) => Promise<void>) {
  const queue = [...items].reverse();
  const worker = async () => {
    for (let item = queue.pop(); item !== undefined; item = queue.pop()) await work(item);
  };
  await Promise.all(Array.from({ length: 24 }, worker));
}

async function hashOf(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

const inGit = (root: string): boolean => existsSync(join(root, ".git")) || (dirname(root) !== root && inGit(dirname(root)));
const git = (root: string): RunGit => (args) =>
  new Promise((resolve, reject) => {
    const env = { PATH: "/usr/bin:/bin", HOME: process.env.HOME, ...CLOSED_GIT_ENV };
    execFile("/usr/bin/git", args, { cwd: root, timeout: 30_000, maxBuffer: 64 * 1024 * 1024, env }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });

async function walk(root: string, folder = "", found: string[] = []): Promise<string[]> {
  for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
    const path = folder ? folder + "/" + entry.name : entry.name;
    if (found.length > MOST_FILES) break;
    if (!entry.isDirectory()) found.push(path);
    else if (!generated.has(entry.name) && !isSecret(entry.name)) await walk(root, path, found);
  }
  return found;
}

/** Paths in the project, without links to follow, and what Git ignores there. Git knows best what belongs to it. */
async function listed(root: string): Promise<{ paths: string[]; ignored: string[] }> {
  let paths: string[] | undefined;
  let ignored: string[] = [];
  if (inGit(root)) {
    try {
      const run = await closedGit(git(root));
      const list = async (...kinds: string[]) => (await run(["ls-files", "-z", "--exclude-standard", "--others", ...kinds])).split("\0").filter(Boolean);
      [paths, ignored] = await Promise.all([list("--cached"), list("--ignored", "--directory")]);
    } catch {
      console.error("Git can’t list this project");
    }
  }
  return { paths: [...new Set(paths ?? (await walk(root)))].filter((path) => !path.split("/").some(isSecret)), ignored };
}

async function look(path: string): Promise<File | undefined> {
  const info = await unlessGone(lstat(path));
  if (!info || !(info.isFile() || info.isSymbolicLink())) return;
  const link = info.isSymbolicLink() ? await unlessGone(readlink(path)) : undefined;
  return { mode: info.mode & 0o777, size: info.size, changed: info.ctimeMs, ...(link === undefined ? {} : { link }) };
}

/** Exact copies. On the Mac's file system they take no space until one side changes. */
const duplicate = (from: string, to: string) => copyFile(from, to, constants.COPYFILE_FICLONE);
const place = (store: string, id: string) => join(store, id.toLowerCase());

/** What nobody will take back any more, and what was left when the app was closed in the middle of it. */
async function tidy(store: string, now = Date.now()) {
  for (const name of (await unlessGone(readdir(store))) ?? []) {
    const info = await unlessGone(stat(join(store, name)));
    const done = existsSync(join(store, name, "changes.json"));
    if (info && now - info.mtimeMs > (done ? 7 : 1) * DAY) await rm(join(store, name), { recursive: true, force: true });
  }
}

/** Sets the project's files aside. Returns nothing when there are too many, so the user can be told. */
export async function checkpoint(root: string, store: string): Promise<string | undefined> {
  await mkdir(store, { recursive: true, mode: 0o700 });
  await tidy(store);
  const { paths, ignored } = await listed(root);
  if (paths.length > MOST_FILES) return;
  const files: Record<string, File> = {};
  let bytes = 0;
  await each(paths, async (path) => {
    const found = await look(join(root, path));
    if (!found) return;
    files[path] = found;
    if (found.link === undefined) bytes += found.size;
  });
  if (bytes > MOST_BYTES) return;
  const id = randomUUID();
  const folder = place(store, id);
  await mkdir(join(folder, "before"), { recursive: true, mode: 0o700 });
  try {
    await each(Object.entries(files).entries(), async ([index, [path, item]]) => {
      if (item.link !== undefined) return;
      item.copy = "before/" + index;
      if ((await unlessGone(duplicate(join(root, path), join(folder, item.copy)).then(() => true))) === undefined) delete files[path];
    });
    await writeFile(join(folder, "taken.json"), JSON.stringify({ root, files, ignored }), { mode: 0o600 });
    return id;
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

const same = (a: File | undefined, b: File | undefined) => (!a || !b ? a === b : a.link === b.link && a.hash === b.hash && (a.link !== undefined || (a.mode & 0o111) === (b.mode & 0o111)));

/** What changed since, by content. Keeps only the copies that this needs. */
export async function changes(id: string, root: string, store: string): Promise<FileChange[]> {
  const folder = place(store, id);
  const { root: whose, files, ignored } = taken.parse(JSON.parse(await readFile(join(folder, "taken.json"), "utf8")));
  if (whose !== root) throw new Error("Another project");
  const found: Change[] = [];
  await mkdir(join(folder, "after"), { recursive: true, mode: 0o700 });
  let count = 0;
  // Once an agent edits .gitignore, files show up that were there all along. They are not new, and must never be removed.
  const old = (path: string) => ignored.some((item) => path === item || (item.endsWith("/") && path.startsWith(item)));
  const { paths } = await listed(root);
  await each(new Set([...Object.keys(files), ...paths]), async (path) => {
    const before = files[path];
    if (!before && old(path)) return;
    const after = await look(join(root, path));
    if (before && after && before.changed === after.changed && before.size === after.size) return;
    if (before?.copy) before.hash = await hashOf(join(folder, before.copy));
    if (after && after.link === undefined) {
      const copy = "after/" + count++;
      if ((await unlessGone(duplicate(join(root, path), join(folder, copy)).then(() => true))) === undefined) return;
      Object.assign(after, { copy, hash: await hashOf(join(folder, copy)) });
    }
    if (!same(before, after)) found.push({ path, before, after });
  });
  found.sort((a, b) => a.path.localeCompare(b.path));
  if (found.length === 0) {
    await rm(folder, { recursive: true, force: true });
    return [];
  }
  const needed = new Set(found.flatMap(({ before, after }) => [before?.copy, after?.copy]));
  for (const side of ["before", "after"]) {
    await each(await readdir(join(folder, side)), async (name) => {
      if (!needed.has(side + "/" + name)) await rm(join(folder, side, name), { force: true });
    });
  }
  await writeFile(join(folder, "changes.json"), JSON.stringify({ root, changes: found }), { mode: 0o600 });
  await rm(join(folder, "taken.json"), { force: true });
  return found.map(({ path, before, after }) => ({ path, kind: !before ? "added" : !after ? "removed" : "changed" }));
}

async function current(path: string): Promise<File | undefined> {
  const found = await look(path);
  if (found && found.link === undefined) found.hash = await unlessGone(hashOf(path));
  return found;
}

/** Whether a path is still in the project. A folder on the way could have become a link to somewhere else. */
async function inside(root: string, path: string): Promise<boolean> {
  let folder = dirname(join(root, path));
  while (!existsSync(folder)) folder = dirname(folder);
  return (await realpath(folder)) === (await realpath(root)) + folder.slice(root.length);
}

async function write(target: string, wanted: File, folder: string) {
  await mkdir(dirname(target), { recursive: true });
  // Written next to it first, so the file is never there by half.
  const draft = join(dirname(target), ".ctxfile-" + randomUUID() + "-" + basename(target).slice(0, 40));
  try {
    if (wanted.link !== undefined) await symlink(wanted.link, draft);
    else {
      await duplicate(join(folder, wanted.copy!), draft);
      await chmod(draft, wanted.mode);
    }
    await rename(draft, target);
  } finally {
    await rm(draft, { force: true });
  }
}

/** Removes folders that the last file left empty. */
async function sweep(root: string, folder: string) {
  while (folder !== root && folder.startsWith(root + sep)) {
    try {
      await rmdir(folder);
    } catch {
      return;
    }
    folder = dirname(folder);
  }
}

/**
 * Puts the files back as they were before the agent, or with `again` as it had left them. A file that
 * someone changed since stays as it is now, and is named in the result.
 */
export async function restore(id: string, root: string, store: string, again = false): Promise<string[]> {
  const folder = place(store, id);
  const { root: whose, changes: all } = kept.parse(JSON.parse(await readFile(join(folder, "changes.json"), "utf8")));
  if (whose !== root) throw new Error("Another project");
  const left: string[] = [];
  for (const { path, before, after } of all) {
    const [from, to] = again ? [before, after] : [after, before];
    const target = join(root, path);
    const now = await current(target);
    if (same(now, to)) continue;
    if (!same(now, from) || (!now && existsSync(target)) || !(await inside(root, path))) left.push(path);
    else if (to) await write(target, to, folder);
    else {
      await rm(target, { force: true });
      await sweep(root, dirname(target));
    }
  }
  return left;
}
