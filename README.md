# agy-moyu

`agy-moyu`（CLI 命令名 `moyu`）将自服务 Agent CLI、本地与 Tailnet Web 控制台（`moyu ui` / `moyu service`）、原生跨平台桌面伴侣（`moyu`）以及零运行时依赖的 Google Antigravity 插件套件（`focus`、`pstack`、`pele`）整合为单一仓库。

## 核心组件

| 组件 | 入口 / 路径 | 用途 |
| :--- | :--- | :--- |
| **自服务 Agent CLI** | `moyu` / `agy-moyu` | 毫秒级本地检索库召回、多源增量搜索、离线 Playbook 读取、图谱计算与无头渲染 |
| **Web 控制台** | `moyu ui` / `moyu service` | 零构建网页工作台（默认 `http://127.0.0.1:3847`），提供检索库、pstack Studio、pele 画廊与设置中心 |
| **桌面伴侣** | `moyu`（[`packages/moyu-ball`](packages/moyu-ball/README.md)） | Tauri v2 原生悬浮球与两段式 Playbook 速查面板，支持 macOS、Windows 与 Linux |
| **Antigravity 插件套件** | `plugins/focus`、`plugins/pstack`、`plugins/pele` | 可独立按需软链到 `~/.gemini/config/plugins/`，无需 `npm install` 运行时依赖 |

## 快速安装

运行环境要求 `Node.js >= 20`；使用 `install.sh` 克隆或更新仓库需要 `git`，运行 `moyu search` 和 `moyu qgraph` 需要 `python3`。

### 方式一：一键脚本安装（推荐，macOS / Linux）

```bash
curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh
```

再次执行同一条命令会以快进方式更新干净的本地仓库，不会改动密钥文件、`~/.moyu/vault` 检索库或 `plugin_data/`。默认流程执行 4 项操作：

1. 将仓库克隆或快进拉取到 `~/.moyu/repo`（可用环境变量 `MOYU_HOME` 或 `AGY_MOYU_DIR` 覆盖）。
2. 将 `moyu` 与 `agy-moyu` 软链到 `~/.local/bin/`（可用 `AGY_MOYU_BIN_DIR` 修改）。
3. 开启每小时一次的后台自动更新（容器或 macOS `/Volumes/*` 外部卷自动降级为 `cli` 模式）。
4. 按需挂载 Antigravity 插件（`--plugins` / `--only=...`）或启动密钥向导（`--keys`）。

常用安装选项：

```bash
# 同时把 Antigravity 插件（或指定插件）链接到 ~/.gemini/config/plugins/
curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh -s -- --plugins
curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh -s -- --only=focus,pstack,pele

# 自定义自动更新模式、检测周期或直接配置检索密钥
curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh -s -- --auto-update=cli --update-interval=6h
curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh -s -- --no-auto-update
curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh -s -- --keys
```

### 方式二：通过 GitHub 全局安装 npm 包

```bash
npm i -g github:xianxianxianyu/agy-moyu
```

## Agent 自服务接入（无需拷贝 Skill 目录）

任意 Agent 可直接通过 shell 调用 `moyu`，无需复制插件或 Skill 目录。将以下规则写入 `~/.gemini/config/GEMINI.md`（同样兼容 `CLAUDE.md` 与 Orca Bot `SOUL.md`）：

```markdown
# Moyu CLI Self-Serving Routing

- 查历史沉淀与已有结论：先运行 `moyu recall "<问题>"`（<100ms 读本地检索库，按返回里的 `next` 决定下钻或补搜）。
- 查外部资料、库选型或最新动态：运行 `moyu search --objective "<问题>" --queries "<en_q1>" "<en_q2>"`（自动复用本地检索库缓存）。
- 需要结构化调研或工程流程剧本：运行 `moyu playbook list` / `moyu playbook get <name>`（如 `question-graph`），不熟参数时先看 `moyu help --agent`。
- 绘制框架图与流程图：编写 Mermaid 源码并通过 `moyu pele render` 渲染导出 PNG，在 Orca 中内联展示该 PNG（避免手写原生 HTML/CSS 充当架构图）。
```

也可以在 Web 控制台 `#/settings` 页面的「GitHub 安装与 Agent 接入」卡片中一键复制完整配置 Prompt 发给 Agent 自动写入。

## Web 控制台（`moyu ui`）

运行 `moyu ui --open` 启动前台控制台，或通过 `moyu service install` 常驻运行（默认地址 `http://127.0.0.1:3847`）。界面采用全高无顶栏的 `72px` 左侧边栏架构，内置 `⌘K` 全局搜索（同时覆盖检索库、Playbook/技能与 Pele 图表）、SSE 实时文件同步（`/api/events`）以及浅色（Paper）/深色（Obsidian Dark）主题切换：

