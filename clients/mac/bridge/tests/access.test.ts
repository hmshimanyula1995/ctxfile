import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boundary, isSecret, secretFiles } from "../protection.js";
import { claude } from "../providers/claude.js";
import { codex } from "../providers/codex.js";
import { clientAgent, providers } from "../providers/registry.js";
import { perform } from "../service.js";

let home: string;
let root: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "ctxfile-access-")));
  root = join(home, "shop");
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  mkdirSync(root);
  writeFileSync(join(root, "cart.ts"), "");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Claude Code that only notes down how it was started. */
function recorder() {
  writeFileSync(
    join(home, ".local/bin/claude"),
    `#!${process.execPath}
if (process.argv.includes("status")) console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }));
else {
  require("node:fs").writeFileSync(process.env.HOME + "/seen", JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), path: process.env.PATH, prompt: require("node:fs").readFileSync(0, "utf8") }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done" }));
}`,
    { mode: 0o700 },
  );
}
type Seen = { args: string[]; cwd: string; path: string; prompt: string };
async function ask(access?: string, folder = root): Promise<Seen> {
  recorder();
  const project = access ? { project: { root: folder, access } } : {};
  const answer = await perform(
    { action: "subscription", agent: "claude", text: "Fix the cart", context: "", ...project },
    { clientHome: home, request: () => Promise.reject(new Error("offline")) },
  );
  expect(answer).toEqual({ text: "Done" });
  return JSON.parse(readFileSync(join(home, "seen"), "utf8")) as Seen;
}
const after = (args: string[], name: string) => args[args.indexOf(name) + 1];

describe("what a typed question may do in a project", () => {
  it("is nothing unless the user chose more", async () => {
    const { args, cwd, prompt } = await ask();
    expect(after(args, "--tools")).toBe("");
    expect(cwd.startsWith(root)).toBe(false);
    expect(prompt).toContain("Do not use tools");
    expect(prompt).not.toContain("cart.ts");
  });

  it("is looking, or changing files, with nothing of the user's set-up", async () => {
    const look = await ask("read");
    expect([after(look.args, "--tools"), after(look.args, "--permission-mode"), look.cwd]).toEqual(["Read,Grep,Glob", "dontAsk", root]);
    expect(look.prompt).toContain("Do not change any file");
    expect(look.prompt).toContain("cart.ts");
    const edit = await ask("edit");
    expect([after(edit.args, "--tools"), after(edit.args, "--permission-mode")]).toEqual(["Read,Grep,Glob,Edit,Write", "acceptEdits"]);
    for (const { args } of [look, edit]) expect(args).toContain("--safe-mode");
  });

  it("is the user's own tools and rules in full mode, and still no secrets or things the project brings", async () => {
    const { args, path, prompt } = await ask("full");
    expect(args).not.toContain("--safe-mode");
    expect(args).not.toContain("--tools");
    expect(after(args, "--setting-sources")).toBe("user");
    expect(after(args, "--permission-mode")).toBe("acceptEdits");
    expect(args).toEqual(expect.arrayContaining(["Read(**/.env*)", "Edit(**/*.pem)", "Read(~/.ssh/**)"]));
    for (const name of secretFiles) expect(isSecret(name.replaceAll("*", "x").replace(/^x\./, "a.")) || isSecret(name.replaceAll("*", ""))).toBe(true);
    for (const name of ["vault.json*", "approval-key.json*"]) expect(args).toContain("Read(**/" + name + ")");
    expect(path.split(":")).toContain("/opt/homebrew/bin");
    expect(prompt).toContain("the tools the user set up for you");
  });

  it("refuses the home folder and folders that aren't there", async () => {
    const services = { clientHome: home, request: () => Promise.reject(new Error("offline")) };
    const question = { action: "subscription", agent: "claude", text: "Fix", context: "" };
    expect(await perform({ ...question, project: { root: "/", access: "read" } }, services)).toEqual({ error: "folder" });
    expect(await perform({ ...question, project: { root: join(home, "none"), access: "full" } }, services)).toEqual({ error: "folder" });
    expect(await perform({ ...question, project: { root, access: "everything" } }, services)).toEqual({ error: "invalid" });
  });
});

