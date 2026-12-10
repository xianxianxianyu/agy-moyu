import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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
    path.join(scriptsDir, 'report.py'),
  ];
  execFileSync('python3', ['-m', 'py_compile', ...cliFiles], { stdio: 'pipe' });

  const workflowFiles = [
    path.join(scriptsDir, 'explore_plan_workflow.py'),
    path.join(scriptsDir, 'gather_evidence_workflow.py'),
    path.join(scriptsDir, 'synthesize_verify_workflow.py'),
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
  for (const name of ['web.py', 'eng.py', 'alphaxiv.py', 'doctor.py', 'quick.py']) {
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
