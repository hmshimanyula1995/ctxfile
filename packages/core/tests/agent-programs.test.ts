import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_PROGRAMS, askAgent, openAgent } from "../src/agent-programs.js";
import { findProgram, safeEnvironment } from "../src/programs.js";
import { realPath } from "../src/paths.js";
import { closedGit, gitIn } from "../src/project-git.js";
import { DENIED_GLOBS, inAnyCase, isDeniedPath } from "../src/redact.js";

const node = (script: string, question = "") => askAgent("node", () => ["-e", script], question, os.tmpdir());

describe("askAgent", () => {
  it("gives the question on stdin and takes the answer from stdout", async () => {
    expect(await node("process.stdin.setEncoding('utf8').on('data', (text) => process.stdout.write('heard ' + text.length))", "x".repeat(200_000))).toMatch(/^heard/);
  });

  it("says why there is no answer", async () => {
    await expect(node("console.error('first'); console.error('not signed in'); process.exit(2)")).rejects.toThrow(/^not signed in$/);
    await expect(node("process.exit(3)")).rejects.toThrow("code 3");
    await expect(node("")).rejects.toThrow("no answer");
    await expect(askAgent("ctxfile-no-such-agent", () => [], "", process.cwd())).rejects.toThrow("not installed");
  });

  it("shows no part of a secret whose beginning didn't fit", async () => {
    const script = "console.error('see ghp_' + 'a1B2'.repeat(9) + ' ' + 'y'.repeat(63970)); process.exitCode = 2";
    await expect(node(script)).rejects.toThrow(/^it ended with code 2$/);
    await expect(node(script + "; console.error('not signed in')")).rejects.toThrow(/^not signed in$/);
  });

  it("marks the agent as asked, and survives one that doesn't read the question", async () => {
    expect(await node("process.stdin.destroy(); console.log(process.env.CTXFILE_ASKED)", "x".repeat(2_000_000))).toBe("1");
  });
});

