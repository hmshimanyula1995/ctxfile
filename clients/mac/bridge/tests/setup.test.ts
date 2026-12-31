import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claude } from "../providers/claude.js";
import { clientAgent, providers } from "../providers/registry.js";
import { perform, type DesktopServices } from "../service.js";
import { running } from "./support/running.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ctxfile-setup-"));
  mkdirSync(join(home, ".local/bin"), { recursive: true });
});
afterEach(() => rmSync(home, { force: true, recursive: true }));

function program(name: string, script: string) {
  writeFileSync(join(home, ".local/bin", name), "#!" + process.execPath + "\n" + script, { mode: 0o700 });
}

/** Download servers that lead through these addresses and then answer with this script. */
function serving(script: string, { way = ["https://releases.openai.com/codex/install.sh"], status = 200 }: { way?: string[]; status?: number } = {}): { services: DesktopServices; asked: string[] } {
  const asked: string[] = [];
  const request: DesktopServices["request"] = async (from, init) => {
    // Followed by itself, a redirect would reach whoever it names before anyone could look.
    expect(init?.redirect).toBe("manual");
    asked.push(String(from));
    const next = way[asked.length - 1];
    return next === undefined ? new Response(script, { status }) : new Response(null, { status: 302, headers: { location: next } });
  };
  return { services: { clientHome: home, request }, asked };
}
const offline: DesktopServices["request"] = async () => {
  throw new Error("offline");
};
const installs = '#!/bin/sh\nset -eu\nprintf "#!/bin/sh\\necho 1.0\\n" > "$HOME/.local/bin/codex"\nchmod 700 "$HOME/.local/bin/codex"\n';

// The Swift tests read the same file, so a change on either side fails on both.
it("agrees with the Mac app on who can be set up, and how", async () => {
  const shared = JSON.parse(readFileSync(new URL("../../Tests/Fixtures/setup.json", import.meta.url), "utf8")) as {
    installers: object;
    browser: string[];
    requests: object[];
  };
  const agents = clientAgent.options;
  const hosts = agents.flatMap((agent) => (providers[agent].installer ? [[agent, new URL(providers[agent].installer.url).hostname]] : []));
  expect(Object.fromEntries(hosts)).toEqual(shared.installers);
  expect(agents.filter((agent) => providers[agent].signsInByBrowser)).toEqual(shared.browser);
  for (const request of shared.requests) expect(await perform(request, { clientHome: home, request: offline })).not.toEqual({ error: "invalid" });
});

