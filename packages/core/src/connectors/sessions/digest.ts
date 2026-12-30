import { estimateTokens, truncateToTokens } from "../../engine/tokens.js";
import { redactContent } from "../../redact.js";

export interface Turn {
  role: string;
  text: string;
  timestamp: string | null;
}

/** Turns a chat into text within a token budget. */
export type Digest = (turns: Turn[], maxTokens: number) => string;

const MAX_TOKENS_PER_TURN = 400;

/**
 * Builds a redacted digest from conversation turns, filling the token budget
 * from the most recent turn backwards (recent context is the valuable part).
 */
export function buildDigest(turns: Turn[], maxTokens: number): string {
  const parts: string[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!;
    // Secrets go before anything is cut: half a token no longer looks like one.
    const capped = truncateToTokens(redactContent(turn.text).text, MAX_TOKENS_PER_TURN).text;
    const entryText = `${turn.role}: ${capped}`;
    const cost = estimateTokens(entryText);
    if (used + cost > maxTokens) break;
    parts.unshift(entryText);
    used += cost;
  }
  return redactContent(parts.join("\n---\n")).text;
}

/** A digest cut to fewer tokens: the oldest turns go first, and only the newest is ever shortened. */
export function newestTurns(digest: string, maxTokens: number): string {
  const turns = digest.split(/\n---\n(?=(?:user|assistant): )/);
  while (turns.length > 1 && estimateTokens(turns.join("\n---\n")) > maxTokens) turns.shift();
  return truncateToTokens(turns.join("\n---\n"), maxTokens).text;
}

const SEPARATOR = "\n---\n";
/** Kept free for the line that says how much was left out. */
const GAP_TOKENS = 20;

/**
 * A chat for the agent that takes it over: whole when it fits, and otherwise
 * what it began with and as many of the newest turns as there is room for.
 * What was left out is said, so the reader doesn't take the rest for all of it.
 */
export function buildHandoff(turns: Turn[], maxTokens: number): string {
  const written = (turn: Turn, room: number): string => `${turn.role}: ${truncateToTokens(redactContent(turn.text).text, Math.max(0, room - 3)).text}`;
  const cost = (text: string): number => estimateTokens(text + SEPARATOR);
  const [first, ...later] = turns;
  if (!first) return "";
  if (later.length === 0) return written(first, maxTokens);
  const whole = turns.map((turn) => `${turn.role}: ${redactContent(turn.text).text}`).join(SEPARATOR);
  if (estimateTokens(whole) <= maxTokens) return redactContent(whole).text;

  // Neither the beginning nor one long answer takes the room of the others.
  const opening = written(first, Math.floor(maxTokens / 6));
  const mostPerTurn = Math.floor(maxTokens / 4);
  let left = maxTokens - cost(opening) - GAP_TOKENS;
  const recent: string[] = [];
  for (const turn of [...later].reverse()) {
    const text = written(turn, mostPerTurn);
    if (cost(text) > left) break;
    recent.unshift(text);
    left -= cost(text);
  }
  const missing = later.length - recent.length;
  const gap = missing === 0 ? [] : [`[${missing} ${missing === 1 ? "message" : "messages"} in between left out]`];
  return redactContent([opening, ...gap, ...recent].join(SEPARATOR)).text;
}
