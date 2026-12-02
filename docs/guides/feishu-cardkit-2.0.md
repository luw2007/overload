# Feishu CardKit 2.0 Specification

This document defines Overload's engineering specification for Feishu CardKit v1 (`cardkit/v1/cards`) and Card JSON 2.0 (`schema: "2.0"`), aligned with Feishu Open Platform limits and `@larksuiteoapi/node-sdk@1.73.3`.

## 1. Card JSON 2.0 Schema Rules

- **Root & Body**: Every card MUST declare `"schema": "2.0"` and place all content components under `body.elements`. Legacy 1.0 containers (`tag: "action"`) and deprecated config fields (`wide_screen_mode`) are forbidden.
- **Global `config`**:
  - `update_multi: true` is mandatory (Card JSON 2.0 supports shared cards only).
  - `width_mode: "fill"` (or `"compact"`) replaces `wide_screen_mode`.
  - `summary.content` is required for chat list previews (`<= 50` chars via `summarizeText`).
  - Streaming turn cards set `streaming_mode: true` with `streaming_config.print_frequency_ms.default = 70`, `print_step.default = 1`, `print_strategy = "fast"`, and MUST close with `streaming_mode: false` on terminal state.
- **Elements & IDs**:
  - `element_id` must be 1–20 chars, start with an ASCII letter, contain only `[a-zA-Z0-9_]`, and be unique within the card (`progress_status`, `reply_content`, `decision_body`).
  - `markdown.content` must never be `""` (use `" "` for an empty streaming placeholder).
  - Markdown `<font color="...">` uses British `"grey"` and wraps bold markers (`<font color='blue'>**text**</font>`).
  - `header.text_tag_list` allows at most 3 tags using Feishu's 13 supported tag colors.
  - Buttons live directly in `body.elements` or `column_set.columns[].elements`, using `behaviors: [{ type: "callback", value }]`, optional `confirm: { title, text }`, and `disabled: true` (plus stripping `behaviors`/`value`/`confirm`) after selection.

## 2. Size, Rate Limits, and Lifecycle

- **30 KB UTF-8 Payload Cap**: Serialized card JSON must stay under **30 KB UTF-8** (not UTF-16 character count). Overload enforces `CARDKIT_MAX_CONTENT_BYTES = 24_000` for streaming/reply content and `BRIEF_MAX_CARD_BYTES = 29_000` for proactive brief cards; excess turn output is split by UTF-8 byte boundaries and enqueued to `channel_deliveries` (`overflow:<turnId>:<idx>`).
- **Rate Limits**: CardKit entity mutations are capped around **10 QPS/card**; `im.v1.message.patch` is capped at **5 QPS/message**. Progress streaming uses a 500ms throttle with trailing `scheduleFlush`.
- **Lifecycle**: Each `card_id` may be sent once via `im.v1.message.create/reply` (`{"type":"card","data":{"card_id":"..."}}`), expires permanently **14 days** after creation, and auto-closes streaming after ~10 minutes (`200850`).
- **Client Version**: Full Card JSON 2.0 (`collapsible_panel`, `text_tag_list`, `width_mode`, streaming typewriter) requires Feishu client `>= 7.20`.

## 3. Sequence, Idempotency, and 3s Callback SLA

- **Monotonic `sequence`**: Every CardKit write (`card.update`, `card.settings`, `cardElement.content`) allocates a strictly increasing positive integer **before** sending (`allocateProgressCardSequence`, `allocateDecisionCardSequence`, `ProactiveCardStore.advanceCardSequence`) and retries `300317` up to 2 times.
- **Idempotent `uuid`**: All CardKit mutations use `boundCardUuid(...)` (`<= 50` chars).
- **3s `card.action.trigger` SLA**:
  - `dispatch` callbacks validate, create the local task, and return Toast within `<50ms`, running `sendPlainCardOrFallback` + `accept()` in background and serializing only the final card render/update via `enqueueProactiveCardUpdate`.
  - Decision callbacks return Toast synchronously and trigger immediate `projectGateTargets()` + `projectCards()` + `flush()` via `queueMicrotask`.
  - Both `im.message.receive_v1` and `card.action.trigger` are deduplicated by `event_id`.

## 4. Error-Code Matrix

| Code | Classification | Handling |
| :--- | :--- | :--- |
| `200810` | `card_busy` (`retryable`) | Card locked by ongoing user interaction; backoff retry (`500ms`) |
| `200850` | Streaming timeout | Call `reopenCardStreaming` (`streaming_mode: true`) and retry once, else full update |
| `300309` | Streaming closed | Fallback to full `updateCardEntity` with `streaming: false` |
| `300317` | `sequence_mismatch` (`retryable`) | Allocate next sequence and retry inline (max 2), else retryable receipt |
| `200860`, `230025`, `300302`, `300315`, `300316` | `format_error` | Permanent schema/size error; plain replies fall back to `text` |
| `300301`, `300304`, `300305` | `message_not_found` / expired | Return Web Pulse Toast on proactive actions; degrade progress |
| `99991672`, HTTP `403` | `permission_denied` | Startup/`doctor` warn; plain & decision creates downgrade to `im.v1` `interactive` |