- **检索库**（`#/`、`#/vault/<slug>`）：管理 `~/.moyu/vault`（及 `--extra-roots`）中的因果 Mermaid 问题图。支持在节点上直接添加前置问题（`+ 前置问题`）或衍生问题（`+ 衍生问题`），区分节点状态（已核实、待检索、延伸方向、焦点），切换单分支聚焦（`只看相关分支`），使用 `⌘Z` 撤销编辑，并一键复制 `graph.mmd`。右侧可拖拽分栏提供「报告」、「节点证据」（结构化 Markdown 渲染）与「延伸专题」（O(1) Pivot Seed 扩展）。
- **pstack**（`#/pstack`）：挂载完整交互式 **pstack Studio**（`/studio/pstack`），提供 26 套 Playbook 流程图、37 个工作流技能与 24 条工程原则。
- **pele**（`#/pele`）：本地历史流程图画廊，自动聚合 `~/.cache/agy-pele/diagrams.json` 与 Antigravity `plugin_data/agy-pele/diagrams.json`，外部 Agent 通过 `moyu pele render` 导出 PNG 或 SVG 时会自动备份入库并通过 `pele-changed` SSE 实时刷新，支持明暗主题同步渲染、缩放与复制 Mermaid 源码。
- **设置**（`#/settings`，左下角入口）：包含「检索通道」（配置 `~/.config/secrets/keys.env` 密钥与连通性测试）、「显示与流程图交互」、「GitHub 安装与 Agent 接入」、「自动更新」与「moyu 桌面悬浮球」5 个管理卡片。

### 流程图排版与交互体验

Playbook 流程图由 `plugins/pstack/sidecars/studio/shared/flowchart-svg.mjs` 渲染，并在 Web 控制台、`pstack Studio` 与桌面悬浮球之间保持一致的交互和持久化设置：

- **默认 `14px` 自适应排版**：支持 `12px` 到 `22px` 步进或滑块调节；SVG 矩形节点、圆角菱形判断节点、徽章胶囊与中英文折行按字号等比例缩放，避免文字溢出；`100%` 缩放时 SVG 中的 `14px` 对应屏幕真实 `14px`。
- **双视图模式**：默认开启 `1:1` 清晰可读视图（`readable`），也可切换为全图适应窗口（`fit` / `全览`），双击画布空白处可快速在两种模式间切换。
- **拖拽平移与光标缩放**：指针左/中键拖拽超过 `5px` 才进入平移状态，避免拖拽画布时误触节点复制；滚轮或触控板缩放以当前光标为中心（范围 `35%` 到 `260%`）。
- **右下角悬浮 HUD 与双向同步**：提供 `A- / 14px / A+` 与 `− / % / +` / `1:1` / `全览` 控件，调节结果通过 `GET/POST /api/ui/preferences` 写入 `~/.moyu/config.json` 的 `ui` 字段，并与 `#/settings` 双向实时同步。

## 7×24 常驻服务、Tailnet Hub 与自动更新

### 本地前台模式与 7×24 常驻 Hub

| 命令 | 适用场景 | 行为说明 |
| :--- | :--- | :--- |
| `moyu ui [--port 3847] [--open]` | 临时本地查看 | 在当前终端前台运行控制台；支持 `--vault-root`、`--extra-roots`、`--token`、`--tailscale` |
| `moyu service install [--tailscale] [--token <secret>]` | 7×24 主机常驻 | 安装 OS 守护进程（macOS `com.moyu.hub` LaunchAgent，Linux `moyu-hub.service` `systemd --user`）；若仓库位于 macOS `/Volumes/*` 则自动托管副本到 `~/.moyu/` |
| `moyu service status \| restart \| logs \| uninstall` | 守护进程运维 | 查看运行状态、重启、跟踪日志或卸载 |

### 跨机接入（Tailnet Hub）

在常驻主机通过 `moyu service install --tailscale` 开启 Tailscale Serve 后，在另一台客户端机器运行：

```bash
moyu connect https://<hub-host>:3847 [--token <secret>]
moyu status
```

连接后，`moyu recall`、`moyu search`、`moyu qgraph`、`moyu pele`、`moyu brief` 与 `moyu capabilities` 会自动转发到远端 Hub（可用 `--remote <hub-url>` 临时覆盖，或运行 `moyu disconnect [--clear-token]` 切回本地模式）。

### CLI 自动更新机制