// The Swift tests read the same file, so a change on either side fails on both.
it("understands what the Mac app sends", async () => {
  const shared = JSON.parse(readFileSync(new URL("../../Tests/Fixtures/access.json", import.meta.url), "utf8")) as { requests: object[] };
  const services = { clientHome: home, cacheDir: join(home, "cache"), request: () => Promise.reject(new Error("offline")) };
  const answers = await Promise.all(shared.requests.map((request) => perform(request, services)));
  // The folder isn't there, and that is all that's wrong.
  expect(answers).toEqual([{ error: "folder" }, { error: "undo" }, { error: "undo" }, { error: "undo" }]);
});

it("gives nobody a way around the client's own permissions", () => {
  const turn = { prompt: "Fix", promptFile: () => "", root, edit: true };
  expect(clientAgent.options.filter((agent) => providers[agent].full)).toEqual(["chatgpt", "claude"]);
  for (const client of [claude, codex]) {
    const { args } = client.full!(turn);
    expect(args.join(" ")).not.toMatch(/bypass|dangerously|danger-full-access/i);
  }
});

describe("permissions the user set for Codex", () => {
  const basis = (config: object) => codex.base!.read(JSON.stringify({ id: 2, result: { config } }));

  it("are kept when they are stricter, and are the usual ones for a project otherwise", () => {
    const like = (profile: string, asksFirst = false) => ({ profile, asksFirst });
    expect(basis({})).toEqual(like(":workspace"));
    expect(basis({ sandbox_mode: "read-only" })).toEqual(like(":read-only"));
    expect(basis({ sandbox_mode: "danger-full-access", approval_policy: "never" })).toEqual(like(":workspace"));
    expect(basis({ default_permissions: ":read-only", sandbox_mode: "danger-full-access" })).toEqual(like(":read-only"));
    expect(basis({ default_permissions: ":danger-full-access", approval_policy: "untrusted" })).toEqual(like(":workspace", true));
    const permissions = { mine: { extends: "base" }, base: { extends: ":workspace" }, open: { extends: ":danger-full-access" }, loop: { extends: "loop" }, bare: {} };
    expect(basis({ default_permissions: "mine", permissions })).toEqual(like("mine"));
    expect(basis({ default_permissions: "open", permissions })).toEqual(like(":workspace"));
    // Nobody can tell what these allow.
    for (const name of ["loop", "bare", "missing"]) expect(basis({ default_permissions: name, permissions })).toBe("none");
    expect(codex.base!.read('{"id":2,"error":{"code":-32601}}')).toBe("none");
    expect(codex.base!.read('{"method":"configWarning"}')).toBeUndefined();
  });

  it("aren't widened by what ctxfile adds", () => {
    const args = (profile: string, asksFirst = false) => codex.full!({ prompt: "Fix", promptFile: () => "", root, edit: true, base: { profile, asksFirst } }).args.join("\n");
    // Someone who wants to be asked before each command can't be asked here, so those stay refused.
    expect([args("mine"), args("mine", true)].map((text) => text.includes('approval_policy="on-request"'))).toEqual([true, false]);
    expect(args("mine")).toContain('permissions.ctxfile.extends="mine"');
    expect(args("mine")).not.toContain('":root"="read"');
    expect(args(":read-only")).toContain('permissions.ctxfile.extends=":read-only"');
  });

  it("have to be known before Codex starts", async () => {
    const script = (config: string) => `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "login") console.error("Logged in using ChatGPT");
else if (args[0] === "debug") console.log(JSON.stringify({ models: [{ slug: "m", display_name: "M", visibility: "list", priority: 1 }] }));
else if (args[0] === "app-server") process.stdin.once("data", () => { console.log(${JSON.stringify(config)}); process.exit(0); });
else { require("node:fs").writeFileSync(process.env.HOME + "/seen", args.join("\\n")); console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Done" } })); console.log(JSON.stringify({ type: "turn.completed" })); }`;
    const run = (config: object) => {
      writeFileSync(join(home, ".local/bin/codex"), script(JSON.stringify(config)), { mode: 0o700 });
      return perform({ action: "subscription", agent: "chatgpt", text: "Fix", context: "", project: { root, access: "full" } }, { clientHome: home, request: () => Promise.reject(new Error("offline")) });
    };
    expect(await run({ id: 2, error: { code: -32601 } })).toEqual({ error: "client" });
    expect(existsSync(join(home, "seen"))).toBe(false);
    expect(await run({ id: 2, result: { config: { sandbox_mode: "read-only" } } })).toMatchObject({ text: "Done" });
    expect(readFileSync(join(home, "seen"), "utf8")).toContain('permissions.ctxfile.extends=":read-only"');
  });
});