describe("installing a client", () => {
  it("runs the company's own installer in the user's home, without questions or keys of the user", async () => {
    const { services, asked } = serving(installs + 'env > "$HOME/seen"\npwd >> "$HOME/seen"\n');
    process.env.OPENAI_API_KEY = "sk-of-the-user";
    try {
      expect(await perform({ action: "install", agent: "chatgpt" }, services)).toEqual({});
    } finally {
      delete process.env.OPENAI_API_KEY;
    }
    expect(asked).toEqual(["https://chatgpt.com/codex/install.sh", "https://releases.openai.com/codex/install.sh"]);
    const seen = readFileSync(join(home, "seen"), "utf8");
    expect(seen).toContain("CODEX_NON_INTERACTIVE=1");
    // The installer leaves the user's shell settings alone when its folder is already known.
    expect(seen).toContain("PATH=" + join(home, ".local/bin") + ":");
    expect(seen).not.toContain("sk-of-the-user");
    expect(existsSync(seen.trim().split("\n").at(-1)!)).toBe(false);
  });

  it("downloads nothing when the client is there already", async () => {
    program("codex", "");
    const { services, asked } = serving(installs);
    expect(await perform({ action: "install", agent: "chatgpt" }, services)).toEqual({});
    expect(asked).toEqual([]);
  });

  const own = "https://releases.openai.com/install.sh";
  it.each([
    ["comes from somewhere else", { way: ["https://releases.openai.com.example.org/install.sh"] }, 1],
    ["comes without encryption", { way: ["http://releases.openai.com/install.sh"] }, 1],
    ["comes from another port or with a name in it", { way: ["https://someone@releases.openai.com:8443/install.sh"] }, 1],
    ["went through somebody else on its way back", { way: [own, "https://example.org/", own] }, 2],
    ["never arrives", { way: Array<string>(20).fill(own) }, 6],
    ["is an error page", { way: [], status: 503 }, 1],
    ["is only the beginning of the script", { way: [], status: 206 }, 1],
  ])("runs nothing that %s, and asks nobody else", async (_, options, times) => {
    const { services, asked } = serving(installs, options);
    expect(await perform({ action: "install", agent: "chatgpt" }, services)).toEqual({ error: "install" });
    expect(readdirSync(join(home, ".local/bin"))).toEqual([]);
    expect(asked).toHaveLength(times);
    expect(asked.every((url) => ["chatgpt.com", "releases.openai.com"].includes(new URL(url).host))).toBe(true);
  });

  it("stops a download when the user stops it", async () => {
    const stop = new AbortController();
    const request: DesktopServices["request"] = (_, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("stopped"))));
    const work = perform({ action: "install", agent: "chatgpt" }, { clientHome: home, request, signal: stop.signal });
    stop.abort();
    expect(await work).toEqual({ error: "install" });
  });

  it("follows a redirect within the same server", async () => {
    const { services, asked } = serving(installs, { way: ["/codex/v2/install.sh"] });
    expect(await perform({ action: "install", agent: "chatgpt" }, services)).toEqual({});
    expect(asked[1]).toBe("https://chatgpt.com/codex/v2/install.sh");
  });

  it("takes a web page for no installer, and says so when one fails or installs nothing", async () => {
    for (const script of ["<!doctype html><p>Sign in to this network", "#!/bin/sh\nexit 3\n", "#!/bin/sh\nexit 0\n"]) {
      expect(await perform({ action: "install", agent: "claude" }, serving(script, { way: [] }).services)).toEqual({ error: "install" });
    }
    expect(await perform({ action: "install", agent: "chatgpt" }, { clientHome: home, request: offline })).toEqual({ error: "install" });
  });

  it("offers it only where the official installer is known to check its download", async () => {
    for (const agent of ["gemini", "grok", "muse"]) {
      const { services, asked } = serving(installs);
      expect(await perform({ action: "install", agent }, services)).toEqual({ error: "install" });
      expect(asked).toEqual([]);
    }
  });

  it("ends the installer and all it started when the user stops it", async () => {
    const stop = new AbortController();
    const { services } = serving('#!/bin/sh\nsleep 60 &\necho $! > "$HOME/child"\nwait\n');
    const work = perform({ action: "install", agent: "chatgpt" }, { ...services, signal: stop.signal });
    while (!existsSync(join(home, "child")) || !readFileSync(join(home, "child"), "utf8").trim()) await new Promise((resolve) => setTimeout(resolve, 20));
    const child = Number(readFileSync(join(home, "child"), "utf8"));
    stop.abort();
    expect(await work).toEqual({ error: "install" });
    expect(running(child)).toBe(false);
  });
});

describe("signing in with the browser", () => {
  const services = () => ({ clientHome: home, request: offline });

  it("lets Codex do it and only tells whether it worked", async () => {
    program(
      "codex",
      `const fs = require("node:fs"), file = process.env.HOME + "/signed-in", args = process.argv.slice(2).join(" ");
       if (args === "login") { console.log("https://auth.example/?secret"); fs.writeFileSync(file, ""); }
       else if (args === "login status") { if (!fs.existsSync(file)) process.exit(1); console.error("Logged in using ChatGPT"); }`,
    );
    expect(await perform({ action: "signIn", agent: "chatgpt" }, services())).toEqual({});
  });

  it("doesn't take the end of the program for a sign-in", async () => {
    program("codex", 'if (process.argv[3] === "status") process.exit(1);');
    expect(await perform({ action: "signIn", agent: "chatgpt" }, services())).toEqual({ error: "signIn" });
  });

  it("never signs in to Claude itself: that stays in Claude Code's own window", async () => {
    program("claude", 'require("node:fs").writeFileSync(process.env.HOME + "/ran", "");');
    expect(await perform({ action: "signIn", agent: "claude" }, services())).toEqual({ error: "client" });
    expect(existsSync(join(home, "ran"))).toBe(false);
  });
});

