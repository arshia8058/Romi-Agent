# Providers & Models

Everything is managed from Telegram — no config file editing.

Add: `/addprovider` → choose type → endpoint if asked (`-` = default) → API key
(`-` = none, custom only) → the agent makes a **real** validation request
(model list) → pick default model (buttons or type exact name) → a real chat
probe with that model must succeed before anything is saved. Failures are shown
and nothing is saved or marked connected.

Supported: OpenAI, Anthropic, Google Gemini, OpenRouter, Groq, Together AI,
DeepSeek, Mistral, Ollama (local), LM Studio (local), custom OpenAI-compatible.
Keys are stored AES-256-GCM encrypted and never shown again.

Manage: `/providers` (status + retest), `/models` (switch active),
`/removeprovider`, `/rolemodel coding <providerId> <model>` for per-role models,
`/settings failover_providers ["<providerId>"]` for basic failover on provider
errors, `/settings provider_timeout_ms` / `provider_retries`.

Not yet: multiple API keys per provider, streaming responses, per-model
rate-limit accounting. Anthropic/Gemini adapters are translation-tested but not
yet live-tested against the real APIs in this preview.
