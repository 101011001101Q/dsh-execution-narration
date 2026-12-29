// End-to-end integration harness for the narration plugin ("联测").
//
// Loads the REAL `lib/client.js` (browser half) and the REAL `lib/index.js`
// (host half) in one process. The browser `fetch` is fully intercepted and
// dispatched to the host's registered routes in memory; the official
// translator is a synthetic in-memory object whose failures are scripted.
// No network request, no DSH process, no real session, no paid provider.
//
// The same file is used to run the original (before) copy as a baseline:
//   node test/test-integration.mjs
//   NARRATION_PLUGIN_ROOT=<before copy> node test/test-integration.mjs
//
// Timers in the browser realm are virtual, so retry/backoff assertions never
// wait in real time.

import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const PLUGIN_ROOT = process.env.NARRATION_PLUGIN_ROOT
  ? path.resolve(process.env.NARRATION_PLUGIN_ROOT)
  : fileURLToPath(new URL('..', import.meta.url));
const CLIENT_PATH = path.join(PLUGIN_ROOT, 'lib', 'client.js');
const HOST_PATH = path.join(PLUGIN_ROOT, 'lib', 'index.js');
const HERMES_STUB = path.join(PLUGIN_ROOT, 'test', 'hermes-stub');

for (const required of [CLIENT_PATH, HOST_PATH, HERMES_STUB]) {
  if (!fs.existsSync(required)) {
    console.error('missing required local file: ' + required);
    process.exit(2);
  }
}
process.env.HERMES_HOME = HERMES_STUB;

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log('  PASS  ' + name);
  else {
    failures += 1;
    console.log('  FAIL  ' + name + (detail ? ' -> ' + detail : ''));
  }
}
async function settle(rounds = 20) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

// ---------------------------------------------------------------------------
// 1. Synthetic host translator. It mimics the official service's observable
//    contract: the llm provider requires a session, HTTP failures carry the
//    official `<provider> translation failed (HTTP <status>)` message shape.
// ---------------------------------------------------------------------------
const PAID_PROVIDERS = ['llm'];
const translatorState = { queue: [], resolveCalls: [], translateCalls: [] };

function translationError(code, message, extra) {
  const error = new Error(message);
  error.name = 'TranslationError';
  error.code = code;
  return Object.assign(error, extra || {});
}

const translator = {
  maxTextChars: 4000,
  async availableProviders() {
    return ['bing', 'google', 'llm'];
  },
  resolve(request) {
    translatorState.resolveCalls.push({ ...request });
    if (PAID_PROVIDERS.includes(request.provider) && !request.sessionId) {
      throw translationError('TRANSLATION_SESSION_REQUIRED', 'paid provider requires an active session');
    }
    if (typeof request.text !== 'string' || request.text.length > translator.maxTextChars) {
      throw translationError('TRANSLATION_TEXT_LIMIT', 'text exceeds maxTextChars');
    }
    return { ...request };
  },
  async translate(spec) {
    translatorState.translateCalls.push({ ...spec });
    const step = translatorState.queue.shift();
    if (!step) return '译:' + spec.text;
    if (step.http !== undefined) {
      throw translationError('TRANSLATION_HTTP_ERROR', `${spec.provider} translation failed (HTTP ${step.http})`);
    }
    if (step.code) throw translationError(step.code, step.message || 'synthetic failure');
    if (typeof step.okText === 'string') return step.okText;
    return '译:' + spec.text;
  },
};

// ---------------------------------------------------------------------------
// 2. Real host half: apply(ctx, config) registers its four routes.
// ---------------------------------------------------------------------------
const routes = [];
const hostConfig = { enabled: true, provider: 'bing', targetLanguage: 'zh' };
const hostCtx = {
  fiber: { entry: { id: 'execution-narration' } },
  get(name) {
    if (name === 'translator') return translator;
    if (name === 'configEditor') {
      return {
        edit: async (_entry, produce) => {
          Object.assign(hostConfig, produce());
        },
      };
    }
    return undefined;
  },
  inject(_deps, callback) {
    callback({
      effect: (fn) => fn(),
      webServer: {
        register: (route) => {
          routes.push(route);
          return () => {};
        },
      },
    });
  },
};

