# Translation Channels & State Feedback (1.0.4) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **执行状态（2026-12-03 19:3x 收尾）**：本计划已执行完毕并随 **1.0.4** 发布（npm + GitHub Release）。
> 下方复选框保留计划原文、未逐项回勾；实际验证以仓库 `test/` 的 68 项隔离测试（host 22 / engine 16 / toolbar 14 / settings 16）与运行中宿主实测为准。
> 原「无自动化测试框架」的约束已由 `test/` 打破：测试不进发布包，也不引入任何依赖（`hermes-stub` 为最小桩件）。
> 仅**界面人工确认**仍待用户（可选）。

**Goal:** 为 `dsh-execution-narration` 补齐 4 个翻译渠道（免费/付费分组、付费标注）、每个渠道的设置页测试按钮，并把翻译过程的状态反馈做成四态状态机（含 2/4/8 秒自动重试）。

**Architecture:** Host 半边（`lib/index.js`）扩展 `provider` 白名单、新增 `/providers` 探测接口、透传错误码；Client 半边（`lib/client.js`）扩展翻译引擎加入重试调度与状态，重写工具条四态呈现与设置卡分组。翻译仍完全复用官方 `ctx.translator`，插件不实现任何翻译引擎。

**Tech Stack:** 纯 ESM JavaScript，零运行时依赖；React（宿主提供）；schemastery（宿主 peer，可选）。

## Global Constraints

- **零依赖**：不引入任何新依赖、测试框架或构建工具。
- **复用官方服务**：翻译请求一律经 `ctx.translator` 的 `resolve()` / `translate()`，插件不实现翻译引擎。
- **版本**：`package.json` 版本从 `1.0.3` 升到 `1.0.4`。
- **语言**：中文为默认。`locale/zh.json` 与 `locale/en.json` 新增的键必须一一对应。
- **提交邮箱**：仓库局部 `git config user.email` 为 noreply，提交时显式传入，不使用全局个人邮箱。
- **打包**：`files` 已精确为 `docs/DETAIL.md` 与 `docs/DETAIL.en.md`；`docs/superpowers/**` 与 `scripts/**` 不得进入发布包。
- **验证方式**：本项目无自动化测试框架。Host 侧通过请求运行中 DSH 的路由验证（host 改动需重启 DSH）；Client 侧通过手工验收矩阵验证（client 热重载，无需重启）。

## File Structure

| 文件 | 职责 |
|---|---|
| `lib/index.js` | Host：Config schema、`/state`、新增 `/providers`、`/translate`、`/config` 路由 |
| `lib/client.js` | Client：翻译引擎（含重试状态机）、工具条四态、设置卡（分组 + 测试） |
| `locale/zh.json` / `locale/en.json` | 新增文案键（分组标题、状态、测试、费用提醒等），保持双语对齐 |
| `README.md` / `README.en.md` | 更新设置说明与已知限制 |
| `docs/DETAIL.md` / `docs/DETAIL.en.md` | 更新实现要点 |
| `CHANGELOG.md` | 新增 1.0.4 条目 |
| `package.json` | 版本号 `1.0.4` |

---

## Task 1: Host — 渠道常量、Config 白名单、`/providers` 与 `/state` 扩展

**Files:**
- Modify: `lib/index.js`

**Interfaces:**
- Consumes: 官方 `ctx.translator.availableProviders(signal?)`（可选，可能不存在于旧宿主）
- Produces:
  - `PROVIDERS` / `ALL_PROVIDERS` 常量
  - `GET /plugins/dsh-execution-narration/providers` → `{ groups: [{ kind, providers: [{ id, available, reason }] }], available, availableProviders }`
  - `GET /plugins/dsh-execution-narration/state` 响应新增 `paidRequiresSession: true`

- [ ] **Step 1: 在 `lib/index.js` 顶部 `DEFAULTS` 之后加入渠道常量**

在 `const DEFAULTS = Object.freeze({...})` 之后加入：

```js
/** 官方 translator 支持的渠道，按计费分组。付费渠道绝不作为默认。 */
const PROVIDERS = Object.freeze({
  free: ['bing', 'google'],
  paid: ['deepseek-account', 'deepseek-official'],
});
const ALL_PROVIDERS = [...PROVIDERS.free, ...PROVIDERS.paid];
```

- [ ] **Step 2: 扩展 `Config` 的 `provider` union**

将：

```js
provider: live(z.union(['bing', 'google']).default(DEFAULTS.provider)),
```

改为：

```js
provider: live(z.union([...PROVIDERS.free, ...PROVIDERS.paid]).default(DEFAULTS.provider)),
```

- [ ] **Step 3: 扩展 `/state` 响应**

将 `/state` handler 中的返回体：

```js
return sendJson(res, 200, {
  ...state(),
  available: Boolean(t),
  maxTextChars: typeof t?.maxTextChars === 'number' ? t.maxTextChars : 4000,
});
```

改为：

```js
return sendJson(res, 200, {
  ...state(),
  available: Boolean(t),
  maxTextChars: typeof t?.maxTextChars === 'number' ? t.maxTextChars : 4000,
  paidRequiresSession: true,
});
```

