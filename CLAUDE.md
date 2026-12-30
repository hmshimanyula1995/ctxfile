# CLAUDE.md

Guidance for AI coding agents and contributors working in this repository.

## Project

**ctxfile** — a local-first MCP server (stdio + Streamable HTTP, MCP spec 2025-11-25, SDK v1.x) that snapshots a project's working state into a structured `ContextObject`, with cross-provider threads and an end-to-end encrypted Sync vault. This is the open-source repo:

- `packages/core` — `ctxfile` (Apache-2.0, published to npm). MCP server (stdio + `ctxfile serve`), snapshot engine, file/git/Notion/Ollama connectors, SQLite cache, redaction, ingest/threads/handoff schema, cross-agent tasks (`post_task`/`list_tasks`/`update_task`, signed device approvals), Sync crypto + client, reading other tools' chats (`ctxfile sessions`), encrypted memory and playbooks, consult, voice notes, the Behavior Layer (`ctxfile init`), local dashboard (`ctxfile ui`), opt-in telemetry.
- `packages/relay` — `@ctxfile/relay` (Apache-2.0, self-hostable). Sync relay + self-hosted hub: encrypted vaults, bearer-token auth, Standard-mode `/mcp`, thread-scoped handoff grants, Ed25519 org federation, append-only audit, Docker + Fly.
- `packages/dashboard` + `packages/ui-kit` — the local instrument UI served by `ctxfile ui`.
- `clients/mac` — the Mac app (Swift), its agent engine (`bridge/`, Node 24) and the phone app (`mobile/`, Expo). Outside the root workspaces, with its own packages, checks and CI jobs.
- `apps/web` — the ctxfile.dev marketing site and docs (Next.js).

Everything is free and Apache-2.0. There is no paid tier, license check or private add-on; don't add one.

## Hard rules

- **The MCP stdio server must never write to stdout** except the JSON-RPC transport — all diagnostics use `console.error`. (Human CLI subcommands like `--help`, `--version`, `ctxfile export --stdout`, and `ctxfile threads` do print to stdout intentionally; that is their output channel, not the MCP path.)
- **Privacy default:** zero network calls unless explicitly configured (Notion token+pageIds, `ollama.summarize`, `consult.providers`, a Sync vault, or `telemetry.enabled`). Telemetry is opt-in only.
- Everything ingested (files, Notion, session transcripts) passes `redactContent()`; denied paths (`.env*`, keys, credentials) are never read. Symlinks are never followed out of the configured root.
- Core is read-only over user data.
- Runtime SDK imports only in `packages/core/src/server.ts` and `cli.ts` and, in the relay, only `packages/relay/src/mcp.ts` (`http.ts` re-exports the transport from it to stay SDK-free).
- Brand as **ctxfile**, never personal names.
- TypeScript strict, no `any`. Run `npm run lint && npm run typecheck && npm test` (workspace root) before completing any task or opening a PR.
- Keep `CLAUDE.md` and `AGENTS.md` identical — update both together.

See `CONTRIBUTING.md` for the contributor workflow.

## Code Review Rules

Codex reads these when it reviews a pull request. Formatting, types and tests are up to CI.

### What leaves the computer or gets stored

- Flag content from files, chats, Notion or a provider that is stored, sent or logged before `redactContent()`, and any way to a denied path or through a symlink out of the root.
- The one exception is `~/.ctxfile/undo` in the Mac app. Its copies have to be exact, or undo would damage files. Flag anything that sends them somewhere or lets an agent read them.
- Flag a network call that happens without a setting the user made or a click for exactly that.

### Programs and permissions

- Flag text that others can write (project files, chats, tasks, pull requests) when it reaches a shell, an argument list or a client's settings. Safe path: standard input, a private file, or a value checked against a strict pattern.
- Flag a way for an agent to take a step that is the user's: approvals, `ctxfile sessions on`, `ctxfile allow`. Nothing may bypass the permissions of a client that ctxfile starts, or handle a provider's sign-in.

### The user's files

- Flag code that overwrites or removes a file of the user without checking that it is still the one ctxfile knows. Safe path: leave it alone and name it.

## Commands (run from repo root)

- `npm run build` / `npm test` / `npm run typecheck` / `npm run lint` — all workspaces
- `npm run mcpb:pack` — builds `ctxfile.mcpb` from `packages/core` (copies dist + ui-dist + behaviors; asserts them present)
- `npm run behaviors:render` — regenerate the per-harness behavior files from `behaviors/canonical.md`
- Local run: `node packages/core/dist/cli.js --root <dir>` (stdio); `ctxfile ui` (dashboard)
- Connect clients: `ctxfile connect [<client>...|--all|--print <client>] [--project|--global] [--dry-run]` (client registry in `packages/core/src/connect.ts`; agent-readable steps at `apps/web/public/setup.md`)
- Tasks: `ctxfile tasks [show|post|approve|reject|cancel|approve-effect|deny-effect|freeze|off|on|status]` (approvals, posting, `on`, and `freeze --off` need an interactive terminal; agents never run them)
- Switch agents: `ctxfile switch <claude|codex|gemini|opencode> ["message"] [--worktree] [--from <tool>] [--print]`; ask others without switching: `ctxfile ask <agent>[,<agent>...] "question"` (`cli-ask.ts`; both start the programs in `agent-programs.ts`) (`packages/core/src/cli-switch.ts`; asks before it reads a tool's chats that `sessions on` doesn't cover)
- Consent (only the user, in an interactive terminal; agents never run them): `ctxfile sessions on|off`, `ctxfile allow`, `ctxfile memory approve`, `ctxfile threads private <id> --off`. `ctxfile cleanup` removes the former paid version's files
- Mac and phone apps: see `clients/mac/README.md`; they use the core in this repository, so build that first
- Sync vault: `ctxfile vault create|join|recover|status|delete`, `ctxfile sync` (passphrase via `CTXFILE_VAULT_PASSPHRASE`, recovery code via `CTXFILE_VAULT_RECOVERY_CODE`, the relay operator's invite via `CTXFILE_VAULT_INVITE`; never on argv)
- Relay/hub: `node packages/relay/dist/cli.js start` (or `ctxfile-relay ...`); config via `CTXFILE_RELAY_*` env; a new vault needs an invite: `ctxfile-relay vaults invite --data-dir <folder>`
- Inspect: `npx @modelcontextprotocol/inspector node packages/core/dist/cli.js`

## Releases

The maintainer makes the releases. In a pull request, don't bump versions, publish, deploy or tag. A change that users notice lands together with its documentation (`apps/web/app/docs/`).

This repository is public: no links to private workspaces, internal notes or credentials in files, commit messages or pull requests.
