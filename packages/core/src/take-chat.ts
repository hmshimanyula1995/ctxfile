import { loadConfig, type ResolvedConfig } from "./config.js";
import { newestHandoff, type Handoff, type PrivateChats } from "./connectors/sessions/index.js";
import { TOOL_NAMES } from "./handover.js";
import { sessionMark } from "./kept-handovers.js";
import { SESSION_SOURCES, sessionSources, type SessionSource } from "./permissions.js";
import { privateAt, privateBelow, together, type Saved } from "./private-chats.js";

/** Takes the user's newest chat out of another tool for a command, with the user's consent. */

export function toTool(name: string): SessionSource {
  const known = name === "claude" ? "claude-code" : name;
  const tool = SESSION_SOURCES.find((source) => source === known);
  if (!tool) throw new Error(`unknown tool "${name}"; use ${SESSION_SOURCES.join(", ")}`);
  return tool;
}

/** The chats in private threads: this project's, which fail when they can't be told so that none is given out by
    mistake, and those of the project an earlier chat was about, which can keep its data elsewhere. */
export function privateSessions(config: ResolvedConfig, homedir?: string, own = () => privateAt(config.cacheDir, config.root)): (root: string, data?: string) => PrivateChats | null {
  const known = new Map<string, Saved>();
  const kept = (key: string, read: () => Saved): Saved => {
    const saved = known.get(key) ?? read();
    known.set(key, saved);
    return saved;
  };
  const whole = (root: string): Saved =>
    kept(JSON.stringify([root]), () => {
      if (root === config.root) return together(own(), privateBelow(config, homedir));
      const other = loadConfig({ root, homedir });
      return together(privateAt(other.cacheDir, root), privateBelow(other, homedir));
    });
  const marked = ({ ids, unnamed }: Saved): PrivateChats => ({ marks: new Set(ids.map(sessionMark)), unnamed });
  return (root, data) => {
    if (root === config.root && data === undefined) return marked(whole(root));
    try {
      return marked(data === undefined ? whole(root) : together(whole(root), kept(JSON.stringify([root, data]), () => privateAt(data, root))));
    } catch {
      return null;
    }
  };
}

export interface TakeChat {
  homedir: string;
  from?: SessionSource;
  /** Tools whose own chats are no use, as they get it. */
  except: readonly SessionSource[];
  tokens: number;
  /** What happens to the chat, for the question to the user: "give it to Codex". */
  purpose: string;
  interactive: boolean;
  confirm: (question: string) => Promise<boolean>;
}

/** The newest chat, or null when the user says no. */
export async function takeChat(config: ResolvedConfig, { homedir, from, except, tokens, purpose, interactive, confirm }: TakeChat): Promise<Handoff | null> {
  const on = sessionSources(config.root, homedir);
  const others = SESSION_SOURCES.filter((tool) => !except.includes(tool));
  const allowed = others.filter((tool) => on.includes(tool));
  let tools: readonly SessionSource[] = from ? [from] : allowed;
  // A chat can hold others that it took over. Each needs the user's leave too: for good, or with the answer below.
  let earlier = (tool: SessionSource, root: string): boolean => sessionSources(root, homedir).includes(tool);
  if (from ? !on.includes(from) : allowed.length === 0) {
    // Running the command is not yet a yes to reading: an agent can run commands too.
    if (!interactive) throw new Error(`you haven't let ctxfile read your chats in other tools. Allow it in your own terminal with: ctxfile sessions on${from ? ` ${from}` : ""}`);
    tools = from ? [from] : others;
    const where = from ? TOOL_NAMES[from] : "your other AI tools";
    if (!(await confirm(`Read your newest chat about ${config.root} in ${where}, with what it took over from other tools, and ${purpose}? Only this once; 'ctxfile sessions on' allows it for good.`))) return null;
    earlier = () => true;
  }
  const handoff = await newestHandoff(config, tools, { maxTokens: tokens, hidden: privateSessions(config, homedir), earlier, homedir });
  if (!handoff) {
    throw new Error(`found no chat about ${config.root} in ${tools.map((tool) => TOOL_NAMES[tool]).join(", ")}. Run this in the folder where you had the chat, or name it with --root. Chats that belong to a private thread are not taken along`);
  }
  return handoff;
}