describe("finding a program", () => {
  let base: string;
  let root: string;
  const WINDOWS = process.platform === "win32";
  const put = (folder: string, name = "codex") => {
    mkdirSync(folder, { recursive: true });
    const file = path.join(folder, WINDOWS ? `${name}.cmd` : name);
    writeFileSync(file, WINDOWS ? "@echo impostor\r\n" : "#!/bin/sh\necho impostor\n");
    chmodSync(file, 0o755);
    return file;
  };
  const find = (...folders: string[]) => findProgram(["codex"], root, { env: { PATH: folders.join(path.delimiter) }, endings: [".exe", ".cmd"] });

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "cb-programs-")));
    root = path.join(base, "repo", "packages", "shop");
    mkdirSync(root, { recursive: true });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it("passes over the ones that come with the project, also those npm puts on the PATH", () => {
    const [own, bin] = [path.join(base, "bin"), path.join(root, "node_modules", ".bin")];
    const around = path.join(base, "repo", "node_modules", ".bin");
    for (const folder of [bin, around, root]) put(folder);
    expect(find(bin, around, root)).toEqual({ file: null, inProject: true });
    const file = put(own);
    expect(find(bin, around, root, own)).toEqual({ file, inProject: false });
    expect(find(path.join(base, "none"))).toEqual({ file: null, inProject: false });
    expect(safeEnvironment(root, { PATH: [bin, ".", around, own].join(path.delimiter), HOME: "h" })).toMatchObject({ PATH: own, HOME: "h" });
  });

  it.skipIf(WINDOWS)("isn't led into the project by a link", () => {
    put(path.join(root, "tools"));
    symlinkSync(path.join(root, "tools"), path.join(base, "bin"));
    expect(find(path.join(base, "bin"))).toEqual({ file: null, inProject: true });
  });

  it("runs the user's own git, also when the project brings one", async () => {
    vi.stubEnv("PATH", [path.dirname(put(path.join(root, "node_modules", ".bin"), "git")), process.env.PATH].join(path.delimiter));
    expect(await gitIn(root)(["--version"])).toMatch(/^git version/);
    expect(await gitIn(base, { project: root })(["--version"])).toMatch(/^git version/);
    await expect(closedGit(gitIn(root))).resolves.toBeDefined();
  });

  it("lets Codex see the project, the system and its own program, and never the home folder", () => {
    vi.stubEnv("HOME", base);
    vi.stubEnv("USERPROFILE", base);
    const opened = (...parts: string[]) => {
      const args = AGENT_PROGRAMS.codex!.ask.args(path.join(base, ...parts, "codex"), root);
      const files = args.find((arg) => arg.startsWith("permissions.ctxfile.filesystem="))!;
      expect(files).toContain("':minimal'='read'");
      expect(files).not.toContain("':root'");
      return [...files.matchAll(/'([^']+)'='read'/g)].map((match) => match[1]).filter((place) => place !== ":minimal" && place !== ".");
    };
    expect(opened("bin")).toEqual([path.join(base, "bin")]);
    expect(opened(".local", "bin")).toEqual([path.join(base, ".local", "bin")]);
    expect(opened(".codex", "packages", "1.0", "bin")).toEqual([path.join(base, ".codex", "packages", "1.0")]);
    expect(opened(".nvm", "lib", "node_modules", "@openai", "codex", "bin")).toEqual([path.join(base, ".nvm", "lib", "node_modules", "@openai")]);
  });

  it("keeps chats closed as files and as folders, and where the user moved them", () => {
    const rules = () => ["claude-code", "codex"].map((agent) => AGENT_PROGRAMS[agent as "codex"]!.ask.args("/opt/agent", root).join(" "));
    vi.stubEnv("CODEX_HOME", path.join(root, "my codex"));
    const place = `${realPath(root).replaceAll("\\", "/")}/my codex/sessions`;
    const [claude, codex] = rules();
    expect(claude).toContain(`Read(/${place}/**)`);
    expect(codex).toContain(`'${place}'='deny'`);
    for (const rule of [claude, codex]) for (const name of ["history.jsonl", "projects/**"].map(inAnyCase)) expect(rule).toContain(`**/.${inAnyCase("claude")}/${name}`);
    vi.stubEnv("CODEX_HOME", path.join(root, "it's"));
    expect(rules).toThrow(/can't be kept closed/);
  });

  it("doesn't take the settings of the project's git along into a folder of its own", async () => {
    vi.stubEnv("GIT_DIR", path.join(root, ".git"));
    const script = ["-e", "process.exit(process.env.GIT_DIR ? 3 : 4)"];
    if (process.platform === "win32") script[1] = script[1]!.replaceAll(" ", "");
    expect(await openAgent("node", script, root, { root })).toBe(3);
    expect(await openAgent("node", script, base, { root })).toBe(4);
  });

  it("says what is wrong instead of starting one", async () => {
    vi.stubEnv("PATH", path.dirname(put(path.join(root, "node_modules", ".bin"))));
    await expect(askAgent("codex", () => [], "", root)).rejects.toThrow(/only inside the project/);
    await expect(openAgent("codex", [], base, { root })).rejects.toThrow(/only inside the project.*--print/);
  });
});

it("closes the same files with patterns as by name", () => {
  for (const glob of DENIED_GLOBS) expect(isDeniedPath(glob.replaceAll("*", "")), glob).toBe(true);
  const samples = [".env", ".env.local", "a.pem", "a.key", "id_rsa", "id_rsa.pub", "id_ed25519", "id_ecdsa", "id_dsa", "a.p12", "a.pfx", "a.p8", "a.ppk", ".npmrc", ".netrc", "credentials", "aws-credentials.json", "a.keystore", "approval-key.json", "vault.json"];
  const patterns = DENIED_GLOBS.map((glob) => new RegExp(`^${inAnyCase(glob).split("*").map((part) => part.replace(/[.]/g, "\\.")).join(".*")}$`));
  for (const name of samples.flatMap((sample) => [sample, sample.toUpperCase()])) {
    expect([name, isDeniedPath(name), patterns.some((pattern) => pattern.test(name))]).toEqual([name, true, true]);
  }
});
