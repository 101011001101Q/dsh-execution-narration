// Host-route harness: loads lib/index.js with a stub schemastery and fake ctx.
// Verifies route behaviour without restarting DSH.
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

process.env.HERMES_HOME = fileURLToPath(new URL('./hermes-stub', import.meta.url));

const PLUGIN = new URL('../lib/index.js', import.meta.url).href;

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log('  PASS  ' + name);
  else { failures += 1; console.log('  FAIL  ' + name + (detail ? ' -> ' + detail : '')); }
}

const state = { availableMode: 'ok', resolveCalls: [], translateCalls: [], configEdits: [] };

const translator = {
  maxTextChars: 4000,
  async availableProviders() {
    if (state.availableMode === 'throw') throw new Error('probe failed');
    if (state.availableMode === 'none') return [];
    if (state.availableMode === 'freeOnly') return ['bing', 'google'];
    return ['bing', 'google', 'llm'];
  },
  resolve(req) {
    state.resolveCalls.push(req);
    if (state.resolveMode === 'throw') throw state.resolveError;
    return { ...req };
  },
  async translate(spec) {
    state.translateCalls.push(spec);
    if (state.translateMode === 'throw') throw state.translateError;
    return '译:' + spec.text;
  },
};

const routes = [];
const ctx = {
  fiber: { entry: { id: 'execution-narration' } },
  get(name) {
    if (name === 'translator') return state.translatorAvailable === false ? undefined : translator;
    if (name === 'configEditor') return { edit: async (_entry, produce) => { state.configEdits.push(produce()); } };
    return undefined;
  },
  inject(_deps, cb) {
    cb({ effect: (fn) => fn(), webServer: { register: (r) => { routes.push(r); return () => {}; } } });
  },
};

const mod = await import(PLUGIN);
mod.apply(ctx, { enabled: true, provider: 'bing', targetLanguage: 'zh' });

function find(path) { return routes.find((r) => r.path === path); }

function makeRes() {
  return {
    status: 0, body: '', headers: null,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(payload) { this.body = payload || ''; },
    on() {},
  };
}

async function call(method, path, body) {
  const route = find(path);
  if (!route) throw new Error('route missing: ' + path);
  const req = body === undefined
    ? { method, on() {} }
    : Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method });
  const res = makeRes();
  await route.handler(req, res);
  let json = null;
  try { json = JSON.parse(res.body); } catch { /* non-json */ }
  return { status: res.status, json };
}

console.log('routes registered:', routes.map((r) => r.path).join(', '));

// 1. /state
{
  const r = await call('GET', '/plugins/dsh-execution-narration/state');
  check('/state 200', r.status === 200, String(r.status));
  check('/state paidRequiresSession', r.json?.paidRequiresSession === true, JSON.stringify(r.json));
  check('/state available', r.json?.available === true);
}

// 2. /providers normal
{
  const r = await call('GET', '/plugins/dsh-execution-narration/providers');
  const free = r.json?.groups?.find((g) => g.kind === 'free')?.providers || [];
  const paid = r.json?.groups?.find((g) => g.kind === 'paid')?.providers || [];
  check('/providers 200', r.status === 200);
  check('/providers free = bing+google', free.length === 2 && free.every((p) => p.available));
  check('/providers paid = llm only', paid.length === 1 && paid[0].id === 'llm', JSON.stringify(paid));
  check('/providers paid llm available', paid.find((p) => p.id === 'llm')?.available === true, JSON.stringify(paid));
  check('/providers paid llm available has no reason', paid.find((p) => p.id === 'llm')?.reason === '', JSON.stringify(paid));
}

