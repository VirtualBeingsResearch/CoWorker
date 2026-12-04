# Configuration and Models

[中文](configuration.md) · English

[← Back to Configuration and Operations](README.en.md)

## Basic configuration

Coworker currently supports running from a source checkout only. Common settings can be
supplied through the first-run setup wizard, `.env`, or environment variables. Variable names use
double underscores to separate groups; start with the repository's `.env.example` for unattended
configuration.

Configuration precedence is `data/admin_config.json`, then `.env`, then operating-system
environment variables. `data/model_runtime_config.json` overrides only the summary, fallbacks, and
vision settings changed at runtime. When a container or service manager injects environment
variables, a same-named `.env` in the working directory takes the higher precedence and overrides
the injected values. The administration page writes only fields that differ from inherited
configuration to
`admin_config.json`; saving removes overrides restored to their `.env` or product-default value.
An explicit empty list remains an override when it differs from the inherited value. Unchanged
defaults therefore evolve with the product instead of being frozen merely by opening or saving a
whole settings group. Startup also normalizes an existing override file with an atomic write:
inherited values from old snapshots are removed while custom values, secrets, and explicit
overrides remain intact. Runtime Settings lists the admin overrides in the current section and
allows individual fields to be restored to inherited configuration. Unsaved drafts and secret
inputs remain isolated by section, and saving submits only the current section.

Until first-run setup is complete, Coworker starts only the management HTTP service. It does not start the Agent loop, inbound message polling, or external channels such as WeCom. Every command-line start prints the currently effective administrator token, and browser requests outside `/admin` or ordinary APIs are redirected to `/admin`; the management assets, login verification, and bootstrap endpoints remain available. The wizard displays the server's current timezone read-only, detects the browser timezone, and recommends the corresponding `TZ` environment variable, but quick setup does not automatically change the server or container timezone. It can also set the runtime language and maximum output tokens, and accepts either a recommended model or a manually entered model ID. Saving performs a clean restart into normal operation without restoring setup-time short-term state or emitting a normal restart notice.

### Runtime language and system timezone

| Variable | Default | Description |
|---|---|---|
| `I18N__LOCALE` | `zh-CN` | Instance-wide model/runtime language; accepts `zh-CN`, `en`, and common aliases such as `zh`, `zh_CN`, and `en-US`, then takes effect after restart |
| `TZ` | Follows the operating system; Docker Compose defaults to `Asia/Shanghai` | Process or container IANA timezone such as `Asia/Shanghai`; Coworker reads this system environment and never changes it at runtime |

The runtime locale is independent of the Web/Desktop interface language and can also be changed
under Runtime language in the administration page. It controls Coworker-owned system prompts,
tool schemas and result wrappers, summarization and memory framework text, Bubbles, subconscious
modes, vision requests, API errors and response notes, cataloged operational warnings and notices,
and participant-facing
system notices. Replies to a participant default to
the language of that participant's current message; an explicit language request wins; autonomous
output without a current user message falls back to the runtime locale. Switching locale does not
translate user content, historical data, third-party text, or existing Identity, Skill, Palace,
task, or memory data, so mixed-language history is expected for compatibility. Restart injects a
language-transition system notice when it detects a locale change.

The system timezone controls current time in the system prompt and `get_context`, message-time
prefixes, how triggers interpret timestamps without an explicit offset, and date boundaries in task
views. Coworker has no separate timezone override and the administration page never changes it; `TZ`
comes from the operating system, container, or service startup environment, and a change takes
effect after a process restart.
First-run setup displays the process's current timezone read-only as a reference and detects the
browser's IANA timezone through `Intl.DateTimeFormat` only to display a corresponding `TZ`
recommendation. It never writes either value into configuration. A reverse proxy does not affect
detection because it runs in the administrator's browser, not on the proxy or server.

### LLM

