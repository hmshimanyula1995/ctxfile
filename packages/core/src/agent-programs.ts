import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { CHAT_GLOBS, chatPlacesIn } from "./connectors/tool-chats.js";
import { isWithin, realPath } from "./paths.js";
import type { SessionSource } from "./permissions.js";
import { findProgram, safeEnvironment } from "./programs.js";
import { withoutRepository } from "./project-git.js";
import { DENIED_FOLDERS, DENIED_GLOBS, inAnyCase, redactContent } from "./redact.js";
import { singleLine } from "./tasks.js";

/**
 * The agents ctxfile can start: the user's own programs, with the user's own
 * login. Nothing a chat or the user said is given as an argument, because
 * other users of the computer can see those.
 */

interface AgentProgram {
  bin: string;
  /** Stays open in the terminal, begins with this message, and may read this folder. */
  open: (prompt: string, folder: string) => string[];
  /** Reads a question from stdin and writes the answer to stdout. */
  ask: Ask;
}

/**
 * How an agent is asked. Nobody is there to say no, so it gets nothing the user or the project set up: no
 * hooks, servers or plugins. It looks at the project only if its program can keep it from files with
 * secrets. The others answer from the text of the question, in an empty folder.
 */
interface Ask {
  /** For the program at this place, and the project the question is about. */
  args: (file: string, root: string) => string[];
  env?: Record<string, string>;
  seesProject: boolean;
}

/** What the agents sign in with. None has a reason to read one, not even its own. */
const SIGN_INS = [".claude/.credentials.json", ".codex/auth.json", ".gemini/oauth_creds.json", ".local/share/opencode/auth.json"];
/** Files with secrets, and chats, which need the user's leave of their own. */
const CLOSED = [...DENIED_GLOBS, ...CHAT_GLOBS].map((glob) => `**/${inAnyCase(glob)}`);
/** Chats that lie in the project because the user keeps a tool's folder there. */
function movedChats(root: string): string[] {
  const places = chatPlacesIn(root).map((place) => place.replaceAll("\\", "/"));
  const odd = places.find((place) => /[^\p{L}\p{N} ./:@+_~-]/u.test(place));
  if (odd !== undefined) throw new Error(`the chats in ${odd} can't be kept closed, because of a sign in that name. Move them out of the project first`);
  return places;
}
const claudeClosed = (root: string): string[] => [
  ...CLOSED.map((glob) => `Read(${glob})`),
  ...DENIED_FOLDERS.map((folder) => `Read(~/${folder}/**)`),
  ...SIGN_INS.map((file) => `Read(~/${file})`),
  ...movedChats(root).flatMap((place) => [`Read(/${place})`, `Read(/${place}/**)`]),
];

/** Settings for Codex, in the kind of quotes that cmd.exe leaves alone. */
const codexSettings = (settings: Record<string, string>): string[] => Object.entries(settings).flatMap(([name, value]) => ["-c", `${name}=${value}`]);
const table = (entries: [string, string][]): string => `{${entries.map(([name, value]) => `'${name}'=${value}`).join(",")}}`;
/** Only the project and the system itself: other projects have secrets too. Codex also starts itself again for each command. */
function codexFiles(file: string, root: string): string {
  const real = realPath(file);
  const scope = `${path.sep}node_modules${path.sep}@openai${path.sep}`;
  const at = real.indexOf(scope);
  const folder = path.dirname(real);
  const above = path.dirname(folder);
  // A program often lies next to what it needs, in "bin". The folder above is its own unless it is the home folder, one around it, or one like ~/.local.
  const isOwn = path.basename(folder) === "bin" && !isWithin(os.homedir(), above) && path.dirname(above) !== realPath(os.homedir());
  const own = at !== -1 ? real.slice(0, at + scope.length - 1) : isOwn ? above : folder;
  return table([
    [":minimal", "'read'"],
    ...(own.includes("'") ? [] : [[own, "'read'"] as [string, string]]),
    [":workspace_roots", table([[".", "'read'"], ...CLOSED.map((glob): [string, string] => [glob, "'deny'"])])],
    // Only of use when the project is the home folder, or one around it.
    ...[...DENIED_FOLDERS, ...SIGN_INS].map((place): [string, string] => [`~/${place}`, "'deny'"]),
    ...movedChats(root).map((place): [string, string] => [place, "'deny'"]),
  ]);
}

