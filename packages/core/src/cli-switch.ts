import os from "node:os";
import { AGENT_NAMES, AGENT_PROGRAMS, locateAgent, openAgent } from "./agent-programs.js";
import { confirmOnTerminal } from "./cli-tasks.js";
import { loadConfig } from "./config.js";
import { chatTitle, HANDOVER_TOKENS, messages, renderHandover, TOOL_NAMES } from "./handover.js";
import { keepHandover, sessionMark } from "./kept-handovers.js";
import { SESSION_SOURCES, type SessionSource } from "./permissions.js";
import { redactContent } from "./redact.js";
import { takeChat, toTool } from "./take-chat.js";
import { createWorktree, type Worktree } from "./worktree.js";

/**
 * 'ctxfile switch codex': the newest chat about this project from another tool
 * goes on in this one, without anything having been saved before. It opens the
 * agent's own program in this terminal, with the user's own login.
 */

const MIN_TOKENS = 1_000;
const MAX_TOKENS = 64_000;
const DEFAULT_REQUEST = "Say in two or three sentences where this stands and what you would do next. Then wait for the user.";

export const SWITCH_USAGE = `switch (go on in another agent, with the chat you just had):
  <agent> [<message>]  Open the agent here with your newest chat about this project from
                       another tool, and with the project's git state. The message says what
                       to do next; without one, the agent sums up where things stand.
                       agents: ${AGENT_NAMES}
  --worktree           Let it work in a folder and on a branch of its own, next to the
                       project, so that both agents can go on at the same time
  --from <tool>        Take the chat from this tool: ${SESSION_SOURCES.join(", ")}
  --print              Write it to stdout instead, to paste into any other AI tool
  --tokens <n>         How much of a long chat to take along (default ${HANDOVER_TOKENS})
`;

export interface SwitchDeps {
  homedir?: string;
  confirm?: (question: string) => Promise<boolean>;
  /** Runs the agent in this terminal until the user leaves it; gives its exit code. */
  launch?: typeof openAgent;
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
  worktree: boolean;
  tokens: number;
  root?: string;
  configPath?: string;
}

export function parseSwitchArgs(argv: string[]): SwitchArgs {
  const args: SwitchArgs = { request: "", print: false, worktree: false, tokens: HANDOVER_TOKENS };
  const words: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--print") args.print = true;
    else if (arg === "--worktree") args.worktree = true;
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
  if (args.print && args.worktree) throw new Error("--worktree is for an agent that ctxfile opens, so it doesn't go with --print");
  // With --print there is no agent to open, so every word is the message.
  if (!args.print && words.length > 0) args.to = toTool(words.shift()!);
  args.request = words.join(" ").trim();
  return args;
}

/** What didn't come along into the agent's own folder, for the agent and for the user. */
function leftBehind({ changes, untracked, withheld, elsewhere }: Worktree): string[] {
  return [
    ...(changes === "copied" ? ["Uncommitted changes were copied into it."] : []),
    ...(changes === "failed" ? ["Uncommitted changes could not be copied into it."] : []),
    ...(withheld > 0 ? [`Changes to ${withheld} ${withheld === 1 ? "file that can hold secrets" : "files that can hold secrets"} were not.`] : []),
    ...(elsewhere > 0 ? [`Changes to ${elsewhere} ${elsewhere === 1 ? "file" : "files"} outside this project's folder were not.`] : []),
    ...(untracked > 0 ? [`${untracked} new ${untracked === 1 ? "file" : "files"} that git doesn't know ${untracked === 1 ? "is" : "are"} missing there.`] : []),
    "Files git ignores, such as installed packages or .env, are not in it.",
  ];
}

/** The program ended with this code; the caller passes it on. */
export async function runSwitch(argv: string[], deps: SwitchDeps = {}): Promise<number> {
  const { homedir = os.homedir(), confirm = confirmOnTerminal, launch = openAgent, out = (text) => console.error(text) } = deps;
  const args = parseSwitchArgs(argv);
  if (!args.print && args.to === undefined) throw new Error(`say which agent to open: ctxfile switch <${AGENT_NAMES.replaceAll(", ", "|")}> ["what to do next"]`);
  const program = args.to && AGENT_PROGRAMS[args.to];
  if (args.to && !program) throw new Error(`ctxfile can't open ${TOOL_NAMES[args.to]} with a chat. Use --print and paste it there`);
  const interactive = deps.interactive ?? (process.stdin.isTTY === true && process.stderr.isTTY === true);
  if (program && !interactive) throw new Error("switch opens the agent in your terminal, and there is none here. Use --print to get the text");

  const config = loadConfig({ root: args.root, configPath: args.configPath });
  const handoff = await takeChat(config, {
    homedir,
    from: args.from,
    except: args.to ? [args.to] : [],
    tokens: args.tokens,
    purpose: args.to ? `give it to ${TOOL_NAMES[args.to]}` : "print it here",
    interactive,
    confirm,
  });
  if (!handoff) {
    out("ctxfile: nothing was read.");
    return 0;
  }

  // Better now than after a folder and a branch were made for an agent that can't start.
  if (program && !deps.launch) locateAgent(program.bin, config.root);
  const worktree = args.worktree && args.to ? await createWorktree(config.root, args.to) : null;
  const request = redactContent(args.request).text || DEFAULT_REQUEST;
  const text = [
    await renderHandover(worktree ? { ...config, root: worktree.cwd } : config, handoff),
    ...(worktree ? ["", `You work in a folder of your own, a git worktree on branch ${worktree.branch}, so that you don't get in the way of whoever works in ${config.root}. ${leftBehind(worktree).join(" ")} Stay in this folder, and commit your work on this branch when it is done.`] : []),
    "",
    "What the user wants from you now:",
    `${request}\n`,
  ].join("\n");
  if (!program || !args.to) {
    (deps.print ?? ((value: string) => process.stdout.write(value)))(text);
    return 0;
  }

  out(`ctxfile: going on in ${TOOL_NAMES[args.to]} with "${chatTitle(handoff.title)}" from ${TOOL_NAMES[handoff.tool]} (${messages(handoff)}).`);
  if (worktree) out(`ctxfile: it works in ${worktree.folder}, on branch ${worktree.branch}. ${leftBehind(worktree).join(" ")}`);
  const { folder, prompt } = keepHandover(
    homedir,
    {
      roots: [config.root, ...(worktree ? [worktree.cwd] : [])],
      request,
      parts: [...handoff.before, { tool: handoff.tool, session: sessionMark(handoff.sessionId), root: config.root, data: config.cacheDir, title: chatTitle(handoff.opening), chat: handoff.digest, at: Date.now() }],
    },
    text
  );
  const started = launch(program.bin, program.open(prompt, folder), worktree?.cwd ?? config.root, { root: config.root });
  const code = await started.catch((error: unknown) => {
    if (worktree) out(`ctxfile: the folder that was made for it stays: ${worktree.folder}. Remove it with: git worktree remove "${worktree.folder}"`);
    throw error;
  });
  if (worktree) {
    out(
      `ctxfile: ${TOOL_NAMES[args.to]}'s work is on branch ${worktree.branch}. In ${config.root}:\n` +
        `  see what it committed:  git log -p ..${worktree.branch}\n` +
        `  take it over:           git merge ${worktree.branch}\n` +
        `  remove the folder:      git worktree remove "${worktree.folder}"`
    );
  }
  return code;
}
