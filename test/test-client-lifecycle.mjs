// Client lifecycle harness: drives the real WrappedAssistantView with a small
// React-compatible renderer (hooks + effects + subscriptions), synthetic fetch
// promises and controllable timers. No real session or network is touched.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const SRC_PATH = fileURLToPath(new URL('../lib/client.js', import.meta.url));
let src = fs.readFileSync(SRC_PATH, 'utf8');
src = src.replace('const engine = createEngine();', 'const engine = createEngine();\n    globalThis.__engine = engine;');

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log('  PASS  ' + name);
  else { failures += 1; console.log('  FAIL  ' + name + (detail ? ' -> ' + detail : '')); }
}
const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r)); };

// ---- controllable timers ----
let now = 0;
let timerSeq = 0;
const timerMap = new Map();
function fakeSetTimeout(fn, ms) {
  const id = ++timerSeq;
  timerMap.set(id, { id, fn, at: now + ms, ms });
  return id;
}
function fakeClearTimeout(id) { timerMap.delete(id); }
async function advance(ms) {
  const target = now + ms;
  for (;;) {
    let next = null;
    for (const timer of timerMap.values()) {
      if (timer.at <= target && (!next || timer.at < next.at || (timer.at === next.at && timer.id < next.id))) next = timer;
    }
    if (!next) break;
    timerMap.delete(next.id);
    now = next.at;
    next.fn();
    await settle();
  }
  now = target;
}

// ---- synthetic network ----
const net = {
  calls: [],
  stateMode: 'fail',
  stateConfig: { enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 },
  ignoreAbort: false,
  releaseState: null,
};
function abortError() {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}
function fakeFetch(_url, init) {
  if (String(_url).endsWith('/state')) {
    if (net.stateMode === 'hold') {
      return new Promise((resolve) => {
        net.releaseState = (config) => {
          net.stateMode = 'ok';
          net.stateConfig = config;
          resolve({ status: 200, json: async () => config });
        };
      });
    }
    if (net.stateMode === 'ok') {
      return Promise.resolve({ status: 200, json: async () => net.stateConfig });
    }
    const error = new TypeError('state unavailable in lifecycle test');
    error.name = 'TypeError';
    return Promise.reject(error);
  }
  const body = JSON.parse(init.body);
  const call = { body, signal: init.signal };
  const promise = new Promise((resolve, reject) => {
    call.resolve = (json, status = 200) => resolve({ status, json: async () => json });
    call.reject = (error) => reject(error);
  });
  if (init.signal && !net.ignoreAbort) {
    init.signal.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      call.reject(error);
    }, { once: true });
  }
  net.calls.push(call);
  return promise;
}