- [ ] **Step 4: 在 `/translate` 路由之前新增 `/providers` 路由**

在 `buildRoutes` 返回的数组中，`/state` 路由对象之后插入：

```js
{
  kind: 'exact',
  path: `${BASE}/providers`,
  handler: async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
    const t = getTranslator();
    if (!t) {
      return sendJson(res, 200, {
        groups: [
          { kind: 'free', providers: PROVIDERS.free.map((id) => ({ id, available: true, reason: '' })) },
          { kind: 'paid', providers: [] },
        ],
        available: false,
        availableProviders: PROVIDERS.free,
      });
    }
    let available = null;
    if (typeof t.availableProviders === 'function') {
      try {
        const probed = await t.availableProviders();
        if (Array.isArray(probed)) available = probed;
      } catch (_) {
        available = null; // 探测失败，降级
      }
    }
    // 探测不可用或不支持时，降级为仅免费的 bing/google。
    const known = available && available.length ? available : PROVIDERS.free;
    const groups = [
      {
        kind: 'free',
        providers: PROVIDERS.free.map((id) => ({ id, available: known.includes(id), reason: '' })),
      },
      {
        kind: 'paid',
        providers: PROVIDERS.paid.map((id) => ({
          id,
          available: known.includes(id),
          reason: known.includes(id) ? '' : 'unavailable',
        })),
      },
    ];
    return sendJson(res, 200, { groups, available: true, availableProviders: known });
  },
},
```

- [ ] **Step 5: 语法检查并重启 DSH**

Run:
```bash
cd D:/00zhuomian/02-jiyi/plugins/dsh-execution-narration
node -e "import('./lib/index.js').then(()=>console.log('import ok')).catch(e=>{console.log('ERR',e.message);process.exit(1)})"
```
Expected: `import ok`（若因 schemastery 解析失败，说明需要宿主环境，跳过此步直接进 Step 6）

- [ ] **Step 6: 验证 `/providers` 与 `/state`（需重启 DSH 加载 host 改动）**

用户重启 DSH 后，用运行时 context 的 GUI 端口（示例 `65496`）执行：

```bash
curl -sS http://127.0.0.1:65496/plugins/dsh-execution-narration/state
curl -sS http://127.0.0.1:65496/plugins/dsh-execution-narration/providers
```

Expected:
- `/state` 返回含 `"paidRequiresSession":true`
- `/providers` 返回 `groups`，含 `kind:"free"` 与 `kind:"paid"` 两组；`bing`/`google` 的 `available` 为 `true`

- [ ] **Step 7: 提交**

```bash
cd D:/00zhuomian/02-jiyi/plugins/dsh-execution-narration
git add lib/index.js
git -c user.name="101011001101Q" -c user.email="241597357+101011001101Q@users.noreply.github.com" commit -m "host: add provider capability probe and expand config whitelist"
```

---

## Task 2: Host — `/translate` 与 `/config` 白名单扩展

**Files:**
- Modify: `lib/index.js`

**Interfaces:**
- Consumes: Task 1 的 `ALL_PROVIDERS`
- Produces: `/translate` 与 `/config` 接受全部 4 个 `provider` 值

- [ ] **Step 1: 扩展 `/translate` 的 `provider` 白名单**

将 `/translate` handler 中：

```js
const provider = body.provider === 'google' ? 'google' : current.provider === 'google' ? 'google' : 'bing';
```

改为：

```js
const provider = ALL_PROVIDERS.includes(body.provider) ? body.provider
  : ALL_PROVIDERS.includes(current.provider) ? current.provider
  : DEFAULTS.provider;
```

- [ ] **Step 2: 扩展 `/config` 的 `provider` 白名单**

将 `/config` handler 中：

```js
provider: body?.provider === 'google' ? 'google' : DEFAULTS.provider,
```

改为：

```js
provider: ALL_PROVIDERS.includes(body?.provider) ? body.provider : DEFAULTS.provider,
```

- [ ] **Step 3: 语法检查并重启 DSH**

```bash
cd D:/00zhuomian/02-jiyi/plugins/dsh-execution-narration
node -e "const s=require('fs').readFileSync('lib/index.js','utf8');new Function(s.replace(/^import[^\n]*\n/gm,''));console.log('syntax ok')" 2>/dev/null || node --check <(node -e "console.log(require('fs').readFileSync('lib/index.js','utf8'))")
```

Expected: `syntax ok`（若失败，直接重试 Step 4 的接口验证，以运行时为准）

- [ ] **Step 4: 验证白名单（需重启 DSH）**

```bash
# 合法值应被接受
curl -sS -X POST -H "Content-Type: application/json" \
  -d '{"text":"Hello","provider":"deepseek-account","targetLanguage":"zh"}' \
  http://127.0.0.1:65496/plugins/dsh-execution-narration/translate
# 非法值应回落到默认
curl -sS -X POST -H "Content-Type: application/json" \
  -d '{"text":"Hello","provider":"bogus","targetLanguage":"zh"}' \
  http://127.0.0.1:65496/plugins/dsh-execution-narration/translate
```

