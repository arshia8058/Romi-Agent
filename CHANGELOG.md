# Changelog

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
