# ctxfile Mac provider contracts

The [registry](registry.ts) maps a stable chat ID to one [adapter](contract.ts). The ID identifies the account family. The model ID can change independently. The shared [client runner](../clients.ts) owns process discovery, temporary directories, timeouts, cancellation and cleanup. The [bridge](../service.ts) validates and redacts inputs and outputs. [LeadTurn](../../Sources/Workspace/LeadTurn.swift) handles delegation and peer review without constructing vendor commands.

## Access and model selection

Direct and Lead prefer the provider’s installed CLI. **Set up** in **Connections** installs the CLI if it is missing and opens its sign-in. **Sign in** does the second part only. The app checks provider status when the login ends. Use **Refresh** to check again. Saved website cookies are separate. A sign-in check establishes the login method only. Plan coverage, quotas, model availability and client configuration still apply. None of the vendor CLIs ship in the DMG.

The runner checks the per-user `Library/Application Support/ctxfile/Clients` and `.local/bin` directories, supported app bundles, Homebrew and NVM. Normal turns use a fresh directory and an environment without inherited API keys. Providers can still read their own saved settings. A command failure never retries through a different provider or a paid API.

### Setting up

[setup.ts](../setup.ts) installs a client, lets it sign in and reads what is left of a plan. It does the first two only after a click for that one client.

- **Install** runs the vendor’s own install script, unchanged, in the user’s home. The script has to come over HTTPS from a host listed in the adapter. Redirects are followed one at a time, and only to such a host. The script has to be complete. An adapter gets an `installer` only when that script checks its download against a published checksum and never waits for an answer. Check both again when a vendor changes its script. The script finds `~/.local/bin` in its `PATH`, so it has no reason to edit shell settings. An `installer` entry needs the same host in `Agent.installerHost` and in the [shared fixture](../../Tests/Fixtures/setup.json).
- **Sign-in** always runs in the vendor’s unmodified client. ctxfile gets no password, code or token, and only asks for the status afterwards. `signsInByBrowser` is for clients that open the browser and finish by themselves. Claude Code signs in in its own Terminal window, because Anthropic’s terms don’t let other apps offer that login. Keep it that way.
- **Limits** come from the client: `limits` asks for them without using the plan, `limitsIn` reads them from the output of an answer. Clients without either show none. Never estimate them. Asking contacts the provider, so it needs a click, the setting in **Connections**, a sign-in that just ended, or a turn that just hit a limit. It never goes to another provider than the one that was used.

### Working in a project

The person chooses per project how far agents may go. The engine gets it as `project` with a request, and a request without it runs in an empty folder with no tools, as before. [LeadTurn](../../Sources/Workspace/LeadTurn.swift) gives the choice to the lead only. Assistants never get more than reading.

- **Read files** and **Change files** use `work`: file tools only, inside the limits in [protection.ts](../protection.ts), with nothing the person set up in the client.
- **Full agent** uses `full`: the client starts with the person’s own skills, servers and rules, and refuses what they haven’t allowed there. It must never bypass the client’s permissions, and must leave out what the project itself brings, since a downloaded one could start programs. Claude Code gets `--setting-sources user`. Codex builds on the permissions the person chose there: `base` reads them with `config/read`, and the turn doesn’t start when it can’t. It also gets a `projects` table that marks the project as untrusted, as one table, because the dotted form of that setting doesn’t replace the saved one. Without trust Codex would refuse nearly every command, so the turn also sets `approval_policy`, except where the person chose `untrusted` themselves. An adapter without `full` changes files instead.
- Files in the project that hold secrets stay closed in every mode, by the system’s own limits: Codex sets them itself, and ctxfile puts [a boundary](../protection.ts) around the others. In **Full agent** that boundary leaves the home folder open, because the person’s own servers may need it, except for ctxfile’s approval key, vault token and undo copies. What the person allowed (`~/.ctxfile/permissions.json`) can be read there and not changed. If Claude Code’s own sandbox is on, its commands can’t start in there and are refused.

