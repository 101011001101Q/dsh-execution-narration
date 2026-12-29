/**
 * 执行过程叙述机器翻译 —— Client（浏览器）半边。
 *
 * ## 它做什么
 *
 * 把 Agent 执行过程里「assistant-step」节点中的英文过程叙述（text 块）原位
 * 翻译成中文，复用 DSH 内置的 AssistantNodeView 渲染，因此字体、间距、
 * Markdown、图片、工具记录、推理体（官方 CoT 插件）全部原样保留。
 *
 * ## 为什么用「就地包裹内置渲染器」而不是覆盖 keyed slot
 *
 * `conversation.chat.node` 是按 kind 派发的 keyed slot。若注册第二个
 * `assistant-step` entry 去覆盖它，会遇到两个硬冲突（均已对源码核实）：
 *   1. 内置 entry 已用 `children` 声明了 `conversation.chat.reasoning.body`
 *      与 `conversation.chat.message.images`；SlotCore.register 对「子槽已
 *      被声明」直接抛错，第二个 entry 不能重复声明这些 children。
 *   2. `renderSlot` 只在 entry 声明了 children 时注入 kit；内置
 *      AssistantNodeView 需要它来渲染推理体与图片。没有 children ⇒ 拿不到
 *      可用的 renderSlot ⇒ 委派渲染必然失败。
 *
 * 因此改为：从 `ctx.slots.entries('conversation.chat.node')` 找到内置
 * entry，把它的 `component` 就地替换为我们的包裹组件（闭包保留原组件）。
 * 可行依据（源码核实）：
 *   - SlotCore 的 entry 是普通可变对象，`entries()` 返回同一引用；
 *   - renderer 的 `SessionEntry` 在**每次渲染时**现读 `entry.component`
 *     （dsh-client-ui-renderer/lib/client.js:814）；
 *   - 框架仍按内置 entry 的 children 绑定 renderSlot、按内置 inject 注入
 *     presentation / resolveFilePath / fileMentions，并照旧传入 ownerProps。
 * 框架给包裹组件的 props 与内置渲染器完全一致，只需把 `node` 换成浅克隆
 * （仅替换 text 块的文本），再 `React.createElement(Original, props)` 委派。
 * 官方 CoT 插件注册在 reasoning.body 上的译文仍在链路中，两个插件互不冲突。
 *
 * 用一个「哨兵」entry（独立 key，永不派发）触发一次 slot 版本变更（register
 * 会 markDirty → 微任务 flush → 订阅者重渲染），保证插件在会话已挂载后才
 * 启用时也能立即重渲染出译文。
 *
 * ## 范围判定（结构信号，不看英文句式）
 *
 * 过程叙述与最终回答在 DSH 里是同一种 `assistant-step` / 同一种 `text`
 * 块，没有独立的事件或 part.type。唯一的结构区分是渲染期的
 * `turnProcess.spec.answerStep`（lib/index.js 与交付报告有详述）。判定：
 *   - `answerStep === data.step`        → 最终回答，不自动翻译；
 *   - `data.status === 'running'`      → 正在生成的步骤，可能是最终回答，不自动翻译；
 *   - `groupPart === 'reasoning'`      → 推理分组（官方插件领域），不动；
 *   - `turnProcess.spec == null` 或 `answerStep == null`
 *                                      → 拿不到明确的答案边界，绝不静默扩大范围，
 *                                        只提供「翻译本段」手动入口。
 * 只有明确给出 `answerStep` 的已结束、非答案、非推理步骤才自动翻译其中的 text 块。
 * 最终回答 / 流式中的步骤始终提供单条手动翻译入口，由用户显式决定。
 * `answerStep` 非持久化、依赖宿主展示策略、极端情况可能误判 —— 已知限制。
 *
 * ## 实时与容错
 *
 * 段落切分（空行 / maxTextChars 硬切）→ 只翻译「完整」段落 → 以
 * 「会话 + 渠道 + 实际目标语言 + 原文」为身份键的缓存 + 单飞去重 + 并发
 * 上限 3 + 120ms 防抖 → 失败/超时显示原文并可重试。设置未加载完成前不自动
 * 外发；身份键隔离旧会话/旧渠道的迟到响应，绝不会覆盖新上下文。
 * 代码块 / 行内代码 / URL / 文件路径用 ASCII 占位符（AATZ<i>ZQ）保护，
 * 译文里占位符缺失即整段回退原文，保证 Markdown、代码块、路径绝不被破坏。
 */