// 2b. 0.4 host without an auxiliary model does not list llm as available
{
  state.availableMode = 'freeOnly';
  const r = await call('GET', '/plugins/dsh-execution-narration/providers');
  const free = r.json?.groups?.find((g) => g.kind === 'free')?.providers || [];
  const paid = r.json?.groups?.find((g) => g.kind === 'paid')?.providers || [];
  check('/providers free still available without llm', free.length === 2 && free.every((p) => p.available), JSON.stringify(free));
  check('/providers llm unavailable without model', paid.find((p) => p.id === 'llm')?.available === false, JSON.stringify(paid));
  check('/providers llm unavailable reason', paid.find((p) => p.id === 'llm')?.reason === 'unavailable', JSON.stringify(paid));
  state.availableMode = 'ok';
}

// 3. /providers probe throws -> fallback to free only
{
  state.availableMode = 'throw';
  const r = await call('GET', '/plugins/dsh-execution-narration/providers');
  const paid = r.json?.groups?.find((g) => g.kind === 'paid')?.providers || [];
  check('/providers throw -> free only', paid.every((p) => p.available === false));
  check('/providers throw -> available true (service present)', r.json?.available === true);
  state.availableMode = 'ok';
}

// 4. /providers probe returns [] -> fallback
{
  state.availableMode = 'none';
  const r = await call('GET', '/plugins/dsh-execution-narration/providers');
  const free = r.json?.groups?.find((g) => g.kind === 'free')?.providers || [];
  check('/providers empty -> free fallback', free.every((p) => p.available));
  state.availableMode = 'ok';
}

// 5. /translate accepts llm (with its active session)
{
  state.resolveCalls = [];
  const r = await call('POST', '/plugins/dsh-execution-narration/translate', {
    text: 'Hello', provider: 'llm', targetLanguage: 'zh', sessionId: 's1',
  });
  check('/translate 200', r.status === 200, JSON.stringify(r.json));
  check('/translate provider passed through', state.resolveCalls[0]?.provider === 'llm', JSON.stringify(state.resolveCalls[0]));
  check('/translate session passed through', state.resolveCalls[0]?.sessionId === 's1', JSON.stringify(state.resolveCalls[0]));
}

// 6. /translate bogus provider falls back to bing
{
  state.resolveCalls = [];
  const r = await call('POST', '/plugins/dsh-execution-narration/translate', {
    text: 'Hello', provider: 'bogus', targetLanguage: 'zh',
  });
  check('/translate bogus -> 200', r.status === 200, JSON.stringify(r.json));
  check('/translate bogus -> bing', state.resolveCalls[0]?.provider === 'bing', JSON.stringify(state.resolveCalls[0]));
}

// 7. /config accepts llm
{
  state.configEdits = [];
  const r = await call('POST', '/plugins/dsh-execution-narration/config', {
    enabled: true, provider: 'llm', targetLanguage: 'zh',
  });
  check('/config 200', r.status === 200, JSON.stringify(r.json));
  check('/config saved llm', state.configEdits[0]?.provider === 'llm', JSON.stringify(state.configEdits[0]));
}

// 8. /config bogus -> bing
{
  state.configEdits = [];
  await call('POST', '/plugins/dsh-execution-narration/config', {
    enabled: true, provider: 'bogus', targetLanguage: 'zh',
  });
  check('/config bogus -> bing', state.configEdits[0]?.provider === 'bing', JSON.stringify(state.configEdits[0]));
}

// 9. translator missing -> /providers free + available false
{
  state.translatorAvailable = false;
  const r = await call('GET', '/plugins/dsh-execution-narration/providers');
  check('/providers no translator -> available false', r.json?.available === false);
  const free = r.json?.groups?.find((g) => g.kind === 'free')?.providers || [];
  check('/providers no translator -> free still listed', free.length === 2);
  const s = await call('GET', '/plugins/dsh-execution-narration/state');
  check('/state no translator -> available false', s.json?.available === false);
  state.translatorAvailable = true;
}

// 10. 宿主 TRANSLATION_HTTP_ERROR：只透出经校验的状态码与稳定 code，保留旧 error 格式
function hostError(code, message, extra) {
  const error = new Error(message);
  error.name = 'TranslationError';
  error.code = code;
  return Object.assign(error, extra || {});
}