Expected:
- 第一条不返回 `invalid request`（可能因无会话而返回明确错误，但 provider 被接受）
- 第二条不因非法 provider 报错，而是走默认渠道

- [ ] **Step 5: 提交**

```bash
cd D:/00zhuomian/02-jiyi/plugins/dsh-execution-narration
git add lib/index.js
git -c user.name="101011001101Q" -c user.email="241597357+101011001101Q@users.noreply.github.com" commit -m "host: accept all four providers in translate and config routes"
```

---

## Task 3: Client — 引擎重试状态机

**Files:**
- Modify: `lib/client.js`

**Interfaces:**
- Consumes: 现有 `createEngine` 结构；host 502 返回的 `translation failed: <code>` 错误格式
- Produces（engine 新增能力）：
  - `getStatus(text)` → `'idle' | 'translating' | 'retrying' | 'exhausted'`
  - `getRetryCount(text)` → 当前已重试次数
  - 自动重试：2s → 4s → 8s，最多 3 次，仅对可重试错误

- [ ] **Step 1: 在 `createEngine` 内加入重试常量与状态容器**

在 `createEngine` 函数体开头（`const cache = new Map();` 之前）加入：

```js
const RETRY_DELAYS_MS = [2000, 4000, 8000];
const MAX_AUTO_RETRY = 3;
const status = new Map();      // 精确文本 -> 状态
const retryCount = new Map();  // 精确文本 -> 已重试次数
```

- [ ] **Step 2: 加入错误分类工具函数**

在 `createEngine` 之前、`resolveTarget` 函数之后加入模块级函数：

```js
/** 从 host 502 的 "translation failed: <code>" 中解析错误码。 */
function errorCode(err) {
  const m = String(err && err.message ? err.message : err).match(/translation failed: (\S+)/);
  return m ? m[1] : 'error';
}
/** 可自动重试的错误：网络、超时、5xx 类；确定性失败不重试。 */
const RETRYABLE_CODES = new Set([
  'error',
  'TRANSLATION_TIMEOUT',
  'TRANSLATION_REQUEST_FAILED',
  'TRANSLATION_SESSION_INACTIVE',
]);
function isRetryable(err) {
  return RETRYABLE_CODES.has(errorCode(err));
}
```

- [ ] **Step 3: 改造 `run` 加入重试调度与状态**

将现有 `run(text, sessionId)` 替换为：

```js
async function run(text, sessionId, attempt = 0) {
  const ac = new AbortController();
  inFlight.set(text, ac);
  status.set(text, 'translating');
  const timeout = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const { masked, tokens } = protect(text);
    const res = await fetch(BASE + '/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: masked,
        targetLanguage: resolveTarget(settings.targetLanguage),
        provider: settings.provider,
        sessionId: sessionId || undefined,
      }),
      signal: ac.signal,
    });
    const json = await res.json();
    if (!json.ok || typeof json.text !== 'string') throw new Error(json.error || 'translate failed');
    const out = restore(json.text, tokens);
    if (out === null) throw new Error('protected tokens lost');
    cache.set(text, out);
    failed.delete(text);
    status.set(text, 'idle');
  } catch (error) {
    // 静默取消（卸载 / 切会话）不计为失败；否则按是否可重试调度。
    if (!disposed && !cancelled.has(ac) && isRetryable(error) && attempt < MAX_AUTO_RETRY) {
      const next = attempt + 1;
      retryCount.set(text, next);
      status.set(text, 'retrying');
      const timer = setTimeout(() => {
        timers.delete(text);
        // 重试不经过 pump，需自行登记在途状态，保证 active 计数平衡。
        if (pending.has(text) || cache.has(text) || failed.has(text)) return;
        pending.add(text);
        active += 1;
        run(text, sessionId, next);
      }, RETRY_DELAYS_MS[attempt]);
      timers.set(text, timer);
    } else {
      if (!disposed && !cancelled.has(ac)) failed.add(text);
      retryCount.set(text, 0);
      status.set(text, 'exhausted');
    }
  } finally {
    cancelled.delete(ac);
    clearTimeout(timeout);
    inFlight.delete(text);
    pending.delete(text);
    owners.delete(text);
    active -= 1;
    emit();
    pump();
  }
}
```

- [ ] **Step 4: 在 `drop` 中清理重试定时器**

将 `drop` 中：

```js
const timer = timers.get(text);
if (timer) { clearTimeout(timer); timers.delete(text); }
```

保留不变（重试定时器也存于 `timers`，会被一并清理，符合预期）。

- [ ] **Step 5: 暴露状态读取接口**

在 `createEngine` 的 `return` 对象中，`hasFailed` 之后加入：

```js
const getStatus = (text) => status.get(text) || 'idle';
const getRetryCount = (text) => retryCount.get(text) || 0;
```

并将它们加入返回对象：

