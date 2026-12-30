import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { confirmOnTerminal } from "./cli-tasks.js";
import { loadConfig, type ResolvedConfig } from "./config.js";
import { newestHandoff } from "./connectors/sessions/index.js";
import { chatTitle, HANDOVER_TOKENS, messages, renderHandover, TOOL_NAMES } from "./handover.js";
import { SESSION_SOURCES, sessionSources, type SessionSource } from "./permissions.js";
import { IngestStore } from "./storage/ingest-store.js";
import { singleLine } from "./tasks.js";

/**
 * 'ctxfile switch codex': the newest chat about this project from another tool
 * goes on in this one, without anything having been saved before. It opens the
 * agent's own program in this terminal, with the user's own login.
 */

interface Target {
  bin: string;
  /** Starts the agent with this first message, and lets it read this folder. */
  args: (prompt: string, folder: string) => string[];
}

/** Agents that take a first message and then stay open. Codex reads files anywhere by itself; OpenCode asks. */
const TARGETS: Partial<Record<SessionSource, Target>> = {
  "claude-code": { bin: "claude", args: (prompt, folder) => [prompt, "--add-dir", folder] },
  codex: { bin: "codex", args: (prompt) => [prompt] },
  gemini: { bin: "gemini", args: (prompt, folder) => ["--prompt-interactive", prompt, "--include-directories", folder] },
  opencode: { bin: "opencode", args: (prompt) => ["--prompt", prompt] },
};
const TARGET_NAMES = Object.keys(TARGETS).join(", ");

const MIN_TOKENS = 1_000;
const MAX_TOKENS = 64_000;
const DEFAULT_REQUEST = "Say in two or three sentences where this stands and what you would do next. Then wait for the user.";

export const SWITCH_USAGE = `switch (go on in another agent, with the chat you just had):
  <agent> [<message>]  Open the agent here with your newest chat about this project from
                       another tool, and with the project's git state. The message says what
                       to do next; without one, the agent sums up where things stand.
                       agents: ${TARGET_NAMES}
  --from <tool>        Take the chat from this tool: ${SESSION_SOURCES.join(", ")}
  --print              Write it to stdout instead, to paste into any other AI tool
  --tokens <n>         How much of a long chat to take along (default ${HANDOVER_TOKENS})
`;

export interface SwitchDeps {
  homedir?: string;
  confirm?: (question: string) => Promise<boolean>;
  /** Runs the agent in this terminal until the user leaves it; gives its exit code. */
  launch?: (bin: string, args: string[], cwd: string) => Promise<number>;
  interactive?: boolean;
  out?: (text: string) => void;
  /** What --print writes. */
  print?: (text: string) => void;
}

interface SwitchArgs {
  to?: SessionSource;
  from?: SessionSource;
  request: string;
  print: boolean;
  tokens: number;
  root?: string;
  configPath?: string;
}

function toTool(name: string): SessionSource {
  const known = name === "claude" ? "claude-code" : name;
  const tool = SESSION_SOURCES.find((source) => source === known);
  if (!tool) throw new Error(`unknown tool "${name}"; use ${SESSION_SOURCES.join(", ")}`);
  return tool;
}

export function parseSwitchArgs(argv: string[]): SwitchArgs {
  const args: SwitchArgs = { request: "", print: false, tokens: HANDOVER_TOKENS };
  const words: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--print") args.print = true;
    else if (["--from", "--tokens", "--root", "--config"].includes(arg)) {
      const value = argv[(i += 1)];
      if (!value) throw new Error(`${arg} requires a value`);
      if (arg === "--from") args.from = toTool(value);
      else if (arg === "--root") args.root = value;
      else if (arg === "--config") args.configPath = value;
      else {
        args.tokens = Number(value);
        if (!Number.isInteger(args.tokens) || args.tokens < MIN_TOKENS || args.tokens > MAX_TOKENS) {
          throw new Error(`--tokens takes a whole number from ${MIN_TOKENS} to ${MAX_TOKENS}`);
        }
      }
    } else if (arg.startsWith("--")) throw new Error(`unknown option "${arg}" (see 'ctxfile --help')`);
    else words.push(arg);
  }
  // With --print there is no agent to open, so every word is the message.
  if (!args.print && words.length > 0) args.to = toTool(words.shift()!);
  args.request = words.join(" ").trim();
  return args;
}

/** On Windows these programs are .cmd files, which only start through a shell. The arguments are ours:
    fixed words and a folder's path, never what the user or a chat said. */
