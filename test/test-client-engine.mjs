// Client engine harness: evaluates the real lib/client.js in a VM with stubs,
// exposes the internal engine, and drives identity, retry, cancellation and
// concurrency behaviour with synthetic requests only.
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

// --- controllable fake timers: debounce/retry fire only when advanced ---
let now = 0;
let timerSeq = 0;
const timerMap = new Map();
function fakeSetTimeout(fn, ms) {
  const id = ++timerSeq;
  timerMap.set(id, { id, fn, at: now + ms, ms });
  return id;
}
function fakeClearTimeout(id) { timerMap.delete(id); }
async function settle() {
  for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r));
}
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

// --- fetch stub: default success; handlers can throw or return synthetic bodies ---
const makeResponse = (json, status = 200) => ({ status, json: async () => json });
const fetchState = {
  calls: 0,
  bodies: [],
  manual: false,
  ignoreAbort: false,
  pending: [],
  active: 0,
  maxActive: 0,
  handler: async () => makeResponse({ ok: true, text: '译文' }),
};
async function fakeFetch(_url, init) {
  let body = null;
  try { body = JSON.parse(init.body); } catch { body = null; }
  fetchState.calls += 1;
  fetchState.bodies.push(body);
  if (String(_url).endsWith('/state')) throw new TypeError('state unavailable in engine test');
  if (fetchState.manual) {
    let rec = null;
    const promise = new Promise((resolve, reject) => {
      const finish = (fn, value) => {
        if (rec.done) return;
        rec.done = true;
        fetchState.active -= 1;
        fn(value);
      };
      rec = {
        body,
        signal: init.signal,
        done: false,
        resolve: (json, status = 200) => finish(resolve, makeResponse(json, status)),
        reject: (error) => finish(reject, error),
      };
      fetchState.active += 1;
      fetchState.maxActive = Math.max(fetchState.maxActive, fetchState.active);
      fetchState.pending.push(rec);
      if (init.signal && !fetchState.ignoreAbort) {
        init.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          rec.reject(error);
        }, { once: true });
      }
    });
    return promise;
  }
  return fetchState.handler(body, fetchState.calls - 1);
}
function resetFetch() {
  fetchState.calls = 0;
  fetchState.bodies = [];
  fetchState.manual = false;
  fetchState.ignoreAbort = false;
  fetchState.pending = [];
  fetchState.active = 0;
  fetchState.maxActive = 0;
  fetchState.handler = async () => makeResponse({ ok: true, text: '译文' });
}
const okText = (text) => async () => makeResponse({ ok: true, text });
const httpError = (status, code = 'TRANSLATION_HTTP_ERROR') => async () => makeResponse({
  ok: false,
  error: `translation failed: ${code}`,
  code,
  ...(status == null ? {} : { upstreamStatus: status }),
}, 502);

// --- React stub (client module loads, no component renders here) ---
const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  Fragment: Symbol('Fragment'),
  useState: (v) => [v, () => {}],
  useMemo: (fn) => fn(),
  useEffect: () => {},
  useSyncExternalStore: () => 0,
};