async function failingTranslation(error) {
  state.translateMode = 'throw';
  state.translateError = error;
  try {
    return await call('POST', '/plugins/dsh-execution-narration/translate', {
      text: 'SENSITIVE_SOURCE_TEXT', provider: 'bing', targetLanguage: 'zh',
    });
  } finally {
    state.translateMode = 'ok';
    state.translateError = null;
  }
}

const hasUpstreamStatus = (json) => Object.prototype.hasOwnProperty.call(json ?? {}, 'upstreamStatus');

for (const status of [429, 503, 400]) {
  const r = await failingTranslation(hostError('TRANSLATION_HTTP_ERROR', `bing translation failed (HTTP ${status})`));
  check(`HTTP ${status} -> plugin still 502`, r.status === 502, String(r.status));
  check(`HTTP ${status} -> upstreamStatus ${status}`, r.json?.upstreamStatus === status, JSON.stringify(r.json));
  check(`HTTP ${status} -> stable code`, r.json?.code === 'TRANSLATION_HTTP_ERROR', JSON.stringify(r.json));
  check(`HTTP ${status} -> legacy error format`, r.json?.error === 'translation failed: TRANSLATION_HTTP_ERROR', JSON.stringify(r.json));
  check(`HTTP ${status} -> no source echo`, !JSON.stringify(r.json).includes('SENSITIVE_SOURCE_TEXT'), JSON.stringify(r.json));
}

// 11. google 的官方格式同样识别
{
  const r = await failingTranslation(hostError('TRANSLATION_HTTP_ERROR', 'google translation failed (HTTP 429)'));
  check('google HTTP 429 -> upstreamStatus 429', r.json?.upstreamStatus === 429, JSON.stringify(r.json));
}

// 12. 未知/非法状态不得猜测
for (const raw of ['abc', '0', '99', '600', '999', '2.5', '503 trailing']) {
  const r = await failingTranslation(hostError('TRANSLATION_HTTP_ERROR', `bing translation failed (HTTP ${raw})`));
  check(`unknown HTTP status "${raw}" -> no upstreamStatus`, !hasUpstreamStatus(r.json), JSON.stringify(r.json));
  check(`unknown HTTP status "${raw}" -> stable HTTP code`, r.json?.code === 'TRANSLATION_HTTP_ERROR', JSON.stringify(r.json));
}

// 13. 普通请求错误即使正文含 HTTP 503 也不得猜成上游 503
{
  const r = await failingTranslation(hostError('TRANSLATION_REQUEST_FAILED', 'bing translation failed (HTTP 503)'));
  check('request failed -> no upstreamStatus', !hasUpstreamStatus(r.json), JSON.stringify(r.json));
  check('request failed -> legacy code', r.json?.error === 'translation failed: TRANSLATION_REQUEST_FAILED', JSON.stringify(r.json));
  const t = await failingTranslation(hostError('TRANSLATION_TIMEOUT', 'bing translation timed out after 10000ms'));
  check('timeout -> no upstreamStatus', !hasUpstreamStatus(t.json), JSON.stringify(t.json));
}

// 14. 未知 code 与异常正文不得回显
{
  const r = await failingTranslation(hostError('SECRET_CODE_<script>', 'bing translation failed (HTTP 503) SENSITIVE_PROVIDER_BODY'));
  check('unknown code -> normalized to error', r.json?.error === 'translation failed: error', JSON.stringify(r.json));
  check('unknown code -> code normalized', r.json?.code === 'error', JSON.stringify(r.json));
  check('unknown code -> no code echo', !JSON.stringify(r.json).includes('SECRET_CODE'), JSON.stringify(r.json));
  check('unknown code -> no message echo', !JSON.stringify(r.json).includes('SENSITIVE_PROVIDER_BODY'), JSON.stringify(r.json));
  check('unknown code -> no guessed upstreamStatus', !hasUpstreamStatus(r.json), JSON.stringify(r.json));
}

