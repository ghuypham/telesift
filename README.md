# Telesift

**Tele**gram + **sift** — track every Telegram message you have access to (groups, channels, DMs), sift them with a free-form prompt (e.g. *"XAUUSD scalping signals only"*), and see the matches in one live web UI. Audio + browser notifications so you never miss a signal.

Stack: **Bun + TypeScript**, **GramJS** (Telegram user-mode MTProto), pluggable LLM provider (Anthropic / OpenAI / OpenRouter / Groq / Gemini / DeepSeek / Together / Ollama / custom) for prompt-based classification, **SQLite**, vanilla web UI.

---

## How it works

```
┌──────────────────────┐    ┌──────────────────┐    ┌────────────────┐    ┌──────────────────────┐
│ Telegram (user-mode) │ -> │ Mode pre-filter  │ -> │ Claude classify│ -> │ SQLite + WS push UI  │
│ all chats you're in  │    │ groups/channels  │    │ vs each rule   │    │ + browser notif      │
└──────────────────────┘    │ /dms/specific    │    │ (prompt cached)│    └──────────────────────┘
                            └──────────────────┘    └────────────────┘
```

A **rule** has a name, a free-form prompt, and a chat-mode scope (`all` / `groups` / `channels` / `dms` / `specific`). Every new message that passes the chat-mode pre-filter is sent to Claude with all enabled rules in a single cached system prompt — Claude returns which rules (if any) the message matches. Matches are saved to SQLite and pushed live to any open browser tab.

---

## Setup

**TL;DR — everything is set up in the browser:**

```powershell
bun install
bun run start
# open http://localhost:5173 and click the two chips in the header
```

The two header chips drive setup:

