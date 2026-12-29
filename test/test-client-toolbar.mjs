// Toolbar harness: renders the real WrappedAssistantView with a stub React
// and asserts the four-state labels, manual-only scope and button behaviour.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const SRC_PATH = fileURLToPath(new URL('../lib/client.js', import.meta.url));
let src = fs.readFileSync(SRC_PATH, 'utf8');
const MARK = 'const engine = createEngine();';
src = src.replace(MARK, MARK + '\n    globalThis.__engine = engine;');

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log('  PASS  ' + name);
  else { failures += 1; console.log('  FAIL  ' + name + (detail ? ' -> ' + detail : '')); }
}

// controllable timers
const queue = [];
let seq = 0;
const fakeSetTimeout = (fn, ms) => { const id = ++seq; if (ms !== 15000) queue.push({ id, fn, ms }); return id; };
const fakeClearTimeout = (id) => { const i = queue.findIndex((t) => t.id === id); if (i >= 0) queue.splice(i, 1); };
async function flush(ms) {
  const due = queue.filter((t) => t.ms <= ms);
  for (const t of due) {
    const i = queue.indexOf(t);
    if (i >= 0) queue.splice(i, 1);
    t.fn();
    await new Promise((r) => setImmediate(r));
  }
}
const tick = () => new Promise((r) => setImmediate(r));

// React stub with a per-render hook frame
let hookStates = [];
let hookIndex = 0;
function resetHooks() { hookStates = []; hookIndex = 0; }
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  Fragment: Symbol('Fragment'),
  useState: (init) => { const i = hookIndex++; if (!(i in hookStates)) hookStates[i] = init; return [hookStates[i], (v) => { hookStates[i] = v; }]; },
  useMemo: (fn) => fn(),
  useEffect: () => {},
  useSyncExternalStore: (_sub, get) => get(),
};