// 15. 未来宿主若直接带数字 upstreamStatus，也只在 HTTP 错误且数值合法时透出
{
  const ok = await failingTranslation(hostError('TRANSLATION_HTTP_ERROR', 'host classified upstream failure', { upstreamStatus: 503 }));
  check('explicit upstreamStatus 503', ok.json?.upstreamStatus === 503, JSON.stringify(ok.json));
  for (const bad of ['503', 503.5, 0, 600, 99, NaN]) {
    const r = await failingTranslation(hostError('TRANSLATION_HTTP_ERROR', 'host classified upstream failure', { upstreamStatus: bad }));
    check(`invalid explicit upstreamStatus ${String(bad)} -> absent`, !hasUpstreamStatus(r.json), JSON.stringify(r.json));
  }
  const ordinary = await failingTranslation(hostError('TRANSLATION_REQUEST_FAILED', 'request failed', { upstreamStatus: 503 }));
  check('explicit status on ordinary error -> absent', !hasUpstreamStatus(ordinary.json), JSON.stringify(ordinary.json));
}

// 16. resolve 的未知错误码同样不得回显
{
  state.resolveMode = 'throw';
  state.resolveError = hostError('SECRET_RESOLVE_CODE', 'SENSITIVE_RESOLVE_BODY');
  try {
    const r = await call('POST', '/plugins/dsh-execution-narration/translate', {
      text: 'Hello', provider: 'bing', targetLanguage: 'zh',
    });
    check('resolve unknown code -> 400 stable error', r.status === 400 && r.json?.error === 'invalid translation request: error', JSON.stringify(r.json));
    check('resolve unknown code -> no echo', !JSON.stringify(r.json).includes('SECRET_RESOLVE_CODE') && !JSON.stringify(r.json).includes('SENSITIVE_RESOLVE_BODY'), JSON.stringify(r.json));
  } finally {
    state.resolveMode = 'ok';
    state.resolveError = null;
  }
  state.resolveMode = 'throw';
  state.resolveError = hostError('TRANSLATION_TEXT_LIMIT', 'too long');
  try {
    const r = await call('POST', '/plugins/dsh-execution-narration/translate', {
      text: 'Hello', provider: 'bing', targetLanguage: 'zh',
    });
    check('resolve known code -> legacy format', r.json?.error === 'invalid translation request: TRANSLATION_TEXT_LIMIT', JSON.stringify(r.json));
  } finally {
    state.resolveMode = 'ok';
    state.resolveError = null;
  }
  state.resolveMode = 'throw';
  state.resolveError = hostError('TRANSLATION_SESSION_REQUIRED', 'needs an active session');
  try {
    const r = await call('POST', '/plugins/dsh-execution-narration/translate', {
      text: 'Hello', provider: 'llm', targetLanguage: 'zh',
    });
    check('resolve session required -> 400 stable error', r.status === 400 && r.json?.error === 'invalid translation request: TRANSLATION_SESSION_REQUIRED', JSON.stringify(r.json));
  } finally {
    state.resolveMode = 'ok';
    state.resolveError = null;
  }
}

// 17. 0.4 新增的 TRANSLATION_INVALID_CONFIG 同样属于稳定错误码
{
  const r = await failingTranslation(hostError('TRANSLATION_INVALID_CONFIG', 'invalid translation configuration'));
  check('invalid config -> stable code', r.json?.code === 'TRANSLATION_INVALID_CONFIG' && r.json?.error === 'translation failed: TRANSLATION_INVALID_CONFIG', JSON.stringify(r.json));
  check('invalid config -> no upstreamStatus', !hasUpstreamStatus(r.json), JSON.stringify(r.json));
}

console.log(failures === 0 ? '\nALL HOST CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
