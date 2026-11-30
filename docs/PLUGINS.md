# 插件机制（扩展点）

OpenLog 是**全开源**的（MIT）。这里的「插件」不是商业版开关，而是让**任何人**（包括未来的你自己）
在不改核心代码的前提下扩展功能：加页面、加设置项、加接口、挂行为。

为什么要有它：如果每次扩功能都要改 `server/index.js`（3200 行）和 `client/src/App.tsx`，
上游一升级就冲突——分叉是这么产生的。四个扩展点把「加东西」变成「注册」。

## 四个扩展点

| 扩展点 | 能做什么 | 入口 |
|---|---|---|
| 前端页面 | 加侧栏入口与路由 | `client/src/plugins/registry.ts` |
| 设置项 | 加配置键，走同一套校验 | `server/routes/settings.js#registerSettingsSchema` |
| 接口 | 加 REST 路由 | `server/plugins.js#registerPluginRouter` |
| 钩子 | 挂在日志/告警流上做审计、上报 | `server/plugins.js#registerHook` |

## 硬约束（都是踩坑换来的）

1. **前缀隔离**：页面路径 `/plugins/**`、设置键 `plugin.**`、路由挂载点 `/api/plugins/**`。
   越界直接抛错——Express 按注册顺序匹配，抢到了就是静默替换（`docker` 的 `/:op` 抢过专用路由）。
2. **没插件时零影响**：注册表为空时，路由表、设置键集合、侧栏项与不装插件时逐项相等。
   每个扩展点都有测试钉住这条（`server/__tests__/plugin-*.test.js`、`client/src/plugins/__tests__/`）。
3. **钩子必须同步且失败隔离**：`emitHook` 对每个处理函数独立 try/catch，插件抛错不影响日志采集；
   返回 Promise 只 warn 并忽略。钩子是**通知**，不是拦截——需要拦截请用路由中间件。

## 写一个插件

```js
// my-plugin/server/index.js
import express from 'express';
import { registerPluginRouter, registerHook } from 'openlog/server/plugins.js';
import { registerSettingsSchema } from 'openlog/server/routes/settings.js';

export function registerPlugin({ registerRouter, registerSettingsSchema: regSchema }) {
  // 1) 设置项
  regSchema({ 'plugin.myAudit.retentionDays': { type: 'number', label: '保留天数', min: 1, max: 3650, integer: true } });

  // 2) 接口
  const r = express.Router();
  r.get('/export', async (req, res) => { /* ... */ res.json({ rows: [] }); });
  registerRouter('/api/plugins/my-audit', r);

  // 3) 钩子：每条日志都过这里（同步、要快、自己 try/catch 兜底）
  registerHook('logIngested', (log, source) => { /* 落审计表 / 打点 */ });
}
```

前端：

```tsx
// my-plugin/client/index.js
import { lazy } from 'react';
import { registerPluginPages } from 'openlog/client/plugins/registry';
import { FileSearch } from 'lucide-react';

export function registerPlugin({ registerPages }) {
  registerPages([{
    path: '/plugins/my-audit',
    label: '我的审计',
    icon: FileSearch,
    component: lazy(() => import('./AuditPage')),
  }]);
}
```

启用：

```bash
OPENLOG_PLUGINS=1 \
OPENLOG_PLUGIN_SERVER=@my-org/openlog-plugin-server \
OPENLOG_PLUGIN_CLIENT=@my-org/openlog-plugin-client \
  npm start
```

`OPENLOG_PLUGINS` 不是 `1` 时完全跳过加载——核心永远可用。

## 钩子清单

| 名字 | 参数 | 时机 | 约定 |
|---|---|---|---|
| `logIngested` | `(log, source)` | 日志进入内存缓冲后 | 同步；异常被隔离 |
| `alertRaised` | `(alerts, ctx)` | 容量告警产生后 | 只读，改不了告警本身 |

新增钩子需要同时更新 `HOOK_NAMES` 与本文档——拼错的名字会在注册期抛错，不会静默不触发。