// ---- tiny React renderer with hooks/effects/subscriptions ----
let currentInstance = null;
const instances = [];
function depsEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (!Object.is(a[i], b[i])) return false;
  return true;
}
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  Fragment: Symbol('Fragment'),
  useState(init) {
    const inst = currentInstance;
    const slotIndex = inst.index++;
    if (!inst.hooks[slotIndex]) inst.hooks[slotIndex] = { value: typeof init === 'function' ? init() : init };
    const slot = inst.hooks[slotIndex];
    const set = (next) => {
      const value = typeof next === 'function' ? next(slot.value) : next;
      if (Object.is(value, slot.value)) return;
      slot.value = value;
      renderInstance(inst);
    };
    return [slot.value, set];
  },
  useMemo(fn, deps) {
    const inst = currentInstance;
    const slotIndex = inst.index++;
    const previous = inst.hooks[slotIndex];
    if (previous && deps && depsEqual(previous.deps, deps)) return previous.value;
    const value = fn();
    inst.hooks[slotIndex] = { value, deps };
    return value;
  },
  useEffect(fn, deps) {
    const inst = currentInstance;
    const slotIndex = inst.index++;
    const previous = inst.hooks[slotIndex];
    if (previous && deps && depsEqual(previous.deps, deps)) return;
    inst.pending.push({ slotIndex, fn, deps });
  },
  useSyncExternalStore(subscribe, getSnapshot) {
    const inst = currentInstance;
    const slotIndex = inst.index++;
    if (!inst.hooks[slotIndex]) {
      const slot = { value: getSnapshot() };
      inst.hooks[slotIndex] = slot;
      const unsubscribe = subscribe(() => {
        if (!inst.mounted) return;
        const next = getSnapshot();
        if (Object.is(next, slot.value)) return;
        slot.value = next;
        renderInstance(inst);
      });
      inst.unsubs.push(unsubscribe);
    }
    return getSnapshot();
  },
};
function renderInstance(inst) {
  if (!inst.mounted) return;
  if (inst.rendering) { inst.needsRender = true; return; }
  inst.rendering = true;
  currentInstance = inst;
  inst.index = 0;
  inst.pending = [];
  inst.renderCount += 1;
  try { inst.tree = inst.Component(inst.props); }
  finally { currentInstance = null; inst.rendering = false; }
  const pending = inst.pending;
  inst.pending = [];
  for (const effect of pending) {
    const slot = inst.hooks[effect.slotIndex] || {};
    if (typeof slot.cleanup === 'function') { try { slot.cleanup(); } catch (_) {} }
    let cleanup = null;
    try { cleanup = effect.fn(); } catch (error) { console.error(error); }
    inst.hooks[effect.slotIndex] = { ...slot, deps: effect.deps, cleanup: typeof cleanup === 'function' ? cleanup : null };
  }
  if (inst.needsRender) { inst.needsRender = false; renderInstance(inst); }
}
function mount(Component, props) {
  const inst = { Component, props, hooks: [], index: 0, pending: [], unsubs: [], mounted: true, rendering: false, needsRender: false, renderCount: 0, tree: null };
  instances.push(inst);
  renderInstance(inst);
  return inst;
}
function unmount(inst) {
  if (!inst.mounted) return;
  inst.mounted = false;
  for (const slot of inst.hooks) if (slot && typeof slot.cleanup === 'function') { try { slot.cleanup(); } catch (_) {} }
  for (const unsubscribe of inst.unsubs) { try { unsubscribe(); } catch (_) {} }
}

let captured = null;
const context = {
  console, AbortController, fetch: fakeFetch,
  setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout,
  navigator: { language: 'zh-CN' }, document: { documentElement: { lang: 'zh-CN' } },
  window: { __ModuleLoader__: { load: (d) => { captured = d; } } },
  setImmediate, React,
};
vm.createContext(context);
vm.runInContext(src, context, { filename: 'client.js' });

const Original = () => ({ type: 'original' });
const entry = {
  options: { key: 'assistant-step' },
  children: { 'conversation.chat.reasoning.body': true },
  component: Original,
};
const slots = {
  inject: (_n, cb) => { cb(); return () => {}; },
  register: () => () => {},
  subscribe: () => () => {},
  entries: () => [entry],
};
const mod = captured.factory((name) => { if (name === 'react') return React; throw new Error(name); });
net.stateMode = 'hold'; // 首次 /state 延迟返回，观察配置加载窗口
mod.apply({ slots, effect: (fn) => fn(), get: () => undefined });

const engine = context.__engine;
const Wrapped = entry.component;
if (typeof Wrapped !== 'function' || Wrapped === Original) { console.error('wrapper not installed'); process.exit(2); }

