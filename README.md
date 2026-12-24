# Romi-Agent

Autonomous AI agent for **server management, coding and DevOps** — Telegram-first,
single-file install on Ubuntu. No manual Node.js/npm/dependency installation.

> **Status: v0.2.0-preview.** This is a working preview, **not** a stable/production
> release. It has been tested against local mock Telegram/provider servers and with a
> clean-install run of the built binary — **not yet** against real Telegram, a real
> AI provider, or a clean Ubuntu VPS. See the honest status table below.

Persian quickstart: [README.fa.md](README.fa.md)

## Install (Ubuntu x64 / ARM64)

Option A — one small ZIP (recommended):

Download **`romi-agent.zip`** (about 2 KB) from GitHub Releases, upload it to
the server, extract it there, and run the installer. It downloads the correct
binary for your machine, verifies its SHA-256, installs it, and starts setup:

```bash
unzip romi-agent.zip
cd romi-agent
sh install.sh
```

Option B — manual binary ZIP: download `romi-agent-linux-x64.zip` (or
`-arm64.zip`), extract it on the server, then
`chmod +x romi-agent-linux-x64 && sudo ./romi-agent-linux-x64 install`.
The raw binary and a smaller `.tar.xz` are attached to each release too.

The installer asks exactly two things:

```
Please enter your Telegram Bot Token:            (masked, never echoed/logged)
Please enter your authorized Telegram User ID:
```

It validates the token with a real Telegram `getMe` call, creates the database,
installs+enables a systemd service (when run as root), health-checks, and sends a
test message to the admin. Then in Telegram: `/start` → `/addprovider`.

## What it does

- **Real agent runtime**: model-driven planning (`plan` tool), tool calling,
  step/time/token-budget limits, per-role tool allowlists
  (main/coding/devops/debugger/security/research/monitor), task persistence,
  cancellation, concurrency limit, per-project locking, progress messages.
- **Telegram gateway** (long polling, no domain/webhook needed): allowlist auth,
  inline keyboards, conversation flows, file receive/send, approval buttons bound
  to task+user with expiry. Commands: `/start /help /status /models /providers
  /addprovider /removeprovider /switchmodel /memory /tasks /cancel /retry
  /servers /projects /terminal /settings /logs /plugins /update /backup
  /rollback /rolemodel /browser` plus role prefixes `/coding /devops /debug /security
  /research /monitor`. Plain messages become agent tasks.
- **Providers managed from Telegram**: OpenAI, Anthropic, Google Gemini,
  OpenRouter, Groq, Together AI, DeepSeek, Mistral, Ollama, LM Studio, custom
  OpenAI-compatible. Add flow: pick type → endpoint (if needed) → API key →
  real validation (model list) → pick model → real chat probe → saved encrypted.
  A provider is **never** marked connected without a real successful request.
  Per-role models (`/rolemodel`), basic failover list, timeout/retry, retest button.
- **Server tools**: CPU/RAM/disk/load/processes, systemd status, journal tail,
  listening ports, port check, firewall presence/status, Node/npm/pnpm/yarn/PM2/
  Nginx/Docker/Certbot/Git detection, Docker containers, HTTP check.
- **Coding tools**: file read/write/edit with checkpoints + rollback, search
  (ripgrep or walk), git status/diff/log/branch, commit with admin approval,
  framework detection (Express/Fastify/NestJS/Next.js/Nuxt/Koa/Hono/AdonisJS).
- **Safety**: secrets AES-256-GCM encrypted at rest (0600 master key), secret
  redaction in logs/messages, path allowlist with symlink-escape guard, shell
  execution via argv only (no shell interpolation), dangerous-command
  classification requiring explicit admin approval, audit log, rate limiting.
- **Memory**: conversation history + long-term memories (fact/project/decision/
  error-solution) in SQLite, view/add/delete from Telegram, size-capped.
- **Plugins**: folder + `plugin.json` manifest + CommonJS tools, disabled by
  default, approval-gated, 30s execution limit. (In-process — not a hard sandbox.)
- **Browser (optional, new in 0.2.0)**: Lightpanda headless browser installed
  on demand via `/browser` (~78 MB, checksum-verified, never bundled). Agent
  tools `web_read`, `browser_open/snapshot/click/type/screenshot/close`;
  private/local URLs blocked by default + approval-gated, form submission
  approval-gated, telemetry off, localhost-only control port. Without it,
  `web_read` is a plain no-JS reader. See [docs/BROWSER.md](docs/BROWSER.md).
- **Monitoring**: CPU/RAM/disk thresholds with Telegram alerts (opt-in).
- **Backup/update**: consistent SQLite backup with SHA-256 manifest + restore
  verification; update from GitHub Releases with checksum verification, refusal
  on mismatch, previous binary kept for rollback.

## Honest status

| Feature | Status |
|---|---|
| Foundation (TS core, config, SQLite, logging, build) | ✅ working, tested |
| Installer (masked token, real getMe, systemd unit gen) | ✅ mock-tested; ⚠️ not yet on clean Ubuntu VPS / real Telegram |
| SEA single-file binary (x64) | ✅ built + clean-install tested vs mock (104 MiB; `.tar.xz` ≈ 26 MiB) |
| ARM64 binary | ⚙️ CI workflow configured, not yet run |
| Telegram gateway + commands | ✅ mock-tested end-to-end |
| Providers: OpenAI-compatible family | ✅ mock-tested (add/validate/probe/switch/retest) |
| Providers: Anthropic / Gemini adapters | 🧪 translation unit-tested; not live-tested |
| Agent runtime (plan/tools/limits/approvals/tasks) | ✅ mock-model tested (real file edit task) |
| Server/coding tools | ✅ unit + integration tested (read/diagnose; changes via approved shell) |
| Memory / projects / plugins / monitoring | ✅ tested (mock Telegram for alerts) |
| Backup/restore, update checksum refusal | ✅ tested |
| Browser (Lightpanda, optional) | 🧪 mock + real-binary local test; ⚠️ not yet on real VPS/Telegram; some complex/login sites may fail |
| Multi-agent orchestration | ⚠️ roles + per-role tools only; no parallel sub-agent delegation yet |
| Task resume after restart | ⚠️ interrupted tasks are marked honestly, not auto-resumed |
| Web dashboard, WebSocket, PostgreSQL | ❌ Phase 8, not built (no fake UI) |
| Multi-server registry | ❌ `/servers` shows this host only, says so |
| Multiple API keys per provider, streaming | ❌ not yet |
| Plugin hard sandbox | ❌ in-process + approval gate; documented limit |

## Development

```bash
npm install        # devDeps only: typescript, esbuild, postject, @types/node
npm run typecheck
npm test           # unit + integration (mocks) + SEA clean-install if binary exists
npm run build
npm run sea        # build dist/romi-agent-linux-<arch>
```

Zero runtime dependencies: Node built-ins only (`node:sqlite`, `fetch`, `crypto`, …).
Requires Node ≥ 24 for development; end users need nothing (binary embeds Node).

Docs: [Architecture](docs/ARCHITECTURE.md) · [Install](docs/INSTALL.md) ·
[Telegram](docs/TELEGRAM.md) · [Providers](docs/PROVIDERS.md) ·
[Security](docs/SECURITY.md) · [Plugins](docs/PLUGINS.md) · [Browser](docs/BROWSER.md) · [Roadmap](docs/ROADMAP.md)

## License

MIT — see [LICENSE](LICENSE).
