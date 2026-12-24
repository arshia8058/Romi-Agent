# Security

- **Auth**: single admin allowlist (Telegram user ID from install). Unauthorized
  users are rejected + audit-logged. RBAC/multi-user is future work.
- **Secrets**: bot token + provider keys AES-256-GCM encrypted at rest; master key
  is a separate 0600 file. Threat model: protects DB/backup copies taken without
  the key file; it does not protect against an attacker already running as the
  same OS user. Secrets are redacted from logs and Telegram messages.
- **Approvals**: sensitive operations (dangerous commands, git commit, plugin
  tools, update apply) require explicit admin approval via inline buttons, bound
  to that task+user, expiring in 10 minutes.
- **Command execution**: argv arrays only, never shell string interpolation.
  Shells/interpreters (`sh`, `bash`, `python`, `node`, …), `sudo`, firewall,
  user/permission changes, service stop/restart, destructive patterns, etc. are
  classified sensitive and need approval. Output is capped; timeouts enforced.
- **Path restrictions**: file tools only inside workspace + registered projects +
  `workspace_roots` setting; symlink escapes are rejected.
- **Rate limiting**: per-user message rate limit (setting `rate_limit_per_min`).
- **Plugins**: disabled by default, manifest-validated, approval-gated, 30s limit.
  Honest limit: plugins run **in-process** — this is not a hard sandbox. Only
  install plugins you trust; worker-thread isolation is future work.
- **Updates**: SHA-256 verified against the release `SHA256SUMS`; mismatch =
  refusal, nothing touched. Previous binary kept for rollback.
- **Browser (optional Lightpanda)**: separate process, never bundled;
  checksum-pinned download from Lightpanda's official GitHub; telemetry
  disabled; CDP control port on 127.0.0.1 only (random port, one connection);
  private/local URLs blocked by default (incl. after DNS resolution) and
  approval-gated even when allowed via `browser_allow_private`; form
  submission approval-gated; cookies file 0600 in a 0700 dir. Page content
  is untrusted model input — approval prompts are the backstop.
- **systemd unit**: `PrivateTmp`, `Restart=on-failure`. Filesystem sandboxing
  (`ProtectSystem`/`NoNewPrivileges`) is deliberately NOT used: it silently
  breaks the agent's core job (editing projects outside the data dir, managing
  services). The approval gate is the control. The agent runs as the
  installing user (root if installed with sudo). Install as a dedicated non-root user if you do not need root powers.
