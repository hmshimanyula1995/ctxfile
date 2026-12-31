import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { truncateToTokens } from "../engine/tokens.js";
import type { GitState } from "../engine/types.js";
import { isWithin, realPath } from "../paths.js";
import { closedGit, gitIn, type RunGit } from "../project-git.js";
import { redactContent } from "../redact.js";
import { UserError } from "../user-error.js";
import type { Connector, SnapshotInput } from "./types.js";

const COMMIT_LIMIT = 15;
// Cap the diff summary so a huge working tree can't blow up the snapshot.
const DIFF_SUMMARY_MAX_TOKENS = 2_000;

function redact(text: string): string {
  return redactContent(text).text;
}

/** The changes inside a submodule are its own, and looking for them would start git there. */
const SUBMODULES = "--ignore-submodules=dirty";

/** What git reads names and commits from. */
const HISTORY = ["HEAD", "index", "packed-refs", "refs", "reftable"];

/**
 * Whether what git reads here belongs to this folder. Someone who hands over a
 * folder can make its .git lead to another repository of the user. Where it
 * lies elsewhere for a good reason, that repository names this folder too.
 */
export async function isOwnRepository(git: RunGit, root: string): Promise<boolean> {
  const ask = async (...question: string[]): Promise<string> => (await git(question)).replace(/\r?\n$/, "");
  // In one question: starting a program takes its time on Windows.
  const [at = "", common = ""] = (await ask("rev-parse", "--absolute-git-dir", "--git-common-dir")).split(/\r?\n/);
  const folder = realPath(at);
  if (isWithin(folder, root)) {
    const shared = path.resolve(root, common);
    // Fails for a commit that is checked out without a branch.
    const branch = await ask("symbolic-ref", "--quiet", "HEAD").catch(() => "HEAD");
    return [shared, ...[...HISTORY, branch].flatMap((name) => [path.join(folder, name), path.join(shared, name)])].every((place) => isWithin(realPath(place), root));
  }
  const worktree = path.join(folder, "gitdir");
  if (existsSync(worktree)) return realPath(path.resolve(folder, readFileSync(worktree, "utf8").trim())) === realPath(path.join(root, ".git"));
  const submodule = await ask("config", "--file", path.join(folder, "config"), "--get", "core.worktree").catch(() => null);
  return submodule !== null && realPath(path.resolve(folder, submodule)) === realPath(root);
}

async function readStatus(git: RunGit): Promise<Omit<GitState, "commits" | "diffSummary">> {
  const state = { branch: "(detached)", staged: [] as string[], modified: [] as string[], untracked: [] as string[], ahead: 0, behind: 0 };
  const entries = (await git(["status", "--porcelain=v2", "--branch", "-z", SUBMODULES])).split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] ?? "";
    const [kind, about = "", ...rest] = entry.split(" ");
    if (kind === "#" && about === "branch.head") state.branch = rest.join(" ");
    if (kind === "#" && about === "branch.ab") [state.ahead, state.behind] = [Math.abs(Number(rest[0])), Math.abs(Number(rest[1]))];
    if (kind === "?") state.untracked.push(entry.slice(2));
    if (kind !== "1" && kind !== "2" && kind !== "u") continue;
    // Fields without a name come before the path: 6 more, or 7 for a rename and 8 for a conflict.
    const file = rest.slice({ 1: 6, 2: 7, u: 8 }[kind]).join(" ");
    if (kind === "2") i++; // the name it had before
    if (kind !== "u" && about[0] !== ".") state.staged.push(file);
    else state.modified.push(file);
  }
  return state;
}

async function readCommits(git: RunGit): Promise<GitState["commits"]> {
  const log = await git(["log", "-z", `--max-count=${COMMIT_LIMIT}`, "--no-show-signature", "--no-color", "--format=%H%n%aI%n%an%n%s"]);
  return log.split("\0").filter(Boolean).map((entry) => {
    const [hash = "", date = "", author = "", ...message] = entry.split("\n");
    // Commit messages and author names are ingested content — redact them.
    return { hash, date, message: redact(message.join(" ").trim()), author: redact(author) };
  });
}

export const gitConnector: Connector = {
  name: "git",

  isEnabled(config): boolean {
    return existsSync(path.join(config.root, ".git"));
  },

  async snapshot({ config }: SnapshotInput) {
    const git = await closedGit(gitIn(config.root));
    const top = (await git(["rev-parse", "--show-toplevel"])).trim();
    if (realPath(top) !== realPath(config.root)) throw new Error("This project's git settings point to another folder.");
    if (!(await isOwnRepository(git, config.root))) {
      throw new UserError(
        "This project's .git leads to a repository that doesn't name this folder as its own, so nothing is read from there. " +
          "If it is yours, run `git worktree repair` here for a worktree, or `git config core.worktree <this folder>` for a repository you keep elsewhere."
      );
    }

    const reads = [readStatus(git), readCommits(git), git(["diff", "--stat", "--no-color", "--no-ext-diff", "--no-textconv", SUBMODULES])] as const;
    // One can fail early, as the log does before the first commit. Windows keeps the folder
    // locked for as long as another still runs in it, so all of them end first.
    await Promise.allSettled(reads);
    const [status, commits, diffSummary] = await Promise.all(reads);
    const gitState: GitState = { ...status, commits, diffSummary: truncateToTokens(redact(diffSummary.trim()), DIFF_SUMMARY_MAX_TOKENS).text };
    return { gitState };
  },
};