const fetchState = { mode: 'ok', calls: 0, bodies: [] };
async function fakeFetch(_url, init) {
  fetchState.calls += 1;
  try { fetchState.bodies.push(JSON.parse(init.body)); } catch { fetchState.bodies.push(null); }
  if (String(_url).endsWith('/state')) throw new TypeError('state unavailable in toolbar test');
  if (fetchState.mode === 'fail') throw new TypeError('Failed to fetch');
  if (fetchState.mode === 'session-required') {
    return { status: 502, json: async () => ({ ok: false, error: 'invalid translation request: TRANSLATION_SESSION_REQUIRED', code: 'TRANSLATION_SESSION_REQUIRED' }) };
  }
  return { status: 200, json: async () => ({ ok: true, text: '译文' }) };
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
mod.apply({ slots, effect: (fn) => fn(), get: () => undefined });

const engine = context.__engine;
const Wrapped = entry.component;
if (typeof Wrapped !== 'function' || Wrapped === Original) { console.error('wrapper not installed'); process.exit(2); }

function flatten(nodes, out = []) {
  for (const n of nodes) {
    if (Array.isArray(n)) flatten(n, out);
    else if (n !== null && n !== undefined && n !== false) out.push(n);
  }
  return out;
}
function textOf(el) {
  if (typeof el === 'string') return el;
  if (!el || typeof el !== 'object') return '';
  return flatten(el.children || []).map(textOf).join('');
}
function render(texts, opts = {}) {
  resetHooks();
  const spec = Object.prototype.hasOwnProperty.call(opts, 'spec') ? opts.spec : { answerStep: 2 };
  const props = {
    node: { data: { blocks: texts.map((t) => ({ kind: 'text', text: t })), step: opts.step ?? 1, status: opts.status || 'completed' } },
    turnProcess: { spec },
    sessionId: opts.sessionId || 's1',
    groupPart: opts.groupPart,
  };
  const tree = Wrapped(props);
  const kids = flatten(tree.children || []);
  const tb = kids.find((k) => k && typeof k.type === 'function' && k.type.name === 'Toolbar');
  if (!tb) return { label: '', buttons: [] };
  const div = tb.type(tb.props);
  const divKids = flatten(div.children || []);
  const span = divKids.find((k) => k && k.type === 'span');
  const buttons = divKids.filter((k) => k && k.type === 'button').map((b) => textOf(b));
  return { label: span ? textOf(span) : '', buttons, state: tb.props.state };
}
const settings = (patch = {}) => engine.setSettings({
  enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000, ...patch,
});

const A = 'Hello world';
const B = 'Second text here';

// 0) 配置尚未加载 / 加载失败：不显示手动入口，也不得按默认 Bing 外发
{
  await tick();
  check('config: starts unready', engine.getSettings().ready === false, JSON.stringify(engine.getSettings()));
  const unready = render(['Config pending text']);
  check('config: manual entry hidden before load', !unready.buttons.includes('翻译本段'), JSON.stringify(unready.buttons));
  check('config: reload action shown after failure', unready.buttons.includes('重新读取配置'), JSON.stringify(unready.buttons));
  fetchState.calls = 0;
  engine.request('Manual before config', 's1', new AbortController().signal, true);
  await flush(120);
  check('config: forced manual cannot send before load', fetchState.calls === 0, 'calls=' + fetchState.calls);
}

// A) normal translation present
settings();
fetchState.mode = 'ok';
engine.request(A, 's1', new AbortController().signal);
await flush(120);
await tick();
{
  const r = render([A]);
  check('normal: no status label', r.label === '', r.label);
  check('normal: toggle shows 查看原文', r.buttons.includes('查看原文'), JSON.stringify(r.buttons));
}

// B) retrying (1/3)
settings();
fetchState.mode = 'fail';
engine.request(B, 's1', new AbortController().signal);
await flush(120);
await tick();
{
  const r = render([B]);
  check('retrying: status label', /自动重试（1\/3）/.test(r.label), r.label);
  check('retrying: retry-now button', r.buttons.includes('立即重试'), JSON.stringify(r.buttons));
}

// C) exhausted after 3 retries
await flush(2000); await flush(4000); await flush(8000); await tick();
{
  const r = render([B]);
  check('exhausted: status label', r.label.includes('翻译失败'), r.label);
  check('exhausted: manual retry button', r.buttons.includes('重试'), JSON.stringify(r.buttons));
}

// D) toggle label not locked when one text translated and one failed
{
  const r = render([A, B]);
  check('mixed: toggle still 查看原文', r.buttons.includes('查看原文'), JSON.stringify(r.buttons));
  check('mixed: no 查看译文 lock', !r.buttons.includes('查看译文'), JSON.stringify(r.buttons));
}

// E) service unavailable
settings({ available: false });
{
  const r = render([A]);
  check('unavailable: status label', r.label.includes('服务未挂载'), r.label);
  check('unavailable: manual translate kept', r.buttons.includes('翻译本段'), JSON.stringify(r.buttons));
  check('unavailable: re-detect kept', r.buttons.includes('重新检测'), JSON.stringify(r.buttons));
}

// F) llm provider without session -> specific label + use-Bing action
settings({ provider: 'llm' });
fetchState.mode = 'session-required';
const C = 'Model channel text';
engine.request(C, 's1', new AbortController().signal);
await flush(120);
await tick();
{
  const r = render([C]);
  check('llm: specific session label', r.label.includes('模型渠道需在对话中使用'), r.label);
  check('llm: use-Bing button', r.buttons.includes('改用 Bing'), JSON.stringify(r.buttons) + ' state=' + JSON.stringify(r.state));
}

// G) unknown answerStep (null) -> manual entry only, no automatic request
settings();
{
  const r = render([A], { spec: { answerStep: null } });
  check('unknown answerStep: manual entry', r.buttons.includes('翻译本段'), JSON.stringify(r.buttons));
  check('unknown answerStep: no translation state', r.state?.status === 'idle', JSON.stringify(r.state));
}

// H) missing turn process signal -> manual entry only
{
  const r = render([A], { spec: null });
  check('missing spec: manual entry', r.buttons.includes('翻译本段'), JSON.stringify(r.buttons));
}

// I) final answer step -> manual entry only
{
  const r = render([A], { spec: { answerStep: 1 }, step: 1 });
  check('final answer: manual entry', r.buttons.includes('翻译本段'), JSON.stringify(r.buttons));
}

// J) running step -> manual entry only
{
  const r = render([A], { status: 'running' });
  check('running: manual entry', r.buttons.includes('翻译本段'), JSON.stringify(r.buttons));
}

// K) auto translation disabled -> manual entry only
settings({ enabled: false });
{
  const r = render([A]);
  check('disabled auto: manual entry', r.buttons.includes('翻译本段'), JSON.stringify(r.buttons));
}

// L) explicit completed process step -> automatic path (no manual entry)
settings();
{
  const r = render([A], { spec: { answerStep: 2 } });
  check('confirmed process step: no manual-only entry', !r.buttons.includes('翻译本段'), JSON.stringify(r.buttons));
}

// M) failure label names the selected channel
settings({ provider: 'google' });
fetchState.mode = 'fail';
const D = 'Google channel sentence';
engine.request(D, 's1', new AbortController().signal);
await flush(120); await flush(2000); await flush(4000); await flush(8000); await tick();
{
  const r = render([D]);
  check('channel hint: label names Google', r.label.includes('Google') && r.label.includes('翻译失败'), r.label);
}

console.log(failures === 0 ? '\nALL TOOLBAR CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