/** Codex reads files anywhere by itself; OpenCode asks the user first. */
export const AGENT_PROGRAMS: Partial<Record<SessionSource, AgentProgram>> = {
  "claude-code": {
    bin: "claude",
    open: (prompt, folder) => [prompt, "--add-dir", folder],
    ask: {
      args: (_file, root) => ["--print", "--safe-mode", "--strict-mcp-config", "--tools", "Read,Grep,Glob", "--disallowedTools", ...claudeClosed(root), "--permission-mode", "dontAsk", "--no-session-persistence"],
      seesProject: true,
    },
  },
  codex: {
    bin: "codex",
    open: (prompt) => [prompt],
    ask: {
      args: (file, root) => [
        ...["exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check", "--color", "never"],
        ...["hooks", "plugins", "apps", "multi_agent"].flatMap((feature) => ["--disable", feature]),
        ...codexSettings({
          default_permissions: "'ctxfile'",
          "permissions.ctxfile.filesystem": codexFiles(file, root),
          web_search: "'disabled'",
        }),
        "-",
      ],
      // Its limits for files are not the same on Windows.
      seesProject: process.platform !== "win32",
    },
  },
  gemini: {
    bin: "gemini",
    open: (prompt, folder) => ["--prompt-interactive", prompt, "--include-directories", folder],
    ask: {
      args: () => ["--skip-trust", "--approval-mode", "plan", "--extensions", "none", "--allowed-mcp-server-names", "none", "--prompt", "Answer the question above."],
      seesProject: false,
    },
  },
  opencode: {
    bin: "opencode",
    open: (prompt) => ["--prompt", prompt],
    ask: {
      args: () => ["run", "--pure", "--agent", "plan"],
      env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { "*": "deny" } }) },
      seesProject: false,
    },
  },
};

export const AGENT_NAMES = Object.keys(AGENT_PROGRAMS).join(", ");

/** On Windows these programs are .cmd files, which only start through a shell. */
const SHELL = process.platform === "win32";
function forShell(args: string[]): string[] {
  if (!SHELL) return args;
  if (args.some((arg) => /["%]/.test(arg))) throw new Error("the path of your home folder can't be given to another program; use --print");
  return args.map((arg) => `"${arg}"`);
}

/** The user's own program by its full path. One that comes with the project could be anything. */
export function locateAgent(bin: string, root: string): string {
  const { file, inProject } = findProgram([bin], root, { endings: [".exe", ".cmd", ".bat"] });
  if (file !== null) return file;
  if (inProject) throw new Error(`ctxfile found "${bin}" only inside the project, and never runs a program that comes with one. Install it on this computer`);
  throw new Error(`"${bin}" is not installed, or not on your PATH`);
}

export interface RunOptions {
  /** The project, whose own programs are never run. The agent can work in another folder. */
  root?: string;
  env?: Record<string, string>;
}

/** Runs an agent in this terminal until the user leaves it; gives its exit code. */
export async function openAgent(bin: string, args: string[], cwd: string, { root = cwd }: RunOptions = {}): Promise<number> {
  let file: string;
  try {
    file = locateAgent(bin, root);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}. With --print you can paste the chat into any tool`);
  }
  return new Promise((resolve, reject) => {
    // Ctrl-C is for the agent. Ending here first would take the terminal away from it.
    const ignore = (): void => undefined;
    // In a worktree of its own, the agent's git must not work in the project.
    const env = realPath(cwd) === realPath(root) ? safeEnvironment(root) : withoutRepository(safeEnvironment(root));
    const child = spawn(forShell([file])[0]!, forShell(args), { cwd, env, stdio: "inherit", shell: SHELL });
    process.on("SIGINT", ignore);
    child.once("error", (error) => {
      process.off("SIGINT", ignore);
      reject(error);
    });
    child.once("close", (code) => {
      process.off("SIGINT", ignore);
      resolve(code ?? 1);
    });
  });
}

/** Set for an agent that was asked, so that it doesn't ask others in turn, without end. */
export const ASKED = "CTXFILE_ASKED";

const PATIENCE_MS = 15 * 60_000;
const MAX_ANSWER = 4 * 1024 * 1024;
const MAX_COMPLAINT = 64_000;

/** One question to an agent that then ends. Gives its answer, or throws with the last thing it complained about. */
export async function askAgent(bin: string, args: (file: string, root: string) => string[], question: string, cwd: string, { root = cwd, env: extra = {} }: RunOptions = {}): Promise<string> {
  const file = locateAgent(bin, root);
  // Claude Code refuses to start inside Claude Code, which only matters for one that stays open.
  const { CLAUDECODE: _inside, ...env } = safeEnvironment(root);
  return new Promise((resolve, reject) => {
    const child = spawn(forShell([file])[0]!, forShell(args(file, root)), { cwd, env: { ...env, ...extra, [ASKED]: "1" }, stdio: ["pipe", "pipe", "pipe"], shell: SHELL, windowsHide: true, timeout: PATIENCE_MS });
    let [answer, complaint] = ["", ""];
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      answer += text;
      if (answer.length > MAX_ANSWER) child.kill();
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      complaint += text;
      // Whole lines only: the rest of a secret whose beginning is gone no longer looks like one.
      if (complaint.length > MAX_COMPLAINT) complaint = /\n([^]*)$/.exec(complaint.slice(-MAX_COMPLAINT))?.[1] ?? "";
    });
    // It can end before it has read the question; how it ended says more.
    child.stdin.on("error", () => undefined).end(question);
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0 && answer.trim()) return resolve(answer.trim());
      // Secrets go before anything is cut: half a token no longer looks like one.
      const last = singleLine(redactContent(stripVTControlCharacters(complaint)).text.trim().split("\n").at(-1) ?? "").slice(0, 300);
      reject(new Error(last || (code === 0 ? "it gave no answer" : `it ended with code ${code ?? "none"}`)));
    });
  });
}
