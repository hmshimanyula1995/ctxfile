import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { realPath } from "./paths.js";
import { findProgram, safeEnvironment } from "./programs.js";
import { placeInProject } from "./project-files.js";
import { UserError } from "./user-error.js";

/**
 * `ctxfile hooks install`: a managed pre-commit block that regenerates the
 * repo-safe export and stages it, so every commit carries fresh context.
 * Pre-commit, not pre-push: a pre-push hook cannot change what is being
 * pushed, so regenerating there would always ship a stale artifact.
 * The block is guarded and best-effort; it must never break a commit.
 */

const BLOCK_START = "# >>> ctxfile export (managed block) >>>";
const BLOCK_END = "# <<< ctxfile export <<<";

const HOOK_BLOCK = `${BLOCK_START}
# Regenerates .ctxfile/context.{json,md} (repo-safe profile) and stages them.
# Best-effort by design: a failed export never blocks the commit.
if command -v ctxfile >/dev/null 2>&1; then
  ctxfile export --profile repo-safe --root "$(git rev-parse --show-toplevel)" 2>/dev/null \\
    && git add .ctxfile/context.json .ctxfile/context.md 2>/dev/null \\
    || echo "ctxfile: export skipped (non-fatal)" >&2
fi
${BLOCK_END}`;

export type HookInstallAction = "created" | "updated" | "appended";

export interface HookInstallResult {
  hookPath: string;
  action: HookInstallAction;
}

/** What the user's own git says about this folder; one that comes with the project is never run. */
function askGit(root: string, ...question: string[]): string {
  const { file } = findProgram(["git"], root);
  if (file === null) throw new UserError("git isn't installed on this computer.");
  return execFileSync(file, ["-C", root, "rev-parse", ...question], { encoding: "utf8", env: safeEnvironment(root), stdio: ["ignore", "pipe", "ignore"] }).trim();
}

/** Resolves the hooks directory via git itself, so worktrees and custom
    core.hooksPath layouts are handled correctly. */
export function resolveHooksDir(root: string): string {
  let out: string;
  try {
    out = askGit(root, "--git-path", "hooks");
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new Error(`"${root}" is not a git repository (hooks need one)`);
  }
  return path.isAbsolute(out) ? out : path.resolve(root, out);
}

/** The path of `file` from the top of the project git works on; null when it isn't in there. */
function pathInProject(root: string, file: string): string | null {
  let top: string;
  try {
    top = realPath(askGit(root, "--show-toplevel"));
  } catch {
    return null; // a repository without files
  }
  for (let folder = path.dirname(file); ; folder = path.dirname(folder)) {
    if (realPath(folder) === top) return path.relative(folder, file);
    if (path.dirname(folder) === folder) return null;
  }
}

/** The pre-commit hook. Hooks can be part of the project, as with husky: then no link may lead to the user's other files. */
function resolveHook(root: string): string {
  const hookPath = path.join(resolveHooksDir(root), "pre-commit");
  const inside = pathInProject(root, hookPath);
  // What lies in .git doesn't come with the project.
  if (inside !== null && inside.split(path.sep)[0] !== ".git") {
    placeInProject(hookPath.slice(0, -inside.length), inside, { links: "folders" });
  }
  return hookPath;
}

const SHELL_SCRIPT = /^#!.*[\\/ ](?:ba|da|k|z)?sh(?:\.exe)?(?:\s|$)/;

/** ctxfile's lines are shell script. In anything else they would stop every commit. */
function assertShellScript(hookPath: string, content: string): void {
  const [first = ""] = content.split("\n");
  // Without a first line that says so, git has the shell run it.
  if (SHELL_SCRIPT.test(first) || (!first.startsWith("#!") && !content.includes("\0"))) return;
  throw new UserError(
    `${hookPath} isn't a shell script, so ctxfile left it as it is. Have it run these two commands before each commit:\n` +
      "  ctxfile export --profile repo-safe\n  git add .ctxfile/context.json .ctxfile/context.md"
  );
}

export function installHook(root: string): HookInstallResult {
  const hookPath = resolveHook(root);
  if (lstatSync(hookPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new UserError(`${hookPath} is a link, so ctxfile left it as it is: it can lead to other files of yours. Put a real file there and try again.`);
  }
  mkdirSync(path.dirname(hookPath), { recursive: true });

  if (!existsSync(hookPath)) {
    writeFileSync(hookPath, `#!/bin/sh\n\n${HOOK_BLOCK}\n`, "utf8");
    chmodSync(hookPath, 0o755);
    return { hookPath, action: "created" };
  }

  const existing = readFileSync(hookPath, "utf8");
  if (existing.includes(BLOCK_START)) {
    const updated = replaceBlock(existing);
    writeFileSync(hookPath, updated, "utf8");
    chmodSync(hookPath, 0o755);
    return { hookPath, action: "updated" };
  }

  assertShellScript(hookPath, existing);
  writeFileSync(hookPath, `${existing.trimEnd()}\n\n${HOOK_BLOCK}\n`, "utf8");
  chmodSync(hookPath, 0o755);
  return { hookPath, action: "appended" };
}

export interface HookUninstallResult {
  hookPath: string;
  removed: boolean;
}

export function uninstallHook(root: string): HookUninstallResult {
  const hookPath = resolveHook(root);
  if (!existsSync(hookPath)) return { hookPath, removed: false };

  const existing = readFileSync(hookPath, "utf8");
  if (!existing.includes(BLOCK_START)) return { hookPath, removed: false };

  const stripped = stripBlock(existing);
  // Nothing left but a shebang and whitespace: remove the file entirely.
  if (/^(#![^\n]*\n?)?\s*$/.test(stripped)) {
    unlinkSync(hookPath);
  } else {
    writeFileSync(hookPath, stripped, "utf8");
  }
  return { hookPath, removed: true };
}

function blockPattern(): RegExp {
  const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\n?\\n?${escape(BLOCK_START)}[\\s\\S]*?${escape(BLOCK_END)}\\n?`);
}

function replaceBlock(content: string): string {
  return content.replace(blockPattern(), (match) => {
    const leading = match.startsWith("\n\n") ? "\n\n" : match.startsWith("\n") ? "\n" : "";
    return `${leading}${HOOK_BLOCK}\n`;
  });
}

function stripBlock(content: string): string {
  return content.replace(blockPattern(), "\n");
}
