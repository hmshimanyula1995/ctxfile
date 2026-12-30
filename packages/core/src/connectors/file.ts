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

/** Whether these rules leave a file or folder out. The first that says anything about it decides. */
function isIgnored(rel: string, isFolder: boolean, rules: IgnoreRules[]): boolean {
  for (const { dir, patterns, above = "" } of rules) {
    const { ignored, unignored } = patterns.test(`${above}${dir === "" ? rel : rel.slice(dir.length + 1)}${isFolder ? "/" : ""}`);
    if (ignored || unignored) return ignored;
  }
  return false;
}

function collectCandidates(root: string, rules: { ours: IgnoreRules; git: IgnoreRules[] }, includeMatcher: Ignore | null, isOwnData: (dirRel: string) => boolean): Candidate[] {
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
    const within = here === null ? around : [{ dir: dirRel, patterns: ignore().add(here) }, ...around];
    const all = [rules.ours, ...within, ...rules.git];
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
        walk(rel, within);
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
  walk("", []);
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
async function repositoryOf(root: string): Promise<{ way: string; exclude: Ignore } | null> {
  try {
    // One after the other: Windows keeps the folder locked for as long as one still runs in it, also when the other has failed.
    const ask = async (git: RunGit, ...question: string[]): Promise<string> => (await git(["rev-parse", ...question])).replace(/\r?\n$/, "");
    const here = await closedGit(gitIn(root));
    const top = await ask(here, "--show-toplevel");
    const way = await ask(here, "--show-prefix");
    if (!isWithin(realPath(root), realPath(top))) return null;
    const git = await closedGit(gitIn(top));
    if (!(await isOwnRepository(git, top))) return null;
    const file = path.resolve(top, await ask(git, "--git-path", "info/exclude"));
    const shared = path.resolve(top, await ask(git, "--git-common-dir"));
    // The file may be no link, and neither may the folder it is in.
    return { way, exclude: ignore().add((isWithin(realPath(file), realPath(shared)) ? readPatterns(file) : null) ?? "") };
  } catch {
    return null; // no git, or not a git project
  }
}

/** What git ignores beside the .gitignore files in the project, the closest first: by those of the folders around it in its
    repository, by the list kept in .git, and by the user's own list for all projects. */
async function gitRules(root: string): Promise<IgnoreRules[]> {
  // Only what the user set: the project's settings could name any file.
  const own = await gitIn(root)(["config", "--global", "--includes", "--type=path", "--get", "core.excludesFile"]).then(
    (answer) => answer.replace(/\r?\n$/, ""),
    () => path.join(process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config"), "git", "ignore") // not set
  );
  const everywhere = ignore().add(readPatterns(own, statSync) ?? "");
  const repository = await repositoryOf(root);
  if (repository === null) return [{ dir: "", patterns: everywhere }];
  const { way, exclude } = repository;
  const folders = way.split("/").filter(Boolean);
  const around = folders.map((_, up): IgnoreRules => {
    const patterns = readPatterns(path.join(root, ...Array<string>(up + 1).fill(".."), ".gitignore"));
    return { dir: "", patterns: ignore().add(patterns ?? ""), above: `${folders.slice(folders.length - up - 1).join("/")}/` };
  });
  const rules = [...around, { dir: "", patterns: exclude, above: way }, { dir: "", patterns: everywhere, above: way }];
  // Whoever opens a folder that the ones around it ignore wants to work in it all the same.
  const isLeftOut = way !== "" && rules.some(({ patterns, above = "" }) => patterns.test(above).ignored);
  return isLeftOut ? [{ dir: "", patterns: everywhere }] : rules;
}

export const fileConnector: Connector = {
  name: "file",

  isEnabled(): boolean {
    return true;
  },

  async snapshot({ config, budget }: SnapshotInput) {
    const rules = { ours: { dir: "", patterns: ignore().add(config.exclude) }, git: await gitRules(config.root) };
    // include is an allowlist: when non-empty, only matching files are kept.
    const includeMatcher = config.include.length > 0 ? ignore().add(config.include) : null;
    const candidates = collectCandidates(config.root, rules, includeMatcher, ownDataIn(config, config.root));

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