const navigatorStub = { language: 'zh-CN' };
let captured = null;
const context = {
  console,
  AbortController,
  fetch: fakeFetch,
  setTimeout: fakeSetTimeout,
  clearTimeout: fakeClearTimeout,
  navigator: navigatorStub,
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

console.log('engine surface:', Object.keys(engine).join(', '));

// 0) settings are not loaded before /state: auto path must never send.
{
  check('surface: identity available', typeof engine.identity === 'function');
  check('surface: inspect available', typeof engine.inspect === 'function');
  check('settings: not ready before load', engine.getSettings().ready === false, JSON.stringify(engine.getSettings()));
  resetFetch();
  engine.request('Before settings', 's1', signal);
  await advance(120);
  await settle();
  check('pre-settings: auto request not sent', fetchState.calls === 0, 'calls=' + fetchState.calls);
  engine.setSettings({ ok: true });
  engine.setSettings({ error: 'state failed' });
  engine.setSettings({ ready: true });
  engine.setSettings({ status: 'settled' });
  check('non-config JSON never enables defaults', engine.getSettings().ready === false && engine.getSettings().provider === 'bing', JSON.stringify(engine.getSettings()));
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  check('settings: ready after explicit load', engine.getSettings().ready === true);
  engine.setSettings({ enabled: true, provider: 'google', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 }, { initial: true });
  check('initial /state late response ignored', engine.getSettings().provider === 'google', JSON.stringify(engine.getSettings()));
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
}

// 0b) an already-aborted signal must not schedule anything
{
  resetFetch();
  const aborted = new AbortController();
  aborted.abort();
  engine.request('Aborted signal text', 's1', aborted.signal);
  await advance(120);
  await settle();
  check('aborted signal: no request scheduled', fetchState.calls === 0, 'calls=' + fetchState.calls);
}

// 1) retryable failure -> 3 auto retries -> exhausted
{
  resetFetch();
  fetchState.handler = async () => { throw new TypeError('Failed to fetch'); };
  const seen = [];
  engine.subscribe(() => seen.push(engine.getStatus('Hello world', 's1')));
  engine.request('Hello world', 's1', signal);
  await advance(120);
  await advance(2000);
  await advance(4000);
  await advance(8000);
  await settle();
  check('retryable: reaches exhausted', engine.getStatus('Hello world', 's1') === 'exhausted');
  check('retryable: 4 fetch calls (1 + 3 retries)', fetchState.calls === 4, 'calls=' + fetchState.calls);
  check('retryable: hasFailed true', engine.hasFailed('Hello world', 's1') === true);
  check('retryable: retry counter reset after exhaustion', engine.getRetryCount('Hello world', 's1') === 0);
  check('retryable: saw retrying state', seen.includes('retrying'), JSON.stringify(seen.slice(0, 12)));
}

// 2) manual retry after recovery
{
  resetFetch();
  fetchState.handler = okText('译文');
  engine.retry(['Hello world'], signal, 's1');
  await settle();
  check('recovery: manual retry succeeds', engine.get('Hello world', 's1') === '译文');
  check('recovery: status idle', engine.getStatus('Hello world', 's1') === 'idle');
  check('recovery: hasFailed false', engine.hasFailed('Hello world', 's1') === false);
  check('recovery: 1 fetch call', fetchState.calls === 1, 'calls=' + fetchState.calls);
}

// 3) non-retryable error -> no auto retry
{
  resetFetch();
  fetchState.handler = httpError(400);
  engine.request('Second text here', 's1', signal);
  await advance(120);
  await settle();
  check('non-retryable: exhausted', engine.getStatus('Second text here', 's1') === 'exhausted');
  check('non-retryable: exactly 1 fetch call', fetchState.calls === 1, 'calls=' + fetchState.calls);
}

// 4) AbortError (client timeout) is retryable
{
  resetFetch();
  fetchState.handler = async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; };
  engine.request('Third text here', 's1', signal);
  await advance(120);
  await advance(2000);
  await advance(4000);
  await advance(8000);
  await settle();
  check('abort: reaches exhausted', engine.getStatus('Third text here', 's1') === 'exhausted');
  check('abort: 4 fetch calls', fetchState.calls === 4, 'calls=' + fetchState.calls);
}

// 5) service unavailable: auto path skips, forced manual path attempts
{
  resetFetch();
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: false, maxTextChars: 4000 });
  fetchState.handler = okText('译文');
  engine.request('Fourth text here', 's1', signal);
  await advance(120);
  check('unavailable: auto path makes no request', fetchState.calls === 0, 'calls=' + fetchState.calls);
  engine.request('Fourth text here', 's1', signal, true);
  await advance(120);
  await settle();
  check('unavailable: forced manual path translates', engine.get('Fourth text here', 's1') === '译文');
}