| 模式 / 参数 | 行为 |
| :--- | :--- |
| `--auto-update=daemon`（默认） | 注册系统定时任务（macOS LaunchAgent / Linux `systemd --user` 定时器，每小时检查一次，零常驻内存）；容器或 `/Volumes/*` 环境自动降级为 `cli` |
| `--auto-update=cli` | 在执行前台 CLI 命令时以零阻塞子进程方式按间隔检查 |
| `--auto-update=off` / `--no-auto-update` | 仅在手动执行 `moyu update` 时更新 |

所有自动和手动更新均采用安全 `git pull --ff-only`：检测到工作区脏改动、非 `main` 分支或本地领先提交时会自动跳过保护；更新后运行冒烟自检，失败则自动回滚，并在更新完成后自动重启运行中的 Hub 服务与同步 `moyu` 桌面端。

```bash
moyu check                            # 检查 GitHub 是否有新提交
moyu update                           # 安全快进更新 + 自检 + 重启 Hub + 同步桌面端
moyu update auto status               # 查看当前自动更新模式、定时器与最近结果
moyu update auto enable --interval 6h # 调整检查周期（300s - 604800s，默认 1h）
moyu update auto disable              # 关闭后台自动更新
moyu update auto logs                 # 查看 ~/.moyu/logs/updater.log
```

## 跨平台桌面伴侣（`moyu`）

`moyu` 是基于 Tauri v2 的跨平台原生桌面端（支持 macOS、Windows 与 Linux），在桌面上以常驻悬浮球形式存在（完整架构与编译说明见 [`packages/moyu-ball/README.md`](packages/moyu-ball/README.md)）：