| Variable | Default | Description |
|---|---|---|
| `LLM__DEFAULT_PROVIDER` | `deepseek` | Default LLM provider |
| `LLM__DEFAULT_MODEL` | `deepseek-v4-pro` | Default model |
| `LLM__MAX_TOKENS` | `8192` | Maximum output tokens for one LLM response |
| `LLM__THINKING_EFFORT` | Empty (provider default) | Main thinking effort: `none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`, mapped by each provider to its native levels |
| `LLM__SUMMARY_PROVIDER` | Empty | Provider dedicated to summarization/compression; when empty, use the current main provider |
| `LLM__SUMMARY_MODEL` | Empty | Model dedicated to summarization/compression; setting only this field reuses the current provider, while leaving it empty with `SUMMARY_PROVIDER` configured uses that provider's `default_model` |
| `LLM__SUMMARY_THINKING` | `false` | Whether summarization/compression calls enable thinking; disabled by default to reduce latency and cost |
| `LLM__SUMMARY_THINKING_EFFORT` | Empty (provider default) | Summary thinking effort, same levels as `LLM__THINKING_EFFORT` |
| `LLM__FALLBACKS` | `[]` | Ordered fallback chain used after a main-model failure; a JSON array of `providerName` or `providerName/modelId` entries |
| `LLM__FALLBACK_RECOVERY_SECONDS` | `300` | Seconds to wait before the first background probe of the main model after a fallback; `0` probes right after the next main-loop request, and a negative value disables automatic recovery. The probe reuses the real request input with a tiny output budget; failed probes back off exponentially, at most 30 minutes apart |
| `LLM__MODEL_PRICES` | `[]` | Model-price JSON array, exact-matched by Provider registry name and model ID; hot-applied and used to reprice historical estimates at current prices |
| `LLM__ANTHROPIC_API_KEY` | Empty | Anthropic API key |
| `LLM__ANTHROPIC_BASE_URL` | Empty | Custom Anthropic base URL |
| `LLM__OPENAI_API_KEY` | Empty | OpenAI API key |
| `LLM__OPENAI_BASE_URL` | Empty | Custom OpenAI base URL |
| `LLM__DEEPSEEK_API_KEY` | Empty | DeepSeek API key |
| `LLM__DEEPSEEK_BASE_URL` | Empty (uses `https://api.deepseek.com` when unset) | Custom DeepSeek base URL |
| `LLM__QWEN_API_KEY` | Empty | Qwen / DashScope API key |
| `LLM__QWEN_BASE_URL` | Empty (uses the DashScope-compatible endpoint when unset) | Custom Qwen base URL |
| `LLM__ZHIPU_API_KEY` | Empty | Zhipu API key |
| `LLM__ZHIPU_BASE_URL` | Empty (uses the Zhipu OpenAI-compatible endpoint when unset) | Custom Zhipu base URL |
| `LLM__MINIMAX_API_KEY` | Empty | MiniMax API key |
| `LLM__MINIMAX_BASE_URL` | Empty (uses the MiniMax OpenAI-compatible endpoint when unset) | Custom MiniMax base URL |
| `LLM__OPENCODE_GO_API_KEY` | Empty (falls back to official `OPENCODE_API_KEY`) | OpenCode Go subscription API key |
| `LLM__OPENCODE_GO_BASE_URL` | Empty (uses `https://opencode.ai/zen/go/v1` when unset) | Custom OpenCode Go base URL |
| `LLM__PROVIDERS_FILE` | `providers.json` | Named provider list file (see “Multiple provider instances” below); ignored if the file does not exist |
| `LLM__RUNTIME_CONFIG_FILE` | `data/model_runtime_config.json` | Runtime overrides written after online changes to thinking / summary / fallbacks / vision; these override matching model settings from `.env` at startup |
| `LLM__VISION_PROVIDER` | Empty | Provider used by the visual analysis tool; when empty, `visual_analyze` asks you to configure one first |
| `LLM__VISION_MODEL` | Empty | Model used by the visual analysis tool; video analysis also requires the provider to declare native video support |
| `LLM__VISION_THINKING` | `true` | Whether visual analysis calls enable thinking; set it to `false` to use a supported provider's non-thinking mode and reduce latency and cost |
| `LLM__VISION_THINKING_EFFORT` | Empty (provider default) | Vision analysis thinking effort, same levels as `LLM__THINKING_EFFORT` |

Each `LLM__MODEL_PRICES` item contains `provider`, `model`, a three-letter uppercase `currency`,
`input_per_million`, `output_per_million`, and optional `cached_input_per_million`. Prices must be
finite and non-negative, and each Provider/model pair may appear only once. A missing cached-input
price falls back to the regular input price. For example:

```json
[
  {
    "provider": "openai",
    "model": "gpt-5.2",
    "currency": "USD",
    "input_per_million": 1.75,
    "output_per_million": 14,
    "cached_input_per_million": 0.175
  }
]
```

Pricing is independent of connection sources, so it can supplement read-only connections from
`.env` or `providers.json`. Saving prices in the management console neither rebuilds Providers nor
requires a restart; historical tokens are recalculated against current prices. Currencies remain
separate and are never converted. The management console suggests common three-letter ISO 4217
currency codes while still allowing other three-letter codes to be entered manually. Currency symbols
come from the browser using the code and interface locale; codes without a dedicated symbol are shown
as codes.

### Memory

