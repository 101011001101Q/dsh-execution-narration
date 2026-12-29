# 隔离与集成测试

不启动 DSH、不重启宿主，直接用 Node 加载真实的 `lib/index.js` / `lib/client.js`，用桩件替换
`schemastery`、React、`fetch` 与宿主 `ctx`；集成脚本则用合成内存环境串起真实客户端与 Host 路由。
测试不访问真实会话、不发真实翻译或模型请求。

| 文件 | 覆盖 |
|---|---|
| `test-host.mjs` | `/state` `/providers` `/translate` `/config` 路由、三渠道探测（免费 Bing/Google + 模型 `llm`，缺辅助模型时 `llm` 不可用）、`llm` 会话透传、稳定错误码与经校验的 `upstreamStatus`、translator 缺失降级 |
| `test-client-engine.mjs` | 请求身份（会话 + 渠道 + 实际目标语言 + 原文）隔离、分段、占位符保护、缓存、单飞、并发上限、自动重试 2/4/8 秒 ×3 与不可重试错误、abort |
| `test-client-toolbar.mjs` | 工具条四态、无明确 `answerStep` / 缺信号时仅手动入口、失败原因、改用 Bing、模型渠道会话标签 |
| `test-settings-card.mjs` | 免费/模型渠道分组、三个渠道、默认渠道、逐渠道隐私文案、模型测试置灰与加载态 |
| `test-client-lifecycle.mjs` | 真实包裹组件的生命周期：同文多会话、切换渠道/语言、迟到响应、取消、关闭自动后手动可用、未知 `answerStep`、最终回答、流式步骤与 0.4 的 `settled` 状态 |
| `test-integration.mjs` | 真实客户端与 Host 路由的往返：429 / 503 / 400、自动重试边界、手动重试保留原会话、`llm` 无会话被拒 |

运行（任意 Node ≥ 22）：

```sh
node test/test-host.mjs
node test/test-client-engine.mjs
node test/test-client-toolbar.mjs
node test/test-settings-card.mjs
node test/test-client-lifecycle.mjs
node test/test-integration.mjs
```

每个脚本以 `ALL … CHECKS PASSED` 结尾、退出码 0 即通过；具体检查数以脚本实际输出为准。
测试合同对齐 **DSH 0.4.0-rc.1**：官方 translator 渠道为 `bing` / `google` / `llm`（`llm` 需要 `sessionId`），旧的 `deepseek-account` / `deepseek-official` 已退役。
`hermes-stub/` 只是 `@deepseek-ai/schemastery` 的最小桩件，供 `lib/index.js` 在纯 Node 下被 import。
`test-integration.mjs` 可用 `NARRATION_PLUGIN_ROOT=<另一份源码目录>` 指向对照副本运行。

> 本目录不在 npm 包内（`package.json` 的 `files` 白名单不含 `test`），仅用于本地回归。
