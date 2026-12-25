import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const skillDir = path.resolve(__dirname, '..');
const scriptsDir = path.join(skillDir, 'scripts');
const opsDir = path.join(scriptsDir, 'ops');
const pstackDir = path.resolve(skillDir, '..', '..');
const repoRoot = path.resolve(pstackDir, '..', '..');
const peleDir = path.join(repoRoot, 'plugins', 'pele');

function runPy(scriptPath, args = [], envExtra = {}) {
  const res = spawnSync('python3', [scriptPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...envExtra },
  });
  return res;
}

test('all topic-research Python scripts and top-level-await workflows compile cleanly', () => {
  const cliFiles = [
    path.join(opsDir, '_core.py'),
    path.join(opsDir, 'web.py'),
    path.join(opsDir, 'eng.py'),
    path.join(opsDir, 'alphaxiv.py'),
    path.join(opsDir, 'doctor.py'),
    path.join(opsDir, 'quick.py'),
    path.join(opsDir, 'qgraph.py'),
    path.join(scriptsDir, 'report.py'),
  ];
  execFileSync('python3', ['-m', 'py_compile', ...cliFiles], { stdio: 'pipe' });

  const workflowFiles = [
    path.join(scriptsDir, 'explore_plan_workflow.py'),
    path.join(scriptsDir, 'gather_evidence_workflow.py'),
    path.join(scriptsDir, 'synthesize_verify_workflow.py'),
    path.join(scriptsDir, 'qgraph_rediscover_workflow.py'),
  ];
  execFileSync(
    'python3',
    [
      '-c',
      'import ast, pathlib, sys\nfor p in sys.argv[1:]:\n    compile(pathlib.Path(p).read_text(encoding="utf-8"), p, "exec", flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)\n',
      ...workflowFiles,
    ],
    { stdio: 'pipe' }
  );
});

