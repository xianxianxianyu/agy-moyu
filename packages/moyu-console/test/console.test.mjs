import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createConsoleServer } from "../server.mjs";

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
  let instance;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "moyu-console-test-"));
    vaultRoot = path.join(tmpDir, "vault");
    extraRoot = path.join(tmpDir, "research");
    await mkdir(vaultRoot, { recursive: true });
    await mkdir(extraRoot, { recursive: true });
    await seedFixtureVaults(vaultRoot, extraRoot);

    instance = await createConsoleServer({
      vaultRoot,
      extraRoots: [extraRoot],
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
    assert.match(html, /只看相关分支/);
    assert.doesNotMatch(html, /1-hop 聚焦|2-hop 聚焦|vault-count-pill|graph-meta-chip|tab-evidence-count/);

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
});