```js
return {
  subscribe, getVersion, get, hasFailed, getStatus, getRetryCount,
  getSettings, setSettings, getMaxTextChars, request, retry, dispose,
};
```

- [ ] **Step 6: 验证（client 热重载，无需重启 DSH）**

手工验收（见 Task 4 的完整矩阵，此处先验证重试）：
1. 在对话中让一段过程叙述触发翻译，观察工具条先显示「翻译中…」。
2. 断开网络，观察工具条依次显示 `正在自动重试（1/3）`、`（2/3）`、`（3/3）`，间隔约 2/4/8 秒。
3. 恢复网络，点「重试」，翻译成功，按钮文字恢复。

Expected：重试计数与状态正确，恢复后可成功。

- [ ] **Step 7: 提交**

```bash
cd D:/00zhuomian/02-jiyi/plugins/dsh-execution-narration
git add lib/client.js
git -c user.name="101011001101Q" -c user.email="241597357+101011001101Q@users.noreply.github.com" commit -m "client: add retry state machine with 2/4/8s auto-retry"
```

---

## Task 4: Client — 工具条四态呈现与切换语义修复

**Files:**
- Modify: `lib/client.js`

**Interfaces:**
- Consumes: Task 3 的 `getStatus` / `getRetryCount` / `getSettings`
- Produces: `Toolbar` 组件接受 `state` 参数并渲染四态

- [ ] **Step 1: 重写 `Toolbar` 组件**

将现有 `Toolbar` 函数替换为：

```js
function Toolbar({ state, onToggle, onRetry, onRedetect, onManual, manual }) {
  const buttons = [];
  if (manual) {
    buttons.push(h('button', { key: 'm', type: 'button', style: BTN_STYLE, onClick: onManual },
      L('翻译本段', 'Translate this step')));
  } else {
    buttons.push(h('button', { key: 't', type: 'button', style: BTN_STYLE, onClick: onToggle },
      state.view === 'original' ? L('查看译文', 'Show translation') : L('查看原文', 'Show original')));
    if (state.status === 'retrying' || state.status === 'exhausted') {
      buttons.push(h('button', { key: 'r', type: 'button', style: BTN_STYLE, onClick: onRetry },
        state.status === 'retrying' ? L('立即重试', 'Retry now') : L('重试', 'Retry')));
    }
  }
  if (state.status === 'unavailable') {
    buttons.push(h('button', { key: 'd', type: 'button', style: BTN_STYLE, onClick: onRedetect },
      L('重新检测', 'Re-detect')));
  }
  return h('div', { style: BAR_STYLE, 'data-execution-narration': 'toolbar' },
    [state.label ? h('span', { key: 's', style: { opacity: '0.8' } }, state.label) : null, ...buttons]);
}
```

- [ ] **Step 2: 在 `WrappedAssistantView` 中计算状态并修复切换语义**

在 `WrappedAssistantView` 内，`anyFailed` 计算之后加入：

```js
const statuses = allTexts.map((t) => engine.getStatus(t));
const anyTranslating = statuses.some((s) => s === 'translating');
const anyRetrying = statuses.some((s) => s === 'retrying');
const anyExhausted = allTexts.some((t) => engine.hasFailed(t));
const anyRetryingText = allTexts.some((t) => engine.getStatus(t) === 'retrying');
const unavailable = !settings.available;
```

将原来的：

```js
const effectiveShowOriginal = showOriginal;
```

改为（保持视图状态，但不再被失败强制锁死）：

```js
// 视图状态与失败状态分离：按钮文字始终反映当前实际显示内容。
const effectiveShowOriginal = showOriginal || !allTexts.some((t) => engine.get(t));
```

在渲染处，将原来的：

```js
return h(React.Fragment, null,
  h(Toolbar, {
    showOriginal: effectiveShowOriginal || anyFailed,
    onToggle: () => setShowOriginal((v) => !v),
    failed: anyFailed,
    onRetry: () => engine.retry(allTexts, ownerSignal.signal),
    manual: (!canAuto || !enabled) && !manual,
    onManual: () => setManual(true),
  }),
  builtin
);
```

改为：

```js
const toolbarState = {
  label: unavailable
    ? L('官方翻译服务未挂载 · 显示原文', 'Official translator unavailable · showing original')
    : anyRetrying
      ? L(`翻译失败，正在自动重试（${engine.getRetryCount(allTexts.find((t) => engine.getStatus(t) === 'retrying') || allTexts[0])}/3）…`,
         `Translation failed, auto-retrying (${engine.getRetryCount(allTexts.find((t) => engine.getStatus(t) === 'retrying') || allTexts[0])}/3)…`)
      : anyExhausted
        ? L('翻译失败 · 已显示原文', 'Translation failed · showing original')
        : anyTranslating
          ? L('翻译中…', 'Translating…')
          : '',
  view: effectiveShowOriginal ? 'original' : 'translated',
  status: unavailable ? 'unavailable' : anyRetrying ? 'retrying' : anyExhausted ? 'exhausted' : 'idle',
};

return h(React.Fragment, null,
  h(Toolbar, {
    state: toolbarState,
    onToggle: () => setShowOriginal((v) => !v),
    onRetry: () => engine.retry(allTexts, ownerSignal.signal),
    onRedetect: () => redetect(),
    manual: (!canAuto || !enabled) && !manual,
    onManual: () => setManual(true),
  }),
  builtin
);
```

