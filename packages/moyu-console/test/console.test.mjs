import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

function runAsync(bin, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(bin, args, { encoding: "utf8", ...opts }, (err, stdout, stderr) => {
      resolve({
        status: err ? (typeof err.code === "number" ? err.code : 1) : 0,
        stdout: stdout || "",
        stderr: stderr || "",
      });
    });
  });
}

import { createConsoleServer } from "../server.mjs";
import { stageRuntimeCopy } from "../../../scripts/lib/service-cli.mjs";
import { renderEvidenceMarkdown, renderInlineMarkdown } from "../public/markdown.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

function buildSixteenNodeGraph() {
  return [
    "flowchart TD",
    "  %% PIVOT: Q5",
    '  Q0(("长上下文推理如何兼顾吞吐与显存？"))',
    '  Q1["HBM 带宽瓶颈如何制约 decode 延迟？"] -->|"物理约束"| Q0',
    '  Q2["Prefill 与 Decode 计算特征差异"] -->|"架构前置"| Q0',
    '  Q3["Batch Size 扩大后的 KV Cache 膨胀曲线"] -->|"容量约束"| Q1',
    '  Q0 -->|"缓存压缩"| Q4["KV Cache 量化（FP8 / INT4）精度损失"]',
    '  Q0 -->|"内存调度"| Q5["PagedAttention 与 RadixAttention 复用对比"]',
    '  Q0 -->|"稀疏注意力"| Q6["StreamingLLM 与 Quest 动态选块"]',
    '  Q4 -->|"硬件支持"| Q7["Hopper FP8 Tensor Core 实际加速比"]',
    '  Q4 -.->|"待探索"| Q8["非对称逐通道量化校准开销"]',
    '  Q5 -->|"多轮共享"| Q9["Prefix Caching 命中率与驱逐策略"]',
    '  Q5 -->|"集群路由"| Q10["KV-Aware Router 跨节点亲和调度"]',
    '  Q5 -.->|"扩展方向"| Q11["Disaggregated Prefill/Decode 分离部署"]',
    '  Q6 -->|"长文评测"| Q12["Needle-in-a-Haystack 与 RULER 掉点分析"]',
    '  Q9 -->|"实现对比"| Q13["SGLang RadixTree 与 vLLM APC 差异"]',
    '  Q10 -->|"网络开销"| Q14["RDMA / NVLink 跨卡 KV 迁移延迟"]',
    '  Q11 -.->|"待探索"| Q15["异构 GPU 混布（H100 + L40S）性价比"]',
  ].join("\n");
}

