import { describe, expect, it } from "vitest";
import { askAgent } from "../src/agent-programs.js";

const node = (script: string, question = "") => askAgent(process.platform === "win32" ? "node" : process.execPath, ["-e", script], question, process.cwd());

describe("askAgent", () => {
  it("gives the question on stdin and takes the answer from stdout", async () => {
    expect(await node("process.stdin.setEncoding('utf8').on('data', (text) => process.stdout.write('heard ' + text.length))", "x".repeat(200_000))).toMatch(/^heard/);
  });

  it("says why there is no answer", async () => {
    await expect(node("console.error('first'); console.error('not signed in'); process.exit(2)")).rejects.toThrow(/^not signed in$/);
    await expect(node("process.exit(3)")).rejects.toThrow("code 3");
    await expect(node("")).rejects.toThrow("no answer");
    await expect(askAgent("ctxfile-no-such-agent", [], "", process.cwd())).rejects.toThrow("not installed");
  });

  it("marks the agent as asked, and survives one that doesn't read the question", async () => {
    expect(await node("process.stdin.destroy(); console.log(process.env.CTXFILE_ASKED)", "x".repeat(2_000_000))).toBe("1");
  });
});
