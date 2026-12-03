# 隔离测试（68 项）

不启动 DSH、不重启宿主，直接用 Node 加载真实的 `lib/index.js` / `lib/client.js`，用桩件替换
`schemastery`、React、`fetch` 与宿主 `ctx`，覆盖 host 路由、翻译引擎重试状态机、工具条四态与设置卡分组。

| 文件 | 覆盖 | 项数 |
|---|---|---|
| `test-host.mjs` | `/state` `/providers` `/translate` `/config` 路由与 translator 缺失降级 | 22 |
| `test-client-engine.mjs` | 分段、占位符保护、缓存、重试 2/4/8 秒 ×3、abort | 16 |
| `test-client-toolbar.mjs` | 工具条四态、失败原因、改用 Bing、付费会话标签 | 14 |
| `test-settings-card.mjs` | 免费/付费分组、默认渠道、付费测试置灰、加载态 | 16 |

运行（任意 Node ≥ 22）：

```sh
node test/test-host.mjs
node test/test-client-engine.mjs
node test/test-client-toolbar.mjs
node test/test-settings-card.mjs
```

每个脚本以 `ALL … CHECKS PASSED` 结尾、退出码 0 即通过；`hermes-stub/` 只是
`@deepseek-ai/schemastery` 的最小桩件，供 `lib/index.js` 在纯 Node 下被 import。

> 本目录不在 npm 包内（`package.json` 的 `files` 白名单不含 `test`），仅用于本地回归。
