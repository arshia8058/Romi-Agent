# Plugin Development

A plugin is a folder in `$ROMI_HOME/plugins/<name>/` containing:

- `plugin.json` — manifest: `name` (must equal folder), `description`, `version`,
  optional `minRomiVersion`, `permissions`, `tools: [{name, description, parameters}]`
  (`parameters` = JSON Schema for inputs).
- `index.js` — CommonJS exporting `{ tools: [{ name, description, parameters,
  run: async (args) => "result string" }] }`.

Plugins are **disabled by default**. Enable in Telegram: `/plugins enable <name>`
(applies to the next task). Every plugin tool call requires admin approval unless
the admin grants it via `/settings plugin_auto_approve ["<name>"]`.
Execution limit: 30 seconds per tool call.

Honest limit: plugins run in-process with the agent's OS permissions — the
approval gate and manifest checks are mitigations, not a hard sandbox.
Only install plugins you trust. See `examples/hello-plugin/`.