// 6) manual retry keeps the item's session instead of a global last session
{
  resetFetch();
  engine.setSettings({ enabled: true, provider: 'llm', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  fetchState.handler = httpError(null, 'TRANSLATION_SESSION_REQUIRED');
  engine.request('Paid channel text', 's1', signal);
  await advance(120);
  await settle();
  check('llm: initial request used s1', fetchState.bodies[0]?.sessionId === 's1', JSON.stringify(fetchState.bodies[0]));
  check('llm: request used llm provider', fetchState.bodies[0]?.provider === 'llm', JSON.stringify(fetchState.bodies[0]));
  fetchState.handler = okText('付费译文');
  engine.rememberSession('some-other-session');
  engine.retry(['Paid channel text'], signal, 's1');
  await settle();
  check('llm: manual retry keeps s1', fetchState.bodies.at(-1)?.sessionId === 's1', JSON.stringify(fetchState.bodies.at(-1)));
  check('llm: manual retry succeeded', engine.get('Paid channel text', 's1') === '付费译文');
}

// 7) HTTP 429 / 5xx -> limited auto retry; 400 and wrapped 502 -> no retry
{
  resetFetch();
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  let n = 0;
  fetchState.handler = async () => (n++ === 0 ? httpError(503)() : makeResponse({ ok: true, text: '译文503' }));
  engine.request('HTTP retry 503', 's1', signal);
  await advance(120);
  await settle();
  check('http 503: first attempt failed into retrying', engine.getStatus('HTTP retry 503', 's1') === 'retrying', engine.getStatus('HTTP retry 503', 's1'));
  await advance(2000);
  await settle();
  check('http 503: retried and succeeded', engine.get('HTTP retry 503', 's1') === '译文503');
  check('http 503: 2 fetch calls', fetchState.calls === 2, 'calls=' + fetchState.calls);

  resetFetch();
  n = 0;
  fetchState.handler = async () => (n++ === 0 ? httpError(429)() : makeResponse({ ok: true, text: '译文429' }));
  engine.request('HTTP retry 429', 's1', signal);
  await advance(120);
  await settle();
  await advance(2000);
  await settle();
  check('http 429: retried and succeeded', engine.get('HTTP retry 429', 's1') === '译文429');
  check('http 429: 2 fetch calls', fetchState.calls === 2, 'calls=' + fetchState.calls);

  resetFetch();
  fetchState.handler = httpError(400);
  engine.request('HTTP 400 text', 's1', signal);
  await advance(120);
  await settle();
  check('http 400: not retried', fetchState.calls === 1, 'calls=' + fetchState.calls);

  resetFetch();
  fetchState.handler = httpError(null);
  engine.request('Wrapped 502 text', 's1', signal);
  await advance(120);
  await settle();
  check('wrapped 502 without upstreamStatus: not retried', fetchState.calls === 1, 'calls=' + fetchState.calls);
  check('wrapped 502 without upstreamStatus: exhausted', engine.getStatus('Wrapped 502 text', 's1') === 'exhausted');
}

// 6b) a force (manual) request after exhaustion must not start another attempt
{
  resetFetch();
  engine.setSettings({ enabled: false, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  fetchState.handler = httpError(400);
  engine.request('Exhausted manual text', 's1', signal, true);
  await advance(120);
  await settle();
  check('manual exhausted: one attempt', fetchState.calls === 1 && engine.getStatus('Exhausted manual text', 's1') === 'exhausted', 'calls=' + fetchState.calls + ' status=' + engine.getStatus('Exhausted manual text', 's1'));
  for (let i = 0; i < 5; i += 1) {
    engine.request('Exhausted manual text', 's1', signal, true);
    await advance(120);
    await settle();
  }
  check('manual exhausted: rerenders keep one attempt', fetchState.calls === 1, 'calls=' + fetchState.calls);
  fetchState.handler = okText('手动重试译文');
  engine.retry(['Exhausted manual text'], signal, 's1');
  await settle();
  check('manual exhausted: explicit retry runs', fetchState.calls === 2, 'calls=' + fetchState.calls);
  check('manual exhausted: retry translation', engine.get('Exhausted manual text', 's1') === '手动重试译文', engine.get('Exhausted manual text', 's1'));
}

// 8) same text in two sessions is two independent translations
{
  resetFetch();
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  fetchState.handler = async (body) => makeResponse({ ok: true, text: '译文:' + (body.sessionId || 'none') });
  engine.request('Same sentence', 's1', signal);
  await advance(120);
  await settle();
  engine.request('Same sentence', 's2', signal);
  await advance(120);
  await settle();
  check('sessions: two fetches for same text', fetchState.calls === 2, 'calls=' + fetchState.calls);
  check('sessions: s1 translation independent', engine.get('Same sentence', 's1') === '译文:s1', engine.get('Same sentence', 's1'));
  check('sessions: s2 translation independent', engine.get('Same sentence', 's2') === '译文:s2', engine.get('Same sentence', 's2'));
}

// 9) provider switch cannot reuse the old channel's translation
{
  resetFetch();
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  fetchState.handler = async (body) => makeResponse({ ok: true, text: '译文:' + body.provider });
  engine.request('Channel sentence', 's1', signal);
  await advance(120);
  await settle();
  check('provider: bing translation cached', engine.get('Channel sentence', 's1') === '译文:bing', engine.get('Channel sentence', 's1'));
  engine.setSettings({ enabled: true, provider: 'google', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  check('provider: old translation hidden after switch', engine.get('Channel sentence', 's1') === undefined, engine.get('Channel sentence', 's1'));
  engine.request('Channel sentence', 's1', signal);
  await advance(120);
  await settle();
  check('provider: new channel fetched', fetchState.calls === 2, 'calls=' + fetchState.calls);
  check('provider: request used google', fetchState.bodies.at(-1)?.provider === 'google', JSON.stringify(fetchState.bodies.at(-1)));
  check('provider: google translation shown', engine.get('Channel sentence', 's1') === '译文:google', engine.get('Channel sentence', 's1'));
}

// 10) target language auto resolves per request and is part of the identity
{
  resetFetch();
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  fetchState.handler = async (body) => makeResponse({ ok: true, text: '译文:' + body.targetLanguage });
  engine.request('Language sentence', 's1', signal);
  await advance(120);
  await settle();
  check('language: zh translation cached', engine.get('Language sentence', 's1') === '译文:zh', engine.get('Language sentence', 's1'));
  navigatorStub.language = 'en-US';
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'auto', available: true, maxTextChars: 4000 });
  check('language: auto does not reuse zh cache', engine.get('Language sentence', 's1') === undefined, engine.get('Language sentence', 's1'));
  engine.request('Language sentence', 's1', signal);
  await advance(120);
  await settle();
  check('language: auto resolved to en', fetchState.bodies.at(-1)?.targetLanguage === 'en', JSON.stringify(fetchState.bodies.at(-1)));
  check('language: en translation shown', engine.get('Language sentence', 's1') === '译文:en', engine.get('Language sentence', 's1'));
  navigatorStub.language = 'zh-CN';
}

// 11) protected placeholders round-trip, and a lost placeholder fails safely
{
  resetFetch();
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  const protectedText = 'See `const x = 1` and https://example.com/a.js now';
  fetchState.handler = async (body) => makeResponse({ ok: true, text: body.text });
  engine.request(protectedText, 's1', signal);
  await advance(120);
  await settle();
  check('placeholder: masked before send', typeof fetchState.bodies[0]?.text === 'string' && fetchState.bodies[0].text.includes('AATZ0ZQ') && !fetchState.bodies[0].text.includes('const x'), fetchState.bodies[0]?.text);
  check('placeholder: restored exactly', engine.get(protectedText, 's1') === protectedText, engine.get(protectedText, 's1'));

  resetFetch();
  fetchState.handler = async () => makeResponse({ ok: true, text: '译文丢失占位符' });
  const brokenText = 'Check `broken.js` now';
  engine.request(brokenText, 's1', signal);
  await advance(120);
  await settle();
  check('placeholder: lost token fails safely', engine.hasFailed(brokenText, 's1') === true);
  check('placeholder: lost token shows no partial text', engine.get(brokenText, 's1') === undefined);
}

// 11b) manual retry clears a pending debounce and never leaves a stuck job
{
  resetFetch();
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  fetchState.handler = okText('去抖译文');
  engine.request('Debounce retry text', 's1', signal);
  await advance(60);
  engine.retry(['Debounce retry text'], signal, 's1');
  await settle();
  check('retry debounce: single fetch', fetchState.calls === 1, 'calls=' + fetchState.calls);
  check('retry debounce: translated', engine.get('Debounce retry text', 's1') === '去抖译文', engine.get('Debounce retry text', 's1'));
  await advance(200);
  await settle();
  check('retry debounce: old timer cleared', fetchState.calls === 1, 'calls=' + fetchState.calls);
  check('retry debounce: not stuck', engine.getStatus('Debounce retry text', 's1') === 'idle', engine.getStatus('Debounce retry text', 's1'));
}

// 11c) re-request while backing off must not restart the 120ms debounce or reset retries
{
  resetFetch();
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  fetchState.handler = async () => { throw new TypeError('Failed to fetch'); };
  const again = () => engine.request('Backoff text', 's1', signal);
  again();
  await advance(120);
  await settle();
  check('backoff: first failure starts retrying', engine.getStatus('Backoff text', 's1') === 'retrying', engine.getStatus('Backoff text', 's1'));
  check('backoff: retry count 1', engine.getRetryCount('Backoff text', 's1') === 1, String(engine.getRetryCount('Backoff text', 's1')));
  for (let i = 0; i < 5; i += 1) { again(); await advance(120); }
  await settle();
  check('backoff: re-request makes no extra call', fetchState.calls === 1, 'calls=' + fetchState.calls);
  await advance(2000);
  for (let i = 0; i < 5; i += 1) { again(); await advance(120); }
  await settle();
  check('backoff: retry count not reset', engine.getRetryCount('Backoff text', 's1') === 2, String(engine.getRetryCount('Backoff text', 's1')));
  await advance(3000);
  again();
  await advance(120);
  await advance(8000);
  await settle();
  check('backoff: max 4 requests total', fetchState.calls === 4, 'calls=' + fetchState.calls);
  check('backoff: ends exhausted', engine.getStatus('Backoff text', 's1') === 'exhausted', engine.getStatus('Backoff text', 's1'));
}

// 11d) cancel then immediately re-request the same identity: stale response must not clobber the new task
{
  resetFetch();
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  fetchState.manual = true;
  fetchState.ignoreAbort = true;
  const firstOwner = new AbortController();
  engine.request('Race text', 's1', firstOwner.signal);
  await advance(120);
  await settle();
  check('race: first task in flight', fetchState.calls === 1 && fetchState.active === 1, 'calls=' + fetchState.calls + ' active=' + fetchState.active);
  firstOwner.abort();
  await settle();
  const secondOwner = new AbortController();
  engine.retry(['Race text'], secondOwner.signal, 's1');
  await settle();
  check('race: new task started immediately', fetchState.calls === 2 && engine.getStatus('Race text', 's1') === 'translating', 'calls=' + fetchState.calls + ' status=' + engine.getStatus('Race text', 's1'));
  fetchState.pending[0].resolve({ ok: true, text: 'OLD' });
  await settle();
  check('race: stale response not cached', engine.get('Race text', 's1') === undefined, engine.get('Race text', 's1'));
  check('race: new task still translating', engine.getStatus('Race text', 's1') === 'translating', engine.getStatus('Race text', 's1'));
  fetchState.pending[1].resolve({ ok: true, text: 'NEW' });
  await settle();
  check('race: new response wins', engine.get('Race text', 's1') === 'NEW', engine.get('Race text', 's1'));
  secondOwner.abort();
  await settle();
}

// 11d2) stale task's final cleanup must not remove the new task's controller
{
  resetFetch();
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  fetchState.manual = true;
  fetchState.ignoreAbort = true;
  const firstOwner = new AbortController();
  engine.request('Race controller text', 's1', firstOwner.signal);
  await advance(120);
  await settle();
  firstOwner.abort();
  await settle();
  const secondOwner = new AbortController();
  engine.retry(['Race controller text'], secondOwner.signal, 's1');
  await settle();
  fetchState.pending[0].resolve({ ok: true, text: 'OLD' });
  await settle();
  check('race controller: new task still in flight', fetchState.pending[1].signal && !fetchState.pending[1].signal.aborted);
  secondOwner.abort();
  await settle();
  check('race controller: new task aborted by its owner', fetchState.pending[1].signal.aborted === true);
  check('race controller: no stale translation', engine.get('Race controller text', 's1') === undefined, engine.get('Race controller text', 's1'));
  fetchState.pending[1].resolve({ ok: true, text: 'LATE' });
  await settle();
}

// 11e) disabling auto must also cancel queued work, not just retry timers
{
  resetFetch();
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  fetchState.manual = true;
  const queued = ['Queue one', 'Queue two', 'Queue three', 'Queue four'];
  for (const text of queued) engine.request(text, 's1', signal);
  await advance(120);
  await settle();
  check('queue: first wave is 3', fetchState.calls === 3 && fetchState.active === 3, 'calls=' + fetchState.calls + ' active=' + fetchState.active);
  engine.setSettings({ enabled: false, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  await settle();
  check('queue: disabling auto cancels queued task', fetchState.calls === 3, 'calls=' + fetchState.calls);
  check('queue: in-flight tasks aborted', fetchState.active === 0, 'active=' + fetchState.active);
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  engine.request('Queue four', 's1', signal);
  await advance(120);
  await settle();
  check('queue: re-enabled task can run', fetchState.calls === 4 && fetchState.active === 1, 'calls=' + fetchState.calls + ' active=' + fetchState.active);
  fetchState.pending.at(-1).resolve({ ok: true, text: '四号' });
  await settle();
  check('queue: re-enabled task completes', engine.get('Queue four', 's1') === '四号', engine.get('Queue four', 's1'));
}

// 12) cancellation during retry backoff never retries
{
  resetFetch();
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  fetchState.handler = async () => { throw new TypeError('Failed to fetch'); };
  const owner = new AbortController();
  engine.request('Cancel retry text', 's1', owner.signal);
  await advance(120);
  await settle();
  check('cancel: retry scheduled', engine.getStatus('Cancel retry text', 's1') === 'retrying', engine.getStatus('Cancel retry text', 's1'));
  owner.abort();
  await advance(2000 + 4000 + 8000);
  await settle();
  check('cancel: no retry request after abort', fetchState.calls === 1, 'calls=' + fetchState.calls);
  check('cancel: no failure recorded', engine.hasFailed('Cancel retry text', 's1') === false);
}

// 13) auto retry shares the concurrency limit with new work
{
  resetFetch();
  engine.setSettings({ enabled: true, provider: 'bing', targetLanguage: 'zh', available: true, maxTextChars: 4000 });
  fetchState.manual = true;
  const texts = ['Concurrency one', 'Concurrency two', 'Concurrency three', 'Concurrency four', 'Concurrency five', 'Concurrency six'];
  for (const text of texts) engine.request(text, 's1', signal);
  await advance(120);
  await settle();
  check('concurrency: first wave capped at 3', fetchState.active === 3, 'active=' + fetchState.active);
  const firstWave = fetchState.pending.slice(0, 3);
  for (const call of firstWave) call.reject(new TypeError('Failed to fetch'));
  await settle();
  check('concurrency: queued work started after failures', fetchState.active === 3, 'active=' + fetchState.active);
  await advance(2000);
  await settle();
  check('concurrency: retries never exceed 3', fetchState.maxActive <= 3, 'maxActive=' + fetchState.maxActive);
  check('concurrency: retries wait for a slot', fetchState.calls === 6, 'calls=' + fetchState.calls);
  for (const call of fetchState.pending.slice()) call.resolve({ ok: true, text: '译文' });
  await settle();
  engine.dispose();
  await settle();
}

console.log(failures === 0 ? '\nALL CLIENT ENGINE CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
