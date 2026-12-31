import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { FetchLike } from "ctxfile";
import { answerTo, execute, locate, status, type Client, type ClientFailure } from "./clients.js";
import type { PlanLimits } from "./providers/contract.js";
import { providers, type Agent } from "./providers/registry.js";

/** Getting a provider's client ready from inside the app: installing it, signing in, and what the plan still allows. */

const MAX_SCRIPT = 1_000_000;
const MAX_REDIRECTS = 5;

interface SetupOptions {
  agent: Agent;
  home?: string;
  signal?: AbortSignal;
}

/** The whole script or nothing: a connection that breaks off must not leave half of one to run. */
async function fetchInstaller(url: string, hosts: string[], request: FetchLike, stop?: AbortSignal): Promise<{ shell: string; script: string } | undefined> {
  const signal = AbortSignal.any([AbortSignal.timeout(30_000), ...(stop ? [stop] : [])]);
  let response: Response | undefined;
  let next: string | null = url;
  // A redirect may lead to the company's download server, and nobody else is even asked.
  for (let hops = 0; next !== null && hops <= MAX_REDIRECTS; hops += 1) {
    const from: URL = new URL(next);
    if (from.protocol !== "https:" || !hosts.includes(from.hostname) || from.port !== "" || from.username !== "") return;
    response = await request(from.href, { signal, redirect: "manual" });
    const target = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
    next = target === null ? null : new URL(target, from).href;
  }
  // Any other success can mean that it is only a part.
  if (next !== null || response?.status !== 200) return;
  const script = await response.text();
  // A sign-in page of a hotel's network, or a "not available here", comes without this line.
  const shell = /^#!(\/bin\/(?:ba)?sh)\s/.exec(script)?.[1];
  return shell && script.length <= MAX_SCRIPT ? { shell, script } : undefined;
}

/**
 * Runs the company's own installer, which puts the client into the user's home.
 * Only after the user asked for this one client.
 */
export async function install({ agent, home = homedir(), signal, request }: SetupOptions & { request: FetchLike }): Promise<{ error?: ClientFailure | "install" }> {
  const { installer } = providers[agent];
  if (!installer) return { error: "install" };
  if (locate(agent, home)) return {};
  const folder = mkdtempSync(join(tmpdir(), "ctxfile-install-"));
  try {
    const found = await fetchInstaller(installer.url, installer.hosts, request, signal);
    if (!found) return { error: "install" };
    const file = join(folder, "install.sh");
    writeFileSync(file, found.script, { mode: 0o600 });
    const shell: Client = { agent, home, binary: found.shell };
    // Its target counts as known to the shell, so it has no reason to change the user's shell settings.
    const path = [join(home, ".local/bin"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
    const result = await execute({ client: shell, cwd: folder, args: [file], extra: { ...installer.environment, PATH: path }, timeout: 600_000, signal });
    return !result.stopped && result.code === 0 && locate(agent, home) ? {} : { error: "install" };
  } catch {
    return { error: "install" };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Lets the client sign in with the user's browser. It keeps what it gets to itself; ctxfile only learns whether it worked. */
export async function signIn({ agent, home = homedir(), signal }: SetupOptions): Promise<{ error?: ClientFailure }> {
  const client = locate(agent, home);
  if (!client) return { error: "missing" };
  if (!providers[agent].signsInByBrowser) return { error: "client" };
  const cwd = mkdtempSync(join(tmpdir(), "ctxfile-login-"));
  try {
    const result = await execute({ client, cwd, args: providers[agent].login, timeout: 600_000, signal });
    if (result.stopped) return { error: "timeout" };
    return (await status(client, cwd, signal)) === "ready" ? {} : { error: "signIn" };
  } catch {
    return { error: "client" };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/** What the plan still allows, or nothing when the client can't say. Uses nothing of the plan. */
export async function limits({ agent, home = homedir(), signal }: SetupOptions): Promise<PlanLimits | undefined> {
  const client = locate(agent, home);
  const { limits: source } = providers[agent];
  if (!client || !source) return;
  const cwd = mkdtempSync(join(tmpdir(), "ctxfile-limits-"));
  try {
    return await answerTo(client, cwd, source, signal);
  } catch {
    return;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
