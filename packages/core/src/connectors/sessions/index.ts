import { SESSION_SOURCES, sessionSources, type SessionSource } from "../../permissions.js";
import type { ResolvedConfig } from "../../config.js";
import { estimateTokens, TokenBudget } from "../../engine/tokens.js";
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

/** A handoff needs how a chat began, so more of a Codex file is read than for a digest. */
const HANDOFF_TAIL_BYTES = 32 * 1024 * 1024;

interface ReadOptions {
  maxSessions?: number;
  maxTokensPerSession?: number;
  digest?: Digest;
}

const CREATE: Record<SessionSource, (options?: ReadOptions) => Connector> = {
  "claude-code": (options) => createClaudeCodeConnector(options),
  cursor: (options) => createCursorConnector(options),
  codex: (options) => createCodexConnector({ ...options, ...(options?.digest ? { maxTailBytes: HANDOFF_TAIL_BYTES } : {}) }),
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
}

const lastActive = ({ lastActiveAt }: SessionDigest): number => Date.parse(lastActiveAt ?? "") || 0;

/**
 * The newest chat about this project in any of these tools, as text for the
 * agent that takes it over. The caller made sure that the user allows it, and
 * names the sessions of private threads, which are given to nobody. One tool
 * that can't be read doesn't hide the others.
 */
export async function newestHandoff(
  config: ResolvedConfig,
  tools: readonly SessionSource[],
  { maxTokens, hidden }: { maxTokens: number; hidden: ReadonlySet<string> }
): Promise<Handoff | null> {
  const found: Handoff[] = [];
  const failures: unknown[] = [];
  for (const tool of tools) {
    const openings = new Map<string, string>();
    const digest = (turns: Turn[], room: number): string => {
      const text = buildHandoff(turns, room);
      openings.set(text, turns[0]?.text ?? "");
      return text;
    };
    try {
      const connector = CREATE[tool]({ maxSessions: hidden.size + 1, maxTokensPerSession: maxTokens, digest });
      if (!connector.isEnabled(config)) continue;
      const { sessions = [] } = await connector.snapshot({ config, budget: new TokenBudget(maxTokens) });
      found.push(...sessions.filter(({ sessionId }) => !hidden.has(sessionId)).map((session) => ({ ...session, tool, opening: openings.get(session.digest) ?? "" })));
    } catch (error) {
      failures.push(error);
    }
  }
  if (found.length === 0 && failures.length > 0) throw failures[0];
  return found.sort((a, b) => lastActive(b) - lastActive(a))[0] ?? null;
}
