import os from "node:os";
import { SESSION_SOURCES, sessionSources, type SessionSource } from "../../permissions.js";
import type { ResolvedConfig } from "../../config.js";
import { estimateTokens, TokenBudget, truncateToTokens } from "../../engine/tokens.js";
import { keptHandover, type HandoverPart } from "../../kept-handovers.js";
import { realPath } from "../../paths.js";
import type { SessionDigest } from "../../engine/types.js";
import type { Connector } from "../types.js";
import { createAiderConnector } from "./aider.js";
import { createClaudeCodeConnector } from "./claudeCode.js";
import { createCodexConnector } from "./codex.js";
import { createCursorConnector } from "./cursor.js";
import { buildHandoff, newestTurns, type Digest, type Turn } from "./digest.js";
import { createGeminiConnector } from "./gemini.js";
import { createHermesConnector } from "./hermes.js";
import { createOpenClawConnector } from "./openclaw.js";
import { createOpenCodeConnector } from "./opencode.js";

interface ReadOptions {
  maxSessions?: number;
  maxTokensPerSession?: number;
  digest?: Digest;
}

const CREATE: Record<SessionSource, (options?: ReadOptions) => Connector> = {
  "claude-code": (options) => createClaudeCodeConnector(options),
  cursor: (options) => createCursorConnector(options),
  // A handoff needs how a chat began, so all of the file is read and not only its end.
  codex: (options) => createCodexConnector({ ...options, ...(options?.digest ? { maxTailBytes: Infinity } : {}) }),
  opencode: (options) => createOpenCodeConnector(options),
  gemini: (options) => createGeminiConnector(options),
  aider: (options) => createAiderConnector(options),
  openclaw: (options) => createOpenClawConnector(options),
  hermes: (options) => createHermesConnector(options),
};

/** The most of the token budget that chats may take, shared by the tools that are on. Files get the rest. */
const SHARE = 1 / 3;

/** The newest chats that fit; the one that no longer does is cut. */
function fit(sessions: SessionDigest[], room: number, budget: TokenBudget): SessionDigest[] {
  let left = Math.min(room, budget.remaining());
  return sessions.flatMap((session) => {
    const digest = newestTurns(session.digest, left);
    const tokens = estimateTokens(digest);
    if (digest === "" || !budget.take(tokens)) return [];
    left -= tokens;
    return [{ ...session, digest }];
  });
}

/** One connector per tool. Each reads nothing until the user allowed that tool for the project. */
export function createSessionConnectors(homedir?: string): Connector[] {
  return SESSION_SOURCES.map((source) => {
    const connector = CREATE[source]();
    return {
      name: connector.name,
      first: true,
      isEnabled: (config) => sessionSources(config.root, homedir).includes(source) && connector.isEnabled(config),
      async snapshot(input) {
        const { sessions = [], ...rest } = await connector.snapshot(input);
        const { root, tokenBudget } = input.config;
        const room = Math.floor((tokenBudget * SHARE) / Math.max(1, sessionSources(root, homedir).length));
        return { ...rest, sessions: fit(sessions, room, input.budget) };
      },
    };
  });
}

export interface Handoff extends SessionDigest {
  /** The tool the chat was in. */
  tool: SessionSource;
  /** What the user asked first, as text nobody has cleaned up. */
  opening: string;
  /** The chats this one took over with 'ctxfile switch', oldest first; only those the user lets out. */
  before: HandoverPart[];
}

export interface HandoffOptions {
  maxTokens: number;
  /** The sessions of a project's private threads, which are given to nobody. */
  hidden: (root: string) => ReadonlySet<string>;
  /** Whether a chat of this tool about that project may be given out as part of one that took it over. */
  earlier: (tool: SessionSource, root: string) => boolean;
  homedir?: string;
}

/** How the questions of 'ctxfile ask' begin. They aren't chats the user had. */
export const QUESTION = "A question from ctxfile ask.";

/** Of the room for a chat, what the one before it may take. */
const SHARE_BEFORE = 1 / 3;
/** How many chats of a tool are looked at: at first the newest, and more only while all of them are no use. */
const [FIRST_LOOK, LAST_LOOK] = [1, 512];