| Variable | Default | Description |
|---|---|---|
| `MEMORY__DB_PATH` | `data/memory` | Coworker memory data directory (short-term snapshots, state files, and the default mem0 backend data) |
| `MEMORY__BACKEND` | `mem0` in container, `file` locally | Long-term memory backend: `file` (local default, Obsidian-style Markdown split by owner namespace, with no search index) or `mem0` (semantic vector memory backed by Chroma). Container images (`WITH_MEM0=true`) set `MEMORY_DEFAULT_BACKEND=mem0` with bundled Chroma; local host users wanting offline vector memory install Chroma themselves (e.g. `uv sync --extra chroma` or configure `COWORKER_CHROMA_URL` / `MEMORY__CHROMA_URL`) |
| `MEMORY_DEFAULT_BACKEND` | `file` locally when unset; `mem0` in container | Default memory backend (`mem0` or `file`) used when `MEMORY__BACKEND` is not explicitly set. Standard containers set `mem0`, while `lite-offline` sets `file`; explicit `MEMORY__BACKEND` (or configured `COWORKER_CHROMA_URL`) takes precedence |
| `COWORKER_CHROMA_URL` / `MEMORY__CHROMA_URL` | Unset (auto-spawns managed local Chroma) | Optional external Chroma HTTP endpoint (e.g. `http://127.0.0.1:8001`), which must run Chroma 1.5 or later; when unset with `MEMORY__BACKEND=mem0`, Coworker spawns a local `chroma` process (`COWORKER_CHROMA_BIN` overrides the binary path) |
| `MEMORY__CHROMA_AUTOFIX` | `true` | After each start, checks in the background whether the Chroma vector index lacks memories (seen as `Error finding id` in the log, with vector search falling back to lexical matching) and writes them again from their stored content; never blocks start-up, `false` turns it off |
| `MEMORY__SHORT_TERM_MAX_TOKENS` | `120000` | Triggers one short-term-memory compression pass after the latest complete model input reaches this budget; temporary overshoot is allowed |
| `MEMORY__COMPRESS_RATIO` | `0.30` | Fraction of the oldest primary-message tokens processed by each compression pass; shared by tree and legacy modes |
| `MEMORY__TREE_ENABLED` | `true` | Enable the multiresolution memory tree; disabling it restores the legacy single-anchor compression behavior |
| `MEMORY__TREE_SPINE_CAP_FRACTION` | `0.30` | Token cap for the memory-tree spine as a fraction of the total |
| `MEMORY__CONTEXT_BUDGET_WARN_THRESHOLD` | `0.19` | Upper limit for the context-budget reminder: **model-authored content** (model pins + `thinking.md`) as a fraction of `SHORT_TERM_MAX_TOKENS`. The spine, system pins, and tool definitions are not model-controlled and stay out of the numerator. On a 120k window 0.19 is about 22.8k: pins at cap (15k) still leave roughly 7.8k for `thinking.md`, and only when both are full does the total cross the limit; pins alone cannot. Checked once after every compression; one reminder per context |
| `MEMORY__TREE_BACKFILL_MAX_LEAVES` | `64` | Maximum number of leaves generated by one `--backfill-tree` history backfill |
| `MEMORY__TREE_BACKFILL_CONCURRENCY` | `5` | Maximum concurrency for leaf summarization and reduction during backfill |
| `MEMORY__TREE_MERGE_REACH_DEPTH` | `2` | Number of lower detail levels read during a high-level merge; `2` means the lowest two levels |
| `MEMORY__SUMMARY_BUDGET_RETRIES` | `3` | Maximum retries after a compression summary first exceeds the node budget (first attempt excluded); summaries still over the acceptance limit (budget × (1 + tolerance)) are then truncated |
| `MEMORY__SUMMARY_BUDGET_TOLERANCE` | `0.10` | Summary budget tolerance: a summary is accepted — no retry, no truncation — when its tokens are within node budget × (1 + tolerance) |
| `MEMORY__AUTO_RECALL_ENABLED` | `true` | Whether to search long-term memory automatically when a message arrives |
| `MEMORY__AUTO_RECALL_RELEVANCE_THRESHOLD` | `0.5` | Minimum relevance score (0–1) for mem0 query results, shared by automatic recall, `query_memory`, and administration search; changes are hot-applied |
| `MEMORY__AUTO_RECALL_LIMIT` | `5` | Maximum number of memories injected by each automatic recall |
| `MEMORY__MEM0_LLM_PROVIDER` | `""` (follows main line) | Independent provider for mem0 extraction; leave empty to follow the runtime active provider, including manual switches and failure fallbacks, or set a Brain provider name or type to reuse its credentials and effective `base_url`. Hot-applied, no restart needed |
| `MEMORY__MEM0_LLM_MODEL` | `""` (follows main line) | Independent model ID for mem0 extraction. When the provider is also empty, it follows the runtime active model. With an explicit provider and an empty model, it uses that provider's `default_model` (or `LLM__DEFAULT_MODEL`). The model ID is passed through to the API dialect; changes are hot-applied with no restart needed |
| `MEMORY__MEM0_LLM_THINKING` | `false` | Thinking toggle for the mem0 extraction LLM; injects the matching parameter for known thinking models (extraction is a structured JSON task, so thinking is off by default to avoid burning tokens). Hot-applied, no restart needed |
| `MEMORY__MEM0_EMBEDDER_MODEL` | `sentence-transformers/paraphrase-multilingual-mpnet-base-v2` | Embedding model used by mem0; when switching while Chroma data already exists, retrieval falls back lexically and new writes are staged safely until you explicitly run online migration and hot-swap in Admin Console (**Memory Center → Long-term memory**) or with `--memory-migrate` |
| `MEMORY__EMBEDDER` | `local` for the mem0 backend, otherwise `noop` | How memories are embedded: `local` (reuses the sentence-transformers model bundled with the container memory stack; needs the Python runtime), `openai_compat` (an embedding API configured through `MEMORY__EMBED_BASE_URL` / `MEMORY__EMBED_API_KEY` / `MEMORY__EMBED_MODEL`), or `noop` (no vectors). Without an embedding model, retrieval falls back to lexical ranking and keeps every ranked hit up to the result limit; after switching models or migrating between `file` and `mem0` storage backends, run online hot-swap migration from the Admin Console or via `--memory-migrate-check` / `--memory-migrate [--to file\|mem0]` |
| `COWORKER_EMBED_PYTHON` | Unset (follows `COWORKER_PYTHON`) | Optional override of the interpreter used only by `MEMORY__EMBEDDER=local`; takes precedence over `COWORKER_PYTHON`, and that interpreter needs sentence-transformers installed |

### Agent

