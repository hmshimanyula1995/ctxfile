import { spawn } from "node:child_process";
import { findProgram, safeEnvironment } from "../programs.js";

const OPENERS: Partial<Record<NodeJS.Platform, readonly [string, ...string[]]>> = { darwin: ["open"], win32: ["cmd", "/c", "start", ""] };

/** Opens an address with the user's own browser. When that doesn't work, there still is the address in the terminal. */
export function openBrowser(url: string, root: string): void {
  const [program, ...args] = OPENERS[process.platform] ?? ["xdg-open"];
  const { file } = findProgram([program], root);
  if (file === null) return;
  spawn(file, [...args, url], { stdio: "ignore", detached: true, env: safeEnvironment(root) })
    .on("error", () => undefined)
    .unref();
}
