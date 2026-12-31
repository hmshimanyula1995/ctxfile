import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import ignore, { type Ignore } from "ignore";
import { estimateTokens, truncateToTokens } from "../engine/tokens.js";
import type { KeyFile } from "../engine/types.js";
import { ownDataIn } from "../own-data.js";
import { isWithin, realPath } from "../paths.js";
import { closedGit, gitIn, type RunGit } from "../project-git.js";
import { isDeniedPath, redactContent } from "../redact.js";
import { isOwnRepository } from "./git.js";
import { isAiderHistory, toolChatsIn } from "./tool-chats.js";
import type { Connector, SnapshotInput } from "./types.js";

const ALWAYS_EXCLUDED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
]);

const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".gz", ".tar",
  ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp3", ".mp4", ".mov", ".sqlite",
  ".db", ".wasm", ".exe", ".dll", ".so", ".dylib", ".class", ".jar", ".mcpb",
]);

const MAX_FILE_BYTES = 512 * 1024;
const PLAN_PATTERNS = [/^plan\.md$/i, /^todo\.md$/i, /^docs\/plan.*\.md$/i, /^docs\/superpowers\/plans\/.*\.md$/i];
const MANIFEST_NAMES = new Set([
  "package.json", "tsconfig.json", "pyproject.toml", "cargo.toml", "go.mod",
  "requirements.txt", "gemfile", "pom.xml", "build.gradle", "composer.json",
]);
const ENTRY_PATTERNS = [/^(src\/)?(index|main|app|server|cli)\.[cm]?[jt]sx?$/i, /^(src\/)?main\.(py|go|rs)$/i];

interface Candidate {
  relPath: string;
  mtimeMs: number;
  size: number;
}

function rankScore(relPath: string, recencyRank: number): number {
  const base = path.basename(relPath).toLowerCase();
  if (PLAN_PATTERNS.some((re) => re.test(relPath))) return 0;
  if (/^readme(\..+)?$/i.test(base)) return 1;
  if (MANIFEST_NAMES.has(base)) return 2;
  if (ENTRY_PATTERNS.some((re) => re.test(relPath))) return 3;
  return 4 + recencyRank;
}

function looksBinary(absPath: string, relPath: string): boolean {
  if (BINARY_EXTENSIONS.has(path.extname(relPath).toLowerCase())) return true;
  try {
    const fd = readFileSync(absPath);
    const sample = fd.subarray(0, 8192);
    return sample.includes(0);
  } catch {
    return true;
  }
}

/** Patterns from an ignore file, and the folder they count for, from the project's root. */
interface IgnoreRules {
  dir: string;
  patterns: Ignore;
  /** For rules of a folder around the project: the way from there to it. */
  above?: string;
}

/** A place in the project as these rules see it. */
const seenFrom = ({ dir, above = "" }: IgnoreRules, rel: string): string => above + (dir === "" ? rel : rel.slice(dir.length + 1));

/** Whether these rules leave a file or folder out. The first that says anything about it decides. */
function isIgnored(rel: string, isFolder: boolean, rules: IgnoreRules[]): boolean {
  for (const rule of rules) {
    const { ignored, unignored } = rule.patterns.test(seenFrom(rule, rel) + (isFolder ? "/" : ""));
    if (ignored || unignored) return ignored;
  }
  return false;
}

/** The rules inside a folder that is looked into: none of them leaves out everything in it by leaving out the folder. */
function lookingInto(folder: (rule: IgnoreRules) => string, rules: IgnoreRules[]): IgnoreRules[] {
  return rules.map((rule) => {
    const levels = folder(rule).split("/").filter(Boolean);
    const isLeftOut = levels.length > 0 && rule.patterns.test(`${levels.join("/")}/`).ignored;
    const taken = levels.map((_, end) => `!/${levels.slice(0, end + 1).join("/").replace(/[\\*?[\]!# ]/g, "\\$&")}/`);
    return isLeftOut ? { ...rule, patterns: ignore().add(rule.patterns).add(taken) } : rule;
  });
}

