/**
 * 执行过程叙述机器翻译 —— Host 半边。
 *
 * 职责（刻意很薄）：
 *   1. 声明配置 schema（enabled / provider / targetLanguage，live() 守卫兼容
 *      宿主 peer 有无 .volatile() 两种情况；见 Config 处说明），
 *      改设置不重启插件）。
 *   2. 注册三条包私有 HTTP 路由，供浏览器半边调用：
 *        GET  /plugins/dsh-execution-narration/state      当前配置 + 服务能力
 *        POST /plugins/dsh-execution-narration/translate  调官方 ctx.translator
 *        POST /plugins/dsh-execution-narration/config     写配置 / 恢复默认
 *
 * 翻译引擎完全复用宿主内置的官方 `translator` 服务
 * （@deepseek-ai/dsh-experimental-translator；Bing / Google 为免费匿名端点，
 *   `llm` 走共享辅助模型。服务自带 Session 绑定持久缓存、单飞去重、超时、
 *   取消、maxTextChars 限制）。
 * 本插件不实现任何翻译逻辑、不写 Session 原始消息、不改模型上下文。
 *
 * `translator` 用 ctx.get 软取：缺服务时插件照常加载，只是 /state 回报
 * available=false，浏览器半边自动退回"显示原文"，不影响 DSH 其它功能。
 */

import { createRequire } from 'node:module';
import { join } from 'node:path';

const PKG = 'dsh-execution-narration';
const BASE = '/plugins/dsh-execution-narration';

const DEFAULTS = Object.freeze({
  enabled: true,
  provider: 'bing',
  targetLanguage: 'zh',
});

/**
 * 官方 translator 支持的渠道，按计费属性分组。`llm` 走辅助模型（默认 DeepSeek
 * Flash），可能按账号额度或 API Key 计费；免费匿名渠道仍作为默认。
 */
const PROVIDERS = Object.freeze({
  free: ['bing', 'google'],
  paid: ['llm'],
});
const ALL_PROVIDERS = [...PROVIDERS.free, ...PROVIDERS.paid];

