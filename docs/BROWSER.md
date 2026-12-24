# Browser (optional Lightpanda)

New in **0.2.0-preview**. Romi-Agent can drive a real headless browser so the
agent can open web pages, read them (JavaScript executed), click, type into
forms, and send screenshots to the admin in Telegram.

The browser engine is [Lightpanda](https://github.com/lightpanda-io/browser)
(pinned v1.0.10), a lightweight headless browser built for AI agents. It is
**optional** and **never bundled** with Romi-Agent releases (it is AGPL-3.0;
Romi-Agent is MIT). It is downloaded on demand from Lightpanda's official
GitHub release, verified against a pinned SHA-256, and run as a separate
process. Without it, `web_read` still works as a plain no-JavaScript reader
and the `browser_*` tools honestly report that the browser is not installed.

> Status: unit/integration tested with mocks plus a real Lightpanda binary
> against a local test page (open/type/click/screenshot). **Not yet**
> live-tested on a real VPS or real Telegram.

## Install / remove

From Telegram (admin only):

- `/browser` — status + buttons
- `/browser install` — download (~78 MB), checksum-verify, install
- `/browser test` — really open `https://example.com` and report the result
- `/browser close` — close the session (frees RAM, cookies kept)
- `/browser remove` — remove binary + cookies (asks for confirmation)

From the server shell:

```bash
romi-agent browser status
romi-agent browser install
romi-agent browser test
romi-agent browser remove
```

The binary lives in `<data dir>/browser/lightpanda`; cookies in
`<data dir>/browser/cookies.json` (directory 0700, cookie file 0600).
Supported architectures: Linux x64 and ARM64 (glibc — Ubuntu/Debian fine).

## Agent tools

| Tool | What it does |
|---|---|
| `web_read` | Read a page as text/markdown (Lightpanda if installed, else plain no-JS fetch) |
| `browser_open` | Open URL, return snapshot: title, text, links, interactive elements + selectors |
| `browser_snapshot` | Snapshot of the currently open page |
| `browser_click` | Click by CSS selector or visible text |
| `browser_type` | Type into an input; `submit=true` submits the form (approval required) |
| `browser_screenshot` | PNG screenshot, sent to the admin in Telegram |
| `browser_close` | Close the session |

Roles: research gets all browser tools; devops/security get open/snapshot
(devops also screenshot); coding/monitor get `web_read`; main gets everything.

## Privacy & safety

- **Telemetry disabled**: Lightpanda is always spawned with
  `LIGHTPANDA_DISABLE_TELEMETRY=true`.
- **Localhost only**: the CDP control port binds `127.0.0.1` on a random free
  port, single connection, metrics endpoint disabled. Nothing is exposed to
  the network.
- **Private networks blocked by default**: `localhost`, `*.local`, and
  private/loopback/link-local IP literals are rejected, and Lightpanda runs
  with `--block-private-networks` (blocks after DNS resolution too, which
  covers DNS-rebinding to internal addresses).
  `/settings browser_allow_private 1` allows them (e.g. to check a local
  panel) — but opening a private/local URL **still requires explicit admin
  approval** each time. Exception: if the server's egress goes through an
  HTTP proxy (`http_proxy`/`https_proxy` env, often a private IP), the
  Lightpanda flag is skipped so browsing still works (logged as a warning);
  URL-level private blocking still applies.
- **Form submission requires approval** (`browser_type` with `submit=true`).
- Only `http://` / `https://` URLs are accepted.
- One shared page session; V8 heap capped (256 MiB), JS watchdog 20 s,
  request timeouts enforced, idle session auto-closes
  (`/settings browser_idle_sec`, default 300).
- Cookies persist between sessions in the 0600 cookie file — treat the data
  dir as sensitive; `/browser remove` deletes them.
- Page content is untrusted input to the model: a malicious page can try to
  talk the agent into actions. The approval gates above are the backstop;
  review approval prompts before tapping ✅.

## Honest limitations

- Lightpanda is not Chrome: some complex sites and login flows may fail or
  render incompletely. For those, a full Chrome fallback is future work.
- Screenshots are a text-layout rendering, not pixel-perfect Chrome output.
- No downloads, file uploads, or multi-tab management in this version.
- One browser session at a time (by design, for weak VPS friendliness).
