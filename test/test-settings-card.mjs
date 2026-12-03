// Settings-card harness: renders the real SettingsCard with seeded hook state
// and asserts free/paid grouping, paid labeling and test-button gating.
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

let hookStates = [];
let hookIndex = 0;
function resetHooks(seed) { hookStates = seed ? seed.slice() : []; hookIndex = 0; }
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  Fragment: Symbol('Fragment'),
  useState: (init) => { const i = hookIndex++; if (!(i in hookStates)) hookStates[i] = init; return [hookStates[i], (v) => { hookStates[i] = v; }]; },
  useMemo: (fn) => fn(),
  useEffect: () => {},
  useSyncExternalStore: (_s, get) => get(),
};

const context = {
  console, AbortController,
  fetch: async () => ({ json: async () => ({ ok: true }) }),
  setTimeout: () => 0, clearTimeout: () => {},
  navigator: { language: 'zh-CN' }, document: { documentElement: { lang: 'zh-CN' } },
  window: { __ModuleLoader__: { load: (d) => { captured = d; } }, confirm: () => false },
  setImmediate, React,
};
let captured = null;
vm.createContext(context);
vm.runInContext(src, context, { filename: 'client.js' });

const registered = [];
const slots = {
  inject: (_n, cb) => { cb(); return () => {}; },
  register: (def, comp) => { registered.push({ def, comp }); return () => {}; },
  subscribe: () => () => {},
  entries: () => [],
};
const mod = captured.factory((name) => { if (name === 'react') return React; throw new Error(name); });
mod.apply({ slots, effect: (fn) => fn(), get: () => undefined });

const cardReg = registered.find((r) => r.def && r.def.name === 'plugins.bundle.config');
if (!cardReg) { console.error('SettingsCard not registered'); process.exit(2); }
const SettingsCard = cardReg.comp;
const engine = context.__engine;

const STATE = { enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000, paidRequiresSession: true };
const PROVIDERS = {
  available: true,
  groups: [
    { kind: 'free', providers: [{ id: 'bing', available: true }, { id: 'google', available: true }] },
    { kind: 'paid', providers: [{ id: 'deepseek-account', available: true }, { id: 'deepseek-official', available: false, reason: 'unavailable' }] },
  ],
};

function flatten(nodes, out = []) {
  for (const n of nodes) {
    if (Array.isArray(n)) flatten(n, out);
    else if (n !== null && n !== undefined && n !== false) out.push(n);
  }
  return out;
}
function walk(el, out = []) {
  if (!el || typeof el !== 'object') return out;
  out.push(el);
  for (const c of flatten(el.children || [])) walk(c, out);
  return out;
}
function textOf(el) {
  if (typeof el === 'string') return el;
  if (!el || typeof el !== 'object') return '';
  return flatten(el.children || []).map(textOf).join('');
}

function render(seed) {
  resetHooks(seed);
  return SettingsCard();
}

// seed order: state, providers, busy, error, testResult
let tree = render([STATE, PROVIDERS, false, '', {}]);
let all = walk(tree);
let text = textOf(tree);
check('group title free', text.includes('免费渠道'), text.slice(0, 120));
check('group title paid', text.includes('付费渠道'));
check('bing label', text.includes('Bing（免费匿名，默认）'));
check('account label', text.includes('DeepSeek 账号（消耗额度）'));
check('official label', text.includes('DeepSeek API Key（按 token）'));
check('free test button', text.includes('测试'));
check('paid test button', text.includes('测试（计费）'));
check('unavailable marker', text.includes('不可用'));

// paid notice only appears when a paid provider is selected
const STATE_PAID = { ...STATE, provider: 'deepseek-account' };
const paidTree = render([STATE_PAID, PROVIDERS, false, '', {}]);
check('paid cost notice', textOf(paidTree).includes('付费渠道会产生费用'), textOf(paidTree).slice(0, 160));

const inputs = all.filter((e) => e.type === 'input');
const official = inputs.find((e) => e.props && e.props.value === 'deepseek-official');
const account = inputs.find((e) => e.props && e.props.value === 'deepseek-account');
check('official radio disabled', official?.props?.disabled === true);
check('account radio enabled', account?.props?.disabled === false);

const buttons = all.filter((e) => e.type === 'button');
const paidBtn = buttons.find((b) => textOf(b).includes('测试（计费）'));
check('paid test disabled without session', paidBtn?.props?.disabled === true);

engine.rememberSession('session-1');
tree = render([STATE, PROVIDERS, false, '', {}]);
all = walk(tree);
const paidBtn2 = all.filter((e) => e.type === 'button').find((b) => textOf(b).includes('测试（计费）'));
check('paid test enabled with session', paidBtn2?.props?.disabled === false);

// selected paid provider -> notice rendered (already covered) + default provider bing selected
const bing = all.filter((e) => e.type === 'input').find((e) => e.props && e.props.value === 'bing');
check('default provider bing checked', bing?.props?.checked === true);

// loading state (no providers yet) should not crash
tree = render([null, null, false, '', {}]);
check('loading state renders', typeof textOf(tree) === 'string');

console.log(failures === 0 ? '\nALL SETTINGS CARD CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
