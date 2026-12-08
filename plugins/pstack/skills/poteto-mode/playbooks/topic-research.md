# Topic Research（双钻双技能深度调研）

**先发散摸底再收束定纲，先单文档精读再双轨成稿。** 本 Playbook 为纯调研任务，跳过代码改动与单测门禁，按「Markdown 为主体调度 + 搜索簇 Python 原子算子」顺序衔接内置双钻技能执行：
- **第一钻** `/topic-research-plan`（`skills/topic-research-plan/SKILL.md`）→ 按搜索簇探索摸底，交付过检动态大纲 `outline.md`
- **第二钻** `/topic-research`（`skills/topic-research/SKILL.md`）→ 沿用稳定的单文档取证与双轨审校闭环，交付过审报告 `report.md`

报告写盘交付，聊天回复只交路径、3–6 条核心结论与主要空白。

## 前置依赖门禁（`scientific-literature` 学术搜索簇）

进入 `S0` 前，先核查官方 **`scientific-literature`** 插件（承担学术搜索簇：`literature-search-arxiv`、`literature-search-openalex`、`pubmed-database`、`literature-search-biorxiv`、`literature-search-europepmc`）是否已安装并启用（可运行 `python3 skills/topic-research/scripts/ops/doctor.py prereqs` 快速离线检测）：

- **已安装但未启用**（`status: "disabled"`）：先给出 `[Scientific Literature](customization://scientific-literature)` 提醒用户一键启用。
- **未安装 + 检测到 `agy` CLI**（`has_agy_cli: true`）：先询问用户是否同意由 Agent 自动执行：
  ```bash
  agy plugin install scientific-literature@antigravity-plugins-official
  ```
  用户同意后立即执行并复检 `ops/doctor.py prereqs` 确认 `status: "ready"`。
- **未安装 + 无 `agy` CLI**（纯 App/IDE 环境）：直接输出官方 Marketplace 卡片让用户点击 **Add** 安装：
  `<plugin-card catalog-id="antigravity-plugins-official/plugin/scientific-literature"></plugin-card>`
  （若本次为纯工程/开源架构调研、完全不涉及学术论文，可提示用户选择“本次跳过，仅用专业 Web + 工程算子簇继续”。）

## 双钻状态机流程图

```mermaid
flowchart TD
    P0["前置检查：scientific-literature 学术搜索簇就绪？"] --> S0["S0 立项定界 (init + brief.md · 模糊时 /grill-me)"]
    S0 --> S1["S1 模式判别与正交视角 (anchored / landscape)"]
    S1 -- "具体对象题" --> S1b["S1b 轻锚定消歧 (anchor.md)"]
    S1 -- "宽域综述题" --> S2["S2 分簇并行轻探索 (学术簇 scientific-literature + Web簇 ops/web + 工程簇 ops/eng)"]
    S1b --> S2
    S2 --> S3["S3 查证式三桶 Judge 合并 (标 [核心必读] · 默认关 Critic)"]
    S3 --> G1{"check-outline 0 错？"}
    G1 -- "否 · 局部修补(<2次)" --> S3
    G1 -- "是 · 第一钻结束 (可 /compact)" --> D1["D1–D2 并行精读与单文档抽取 (gather_evidence_workflow · 24h 缓存)"]
    D1 --> G2{"覆盖全部 Q 且有反证？"}
    G2 -- "否 · 定向 Gap + 反证补查" --> D1
    G2 -- "是 · 发散 2 结束 (可 /compact)" --> D4["D4 宏观 analysis + 动态回填 [E#] + 分节写作 (synthesize_verify_workflow)"]
    D4 --> D5["D5 机械校验 + 独立直读 raw/ 审校 (check + reviewer.md)"]
    D5 --> G3{"0 错且事实与可读性通过？"}
    G3 -- "否 · 防回归局部补丁" --> D4
    G3 -- "是 · 第二钻结束" --> D6["D6 渲染交付 (render -> report.md)"]
```

