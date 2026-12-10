import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(__dirname, '..', 'agy-moyu.mjs');
const repoRoot = path.resolve(__dirname, '..', '..');

import {
  initKeysFile,
  inspectKeysStatus,
  maskSecret,
  parseEnvFile,
  upsertEnvContent,
} from '../setup-keys.mjs';

describe('agy-moyu setup-keys helper', () => {
  let tmpDir;
  let keysPath;

  before(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'agy-moyu-keys-test-'));
    keysPath = path.join(tmpDir, 'secrets', 'keys.env');
  });

  after(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it('initializes template with chmod 600 and never overwrites existing keys', () => {
    const first = initKeysFile(keysPath);
    assert.equal(first.created, true);

    const mode = statSync(keysPath).mode & 0o777;
    assert.equal(mode, 0o600);

    const second = initKeysFile(keysPath);
    assert.equal(second.created, false);
  });

  it('upserts keys cleanly while preserving comments and custom unrelated entries', () => {
    const initial = [
      '# My personal header',
      'CUSTOM_OTHER_KEY=keep-me',
      'EXA_API_KEY=',
      'PARALLEL_API_KEY=old-val',
      '',
    ].join('\n');

    const updated = upsertEnvContent(initial, {
      EXA_API_KEY: 'exa_1234567890',
      PARALLEL_API_KEY: 'par with spaces',
      ALPHAXIV_API_KEY: 'ax_abcdef99',
    });

    const parsed = parseEnvFile(updated);
    assert.equal(parsed.CUSTOM_OTHER_KEY, 'keep-me');
    assert.equal(parsed.EXA_API_KEY, 'exa_1234567890');
    assert.equal(parsed.PARALLEL_API_KEY, 'par with spaces');
    assert.equal(parsed.ALPHAXIV_API_KEY, 'ax_abcdef99');
    assert.match(updated, /# My personal header/);
  });

  it('masks secrets and reports status with env precedence over file', () => {
    assert.equal(maskSecret(''), '');
    assert.equal(maskSecret('short'), '***');
    assert.equal(maskSecret('sk-1234567890ab'), 'sk-1***ab');

    const status = inspectKeysStatus(keysPath, {
      EXA_API_KEY: 'exa-live-secret-99',
    });
    const exa = status.items.find((i) => i.name === 'EXA_API_KEY');
    assert.equal(exa.configured, true);
    assert.equal(exa.source, 'env');
    assert.equal(exa.masked, 'exa-***99');
    assert.ok(readFileSync(keysPath, 'utf8').includes('EXA_API_KEY='));
  });
});

