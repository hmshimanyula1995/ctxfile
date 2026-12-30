import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

/** Per-server-start bearer token for the local UI API. */
export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Constant-time token comparison; hashing first equalizes lengths so timingSafeEqual never throws. */
export function tokenMatches(expected: string, provided: string | null | undefined): boolean {
  if (!provided) return false;
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(provided).digest();
  return timingSafeEqual(a, b);
}

/**
 * DNS-rebinding defense: a malicious page at attacker.com can point its own
 * DNS at 127.0.0.1 and bypass CORS entirely — the Host header is the tell.
 */
export function hostAllowed(hostHeader: string | undefined, port: number): boolean {
  return hostHeader === `127.0.0.1:${port}` || hostHeader === `localhost:${port}`;
}

export interface OneTimeLink {
  code: string;
  /** True for the right code, once and only for a minute. */
  use(code: string): boolean;
}

export function createOneTimeLink(now = Date.now): OneTimeLink {
  const code = generateToken();
  let until = now() + 60_000;
  return {
    code,
    use(given) {
      if (now() > until || !tokenMatches(code, given)) return false;
      until = -Infinity;
      return true;
    },
  };
}

/** Whose program holds the connection from one port of this computer to another, by the table Linux keeps; null when it isn't in there. */
export function ownerOf(table: string, from: number, to: number): number | null {
  const isAt = (place: string | undefined, port: number): boolean => place?.endsWith(`0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}`) ?? false;
  const row = table.split("\n").map((line) => line.trim().split(/\s+/)).find(([, own, other]) => isAt(own, from) && isAt(other, to));
  return row ? Number(row[7]) : null;
}

/**
 * Whether the connection can come from another user of this computer, who saw
 * the link in the list of programs and is faster than the browser. Only Linux
 * tells. Elsewhere the link is in that list for a moment only.
 */
export function mayBeSomebodyElse(from: number, to: number): boolean {
  if (process.platform !== "linux") return false;
  const owners = ["/proc/net/tcp", "/proc/net/tcp6"].map((file) => {
    try {
      return ownerOf(readFileSync(file, "utf8"), from, to);
    } catch {
      return null;
    }
  });
  // The system's own user can do anything anyway, and passes connections on for others.
  return !owners.some((owner) => owner === 0 || (owner !== null && owner === process.getuid?.()));
}