function collectCandidates(root: string, ours: IgnoreRules, git: { rules: IgnoreRules[]; ignorecase: boolean }, includeMatcher: Ignore | null, isOwnData: (dirRel: string) => boolean): Candidate[] {
  const results: Candidate[] = [];
  const isChat = toolChatsIn(root);
  /** `around` are the rules of the folders around this one, the closest first, as they count in git. */
  const walk = (dirRel: string, around: IgnoreRules[]): void => {
    if (isOwnData(dirRel)) return;
    const dirAbs = path.join(root, dirRel);
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    const here = readPatterns(path.join(dirAbs, ".gitignore"));
    const within = here === null ? around : [{ dir: dirRel, patterns: ignore({ ignorecase: git.ignorecase }).add(here) }, ...around];
    const all = [ours, ...within];
    for (const entry of entries) {
      const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
      // Never follow symlinks: they could point outside the declared root
      // (a symlink's Dirent already reports isFile()/isDirectory() false, so
      // this is an explicit guarantee, not a behavior change).
      if (entry.isSymbolicLink() || isChat(rel)) continue;
      if (entry.isDirectory()) {
        // .ctxfile holds what `ctxfile export` wrote: reading it back in would bring chats into places they were kept out of.
        if (ALWAYS_EXCLUDED_DIRS.has(entry.name) || entry.name.toLowerCase() === ".ctxfile") continue;
        if (isIgnored(rel, true, all)) continue;
        walk(rel, lookingInto((rule) => seenFrom(rule, rel), within));
        continue;
      }
      if (!entry.isFile()) continue;
      if (isIgnored(rel, false, all)) continue;
      // When include patterns are set, a file must match at least one.
      if (includeMatcher && !includeMatcher.ignores(rel)) continue;
      if (isDeniedPath(rel)) continue;
      try {
        const stat = statSync(path.join(root, rel));
        if (stat.size > MAX_FILE_BYTES) continue;
        results.push({ relPath: rel, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        // unreadable file: skip
      }
    }
  };
  walk("", git.rules);
  return results;
}

/** A link counts only for the user's own list, as in git: one in the project could lead to any file. */
function readPatterns(file: string, look: typeof lstatSync = lstatSync): string | null {
  try {
    return look(file).isFile() ? readFileSync(file, "utf8") : null;
  } catch {
    return null; // there is none
  }
}

/** The repository a project is or lies in, as far as it counts: one that names this folder as its own. */
async function repositoryOf(root: string, own: string): Promise<{ top: string; way: string; exclude: string; isLeftOut: boolean; ignorecase: boolean } | null> {
  try {
    // Never two at once: when one fails the other still runs, and Windows keeps the folder locked until it has ended.
    const ask = async (git: RunGit, ...questions: string[]): Promise<[string, string]> => {
      const [first, second, ...rest] = (await git(["rev-parse", ...questions])).split(/\r?\n/);
      if (first === undefined || second === undefined || rest.join("") !== "") throw new Error("a folder's name goes over several lines");
      return [first, second];
    };
    const here = await closedGit(gitIn(root));
    const [top, way] = await ask(here, "--show-toplevel", "--show-prefix");
    if (!isWithin(realPath(root), realPath(top))) return null;
    const git = way === "" ? here : await closedGit(gitIn(top));
    if (!(await isOwnRepository(git, top))) return null;
    const [file, shared] = (await ask(git, "--git-path", "info/exclude", "--git-common-dir")).map((answer) => path.resolve(top, answer)) as [string, string];
    // The file may be no link, and neither may the folder it is in.
    // Git weighs all rules against each other. It fails when they leave the folder in.
    const asked = ["-c", `core.excludesFile=${path.resolve(top, own)}`, "check-ignore", "--quiet", "--no-index", "--", way];
    const isLeftOut = way !== "" && (await git(asked).then(() => true, () => false));
    // Set where the disk makes no difference between them.
    const ignorecase = await git(["config", "--type=bool", "--get", "core.ignorecase"]).then((answer) => answer.trim() === "true", () => false);
    return { top, way, isLeftOut, ignorecase, exclude: (isWithin(realPath(file), realPath(shared)) ? readPatterns(file) : null) ?? "" };
  } catch {
    return null; // no git, or not a git project
  }
}

/** What git ignores beside the .gitignore files in the project, the closest first: by those of the folders around it in its
    repository, by the list kept in .git, and by the user's own list for all projects. */
async function gitRules(root: string): Promise<{ rules: IgnoreRules[]; ignorecase: boolean }> {
  // Only what the user set: the project's settings could name any file.
  const own = await gitIn(root)(["config", "--global", "--includes", "--type=path", "--get", "core.excludesFile"]).then(
    (answer) => answer.replace(/\r?\n$/, ""),
    () => path.join(process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config"), "git", "ignore") // not set
  );
  const repository = await repositoryOf(root, own);
  const ignorecase = repository?.ignorecase ?? true;
  // One that isn't named in full counts from the top of the repository.
  const everywhere = ignore({ ignorecase }).add(readPatterns(path.resolve(repository?.top ?? root, own), statSync) ?? "");
  // Whoever opens a folder that the ones around it leave out wants to work in it all the same.
  if (repository === null || repository.isLeftOut) return { rules: [{ dir: "", patterns: everywhere }], ignorecase };
  const { top, way } = repository;
  const folders = way.split("/").filter(Boolean);
  const around = folders.map((_, up): IgnoreRules => {
    const depth = folders.length - up - 1;
    const patterns = readPatterns(path.join(top, ...folders.slice(0, depth), ".gitignore"));
    return { dir: "", patterns: ignore({ ignorecase }).add(patterns ?? ""), above: `${folders.slice(depth).join("/")}/` };
  });
  const exclude = ignore({ ignorecase }).add(repository.exclude);
  const rules = [...around, { dir: "", patterns: exclude, above: way }, { dir: "", patterns: everywhere, above: way }];
  return { rules: lookingInto(({ above = "" }) => above, rules), ignorecase };
}

export const fileConnector: Connector = {
  name: "file",

  isEnabled(): boolean {
    return true;
  },

  async snapshot({ config, budget }: SnapshotInput) {
    const ours = { dir: "", patterns: ignore().add(config.exclude) };
    const git = await gitRules(config.root);
    // include is an allowlist: when non-empty, only matching files are kept.
    const includeMatcher = config.include.length > 0 ? ignore().add(config.include) : null;
    const candidates = collectCandidates(config.root, ours, git, includeMatcher, ownDataIn(config, config.root));

    const byRecency = [...candidates].sort((a, b) => b.mtimeMs - a.mtimeMs);
    const recencyRank = new Map(byRecency.map((c, i) => [c.relPath, i]));
    candidates.sort(
      (a, b) => rankScore(a.relPath, recencyRank.get(a.relPath) ?? 0) - rankScore(b.relPath, recencyRank.get(b.relPath) ?? 0)
    );

    const keyFiles: KeyFile[] = [];
    let plan: string | null = null;

    for (const candidate of candidates) {
      const absPath = path.join(config.root, candidate.relPath);
      if (looksBinary(absPath, candidate.relPath)) continue;

      let raw: string;
      try {
        raw = readFileSync(absPath, "utf8");
      } catch {
        continue;
      }
      if (isAiderHistory(raw)) continue;

      const redacted = redactContent(raw);
      const capped = truncateToTokens(redacted.text, config.maxFileTokens);
      const tokens = estimateTokens(capped.text);
      if (!budget.take(tokens)) continue;

      keyFiles.push({
        path: candidate.relPath,
        tokens,
        truncated: capped.truncated,
        redactions: redacted.redactions,
        content: capped.text,
      });

      if (plan === null && PLAN_PATTERNS.some((re) => re.test(candidate.relPath))) {
        plan = capped.text;
      }
    }

    return { keyFiles, plan };
  },
};
