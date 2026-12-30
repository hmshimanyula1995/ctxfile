import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { realPath } from "./paths.js";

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
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).trim();
}

const works = (cwd: string, ...args: string[]): boolean => {
  try {
    git(cwd, ...args);
    return true;
  } catch {
    return false;
  }
};

export function createWorktree(root: string, agent: string): Worktree {
  if (!works(root, "rev-parse", "--verify", "HEAD")) throw new Error("--worktree needs a git project with at least one commit");
  const top = realPath(git(root, "rev-parse", "--show-toplevel"));
  let n = 1;
  const at = (): { folder: string; branch: string } => ({ folder: path.join(path.dirname(top), `${path.basename(top)}-${agent}-${n}`), branch: `ctxfile/${agent}-${n}` });
  while (existsSync(at().folder) || works(root, "rev-parse", "--verify", "--quiet", `refs/heads/${at().branch}`)) n += 1;
  const { folder, branch } = at();

  // A commit of the changes that no branch and no list of stashes shows. The project stays as it is.
  const changed = git(root, "-c", "user.name=ctxfile", "-c", "user.email=ctxfile@localhost", "stash", "create");
  const untracked = git(top, "ls-files", "--others", "--exclude-standard").split("\n").filter(Boolean).length;
  git(root, "worktree", "add", "--quiet", "-b", branch, folder, "HEAD");
  const changes = changed === "" ? "none" : works(folder, "stash", "apply", "--quiet", changed) ? "copied" : "failed";
  // A folder without anything git knows isn't in the copy.
  const cwd = path.join(folder, path.relative(top, realPath(root)));
  return { cwd: existsSync(cwd) ? cwd : folder, folder, branch, changes, untracked };
}