| Variable | Default | Description |
|---|---|---|
| `AGENT__INBOX_DIR` | `data/inbox` | Directory for incoming file messages |
| `AGENT__OUTBOX_DIR` | `data/outbox` | Directory for outgoing file messages |
| `AGENT__IDENTITY_DIR` | `data/identity` | Identity file directory |
| `AGENT__LOGS_DIR` | `data/logs` | Log directory |
| `COWORKER_LOG_LEVEL` | `info` | Lowest level printed to the console, which is stderr (`debug` / `info` / `warn` / `error`). By default it carries start-up and recovery, loop and channel lifecycle, model and provider switches, one line per inbound message, and failures that need attention; detail that repeats per tool call, memory write, or background poll is written to the file at `debug` only. The file log is always written to `<AGENT__LOGS_DIR>/coworker.log` at debug level, rotated at 10 MiB and kept for seven days, and it also records uncaught exceptions and unhandled promise rejections with their stacks. stdout holds only output meant for programs (`--check`, `--migrate-check`, `COWORKER_READY`) |
| `AGENT__SYSTEM_PROMPT_TEMPLATE` | Empty | System prompt template. Empty or whitespace-only values use the product-standard template; maximum 100,000 characters. A saved administration override requires a safe restart |
| `AGENT__INTERACTION_LOG_ROTATION_BYTES` | `52428800` | Maximum bytes in one interaction-log shard. At the limit, the active `interactions.jsonl` is archived under an increasing number and a new file is used. Set to `0` to disable rotation. |
| `AGENT__IDLE_SLEEP_SECONDS` | `30` | Idle sleep interval in seconds |
| `AGENT__CHANNEL_PROGRESS_ENABLED` | `false` | Whether one-to-one chats that declare the `progress` capability (currently WeCom and Telegram private chats; groups never do) show an inbound "thinking" placeholder that the first `communicate` overwrites in place. Off by default; placeholders are skipped while paused or during first-run setup. |
| `AGENT__CHANNEL_PROGRESS_REPLY_REMINDER_SECONDS` | `60` | When processing placeholders are enabled, inject a model-only reply reminder after this many seconds without a `communicate` to that chat. `0` shows placeholders without reminding the model. Unanswered placeholders are recorded in `<dataDir>/channel_progress.json`, and a process restart reminds once for each of them at once. |
| `AGENT__CHANNEL_PROGRESS_TIMEOUT_SECONDS` | `600` | A processing placeholder still unanswered after this many seconds is replaced with a neutral notice and ends (it no longer sits on "thinking"), and the model is told the placeholder is gone. The same handling runs for live placeholders before the process exits. `0` disables the automatic ending and keeps placeholders until they are overwritten. Keep it above the reminder value. |
| `AGENT__INBOX_POLL_INTERVAL` | `2.0` | Inbox polling interval |
| `AGENT__TICK` | `true` | Whether autonomous ticks run when no external message is present |
| `AGENT__PASSIVE_MODE` | `false` | Enable Passive mode. On first startup and restart, the main loop remains at rest and retains startup notices silently until the next real wakeup; idle timeouts do not wake it |
| `AGENT__CODE_HARD_TIMEOUT` | `300` | Hard timeout in seconds for the code execution tool; it bounds the code jobs of the main line and of bubbles alike, and takes effect after a restart |
| `COWORKER_PYTHON` | Unset (auto-detected) | Python interpreter shared by `execute_code` Python jobs and local embeddings. When unset, Coworker tries the project `.venv` under the workspace root (`.venv\Scripts\python.exe` on Windows, `.venv/bin/python` elsewhere), then the container image's `/opt/venv/bin/python`, and finally `python` (Windows) or `python3` from the `PATH` |
| `AGENT__IMAGE_MAX_DIMENSION` | `960` | Maximum image dimension in pixels before sending it to a model; larger images are scaled proportionally |
| `AGENT__MESSAGE_TIME_PREFIX` | `true` | Whether to prefix user messages sent to the model with local time |
| `AGENT__BUBBLE_THINKING` | `true` | Whether to enable parallel Bubble thinking |
| `AGENT__BUBBLE_MAX_CONCURRENT` | `10` | Maximum number of concurrent Bubble branches |
| `AGENT__CONCURRENCY_HINT_WINDOW_SECONDS` | `180.0` | Sliding window length in seconds for the multi-conversation concurrency hint; conversations heard from within the window count as active |
| `AGENT__CONCURRENCY_HINT_THRESHOLD` | `2` | The hint to run bubbles in parallel is injected when conversations in the window that no bubble has taken over rise above this threshold; minimum 2 |
| `AGENT__CONCURRENCY_HINT_COOLDOWN_SECONDS` | `600.0` | Minimum interval in seconds between two concurrency hints |
| `AGENT__BUBBLE_HANDOFF_TRANSPARENCY_PARTICIPANT_MATCHES` | `["wecom:*", "weixin:*", "tg:*", "coworker-desktop:*:local:*"]` | JSON array of case-sensitive, full-ID participant globs; an entry without wildcards is an exact match. Matching recipients receive a Bubble-ID takeover or resume notice on the first real exchange, and direct replies carry provenance; completion is sent only for an announced handoff. The defaults match WeCom, Weixin Claw, Telegram, and the Desktop `local` actor; set `[]` to disable every default participant match. |
| `AGENT__BUBBLE_HANDOFF_TRANSPARENCY_STREAM_TRANSPORTS` | `["websocket", "sse"]` | JSON transport array accepting `websocket` and `sse`; both are enabled by default, so live generic streams use transparent handoff automatically. A Desktop actor that does not match a participant glob never falls through to this rule, so `claude` and `codex` remain excluded. Set `[]` to disable transport matching. |
| `AGENT__BUBBLE_TIMEOUT_RESUME_SECONDS` | `300` | Compatibility toggle for resuming timed-out Bubbles (values `> 0` allow timeout resume; `0` disables timeout resume). Completed, errored, and restart-interrupted plain Bubbles can be resumed at any time from persisted snapshots. |
| `AGENT__MAX_ACTIVE_SPRITES` | `5` | Maximum number of active or sleeping persistent Sprites hosted concurrently (archived Sprites do not count toward this cap). |
| `AGENT__SUBCONSCIOUS_THINKING` | `true` | Whether to enable background subconscious thinking |
| `AGENT__SUBCONSCIOUS_SUMMARIZE_BEFORE_COMPRESS` | `true` | Whether to trigger subconscious summarization before compression |
| `AGENT__SUBCONSCIOUS_MAX_CYCLES` | `5` | Maximum cycles for one subconscious task |

`AGENT__SYSTEM_PROMPT_TEMPLATE` may reference `{{IDENTITY}}`, `{{ENVIRONMENT}}`,
`{{INSTINCTS}}`, `{{GUIDELINES}}`, `{{LANGUAGE_POLICY}}`, `{{THINKING}}`,
`{{CHANNELS}}`, `{{SKILLS}}`, and `{{PALACES}}`. Each variable contains its section
heading and rendered body. Matching `_CONTENT` variables such as `{{IDENTITY_CONTENT}}`
and `{{ENVIRONMENT_CONTENT}}` contain only the body, so headings such as `[IDENTITY]`
may be omitted or supplied by the template. A variable must occupy its own line and may
appear at most once; the full and content-only forms of one section cannot be used together.
Unknown, duplicate, or conflicting variables fail configuration validation. Use `\{{NAME}}` for a literal
placeholder. Variables may be reordered or omitted; a template with no variables fully
replaces the built-in prompt. Bracketed headings, including `[CUSTOM]`, are ordinary text
and may be renamed, split, or removed. Tool schemas are not part of the template and remain
supplied by the model-call layer. Multiline templates are edited under **Relationships → Identity
Profile** in the administration page; a saved change applies through a safe restart.
The editor has synchronized line numbers and a blank-line count. Each variable card also
previews the full section and body rendered by the currently running instance.