function launchHere(bin: string, args: string[], cwd: string): Promise<number> {
  const shell = process.platform === "win32";
  if (shell && args.some((arg) => /["%]/.test(arg))) throw new Error("the path of your home folder can't be given to another program; use --print");
  return new Promise((resolve, reject) => {
    // Ctrl-C is for the agent. Ending here first would take the terminal and the file away from it.
    const ignore = (): void => undefined;
    process.on("SIGINT", ignore);
    const child = spawn(bin, shell ? args.map((arg) => `"${arg}"`) : args, { cwd, stdio: "inherit", shell });
    child.once("error", (error: NodeJS.ErrnoException) => {
      process.off("SIGINT", ignore);
      reject(error.code === "ENOENT" ? new Error(`"${bin}" is not installed, or not on your PATH. With --print you can paste the chat into any tool`) : error);
    });
    child.once("close", (code) => {
      process.off("SIGINT", ignore);
      resolve(code ?? 1);
    });
  });
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Files of runs that were ended before they could clean up. */
function sweep(folder: string): void {
  for (const name of readdirSync(folder)) {
    const old = path.join(folder, name);
    try {
      if (Date.now() - statSync(old).mtimeMs > DAY_MS) rmSync(old, { recursive: true, force: true });
    } catch {
      // gone, or not ours to remove
    }
  }
}

/** The sessions of this project's private threads. Fails when that can't be told, so that none is given out by mistake. */
function privateSessions(config: ResolvedConfig): Set<string> {
  const file = path.join(config.cacheDir, "ingest.db");
  if (!existsSync(file)) return new Set();
  const store = new IngestStore(file);
  try {
    return new Set(store.privateSessionIds(config.root));
  } finally {
    store.close();
  }
}

/** The program ended with this code; the caller passes it on. */
export async function runSwitch(argv: string[], deps: SwitchDeps = {}): Promise<number> {
  const { homedir = os.homedir(), confirm = confirmOnTerminal, launch = launchHere, out = (text) => console.error(text) } = deps;
  const args = parseSwitchArgs(argv);
  if (!args.print && args.to === undefined) throw new Error(`say which agent to open: ctxfile switch <${TARGET_NAMES.replaceAll(", ", "|")}> ["what to do next"]`);
  const target = args.to && TARGETS[args.to];
  if (args.to && !target) throw new Error(`ctxfile can't open ${TOOL_NAMES[args.to]} with a chat. Use --print and paste it there`);
  const interactive = deps.interactive ?? (process.stdin.isTTY === true && process.stderr.isTTY === true);
  if (target && !interactive) throw new Error("switch opens the agent in your terminal, and there is none here. Use --print to get the text");

  const config = loadConfig({ root: args.root, configPath: args.configPath });
  const on = sessionSources(config.root, homedir);
  const others = SESSION_SOURCES.filter((tool) => tool !== args.to);
  const allowed = others.filter((tool) => on.includes(tool));
  let tools: readonly SessionSource[] = args.from ? [args.from] : allowed;
  if (args.from ? !on.includes(args.from) : allowed.length === 0) {
    // Asking for the switch is not yet a yes to reading: an agent can run commands too.
    if (!interactive) throw new Error(`you haven't let ctxfile read your chats in other tools. Allow it in your own terminal with: ctxfile sessions on${args.from ? ` ${args.from}` : ""}`);
    tools = args.from ? [args.from] : others;
    const where = args.from ? TOOL_NAMES[args.from] : "your other AI tools";
    const receiver = args.to ? `give it to ${TOOL_NAMES[args.to]}` : "print it here";
    if (!(await confirm(`Read your newest chat about ${config.root} in ${where} and ${receiver}? Only this once; 'ctxfile sessions on' allows it for good.`))) {
      out("ctxfile: nothing was read.");
      return 0;
    }
  }

  const handoff = await newestHandoff(config, tools, { maxTokens: args.tokens, hidden: privateSessions(config) });
  if (!handoff) {
    throw new Error(`found no chat about ${config.root} in ${tools.map((tool) => TOOL_NAMES[tool]).join(", ")}. Run this in the folder where you had the chat, or name it with --root. Chats that belong to a private thread are not taken along`);
  }
  const text = `${await renderHandover(config, handoff)}\n\nWhat the user wants from you now:\n${args.request || DEFAULT_REQUEST}\n`;
  if (!target || !args.to) {
    (deps.print ?? ((value: string) => process.stdout.write(value)))(text);
    return 0;
  }

  out(`ctxfile: going on in ${TOOL_NAMES[args.to]} with "${chatTitle(handoff)}" from ${TOOL_NAMES[handoff.tool]} (${singleLine(messages(handoff))}).`);
  // In a file only this user can read: other users of the computer see a program's arguments.
  const base = path.join(homedir, ".ctxfile", "switch");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  sweep(base);
  const folder = mkdtempSync(path.join(base, "chat-"));
  try {
    const file = path.join(folder, "handover.md");
    writeFileSync(file, text, { mode: 0o600 });
    return await launch(target.bin, target.args(`Read ${file} in full. It holds the chat you take over and what to do now.`, folder), config.root);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