async function seedFixtureVaults(vaultRoot, extraRoot) {
  // Vault 1: 16-node scaled graph with cross-vault reuse & pivot views
  const v1 = path.join(vaultRoot, "kv-cache-serving");
  await mkdir(path.join(v1, "views"), { recursive: true });
  await writeFile(path.join(v1, "graph.mmd"), `${buildSixteenNodeGraph()}\n`, "utf8");
  await writeFile(
    path.join(v1, "meta.json"),
    JSON.stringify(
      {
        slug: "kv-cache-serving",
        title: "LLM 长上下文推理与 KV Cache 调度",
        pivots: ["Q5", "Q11"],
      },
      null,
      2,
    ),
    "utf8",
  );

  const nodesJsonl = [
    {
      id: "Q0",
      question: "长上下文推理如何兼顾吞吐与显存？",
      role: "center",
      status: "verified",
      answer_gist: "需同时治理显存容量（Paged/Quant）与前缀复用（Radix），并在 32K+ 场景引入 PD 分离。",
      evidence_ids: ["E01", "E02"],
    },
    {
      id: "Q1",
      question: "HBM 带宽瓶颈如何制约 decode 延迟？",
      role: "up",
      status: "verified",
      answer_gist: "Decode 阶段算术强度低，每生成一个 token 需全量读取权重与 KV Cache，典型受限于 HBM 带宽。",
      evidence_ids: ["E01"],
    },
    {
      id: "Q5",
      question: "PagedAttention 与 RadixAttention 复用对比",
      role: "down",
      status: "verified",
      answer_gist: "PagedAttention 解决物理显存碎片，RadixAttention 通过前缀树在多轮 Agent 场景显著提升复用率。",
      evidence_ids: ["E02", "E03"],
    },
    {
      id: "Q11",
      question: "Disaggregated Prefill/Decode 分离部署",
      role: "fringe",
      status: "draft",
      answer_gist: "",
      evidence_ids: [],
    },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
  await writeFile(path.join(v1, "nodes.jsonl"), `${nodesJsonl}\n`, "utf8");

  const evidenceJsonl = [
    {
      evidence_id: "E01",
      title: "vLLM: Efficient Memory Management for Large Language Model Serving",
      url: "https://github.com/vllm-project/vllm",
      sources: ["github", "parallel", "exa"],
      question_ids: ["Q0", "Q1"],
      metrics: { stars: 48200 },
      published: "2024-06-15",
      snippet: "PagedAttention reduces KV cache waste to under 4% and boosts serving throughput by 2-4x.",
      raw_text: "PagedAttention partitions each request's KV cache into non-contiguous blocks, cutting fragmentation below 4%.",
    },
    {
      evidence_id: "E02",
      title: "SGLang: Efficient Execution of Structured Language Model Programs",
      url: "https://github.com/sgl-project/sglang",
      sources: ["github", "hn"],
      question_ids: ["Q0", "Q5"],
      reused_from: "agent-runtime-bench",
      metrics: { stars: 16800 },
      published: "2024-11-20",
      snippet: "RadixAttention retains KV caches in an LRU radix tree across requests, achieving up to 5x speedup on multi-turn agents.",
      raw_text: "RadixAttention automatically shares KV cache prefixes across multi-turn conversations, few-shot prompts, and tree search.",
    },
    {
      evidence_id: "E03",
      title: "DistServe: Disaggregating Prefill and Decoding for Goodput-Optimized LLM Serving",
      url: "https://arxiv.org/abs/2401.09670",
      sources: ["arxiv", "exa"],
      question_ids: ["Q5"],
      extra: { reused_from: "gpu-cluster-sched" },
      published: "2024-01-18",
      snippet: "Separating prefill and decode pools eliminates TTFT/TPOT interference under strict SLO constraints.",
    },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
  await writeFile(path.join(v1, "evidence.jsonl"), `${evidenceJsonl}\n`, "utf8");

  await writeFile(
    path.join(v1, "report.md"),
    [
      "# LLM 长上下文推理与 KV Cache 调度综述",
      "",
      "> 核心结论：在多轮 Agent 与超长上下文场景下，显存碎片治理与前缀树复用共同决定有效吞吐上限。",
      "",
      "## 核心机制对比",
      "",
      "| 框架 | 显存组织 | 前缀复用机制 | 典型适用场景 |",
      "| :--- | :--- | :--- | :--- |",
      "| **vLLM** | PagedAttention 固定块 | Automatic Prefix Caching (Hash) | 高并发通用吞吐 |",
      "| **SGLang** | Token-level Paged + RadixTree | LRU 前缀树自动共享 | 多轮 Agent / 结构化生成 |",
      "",
      "详见 [vLLM 仓库](https://github.com/vllm-project/vllm) 与 [SGLang 仓库](https://github.com/sgl-project/sglang)。",
    ].join("\n"),
    "utf8",
  );

  await writeFile(
    path.join(v1, "views", "Q5.md"),
    [
      "# PagedAttention 与 RadixAttention 深度专题",
      "",
      "本专题从前缀命中率、驱逐开销与多租户隔离三个维度对比两种 KV 缓存管理结构。",
      "",
      "- **命中粒度**：RadixTree 天然支持任意公共前缀分支共享。",
      "- **内存回收**：采用 LRU 叶子节点逐级驱逐，无需扫描全表。",
    ].join("\n"),
    "utf8",
  );

  // Vault 2 in extraRoots (.research)
  const v2 = path.join(extraRoot, "agent-runtime-bench");
  await mkdir(v2, { recursive: true });
  await writeFile(
    path.join(v2, "graph.mmd"),
    `flowchart TD\n  Q0(("本地 Agent 运行时评测"))\n  Q1["沙箱启动冷延迟对比"] --> Q0\n`,
    "utf8",
  );
  await writeFile(
    path.join(v2, "nodes.jsonl"),
    `${JSON.stringify({ id: "Q0", question: "本地 Agent 运行时评测", role: "center", status: "verified", answer_gist: "微虚拟机与容器启动差异在 150ms 量级。", evidence_ids: [] })}\n`,
    "utf8",
  );
}

describe("packages/moyu-console local server & API", () => {
  let tmpDir;
  let vaultRoot;
  let extraRoot;
  let peleDataDir;
  let secretsFile;
  let botsRoot;
  let instance;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "moyu-console-test-"));
    vaultRoot = path.join(tmpDir, "vault");
    extraRoot = path.join(tmpDir, "research");
    peleDataDir = path.join(tmpDir, "pele-data");
    secretsFile = path.join(tmpDir, "secrets", "keys.env");
    botsRoot = path.join(tmpDir, "orca-bots");
    await mkdir(vaultRoot, { recursive: true });
    await mkdir(extraRoot, { recursive: true });
    await mkdir(peleDataDir, { recursive: true });
    await mkdir(path.join(botsRoot, "demo-bot"), { recursive: true });
    await writeFile(
      path.join(peleDataDir, "diagrams.json"),
      JSON.stringify(
        {
          version: 1,
          diagrams: [
            {
              id: "d_demo_flow",
              title: "Demo Architecture Flow",
              diagramType: "flowchart",
              mermaid: 'flowchart TD\n  %% PIVOT: B\n  A["Input"] --> B["Core Engine"]\n',
              updatedAt: "2026-12-10T10:00:00Z",
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    await seedFixtureVaults(vaultRoot, extraRoot);

    instance = await createConsoleServer({
      vaultRoot,
      extraRoots: [extraRoot],
      peleDataDir,
      secretsFile,
      botsRoot,
      studioUserDir: path.join(tmpDir, "studio-user"),
      studioGeminiConfigDir: path.join(tmpDir, "studio-gemini"),
      repoRoot: REPO_ROOT,
      port: 0,
      host: "127.0.0.1",
      watch: true,
    });
  });

  after(async () => {
    await instance?.close();
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("starts on an ephemeral port and serves static frontend assets", async () => {
    assert.ok(instance.port > 0);
    const res = await fetch(`${instance.url}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /moyu/);
    assert.match(html, /id="canvas-stage"/);
    assert.match(html, /id="search-modal"/);
    assert.match(html, /id="focus-exit-pill"/);
    assert.match(html, /id="btn-copy-mmd"/);
    assert.match(html, /复制 Mermaid \(graph\.mmd\)/);
    assert.match(html, /只看相关分支/);
    assert.doesNotMatch(html, /1-hop 聚焦|2-hop 聚焦|vault-count-pill|graph-meta-chip|tab-evidence-count/);
    assert.doesNotMatch(html, /data-tab="source"|id="panel-source"/);

    const cssRes = await fetch(`${instance.url}/styles.css`);
    assert.equal(cssRes.status, 200);
    const jsRes = await fetch(`${instance.url}/app.js`);
    assert.equal(jsRes.status, 200);
  });

  it("lists vaults across vaultRoot and extraRoots with reuse & pivot badges", async () => {
    const res = await fetch(`${instance.url}/api/vaults`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.vaults.length, 2);

    const kv = data.vaults.find((v) => v.slug === "kv-cache-serving");
    assert.ok(kv, "must discover kv-cache-serving from vaultRoot");
    assert.equal(kv.title, "LLM 长上下文推理与 KV Cache 调度");
    assert.equal(kv.nodesCount, 16);
    assert.equal(kv.verifiedCount, 3);
    assert.equal(kv.evidenceCount, 3);
    assert.equal(kv.reusedCount, 2);
    assert.equal(kv.pivotCount, 2);
    assert.equal(kv.pivotNode, "Q5");

    const extra = data.vaults.find((v) => v.slug === "agent-runtime-bench");
    assert.ok(extra, "must discover agent-runtime-bench from extraRoots");
  });

  it("returns full Pele SVG and scaled 1-hop / 2-hop focused subgraphs", async () => {
    const fullRes = await fetch(`${instance.url}/api/vaults/kv-cache-serving?theme=paper`);
    assert.equal(fullRes.status, 200);
    const full = await fullRes.json();
    assert.equal(full.nodes.length, 16);
    assert.equal(full.edges.length, 15);
    assert.equal(full.pivotNode, "Q5");
    assert.equal(full.views.length, 1);
    assert.match(full.svg, /<svg\b[^>]*class="pele pele-flowchart"/);
    assert.match(full.svg, /data-pele-theme="paper"/);
    assert.match(full.svg, /style="[^"]*--pele-surface:#f8fafc[^"]*--_s:var\(--pele-surface/);
    assert.equal(full.focus, null);

    // 1-hop focus around Q5: Q5 + neighbors {Q0, Q9, Q10, Q11} = 5 nodes, 11 hidden
    const hop1Res = await fetch(`${instance.url}/api/vaults/kv-cache-serving?focus=Q5&depth=1&theme=dark`);
    assert.equal(hop1Res.status, 200);
    const hop1 = await hop1Res.json();
    assert.ok(hop1.focus);
    assert.equal(hop1.focus.nodeId, "Q5");
    assert.equal(hop1.focus.depth, 1);
    assert.equal(hop1.focus.shownCount, 5);
    assert.equal(hop1.focus.hiddenCount, 11);
    assert.match(hop1.svg, /data-pele-theme="dark"/);
    assert.ok(hop1.activeMmd.includes("%% PIVOT: Q5"));
    assert.ok(!hop1.activeMmd.includes("Q12["));

    // 2-hop focus around Q5 includes Q13, Q14, Q15, Q1, Q2, Q4, Q6 as well
    const hop2Res = await fetch(`${instance.url}/api/vaults/kv-cache-serving?focus=Q5&depth=2`);
    assert.equal(hop2Res.status, 200);
    const hop2 = await hop2Res.json();
    assert.equal(hop2.focus.depth, 2);
    assert.ok(hop2.focus.shownCount > hop1.focus.shownCount);
    assert.ok(hop2.focus.shownCount < 16);
  });

  it("supports creating a new vault and rejects invalid Mermaid with HTTP 400", async () => {
    const badRes = await fetch(`${instance.url}/api/vaults`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        slug: "broken-vault",
        title: "Broken",
        mermaid: "flowchart TD\n  Q0 -->",
      }),
    });
    assert.equal(badRes.status, 400);
    const badData = await badRes.json();
    assert.match(badData.error, /PeleError|error|syntax|expect/i);

    const okRes = await fetch(`${instance.url}/api/vaults`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        slug: "cuda-graphs-study",
        title: "CUDA Graphs 推理优化",
        mermaid: 'flowchart TD\n  Q0(("CUDA Graph 何时带来收益？"))\n  Q1["动态 shape 限制"] --> Q0\n',
      }),
    });
    assert.equal(okRes.status, 201);
    const created = await okRes.json();
    assert.equal(created.slug, "cuda-graphs-study");
    assert.equal(created.nodes.length, 2);
    assert.match(created.svg, /<svg\b/);
  });

  it("supports mutate (update, add-up, add-down, pivot, delete, raw) + undo + 400 validation", async () => {
    const postMutate = async (body) =>
      fetch(`${instance.url}/api/vaults/cuda-graphs-study/mutate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    // 1. Update node label
    let res = await postMutate({ op: "update", nodeId: "Q0", label: "CUDA Graph 静态图捕获与显存权衡" });
    assert.equal(res.status, 200);
    let data = await res.json();
    assert.equal(data.canUndo, true);
    assert.ok(data.nodes.find((n) => n.id === "Q0").question.includes("静态图捕获"));

    // 2. Add upstream node
    res = await postMutate({ op: "add-up", nodeId: "Q1", label: "Batch 分桶策略", edgeLabel: "缓解" });
    assert.equal(res.status, 200);
    data = await res.json();
    assert.equal(data.nodes.length, 3);

    // 3. Add downstream dashed node
    res = await postMutate({ op: "add-down", nodeId: "Q0", label: "Piecewise CUDA Graph 拆分", edgeLabel: "新方案", dashed: true });
    assert.equal(res.status, 200);
    data = await res.json();
    assert.equal(data.nodes.length, 4);
    const addedId = data.nodes[data.nodes.length - 1].id;

    // 4. Set pivot
    res = await postMutate({ op: "pivot", nodeId: addedId });
    assert.equal(res.status, 200);
    data = await res.json();
    assert.equal(data.pivotNode, addedId);

    // 5. Invalid raw Mermaid must return 400 and leave disk untouched
    const beforeBad = await readFile(path.join(vaultRoot, "cuda-graphs-study", "graph.mmd"), "utf8");
    res = await postMutate({ op: "raw", mermaid: "flowchart TD\n  A -->" });
    assert.equal(res.status, 400);
    const afterBad = await readFile(path.join(vaultRoot, "cuda-graphs-study", "graph.mmd"), "utf8");
    assert.equal(afterBad, beforeBad);

    // 6. Delete node
    res = await postMutate({ op: "delete", nodeId: addedId });
    assert.equal(res.status, 200);
    data = await res.json();
    assert.equal(data.nodes.length, 3);
    assert.equal(data.pivotNode, null);

    // 7. Undo restores deleted node and its pivot marker
    const undoRes = await fetch(`${instance.url}/api/vaults/cuda-graphs-study/undo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(undoRes.status, 200);
    const undone = await undoRes.json();
    assert.equal(undone.nodes.length, 4);
    assert.equal(undone.pivotNode, addedId);
  });

  it("computes O(1) pivot seed via qgraph.py", async () => {
    const res = await fetch(`${instance.url}/api/vaults/kv-cache-serving/pivot-seed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nodeId: "Q5" }),
    });
    assert.equal(res.status, 200);
    const seed = await res.json();
    assert.equal(seed.focal_node.id, "Q5");
    assert.ok(Array.isArray(seed.bridge_edges) && seed.bridge_edges.length >= 3);
    assert.match(seed.cliCommand, /qgraph(?:\.py)? pivot/);
    assert.match(seed.promptTemplate, /Q5/);
  });

  it("searches across all vaults (nodes, evidence, reports)", async () => {
    const res = await fetch(`${instance.url}/api/search?q=${encodeURIComponent("RadixAttention")}`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.results.length >= 2);
    const kinds = new Set(data.results.map((r) => r.kind));
    assert.ok(kinds.has("node"));
    assert.ok(kinds.has("evidence"));
    const evHit = data.results.find((r) => r.kind === "evidence");
    assert.equal(evHit.slug, "kv-cache-serving");
    assert.equal(evHit.reusedFrom, "agent-runtime-bench");
  });

  it("reports plugins, 26 playbooks, boolean-only provider status, and Orca bots without leaking secrets", async () => {
    const prevKey = process.env.PARALLEL_API_KEY;
    const dummySecret = "sk-test-never-expose-99887766";
    process.env.PARALLEL_API_KEY = dummySecret;
    try {
      const res = await fetch(`${instance.url}/api/system`);
      assert.equal(res.status, 200);
      const rawText = await res.text();
      assert.ok(!rawText.includes(dummySecret), "must NEVER expose raw secret values in /api/system");

      const sys = JSON.parse(rawText);
      const pluginIds = sys.plugins.map((p) => p.id);
      assert.deepEqual(pluginIds, ["pstack", "pele", "focus"]);

      const pstack = sys.plugins.find((p) => p.id === "pstack");
      assert.ok(pstack.playbooksCount >= 26, `expected >=26 playbooks, got ${pstack.playbooksCount}`);
      assert.ok(pstack.skillsCount >= 50);

      const parallel = sys.providers.find((p) => p.id === "parallel");
      assert.equal(parallel.ready, true);
      assert.equal(typeof parallel.ready, "boolean");
    } finally {
      if (prevKey === undefined) delete process.env.PARALLEL_API_KEY;
      else process.env.PARALLEL_API_KEY = prevKey;
    }
  });

  it("streams SSE connected and vault-changed events on /api/events", async () => {
    const controller = new AbortController();
    const res = await fetch(`${instance.url}/api/events`, { signal: controller.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") || "", /text\/event-stream/);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const readUntil = async (predicate, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate(buffer)) return buffer;
        const { value, done } = await Promise.race([
          reader.read(),
          new Promise((resolve) => setTimeout(() => resolve({ value: null, done: false }), 250)),
        ]);
        if (done) break;
        if (value) buffer += decoder.decode(value, { stream: true });
      }
      return buffer;
    };

    await readUntil((buf) => buf.includes('"type":"connected"'));
    assert.ok(buffer.includes('"type":"connected"'));

    // Trigger a broadcast via mutate
    await fetch(`${instance.url}/api/vaults/agent-runtime-bench/mutate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ op: "pivot", nodeId: "Q1" }),
    });

    await readUntil((buf) => buf.includes('"type":"vault-changed"'));
    assert.ok(buffer.includes('"type":"vault-changed"'));
    controller.abort();
  });

  it("reads qgraph meta.json pivot_history and quick.py reused_from_vault fields", async () => {
    const v3 = path.join(vaultRoot, "pivot-history-reuse");
    await mkdir(v3, { recursive: true });
    await writeFile(
      path.join(v3, "graph.mmd"),
      `flowchart TD\n  Q0(("跨库复用验证"))\n  Q1["复用证据核对"] --> Q0\n`,
      "utf8",
    );
    await writeFile(
      path.join(v3, "meta.json"),
      JSON.stringify(
        {
          pivot_history: [
            { pivot_node: "Q1", merged_at: "2026-12-10T01:00:00Z", added_nodes: ["Q2", "Q3"], view_path: "views/Q1.md" },
            { pivot_node: "Q2", merged_at: "2026-12-10T02:00:00Z", added_nodes: ["Q4"], view_path: "views/Q2.md" },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    await writeFile(
      path.join(v3, "evidence.jsonl"),
      `${JSON.stringify({
        evidence_id: "E01",
        title: "Prior Evidence",
        url: "https://example.com/prior",
        sources: ["web"],
        question_ids: ["Q1"],
        reused_from_vault: "kv-cache-serving",
      })}\n`,
      "utf8",
    );

    const listRes = await fetch(`${instance.url}/api/vaults`);
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    const item = listData.vaults.find((v) => v.slug === "pivot-history-reuse");
    assert.ok(item);
    assert.equal(item.pivotCount, 2);
    assert.equal(item.pivotHistoryCount, 2);
    assert.equal(item.reusedCount, 1);
    assert.equal(item.reused_count, 1);

    const detailRes = await fetch(`${instance.url}/api/vaults/pivot-history-reuse`);
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json();
    assert.equal(detail.pivotHistory.length, 2);
    assert.equal(detail.reusedCount, 1);
    assert.equal(detail.evidence[0].reused_from_vault, "kv-cache-serving");
    assert.equal(detail.evidence[0].reused_from, "kv-cache-serving");
  });

  it("renders full-height left-sidebar multi-tab shell (检索库 / pstack / pele + bottom 设置 / 明暗模式) without Home landing or focus UI", async () => {
    const html = await (await fetch(`${instance.url}/`)).text();

    // Left sidebar navigation structure & order
    assert.match(html, /<aside class="app-sidebar" aria-label="主导航">/);
    assert.match(html, /id="btn-brand-home"/);
    assert.match(html, /id="btn-open-search"/);
    assert.match(html, /id="nav-tab-vaults"[^>]*data-nav="vaults"/);
    assert.match(html, /id="nav-tab-pstack"[^>]*data-nav="pstack"/);
    assert.match(html, /id="nav-tab-pele"[^>]*data-nav="pele"/);
    assert.match(html, /id="btn-open-settings"[^>]*data-nav="settings"/);
    assert.match(html, /id="btn-theme"/);
    assert.match(html, /id="theme-label"/);
    assert.match(html, /id="sse-pill"/);

    const vaultsTabPos = html.indexOf('id="nav-tab-vaults"');
    const pstackTabPos = html.indexOf('id="nav-tab-pstack"');
    const peleTabPos = html.indexOf('id="nav-tab-pele"');
    const settingsBtnPos = html.indexOf('id="btn-open-settings"');
    const themeBtnPos = html.indexOf('id="btn-theme"');
    const ssePos = html.indexOf('id="sse-pill"');
    assert.ok(
      vaultsTabPos > 0 &&
        pstackTabPos > vaultsTabPos &&
        peleTabPos > pstackTabPos &&
        settingsBtnPos > peleTabPos &&
        themeBtnPos > settingsBtnPos &&
        ssePos > themeBtnPos,
      "Sidebar tabs and bottom utility controls must follow exact order",
    );

    // Default active view is #view-vaults with + 新建 inside #left-rail
    assert.match(html, /id="view-vaults" class="stage-view workspace-view active"/);
    const vaultsPos = html.indexOf('id="view-vaults"');
    const canvasPos = html.indexOf('id="canvas-pane"');
    const newVaultBtnPos = html.indexOf('id="btn-new-vault"');
    assert.ok(vaultsPos > 0 && newVaultBtnPos > vaultsPos && newVaultBtnPos < canvasPos, "#btn-new-vault must live inside #left-rail");
    assert.match(html, /点击左侧 <strong>\+ 新建<\/strong>/);

    // #view-pstack & #view-pele
    assert.match(html, /id="view-pstack" class="stage-view plugin-view"/);
    assert.match(html, /id="pstack-studio-frame"/);
    assert.match(html, /id="view-pele" class="stage-view plugin-view"/);
    assert.match(html, /id="pele-diagram-list"/);
    assert.match(html, /id="pele-detail-stage"/);
    assert.match(html, /id="provider-modal"/);

    // #view-settings contains providers + single unified GitHub + Agent setup card
    const settingsPos = html.indexOf('id="view-settings"');
    assert.ok(settingsPos > vaultsPos, "#view-settings must exist in .app-stage");
    const settingsSlice = html.slice(settingsPos);
    assert.match(settingsSlice, /<h1 class="settings-page-title">设置<\/h1>/);
    assert.match(settingsSlice, /检索通道密钥配置与跨机 Agent 接入引导/);
    assert.match(settingsSlice, /检索通道/);
    assert.match(settingsSlice, /id="settings-provider-grid"/);
    assert.match(settingsSlice, /id="settings-ui-section"/);
    assert.match(settingsSlice, /显示与流程图交互/);
    assert.match(settingsSlice, /id="settings-ui-card"/);
    assert.match(settingsSlice, /GitHub 安装与 Agent 接入/);
    assert.match(settingsSlice, /id="tailnet-auth-hint"/);
    assert.match(settingsSlice, /id="settings-setup-card"/);
    assert.match(settingsSlice, /id="settings-updater-section"/);
    assert.match(settingsSlice, /自动更新/);
    assert.match(settingsSlice, /id="settings-updater-card"/);
    assert.match(settingsSlice, /id="settings-ball-section"/);
    assert.match(settingsSlice, /桌面悬浮球/);
    assert.match(settingsSlice, /id="settings-ball-card"/);

    // No topbar, no Home view, no focus UI, and moyu desktop app is never a left-sidebar nav tab
    assert.doesNotMatch(html, /MoyuBall|Moyu Ball|moyuball/);
    assert.doesNotMatch(html, /id="nav-tab-ball"|data-nav="ball"/);
    assert.doesNotMatch(html, /class="topbar"|id="view-home"|id="home-recent-vaults"|id="home-plugin-grid"|id="home-playbook-strip"/);
    assert.doesNotMatch(html, /id="plugin-focus-pane"|id="focus-detail-stage"|data-nav="focus"|id="nav-tab-focus"/);
    assert.doesNotMatch(html, /id="pstack-detail-stage"|id="pstack-filter"|home-dual-grid|id="agent-rule-card"/);
    assert.doesNotMatch(html, /GitHub 安装与 Tailnet 连接|Orca Bots 技能桥接|插件与治理|class="nav-tab"/);

    const appJs = await (await fetch(`${instance.url}/app.js`)).text();
    assert.match(appJs, /segs\[0\] === "settings"/);
    assert.match(appJs, /segs\[0\] === "pstack"/);
    assert.match(appJs, /segs\[0\] === "pele"/);
    assert.match(appJs, /redirectHash:\s*"#\/vault"/);
    assert.match(appJs, /route\.view === "vaults"/);
    assert.match(appJs, /route\.view === "pstack"/);
    assert.match(appJs, /route\.view === "pele"/);
    assert.match(appJs, /route\.view === "settings"/);
    assert.match(appJs, /syncSidebarForRoute/);
    assert.match(appJs, /navTabVaults/);
    assert.match(appJs, /navTabPstack/);
    assert.match(appJs, /navTabPele/);
    assert.match(appJs, /btnOpenSettings/);
    assert.match(appJs, /viewSettings/);
    assert.match(appJs, /settingsProviderGrid/);
    assert.match(appJs, /renderSettingsProviders/);
    assert.match(appJs, /openProviderModal/);
    assert.match(appJs, /ensurePeleCatalog/);
    assert.match(appJs, /formatPeleStoreHint/);
    assert.match(appJs, /renderPeleEmptyView/);
    assert.match(appJs, /pele-changed/);
    assert.match(appJs, /matchPeleDiagrams/);
    assert.doesNotMatch(appJs, /renderPeleDocsView|pele-diagram 技能文档/);
    assert.match(appJs, /isFocusItem/);
    assert.doesNotMatch(appJs, /renderHomeRecentVaults|renderHomePlugins|renderHomePlaybookStrip|renderFocusPluginView/);
    assert.match(appJs, /# Moyu CLI Self-Serving Routing/);
    assert.match(appJs, /moyu recall/);
    assert.match(appJs, /moyu search --objective/);
    assert.match(appJs, /moyu playbook list/);
    assert.match(appJs, /moyu pele render/);
    assert.match(appJs, /https:\/\/github\.com\/xianxianxianyu\/agy-moyu/);
    assert.match(appJs, /raw\.githubusercontent\.com\/xianxianxianyu\/agy-moyu\/main\/install\.sh/);
    assert.match(appJs, /npm i -g github:xianxianxianyu\/agy-moyu/);
    assert.match(appJs, /buildGeminiSetupPrompt/);
    assert.match(appJs, /GEMINI\.md/);
    assert.match(appJs, /CLAUDE\.md/);
    assert.match(appJs, /Orca Bot SOUL\.md/);
    assert.match(appJs, /moyu status/);
    assert.match(appJs, /moyu help --agent/);
    assert.match(appJs, /本机使用无需远程连接/);
    assert.match(appJs, /moyu connect \$\{cleanOrigin\}/);
    assert.match(appJs, />复制 Prompt</);
    assert.match(appJs, />仅复制规则</);
    assert.match(appJs, /Playbook 由 <code>moyu playbook get<\/code> 按需自服务/);
    assert.match(appJs, /\/api\/updater\/status/);
    assert.match(appJs, /\/api\/updater\/check/);
    assert.match(appJs, /\/api\/updater\/apply/);
    assert.match(appJs, /\/api\/updater\/config/);
    assert.match(appJs, /updater-auto-toggle/);
    assert.match(appJs, /updater-interval-select/);
    assert.match(appJs, /btn-updater-check/);
    assert.match(appJs, /btn-updater-apply/);
    assert.match(appJs, /moyu update auto enable/);
    assert.match(appJs, /\/api\/ball\/status/);
    assert.match(appJs, /\/api\/ball\/start/);
    assert.match(appJs, /\/api\/ball\/stop/);
    assert.match(appJs, /\/api\/ball\/update/);
    assert.match(appJs, /\/api\/ball\/auto-update/);
    assert.match(appJs, /ball-running-toggle/);
    assert.match(appJs, /ball-auto-update-toggle/);
    assert.match(appJs, /btn-ball-update/);
    assert.match(appJs, /btn-copy-ball-install/);
    assert.match(appJs, /install-desktop\.sh/);
    assert.match(appJs, /自动更新桌面端/);
    assert.match(appJs, /检查并更新/);
    assert.match(appJs, /btn-ball-preview-quick/);
    assert.match(appJs, /预览快选模式/);
    assert.match(appJs, /moyu ball start/);
    assert.doesNotMatch(appJs, /MoyuBall|Moyu Ball|moyuball/);
  });

  it("mounts the REAL interactive pstack Studio under /studio/pstack/ alongside pele and focus plugin APIs", async () => {
    // 1. Lightweight pstack catalog metadata for Home & ⌘K search
    const pstackRes = await fetch(`${instance.url}/api/plugins/pstack`);
    assert.equal(pstackRes.status, 200);
    const pstack = await pstackRes.json();
    assert.equal(pstack.id, "pstack");
    assert.ok(pstack.playbooks.length >= 26, `expected >=26 playbooks, got ${pstack.playbooks.length}`);
    assert.ok(pstack.skills.length >= 30);
    assert.ok(pstack.principles.length >= 20);
    const qgPb = pstack.playbooks.find((p) => p.id === "question-graph");
    assert.ok(qgPb && qgPb.titleZh && qgPb.hasGraph);

    // 2. Real pstack Studio frontend assets served cleanly under /studio/pstack/
    for (const studioPath of [
      "/studio/pstack",
      "/studio/pstack/",
      "/studio/pstack/styles.css",
      "/studio/pstack/app.js",
      "/studio/pstack/preload.js",
      "/studio/pstack/avatars/poteto.svg",
      "/studio/pstack/avatars/xianxianxianyu.svg",
      "/studio/pstack/shared/prompt-composer.mjs",
      "/studio/pstack/shared/flowchart-svg.mjs",
      "/studio/pstack/shared/markdown-wysiwyg.mjs",
    ]) {
      const res = await fetch(`${instance.url}${studioPath}`);
      assert.equal(res.status, 200, `Expected HTTP 200 for ${studioPath}`);
      const text = await res.text();
      assert.ok(text.length > 50, `Expected non-empty body for ${studioPath}`);
      if (studioPath === "/studio/pstack/") {
        assert.match(text, /src="\/studio\/pstack\/preload\.js"/);
        assert.match(text, /href="\/studio\/pstack\/styles\.css"/);
        assert.match(text, /src="\/studio\/pstack\/app\.js"/);
      }
      if (studioPath === "/studio/pstack/preload.js") {
        assert.match(text, /BASE = "\/studio\/pstack"/);
      }
      if (studioPath === "/studio/pstack/app.js") {
        assert.doesNotMatch(text, /^\s*(?:import|export)\s+/m);
        new Function(text);
      }
    }

    // 3. Real pstack Studio backend API routes under /studio/pstack/api/*
    const studioCatRes = await fetch(`${instance.url}/studio/pstack/api/catalog`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceUris: [] }),
    });
    assert.equal(studioCatRes.status, 200);
    const studioCat = await studioCatRes.json();
    assert.equal(studioCat.counts.playbooks, 26);
    assert.equal(studioCat.counts.skills, 37);
    assert.equal(studioCat.counts.principles, 24);
    const studioQg = studioCat.playbooks.find((p) => p.id === "question-graph");
    assert.ok(studioQg && studioQg.graph && Array.isArray(studioQg.graph.rows) && studioQg.graph.rows.length >= 4);

    // Studio source endpoint + path traversal protection
    const studioSrcRes = await fetch(`${instance.url}/studio/pstack/api/source`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ relPath: "skills/poteto-mode/playbooks/question-graph.md" }),
    });
    assert.equal(studioSrcRes.status, 200);
    const studioSrc = await studioSrcRes.json();
    assert.match(studioSrc.content, /question-graph|问题图谱/i);

    const badStudioSrc = await fetch(`${instance.url}/studio/pstack/api/source`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ relPath: "../../etc/passwd" }),
    });
    assert.equal(badStudioSrc.status, 500, "Studio /api/source must reject path traversal");

    // Studio health, settings, and usage composer endpoints
    const healthRes = await fetch(`${instance.url}/studio/pstack/api/health`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceUris: [] }),
    });
    assert.equal(healthRes.status, 200);

    const settingsRes = await fetch(`${instance.url}/studio/pstack/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(settingsRes.status, 200);
    const settingsJson = await settingsRes.json();
    assert.ok(settingsJson.settings && settingsJson.usage);

    const usageRes = await fetch(`${instance.url}/studio/pstack/api/usage/record`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ playbookId: "question-graph", skillIds: ["quick-research"] }),
    });
    assert.equal(usageRes.status, 200);
    const usageJson = await usageRes.json();
    assert.equal(usageJson.ok, true);
    assert.equal(usageJson.usage.playbooks["question-graph"], 1);

    // 4. Pele diagram path traversal rejection -> HTTP 400
    const badPeleDiag = await fetch(`${instance.url}/api/plugins/pele/diagrams/${encodeURIComponent("../secret")}`);
    assert.equal(badPeleDiag.status, 400, "must reject Pele diagram id traversal");

    // 5. pele plugin + live saved diagram preview (strictly isolated to explicit peleDataDir)
    const peleRes = await fetch(`${instance.url}/api/plugins/pele`);
    assert.equal(peleRes.status, 200);
    const pele = await peleRes.json();
    assert.equal(pele.id, "pele");
    assert.equal(pele.dataDir, peleDataDir);
    assert.deepEqual(pele.dataDirs, [peleDataDir]);
    assert.equal(pele.diagrams.length, 1);
    assert.equal(pele.diagrams[0].id, "d_demo_flow");

    const diagRes = await fetch(`${instance.url}/api/plugins/pele/diagrams/d_demo_flow?theme=dark`);
    assert.equal(diagRes.status, 200);
    const diag = await diagRes.json();
    assert.equal(diag.id, "d_demo_flow");
    assert.equal(diag.pivotNode, "B");
    assert.match(diag.svg, /<svg\b[^>]*data-pele-theme="dark"/);

    // 6. focus plugin detail
    const focusRes = await fetch(`${instance.url}/api/plugins/focus`);
    assert.equal(focusRes.status, 200);
    const focus = await focusRes.json();
    assert.equal(focus.id, "focus");
    assert.equal(focus.command, "/project-manager");
    assert.ok(focus.skillMarkdown.length > 100);
  });

  it("masks secrets on GET /api/providers and writes/clears keys.env (0600) cleanly via POST /api/providers/:id/config", async () => {
    const prevExa = process.env.EXA_API_KEY;
    const rawSecret = "exa_live_super_secret_token_9a2f";
    try {
      delete process.env.EXA_API_KEY;
      await mkdir(path.dirname(secretsFile), { recursive: true, mode: 0o700 });
      await writeFile(
        secretsFile,
        "# User comment must stay intact\nCUSTOM_KEEP=\"hello-world\"\n",
        { encoding: "utf8", mode: 0o600 },
      );

      // Save Exa API key
      const saveRes = await fetch(`${instance.url}/api/providers/exa/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: rawSecret }),
      });
      assert.equal(saveRes.status, 200);
      const saveRawText = await saveRes.text();
      assert.ok(!saveRawText.includes(rawSecret), "POST config must NEVER echo raw secret");
      const saveData = JSON.parse(saveRawText);
      assert.equal(saveData.ok, true);
      assert.equal(saveData.provider.configured, true);
      assert.equal(saveData.provider.maskedHint, "exa_••••9a2f");
      assert.equal(process.env.EXA_API_KEY, rawSecret);

      // Verify file permissions 0600 and preserved unrelated lines
      const fileStat = await stat(secretsFile);
      assert.equal(fileStat.mode & 0o777, 0o600);
      const written = await readFile(secretsFile, "utf8");
      assert.match(written, /# User comment must stay intact/);
      assert.match(written, /CUSTOM_KEEP="hello-world"/);
      assert.match(written, /export EXA_API_KEY="exa_live_super_secret_token_9a2f"/);

      // GET /api/providers must mask secret and never leak raw key
      const listRes = await fetch(`${instance.url}/api/providers`);
      assert.equal(listRes.status, 200);
      const listRaw = await listRes.text();
      assert.ok(!listRaw.includes(rawSecret), "GET /api/providers must NEVER leak raw secret");
      const listData = JSON.parse(listRaw);
      const exa = listData.providers.find((p) => p.id === "exa");
      assert.equal(exa.configured, true);
      assert.equal(exa.maskedHint, "exa_••••9a2f");

      // Clear Exa API key
      const clearRes = await fetch(`${instance.url}/api/providers/exa/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clear: true }),
      });
      assert.equal(clearRes.status, 200);
      const clearData = await clearRes.json();
      assert.equal(clearData.ok, true);
      assert.equal(clearData.provider.configured, false);
      assert.equal(process.env.EXA_API_KEY, undefined);

      const afterClear = await readFile(secretsFile, "utf8");
      assert.match(afterClear, /CUSTOM_KEEP="hello-world"/);
      assert.ok(!afterClear.includes("EXA_API_KEY"));

      // Reject unknown provider
      const badProv = await fetch(`${instance.url}/api/providers/evil/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: "abc" }),
      });
      assert.equal(badProv.status, 400);
    } finally {
      if (prevExa === undefined) delete process.env.EXA_API_KEY;
      else process.env.EXA_API_KEY = prevExa;
    }
  });

  it("supports one-click Orca bot setup via POST /api/orca/setup against isolated botsRoot", async () => {
    const badRes = await fetch(`${instance.url}/api/orca/setup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bot: "../escape" }),
    });
    assert.equal(badRes.status, 400);

    const okRes = await fetch(`${instance.url}/api/orca/setup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bot: "demo-bot" }),
    });
    assert.equal(okRes.status, 200);
    const data = await okRes.json();
    assert.equal(data.ok, true);
    assert.equal(data.result.bot, "demo-bot");
    const demoBot = data.orca.bots.find((b) => b.name === "demo-bot");
    assert.ok(demoBot);
    assert.equal(demoBot.hasMoyu, true);
    assert.equal(demoBot.hasPstack, true);
    assert.equal(demoBot.hasPele, true);
  });

  it("exposes /api/rpc/{capabilities,recall,search,qgraph,pele,brief} with strict path-traversal rejection", async () => {
    // 1. capabilities
    const capRes = await fetch(`${instance.url}/api/rpc/capabilities`);
    assert.equal(capRes.status, 200);
    const cap = await capRes.json();
    assert.equal(cap.ok, true);
    assert.equal(cap.hub, true);
    assert.ok(cap.endpoints.includes("/api/rpc/recall"));
    assert.ok(cap.endpoints.includes("/api/rpc/playbook"));
    assert.ok(cap.endpoints.includes("/mcp"));
    assert.ok(cap.endpoints.includes("/client/moyu"));
    assert.ok(cap.endpoints.includes("/client/install.sh"));

    // 2. recall (JSON & text)
    const recRes = await fetch(`${instance.url}/api/rpc/recall`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "PagedAttention RadixAttention", top: 3, text: true }),
    });
    assert.equal(recRes.status, 200);
    const rec = await recRes.json();
    assert.equal(rec.ok, true);
    assert.ok(rec.hits.length >= 1);
    assert.equal(rec.hits[0].vault_slug, "kv-cache-serving");
    assert.match(rec.text, /kv-cache-serving/);

    // 3. search read (zero-network verbatim drill-down)
    const readRes = await fetch(`${instance.url}/api/rpc/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        subcommand: "read",
        slug: "kv-cache-serving",
        id: "E01",
        goal: "PagedAttention memory waste",
      }),
    });
    assert.equal(readRes.status, 200);
    const readData = await readRes.json();
    assert.equal(readData.ok, true);
    assert.equal(readData.matched, 1);
    assert.match(readData.items[0].snippet, /PagedAttention/);

    // 4. Path traversal rejection -> HTTP 400
    for (const badSlug of ["../outside", "foo/../bar", "/etc/passwd", "/tmp/evil-escape"]) {
      const badSearch = await fetch(`${instance.url}/api/rpc/search`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subcommand: "read", slug: badSlug, id: "E01", goal: "test" }),
      });
      assert.equal(badSearch.status, 400, `search read must reject ${badSlug}`);

      const badQg = await fetch(`${instance.url}/api/rpc/qgraph`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subcommand: "index", slug: badSlug }),
      });
      assert.equal(badQg.status, 400, `qgraph must reject ${badSlug}`);

      const badBrief = await fetch(`${instance.url}/api/rpc/brief`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reportMd: "# Hi", slug: badSlug, target: "orca-visual" }),
      });
      assert.equal(badBrief.status, 400, `brief must reject ${badSlug}`);
    }

    // 5. qgraph: vaults, sync (inline mermaid), plan, record, index, pivot, check-report (inline reportMd)
    const vaultsRes = await fetch(`${instance.url}/api/rpc/qgraph`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subcommand: "vaults" }),
    });
    assert.equal(vaultsRes.status, 200);
    const vaultsData = await vaultsRes.json();
    assert.equal(vaultsData.ok, true);
    assert.ok(vaultsData.vaults.some((v) => v.slug === "kv-cache-serving"));

    const syncRes = await fetch(`${instance.url}/api/rpc/qgraph`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        subcommand: "sync",
        slug: "rpc-sync-vault",
        mermaid: 'flowchart TD\n  Q0(("Tailnet Hub 架构设计"))\n  Q1["零依赖客户端如何分发？"] -->|"部署约束"| Q0\n',
      }),
    });
    assert.equal(syncRes.status, 200);
    const syncData = await syncRes.json();
    assert.equal(syncData.ok, true);
    assert.equal(syncData.nodes_total, 2);

    const recordRes = await fetch(`${instance.url}/api/rpc/qgraph`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        subcommand: "record",
        slug: "rpc-sync-vault",
        id: "Q1",
        gist: "通过 /client/moyu 分发纯 Python 标准库客户端即可覆盖 macOS 与 Linux。",
        status: "verified",
      }),
    });
    assert.equal(recordRes.status, 200);
    assert.equal((await recordRes.json()).ok, true);

    const checkRes = await fetch(`${instance.url}/api/rpc/qgraph`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        subcommand: "check-report",
        slug: "rpc-sync-vault",
        mode: "rediscover",
        strictGrounding: true,
        reportMd: "# Tailnet Hub 架构总结\n\n采用零依赖客户端分发，明确区分理论局限、工程问题与实验缺陷。\n",
      }),
    });
    assert.equal(checkRes.status, 200);
    const checkData = await checkRes.json();
    assert.equal(checkData.ok, true);
    assert.equal(checkData.rediscovery_triage.covered, 3);

    const promptRes = await fetch(`${instance.url}/api/rpc/qgraph`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        subcommand: "prompt",
        slug: "rpc-sync-vault",
        node: "Q1",
        mode: "rediscover",
        budgetMin: 25,
      }),
    });
    assert.equal(promptRes.status, 200);
    const promptData = await promptRes.json();
    assert.equal(promptData.ok, true);
    assert.equal(promptData.node.id, "Q1");
    assert.match(promptData.prompt, /moyu recall/);

    // 6. pele render & edit
    const peleSvgRes = await fetch(`${instance.url}/api/rpc/pele`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        subcommand: "render",
        mermaid: 'flowchart TD\n  Q0(("Hub"))\n  Q1["Peer"] --> Q0\n',
        format: "svg",
        theme: "paper",
      }),
    });
    assert.equal(peleSvgRes.status, 200);
    const peleSvg = await peleSvgRes.json();
    assert.equal(peleSvg.ok, true);
    assert.equal(peleSvg.format, "svg");
    assert.ok(peleSvg.content.includes("<svg"));
    assert.equal(peleSvg.nodeCount, 2);

    const peleEditRes = await fetch(`${instance.url}/api/rpc/pele`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        subcommand: "edit",
        mermaid: 'flowchart TD\n  Q0(("Hub"))\n  Q1["Peer"] --> Q0\n',
        op: "update",
        node: "Q1",
        label: "Linux Peer",
      }),
    });
    assert.equal(peleEditRes.status, 200);
    const peleEdit = await peleEditRes.json();
    assert.equal(peleEdit.ok, true);
    assert.match(peleEdit.mermaid, /Linux Peer/);

    // 7. brief render
    const briefRes = await fetch(`${instance.url}/api/rpc/brief`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        reportMd: "# Hub Brief\n\n- 零密钥泄露\n- 低延迟召回\n",
        slug: "kv-cache-serving",
        target: "orca-visual",
      }),
    });
    assert.equal(briefRes.status, 200);
    const briefData = await briefRes.json();
    assert.equal(briefData.ok, true);
    assert.equal(briefData.target, "orca-visual");
    assert.ok(briefData.html.includes("<!doctype html>"));
    assert.ok(briefData.bytes > 0 && briefData.bytes < 512 * 1024);

    // 7. POST /api/rpc/playbook (list + get + traversal 400 + unknown 404)
    const pbListRes = await fetch(`${instance.url}/api/rpc/playbook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "list" }),
    });
    assert.equal(pbListRes.status, 200);
    const pbList = await pbListRes.json();
    assert.equal(pbList.ok, true);
    assert.equal(pbList.count, 26);
    assert.match(pbList.next, /moyu playbook get <name>/);

    const pbGetRes = await fetch(`${instance.url}/api/rpc/playbook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "get", name: "question-graph" }),
    });
    assert.equal(pbGetRes.status, 200);
    const pbGet = await pbGetRes.json();
    assert.equal(pbGet.ok, true);
    assert.equal(pbGet.name, "question-graph");
    assert.ok(pbGet.markdown.length > 200);
    assert.match(pbGet.mermaid, /^flowchart TD/);

    const pbBadRes = await fetch(`${instance.url}/api/rpc/playbook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "get", name: "../escape" }),
    });
    assert.equal(pbBadRes.status, 400);
    const pbBad = await pbBadRes.json();
    assert.equal(pbBad.ok, false);
    assert.equal(pbBad.fix, "moyu playbook list");

    const pbMissRes = await fetch(`${instance.url}/api/rpc/playbook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "get", name: "no-such-playbook" }),
    });
    assert.equal(pbMissRes.status, 404);
    const pbMiss = await pbMissRes.json();
    assert.equal(pbMiss.ok, false);
    assert.equal(pbMiss.fix, "moyu playbook list");
  });

  it("handles Streamable HTTP JSON-RPC 2.0 MCP at POST /mcp with exactly 3 coarse-grained tools", async () => {
    const mcpPost = async (body) =>
      fetch(`${instance.url}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    // initialize
    const initRes = await mcpPost({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", clientInfo: { name: "test-client", version: "1.0" } },
    });
    assert.equal(initRes.status, 200);
    const initJson = await initRes.json();
    assert.equal(initJson.jsonrpc, "2.0");
    assert.equal(initJson.id, 1);
    assert.equal(initJson.result.serverInfo.name, "moyu-hub");
    assert.ok(initJson.result.capabilities.tools);

    // notifications/initialized
    const notifRes = await mcpPost({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    assert.equal(notifRes.status, 202);

    // tools/list (must expose strictly 3 tools)
    const listRes = await mcpPost({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.result.tools.length, 3);
    assert.deepEqual(
      listJson.result.tools.map((t) => t.name),
      ["moyu_recall", "moyu_search", "moyu_qgraph"],
    );

    // tools/call -> moyu_recall
    const recallRes = await mcpPost({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "moyu_recall", arguments: { query: "RadixAttention", top: 2 } },
    });
    assert.equal(recallRes.status, 200);
    const recallJson = await recallRes.json();
    assert.equal(recallJson.result.content[0].type, "text");
    const recallParsed = JSON.parse(recallJson.result.content[0].text);
    assert.equal(recallParsed.ok, true);
    assert.equal(recallParsed.hits[0].vault_slug, "kv-cache-serving");

    // tools/call -> moyu_qgraph (vaults + pivot)
    const qgRes = await mcpPost({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "moyu_qgraph", arguments: { action: "vaults" } },
    });
    assert.equal(qgRes.status, 200);
    const qgParsed = JSON.parse((await qgRes.json()).result.content[0].text);
    assert.equal(qgParsed.ok, true);
    assert.ok(qgParsed.vaults.some((v) => v.slug === "kv-cache-serving"));

    const pivRes = await mcpPost({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "moyu_qgraph", arguments: { action: "pivot", slug: "kv-cache-serving", node: "Q5" } },
    });
    assert.equal(pivRes.status, 200);
    const pivParsed = JSON.parse((await pivRes.json()).result.content[0].text);
    assert.equal(pivParsed.ok, true);
    assert.equal(pivParsed.focal_node.id, "Q5");

    const mcpPromptRes = await mcpPost({
      jsonrpc: "2.0",
      id: 55,
      method: "tools/call",
      params: { name: "moyu_qgraph", arguments: { action: "prompt", slug: "kv-cache-serving", node: "Q5", mode: "rediscover", budgetMin: 20 } },
    });
    assert.equal(mcpPromptRes.status, 200);
    const mcpPromptParsed = JSON.parse((await mcpPromptRes.json()).result.content[0].text);
    assert.equal(mcpPromptParsed.ok, true);
    assert.equal(mcpPromptParsed.node.id, "Q5");
    assert.match(mcpPromptParsed.prompt, /moyu search/);

    // Unknown tool & method return JSON-RPC errors
    const badTool = await (
      await mcpPost({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "nonexistent", arguments: {} } })
    ).json();
    assert.equal(badTool.error.code, -32602);

    const badMethod = await (await mcpPost({ jsonrpc: "2.0", id: 7, method: "unknown/method" })).json();
    assert.equal(badMethod.error.code, -32601);
  });

  it("enforces optional Bearer token on /api/rpc/*, /mcp, and mutating /api/vaults/* while keeping /, /client/* open", async () => {
    const authServer = await createConsoleServer({
      vaultRoot,
      extraRoots: [extraRoot],
      repoRoot: REPO_ROOT,
      port: 0,
      host: "127.0.0.1",
      watch: false,
      token: "tailnet-secret-xyz",
    });

    try {
      // Static & client distribution stay accessible without token
      assert.equal((await fetch(`${authServer.url}/`)).status, 200);
      assert.equal((await fetch(`${authServer.url}/client/moyu`)).status, 200);
      assert.equal((await fetch(`${authServer.url}/client/install.sh`)).status, 200);
      assert.equal((await fetch(`${authServer.url}/client/SKILL.md`)).status, 200);

      // Protected routes reject missing or wrong Bearer token with 401
      const unauthCap = await fetch(`${authServer.url}/api/rpc/capabilities`);
      assert.equal(unauthCap.status, 401);
      assert.deepEqual(await unauthCap.json(), { ok: false, error: "Unauthorized" });

      const wrongTokMcp = await fetch(`${authServer.url}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer wrong-token",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(wrongTokMcp.status, 401);

      const unauthMutate = await fetch(`${authServer.url}/api/vaults`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Blocked", slug: "blocked-vault", mermaid: 'flowchart TD\n  Q0(("X"))' }),
      });
      assert.equal(unauthMutate.status, 401);

      const unauthProvider = await fetch(`${authServer.url}/api/providers/exa/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: "blocked-secret" }),
      });
      assert.equal(unauthProvider.status, 401);

      const unauthOrca = await fetch(`${authServer.url}/api/orca/setup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bot: "demo-bot" }),
      });
      assert.equal(unauthOrca.status, 401);

      const unauthUpdater = await fetch(`${authServer.url}/api/updater/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(unauthUpdater.status, 401);

      const unauthBall = await fetch(`${authServer.url}/api/ball/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shortcut: "Alt+P" }),
      });
      assert.equal(unauthBall.status, 401);

      // Valid Bearer token succeeds everywhere
      const authHeaders = {
        "Content-Type": "application/json",
        Authorization: "Bearer tailnet-secret-xyz",
      };
      const okCap = await fetch(`${authServer.url}/api/rpc/capabilities`, { headers: authHeaders });
      assert.equal(okCap.status, 200);
      assert.equal((await okCap.json()).auth_required, true);

      const okMcp = await fetch(`${authServer.url}/mcp`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(okMcp.status, 200);
      assert.equal((await okMcp.json()).result.tools.length, 3);
    } finally {
      await authServer.close();
    }
  });

  it("distributes working zero-dep Python /client/moyu, valid sh /client/install.sh, and /client/SKILL.md", async () => {
    // 1. Dynamic origin derivation via X-Forwarded-Proto + Host (using http.get so Host header is sent verbatim)
    const fwdInstallText = await new Promise((resolve, reject) => {
      const req = http.get(
        {
          hostname: "127.0.0.1",
          port: instance.port,
          path: "/client/install.sh",
          headers: {
            "X-Forwarded-Proto": "https",
            Host: "mac-mini.tail1234.ts.net:3847",
          },
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        },
      );
      req.on("error", reject);
    });
    assert.match(fwdInstallText, /HUB_ORIGIN='https:\/\/mac-mini\.tail1234\.ts\.net:3847'/);

    // 2. Validate install.sh syntax via `sh -n` and check SKILL.md
    const clientTmp = await mkdtemp(path.join(os.tmpdir(), "moyu-remote-client-test-"));
    try {
      const installPath = path.join(clientTmp, "install.sh");
      await writeFile(installPath, fwdInstallText, "utf8");
      const shCheck = await runAsync("sh", ["-n", installPath]);
      assert.equal(shCheck.status, 0, shCheck.stderr);

      const skillRes = await fetch(`${instance.url}/client/SKILL.md`);
      assert.equal(skillRes.status, 200);
      const skillText = await skillRes.text();
      assert.match(skillText, /name:\s*moyu-cli/);
      assert.match(skillText, /moyu recall/);

      // 3. Download /client/moyu and execute with python3 against the live ephemeral Hub!
      const moyuRes = await fetch(`${instance.url}/client/moyu`);
      assert.equal(moyuRes.status, 200);
      const moyuPy = await moyuRes.text();
      const moyuBin = path.join(clientTmp, "moyu");
      await writeFile(moyuBin, moyuPy, "utf8");
      await chmod(moyuBin, 0o755);

      const cleanEnv = { ...process.env, HOME: clientTmp };
      delete cleanEnv.MOYU_REMOTE;
      delete cleanEnv.MOYU_HUB_TOKEN;

      const runPy = (args) =>
        runAsync(process.env.PYTHON || "python3", [moyuBin, ...args], {
          env: cleanEnv,
        });

      // help --agent
      const helpRes = await runPy(["help", "--agent"]);
      assert.equal(helpRes.status, 0, helpRes.stderr);
      assert.ok(helpRes.stdout.includes(instance.url));
      assert.ok(helpRes.stdout.includes("moyu recall"));
      assert.ok(helpRes.stdout.includes("moyu self-update"));

      // capabilities --json (uses baked-in origin automatically!)
      const capRes = await runPy(["capabilities", "--json"]);
      assert.equal(capRes.status, 0, capRes.stderr || capRes.stdout);
      const capJson = JSON.parse(capRes.stdout);
      assert.equal(capJson.ok, true);
      assert.equal(capJson.hub, true);

      // recall
      const recRes = await runPy(["recall", "PagedAttention", "--top", "2"]);
      assert.equal(recRes.status, 0, recRes.stderr || recRes.stdout);
      const recJson = JSON.parse(recRes.stdout);
      assert.equal(recJson.ok, true);
      assert.equal(recJson.hits[0].vault_slug, "kv-cache-serving");

      // qgraph vaults
      const vaultsRes = await runPy(["qgraph", "vaults"]);
      assert.equal(vaultsRes.status, 0, vaultsRes.stderr || vaultsRes.stdout);
      const vaultsJson = JSON.parse(vaultsRes.stdout);
      assert.equal(vaultsJson.ok, true);
      assert.ok(vaultsJson.vaults.some((v) => v.slug === "kv-cache-serving"));

      // pele render --file ... --out ...
      const localMmd = path.join(clientTmp, "sample.mmd");
      const outSvg = path.join(clientTmp, "out", "sample.svg");
      await writeFile(localMmd, 'flowchart TD\n  Q0(("Remote Render"))\n  Q1["Check"] --> Q0\n', "utf8");

      const peleRes = await runPy(["pele", "render", "--file", localMmd, "--format", "svg", "--out", outSvg]);
      assert.equal(peleRes.status, 0, peleRes.stderr || peleRes.stdout);
      const peleReceipt = JSON.parse(peleRes.stdout);
      assert.equal(peleReceipt.ok, true);
      assert.equal(peleReceipt.format, "svg");
      assert.equal(peleReceipt.nodeCount, 2);
      const writtenSvg = await readFile(outSvg, "utf8");
      assert.ok(writtenSvg.includes("<svg"));

      // pele edit --file updates local file cleanly
      const editRes = await runPy([
        "pele",
        "edit",
        "--file",
        localMmd,
        "--op",
        "update",
        "--node",
        "Q1",
        "--label",
        "Updated Remote Check",
      ]);
      assert.equal(editRes.status, 0, editRes.stderr || editRes.stdout);
      assert.match(await readFile(localMmd, "utf8"), /Updated Remote Check/);

      // search read over remote Python CLI
      const readRes = await runPy([
        "search",
        "read",
        "--store",
        "~/.moyu/vault/kv-cache-serving",
        "--id",
        "E01",
        "--goal",
        "PagedAttention",
      ]);
      assert.equal(readRes.status, 0, readRes.stderr || readRes.stdout);
      const readJson = JSON.parse(readRes.stdout);
      assert.equal(readJson.ok, true);
      assert.equal(readJson.matched, 1);

      // brief render over remote Python CLI
      const localReport = path.join(clientTmp, "remote-report.md");
      const outBrief = path.join(clientTmp, "out", "remote-brief.html");
      await writeFile(localReport, "# Remote Brief\n\nRendered via Hub.\n", "utf8");
      const briefRes = await runPy([
        "brief",
        "render",
        "--input",
        localReport,
        "--store",
        "kv-cache-serving",
        "--target",
        "orca-visual",
        "--out",
        outBrief,
      ]);
      assert.equal(briefRes.status, 0, briefRes.stderr || briefRes.stdout);
      const briefJson = JSON.parse(briefRes.stdout);
      assert.equal(briefJson.ok, true);
      assert.ok((await readFile(outBrief, "utf8")).includes("<!doctype html>"));

      // Error-as-Hint contract preserved on bad args
      const badRes = await runPy(["recall"]);
      assert.notEqual(badRes.status, 0);
      const badJson = JSON.parse(badRes.stdout);
      assert.equal(badJson.ok, false);
      assert.ok(badJson.fix.startsWith("moyu "));

      // 4. End-to-end execution of /client/install.sh in an isolated temp HOME
      const installHome = path.join(clientTmp, "install-home");
      await mkdir(path.join(installHome, ".moyu"), { recursive: true });
      await mkdir(path.join(installHome, ".claude", "skills"), { recursive: true });
      await mkdir(path.join(installHome, ".orca", "bots", "demo", "skills"), { recursive: true });
      await writeFile(
        path.join(installHome, ".moyu", "config.json"),
        JSON.stringify({ token: "preserve-me" }, null, 2),
        "utf8",
      );

      const liveInstallScript = await (await fetch(`${instance.url}/client/install.sh`)).text();
      const liveInstallPath = path.join(clientTmp, "live-install.sh");
      await writeFile(liveInstallPath, liveInstallScript, "utf8");
      const instRun = await runAsync("sh", [liveInstallPath], {
        env: { ...process.env, HOME: installHome },
      });
      assert.equal(instRun.status, 0, instRun.stderr || instRun.stdout);
      assert.match(instRun.stdout, /Smoke check passed!/);

      const savedCfg = JSON.parse(await readFile(path.join(installHome, ".moyu", "config.json"), "utf8"));
      assert.equal(savedCfg.remote, instance.url);
      assert.equal(savedCfg.token, "preserve-me");

      const claudeLink = path.join(installHome, ".claude", "skills", "moyu-cli");
      const orcaLink = path.join(installHome, ".orca", "bots", "demo", "skills", "moyu-cli");
      assert.equal((await lstat(claudeLink)).isSymbolicLink(), true);
      assert.equal((await lstat(orcaLink)).isSymbolicLink(), true);
      assert.equal(await readlink(claudeLink), path.join(installHome, ".moyu", "skills", "moyu-cli"));

      // 5. Remote CLI `moyu self-update` atomically replaces script + refreshes SKILL.md
      const updateHome = path.join(clientTmp, "self-update-home");
      const updateBin = path.join(updateHome, ".local", "bin", "moyu");
      const updateSkill = path.join(updateHome, ".moyu", "skills", "moyu-cli", "SKILL.md");
      await mkdir(path.dirname(updateBin), { recursive: true });
      await mkdir(path.dirname(updateSkill), { recursive: true });
      await writeFile(updateBin, `${moyuPy}\n# STALE_SENTINEL_MARKER\n`, "utf8");
      await chmod(updateBin, 0o755);
      await writeFile(updateSkill, "STALE SKILL CONTENT\n", "utf8");

      const selfUpdateRes = await runAsync(process.env.PYTHON || "python3", [updateBin, "self-update"], {
        env: { ...process.env, HOME: updateHome },
      });
      assert.equal(selfUpdateRes.status, 0, selfUpdateRes.stderr || selfUpdateRes.stdout);
      const selfUpdateJson = JSON.parse(selfUpdateRes.stdout);
      assert.equal(selfUpdateJson.ok, true);
      assert.equal(selfUpdateJson.remote, instance.url);
      assert.equal(selfUpdateJson.skillUpdated, true);
      assert.equal(path.basename(selfUpdateJson.updated), "moyu");

      const updatedScript = await readFile(updateBin, "utf8");
      assert.doesNotMatch(updatedScript, /STALE_SENTINEL_MARKER/);
      assert.ok(updatedScript.startsWith("#!/usr/bin/env python3"));
      const updatedMode = (await stat(updateBin)).mode & 0o777;
      assert.equal(updatedMode, 0o755);

      const refreshedSkill = await readFile(updateSkill, "utf8");
      assert.doesNotMatch(refreshedSkill, /STALE SKILL CONTENT/);
      assert.match(refreshedSkill, /moyu/i);
    } finally {
      await rm(clientTmp, { recursive: true, force: true });
    }
  });

  it("serves installable PWA assets: manifest.webmanifest, crisp PNG/SVG icons, sw.js, and index.html links", async () => {
    const manifestRes = await fetch(`${instance.url}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.headers.get("content-type") || "", /application\/manifest\+json/i);
    const manifest = await manifestRes.json();
    assert.equal(manifest.display, "standalone");
    assert.equal(manifest.start_url, "/");
    assert.equal(manifest.scope, "/");
    assert.equal(manifest.theme_color, "#2563eb");
    assert.ok(manifest.icons.some((i) => i.src === "/icon-192.png" && i.sizes === "192x192"));
    assert.ok(manifest.icons.some((i) => i.src === "/icon-512.png" && i.sizes === "512x512"));
    assert.ok(manifest.icons.some((i) => i.src === "/icon.svg" && i.type === "image/svg+xml"));

    for (const [iconPath, expectedSize] of [
      ["/icon-192.png", 192],
      ["/icon-512.png", 512],
    ]) {
      const res = await fetch(`${instance.url}${iconPath}`);
      assert.equal(res.status, 200, `Expected 200 for ${iconPath}`);
      assert.match(res.headers.get("content-type") || "", /image\/png/i);
      const buf = Buffer.from(await res.arrayBuffer());
      // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
      assert.deepEqual(
        Array.from(buf.subarray(0, 8)),
        [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
        `${iconPath} must have valid PNG magic bytes`
      );
      // IHDR width & height at bytes 16..23
      assert.equal(buf.readUInt32BE(16), expectedSize, `${iconPath} width`);
      assert.equal(buf.readUInt32BE(20), expectedSize, `${iconPath} height`);
    }

    const svgRes = await fetch(`${instance.url}/icon.svg`);
    assert.equal(svgRes.status, 200);
    assert.match(svgRes.headers.get("content-type") || "", /image\/svg\+xml/i);
    assert.match(await svgRes.text(), /<svg\b/);

    const swRes = await fetch(`${instance.url}/sw.js`);
    assert.equal(swRes.status, 200);
    assert.match(swRes.headers.get("content-type") || "", /application\/javascript/i);
    const swText = await swRes.text();
    assert.match(swText, /\/api\//);
    assert.match(swText, /\/mcp/);
    assert.match(swText, /\/studio\//);
    assert.match(swText, /\/client\//);

    const htmlRes = await fetch(`${instance.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /rel="manifest"\s+href="\/manifest\.webmanifest"/);
    assert.match(html, /rel="icon"\s+type="image\/svg\+xml"\s+href="\/icon\.svg"/);
    assert.match(html, /rel="apple-touch-icon"\s+href="\/icon-192\.png"/);
    assert.match(html, /name="theme-color"\s+content="#2563eb"/);
    assert.match(html, /name="apple-mobile-web-app-capable"\s+content="yes"/);
  });
});