### Triggers

Unified-trigger runtime guardrails are read from `TRIGGER__*` at startup, so changes require a
process restart. Boolean values accept `1`/`true`/`yes`/`on` and `0`/`false`/`no`/`off`; an invalid
or empty positive integer falls back to its default.

| Variable | Default | Description |
|---|---|---|
| `TRIGGER__ENABLE_WEBHOOK` | `true` | Whether the webhook source is registered. With `false`, creating a `webhook` trigger returns `422`, and `POST /api/triggers/webhook*` behaves like a missing route and returns `404` |
| `TRIGGER__ENABLE_HTTP_POLL` | `true` | Whether the HTTP poll source is registered; when off, creating an `http_poll` trigger returns `422` |
| `TRIGGER__ENABLE_COMMAND_PROBE` | `true` | Whether the command probe source is registered; when off, creating a `command_probe` trigger returns `422` |
| `TRIGGER__MAX_ACTIVE_PER_RUNTIME` | `50` | Maximum live triggers (active, paused, or error) allowed for the main line or for each sprite; exceeding it returns `422` on creation |
| `TRIGGER__MIN_POLL_INTERVAL_SECONDS` | `30` | Minimum poll interval in seconds for `http_poll` and `command_probe`; a shorter creation request returns `422` |
| `TRIGGER__PROBE_TIMEOUT_SECONDS` | `10` | Timeout in seconds for one HTTP poll or command probe; a timeout counts as a failure |
| `TRIGGER__PROBE_MAX_CONSECUTIVE_ERRORS` | `10` | After this many consecutive probe failures, polling stops, the trigger moves to `error`, and a diagnostic reminder is delivered; pause/resume or a manual test restarts it |
| `TRIGGER__CONTEXT_MAX_CHARS` | `2000` | Maximum characters of trigger context (webhook/file/message excerpt) embedded in the wake-up message; the remainder is truncated |
| `TRIGGER__WEBHOOK_MAX_BODY_BYTES` | `65536` | Maximum webhook callback body; larger bodies return `413` |
| `TRIGGER__HTTP_POLL_MAX_BODY_BYTES` | `65536` | Maximum `POST` body for `http_poll`; a larger body returns `422` at creation |