| Chip | Click to… |
|---|---|
| `tg: setup` (red) | Enter your Telegram **API ID** + **API hash** (get them at <https://my.telegram.org/apps>), then run the login wizard: phone → code → optional 2FA → done. Stays connected across restarts. |
| `llm: not configured` (red) | Pick a provider, paste an API key, optionally pick a model. **Test** verifies the key; **Save** persists and switches the provider live. |

Once both chips turn green, create a rule (e.g. *"XAUUSD or GOLD scalping signals with entry/SL/TP — skip news and chat"*) and matches appear in real time.

> **Note:** this app uses *user-mode* Telegram (your own account), not a bot — only user-mode can read messages from groups/channels you've joined without being added as a bot. Your session is stored locally in `data/tracker.db`. Treat it like a password (don't share, don't commit).

### Optional: pre-fill via `.env`

For headless / scripted setups, you can pre-fill anything from the UI by setting matching env vars (see `.env.example`). The DB takes priority once anything is saved through the UI.

### Optional: CLI Telegram login

`bun run login` still works as an alternative way to get a `TG_SESSION` value if you can't reach a browser.

### LLM provider presets

| `LLM_PROVIDER=` | Get API key | Default model | Notes |
|---|---|---|---|
| `anthropic` | <https://console.anthropic.com/> | `claude-haiku-4-5-20251001` | Best quality for nuanced classification. Native prompt caching. |
| `openai` | <https://platform.openai.com/api-keys> | `gpt-4o-mini` | Cheap + fast. Automatic prompt caching above 1024 tokens. |
| `openrouter` | <https://openrouter.ai/keys> | `anthropic/claude-haiku-4.5` | One key → 100+ models. Good for experimenting. |
| `groq` | <https://console.groq.com/keys> | `llama-3.3-70b-versatile` | Fastest inference. Free tier. |
| `gemini` | <https://aistudio.google.com/apikey> | `gemini-2.0-flash` | Cheapest paid option. Generous free tier. |
| `deepseek` | <https://platform.deepseek.com/api_keys> | `deepseek-chat` | Cheap, strong reasoning. |
| `together` | <https://api.together.xyz/settings/api-keys> | `meta-llama/Llama-3.3-70B-Instruct-Turbo` | Open-weights hosting. |
| `ollama` | (no key, local) | `llama3.1:8b` | Local. Free + private. Set `LLM_API_KEY=ollama` (any string). Slower; quality varies by model. |
| `custom` | (whatever) | (required) | Any OpenAI-compatible endpoint. Must also set `LLM_MODEL` and `LLM_BASE_URL`. |

Override the model anytime from the modal (e.g. `claude-sonnet-4-6` on Anthropic, `gpt-5-mini` on OpenAI). Empty API key when switching providers = keep the existing one. The chip turns red when no provider is configured.

### First rule

Once both header chips are green, add a rule in the left sidebar — for example:

| Field | Value |
|---|---|
| Name | XAUUSD scalping |
| Prompt | `XAUUSD or GOLD scalping signals with entry, stop loss, and take profit. Skip news, analysis, charts, chit-chat, sales pitches.` |
| Mode | All chats (or pick "Specific chats" once your chat list has populated) |

Or pick a preset from the **Start from preset** dropdown above the name field — `XAUUSD scalping (M1-M5)`, `Crypto futures BTC/ETH/SOL`, `High-impact market news`, and more. Presets pre-fill the prompt with an extraction shape so matches render as structured signal cards instead of raw text.

Click **Enable notifications** so matches alert you even when the tab is in the background.

---

## Modes

- **All** — every chat you can see
- **Groups** — basic groups and supergroups only
- **Channels** — broadcast channels only (typical for signal providers)
- **Direct messages** — 1:1 chats only
- **Specific** — pick exact chat IDs (e.g. the 3 signal channels you actually trust). The chat picker populates from the chats that have sent messages while the app has been running. Run for a bit, then come back to refine.

---

## Cost notes

The filter calls the configured LLM once per *incoming message* that survives the chat-mode pre-filter. On managed providers, the rules portion of the prompt (the bulk of tokens) is cached automatically (Anthropic via `cache_control`; OpenAI / Gemini / Groq via implicit caching above their thresholds) — so per-message cost is dominated by the message text itself, not the rules.

Rough cost-per-1000-messages:
- Anthropic Haiku / OpenAI 4o-mini / Gemini Flash: **< $0.05**
- Groq Llama 3.3 70B: **free tier**, then ~$0.10
- Ollama: **$0** (local)

Tighten the rule **Mode** (or use **Specific chats**) to drop the volume before it hits the LLM.

A keyword pre-filter can be added in `src/filter.ts` if you want to skip messages with no chance of matching (e.g. drop anything under 10 chars) before paying any LLM call.

---

## Files

```
src/
  config.ts          env + types
  db.ts              SQLite schema + queries
  telegram.ts        GramJS listener + chat classification + mode-matcher
  login.ts           one-time interactive login -> StringSession
  filter.ts          rule pre-filter + LLM call + result cache
  llm/
    types.ts         LlmProvider interface
    anthropic.ts     Anthropic SDK impl (uses cache_control)
    openai-compat.ts OpenAI SDK impl for openai/openrouter/groq/gemini/deepseek/ollama/custom
    index.ts         buildProvider() factory + provider presets
  server.ts          Bun HTTP + WebSocket (REST API + static + /ws push)
  index.ts           entry — wires telegram -> filter -> db -> broadcast
public/
  index.html         single-page UI
  app.js             WS client + CRUD
  style.css          dark theme
```

To add a new provider type (e.g. one with a non-OpenAI-compatible API), implement the `LlmProvider` interface in `src/llm/<name>.ts` and wire it into `buildProvider()` in `src/llm/index.ts`.

---

## OCR / image signals

Many signal channels post screenshots (charts with entry/SL/TP overlaid, broker app captures, signal cards). When a Telegram message includes an image, the app downloads it to `data/media/`, sends both the caption *and* the image to the configured LLM in **one call**, and the LLM reads any text in the image as part of its match decision. The image is also rendered inline in the UI feed.

No separate OCR engine — vision-capable LLMs (Claude 3+, gpt-4o family, Gemini, Llama-3.2-Vision on Groq, LLaVA on Ollama) handle stylized signal screenshots far better than Tesseract on stock charts and colored cards.

Requirement: pick a vision-capable model. Defaults for `anthropic` / `openai` / `openrouter` / `groq` / `gemini` / `ollama` (llava) all support vision; `deepseek-chat` and pure-text models on `together` do not. Images over 5 MB are skipped automatically.

## Roadmap (easy to add)

- Telegram self-notify ("forward matches to my Saved Messages")
- Per-rule sound choice
- Discord/Slack webhook output
- Multi-user / auth
