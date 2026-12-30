import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

it("starts Codex with the user's set-up inside ctxfile's limits, and forgets that the project was trusted", () => {
  const folder = join(root, 'a "quoted" folder');
  const { args } = codex.full!({ prompt: "Fix", promptFile: () => "", root: folder, edit: true });
  expect(args).not.toContain("--ignore-user-config");
  expect(args).toContain("projects={" + JSON.stringify(folder) + '={trust_level="untrusted"}}');
  expect(args).toContain('permissions.ctxfile.extends=":workspace"');
  expect(args.find((item) => item.startsWith("permissions.ctxfile.filesystem"))).toContain('"~/.ssh"="deny"');
});