- [ ] **Step 3: 加入 `redetect` 函数**

在 `WrappedAssistantView` 内（或 `apply` 作用域内，保证每次重渲染可用）加入：

```js
function redetect() {
  fetch(BASE + '/providers', { method: 'GET' })
    .then((r) => r.json())
    .then((data) => {
      engine.setSettings({
        ...engine.getSettings(),
        available: data.available !== false,
      });
    })
    .catch(() => { /* 保持原状态 */ });
}
```

- [ ] **Step 4: 验证（client 热重载）**

手工验收矩阵：
1. **默认路径**：一段过程叙述，工具条显示「翻译中…」→ 译文，按钮文字随原文/译文切换正确变化。
2. **断网恢复**：断开网络，观察「正在自动重试（1/3）…（2/3）…（3/3）」→「翻译失败 · 已显示原文」；恢复后点「重试」成功，按钮文字恢复。
3. **服务未挂载**：禁用官方 translator，观察「官方翻译服务未挂载 · 显示原文」，按钮不消失，「重新检测」可用。
4. **切换语义**：制造一段失败，确认切换按钮文字仍正确反映原文/译文，不被锁死为「查看译文」。

Expected：四条全部符合。

- [ ] **Step 5: 提交**

```bash
cd D:/00zhuomian/02-jiyi/plugins/dsh-execution-narration
git add lib/client.js
git -c user.name="101011001101Q" -c user.email="241597357+101011001101Q@users.noreply.github.com" commit -m "client: render four-state toolbar and fix toggle label lock"
```

---

## Task 5: Client — 设置卡渠道分组与测试按钮

**Files:**
- Modify: `lib/client.js`

**Interfaces:**
- Consumes: Task 1 的 `GET /providers` 响应；Task 3 的引擎
- Produces: 设置卡分组渲染、每渠道测试按钮、付费二次确认、`lastSessionId` 记录

- [ ] **Step 1: 在引擎中记录最近会话 ID**

在 `createEngine` 内加入：

```js
let lastSessionId = '';
const rememberSession = (id) => { if (id) lastSessionId = id; };
const getLastSessionId = () => lastSessionId;
```

将 `rememberSession`、`getLastSessionId` 加入引擎返回对象。

在 `WrappedAssistantView` 的 effect 中（`React.useEffect(() => {...})` 请求翻译处）开头加入：

```js
engine.rememberSession(props.sessionId);
```

- [ ] **Step 2: 改造 `SettingsCard`：加载 `/providers`**

将 `SettingsCard` 中现有的 `React.useEffect`（只请求 `/state`）替换为同时请求 `/state` 与 `/providers`：

```js
React.useEffect(() => {
  const ac = new AbortController();
  Promise.all([
    fetch(BASE + '/state', { signal: ac.signal }).then((r) => r.json()),
    fetch(BASE + '/providers', { signal: ac.signal }).then((r) => r.json()).catch(() => null),
  ])
    .then(([stateJson, providersJson]) => {
      engine.setSettings(stateJson);
      setState(stateJson);
      setProviders(providersJson);
    })
    .catch((e) => { if (!ac.signal.aborted) setError(String(e)); });
  return () => ac.abort();
}, []);
```

在组件顶部新增状态：

```js
const [providers, setProviders] = React.useState(null);
const [testResult, setTestResult] = React.useState({});  // { providerId: { status, text } }
```

- [ ] **Step 3: 加入渠道测试函数**

在 `SettingsCard` 内加入：

```js
async function testProvider(providerId, isPaid) {
  const SAMPLE = 'I have a thorough understanding now. Let me check the client UI structure.';
  setTestResult((prev) => ({ ...prev, [providerId]: { status: 'testing', text: '' } }));
  try {
    const body = {
      text: SAMPLE,
      targetLanguage: 'zh',
      provider: providerId,
    };
    if (isPaid) {
      const sid = engine.getLastSessionId();
      if (!sid) {
        setTestResult((prev) => ({ ...prev, [providerId]: { status: 'error', text: L('需先打开任意对话', 'Open any conversation first') } }));
        return;
      }
      body.sessionId = sid;
    }
    const r = await fetch(BASE + '/translate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await r.json();
    if (j.ok) {
      setTestResult((prev) => ({ ...prev, [providerId]: { status: 'ok', text: j.text } }));
    } else {
      setTestResult((prev) => ({ ...prev, [providerId]: { status: 'error', text: j.error || 'failed' } }));
    }
  } catch (e) {
    setTestResult((prev) => ({ ...prev, [providerId]: { status: 'error', text: String(e.message || e) } }));
  }
}
```

- [ ] **Step 4: 渲染分组选择与测试按钮**

将设置卡中「翻译服务」`select` 行替换为分组渲染。保留原有 `enabled` 开关行与「目标语言」行，替换掉旧的 `select` 行：

