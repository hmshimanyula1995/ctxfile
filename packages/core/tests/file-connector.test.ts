import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { loadOrCreateApprovalKey } from "../src/approval-keys.js";
import { loadConfig } from "../src/config.js";
import { fileConnector } from "../src/connectors/file.js";
import { createVaultConnectors } from "../src/connectors/vault.js";
import { buildContext } from "../src/engine/build.js";
import { TokenBudget } from "../src/engine/tokens.js";
import { allowSettings, settingsRequest } from "../src/permissions.js";

describe("fileConnector", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cb-files-"));
    writeFileSync(path.join(dir, ".gitignore"), "ignored.log\nbuild/\n");
    writeFileSync(path.join(dir, "ignored.log"), "should not appear");
    mkdirSync(path.join(dir, "build"));
    writeFileSync(path.join(dir, "build", "artifact.js"), "generated");
    writeFileSync(path.join(dir, ".env"), "SECRET=supersecret");
    writeFileSync(path.join(dir, "PLAN.md"), "# The Plan\nShip ctxfile.");
    writeFileSync(path.join(dir, "README.md"), "# Readme\nHello.");
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fixture" }));
    mkdirSync(path.join(dir, "src"));
    writeFileSync(
      path.join(dir, "src", "index.ts"),
      'const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";\nexport const x = 1;\n'
    );
    writeFileSync(path.join(dir, "binary.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function snapshot(budgetTokens = 50_000) {
    const config = loadConfig({ root: dir, env: {} });
    return fileConnector.snapshot({ config, budget: new TokenBudget(budgetTokens) });
  }

  it("is always enabled", () => {
    const config = loadConfig({ root: dir, env: {} });
    expect(fileConnector.isEnabled(config)).toBe(true);
  });

  it("collects files but respects .gitignore", async () => {
    const result = await snapshot();
    const paths = result.keyFiles!.map((f) => f.path);
    expect(paths).toContain("README.md");
    expect(paths).toContain("src/index.ts");
    expect(paths).not.toContain("ignored.log");
    expect(paths).not.toContain("build/artifact.js");
  });

  it("respects every ignore file that git does, and the closest one first", async () => {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const put = (file: string, text = "only here") => {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), text);
    };
    put(".gitignore", "*.local\n");
    put("shop/.gitignore", "keys.txt\n!shared.local\n/top.txt\n");
    put(".git/info/exclude", "mine.txt\n");
    const home = mkdtempSync(path.join(os.tmpdir(), "cb-files-home-"));
    try {
      vi.stubEnv("HOME", home);
      vi.stubEnv("USERPROFILE", home);
      mkdirSync(path.join(home, ".config", "git"), { recursive: true });
      writeFileSync(path.join(home, ".config", "git", "ignore"), "*.swp\n");
      for (const file of ["shop/keys.txt", "shop/deep/keys.txt", "shop/top.txt", "a.local", "shop/a.local", "mine.txt", "x.swp"]) put(file);
      const kept = ["keys.txt", "shop/shared.local", "shop/deep/top.txt"];
      for (const file of kept) put(file);
      const read = async () => (await snapshot()).keyFiles!.filter(({ content }) => content === "only here").map((file) => file.path).sort();
      expect(await read()).toEqual([...kept].sort());
      // The user can name another list, and the project can't name one instead.
      writeFileSync(path.join(home, ".gitconfig"), "[core]\n\texcludesFile = ~/my-list\n");
      writeFileSync(path.join(home, "my-list"), "deep/\n");
      execFileSync("git", ["config", "core.excludesFile", "/dev/null"], { cwd: dir });
      expect(await read()).toEqual(["keys.txt", "shop/shared.local", "x.swp"]);
      // Also when that setting is in a file of its own.
      renameSync(path.join(home, ".gitconfig"), path.join(home, "more.gitconfig"));
      writeFileSync(path.join(home, ".gitconfig"), "[include]\n\tpath = ~/more.gitconfig\n");
      expect(await read()).toEqual(["keys.txt", "shop/shared.local", "x.swp"]);
      // One that isn't named in full lies in the repository, wherever ctxfile was started.
      writeFileSync(path.join(home, "more.gitconfig"), "[core]\n\texcludesFile = lists/mine\n");
      put("lists/mine", "deep/\n*.swp\n");
      expect(await read()).toEqual(["keys.txt", "shop/shared.local"]);
      writeFileSync(path.join(home, "more.gitconfig"), "[core]\n\texcludesFile = ~/my-list\n");
      if (process.platform === "win32") return;
      // Git follows a link to the user's own list, and none that the project brings.
      renameSync(path.join(home, "my-list"), path.join(home, "dotfiles-list"));
      symlinkSync(path.join(home, "dotfiles-list"), path.join(home, "my-list"));
      writeFileSync(path.join(home, "secret-list"), "keys.txt\n");
      rmSync(path.join(dir, ".gitignore"));
      symlinkSync(path.join(home, "secret-list"), path.join(dir, ".gitignore"));
      expect(await read()).toEqual(["a.local", "keys.txt", "shop/a.local", "shop/shared.local", "x.swp"]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("leaves out in a folder of a repository what the whole repository does", async () => {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const app = path.join(dir, "packages", "app");
    mkdirSync(path.join(app, "deep"), { recursive: true });
    for (const file of ["a.local", "local.txt", "kept.txt", "deep/top.txt", "own.txt"]) writeFileSync(path.join(app, file), "only here");
    writeFileSync(path.join(dir, ".gitignore"), "*.local\n/packages/app/own.txt\n");
    writeFileSync(path.join(dir, "packages", ".gitignore"), "!a.local\n");
    mkdirSync(path.join(dir, ".git", "info"), { recursive: true });
    const exclude = path.join(dir, ".git", "info", "exclude");
    writeFileSync(exclude, "/packages/app/local.txt\n/kept.txt\n/top.txt\n");
    const read = async (root = app) => {
      const { keyFiles } = await fileConnector.snapshot({ config: loadConfig({ root, env: {} }), budget: new TokenBudget(50_000) });
      return keyFiles!.map((file) => file.path).sort();
    };
    expect(await read()).toEqual(["a.local", "deep/top.txt", "kept.txt"]);
    // Whoever opens a folder that is ignored as a whole wants to work in it.
    writeFileSync(exclude, "/packages/\n");
    expect(await read()).toEqual(["a.local", "deep/top.txt", "kept.txt", "local.txt", "own.txt"]);
    // One that a closer list takes back in isn't, and the rest of all lists goes on counting, as it does in git.
    writeFileSync(exclude, "/packages/\ndeep/\nkept.txt\n");
    writeFileSync(path.join(dir, ".gitignore"), "!/packages/\n!/packages/app/deep/\n/packages/app/own.txt\n");
    writeFileSync(path.join(app, "deep", "kept.txt"), "only here");
    const inGit = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "."], { cwd: app, encoding: "utf8" }).trim().split("\n").sort();
    expect(inGit).toEqual(["a.local", "deep/top.txt", "local.txt"]);
    expect(await read()).toEqual(inGit);
    // The same through a link to the folder.
    if (process.platform === "win32") return;
    const alias = path.join(os.tmpdir(), `cb-files-alias-${path.basename(dir)}`);
    symlinkSync(app, alias);
    try {
      expect(await read(alias)).toEqual(inGit);
    } finally {
      rmSync(alias);
    }
  });

  it("tells names apart by their case where git does", async () => {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    mkdirSync(path.join(dir, "sub"));
    writeFileSync(path.join(dir, ".gitignore"), "*.txt\n");
    writeFileSync(path.join(dir, "sub", ".gitignore"), "!PUBLIC.txt\n");
    writeFileSync(path.join(dir, "sub", "public.txt"), "x");
    for (const ignorecase of ["false", "true"]) {
      execFileSync("git", ["config", "core.ignorecase", ignorecase], { cwd: dir });
      const inGit = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "sub"], { cwd: dir, encoding: "utf8" });
      expect(inGit.includes("public.txt")).toBe(ignorecase === "true");
      expect((await snapshot()).keyFiles!.some((file) => file.path === "sub/public.txt")).toBe(ignorecase === "true");
    }
  });

  it.skipIf(process.platform === "win32")("takes no ignore list from where the project's .git leads", async () => {
    const other = mkdtempSync(path.join(os.tmpdir(), "cb-files-other-"));
    try {
      for (const folder of [other, dir]) execFileSync("git", ["init", "-q"], { cwd: folder });
      mkdirSync(path.join(other, ".git", "info"), { recursive: true });
      writeFileSync(path.join(other, ".git", "info", "exclude"), "README.md\n");
      const read = async () => (await snapshot()).keyFiles!.map((file) => file.path);
      rmSync(path.join(dir, ".git", "info"), { recursive: true, force: true });
      symlinkSync(path.join(other, ".git", "info"), path.join(dir, ".git", "info"));
      expect(await read()).toContain("README.md");
      rmSync(path.join(dir, ".git"), { recursive: true });
      writeFileSync(path.join(dir, ".git"), `gitdir: ${path.join(other, ".git")}\n`);
      expect(await read()).toContain("README.md");
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("leaves no git behind that still runs in the folder", async () => {
    const bin = mkdtempSync(path.join(os.tmpdir(), "cb-files-bin-"));
    const log = path.join(bin, "log");
    const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho begins >> "${log}"\n"${git}" "$@"\ncode=$?\ncase "$*" in *--show-toplevel*) ;; *) sleep 0.1;; esac\necho ends >> "${log}"\nexit $code\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
    try {
      for (const isRepository of [false, true]) {
        if (isRepository) execFileSync(git, ["init", "-q"], { cwd: dir });
        await snapshot();
        const lines = readFileSync(log, "utf8").trim().split("\n");
        expect(lines.length).toBeGreaterThan(2);
        expect(lines.filter((line) => line === "ends")).toHaveLength(lines.length / 2);
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("never reads denied paths like .env", async () => {
    const result = await snapshot();
    const paths = result.keyFiles!.map((f) => f.path);
    expect(paths).not.toContain(".env");
    expect(JSON.stringify(result)).not.toContain("supersecret");
  });

  it("leaves out what Aider keeps in the project: chats are read only after the user allows it", async () => {
    for (const name of [".aider.chat.history.md", ".aider.input.history", ".aider.conf.yml"]) writeFileSync(path.join(dir, name), "the velvet plan");
    expect(JSON.stringify(await snapshot())).not.toContain("velvet plan");
  });

  it.each(["data", "my data [1]", "deep/er/store", ...(process.platform === "win32" ? [] : ["wh?t", "a*b", "!a\\\\b"])])("leaves out ctxfile's own data when it is kept in the project, in %s", async (cacheDir) => {
    const home = mkdtempSync(path.join(os.tmpdir(), "cb-files-home-"));
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const data = path.join(dir, cacheDir);
    mkdirSync(data, { recursive: true });
    writeFileSync(path.join(data, "notes.txt"), "kept by ctxfile");
    // The project can't put it back in: neither here nor in its .gitignore.
    writeFileSync(path.join(dir, ".gitignore"), `!${cacheDir}/**\n`);
    writeFileSync(path.join(dir, ".ctxfile.json"), JSON.stringify({ cacheDir, include: ["**"], exclude: ["!**"], vaults: [{ path: ".", exclude: ["!**"] }] }));
    const load = () => loadConfig({ root: dir, env: {}, homedir: home });
    const read = async () => {
      const config = load();
      const input = { config, budget: new TokenBudget(50_000) };
      const notes = await Promise.all(createVaultConnectors(config, home).map((vault) => vault.snapshot(input)));
      return JSON.stringify([await fileConnector.snapshot(input), notes]);
    };
    try {
      loadOrCreateApprovalKey(data);
      writeFileSync(path.join(data, "chat.md"), "kept by ctxfile");
      // Before the yes the folder may hold what an older version kept there; after it, it is in use.
      for (const agreed of [false, true]) {
        if (agreed) allowSettings(load(), settingsRequest(load())!.hash, home);
        expect(load().cacheDir === path.join(home, ".ctxfile")).toBe(!agreed);
        const text = await read();
        expect(text).toContain("Ship ctxfile");
        expect(text).not.toMatch(/kept by ctxfile|private_key|approval-key/);
      }
    } finally {
      said.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  describe("with a home folder that is read as a project or as notes", () => {
    let said: MockInstance;
    beforeEach(() => void (said = vi.spyOn(console, "error").mockImplementation(() => {})));
    afterEach(() => said.mockRestore());

    /** What files and notes give when `root` is the project and `notes` a vault, with `dir` as the home folder. */
    async function read(root: string, notes: string): Promise<string> {
      const config = { ...loadConfig({ root, env: {}, homedir: dir }), vaults: [{ path: notes, name: "notes", include: [], exclude: [] }] };
      const request = settingsRequest(config);
      if (request !== null) allowSettings(config, request.hash, dir);
      const input = { config, budget: new TokenBudget(50_000) };
      const [vault] = createVaultConnectors(config, dir);
      return JSON.stringify([await fileConnector.snapshot(input), await vault!.snapshot(input)]);
    }
    const keep = (folder: string) => {
      mkdirSync(folder, { recursive: true });
      for (const name of ["chat.md", "chat.txt"]) writeFileSync(path.join(folder, name), "kept by ctxfile");
    };

    it("leaves out ~/.ctxfile, also when another data folder is in use", async () => {
      keep(path.join(dir, ".ctxfile"));
      expect(await read(dir, dir)).not.toContain("kept by ctxfile");
      writeFileSync(path.join(dir, ".ctxfile.json"), JSON.stringify({ cacheDir: "data" }));
      keep(path.join(dir, "data"));
      const text = await read(dir, dir);
      expect(text).toContain("Ship ctxfile");
      expect(text).not.toContain("kept by ctxfile");
    });

    it.skipIf(process.platform === "win32")("leaves it out by its true place when ~/.ctxfile is a link", async () => {
      keep(path.join(dir, "dotfiles", "store"));
      symlinkSync(path.join(dir, "dotfiles", "store"), path.join(dir, ".ctxfile"));
      expect(await read(dir, dir)).not.toContain("kept by ctxfile");
    });

    it("reads nothing where the project or the notes are the data folder itself, and says so", async () => {
      const own = path.join(dir, ".ctxfile");
      keep(own);
      expect(await read(own, own)).toBe(JSON.stringify([{ keyFiles: [], plan: null }, { notes: [] }]));
      expect(said.mock.calls.join()).toMatch(/this project is the folder where ctxfile keeps its own data/);
      const project = path.join(dir, "src");
      writeFileSync(path.join(project, ".ctxfile.json"), JSON.stringify({ cacheDir: "." }));
      keep(project);
      expect(await read(project, project)).not.toContain("kept by ctxfile");
    });

    it("still reads a project that lies inside the data folder", async () => {
      const project = path.join(dir, ".ctxfile", "Workspace");
      mkdirSync(project, { recursive: true });
      writeFileSync(path.join(project, "notes.md"), "my own page");
      expect(await read(project, project)).toContain("my own page");
    });

    it.runIf(process.platform === "darwin" || process.platform === "win32")("knows the folder in upper and lower case", async () => {
      keep(path.join(dir, "Store"));
      writeFileSync(path.join(dir, ".ctxfile.json"), JSON.stringify({ cacheDir: "sTORE" }));
      expect(await read(dir, dir)).not.toContain("kept by ctxfile");
    });
  });

  it("never reads ctxfile's own keys and tokens, wherever they lie", async () => {
    for (const folder of [dir, path.join(dir, "src")]) {
      loadOrCreateApprovalKey(folder);
      writeFileSync(path.join(folder, "vault.json"), JSON.stringify({ token: "the velvet token" }));
      writeFileSync(path.join(folder, "memory.key"), "the velvet key");
    }
    expect(JSON.stringify(await snapshot())).not.toMatch(/private_key|approval-key|velvet/);
  });

  it.each([".ctxfile", "packages/app/.ctxfile", ".CTXFILE"])("doesn't read its own exports back in from %s", async (folder) => {
    mkdirSync(path.join(dir, folder), { recursive: true });
    writeFileSync(path.join(dir, folder, "context.json"), '{"sessions":["the velvet plan"]}');
    writeFileSync(path.join(dir, folder, "context.md"), "the velvet plan");
    writeFileSync(path.join(dir, ".ctxfile.json"), JSON.stringify({ vaults: [{ path: "." }] }));
    const config = loadConfig({ root: dir, env: {} });
    const input = { config, budget: new TokenBudget(50_000) };
    const [vault] = createVaultConnectors(config);
    expect(JSON.stringify([await fileConnector.snapshot(input), await vault!.snapshot(input)])).not.toContain("velvet plan");
  });

  it("comes before the user's notes, which get what the files left of the room", async () => {
    writeFileSync(path.join(dir, "PLAN.md"), `# The Plan\nShip ctxfile.\n${"One more step. ".repeat(150)}`);
    const notes = path.join(dir, "notes");
    mkdirSync(notes);
    for (let n = 0; n < 80; n += 1) writeFileSync(path.join(notes, `note-${n}.md`), `# Note ${n}\n${"many words ".repeat(30)}`);
    execFileSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(path.join(dir, ".ctxfile.json"), JSON.stringify({ tokenBudget: 2_000, exclude: ["notes/"], vaults: [{ path: "notes" }] }));
    const config = loadConfig({ root: dir, env: {} });
    const context = await buildContext(config, [...createVaultConnectors(config), fileConnector], null);
    expect(context.plan).toContain("Ship ctxfile");
    expect(context.keyFiles.map((file) => file.path)).toEqual(expect.arrayContaining(["PLAN.md", "README.md", "package.json", "src/index.ts"]));
    expect(context.meta.connectors.map(({ status }) => status)).toEqual(["ok", "ok"]);
  });

  it("redacts secrets in collected file content", async () => {
    const result = await snapshot();
    const indexFile = result.keyFiles!.find((f) => f.path === "src/index.ts");
    expect(indexFile).toBeDefined();
    expect(indexFile!.content).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(indexFile!.redactions).toBeGreaterThanOrEqual(1);
  });

  it("extracts the plan from PLAN.md and ranks it first", async () => {
    const result = await snapshot();
    expect(result.plan).toContain("Ship ctxfile");
    expect(result.keyFiles![0]!.path).toBe("PLAN.md");
  });

  it("never follows symlinks out of the root", async () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), "cb-files-outside-"));
    writeFileSync(path.join(outside, "secret.txt"), "SECRETLEAK");
    symlinkSync(path.join(outside, "secret.txt"), path.join(dir, "link.txt"));
    symlinkSync(outside, path.join(dir, "linkdir"));
    const result = await snapshot();
    const paths = result.keyFiles!.map((f) => f.path);
    expect(paths).not.toContain("link.txt");
    expect(paths.some((p) => p.startsWith("linkdir"))).toBe(false);
    expect(JSON.stringify(result)).not.toContain("SECRETLEAK");
    rmSync(outside, { recursive: true, force: true });
  });

  it("skips binary files", async () => {
    const result = await snapshot();
    const paths = result.keyFiles!.map((f) => f.path);
    expect(paths).not.toContain("binary.png");
  });

  it("honors include as an allowlist when set", async () => {
    writeFileSync(path.join(dir, ".ctxfile.json"), JSON.stringify({ notion: {}, include: ["src/**"] }));
    const config = loadConfig({ root: dir, env: {} });
    const result = await fileConnector.snapshot({ config, budget: new TokenBudget(50_000) });
    const paths = result.keyFiles!.map((f) => f.path);
    expect(paths).toContain("src/index.ts");
    expect(paths).not.toContain("README.md");
    expect(paths).not.toContain("package.json");
  });

  it("respects the token budget", async () => {
    const budget = new TokenBudget(20);
    const config = loadConfig({ root: dir, env: {} });
    const result = await fileConnector.snapshot({ config, budget });
    const total = result.keyFiles!.reduce((sum, f) => sum + f.tokens, 0);
    expect(total).toBeLessThanOrEqual(20);
  });

  it("truncates files larger than maxFileTokens", async () => {
    writeFileSync(path.join(dir, "big.txt"), "x".repeat(100_000));
    const result = await snapshot();
    const big = result.keyFiles!.find((f) => f.path === "big.txt");
    expect(big).toBeDefined();
    expect(big!.truncated).toBe(true);
    expect(big!.tokens).toBeLessThanOrEqual(4_000);
  });
});
