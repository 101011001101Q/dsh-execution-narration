# Machine translation of execution narration

Translates the agent's **English progress narration** (working notes, plans, interim summaries) into Simplified Chinese in place — at the original position, with no extra chat messages and no change to the agent's behaviour.

> Current version **1.0.5**, adapted for **DSH 0.4.0-rc.1**.

> ⚠️ **Privacy**: text to be translated is sent to the selected translation service (Bing / Google are free anonymous endpoints; the model channel `llm` uses the shared auxiliary model, DeepSeek Flash by default, billed through the account quota or API key, requires an active session, and writes translation records to that session's local log) and **may contain project code, file contents, or other private information**. Enabling acknowledges this; with automatic translation off nothing is sent automatically, but a manual translation still sends that text.

## What it translates

| Translated | Left as-is |
|---|---|
| English working notes, plans and interim summaries produced while the agent works | Final answer, Reasoning content (handled by the official thinking-translation plugin) |
| Natural-language notes around file reads / code analysis / architecture research | User messages, tool-call records, run status, system prompts |
| Complete English paragraphs | File paths, commands, code blocks, technical identifiers |
| | Text already in Chinese |

**Scope is not decided by English phrasing**: in DSH, narration and the final answer are the same `text` block with no distinct event type. The plugin uses the render-time structural signal `turnProcess.spec.answerStep` to exclude the final answer; when no explicit `answerStep` or no structural signal is available it **never silently widens scope**, does not auto-translate, and offers only a per-step manual "Translate this step" entry.

## Interaction

- Automatic Simplified Chinese by default; the translation replaces the original text, preserving font, Markdown, code blocks and layout.
- "View original / View translation" toggle at any time; toggling never re-requests the translation.
- The original stays visible while loading; on failure/timeout the English original is shown with a "Retry" entry.
- With automatic translation disabled, a single step can still be translated manually.

## Settings

- Enable / disable automatic translation
- Service: **free** (Bing default / Google) or **model** (`llm`, shared auxiliary model, DeepSeek Flash by default; may be billed and requires an active session), three providers in total
- A Test button per provider to verify connectivity from the settings page; model tests require an active session and confirmation
- Target language: zh (default) / auto (follow UI language)
- With automatic translation off, individual narration steps can still be translated manually; a per-step action never bypasses the global outbound restriction
- Restore defaults

## Implementation & performance

- Reuses the official `ctx.translator` service; no duplicate translation engine, no large dependencies.
- Pure declarative React: wraps the built-in `assistant-step` renderer in place, keeping the official CoT plugin's `reasoning.body` chain — **both plugins can run together**.
- Incremental translation: split by blank lines / the service's `maxTextChars`, translate only stable complete segments, show unfinished text as original.
- Cache, jobs, status and retries are keyed by session + provider + actual target language + source text; exact-text hits + single-flight dedup + concurrency cap 3 + 120ms debounce + 15s timeout + AbortController cancel + failure fallback.
- Before settings load the engine stays unready and the automatic path sends nothing; a read failure is treated as off while the manual "Translate this step" entry remains available.
- Translation feedback has four states: translating / auto-retrying (only transient errors such as network errors, timeouts, 429 and validated upstream 5xx; 2s, 4s, 8s, up to 3 attempts) / retry exhausted (manual) / translator unavailable (re-detect). Other 4xx, response-validation failures and unknown statuses are not retried; the plugin's own wrapped 502 without `upstreamStatus` is not treated as upstream 5xx. Failures explain the reason and buttons never disappear because of a failure.
- The host returns only a validated `upstreamStatus` (an integer from 100 to 599) and a stable whitelisted `code`; unknown codes normalize to `error`, and third-party responses or raw error messages are never echoed.
- The full DSH 0.4 `TranslationErrorCode` set is whitelisted (including the new `TRANSLATION_INVALID_CONFIG`). The `llm` channel requires an active session: `resolve` without one throws `TRANSLATION_SESSION_REQUIRED`; when the host rejects a write with `TRANSLATION_SESSION_INACTIVE`, the plugin first activates the session through `sessionController.resolveAgent` and retries once.
- In DSH 0.4 chat data, `settled` counts as finished and `interrupted` is not auto-translated (the manual entry remains). `assistant-step` still works by wrapping the built-in renderer in place, leaving the `reasoning.body` and `message.images` child slots untouched.
- Code blocks, inline code, URLs and file paths are placeholder-protected; a missing placeholder makes the whole segment fall back to the original.
- Does not modify Session messages, model context, tool parameters or execution results.
- Translations are persisted to the local session file: the plugin passes the session id to the host translator, which therefore writes each source paragraph and its translation as `plugin:translator/request` / `plugin:translator/result` records into your own session file (this is what makes a reopened Session reuse translations instead of re-requesting them). They are plugin records, not edits to your messages, but the text lands on your local disk in clear text.

## Known limitations

1. `answerStep` is a render-time, non-persisted signal that depends on host presentation policy; it can be `null` during streaming, when there is no final answer, or when the host provides no explicit `answerStep`, in which case the plugin skips automatic translation and keeps only the manual entry.
2. Replacing the `assistant-step` renderer in place is incompatible with another plugin that replaces the same built-in entry (the official CoT plugin does not, so there is no conflict).
3. A DSH upgrade that changes the built-in renderer's props shape may require a matching update.
4. Bing / Google anonymous endpoint availability and output quality are outside this plugin's control.
5. Since DSH 0.4 the official translator has retired `deepseek-account` and `deepseek-official`; the only model channel is `llm`, which requires a configured auxiliary model and credentials in the current account and an active session.
