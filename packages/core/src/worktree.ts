import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { realPath } from "./paths.js";
import { closedGit, gitIn, type RunGit } from "./project-git.js";
import { isDeniedPath } from "./redact.js";

/**
 * A folder of its own for one agent, on a branch of its own, next to the
 * project: two agents can then work at the same time without writing over each
 * other. It is git's own worktree, made only when the user asks for it.
 */
export interface Worktree {
  /** Where the agent works; the same folder within the project as before. */
  cwd: string;
  folder: string;
  branch: string;
  /** Changes that weren't committed: taken along, none there, or they didn't fit. */
  changes: "copied" | "none" | "failed";
  /** Files git doesn't know, which stay where they are. */
  untracked: number;
  /** Changed files that can hold secrets. Their changes stay where they are. */
  withheld: number;
  /** Changed files in the rest of the repository, when the project is one folder of it. They stay too. */
  elsewhere: number;
}

/** Git here, without the project's hooks and programs, which would run before the user sees any of it. */
const quietGit = (folder: string, project: string, extra?: NodeJS.ProcessEnv): Promise<RunGit> => closedGit(gitIn(folder, { project, extra }), { userFilters: true });

async function works(git: RunGit, ...args: string[]): Promise<boolean> {
  try {
    await git(args);
    return true;
  } catch {
    return false;
  }
}

const names = (listed: string): string[] => listed.split("\0").filter(Boolean);
const list = (files: Change[]): string => files.map(({ file }) => `${file}\0`).join("");

interface Change {
  file: string;
  gone: boolean;
}

/** Tracked files that are different from this commit, staged or not. */
async function changedFiles(git: RunGit, base: string, where: string): Promise<Change[]> {
  const rows = names(await git(["diff", "--name-status", "--no-renames", "--ignore-submodules", "-z", base, "--", where]));
  return rows.flatMap((file, index) => (index % 2 === 1 ? [{ file, gone: rows[index - 1] === "D" }] : []));
}

/**
 * Puts these changes into the new folder. They go there as a git tree, made
 * with an index and a store of its own: what the user staged stays as it is,
 * and what they never committed isn't kept in their repository. Each file is
 * named by itself, since a path given as a pattern also matches what is below it.
 */
async function copyChanges(top: string, folder: string, base: string, changes: Change[]): Promise<boolean> {
  const temporary = mkdtempSync(path.join(os.tmpdir(), "ctxfile-worktree-"));
  try {
    const objects = path.resolve(top, (await gitIn(top)(["rev-parse", "--git-path", "objects"])).replace(/\r?\n$/, ""));
    const store = path.join(temporary, "objects");
    mkdirSync(store);
    // In quotes, because without them the sign between two folders could be part of one.
    const own = { GIT_OBJECT_DIRECTORY: store, GIT_ALTERNATE_OBJECT_DIRECTORIES: `"${objects.replace(/["\\]/g, "\\$&")}"` };
    const aside = await quietGit(top, top, { ...own, GIT_INDEX_FILE: path.join(temporary, "index") });
    await aside(["read-tree", base]);
    await aside(["update-index", "--force-remove", "-z", "--stdin"], list(changes.filter(({ gone }) => gone)));
    await aside(["update-index", "--add", "--remove", "--replace", "-z", "--stdin"], list(changes.filter(({ gone }) => !gone)));
    const tree = (await aside(["write-tree"])).trim();
    const there = await quietGit(folder, top, own);
    await there(["restore", `--source=${tree}`, "--worktree", "--", ":/"]);
    // A new file would otherwise be one that git doesn't know.
    const added = await there(["diff", "--name-only", "--diff-filter=A", "--no-renames", "-z", base, tree]);
    if (added !== "") await (await quietGit(folder, top))(["--literal-pathspecs", "add", "--intent-to-add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"], added);
    return true;
  } catch {
    return false;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export async function createWorktree(root: string, agent: string): Promise<Worktree> {
  const open = gitIn(root);
  // Somebody can commit at any moment, so everything below goes by this one.
  const base = (await open(["rev-parse", "--verify", "HEAD^{commit}"]).catch(() => "")).trim();
  if (base === "") throw new Error("--worktree needs a git project with at least one commit");
  const top = realPath((await open(["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, ""));
  const git = await quietGit(top, top);
  const within = path.relative(top, realPath(root)).split(path.sep).join("/");
  // Opening the whole repository instead would show the agent more than the user chose.
  if (within !== "" && !(await works(git, "cat-file", "-e", `${base}:${within}`))) {
    throw new Error(`"${within}" isn't in the last commit, so a worktree wouldn't have it. Commit it first, or leave out --worktree`);
  }
  let n = 1;
  const at = (): { folder: string; branch: string } => ({ folder: path.join(path.dirname(top), `${path.basename(top)}-${agent}-${n}`), branch: `ctxfile/${agent}-${n}` });
  while (existsSync(at().folder) || (await works(git, "rev-parse", "--verify", "--quiet", `refs/heads/${at().branch}`))) n += 1;
  const { folder, branch } = at();

  // The agent sees this folder, so work in the rest of the repository isn't put on its branch.
  const here = within === "" ? ":/" : `:(top,literal)${within}`;
  const changed = await changedFiles(git, base, here);
  const elsewhere = within === "" ? 0 : (await changedFiles(git, base, ":/")).length - changed.length;
  const taken = changed.filter(({ file }) => !isDeniedPath(file));
  const untracked = names(await git(["ls-files", "--others", "--exclude-standard", "-z", "--", here])).length;
  // The files come in a second step: settings can apply to this branch only, so git is asked again what it would start.
  await git(["worktree", "add", "--quiet", "--no-checkout", "-b", branch, folder, base]);
  await (await quietGit(folder, top))(["reset", "--quiet", "--hard", base]);
  const changes = taken.length === 0 ? "none" : (await copyChanges(top, folder, base, taken)) ? "copied" : "failed";
  return { cwd: path.join(folder, within), folder, branch, changes, untracked, withheld: changed.length - taken.length, elsewhere };
}
