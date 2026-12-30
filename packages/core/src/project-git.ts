import { execFile } from "node:child_process";
import path from "node:path";
import { findProgram, safeEnvironment } from "./programs.js";

/**
 * Reading a project's git without running anything of the project. A folder
 * that somebody handed over brings its own `.git`, and git starts the programs
 * its settings name: a file monitor, filters, hooks, a signature check, and
 * whatever fetches a part that is missing.
 */

/** Runs git with these arguments in the project, gives it the input to read, and says what it wrote. */
export type RunGit = (args: string[], input?: string) => Promise<string>;

/** For every git command: nothing is fetched, asked for or written. */
export const CLOSED_GIT_ENV = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "none",
  GIT_TERMINAL_PROMPT: "0",
} as const;

/** What a caller can have set for a repository of its own, a git hook for example. Here the folder alone says which one is meant. */
const OF_ANOTHER = [
  ...["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX", "GIT_NAMESPACE"],
  ...["GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE", "GIT_SHALLOW_FILE", "GIT_REPLACE_REF_BASE", "GIT_NO_REPLACE_OBJECTS"],
];

/** For a program that works in another repository than the one ctxfile was started for. */
export const withoutRepository = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env).filter(([name]) => !OF_ANOTHER.includes(name.toUpperCase())));

const CLOSED = ["core.fsmonitor=false", "core.hooksPath=/dev/null", "log.showSignature=false", "diff.autoRefreshIndex=false"];
/** Settings that name a program under a name of their own. */
const NAMED = { filter: ["clean=", "smudge=", "process=", "required=false"], hook: ["enabled=false"] };

interface ClosedGitOptions {
  /** Filters set up for the whole computer stay on, for a checkout the user asked for: without Git LFS, files would be stand-ins. */
  userFilters?: boolean;
}

/** The names of all settings, or only of those that the project itself brings. */
async function settingNames(run: RunGit, ofProject: boolean): Promise<string[]> {
  if (!ofProject) return (await run(["config", "-z", "--name-only", "--list"])).split("\0");
  const rows = (await run(["config", "-z", "--show-scope", "--name-only", "--list"])).split("\0");
  return rows.filter((_, index) => index % 2 === 1 && rows[index - 1] !== "system" && rows[index - 1] !== "global");
}

/** Runs git without the programs that the project's settings name. Filters and
    hooks have names of their own, so git is asked for its settings first. */
export async function closedGit(run: RunGit, { userFilters = false }: ClosedGitOptions = {}): Promise<RunGit> {
  const keys = await settingNames(run, userFilters);
  const switches = CLOSED.flatMap((setting) => ["-c", setting]);
  for (const [section, settings] of Object.entries(NAMED)) {
    const names = new Set(keys.flatMap((key) => new RegExp(`^${section}\\.(.*)\\.[^.]+$`, "s").exec(key)?.[1] ?? []));
    for (const name of names) {
      // Git takes everything after the first "=" for the value, and a name that isn't valid text arrives here as another one.
      if (/[=\uFFFD]/.test(name)) throw new Error("This project's git settings name a program that can't be switched off.");
      switches.push(...settings.flatMap((setting) => ["-c", `${section}.${name}.${setting}`]));
    }
  }
  return (args, input) => run([...switches, ...args], input);
}

/** Git in this folder. It starts elsewhere, because Windows would also look
    for the program itself in the folder it starts in. */
export function gitIn(root: string, { extra = {}, project = root }: { extra?: NodeJS.ProcessEnv; project?: string } = {}): RunGit {
  // npm puts the project's own programs on the PATH, and one of them can be called "git".
  const { file } = findProgram(["git"], project);
  const env = { ...withoutRepository(safeEnvironment(project)), ...CLOSED_GIT_ENV, ...extra };
  return (args, input) =>
    new Promise((resolve, reject) => {
      if (file === null) return reject(new Error("git isn't installed on this computer"));
      const options = { cwd: path.dirname(process.execPath), env, maxBuffer: 64 * 1024 * 1024, windowsHide: true };
      const { stdin } = execFile(file, ["-C", root, ...args], options, (error, stdout) => (error ? reject(error) : resolve(stdout)));
      // Git may end before it has read everything. Why is in its exit code.
      stdin?.on("error", () => {}).end(input);
    });
}
