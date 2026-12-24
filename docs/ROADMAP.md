# Roadmap (9 phases)

- [x] **Phase 1 — Foundation**: TS core, config, SQLite+migrations, logging, build system
- [~] **Phase 2 — Installer & Release**: SEA binary + bootstrap + CI (x64/arm64);
      installer with masked token/real getMe/systemd. *Pending: clean-Ubuntu VPS test, ARM64 CI run*
- [~] **Phase 3 — Telegram Gateway**: polling, sessions/conversations, menus, commands,
      file in/out, allowlist. *Pending: real-Telegram test*
- [~] **Phase 4 — AI Providers**: adapters, model discovery, encrypted keys, real
      validation+probe, switch/retest, per-role models, basic failover.
      *Pending: Anthropic/Gemini live test, multi-key, streaming*
- [x] **Phase 5 — Agent Runtime**: planning, tool calling, limits, memory, tasks
      (queue/concurrency/cancel/history; interrupted marking instead of fake resume)
- [~] **Phase 6 — Server Management**: resource/service/journal/port/firewall/Node/
      PM2/Nginx/Docker/Certbot detection + diagnosis, monitoring alerts.
      *Pending: deeper PM2/Nginx/Docker/SSL management, multi-server registry*
- [~] **Phase 7 — Coding Agent**: repo search/read/edit, checkpoints/rollback, git
      status/diff/log/branch, approved commit, framework detection.
      *Pending: repo mapping/context compression at scale, branch management*
- [~] **Phase 8 — Advanced**: multi-agent delegation, plugin hard sandbox, web
      dashboard, advanced monitoring. (Backup/update basics already done early.)
      *Browser done early (0.2.0-preview): optional Lightpanda via /browser,
      web_read + browser_* tools; pending real-VPS/Telegram validation and a
      possible full-Chrome fallback for complex/login sites.*
- [ ] **Phase 9 — Production**: security audit, integration/perf tests on clean
      Ubuntu x64+ARM64, docs polish, stable GitHub Release.

`[x]` done+tested · `[~]` built and mock/unit-tested, live validation pending ·
`[ ]` not built. Nothing is called stable before clean-environment validation.
