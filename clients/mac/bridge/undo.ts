import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, existsSync, type Dirent } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, readdir, readFile, readlink, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { CLOSED_GIT_ENV, closedGit, toolChatsIn, type RunGit } from "ctxfile";
import { z } from "zod";
import { generated, isSecret } from "./protection.js";

/**
 * Takes back what changed in a project while an agent worked. Before the agent starts, every file is set
 * aside in the user's ctxfile folder. Afterwards only the ones that changed are kept, for a week. The
 * project's Git data stays as it is. Left out are files that Git ignores, files no agent may open, and chats
 * that a tool keeps in the project.
 */

/** For all files at the start, and again for what was added or changed by the end. */
const LIMITS = { files: 30_000, bytes: 500_000_000 };
export type Limits = typeof LIMITS;
const DAY = 86_400_000;

const file = z.object({ mode: z.number(), size: z.number(), changed: z.number(), inode: z.number(), link: z.string().optional(), copy: z.string().optional(), hash: z.string().optional() });
type File = z.infer<typeof file>;
const change = z.object({ path: z.string(), before: file.optional(), after: file.optional() });
type Change = z.infer<typeof change>;
/** Folders that hold these files, with who may open them. */
const folderModes = z.record(z.string(), z.number());
const taken = z.object({ root: z.string(), at: z.number(), files: z.record(z.string(), file), folders: folderModes, ignored: z.array(z.string()) });
/** `made` came about while the agent worked, and `gone` went away. Any other folder stays, also when it is empty. */
const kept = z.object({ root: z.string(), changes: z.array(change), folders: folderModes, made: z.array(z.string()), gone: z.array(z.string()) });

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

/** Names are compared the way they are written. Only accents can be stored in two ways, and Git tells the other one. */
const written = (name: string) => name.normalize("NFC");

/**
 * What is really in the project's folders. A path alone doesn't tell: a folder on the way can be a link to
 * somewhere else, and a Mac also finds "Cart.ts" under the name "cart.ts".
 */
class Folders {
  private readonly seen = new Map<string, Promise<Map<string, Dirent>>>();
  constructor(private readonly root: string) {}

  private list(folder: string) {
    let entries = this.seen.get(folder);
    if (!entries) {
      entries = unlessGone(readdir(join(this.root, folder), { withFileTypes: true })).then((found) => new Map((found ?? []).map((entry) => [written(entry.name), entry])));
      this.seen.set(folder, entries);
    }
    return entries;
  }

  /** The path with the capitals it has on disk; as it is where they make a difference, or when nothing is there. */
  async spelling(path: string): Promise<string> {
    let folder = "";
    for (const name of path.split("/")) {
      // Behind a link is somewhere else, and not even the names there are looked at.
      if (folder !== "" && !(await this.entry(folder))?.isDirectory()) return path;
      const entries = await this.list(folder);
      let real = name;
      if (!entries.has(written(name))) {
        const other = [...entries.values()].find((entry) => written(entry.name).toLowerCase() === written(name).toLowerCase());
        if (!other || !existsSync(join(this.root, folder, name))) return path;
        real = other.name;
      }
      folder = folder ? folder + "/" + real : real;
    }
    return folder;
  }

  async entry(path: string): Promise<Dirent | undefined> {
    const names = path.split("/");
    let folder = "";
    for (const [index, name] of names.entries()) {
      const entry = (await this.list(folder)).get(written(name));
      if (index === names.length - 1) return entry;
      if (!entry?.isDirectory()) return;
      folder = folder ? folder + "/" + name : name;
    }
    return;
  }

  /** The file or link at this path, or nothing: also for a folder, and for what only seems to be in the project. */
  async file(path: string): Promise<File | undefined> {
    const entry = await this.entry(path);
    if (!entry || !(entry.isFile() || entry.isSymbolicLink())) return;
    const place = join(this.root, path);
    const info = await unlessGone(lstat(place));
    if (!info || !(info.isFile() || info.isSymbolicLink())) return;
    const link = info.isSymbolicLink() ? await unlessGone(readlink(place)) : undefined;
    return { mode: info.mode & 0o777, size: info.size, changed: info.ctimeMs, inode: info.ino, ...(link === undefined ? {} : { link }) };
  }
}