```js
h('div', { style: ROW },
  h('span', { style: LABEL }, L('翻译服务', 'Service')),
  providers
    ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', flex: 1, minWidth: 0 } },
        [
          h('div', { key: 'free', style: { fontSize: '12px', opacity: '0.7' } }, L('免费渠道', 'Free')),
          (providers.groups || []).filter((g) => g.kind === 'free').flatMap((g) => g.providers).map((p) =>
            h('label', { key: p.id, style: { display: 'flex', alignItems: 'center', gap: '6px' } },
              h('input', {
                type: 'radio', name: 'provider', value: p.id,
                checked: cur.provider === p.id,
                disabled: busy || !state || !p.available,
                onChange: () => save({ ...cur, provider: p.id }),
              }),
              h('span', {}, providerLabel(p.id) + (p.available ? '' : ' · ' + L('不可用', 'unavailable'))),
              h('button', {
                type: 'button', style: BTN,
                disabled: busy || !state || !p.available,
                onClick: () => testProvider(p.id, false),
              }, L('测试', 'Test')),
              testResult[p.id] ? h('span', { style: { fontSize: '11px', opacity: '0.7', marginLeft: '6px' } },
                testResult[p.id].status === 'testing' ? L('测试中…', 'Testing…')
                  : testResult[p.id].status === 'ok' ? L('✓ ' + testResult[p.id].text, '✓ ' + testResult[p.id].text)
                  : L('✗ ' + testResult[p.id].text, '✗ ' + testResult[p.id].text)) : null
            ))),
          h('div', { key: 'paid', style: { fontSize: '12px', opacity: '0.7', marginTop: '4px' } }, L('付费渠道', 'Paid')),
          (providers.groups || []).filter((g) => g.kind === 'paid').flatMap((g) => g.providers).map((p) =>
            h('label', { key: p.id, style: { display: 'flex', alignItems: 'center', gap: '6px' } },
              h('input', {
                type: 'radio', name: 'provider', value: p.id,
                checked: cur.provider === p.id,
                disabled: busy || !state || !p.available,
                onChange: () => save({ ...cur, provider: p.id }),
              }),
              h('span', {}, providerLabel(p.id) + (p.available ? '' : ' · ' + L('不可用', 'unavailable'))),
              h('button', {
                type: 'button', style: BTN,
                disabled: busy || !state || !p.available || !engine.getLastSessionId(),
                onClick: () => confirmPaidTest(p.id),
              }, L('测试（计费）', 'Test (billed)')),
              testResult[p.id] ? h('span', { style: { fontSize: '11px', opacity: '0.7', marginLeft: '6px' } },
                testResult[p.id].status === 'testing' ? L('测试中…', 'Testing…')
                  : testResult[p.id].status === 'ok' ? L('✓ ' + testResult[p.id].text, '✓ ' + testResult[p.id].text)
                  : L('✗ ' + testResult[p.id].text, '✗ ' + testResult[p.id].text)) : null
            ))),
        ])
    : h('span', { style: { opacity: '0.6', fontSize: '12px' } }, L('读取渠道中…', 'Loading providers…'))
),
```

- [ ] **Step 5: 加入 `providerLabel` 与 `confirmPaidTest` 辅助函数**

在 `SettingsCard` 作用域内加入：

```js
function providerLabel(id) {
  const map = {
    bing: L('Bing（免费匿名，默认）', 'Bing (free anonymous, default)'),
    google: L('Google（免费匿名）', 'Google (free anonymous)'),
    'deepseek-account': L('DeepSeek 账号（消耗额度）', 'DeepSeek account (uses quota)'),
    'deepseek-official': L('DeepSeek API Key（按 token）', 'DeepSeek API key (per token)'),
  };
  return map[id] || id;
}

function confirmPaidTest(providerId) {
  if (window.confirm(L('本次测试会消耗 DeepSeek 额度，确认继续？', 'This test will consume DeepSeek quota. Continue?'))) {
    testProvider(providerId, true);
  }
}
```

- [ ] **Step 6: 选中付费项时显示费用提醒**

在设置卡渲染中，「翻译服务」分组之后、目标语言之前，加入：

```js
cur.provider && PROVIDERS_PAID.includes(cur.provider)
  ? h('div', { style: NOTICE },
      L('付费渠道会产生费用。测试与翻译都会消耗对应额度，且需要活跃会话。',
        'Paid providers incur charges. Both testing and translation consume quota, and require an active session.'))
  : null,
```

并在 `SettingsCard` 顶部定义：

```js
const PROVIDERS_PAID = ['deepseek-account', 'deepseek-official'];
```

- [ ] **Step 7: 验证（client 热重载）**

手工验收矩阵：
5. **渠道分组**：设置页显示「免费渠道 / 付费渠道」分组，标注正确，付费项标「付费」。
6. **渠道测试**：每个免费渠道点「测试」显示 `✓` 译文或 `✗` 原因；付费渠道在未打开对话时按钮置灰，打开对话后点「测试（计费）」出现二次确认。
7. **付费无会话**：无会话时强制测试，显示「需先打开任意对话」。
8. **总开关关闭**：关闭自动翻译后，测试按钮仍可用。