- **无框透明悬浮球**：`38px` 墨玉悬浮球嵌入 `58×58` 全透明画布，隐藏于 `Cmd+Tab`、Dock 与任务栏之外（macOS 使用 `LSUIElement`、`NSWindowLevel` `1000`/`1001` 与 `FullScreenAuxiliary` 保持全屏应用之上；Linux 默认注入 `GDK_BACKEND=x11` 并使用 GTK3 `Dock`/`Utility` 窗口类型与 `popup_at_rect` 菜单；Windows 使用 `skipTaskbar` 与 `alwaysOnTop`）。拖拽可磁吸到屏幕左右边缘。
- **两段式渐进交互**：单击悬浮球或按 `⌥P` / `Alt+P` 先展开 `248px` Playbook 侧栏（Stage 1）；点击任意 Playbook 后原子展开详情面板（Stage 2，默认 `880×564`，支持拖拽顶栏移动与拖拽外边框/底角缩放且侧栏保持不动）；点击流程图节点直接复制对应 Prompt，悬浮球闪烁绿色 `✓` 并自动收起、恢复此前应用焦点。双击悬浮球或右键「打开主界面」会在独立原生窗口打开完整 `moyu ui`。
- **零权限安装与自动更新（`desktop-latest`）**：
  - macOS / Linux 一键零权限安装或修复（无需 `sudo`，安装到 `~/.moyu/ball/`）：
    ```bash
    curl -fsSL https://github.com/xianxianxianyu/agy-moyu/releases/download/desktop-latest/install-desktop.sh | sh
    ```
  - Windows 可从 [desktop-latest Release](https://github.com/xianxianxianyu/agy-moyu/releases/tag/desktop-latest) 下载 `moyu-windows-x64-setup.exe`，或在任意平台运行 CLI：`moyu ball install`、`moyu ball update`、`moyu ball auto-update on|off`、`moyu ball start|stop|status|enable|disable|build`。
  - 桌面端内置后台自更新器（启动 20 秒后及每 30 分钟检查 `desktop-latest/desktop-manifest.json`，校验 `SHA-256` 后原子替换用户目录 `~/.moyu/ball/`，Linux `/usr/bin/moyu-desktop` 启动时自动 `exec` 切换到 `~/.moyu/ball/moyu-desktop` 新版本，面板隐藏时自动热重启），同时支持托盘/右键「检查更新」、`#/settings`「检查并更新」与 `moyu update` 定时任务同步更新。

## CLI 命令速查

完整参数可运行 `moyu --help` 或查看紧凑 Agent 手册 `moyu help --agent`：

```bash
moyu recall "<query>" [--top 5] [--max-chars 6000]        # <100ms 纯 Node 检索库召回与因果链读取
moyu search --objective "<question>" --queries "<q1>" ... # 多源搜索（自动复用本地检索库缓存）
moyu search read --store <vault_dir> --id E01             # 零网络读取本地缓存原文证据
moyu playbook list [--query "<kw>"] [--category "<cat>"]  # 100% 离线列出本地 Playbook
moyu playbook get <name> [--json]                         # 按需读取 Playbook 正文
moyu qgraph <sync|plan|record|index|pivot|merge-pivot|check-report|vaults|focus|reuse-check>
moyu pele render --file graph.mmd --format png|svg|orca-html --out <path>
moyu pele <edit|get|list> [...]                           # 无头编辑或检索历史流程图
moyu brief render --input <report.md> --target orca-visual|standalone --out <out.html>
moyu ui [--port 3847] [--vault-root ...] [--tailscale] [--open]
moyu service <install|status|restart|logs|uninstall> [--port 3847] [--tailscale]
moyu ball <status|start|stop|enable|disable|install|update|auto-update|build>
moyu connect <hub-url> [--token <secret>]  |  moyu disconnect  |  moyu status [--json]
moyu update [--check|--force|--json]       |  moyu update auto <enable|disable|status|logs|config>
moyu keys [--status|--init]                |  moyu capabilities [--json]
moyu doctor [--test]                       |  moyu install [--only=...] [--force]
```

## 包含的 Antigravity 插件

| 插件 | 安装目录名 | 形态 | API Key 需求 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| [Focus Canvas](plugins/focus/README.md) | `focus` | Sidecar + Hooks + Skill | 无需 | 多项目 Git Worktree 画布、`/project-manager` 路由与会话红点提醒 |
| [pstack](plugins/pstack/README.md) | `pstack` | Sidecar Studio + 61 Skills + Agents | 核心功能无需 | 26 套工程 Playbook、24 条工程原则、多 Agent 竞技场与研究工具链 |
| [Pele Diagrams](plugins/pele/README.md) | `agy-pele` | MCP App + Skill + Rule | 无需 | 基于 `obsidianmd/pele` 的 Antigravity 侧边栏交互式 Mermaid 渲染器 |

## 可选检索 API Keys（仅研究命令使用）

`Focus Canvas`、`Pele Diagrams` 与 `pstack` 核心工程能力无需任何 API Key。仅 `moyu search` 与 `quick-research` / `topic-research` 支持以下可选检索密钥，全部保存在仓库外部的 `~/.config/secrets/keys.env`（`chmod 600`），也可以通过 `moyu keys` 或 `#/settings` 的「检索通道」面板配置：

| 优先级 | 环境变量 | 用途与配额说明 | 获取地址 |
| :--- | :--- | :--- | :--- |
| 推荐 | `EXA_API_KEY` | 论文、GitHub 与技术文档检索（含每月免费额度） | https://dashboard.exa.ai/api-keys |
| 推荐 | `PARALLEL_API_KEY` | 网页搜索与正文抓取 | https://platform.parallel.ai |
| 推荐 | `ALPHAXIV_API_KEY` | arXiv 检索与按页引用的 PDF 解析 | https://www.alphaxiv.org |
| 推荐 | `OPENALEX_API_KEY` | 学术论文检索（提供免费每日额度） | https://openalex.org/settings/api |
| 可选 | `DEEPSEEK_API_KEY` | 中文检索与兜底扩展 | https://platform.deepseek.com/api_keys |
| 可选 | `JINA_API_KEY` | 高速率网页检索与正文抽取兜底 | https://jina.ai/api-dashboard/key-manager |
| 可选 | `S2_API_KEY` | Semantic Scholar 引用关系查询 | https://www.semanticscholar.org/product/api |
| 可选 | `GITHUB_TOKEN` | GitHub 仓库与代码检索（若本机已 `gh auth login` 会自动复用） | https://github.com/settings/tokens |

## 维护者发布流程

```bash
moyu doctor --test               # 结构检查 + 全量零依赖测试
moyu release --dry-run           # 预览版本号递增与受影响插件
moyu release --bump=patch --push # 运行测试、检查 pele 产物新鲜度、打 v* tag 并推送
```

推送 `v*` tag 会触发 [`.github/workflows/release.yml`](.github/workflows/release.yml) 运行测试并生成 GitHub Release；修改 `packages/moyu-ball/**`、`plugins/pstack/sidecars/studio/**` 或 `scripts/lib/ball-cli.mjs` 并推送到 `main` 会触发 [`.github/workflows/release-ball.yml`](.github/workflows/release-ball.yml) 构建多平台桌面包并更新 `desktop-latest`。

修改 `plugins/pele/app/` 或 `plugins/pele/server/` 后，在发布前需先重新构建零依赖产物：

```bash
cd plugins/pele && npm ci && npm run build
```