describe("public/markdown.js renderEvidenceMarkdown & XSS safety", () => {
  it("renders headings, bold, inline code, links, lists, tables, and cleans scraped noise without leaking raw Markdown", () => {
    const sample = [
      "### Abstract",
      "",
      "",
      "",
      "## Key Findings",
      "",
      "Using **Compaction** with `test_utils.py` and [Claude Code](https://anthropic.com/claude-code) improves coherence.",
      "",
      "...",
      "",
      "- First *italic* bullet with https://arxiv.org/abs/2502.14802",
      "- Second bullet with [https://proceedings.colm.cc/paper_files/paper/2026/very-long-paper-slug-example.pdf](https://proceedings.colm.cc/paper_files/paper/2026/very-long-paper-slug-example.pdf)",
      "",
      "1. Ordered step one",
      "2. Ordered step two",
      "",
      "> Quoted insight with **emphasis**.",
      "",
      "| Method | Gain |",
      "| :--- | ---: |",
      "| RadixTree | 5x |",
      "",
      "```python",
      "def compact(ctx):",
      "    return ctx[:10]",
      "```",
    ].join("\n");

    const html = renderEvidenceMarkdown(sample);

    // Leading bare Abstract header stripped cleanly
    assert.doesNotMatch(html, /###\s*Abstract/);
    assert.doesNotMatch(html, />Abstract</);

    // Headings become compact <div class="ev-h"> (never giant <h1>/<h2>)
    assert.match(html, /<div class="ev-h ev-h-2">Key Findings<\/div>/);
    assert.doesNotMatch(html, /<h[1-6]\b/);
    assert.doesNotMatch(html, /(^|\s)##\s/);

    // Inline formatting & links without raw markdown syntax leakage
    assert.match(html, /<strong>Compaction<\/strong>/);
    assert.match(html, /<code>test_utils\.py<\/code>/);
    assert.match(
      html,
      /<a href="https:\/\/anthropic\.com\/claude-code" class="ev-link" target="_blank" rel="noopener noreferrer">Claude Code<\/a>/,
    );
    assert.doesNotMatch(html, /\*\*Compaction\*\*/);
    assert.doesNotMatch(html, /\[Claude Code\]\(https:/);

    // Bare URL & long URL label compacted cleanly
    assert.match(html, /href="https:\/\/arxiv\.org\/abs\/2502\.14802"/);
    assert.match(html, /<em>italic<\/em>/);
    assert.match(html, /proceedings\.colm\.cc\/[^<]+…<\/a>/);

    // Excerpt ellipsis divider, lists, blockquote, table, and fenced code
    assert.match(html, /class="ev-ellipsis"/);
    assert.match(html, /<ul class="ev-list"><li>/);
    assert.match(html, /<ol class="ev-list"><li>Ordered step one<\/li>/);
    assert.match(html, /<blockquote class="ev-quote">/);
    assert.match(html, /<table class="ev-table">/);
    assert.match(html, /<pre class="ev-pre" data-lang="python"><code>/);

    // Stray unmatched fence & scraped CDN <img> tag must clean up cleanly
    const strayFence =
      '```\n\n<img src="https://cdn.example.com/diagram.svg" alt="diagram" width="760" />\n\n**Recovered** _Proceedings_ with snake_case_var intact.';
    const strayHtml = renderEvidenceMarkdown(strayFence);
    assert.doesNotMatch(strayHtml, /<pre\b/);
    assert.doesNotMatch(strayHtml, /cdn\.example\.com/);
    assert.match(strayHtml, /<strong>Recovered<\/strong>/);
    assert.match(strayHtml, /<em>Proceedings<\/em>/);
    assert.match(strayHtml, /snake_case_var/);
  });

  it("strictly escapes HTML/script payloads and strips javascript:/data: URLs (XSS-safe)", () => {
    const hostile = [
      '## <script>alert(1)</script> Title',
      "",
      'Click [evil](javascript:alert(1)) or [sneaky](JaVaScRiPt:alert(2)) or [data](data:text/html,<script>alert(3)</script>).',
      "",
      '<img src="x" onerror="alert(4)" /> and **<b>safe</b>** and `<script>x</script>`',
    ].join("\n");

    const html = renderEvidenceMarkdown(hostile);
    assert.doesNotMatch(html, /<script\b/i);
    assert.doesNotMatch(html, /<img\b/i);
    assert.doesNotMatch(html, /<[a-z][^>]*\sonerror=/i);
    assert.doesNotMatch(html, /href="javascript:/i);
    assert.doesNotMatch(html, /href="data:/i);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /&lt;img src=&quot;x&quot; onerror=&quot;alert\(4\)&quot; \/&gt;/);
    assert.match(html, /Click evil or sneaky or data\./);

    const inlineHtml = renderInlineMarkdown('Use `KV` with **bold** and <script>alert(9)</script> [x](javascript:alert(1))');
    assert.doesNotMatch(inlineHtml, /<script\b/i);
    assert.doesNotMatch(inlineHtml, /href="javascript:/i);
    assert.match(inlineHtml, /<code>KV<\/code>/);
    assert.match(inlineHtml, /<strong>bold<\/strong>/);
  });

  it("aggregates multi-store Pele diagrams across Antigravity dirs, deduplicates newest-first, renders SVG, and emits pele-changed SSE", async () => {
    const multiTmp = await mkdtemp(path.join(os.tmpdir(), "moyu-pele-multi-console-"));
    const fakeHome = path.join(multiTmp, "home");
    const multiVaultRoot = path.join(multiTmp, "vault");
    const cacheDir = path.join(fakeHome, ".cache", "agy-pele");
    const cliDir = path.join(fakeHome, ".gemini", "antigravity-cli", "plugin_data", "agy-pele");
    const ideDir = path.join(fakeHome, ".gemini", "antigravity", "plugin_data", "agy-pele");

    await mkdir(multiVaultRoot, { recursive: true });
    await mkdir(cacheDir, { recursive: true });
    await mkdir(cliDir, { recursive: true });
    await mkdir(ideDir, { recursive: true });

    await writeFile(
      path.join(cacheDir, "diagrams.json"),
      JSON.stringify({
        version: 1,
        diagrams: [
          {
            id: "d_dup",
            title: "Stale Cache Copy",
            mermaid: 'flowchart TD\n  A["Stale"] --> B["End"]\n',
            diagramType: "flowchart",
            createdAt: "2026-12-09T01:00:00.000Z",
            updatedAt: "2026-12-09T01:00:00.000Z",
          },
          {
            id: "d_cache",
            title: "Local Cache Flow",
            mermaid: 'flowchart TD\n  C1["Cache"] --> C2["Out"]\n',
            diagramType: "flowchart",
            createdAt: "2026-12-10T10:00:00.000Z",
            updatedAt: "2026-12-10T10:00:00.000Z",
          },
        ],
      }),
      "utf8",
    );

    await writeFile(
      path.join(cliDir, "diagrams.json"),
      JSON.stringify({
        version: 1,
        diagrams: [
          {
            id: "d_dup",
            title: "Fresh Antigravity CLI Copy",
            mermaid: 'flowchart TD\n  A["Fresh"] --> B["End"]\n',
            diagramType: "flowchart",
            createdAt: "2026-12-09T01:00:00.000Z",
            updatedAt: "2026-12-12T12:00:00.000Z",
          },
          {
            id: "d_cli",
            title: "Antigravity CLI Architecture",
            mermaid: 'flowchart TD\n  %% PIVOT: Core\n  In["Input"] --> Core["CLI Pipeline"]\n',
            diagramType: "flowchart",
            createdAt: "2026-12-11T15:00:00.000Z",
            updatedAt: "2026-12-11T15:00:00.000Z",
          },
        ],
      }),
      "utf8",
    );

    await writeFile(
      path.join(ideDir, "diagrams.json"),
      JSON.stringify({
        version: 1,
        diagrams: [
          {
            id: "d_ide",
            title: "Desktop IDE Architecture",
            mermaid: 'flowchart TD\n  D1["IDE"] --> D2["Pane"]\n',
            diagramType: "flowchart",
            createdAt: "2026-12-10T20:00:00.000Z",
            updatedAt: "2026-12-10T20:00:00.000Z",
          },
        ],
      }),
      "utf8",
    );

    const multiServer = await createConsoleServer({
      vaultRoot: multiVaultRoot,
      peleEnv: { ...process.env, HOME: fakeHome, PELE_DATA_DIR: "" },
      repoRoot: REPO_ROOT,
      port: 0,
      host: "127.0.0.1",
      watch: true,
    });

    const sseAbort = new AbortController();
    try {
      const peleRes = await fetch(`${multiServer.url}/api/plugins/pele`);
      assert.equal(peleRes.status, 200);
      const pele = await peleRes.json();
      assert.equal(pele.dataDir, cacheDir);
      assert.deepEqual(pele.dataDirs, [cacheDir, cliDir, ideDir]);
      assert.deepEqual(pele.activeDataDirs, [cacheDir, cliDir, ideDir]);
      assert.equal(pele.diagramsCount, 4);
      assert.deepEqual(
        pele.diagrams.map((d) => d.id),
        ["d_dup", "d_cli", "d_ide", "d_cache"],
      );
      assert.equal(pele.diagrams[0].title, "Fresh Antigravity CLI Copy");

      const cliDiagRes = await fetch(`${multiServer.url}/api/plugins/pele/diagrams/d_cli?theme=paper`);
      assert.equal(cliDiagRes.status, 200);
      const cliDiag = await cliDiagRes.json();
      assert.equal(cliDiag.pivotNode, "Core");
      assert.equal(cliDiag.sourceDir, cliDir);
      assert.match(cliDiag.svg, /<svg\b[^>]*data-pele-theme="paper"/);

      const ideDiagRes = await fetch(`${multiServer.url}/api/plugins/pele/diagrams/d_ide?theme=dark`);
      assert.equal(ideDiagRes.status, 200);
      const ideDiag = await ideDiagRes.json();
      assert.equal(ideDiag.sourceDir, ideDir);
      assert.match(ideDiag.svg, /<svg\b[^>]*data-pele-theme="dark"/);

      // Verify remote Hub POST /api/rpc/pele render auto-backups into cacheDir, deduplicates, and honors save:false
      const rpcMmd = 'flowchart TD\n  R1["Agent"] --> R2["Gallery"]\n';
      const rpcPngRes = await fetch(`${multiServer.url}/api/rpc/pele`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subcommand: "render",
          format: "png",
          title: "Remote RPC PNG Backup",
          mermaid: rpcMmd,
        }),
      });
      assert.equal(rpcPngRes.status, 200);
      const rpcPng = await rpcPngRes.json();
      assert.equal(rpcPng.ok, true);
      assert.equal(rpcPng.format, "png");
      assert.equal(rpcPng.encoding, "base64");
      assert.equal(rpcPng.saved, true);
      assert.ok(rpcPng.id);
      assert.equal(rpcPng.dataDir, cacheDir);
      assert.equal(
        Buffer.from(rpcPng.content, "base64").subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
        true,
      );

      const afterRpcPele = await (await fetch(`${multiServer.url}/api/plugins/pele`)).json();
      assert.equal(afterRpcPele.diagramsCount, 5);
      assert.equal(afterRpcPele.diagrams[0].id, rpcPng.id);
      assert.equal(afterRpcPele.diagrams[0].title, "Remote RPC PNG Backup");

      // Re-rendering identical (title, mermaid) via action:"render" deduplicates cleanly
      const rpcDedupRes = await fetch(`${multiServer.url}/api/rpc/pele`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "render",
          format: "svg",
          title: "Remote RPC PNG Backup",
          mermaid: rpcMmd,
        }),
      });
      assert.equal(rpcDedupRes.status, 200);
      const rpcDedup = await rpcDedupRes.json();
      assert.equal(rpcDedup.saved, true);
      assert.equal(rpcDedup.id, rpcPng.id);
      const afterDedupPele = await (await fetch(`${multiServer.url}/api/plugins/pele`)).json();
      assert.equal(afterDedupPele.diagramsCount, 5);

      // Opt-out via save:false skips backup
      const rpcNoSaveRes = await fetch(`${multiServer.url}/api/rpc/pele`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subcommand: "render",
          format: "svg",
          title: "No Save RPC",
          save: false,
          mermaid: 'flowchart TD\n  N1["Skip"] --> N2["Store"]\n',
        }),
      });
      assert.equal(rpcNoSaveRes.status, 200);
      const rpcNoSave = await rpcNoSaveRes.json();
      assert.equal(rpcNoSave.saved, false);
      const afterNoSavePele = await (await fetch(`${multiServer.url}/api/plugins/pele`)).json();
      assert.equal(afterNoSavePele.diagramsCount, 5);

      // Verify SSE emits pele-changed when Antigravity CLI store is updated
      const sseRes = await fetch(`${multiServer.url}/api/events`, { signal: sseAbort.signal });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = "";
      let sawPeleChanged = false;

      const waitForEvent = async (needle, timeoutMs = 4000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (sseBuffer.includes(needle)) return true;
          const remaining = Math.max(50, deadline - Date.now());
          const chunk = await Promise.race([
            reader.read(),
            new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), remaining)),
          ]);
          if (chunk.timeout || chunk.done) break;
          sseBuffer += decoder.decode(chunk.value, { stream: true });
          if (sseBuffer.includes(needle)) return true;
        }
        return false;
      };

      assert.equal(await waitForEvent('"type":"connected"', 2500), true, "expected initial SSE connected event");

      await writeFile(
        path.join(cliDir, "diagrams.json"),
        JSON.stringify({
          version: 1,
          diagrams: [
            {
              id: "d_cli_live",
              title: "Live Added Diagram",
              mermaid: 'flowchart TD\n  N1["Live"] --> N2["UI"]\n',
              diagramType: "flowchart",
              createdAt: "2026-12-13T00:00:00.000Z",
              updatedAt: "2026-12-13T00:00:00.000Z",
            },
          ],
        }),
        "utf8",
      );

      sawPeleChanged = await waitForEvent('"type":"pele-changed"', 4500);
      assert.equal(sawPeleChanged, true, "expected pele-changed SSE event when Antigravity store changed");
    } finally {
      sseAbort.abort();
      await multiServer.close();
      await rm(multiTmp, { recursive: true, force: true });
    }
  });

  it("exposes /api/updater/{status,config,check,apply} with isolated MOYU_HOME and real bare-git repo", async () => {
    const updTmp = await mkdtemp(path.join(os.tmpdir(), "moyu-console-updater-"));
    const homeDir = path.join(updTmp, "home");
    const moyuHome = path.join(updTmp, "moyu-home");
    const svcDir = path.join(updTmp, "LaunchAgents");
    const bareRemote = path.join(updTmp, "remote.git");
    const clientRepo = path.join(updTmp, "client-repo");
    const authorRepo = path.join(updTmp, "author-repo");
    const updVaultRoot = path.join(updTmp, "vault");

    await mkdir(homeDir, { recursive: true });
    await mkdir(moyuHome, { recursive: true });
    await mkdir(updVaultRoot, { recursive: true });

    const runGit = async (args, cwd) => {
      const r = await runAsync("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
      assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
      return r.stdout.trim();
    };

    await runGit(["init", "--bare", "-b", "main", bareRemote], updTmp);
    await runGit(["clone", bareRemote, clientRepo], updTmp);
    await runGit(["config", "user.name", "tester"], clientRepo);
    await runGit(["config", "user.email", "tester@example.com"], clientRepo);
    await mkdir(path.join(clientRepo, "scripts"), { recursive: true });
    await writeFile(
      path.join(clientRepo, "scripts", "agy-moyu.mjs"),
      'if (process.argv[2] === "capabilities") console.log(JSON.stringify({ ok: true }));\n',
      "utf8",
    );
    await runGit(["add", "-A"], clientRepo);
    await runGit(["commit", "-m", "chore: init"], clientRepo);
    await runGit(["push", "-u", "origin", "main"], clientRepo);

    await runGit(["clone", bareRemote, authorRepo], updTmp);
    await runGit(["config", "user.name", "author"], authorRepo);
    await runGit(["config", "user.email", "author@example.com"], authorRepo);

    const cfgPath = path.join(moyuHome, "config.json");
    await writeFile(cfgPath, JSON.stringify({ remote: "https://keep.example", token: "keep-tok" }, null, 2), "utf8");

    const updaterEnv = {
      ...process.env,
      HOME: homeDir,
      MOYU_HOME: moyuHome,
      MOYU_AUTO_UPDATE: "0",
      MOYU_REMOTE: "",
      MOYU_HUB_TOKEN: "",
    };
    delete updaterEnv.MOYU_CONFIG_FILE;

    const updServer = await createConsoleServer({
      vaultRoot: updVaultRoot,
      repoRoot: REPO_ROOT,
      updaterRepoRoot: clientRepo,
      updaterEnv,
      updaterServiceDir: svcDir,
      port: 0,
      host: "127.0.0.1",
      watch: false,
    });

    try {
      // 1. GET /api/updater/status
      const st0Res = await fetch(`${updServer.url}/api/updater/status`);
      assert.equal(st0Res.status, 200);
      const st0 = await st0Res.json();
      assert.equal(st0.ok, true);
      assert.equal(st0.enabled, true);
      assert.equal(st0.intervalSec, 3600);
      assert.equal(st0.isGitRepo, true);
      assert.equal(st0.branch, "main");
      assert.equal(st0.daemonInstalled, false);

      // 2. POST /api/updater/config persists changes while preserving existing keys
      const cfgRes = await fetch(`${updServer.url}/api/updater/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false, intervalSec: 21600 }),
      });
      assert.equal(cfgRes.status, 200);
      const cfgJson = await cfgRes.json();
      assert.equal(cfgJson.enabled, false);
      assert.equal(cfgJson.intervalSec, 21600);

      const savedCfg = JSON.parse(await readFile(cfgPath, "utf8"));
      assert.equal(savedCfg.remote, "https://keep.example");
      assert.equal(savedCfg.token, "keep-tok");
      assert.deepEqual(savedCfg.autoUpdate, { enabled: false, intervalSec: 21600 });

      // Invalid intervalSec rejected with 400
      const badCfgRes = await fetch(`${updServer.url}/api/updater/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ intervalSec: 10 }),
      });
      assert.equal(badCfgRes.status, 400);

      // 3. Push remote commit -> POST /api/updater/check detects behind -> POST /api/updater/apply updates cleanly
      await writeFile(path.join(authorRepo, "README.md"), "# Updated\n", "utf8");
      await runGit(["add", "-A"], authorRepo);
      await runGit(["commit", "-m", "docs: add readme"], authorRepo);
      await runGit(["push", "origin", "main"], authorRepo);

      const chkRes = await fetch(`${updServer.url}/api/updater/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(chkRes.status, 200);
      const chkJson = await chkRes.json();
      assert.equal(chkJson.ok, true);
      assert.equal(chkJson.lastStatus, "behind");
      assert.equal(chkJson.checkResult.behind, 1);

      const appRes = await fetch(`${updServer.url}/api/updater/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(appRes.status, 200);
      const appJson = await appRes.json();
      assert.equal(appJson.ok, true);
      assert.equal(appJson.lastStatus, "updated");
      assert.equal(appJson.applyResult.status, "updated");
    } finally {
      await updServer.close();
      await rm(updTmp, { recursive: true, force: true });
    }
  });

  it("exposes staged runtime SHA/branch on GET /api/updater/status and checks GitHub via POST /api/updater/check", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "moyu-console-staged-upd-"));
    const homeDir = path.join(tmp, "home");
    const moyuHome = path.join(tmp, "moyu-home");
    const runtimeDir = path.join(tmp, "runtime");
    const svcDir = path.join(tmp, "LaunchAgents");
    const stagedVaultRoot = path.join(tmp, "vault");

    await mkdir(homeDir, { recursive: true });
    await mkdir(moyuHome, { recursive: true });
    await mkdir(stagedVaultRoot, { recursive: true });

    const staged = stageRuntimeCopy({ repoRoot: REPO_ROOT, runtimeDir, homeDir });
    const updaterEnv = {
      ...process.env,
      HOME: homeDir,
      MOYU_HOME: moyuHome,
      MOYU_AUTO_UPDATE: "0",
    };
    delete updaterEnv.MOYU_CONFIG_FILE;

    const srv = await createConsoleServer({
      vaultRoot: stagedVaultRoot,
      repoRoot: runtimeDir,
      updaterRepoRoot: runtimeDir,
      updaterEnv,
      updaterServiceDir: svcDir,
      updaterFetchImpl: async (url) => {
        if (url.includes("/commits/")) {
          return new Response(JSON.stringify({ sha: `${staged.meta.currentSha}999999999999999999999999999999999` }), {
            status: 200,
          });
        }
        return new Response("{}", { status: 404 });
      },
      port: 0,
      host: "127.0.0.1",
      watch: false,
    });

    try {
      const stRes = await fetch(`${srv.url}/api/updater/status`);
      assert.equal(stRes.status, 200);
      const stJson = await stRes.json();
      assert.equal(stJson.ok, true);
      assert.equal(stJson.stagedRuntime, true);
      assert.equal(stJson.currentSha, staged.meta.currentSha);
      assert.equal(stJson.branch, staged.meta.branch);
      assert.equal(stJson.lastStatus, "ready");

      const chkRes = await fetch(`${srv.url}/api/updater/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(chkRes.status, 200);
      const chkJson = await chkRes.json();
      assert.equal(chkJson.ok, true);
      assert.equal(chkJson.stagedRuntime, true);
      assert.equal(chkJson.currentSha, staged.meta.currentSha);
      assert.equal(chkJson.lastStatus, "up-to-date");
    } finally {
      await srv.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("exposes /api/ball/{status,config,start,stop} with isolated MOYU_HOME and hermetic MOYU_BALL_BIN", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "moyu-console-ball-"));
    const homeDir = path.join(tmp, "home");
    const moyuHome = path.join(tmp, "moyu-home");
    const svcDir = path.join(tmp, "LaunchAgents");
    const vaultRoot = path.join(tmp, "vault");
    const mockBin = path.join(tmp, "mock-ball-bin");
    let startedPid = null;

    await mkdir(homeDir, { recursive: true });
    await mkdir(moyuHome, { recursive: true });
    await mkdir(vaultRoot, { recursive: true });
    await writeFile(
      path.join(moyuHome, "config.json"),
      JSON.stringify({ remote: "https://mac-mini.tail999.ts.net:3847" }),
      "utf8"
    );
    await writeFile(
      mockBin,
      [
        `#!${process.execPath}`,
        `process.on('SIGTERM', () => process.exit(0));`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
      { mode: 0o755 }
    );

    const ballEnv = {
      ...process.env,
      HOME: homeDir,
      MOYU_HOME: moyuHome,
      MOYU_BALL_BIN: mockBin,
    };
    delete ballEnv.MOYU_CONFIG_FILE;

    const srv = await createConsoleServer({
      vaultRoot,
      repoRoot: REPO_ROOT,
      ballEnv,
      ballServiceDir: svcDir,
      port: 0,
      host: "127.0.0.1",
      watch: false,
    });

    try {
      // 1. GET /api/ball/status inherits remote Tailnet URL cleanly
      const st0 = await (await fetch(`${srv.url}/api/ball/status`)).json();
      assert.equal(st0.ok, true);
      assert.equal(st0.installed, true);
      assert.equal(st0.running, false);
      assert.equal(st0.hubUrl, "https://mac-mini.tail999.ts.net:3847");
      assert.equal(st0.hubSource, "remote");
      assert.equal(st0.shortcut, "Alt+P");

      // 2. POST /api/ball/config updates shortcut & autoStart without losing remote
      const cfgRes = await fetch(`${srv.url}/api/ball/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shortcut: "Alt+Space", autoStart: true }),
      });
      assert.equal(cfgRes.status, 200);
      const cfgJson = await cfgRes.json();
      assert.equal(cfgJson.shortcut, "Alt+Space");
      assert.equal(cfgJson.autoStart, true);
      assert.equal(cfgJson.hubUrl, "https://mac-mini.tail999.ts.net:3847");

      // Invalid config returns 400
      const badRes = await fetch(`${srv.url}/api/ball/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hubUrl: "ftp://invalid" }),
      });
      assert.equal(badRes.status, 400);

      // 3. POST /api/ball/start & POST /api/ball/stop
      const startRes = await (
        await fetch(`${srv.url}/api/ball/start`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        })
      ).json();
      assert.equal(startRes.ok, true);
      assert.equal(startRes.running, true);
      assert.ok(Number.isInteger(startRes.pid) && startRes.pid > 0);
      startedPid = startRes.pid;

      const stopRes = await (
        await fetch(`${srv.url}/api/ball/stop`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        })
      ).json();
      assert.equal(stopRes.ok, true);
      assert.equal(stopRes.running, false);
      assert.equal(stopRes.stoppedPid, startedPid);
      startedPid = null;
    } finally {
      if (startedPid) {
        try {
          process.kill(startedPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      await srv.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("exposes /api/ball/release-manifest (60s cache), /api/ball/auto-update, and /api/ball/update with Bearer auth protection", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "moyu-console-ball-update-"));
    const homeDir = path.join(tmp, "home");
    const moyuHome = path.join(tmp, "moyu-home");
    const svcDir = path.join(tmp, "LaunchAgents");
    const vaultRoot = path.join(tmp, "vault");
    const tarStage = path.join(tmp, "tar-stage");
    await mkdir(homeDir, { recursive: true });
    await mkdir(moyuHome, { recursive: true });
    await mkdir(vaultRoot, { recursive: true });
    await mkdir(path.join(tarStage, "moyu.app", "Contents", "MacOS"), { recursive: true });

    const payload = Buffer.from("#!/bin/sh\necho moyu-console-update\n");
    await writeFile(path.join(tarStage, "moyu.app", "Contents", "MacOS", "moyu-desktop"), payload, { mode: 0o755 });
    await writeFile(path.join(tarStage, "moyu-desktop"), payload, { mode: 0o755 });

    const buildArchive = (targetName) => {
      const outPath = path.join(tmp, targetName);
      const tarBin = process.platform === "darwin" ? "/usr/bin/tar" : "tar";
      const entry = targetName.includes("macos") ? "moyu.app" : "moyu-desktop";
      const res = spawnSync(tarBin, ["-C", tarStage, "-czf", outPath, entry], {
        encoding: "utf8",
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });
      assert.equal(res.status, 0, res.stderr);
      return outPath;
    };

    const linuxTgz = await readFile(buildArchive("moyu-linux-x64.tar.gz"));
    const macArmTgz = await readFile(buildArchive("moyu-macos-arm64.tar.gz"));
    const macX64Tgz = await readFile(buildArchive("moyu-macos-x64.tar.gz"));
    const sha = (b) => createHash("sha256").update(b).digest("hex");

    let manifestHits = 0;
    let mockBase = "";
    const manifestServer = http.createServer((req, res) => {
      const p = (req.url || "/").split("?")[0];
      if (p === "/desktop-manifest.json") {
        manifestHits += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            version: "0.3.0",
            commit: "abcdef0123456789",
            shortCommit: "abcdef0",
            assets: {
              "linux-x64": { url: `${mockBase}/moyu-linux-x64.tar.gz`, sha256: sha(linuxTgz), binary: "moyu-desktop" },
              "darwin-arm64": { url: `${mockBase}/moyu-macos-arm64.tar.gz`, sha256: sha(macArmTgz), binary: "moyu.app" },
              "darwin-x64": { url: `${mockBase}/moyu-macos-x64.tar.gz`, sha256: sha(macX64Tgz), binary: "moyu.app" },
            },
          })
        );
        return;
      }
      if (p === "/moyu-linux-x64.tar.gz") {
        res.writeHead(200, { "Content-Type": "application/gzip" });
        res.end(linuxTgz);
        return;
      }
      if (p === "/moyu-macos-arm64.tar.gz") {
        res.writeHead(200, { "Content-Type": "application/gzip" });
        res.end(macArmTgz);
        return;
      }
      if (p === "/moyu-macos-x64.tar.gz") {
        res.writeHead(200, { "Content-Type": "application/gzip" });
        res.end(macX64Tgz);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise((resolve) => manifestServer.listen(0, "127.0.0.1", resolve));
    mockBase = `http://127.0.0.1:${manifestServer.address().port}`;

    const ballEnv = {
      ...process.env,
      HOME: homeDir,
      MOYU_HOME: moyuHome,
      MOYU_BALL_SKIP_SYSTEM_SCAN: "1",
      MOYU_DESKTOP_MANIFEST_URL: `${mockBase}/desktop-manifest.json`,
    };
    delete ballEnv.MOYU_CONFIG_FILE;
    delete ballEnv.MOYU_BALL_BIN;

    const secret = "ball-update-secret";
    const srv = await createConsoleServer({
      vaultRoot,
      repoRoot: REPO_ROOT,
      ballEnv,
      ballServiceDir: svcDir,
      token: secret,
      port: 0,
      host: "127.0.0.1",
      watch: false,
    });

    try {
      // 1. GET /api/ball/release-manifest is open & caches for 60s
      const m1 = await fetch(`${srv.url}/api/ball/release-manifest`);
      assert.equal(m1.status, 200);
      assert.equal(m1.headers.get("x-moyu-cache"), "MISS");
      const m1Json = await m1.json();
      assert.equal(m1Json.commit, "abcdef0123456789");

      const m2 = await fetch(`${srv.url}/api/ball/release-manifest`);
      assert.equal(m2.status, 200);
      assert.equal(m2.headers.get("x-moyu-cache"), "HIT");
      assert.equal(manifestHits, 1);

      // 2. POST routes enforce Bearer token
      assert.equal(
        (await fetch(`${srv.url}/api/ball/auto-update`, { method: "POST", body: "{}" })).status,
        401
      );
      assert.equal(
        (await fetch(`${srv.url}/api/ball/update`, { method: "POST", body: "{}" })).status,
        401
      );

      const authHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`,
      };

      // 3. POST /api/ball/auto-update validates boolean and updates config
      assert.equal(
        (
          await fetch(`${srv.url}/api/ball/auto-update`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ enabled: "bad" }),
          })
        ).status,
        400
      );

      const auOff = await (
        await fetch(`${srv.url}/api/ball/auto-update`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ enabled: false }),
        })
      ).json();
      assert.equal(auOff.autoUpdate, false);

      // 4. POST /api/ball/update installs/updates cleanly into isolated MOYU_HOME
      const upd = await (
        await fetch(`${srv.url}/api/ball/update`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ installIfMissing: true, noRestart: true }),
        })
      ).json();
      assert.equal(upd.ok, true, JSON.stringify(upd));
      assert.equal(upd.installed, true);
      assert.equal(upd.buildCommit, "abcdef0123456789");
      assert.equal(upd.shortCommit, "abcdef0");
      assert.equal(upd.updateResult.status, "updated");
    } finally {
      await srv.close();
      await new Promise((resolve) => manifestServer.close(resolve));
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("persists /api/ui/preferences (default 14px fontSize, flowchartView, quickStage2Size) and stays open to UI routes under auth", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "moyu-ui-prefs-test-"));
    const vaultRoot = path.join(tmp, "vault");
    const moyuHome = path.join(tmp, ".moyu");
    const uiEnv = { ...process.env, MOYU_HOME: moyuHome };
    delete uiEnv.MOYU_CONFIG_FILE;

    await mkdir(vaultRoot, { recursive: true });
    await mkdir(moyuHome, { recursive: true });
    const cfgPath = path.join(moyuHome, "config.json");
    await writeFile(
      cfgPath,
      JSON.stringify(
        {
          remote: { url: "https://mac-mini.tail999.ts.net:3847" },
          ball: { shortcut: "Alt+P", autoStart: false },
        },
        null,
        2,
      ),
      "utf8",
    );

    const srv = await createConsoleServer({
      vaultRoot,
      repoRoot: REPO_ROOT,
      uiEnv,
      token: "tailnet-secret-ui-check",
      port: 0,
      host: "127.0.0.1",
      watch: false,
    });

    try {
      // Unauthenticated GET returns default 14px + readable view even with token enabled
      const get0 = await fetch(`${srv.url}/api/ui/preferences`);
      assert.equal(get0.status, 200);
      const j0 = await get0.json();
      assert.equal(j0.ok, true);
      assert.equal(j0.fontSize, 14);
      assert.equal(j0.flowchartView, "readable");
      assert.equal(j0.quickStage2Size, null);

      // OPTIONS preflight works cleanly
      const optRes = await fetch(`${srv.url}/api/ui/preferences`, { method: "OPTIONS" });
      assert.equal(optRes.status, 204);

      // POST updates preferences and preserves existing remote/ball config keys
      const post1 = await fetch(`${srv.url}/api/ui/preferences`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fontSize: 18,
          flowchartView: "fit",
          quickStage2Size: { width: 960, height: 620 },
        }),
      });
      assert.equal(post1.status, 200);
      const j1 = await post1.json();
      assert.equal(j1.fontSize, 18);
      assert.equal(j1.flowchartView, "fit");
      assert.deepEqual(j1.quickStage2Size, { width: 960, height: 620 });

      const diskCfg = JSON.parse(await readFile(cfgPath, "utf8"));
      assert.equal(diskCfg.remote.url, "https://mac-mini.tail999.ts.net:3847");
      assert.equal(diskCfg.ball.shortcut, "Alt+P");
      assert.equal(diskCfg.ui.fontSize, 18);
      assert.equal(diskCfg.ui.flowchartView, "fit");
      assert.deepEqual(diskCfg.ui.quickStage2Size, { width: 960, height: 620 });

      // Invalid values return 400
      for (const badPayload of [
        { fontSize: 99 },
        { fontSize: 13.5 },
        { flowchartView: "zoom" },
        { quickStage2Size: { width: 200, height: 200 } },
        {},
      ]) {
        const badRes = await fetch(`${srv.url}/api/ui/preferences`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(badPayload),
        });
        assert.equal(badRes.status, 400);
      }

      // Reset quickStage2Size cleanly without losing fontSize
      const postResetSize = await fetch(`${srv.url}/api/ui/preferences`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ quickStage2Size: null }),
      });
      assert.equal(postResetSize.status, 200);
      const j2 = await postResetSize.json();
      assert.equal(j2.fontSize, 18);
      assert.equal(j2.flowchartView, "fit");
      assert.equal(j2.quickStage2Size, null);
    } finally {
      await srv.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("serves no-cache headers, exposes /api/health & commit stamps, and persists /api/ball/display separately from config.json", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "moyu-health-display-test-"));
    const homeDir = path.join(tmp, "home");
    const vaultRoot = path.join(tmp, "vault");
    const moyuHome = path.join(homeDir, ".moyu");
    const uiEnv = { ...process.env, HOME: homeDir, MOYU_HOME: moyuHome };
    delete uiEnv.MOYU_CONFIG_FILE;

    await mkdir(vaultRoot, { recursive: true });
    await mkdir(moyuHome, { recursive: true });
    const cfgPath = path.join(moyuHome, "config.json");
    const initialConfig = JSON.stringify(
      {
        remote: { url: "https://mac-mini.tail999.ts.net:3847" },
        ball: { shortcut: "Alt+M", autoStart: false },
      },
      null,
      2,
    );
    await writeFile(cfgPath, initialConfig, "utf8");

    const headSha = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).stdout.trim();

    const secret = "tailnet-health-display-secret";
    const srv = await createConsoleServer({
      vaultRoot,
      repoRoot: REPO_ROOT,
      ballEnv: uiEnv,
      uiEnv,
      token: secret,
      port: 0,
      host: "127.0.0.1",
      watch: false,
    });

    try {
      // 1. No-cache headers on Console HTML/JS/CSS and Studio assets
      for (const route of ["/", "/app.js", "/styles.css"]) {
        const res = await fetch(`${srv.url}${route}`);
        assert.equal(res.status, 200, route);
        assert.equal(res.headers.get("cache-control"), "no-cache, must-revalidate", route);
      }
      for (const route of [
        "/studio/pstack/",
        "/studio/pstack/app.js",
        "/studio/pstack/styles.css",
        "/studio/pstack/preload.js",
      ]) {
        const res = await fetch(`${srv.url}${route}`);
        assert.equal(res.status, 200, route);
        const cc = res.headers.get("cache-control") || "";
        assert.match(cc, /no-cache/, route);
        assert.match(cc, /must-revalidate/, route);
      }

      // 2. /api/health stays open without auth and returns Hub git HEAD commit
      const healthRes = await fetch(`${srv.url}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.service, "moyu-console");
      assert.equal(health.commit, headSha);
      assert.equal(health.shortCommit, headSha.slice(0, 7));

      // 3. /api/ball/status includes commit/shortCommit/hubCommit/hubShortCommit and display
      const statusRes = await fetch(`${srv.url}/api/ball/status`);
      assert.equal(statusRes.status, 200);
      const ballStatus = await statusRes.json();
      assert.equal(ballStatus.commit, headSha);
      assert.equal(ballStatus.hubCommit, headSha);
      assert.equal(ballStatus.hubShortCommit, headSha.slice(0, 7));
      assert.equal(ballStatus.shortCommit, headSha.slice(0, 7));
      assert.equal(ballStatus.display.effectiveScale, 1);
      assert.equal(ballStatus.display.isAuto, true);

      // 4. GET /api/ball/display works open; POST enforces Bearer auth when token is enabled
      const unauthPost = await fetch(`${srv.url}/api/ball/display`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uiScale: 1.25 }),
      });
      assert.equal(unauthPost.status, 401);

      const authHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`,
      };
      const disp0 = await (await fetch(`${srv.url}/api/ball/display`)).json();
      assert.equal(disp0.ok, true);
      assert.equal(disp0.uiScale, null);
      assert.equal(disp0.effectiveScale, 1);

      // Valid preset updates desktop-display.json without touching config.json
      const dispPost1 = await fetch(`${srv.url}/api/ball/display`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ uiScale: 1.25 }),
      });
      assert.equal(dispPost1.status, 200);
      const d1 = await dispPost1.json();
      assert.equal(d1.uiScale, 1.25);
      assert.equal(d1.effectiveScale, 1.25);
      assert.equal(d1.isAuto, false);

      const displayFile = JSON.parse(
        await readFile(path.join(moyuHome, "desktop-display.json"), "utf8"),
      );
      assert.deepEqual(displayFile, { uiScale: 1.25, autoDetectedScale: 1 });
      assert.equal(await readFile(cfgPath, "utf8"), initialConfig);

      // Reset via "auto" and null
      const dispPostAuto = await fetch(`${srv.url}/api/ball/display`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ uiScale: "auto" }),
      });
      assert.equal(dispPostAuto.status, 200);
      const dAuto = await dispPostAuto.json();
      assert.equal(dAuto.uiScale, null);
      assert.equal(dAuto.isAuto, true);

      // Invalid values reject with 400
      for (const badBody of [{}, { uiScale: 3.0 }, { uiScale: 0.2 }, { uiScale: "huge" }]) {
        const badRes = await fetch(`${srv.url}/api/ball/display`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify(badBody),
        });
        assert.equal(badRes.status, 400);
      }
    } finally {
      await srv.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("discovers unified node reports (reports > nodes > views), serves /api/corpus, RPC corpus/recompile, and keeps strictly 3 MCP tools", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "moyu-four-layer-console-"));
    const vRoot = path.join(tmp, "vault");
    const cRoot = path.join(tmp, "corpus");
    const vPath = path.join(vRoot, "four-layer-demo");
    await mkdir(path.join(vPath, "reports"), { recursive: true });
    await mkdir(path.join(vPath, "nodes"), { recursive: true });
    await mkdir(path.join(vPath, "views"), { recursive: true });
    await mkdir(path.join(cRoot, "items"), { recursive: true });
    await mkdir(path.join(cRoot, "fulltext"), { recursive: true });

    await writeFile(
      path.join(vPath, "graph.mmd"),
      'flowchart TD\n  Q1["前置假设检验？"] --> Q0(("四层架构是否收敛？"))\n',
      "utf8",
    );
    await writeFile(
      path.join(vPath, "nodes.jsonl"),
      `${JSON.stringify({ id: "Q1", question: "前置假设检验？", role: "up", status: "verified", answer_gist: "统一 reports 路径避免分裂", evidence_ids: ["E01"], source_refs: ["arxiv:2606.26479"], report_ref: "reports/Q1.md" })}\n`,
      "utf8",
    );
    await writeFile(
      path.join(vPath, "evidence.jsonl"),
      `${JSON.stringify({ evidence_id: "E01", canon_id: "arxiv:2606.26479", canonical_url: "https://arxiv.org/abs/2606.26479", url: "https://arxiv.org/abs/2606.26479", kind: "paper", title: "Four Layer Paper", question_ids: ["Q1"], raw_text: "Single source of truth cuts drift." })}\n`,
      "utf8",
    );

    // Priority test: Q1 exists in reports/, nodes/, and views/ -> reports/ wins; Q2 only in nodes/; Q3 only in views/
    await writeFile(
      path.join(vPath, "reports", "Q1.md"),
      "---\ncompile_meta:\n  node_id: Q1\n---\n# Q1 新版报告\n\n来自 reports 目录。\n",
      "utf8",
    );
    await writeFile(path.join(vPath, "nodes", "Q1.md"), "# Q1 旧 nodes\n", "utf8");
    await writeFile(path.join(vPath, "views", "Q1.md"), "# Q1 旧 views\n", "utf8");
    await writeFile(path.join(vPath, "nodes", "Q2.md"), "# Q2 Legacy Node\n", "utf8");
    await writeFile(path.join(vPath, "views", "Q3.md"), "# Q3 Legacy View\n", "utf8");

    // Seed global corpus item
    await writeFile(
      path.join(cRoot, "catalog.jsonl"),
      `${JSON.stringify({ canon_id: "arxiv:2606.26479", key: "arxiv:2606.26479", kind: "paper", title: "Four Layer Paper", url: "https://arxiv.org/abs/2606.26479", canonical_url: "https://arxiv.org/abs/2606.26479", preview: "Single source of truth cuts drift.", has_fulltext: true, updated_at: "2026-12-24T00:00:00Z", vault_refs: ["four-layer-demo#Q1"] })}\n`,
      "utf8",
    );
    await writeFile(
      path.join(cRoot, "items", "arxiv__2606.26479.json"),
      JSON.stringify({ canon_id: "arxiv:2606.26479", kind: "paper", title: "Four Layer Paper", url: "https://arxiv.org/abs/2606.26479", has_fulltext: true, vault_refs: ["four-layer-demo#Q1"], raw_text: "Single source of truth cuts drift." }),
      "utf8",
    );
    await writeFile(path.join(cRoot, "fulltext", "arxiv__2606.26479.md"), "# Full Text\nDetails here.\n", "utf8");

    const srv = await createConsoleServer({
      repoRoot: REPO_ROOT,
      vaultRoot: vRoot,
      corpusRoot: cRoot,
      port: 0,
      watch: false,
    });
    try {
      // 1. listViewFiles priority: reports > nodes > views, pivotCount only counts views/ dir entries
      const detail = await (await fetch(`${srv.url}/api/vaults/four-layer-demo`)).json();
      const byNode = new Map(detail.views.map((v) => [v.nodeId, v]));
      assert.equal(byNode.get("Q1").sourceDir, "reports");
      assert.equal(byNode.get("Q1").title, "Q1 新版报告");
      assert.match(byNode.get("Q1").content, /来自 reports 目录/);
      assert.equal(byNode.get("Q2").sourceDir, "nodes");
      assert.equal(byNode.get("Q3").sourceDir, "views");
      // views/ contains Q1.md (overridden by reports/Q1.md) and Q3.md -> only Q3 has sourceDir="views"
      assert.equal(detail.pivotCount, 1);
      assert.equal(detail.views.length, 3);

      // 2. Read-only GET /api/corpus & GET /api/corpus/:id (URL-encoded canon_id)
      const listRes = await fetch(`${srv.url}/api/corpus?kind=paper&limit=10`);
      assert.equal(listRes.status, 200);
      const listJson = await listRes.json();
      assert.equal(listJson.ok, true);
      assert.equal(listJson.total, 1);
      assert.equal(listJson.items[0].canon_id, "arxiv:2606.26479");

      const searchRes = await fetch(`${srv.url}/api/corpus?q=${encodeURIComponent("Four Layer")}`);
      assert.equal(searchRes.status, 200);
      const searchJson = await searchRes.json();
      assert.equal(searchJson.hits.length, 1);

      const showRes = await fetch(`${srv.url}/api/corpus/${encodeURIComponent("arxiv:2606.26479")}`);
      assert.equal(showRes.status, 200);
      const showJson = await showRes.json();
      assert.equal(showJson.ok, true);
      assert.equal(showJson.has_fulltext, true);
      assert.equal(showJson.backlinks.length, 1);
      assert.equal(showJson.backlinks[0].vault_ref, "four-layer-demo#Q1");
      assert.equal(showJson.backlinks[0].report_ref, "reports/Q1.md");

      const missRes = await fetch(`${srv.url}/api/corpus/${encodeURIComponent("arxiv:9999.99999")}`);
      assert.equal(missRes.status, 404);

      // 3. POST /api/rpc/corpus
      const rpcCorpusRes = await fetch(`${srv.url}/api/rpc/corpus`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subcommand: "backlinks", canonId: "arxiv:2606.26479" }),
      });
      assert.equal(rpcCorpusRes.status, 200);
      const rpcCorpus = await rpcCorpusRes.json();
      assert.equal(rpcCorpus.ok, true);
      assert.equal(rpcCorpus.total, 1);

      // 4. POST /api/rpc/qgraph recompile (zero-network)
      const rcRes = await fetch(`${srv.url}/api/rpc/qgraph`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subcommand: "recompile", slug: "four-layer-demo", node: "Q1", mode: "rediscover" }),
      });
      assert.equal(rcRes.status, 200);
      const rcJson = await rcRes.json();
      assert.equal(rcJson.ok, true);
      assert.equal(rcJson.zero_network, true);
      assert.match(rcJson.prompt, /严禁/);

      // 5. MCP tools/list strictly 3 tools & moyu_qgraph supports action="recompile"
      const toolsJson = await (await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }),
      })).json();
      assert.deepEqual(toolsJson.result.tools.map((t) => t.name), ["moyu_recall", "moyu_search", "moyu_qgraph"]);

      const mcpRc = await (await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "moyu_qgraph", arguments: { action: "recompile", slug: "four-layer-demo", node: "Q1", mode: "fast" } },
        }),
      })).json();
      const mcpRcParsed = JSON.parse(mcpRc.result.content[0].text);
      assert.equal(mcpRcParsed.ok, true);
      assert.equal(mcpRcParsed.zero_network, true);
    } finally {
      await srv.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("supports ?lite=1 lazy loading, on-demand /report /reports/:nodeId /evidence/:evidenceId, br/gzip compression, and weak ETag 304", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "moyu-lazy-compress-test-"));
    const vRoot = path.join(tmp, "vault");
    const vPath = path.join(vRoot, "lazy-demo");
    await mkdir(path.join(vPath, "reports"), { recursive: true });
    await mkdir(path.join(vPath, "views"), { recursive: true });

    const longRaw = `Long primary source abstract: ${"PagedAttention reduces KV cache fragmentation across dynamic batch sizes. ".repeat(16)}`;
    const readmeText = `# Repo README\n${"Usage details and benchmark scripts. ".repeat(20)}`;
    const reportText = `# Lazy Demo Full Report\n\n${"Detailed synthesis paragraph. ".repeat(60)}`;
    const q1ReportText = `# Q1 Node Report\n\n${"Node Q1 analysis from reports dir. ".repeat(40)}`;
    const q2ViewText = `# Q2 Legacy View\n\nFrom views dir.`;

    await writeFile(
      path.join(vPath, "graph.mmd"),
      'flowchart TD\n  Q0(("Lazy Root"))\n  Q1["First Question"] --> Q0\n  Q2["Second Question"] --> Q0\n',
      "utf8",
    );
    await writeFile(
      path.join(vPath, "nodes.jsonl"),
      [
        { id: "Q0", question: "Lazy Root", role: "center", status: "verified", answer_gist: "Root gist", evidence_ids: ["E01", "E02", "E03", "E04"] },
        { id: "Q1", question: "First Question", role: "up", status: "verified", answer_gist: "Q1 gist", evidence_ids: ["E01"] },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );
    await writeFile(
      path.join(vPath, "evidence.jsonl"),
      [
        // E01: long raw_text and NO snippet (matches real vault shape)
        { evidence_id: "E01", title: "Long Paper", url: "https://example.com/e01", sources: ["parallel", "exa"], question_ids: ["Q0", "Q1"], raw_text: longRaw, objectives: ["very verbose objective ".repeat(20)] },
        // E02: readme only
        { evidence_id: "E02", title: "Repo With Readme", url: "https://github.com/org/repo", sources: ["github"], question_ids: ["Q0"], readme: readmeText },
        // E03: short raw_text
        { evidence_id: "E03", title: "Short Note", url: "https://example.com/e03", sources: ["web"], question_ids: ["Q0"], raw_text: "Brief note." },
        // E04: no raw_text or readme
        { evidence_id: "E04", title: "Bare Link", url: "https://example.com/e04", sources: ["hn"], question_ids: ["Q0"], snippet: "Bare snippet only." },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );
    await writeFile(path.join(vPath, "report.md"), reportText, "utf8");
    await writeFile(path.join(vPath, "reports", "Q1.md"), `---\nnode: Q1\n---\n${q1ReportText}`, "utf8");
    await writeFile(path.join(vPath, "views", "Q1.md"), "# Q1 Stale View\n", "utf8");
    await writeFile(path.join(vPath, "views", "Q2.md"), q2ViewText, "utf8");

    const rawHttpGet = (urlPath, port, headers = {}) =>
      new Promise((resolve, reject) => {
        const req = http.get(
          { hostname: "127.0.0.1", port, path: urlPath, headers },
          (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks),
              }),
            );
          },
        );
        req.on("error", reject);
      });

    const srv = await createConsoleServer({
      repoRoot: REPO_ROOT,
      vaultRoot: vRoot,
      port: 0,
      host: "127.0.0.1",
      watch: false,
    });

    try {
      // 1. ?lite=1 strips heavy fields and populates snippet fallback <= 360 chars
      const liteRes = await rawHttpGet("/api/vaults/lazy-demo?lite=1", srv.port, {
        "Accept-Encoding": "identity",
      });
      assert.equal(liteRes.status, 200);
      assert.equal(liteRes.headers["cache-control"], "no-cache");
      assert.match(String(liteRes.headers.etag || ""), /^W\/"/);
      assert.match(String(liteRes.headers.vary || ""), /accept-encoding/i);
      const lite = JSON.parse(liteRes.body.toString("utf8"));
      assert.equal(lite.lite, true);
      assert.equal(lite.reportMd, undefined);
      assert.equal(lite.hasReport, true);
      assert.equal(lite.reportBytes, Buffer.byteLength(reportText, "utf8"));
      assert.equal(lite.views.length, 2);
      for (const v of lite.views) {
        assert.equal(v.content, undefined);
        assert.ok(v.nodeId && v.name && v.title && v.relPath && v.source && v.bytes > 0);
      }
      const evMap = new Map(lite.evidence.map((e) => [e.evidence_id, e]));
      assert.equal(evMap.get("E01").raw_text, undefined);
      assert.equal(evMap.get("E01").readme, undefined);
      assert.equal(evMap.get("E01").objectives, undefined);
      assert.equal(evMap.get("E01").has_raw_text, true);
      assert.equal(evMap.get("E01").has_longer_raw, true);
      assert.ok(evMap.get("E01").snippet.length <= 360 && evMap.get("E01").snippet.endsWith("…"));
      assert.equal(evMap.get("E02").readme, undefined);
      assert.equal(evMap.get("E02").has_raw_text, true);
      assert.equal(evMap.get("E02").has_longer_raw, true);
      assert.equal(evMap.get("E03").has_raw_text, true);
      assert.equal(evMap.get("E03").has_longer_raw, false);
      assert.equal(evMap.get("E04").has_raw_text, false);
      assert.equal(evMap.get("E04").has_longer_raw, false);

      // 2. Default and ?full=1 stay backwards-compatible with full payload
      for (const fullUrl of ["/api/vaults/lazy-demo", "/api/vaults/lazy-demo?full=1", "/api/vaults/lazy-demo?lite=1&full=1"]) {
        const res = await fetch(`${srv.url}${fullUrl}`);
        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data.reportMd, reportText);
        assert.equal(data.evidence.find((e) => e.evidence_id === "E01").raw_text, longRaw);
        assert.ok(data.views.find((v) => v.nodeId === "Q1").content.includes("Node Q1 analysis"));
      }

      // 3. Lazy on-demand endpoints: /report, /reports/:nodeId, /views/:nodeId, /evidence/:evidenceId
      const repRes = await fetch(`${srv.url}/api/vaults/lazy-demo/report`);
      assert.equal(repRes.status, 200);
      const rep = await repRes.json();
      assert.equal(rep.ok, true);
      assert.equal(rep.slug, "lazy-demo");
      assert.equal(rep.reportMd, reportText);
      assert.equal(rep.hasReport, true);

      const q1Res = await fetch(`${srv.url}/api/vaults/lazy-demo/reports/Q1`);
      assert.equal(q1Res.status, 200);
      const q1 = await q1Res.json();
      assert.equal(q1.ok, true);
      assert.equal(q1.nodeId, "Q1");
      assert.equal(q1.sourceDir, "reports");
      assert.equal(q1.relPath, "reports/Q1.md");
      assert.match(q1.content, /Node Q1 analysis/);

      const q1AliasRes = await fetch(`${srv.url}/api/vaults/lazy-demo/views/Q1.md`);
      assert.equal(q1AliasRes.status, 200);
      const q1Alias = await q1AliasRes.json();
      assert.equal(q1Alias.sourceDir, "reports");
      assert.equal(q1Alias.content, q1.content);

      const q2Res = await fetch(`${srv.url}/api/vaults/lazy-demo/views/Q2`);
      assert.equal(q2Res.status, 200);
      assert.equal((await q2Res.json()).sourceDir, "views");

      assert.equal((await fetch(`${srv.url}/api/vaults/lazy-demo/reports/..%2fsecret`)).status, 400);
      assert.equal((await fetch(`${srv.url}/api/vaults/lazy-demo/reports/Q1..Q2`)).status, 400);
      assert.equal((await fetch(`${srv.url}/api/vaults/lazy-demo/reports/Q999`)).status, 404);
      assert.equal((await fetch(`${srv.url}/api/vaults/missing-vault/report`)).status, 404);

      const evRes = await fetch(`${srv.url}/api/vaults/lazy-demo/evidence/e01`);
      assert.equal(evRes.status, 200);
      const evData = await evRes.json();
      assert.equal(evData.ok, true);
      assert.equal(evData.evidence_id, "E01");
      assert.equal(evData.raw_text, longRaw);

      const ev2Res = await fetch(`${srv.url}/api/vaults/lazy-demo/evidence/E02`);
      assert.equal(ev2Res.status, 200);
      assert.equal((await ev2Res.json()).readme, readmeText);

      assert.equal((await fetch(`${srv.url}/api/vaults/lazy-demo/evidence/NOPE`)).status, 404);

      // 4. HTTP gzip & brotli compression verified on raw wire bytes
      const gzVault = await rawHttpGet("/api/vaults/lazy-demo", srv.port, {
        "Accept-Encoding": "gzip",
      });
      assert.equal(gzVault.status, 200);
      assert.equal(gzVault.headers["content-encoding"], "gzip");
      assert.match(String(gzVault.headers.vary || ""), /accept-encoding/i);
      const gzRaw = gunzipSync(gzVault.body);
      assert.ok(gzVault.body.length < gzRaw.length, "gzip wire bytes must be smaller than raw");
      assert.equal(JSON.parse(gzRaw.toString("utf8")).slug, "lazy-demo");

      const brVault = await rawHttpGet("/api/vaults/lazy-demo?lite=1", srv.port, {
        "Accept-Encoding": "br, gzip",
      });
      assert.equal(brVault.status, 200);
      assert.equal(brVault.headers["content-encoding"], "br");
      const brRaw = brotliDecompressSync(brVault.body);
      assert.ok(brVault.body.length < brRaw.length, "br wire bytes must be smaller than raw");
      assert.equal(JSON.parse(brRaw.toString("utf8")).lite, true);
      assert.ok(brVault.body.length < gzVault.body.length, "lite+br must be dramatically smaller than full+gzip");

      for (const staticPath of ["/app.js", "/styles.css"]) {
        const sGz = await rawHttpGet(staticPath, srv.port, { "Accept-Encoding": "gzip" });
        assert.equal(sGz.status, 200, staticPath);
        assert.equal(sGz.headers["content-encoding"], "gzip", staticPath);
        assert.equal(sGz.headers["cache-control"], "no-cache, must-revalidate", staticPath);
        assert.match(String(sGz.headers.etag || ""), /^W\/"/, staticPath);
        const sPlain = gunzipSync(sGz.body);
        assert.ok(sGz.body.length < sPlain.length, staticPath);

        const s304 = await rawHttpGet(staticPath, srv.port, {
          "Accept-Encoding": "gzip",
          "If-None-Match": sGz.headers.etag,
        });
        assert.equal(s304.status, 304, staticPath);
        assert.equal(s304.body.length, 0, staticPath);
      }

      // Small JSON and binary PNG stay uncompressed
      const smallRes = await rawHttpGet("/api/health", srv.port, { "Accept-Encoding": "br, gzip" });
      assert.equal(smallRes.status, 200);
      assert.equal(smallRes.headers["content-encoding"], undefined);

      const pngRes = await rawHttpGet("/icon-192.png", srv.port, { "Accept-Encoding": "br, gzip" });
      assert.equal(pngRes.status, 200);
      assert.equal(pngRes.headers["content-encoding"], undefined);

      // 5. Weak ETag -> 304 Not Modified and invalidation after mutation
      const etag1 = liteRes.headers.etag;
      const notMod = await rawHttpGet("/api/vaults/lazy-demo?lite=1", srv.port, {
        "Accept-Encoding": "br, gzip",
        "If-None-Match": etag1,
      });
      assert.equal(notMod.status, 304);
      assert.equal(notMod.body.length, 0);
      assert.equal(notMod.headers.etag, etag1);

      const mutRes = await fetch(`${srv.url}/api/vaults/lazy-demo/mutate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "update", nodeId: "Q1", label: "First Question Updated", lite: true }),
      });
      assert.equal(mutRes.status, 200);
      const mutData = await mutRes.json();
      assert.equal(mutData.lite, true);

      const afterMut = await rawHttpGet("/api/vaults/lazy-demo?lite=1", srv.port, {
        "Accept-Encoding": "gzip",
        "If-None-Match": etag1,
      });
      assert.equal(afterMut.status, 200);
      assert.notEqual(afterMut.headers.etag, etag1);

      // 6. Frontend app.js wires lite=1, lazy endpoints, and AbortController
      const appJsText = await (await fetch(`${srv.url}/app.js`)).text();
      assert.match(appJsText, /params\.set\("lite",\s*"1"\)/);
      assert.match(appJsText, /\/report`/);
      assert.match(appJsText, /\/reports\//);
      assert.match(appJsText, /\/evidence\//);
      assert.match(appJsText, /new AbortController\(\)/);
    } finally {
      await srv.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
