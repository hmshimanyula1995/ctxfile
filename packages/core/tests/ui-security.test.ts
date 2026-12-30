import { describe, expect, it } from "vitest";
import { createOneTimeLink, generateToken, hostAllowed, ownerOf, tokenMatches } from "../src/ui/security.js";

describe("ui security primitives", () => {
  it("generateToken returns unique 43-char base64url strings", () => {
    const a = generateToken();
    const b = generateToken();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 bytes base64url, no padding
  });

  it("tokenMatches accepts only the exact token", () => {
    const t = generateToken();
    expect(tokenMatches(t, t)).toBe(true);
    expect(tokenMatches(t, t + "x")).toBe(false);
    expect(tokenMatches(t, t.slice(0, -1))).toBe(false);
    expect(tokenMatches(t, "")).toBe(false);
    expect(tokenMatches(t, null)).toBe(false);
    expect(tokenMatches(t, undefined)).toBe(false);
  });

  it("lets a link be used once, by its code, and only for a minute", () => {
    let now = 0;
    const link = createOneTimeLink(() => now);
    expect([link.use("wrong"), link.use(link.code), link.use(link.code)]).toEqual([false, true, false]);
    const late = createOneTimeLink(() => now);
    now = 61_000;
    expect(late.use(late.code)).toBe(false);
  });

  it("tells whose connection it is from the table Linux keeps", () => {
    const table = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:128B 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1",
      "   1: 0100007F:128B 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 2 1",
      "   2: 0100007F:C350 0100007F:128B 01 00000000:00000000 00:00000000 00000000  1001        0 3 1",
      "   3: 0000000000000000FFFF00000100007F:C351 0000000000000000FFFF00000100007F:128B 01 0:0 0:0 0  1002        0 4 1",
    ].join("\n");
    expect([50_000, 50_001, 50_002].map((from) => ownerOf(table, from, 4747))).toEqual([1001, 1002, null]);
  });

  it("hostAllowed accepts only 127.0.0.1/localhost with the exact port", () => {
    expect(hostAllowed("127.0.0.1:4747", 4747)).toBe(true);
    expect(hostAllowed("localhost:4747", 4747)).toBe(true);
    expect(hostAllowed("localhost:4748", 4747)).toBe(false);
    expect(hostAllowed("evil.example:4747", 4747)).toBe(false);
    expect(hostAllowed("127.0.0.1.evil.example:4747", 4747)).toBe(false);
    expect(hostAllowed(undefined, 4747)).toBe(false);
    expect(hostAllowed("127.0.0.1", 4747)).toBe(false); // no port → reject
  });
});