Before an agent may change files, [undo.ts](../undo.ts) sets the project’s files aside in `~/.ctxfile/undo`. It then keeps only those that changed, for a week. It doesn’t use the project’s Git data. The copies are exact, so they aren’t redacted, and the folder is closed to agents. A file that was changed again since is never overwritten. Files that Git ignores and files that hold secrets aren’t set aside. Above 30,000 files or 500 MB there is no undo, and the app says so before the first change.

**Model** accepts an ID supported by the installed CLI. Reset clears the override. Optional API connections use their own model IDs and Keychain entries. **Direct & Lead** opts that provider into API billing for the app session. Review shows the route before sending. API comparison sends independently to each selected endpoint.

## ChatGPT · [codex.ts](codex.ts)

- ID `chatgpt`, mentions `@ChatGPT` and `@Codex`. The app also checks the Codex binaries inside ChatGPT.app and Codex.app.
- Use `codex login`. The probe `codex login status` must identify ChatGPT. Inspect [authentication](https://developers.openai.com/codex/auth/) and [non-interactive execution](https://developers.openai.com/codex/noninteractive/) when upgrading.
- Installer: `https://chatgpt.com/codex/install.sh` with `CODEX_NON_INTERACTIVE=1`, which answers its questions with no. Limits: `account/rateLimits/read` of `codex app-server`. `codex app-server generate-json-schema --out <folder>` writes the schema of the installed version.
- Baseline CLI 0.179.0. The adapter uses ephemeral, read-only `codex exec`, stdin and JSON lines. Only the last agent message of a completed turn becomes a reply. Check `codex exec --help` and feature flags on upgrades.
- API uses OpenAI Chat Completions. Interactive coding sessions are a separate, reviewed workspace-write launch with approval prompts and the project MCP server.

## Claude · [claude.ts](claude.ts)

- ID `claude`, mention `@Claude`. Use `claude auth login --claudeai`. The JSON status must indicate an authenticated first-party claude.ai account.
- Installer: `https://claude.ai/install.sh`, which redirects to `downloads.claude.ai`. Limits: the `rate_limit_event` line that comes with an answer. No command tells them alone, so they show after the first question.
- Baseline Claude Code 2.1.319. Check `claude --help` and `claude auth status --help` against the [CLI reference](https://code.claude.com/docs/en/cli-reference) and [account terms](https://code.claude.com/docs/en/legal-and-compliance). Normal turns use print mode, stdin, safe mode, no tools, no persisted session and plain output.
- API uses Anthropic Messages and extracts text blocks. Interactive handoffs launch Claude Code with manual permission prompts and a project MCP configuration.

## Gemini · [antigravity.ts](antigravity.ts)

- ID `gemini`, mention `@Gemini`. Use `agy login` and check `agy login --status` for Google OAuth.
- Baseline Antigravity CLI 1.6.1. Automatic selection reads `agy models`, prefers a Gemini medium variant and otherwise selects the first Gemini ID. An override bypasses discovery.
- Review `agy --help`, the [command reference](https://antigravity.google/docs/cli/reference/) and the [headless event format](https://antigravity.google/docs/cli/headless/). Input is one user event on stdin. Sandbox and plan mode restrict execution. Only successful result events yield text. The separate API uses Google’s OpenAI-compatible endpoint.

## Grok · [grok.ts](grok.ts)

- ID `grok`, mention `@Grok`. Use `grok login --oauth`. The adapter reports installation only. Confirm account and billing in the client.
- Baseline Grok 0.2.16. Check `grok login --help`, `grok --help` and the [CLI reference](https://docs.grok.com/build/cli/reference). A private temporary prompt file feeds a plain response with memory, built-in tools, web search and subagents disabled.
- API uses Grok Responses with storage disabled and extracts output text from message items.

## Muse · [muse.ts](muse.ts)

- ID `muse`, mention `@Muse`. Use `muse login`. Confirm [Muse Code access](https://dev.meta.ai/help/subscriptions/what-is-a-muse-code-subscription) in the client. Installation alone yields **Check plan**.
- Baseline Muse Code 1.5.1. Check `muse exec --help` and [Muse Code](https://dev.meta.ai/docs/muse-code) for changes to the Meta provider, empty preset, private prompt file and text output. The adapter disables shell, writes, web tools and session logging.
- API uses [Meta Chat Completions](https://dev.meta.ai/docs/protocols/chat-completions).

## Linked desktop sessions

The explicit **Continue in** path uses the same subscription checks and tool restrictions as a single turn. It retains the provider session in a per-thread directory under the user's Application Support folder. No API fallback. Check the current [desktop URL scheme](https://learn.chatgpt.com/docs/app/commands), [Codex app server](https://learn.chatgpt.com/docs/app-server), [Claude CLI](https://code.claude.com/docs/en/cli-reference) and [Claude local sessions](https://code.claude.com/docs/en/sessions) before updating the adapters.

- ChatGPT uses persistent Codex JSON output and opens the validated thread UUID with the desktop URL scheme. The app server checks the thread folder and reads completed turns using pagination. Older servers can fall back to a full read when the method is unavailable. No new generation occurs on reads.
- Claude Code uses persistent JSON output and opens the returned session ID with the desktop resume command. The Mac launcher uses a temporary terminal for this command only, with no input or recording. If Claude has the session open already, continue there. The link still works. Its reader follows only that session’s local JSONL file, checks its owner and path, and excludes system reminders, tool records and unfinished writes. If a desktop version creates a new copy with another ID, that copy is outside the link. Live Claude verification requires a signed-in first-party client.
- The first exchange is already in the workspace. Store the last completed turn ID with the link, fail closed on a missing checkpoint and never import another chat by matching a title. Read limits are 16 MiB per sync and 500,000 bytes of new text per batch. See the continuity and DesktopSession tests.

## Other connectors

- **Custom API / Ollama** uses the Chat Completions adapter in [contract.ts](contract.ts) in API comparison mode. Choose a base URL including the version prefix. HTTPS is required outside loopback. Redirects are disabled. Changing the endpoint clears key reuse.
- **ctxfile MCP** uses the packaged core and the selected project. [ProjectLinks](../../Sources/Workspace/ProjectLinks.swift) refreshes followed sources before sending. An optional switch saves redacted question and final reply excerpts to the selected non-private thread. Connected clients use `save_session` and `continue_thread`. The MCP database is separate from encrypted Mac chat history. Vault sync requires separate configuration.
- **Web clients** have their own sessions. [ChatGPT](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) and [Claude](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) document remote MCP connections. The desktop stdio configuration alone cannot connect a website. No automatic website history extraction or public listener runs in the app.
- **GitHub** uses [github.ts](../github.ts), Git and an authenticated [GitHub CLI](https://cli.github.com/manual/gh_api). [Project activity](../activity.ts) reads local status and first-parent history at the selected repository root. Merged PRs are requested by **Check GitHub**, and by voice when you ask it about pull requests. Nothing else requests them. Each time ctxfile rechecks the origin and reads the default branch and closed pulls through GET requests. Draft PR review checks the repository, current user, branch and commit. Draft submission repeats the checks and verifies the remote SHA. It never pushes a branch.

## Compatibility checks

Update the relevant adapter and its [CLI fixtures](../tests/subscriptions.test.ts) or [HTTP fixtures](../tests/service.test.ts) together. Record changed login evidence, flags, response envelopes and failure cases. Keep example output synthetic. Changes to stable IDs also require updating Swift Agent, saved-thread compatibility and the mention UI.

Run `npm run lint && npm run typecheck && npm test` with Node 24 on Apple silicon. Run `npm run build` to exercise [packaged smoke tests](../../scripts/smoke.mjs) against an isolated HOME, test clients, a loopback model and the bundled MCP server. These checks do not certify a paid plan or a live model response. For a live check use an authorized account and a disposable thread with no project data.