function flatten(nodes, out = []) {
  for (const node of nodes) {
    if (Array.isArray(node)) flatten(node, out);
    else if (node !== null && node !== undefined && node !== false) out.push(node);
  }
  return out;
}
function textOf(el) {
  if (typeof el === 'string') return el;
  if (!el || typeof el !== 'object') return '';
  return flatten(el.children || []).map(textOf).join('');
}
function makeProps(texts, opts = {}) {
  const spec = Object.prototype.hasOwnProperty.call(opts, 'spec') ? opts.spec : { answerStep: 2 };
  return {
    node: { data: { blocks: texts.map((text) => ({ kind: 'text', text })), step: opts.step ?? 1, status: opts.status || 'completed' } },
    turnProcess: { spec },
    sessionId: opts.sessionId || 's1',
    groupPart: opts.groupPart,
  };
}
function toolbarOf(inst) {
  const kids = flatten(inst.tree.children || []);
  return kids.find((kid) => kid && typeof kid.type === 'function' && kid.type.name === 'Toolbar');
}
function buttonsOf(inst) {
  const toolbar = toolbarOf(inst);
  if (!toolbar) return [];
  const div = toolbar.type(toolbar.props);
  return flatten(div.children || []).filter((kid) => kid && kid.type === 'button');
}
function clickButton(inst, label) {
  const button = buttonsOf(inst).find((candidate) => textOf(candidate) === label);
  if (!button) throw new Error('button not found: ' + label + ' in ' + buttonsOf(inst).map(textOf).join(','));
  button.props.onClick();
}
function clickButtonSafe(inst, label) {
  const button = buttonsOf(inst).find((candidate) => textOf(candidate) === label);
  if (!button) return false;
  button.props.onClick();
  return true;
}
function renderedBlocks(inst) {
  const kids = flatten(inst.tree.children || []);
  const builtin = kids.find((kid) => kid && kid.type === Original);
  return (builtin?.props?.node?.data?.blocks || []).map((block) => block.text);
}
const loadSettings = (patch = {}) => engine.setSettings({
  enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000, ...patch,
});
const resetNet = () => { net.calls.length = 0; };

// A0) /state 未返回时手动和自动都不得外发；加载失败可重读；恢复后关闭自动仍可手动
{
  resetNet();
  check('lifecycle: engine starts unready', engine.getSettings().ready === false, JSON.stringify(engine.getSettings()));
  const inst = mount(Wrapped, makeProps(['Narration alpha'], { sessionId: 's1' }));
  await advance(120);
  await settle();
  check('lifecycle: no request before settings load', net.calls.length === 0, 'calls=' + net.calls.length);
  check('lifecycle: manual entry hidden before config', !buttonsOf(inst).some((b) => textOf(b) === '翻译本段'), buttonsOf(inst).map(textOf).join(','));
  const initialConfigStatus = typeof engine.getConfigStatus === 'function' ? engine.getConfigStatus() : 'missing';
  check('lifecycle: config loading status', initialConfigStatus === 'loading', String(initialConfigStatus));
  net.releaseState({ status: 'settled' });
  await settle();
  check('lifecycle: reload offered after config failure', buttonsOf(inst).some((b) => textOf(b) === '重新读取配置'), buttonsOf(inst).map(textOf).join(','));
  engine.request('Manual before config', 's1', new AbortController().signal, true);
  await advance(120);
  await settle();
  check('lifecycle: forced manual cannot send before config', net.calls.length === 0, 'calls=' + net.calls.length);
  net.stateMode = 'ok';
  net.stateConfig = { enabled: false, provider: 'google', targetLanguage: 'zh', available: true, maxTextChars: 4000 };
  const clicked = clickButtonSafe(inst, '重新读取配置');
  await settle();
  check('lifecycle: reload button clickable', clicked === true);
  check('lifecycle: config recovered', engine.getSettings().ready === true && engine.getSettings().provider === 'google', JSON.stringify(engine.getSettings()));
  await advance(120);
  await settle();
  check('lifecycle: recovered disabled auto sends nothing', net.calls.length === 0, 'calls=' + net.calls.length);
  check('lifecycle: recovered manual entry shown', buttonsOf(inst).some((b) => textOf(b) === '翻译本段'), buttonsOf(inst).map(textOf).join(','));
  clickButton(inst, '翻译本段');
  await settle();
  await advance(120);
  await settle();
  check('lifecycle: recovered manual uses configured channel', net.calls.length === 1 && net.calls[0]?.body?.provider === 'google', JSON.stringify(net.calls.map((c) => c.body)));
  net.calls[0]?.resolve({ ok: true, text: '恢复后手动译文' });
  await settle();
  check('lifecycle: recovered manual translation shown', renderedBlocks(inst)[0] === '恢复后手动译文', JSON.stringify(renderedBlocks(inst)));
  unmount(inst);
}

