# Architecture

Romi-Agent is a single Node.js/TypeScript process with **zero runtime dependencies**
(Node built-ins only). This is deliberate: weak-VPS footprint (~60 MiB RSS idle),
small audit surface, and a single-file SEA binary.

```
Telegram (long polling)
        │
   Gateway ── allowlist, rate limit, commands, conversations, approvals
        │
   Agent Runtime ── plan/tool loop, limits, roles, task persistence, locks
      ┌─┴───────────────┐
  Providers          Tools ── system / files / git / projects / memory / plugins
  (adapters)            │
        └──── Store (SQLite via node:sqlite, AES-256-GCM secrets) ────┘
Monitor (thresholds → Telegram)   Backup/Update (SHA-256 verified)
```

## Modules (`src/`)
- `main.ts` CLI dispatch: install/run/doctor/status/backup/restore/update/repair/version.
  No args = install if unconfigured, else run gateway.
- `installer.ts` interactive installer (masked TTY token prompt, piped-stdin safe),
  system checks, systemd unit generation, doctor, repair.
- `gateway.ts` Telegram long polling, command routing, add-provider conversation,
  approval callbacks (bound to task+user, 10-min expiry), progress message edits.
- `agent.ts` runtime loop: system prompt per role, context trim (orphan tool-result
  safe), provider failover chain, sensitive-tool approval gate, concurrency gate
  (`max_concurrent_tasks`), per-project lock, cancellation, interrupted-task recovery.
- `providers.ts` normalized Msg/ToolDef/ChatResult; OpenAI-compatible adapter
  (OpenAI/OpenRouter/Groq/Together/DeepSeek/Mistral/Ollama/LM Studio/custom),
  Anthropic Messages adapter, Gemini generateContent adapter; timeout+retry,
  error surfacing with secret redaction.
- `tools.ts` tool registry + role allowlists; path allowlist with symlink guard;
  file checkpoints/rollback; dangerous-op sensitivity classification.
- `system.ts` argv-only exec (no shell), system info, framework detection,
  dangerous-command patterns.
- `db.ts` SQLite schema+migrations, providers (encrypted keys), tasks, projects,
  memories, conversations, approvals, audit log, settings, plugins state.
- `crypto.ts` AES-256-GCM secret box, 0600 master key file.
- `backup.ts` VACUUM INTO backup + manifest SHA-256, verified restore,
  GitHub-release update with checksum refusal + `.prev` rollback copy.
- `plugins.ts` manifest validation, enable/disable, approval-gated tools, 30s limit.
- `monitor.ts` CPU/RAM/disk thresholds, Telegram alerts, 30-min cooldown.

## Release / binary decision
Node SEA (Single Executable Application): esbuild bundle → SEA blob → postject
injection into a **stripped-before-injection** Node binary copy.
(Verified: stripping *after* injection corrupts the blob and segfaults.)
Result on x64: **104 MiB** binary; `.tar.xz` asset ≈ **26 MiB** download.
Tradeoff: SEA is large because it embeds all of Node; in exchange the user needs
zero prerequisites and the exact runtime is pinned. The tiny `scripts/install.sh`
bootstrap downloads the tar.xz (fallback: raw binary), verifies SHA-256 against
`SHA256SUMS`, installs to `/usr/local/bin`, and starts the installer.
GitHub Actions builds x64 + ARM64 on `v*` tags after typecheck+tests, smoke-tests
`version`/`status`, and publishes binaries + tar.xz + SHA256SUMS.

Alternatives considered: Bun `--compile` / Deno compile (similar size, runtime
incompatibilities e.g. `node:sqlite`); pkg (unmaintained); shell installer fetching
a pinned Node runtime (smaller download but more moving parts + trust surface).
SEA + tar.xz bootstrap was chosen for maintainability and offline single-file use.

## Data layout (`ROMI_HOME`, default `/opt/romi-agent` as root, `~/.romi-agent` otherwise)
`romi.db` (0600), `master.key` (0600), `romi.log` (rotated at 5 MiB),
`workspace/` (+`inbox/`), `backups/`, `plugins/`, `checkpoints/`.
</EOF
cat > docs/INSTALL.md <<'EOF'
# Installation Guide

Requirements: Ubuntu (or similar Linux) x64/ARM64, ~1 CPU, ~1 GiB RAM, internet
access to Telegram + your AI provider. No Node.js needed.

1. Download `romi-agent-linux-x64` (or `-arm64`) from GitHub Releases — or the
   smaller `.tar.xz` and extract it. Verify against `SHA256SUMS` if you wish:
   `sha256sum -c SHA256SUMS` (the bootstrap script does this automatically).
2. `chmod +x romi-agent-linux-x64 && sudo ./romi-agent-linux-x64 install`
   (sudo/root enables the systemd service; without root it runs in foreground
   and tells you how to run it manually.)
3. Enter your **Bot Token** (from @BotFather; input is masked) and your numeric
   **Telegram User ID** (from @userinfobot). The token is validated with a real
   Telegram `getMe` call; on failure you can retry (3 attempts).
4. The installer creates the database, installs+enables `romi-agent.service`
   (root only), health-checks, and sends you a test message. If the test message
   fails, open a chat with your bot and send `/start` first, then check
   `romi-agent doctor`.
5. In Telegram: `/start` → `/addprovider` → pick provider → API key → model.

CLI: `romi-agent [install|run|doctor|status|backup [--with-key]|restore <dir>|
update [--check|--apply]|repair|version|help]`
Env: `ROMI_HOME` (data dir), `ROMI_NO_SYSTEMD=1`, `ROMI_TELEGRAM_API_BASE` (tests).

Update: `/update` in Telegram or `romi-agent update --apply` — downloads the new
binary, verifies SHA-256, keeps the old one as `.prev` for rollback, preserves
database/providers/memory/Telegram config. Restart the service to apply.
Repair: `romi-agent repair` re-creates dirs, fixes permissions, checks DB integrity,
rewrites the systemd unit.
Backup/restore: `/backup` or `romi-agent backup`; restore verifies checksums first
and keeps a pre-restore safety copy. `master.key` is NOT in backups by default
(secrets stay encrypted); use `--with-key` only for migration, and protect that file.
