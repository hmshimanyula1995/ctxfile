import { spawn } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import type { SessionSource } from "./permissions.js";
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
  /** Reads a question from stdin, writes the answer to stdout, and can't change files. */
  ask: string[];
}

/** Codex reads files anywhere by itself; OpenCode asks the user first. */
export const AGENT_PROGRAMS: Partial<Record<SessionSource, AgentProgram>> = {
  "claude-code": {
    bin: "claude",
    open: (prompt, folder) => [prompt, "--add-dir", folder],
    ask: ["--print", "--tools", "Read,Grep,Glob", "--no-session-persistence"],
  },
  codex: {
    bin: "codex",
    open: (prompt) => [prompt],
    ask: ["exec", "--sandbox", "read-only", "--ephemeral", "--skip-git-repo-check", "--color", "never", "-"],
  },
  gemini: {
    bin: "gemini",
    open: (prompt, folder) => ["--prompt-interactive", prompt, "--include-directories", folder],
    ask: ["--approval-mode", "plan", "--prompt", "Answer the question above."],
  },
  opencode: {
    bin: "opencode",
    open: (prompt) => ["--prompt", prompt],
    ask: ["run", "--agent", "plan"],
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

/** cmd.exe starts and says so itself when there is no such program. */
const NOT_FOUND_BY_CMD = /is not recognized as an internal or external command/;

const missing = (bin: string): Error => new Error(`"${bin}" is not installed, or not on your PATH`);

/** Runs an agent in this terminal until the user leaves it; gives its exit code. */
export function openAgent(bin: string, args: string[], cwd: string): Promise<number> {
  return new Promise((resolve, reject) => {
    // Ctrl-C is for the agent. Ending here first would take the terminal away from it.
    const ignore = (): void => undefined;
    const child = spawn(bin, forShell(args), { cwd, stdio: "inherit", shell: SHELL });
    process.on("SIGINT", ignore);
    child.once("error", (error: NodeJS.ErrnoException) => {
      process.off("SIGINT", ignore);
      reject(error.code === "ENOENT" ? new Error(`${missing(bin).message}. With --print you can paste the chat into any tool`) : error);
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

/** One question to an agent that then ends. Gives its answer, or throws with the last thing it complained about. */
export function askAgent(bin: string, args: string[], question: string, cwd: string): Promise<string> {
  // Claude Code refuses to start inside Claude Code, which only matters for one that stays open.
  const { CLAUDECODE: _inside, ...env } = process.env;
  return new Promise((resolve, reject) => {
    const child = spawn(bin, forShell(args), { cwd, env: { ...env, [ASKED]: "1" }, stdio: ["pipe", "pipe", "pipe"], shell: SHELL, windowsHide: true, timeout: PATIENCE_MS });
    let [answer, complaint] = ["", ""];
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      answer += text;
      if (answer.length > MAX_ANSWER) child.kill();
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => (complaint = (complaint + text).slice(-4_000)));
    // It can end before it has read the question; how it ended says more.
    child.stdin.on("error", () => undefined).end(question);
    child.once("error", (error: NodeJS.ErrnoException) => reject(error.code === "ENOENT" ? missing(bin) : error));
    child.once("close", (code) => {
      if (code === 0 && answer.trim()) return resolve(answer.trim());
      if (NOT_FOUND_BY_CMD.test(complaint)) return reject(missing(bin));
      const last = singleLine(stripVTControlCharacters(complaint).trim().split("\n").at(-1) ?? "").slice(0, 300);
      reject(new Error(last || (code === 0 ? "it gave no answer" : `it ended with code ${code ?? "none"}`)));
    });
  });
}
