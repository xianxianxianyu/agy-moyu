# `packages/moyu-console`：检索库与插件工作台（`moyu ui`）

零运行时 `npm install` 依赖的本地与 Tailnet Web 工作台，用于浏览 `~/.moyu/vault` 与 `.research` 中的因果 Mermaid 问题图检索库、查看原文证据与延伸专题报告、实时编辑问题图，并统一管理 `agy-moyu` 插件、检索通道密钥、自动更新与 `moyu` 桌面伴侣。

## 快速启动

通过 CLI 启动（推荐）：

```bash
moyu ui --open
```

或直接运行服务入口：

```bash
node packages/moyu-console/server.mjs \
  --vault-root ~/.moyu/vault \
  --extra-roots .research \
  --port 3847 \
  --host 127.0.0.1
```

默认监听 `http://127.0.0.1:3847`。支持 `--token <secret>`（或环境变量 `MOYU_HUB_TOKEN`）启用 Bearer 鉴权保护 `/mcp`、`/api/rpc/*` 及写入接口，支持 `--tailscale` 打印 Tailscale Serve 接入信息，支持 `--open` 自动打开浏览器。

### 编程接口

```js
import { createConsoleServer } from "./packages/moyu-console/server.mjs";

const consoleServer = await createConsoleServer({
  vaultRoot: "~/.moyu/vault",
  extraRoots: [".research"],
  port: 0,
  host: "127.0.0.1",
});

console.log(consoleServer.url);
await consoleServer.close();
```

## 界面与模块结构

前端采用全高无顶栏的 `72px` 左侧边栏布局，内置 `⌘K` 全局搜索与浅色/深色主题切换：

- **检索库**（`#/`、`#/vault/<slug>`）：展示问题图画布、前置/衍生节点编辑、`⌘Z` 撤销、单分支聚焦、`graph.mmd` 一键复制，以及右侧报告/节点证据/延伸专题分栏。
- **pstack**（`#/pstack`）：挂载交互式 `pstack Studio`（`/studio/pstack`），提供默认 `14px` 自适应缩放流程图（`12px` 到 `22px`）、`>5px` 拖拽平移防误触、光标缩放与右下角 HUD。
- **pele**（`#/pele`）：聚合 `~/.cache/agy-pele/diagrams.json` 与 Antigravity `plugin_data/agy-pele/diagrams.json` 的历史图表画廊，随外部 Agent `moyu pele render` 调用实时刷新。
- **设置**（`#/settings`）：管理检索通道密钥（`~/.config/secrets/keys.env`）、显示与流程图交互偏好（`GET/POST /api/ui/preferences` 同步至 `~/.moyu/config.json`）、GitHub 安装与 `GEMINI.md` 接入引导、CLI 自动更新与 `moyu` 桌面悬浮球。

后端核心模块：

- `server.mjs`：纯 Node HTTP 与 SSE 服务器，提供 `fs.watch` 与轮询兜底、REST API、静态资源与客户端分发路由（`/client/*`）。
- `lib/vault-store.mjs`：多根目录检索库发现、跨库全文搜索、编辑撤销栈、`qgraph.py` 同步/延伸以及 `quick.py` 节点检索补全。
- `lib/graph-utils.mjs`：Flowchart 解析、节点角色推断以及面向大型图谱的 1-hop / 2-hop 聚焦子图生成。
- `lib/pele-renderer.mjs`：服务端 SVG 渲染与语法校验（`obsidianmd/pele@1.13.0`，回退至内置 `vendor/pele.mjs`）。
- `lib/plugin-catalog.mjs`：汇总 `pstack` Playbook/技能/原则目录，以及跨存储合并的 `pele` 历史图表详情。
- `lib/provider-config.mjs`：安全读写 `~/.config/secrets/keys.env`（`chmod 600`）与检索通道连通性检测（绝不返回密钥原文）。
- `lib/ui-preferences.mjs`：持久化默认 `14px` 字体大小、`flowchartView`（`readable` / `fit`）与桌面端 `quickStage2Size`。
- `lib/hub-rpc.mjs` 与 `lib/mcp-handler.mjs`：供远程 `moyu` CLI 和 MCP 客户端调用的 RPC 与 JSON-RPC 端点。
- `lib/remote-client.mjs` 与 `lib/system-info.mjs`：远端客户端分发脚本生成、插件健康检查与 Orca Bot 桥接检测。
- `public/`：零构建前端界面（`index.html`、`styles.css`、`app.js`、`markdown.js`）。

## 测试

```bash
node --test packages/moyu-console/test/console.test.mjs
```
