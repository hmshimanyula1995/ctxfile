import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { SESSION_SOURCES } from "./permissions.js";

/**
 * What 'ctxfile switch' gave to an agent. That agent's own chat begins with
 * "read this file", so the file is kept for a while: when the user switches
 * again, the next agent still learns how it all began. Only this user can read it.
 */

const part = z.object({
  tool: z.enum(SESSION_SOURCES),
  /** The mark of its session, not the id: a tool can write anything there, and the agent can read this. */
  session: z.string(),
  /** The project it is about. Its private threads and permissions are kept there, wherever the work goes on. */
  root: z.string(),
  /** The data folder that project had then, which says what is private. */
  data: z.string(),
  /** What the user asked for first in this very chat, not in one before it. */
  title: z.string(),
  chat: z.string(),
  /** When it was handed over first. Its week isn't longer because the user switches again. */
  at: z.number(),
});
const kept = z.object({
  /** The project, and the agent's own folder if it got one. It is given on nowhere else. */
  roots: z.array(z.string()).min(1),
  /** What the user asked the agent to do with it. */
  request: z.string(),
  /** The chats, oldest first. Each says where it comes from, so that none is given on without leave. */
  parts: z.array(part).min(1),
});
/** One chat of those that led up to this one. */
export type HandoverPart = z.infer<typeof part>;
export type KeptHandover = z.infer<typeof kept>;

export const sessionMark = (id: string): string => createHash("sha256").update(id).digest("hex");

const folderOf = (homedir: string): string => path.join(homedir, ".ctxfile", "switch");
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

const NAME = /^chat-[A-Za-z0-9]{6}$/;
const FILES = ["handover.md", "chat.json"] as const;

const expired = (folder: string): boolean => Date.now() - lstatSync(folder).mtimeMs > KEEP_MS;

/** Removes what is too old, file by file: a folder with anything else in it isn't, or no longer, only ours. */
function sweep(base: string): void {
  if (!lstatSync(base).isDirectory()) throw new Error(`${base} is a link; ctxfile keeps no chats there`);
  for (const name of readdirSync(base)) {
    const old = path.join(base, name);
    try {
      if (!NAME.test(name) || !lstatSync(old).isDirectory() || !expired(old)) continue;
      const inside = readdirSync(old);
      if (inside.some((file) => !FILES.some((own) => own === file))) continue;
      inside.forEach((file) => unlinkSync(path.join(old, file)));
      rmdirSync(old);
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
  const file = path.join(folder, FILES[0]);
  writeFileSync(file, text, { mode: 0o600 });
  writeFileSync(path.join(folder, FILES[1]), JSON.stringify(handover), { mode: 0o600 });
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
    const base = folderOf(homedir);
    const folder = path.join(base, name);
    const file = path.join(folder, FILES[1]);
    // Behind a link is something that ctxfile didn't write.
    if (!lstatSync(base).isDirectory() || !lstatSync(folder).isDirectory() || !lstatSync(file).isFile()) return null;
    // Its time is over even when nothing has cleared it away yet.
    if (expired(folder)) return null;
    const { parts, ...rest } = kept.parse(JSON.parse(readFileSync(file, "utf8")));
    return { ...rest, parts: parts.filter(({ at }) => Date.now() - at <= KEEP_MS) };
  } catch {
    return null;
  }
}
