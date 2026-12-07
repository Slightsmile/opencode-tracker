# TokenDeck

A local web dashboard for **OpenCode** that answers two questions in one place:

1. **Where did my tokens go?** — real per-message usage read from OpenCode's own SQLite database.
2. **Which providers and models are actually alive right now?** — live checks of every configured endpoint and key, plus optional tiny “probe” completions per model.

Zero dependencies. No build step. Node built-ins only.

![views](https://img.shields.io/badge/views-overview%20·%20providers%20·%20models%20·%20usage-f0a70a)

## Run it

```bash
npm start
# or: node start.mjs
```

Then open **http://127.0.0.1:4310**

Use **Node 24+** (recommended), or **Node 22.13+ on the 22.x line**. Earlier Node releases need a flag for `node:sqlite`; the launcher reports an upgrade message instead. There are no packages to install.

Run the same command on **Windows, macOS, or Linux**. Windows also has `start.cmd`; macOS/Linux can use `sh start.sh` from the project directory.

**Windows one-click launch:** double-click `start.cmd` to start TokenDeck and automatically open the dashboard in your default browser. Keep the terminal window open while using it; close it to stop the server. Double-clicking again opens the running instance. For a desktop icon, right-click `start.cmd` → **Send to → Desktop (create shortcut)** (on Windows 11, select **Show more options** first).

On any platform, `node start.mjs --open` also opens the browser automatically once the server is ready.

## What it reads

| Source | Default | Override |
| --- | --- | --- |
| Provider config | `~/.config/opencode/opencode.json` and `.jsonc` | `XDG_CONFIG_HOME`, `OPENCODE_CONFIG_DIR`, `OPENCODE_CONFIG` |
| Usage database / active API-key accounts | `~/.local/share/opencode/opencode.db` | `XDG_DATA_HOME`, `OPENCODE_DB` |
| Legacy saved API keys | `~/.local/share/opencode/auth.json` | `XDG_DATA_HOME` |
| Cached provider/model catalog | `~/.cache/opencode/models.json` | `XDG_CACHE_HOME` |
| Check history / key overrides | `data/state.json` inside TokenDeck's directory | `TOKENDECK_DATA_DIR` |

These are OpenCode's XDG-style defaults on all three platforms, including Windows. `~` is your home directory. An XDG override is a parent directory; TokenDeck appends `opencode`. A relative `OPENCODE_DB` resolves under the OpenCode data directory, matching OpenCode. Use an absolute path to select a database elsewhere or from another release channel.

Global JSON and JSONC files are merged in that order, followed by files in `OPENCODE_CONFIG_DIR`, then the explicit `OPENCODE_CONFIG` file. Invalid or explicitly missing configs report an error. For a project-only config or a nonstandard installation, select the file explicitly:

```powershell
# Windows PowerShell
$env:OPENCODE_CONFIG = 'C:\Users\you\project\opencode.jsonc'
npm start
```

```bash
# macOS / Linux
OPENCODE_CONFIG="$HOME/project/opencode.jsonc" npm start
```

System/MDM configuration, automatic project-tree scanning, remote settings, and plugin-supplied provider behavior are not resolved. Point `OPENCODE_CONFIG` at the relevant local provider config when needed.

Both current `providers/settings/package` and older `provider/options/npm` configs are readable. `{env:NAME}` and `{file:path}` references resolve inside provider settings, headers, and the default model; relative file references resolve from their config file, and `~/` references resolve from your home directory. Missing references become empty strings, matching OpenCode.

API-key priority is: TokenDeck override → explicit config → active OpenCode account → provider environment variables. Start TokenDeck in a shell with the required environment variables; it cannot read another process's environment. With no config file, saved accounts and recognized provider environment variables still work. Credentials and usage databases are opened read-only.

Use **Reload config** after changing config or accounts. Usage is re-read automatically when the database or its WAL changes.

### Provider compatibility

Built-in endpoint defaults cover OpenAI, Anthropic, Gemini, OpenRouter, xAI, DeepSeek, Groq, Mistral, Ollama, LM Studio, and vLLM. Other providers can use cached catalog defaults or an explicit `baseURL`. Configured model aliases retain their OpenCode IDs and send their `modelID` upstream when probed.

Checks and probes support OpenAI-compatible chat, native OpenCode OpenAI Responses packages, Anthropic, and Gemini HTTP APIs. Existing `@ai-sdk/openai` configs keep chat probes. Local servers can be checked without an API key; custom provider headers are preserved.

OAuth-only accounts, Azure/Bedrock/Vertex credential chains, unknown provider packages, and providers without a known HTTP endpoint show **Check unavailable**. Their recorded usage remains available. Per-model request settings and plugin authentication are not emulated; use a separate API key and a supported HTTP provider for checks when available.

## Features

### Overview
- All-time tokens split into input / output / cache-read / reasoning, plus cost, cache-hit rate and message count.
- 14-day usage chart with daily average and busiest day.
- **Needs attention** panel listing failing keys/endpoints with the provider's own error text.
- Provider status grid; click a provider to jump to its card.

### Providers
- One card per provider with status, latency, listed models, catalog size, masked key and a 24-check uptime strip.
- **Check all APIs** (concurrent, streams results as they finish) or check a single provider.
- Status reasons come from the API itself, e.g. `401 unauthorized`, `Insufficient account balance`, `User has been banned`, `530 Cloudflare Tunnel error`.
- Add a local **key override** if a key is missing or redacted in the config.

### Models
- Every model known locally, plus everything discovered from `/models` endpoints.
- **Listed** = the provider's `/models` response includes it. **Not served** = configured in your config but absent from the provider's list.
- **Probe** a model to request a tiny completion (16 output tokens using its API's token-limit field, “Reply with exactly: OK”) — shows latency and the reply/error.
- Search, filter by provider/status, verify badges, and context/release metadata.
- Per-provider/model TPS, average time to first token (TTFT), average and p95 response time, token breakdown, calls, reported cost, average cost per call (hover), and cache-hit rate.
- Sort models by TPS, response time, tokens, or cost, and filter to models with recorded usage. Metrics refresh every minute while the view is open, or with **Refresh metrics**.

### Usage
- 7-day / 30-day / all-time ranges.
- Per-day stacked chart, per-provider and per-model breakdowns, and the most recent sessions with tokens and cost. Every used provider/model pair has its own metrics in the selected range.
- CSV export at `/api/export`, including timing metrics and sample counts.

### Performance metrics

- **Streaming TPS** = total output + reasoning tokens divided by total streaming seconds, using completed messages with valid first-token and stream-end timestamps. If stream-end is absent, completion time is used. Rates are weighted by measured time; untimed messages contribute to usage totals only.
- **End-to-end TPS** uses message creation → completion time, including the wait for the first token. Older records without first-token timing show this rate instead of streaming TPS.
- **TTFT** is the average creation → first-token time. Response time is creation → completion, with p95 using the nearest-rank percentile. These reflect OpenCode's recorded message lifecycle, including any work within it.
- **Probe TPS** is an end-to-end rate from provider-reported output tokens and request duration. It appears when historical timing is unavailable and is labeled as a probe. Tiny probes confirm availability; they are not sustained-generation benchmarks.
- Missing timing or token counts show **—**. Models show all-time history; the Usage view follows its selected range. Metrics are kept separate for the same model served by different providers.

## Health check semantics

`GET` the provider's normalized `/models` URL, or its configured discovery endpoint, using the appropriate API-key header. Existing version suffixes such as `/v1` and `/v1beta` are preserved.

| Status | Meaning |
| --- | --- |
| `live` | 2xx and model list parsed |
| `denied` | 401 — key rejected |
| `blocked` | 403 — forbidden, banned, or no balance |
| `limited` | 429 — rate limited |
| `no-models` | 404 — endpoint/key combination exposes no model list |
| `down` | 5xx / proxy failure |
| `timeout` / `offline` | no answer within 20 s / network failure |
| `no-key` | nothing to authenticate with |
| `unsupported` | provider endpoint, package, or credential method requires a different integration; usage is still visible |

For chat/Responses providers the checker retries with `x-api-key` if Bearer auth is rejected, unless authentication headers are explicitly configured. Anthropic uses `x-api-key`; Gemini uses `x-goog-api-key`.

Auto-check (toggle in the header) re-runs all checks every 10 minutes while the tab is open.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/state` | providers + 7d/30d/all-time summaries |
| GET | `/api/models` | merged model catalog with listed/probe status and all-time per-model usage metrics |
| GET | `/api/usage?range=7d\|30d\|all` | usage summary + sessions |
| POST | `/api/check` | `{ id }` — check one provider |
| POST | `/api/check-all` | NDJSON stream of check results |
| POST | `/api/probe` | `{ id, model }` — small completion with latency, reported token counts and end-to-end TPS |
| POST | `/api/keys` | `{ id, key }` — local key override |
| DELETE | `/api/keys/:id` | remove override |
| POST | `/api/reload` | re-read config and credentials |
| GET | `/api/export` | usage CSV |
| GET | `/api/health` | liveness |

Run `npm test` for config, path, credential, usage, and probe checks plus an isolated server integration test. They use temporary databases and mock providers, with no paid API calls. The CI workflow runs the suite on Windows, macOS, and Linux with Node 22.13, 24, and 26. Locally verified on Windows with Node 22.13 and 26; the macOS/Linux CI runs have not been executed from this workspace.

## Privacy

- Binds to `127.0.0.1` by default (`HOST` and `PORT` can override the listen address).
- API keys are never sent to the browser — only a `sk-a…9f2c` style hint.
- Key overrides live in `data/state.json` (gitignored) and are sent only to that provider's endpoint.
- Usage data never leaves the machine.
