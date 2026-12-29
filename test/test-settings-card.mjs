// Settings-card harness: renders the real SettingsCard with seeded hook state
// and asserts grouping, channel-specific privacy text and config persistence.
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

const fetchCalls = [];
const context = {
  console, AbortController,
  fetch: async (url, init) => {
    let body = null;
    try { body = init && init.body ? JSON.parse(init.body) : null; } catch { body = null; }
    fetchCalls.push({ url, body });
    return { status: 200, json: async () => ({ ok: true }) };
  },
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
    { kind: 'paid', providers: [{ id: 'llm', available: true }] },
  ],
};
const PROVIDERS_UNAVAILABLE = {
  available: true,
  groups: [
    { kind: 'free', providers: [{ id: 'bing', available: true }, { id: 'google', available: true }] },
    { kind: 'paid', providers: [{ id: 'llm', available: false, reason: 'unavailable' }] },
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
function noticeOf(tree) {
  const note = walk(tree).find((el) => el.props && el.props.role === 'note');
  return note ? textOf(note) : '';
}
const tick = () => new Promise((r) => setImmediate(r));

// seed order: state, providers, busy, error, testResult
let tree = render([STATE, PROVIDERS, false, '', {}]);
let all = walk(tree);
let text = textOf(tree);
check('group title free', text.includes('免费渠道'), text.slice(0, 120));
check('group title paid', text.includes('模型渠道（可能计费）'));
check('bing label', text.includes('Bing（免费匿名，默认）'));
check('google label', text.includes('Google（免费匿名）'));
check('llm label', text.includes('所选辅助模型（可能计费）'));
check('no retired provider labels', !text.includes('DeepSeek 账号') && !text.includes('DeepSeek API Key'), text.slice(0, 200));
check('free test button', text.includes('测试'));
check('paid test button', text.includes('测试（计费）'));

// A provider reported as unavailable stays visible, disabled and labelled.
const unavailableTree = render([STATE, PROVIDERS_UNAVAILABLE, false, '', {}]);
check('unavailable marker', textOf(unavailableTree).includes('不可用'));
const unavailableLlm = walk(unavailableTree).filter((e) => e.type === 'input').find((e) => e.props && e.props.value === 'llm');
check('unavailable llm radio disabled', unavailableLlm?.props?.disabled === true);
const unavailablePaidBtn = walk(unavailableTree).filter((e) => e.type === 'button').find((b) => textOf(b).includes('测试（计费）'));
check('unavailable llm test disabled', unavailablePaidBtn?.props?.disabled === true);

// paid notice only appears when a paid provider is selected
const STATE_PAID = { ...STATE, provider: 'llm' };
const paidTree = render([STATE_PAID, PROVIDERS, false, '', {}]);
check('model cost notice', textOf(paidTree).includes('模型渠道可能产生费用'), textOf(paidTree).slice(0, 160));
check('model cost notice names auxiliary model', textOf(paidTree).includes('DeepSeek Flash'), textOf(paidTree).slice(0, 240));

const inputs = all.filter((e) => e.type === 'input');
const llm = inputs.find((e) => e.props && e.props.value === 'llm');
check('llm radio enabled', llm?.props?.disabled === false);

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

// privacy text must name the actual receiver and its billing attributes
{
  const bingNotice = noticeOf(render([STATE, PROVIDERS, false, '', {}]));
  check('privacy bing: names Bing', bingNotice.includes('Bing'), bingNotice);
  check('privacy bing: free wording', bingNotice.includes('免费'), bingNotice);

  const googleNotice = noticeOf(render([{ ...STATE, provider: 'google' }, PROVIDERS, false, '', {}]));
  check('privacy google: names Google', googleNotice.includes('Google'), googleNotice);
  check('privacy google: free wording', googleNotice.includes('免费'), googleNotice);
  check('privacy google: no Bing wording', !googleNotice.includes('Bing'), googleNotice);

  const llmNotice = noticeOf(render([{ ...STATE, provider: 'llm' }, PROVIDERS, false, '', {}]));
  check('privacy llm: names DeepSeek auxiliary model', llmNotice.includes('DeepSeek 辅助模型'), llmNotice);
  check('privacy llm: default model wording', llmNotice.includes('DeepSeek Flash'), llmNotice);
  check('privacy llm: billing wording', llmNotice.includes('计费'), llmNotice);
  check('privacy llm: quota or API Key wording', llmNotice.includes('额度') && llmNotice.includes('API Key'), llmNotice);
  check('privacy llm: session wording', llmNotice.includes('活跃会话'), llmNotice);
  check('privacy llm: session log wording', llmNotice.includes('本地日志'), llmNotice);
}

// config change goes through the same /config path and updates the engine once
{
  fetchCalls.length = 0;
  tree = render([STATE, PROVIDERS, false, '', {}]);
  const googleRadio = walk(tree).filter((e) => e.type === 'input').find((e) => e.props && e.props.value === 'google');
  check('config: google radio present', !!googleRadio);
  googleRadio.props.onChange();
  await tick(); await tick(); await tick();
  const configCall = fetchCalls.filter((c) => String(c.url).endsWith('/config')).at(-1);
  check('config: posts to /config', !!configCall, JSON.stringify(fetchCalls));
  check('config: posts google', configCall?.body?.provider === 'google', JSON.stringify(configCall));
  check('config: engine settings updated', engine.getSettings().provider === 'google', JSON.stringify(engine.getSettings()));
}

console.log(failures === 0 ? '\nALL SETTINGS CARD CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