const hostModule = await import(pathToFileURL(HOST_PATH).href);
hostModule.apply(hostCtx, hostConfig);
const routeMap = new Map(routes.map((route) => [route.path, route]));
check('host: four routes registered', routeMap.size === 4, [...routeMap.keys()].join(', '));

// ---------------------------------------------------------------------------
// 3. In-memory fetch bridge: browser fetch -> real host route handler.
//    A one-shot gate can hold `/state` to observe the "settings not ready"
//    window before any automatic translation is allowed to leave.
// ---------------------------------------------------------------------------
let stateGate = null;
const httpLog = [];

function makeRes() {
  return {
    status: 0,
    body: '',
    headers: null,
    closeHandler: null,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(payload) {
      this.body = payload === undefined ? '' : String(payload);
    },
    on(event, handler) {
      if (event === 'close') this.closeHandler = handler;
    },
  };
}

function abortError() {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

async function bridgeFetch(url, init = {}) {
  const pathName = String(url);
  const route = routeMap.get(pathName);
  if (!route) throw new Error('unmapped fetch (network is forbidden): ' + pathName);

  const method = String(init.method || 'GET').toUpperCase();
  const rawBody = init.body === undefined ? null : String(init.body);
  const record = {
    path: pathName,
    method,
    body: rawBody === null ? null : JSON.parse(rawBody),
    status: 0,
    json: null,
  };
  httpLog.push(record);
  if (pathName.endsWith('/state') && stateGate) await stateGate.promise;

  const req = rawBody === null
    ? { method, on() {} }
    : Object.assign(Readable.from([Buffer.from(rawBody)]), { method });
  const res = makeRes();

  let aborted = false;
  const onAbort = () => {
    aborted = true;
    if (typeof res.closeHandler === 'function') res.closeHandler();
  };
  if (init.signal) {
    if (init.signal.aborted) throw abortError();
    init.signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    await route.handler(req, res);
  } finally {
    if (init.signal) init.signal.removeEventListener('abort', onAbort);
  }
  record.status = res.status;
  try {
    record.json = res.body ? JSON.parse(res.body) : null;
  } catch {
    record.json = null;
  }
  if (aborted) throw abortError();
  return { status: res.status, json: async () => record.json };
}

const translateCalls = () => httpLog.filter((entry) => entry.path.endsWith('/translate'));

// ---------------------------------------------------------------------------
// 4. Virtual timers for the browser realm (debounce 120 ms, retries 2/4/8 s).
// ---------------------------------------------------------------------------
let timerNow = 0;
let timerSeq = 0;
const timers = new Map();

function fakeSetTimeout(fn, ms) {
  const id = ++timerSeq;
  timers.set(id, { id, fn, at: timerNow + ms, ms });
  return id;
}
function fakeClearTimeout(id) {
  timers.delete(id);
}
async function advance(ms) {
  const target = timerNow + ms;
  for (;;) {
    let next = null;
    for (const timer of timers.values()) {
      if (timer.at <= target && (!next || timer.at < next.at || (timer.at === next.at && timer.id < next.id))) {
        next = timer;
      }
    }
    if (!next) break;
    timers.delete(next.id);
    timerNow = next.at;
    next.fn();
    await settle();
  }
  timerNow = target;
  await settle();
}

// ---------------------------------------------------------------------------
// 5. Tiny React renderer with hooks/effects/subscriptions (same approach as
//    the existing isolated scripts, no React dependency).
// ---------------------------------------------------------------------------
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
  if (inst.rendering) {
    inst.needsRender = true;
    return;
  }
  inst.rendering = true;
  currentInstance = inst;
  inst.index = 0;
  inst.pending = [];
  inst.renderCount += 1;
  try {
    inst.tree = inst.Component(inst.props);
  } finally {
    currentInstance = null;
    inst.rendering = false;
  }
  const pending = inst.pending;
  inst.pending = [];
  for (const effect of pending) {
    const slot = inst.hooks[effect.slotIndex] || {};
    if (typeof slot.cleanup === 'function') {
      try { slot.cleanup(); } catch { /* ignore */ }
    }
    let cleanup = null;
    try { cleanup = effect.fn(); } catch (error) { console.error(error); }
    inst.hooks[effect.slotIndex] = { ...slot, deps: effect.deps, cleanup: typeof cleanup === 'function' ? cleanup : null };
  }
  if (inst.needsRender) {
    inst.needsRender = false;
    renderInstance(inst);
  }
}

