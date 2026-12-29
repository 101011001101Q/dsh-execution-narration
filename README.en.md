# Execution Narration Translation

**English** | [简体中文](README.md)

[![npm](https://img.shields.io/npm/v/dsh-execution-narration.svg)](https://www.npmjs.com/package/dsh-execution-narration)
[![license](https://img.shields.io/npm/l/dsh-execution-narration.svg)](LICENSE)

A DSH plugin that translates an agent's English **execution narration** into Simplified Chinese **in place** — the progress notes an agent writes while it works, such as the sentence before it reads a file or inspects a directory.

The official `思考过程和翻译` (reasoning translation) plugin only covers **Reasoning** content. It does not touch the ordinary narration an agent writes between tool calls. This plugin covers that gap, and the two run side by side.

> Current version **1.0.5**, adapted for **DSH 0.4.0-rc.1** (`engines.dsh: ^0.4.0-rc.1`). Use 1.0.4 on DSH 0.3.

> ⚠️ **Privacy.** Text to be translated is sent to the selected translation service (Bing / Google are free anonymous endpoints; the **model channel** `llm` uses the shared auxiliary model, DeepSeek Flash by default, billed through the account quota or API key, requires an active session, and writes translation records to that session's local log). It **may contain project code, file contents, or other private information**. Turn automatic translation off in the plugin's settings if that is not acceptable for a session (nothing is sent automatically then; a manual "Translate this step" still sends that step's text).

## What it translates

| Translated | Left alone |
|---|---|
| The agent's English progress narration, plans and phase summaries | The final answer |
| Natural-language notes before and after reading files, analysing code or researching architecture | Reasoning content (the official plugin's job) |
| Complete English paragraphs | User messages, tool records, run status, system prompts |
| | File paths, commands, code blocks, technical identifiers |
| | Anything already in Chinese |

**The scope test is structural, not stylistic.** In DSH, narration and the final answer are the *same* `text` block inside the *same* `assistant-step` node — there is no separate event type or part type to tell them apart. The plugin therefore uses the render-time signal `turnProcess.spec.answerStep` to exclude the final answer, and only auto-translates a finished process step when an explicit answer-step signal is present:

- `data.step === answerStep` → final answer, never auto-translated;
- `data.status === 'running'` → still generating, and possibly the final answer, so not auto-translated;
- `data.status === 'interrupted'` → interrupted steps are not auto-translated and keep only the manual entry;
- `groupPart === 'reasoning'` → the reasoning group, which belongs to the official plugin;
- `turnProcess.spec == null` or no explicit `answerStep` → no structural signal available, so nothing is auto-translated and only a per-step manual entry is offered.

In DSH 0.4 a finished step has status `settled`, which the plugin treats as complete.

A manual **"Translate this step"** entry is available on every step, including the final answer and streaming ones, so the user can always choose explicitly. The plugin never silently widens its own scope.

## Interaction

- Translation replaces the original text in place. No extra chat message, no bordered card, no separate window; the existing font size, spacing, Markdown and layout are preserved.
- **View original / View translation** toggles back and forth without re-requesting the translation service.
- The original stays visible while a translation is in flight, so nothing flickers.
- On failure or timeout the English stays and a **Retry** entry appears; the agent's execution is never affected.
- Turning automatic translation off still leaves the per-step manual entry available.

## Settings

Available on the plugin's detail page:

- Enable / disable automatic translation
- Translation service: **free** (Bing default / Google) or **model** (`llm`, the shared auxiliary model, DeepSeek Flash by default; may be billed and requires an active session), three providers in total
- The model channel is labeled "may be billed", shows cost and privacy notices when selected, and its Test button requires an active session and confirmation
- Each provider has a Test button to verify connectivity from the settings page
- Target language: `zh` (default) or `auto` (follow the UI language)
- Restore defaults

Settings persist through DSH's `configEditor`.

## How it works

- **Reuses the official `ctx.translator` service** instead of shipping another engine. That service is mounted by the built-in `dsh-experimental-cot-translation-bundle`; this plugin does not insert a duplicate row and only looks it up at runtime with `ctx.get('translator')`. If the service is absent, the plugin degrades to showing originals.
- **Pure declarative React, no DOM scanning.** `conversation.chat.node` is a keyed slot, but registering a second `assistant-step` entry cannot work: the built-in entry has already declared the child slots `conversation.chat.reasoning.body` and `conversation.chat.message.images`, and a second entry declaring the same children throws, while an entry without children never receives a usable `renderSlot`. The plugin instead **wraps the built-in renderer in place**: it finds the `assistant-step` entry, keeps its component, and swaps in a wrapper that replaces only `text` block content before delegating with `React.createElement(Original, props)`. The built-in children, injections and `renderSlot` bindings all survive, which is what keeps the official reasoning-translation plugin working.
- **Streaming and performance**: text is split on blank lines (and hard-split at the service's `maxTextChars`), and only complete paragraphs are sent. Cache, queue, subscriptions, cancellation, status and retries are all keyed by session + provider + actual target language + source text; the engine also keeps single-flight dedup, debounces at 120 ms, caps concurrency at 3, times out at 15 s, aborts on unmount or session switch, and falls back to the original on failure.
- **Automatic retry**: only network errors, timeouts, 429 and validated upstream 5xx (plus transient provider-unavailable/request-failed errors) are retried after 2/4/8 s, up to 3 times; other 4xx, response-validation failures and unknown statuses are not retried and keep the manual Retry entry.
- **No outbound request before settings load**: the engine starts unready and only auto-requests after an explicit `/state` or `/config` result; a read failure is treated as off, while the manual "Translate this step" entry remains available.
- **Code protection**: fenced code, inline code, URLs, file paths and `@scope/pkg` names are replaced with ASCII placeholders before the request. If any placeholder is missing from the response, the whole paragraph falls back to the original, so Markdown, code and paths are never mangled.
- **Nothing is mutated upstream**: no session message, model context, tool argument or execution result is changed.
- **Translations are persisted locally.** Because the plugin passes the session id to the host translator, the host writes each source paragraph and its translation into your own session file as `plugin:translator/request` / `plugin:translator/result` records — that is what lets a reopened session reuse a translation instead of requesting it again. These are plugin records beside the conversation, not edits to your messages, but the text does land on your local disk (unencrypted, like the rest of the session).

## Install

Three ways, pick one.

**① From npm** ([npmjs.com/package/dsh-execution-narration](https://www.npmjs.com/package/dsh-execution-narration)):

```sh
dsh plugin --profile <your-profile> add dsh-execution-narration
```

**② From the plugin market**: search for `dsh-execution-narration` (or the Chinese name 执行过程叙述机器翻译) in the DSH plugin panel.

**③ From a local checkout**: use the plugin manager's `install_bundle`, pointing at this directory.

Restart DSH afterwards so the Host half loads; the browser half hot-reloads. Manage it from **Plugins → Installed → Execution Narration Translation**.

## Automated releases (maintainers)

This repository publishes through **npm Trusted Publishing (OIDC)** and stores **no long-lived npm token**. Configure it once:

1. Open the package's **Settings → Trusted Publisher** on npmjs.com, choose GitHub Actions, and fill in:

   | Field | Value |
   |---|---|
   | Organization or user | `101011001101Q` |
   | Repository | `dsh-execution-narration` |
   | Workflow filename | `publish.yml` (filename only, no path) |
   | Environment | leave empty |

2. To release: bump `version` in `package.json`, commit, then create a GitHub Release (tagging e.g. `v1.0.2`) — `.github/workflows/publish.yml` publishes it.

Requires npm CLI ≥ 11.5.1 and Node ≥ 22.14.0 (the workflow upgrades npm itself). Provenance attestation is generated automatically.

Version history: [CHANGELOG.md](CHANGELOG.md).

## Known limitations

1. `answerStep` is a render-time signal and is not persisted; it depends on the host's presentation policy. During streaming, when a turn has no final answer, or when the host does not provide an explicit `answerStep`, it can be `null` — the plugin then translates nothing automatically and only keeps the per-step manual entry.
2. The plugin replaces the built-in `assistant-step` renderer in place. It therefore conflicts with **another** plugin that replaces the same built-in entry; the official reasoning-translation plugin does not touch it.
3. A DSH upgrade that changes the built-in renderer's props (`node.data.blocks`, `turnProcess`, `groupPart`, …) may require a matching update here.
4. The availability, rate limits and output quality of the anonymous Bing / Google endpoints are outside this plugin's control.
5. The Google anonymous endpoint was observed timing out from some networks while Bing worked; Bing is the default for that reason.
6. DSH 0.4's official translator retired `deepseek-account` and `deepseek-official`; the model channel is now `llm` (shared auxiliary model). Change any old configuration to `llm`. It requires a usable auxiliary model and credentials in the current account, plus an active session.

## License

MIT — see [LICENSE](LICENSE).
