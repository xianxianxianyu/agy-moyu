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
  for (const name of ['web.py', 'eng.py', 'alphaxiv.py', 'doctor.py']) {
    const help = runPy(path.join(opsDir, name), ['--help']);
    assert.equal(help.status, 0, `${name} --help failed: ${help.stderr}`);

    const bad = runPy(path.join(opsDir, name), ['--not-a-real-flag']);
    assert.equal(bad.status, 2, `${name} should exit 2 on invalid args`);
    const parsed = JSON.parse(bad.stdout);
    assert.ok(parsed.error, `${name} error JSON missing error field`);
  }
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

test('research playbooks and skills enforce scientific-literature prerequisite and drop legacy research.py', () => {
  const docs = [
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
