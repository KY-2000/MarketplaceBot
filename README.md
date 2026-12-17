# fb-bot

## Keytake Marketplace on macOS

The Keytake workflow uses the existing seller inbox reader with the official Python Patchright package. It selects fixed English and Malay templates from `keytake/reply-rules.json`.

Use Python 3.11 or later, Node.js 24, and Google Chrome. From the checkout, install the Python packages with the editable install shown below, then open a dedicated Chrome profile for the first preview.

```bash
PYTHONPATH=src .venv/bin/python -m keytake --user-data-dir "$PWD/data/chrome" --headful --once
```

Log in yourself in Chrome when prompted. Opening a conversation in preview can mark it read in Facebook. Preview logs the selected action. In `keytake/reply-rules.json`, add each ordinary sale listing under its numeric Marketplace ID. An entry such as `{"available":true,"inheritDefaultReplies":true}` enables the shared sale templates for that listing. Add `templates` with stage and language keys to override specific replies, and optionally set `locations` for listings with a different pickup area. A title beginning with `(SEWA / Rental)` uses the separate rental templates.

Set `MARKETPLACE_MODEL_PROVIDER=codex` and `CODEX_BIN` if needed to classify ambiguous phrasing through your signed-in CLI. For NVIDIA NIM, set `MARKETPLACE_MODEL_PROVIDER=nim`, `NIM_MODEL`, and `NVIDIA_API_KEY`. The optional `NIM_BASE_URL` selects a different NIM endpoint. With the provider off, the bot can match the configured phrases locally.

After preview, `--live` enables actual Messenger replies and OpenWA alerts. Set `OPENWA_SESSION_ID`, `OPENWA_API_KEY`, and `OPENWA_OPERATOR_PHONE` in the local `.env` at the root of the checkout. The file is ignored by Git. Process environment values override the file. The OpenWA sender must be allowed to message that number. Set `MARKETPLACE_NODE` to the Node executable if it is missing from the service's PATH. Use `--only-chat-id` to limit the first live test to one conversation. Manual alerts and three-hour MYT reports prefer a message link exposed by Messenger and use the conversation link and time otherwise.

 &nbsp;&nbsp;&nbsp;&nbsp;This repo is all the code for a system which automates replying to flaky, annoying prospective buyers on Facebook Marketplace. I got sick of having to reply to 50 "Is this still available?" messages every day, so I decided to automate 80% of the process.

 &nbsp;&nbsp;&nbsp;&nbsp;This system uses an LLM with a few subagents to reply to customer questions and negotiate on price before sending me a telegram message once the buyer has proven to be reasonably serious; from then on the bot marks that conversation as done and does not reply anymore, and I can talk meeting details with the buyer.

 &nbsp;&nbsp;&nbsp;&nbsp;This project was proudly vibe coded in about 5 (leisurely) hours. I had a cursor membership left over fomr university so decided to depart from my usual more hands-on programming methodology and gave it a try.
 
 &nbsp;&nbsp;&nbsp;&nbsp;There are quite a few safety considerations I did bake in, such as refusal to answer unrelated questions, prompt injection flagging, and a few others. It also just straight up plays dumb if someone accuses the bot of being an llm.

## Layout at `src/`

The repo is a monorepo of four pip-installable packages, wired together by a thin root layer:

```
src/
  main.py              # CLI entry: config, logging, poll loop bootstrap
  orchestrator.py      # Business flow: poll → gate → classify → act
  adapters.py          # Translate fb_marketplace models → fb_agent models

  fb_marketplace/      # Browser I/O (Playwright)
  fb_store/            # Chat policy + SQLite persistence
  fb_agent/            # LLM classification + reply generation
  fb_telegram/         # Seller notifications + seller-input intake
```

**Root layer responsibilities**

| File | Role |
|------|------|
| `main.py` | Parses flags, loads `.env`, constructs `MarketplaceSession`, `Database`/`ChatPolicy`/`ListingCache`, agent clients, and `BotOrchestrator`. No business rules. |
| `orchestrator.py` | Owns the poll loop and every branch after a buyer message is detected. Calls into the four packages but contains no scraping or prompt logic itself. |
| `adapters.py` | Boundary between extraction types (`ChatDetail`, `ListingDetail`) and agent types (`ReplyContext`). Keeps `fb_agent` free of Playwright imports. |

Packages do not import each other in a circle. Only the root layer composes them.

## Packages and ownership

### `fb_marketplace` — Facebook I/O

Owns everything that touches the browser.

- Persistent Chromium profile (`--user-data-dir`)
- `list_chats`, `get_chat`, `get_listing`, `send_message`
- DOM scraping, URL normalization, relative timestamp parsing
- Standalone CLI: `fb-marketplace inbox|chat|listing`

Does **not** know about LLMs, Telegram, or chat policy.

### `fb_store` — Policy and memory

Owns durable state in a single SQLite DB (`./data/fb-bot.sqlite` via `FB_STORE_PATH`).

- **Blacklist** — chats the bot must never touch again (hand-off, human override)
- **Outbound log** — latest message the bot sent per chat
- **Listing cache** — scraped listing payloads (6h TTL, lazy expiry)
- **Telegram pending** — disk-backed seller-input state (`waiting_telegram`, pending context/classification JSON)
- **`should_allow_agentic_response()`** — gate before any LLM call:
  - waiting on seller Telegram reply → deny
  - blacklisted → deny
  - latest message not from buyer → deny
  - seller message not matching bot outbound → deny (human took over)
  - otherwise → allow

Does **not** scrape Facebook or call an LLM.

### `fb_agent` — Decision and language

Owns all LLM work. Pure logic + API calls; no browser or DB.

