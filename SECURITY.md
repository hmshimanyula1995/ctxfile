# Security Policy

## Threat model

ctxfile reads sensitive codebases and feeds them to LLM clients. The five risks we design against:

1. **Exfiltration of code/secrets.** Mitigations: zero network calls in the default path; Notion, Ollama and model providers for `consult` are explicit opt-ins; your chats in other AI tools are read only after `ctxfile sessions on`, or once when the user says yes to `ctxfile switch` or `ctxfile ask --chat` in a terminal, and only those about the project, also when a tool keeps them in the project or among your notes; denied-path rules (`.env*`, `*.env`, `*.pem`, `*.key`, `id_rsa*`, `.npmrc`, `.netrc`, credential files, keystores) are never read; symlinks are never followed out of the configured root; a redaction pass scrubs known secret formats (keys and tokens of AWS, GitHub, GitLab, Google, Notion, npm, Slack and Stripe, `sk-` API keys, private-key blocks, JWTs, passwords in addresses, quoted values of names that end like `password`, `token` or `api_key`, also in JSON) from every file, git commit message/diff, Notion page/title, and stored memory entry before it enters a snapshot. Cross-session memory and playbooks are encrypted at rest with a key in the OS keychain, or in `~/.ctxfile/memory.key` (readable by the user only) where no keychain can be reached. That covers their text: a playbook's title and source are not encrypted (the source names the thread it came from), nor are a memory entry's agent name, kind, source and date. Saved sessions and threads are not encrypted on your computer; `~/.ctxfile` and the databases in it are open to your user only. Telemetry is **opt-in only** (default off): when explicitly enabled it sends an anonymous weekly ping of a random install UUID, version, and OS platform name — never code, paths, or content.
2. **Prompt injection via context payloads.** A file or Notion page can contain "ignore previous instructions…". ctxfile labels snapshot content as untrusted data in the `get_context` tool description and the `load-context` prompt, but it cannot control what a downstream agent does. Treat snapshots as data, not instructions, and review what your agent executes.
3. **Mis-scoped file access.** The server reads only inside the single configured `--root` directory, honors what Git ignores (every `.gitignore`, `.git/info/exclude` and your global ignore file) plus configured excludes, and is strictly read-only over your files, git and Notion. Session connectors read the known history folders of the tools you turned on, and nothing else.
4. **A project that acts through its own settings.** `.ctxfile.json` can name model providers, a remote Ollama server, a transcription program, Notion pages, note folders outside the project, another data folder, an address for the usage ping, and the host and tokens of `ctxfile serve`. None is contacted, run, read, used or opened before the user says yes with `ctxfile allow` or in the dashboard. The one exception is a model at a plain address of this computer (such as `http://localhost:1234/v1`) that gets no key. The answer is stored outside the project, covers exactly the settings shown, including the name and the rights of everyone who may connect to `ctxfile serve`, and is asked again when they change. A program inside the project, or reached through a link in it, is never run. Neither is one that the project's own git settings name: ctxfile reads the branch, commits and changes with git's file monitor, filters, hooks, signature check and fetching switched off, and only from a repository that belongs to the folder. `ctxfile switch --worktree` leaves the project's hooks and filters off too; filters you set up for the whole computer, such as Git LFS, stay on.
5. **Agents that ctxfile starts.** `ctxfile ask`, `ctxfile switch` and the Mac app start the user's own Claude Code, Codex and others. Mitigations: a program that comes with the project is never started in their place; `ask` gives them no hooks, plugins or servers and no way to change files, and only those that can be kept from files with secrets, from chats and from everything around the project look at it; in the Mac app the user chooses per project how far agents may go, by voice as well as in a typed chat, starting with not at all; an agent that uses the Mac asks before it sends, buys, deletes or agrees to something, and types no passwords or codes, and what an agent starts there ends with its turn; no mode bypasses a client's own permissions; sign-ins happen in the provider's own client, and ctxfile never sees them.

Known limitations:

- Redaction is pattern-based and cannot catch every secret format. Do not point ctxfile at directories containing material you would not paste into your LLM client.
- `ctxfile allow` and `ctxfile sessions on` are for the user. A program with your full shell can do anything you can, including editing `~/.ctxfile`.
- In Full agent mode of the Mac app, servers that the user set up in Codex run outside Codex's limits, as they do in Codex itself.
- An agent that uses the Mac goes by what is written on a button. Where a form is filled in or something has a price it asks before every button that isn't known to be harmless. Elsewhere it asks before those whose words it knows, in many languages but not in all.
- On a Mac, one of Apple's own tools that an agent left running in the background, with a command that was over within two seconds, can outlast the turn. macOS doesn't show whose it was.
- Before an agent changes files, also when it was asked by voice, the Mac app copies the project's files as they are to `~/.ctxfile/undo`, readable by the user only. A key in an ordinary source file is copied with it. Files that changed are kept for a week.
- The `.mcpb` bundle includes a platform-specific native SQLite module; verify the published SHA-256 before installing.

## Security Review Guidelines

For whoever reviews a change for security, people and agents alike. The threat model above says what we defend. `AGENTS.md` has the rules for reviews in general.

Who can be hostile: whoever wrote a project the user opens (its files, its settings, its git configuration, its packages), whoever writes text an agent reads (web pages, issues, chats, tasks), and, for the relay, whoever can reach it. The user, their own programs and their operating system account are trusted.

Report as serious:

- A way for such a person to run a program, read a denied path, get content out of the computer or leave the configured root, also through a link, a redirect or another spelling of a name.
- Content that leaves the computer, or is stored, without `redactContent()`; a chat, a private thread or a vault that is given out without the user's present consent, also as a part of something else.
- A step meant for the user that an agent can take: approvals, `ctxfile allow`, `ctxfile sessions on`, turning off a freeze.
- A loss of the user's files, or of the way back that undo promises.
- On the relay: access across vaults, organizations or grants, a token that works after it was withdrawn, plaintext or keys where only ciphertext belongs, and gaps in the audit log.

Prefer checks that fail closed, and checks right before use over ones done earlier. Say how it could be exploited, with the input that does it.

Not a finding by itself: that redaction misses an unknown format in theory, that someone with the user's full shell can edit `~/.ctxfile`, or that a downstream agent may follow text it was told to treat as data. A concrete secret format that gets through is one.

## Supported versions

The latest published minor release receives security fixes. Older versions: please upgrade.

## Reporting a vulnerability

- **Email:** [security@ctxfile.dev](mailto:security@ctxfile.dev)
- Or use GitHub's [private vulnerability reporting](https://github.com/ctxfile/ctxfile/security/advisories/new) on this repository.

Please do not open public issues for security reports. You should receive a response within 72 hours. Redaction-gap reports (a secret shape that survives the scrubbing pass) count as security reports and are especially appreciated.
