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

## Commands (run from repo root)

- `npm run build` / `npm test` / `npm run typecheck` / `npm run lint` — all workspaces
- `npm run mcpb:pack` — builds `ctxfile.mcpb` from `packages/core` (copies dist + ui-dist + behaviors; asserts them present)
- `npm run behaviors:render` — regenerate the per-harness behavior files from `behaviors/canonical.md`
- Local run: `node packages/core/dist/cli.js --root <dir>` (stdio); `ctxfile ui` (dashboard)
- Connect clients: `ctxfile connect [<client>...|--all|--print <client>] [--project|--global] [--dry-run]` (client registry in `packages/core/src/connect.ts`; agent-readable steps at `apps/web/public/setup.md`)
- Tasks: `ctxfile tasks [show|post|approve|reject|cancel|approve-effect|deny-effect|freeze|off|on|status]` (approvals, posting, `on`, and `freeze --off` need an interactive terminal; agents never run them)
- Consent (only the user, in an interactive terminal; agents never run them): `ctxfile sessions on|off`, `ctxfile allow`. `ctxfile cleanup` removes the former paid version's files
- Mac and phone apps: see `clients/mac/README.md`; they use the core in this repository, so build that first
- Sync vault: `ctxfile vault create|join|recover|status|delete`, `ctxfile sync` (passphrase via `CTXFILE_VAULT_PASSPHRASE`, recovery code via `CTXFILE_VAULT_RECOVERY_CODE`, the relay operator's invite via `CTXFILE_VAULT_INVITE`; never on argv)
- Relay/hub: `node packages/relay/dist/cli.js start` (or `ctxfile-relay ...`); config via `CTXFILE_RELAY_*` env; a new vault needs an invite: `ctxfile-relay vaults invite --data-dir <folder>`
- Inspect: `npx @modelcontextprotocol/inspector node packages/core/dist/cli.js`

## Release checklist (every ship, no step skipped)

Run top to bottom whenever changes are pushed; skip only steps whose area is untouched. The **Release** GitHub Actions workflow (`.github/workflows/release.yml`, started by hand on `main`) runs steps 1 to 7 from the repository secrets it lists; `bash scripts/release.sh` does the same from the maintainer's machine, asking before each publish or deploy (`--verify` runs only step 6).

1. **Gate:** `npm run lint && npm run typecheck && npm test` (all workspaces). If `apps/web` changed, also `npm --prefix apps/web run build`.
2. **Versions move together.** Core bump = `packages/core/package.json` + `packages/core/src/version.ts` + BOTH `version` fields in `/server.json` + `plugins/ctxfile/.claude-plugin/plugin.json` (the Claude Code plugin) + `packages/core/manifest.json` (the .mcpb shown in Claude Desktop; it silently lagged at 0.1.0 until 0.3.1). Relay bump = `packages/relay/package.json` + `packages/relay/src/version.ts`, and widen the relay's `ctxfile` dep when core bumped.
3. **Publish order:** `ctxfile` (from `packages/core`) BEFORE `@ctxfile/relay` — the relay builds against the published core.
4. **Deploy what changed:**
   - Relay code → `flyctl deploy . --config packages/relay/fly.toml --dockerfile packages/relay/Dockerfile -a ctxfile-relay --env CTXFILE_RELAY_PUBLIC_URL=https://sync.ctxfile.dev` (repo root context). The hosted relay refuses to start without the `CTXFILE_RELAY_MASTER_KEY` Fly secret; the one-time setup and rotation steps are in `packages/relay/fly.toml`. Never put that key in Notion, chat, or a commit.
   - Site or docs → `npm --prefix apps/web run build && npx wrangler pages deploy apps/web/out --project-name ctxfile --branch main`.
5. **MCP Registry:** whenever the core version was published, `mcp-publisher login dns` (maintainer holds the ctxfile.dev key) then `mcp-publisher publish` from the repo root.
6. **Verify live, never assume:** relay `/healthz` reports the new version; a changed docs URL returns 200 with the new content; `npm view` shows the new versions.
7. **Identity guard:** commits and tags carry ONLY `ctxfile <hello@ctxfile.dev>`; the repo-local git config and the `pre-push` guard stay installed. Never push with a personal identity.
8. **Docs ship with features:** any user-visible behavior change lands in the same push as its documentation.
9. **Update Notion after every significant merge to `main`.** Append a dated one-liner (2 to 5 bullets max) to **[ctxfile — Business HQ](https://app.notion.com/p/39b0944c074381169b9bca4c37bf190f)** (page id `39b0944c-0743-8116-9b9b-ca4c37bf190f`) via the Notion MCP tools, so the workspace always reflects what actually shipped. Write the *status*, not the code: version published, what a user can now do, what is live where, what is still pending. No diffs, no file lists, no internal reasoning. Skip it only for trivial merges (typo, lint, dependency bump). Secrets, tokens, and vault credentials never go in Notion.