/** The newest turns of the earlier chats, each with where it was. */
function earlierChats(parts: HandoverPart[], room: number): HandoverPart[] {
  let left = room;
  const kept: HandoverPart[] = [];
  for (const part of [...parts].reverse()) {
    const { text } = truncateToTokens(part.chat, left);
    if (text === "" || left <= 0) break;
    kept.unshift({ ...part, chat: text });
    left -= estimateTokens(text);
  }
  return kept;
}

const lastActive = ({ lastActiveAt }: SessionDigest): number => Date.parse(lastActiveAt ?? "") || 0;

/**
 * The newest chat about this project in any of these tools, as text for the
 * agent that takes it over. The caller made sure that the user allows it. One
 * tool that can't be read doesn't hide the others.
 */
export async function newestHandoff(
  config: ResolvedConfig,
  tools: readonly SessionSource[],
  { maxTokens, hidden, earlier, homedir = os.homedir() }: HandoffOptions
): Promise<Handoff | null> {
  const found: Handoff[] = [];
  const failures: unknown[] = [];
  const root = realPath(config.root);
  /** A private chat can lie at the root of others, so with one of those nothing of the row is given out. */
  const allowed = (parts: HandoverPart[]): HandoverPart[] =>
    parts.some((part) => hidden(part.root).has(part.session)) ? [] : parts.filter((part) => earlier(part.tool, part.root));
  const here = hidden(config.root);

  /** The newest chat of a tool among this many. */
  const look = async (tool: SessionSource, maxSessions: number): Promise<Handoff | null> => {
    const chats: (Pick<Handoff, "opening" | "before"> & { text: string })[] = [];
    // The connector gets a number in place of the text, since two chats can read the same.
    const digest = (turns: Turn[], room: number): string => {
      const [first, ...later] = turns;
      const handed = first ? keptHandover(homedir, first.text) : null;
      // One of another project says nothing here, not even what was asked for.
      const kept = handed?.roots.some((own) => realPath(own) === root) ? handed : null;
      // It began by reading a file; what the user asked for is what stood in there.
      const text = first && kept
        ? buildHandoff([{ ...first, text: kept.request }, ...later], Math.floor(room * (1 - SHARE_BEFORE)))
        : buildHandoff(turns, room);
      const before = allowed(kept?.parts ?? []);
      chats.push({ text, opening: before[0]?.title ?? kept?.request ?? first?.text ?? "", before });
      return `handoff:${chats.length - 1}`;
    };
    const connector = CREATE[tool]({ maxSessions, maxTokensPerSession: maxTokens, digest });
    if (!connector.isEnabled(config)) return null;
    const { sessions = [] } = await connector.snapshot({ config, budget: new TokenBudget(maxTokens) });
    const useful = sessions.flatMap((session): Handoff[] => {
      const chat = chats[Number(/^handoff:(\d+)$/.exec(session.digest)?.[1] ?? NaN)];
      if (!chat || here.has(session.sessionId) || chat.opening.startsWith(QUESTION)) return [];
      return [{ ...session, tool, digest: chat.text, opening: chat.opening, before: chat.before }];
    });
    return useful.sort((a, b) => lastActive(b) - lastActive(a))[0] ?? null;
  };

  for (const tool of tools) {
    try {
      let chat: Handoff | null = null;
      // Some tools count empty chats too, so a short answer doesn't mean that there are no more.
      for (let many = FIRST_LOOK; chat === null && many <= LAST_LOOK; many *= 8) chat = await look(tool, many);
      if (chat !== null) found.push(chat);
    } catch (error) {
      failures.push(error);
    }
  }
  if (found.length === 0 && failures.length > 0) throw failures[0];
  const newest = found.sort((a, b) => lastActive(b) - lastActive(a))[0];
  return newest ? { ...newest, before: earlierChats(newest.before, Math.floor(maxTokens * SHARE_BEFORE)) } : null;
}

/** Tools that have chats on this computer, as far as can be told without reading any. */
export function toolsWithChats(config: ResolvedConfig): SessionSource[] {
  return SESSION_SOURCES.filter((tool) => CREATE[tool]().isEnabled(config));
}