// A) /state 加载后自动翻译一次
{
  resetNet();
  loadSettings();
  const inst = mount(Wrapped, makeProps(['Narration auto'], { sessionId: 's1' }));
  await settle();
  await advance(120);
  await settle();
  check('lifecycle: auto request after settings load', net.calls.length === 1, 'calls=' + net.calls.length);
  check('lifecycle: request carries session', net.calls[0]?.body?.sessionId === 's1', JSON.stringify(net.calls[0]?.body));
  net.calls[0]?.resolve({ ok: true, text: '译文A' });
  await settle();
  check('lifecycle: translation stored', engine.get('Narration auto', 's1') === '译文A', engine.get('Narration auto', 's1'));
  check('lifecycle: rendered text updated', renderedBlocks(inst)[0] === '译文A', JSON.stringify(renderedBlocks(inst)));
  const before = inst.renderCount;
  unmount(inst);
  loadSettings({ maxTextChars: 3999 });
  await settle();
  check('lifecycle: unmounted component stops re-rendering', inst.renderCount === before, inst.renderCount + '/' + before);
  loadSettings({ maxTextChars: 4000 });
}

// B) 同文不同会话同时存在，各自请求、各自显示
{
  resetNet();
  const first = mount(Wrapped, makeProps(['Same narration'], { sessionId: 's1' }));
  const second = mount(Wrapped, makeProps(['Same narration'], { sessionId: 's2' }));
  await advance(120);
  await settle();
  check('lifecycle: same text two sessions -> two requests', net.calls.length === 2, 'calls=' + net.calls.length);
  const sessions = net.calls.map((call) => call.body.sessionId).sort().join(',');
  check('lifecycle: requests carry both sessions', sessions === 's1,s2', sessions);
  for (const call of net.calls) call.resolve({ ok: true, text: '译文:' + call.body.sessionId });
  await settle();
  check('lifecycle: s1 shows its own translation', renderedBlocks(first)[0] === '译文:s1', JSON.stringify(renderedBlocks(first)));
  check('lifecycle: s2 shows its own translation', renderedBlocks(second)[0] === '译文:s2', JSON.stringify(renderedBlocks(second)));
  unmount(first); unmount(second);
}

// C) 切换渠道后旧响应不得写入新上下文
{
  resetNet();
  const inst = mount(Wrapped, makeProps(['Channel narration'], { sessionId: 's1' }));
  await advance(120);
  await settle();
  check('lifecycle: bing request started', net.calls.length === 1 && net.calls[0].body.provider === 'bing', JSON.stringify(net.calls.map((c) => c.body)));
  loadSettings({ provider: 'google' });
  await settle();
  await advance(120);
  await settle();
  check('lifecycle: google request started separately', net.calls.length === 2 && net.calls[1].body.provider === 'google', JSON.stringify(net.calls.map((c) => c.body)));
  net.calls[1]?.resolve({ ok: true, text: 'Google译文' });
  await settle();
  check('lifecycle: google translation displayed', renderedBlocks(inst)[0] === 'Google译文', JSON.stringify(renderedBlocks(inst)));
  net.calls[0].resolve({ ok: true, text: 'Bing译文' });
  await settle();
  check('lifecycle: late bing response does not replace google', renderedBlocks(inst)[0] === 'Google译文', JSON.stringify(renderedBlocks(inst)));
  check('lifecycle: engine current identity still google', engine.get('Channel narration', 's1') === 'Google译文', engine.get('Channel narration', 's1'));
  unmount(inst);
  loadSettings({ provider: 'bing' });
}