Expected：四条全部符合。

- [ ] **Step 8: 提交**

```bash
cd D:/00zhuomian/02-jiyi/plugins/dsh-execution-narration
git add lib/client.js
git -c user.name="101011001101Q" -c user.email="241597357+101011001101Q@users.noreply.github.com" commit -m "client: group providers by free/paid with per-channel test"
```

---

## Task 6: 文案、文档与版本

**Files:**
- Modify: `locale/zh.json`, `locale/en.json`, `README.md`, `README.en.md`, `docs/DETAIL.md`, `docs/DETAIL.en.md`, `CHANGELOG.md`, `package.json`

- [ ] **Step 1: 在 `locale/zh.json` 的 `config` 段补充新键**

在 `config` 对象中，`"reset"` 之前加入：

```json
"providerGroup.free": "免费渠道",
"providerGroup.paid": "付费渠道",
"provider.unavailable": "不可用",
"provider.bing": "Bing（免费匿名，默认）",
"provider.google": "Google（免费匿名）",
"provider.deepseekAccount": "DeepSeek 账号（消耗额度）",
"provider.deepseekOfficial": "DeepSeek API Key（按 token）",
"test": "测试",
"testBilled": "测试（计费）",
"testOk": "✓ ",
"testFail": "✗ ",
"testLoading": "测试中…",
"paidNotice": "付费渠道会产生费用。测试与翻译都会消耗对应额度，且需要活跃会话。",
"paidNoSession": "需先打开任意对话",
"paidConfirm": "本次测试会消耗 DeepSeek 额度，确认继续？",
```

**注意**：`provider.bing` / `provider.google` 已存在，改为保留现值并确保一致，不重复添加。

**Step 1b（实际修改）**：将 `locale/zh.json` 的 `config` 段替换为：

```json
"config": {
    "enabled": "启用自动翻译",
    "provider": "翻译服务",
    "provider.bing": "Bing（免费匿名，默认）",
    "provider.google": "Google（免费匿名）",
    "provider.deepseekAccount": "DeepSeek 账号（消耗额度）",
    "provider.deepseekOfficial": "DeepSeek API Key（按 token）",
    "providerGroup.free": "免费渠道",
    "providerGroup.paid": "付费渠道",
    "provider.unavailable": "不可用",
    "targetLanguage": "目标语言",
    "targetLanguage.zh": "简体中文 (zh)",
    "targetLanguage.auto": "跟随界面语言 (auto)",
    "reset": "恢复默认设置",
    "test": "测试",
    "testBilled": "测试（计费）",
    "testOk": "✓ ",
    "testFail": "✗ ",
    "testLoading": "测试中…",
    "paidNotice": "付费渠道会产生费用。测试与翻译都会消耗对应额度，且需要活跃会话。",
    "paidNoSession": "需先打开任意对话",
    "paidConfirm": "本次测试会消耗 DeepSeek 额度，确认继续？"
  },
```

- [ ] **Step 2: 在 `locale/en.json` 的 `config` 段同步**

将 `locale/en.json` 的 `config` 段替换为：

```json
"config": {
    "enabled": "Enable automatic translation",
    "provider": "Translation service",
    "provider.bing": "Bing (free anonymous, default)",
    "provider.google": "Google (free anonymous)",
    "provider.deepseekAccount": "DeepSeek account (uses quota)",
    "provider.deepseekOfficial": "DeepSeek API key (per token)",
    "providerGroup.free": "Free",
    "providerGroup.paid": "Paid",
    "provider.unavailable": "unavailable",
    "targetLanguage": "Target language",
    "targetLanguage.zh": "Simplified Chinese (zh)",
    "targetLanguage.auto": "Follow UI language (auto)",
    "reset": "Restore defaults",
    "test": "Test",
    "testBilled": "Test (billed)",
    "testOk": "✓ ",
    "testFail": "✗ ",
    "testLoading": "Testing…",
    "paidNotice": "Paid providers incur charges. Both testing and translation consume quota, and require an active session.",
    "paidNoSession": "Open any conversation first",
    "paidConfirm": "This test will consume DeepSeek quota. Continue?"
  },
```

- [ ] **Step 3: 校验双语 JSON**

```bash
cd D:/00zhuomian/02-jiyi/plugins/dsh-execution-narration
node -e "for(const f of ['locale/zh.json','locale/en.json']){JSON.parse(require('fs').readFileSync(f,'utf8'));console.log('ok '+f)}"
```

Expected：两行 `ok`。

- [ ] **Step 4: 更新 `README.md` 设置段**

在「## 设置」的列表中，将「翻译服务：Bing（默认，免费、无需 API Key）或 Google」替换为：

```
- 翻译服务：**免费渠道**（Bing 默认 / Google）或 **付费渠道**（DeepSeek 账号 / DeepSeek API Key）；付费渠道明确标注，需活跃会话，并会产生费用
- 每个渠道提供「测试」按钮，可在设置页直接验证连通性；付费渠道测试需二次确认
```

