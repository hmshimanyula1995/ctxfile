import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SESSION_SOURCES, type SessionSource } from "./permissions.js";

/**
 * What 'ctxfile switch' gave to an agent. That agent's own chat begins with
 * "read this file", so the file is kept for a while: when the user switches
 * again, the next agent still learns how it all began. Only this user can read it.
 */

export interface KeptHandover {
  tool: SessionSource;
  /** The chat it holds and those that one took over, so none is given on after it became private. */
  sessions: string[];
  title: string;
  /** What the user asked the agent to do with it. */
  request: string;
  chat: string;
}

const folderOf = (homedir: string): string => path.join(homedir, ".ctxfile", "switch");
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

function sweep(folder: string): void {
  for (const name of readdirSync(folder)) {
    const old = path.join(folder, name);
    try {
      if (Date.now() - statSync(old).mtimeMs > KEEP_MS) rmSync(old, { recursive: true, force: true });
    } catch {
      // gone, or not ours to remove
    }
  }
}

/** Writes what the agent reads, and what the next switch needs; gives the agent's first message. */
export function keepHandover(homedir: string, handover: KeptHandover, text: string): { folder: string; prompt: string } {
  const base = folderOf(homedir);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  sweep(base);
  const folder = mkdtempSync(path.join(base, "chat-"));
  const file = path.join(folder, "handover.md");
  writeFileSync(file, text, { mode: 0o600 });
  writeFileSync(path.join(folder, "chat.json"), JSON.stringify(handover), { mode: 0o600 });
  return { folder, prompt: `Read ${file} in full. It holds the chat you take over and what to do now.` };
}

const PROMPT = /^Read .*[\\/]\.ctxfile[\\/]switch[\\/](chat-[A-Za-z0-9]{6})[\\/]handover\.md in full\./;

/** Whether a chat began with such a message, which says nothing to anybody else. */
export const isHandoverPrompt = (text: string): boolean => PROMPT.test(text);

/** What the agent was given whose chat begins with this message; null when it is no such message, or no longer kept. */
export function keptHandover(homedir: string, text: string): KeptHandover | null {
  const name = PROMPT.exec(text)?.[1];
  if (!name) return null;
  try {
    const kept = JSON.parse(readFileSync(path.join(folderOf(homedir), name, "chat.json"), "utf8")) as Partial<KeptHandover> | null;
    const tool = SESSION_SOURCES.find((source) => source === kept?.tool);
    const sessions = kept?.sessions;
    if (!tool || !Array.isArray(sessions) || !sessions.every((id) => typeof id === "string")) return null;
    if (typeof kept?.title !== "string" || typeof kept.request !== "string" || typeof kept.chat !== "string") return null;
    return { tool, sessions, title: kept.title, request: kept.request, chat: kept.chat };
  } catch {
    return null;
  }
}
