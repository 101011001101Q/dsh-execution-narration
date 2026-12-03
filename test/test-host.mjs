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
    return ['bing', 'google', 'deepseek-account'];
  },
  resolve(req) { state.resolveCalls.push(req); return { ...req }; },
  async translate(spec) { state.translateCalls.push(spec); return '译:' + spec.text; },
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
  check('/providers paid account available', paid.find((p) => p.id === 'deepseek-account')?.available === true);
  check('/providers paid official unavailable', paid.find((p) => p.id === 'deepseek-official')?.available === false);
  check('/providers official reason', paid.find((p) => p.id === 'deepseek-official')?.reason === 'unavailable');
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

// 5. /translate accepts deepseek-account
{
  state.resolveCalls = [];
  const r = await call('POST', '/plugins/dsh-execution-narration/translate', {
    text: 'Hello', provider: 'deepseek-account', targetLanguage: 'zh',
  });
  check('/translate 200', r.status === 200, JSON.stringify(r.json));
  check('/translate provider passed through', state.resolveCalls[0]?.provider === 'deepseek-account', JSON.stringify(state.resolveCalls[0]));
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

// 7. /config accepts deepseek-official
{
  state.configEdits = [];
  const r = await call('POST', '/plugins/dsh-execution-narration/config', {
    enabled: true, provider: 'deepseek-official', targetLanguage: 'zh',
  });
  check('/config 200', r.status === 200, JSON.stringify(r.json));
  check('/config saved deepseek-official', state.configEdits[0]?.provider === 'deepseek-official', JSON.stringify(state.configEdits[0]));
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

console.log(failures === 0 ? '\nALL HOST CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