- [ ] **Step 5: 更新 `README.en.md` 对应段**

将对应英文句子替换为：

```
- Translation service: **free** (Bing default / Google) or **paid** (DeepSeek account / DeepSeek API key); paid providers are labeled, require an active session, and incur charges
- Each provider has a Test button to verify connectivity from the settings page; paid tests require confirmation
```

- [ ] **Step 6: 更新 `docs/DETAIL.md` 与 `docs/DETAIL.en.md` 的实现要点**

在「实现与性能」中补充一条：

```
- 翻译状态反馈为四态：翻译中 / 自动重试中（2/4/8 秒，最多 3 次）/ 重试耗尽（手动重试）/ 服务未挂载（重新检测）。翻译失败会说明原因，按钮不会因失败消失。
```

英文对应：

```
- Translation feedback has four states: translating / auto-retrying (2s, 4s, 8s, up to 3 attempts) / retry exhausted (manual) / translator unavailable (re-detect). Failures explain the reason and buttons never disappear because of a failure.
```

- [ ] **Step 7: 更新 `CHANGELOG.md`**

在顶部 `# 版本记录` 之后、`## 1.0.3` 之前加入：

```markdown
## 1.0.4 — 2026-12-03

**功能与 1.0.3 一致，新增渠道与状态反馈。**

- 补齐官方 translator 支持的 4 个翻译渠道：`bing`、`google`（免费匿名），`deepseek-account`、`deepseek-official`（付费）。
- 设置页按「免费 / 付费」分组展示渠道并标注付费，付费渠道选中时显示费用提醒。
- 每个渠道新增「测试」按钮，可在设置页直接验证连通性；付费渠道测试需二次确认。
- 翻译状态反馈改为四态：翻译中 / 自动重试中（2/4/8 秒，最多 3 次）/ 重试耗尽（手动重试）/ 服务未挂载（重新检测）。
- 修复：存在失败段时切换按钮文字被锁死为「查看译文」的问题。
```

- [ ] **Step 8: 更新版本号**

将 `package.json` 的 `"version": "1.0.3"` 改为 `"version": "1.0.4"`。

- [ ] **Step 9: 校验打包**

```bash
cd D:/00zhuomian/02-jiyi/plugins/dsh-execution-narration
npm pack --dry-run --json | node -e "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{const j=JSON.parse(s)[0];const p=j.files.map(x=>x.path);console.log('files',p.length);console.log('含superpowers:',p.some(x=>x.includes('superpowers'))?'⚠️':'✓ 无');console.log('含scripts:',p.some(x=>x.includes('scripts/'))?'⚠️':'✓ 无')})"
```

Expected：文件数 15，无 superpowers、无 scripts。

- [ ] **Step 10: 提交**

```bash
cd D:/00zhuomian/02-jiyi/plugins/dsh-execution-narration
git add locale/zh.json locale/en.json README.md README.en.md docs/DETAIL.md docs/DETAIL.en.md CHANGELOG.md package.json
git -c user.name="101011001101Q" -c user.email="241597357+101011001101Q@users.noreply.github.com" commit -m "docs and version: 1.0.4 channel and feedback copy"
```

---

## Self-Review

**1. Spec coverage（对照设计文档）**

| 设计要求 | 对应任务 |
|---|---|
| 4 渠道配置白名单 | Task 1（Config）、Task 2（路由） |
| `/providers` 探测接口 | Task 1 Step 4 |
| `/state` 增 `paidRequiresSession` | Task 1 Step 3 |
| 免费/付费分组与标注 | Task 5 Step 4、Step 6 |
| 每渠道测试按钮 | Task 5 Step 3、Step 4 |
| 付费二次确认 | Task 5 Step 5 |
| 付费需会话、无会话置灰 | Task 5 Step 3、Step 4 |
| 四态状态机 | Task 3（引擎）、Task 4（工具条） |
| 2/4/8 秒自动重试 3 次 | Task 3 Step 3 |
| 仅可重试错误自动重试 | Task 3 Step 2 |
| 服务未挂载提示 + 重新检测 | Task 4 Step 1、Step 3 |
| 切换按钮语义修复 | Task 4 Step 2 |
| 明确不做 B/L3 | 设计文档第 9 节，本计划不包含 |

**2. Placeholder scan**：无 `TBD` / `TODO` / 占位描述；所有代码步骤均给出完整代码；验证步骤给出确切命令与预期。

**3. Type consistency**：`getStatus` / `getRetryCount` / `rememberSession` / `getLastSessionId` / `testProvider` / `confirmPaidTest` / `providerLabel` 在定义与使用处名称一致；`PROVIDERS_PAID` 在 Task 5 定义与使用一致。

**注**：Task 3 中 `run` 的重试调度复用了 `timers` 容器，`drop` 已清理该容器，重试定时器会被正确取消。`pump` 在 `finally` 中调用，重试期间 `active` 已归零，不会阻塞后续请求。