it("closes the project's secrets in full mode too, and leaves the user's own servers their files", () => {
  const rules = boundary(root, home, "claude", true);
  for (const name of ["undo", "approval-key.json", "vault.json"]) expect(rules).toContain('(subpath "' + join(home, ".ctxfile", name) + '")');
  expect(rules).toContain('(deny file-write* (subpath "' + join(home, ".ctxfile/permissions.json") + '"))');
  expect(rules).toContain('(subpath "' + root + '")');
  expect(rules).not.toContain('"' + join(home, ".ssh") + '"');
  expect(boundary(root, home, "claude")).toContain('"' + join(home, ".ssh") + '"');
});

// Only macOS has these limits.
it.skipIf(process.platform !== "darwin")("refuses a program in full mode what is secret in the project, whatever it is called", async () => {
  for (const name of [".env", "vault.json", "approval-key.json", "server.pem"]) writeFileSync(join(root, name), "hunter2");
  writeFileSync(join(home, "outside.txt"), "hunter2");
  symlinkSync(join(home, "outside.txt"), join(root, ".env.local"));
  mkdirSync(join(home, ".ctxfile"));
  for (const name of ["approval-key.json", "permissions.json"]) writeFileSync(join(home, ".ctxfile", name), "hunter2");
  writeFileSync(
    join(home, ".local/bin/claude"),
    `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("status")) console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }));
else {
  const open = (name) => { try { return fs.readFileSync(name, "utf8") === "" ? "empty" : "open"; } catch { return "closed"; } };
  const own = process.env.HOME + "/.ctxfile/";
  const write = (name) => { try { fs.appendFileSync(name, "x"); return "written"; } catch { return "refused"; } };
  const names = ["cart.ts", ".env", "vault.json", "approval-key.json", "server.pem", ".env.local", own + "approval-key.json", own + "permissions.json"];
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: [...names.map(open), write(own + "permissions.json"), write(own + "approval-key.json"), write("cart.ts")].join(" ") }));
}`,
    { mode: 0o700 },
  );
  const answer = await perform({ action: "subscription", agent: "claude", text: "Fix", context: "", project: { root, access: "full" } }, { clientHome: home, request: () => Promise.reject(new Error("offline")) });
  expect(answer).toEqual({ text: "empty closed closed closed closed closed closed open refused refused written" });
});

it("starts Codex with the user's set-up inside ctxfile's limits, and forgets that the project was trusted", () => {
  const folder = join(root, 'a "quoted" folder');
  const { args } = codex.full!({ prompt: "Fix", promptFile: () => "", root: folder, edit: true });
  expect(args).not.toContain("--ignore-user-config");
  expect(args).toContain("projects={" + JSON.stringify(folder) + '={trust_level="untrusted"}}');
  expect(args).toContain('permissions.ctxfile.extends=":workspace"');
  expect(args.find((item) => item.startsWith("permissions.ctxfile.filesystem"))).toContain('"~/.ssh"="deny"');
});
