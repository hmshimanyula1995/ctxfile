import { existsSync, mkdtempSync, rmSync } from "node:fs";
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

/** Tracked files that are different from the last commit, staged or not. */
async function changedFiles(git: RunGit, where: string): Promise<Change[]> {
  const rows = names(await git(["diff", "--name-status", "--no-renames", "--ignore-submodules", "-z", "HEAD", "--", where]));
  return rows.flatMap((file, index) => (index % 2 === 1 ? [{ file, gone: rows[index - 1] === "D" }] : []));
}

/**
 * The last commit with these changes, as a git tree. It is made with an index
 * of its own, so what the user staged stays as it is. Each file is named by
 * itself: a path given as a pattern would also match what is below it.
 */
async function treeOf(top: string, changes: Change[]): Promise<string> {
  const temporary = mkdtempSync(path.join(os.tmpdir(), "ctxfile-index-"));
  try {
    const aside = await quietGit(top, top, { GIT_INDEX_FILE: path.join(temporary, "index") });
    await aside(["read-tree", "HEAD"]);
    await aside(["update-index", "--force-remove", "-z", "--stdin"], list(changes.filter(({ gone }) => gone)));
    await aside(["update-index", "--add", "--remove", "--replace", "-z", "--stdin"], list(changes.filter(({ gone }) => !gone)));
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
    const added = await git(["diff", "--name-only", "--diff-filter=A", "--no-renames", "-z", "HEAD", tree]);
    if (added !== "") await git(["--literal-pathspecs", "add", "--intent-to-add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"], added);
    return true;
  } catch {
    return false;
  }
}

export async function createWorktree(root: string, agent: string): Promise<Worktree> {
  const open = gitIn(root);
  if (!(await works(open, "rev-parse", "--verify", "HEAD"))) throw new Error("--worktree needs a git project with at least one commit");
  const top = realPath((await open(["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, ""));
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

  // The agent sees this folder, so work in the rest of the repository isn't put on its branch.
  const here = within === "" ? ":/" : `:(top,literal)${within}`;
  const changed = await changedFiles(git, here);
  const elsewhere = within === "" ? 0 : (await changedFiles(git, ":/")).length - changed.length;
  const taken = changed.filter(({ file }) => !isDeniedPath(file));
  const untracked = names(await git(["ls-files", "--others", "--exclude-standard", "-z", "--", here])).length;
  const tree = taken.length > 0 ? await treeOf(top, taken) : null;
  // The files come in a second step: settings can apply to this branch only, so git is asked again what it would start.
  await git(["worktree", "add", "--quiet", "--no-checkout", "-b", branch, folder, "HEAD"]);
  await (await quietGit(folder, top))(["reset", "--quiet", "--hard", "HEAD"]);
  const changes = tree === null ? "none" : (await copyChanges(tree, folder, top)) ? "copied" : "failed";
  return { cwd: path.join(folder, within), folder, branch, changes, untracked, withheld: changed.length - taken.length, elsewhere };
}