test('ops/doctor.py prereqs detects missing vs ready scientific-literature plugin', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'tr-ops-prereqs-'));
  try {
    const missingRes = runPy(path.join(opsDir, 'doctor.py'), ['prereqs'], {
      AGY_PLUGINS_DIR: tmp,
      XDG_CACHE_HOME: path.join(tmp, 'cache'),
    });
    assert.equal(missingRes.status, 0, missingRes.stderr);
    const missingJson = JSON.parse(missingRes.stdout);
    assert.equal(missingJson.academic_cluster.status, 'missing');
    assert.equal(
      missingJson.academic_cluster.catalog_id,
      'antigravity-plugins-official/plugin/scientific-literature'
    );
    assert.match(missingJson.academic_cluster.cli_command, /agy plugin install scientific-literature/);
    assert.match(missingJson.academic_cluster.marketplace_card, /<plugin-card catalog-id=/);

    const sciDir = path.join(tmp, 'scientific-literature');
    mkdirSync(path.join(sciDir, 'skills', 'literature_search_arxiv'), { recursive: true });
    writeFileSync(path.join(sciDir, 'plugin.json'), JSON.stringify({ name: 'scientific-literature' }));
    writeFileSync(path.join(sciDir, 'skills', 'literature_search_arxiv', 'SKILL.md'), '# arxiv\n');

    const readyRes = runPy(path.join(opsDir, 'doctor.py'), ['prereqs'], {
      AGY_PLUGINS_DIR: tmp,
      XDG_CACHE_HOME: path.join(tmp, 'cache'),
    });
    assert.equal(readyRes.status, 0, readyRes.stderr);
    const readyJson = JSON.parse(readyRes.stdout);
    assert.equal(readyJson.academic_cluster.status, 'ready');
    assert.equal(readyJson.academic_cluster.skills_count, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('ops CLIs expose clean help and JSON error contract on bad args', () => {
  for (const name of ['web.py', 'eng.py', 'alphaxiv.py', 'doctor.py', 'quick.py', 'qgraph.py']) {
    const help = runPy(path.join(opsDir, name), ['--help']);
    assert.equal(help.status, 0, `${name} --help failed: ${help.stderr}`);

    const bad = runPy(path.join(opsDir, name), ['--not-a-real-flag']);
    assert.equal(bad.status, 2, `${name} should exit 2 on invalid args`);
    const parsed = JSON.parse(bad.stdout);
    assert.ok(parsed.error, `${name} error JSON missing error field`);
  }
});

test('ops/quick.py unit test suite passes (mocked fan-out, timeout breaker, RRF, snippet budget, evidence store & read)', () => {
  const res = runPy(path.join(__dirname, 'test_quick.py'), ['-v']);
  assert.equal(res.status, 0, `test_quick.py failed:\n${res.stdout}\n${res.stderr}`);
});

test('ops/qgraph.py unit test suite passes (sync, plan, record/discover, index, pivot, merge, check-report)', () => {
  const res = runPy(path.join(__dirname, 'test_qgraph.py'), ['-v']);
  assert.equal(res.status, 0, `test_qgraph.py failed:\n${res.stdout}\n${res.stderr}`);
});

test('ops/doctor.py check --offline and ledger run cleanly without network', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'tr-ops-doctor-'));
  try {
    const env = {
      AGY_PLUGINS_DIR: tmp,
      XDG_CACHE_HOME: path.join(tmp, 'cache'),
      XDG_CONFIG_HOME: path.join(tmp, 'config'),
    };
    const chk = runPy(path.join(opsDir, 'doctor.py'), ['check', '--offline'], env);
    assert.equal(chk.status, 0, chk.stderr);
    const chkJson = JSON.parse(chk.stdout);
    const providers = chkJson.checks.map((c) => c.provider);
    assert.deepEqual(providers, ['parallel', 'exa', 'deepseek', 'jina', 'github', 'grepapp', 'hn', 'alphaxiv', 'hf']);

    const led = runPy(path.join(opsDir, 'doctor.py'), ['ledger'], env);
    assert.equal(led.status, 0, led.stderr);
    const ledJson = JSON.parse(led.stdout);
    assert.equal(ledJson.calls, 0);
    assert.equal(ledJson.total_usd, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('report.py works end-to-end with ops/_core.py (init -> source -> evidence)', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'tr-report-e2e-'));
  try {
    const initRes = runPy(path.join(scriptsDir, 'report.py'), [
      'init',
      'Operator Architecture Smoke',
      '--base',
      tmp,
      '--tier',
      'quick',
    ]);
    assert.equal(initRes.status, 0, initRes.stderr);
    const initJson = JSON.parse(initRes.stdout);
    assert.match(initJson.spend, /ops\/doctor\.py ledger/);

    const srcRes = runPy(path.join(scriptsDir, 'report.py'), [
      'source',
      initJson.dir,
      '--url',
      'https://arxiv.org/abs/2401.12345v2',
      '--title',
      'Test Paper',
      '--kind',
      'paper',
      '--date',
      '2024-01-22',
    ]);
    assert.equal(srcRes.status, 0, srcRes.stderr);
    const srcJson = JSON.parse(srcRes.stdout);
    assert.equal(srcJson.id, 'S1');
    assert.equal(srcJson.key, 'arxiv:2401.12345');

    const evRes = runPy(path.join(scriptsDir, 'report.py'), [
      'evidence',
      initJson.dir,
      '--source',
      'S1',
      '--quote',
      'Accuracy improved by 12.4% on Benchmark X.',
      '--locator',
      'Table 1, p.4',
      '--question',
      'Q1',
    ]);
    assert.equal(evRes.status, 0, evRes.stderr);
    const evJson = JSON.parse(evRes.stdout);
    assert.equal(evJson.id, 'E1');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('report.py check flags rigid What/Why/How/Result tables and explicit bullet templates without false positives', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'tr-report-wwhr-'));
  try {
    const initRes = runPy(path.join(scriptsDir, 'report.py'), [
      'init',
      'WWHR Anti-Template Gate',
      '--base',
      tmp,
      '--tier',
      'quick',
    ]);
    assert.equal(initRes.status, 0, initRes.stderr);
    const runDir = JSON.parse(initRes.stdout).dir;

    writeFileSync(
      path.join(runDir, 'brief.md'),
      '# WWHR Anti-Template Gate\n\n- Tier: quick\n\n## Questions the report must answer\n- Q1: Which cache policy wins under 128K context?\n'
    );
    const srcRes = runPy(path.join(scriptsDir, 'report.py'), [
      'source',
      runDir,
      '--url',
      'https://arxiv.org/abs/2501.00001',
      '--title',
      'Cache Study',
      '--kind',
      'paper',
      '--date',
      '2025-01-10',
    ]);
    assert.equal(srcRes.status, 0, srcRes.stderr);
    const evRes = runPy(path.join(scriptsDir, 'report.py'), [
      'evidence',
      runDir,
      '--source',
      'S1',
      '--quote',
      'Method A cuts KV memory by 48% at 128K context on Llama-3-8B.',
      '--locator',
      'Table 2, p.6',
      '--question',
      'Q1',
    ]);
    assert.equal(evRes.status, 0, evRes.stderr);

    // 1. Rigid WWHR table header + explicit EN & ZH WWHR bullet checklists trigger warnings
    const rigidDraft = [
      '# WWHR Anti-Template Gate',
      '',
      '## Route A',
      '- **What**: KV eviction method [E1]',
      '- **Why**: HBM bandwidth saturates at 128K [E1]',
      '- **How**: Drops low-attention heads dynamically [E1]',
      '- **Result**: Cuts KV memory by 48% [E1]',
      '',
      '## 路线 B',
      '- **是什么**：稀疏注意缓存 [E1]',
      '- **为什么**：降低显存占用 [E1]',
      '- **怎么做**：按块淘汰冷 token [E1]',
      '- **结果**：显存下降 48% [E1]',
      '',
      '## Comparison',
      '| Route | What | Why | How | Result |',
      '|---|---|---|---|---|',
      '| A | Eviction [E1] | HBM [E1] | Score drop [E1] | -48% KV [E1] |',
      '',
      '| 方案 | 是什么 | 为什么 | 怎么做 | 效果 |',
      '|---|---|---|---|---|',
      '| B | 稀疏缓存 [E1] | 显存瓶颈 [E1] | 块淘汰 [E1] | -48% [E1] |',
      '',
    ].join('\n');
    writeFileSync(path.join(runDir, 'draft.md'), rigidDraft);
    const badChk = runPy(path.join(scriptsDir, 'report.py'), ['check', runDir]);
    assert.equal(badChk.status, 0, badChk.stderr);
    const badJson = JSON.parse(badChk.stdout);
    const tableWarns = badJson.warnings.filter((w) => w.includes('rigid What/Why/How/Result table header'));
    const bulletWarns = badJson.warnings.filter((w) => w.includes('explicit What/Why/How/Result bullet template'));
    assert.equal(tableWarns.length, 2, `Expected 2 table warnings, got: ${JSON.stringify(badJson.warnings)}`);
    assert.equal(bulletWarns.length, 2, `Expected 2 bullet warnings, got: ${JSON.stringify(badJson.warnings)}`);

    // 2. Cohesive prose (implicit WWHR flow) + dynamic differentiating comparison table passes with 0 warnings
    const cleanDraft = [
      '# WWHR Anti-Template Gate',
      '',
      '## Route A',
      'At 128K context, HBM bandwidth becomes the primary decoding bottleneck, so Route A evicts low-attention heads dynamically and cuts KV memory by 48% on Llama-3-8B [E1].',
      '',
      '## Comparison',
      '| Route | Memory Bottleneck Strategy | 128K KV Savings | Standout Edge | Failure Boundary |',
      '|---|---|---|---|---|',
      '| Route A | Dynamic head eviction [E1] | -48% on Llama-3-8B [E1] | Zero retraining [E1] | Needle recall drops on multi-hop [E1] |',
      '',
    ].join('\n');
    writeFileSync(path.join(runDir, 'draft.md'), cleanDraft);
    const goodChk = runPy(path.join(scriptsDir, 'report.py'), ['check', runDir]);
    assert.equal(goodChk.status, 0, goodChk.stderr);
    const goodJson = JSON.parse(goodChk.stdout);
    assert.deepEqual(goodJson.errors, []);
    assert.deepEqual(goodJson.warnings, []);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('research playbooks and skills enforce scientific-literature prerequisite and drop legacy research.py', () => {
  const docs = [
    path.join(pstackDir, 'skills', 'quick-research', 'SKILL.md'),
    path.join(pstackDir, 'skills', 'poteto-mode', 'playbooks', 'quick-research.md'),
    path.join(pstackDir, 'skills', 'poteto-mode', 'playbooks', 'topic-research.md'),
    path.join(pstackDir, 'skills', 'topic-research-plan', 'SKILL.md'),
    path.join(pstackDir, 'skills', 'topic-research', 'SKILL.md'),
  ];
  for (const file of docs) {
    const content = readFileSync(file, 'utf8');
    assert.match(content, /antigravity-plugins-official\/plugin\/scientific-literature/, `missing catalog-id in ${file}`);
    assert.match(content, /agy plugin install scientific-literature@antigravity-plugins-official/, `missing CLI install cmd in ${file}`);
    assert.doesNotMatch(content, /research\.py/, `stale research.py reference in ${file}`);
  }
});

test('quick-research top-level skill and thin playbook pointer maintain contract', () => {
  const skillMd = readFileSync(path.join(pstackDir, 'skills', 'quick-research', 'SKILL.md'), 'utf8');
  assert.match(skillMd, /^---\n[\s\S]*name:\s*quick-research[\s\S]*---/);
  assert.match(skillMd, /ops\/quick\.py/);
  assert.match(skillMd, /agy-moyu search/);
  assert.match(skillMd, /--objective/);
  assert.match(skillMd, /--queries/);
  assert.match(skillMd, /--entities/);
  assert.match(skillMd, /--save-store/);
  assert.match(skillMd, /subagent/i);

  const pbMd = readFileSync(path.join(pstackDir, 'skills', 'poteto-mode', 'playbooks', 'quick-research.md'), 'utf8');
  assert.match(pbMd, /\.\.\/\.\.\/quick-research\/SKILL\.md/);
  assert.match(pbMd, /\/quick-research/);
  assert.ok(pbMd.split('\n').length <= 16, 'playbooks/quick-research.md should stay a thin pointer');
});

test('research skills, playbooks, and unslop enforce implicit WWHR prose flow and dynamic comparison columns', () => {
  const checkedFiles = [
    path.join(skillDir, 'SKILL.md'),
    path.join(skillDir, 'references', 'writer.md'),
    path.join(skillDir, 'references', 'report-template.md'),
    path.join(skillDir, 'references', 'reviewer.md'),
    path.join(scriptsDir, 'synthesize_verify_workflow.py'),
    path.join(pstackDir, 'skills', 'unslop', 'SKILL.md'),
    path.join(pstackDir, 'skills', 'quick-research', 'SKILL.md'),
    path.join(pstackDir, 'skills', 'poteto-mode', 'playbooks', 'topic-research.md'),
    path.join(pstackDir, 'skills', 'poteto-mode', 'playbooks', 'quick-research.md'),
    path.join(pstackDir, 'skills', 'poteto-mode', 'playbooks', 'question-graph.md'),
    path.join(pstackDir, 'skills', 'poteto-mode', 'playbooks', 'html-brief.md'),
  ];
  for (const file of checkedFiles) {
    const content = readFileSync(file, 'utf8');
    assert.match(
      content,
      /What\s*\/\s*Why\s*\/\s*How\s*\/\s*Result|What\s*\|\s*Why\s*\|\s*How\s*\|\s*Result|What, Why, How, and Result/i,
      `missing WWHR relaxation guidance in ${file}`
    );
  }
});

test('cross-plugin integration: Pele flowchart-editor + obsidianmd/pele validation + qgraph.py + quick.py vault/pivot loop', async () => {
  const {
    addDownstreamNode,
    deleteNode,
    setPivotNode,
    updateNodeLabel,
  } = await import(path.join(peleDir, 'shared', 'flowchart-editor.mjs'));

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'qg-cross-plugin-'));
  const peleDataDir = path.join(tmp, 'pele-data');
  const vaultDir = path.join(tmp, 'vault');

  // Lightweight JSON-RPC stdio client against the bundled zero-dep Pele MCP server
  const proc = spawn(process.execPath, [path.join(peleDir, 'dist', 'server.mjs'), `--data-dir=${peleDataDir}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let nextId = 1;
  const pending = new Map();
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    }
  });
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    await rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'qg-integration-test', version: '1.0.0' },
    });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    // 1. Draft initial Chinese question graph (Q1/Q2 -> Q0 -> Q3/Q4/Q5)
    const initialGraph = [
      'flowchart TD',
      '  Q1["128K 长上下文显存瓶颈在哪？"] -->|"前置约束"| Q0(("高并发推理选 vLLM 还是 SGLang？"))',
      '  Q2["多轮对话系统提示复用率高吗？"] -->|"业务前提"| Q0',
      '  Q0 -->|"核心机制"| Q3["PagedAttention 与 RadixAttention 差异？"]',
      '  Q0 -->|"吞吐对比"| Q4["H100 实测吞吐差距多大？"]',
      '  Q0 -.->|"边缘风险"| Q5["分布式多机缓存一致性怎么保障？"]',
    ].join('\n');

    // 2. Mutate via REAL Pele flowchart-editor.mjs (edit label, add downstream, delete Q2, mark %% PIVOT: Q5)
    let edited = updateNodeLabel(initialGraph, 'Q3', 'RadixAttention 与 vLLM APC 命中率对比？');
    edited = addDownstreamNode(edited, 'Q4', '多 LoRA 并发下内存碎片表现如何？', '衍生排雷', false);
    edited = deleteNode(edited, 'Q2');
    edited = setPivotNode(edited, 'Q5');

    // Validate & persist mutated graph through REAL bundled obsidianmd/pele MCP server + agent get_diagram read-back
    const rendered = await rpc('tools/call', {
      name: 'render_mermaid',
      arguments: { title: '推理引擎问题图谱', mermaid: edited, preset: 'auto' },
    });
    assert.ok(!rendered.isError, `Pele render_mermaid failed: ${JSON.stringify(rendered)}`);
    const diagramId = rendered.structuredContent?.active?.id;
    assert.ok(diagramId);

    const readBack = await rpc('tools/call', {
      name: 'get_diagram',
      arguments: { id: diagramId },
    });
    assert.ok(!readBack.isError, `Pele get_diagram failed: ${JSON.stringify(readBack)}`);
    assert.equal(readBack.structuredContent?.pivot, 'Q5');
    const peleMermaid = readBack.structuredContent?.diagram?.mermaid;
    assert.ok(peleMermaid);

    // 3. Feed Pele read-back Mermaid into qgraph.py sync -> plan
    const mmdPath = path.join(tmp, 'from-pele.mmd');
    writeFileSync(mmdPath, peleMermaid, 'utf8');
    const syncRes = runPy(path.join(opsDir, 'qgraph.py'), ['sync', '--store', vaultDir, '--mermaid-file', mmdPath]);
    assert.equal(syncRes.status, 0, syncRes.stderr);
    const syncJson = JSON.parse(syncRes.stdout);
    assert.equal(syncJson.nodes_total, 6); // Q1, Q0, Q3, Q4, Q5, Q6 (Q2 deleted)
    assert.equal(syncJson.pivot_node, 'Q5');
    assert.ok(syncJson.unhydrated_ids.includes('Q6'));

    const planRes = runPy(path.join(opsDir, 'qgraph.py'), ['plan', '--store', vaultDir]);
    assert.equal(planRes.status, 0, planRes.stderr);
    const planJson = JSON.parse(planRes.stdout);
    const planIds = planJson.targets.map((t) => t.id);
    assert.ok(planIds.indexOf('Q1') < planIds.indexOf('Q0'));
    assert.ok(planIds.indexOf('Q0') < planIds.indexOf('Q4'));
    assert.ok(planIds.indexOf('Q4') < planIds.indexOf('Q6'));

    // 4. Hydrate evidence via quick.py save_evidence_store (mocked search payload) + qgraph.py record (--discover)
    const hydrateCode = [
      'import sys',
      `sys.path.insert(0, ${JSON.stringify(opsDir)})`,
      'import quick',
      'items = [{',
      '  "kind": "web",',
      '  "url": "https://bench.example.dev/h100-radix",',
      '  "canonical_url": "https://bench.example.dev/h100-radix",',
      '  "title": "H100 RadixAttention Study",',
      '  "sources": ["parallel", "exa"],',
      '  "_raw_text": "Warmup note. SGLang RadixAttention reaches 2.4x higher throughput on shared system prompts at 128K context on 8xH100. Closing note."',
      '}]',
      `quick.save_evidence_store(${JSON.stringify(vaultDir)}, items, objective="H100 实测吞吐差距多大？", question_id="Q4")`,
    ].join('\n');
    execFileSync('python3', ['-c', hydrateCode], { stdio: 'pipe' });

    const rec4 = runPy(path.join(opsDir, 'qgraph.py'), [
      'record', '--store', vaultDir, '--id', 'Q4',
      '--gist', '8xH100 共享系统提示词基准下，SGLang 吞吐达 vLLM 的 2.4 倍。',
      '--status', 'verified', '--evidence', 'E01',
      '--discover', '投机解码与前缀缓存能否同时开启？',
      '--discover-edge', '检索新发现',
    ]);
    assert.equal(rec4.status, 0, rec4.stderr);
    const rec4Json = JSON.parse(rec4.stdout);
    assert.equal(rec4Json.discovered_nodes[0].id, 'Q7');

    // Verify graph.mmd after --discover STILL passes real obsidianmd/pele validation
    const graphAfterDiscover = readFileSync(path.join(vaultDir, 'graph.mmd'), 'utf8');
    const peleCheck1 = await rpc('tools/call', {
      name: 'render_mermaid',
      arguments: { id: diagramId, title: '推理引擎问题图谱 (含新发现)', mermaid: graphAfterDiscover },
    });
    assert.ok(!peleCheck1.isError, `graph.mmd after --discover failed Pele validation: ${JSON.stringify(peleCheck1)}`);

    // 5. Long-term Agent index + zero-network quick.py read
    const idxRes = runPy(path.join(opsDir, 'qgraph.py'), ['index', '--store', vaultDir, '--max-chars', '3000']);
    assert.equal(idxRes.status, 0, idxRes.stderr);
    const idxJson = JSON.parse(idxRes.stdout);
    assert.ok(idxJson.chars <= 3000);
    assert.match(idxJson.index_markdown, /Q4 -\.->\|"检索新发现"\| Q7/);
    assert.match(idxJson.index_markdown, /\[Q4 \| verified\].*\(evidence: E01\)/);

    const readRes = runPy(path.join(opsDir, 'quick.py'), [
      'read', '--store', vaultDir, '--question-id', 'Q4', '--goal', 'RadixAttention throughput 128K',
    ]);
    assert.equal(readRes.status, 0, readRes.stderr);
    const readJson = JSON.parse(readRes.stdout);
    assert.equal(readJson.matched, 1);
    assert.match(readJson.items[0].snippet, /2\.4x higher throughput/);

    // 6. Pivot auto-detects %% PIVOT: Q5 -> O(1) 1-hop seed -> sync --merge -> Pele validation
    const pivRes = runPy(path.join(opsDir, 'qgraph.py'), ['pivot', '--store', vaultDir]);
    assert.equal(pivRes.status, 0, pivRes.stderr);
    const pivJson = JSON.parse(pivRes.stdout);
    assert.equal(pivJson.focal_node.id, 'Q5');
    assert.equal(pivJson.view_path, path.join('views', 'Q5.md'));
    assert.equal(pivJson.bridge_edges.length, 1);
    assert.equal(pivJson.bridge_edges[0].from, 'Q0');

    const pivotSub = [
      'flowchart TD',
      '  Q5(("分布式多机缓存一致性怎么保障？"))',
      '  Q8["跨节点 KV 传输采用 RDMA 还是对象存储？"] -->|"传输前置"| Q5',
      '  Q5 -->|"故障降级"| Q9["前缀路由热点倾斜怎么处理？"]',
    ].join('\n');
    const mergeRes = runPy(path.join(opsDir, 'qgraph.py'), ['sync', '--store', vaultDir, '--mermaid', pivotSub, '--merge']);
    assert.equal(mergeRes.status, 0, mergeRes.stderr);
    const mergeJson = JSON.parse(mergeRes.stdout);
    assert.equal(mergeJson.cleared_pivot, 'Q5');
    assert.equal(mergeJson.pivot_node, null);
    assert.equal(mergeJson.nodes_total, 9);
    assert.ok(!mergeJson.unhydrated_ids.includes('Q4'));

    const mergedGraph = readFileSync(path.join(vaultDir, 'graph.mmd'), 'utf8');
    const peleCheck2 = await rpc('tools/call', {
      name: 'render_mermaid',
      arguments: { id: diagramId, title: '推理引擎问题图谱 (合并 Pivot)', mermaid: mergedGraph },
    });
    assert.ok(!peleCheck2.isError, `Merged master graph.mmd failed Pele validation: ${JSON.stringify(peleCheck2)}`);

    // 7. check-report catches leaked IDs & WWHR headers, passes clean human prose
    const badPath = path.join(vaultDir, 'bad.md');
    writeFileSync(badPath, '# Report\n\nQ4 结论见 E01。\n\n| 方案 | What | Why | How | Result |\n|---|---|---|---|---|\n| A | 1 | 2 | 3 | 4 |\n');
    const badChk = runPy(path.join(opsDir, 'qgraph.py'), ['check-report', '--store', vaultDir, '--report', badPath]);
    assert.equal(badChk.status, 1);
    assert.equal(JSON.parse(badChk.stdout).ok, false);

    const goodPath = path.join(vaultDir, 'report.md');
    writeFileSync(
      goodPath,
      [
        '# 高并发长上下文推理引擎选型',
        '',
        '```mermaid',
        mergedGraph.trim(),
        '```',
        '',
        '在 8xH100 共享系统提示词基准下，SGLang 吞吐达 vLLM 的 2.4 倍，详见 [延伸专题](views/Q5.md)。',
        '',
        '| 引擎 | 前缀复用机制 | 8xH100 共享吞吐 |',
        '|---|---|---|',
        '| SGLang | Radix Tree | vLLM 的 2.4 倍 |',
        '',
      ].join('\n')
    );
    const goodChk = runPy(path.join(opsDir, 'qgraph.py'), ['check-report', '--store', vaultDir, '--report', goodPath]);
    assert.equal(goodChk.status, 0, goodChk.stdout);
    assert.deepEqual(JSON.parse(goodChk.stdout).errors, []);
  } finally {
    proc.kill();
    rmSync(tmp, { recursive: true, force: true });
  }
});