// D) 取消重试等待后不得再发请求
{
  resetNet();
  const inst = mount(Wrapped, makeProps(['Cancel retry narration'], { sessionId: 's1' }));
  await advance(120);
  await settle();
  check('lifecycle: cancel test first request', net.calls.length === 1);
  net.calls[0].reject(new TypeError('Failed to fetch'));
  await settle();
  check('lifecycle: retry scheduled', engine.getStatus('Cancel retry narration', 's1') === 'retrying', engine.getStatus('Cancel retry narration', 's1'));
  unmount(inst);
  await advance(2000 + 4000 + 8000);
  await settle();
  check('lifecycle: no retry after unmount', net.calls.length === 1, 'calls=' + net.calls.length);
}

// E) 取消在途请求不记为失败
{
  resetNet();
  const inst = mount(Wrapped, makeProps(['Cancel inflight narration'], { sessionId: 's1' }));
  await advance(120);
  await settle();
  check('lifecycle: inflight request started', net.calls.length === 1);
  unmount(inst);
  await settle();
  check('lifecycle: cancelled request not failed', engine.hasFailed('Cancel inflight narration', 's1') === false);
  check('lifecycle: cancelled request no translation', engine.get('Cancel inflight narration', 's1') === undefined);
}

// F) 关闭自动翻译后仍可手动翻译
{
  resetNet();
  loadSettings({ enabled: false });
  const inst = mount(Wrapped, makeProps(['Manual narration'], { sessionId: 's1' }));
  await advance(120);
  await settle();
  check('lifecycle: auto off makes no request', net.calls.length === 0, 'calls=' + net.calls.length);
  check('lifecycle: manual button available', buttonsOf(inst).some((b) => textOf(b) === '翻译本段'), buttonsOf(inst).map(textOf).join(','));
  clickButton(inst, '翻译本段');
  await settle();
  await advance(120);
  await settle();
  check('lifecycle: manual click requests', net.calls.length === 1, 'calls=' + net.calls.length);
  net.calls[0].resolve({ ok: true, text: '手动译文' });
  await settle();
  check('lifecycle: manual translation displayed', renderedBlocks(inst)[0] === '手动译文', JSON.stringify(renderedBlocks(inst)));
  unmount(inst);
}

// F2) 手动许可不跨正文节点；切换会话后重置
{
  resetNet();
  loadSettings({ enabled: false });
  const first = mount(Wrapped, makeProps(['Node one text'], { sessionId: 's1' }));
  const second = mount(Wrapped, makeProps(['Node two text'], { sessionId: 's1' }));
  await settle();
  clickButton(first, '翻译本段');
  await settle();
  await advance(120);
  await settle();
  check('lifecycle: manual permission scoped to one node', net.calls.length === 1 && net.calls[0]?.body?.text === 'Node one text', JSON.stringify(net.calls.map((c) => c.body)));
  net.calls[0]?.resolve({ ok: true, text: '节点一译文' });
  await settle();
  first.props = { ...first.props, sessionId: 's2' };
  renderInstance(first);
  await settle();
  await advance(120);
  await settle();
  check('lifecycle: manual permission resets on session switch', net.calls.length === 1, 'calls=' + net.calls.length);
  check('lifecycle: switched session offers manual entry again', buttonsOf(first).some((b) => textOf(b) === '翻译本段'), buttonsOf(first).map(textOf).join(','));
  check('lifecycle: other node never auto-requested', second !== first && net.calls.every((c) => c.body.text !== 'Node two text'));
  unmount(first); unmount(second);
}

