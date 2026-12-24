# Changelog

## 0.2.1-preview (unreleased)
Debug/audit pass before first real-VPS install. Fixed: `/update` never found
releases (GitHub /releases/latest excludes prereleases) + version compare +
exact SHA256SUMS line match + streamed download; approval fast-tap race
(task waited 10 min); browser spawn failure crashing the whole gateway;
concurrent browser operations hanging CDP; snapshot selectors that matched
nothing (nested elements); Anthropic/Gemini multi-tool results split across
messages (API rejects); Telegram empty/lone-surrogate messages rejected;
provider endpoint paste mistakes (missing scheme, full /chat/completions
URL) now normalized; API-key chat message deleted after receipt; install
without systemd now starts the gateway in the terminal instead of exiting
with a dead bot; systemd unit no longer sandboxes away project/service
writes; secret-file shell commands (master.key, romi.db, .ssh, .env, rm)
now need approval; web_read fallback cannot be redirected into private
addresses; queued-task /cancel is prompt and queue wait no longer eats the
task timeout; file_read capped read (weak-VPS RAM); settings bounds;
monitor toggle works without restart; provider-remove confirmation;
unauthorized reply shows the sender their own ID; leftover Telegram webhook
cleared at startup, polling-conflict notice. Docs: Persian README now
documents the bootstrap zip; unzip/curl prerequisites stated.

## 0.2.0-preview (unreleased)
Optional Lightpanda headless browser: `/browser` in Telegram (status/install
~78 MB checksum-verified download from Lightpanda's official GitHub/test/
remove/close) and `romi-agent browser …` CLI; agent tools web_read,
browser_open/snapshot/click/type/screenshot/close with per-role access;
private/local URLs blocked by default and approval-gated, form submission
approval-gated, telemetry disabled, localhost-only CDP, idle auto-close.
Lightpanda (AGPL-3.0) is never bundled — separate on-demand download.
Tested with mocks plus the real Lightpanda 1.0.10 binary against a local
JS page; not yet live-tested on a real VPS/Telegram — not a stable release.

## 0.1.0-preview (unreleased)
First preview slice: foundation, SEA single-file binary + bootstrap installer,
Telegram gateway with full command set, provider management from Telegram
(OpenAI-compatible family + Anthropic + Gemini adapters), agent runtime with
planning/tool-calling/approvals/task persistence, server+coding tools, memory,
projects registry, plugins (approval-gated), monitoring alerts, backup/restore
and checksum-verified update. Tested with local mock Telegram/provider servers
and a clean-install run of the built binary. Not yet validated on a real VPS,
real Telegram, or real provider APIs — not a stable release.