describe('agy-moyu search CLI entrypoint', () => {
  it('advertises search in help and forwards args to ops/quick.py including zero-network read', () => {
    const help = spawnSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /\bsearch\b/);

    const searchHelp = spawnSync(process.execPath, [cliPath, 'search', '--help'], { encoding: 'utf8' });
    assert.equal(searchHelp.status, 0, searchHelp.stderr);
    assert.match(searchHelp.stdout, /ops\/quick\.py/);
    assert.match(searchHelp.stdout, /drill-down/);

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'agy-moyu-search-cli-'));
    try {
      const evPath = path.join(tmp, 'evidence.jsonl');
      writeFileSync(
        evPath,
        JSON.stringify({
          evidence_id: 'E01',
          key: 'url:https://example.dev/perf',
          canonical_url: 'https://example.dev/perf',
          url: 'https://example.dev/perf',
          kind: 'web',
          title: 'Perf Study',
          sources: ['parallel', 'exa'],
          multi_source_hits: 2,
          question_ids: ['Q2'],
          raw_text: 'Setup notes. Throughput rose by 2.8x with speculative decoding enabled. Summary line.',
        }) + '\n',
        'utf8'
      );

      const readRes = spawnSync(
        process.execPath,
        [cliPath, 'search', 'read', '--store', tmp, '--id', 'E01', '--goal', 'speculative decoding throughput'],
        { encoding: 'utf8' }
      );
      assert.equal(readRes.status, 0, readRes.stderr);
      const parsed = JSON.parse(readRes.stdout);
      assert.equal(parsed.command, 'read');
      assert.equal(parsed.matched, 1);
      assert.equal(parsed.items[0].evidence_id, 'E01');
      assert.match(parsed.items[0].snippet, /2\.8x with speculative decoding/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('agy-moyu qgraph CLI entrypoint', () => {
  it('advertises qgraph in help and runs sync -> index -> pivot cleanly via root CLI', () => {
    const help = spawnSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /\bqgraph\b/);

    const qgHelp = spawnSync(process.execPath, [cliPath, 'qgraph', '--help'], { encoding: 'utf8' });
    assert.equal(qgHelp.status, 0, qgHelp.stderr);
    assert.match(qgHelp.stdout, /ops\/qgraph\.py/);
    assert.match(qgHelp.stdout, /merge-pivot/);

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'agy-moyu-qgraph-cli-'));
    try {
      const mmd = 'flowchart TD\n  %% PIVOT: Q2\n  Q1["前提约束"] --> Q0(("中心原问"))\n  Q0 -.->|"延伸"| Q2["边缘问题"]\n';
      const syncRes = spawnSync(
        process.execPath,
        [cliPath, 'qgraph', 'sync', '--store', tmp, '--mermaid', mmd],
        { encoding: 'utf8' }
      );
      assert.equal(syncRes.status, 0, syncRes.stderr);
      const syncJson = JSON.parse(syncRes.stdout);
      assert.equal(syncJson.nodes_total, 3);
      assert.equal(syncJson.pivot_node, 'Q2');

      const pivRes = spawnSync(
        process.execPath,
        [cliPath, 'qgraph', 'pivot', '--store', tmp],
        { encoding: 'utf8' }
      );
      assert.equal(pivRes.status, 0, pivRes.stderr);
      const pivJson = JSON.parse(pivRes.stdout);
      assert.equal(pivJson.focal_node.id, 'Q2');
      assert.equal(pivJson.view_path, path.join('views', 'Q2.md'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('moyu bin alias & capabilities manifest', () => {
  it('exposes both moyu and agy-moyu bin aliases in package.json', () => {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    assert.equal(pkg.bin?.moyu, './scripts/agy-moyu.mjs');
    assert.equal(pkg.bin?.['agy-moyu'], './scripts/agy-moyu.mjs');
  });

  it('emits crisp capabilities --json with MOYU_VAULT_ROOT and readiness booleans without leaking secrets', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-cap-test-'));
    try {
      const secretSentinel = 'sk-super-secret-value-never-print-987654';
      const customVaultRoot = path.join(tmp, 'my-vaults');
      const res = spawnSync(process.execPath, [cliPath, 'capabilities', '--json'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          MOYU_VAULT_ROOT: customVaultRoot,
          XDG_CONFIG_HOME: path.join(tmp, 'xdg'),
          EXA_API_KEY: secretSentinel,
          DEEPSEEK_API_KEY: '',
        },
      });
      assert.equal(res.status, 0, res.stderr);
      assert.ok(!res.stdout.includes(secretSentinel), 'secret key value must never appear in capabilities output');

      const cap = JSON.parse(res.stdout);
      assert.equal(cap.name, 'moyu');
      assert.deepEqual(cap.aliases, ['moyu', 'agy-moyu']);
      assert.equal(cap.default_vault_root, customVaultRoot);
      assert.equal(cap.vault_root_source, 'env');
      for (const cmd of ['ui', 'search', 'qgraph', 'pele', 'brief', 'orca', 'capabilities', 'doctor', 'install']) {
        assert.ok(cap.commands[cmd], `capabilities.commands missing ${cmd}`);
      }
      assert.equal(cap.runtime.web_console, true);
      assert.equal(typeof cap.providers.exa.ready, 'boolean');
      assert.equal(cap.providers.exa.key_configured, true);
      assert.equal(cap.providers.exa.source, 'env');
      assert.equal(cap.runtime.pele_headless, true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('routes moyu ui --help cleanly to packages/moyu-console/server.mjs', () => {
    const res = spawnSync(process.execPath, [cliPath, 'ui', '--help'], {
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /--vault-root/);
    assert.match(res.stdout, /--open/);
  });
});

describe('moyu pele headless CLI (render, edit, get, list)', () => {
  it('renders svg and Orca-compliant orca-html, edits all 5 ops on file & store, and reads back via get/list', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-pele-cli-'));
    try {
      const dataDir = path.join(tmp, 'pele-data');
      const mmdFile = path.join(tmp, 'graph.mmd');
      const svgOut = path.join(tmp, 'out', 'graph.svg');
      const htmlOut = path.join(tmp, 'out', 'graph-orca.html');

      const initialMmd = [
        'flowchart TD',
        '  %% PIVOT: Q2',
        '  Q1["前提约束：显存带宽"] -->|"约束"| Q0(("核心原问：选 vLLM 还是 SGLang？"))',
        '  Q0 -.->|"边缘探索"| Q2["多机分布式缓存一致性"]',
      ].join('\n');
      writeFileSync(mmdFile, initialMmd, 'utf8');

      // 1. Render SVG directly via obsidianmd/pele (zero browser)
      const svgRes = spawnSync(
        process.execPath,
        [cliPath, 'pele', 'render', '--file', mmdFile, '--format', 'svg', '--theme', 'paper', '--out', svgOut],
        { encoding: 'utf8' }
      );
      assert.equal(svgRes.status, 0, svgRes.stderr || svgRes.stdout);
      const svgReceipt = JSON.parse(svgRes.stdout);
      assert.equal(svgReceipt.ok, true);
      assert.equal(svgReceipt.format, 'svg');
      assert.equal(svgReceipt.nodeCount, 3);
      assert.equal(svgReceipt.pivotNode, 'Q2');
      assert.ok(svgReceipt.bytes > 200);
      const svgText = readFileSync(svgOut, 'utf8');
      assert.match(svgText, /<svg\b[^>]*class="pele pele-flowchart"/);

      // 2. Render Orca-theme-compliant self-contained orca-html
      const htmlRes = spawnSync(
        process.execPath,
        [
          cliPath,
          'pele',
          'render',
          '--file',
          mmdFile,
          '--format',
          'orca-html',
          '--title',
          '推理引擎问题图谱',
          '--out',
          htmlOut,
        ],
        { encoding: 'utf8' }
      );
      assert.equal(htmlRes.status, 0, htmlRes.stderr || htmlRes.stdout);
      const htmlReceipt = JSON.parse(htmlRes.stdout);
      assert.equal(htmlReceipt.ok, true);
      assert.equal(htmlReceipt.format, 'orca-html');
      assert.ok(htmlReceipt.bytes < 512 * 1024, `orca-html must be < 512KB (got ${htmlReceipt.bytes})`);
      const htmlText = readFileSync(htmlOut, 'utf8');
      assert.match(htmlText, /<svg\b/);
      assert.doesNotMatch(htmlText, /<(?:script|link)[^>]+(?:src|href)\s*=\s*["']https?:/i);
      assert.doesNotMatch(htmlText, /100vh/i);
      assert.doesNotMatch(htmlText, /:root\s*\{[^}]*--(?:background|foreground|card|primary|border|muted|radius)\s*:/i);
      assert.match(htmlText, /var\(--background,\s*#/);
      assert.match(htmlText, /var\(--foreground,\s*#/);
      assert.match(htmlText, /复制修改指令/);
      assert.match(htmlText, /复制 Mermaid 源码/);

      // 3. Edit --file through all 5 ops (update, add-up, add-down, pivot, delete)
      const up1 = JSON.parse(
        spawnSync(
          process.execPath,
          [cliPath, 'pele', 'edit', '--file', mmdFile, '--op', 'update', '--node', 'Q1', '--label', '前提约束：HBM 带宽上限', '--json'],
          { encoding: 'utf8' }
        ).stdout
      );
      assert.equal(up1.ok, true);
      assert.match(up1.mermaid, /HBM 带宽上限/);

      const up2 = JSON.parse(
        spawnSync(
          process.execPath,
          [cliPath, 'pele', 'edit', '--file', mmdFile, '--op', 'add-up', '--node', 'Q0', '--label', '前置问题：多轮前缀共享率', '--edge-label', '业务前提', '--json'],
          { encoding: 'utf8' }
        ).stdout
      );
      assert.equal(up2.ok, true);
      assert.equal(up2.addedNodeId, 'Q3');
      assert.match(up2.mermaid, /Q3\["前置问题：多轮前缀共享率"\]/);

      const up3 = JSON.parse(
        spawnSync(
          process.execPath,
          [cliPath, 'pele', 'edit', '--file', mmdFile, '--op', 'add-down', '--node', 'Q0', '--label', '衍生问题：多 LoRA 稳定性', '--edge-label', '待验证', '--dashed', '--json'],
          { encoding: 'utf8' }
        ).stdout
      );
      assert.equal(up3.ok, true);
      assert.equal(up3.addedNodeId, 'Q4');
      assert.match(up3.mermaid, /Q0 -.->\|"待验证"\| Q4/);

      const up4 = JSON.parse(
        spawnSync(
          process.execPath,
          [cliPath, 'pele', 'edit', '--file', mmdFile, '--op', 'pivot', '--node', 'Q4', '--json'],
          { encoding: 'utf8' }
        ).stdout
      );
      assert.equal(up4.ok, true);
      assert.equal(up4.pivotNode, 'Q4');
      assert.match(up4.mermaid, /%% PIVOT: Q4/);

      const up5 = JSON.parse(
        spawnSync(
          process.execPath,
          [cliPath, 'pele', 'edit', '--file', mmdFile, '--op', 'delete', '--node', 'Q2', '--json'],
          { encoding: 'utf8' }
        ).stdout
      );
      assert.equal(up5.ok, true);
      assert.doesNotMatch(up5.mermaid, /\bQ2\b/);

      // 4. Test store-backed edit + get + list (parity with agy-pele MCP diagrams.json)
      mkdirSync(dataDir, { recursive: true });
      const seededId = 'd_seed_test_1';
      writeFileSync(
        path.join(dataDir, 'diagrams.json'),
        JSON.stringify(
          {
            version: 1,
            diagrams: [
              {
                id: seededId,
                title: 'Seeded Question Graph',
                mermaid: initialMmd,
                preset: 'obsidian',
                diagramType: 'flowchart',
                width: 300,
                height: 240,
                createdAt: '2026-12-10T07:00:00.000Z',
                updatedAt: '2026-12-10T07:00:00.000Z',
              },
            ],
          },
          null,
          2
        ),
        'utf8'
      );

      const editStoreRes = spawnSync(
        process.execPath,
        [
          cliPath,
          'pele',
          'edit',
          '--data-dir',
          dataDir,
          '--id',
          seededId,
          '--op',
          'add-down',
          '--node',
          'Q0',
          '--label',
          '衍生节点：量化精度损失',
          '--dashed',
          '--json',
        ],
        { encoding: 'utf8' }
      );
      assert.equal(editStoreRes.status, 0, editStoreRes.stderr || editStoreRes.stdout);
      const editStoreJson = JSON.parse(editStoreRes.stdout);
      assert.equal(editStoreJson.ok, true);
      assert.equal(editStoreJson.id, seededId);
      assert.equal(editStoreJson.addedNodeId, 'Q3');

      const getRes = spawnSync(
        process.execPath,
        [cliPath, 'pele', 'get', '--data-dir', dataDir, '--id', seededId, '--json'],
        { encoding: 'utf8' }
      );
      assert.equal(getRes.status, 0, getRes.stderr || getRes.stdout);
      const getJson = JSON.parse(getRes.stdout);
      assert.equal(getJson.ok, true);
      assert.equal(getJson.diagram.id, seededId);
      assert.equal(getJson.pivot, 'Q2');
      assert.match(getJson.diagram.mermaid, /量化精度损失/);

      const listRes = spawnSync(
        process.execPath,
        [cliPath, 'pele', 'list', '--data-dir', dataDir, '--limit', '10', '--json'],
        { encoding: 'utf8' }
      );
      assert.equal(listRes.status, 0, listRes.stderr || listRes.stdout);
      const listJson = JSON.parse(listRes.stdout);
      assert.equal(listJson.ok, true);
      assert.equal(listJson.totalCount, 1);
      assert.equal(listJson.diagrams[0].id, seededId);
      assert.equal(listJson.diagrams[0].pivot, 'Q2');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('moyu brief render (orca-visual & standalone)', () => {
  it('renders Markdown report + vault graph SVG + evidence drawer for both orca-visual and standalone targets', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-brief-cli-'));
    try {
      const vaultDir = path.join(tmp, 'vault');
      mkdirSync(vaultDir, { recursive: true });
      const reportPath = path.join(vaultDir, 'report.md');
      writeFileSync(
        reportPath,
        [
          '# 推理引擎选型简报',
          '',
          '多轮对话前缀复用场景下，RadixAttention 可将吞吐提升 2.4 倍。',
          '',
          '| 引擎 | 前缀复用机制 | H100 实测吞吐 |',
          '|---|---|---|',
          '| SGLang | Radix Tree 自动复用 | 2.4x 基准吞吐 |',
          '| vLLM | 块级 PagedAttention | 1.0x 基准吞吐 |',
          '',
        ].join('\n'),
        'utf8'
      );
      writeFileSync(
        path.join(vaultDir, 'graph.mmd'),
        'flowchart TD\n  Q1["显存带宽瓶颈"] --> Q0(("选 vLLM 还是 SGLang？"))\n',
        'utf8'
      );
      writeFileSync(
        path.join(vaultDir, 'nodes.jsonl'),
        [
          JSON.stringify({ id: 'Q1', question: '显存带宽瓶颈', role: 'up', status: 'verified', answer_gist: 'HBM 带宽受限' }),
          JSON.stringify({ id: 'Q0', question: '选 vLLM 还是 SGLang？', role: 'center', status: 'verified', answer_gist: '高复用选 SGLang' }),
        ].join('\n') + '\n',
        'utf8'
      );
      writeFileSync(
        path.join(vaultDir, 'evidence.jsonl'),
        JSON.stringify({
          evidence_id: 'E01',
          canonical_url: 'https://bench.example.dev/sglang-vllm',
          title: 'H100 Multi-Turn Prefix Benchmark',
          sources: ['parallel', 'exa'],
          reused_from_vault: 'prior-serving',
          raw_text: 'SGLang reaches 2.4x throughput under 128K multi-turn workloads.',
        }) + '\n',
        'utf8'
      );

      const orcaOut = path.join(tmp, 'brief-orca.html');
      const orcaRes = spawnSync(
        process.execPath,
        [cliPath, 'brief', 'render', '--input', reportPath, '--store', vaultDir, '--target', 'orca-visual', '--out', orcaOut],
        { encoding: 'utf8' }
      );
      assert.equal(orcaRes.status, 0, orcaRes.stderr || orcaRes.stdout);
      const orcaReceipt = JSON.parse(orcaRes.stdout);
      assert.equal(orcaReceipt.ok, true);
      assert.equal(orcaReceipt.target, 'orca-visual');
      assert.equal(orcaReceipt.hasGraphSvg, true);
      assert.equal(orcaReceipt.evidenceCount, 1);
      assert.ok(orcaReceipt.bytes < 512 * 1024);

      const orcaHtml = readFileSync(orcaOut, 'utf8');
      assert.match(orcaHtml, /<svg\b[^>]*class="pele pele-flowchart"/);
      assert.match(orcaHtml, /H100 Multi-Turn Prefix Benchmark/);
      assert.match(orcaHtml, /复用自 prior-serving/);
      assert.doesNotMatch(orcaHtml, /<(?:script|link)[^>]+(?:src|href)\s*=\s*["']https?:/i);
      assert.doesNotMatch(orcaHtml, /100vh/i);
      assert.doesNotMatch(orcaHtml, /:root\s*\{[^}]*--(?:background|foreground|card|primary|border|muted|radius)\s*:/i);

      const standaloneOut = path.join(tmp, 'brief-standalone.html');
      const standaloneRes = spawnSync(
        process.execPath,
        [cliPath, 'brief', 'render', '--input', reportPath, '--store', vaultDir, '--target', 'standalone', '--out', standaloneOut],
        { encoding: 'utf8' }
      );
      assert.equal(standaloneRes.status, 0, standaloneRes.stderr || standaloneRes.stdout);
      const standaloneReceipt = JSON.parse(standaloneRes.stdout);
      assert.equal(standaloneReceipt.ok, true);
      assert.equal(standaloneReceipt.target, 'standalone');
      const standaloneHtml = readFileSync(standaloneOut, 'utf8');
      assert.match(standaloneHtml, /btn-toggle-theme/);
      assert.match(standaloneHtml, /<svg\b[^>]*class="pele pele-flowchart"/);
      assert.doesNotMatch(standaloneHtml, /<(?:script|link)[^>]+(?:src|href)\s*=\s*["']https?:/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('moyu orca setup bridge', () => {
  it('supports --dry-run and idempotent skill symlink setup in a temp bots root', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-orca-cli-'));
    try {
      const botsRoot = path.join(tmp, 'orca-bots');

      // 1. Dry-run creates nothing on disk
      const dryRes = spawnSync(
        process.execPath,
        [cliPath, 'orca', 'setup', '--bot', 'research-bot', '--bots-root', botsRoot, '--dry-run', '--json'],
        { encoding: 'utf8' }
      );
      assert.equal(dryRes.status, 0, dryRes.stderr || dryRes.stdout);
      const dryJson = JSON.parse(dryRes.stdout);
      assert.equal(dryJson.ok, true);
      assert.equal(dryJson.dryRun, true);
      assert.equal(dryJson.linked.length, 4);
      assert.match(dryJson.mcpHint, /orca bot tools add --bot research-bot/);
      assert.equal(existsSync(path.join(botsRoot, 'research-bot', 'skills')), false);

      // 2. Real apply creates valid symlinks for all 4 default skills
      const applyRes = spawnSync(
        process.execPath,
        [cliPath, 'orca', 'setup', '--bot', 'research-bot', '--bots-root', botsRoot, '--json'],
        { encoding: 'utf8' }
      );
      assert.equal(applyRes.status, 0, applyRes.stderr || applyRes.stdout);
      const applyJson = JSON.parse(applyRes.stdout);
      assert.equal(applyJson.ok, true);
      assert.equal(applyJson.linked.length, 4);
      assert.equal(applyJson.alreadyLinked.length, 0);

      for (const skill of ['quick-research', 'question-graph', 'pele-diagram', 'html-brief']) {
        const linkPath = path.join(botsRoot, 'research-bot', 'skills', skill);
        assert.equal(lstatSync(linkPath).isSymbolicLink(), true, `${skill} should be a symlink`);
        const targetDir = readlinkSync(linkPath);
        assert.equal(existsSync(path.join(targetDir, 'SKILL.md')), true, `${skill} target must contain SKILL.md`);
      }

      // 3. Second apply is 100% idempotent
      const secondRes = spawnSync(
        process.execPath,
        [cliPath, 'orca', 'setup', '--bot', 'research-bot', '--bots-root', botsRoot, '--json'],
        { encoding: 'utf8' }
      );
      assert.equal(secondRes.status, 0, secondRes.stderr || secondRes.stdout);
      const secondJson = JSON.parse(secondRes.stdout);
      assert.equal(secondJson.ok, true);
      assert.equal(secondJson.linked.length, 0);
      assert.equal(secondJson.alreadyLinked.length, 4);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