// F3) 已知配置的服务不可用时仍保留手动入口
{
  resetNet();
  loadSettings({ enabled: true, provider: 'bing', available: false });
  const inst = mount(Wrapped, makeProps(['Unavailable but manual'], { sessionId: 's1' }));
  await settle();
  await advance(120);
  await settle();
  check('lifecycle: unavailable service no auto request', net.calls.length === 0, 'calls=' + net.calls.length);
  check('lifecycle: unavailable service keeps manual entry', buttonsOf(inst).some((b) => textOf(b) === '翻译本段'), buttonsOf(inst).map(textOf).join(','));
  clickButton(inst, '翻译本段');
  await settle();
  await advance(120);
  await settle();
  check('lifecycle: unavailable service manual request', net.calls.length === 1, 'calls=' + net.calls.length);
  net.calls[0]?.resolve({ ok: true, text: '不可用服务手动译文' });
  await settle();
  check('lifecycle: unavailable manual translation shown', renderedBlocks(inst)[0] === '不可用服务手动译文', JSON.stringify(renderedBlocks(inst)));
  unmount(inst);
}

// F4) 手动许可按渠道与实际语言限定：切到模型渠道后不得自动重发未知答复
{
  resetNet();
  loadSettings({ enabled: false, provider: 'bing' });
  const inst = mount(Wrapped, makeProps(['Channel manual text'], { sessionId: 's1', spec: { answerStep: null } }));
  await settle();
  clickButton(inst, '翻译本段');
  await settle();
  await advance(120);
  await settle();
  check('lifecycle: manual bing request sent', net.calls.length === 1 && net.calls[0]?.body?.provider === 'bing', JSON.stringify(net.calls.map((c) => c.body)));
  net.calls[0]?.resolve({ ok: true, text: 'Bing 手动译文' });
  await settle();
  loadSettings({ enabled: false, provider: 'llm' });
  await settle();
  await advance(120);
  await settle();
  check('lifecycle: llm switch does not re-send unknown answer', net.calls.length === 1, 'calls=' + net.calls.length);
  check('lifecycle: llm switch shows manual entry again', buttonsOf(inst).some((b) => textOf(b) === '翻译本段'), buttonsOf(inst).map(textOf).join(','));
  const llmClicked = clickButtonSafe(inst, '翻译本段');
  await settle();
  await advance(120);
  await settle();
  check('lifecycle: llm manual entry clickable', llmClicked === true);
  check('lifecycle: llm manual explicit request', net.calls.length === 2 && net.calls[1]?.body?.provider === 'llm' && net.calls[1]?.body?.sessionId === 's1', JSON.stringify(net.calls[1]?.body));
  net.calls[1]?.resolve({ ok: true, text: '模型手动译文' });
  await settle();
  context.navigator.language = 'en-US';
  loadSettings({ enabled: false, provider: 'llm', targetLanguage: 'auto' });
  await settle();
  await advance(120);
  await settle();
  check('lifecycle: actual language switch clears manual permit', net.calls.length === 2, 'calls=' + net.calls.length);
  const languageLabels = buttonsOf(inst).map(textOf);
  check('lifecycle: language switch shows manual entry', languageLabels.includes('翻译本段') || languageLabels.includes('Translate this step'), languageLabels.join(','));
  context.navigator.language = 'zh-CN';
  unmount(inst);
}

// F5) 取消后的迟到响应不得写入缓存
{
  resetNet();
  loadSettings({ enabled: true, provider: 'bing' });
  net.ignoreAbort = true;
  const inst = mount(Wrapped, makeProps(['Late abort text'], { sessionId: 's1' }));
  await advance(120);
  await settle();
  check('lifecycle: late abort request started', net.calls.length === 1);
  unmount(inst);
  await settle();
  net.calls[0]?.resolve({ ok: true, text: '迟到译文' });
  await settle();
  check('lifecycle: late abort response ignored', engine.get('Late abort text', 's1') === undefined, engine.get('Late abort text', 's1'));
  net.ignoreAbort = false;
}