function mount(Component, props) {
  const inst = {
    Component, props, hooks: [], index: 0, pending: [], unsubs: [],
    mounted: true, rendering: false, needsRender: false, renderCount: 0, tree: null,
  };
  instances.push(inst);
  renderInstance(inst);
  return inst;
}
function unmount(inst) {
  if (!inst.mounted) return;
  inst.mounted = false;
  for (const slot of inst.hooks) {
    if (slot && typeof slot.cleanup === 'function') {
      try { slot.cleanup(); } catch { /* ignore */ }
    }
  }
  for (const unsubscribe of inst.unsubs) {
    try { unsubscribe(); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// 6. Load the real browser half into a VM with the in-memory fetch.
// ---------------------------------------------------------------------------
let clientSource = fs.readFileSync(CLIENT_PATH, 'utf8');
const ENGINE_MARK = 'const engine = createEngine();';
if (!clientSource.includes(ENGINE_MARK)) {
  console.error('engine marker not found in ' + CLIENT_PATH);
  process.exit(2);
}
clientSource = clientSource.replace(ENGINE_MARK, ENGINE_MARK + '\n    globalThis.__engine = engine;');

let capturedModule = null;
const context = {
  console,
  AbortController,
  fetch: bridgeFetch,
  setTimeout: fakeSetTimeout,
  clearTimeout: fakeClearTimeout,
  navigator: { language: 'zh-CN' },
  document: { documentElement: { lang: 'zh-CN' } },
  window: { __ModuleLoader__: { load: (definition) => { capturedModule = definition; } } },
  setImmediate,
  React,
};
vm.createContext(context);
vm.runInContext(clientSource, context, { filename: 'client.js' });
if (!capturedModule) {
  console.error('client module not captured');
  process.exit(2);
}

const originalComponent = () => ({ type: 'original-assistant-step' });
const entry = {
  options: { key: 'assistant-step' },
  children: { 'conversation.chat.reasoning.body': true },
  component: originalComponent,
};
const registered = new Map();
const slots = {
  entries: () => [entry],
  subscribe: () => () => {},
  register: (meta, component) => {
    registered.set(meta.name, component);
    return () => {};
  },
  inject: (_name, callback) => {
    const disposer = callback();
    return typeof disposer === 'function' ? disposer : () => {};
  },
};
const clientModule = capturedModule.factory((name) => {
  if (name === 'react') return React;
  throw new Error('unexpected require: ' + name);
});

// Hold `/state` so the "settings not loaded" window is observable.
stateGate = { promise: null, release: null };
stateGate.promise = new Promise((resolve) => { stateGate.release = resolve; });

// `apply` starts the real startup settings load (GET /state).
clientModule.apply({ slots, effect: (fn) => fn(), get: () => undefined });

const engine = context.__engine;
const Wrapped = entry.component;
if (!engine) {
  console.error('engine not exposed');
  process.exit(2);
}
if (typeof Wrapped !== 'function' || Wrapped === originalComponent) {
  console.error('assistant-step wrapper not installed');
  process.exit(2);
}
check('client: settings card registered', typeof registered.get('plugins.bundle.config') === 'function');

// ---------------------------------------------------------------------------
// 7. Helpers to render the real wrapper/toolbar and click real handlers.
// ---------------------------------------------------------------------------
function flatten(nodes, out = []) {
  for (const node of nodes) {
    if (Array.isArray(node)) flatten(node, out);
    else if (node !== null && node !== undefined && node !== false) out.push(node);
  }
  return out;
}
function textOf(element) {
  if (typeof element === 'string') return element;
  if (!element || typeof element !== 'object') return '';
  return flatten(element.children || []).map(textOf).join('');
}
function makeProps(texts, options = {}) {
  const spec = Object.prototype.hasOwnProperty.call(options, 'spec') ? options.spec : { answerStep: 2 };
  return {
    node: {
      data: {
        blocks: texts.map((text) => ({ kind: 'text', text })),
        step: options.step === undefined ? 1 : options.step,
        status: options.status || 'completed',
      },
    },
    turnProcess: { spec },
    sessionId: options.sessionId !== undefined ? options.sessionId : 's1',
    groupPart: options.groupPart,
  };
}
function toolbarOf(inst) {
  const children = flatten(inst.tree.children || []);
  return children.find((child) => child && typeof child.type === 'function' && child.type.name === 'Toolbar');
}
function toolbarStateOf(inst) {
  const toolbar = toolbarOf(inst);
  return toolbar ? toolbar.props.state : null;
}
function buttonsOf(inst) {
  const toolbar = toolbarOf(inst);
  if (!toolbar) return [];
  const div = toolbar.type(toolbar.props);
  return flatten(div.children || []).filter((child) => child && child.type === 'button');
}
function buttonLabels(inst) {
  return buttonsOf(inst).map(textOf);
}
function clickButton(inst, label) {
  const button = buttonsOf(inst).find((candidate) => textOf(candidate) === label);
  if (!button) throw new Error('button not found: ' + label + ' in ' + buttonLabels(inst).join(','));
  button.props.onClick();
}
function renderedBlocks(inst) {
  const children = flatten(inst.tree.children || []);
  const builtin = children.find((child) => child && child.type === originalComponent);
  return (builtin?.props?.node?.data?.blocks || []).map((block) => block.text);
}

function resetScenario(plan = [], settings = {}) {
  translatorState.queue.length = 0;
  translatorState.queue.push(...plan);
  translatorState.resolveCalls.length = 0;
  translatorState.translateCalls.length = 0;
  httpLog.length = 0;
  engine.setSettings({
    enabled: true,
    provider: 'bing',
    targetLanguage: 'zh',
    available: true,
    maxTextChars: 4000,
    ...settings,
  });
}

// ---------------------------------------------------------------------------
// A. Startup: /state loading gates every automatic request.
// ---------------------------------------------------------------------------
console.log('\n[A] startup settings load');
{
  check('startup: engine starts unready', engine.getSettings().ready === false, JSON.stringify(engine.getSettings()));
  const view = mount(Wrapped, makeProps(['Narration alpha'], { sessionId: 's1' }));
  await advance(120);
  check('startup: no request before /state resolves', translateCalls().length === 0, 'calls=' + translateCalls().length);
  check('startup: /state requested once', httpLog.filter((entry) => entry.path.endsWith('/state')).length === 1,
    JSON.stringify(httpLog.map((entry) => entry.path)));
  check('startup: manual entry hidden before config', !buttonLabels(view).includes('翻译本段'), buttonLabels(view).join(','));
  engine.request('Manual startup text', 's1', new AbortController().signal, true);
  await advance(120);
  check('startup: forced manual cannot send before config', translateCalls().length === 0, 'calls=' + translateCalls().length);
  stateGate.release();
  stateGate = null;
  await settle();
  check('startup: ready after /state', engine.getSettings().ready === true, JSON.stringify(engine.getSettings()));
  await advance(120);
  const calls = translateCalls();
  check('startup: auto request after load', calls.length === 1, 'calls=' + calls.length);
  check('startup: request carries session', calls[0]?.body?.sessionId === 's1', JSON.stringify(calls[0]?.body));
  check('startup: request carries configured provider', calls[0]?.body?.provider === 'bing', JSON.stringify(calls[0]?.body));
  await settle();
  check('startup: translation rendered', renderedBlocks(view)[0] === '译:Narration alpha', JSON.stringify(renderedBlocks(view)));
  unmount(view);
}

// ---------------------------------------------------------------------------
// B/C. 429 and 503: host exposes upstreamStatus, client auto-retries, success.
// ---------------------------------------------------------------------------
async function verifyAutoRetry(status) {
  const text = `Retry status ${status}`;
  resetScenario([{ http: status }]);
  const view = mount(Wrapped, makeProps([text], { sessionId: 's1' }));
  await advance(120);
  const first = translateCalls();
  check(`${status}: first attempt made`, first.length === 1, 'calls=' + first.length);
  check(`${status}: host exposes upstreamStatus`, first[0]?.json?.upstreamStatus === status, JSON.stringify(first[0]?.json));
  check(`${status}: host exposes stable code`, first[0]?.json?.code === 'TRANSLATION_HTTP_ERROR', JSON.stringify(first[0]?.json));
  check(`${status}: client is retrying`, engine.getStatus(text, 's1') === 'retrying', engine.getStatus(text, 's1'));
  check(`${status}: toolbar offers retry-now`, buttonLabels(view).includes('立即重试'), buttonLabels(view).join(','));
  await advance(2000);
  const second = translateCalls();
  check(`${status}: retried exactly once`, second.length === 2, 'calls=' + second.length);
  check(`${status}: retry keeps session`, second[1]?.body?.sessionId === 's1', JSON.stringify(second[1]?.body));
  check(`${status}: recovered`, engine.get(text, 's1') === '译:' + text, engine.get(text, 's1'));
  check(`${status}: rendered translated text`, renderedBlocks(view)[0] === '译:' + text, JSON.stringify(renderedBlocks(view)));
  unmount(view);
}

console.log('\n[B] 429 then success');
await verifyAutoRetry(429);

console.log('\n[C] 503 then success');
await verifyAutoRetry(503);

// ---------------------------------------------------------------------------
// D. 400 / unknown upstream status: no automatic retry.
// ---------------------------------------------------------------------------
async function verifyNoRetry(label, plan, text, expectedUpstream) {
  resetScenario(plan);
  const view = mount(Wrapped, makeProps([text], { sessionId: 's1' }));
  await advance(120);
  const first = translateCalls();
  check(`${label}: single attempt`, first.length === 1, 'calls=' + first.length);
  check(`${label}: host exposes stable code`, first[0]?.json?.code === 'TRANSLATION_HTTP_ERROR', JSON.stringify(first[0]?.json));
  check(`${label}: upstreamStatus ${expectedUpstream === undefined ? 'absent' : 'is ' + expectedUpstream}`,
    expectedUpstream === undefined
      ? !Object.prototype.hasOwnProperty.call(first[0]?.json || {}, 'upstreamStatus')
      : first[0]?.json?.upstreamStatus === expectedUpstream,
    JSON.stringify(first[0]?.json));
  await advance(2000 + 4000 + 8000);
  check(`${label}: no automatic retry`, translateCalls().length === 1, 'calls=' + translateCalls().length);
  check(`${label}: exhausted`, engine.getStatus(text, 's1') === 'exhausted', engine.getStatus(text, 's1'));
  check(`${label}: failure shown as original`, engine.hasFailed(text, 's1') === true);
  check(`${label}: toolbar offers manual retry`, buttonLabels(view).includes('重试'), buttonLabels(view).join(','));
  unmount(view);
}

console.log('\n[D1] HTTP 400 does not auto-retry');
await verifyNoRetry('400', [{ http: 400 }], 'No retry four zero zero', 400);

console.log('\n[D2] plugin 502 without upstreamStatus does not auto-retry');
await verifyNoRetry('unknown-502', [{ code: 'TRANSLATION_HTTP_ERROR', message: 'plugin wrapped failure' }], 'No retry unknown five zero two', undefined);

console.log('\n[D3] malformed upstream HTTP 999 is never trusted');
await verifyNoRetry('http-999', [{ http: 999 }], 'No retry nine nine nine', undefined);

// ---------------------------------------------------------------------------
// E. Model channel: manual retry from the real toolbar event keeps session.
// ---------------------------------------------------------------------------
console.log('\n[E] model channel manual retry keeps original session');
{
  const text = 'Paid channel narration';
  resetScenario([{ http: 400 }], { provider: 'llm' });
  const view = mount(Wrapped, makeProps([text], { sessionId: 's1' }));
  await advance(120);
  const first = translateCalls();
  check('llm: initial request uses llm', first[0]?.body?.provider === 'llm', JSON.stringify(first[0]?.body));
  check('llm: initial request uses s1', first[0]?.body?.sessionId === 's1', JSON.stringify(first[0]?.body));
  check('llm: exhausted after 400', engine.getStatus(text, 's1') === 'exhausted', engine.getStatus(text, 's1'));
  check('llm: toolbar offers retry', buttonLabels(view).includes('重试'), buttonLabels(view).join(','));
  translatorState.queue.length = 0; // next attempt succeeds
  clickButton(view, '重试');
  await settle();
  const calls = translateCalls();
  check('llm: manual retry sent', calls.length === 2, 'calls=' + calls.length);
  check('llm: manual retry keeps original session', calls[1]?.body?.sessionId === 's1', JSON.stringify(calls[1]?.body));
  check('llm: manual retry succeeded', engine.get(text, 's1') === '译:' + text, engine.get(text, 's1'));
  check('llm: retried translation rendered', renderedBlocks(view)[0] === '译:' + text, JSON.stringify(renderedBlocks(view)));
  unmount(view);
}

// ---------------------------------------------------------------------------
// F. Model channel without any session: the host rejects; no session invented.
// ---------------------------------------------------------------------------
console.log('\n[F] model channel without session is rejected by synthetic host');
{
  const text = 'Paid without session';
  resetScenario([], { provider: 'llm' });
  const view = mount(Wrapped, makeProps([text], { sessionId: '' }));
  await advance(120);
  const first = translateCalls();
  check('no-session: request omits sessionId', first[0]?.body?.sessionId === undefined, JSON.stringify(first[0]?.body));
  check('no-session: host rejects with 400', first[0]?.status === 400, String(first[0]?.status));
  check('no-session: error code surfaced', engine.getLastError(text, '') === 'TRANSLATION_SESSION_REQUIRED', engine.getLastError(text, ''));
  check('no-session: specific toolbar label', /模型渠道需在对话中使用/.test(toolbarStateOf(view)?.label || ''), toolbarStateOf(view)?.label);
  check('no-session: use-Bing offered', buttonLabels(view).includes('改用 Bing'), buttonLabels(view).join(','));
  clickButton(view, '重试');
  await settle();
  const calls = translateCalls();
  check('no-session: manual retry still sends no session', calls.length === 2 && calls[1]?.body?.sessionId === undefined,
    calls.length + ' calls, ' + JSON.stringify(calls[1]?.body));
  check('no-session: stays exhausted', engine.getStatus(text, '') === 'exhausted', engine.getStatus(text, ''));
  unmount(view);
}

// ---------------------------------------------------------------------------
// G. Manual permanent failure: rerender must not create new authorization.
// ---------------------------------------------------------------------------
console.log('\n[G] manual 400 stays one attempt across rerenders');
{
  const text = 'Manual 400 integration';
  resetScenario([{ http: 400 }], { enabled: false });
  const view = mount(Wrapped, makeProps([text], { sessionId: 's1' }));
  await settle();
  clickButton(view, '翻译本段');
  await settle();
  await advance(120);
  await settle();
  check('manual-400: first attempt', translateCalls().length === 1, 'calls=' + translateCalls().length);
  check('manual-400: exhausted', engine.getStatus(text, 's1') === 'exhausted', engine.getStatus(text, 's1'));
  for (let i = 0; i < 4; i += 1) {
    engine.setSettings({ ...engine.getSettings(), maxTextChars: 3999 - i });
    await settle();
    await advance(120);
    await settle();
  }
  check('manual-400: rerenders keep one attempt', translateCalls().length === 1, 'calls=' + translateCalls().length);
  translatorState.queue.length = 0;
  clickButton(view, '重试');
  await settle();
  check('manual-400: explicit retry sends once', translateCalls().length === 2, 'calls=' + translateCalls().length);
  check('manual-400: retry renders', renderedBlocks(view)[0] === '译:' + text, JSON.stringify(renderedBlocks(view)));
  unmount(view);
}

for (const inst of instances.slice()) unmount(inst);
console.log(failures === 0
  ? '\nALL INTEGRATION CHECKS PASSED (' + PLUGIN_ROOT + ')'
  : `\n${failures} INTEGRATION CHECK(S) FAILED (${PLUGIN_ROOT})`);
process.exit(failures === 0 ? 0 : 1);
