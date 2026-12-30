import os from "node:os";
import { AGENT_NAMES, AGENT_PROGRAMS, askAgent, ASKED } from "./agent-programs.js";
import { confirmOnTerminal } from "./cli-tasks.js";
import { loadConfig } from "./config.js";
import { QUESTION } from "./connectors/sessions/index.js";
import { HANDOVER_TOKENS, renderGit, renderHandover, TOOL_NAMES } from "./handover.js";
import type { SessionSource } from "./permissions.js";
import { takeChat, toTool } from "./take-chat.js";

/**
 * 'ctxfile ask codex,gemini "is this safe?"': one question to one or more
 * agents at once, answered here. They look at the project and change nothing.
 * An agent can run it too, to get another one's opinion.
 */

export const ASK_USAGE = `ask (one question to other agents, answered here; they can't change files):
  <agent>[,<agent>...] <question>
                       Each looks at the project by itself, with your own login, and all
                       of them at the same time. agents: ${AGENT_NAMES}
  --chat               Give them your newest chat about this project too
  --from <tool>        The same, from this tool
`;

export interface AskDeps {
  homedir?: string;
  confirm?: (question: string) => Promise<boolean>;
  interactive?: boolean;
  ask?: (bin: string, args: string[], question: string, cwd: string) => Promise<string>;
  env?: NodeJS.ProcessEnv;
  print?: (text: string) => void;
  out?: (text: string) => void;
}

interface AskArgs {
  agents: SessionSource[];
  question: string;
  chat: boolean;
  from?: SessionSource;
  root?: string;
  configPath?: string;
}

export function parseAskArgs(argv: string[]): AskArgs {
  const args: AskArgs = { agents: [], question: "", chat: false };
  const words: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--chat") args.chat = true;
    else if (["--from", "--root", "--config"].includes(arg)) {
      const value = argv[(i += 1)];
      if (!value) throw new Error(`${arg} requires a value`);
      if (arg === "--from") [args.from, args.chat] = [toTool(value), true];
      else if (arg === "--root") args.root = value;
      else args.configPath = value;
    } else if (arg.startsWith("--")) throw new Error(`unknown option "${arg}" (see 'ctxfile --help')`);
    else words.push(arg);
  }
  const [names = "", ...rest] = words;
  args.agents = [...new Set(names.split(",").filter(Boolean).map(toTool))];
  args.question = rest.join(" ").trim();
  return args;
}

/** 0 when every agent answered. */
export async function runAsk(argv: string[], deps: AskDeps = {}): Promise<number> {
  const { homedir = os.homedir(), confirm = confirmOnTerminal, ask = askAgent, env = process.env } = deps;
  const { print = (text: string) => process.stdout.write(text), out = (text: string) => console.error(text) } = deps;
  if (env[ASKED]) throw new Error("you were asked by ctxfile yourself, so answer without asking other agents");
  const args = parseAskArgs(argv);
  if (args.agents.length === 0 || args.question === "") throw new Error('say whom to ask and what: ctxfile ask codex,gemini "is this safe to merge?"');
  const programs = args.agents.map((agent) => {
    const program = AGENT_PROGRAMS[agent];
    if (!program) throw new Error(`ctxfile can't ask ${TOOL_NAMES[agent]}; use ${AGENT_NAMES}`);
    return { agent, program };
  });

  const config = loadConfig({ root: args.root, configPath: args.configPath });
  const names = args.agents.map((agent) => TOOL_NAMES[agent]).join(" and ");
  const handoff = args.chat
    ? await takeChat(config, {
        homedir,
        from: args.from,
        except: [],
        tokens: HANDOVER_TOKENS,
        purpose: `give it to ${names}`,
        interactive: deps.interactive ?? (process.stdin.isTTY === true && process.stderr.isTTY === true),
        confirm,
      })
    : null;
  if (args.chat && !handoff) {
    out("ctxfile: nothing was read, and nobody was asked.");
    return 0;
  }

  const question = [
    `${QUESTION} Answer it about the project in this folder. Look at whatever files you need, and change nothing. Only your final answer is read, so put everything in it that matters, with the names of files it rests on. Say so when you are not sure.`,
    ...(handoff ? ["", await renderHandover(config, handoff)] : await renderGit(config)),
    "",
    "The question:",
    `${args.question}\n`,
  ].join("\n");
  out(`ctxfile: asking ${names}. This can take a few minutes.`);
  // Each answer shows as soon as it is there.
  const answered = await Promise.all(
    programs.map(async ({ agent, program }) => {
      try {
        const answer = await ask(program.bin, program.ask, question, config.root);
        print(`## ${TOOL_NAMES[agent]}\n\n${answer}\n\n`);
        return true;
      } catch (error) {
        out(`ctxfile: no answer from ${TOOL_NAMES[agent]}: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    })
  );
  return answered.every(Boolean) ? 0 : 1;
}