| Component | Purpose |
|-----------|---------|
| `classifier` | Decide: `auto_reply`, `need_seller_input`, or `hand_off` (regex heuristics + LLM) |
| `responder` | Generate buyer-facing auto-reply |
| `seller_input_responder` | Rephrase seller's Telegram answer into a buyer message |
| `handoff_summarizer` | Short Telegram notification for the seller |
| `agent.yaml` | Seller name, pickup area, negotiation bounds |
| `prompts.yaml` | System prompts for each subagent (editable without code changes) |

Does **not** send Facebook messages or Telegram messages directly.

### `fb_telegram` — Seller channel

Owns the Telegram Bot API transport.

- Outbound: `[HAND_OFF]` / `[MORE INFO NEEDED]` alerts with Marketplace chat link
- Inbound: seller replies to a pending notification → orchestrator sends answer to buyer

Does **not** scrape Facebook or run the classifier.

## Message handling flow

Each poll cycle runs **Telegram intake first**, then **Facebook inbox**.

```mermaid
flowchart TD
    start(["Poll cycle"]) --> tg_pending{"Pending seller-input on Telegram?"}

    tg_pending -->|yes| tg_poll["Poll Telegram updates"]
    tg_poll --> tg_match{"Reply matches pending notification?"}
    tg_match -->|yes| seller_gen["fb_agent seller_input_responder"]
    seller_gen --> fb_send1["fb_marketplace send_message"]
    fb_send1 --> log1["fb_store record_outbound"]
    tg_match -->|no| fb_inbox
    tg_pending -->|no| fb_inbox

    fb_inbox["fb_marketplace list_chats"] --> unread{"Unread and latest from buyer?"}
    unread -->|no| sleep(["Sleep until next poll"])
    unread -->|yes| each_chat["For each candidate chat"]

    each_chat --> fetch["get_chat and get_listing"]

    fetch --> gate{"fb_store should_allow_agentic_response"}
    gate -->|denied| skip2["Skip blacklisted or human override"]
    gate -->|allowed| delay{"Buyer message past reply delay?"}
    delay -->|no| skip3["Skip wait for delay window"]
    delay -->|yes| adapt["adapters build_reply_context"]

    adapt --> classify["fb_agent classify_message"]
    classify --> regex{"Regex hand-off match?"}
    regex -->|yes| handoff_path["fb_agent handoff_summarizer"]
    regex -->|no| llm["LLM classifier"]
    llm --> action{"Classifier action"}

    action -->|auto_reply| reply["fb_agent responder"]
    reply --> fb_send2["fb_marketplace send_message"]
    fb_send2 --> log2["fb_store record_outbound"]

    action -->|need_seller_input| summ1["fb_agent handoff_summarizer"]
    summ1 --> tg_more["fb_telegram MORE INFO NEEDED"]
    tg_more --> pending_map["fb_store mark_waiting_telegram"]

    action -->|hand_off| handoff_path
    handoff_path --> tg_handoff["fb_telegram HAND_OFF"]
    tg_handoff --> blacklist["fb_store blacklist_chat"]

    skip2 --> sleep
    skip3 --> sleep
    log1 --> sleep
    log2 --> sleep
    pending_map --> sleep
    blacklist --> sleep
```

### Branch summary

| Classifier result | What happens |
|-------------------|--------------|
| **auto_reply** | LLM writes a buyer message → sent via Playwright → outbound logged. Chat stays active for future turns. |
| **need_seller_input** | Summarized to Telegram with chat link. Seller replies on Telegram → `seller_input_responder` drafts answer → sent to buyer. Chat stays active; pending state persisted in SQLite until consumed. |
| **hand_off** | Summarized to Telegram with chat link. Chat is **blacklisted** — bot never auto-replies again (pickup scheduling, phone requests, etc.). |

### Human override (implicit branch)

If the seller types directly in the Facebook UI, the next poll sees a seller message that does not match `fb_store` outbound log. `should_allow_agentic_response` denies the chat permanently — same effect as hand-off, without a Telegram notification.

## Configuration surface

| What | Where |
|------|-------|
| Facebook session | Persistent browser profile (`scripts/create_browser_profile.py`) — not `.env` |
| LLM provider / model | `.env` (`LLM_PROVIDER`, `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`) |
| Telegram | `.env` (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`) — see [src/fb_telegram/TELEGRAM_SETUP.md](src/fb_telegram/TELEGRAM_SETUP.md) |
| Seller persona + negotiation | [src/fb_agent/agent.yaml](src/fb_agent/agent.yaml) |
| Prompts | [src/fb_agent/prompts.yaml](src/fb_agent/prompts.yaml) |
| Chat policy + listing cache DB | `./data/fb-bot.sqlite` (`FB_STORE_PATH`, gitignored) |

## Development

Use a local virtual environment (`.venv` is gitignored):

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -e ./src/fb_marketplace -e ./src/fb_store -e ./src/fb_agent -e ./src/fb_telegram -e ./src/fb_marketplace_mock -e .
```

Or run `./scripts/setup_venv.sh` to create `.venv` and install editable packages in one step.

## Quick start

```bash
pip install -e ./src/fb_marketplace -e ./src/fb_store -e ./src/fb_agent -e ./src/fb_telegram -e .
patchright install chromium
python scripts/create_browser_profile.py --profile-dir ./.browser-profile
PYTHONPATH=src python -m main --user-data-dir ./.browser-profile --telegram --headful
```

Extraction SDK and CLI details: [src/fb_marketplace/SDK.md](src/fb_marketplace/SDK.md)

Deeper module notes: [plan-modules.md](plan-modules.md)

Docker deployment: [docker/README.md](docker/README.md)
