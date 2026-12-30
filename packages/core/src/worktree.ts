import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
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

/**
 * The project's tracked files as they are now, as a git tree, without the ones
 * that can hold secrets. It is made with a copy of the index, so what the user
 * staged stays as it is.
 */
async function treeOfChanges(top: string, changed: string[]): Promise<string> {
  const git = await quietGit(top, top);
  const index = path.resolve(top, (await git(["rev-parse", "--git-path", "index"])).trim());
  const temporary = mkdtempSync(path.join(os.tmpdir(), "ctxfile-index-"));
  try {
    const copy = path.join(temporary, "index");
    if (existsSync(index)) copyFileSync(index, copy);
    const aside = await quietGit(top, top, { GIT_INDEX_FILE: copy });
    const denied = changed.filter(isDeniedPath);
    await aside(["add", "--update", "--", ":/", ...denied.map((file) => `:(top,exclude,literal)${file}`)]);
    // One that was staged is in the copy already.
    for (const file of denied) await aside(["reset", "--quiet", "HEAD", "--", `:(top,literal)${file}`]);
    return (await aside(["write-tree"])).trim();
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

async function copyChanges(tree: string, folder: string, top: string): Promise<boolean> {
  try {
    const git = await quietGit(folder, top);
    await git(["restore", `--source=${tree}`, "--worktree", "--", ":/"]);
    // A new file would otherwise be one that git doesn't know.
    const added = names(await git(["diff", "--name-only", "--diff-filter=A", "--no-renames", "-z", "HEAD", tree]));
    for (const file of added) await git(["add", "--intent-to-add", "--", `:(top,literal)${file}`]);
    return true;
  } catch {
    return false;
  }
}

export async function createWorktree(root: string, agent: string): Promise<Worktree> {
  const here = gitIn(root);
  if (!(await works(here, "rev-parse", "--verify", "HEAD"))) throw new Error("--worktree needs a git project with at least one commit");
  const top = realPath((await here(["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, ""));
  const git = await quietGit(top, top);
  const within = path.relative(top, realPath(root)).split(path.sep).join("/");
  // Opening the whole repository instead would show the agent more than the user chose.
  if (within !== "" && !(await works(git, "cat-file", "-e", `HEAD:${within}`))) {
    throw new Error(`"${within}" isn't in the last commit, so a worktree wouldn't have it. Commit it first, or leave out --worktree`);
  }
  let n = 1;
  const at = (): { folder: string; branch: string } => ({ folder: path.join(path.dirname(top), `${path.basename(top)}-${agent}-${n}`), branch: `ctxfile/${agent}-${n}` });
  while (existsSync(at().folder) || (await works(git, "rev-parse", "--verify", "--quiet", `refs/heads/${at().branch}`))) n += 1;
  const { folder, branch } = at();

  const changed = names(await git(["diff", "--name-only", "--no-renames", "--ignore-submodules", "-z", "HEAD"]));
  const withheld = changed.filter(isDeniedPath).length;
  const untracked = names(await git(["ls-files", "--others", "--exclude-standard", "-z"])).length;
  const tree = changed.length > withheld ? await treeOfChanges(top, changed) : null;
  // The files come in a second step: settings can apply to this branch only, so git is asked again what it would start.
  await git(["worktree", "add", "--quiet", "--no-checkout", "-b", branch, folder, "HEAD"]);
  await (await quietGit(folder, top))(["reset", "--quiet", "--hard", "HEAD"]);
  const changes = tree === null ? "none" : (await copyChanges(tree, folder, top)) ? "copied" : "failed";
  return { cwd: path.join(folder, within), folder, branch, changes, untracked, withheld };
}
