import { homedir } from "node:os";
import { dirname } from "node:path";
import { z } from "zod";
import { linkedFolders, places, real, secretFiles, secretFilesAround, secretFolders, signIns } from "../protection.js";
import { chat, CONTROL_WAIT, modelArgs, type OwnRules, type PlanLimits, type PlanWindow, type ProviderAdapter, type Question } from "./contract.js";

const event = z.object({
  type: z.string(),
  message: z.string().optional(),
  error: z.object({ message: z.string() }).optional(),
  item: z
    .object({
      type: z.string(),
      text: z.string().optional(),
      message: z.string().optional(),
    })
    .optional(),
});

const catalog = z.object({
  models: z.array(z.object({ slug: z.string(), display_name: z.string(), visibility: z.string(), priority: z.number() })),
});

const window = z.object({ usedPercent: z.number(), windowDurationMins: z.number().nullish(), resetsAt: z.number().nullish() });
const allowance = z.object({
  id: z.literal(2),
  result: z.object({
    ordinaryUsageAllowed: z.boolean().nullish(),
    rateLimits: z.object({ primary: window.nullish(), secondary: window.nullish(), rateLimitReachedType: z.string().nullish() }),
  }),
});

/** The answer to the second question asked below; "none" when Codex has no limits to tell. */
function limitsOf(line: string): PlanLimits | "none" | undefined {
  try {
    const row: unknown = JSON.parse(line);
    if (!z.object({ id: z.literal(2) }).safeParse(row).success) return;
    const answer = allowance.safeParse(row).data?.result;
    if (!answer) return "none";
    const { primary, secondary, rateLimitReachedType } = answer.rateLimits;
    const windows = [primary, secondary].flatMap((item): PlanWindow[] =>
      item
        ? [{
            used: Math.max(0, Math.min(100, Math.round(item.usedPercent))),
            ...(item.windowDurationMins ? { minutes: item.windowDurationMins } : {}),
            ...(item.resetsAt ? { resets: item.resetsAt } : {}),
          }]
        : [],
    );
    return windows.length > 0 ? { windows, reached: rateLimitReachedType != null || answer.ordinaryUsageAllowed === false } : "none";
  } catch {
    return;
  }
}

/** Codex answers questions like an editor's as long as its input is open. */
const asked = <T>(method: string, params: object | null, read: Question<T>["read"]): Question<T> => ({
  args: ["app-server", "--listen", "stdio://", ...["hooks", "plugins", "apps"].flatMap((feature) => ["--disable", feature])],
  input: [
    { id: 1, method: "initialize", params: { clientInfo: { name: "ctxfile", title: "ctxfile", version: "0" } } },
    { method: "initialized" },
    { id: 2, method, params },
  ]
    .map((row) => JSON.stringify(row) + "\n")
    .join(""),
  read,
});

const profile = z.object({ extends: z.string().nullish() });
const ownSettings = z.object({
  id: z.literal(2),
  result: z.object({
    config: z.object({
      approval_policy: z.unknown().optional(),
      default_permissions: z.string().nullish(),
      sandbox_mode: z.string().nullish(),
      permissions: z.record(z.string(), profile).nullish(),
    }),
  }),
});
const [READ_ONLY, WORKSPACE] = [":read-only", ":workspace"];

/**
 * The permissions the user chose for Codex themselves, which may forbid more than changing files needs. Where
 * they allow everything, or nothing is set, it is the usual profile for a project.
 */
function basis(line: string): OwnRules | "none" | undefined {
  try {
    const row: unknown = JSON.parse(line);
    if (!z.object({ id: z.literal(2) }).safeParse(row).success) return;
    const config = ownSettings.safeParse(row).data?.result.config;
    if (!config) return "none";
    const chosen = config.default_permissions ?? (config.sandbox_mode === "read-only" ? READ_ONLY : WORKSPACE);
    let end: string | null | undefined = chosen;
    for (let steps = 0; end && !end.startsWith(":") && steps < 20; steps += 1) end = config.permissions?.[end]?.extends;
    const asksFirst = config.approval_policy === "untrusted";
    if (end === READ_ONLY || end === WORKSPACE) return { profile: chosen, asksFirst };
    return end?.startsWith(":") ? { profile: WORKSPACE, asksFirst } : "none";
  } catch {
    return;
  }
}

function read(line: string) {
  try {
    return event.safeParse(JSON.parse(line)).data;
  } catch {
    return;
  }
}

/** A folder at the start of a pattern. "?" stands for any one character, so odd names are still met. */
const literally = (folder: string) => folder.replace(/[*?[\]{}\\!]/g, "?");

/** Codex sets its own limits on macOS and Linux. This adds the protected files to its usual ones. */
function limits(root: string, edit: boolean, base = edit ? WORKSPACE : READ_ONLY) {
  const denied = (names: string[]) => names.map((name) => JSON.stringify(name) + '="deny"');
  const inside = denied(secretFiles.map((name) => "**/" + name));
  // It may read outside the project, so this has to hold for other projects too. Linux would search
  // all of these folders before every turn.
  const around = process.platform === "darwin" ? [...new Set([real(homedir()), real(dirname(root))])].filter((folder) => folder !== "/") : [];
  const beside = denied(around.flatMap((folder) => secretFilesAround(root).map((name) => literally(folder) + "/**/" + name)));
  // A profile of the user's own says itself what may be read.
  const files = [...(base.startsWith(":") ? ['":root"="read"'] : []), ...beside, '":workspace_roots"={' + inside.join(",") + "}", ...denied([...[...secretFolders, ...Object.values(signIns)].map((path) => "~/" + path), ...linkedFolders(), ...places(root)])];
  return [
    'default_permissions="ctxfile"',
    "permissions.ctxfile.extends=" + JSON.stringify(base),
    "permissions.ctxfile.filesystem={" + files.join(",") + "}",
  ].flatMap((setting) => ["-c", setting]);
}