// F6) 手动 400 永久失败：重渲染不得自动重发，只有点“重试”才重置
{
  resetNet();
  loadSettings({ enabled: false });
  const inst = mount(Wrapped, makeProps(['Manual 400 text'], { sessionId: 's1' }));
  await settle();
  clickButton(inst, '翻译本段');
  await settle();
  await advance(120);
  await settle();
  check('lifecycle: manual 400 first attempt', net.calls.length === 1, 'calls=' + net.calls.length);
  net.calls[0]?.resolve({ ok: false, error: 'translation failed: TRANSLATION_HTTP_ERROR', code: 'TRANSLATION_HTTP_ERROR', upstreamStatus: 400 }, 502);
  await settle();
  check('lifecycle: manual 400 exhausted', engine.getStatus('Manual 400 text', 's1') === 'exhausted', engine.getStatus('Manual 400 text', 's1'));
  for (let i = 0; i < 6; i += 1) { await advance(120); await settle(); }
  check('lifecycle: manual 400 stays single attempt after rerenders', net.calls.length === 1, 'calls=' + net.calls.length);
  check('lifecycle: manual 400 retry button shown', buttonsOf(inst).some((b) => textOf(b) === '重试'), buttonsOf(inst).map(textOf).join(','));
  const retry400 = clickButtonSafe(inst, '重试');
  await settle();
  await advance(120);
  await settle();
  check('lifecycle: manual 400 retry clickable', retry400 === true);
  check('lifecycle: explicit retry resets manual 400', net.calls.length === 2, 'calls=' + net.calls.length);
  net.calls[1]?.resolve({ ok: true, text: '重试成功' });
  await settle();
  check('lifecycle: explicit retry renders translation', renderedBlocks(inst)[0] === '重试成功', JSON.stringify(renderedBlocks(inst)));
  unmount(inst);
}

// F7) 手动持续超时：最多 1+3 次，重渲染不得再开新周期
{
  resetNet();
  loadSettings({ enabled: false });
  const inst = mount(Wrapped, makeProps(['Manual timeout text'], { sessionId: 's1' }));
  await settle();
  clickButton(inst, '翻译本段');
  await settle();
  await advance(120);
  await settle();
  check('lifecycle: manual timeout first attempt', net.calls.length === 1, 'calls=' + net.calls.length);
  for (let i = 0; i < 4; i += 1) {
    net.calls.at(-1)?.reject(abortError());
    await settle();
    if (i < 3) {
      await advance([2000, 4000, 8000][i]);
      await settle();
    }
  }
  check('lifecycle: manual timeout four attempts total', net.calls.length === 4, 'calls=' + net.calls.length);
  check('lifecycle: manual timeout exhausted', engine.getStatus('Manual timeout text', 's1') === 'exhausted', engine.getStatus('Manual timeout text', 's1'));
  for (let i = 0; i < 6; i += 1) { await advance(120); await settle(); }
  check('lifecycle: manual timeout no extra cycle after rerenders', net.calls.length === 4, 'calls=' + net.calls.length);
  const retryTimeout = clickButtonSafe(inst, '重试');
  await settle();
  await advance(120);
  await settle();
  check('lifecycle: manual timeout retry clickable', retryTimeout === true);
  check('lifecycle: explicit retry after timeout starts', net.calls.length === 5, 'calls=' + net.calls.length);
  net.calls[4]?.resolve({ ok: true, text: '超时重试成功' });
  await settle();
  check('lifecycle: timeout retry renders', renderedBlocks(inst)[0] === '超时重试成功', JSON.stringify(renderedBlocks(inst)));
  unmount(inst);
}