## 核心五原则

- **Markdown 调度 + 搜索簇算子解耦**：策略与路由留在 Skill/Playbook Markdown，检索执行拆为清晰算子簇——**学术搜索簇**交给 `scientific-literature`（`arxiv` / `openalex` / `pubmed` / `biorxiv` / `europepmc`），**专业 Web 搜索簇**用 `ops/web.py`（Parallel / Exa / DeepSeek / Jina），**工程与 AI 信号算子**用 `ops/eng.py`（GitHub / grep.app / HN）与 `ops/alphaxiv.py`（alphaXiv 发现与页码级 PDF / HF Papers），账本与体检用 `ops/doctor.py`。
- **第一钻自适应入口，三桶收束防幻觉**：具体对象题先 1 步轻锚定防同名漂移，宽域题直接 2–3 正交视角分簇轻搜（机制路走“综述→带窗高引→近半年”，论文/代码 web 检索分流 Exa）；查证式 Judge 按「主线 / 对照 / 同名排除」三桶裁决、核原文血缘并标 `[核心必读]`，**线索≠证据**，默认关 Critic。
- **限定范围，本地缓存免重复抓**：按大纲排除项锁定高信噪比渠道，`ops/web.py fetch` 与 `ops/alphaxiv.py pdf` 内置 24h 本地缓存保护配额；JS 抓空页用 `/browser` 兜底。
- **有用性筛选，单文档原文落盘**：轻量 `flash` 代理按 `extractor.md` 逐篇去噪落盘原句、条件与定位符，**严禁跨文档二手压缩**（避开 62%–70% 错率悬崖与论断平滑）。
- **强模型定调，双轨审校防回归**：`synthesize_verify_workflow.py` 先写宏观 `analysis.md`（含归属权与高差异对比轴），再按节定点取 `[E#]` 并行写作（`writer.md`：结论先行、短段 ≤250 字、详述段仅以 What / Why / How / Result 作隐式思路参考而禁显式分点、对比表按差异大与闪光点特征动态设列、`<details>` 折叠），经 `report.py check` + 独立直读 `raw/` Reviewer 审校（防 Evidence-View Gaming）+ 防回归局部补丁后 `render`。

## 执行步骤与原生联动

1. **前置检查**：核查 `scientific-literature` 插件状态（未装则按上述规则引导 `agy plugin install` 或 `<plugin-card>`）。
2. **第一钻（`/topic-research-plan`）**：`S0` 建目录写 `brief.md`（需求模糊先 `/grill-me`）→ `/run-workflow` 运行 `skills/topic-research/scripts/explore_plan_workflow.py`。**结束条件**：`report.py check-outline` 0 错、`Q1..Qn` 全覆盖、排除项入 `## 全局研究边界`、0 条 `[E#]`（完成后可 `/compact`）。
3. **第二钻 · 发散 2（`/topic-research`）**：`/run-workflow` 运行 `skills/topic-research/scripts/gather_evidence_workflow.py`（并行 `flash` 单文档抽取 + 确定性覆盖统计 + 强模型 Gap & 反证补查；JS 抓空用 `/browser` 兜底；完成后可 `/compact`）。
4. **第二钻 · 收束 2（`/topic-research`）**：`/run-workflow` 运行 `skills/topic-research/scripts/synthesize_verify_workflow.py`（`analysis.md` + 动态回填 `[E#]` + 并行分节写作 + `check` + 独立直读 `raw/` 审校 + 防回归局部补丁 + `render`）。`deep` 档无人值守配 `/goal`。
5. **克制原则**：主干不叠加 `/swarm`、`/teamwork`、`/boost` 或 `/plan`，避免破坏隔离性与预算门禁。

**Reply:** 报告文件路径、3–6 条核心结论、主要局限与未解空白（不粘贴报告正文）。