/** No shell, no files to change, and nothing the person set up for themselves. */
const toolless = [
  "exec",
  "--ignore-user-config",
  "--skip-git-repo-check",
  "--sandbox",
  "read-only",
  ...["shell_tool", "hooks", "plugins", "apps", "multi_agent"].flatMap((feature) => ["--disable", feature]),
  "-c",
  'web_search="disabled"',
  "-c",
  'forced_login_method="chatgpt"',
];

export const codex: ProviderAdapter = {
  executable: "codex",
  announces: true,
  extraBins: [
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS",
    "/Applications/Codex.app/Contents/Resources",
  ],
  login: ["login"],
  signsInByBrowser: true,
  // It would ask to start Codex and to remove other copies of it.
  installer: {
    url: "https://chatgpt.com/codex/install.sh",
    hosts: ["chatgpt.com", "releases.openai.com"],
    environment: { CODEX_NON_INTERACTIVE: "1" },
  },
  limits: asked("account/rateLimits/read", null, limitsOf),
  base: asked("config/read", { includeLayers: false }, basis),
  coding: (server, prompt) => [
    "--sandbox",
    "workspace-write",
    "--ask-for-approval",
    "on-request",
    "-c",
    "mcp_servers.ctxfile.command=" + JSON.stringify(server.command),
    "-c",
    "mcp_servers.ctxfile.args=" + JSON.stringify(server.args),
    "--",
    prompt,
  ],
  status: {
    args: ["login", "status"],
    signedIn: (output) => /^\s*logged in using chatgpt\b/im.test(output.stderr + "\n" + output.stdout),
  },
  models: {
    args: ["debug", "models"],
    // Codex itself defaults to the first model by priority that its picker shows.
    read(output) {
      const shown = catalog.parse(JSON.parse(output)).models.filter((item) => item.visibility === "list");
      const all = shown.sort((a, b) => a.priority - b.priority).map((item) => ({ id: item.slug, name: item.display_name }));
      return { usual: all[0], all };
    },
  },
  // Codex only mentions a model when the service switched to another one.
  model(line) {
    const item = read(line)?.item;
    return item?.type === "error" ? /^model rerouted: \S+ -> (\S+)/.exec(item.message ?? "")?.[1] : undefined;
  },
  invoke: ({ prompt, model, persistent }) => ({
    input: prompt,
    args: [...toolless, ...(persistent ? [] : ["--ephemeral"]), ...modelArgs(model), "--json", "-"],
  }),
  control: ({ prompt, model, url, tokenName }) => ({
    input: prompt,
    args: [
      ...toolless,
      "--ephemeral",
      ...[
        "url=" + JSON.stringify(url),
        "bearer_token_env_var=" + JSON.stringify(tokenName),
        "required=true",
        'default_tools_approval_mode="approve"',
        "tool_timeout_sec=" + CONTROL_WAIT / 1000,
      ].flatMap((setting) => ["-c", "mcp_servers.computer." + setting]),
      ...modelArgs(model),
      "--json",
      "-",
    ],
  }),
  work: ({ prompt, model, root, edit }) => ({
    input: prompt,
    args: [
      "exec",
      "--ignore-user-config",
      "--skip-git-repo-check",
      "--ephemeral",
      ...limits(root, edit),
      "--cd",
      root,
      ...["hooks", "plugins", "apps", "multi_agent"].flatMap((feature) => ["--disable", feature]),
      "-c",
      'web_search="disabled"',
      "-c",
      'forced_login_method="chatgpt"',
      ...modelArgs(model),
      "--json",
      "-",
    ],
  }),
  // Codex reads settings from a project only when the user trusts it, and those can start programs. This
  // forgets that trust for the one run. The dotted form of the setting would add to the list instead.
  full: ({ prompt, model, root, base }) => ({
    input: prompt,
    args: [
      "exec",
      "--skip-git-repo-check",
      "--ephemeral",
      ...limits(root, true, base?.profile),
      // In a project without trust Codex would ask before nearly every command, and nobody is there to answer.
      // This way commands run within the limits above, and a wish to go beyond them is refused.
      ...(base?.asksFirst ? [] : ["-c", 'approval_policy="on-request"']),
      "-c",
      "projects={" + JSON.stringify(root) + '={trust_level="untrusted"}}',
      "--cd",
      root,
      "-c",
      'forced_login_method="chatgpt"',
      ...modelArgs(model),
      "--json",
      "-",
    ],
  }),
  step(line) {
    const row = read(line);
    if (row?.type !== "item.started" && row?.type !== "item.completed") return;
    const kind = row.item?.type;
    if (kind === "command_execution") return "Running a command";
    if (kind === "file_change") return "Editing files";
    return kind === "reasoning" ? "Thinking it through" : undefined;
  },
  // It also warns about things that didn't stop it, and those say nothing about why it failed.
  problem(stdout) {
    const rows = stdout.split("\n").map(read);
    return rows.findLast((row) => row?.type === "turn.failed")?.error?.message ?? rows.findLast((row) => row?.type === "error")?.message;
  },
  answer(stdout) {
    let text = "";
    for (const line of stdout.split("\n").filter((s) => s.trim())) {
      const { type, item } = event.parse(JSON.parse(line));
      if (type === "turn.failed") return "";
      if (type === "item.completed" && item?.type === "agent_message") text = item.text ?? "";
      if (type === "turn.completed") return text.trim();
    }
    return "";
  },
  api: chat("https://api.openai.com/v1"),
};
