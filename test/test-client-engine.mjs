// Client engine harness: evaluates the real lib/client.js in a VM with stubs,
// exposes the internal engine, and drives the retry state machine.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const SRC_PATH = fileURLToPath(new URL('../lib/client.js', import.meta.url));
let src = fs.readFileSync(SRC_PATH, 'utf8');
const MARK = 'const engine = createEngine();';
if (!src.includes(MARK)) { console.error('marker not found'); process.exit(2); }
src = src.replace(MARK, MARK + '\n    globalThis.__engine = engine;');

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log('  PASS  ' + name);
  else { failures += 1; console.log('  FAIL  ' + name + (detail ? ' -> ' + detail : '')); }
}

// --- fake timers: retry/debounce fire immediately, the 15s timeout never fires ---
let timerSeq = 0;
const fakeSetTimeout = (fn, ms) => {
  const id = ++timerSeq;
  if (ms === 15000) return id;              // client-side timeout: keep pending
  setImmediate(() => { try { fn(); } catch (_) {} });
  return id;
};
const fakeClearTimeout = () => {};

// --- React stub (apply() runs, but no component renders) ---
const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  Fragment: Symbol('Fragment'),
  useState: (v) => [v, () => {}],
  useMemo: (fn) => fn(),
  useEffect: () => {},
  useSyncExternalStore: () => 0,
};

const fetchState = { mode: 'fail', calls: 0, bodies: [] };
async function fakeFetch(url, init) {
  fetchState.calls += 1;
  try { fetchState.bodies.push(JSON.parse(init.body)); } catch { fetchState.bodies.push(null); }
  if (fetchState.mode === 'fail') throw new TypeError('Failed to fetch');
  if (fetchState.mode === 'invalid') return { json: async () => ({ ok: false, error: 'invalid request' }) };
  if (fetchState.mode === 'abort') { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
  return { json: async () => ({ ok: true, text: '译文' }) };
}

let captured = null;
const context = {
  console,
  AbortController,
  fetch: fakeFetch,
  setTimeout: fakeSetTimeout,
  clearTimeout: fakeClearTimeout,
  navigator: { language: 'zh-CN' },
  document: { documentElement: { lang: 'zh-CN' } },
  window: { __ModuleLoader__: { load: (def) => { captured = def; } } },
  setImmediate,
  React,
};
vm.createContext(context);
vm.runInContext(src, context, { filename: 'client.js' });

if (!captured) { console.error('module not captured'); process.exit(2); }
const module = captured.factory((name) => {
  if (name === 'react') return React;
  throw new Error('unexpected require: ' + name);
});

const slots = {
  inject: (_n, cb) => { cb(); return () => {}; },
  register: () => () => {},
  subscribe: () => () => {},
  entries: () => [],
};
module.apply({ slots, effect: (fn) => fn(), get: () => undefined });

const engine = context.__engine;
if (!engine) { console.error('engine not exposed'); process.exit(2); }

const signal = new AbortController().signal;
const waitFor = async (pred, label, ms = 3000) => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  console.log('  TIMEOUT waiting for ' + label + ' status=' + engine.getStatus('Hello world'));
  return false;
};

console.log('engine surface:', Object.keys(engine).join(', '));

// 1) retryable failure -> 3 auto retries -> exhausted
{
  fetchState.mode = 'fail'; fetchState.calls = 0;
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  const seen = [];
  engine.subscribe(() => seen.push(engine.getStatus('Hello world')));
  engine.request('Hello world', 's1', signal);
  const ok = await waitFor(() => engine.getStatus('Hello world') === 'exhausted', 'exhausted');
  check('retryable: reaches exhausted', ok);
  check('retryable: 4 fetch calls (1 + 3 retries)', fetchState.calls === 4, 'calls=' + fetchState.calls);
  check('retryable: hasFailed true', engine.hasFailed('Hello world') === true);
  check('retryable: retry counter reset after exhaustion', engine.getRetryCount('Hello world') === 0);
  check('retryable: saw retrying state', seen.includes('retrying'), JSON.stringify(seen.slice(0, 8)));
}

// 2) manual retry after recovery
{
  fetchState.mode = 'ok'; fetchState.calls = 0;
  engine.retry(['Hello world'], signal);
  const ok = await waitFor(() => engine.get('Hello world') === '译文', 'translation');
  check('recovery: manual retry succeeds', ok);
  check('recovery: status idle', engine.getStatus('Hello world') === 'idle');
  check('recovery: hasFailed false', engine.hasFailed('Hello world') === false);
  check('recovery: 1 fetch call', fetchState.calls === 1, 'calls=' + fetchState.calls);
}

// 3) non-retryable error -> no auto retry
{
  fetchState.mode = 'invalid'; fetchState.calls = 0;
  engine.request('Second text here', 's1', signal);
  const ok = await waitFor(() => engine.getStatus('Second text here') === 'exhausted', 'exhausted-2');
  check('non-retryable: exhausted', ok);
  check('non-retryable: exactly 1 fetch call', fetchState.calls === 1, 'calls=' + fetchState.calls);
}

// 4) AbortError (client timeout) is retryable
{
  fetchState.mode = 'abort'; fetchState.calls = 0;
  engine.request('Third text here', 's1', signal);
  const ok = await waitFor(() => engine.getStatus('Third text here') === 'exhausted', 'exhausted-3');
  check('abort: reaches exhausted', ok);
  check('abort: 4 fetch calls', fetchState.calls === 4, 'calls=' + fetchState.calls);
}

// 5) service unavailable: auto path skips, forced manual path attempts
{
  fetchState.mode = 'ok'; fetchState.calls = 0;
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: false, maxTextChars: 4000 });
  engine.request('Fourth text here', 's1', signal);
  await new Promise((r) => setTimeout(r, 80));
  check('unavailable: auto path makes no request', fetchState.calls === 0, 'calls=' + fetchState.calls);
  engine.request('Fourth text here', 's1', signal, true);
  const ok = await waitFor(() => engine.get('Fourth text here') === '译文', 'forced');
  check('unavailable: forced manual path translates', ok);
}

console.log(failures === 0 ? '\nALL CLIENT ENGINE CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