// F8) data.step / answerStep 必须是明确数字；真实 status=settled 支持
{
  resetNet();
  loadSettings({ enabled: true });
  const settled = mount(Wrapped, makeProps(['Settled numeric text'], { sessionId: 's1', step: 1, spec: { answerStep: 2 }, status: 'settled' }));
  await advance(120);
  await settle();
  check('lifecycle: status settled auto translates', net.calls.length === 1, 'calls=' + net.calls.length);
  net.calls[0]?.resolve({ ok: true, text: 'settled 译文' });
  await settle();
  check('lifecycle: settled translation rendered', renderedBlocks(settled)[0] === 'settled 译文', JSON.stringify(renderedBlocks(settled)));
  unmount(settled);

  resetNet();
  loadSettings({ enabled: true });
  const stringStep = mount(Wrapped, makeProps(['String step text'], { sessionId: 's1', step: '1', spec: { answerStep: 2 }, status: 'settled' }));
  await advance(120);
  await settle();
  check('lifecycle: string data.step is manual only', net.calls.length === 0, 'calls=' + net.calls.length);
  check('lifecycle: string data.step manual entry', buttonsOf(stringStep).some((b) => textOf(b) === '翻译本段'));
  unmount(stringStep);

  resetNet();
  loadSettings({ enabled: true });
  const stringAnswer = mount(Wrapped, makeProps(['String answer text'], { sessionId: 's1', step: 1, spec: { answerStep: '2' }, status: 'settled' }));
  await advance(120);
  await settle();
  check('lifecycle: string answerStep is manual only', net.calls.length === 0, 'calls=' + net.calls.length);
  check('lifecycle: string answerStep manual entry', buttonsOf(stringAnswer).some((b) => textOf(b) === '翻译本段'));
  unmount(stringAnswer);
}

// G) 未知 answerStep（null）只给手动入口
{
  resetNet();
  loadSettings({ enabled: true });
  const inst = mount(Wrapped, makeProps(['Unknown step narration'], { sessionId: 's1', spec: { answerStep: null } }));
  await advance(120);
  await settle();
  check('lifecycle: unknown answerStep no auto request', net.calls.length === 0, 'calls=' + net.calls.length);
  check('lifecycle: unknown answerStep manual entry', buttonsOf(inst).some((b) => textOf(b) === '翻译本段'));
  unmount(inst);
}

// H) 缺失结构信号只给手动入口
{
  resetNet();
  const inst = mount(Wrapped, makeProps(['Missing spec narration'], { sessionId: 's1', spec: null }));
  await advance(120);
  await settle();
  check('lifecycle: missing spec no auto request', net.calls.length === 0, 'calls=' + net.calls.length);
  check('lifecycle: missing spec manual entry', buttonsOf(inst).some((b) => textOf(b) === '翻译本段'));
  unmount(inst);
}

// I) 最终回答只给手动入口
{
  resetNet();
  const inst = mount(Wrapped, makeProps(['Final answer narration'], { sessionId: 's1', spec: { answerStep: 1 }, step: 1 }));
  await advance(120);
  await settle();
  check('lifecycle: final answer no auto request', net.calls.length === 0, 'calls=' + net.calls.length);
  check('lifecycle: final answer manual entry', buttonsOf(inst).some((b) => textOf(b) === '翻译本段'));
  unmount(inst);
}

// J) 运行中的步骤只给手动入口
{
  resetNet();
  const inst = mount(Wrapped, makeProps(['Running narration'], { sessionId: 's1', status: 'running' }));
  await advance(120);
  await settle();
  check('lifecycle: running step no auto request', net.calls.length === 0, 'calls=' + net.calls.length);
  check('lifecycle: running step manual entry', buttonsOf(inst).some((b) => textOf(b) === '翻译本段'));
  unmount(inst);
}

// K) 运行中关闭自动翻译后，等待中的自动重试不得继续外发
{
  resetNet();
  loadSettings({ enabled: true });
  const inst = mount(Wrapped, makeProps(['Disable retry narration'], { sessionId: 's1' }));
  await advance(120);
  await settle();
  net.calls[0].reject(new TypeError('Failed to fetch'));
  await settle();
  check('lifecycle: retry pending before disable', engine.getStatus('Disable retry narration', 's1') === 'retrying', engine.getStatus('Disable retry narration', 's1'));
  loadSettings({ enabled: false });
  await settle();
  await advance(2000);
  await settle();
  check('lifecycle: disabled auto stops pending retry', net.calls.length === 1, 'calls=' + net.calls.length);
  unmount(inst);
}

for (const inst of instances.slice()) unmount(inst);
console.log(failures === 0 ? '\nALL CLIENT LIFECYCLE CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
