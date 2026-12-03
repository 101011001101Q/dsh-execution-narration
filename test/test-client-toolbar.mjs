// Toolbar harness: renders the real WrappedAssistantView with a stub React
// and asserts the four-state labels and button behaviour.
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

const fetchState = { mode: 'ok', calls: 0 };
async function fakeFetch() {
  fetchState.calls += 1;
  if (fetchState.mode === 'fail') throw new TypeError('Failed to fetch');
  if (fetchState.mode === 'session-required') {
    return { json: async () => ({ ok: false, error: 'invalid translation request: TRANSLATION_SESSION_REQUIRED' }) };
  }
  return { json: async () => ({ ok: true, text: '译文' }) };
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
  const props = {
    node: { data: { blocks: texts.map((t) => ({ kind: 'text', text: t })), step: 1, status: 'completed' } },
    turnProcess: { spec: { answerStep: 2 } },
    sessionId: 's1',
    groupPart: undefined,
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

const A = 'Hello world';
const B = 'Second text here';

// A) normal translation present
engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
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
engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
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
engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: false, maxTextChars: 4000 });
{
  const r = render([A]);
  check('unavailable: status label', r.label.includes('服务未挂载'), r.label);
  check('unavailable: manual translate kept', r.buttons.includes('翻译本段'), JSON.stringify(r.buttons));
  check('unavailable: re-detect kept', r.buttons.includes('重新检测'), JSON.stringify(r.buttons));
}

// F) paid provider without session -> specific label + use-Bing action
{
  engine.setSettings({ enabled: true, provider: 'deepseek-account', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  fetchState.mode = 'session-required';
  const C = 'Paid channel text';
  engine.request(C, 's1', new AbortController().signal);
  await flush(120);
  await tick();
  const r = render([C]);
  check('paid: specific session label', r.label.includes('付费渠道需在对话中使用'), r.label);
  check('paid: use-Bing button', r.buttons.includes('改用 Bing'), JSON.stringify(r.buttons) + ' state=' + JSON.stringify(r.state));
}

console.log(failures === 0 ? '\nALL TOOLBAR CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