window.__ModuleLoader__.load({
  id: 'dsh-execution-narration',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const PKG = 'dsh-execution-narration';
    const BASE = '/plugins/dsh-execution-narration';
    const DEFAULTS = { enabled: true, provider: 'bing', targetLanguage: 'zh' };
    /** 与 host / 官方 translator 对齐的三个渠道；未知值一律回落到 bing。 */
    const PROVIDER_IDS = ['bing', 'google', 'llm'];
    /** 只有带渠道/语言/开关的完整配置才允许开启翻译；错误体与状态对象一律忽略。 */
    function isConfigPayload(data) {
      return !!data && typeof data === 'object' &&
        typeof data.enabled === 'boolean' &&
        PROVIDER_IDS.includes(data.provider) &&
        (data.targetLanguage === 'zh' || data.targetLanguage === 'auto');
    }
    const SAMPLE = 'I have a thorough understanding now. Let me check the client UI structure.';

    // ---- 文案（不额外注册 locale 命名空间，避免多一个硬依赖） ----
    function isZh() {
      const lang = (navigator.language || document.documentElement.lang || '').toLowerCase();
      return lang.indexOf('zh') === 0;
    }
    function L(zh, en) { return isZh() ? zh : en; }

    // ---- 文本分段：借鉴官方 reasoningFragments，分段自带分隔符，join 可精确还原 ----
    function splitFragments(text, running, limit) {
      const out = [];
      if (!text) return out;
      const sep = /\r?\n(?:[\t ]*\r?\n)+/g;
      const push = (chunk, complete) => {
        let rest = chunk;
        while (rest.length > limit) {
          let cut = limit;
          const a = rest.charCodeAt(cut - 1);
          const b = rest.charCodeAt(cut);
          if (a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff) cut -= 1;
          if (cut <= 0) cut = limit;
          out.push({ text: rest.slice(0, cut), complete: true });
          rest = rest.slice(cut);
        }
        if (rest.length > 0) out.push({ text: rest, complete });
      };
      let start = 0;
      let m;
      sep.lastIndex = 0;
      while ((m = sep.exec(text)) !== null) {
        push(text.slice(start, m.index + m[0].length), true);
        start = m.index + m[0].length;
      }
      if (start < text.length) push(text.slice(start), !running);
      return out;
    }

    /** 已是中文 / 英文散文太少的内容不翻，避免重复翻译中文与误伤标识符。 */
    function shouldTranslate(t) {
      let cjk = 0;
      let letters = 0;
      for (const ch of t) {
        const c = ch.codePointAt(0);
        if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf) ||
            (c >= 0x3040 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af)) cjk += 1;
        else if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) letters += 1;
      }
      if (letters < 4) return false;
      if (cjk > 0 && cjk / (cjk + letters) > 0.25) return false;
      return true;
    }

    const EXT = 'ts|tsx|js|jsx|mjs|cjs|json|md|mdx|py|yml|yaml|css|scss|html|htm|svg|' +
      'png|jpg|jpeg|gif|webp|pdf|zip|tar|gz|rs|go|java|c|h|cpp|hpp|cs|sh|ps1|bat|' +
      'toml|ini|lock|log|txt|sql|so|dll|exe|bin|wasm|vue|svelte|rb|php|kt|swift|xml';
    const PROTECT = new RegExp(
      '```[\\s\\S]*?```|~~~[\\s\\S]*?~~~|`[^`\\r\\n]*`|https?:\\/\\/[^\\s<>()"\']+' +
      '|(?:[A-Za-z]:\\\\)?[\\w@./\\\\-]+\\.(?:' + EXT + ')\\b|@[\\w-]+\\/[\\w@./-]+',
      'g'
    );

    function protect(text) {
      const tokens = [];
      // 占位符必须是「Bing/Google 不会改写」的纯 ASCII 字母数字串。
      // 曾用 \uE000<i>\uE001（私用区字符）：实测 Bing 会把它变成
      // 「␀ 0 ␀」/「“这个 0 ”」等乱码，导致 restore 判定占位符缺失、
      // 整段回退原文 —— 而 Agent 叙述里几乎必然含路径/行内代码，等于
      // 大部分段落都翻不出来。AATZ<i>ZQ 实测在段首/段中/相邻/6 个 token
      // 的场景下都能原样穿过 Bing；大小写敏感匹配仍要求它逐字保留。
      const masked = text.replace(PROTECT, (match) => {
        const i = tokens.length;
        tokens.push(match);
        return 'AATZ' + i + 'ZQ';
      });
      return { masked, tokens };
    }

    /** 占位符在译文里缺失 => 判定第三方破坏了结构 => 整段回退原文。 */
    function restore(translated, tokens) {
      if (tokens.length === 0) return translated;
      let out = translated;
      for (let i = 0; i < tokens.length; i += 1) {
        const ph = 'AATZ' + i + 'ZQ';
        if (out.indexOf(ph) === -1) return null;
        out = out.replace(ph, () => tokens[i]);
      }
      return out;
    }

    // ---- 翻译引擎：身份键缓存 / 单飞 / 并发 / 防抖 / 超时 / 有限重试 ----
    const ID_SEP = '\u0001';

    /** 从宿主 JSON 或异常中取稳定错误码；无 code 时兼容旧 message 前缀。 */
    function errorCode(err) {
      if (err && typeof err.code === 'string' && err.code) return err.code;
      const msg = String(err && err.message ? err.message : err);
      const m = msg.match(/translation failed: (\S+)/) || msg.match(/invalid translation request: (\S+)/);
      if (m) return m[1];
      if (err && err.name === 'AbortError') return 'TRANSLATION_TIMEOUT';
      if (err && (err.name === 'TypeError' || err instanceof TypeError)) return 'NETWORK';
      if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) return 'NETWORK';
      return 'CLIENT';
    }
    /** 可自动重试的稳定错误码：超时、请求失败、渠道暂时不可用。 */
    const RETRYABLE_CODES = new Set([
      'TRANSLATION_TIMEOUT',
      'TRANSLATION_REQUEST_FAILED',
      'TRANSLATION_UNAVAILABLE',
    ]);
    /** 宿主包装的 HTTP 错误：只对校验过的 429 / 5xx 上游状态自动重试。 */
    function isRetryableHttpStatus(status) {
      return status === 429 || (Number.isInteger(status) && status >= 500 && status <= 599);
    }
    function isRetryable(err) {
      if (!err) return false;
      if (err.name === 'AbortError') return true;       // 客户端 15s 超时
      // 不用 instanceof TypeError：跨 realm（iframe / 测试环境）会失效。
      if (err.name === 'TypeError' || err instanceof TypeError) return true; // fetch 网络错误
      if (/Failed to fetch|NetworkError|Load failed/i.test(String(err.message || ''))) return true;
      const code = errorCode(err);
      if (RETRYABLE_CODES.has(code)) return true;
      // 插件把上游 HTTP 失败统一包成 502；没有 upstreamStatus 时不能当成上游 502。
      if (code === 'TRANSLATION_HTTP_ERROR') return isRetryableHttpStatus(err.upstreamStatus);
      return false;
    }
    /** 把宿主失败响应变成带稳定 code / 已校验 upstreamStatus 的异常。 */
    function makeFailure(json, status) {
      const message = json && typeof json.error === 'string' && json.error ? json.error : 'translate failed';
      const err = new Error(message);
      if (json && typeof json.code === 'string' && json.code) err.code = json.code;
      if (json && Number.isInteger(json.upstreamStatus) && json.upstreamStatus >= 100 && json.upstreamStatus <= 599) {
        err.upstreamStatus = json.upstreamStatus;
      }
      err.httpStatus = typeof status === 'number' ? status : 0;
      return err;
    }

    /**
     * 翻译引擎。任务身份 = 会话 + 渠道 + 实际目标语言 + 原文；
     * 缓存、排队、订阅、取消、错误、重试和渲染只认这一个身份。
     * 设置变化只会产生新身份，旧响应留在旧身份，不会污染新上下文。
     */
    function createEngine() {
      const RETRY_DELAYS_MS = [2000, 4000, 8000];
      const MAX_AUTO_RETRY = 3;
      const MAX_CONCURRENT = 3;
      const DEBOUNCE_MS = 120;
      const TIMEOUT_MS = 15000;

      const jobs = new Map();       // identity -> job：唯一状态源（phase/attempt/timers/controller/owners）
      const queue = [];             // [{ id, gen }]
      const listeners = new Set();
      const cancelled = new Set();  // 主动取消的 AbortController（不计失败/重试）
      let active = 0;
      let version = 0;
      let disposed = false;
      let configStatus = 'loading'; // loading | ready | error
      let configPromise = null;
      let settings = {
        enabled: true, provider: 'bing', targetLanguage: 'zh',
        available: true, maxTextChars: 4000, ready: false,
      };

      const emit = () => { version += 1; for (const fn of Array.from(listeners)) { try { fn(); } catch (_) {} } };
      const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
      const getVersion = () => version;
      const getSettings = () => settings;
      const getMaxTextChars = () => settings.maxTextChars;
      const getTargetLanguage = () => resolveTarget();
      const getConfigStatus = () => (settings.ready ? 'ready' : configStatus);

      /** 当前设置下的实际目标语言（auto 只解析一次，随任务身份固定）。 */
      function resolveTarget(pref = settings.targetLanguage) {
        if (pref && pref !== 'auto') return pref;
        const lang = (navigator.language || document.documentElement.lang || 'zh').toLowerCase();
        if (lang.indexOf('zh') === 0) return 'zh';
        if (lang.indexOf('ja') === 0) return 'ja';
        if (lang.indexOf('ko') === 0) return 'ko';
        if (lang.indexOf('fr') === 0) return 'fr';
        if (lang.indexOf('de') === 0) return 'de';
        if (lang.indexOf('ru') === 0) return 'ru';
        return 'en';
      }
      /** 身份键用 JSON 数组，避免任何分隔符碰撞。 */
      function identity(text, sessionId) {
        return JSON.stringify([settings.provider, resolveTarget(), sessionId || '', text]);
      }
      function jobFor(text, sessionId) {
        const id = identity(text, sessionId);
        let job = jobs.get(id);
        if (!job) {
          job = {
            id,
            text,
            sessionId: sessionId || '',
            provider: settings.provider,
            targetLanguage: resolveTarget(),
            gen: 0,
            phase: 'idle',        // idle | debounce | queued | translating | retrying | exhausted | done
            attempt: 0,
            manual: false,
            debounceTimer: null,
            retryTimer: null,
            controller: null,
            owners: new Set(),
            translation: undefined,
            failed: false,
            error: '',
          };
          jobs.set(id, job);
        }
        return job;
      }
      function isActivePhase(job) {
        return job.phase === 'debounce' || job.phase === 'queued' ||
          job.phase === 'translating' || job.phase === 'retrying';
      }
      function inspect(id) {
        const job = jobs.get(id);
        return {
          translation: job ? job.translation : undefined,
          status: job ? (job.phase === 'translating' || job.phase === 'retrying' || job.phase === 'exhausted' ? job.phase : 'idle') : 'idle',
          failed: !!(job && job.failed),
          retryCount: job ? job.attempt : 0,
          error: job ? job.error : '',
        };
      }

      const get = (text, sessionId) => { const job = jobs.get(identity(text, sessionId)); return job ? job.translation : undefined; };
      const hasFailed = (text, sessionId) => { const job = jobs.get(identity(text, sessionId)); return !!(job && job.failed); };
      const getStatus = (text, sessionId) => inspect(identity(text, sessionId)).status;
      const getRetryCount = (text, sessionId) => inspect(identity(text, sessionId)).retryCount;
      const getLastError = (text, sessionId) => inspect(identity(text, sessionId)).error;

      /** 取消一个 job 的所有活动（防抖 / 排队 / 在途 / 退避），并让旧 gen 的响应全部失效。 */
      function cancelJob(job, clearFailure) {
        if (job.debounceTimer) { clearTimeout(job.debounceTimer); job.debounceTimer = null; }
        if (job.retryTimer) { clearTimeout(job.retryTimer); job.retryTimer = null; }
        if (job.controller) {
          const ac = job.controller;
          job.controller = null;
          cancelled.add(ac);
          try { ac.abort(); } catch (_) {}
        }
        job.gen += 1;
        job.phase = 'idle';
        job.attempt = 0;
        job.error = '';
        if (clearFailure) job.failed = false;
      }

      const setSettings = (next = {}, options = {}) => {
        if (!next || typeof next !== 'object') return;
        // 初始 /state 的迟到响应不得覆盖之后保存的新配置。
        if (options.initial && settings.ready) return;
        // 只接受真正的配置对象；{ ok:true }、{ error }、HTML/空响应绝不按默认值开启。
        if (!isConfigPayload(next)) return;
        const normalized = {
          enabled: next.enabled !== false,
          provider: PROVIDER_IDS.includes(next.provider) ? next.provider : 'bing',
          targetLanguage: next.targetLanguage === 'auto' ? 'auto' : 'zh',
          available: next.available !== false,
          maxTextChars: typeof next.maxTextChars === 'number' ? next.maxTextChars : 4000,
          // 只有显式 setSettings（/state 或 /config 返回）才算配置已加载。
          ready: next.ready !== false,
        };
        const previous = settings;
        const target = resolveTarget(normalized.targetLanguage);
        const configChanged = previous.provider !== normalized.provider ||
          resolveTarget(previous.targetLanguage) !== target;
        // 改渠道/语言时清掉旧配置下的所有活动任务；关自动/服务不可用时清掉自动任务。
        if (configChanged || normalized.enabled === false || normalized.available === false) {
          for (const job of jobs.values()) {
            if (!isActivePhase(job)) continue;
            if (configChanged && (job.provider !== normalized.provider || job.targetLanguage !== target)) {
              cancelJob(job, true);
            } else if (!job.manual && (normalized.enabled === false || normalized.available === false)) {
              cancelJob(job, false);
            }
          }
        }
        let changed = false;
        for (const key of Object.keys(normalized)) if (!Object.is(normalized[key], previous[key])) changed = true;
        settings = normalized;
        configStatus = 'ready';
        if (changed) emit();
      };

      /** 读取 /state；失败或非配置响应保持 error，供界面显示“重新读取配置”。 */
      function loadConfig() {
        if (disposed) return Promise.resolve(false);
        if (configPromise) return configPromise;
        if (!settings.ready) { configStatus = 'loading'; emit(); }
        configPromise = fetch(BASE + '/state')
          .then((r) => r.json())
          .then((data) => {
            if (!isConfigPayload(data)) {
              if (!settings.ready) { configStatus = 'error'; emit(); }
              return false;
            }
            setSettings(data, { initial: true });
            if (settings.ready) { configStatus = 'ready'; emit(); return true; }
            return false;
          })
          .catch(() => {
            if (!settings.ready) { configStatus = 'error'; emit(); }
            return false;
          })
          .finally(() => { configPromise = null; });
        return configPromise;
      }

      /** 登记订阅者信号；该身份所有订阅者失效（卸载 / 切会话）时取消请求。 */
      function addOwner(job, signal) {
        if (!signal) return;
        if (job.owners.has(signal)) return;
        job.owners.add(signal);
        const onAbort = () => {
          job.owners.delete(signal);
          if (job.owners.size === 0) drop(job);
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }

      /** 释放一个没有订阅者的 job；保留已完成的译文缓存与失败状态。 */
      function drop(job) {
        cancelJob(job, false);
        job.owners.clear();
        if (job.translation === undefined && !job.failed) jobs.delete(job.id);
      }

      function startJob(job, manual, immediate) {
        job.gen += 1;
        job.attempt = 0;
        job.manual = !!manual;
        job.failed = false;
        job.error = '';
        const gen = job.gen;
        if (immediate) {
          job.phase = 'queued';
          queue.push({ id: job.id, gen });
          pump();
          return;
        }
        job.phase = 'debounce';
        job.debounceTimer = setTimeout(() => {
          job.debounceTimer = null;
          if (disposed || job.gen !== gen || job.phase !== 'debounce') return;
          if (!settings.ready || (!job.manual && (!settings.enabled || !settings.available))) {
            job.phase = 'idle';
            emit();
            return;
          }
          job.phase = 'queued';
          queue.push({ id: job.id, gen });
          pump();
        }, DEBOUNCE_MS);
      }

      async function run(job, gen) {
        const ac = new AbortController();
        job.controller = ac;
        job.phase = 'translating';
        emit();
        const timeout = setTimeout(() => { if (job.controller === ac) ac.abort(); }, TIMEOUT_MS);
        try {
          const { masked, tokens } = protect(job.text);
          const res = await fetch(BASE + '/translate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: masked,
              targetLanguage: job.targetLanguage,
              provider: job.provider,
              sessionId: job.sessionId || undefined,
            }),
            signal: ac.signal,
          });
          let json = null;
          try { json = await res.json(); } catch (_) { json = null; }
          if (cancelled.has(ac) || disposed || job.gen !== gen) return;
          if (!json || json.ok !== true || typeof json.text !== 'string') throw makeFailure(json, res && res.status);
          const out = restore(json.text, tokens);
          if (out === null) {
            const error = new Error('protected tokens lost');
            error.code = 'TRANSLATION_CONTENT_INVALID';
            throw error;
          }
          if (job.gen !== gen) return;
          job.translation = out;
          job.failed = false;
          job.error = '';
          job.attempt = 0;
          job.phase = 'done';
        } catch (error) {
          // 静默取消（卸载 / 切会话 / 配置变更）不计为失败，也绝不安排重试。
          if (!disposed && !cancelled.has(ac) && job.gen === gen) {
            job.error = errorCode(error);
            // 自动重试与新任务共用同一队列和并发上限；2/4/8 秒，最多 3 次。
            if (isRetryable(error) && job.attempt < MAX_AUTO_RETRY) {
              job.attempt += 1;
              job.phase = 'retrying';
              const retryGen = gen;
              const timer = setTimeout(() => {
                job.retryTimer = null;
                if (disposed || job.gen !== retryGen) return;
                job.phase = 'queued';
                queue.push({ id: job.id, gen: retryGen });
                pump();
              }, RETRY_DELAYS_MS[job.attempt - 1]);
              job.retryTimer = timer;
            } else {
              job.failed = true;
              job.attempt = 0;
              job.phase = 'exhausted';
            }
          }
        } finally {
          cancelled.delete(ac);
          clearTimeout(timeout);
          // 只清理本次 controller；旧代任务绝不删除同身份新任务的 controller / 状态。
          if (job.controller === ac) job.controller = null;
          active -= 1;
          emit();
          pump();
        }
      }

      function pump() {
        if (disposed) return;
        while (active < MAX_CONCURRENT && queue.length > 0) {
          const entry = queue.shift();
          const job = jobs.get(entry.id);
          if (!job || job.gen !== entry.gen || job.phase !== 'queued') continue;
          if (job.translation !== undefined) { job.phase = 'done'; continue; }
          if (!settings.ready || (!job.manual && (!settings.enabled || !settings.available))) {
            job.phase = 'idle';
            continue;
          }
          active += 1;
          run(job, entry.gen);
        }
      }

      function request(text, sessionId, signal, options = {}) {
        if (disposed || typeof text !== 'string' || !text) return '';
        if (signal && signal.aborted) return '';
        const force = options === true || !!(options && options.force);
        // 完整配置加载前，手动和自动都绝不外发（不能回落到默认 Bing）。
        if (!settings.ready) return '';
        // 关闭自动 / 已知服务不可用时只允许用户显式手动翻译。
        if (!force && (!settings.enabled || !settings.available)) return '';
        const job = jobFor(text, sessionId);
        if (job.translation !== undefined) return job.id;
        addOwner(job, signal);
        // 防抖 / 排队 / 在途 / 退避 / 已耗尽：一律由原生命周期负责；
        // 退避期间的重新渲染绝不会重置计数或再开一条 120ms 防抖。
        // 已耗尽只能由显式“重试”重置；重渲染带来的 force 不再开新周期。
        if (isActivePhase(job) || job.phase === 'exhausted') return job.id;
        startJob(job, force, false);
        return job.id;
      }

      /** 手动重试：使用调用方传入的会话身份，立即排队并重置自动重试计数。 */
      function retry(texts, signal, sessionId) {
        if (disposed) return;
        if (!settings.ready) return;
        if (signal && signal.aborted) return;
        for (const text of texts || []) {
          const job = jobFor(text, sessionId);
          if (job.translation !== undefined) continue;
          cancelJob(job, true);
          addOwner(job, signal);
          startJob(job, true, true);
        }
      }

      function dispose() {
        disposed = true;
        for (const job of jobs.values()) cancelJob(job, false);
        jobs.clear();
        queue.length = 0;
        cancelled.clear();
        listeners.clear();
      }

      let lastSessionId = '';
      const rememberSession = (id) => { if (id) lastSessionId = id; };
      const getLastSessionId = () => lastSessionId;

      return {
        subscribe, getVersion, identity, inspect,
        get, hasFailed, getStatus, getRetryCount, getLastError,
        rememberSession, getLastSessionId,
        getSettings, setSettings, loadConfig, getConfigStatus, getTargetLanguage,
        getMaxTextChars, request, retry, dispose,
      };
    }

    const engine = createEngine();

    // ---- 一个小工具条：无边框、无背景卡片、不新增聊天消息 ----
    const BAR_STYLE = {
      display: 'flex', alignItems: 'center', gap: '8px',
      minHeight: '20px', margin: '2px 0', fontSize: '12px',
      lineHeight: '18px', opacity: '0.75', userSelect: 'none',
    };
    const BTN_STYLE = {
      background: 'none', border: 'none', padding: 0, margin: 0,
      font: 'inherit', fontSize: 'inherit', lineHeight: 'inherit',
      color: 'var(--dsw-alias-label-link, inherit)',
      cursor: 'pointer', textDecoration: 'none',
    };

    function Toolbar({ state, onToggle, onRetry, onRedetect, onManual, onUseBing, onReloadConfig }) {
      const buttons = [];
      // 有译文才提供切换；没有译文时切换按钮无意义。
      if (state.hasTranslation) {
        buttons.push(h('button', { key: 't', type: 'button', style: BTN_STYLE, onClick: onToggle },
          state.view === 'original' ? L('查看译文', 'Show translation') : L('查看原文', 'Show original')));
      }
      if (state.status === 'retrying' || state.status === 'exhausted') {
        buttons.push(h('button', { key: 'r', type: 'button', style: BTN_STYLE, onClick: onRetry },
          state.status === 'retrying' ? L('立即重试', 'Retry now') : L('重试', 'Retry')));
      }
      // 渠道类失败（缺会话 / 渠道不可用）给出一键切回免费渠道。
      if (state.status === 'exhausted' && state.useBing) {
        buttons.push(h('button', { key: 'b', type: 'button', style: BTN_STYLE, onClick: onUseBing },
          L('改用 Bing', 'Use Bing')));
      }
      // 未自动激活 / 关闭自动 / 信号不明 / 服务未挂载时才显示手动入口。
      if (state.showManual) {
        buttons.push(h('button', { key: 'm', type: 'button', style: BTN_STYLE, onClick: onManual },
          L('翻译本段', 'Translate this step')));
      }
      if (state.status === 'unavailable') {
        buttons.push(h('button', { key: 'd', type: 'button', style: BTN_STYLE, onClick: onRedetect },
          L('重新检测', 'Re-detect')));
      }
      if (state.showReload) {
        buttons.push(h('button', { key: 'cfg', type: 'button', style: BTN_STYLE, onClick: onReloadConfig },
          L('重新读取配置', 'Reload configuration')));
      }
      return h('div', { style: BAR_STYLE, 'data-execution-narration': 'toolbar' },
        [state.label ? h('span', { key: 's', style: { opacity: '0.8' } }, state.label) : null, ...buttons]);
    }

    // ---- 包裹内置 AssistantNodeView ----
    // 工厂：为每个被包裹 entry 生成「闭包绑定原组件」的包裹组件，
    // 不用共享可变 holder，HMR / 多 entry 场景不会串味。__enWrapped
    // 指向真正的内置组件，便于 HMR 时先解包再重包（避免二次包裹）。
    function makeWrapped(Original) {
      function WrappedAssistantView(props) {
        const node = props.node;
        const data = (node && node.data) || {};
        const blocks = Array.isArray(data.blocks) ? data.blocks : [];

        const spec = props.turnProcess && props.turnProcess.spec;
        // data.step / answerStep 必须是明确数字；缺失、字符串或 null 一律只给手动入口。
        const step = typeof data.step === 'number' && Number.isFinite(data.step) ? data.step : null;
        const rawAnswerStep = spec ? spec.answerStep : null;
        const answerStep = typeof rawAnswerStep === 'number' && Number.isFinite(rawAnswerStep) ? rawAnswerStep : null;
        const hasAnswerSignal = answerStep !== null;
        const isAnswer = hasAnswerSignal && step !== null && step === answerStep;
        const status = data.status;
        const isRunning = status === 'running' || status === 'streaming' || status === 'pending';
        const isComplete = status === 'completed' || status === 'settled' || status === 'done' || status === 'complete';
        const isReasoningGroup = props.groupPart === 'reasoning';
        const canAuto = hasAnswerSignal && step !== null && isComplete && !isAnswer && !isReasoningGroup;

        // 手动许可绑定「当前会话 + 当前正文节点」，不跨会话/节点复用。
        const [manualPermit, setManualPermit] = React.useState(null);
        const [showOriginal, setShowOriginal] = React.useState(false);
        const version = React.useSyncExternalStore(engine.subscribe, engine.getVersion);
        // 卸载 / 会话切换时取消本节点持有的请求；身份键含会话、渠道与语言。
        const ownerSignal = React.useMemo(() => {
          const ac = new AbortController();
          return ac;
        }, [props.sessionId]);
        React.useEffect(() => () => ownerSignal.abort(), [ownerSignal]);

        const settings = engine.getSettings();
        const sessionKey = props.sessionId || '';
        // 手动许可同时绑定会话、正文节点实例、实际目标语言与渠道；任一变化都需重新点击。
        const manualKey = JSON.stringify([sessionKey, settings.provider, engine.getTargetLanguage(), step]);
        const manual = settings.ready && manualPermit === manualKey;
        // 完整配置加载前手动与自动都不外发；关闭自动或已知服务不可用时保留手动入口。
        const autoActive = canAuto && settings.ready && settings.enabled && settings.available;
        const active = autoActive || manual;

        const plans = React.useMemo(() => blocks.map((b, i) => {
          if (!b || b.kind !== 'text' || typeof b.text !== 'string') return null;
          const running = isRunning && i === blocks.length - 1;
          const frags = splitFragments(b.text, running, engine.getMaxTextChars());
          return frags.map((f) => ({ text: f.text, complete: f.complete, skip: !shouldTranslate(f.text) }));
        }), [blocks, isRunning, version]);

        const allTexts = React.useMemo(() => {
          const out = [];
          for (const plan of plans) if (plan) for (const f of plan) if (!f.skip) out.push(f.text);
          return out;
        }, [plans]);

        React.useEffect(() => {
          engine.rememberSession(props.sessionId);
          if (!active || isReasoningGroup) return;
          for (const plan of plans) {
            if (!plan) continue;
            for (const f of plan) {
              // 只翻「完整」段落；未完成的文本继续显示原文。
              // 手动「翻译本段」时 force=true，即使探测到服务不可用也允许尝试一次。
              if (f.complete && !f.skip) engine.request(f.text, props.sessionId, ownerSignal.signal, manual);
            }
          }
        }, [active, plans, props.sessionId, ownerSignal, manual]);

        // 状态与视图分离：状态只用于说明，不锁死按钮文字。
        const statuses = allTexts.map((t) => engine.getStatus(t, props.sessionId));
        const retryIndex = statuses.indexOf('retrying');
        const anyRetrying = retryIndex !== -1;
        const anyTranslating = statuses.includes('translating');
        const anyExhausted = allTexts.some((t) => engine.hasFailed(t, props.sessionId));
        const anyTranslated = allTexts.some((t) => engine.get(t, props.sessionId));
        const unavailable = !settings.available;
        const configStatus = engine.getConfigStatus();
        const configReady = settings.ready;
        const configFailed = !configReady && configStatus === 'error';
        // groupPart==="reasoning" 时内置 AssistantMarkdown 会跳过全部 text 块
        // （只渲染 reasoning 体，由官方 CoT 插件负责）。此时没有任何可译文本
        // 会显示，直接委派、连工具条也不渲染，避免留下无意义的悬浮按钮。
        const hasTranslatable = allTexts.length > 0 && !isReasoningGroup;
        // 失败片段回原文、成功片段显示译文，避免「一处失败整段回退」。
        // 没有任何译文时视图必然停在原文，按钮文字据此如实反映。
        const effectiveShowOriginal = showOriginal || !anyTranslated;

        let newBlocks = blocks;
        if (active && hasTranslatable && !isReasoningGroup && !effectiveShowOriginal) {
          let changed = false;
          newBlocks = blocks.map((b, i) => {
            const plan = plans[i];
            if (!b || b.kind !== 'text' || !plan) return b;
            const text = plan.map((f) => (f.skip ? f.text : (engine.get(f.text, props.sessionId) || f.text))).join('');
            if (text === b.text) return b;
            changed = true;
            return { ...b, text };
          });
          if (!changed) newBlocks = blocks;
        }

        const translatedNode = newBlocks === blocks
          ? node
          : { ...node, data: { ...data, blocks: newBlocks } };
        const builtin = h(Original, { ...props, node: translatedNode });

        // 重新探测官方翻译服务是否可用（服务可能只是暂时未挂载）。
        function redetect() {
          fetch(BASE + '/providers')
            .then((r) => r.json())
            .then((data) => {
              engine.setSettings({ ...engine.getSettings(), available: data.available !== false });
            })
            .catch(() => { /* 保持原状态 */ });
        }

        // 渠道类失败（模型渠道缺会话 / 渠道不可用）时一键切回免费 Bing。
        function useBing() {
          const cur = engine.getSettings();
          fetch(BASE + '/config', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: cur.enabled, provider: 'bing', targetLanguage: cur.targetLanguage }),
          })
            .then((r) => r.json())
            .then((j) => {
              if (!j.ok) return;
              engine.setSettings({ ...cur, provider: 'bing' });
              engine.retry(allTexts, ownerSignal.signal, props.sessionId);
            })
            .catch(() => { /* 保持原状态 */ });
        }

        // 只显示一条小工具条；状态用独立小字说明，按钮不因失败消失。
        if (!hasTranslatable) return builtin;
        const retryCount = anyRetrying ? engine.getRetryCount(allTexts[retryIndex], props.sessionId) : 0;
        const failedText = allTexts.find((t) => engine.hasFailed(t, props.sessionId)) || allTexts[0];
        const errCode = anyExhausted ? engine.getLastError(failedText, props.sessionId) : '';
        const channelName = providerShortLabel(engine.getSettings().provider);
        const failLabel = errCode === 'TRANSLATION_SESSION_REQUIRED'
          ? L('模型渠道需在对话中使用 · 显示原文', 'Model provider needs an active conversation · showing original')
          : errCode === 'TRANSLATION_UNAVAILABLE'
            ? L(`所选渠道（${channelName}）当前不可用 · 显示原文`, `Selected provider (${channelName}) is unavailable · showing original`)
            : errCode === 'TRANSLATION_TIMEOUT' || errCode === 'NETWORK'
              ? L(`${channelName} 翻译失败（网络或超时）· 已显示原文`, `${channelName} translation failed (network or timeout) · showing original`)
              : L(`${channelName} 翻译失败 · 已显示原文`, `${channelName} translation failed · showing original`);
        const canUseBing = anyExhausted
          && (errCode === 'TRANSLATION_SESSION_REQUIRED' || errCode === 'TRANSLATION_UNAVAILABLE')
          && engine.getSettings().provider !== 'bing';
        const toolbarState = {
          label: !configReady
            ? (configFailed
                ? L('翻译配置读取失败 · 尚未发送文本', 'Failed to load translation configuration · nothing sent')
                : L('正在读取翻译配置…', 'Loading translation configuration…'))
            : unavailable
              ? L('官方翻译服务未挂载 · 显示原文', 'Official translator unavailable · showing original')
              : anyRetrying
                ? L(`翻译失败，正在自动重试（${retryCount}/3）…`, `Translation failed, auto-retrying (${retryCount}/3)…`)
                : anyExhausted
                  ? failLabel
                  : anyTranslating
                    ? L('翻译中…', 'Translating…')
                    : '',
          view: effectiveShowOriginal ? 'original' : 'translated',
          status: !configReady
            ? (configFailed ? 'config-error' : 'config-loading')
            : unavailable ? 'unavailable' : anyRetrying ? 'retrying' : anyExhausted ? 'exhausted' : anyTranslating ? 'translating' : 'idle',
          hasTranslation: anyTranslated,
          useBing: canUseBing,
          showManual: configReady && !active,
          showReload: configFailed,
        };

        return h(React.Fragment, null,
          h(Toolbar, {
            state: toolbarState,
            onToggle: () => setShowOriginal((v) => !v),
            onRetry: () => engine.retry(allTexts, ownerSignal.signal, props.sessionId),
            onRedetect: () => redetect(),
            onUseBing: () => useBing(),
            onManual: () => setManualPermit(manualKey),
            onReloadConfig: () => engine.loadConfig(),
          }),
          builtin
        );
      }
      WrappedAssistantView.__enWrapped = Original;
      return WrappedAssistantView;
    }

    // ---- 插件详情页设置卡片 ----
    const CARD = {
      display: 'flex', flexDirection: 'column', gap: '12px',
      fontSize: '13px', lineHeight: '1.6',
      color: 'var(--dsw-alias-label-primary, inherit)',
    };
    const NOTICE = {
      padding: '10px 12px', borderRadius: '6px',
      background: 'var(--dsw-alias-markdown-code-block, rgba(127,127,127,0.08))',
      borderLeft: '3px solid var(--dsw-alias-state-warning-primary, #d89614)',
      fontSize: '12px', lineHeight: '1.7',
    };
    const ROW = { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' };
    const LABEL = { minWidth: '96px', opacity: '0.85' };
    const SELECT = {
      background: 'transparent',
      color: 'var(--dsw-alias-label-primary, inherit)',
      border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.35))',
      borderRadius: '4px', padding: '3px 6px', fontSize: '12px',
    };
    const BTN = {
      background: 'transparent',
      color: 'var(--dsw-alias-label-primary, inherit)',
      border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.35))',
      borderRadius: '4px', padding: '4px 10px', cursor: 'pointer', fontSize: '12px',
    };

    const PROVIDERS_PAID = ['llm'];

    function providerLabel(id) {
      const map = {
        bing: L('Bing（免费匿名，默认）', 'Bing (free anonymous, default)'),
        google: L('Google（免费匿名）', 'Google (free anonymous)'),
        llm: L('所选辅助模型（可能计费）', 'Selected auxiliary model (may be billed)'),
      };
      return map[id] || id;
    }

    /** 工具条与隐私提示里的短渠道名，必须对应实际接收方。 */
    function providerShortLabel(id) {
      const map = {
        bing: 'Bing',
        google: 'Google',
        llm: L('辅助模型', 'Auxiliary model'),
      };
      return map[id] || map.bing;
    }

    /** 隐私说明按渠道与计费属性分别说明实际接收方。 */
    function privacyText(provider) {
      if (provider === 'google') {
        return L(
          '隐私提示：待翻译文本将被发送给第三方翻译服务 Google（免费匿名端点），可能包含项目代码、文件内容或其他私有信息。启用即表示你已知悉。',
          'Privacy: text to be translated is sent to Google (free anonymous endpoint) and may contain project code, file contents, or other private information. Enabling acknowledges this.');
      }
      if (provider === 'llm') {
        return L(
          '隐私提示：待翻译文本将被发送给 DeepSeek 辅助模型（默认 DeepSeek Flash；按当前账号额度或 API Key 计费，需要活跃会话，翻译记录会写入该会话的本地日志），可能包含项目代码、文件内容或其他私有信息。启用即表示你已知悉。',
          'Privacy: text is sent to the DeepSeek auxiliary model (DeepSeek Flash by default; billed through the current account quota or API key, requires an active session, and translation records are written to that session\'s local log). It may contain project code, file contents, or other private information.');
      }
      return L(
        '隐私提示：待翻译文本将被发送给第三方翻译服务 Bing（免费匿名端点），可能包含项目代码、文件内容或其他私有信息。启用即表示你已知悉。',
        'Privacy: text to be translated is sent to Bing (free anonymous endpoint) and may contain project code, file contents, or other private information. Enabling acknowledges this.');
    }

    function SettingsCard() {
      const [state, setState] = React.useState(null);
      const [providers, setProviders] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      const [testResult, setTestResult] = React.useState({}); // { providerId: { status, text } }

      React.useEffect(() => {
        const ac = new AbortController();
        // 配置由引擎统一读取；渠道探测独立异步，避免模型渠道探测拖慢首屏。
        if (engine.getSettings().ready) {
          setState({ ...engine.getSettings() });
        } else {
          engine.loadConfig().then((ok) => {
            if (ac.signal.aborted) return;
            if (ok) setState({ ...engine.getSettings() });
            else setError(L('读取配置失败', 'Failed to load configuration'));
          });
        }
        fetch(BASE + '/providers', { signal: ac.signal })
          .then((r) => r.json())
          .then((providersJson) => setProviders(providersJson && Array.isArray(providersJson.groups) ? providersJson : null))
          .catch(() => setProviders(null));
        return () => ac.abort();
      }, []);

      function reloadConfig() {
        setError('');
        engine.loadConfig().then((ok) => {
          if (ok) setState({ ...engine.getSettings() });
          else setError(L('读取配置失败', 'Failed to load configuration'));
        });
      }

      async function save(next) {
        setBusy(true);
        setError('');
        try {
          const r = await fetch(BASE + '/config', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(next),
          });
          const j = await r.json();
          if (!j.ok) throw new Error(j.error || 'save failed');
          const s = { ...(state || {}), ...next };
          engine.setSettings(s);
          setState(s);
        } catch (e) {
          setError(String(e.message || e));
        } finally {
          setBusy(false);
        }
      }

      async function testProvider(providerId, isPaid) {
        setTestResult((prev) => ({ ...prev, [providerId]: { status: 'testing', text: '' } }));
        try {
          const body = { text: SAMPLE, targetLanguage: 'zh', provider: providerId };
          if (isPaid) {
            const sid = engine.getLastSessionId();
            if (!sid) {
              setTestResult((prev) => ({ ...prev, [providerId]: { status: 'error', text: L('需先打开任意对话', 'Open any conversation first') } }));
              return;
            }
            body.sessionId = sid;
          }
          const r = await fetch(BASE + '/translate', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const j = await r.json();
          if (j.ok) setTestResult((prev) => ({ ...prev, [providerId]: { status: 'ok', text: j.text } }));
          else setTestResult((prev) => ({ ...prev, [providerId]: { status: 'error', text: j.error || 'failed' } }));
        } catch (e) {
          setTestResult((prev) => ({ ...prev, [providerId]: { status: 'error', text: String(e.message || e) } }));
        }
      }

      function confirmPaidTest(providerId) {
        if (window.confirm(L('本次测试会调用辅助模型，可能消耗额度，确认继续？', 'This test calls the auxiliary model and may consume quota. Continue?'))) {
          testProvider(providerId, true);
        }
      }

      const cur = state || { ...DEFAULTS, available: true, maxTextChars: 4000 };

      function renderGroup(kind) {
        const groups = (providers && providers.groups) || [];
        const list = groups.filter((g) => g.kind === kind).flatMap((g) => g.providers);
        if (!list.length) return null;
        const isPaid = kind === 'paid';
        return [
          h('div', {
            key: kind + '-title',
            style: { fontSize: '12px', opacity: '0.7', marginTop: isPaid ? '4px' : 0 },
          }, isPaid ? L('模型渠道（可能计费）', 'Model (may be billed)') : L('免费渠道', 'Free')),
          ...list.map((p) => {
            const r = testResult[p.id];
            const canTest = !!state && !busy && p.available && (!isPaid || !!engine.getLastSessionId());
            return h('label', {
              key: p.id,
              style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },
            },
              h('input', {
                type: 'radio', name: 'provider', value: p.id,
                checked: (cur.provider || 'bing') === p.id,
                disabled: busy || !state || !p.available,
                onChange: () => save({ ...cur, provider: p.id }),
              }),
              h('span', {}, providerLabel(p.id) + (p.available ? '' : ' · ' + L('不可用', 'unavailable'))),
              h('button', {
                type: 'button', style: BTN, disabled: !canTest,
                title: isPaid && !engine.getLastSessionId() ? L('需先打开任意对话', 'Open any conversation first') : undefined,
                onClick: () => (isPaid ? confirmPaidTest(p.id) : testProvider(p.id, false)),
              }, isPaid ? L('测试（计费）', 'Test (billed)') : L('测试', 'Test')),
              r ? h('span', {
                style: {
                  fontSize: '11px', opacity: '0.75', maxWidth: '320px',
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                },
              },
                r.status === 'testing' ? L('测试中…', 'Testing…')
                  : r.status === 'ok' ? '✓ ' + r.text
                  : '✗ ' + r.text) : null
            );
          }),
        ];
      }

      return h('div', { style: CARD, 'data-execution-narration': 'settings' },
        h('div', { style: NOTICE, role: 'note' }, privacyText(cur.provider)),
        h('div', { style: ROW },
          h('span', { style: LABEL }, L('自动翻译', 'Auto translate')),
          h('input', {
            type: 'checkbox', disabled: busy || !state,
            checked: cur.enabled !== false,
            onChange: (e) => save({ ...cur, enabled: e.target.checked }),
          }),
          h('span', { style: { opacity: 0.65, fontSize: '12px' } },
            cur.enabled !== false
              ? L('已启用：英文过程叙述自动显示为简体中文', 'On: English narration is shown in Chinese')
              : L('已关闭：显示全部原文（仍可单条手动翻译）', 'Off: original only (manual translate still available)'))),
        h('div', { style: ROW },
          h('span', { style: LABEL }, L('翻译服务', 'Service')),
          providers
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', flex: 1, minWidth: 0 } },
                [renderGroup('free'), renderGroup('paid')])
            : h('span', { style: { opacity: 0.6, fontSize: '12px' } },
                L('读取渠道中…', 'Loading providers…'))),
        PROVIDERS_PAID.includes(cur.provider)
          ? h('div', { style: NOTICE },
                L('模型渠道可能产生费用：默认使用辅助模型（DeepSeek Flash），按账号额度或 API Key 计费；测试与翻译都需要活跃会话。',
                  'Model providers may incur charges: translation uses the auxiliary model (DeepSeek Flash by default), billed through the account quota or API key; both testing and translation require an active session.'))
          : null,
        h('div', { style: ROW },
          h('span', { style: LABEL }, L('目标语言', 'Target language')),
          h('select', {
            style: SELECT, disabled: busy || !state, value: cur.targetLanguage || 'zh',
            onChange: (e) => save({ ...cur, targetLanguage: e.target.value }),
          },
            h('option', { value: 'zh' }, L('简体中文 zh（默认）', 'Simplified Chinese zh (default)')),
            h('option', { value: 'auto' }, L('跟随界面语言 auto', 'Follow UI language auto')))),
        h('div', { style: ROW },
          h('button', {
            type: 'button', style: BTN, disabled: busy || !state,
            onClick: () => save({ ...DEFAULTS }),
          }, L('恢复默认设置', 'Restore defaults')),
          h('span', { style: { opacity: 0.6, fontSize: '12px' } },
            state
              ? (state.available
                  ? L('翻译服务可用', 'Translator available') + ' · ≤' + state.maxTextChars + ' ' + L('字符/段', 'chars/segment')
                  : L('未检测到官方翻译服务，将显示原文', 'Official translator missing; showing original'))
              : L('读取配置中…', 'Loading…'))),
        error ? h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-state-error-primary, #d03050)' } },
          error,
          !state ? h('button', { type: 'button', style: { ...BTN, marginLeft: '8px' }, onClick: reloadConfig },
            L('重新读取配置', 'Reload configuration')) : null) : null
      );
    }

    // ---- apply ----
    function apply(ctx) {
      const wrapped = new Map(); // entry -> 原 component

      function findBuiltin() {
        let list;
        try { list = ctx.slots.entries('conversation.chat.node') || []; }
        catch (_) { return null; }
        // entries() 按 priority 升序；找声明了 reasoning.body 的
        // assistant-step entry（内置渲染器），跳过我们自己的包裹产物。
        for (const e of list) {
          if (!e || !e.options || e.options.key !== 'assistant-step') continue;
          if (!e.children || !e.children['conversation.chat.reasoning.body']) continue;
          return e;
        }
        return null;
      }

      function tryWrap() {
        const e = findBuiltin();
        if (!e) return;
        const already = e.component && e.component.__enWrapped;
        if (already && wrapped.has(e)) return;      // 已是我们生成的包裹组件
        if (wrapped.has(e)) return;                 // 已被本插件包裹（防御）
        const original = already ? e.component.__enWrapped : e.component;
        wrapped.set(e, original);
        e.component = makeWrapped(original);
      }

      ctx.effect(() => {
        const disposers = [];

        // 客户端启动即读取配置（不依赖用户打开设置卡）。加载完成前
        // engine.ready=false，手动和自动翻译一律不外发；失败可重新读取。
        engine.loadConfig();

        // 插件详情页配置卡片（key = 包名）。
        try {
          disposers.push(ctx.slots.inject('plugins.bundle.config', () =>
            ctx.slots.register(
              { name: 'plugins.bundle.config', key: PKG },
              SettingsCard,
            )));
        } catch (error) {
          console.error('[dsh-execution-narration] 设置卡片注册失败：', error);
        }

        // 注册变化（含 HMR 重注册 / 内置 entry 迟到）时重新包裹。
        try {
          disposers.push(ctx.slots.subscribe('conversation.chat.node', tryWrap));
        } catch (error) {
          console.error('[dsh-execution-narration] 订阅失败：', error);
        }

        // 声明周期内包裹内置渲染器；另注册哨兵触发一次版本变更，
        // 让「会话已挂载后才启用」也能立即重渲染出译文。
        try {
          disposers.push(ctx.slots.inject('conversation.chat.node', () => {
            tryWrap();
            return ctx.slots.register(
              { name: 'conversation.chat.node', key: 'execution-narration-sentinel' },
              () => null,
            );
          }));
        } catch (error) {
          console.error('[dsh-execution-narration] assistant-step 包裹失败：', error);
        }

        // 立即尝试一次（内置 entry 可能已存在）。
        tryWrap();

        return () => {
          // 先还原组件，再释放哨兵（释放会触发重渲染，此时读到的已是原组件）。
          for (const [e, original] of wrapped) {
            try { e.component = original; } catch (_) {}
          }
          wrapped.clear();
          for (const d of disposers) { try { d(); } catch (_) {} }
          engine.dispose();
        };
      });
    }

    return { inject: ['slots'], apply };
  },
});
