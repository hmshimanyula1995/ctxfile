import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import type { ResolvedConfig } from "../../config.js";
import type { SessionDigest } from "../../engine/types.js";
import type { Connector } from "../types.js";
import { buildDigest, type Digest, type Turn } from "./digest.js";

/**
 * Shared harness for file-based session connectors. Every supported tool
 * reduces to the same loop: find this project's recent transcript files,
 * parse each into user/assistant turns, digest, redact. Adapters supply the
 * tool-specific parts; the harness owns ordering, capping, per-file fault
 * isolation, and the SessionDigest shape.
 */

export interface TranscriptFile {
  filePath: string;
  sessionId: string;
  mtimeMs: number;
}

export interface TranscriptAdapter {
  /** Connector name shown in meta.connectors, e.g. "codex-sessions". */
  name: string;
  /** SessionDigest.source label, e.g. "codex". */
  source: string;
  isEnabled(config: ResolvedConfig): boolean;
  /** Candidate transcript files for this project; may throw (harness catches). */
  listFiles(config: ResolvedConfig): TranscriptFile[];
  /** Parse one transcript's raw text into ordered turns; tolerate garbage. */
  parseTurns(raw: string): Turn[];
}

export interface TranscriptConnectorOptions {
  maxSessions?: number;
  maxTokensPerSession?: number;
  /** How a chat becomes text; defaults to its newest turns, briefly. */
  digest?: Digest;
}

export function createTranscriptConnector(
  adapter: TranscriptAdapter,
  options: TranscriptConnectorOptions = {}
): Connector {
  const maxSessions = options.maxSessions ?? 3;
  const maxTokensPerSession = options.maxTokensPerSession ?? 2_000;
  const digest = options.digest ?? buildDigest;

  return {
    name: adapter.name,

    isEnabled(config): boolean {
      try {
        return adapter.isEnabled(config);
      } catch {
        return false;
      }
    },

    async snapshot({ config }) {
      const sessions = newestSessions(adapter.listFiles(config), maxSessions, (file) => {
        const turns = adapter.parseTurns(readFileSync(file.filePath, "utf8"));
        if (turns.length === 0) return null;
        return {
          source: adapter.source,
          sessionId: file.sessionId,
          startedAt: turns[0]?.timestamp ?? null,
          lastActiveAt: turns[turns.length - 1]?.timestamp ?? new Date(file.mtimeMs).toISOString(),
          turnCount: turns.length,
          digest: digest(turns, maxTokensPerSession),
        };
      });
      return { sessions };
    },
  };
}

/** Reads a byte range without loading the file (transcripts can be huge). */
export function readBytes(filePath: string, start: number, length: number): string {
  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, start);
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

const LINES_CHUNK_BYTES = 1024 * 1024;
/** Longer than any message. A tool can print more than fits into a string. */
const MAX_LINE_BYTES = 64 * 1024 * 1024;

/** A file's lines, one after the other, without holding all of it. Lines beyond any use are skipped. */
export function* eachLine(filePath: string): Generator<string> {
  const fd = openSync(filePath, "r");
  try {
    const chunk = Buffer.alloc(LINES_CHUNK_BYTES);
    let parts: Buffer[] = [];
    let size = 0;
    const add = (part: Buffer): void => {
      size += part.length;
      if (size <= MAX_LINE_BYTES) parts.push(Buffer.from(part));
      else parts = [];
    };
    const line = (): string => {
      const text = Buffer.concat(parts).toString("utf8");
      [parts, size] = [[], 0];
      return text;
    };
    for (let read = readSync(fd, chunk); read > 0; read = readSync(fd, chunk)) {
      let from = 0;
      for (let end = chunk.indexOf(NEWLINE); end !== -1 && end < read; end = chunk.indexOf(NEWLINE, from)) {
        add(chunk.subarray(from, end));
        yield line();
        from = end + 1;
      }
      add(chunk.subarray(from, read));
    }
    if (size > 0) yield line();
  } finally {
    closeSync(fd);
  }
}

const CHUNK_BYTES = 4 * 1024;
const NEWLINE = 0x0a;

/** The whole first line of a file and no more of it, or null when it can't be read or has no end within maxBytes. */
export function readFirstLine(filePath: string, maxBytes = 1024 * 1024): string | null {
  try {
    const fd = openSync(filePath, "r");
    try {
      const chunks: Buffer[] = [];
      for (let start = 0; start < maxBytes; start += CHUNK_BYTES) {
        const chunk = Buffer.alloc(CHUNK_BYTES);
        const read = readSync(fd, chunk, 0, CHUNK_BYTES, start);
        const end = chunk.subarray(0, read).indexOf(NEWLINE);
        chunks.push(chunk.subarray(0, end === -1 ? read : end));
        if (end !== -1 || read < CHUNK_BYTES) return Buffer.concat(chunks).toString("utf8");
      }
      return null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** An id as a tool wrote it, or the file's name when it is missing or no text. */
export function sessionIdOr(id: unknown, fromName: string): string {
  return typeof id === "string" && id.trim() ? id : fromName;
}

/** When a file was last written, or null when it is gone or a link to nothing. */
export function modifiedAt(filePath: string): number | null {
  try {
    return statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

/** What belongs to a conversation as it is now, without the ways it left: from its last entry back to the start. */
export function currentBranch<Entry>(
  entries: Entry[],
  { id, before, last }: { id: (entry: Entry) => unknown; before: (entry: Entry) => unknown; last: unknown }
): Entry[] {
  const byId = new Map(entries.map((entry) => [id(entry), entry]));
  const branch = new Set<Entry>();
  let next = last;
  while (typeof next === "string") {
    const entry = byId.get(next);
    if (!entry || branch.has(entry)) break;
    branch.add(entry);
    next = before(entry);
  }
  return entries.filter((entry) => branch.has(entry));
}

/** The most files that are read only because they were written after the chats found so far. */
const MAX_TOUCHED = 60;

/**
 * The sessions with the newest conversations. One without a word takes no other's place. Files are read by when they
 * were written, which is never before the last words in them. A file can be written much later, though, by a copy or a
 * sync, so the next one is read as well for as long as it could hold something newer.
 */
export function newestSessions<File extends { mtimeMs: number }>(
  files: File[],
  maxSessions: number,
  digest: (file: File) => SessionDigest | null
): SessionDigest[] {
  const sessions: { session: SessionDigest; at: number }[] = [];
  for (const file of [...files].sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    const last = sessions[maxSessions - 1];
    if (last && (last.at >= file.mtimeMs || sessions.length >= maxSessions + MAX_TOUCHED)) break;
    try {
      const session = digest(file);
      if (!session) continue;
      sessions.push({ session, at: Date.parse(session.lastActiveAt ?? "") || file.mtimeMs });
      sessions.sort((a, b) => b.at - a.at);
    } catch {
      // unreadable, damaged or gone: skip it, never fail the run
    }
  }
  return sessions.slice(0, maxSessions).map(({ session }) => session);
}

/** Extracts plain text from the string-or-blocks content shapes most tools use. */
export function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block;
        if (block !== null && typeof block === "object") {
          const rec = block as Record<string, unknown>;
          if (typeof rec["text"] === "string") return rec["text"];
        }
        return "";
      })
      .filter((s) => s !== "")
      .join("\n");
  }
  return "";
}