describe("limits of the plan", () => {
  const codex = (answer: object) =>
    program(
      "codex",
      `if (process.argv[2] !== "app-server") process.exit(9);
       // Like the real one, it stops answering once nobody can ask any more.
       process.stdin.on("end", () => process.exit(0));
       let said = "";
       process.stdin.on("data", (data) => {
         said += data;
         if (!said.includes("rateLimits/read") || said === "done") return;
         said = "done";
         console.log(JSON.stringify({ id: 1, result: {} }));
         console.log(JSON.stringify({ method: "configWarning", params: {} }));
         setTimeout(() => console.log(JSON.stringify(${JSON.stringify(answer)})), 50);
       });`,
    );
  const ask = () => perform({ action: "limits" }, { clientHome: home, request: offline });

  it("asks Codex, and leaves out who can't say", async () => {
    codex({ id: 2, result: { rateLimits: { primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: 1798650600 }, secondary: { usedPercent: 140, windowDurationMins: null }, planType: "plus" } } });
    program("claude", "process.exit(1)");
    expect(await ask()).toEqual({ limits: { chatgpt: { reached: false, windows: [{ used: 23, minutes: 300, resets: 1798650600 }, { used: 100 }] } } });
  });

  it("knows a plan that is used up", async () => {
    codex({ id: 2, result: { ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 100 }, rateLimitReachedType: "rate_limit_reached" } } });
    expect(await ask()).toMatchObject({ limits: { chatgpt: { reached: true } } });
  });

  it("asks only the one that was meant", async () => {
    codex({ id: 2, result: { rateLimits: { primary: { usedPercent: 5 } } } });
    const services = { clientHome: home, request: offline };
    expect(await perform({ action: "limits", agent: "claude" }, services)).toEqual({ limits: {} });
    expect(await perform({ action: "limits", agent: "chatgpt" }, services)).toMatchObject({ limits: { chatgpt: { reached: false } } });
  });

  it("says nothing when Codex is signed out, answers something else or isn't there", async () => {
    expect(await ask()).toEqual({ limits: {} });
    for (const answer of [{ id: 2, error: { code: -32600, message: "authentication required" } }, { id: 2, result: { rateLimits: {} } }]) {
      codex(answer);
      expect(await ask()).toEqual({ limits: {} });
    }
  });

  it("takes Claude's from an answer, also when that answer is that nothing is left", async () => {
    const event = (status: string, utilization: number) =>
      JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status, unifiedWindows: { five_hour: { utilization, resetsAt: 1798650600 }, seven_day: { utilization: 0.04 } } } });
    expect(claude.limitsIn?.(event("allowed", 0.05))).toEqual({ reached: false, windows: [{ minutes: 300, used: 5, resets: 1798650600 }, { minutes: 10_080, used: 4 }] });
    expect(claude.limitsIn?.('{"type":"rate_limit_event","rate_limit_info":{"status":"allowed"}}')).toBeUndefined();
    program(
      "claude",
      `if (process.argv.includes("status")) console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }));
       else { console.log(${JSON.stringify(event("rejected", 1))}); console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Kontingent erschöpft" })); process.exit(1); }`,
    );
    const answer = await perform({ action: "subscription", agent: "claude", text: "Hello", context: "" }, { clientHome: home, request: offline });
    const shared = JSON.parse(readFileSync(new URL("../../Tests/Fixtures/setup.json", import.meta.url), "utf8")) as { limited: object };
    expect(Object.keys(answer).sort()).toEqual(Object.keys(shared.limited).sort());
    expect(answer).toEqual({ error: "limit", limits: { claude: { reached: true, windows: [{ minutes: 300, used: 100, resets: 1798650600 }, { minutes: 10_080, used: 4 }] } } });
  });
});