/** 解析宿主 peer `@deepseek-ai/schemastery`（从入口文件与宿主安装目录两处候选解析）。 */
function schemastery() {
  const candidates = [import.meta.url];
  const hermes = process.env.HERMES_HOME ?? join(process.env.LOCALAPPDATA ?? '', 'hermes');
  if (hermes) candidates.push(join(hermes, 'node', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'));
  let lastError;
  for (const base of candidates) {
    try {
      return createRequire(base)('@deepseek-ai/schemastery');
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`无法加载 @deepseek-ai/schemastery：${lastError?.message ?? lastError}`);
}

const z = schemastery();

/**
 * 插件配置。只暴露三个字段；provider 为 `bing` / `google` / `llm`。
 * DSH 0.4 起官方 translator 已退役 `deepseek-account` / `deepseek-official`，
 * 统一由 `llm`（共享辅助模型，默认 DeepSeek Flash）承载模型渠道。
 *
 * `.volatile()` 让字段可原地更新（configEditor.edit 不重启插件）——但它是
 * schemastery 的可选扩展：本机宿主 peer 的 schema 对象**没有** `volatile`
 * 方法（实测 `z.boolean().default(true).volatile === undefined`）。直接调用会
 * 在插件激活时抛「...volatile is not a function」，导致整行 entry 加载失败。
 * 因此用下面的 `live()` 守卫：有就调、没有就原样用。
 * 无论哪种形态，下面的 `valueOf()` 都兼容（`.get()` 投影 或 普通值）。
 */
const live = (schema) => (typeof schema.volatile === 'function' ? schema.volatile() : schema);
export const Config = z.object({
  enabled: live(z.boolean().default(DEFAULTS.enabled)),
  provider: live(z.union([...PROVIDERS.free, ...PROVIDERS.paid]).default(DEFAULTS.provider)),
  targetLanguage: live(z.union(['zh', 'auto']).default(DEFAULTS.targetLanguage)),
});

/** 兼容 volatile 投影（config.x.get()）与普通值两种形态。 */
function valueOf(field, fallback) {
  if (field === undefined || field === null) return fallback;
  if (typeof field.get === 'function') {
    const v = field.get();
    return v === undefined ? fallback : v;
  }
  return field;
}

function readConfig(config) {
  return {
    enabled: valueOf(config?.enabled, DEFAULTS.enabled) !== false,
    provider: valueOf(config?.provider, DEFAULTS.provider),
    targetLanguage: valueOf(config?.targetLanguage, DEFAULTS.targetLanguage),
  };
}

/**
 * 官方 translator 的稳定错误码白名单（当前 DSH 0.4.0-rc.1 的
 * `TranslationErrorCode` 全集）。错误对象可能来自宿主或未来版本，
 * 不能把其中的任意字符串当作 code 回显给浏览器。
 */
const TRANSLATION_ERROR_CODES = new Set([
  'TRANSLATION_INVALID_CONFIG',
  'TRANSLATION_TEXT_LIMIT',
  'TRANSLATION_HTTP_ERROR',
  'TRANSLATION_INVALID_RESPONSE',
  'TRANSLATION_RESPONSE_LIMIT',
  'TRANSLATION_REQUEST_FAILED',
  'TRANSLATION_TIMEOUT',
  'TRANSLATION_SESSION_REQUIRED',
  'TRANSLATION_SESSION_INACTIVE',
  'TRANSLATION_STORAGE_ERROR',
  'TRANSLATION_UNAVAILABLE',
]);

/** 未知或非字符串 code 统一归一为 `error`；保留旧响应格式且不回显不可信内容。 */
function stableErrorCode(error) {
  const code = error?.code;
  return typeof code === 'string' && TRANSLATION_ERROR_CODES.has(code) ? code : 'error';
}

/**
 * 从宿主的 `TRANSLATION_HTTP_ERROR` 中提取经校验的上游 HTTP 状态码。
 *
 * 当前官方格式（dsh-experimental-translator/src/provider.ts）：
 *   `<provider> translation failed (HTTP <status>)`
 * 例如 `bing translation failed (HTTP 503)`。也接受宿主未来直接给出的数字
 * `upstreamStatus`。只接受 100–599 的整数；格式不符或状态越界时返回
 * undefined —— 普通请求错误与未知状态绝不猜成临时的上游错误。
 */
function upstreamStatusOf(error, code) {
  if (code !== 'TRANSLATION_HTTP_ERROR') return undefined;

  const explicit = error?.upstreamStatus;
  if (typeof explicit === 'number' && Number.isInteger(explicit) && explicit >= 100 && explicit <= 599) {
    return explicit;
  }

  const message = typeof error?.message === 'string' ? error.message : '';
  const match = /^[a-z][a-z0-9-]* translation failed \(HTTP ([0-9]{3})\)$/.exec(message);
  if (!match) return undefined;
  const status = Number(match[1]);
  return status >= 100 && status <= 599 ? status : undefined;
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

/** 读一个小的 JSON 请求体（上限 256 KB，容纳 maxTextChars=4000 的正文绰绰有余）。 */
function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 256 * 1024) {
        finish(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (size === 0) return finish(null);
      try {
        finish(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        finish(null);
      }
    });
    req.on('error', () => finish(null));
  });
}

function buildRoutes(ctx, state, getTranslator) {
  return [
    {
      kind: 'exact',
      path: `${BASE}/state`,
      handler: async (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
        const t = getTranslator();
        return sendJson(res, 200, {
          ...state(),
          available: Boolean(t),
          maxTextChars: typeof t?.maxTextChars === 'number' ? t.maxTextChars : 4000,
          paidRequiresSession: true,
        });
      },
    },
    {
      kind: 'exact',
      path: `${BASE}/providers`,
      handler: async (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
        const t = getTranslator();
        if (!t) {
          return sendJson(res, 200, {
            groups: [
              {
                kind: 'free',
                providers: PROVIDERS.free.map((id) => ({ id, available: false, reason: 'unavailable' })),
              },
              { kind: 'paid', providers: [] },
            ],
            available: false,
            availableProviders: [],
          });
        }
        let available = null;
        if (typeof t.availableProviders === 'function') {
          // 模型渠道资格探测可能较慢，限时 8 秒；超时降级为免费渠道。
          const probe = new AbortController();
          const timer = setTimeout(() => probe.abort(), 8000);
          try {
            const probed = await t.availableProviders(probe.signal);
            if (Array.isArray(probed)) available = probed;
          } catch (_) {
            available = null; // 探测失败或超时，降级为免费渠道
          } finally {
            clearTimeout(timer);
          }
        }
        const known = available && available.length ? available : PROVIDERS.free;
        const groups = [
          {
            kind: 'free',
            providers: PROVIDERS.free.map((id) => ({ id, available: known.includes(id), reason: '' })),
          },
          {
            kind: 'paid',
            providers: PROVIDERS.paid.map((id) => ({
              id,
              available: known.includes(id),
              reason: known.includes(id) ? '' : 'unavailable',
            })),
          },
        ];
        return sendJson(res, 200, { groups, available: true, availableProviders: known });
      },
    },
    {
      kind: 'exact',
      path: `${BASE}/translate`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        const body = await readJsonBody(req);
        const t = getTranslator();
        const current = state();
        if (!t) return sendJson(res, 503, { ok: false, error: 'translator service unavailable' });
        // 注意：`enabled` 只控制浏览器半边的「自动翻译」。手动「翻译本段」与
        // 设置卡的「试译一句」在关闭自动翻译时仍应可用，因此这里不按 enabled
        // 拒绝请求（关闭自动翻译 ≠ 禁止翻译）。
        if (!body || typeof body.text !== 'string' || body.text.length === 0) {
          return sendJson(res, 400, { ok: false, error: 'invalid request' });
        }

        const limit = typeof t.maxTextChars === 'number' ? t.maxTextChars : 4000;
        if (body.text.length > limit) {
          return sendJson(res, 413, { ok: false, error: 'text exceeds maxTextChars' });
        }

        // 只接受本插件配置允许的值，避免把任意 provider / 语言透传给官方服务。
        const provider = ALL_PROVIDERS.includes(body.provider) ? body.provider
          : ALL_PROVIDERS.includes(current.provider) ? current.provider
          : DEFAULTS.provider;
        let targetLanguage = typeof body.targetLanguage === 'string' && body.targetLanguage.length <= 16
          ? body.targetLanguage
          : current.targetLanguage;
        if (targetLanguage === 'auto') targetLanguage = 'zh'; // auto 由浏览器半边解析成界面语言

        const request = {
          text: body.text,
          targetLanguage,
          provider,
          sourceLanguage: 'auto',
        };
        // 带上 SessionId 才能命中官方服务的持久缓存（重复打开 Session 不再重复请求）。
        if (typeof body.sessionId === 'string' && body.sessionId) request.sessionId = body.sessionId;

        const controller = new AbortController();
        res.on('close', () => controller.abort());

        try {
          let spec;
          try {
            spec = t.resolve(request);
          } catch (error) {
            // 只回稳定错误码，不透传 message：官方 resolve 目前只抛长度/会话类
            // 错误（不含正文），但不应把「未来某个版本可能带正文」当作前提。
            // 未知 code 也统一归一为 error，避免回显不可信字符串。
            return sendJson(res, 400, { ok: false, error: `invalid translation request: ${stableErrorCode(error)}` });
          }
          let translated;
          try {
            translated = await t.translate(spec, controller.signal);
          } catch (error) {
            // 官方服务在 Session 未激活时拒绝写入持久缓存：先激活再重试一次，
            // 与官方思考翻译插件的 CotTranslationController 相同。
            if (error?.code !== 'TRANSLATION_SESSION_INACTIVE' || !request.sessionId) throw error;
            const sc = ctx.get('sessionController');
            if (sc && typeof sc.resolveAgent === 'function') {
              const result = await sc.resolveAgent(request.sessionId);
              if (result && typeof result === 'object' && 'error' in result) throw result.error;
            }
            controller.signal.throwIfAborted();
            translated = await t.translate(t.resolve(request), controller.signal);
          }
          return sendJson(res, 200, { ok: true, text: translated });
        } catch (error) {
          if (controller.signal.aborted) return; // 客户端已断开
          // 不回显原文与第三方响应，只给稳定 code。HTTP 错误额外透出经校验的
          // 上游状态码，供客户端只对 429/5xx 做有限重试；插件自身的 502
          // 不能当作上游 502。旧 error 字符串格式保持不变。
          const code = stableErrorCode(error);
          const body = { ok: false, error: `translation failed: ${code}`, code };
          const upstreamStatus = upstreamStatusOf(error, code);
          if (upstreamStatus !== undefined) body.upstreamStatus = upstreamStatus;
          return sendJson(res, 502, body);
        }
      },
    },
    {
      kind: 'exact',
      path: `${BASE}/config`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        const body = await readJsonBody(req);
        const editor = ctx.get('configEditor');
        const entry = ctx.fiber?.entry;
        if (!editor || !entry) {
          return sendJson(res, 503, { ok: false, error: 'configuration cannot be saved in this profile' });
        }
        const next = {
          enabled: typeof body?.enabled === 'boolean' ? body.enabled : DEFAULTS.enabled,
          provider: ALL_PROVIDERS.includes(body?.provider) ? body.provider : DEFAULTS.provider,
          targetLanguage: body?.targetLanguage === 'auto' ? 'auto' : DEFAULTS.targetLanguage,
        };
        try {
          await editor.edit(entry, () => next);
          return sendJson(res, 200, { ok: true, ...next });
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
        }
      },
    },
  ];
}

/** Host 插件入口：注册路由，返回后由 fiber 统一清理。 */
export function apply(ctx, config) {
  const state = () => readConfig(config);
  const getTranslator = () => ctx.get('translator');
  const routes = buildRoutes(ctx, state, getTranslator);

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      const disposers = [];
      for (const route of routes) {
        try {
          disposers.push(webCtx.webServer.register(route));
        } catch (error) {
          console.error(`[${PKG}] 路由注册失败 ${route.path}:`, error);
        }
      }
      return () => {
        for (const dispose of disposers) {
          try { dispose(); } catch { /* 已释放 */ }
        }
      };
    });
  });

  if (!getTranslator()) {
    console.warn(`[${PKG}] 未检测到官方 translator 服务；插件将以"显示原文"模式运行。`);
  }
}