const inGit = (root: string): boolean => existsSync(join(root, ".git")) || (dirname(root) !== root && inGit(dirname(root)));
const git = (root: string): RunGit => (args) =>
  new Promise((resolve, reject) => {
    const env = { PATH: "/usr/bin:/bin", HOME: process.env.HOME, ...CLOSED_GIT_ENV };
    execFile("/usr/bin/git", args, { cwd: root, timeout: 30_000, maxBuffer: 64 * 1024 * 1024, env }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });

/** What no agent may open, and chats that a tool keeps in the project. Those go on while an agent works. */
function leftOut(root: string): (path: string) => boolean {
  const isChat = toolChatsIn(root);
  return (path) => isChat(path) || path.split("/").some(isSecret);
}

/** Goes through the folders where there is no Git, and notes what it passes over. Ends as soon as there are more files than `most`. */
async function walk(root: string, most: number, isLeftOut = leftOut(root), folder = "", found: Listing = { paths: [], ignored: [] }): Promise<Listing> {
  for (const entry of (await unlessGone(readdir(join(root, folder), { withFileTypes: true }))) ?? []) {
    const path = folder ? folder + "/" + entry.name : entry.name;
    if (found.paths.length > most) break;
    if (isLeftOut(path)) continue;
    if (!entry.isDirectory()) found.paths.push(path);
    else if (generated.has(entry.name)) found.ignored.push(path + "/");
    else await walk(root, most, isLeftOut, path, found);
  }
  return found;
}

interface Listing {
  paths: string[];
  /** What was there and isn't set aside. Folders end with a slash. */
  ignored: string[];
}

/**
 * Paths in the project, and what Git ignores there. When Git can't tell, this fails: going through the folders
 * instead would set aside what the user told Git to leave out.
 */
async function listed(root: string, most: number): Promise<Listing> {
  if (!inGit(root)) return walk(root, most);
  const isLeftOut = leftOut(root);
  const names = (paths: string[]) => [...new Set(paths)].filter((path) => !isLeftOut(path));
  const run = await closedGit(git(root));
  const list = async (...kinds: string[]) => (await run(["ls-files", "-z", "--exclude-standard", "--others", ...kinds])).split("\0").filter(Boolean);
  const [paths, ignored] = await Promise.all([list("--cached"), list("--ignored", "--directory")]);
  const found: Listing = { paths: [], ignored };
  for (const path of names(await spelled(root, paths.map((name) => name.replace(/\/$/, ""))))) {
    // Of a repository in this one, a submodule for example, Git only names the folder. Agents can work in there as well.
    if (!existsSync(join(root, path, ".git")) || !(await unlessGone(lstat(join(root, path))))?.isDirectory()) found.paths.push(path);
    else {
      const inner = await listed(join(root, path), most);
      found.paths.push(...inner.paths.map((name) => path + "/" + name));
      found.ignored.push(...inner.ignored.map((name) => path + "/" + name));
    }
    if (found.paths.length > most) break;
  }
  return found;
}

/** On a Mac, Git goes on calling a file "cart.ts" after someone renamed it to "Cart.ts". */
async function spelled(root: string, paths: string[]): Promise<string[]> {
  const folders = new Folders(root);
  const found: string[] = [];
  await each(paths, async (path) => void found.push(await folders.spelling(path)));
  return found;
}

/** Exact copies. On the Mac's file system they take no space until one side changes. */
const duplicate = (from: string, to: string) => copyFile(from, to, constants.COPYFILE_FICLONE);

/** How often to try again with a file that someone is saving right now. */
const TRIES = 3;

/**
 * A copy of just this file of the project. Copying follows links, and someone can put one in its place at any
 * moment, so afterwards it has to be the very same file still, or the copy goes. False when it changed.
 */
async function setAside(root: string, path: string, seen: File, to: string): Promise<boolean> {
  const copied = await unlessGone(duplicate(join(root, path), to).then(() => true));
  const now = await unlessGone(lstat(join(root, path)));
  if (copied && now?.isFile() && now.ino === seen.inode && now.ctimeMs === seen.changed && now.size === seen.size) return true;
  await rm(to, { force: true });
  return false;
}

/** Whether two names differ only in their capitals, which are the same place on a Mac. */
const alike = (one: string, other: string) => written(one).toLowerCase() === written(other).toLowerCase();

/** The folders on the way to a file, the outermost first. */
const above = (path: string) => path.split("/").slice(0, -1).map((_, index, names) => names.slice(0, index + 1).join("/"));

const place = (store: string, id: string) => join(store, id.toLowerCase());
const CONTENTS = new Set(["before", "after", "taken.json", "changes.json"]);

/**
 * What nobody will take back any more, and what was left when the app was closed in the middle of it. Only
 * folders that ctxfile made: anything else in there stays, however old it is.
 */
async function tidy(store: string, now = Date.now()) {
  for (const entry of await readdir(store, { withFileTypes: true })) {
    if (!entry.isDirectory() || !z.uuid().safeParse(entry.name).success) continue;
    const folder = join(store, entry.name);
    const inside = (await unlessGone(readdir(folder))) ?? [];
    const info = await unlessGone(lstat(folder));
    const days = inside.includes("changes.json") ? 7 : 1;
    if (info && now - info.mtimeMs > days * DAY && inside.every((name) => CONTENTS.has(name))) await rm(folder, { recursive: true, force: true });
  }
}

/** Sets the project's files aside. Returns nothing when there are too many; any other trouble is an error. */
export async function checkpoint(root: string, store: string, limits: Limits = LIMITS): Promise<string | undefined> {
  await mkdir(store, { recursive: true, mode: 0o700 });
  if (!(await lstat(store)).isDirectory()) throw new Error("The folder for undo is a link");
  await tidy(store);
  const { paths, ignored } = await listed(root, limits.files);
  if (paths.length > limits.files) return;
  const folders = new Folders(root);
  const files: Record<string, File> = {};
  let bytes = 0;
  await each(paths, async (path) => {
    const found = await folders.file(path);
    if (!found) return;
    files[path] = found;
    if (found.link === undefined) bytes += found.size;
  });
  if (bytes > limits.bytes) return;
  const id = randomUUID();
  const folder = place(store, id);
  await mkdir(join(folder, "before"), { recursive: true, mode: 0o700 });
  // The disk's own time, which is not exactly the clock's.
  const at = (await lstat(folder)).birthtimeMs;
  try {
    await each(Object.entries(files).entries(), async ([index, [path, item]]) => {
      if (item.link !== undefined) return;
      const copy = "before/" + index;
      let found: File | undefined = item;
      for (let tries = 0; found && tries < TRIES; tries += 1) {
        if (found.link !== undefined || (await setAside(root, path, found, join(folder, copy)))) {
          files[path] = found.link === undefined ? { ...found, copy } : found;
          return;
        }
        found = await new Folders(root).file(path);
      }
      delete files[path];
      // Something writes to it all the time, like to a log. It was there, so it must not count as new later.
      if (found) ignored.push(path);
    });
    const modes: Record<string, number> = {};
    await each(new Set(Object.keys(files).flatMap(above)), async (name) => {
      const info = await unlessGone(lstat(join(root, name)));
      if (info?.isDirectory()) modes[name] = info.mode & 0o777;
    });
    await writeFile(join(folder, "taken.json"), JSON.stringify({ root, at, files, folders: modes, ignored }), { mode: 0o600 });
    return id;
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

const same = (a: File | undefined, b: File | undefined) => (!a || !b ? a === b : a.link === b.link && a.hash === b.hash && (a.link !== undefined || a.mode === b.mode));

/** What changed since, by content and permissions. Keeps only the copies that this needs. */
export async function changes(id: string, root: string, store: string, limits: Limits = LIMITS): Promise<FileChange[]> {
  const folder = place(store, id);
  const { root: whose, at, files, folders: modes, ignored } = taken.parse(JSON.parse(await readFile(join(folder, "taken.json"), "utf8")));
  if (whose !== root) throw new Error("Another project");
  const found: Change[] = [];
  await mkdir(join(folder, "after"), { recursive: true, mode: 0o700 });
  const folders = new Folders(root);
  // Once an agent edits .gitignore, files show up that were there all along. They are not new, and must never be removed.
  const old = (path: string) => ignored.some((item) => path === item || (item.endsWith("/") && path.startsWith(item)));
  const most = limits.files + Object.keys(files).length;
  const { paths } = await listed(root, most);
  // A list that ends early would make files look removed that are there.
  if (paths.length > most) throw new Error("Too many files to compare");
  let [count, bytes] = [0, 0];
  await each(new Set([...Object.keys(files), ...paths]), async (path) => {
    const before = files[path];
    if (!before && old(path)) return;
    let after = await folders.file(path);
    if (before && after && before.inode === after.inode && before.changed === after.changed && before.size === after.size && before.mode === after.mode) return;
    if (before?.copy) before.hash = await hashOf(join(folder, before.copy));
    if (after && after.link === undefined) {
      // An agent can fill the disk. Beyond the limit a file is only recognized again, so it can be undone but not redone.
      const fits = count < limits.files && bytes + after.size <= limits.bytes;
      const copy = "after/" + count++;
      if (fits) bytes += after.size;
      let isCopied = false;
      for (let tries = 0; fits && !isCopied && after && after.link === undefined && tries < TRIES; tries += 1) {
        isCopied = await setAside(root, path, after, join(folder, copy));
        if (!isCopied) after = await new Folders(root).file(path);
      }
      if (after && after.link === undefined) {
        // One that is still being written to matches nothing later on, so undo leaves it alone and names it.
        const hash = isCopied ? await hashOf(join(folder, copy)) : fits ? "changing" : await unlessGone(hashOf(join(root, path)));
        if (hash === undefined) return;
        after = { ...after, hash, ...(isCopied ? { copy } : {}) };
      }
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
  const [made, gone]: [string[], string[]] = [[], []];
  const older = Object.keys(modes);
  /** By its exact name: a Mac also finds "Src" under the name "src". */
  const isThere = async (name: string) => !!(await folders.entry(name))?.isDirectory();
  await each(new Set(found.flatMap(({ path }) => above(path))), async (name) => {
    const [info, isHere] = [await unlessGone(lstat(join(root, name))), await isThere(name)];
    if (!isHere || !info) return void (older.includes(name) && gone.push(name));
    if (older.includes(name)) return;
    modes[name] = info.mode & 0o777;
    const former = older.find((other) => alike(other, name));
    // An empty folder isn't in any list of files, but it is older than the agent's work. One that only got other capitals is, too.
    if (info.birthtimeMs >= at || (former !== undefined && !(await isThere(former)))) made.push(name);
  });
  await writeFile(join(folder, "changes.json"), JSON.stringify({ root, changes: found, folders: modes, made, gone }), { mode: 0o600 });
  await rm(join(folder, "taken.json"), { force: true });
  return found.map(({ path, before, after }) => ({ path, kind: !before ? "added" : !after ? "removed" : "changed" }));
}

/** Whether a file can be written here: every folder on the way is a real one, or not there yet. */
async function open(root: string, path: string, folders: Folders): Promise<boolean> {
  const names = path.split("/");
  for (let depth = 1; depth < names.length; depth += 1) {
    const entry = await folders.entry(names.slice(0, depth).join("/"));
    if (!entry) return !existsSync(join(root, ...names.slice(0, depth)));
    if (!entry.isDirectory()) return false;
  }
  return true;
}

/** For what must never replace something else. False when there is something. */
async function unlessTaken(work: Promise<void>): Promise<boolean> {
  try {
    await work;
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
    throw error;
  }
}

/** Gives a file its name where nothing is. Some disks have no second names for files, and there it is moved. */
async function named(draft: string, target: string): Promise<boolean> {
  try {
    return await unlessTaken(link(draft, target));
  } catch {
    if (existsSync(target)) return false;
    await rename(draft, target);
    return true;
  }
}

/**
 * Puts the files back as they were before the agent, or with `again` as it had left them. Those that stay as
 * they are now: `kept` were changed by someone since, and of `lost` there is no copy.
 */
export async function restore(id: string, root: string, store: string, again = false): Promise<{ kept: string[]; lost: string[] }> {
  const folder = place(store, id);
  const { root: whose, changes: all, folders: modes, made, gone } = kept.parse(JSON.parse(await readFile(join(folder, "changes.json"), "utf8")));
  if (whose !== root) throw new Error("Another project");
  const [changed, lost]: [string[], string[]] = [[], []];
  const current = async (path: string, folders = new Folders(root)): Promise<File | undefined> => {
    const now = await folders.file(path);
    if (!now || now.link !== undefined) return now;
    const hash = await unlessGone(hashOf(join(root, path)));
    const still = await unlessGone(lstat(join(root, path)));
    // Reading a large file takes a while. Without a hash it is like none that was kept.
    return hash !== undefined && still?.ino === now.inode && still.ctimeMs === now.changed ? { ...now, hash } : now;
  };
  const work: { path: string; from?: File; to?: File }[] = [];
  // Everything is compared before anything moves, and each file once more right before it does.
  const asFound = new Folders(root);
  for (const { path, before, after } of all) {
    const [from, to] = again ? [before, after] : [after, before];
    const now = await current(path, asFound);
    if (same(now, to)) continue;
    if (!same(now, from)) changed.push(path);
    else if (to && to.link === undefined && to.copy === undefined) lost.push(path);
    else work.push({ path, from, to });
  }
  // Files go first and the deepest of them before all: a file can be in the way of a folder with its name, or the other way round.
  const passing = new Set(again ? gone : made);
  for (const { path, from } of work.filter((item) => !item.to).sort((a, b) => b.path.length - a.path.length)) {
    const folders = new Folders(root);
    if (!(await open(root, path, folders)) || !same(await current(path, folders), from)) {
      changed.push(path);
      continue;
    }
    await rm(join(root, path), { force: true });
    for (const name of above(path).reverse()) {
      // Only what came with the change goes with it, and only when it is empty.
      if (!passing.has(name) || !(await rmdir(join(root, name)).then(() => true, () => false))) break;
    }
  }
  // A folder that still holds something Git ignores can't go. When only its capitals changed, it gets the old ones back.
  for (const name of (again ? made : gone).sort((a, b) => a.length - b.length)) {
    const folders = new Folders(root);
    const now = await folders.spelling(name);
    if (now !== name && alike(now, name) && passing.has(now) && (await open(root, name, folders))) await rename(join(root, now), join(root, name));
  }
  const opened: string[] = [];
  /** False when something else is there by now. */
  const write = async (path: string, from: File | undefined, to: File): Promise<boolean> => {
    const folders = new Folders(root);
    if (!(await open(root, path, folders))) return false;
    const there = await folders.entry(path);
    // On a Mac another spelling of the name is the same place, and that file isn't the one that was compared.
    if (there ? !(there.isFile() || there.isSymbolicLink()) : existsSync(join(root, path))) return false;
    for (const name of above(path)) if (await unlessTaken(mkdir(join(root, name), { mode: 0o700 }))) opened.push(name);
    const target = join(root, path);
    // Written next to it first, so the file is never there by half.
    const draft = join(dirname(target), ".ctxfile-" + randomUUID() + "-" + basename(target).slice(0, 40));
    try {
      if (to.link !== undefined) await symlink(to.link, draft);
      else {
        await duplicate(join(folder, to.copy!), draft);
        await chmod(draft, to.mode);
      }
      // Making it ready can take a while, and someone may have saved the file by now.
      if (!same(await current(path), from)) return false;
      if (from) await rename(draft, target);
      else return await (to.link === undefined ? named(draft, target) : unlessTaken(symlink(to.link, target)));
      return true;
    } finally {
      await rm(draft, { force: true });
    }
  };
  try {
    for (const { path, from, to } of work) if (to && !(await write(path, from, to))) changed.push(path);
  } finally {
    // Not before everything is in there, since a folder can be closed to its owner as well.
    for (const name of opened.reverse()) await unlessGone(chmod(join(root, name), modes[name] ?? 0o755));
  }
  const inOrder = (paths: string[]) => paths.sort((a, b) => a.localeCompare(b));
  return { kept: inOrder(changed), lost: inOrder(lost) };
}