High-privilege sources are enabled by default but still protected by workspace boundaries,
`${ENV_VAR}` header resolution and sensitive-header redaction, per-token webhook rate limiting,
probe circuit breaking, and untrusted-context truncation. See the
[API Reference](../channels/api-reference.en.md#unified-trigger-endpoints) for the full fields and
status codes.

### Web search

`search_web` uses keyless DDGS unless another backend is configured. Changes made under administration **Runtime settings → Web search**, or with the variables below, apply immediately and do not require a restart. `WEB_SEARCH__STRATEGY=auto` uses the first enabled, configured backend in `WEB_SEARCH__PROVIDER_ORDER`. The default order is Bocha, Qianfan, Zhipu, Zhipu Coding Plan, DeepSeek, LinkAI, AnySearch, Serply, Tavily, SearXNG, Keenable, then DDGS. Backends listed in `WEB_SEARCH__DISABLED_PROVIDERS` are not used by auto mode, a pinned backend, or a model-requested backend. `fixed` uses `WEB_SEARCH__PROVIDER`, and falls through the auto order when that backend is disabled or not configured. Zhipu, Zhipu Coding Plan, and DeepSeek use only their own search keys unless `WEB_SEARCH__ZHIPU_USE_LLM_KEY`, `WEB_SEARCH__ZHIPU_PRIME_USE_LLM_KEY`, or `WEB_SEARCH__DEEPSEEK_USE_LLM_KEY` is `true`; then an empty search key reuses `LLM__ZHIPU_API_KEY` or `LLM__DEEPSEEK_API_KEY`. A search key filled in for that backend still wins. Zhipu Coding Plan search calls the GLM Coding Plan web-search MCP (`webSearchPrime`) with a Coding Plan API key, which is not interchangeable with the open-platform Web Search key. AnySearch and Keenable can use their anonymous quotas via `WEB_SEARCH__ANYSEARCH_ANONYMOUS` and `WEB_SEARCH__KEENABLE_ANONYMOUS`.

| Variable | Default | Description |
|---|---|---|
| `WEB_SEARCH__STRATEGY` | `auto` | `auto` or `fixed` |
| `WEB_SEARCH__PROVIDER` | `ddgs` | Backend used when strategy is `fixed`: `ddgs`, `bocha`, `zhipu`, `zhipu_prime`, `qianfan`, `deepseek`, `linkai`, `anysearch`, `serply`, `tavily`, `searxng`, `keenable` |
| `WEB_SEARCH__PROVIDER_ORDER` | Default order above | Comma-separated names or a JSON array. Auto mode follows this order; omitted backends keep their default order and are appended |
| `WEB_SEARCH__DISABLED_PROVIDERS` | Empty | Comma-separated names or a JSON array. These backends are never selected |
| `WEB_SEARCH__TIMEOUT_SECONDS` | `30` | Per-request timeout, 1–120 seconds |
| `WEB_SEARCH__DDGS_BACKEND` | `auto` | Engine inside DDGS |
| `WEB_SEARCH__BOCHA_API_KEY` | Empty | Bocha Web Search |
| `WEB_SEARCH__ZHIPU_API_KEY` | Empty | Zhipu open-platform Web Search |
| `WEB_SEARCH__ZHIPU_USE_LLM_KEY` | `false` | When `true` and the search key is empty, use `LLM__ZHIPU_API_KEY` |
| `WEB_SEARCH__ZHIPU_PRIME_API_KEY` | Empty | API key for the GLM Coding Plan web-search MCP |
| `WEB_SEARCH__ZHIPU_PRIME_USE_LLM_KEY` | `false` | When `true` and the Coding Plan search key is empty, use `LLM__ZHIPU_API_KEY` |
| `WEB_SEARCH__ZHIPU_PRIME_API_BASE` | `https://open.bigmodel.cn/api/mcp/web_search_prime/mcp` | Coding Plan search MCP endpoint |
| `WEB_SEARCH__ZHIPU_PRIME_CONTENT_SIZE` | Empty | `medium` or `high`; empty leaves the server default |
| `WEB_SEARCH__ZHIPU_PRIME_LOCATION` | Empty | `cn` or `us`; empty leaves the server default |
| `WEB_SEARCH__DEEPSEEK_API_KEY` | Empty | DeepSeek Search |
| `WEB_SEARCH__DEEPSEEK_USE_LLM_KEY` | `false` | When `true` and the search key is empty, use `LLM__DEEPSEEK_API_KEY` |
| `WEB_SEARCH__DEEPSEEK_API_BASE` | `https://api.deepseek.com` | DeepSeek API root |
| `WEB_SEARCH__ZHIPU_API_BASE` | `https://open.bigmodel.cn/api/paas/v4` | Zhipu API root |
| `WEB_SEARCH__ZHIPU_SEARCH_ENGINE` | `search_pro` | `search_std`, `search_pro`, `search_pro_sogou`, or `search_pro_quark` |
| `WEB_SEARCH__QIANFAN_API_KEY` | Empty | Baidu Qianfan AI Search |
| `WEB_SEARCH__LINKAI_API_KEY` | Empty | LinkAI `web-search` plugin |
| `WEB_SEARCH__ANYSEARCH_API_KEY` | Empty | AnySearch |
| `WEB_SEARCH__SERPLY_API_KEY` | Empty | Serply |
| `WEB_SEARCH__TAVILY_API_KEY` | Empty | Tavily |
| `WEB_SEARCH__SEARXNG_URL` | Empty | Root URL of a self-hosted SearXNG instance |
| `WEB_SEARCH__KEENABLE_API_KEY` | Empty | Keenable |

### API, administration, and communication

| Variable | Default | Description |
|---|---|---|
| `API__HOST` | `127.0.0.1` | API listen address; the default bind is loopback-only, and external access goes through an explicitly configured reverse proxy/TLS layer |
| `API__PORT` | `8000` | API listen port |
| `API__PUBLIC_URL` | Empty | Browser-facing public HTTP(S) root URL behind a reverse proxy; it may contain only a scheme, host, and optional port, and first-run reconnect prefers it over the internal bind address |
| `API__CORS_ORIGINS` | `["http://localhost:8000", "http://127.0.0.1:8000"]` | JSON list of browser origins allowed to access the API; an empty list disables cross-origin requests |
| `API__COMMUNICATION_TOKEN` | Empty (administrator-token fallback) | Bearer token for production communication; when explicitly set it protects Desktop traffic, ordinary REST messages, WebSocket/SSE connections, the runtime log stream, and the full `/status` snapshot. Saving through the management console applies immediately; `.env` changes require a restart. Configure it separately to isolate permissions |
| `API__COMMUNICATION_TOKENS` | `{}` | Extra OpenAI-channel communication tokens: JSON object of short name → secret. Short names match `[a-z][a-z0-9_-]{0,31}`; `api` and `control` are rejected. Issued through `openai:control`; the administration console can list, copy, revoke, or add. Saving refreshes auth immediately. Desktop copy and the Relay tunnel identity still use the primary token; extras authenticate direct and inner-Relay `/v1/*` the same way |
| `API__COMPAT_TIMEOUT_SECONDS` | `180` | Seconds the OpenAI-compatible `chat/completions` waiter waits for `communicate` or client-tool results (1–3600) |
| `API__COMPAT_TOOL_RESULT_FOLD_CHARS` | `2000` | Inline character cap for a single client tool result (1–1000000); longer results are folded to `data/openai/detail/` and the inbound message keeps only a preview plus a `read_file` path |
| `CHANNEL_ACCESS` | `{}` | JSON object of per-channel inbound/outbound participant access lists; each entry may contain `inbound_allow`, `inbound_deny`, `outbound_allow`, and `outbound_deny` |
| `ADMIN__TOKEN` | Generated on first startup | Bearer token for the `/admin` console and `/api/admin/*`; the generated value is saved in the administration configuration file |
| `ADMIN__CONFIG_FILE` | `data/admin_config.json` | Typed JSON override layer saved by the administration page, with higher priority than `.env`; non-hot-reload settings take effect after a restart |
| `DESKTOP_UPDATES__DIR` | `data/desktop_updates` | Storage directory for Desktop update releases and assets |
| `DESKTOP_UPDATES__ADMIN_TOKEN` | Empty | Bearer token for the Desktop update administration API |
| `DESKTOP_UPDATES__SYNC_SOURCES` | `[]` | JSON array of upstream source instances. Each item has a stable `id`, display `name`, and `type`; multiple GitHub repositories and multiple Coworker instances are supported |
| `DESKTOP_UPDATES__SYNC_ACTIVE_SOURCE` | Empty | UUID of the active source; empty disables synchronization. Only one active source runs at a time |
| `DESKTOP_UPDATES__FEED_TOKEN` | Empty | Independent token that lets other Coworker instances sync from this instance's published release feed; empty means the feed endpoint is closed, and it is not the administrator token |
| `DESKTOP_UPDATES__SYNC_INTERVAL_SECONDS` | `21600` | Upstream check interval, from 300 to 604800 seconds |
| `DESKTOP_UPDATES__SYNC_ON_START` | `true` | Run one upstream check when the service starts |
| `DESKTOP_UPDATES__SYNC_MAX_ASSET_BYTES` | `2147483648` | Maximum bytes allowed for one downloaded asset |
| `DESKTOP_UPDATES__SYNC_MAX_RUN_BYTES` | `4294967296` | Maximum total bytes allowed for one synchronization run |
| `WECOM__BOTS` | `{}` | JSON object of multiple WeCom Bots keyed by stable `instance_id`; each item accepts `enabled`, `bot_id`, `secret`, `ws_url` (empty uses the SDK default), and `upload_timeout_seconds` (default 60, range 1–3600). The legacy flat form (`WECOM__ENABLED` / `BOT_ID` / `SECRET` / `WS_URL`) is still accepted and folds into a `default` instance |
| `TELEGRAM__BOTS` | `{}` | JSON object of multiple Telegram Bots keyed by stable `instance_id`; each item accepts `enabled`, `display_name`, `bot_token`, `api_base_url`, `local_mode`, `max_download_mb`, `max_upload_mb`, `upload_timeout_seconds` (default 60, range 1–3600), and `poll_timeout_seconds` |
| `WEIXIN__ENABLED` | `true` | Enable the personal-Weixin ClawBot channel; no network polling occurs without a connection |
| `WEIXIN__MAX_DOWNLOAD_MB` | `200` | Per-attachment download limit in MB for Weixin Claw inbound images, files, and video; oversized items are skipped and noted with their size and the limit. Range 1–10000 |
| `WEIXIN__MAX_UPLOAD_MB` | `200` | Per-attachment upload limit in MB for Weixin Claw outbound images, video, and files; oversized items are rejected. Range 1–10000 |
| `WEIXIN__UPLOAD_TIMEOUT_SECONDS` | `300` | Per-attempt CDN upload wait in seconds for one Weixin Claw attachment; transport failures retry up to 3 times. Range 1–3600 |
| `TUNNEL__MODE` | `off` | Optional public access: `off`, `quick` (ephemeral trycloudflare hostname), or `named` (fixed Cloudflare Tunnel hostname) |
| `TUNNEL__PROTOCOL` | `http2` | `http2`, `quic`, or `auto`; keep `http2` on restricted networks |

Enabling the tunnel requires an explicit `API__COMMUNICATION_TOKEN`; named mode also requires
`TUNNEL__TOKEN` and `TUNNEL__PUBLIC_URL`. See
[Public access (Cloudflare Tunnel)](tunnel.en.md) for the full behavior, capability limits, and
security prerequisites.

When a reverse proxy serves `/admin`, `/api/*`, and static assets together, `API__PUBLIC_URL`
corresponds to the origin the browser actually opens, such as
`https://coworker.example.com`. It does not change the internal `API__HOST` or `API__PORT` bind;
it keeps first-run and post-restart administrator navigation on the stable public address.
`/admin`, other paths, query parameters, and credentials fall outside the scheme, host, and
optional port. If the frontend and API use different origins, the exact frontend origin also
belongs in `API__CORS_ORIGINS`. When the internal port changes, the reverse-proxy upstream points
at the new port before Coworker becomes ready on it.

`CHANNEL_ACCESS` keys are channel names, and all four rule lists contain case-sensitive, full-ID
participant globs. Deny takes precedence; a non-empty allow list admits only matches; an omitted
channel or four empty lists allows everything. The administration console hot-applies this setting.
See [Channel access lists](../channels/api-and-channels.en.md#channel-access-lists) for built-in keys,
enforcement timing, and examples.

When the main loop is resting, the Overview page in the administration console shows **Continue**.
The action itself sends only an internal wake signal and creates no new inbox message. The model
continues from its existing context, while any startup notice or other event already queued
silently is still processed in normal order. The corresponding administrator API is
`POST /api/admin/resume`; its `resumed` field reports whether the request actually woke a resting
main loop.

The Overview page in the administration console also offers **Pause**. Pausing hot-applies and
persists the `agent.paused` flag and immediately aborts the main-model call in progress (summary
calls that follow the main model are aborted as well). The main loop then parks: it issues no new
model calls, processes no new messages, and stops self-waking on idle timeouts, while incoming
messages stay queued in the inbox and are handled together after resuming, from the same context.
The interrupted turn does not retry and does not consume a message twice. Bubble thinking and the
subconscious background park as well: each bubble stops before its next model call or tool call, a
call already in progress is left to finish, and it continues from where it stopped once you resume.
The paused state survives restarts until you click
**Resume** in the administration console or call `POST /api/admin/resume`, which clears the flag.

Saving WeCom settings in the admin console immediately enables, disables, or rebuilds the WebSocket connection without restarting Coworker. A reconnect clears reply frames that belong only to the old connection while preserving discovered contacts and recent activity. After a dropped connection, a network outage, or a rejected subscription, the runtime keeps reconnecting on its own with exponential backoff (doubling from 1 second up to 30 seconds) for as long as the process runs, with no attempt limit and no restart needed. If WeCom reports that a newer connection has taken over, the runtime instead waits for the next configuration change rather than competing with that connection.

Telegram supports multiple Bots at once, and the administration console hot-adds, removes,
enables, disables, or rebuilds individual instances. Each instance defaults to
`https://api.telegram.org`, while `api_base_url` may select a proxy or self-hosted Bot API Server;
enable `local_mode` only when the self-hosted server runs with `--local` and shares file paths with
Coworker. Participant IDs use
`tg:<instance_id>:<chat_id>`, and tokens remain masked in the administration API. See
[Telegram](../channels/telegram.en.md) for complete configuration, Privacy Mode, attachment limits,
and troubleshooting.

The Weixin Claw module registers its transport, management interface, and hot-settings provider
together. A confirmed scan stores the connection in
`MEMORY__DB_PATH/weixin_connections.json` and immediately starts one
`weixin:<bot_instance_id>` participant; connections are not `admin_config.json` settings. One Bot
instance can bind only one Weixin account. Whoever views the QR code is not automatically bound to that connection, and the agent still organizes contact relationships. An unfinished pairing session is restored after leaving and returning to the administration page. See [Weixin Claw](../channels/weixin-claw.en.md).

### Container Git workspace

| Variable | Default | Description |
|---|---|---|
| `COWORKER_BUILD_TARGET` | `offline` | Dockerfile target selected when building the image with Compose: `offline` (default), `runtime`, `with-embedder`, or `lite-offline` |
| `COWORKER_WITH_MEM0` | `true` | Whether to install the mem0 optional dependency when building the image with Compose; `false` is the matching value for the `lite-offline` target |
| `COWORKER_BUNDLE_REPOSITORY_URL` | Official Coworker repository | Compatible repository converted to a Git bundle while building the image |
| `COWORKER_BUNDLE_REPOSITORY_REF` | Repository `HEAD` | Branch, tag, or commit recorded as the bundled checkout |
| `COWORKER_WORKSPACE_PATH` | `/app` | In-container Git workspace shared by the running source and the Agent |
| `COWORKER_WORKSPACE_SOURCE` | `.` | Compose mount source for `/app`; defaults to the current checkout, or set it to `coworker-workspace` to reuse the image-managed named volume |
| `COWORKER_STATE_PATH` | `/var/lib/coworker` | Persistent runtime data; `/app/data` in the workspace points here |
| `COWORKER_REPOSITORY_URL` | Empty | Repository cloned on first startup by a non-strict-offline image |
| `COWORKER_REPOSITORY_REF` | Bundled commit or remote default branch | Branch, tag, or commit checked out during initialization |
| `COWORKER_REPOSITORY_BUNDLE` | Bundle embedded in the image | Path to an explicitly mounted custom bundle |

By default, Compose mounts the current local Git checkout directly at `/app`, repository
initialization never overwrites it, and the entrypoint links `/app/data` to the separate
`coworker-state` volume. If the checkout already has a non-empty `data/`, the entrypoint refuses to
overwrite it; the import into the state volume is covered by
[Upgrading and Migration](upgrading.en.md#migrate-an-existing-checkout-data-directory). With `COWORKER_WORKSPACE_SOURCE=coworker-workspace`, Docker copies the
image's `/app` tree into the named volume when it is first created and the entrypoint attaches Git
metadata from the bundle.
After an image update, the entrypoint automatically fast-forwards only a clean, non-divergent
managed workspace that remains on the image's default branch; local changes, commits, other
branches, and divergent history remain untouched. Other repository settings apply only before the
workspace is initialized. The `offline` image prevents the startup initializer from accessing the
network through `COWORKER_REPOSITORY_URL`, but it is not a network sandbox and does not block
user-authorized Agent requests that use Git, search, a browser, or integrations. Private-repository
bundles are generated in a controlled build environment; credentials appear in neither URLs nor
image build arguments.

## Supported models

The built-in provider types are `anthropic`, `openai`, `deepseek`, `qwen`, `zhipu`, `minimax`,
and `opencode-go`. `openai_compatible` is a generic OpenAI-compatible type with no built-in
catalog; declare its models through `model_capabilities`. The recommended catalog contains models
that the corresponding provider statically marks as tool-capable. The exact list changes with the
source; use the first-run wizard and the provider implementations under
[`packages/core/src/`](../../packages/core/src/) as the source of truth.
First-run setup can accept a model outside the catalog after the administrator declares whether it
supports tools, images, and video on this connection. No potentially billable online probe is
performed, and a main model must be declared tool-capable. These declarations remain editable
under Runtime settings → Models & Providers.

Only providers with a corresponding API key are registered. `LLM__DEFAULT_PROVIDER` must refer to
a registered provider instance name.

### Multiple provider instances (`providers.json`)

The flat fields above, such as `LLM__ZHIPU_API_KEY`, allow only one instance of each provider type. To configure **multiple instances of the same type**—for example, separate Zhipu keys for different users—list them by `name` in the JSON file referenced by `LLM__PROVIDERS_FILE`. This separates the provider “type” (API dialect and model catalog) from its registration name (the registry key referenced by `default_provider` and `switch_model`):

```json
[
  { "name": "zhipu-userA", "type": "zhipu", "api_key": "...", "default_model": "glm-5.1", "model_capabilities": [{ "model": "custom-omni-model", "tools": true, "vision": true, "video": false }] },
  { "name": "zhipu-userB", "type": "zhipu", "api_key": "...", "base_url": "...", "default_model": "glm-4.7" }
]
```

Fields: `name` (required, unique registration name), `type` (required; a built-in provider type or
the generic `openai_compatible`), `api_key`, optional `base_url`, optional `default_model` (used when
`switch_model` selects the instance without specifying a model), and optional `model_capabilities`.
Each capability entry contains an exact `model` ID plus `tools`, `vision`, and `video` booleans.
Explicit declarations override the Provider type's built-in detection; unlisted models keep using
the built-in catalog. Video capability also requires vision capability. `openai_compatible` has no
built-in catalog, so configure `default_model` and declare at least its `tools` capability.

- Flat fields still work and are merged automatically as the default instance where `name == type`; an entry with the same `name` in the file overrides it.
- A missing file is ignored, so existing configurations continue to work unchanged.
- See `providers.json.example` in the repository root for a complete example.
