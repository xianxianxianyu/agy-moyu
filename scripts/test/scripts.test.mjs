import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(__dirname, '..', 'agy-moyu.mjs');
const repoRoot = path.resolve(__dirname, '..', '..');

import { createConsoleServer } from '../../packages/moyu-console/server.mjs';
import {
  BALL_LAUNCHD_LABEL,
  BALL_LINUX_DESKTOP_FILE,
  BALL_WINDOWS_STARTUP_FILE,
  buildBallLaunchAgentPlist,
  buildBallLinuxDesktopEntry,
  buildBallWindowsStartupScript,
  checkLinuxWebkitDependency,
  disableBallAutoStart,
  enableBallAutoStart,
  findBallBinary,
  getBallPlatformKey,
  getPlatformBinaryCandidates,
  installBall,
  LEGACY_BALL_LAUNCHD_LABEL,
  LEGACY_BALL_LINUX_DESKTOP_FILE,
  LEGACY_BALL_WINDOWS_STARTUP_FILE,
  parseDesktopProcessPids,
  parseDesktopScaleArg,
  parseLegacyBallProcessPids,
  readBallConfig,
  readDesktopDisplayConfig,
  readInstalledBuildMeta,
  resolveBallHubUrl,
  resolveDesktopDisplayPath,
  runBallCli,
  setBallAutoUpdate,
  startBall,
  stopBall,
  updateBall,
  updateDesktopDisplayConfig,
} from '../lib/ball-cli.mjs';
import {
  buildLaunchAgentPlist,
  buildSystemdUnit,
  DEFAULT_SERVICE_LABEL,
  isExternalVolumePath,
  parseLaunchctlPid,
  parseSystemctlShow,
  resolveRuntimeStaging,
  RUNTIME_META_FILE,
  stageRuntimeCopy,
  waitForHubHealth,
} from '../lib/service-cli.mjs';
import {
  findTailscaleBinary,
  MACOS_TAILSCALE_APP_BIN,
  parseTailscaleServeUrl,
} from '../lib/tailscale.mjs';
import {
  acquireUpdateLock,
  buildTccWarning,
  buildUpdaterLaunchAgentPlist,
  buildUpdaterSystemdService,
  buildUpdaterSystemdTimer,
  getUpdaterStatus,
  parseIntervalSeconds,
  readRuntimeMeta,
  runSafeUpdate,
  runUpdaterCli,
  setAutoUpdateConfig,
  shouldTriggerBackgroundUpdate,
  UPDATER_LAUNCHD_LABEL,
  UPDATER_SYSTEMD_SERVICE,
  UPDATER_SYSTEMD_TIMER,
} from '../lib/updater-cli.mjs';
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
      for (const cmd of ['recall', 'cache', 'ui', 'ball', 'search', 'qgraph', 'pele', 'brief', 'orca', 'capabilities', 'doctor', 'install']) {
        assert.ok(cap.commands[cmd], `capabilities.commands missing ${cmd}`);
      }
      assert.ok(cap.commands.qgraph.subcommands.includes('prompt'), 'capabilities.commands.qgraph.subcommands missing prompt');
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
        [cliPath, 'pele', 'render', '--data-dir', dataDir, '--file', mmdFile, '--format', 'svg', '--theme', 'paper', '--out', svgOut],
        { encoding: 'utf8' }
      );
      assert.equal(svgRes.status, 0, svgRes.stderr || svgRes.stdout);
      const svgReceipt = JSON.parse(svgRes.stdout);
      assert.equal(svgReceipt.ok, true);
      assert.equal(svgReceipt.format, 'svg');
      assert.equal(svgReceipt.nodeCount, 3);
      assert.equal(svgReceipt.pivotNode, 'Q2');
      assert.equal(svgReceipt.saved, true);
      assert.ok(svgReceipt.id);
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
          '--data-dir',
          dataDir,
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

  it('escapes SVG style quotes and renders pixel-verified non-black Retina PNGs for multi-line subgraphs and tall diagrams', () => {
    function decodePngStats(buf) {
      const magic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      assert.equal(buf.subarray(0, 8).equals(magic), true, 'output must start with PNG magic bytes');
      let offset = 8;
      let width = 0;
      let height = 0;
      let bitDepth = 0;
      let colorType = 0;
      const idats = [];
      while (offset < buf.length) {
        const len = buf.readUInt32BE(offset);
        const type = buf.toString('ascii', offset + 4, offset + 8);
        const data = buf.subarray(offset + 8, offset + 8 + len);
        if (type === 'IHDR') {
          width = data.readUInt32BE(0);
          height = data.readUInt32BE(4);
          bitDepth = data[8];
          colorType = data[9];
        } else if (type === 'IDAT') {
          idats.push(data);
        }
        offset += 12 + len;
      }
      assert.ok(width > 0 && height > 0, `expected non-zero PNG dimensions, got ${width}x${height}`);
      assert.equal(bitDepth, 8, `expected 8-bit PNG, got ${bitDepth}`);
      const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
      const raw = inflateSync(Buffer.concat(idats));
      const stride = width * bpp;
      const recon = Buffer.alloc(height * stride);
      for (let y = 0; y < height; y += 1) {
        const filter = raw[y * (stride + 1)];
        const rowOff = y * (stride + 1) + 1;
        const outOff = y * stride;
        for (let x = 0; x < stride; x += 1) {
          const val = raw[rowOff + x];
          const a = x >= bpp ? recon[outOff + x - bpp] : 0;
          const b = y > 0 ? recon[outOff - stride + x] : 0;
          const c = x >= bpp && y > 0 ? recon[outOff - stride + x - bpp] : 0;
          let px = val;
          if (filter === 1) px = (val + a) & 0xff;
          else if (filter === 2) px = (val + b) & 0xff;
          else if (filter === 3) px = (val + ((a + b) >> 1)) & 0xff;
          else if (filter === 4) {
            const p = a + b - c;
            const pa = Math.abs(p - a);
            const pb = Math.abs(p - b);
            const pc = Math.abs(p - c);
            px = (val + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
          }
          recon[outOff + x] = px;
        }
      }
      let pureBlack = 0;
      let paperWhite = 0;
      let paperSurface = 0;
      let darkInk = 0;
      const total = width * height;
      for (let i = 0; i < recon.length; i += bpp) {
        const r = recon[i];
        const g = bpp >= 3 ? recon[i + 1] : r;
        const b = bpp >= 3 ? recon[i + 2] : r;
        if (r < 10 && g < 10 && b < 10) pureBlack += 1;
        else if (r > 250 && g > 250 && b > 250) paperWhite += 1;
        else if (r >= 235 && g >= 240 && b >= 245) paperSurface += 1;
        else if (r < 100 && g < 110 && b < 120) darkInk += 1;
      }
      return {
        width,
        height,
        total,
        pureBlack,
        paperWhite,
        paperSurface,
        darkInk,
        blackPct: (pureBlack * 100) / total,
        surfacePct: (paperSurface * 100) / total,
      };
    }

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-pele-png-regression-'));
    try {
      const mmdFile = path.join(tmp, 'subgraph.mmd');
      const svgOut = path.join(tmp, 'subgraph.svg');
      const pngOut = path.join(tmp, 'subgraph.png');
      const mmd = [
        'flowchart TB',
        '  subgraph G1["Layer 1 控制面"]',
        '    A["第一行标题<br/>第二行说明"] -->|"调度"| B["执行节点 B"]',
        '  end',
        '  subgraph G2["Layer 2 观测面"]',
        '    B -.->|"反馈"| C["指标聚合<br/>延迟分布"]',
        '  end',
      ].join('\n');
      writeFileSync(mmdFile, mmd, 'utf8');

      // 1. Verify SVG opening tag has intact style="..." with zero inner double quotes
      const svgRes = spawnSync(
        process.execPath,
        [cliPath, 'pele', 'render', '--no-save', '--file', mmdFile, '--format', 'svg', '--theme', 'paper', '--out', svgOut],
        { encoding: 'utf8' }
      );
      assert.equal(svgRes.status, 0, svgRes.stderr || svgRes.stdout);
      const svgText = readFileSync(svgOut, 'utf8');
      const openTagMatch = svgText.match(/<svg\b([^>]*)>/i);
      assert.ok(openTagMatch, 'expected <svg> opening tag');
      assert.ok(!openTagMatch[0].includes('"Segoe UI"'), 'must not contain unescaped "Segoe UI" inside <svg> tag');
      assert.ok(!openTagMatch[0].includes('"PingFang SC"'), 'must not contain unescaped "PingFang SC" inside <svg> tag');

      const attrs = new Map();
      const remainder = openTagMatch[1].replace(/([a-zA-Z_:][\w:.-]*)\s*=\s*"([^"]*)"/g, (_, k, v) => {
        attrs.set(k, v);
        return '';
      });
      assert.equal(remainder.trim(), '', `unexpected stray/unbalanced attribute tokens in <svg>: ${remainder}`);
      const styleVal = attrs.get('style') || '';
      for (const token of [
        '--pele-bg:#ffffff',
        '--pele-surface:#f8fafc',
        '--_bg:',
        '--_fg:',
        '--_m:',
        '--_l:',
        '--_s:',
        '--_a:',
        '--_b:',
        '--_c:',
        '--_r:',
        'background:#ffffff',
      ]) {
        assert.ok(styleVal.includes(token), `expected ${token} inside intact style="..." attribute`);
      }
      assert.match(svgText, /<tspan\b/, 'expected <tspan> elements for multi-line <br/> labels');

      // 2. Verify PNG export pixels are light paper theme (not #000000 black boxes)
      const pngRes = spawnSync(
        process.execPath,
        [cliPath, 'pele', 'render', '--no-save', '--file', mmdFile, '--format', 'png', '--theme', 'paper', '--out', pngOut],
        { encoding: 'utf8' }
      );
      assert.equal(pngRes.status, 0, pngRes.stderr || pngRes.stdout);
      const pngReceipt = JSON.parse(pngRes.stdout);
      assert.equal(pngReceipt.ok, true);
      const decoded = decodePngStats(readFileSync(pngOut));
      assert.equal(decoded.width, Math.max(240, Math.ceil(pngReceipt.width + 48)) * 2);
      assert.equal(decoded.height, Math.max(180, Math.ceil(pngReceipt.height + 48)) * 2);
      assert.ok(decoded.surfacePct > 10, `expected >10% light paper surface pixels, got ${decoded.surfacePct.toFixed(2)}%`);
      assert.ok(decoded.blackPct < 1, `expected <1% pure black pixels (no black boxes), got ${decoded.blackPct.toFixed(2)}%`);
      assert.ok(decoded.darkInk > 100, `expected >100 dark ink text/edge pixels, got ${decoded.darkInk}`);

      // 3. Verify tall diagram (>4000px) renders full-height at 2x Retina without square or 4000px cropping
      const tallFile = path.join(tmp, 'tall.mmd');
      const tallOut = path.join(tmp, 'tall.png');
      const tallLines = ['flowchart TB'];
      for (let i = 1; i <= 38; i += 1) {
        tallLines.push(`  N${i}["Step ${i}<br/>Detail ${i}"]`);
        if (i > 1) tallLines.push(`  N${i - 1} --> N${i}`);
      }
      writeFileSync(tallFile, tallLines.join('\n'), 'utf8');
      const tallRes = spawnSync(
        process.execPath,
        [cliPath, 'pele', 'render', '--no-save', '--file', tallFile, '--format', 'png', '--theme', 'paper', '--out', tallOut],
        { encoding: 'utf8' }
      );
      assert.equal(tallRes.status, 0, tallRes.stderr || tallRes.stdout);
      const tallReceipt = JSON.parse(tallRes.stdout);
      assert.ok(tallReceipt.height > 4000, `expected tall diagram > 4000 logical px, got ${tallReceipt.height}`);
      const tallDecoded = decodePngStats(readFileSync(tallOut));
      assert.equal(tallDecoded.width, Math.max(240, Math.ceil(tallReceipt.width + 48)) * 2);
      assert.equal(tallDecoded.height, Math.max(180, Math.ceil(tallReceipt.height + 48)) * 2);
      assert.ok(tallDecoded.height > tallDecoded.width * 3, `expected tall aspect ratio, got ${tallDecoded.width}x${tallDecoded.height}`);
      assert.ok(tallDecoded.surfacePct > 10, `expected light paper surfaces in tall PNG, got ${tallDecoded.surfacePct.toFixed(2)}%`);
      assert.ok(tallDecoded.blackPct < 1, `expected no black boxes in tall PNG, got ${tallDecoded.blackPct.toFixed(2)}%`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
  it('discovers and merges multi-store diagrams with newest-first dedup, cross-store edit/render, and render auto-save', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-pele-multistore-'));
    try {
      const fakeHome = path.join(tmp, 'home');
      const cacheDir = path.join(fakeHome, '.cache', 'agy-pele');
      const cliStoreDir = path.join(fakeHome, '.gemini', 'antigravity-cli', 'plugin_data', 'agy-pele');
      const ideStoreDir = path.join(fakeHome, '.gemini', 'antigravity', 'plugin_data', 'agy-pele');
      mkdirSync(cacheDir, { recursive: true });
      mkdirSync(cliStoreDir, { recursive: true });
      mkdirSync(ideStoreDir, { recursive: true });

      const baseEnv = { ...process.env, HOME: fakeHome, PELE_DATA_DIR: '' };

      // 1. Seed different JSON formats across all 3 standard stores (object, array, id-map)
      writeFileSync(
        path.join(cacheDir, 'diagrams.json'),
        JSON.stringify({
          version: 1,
          diagrams: [
            {
              id: 'd_shared',
              title: 'Shared Stale Copy',
              mermaid: 'flowchart TD\n  A["Old"] --> B["End"]\n',
              theme: 'paper',
              diagramType: 'flowchart',
              createdAt: '2026-12-09T08:00:00.000Z',
              updatedAt: '2026-12-09T08:00:00.000Z',
            },
            {
              id: 'd_cache_only',
              title: 'Cache Diagram',
              mermaid: 'flowchart TD\n  C1["Cache"] --> C2["Done"]\n',
              diagramType: 'flowchart',
              createdAt: '2026-12-10T10:00:00.000Z',
              updatedAt: '2026-12-10T10:00:00.000Z',
            },
          ],
        }),
        'utf8'
      );

      // Antigravity CLI store in top-level array format with newer d_shared + d_cli_only
      writeFileSync(
        path.join(cliStoreDir, 'diagrams.json'),
        JSON.stringify([
          {
            id: 'd_shared',
            title: 'Shared Fresh Copy',
            mermaid: 'flowchart TD\n  A["Fresh"] --> B["End"]\n',
            preset: 'dark',
            diagramType: 'flowchart',
            createdAt: '2026-12-09T08:00:00.000Z',
            updatedAt: '2026-12-12T08:00:00.000Z',
          },
          {
            id: 'd_cli_only',
            title: 'CLI Historical Diagram',
            mermaid: 'flowchart TD\n  Q1["Origin"] --> Q0(("Target"))\n',
            preset: 'auto',
            diagramType: 'flowchart',
            createdAt: '2026-12-11T12:00:00.000Z',
            updatedAt: '2026-12-11T12:00:00.000Z',
          },
        ]),
        'utf8'
      );

      // Antigravity Desktop IDE store in map format
      writeFileSync(
        path.join(ideStoreDir, 'diagrams.json'),
        JSON.stringify({
          d_ide_map: {
            title: 'IDE Map Diagram',
            mermaid: 'flowchart TD\n  I1["IDE"] --> I2["View"]\n',
            diagramType: 'flowchart',
            createdAt: '2026-12-10T20:00:00.000Z',
            updatedAt: '2026-12-10T20:00:00.000Z',
          },
        }),
        'utf8'
      );

      // 2. Merged list deduplicates by id (keeping newest) and sorts newest-first
      const listRes = spawnSync(process.execPath, [cliPath, 'pele', 'list', '--json'], {
        encoding: 'utf8',
        env: baseEnv,
      });
      assert.equal(listRes.status, 0, listRes.stderr || listRes.stdout);
      const listJson = JSON.parse(listRes.stdout);
      assert.equal(listJson.ok, true);
      assert.equal(listJson.dataDir, cacheDir);
      assert.deepEqual(listJson.dataDirs, [cacheDir, cliStoreDir, ideStoreDir]);
      assert.deepEqual(listJson.activeDataDirs, [cacheDir, cliStoreDir, ideStoreDir]);
      assert.equal(listJson.totalCount, 4);
      assert.deepEqual(
        listJson.diagrams.map((d) => d.id),
        ['d_shared', 'd_cli_only', 'd_ide_map', 'd_cache_only']
      );
      assert.equal(listJson.diagrams[0].title, 'Shared Fresh Copy');

      // 3. Explicit PELE_DATA_DIR strictly isolates to that single directory
      const isolatedRes = spawnSync(process.execPath, [cliPath, 'pele', 'list', '--json'], {
        encoding: 'utf8',
        env: { ...baseEnv, PELE_DATA_DIR: cacheDir },
      });
      assert.equal(isolatedRes.status, 0, isolatedRes.stderr || isolatedRes.stdout);
      const isolatedJson = JSON.parse(isolatedRes.stdout);
      assert.deepEqual(isolatedJson.dataDirs, [cacheDir]);
      assert.equal(isolatedJson.totalCount, 2);

      // 4. Cross-store get, render --id, and edit --id (edits write back to source directory)
      const getIdeRes = spawnSync(process.execPath, [cliPath, 'pele', 'get', '--id', 'd_ide_map', '--json'], {
        encoding: 'utf8',
        env: baseEnv,
      });
      assert.equal(getIdeRes.status, 0, getIdeRes.stderr || getIdeRes.stdout);
      const getIdeJson = JSON.parse(getIdeRes.stdout);
      assert.equal(getIdeJson.dataDir, ideStoreDir);
      assert.equal(getIdeJson.diagram.title, 'IDE Map Diagram');

      const renderByIdOut = path.join(tmp, 'from-cli-id.svg');
      const renderByIdRes = spawnSync(
        process.execPath,
        [cliPath, 'pele', 'render', '--id', 'd_cli_only', '--format', 'svg', '--out', renderByIdOut],
        { encoding: 'utf8', env: baseEnv }
      );
      assert.equal(renderByIdRes.status, 0, renderByIdRes.stderr || renderByIdRes.stdout);
      const renderByIdJson = JSON.parse(renderByIdRes.stdout);
      assert.equal(renderByIdJson.saved, false);
      assert.equal(renderByIdJson.id, 'd_cli_only');
      assert.match(readFileSync(renderByIdOut, 'utf8'), /Origin/);

      const editCliRes = spawnSync(
        process.execPath,
        [cliPath, 'pele', 'edit', '--id', 'd_cli_only', '--op', 'update', '--node', 'Q1', '--label', 'Updated Origin', '--json'],
        { encoding: 'utf8', env: baseEnv }
      );
      assert.equal(editCliRes.status, 0, editCliRes.stderr || editCliRes.stdout);
      const editCliJson = JSON.parse(editCliRes.stdout);
      assert.equal(editCliJson.dataDir, cliStoreDir);
      assert.match(editCliJson.mermaid, /Updated Origin/);
      const updatedCliStore = JSON.parse(readFileSync(path.join(cliStoreDir, 'diagrams.json'), 'utf8'));
      assert.match(updatedCliStore.diagrams.find((d) => d.id === 'd_cli_only').mermaid, /Updated Origin/);

      // 5. Render auto-save (default), --no-save, --save alias, and duplicate avoidance
      const freshDataDir = path.join(tmp, 'autosave-store');
      const autoOut1 = path.join(tmp, 'auto1.svg');
      const autoMmd = 'flowchart TD\n  S1["Start"] --> S2["Finish"]\n';
      const auto1 = JSON.parse(
        spawnSync(
          process.execPath,
          [
            cliPath,
            'pele',
            'render',
            '--data-dir',
            freshDataDir,
            '--mermaid',
            autoMmd,
            '--title',
            'Auto Saved Graph',
            '--format',
            'svg',
            '--out',
            autoOut1,
          ],
          { encoding: 'utf8' }
        ).stdout
      );
      assert.equal(auto1.ok, true);
      assert.equal(auto1.saved, true);
      assert.ok(auto1.id);

      // Re-rendering identical title + mermaid deduplicates instead of creating spam
      const auto2 = JSON.parse(
        spawnSync(
          process.execPath,
          [
            cliPath,
            'pele',
            'render',
            '--data-dir',
            freshDataDir,
            '--mermaid',
            autoMmd,
            '--title',
            'Auto Saved Graph',
            '--format',
            'svg',
            '--save',
            '--out',
            path.join(tmp, 'auto2.svg'),
          ],
          { encoding: 'utf8' }
        ).stdout
      );
      assert.equal(auto2.ok, true);
      assert.equal(auto2.saved, true);
      assert.equal(auto2.id, auto1.id);

      // --no-save opts out cleanly
      const noSave = JSON.parse(
        spawnSync(
          process.execPath,
          [
            cliPath,
            'pele',
            'render',
            '--data-dir',
            freshDataDir,
            '--mermaid',
            'flowchart TD\n  X["Transient"] --> Y["Only"]\n',
            '--title',
            'Transient Graph',
            '--no-save',
            '--format',
            'svg',
            '--out',
            path.join(tmp, 'nosave.svg'),
          ],
          { encoding: 'utf8' }
        ).stdout
      );
      assert.equal(noSave.ok, true);
      assert.equal(noSave.saved, false);

      // Invalid syntax fails and does not save
      const badRender = spawnSync(
        process.execPath,
        [
          cliPath,
          'pele',
          'render',
          '--data-dir',
          freshDataDir,
          '--mermaid',
          '   ',
          '--format',
          'svg',
          '--out',
          path.join(tmp, 'bad.svg'),
        ],
        { encoding: 'utf8' }
      );
      assert.notEqual(badRender.status, 0);

      const finalStore = JSON.parse(readFileSync(path.join(freshDataDir, 'diagrams.json'), 'utf8'));
      assert.equal(finalStore.diagrams.length, 1);
      assert.equal(finalStore.diagrams[0].id, auto1.id);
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
      assert.equal(dryJson.linked.length, 5);
      assert.match(dryJson.mcpHint, /orca bot tools add --bot research-bot/);
      assert.equal(existsSync(path.join(botsRoot, 'research-bot', 'skills')), false);

      // 2. Real apply creates valid symlinks for all 5 default skills (including moyu-cli)
      const applyRes = spawnSync(
        process.execPath,
        [cliPath, 'orca', 'setup', '--bot', 'research-bot', '--bots-root', botsRoot, '--json'],
        { encoding: 'utf8' }
      );
      assert.equal(applyRes.status, 0, applyRes.stderr || applyRes.stdout);
      const applyJson = JSON.parse(applyRes.stdout);
      assert.equal(applyJson.ok, true);
      assert.equal(applyJson.linked.length, 5);
      assert.equal(applyJson.alreadyLinked.length, 0);

      for (const skill of ['moyu-cli', 'quick-research', 'question-graph', 'pele-diagram', 'html-brief']) {
        const linkPath = path.join(botsRoot, 'research-bot', 'skills', skill);
        assert.equal(lstatSync(linkPath).isSymbolicLink(), true, `${skill} should be a symlink`);
        const targetDir = readlinkSync(linkPath);
        assert.equal(existsSync(path.join(targetDir, 'SKILL.md')), true, `${skill} target must contain SKILL.md`);
      }

      // Verify moyu-cli SKILL.md stays ultra-lean (<= 40 lines)
      const moyuSkillPath = path.join(repoRoot, 'scripts', 'lib', 'orca-skills', 'moyu-cli', 'SKILL.md');
      const moyuSkillLines = readFileSync(moyuSkillPath, 'utf8').trim().split(/\r?\n/);
      assert.ok(moyuSkillLines.length <= 40, `moyu-cli SKILL.md must be <= 40 lines (got ${moyuSkillLines.length})`);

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
      assert.equal(secondJson.alreadyLinked.length, 5);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('moyu recall pure-Node local vault search', () => {
  it('ranks bilingual CJK + English queries with causal links, top verbatim evidence, drill-down, and max-chars cap', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-recall-test-'));
    try {
      const vaultRoot = path.join(tmp, 'vault');
      const v1 = path.join(vaultRoot, 'mcp-vs-cli-agent-tools');
      const v2 = path.join(vaultRoot, 'long-horizon-context-compression');
      mkdirSync(v1, { recursive: true });
      mkdirSync(v2, { recursive: true });

      writeFileSync(
        path.join(v1, 'graph.mmd'),
        [
          'flowchart TD',
          '  Q1["多工具 JSON Schema 全量预加载为何推高上下文 Token 消耗？"] -->|"上下文倒逼"| Q0(("给 AI Coding Agent 提供工具能力：MCP 还是本地 CLI？"))',
          '  Q0 -->|"减负方案"| Q5["渐进式工具加载与 MCP Tool Search 如何压低上下文开销？"]',
          '  Q5 -.->|"前沿分叉"| Q9["Cloudflare Code Mode 沙盒执行对比"]',
        ].join('\n'),
        'utf8'
      );
      writeFileSync(
        path.join(v1, 'nodes.jsonl'),
        [
          JSON.stringify({
            id: 'Q0',
            question: '给 AI Coding Agent 提供工具能力：MCP 还是本地 CLI？',
            role: 'center',
            status: 'verified',
            answer_gist: '本地终端优先轻量 CLI，跨宿主与集中 OAuth 审计选 MCP。',
            evidence_ids: ['E01', 'E02'],
          }),
          JSON.stringify({
            id: 'Q1',
            question: '多工具 JSON Schema 全量预加载为何推高上下文 Token 消耗？',
            role: 'up',
            status: 'verified',
            answer_gist: 'MCP 全量预加载 Schema 动辄占用 55K Token，直接拖累工具选择准确率。',
            evidence_ids: ['E01', 'E02', 'E03'],
          }),
          JSON.stringify({
            id: 'Q5',
            question: '渐进式工具加载与 MCP Tool Search 如何压低上下文开销？',
            role: 'down',
            status: 'verified',
            answer_gist: '按需发现与 Code Mode 将 MCP 上下文成本压低一个量级。',
            evidence_ids: ['E02'],
          }),
        ].join('\n') + '\n',
        'utf8'
      );
      writeFileSync(
        path.join(v1, 'evidence.jsonl'),
        [
          JSON.stringify({
            evidence_id: 'E01',
            canonical_url: 'https://arxiv.org/abs/2604.21816',
            title: 'Tool Attention: Eliminating the MCP Tools Tax',
            sources: ['parallel', 'exa'],
            question_ids: ['Q1', 'Q0'],
            raw_text: 'Eager MCP JSON schema injection adds 10k to 60k tokens per turn. Lazy schema loading cuts context overhead dramatically.',
          }),
          JSON.stringify({
            evidence_id: 'E02',
            canonical_url: 'https://deepthinkingai.org/progressive-mcp-vs-cli',
            title: 'Progressive MCP vs CLI Context Benchmark',
            sources: ['exa'],
            question_ids: ['Q1', 'Q5'],
            reused_from_vault: 'agentic-search-architecture',
            raw_text: 'Progressive MCP tool search narrows the token gap against local CLI while preserving typed contracts.',
          }),
          JSON.stringify({
            evidence_id: 'E03',
            canonical_url: 'https://example.dev/extra-note',
            title: 'Third Note on CLI Pipes',
            sources: ['hn'],
            question_ids: ['Q1'],
            raw_text: 'Unix pipes compose lightweight CLI outputs without daemon state drift.',
          }),
        ].join('\n') + '\n',
        'utf8'
      );

      writeFileSync(
        path.join(v2, 'graph.mmd'),
        'flowchart TD\n  Q1["长轨迹 Context Rot 为何由注意力竞争塌缩主导？"] -->|"注意力稀释"| Q0(("长程 Agent 上下文压缩策略"))\n',
        'utf8'
      );
      writeFileSync(
        path.join(v2, 'nodes.jsonl'),
        JSON.stringify({
          id: 'Q1',
          question: '长轨迹 Context Rot 为何由注意力竞争塌缩主导？',
          role: 'up',
          status: 'verified',
          answer_gist: '冗余工具输出造成的信噪比塌缩是 Context Rot 的核心驱动力。',
          evidence_ids: ['E01'],
        }) + '\n',
        'utf8'
      );
      writeFileSync(
        path.join(v2, 'evidence.jsonl'),
        JSON.stringify({
          evidence_id: 'E01',
          canonical_url: 'https://alphaxiv.org/abs/2611.04169',
          title: 'Attention Predicts Context Rot in Retrieval',
          sources: ['arxiv', 'exa'],
          question_ids: ['Q1'],
          raw_text: 'In retrieval, Context Rot is driven by competition for attention across noisy tool outputs.',
        }) + '\n',
        'utf8'
      );

      // 1. Bilingual CJK + English query
      const res1 = spawnSync(
        process.execPath,
        [cliPath, 'recall', 'MCP CLI 上下文', '--vault-root', vaultRoot, '--top', '3'],
        { encoding: 'utf8' }
      );
      assert.equal(res1.status, 0, res1.stderr || res1.stdout);
      const out1 = JSON.parse(res1.stdout);
      assert.equal(out1.ok, true);
      assert.equal(out1.vaults_scanned, 2);
      assert.ok(out1.total_hits >= 2);
      assert.equal(typeof out1.elapsed_ms, 'number');
      assert.ok(out1.hits.length <= 3);
      assert.equal(out1.hits[0].vault_slug, 'mcp-vs-cli-agent-tools');
      assert.ok(out1.hits[0].top_evidence.length <= 2);
      assert.match(out1.hits[0].drill_down, /^moyu search read --store .+ --question-id Q\d+ --goal "MCP CLI 上下文"$/);

      // Check causal_links parsed from graph.mmd on Q5 or Q1
      const q5Hit = out1.hits.find((h) => h.node_id === 'Q5');
      const q1Hit = out1.hits.find((h) => h.node_id === 'Q1');
      assert.ok(q5Hit || q1Hit, 'Expected Q1 or Q5 in top hits');
      if (q5Hit) {
        assert.equal(q5Hit.causal_links.upstream[0].id, 'Q0');
        assert.equal(q5Hit.causal_links.downstream[0].id, 'Q9');
        assert.equal(q5Hit.causal_links.downstream[0].dashed, true);
        assert.equal(q5Hit.top_evidence[0].reused_from_vault, 'agentic-search-architecture');
      }

      // 2. English query hits Context Rot vault first
      const res2 = spawnSync(
        process.execPath,
        [cliPath, 'recall', '--query', 'Context Rot', '--vault-root', vaultRoot, '--top', '2'],
        { encoding: 'utf8' }
      );
      assert.equal(res2.status, 0, res2.stderr || res2.stdout);
      const out2 = JSON.parse(res2.stdout);
      assert.equal(out2.hits[0].vault_slug, 'long-horizon-context-compression');
      assert.equal(out2.hits[0].node_id, 'Q1');
      assert.equal(out2.hits[0].causal_links.downstream[0].id, 'Q0');

      // 3. Strict --max-chars budget cap produces valid compact JSON
      const resCap = spawnSync(
        process.execPath,
        [cliPath, 'recall', 'MCP CLI 上下文', '--vault-root', vaultRoot, '--max-chars', '900'],
        { encoding: 'utf8' }
      );
      assert.equal(resCap.status, 0, resCap.stderr || resCap.stdout);
      assert.ok(resCap.stdout.trim().length <= 900, `recall exceeded --max-chars 900 (got ${resCap.stdout.trim().length})`);
      const outCap = JSON.parse(resCap.stdout);
      assert.equal(outCap.ok, true);

      // 4. --text concise Markdown mode
      const resText = spawnSync(
        process.execPath,
        [cliPath, 'recall', 'Context Rot', '--vault-root', vaultRoot, '--text'],
        { encoding: 'utf8' }
      );
      assert.equal(resText.status, 0, resText.stderr);
      assert.match(resText.stdout, /# moyu recall: "Context Rot"/);
      assert.match(resText.stdout, /long-horizon-context-compression \/ Q1/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('surfaces read_cache_hits in moyu recall and exposes moyu cache index|search CLI', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-cache-cli-test-'));
    try {
      const vaultRoot = path.join(tmp, 'vault');
      const xdgCache = path.join(tmp, 'xdg-cache');
      const pdfDir = path.join(xdgCache, 'topic-research', 'read_cache', 'pdf');
      mkdirSync(vaultRoot, { recursive: true });
      mkdirSync(pdfDir, { recursive: true });

      const sha = 'b'.repeat(64);
      writeFileSync(
        path.join(pdfDir, `${sha}.json`),
        JSON.stringify({
          query: ['credit assignment in multi-agent RL'],
          provider: 'alphaxiv',
          paper: '2606.54321v1',
          items: [
            {
              kind: 'page',
              id: 'arxiv:2606.54321v1#p1',
              title: '2606.54321v1 p.1',
              url: 'https://www.alphaxiv.org/abs/2606.54321v1',
              snippet: 'Shapley Credit Assignment for Multi-Agent RL\nDecomposes trajectory rewards across collaborating agents.',
            },
          ],
        }),
        'utf8'
      );

      const env = { ...process.env, XDG_CACHE_HOME: xdgCache };

      // 1. moyu recall finds pre-manifest read_cache file lazily without spawning Python
      const recRes = spawnSync(
        process.execPath,
        [cliPath, 'recall', '2606.54321 Shapley', '--vault-root', vaultRoot],
        { encoding: 'utf8', env }
      );
      assert.equal(recRes.status, 0, recRes.stderr || recRes.stdout);
      const recJson = JSON.parse(recRes.stdout);
      assert.equal(recJson.ok, true);
      assert.equal(recJson.read_cache_scanned, 1);
      assert.equal(recJson.read_cache_hits.length, 1);
      assert.equal(recJson.read_cache_hits[0].arxiv_id, '2606.54321');
      assert.equal(recJson.read_cache_hits[0].sha256, sha);

      // 2. --no-read-cache opts out cleanly
      const noCacheRes = spawnSync(
        process.execPath,
        [cliPath, 'recall', '2606.54321', '--vault-root', vaultRoot, '--no-read-cache'],
        { encoding: 'utf8', env }
      );
      assert.equal(noCacheRes.status, 0, noCacheRes.stderr || noCacheRes.stdout);
      const noCacheJson = JSON.parse(noCacheRes.stdout);
      assert.equal(noCacheJson.read_cache_hits, undefined);

      // 3. moyu cache index persists index.jsonl, and moyu cache search queries it
      const idxRes = spawnSync(process.execPath, [cliPath, 'cache', 'index'], { encoding: 'utf8', env });
      assert.equal(idxRes.status, 0, idxRes.stderr || idxRes.stdout);
      const idxJson = JSON.parse(idxRes.stdout);
      assert.equal(idxJson.ok, true);
      assert.equal(idxJson.indexed_new, 1);
      assert.equal(existsSync(idxJson.index_path), true);

      const srchRes = spawnSync(process.execPath, [cliPath, 'cache', 'search', 'Shapley Multi-Agent', '--text'], {
        encoding: 'utf8',
        env,
      });
      assert.equal(srchRes.status, 0, srchRes.stderr || srchRes.stdout);
      assert.match(srchRes.stdout, /2606\.54321/);
      assert.match(srchRes.stdout, /Shapley Credit Assignment/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports moyu corpus list|search|show|backlinks|migrate and surfaces corpus_hits in moyu recall with URL dedup', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-corpus-cli-test-'));
    try {
      const vaultRoot = path.join(tmp, 'vault');
      const corpusRoot = path.join(tmp, 'corpus');
      const xdgCache = path.join(tmp, 'xdg-cache');
      const vDir = path.join(vaultRoot, 'memory-arch');
      const pdfDir = path.join(xdgCache, 'topic-research', 'read_cache', 'pdf');
      mkdirSync(vDir, { recursive: true });
      mkdirSync(pdfDir, { recursive: true });

      const graphSrc = 'flowchart TD\n  Q0(("长程记忆架构怎么选？"))\n  Q1["压缩与召回权衡"] --> Q0\n';
      writeFileSync(path.join(vDir, 'graph.mmd'), graphSrc, 'utf8');
      writeFileSync(
        path.join(vDir, 'nodes.jsonl'),
        [
          JSON.stringify({ id: 'Q0', question: '长程记忆架构怎么选？', role: 'center', status: 'verified', answer_gist: '分层检索优于全量塞上下文', evidence_ids: ['E01'] }),
          JSON.stringify({ id: 'Q1', question: '压缩与召回权衡', role: 'up', status: 'verified', answer_gist: '语义索引降低遗忘率', evidence_ids: ['E01'] }),
        ].join('\n') + '\n',
        'utf8'
      );
      const evContent =
        JSON.stringify({
          evidence_id: 'E01',
          key: 'arxiv:2606.26479',
          canonical_url: 'https://arxiv.org/abs/2606.26479',
          url: 'https://arxiv.org/abs/2606.26479',
          kind: 'paper',
          title: 'Hierarchical Memory Retrieval Benchmark',
          sources: ['arxiv'],
          question_ids: ['Q1'],
          raw_text: 'Hierarchical memory retrieval reduces token waste by 64% across long-horizon agent tasks.',
        }) + '\n';
      const evPath = path.join(vDir, 'evidence.jsonl');
      writeFileSync(evPath, evContent, 'utf8');

      // Also place matching paper in read_cache/pdf to test fulltext promotion + recall dedup
      const sha = 'c'.repeat(64);
      writeFileSync(
        path.join(pdfDir, `${sha}.json`),
        JSON.stringify({
          query: ['hierarchical memory retrieval'],
          provider: 'alphaxiv',
          paper: '2606.26479v1',
          items: [
            {
              kind: 'page',
              id: 'arxiv:2606.26479v1#p1',
              title: '2606.26479v1 p.1',
              url: 'https://www.alphaxiv.org/abs/2606.26479v1',
              snippet: 'Hierarchical Memory Retrieval Benchmark full text section detailing 64% savings.',
            },
          ],
        }),
        'utf8'
      );

      const env = { ...process.env, MOYU_VAULT_ROOT: vaultRoot, MOYU_CORPUS_ROOT: corpusRoot, XDG_CACHE_HOME: xdgCache };

      // 1. Idempotent migrate (does NOT alter original evidence.jsonl)
      const mig1 = spawnSync(process.execPath, [cliPath, 'corpus', 'migrate', '--vault-root', vaultRoot, '--corpus-root', corpusRoot], {
        encoding: 'utf8',
        env,
      });
      assert.equal(mig1.status, 0, mig1.stderr || mig1.stdout);
      const m1 = JSON.parse(mig1.stdout);
      assert.equal(m1.ok, true);
      assert.equal(m1.vaults_scanned, 1);
      assert.equal(m1.cache_files_scanned, 1);
      assert.equal(m1.fulltext_promoted, 1);
      assert.equal(m1.catalog_total, 1);
      assert.equal(readFileSync(evPath, 'utf8'), evContent, 'migrate must not modify legacy vault files');

      const mig2 = spawnSync(process.execPath, [cliPath, 'corpus', 'migrate', '--vault-root', vaultRoot, '--corpus-root', corpusRoot], {
        encoding: 'utf8',
        env,
      });
      assert.equal(mig2.status, 0, mig2.stderr || mig2.stdout);
      const m2 = JSON.parse(mig2.stdout);
      assert.equal(m2.catalog_total, 1);

      // 2. list, search, show, backlinks
      const lst = JSON.parse(spawnSync(process.execPath, [cliPath, 'corpus', 'list'], { encoding: 'utf8', env }).stdout);
      assert.equal(lst.ok, true);
      assert.equal(lst.total, 1);
      assert.equal(lst.items[0].canon_id, 'arxiv:2606.26479');

      const srch = JSON.parse(spawnSync(process.execPath, [cliPath, 'corpus', 'search', 'Hierarchical Memory'], { encoding: 'utf8', env }).stdout);
      assert.equal(srch.ok, true);
      assert.equal(srch.hits.length, 1);
      assert.equal(srch.hits[0].canon_id, 'arxiv:2606.26479');

      const shown = JSON.parse(spawnSync(process.execPath, [cliPath, 'corpus', 'show', 'arxiv:2606.26479'], { encoding: 'utf8', env }).stdout);
      assert.equal(shown.ok, true);
      assert.equal(shown.has_fulltext, true);
      assert.match(shown.fulltext_preview, /64% savings/);

      const bl = JSON.parse(spawnSync(process.execPath, [cliPath, 'corpus', 'backlinks', 'arxiv:2606.26479'], { encoding: 'utf8', env }).stdout);
      assert.equal(bl.ok, true);
      assert.equal(bl.total, 1);
      assert.equal(bl.backlinks[0].vault_ref, 'memory-arch#Q1');
      assert.equal(bl.backlinks[0].answer_gist, '语义索引降低遗忘率');

      // 3. moyu recall surfaces corpus_hits, dedupes matching read_cache hit, respects --no-corpus & --max-chars 900
      const rec = JSON.parse(spawnSync(process.execPath, [cliPath, 'recall', 'Hierarchical Memory 2606.26479'], { encoding: 'utf8', env }).stdout);
      assert.equal(rec.ok, true);
      assert.equal(rec.corpus_hits.length, 1);
      assert.equal(rec.corpus_hits[0].canon_id, 'arxiv:2606.26479');
      assert.equal(rec.read_cache_hits.length, 0, 'read_cache hit matching corpus canon_id must be deduped');

      const recNoCorpus = JSON.parse(
        spawnSync(process.execPath, [cliPath, 'recall', 'Hierarchical Memory 2606.26479', '--no-corpus'], { encoding: 'utf8', env }).stdout
      );
      assert.equal(recNoCorpus.corpus_hits, undefined);
      assert.equal(recNoCorpus.read_cache_hits.length, 1);

      const recCap = spawnSync(
        process.execPath,
        [cliPath, 'recall', 'Hierarchical Memory 2606.26479', '--max-chars', '900'],
        { encoding: 'utf8', env }
      );
      assert.equal(recCap.status, 0);
      assert.ok(recCap.stdout.trim().length <= 900, `recall exceeded --max-chars 900 (got ${recCap.stdout.trim().length})`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('moyu agent ergonomics (help --agent, Error-as-Hint fix, install CLI bins)', () => {
  it('emits ultra-compact 15-22 line cheat sheet for help --agent, help -a, and --agent-help', () => {
    for (const args of [['help', '--agent'], ['help', '-a'], ['--agent-help']]) {
      const res = spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
      const text = res.stdout.trim();
      const lines = text.split(/\r?\n/);
      assert.ok(lines.length >= 15 && lines.length <= 22, `Expected 15-22 lines for ${args.join(' ')}, got ${lines.length}`);
      assert.ok(text.length < 1800, `Agent help too long (${text.length} chars)`);
      for (const needle of [
        'moyu recall',
        'moyu search',
        'moyu playbook list',
        'moyu playbook get',
        'moyu qgraph',
        'moyu pele',
        'moyu brief',
        'moyu connect',
        'moyu disconnect',
        'moyu status',
        'moyu ui',
        'moyu service',
        'moyu ball',
      ]) {
        assert.ok(text.includes(needle), `Agent help missing ${needle}`);
      }
    }
  });

  it('emits clean Error-as-Hint JSON { ok: false, error, fix } across subcommands on bad/missing args', () => {
    const cases = [
      ['recall'],
      ['corpus'],
      ['search'],
      ['qgraph'],
      ['pele'],
      ['pele', 'render'],
      ['brief'],
      ['brief', 'render'],
      ['orca'],
      ['orca', 'setup'],
      ['service'],
      ['service', 'nonexistent-action'],
      ['playbook'],
      ['playbook', 'get'],
      ['playbook', 'get', '../secret'],
      ['connect'],
      ['connect', 'not-a-url'],
      ['nonexistent-subcommand'],
    ];
    for (const args of cases) {
      const res = spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' });
      assert.notEqual(res.status, 0, `Expected non-zero exit for: moyu ${args.join(' ')}`);
      let parsed;
      try {
        parsed = JSON.parse(res.stdout);
      } catch (err) {
        assert.fail(`Expected clean JSON on stdout for moyu ${args.join(' ')}, got:\n${res.stdout}\nstderr:\n${res.stderr}`);
      }
      assert.equal(parsed.ok, false, `Expected ok:false for moyu ${args.join(' ')}`);
      assert.ok(typeof parsed.error === 'string' && parsed.error.length > 0, `Missing error for moyu ${args.join(' ')}`);
      assert.ok(typeof parsed.fix === 'string' && parsed.fix.startsWith('moyu '), `Expected actionable fix starting with "moyu " for moyu ${args.join(' ')}, got: ${parsed.fix}`);
    }
  });

  it('scripts/install.mjs installs both agy-moyu and moyu symlinks cleanly into --bin-dir', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-install-bins-'));
    try {
      const pluginsDir = path.join(tmp, 'plugins');
      const binDir = path.join(tmp, 'bin');
      const res = spawnSync(
        process.execPath,
        [path.join(repoRoot, 'scripts', 'install.mjs'), `--plugins-dir=${pluginsDir}`, `--bin-dir=${binDir}`],
        { encoding: 'utf8' }
      );
      assert.equal(res.status, 0, res.stderr || res.stdout);
      for (const binName of ['agy-moyu', 'moyu']) {
        const dest = path.join(binDir, binName);
        assert.equal(lstatSync(dest).isSymbolicLink(), true, `${binName} must be symlinked`);
        assert.equal(readlinkSync(dest), cliPath);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('moyu MOYU_REMOTE transparent Hub forwarding', () => {
  const runNodeAsync = (args, env) =>
    new Promise((resolve) => {
      execFile(process.execPath, args, { encoding: 'utf8', env }, (err, stdout, stderr) => {
        resolve({
          status: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: stdout || '',
          stderr: stderr || '',
        });
      });
    });

  it('forwards recall, qgraph vaults, capabilities, pele render, and brief render transparently via MOYU_REMOTE', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-remote-fwd-test-'));
    const vaultRoot = path.join(tmp, 'vault');
    const v1 = path.join(vaultRoot, 'tailnet-hub-test');
    mkdirSync(v1, { recursive: true });
    writeFileSync(
      path.join(v1, 'graph.mmd'),
      'flowchart TD\n  Q0(("Tailnet Hub 远程协同"))\n  Q1["MOYU_REMOTE 透明转发如何工作？"] -->|"路由机制"| Q0\n',
      'utf8'
    );
    writeFileSync(
      path.join(v1, 'nodes.jsonl'),
      JSON.stringify({
        id: 'Q1',
        question: 'MOYU_REMOTE 透明转发如何工作？',
        role: 'up',
        status: 'verified',
        answer_gist: 'CLI 检测到 MOYU_REMOTE 后直接通过 HTTP RPC 转发至中心 Hub。',
        evidence_ids: [],
      }) + '\n',
      'utf8'
    );

    const hub = await createConsoleServer({
      vaultRoot,
      peleDataDir: path.join(tmp, 'pele-data'),
      repoRoot,
      port: 0,
      host: '127.0.0.1',
      watch: false,
      token: 'fwd-test-token',
    });

    try {
      const remoteEnv = {
        ...process.env,
        HOME: tmp,
        MOYU_REMOTE: hub.url,
        MOYU_HUB_TOKEN: 'fwd-test-token',
      };

      // 1. capabilities --json over HTTP
      const capRes = await runNodeAsync([cliPath, 'capabilities', '--json'], remoteEnv);
      assert.equal(capRes.status, 0, capRes.stderr || capRes.stdout);
      const cap = JSON.parse(capRes.stdout);
      assert.equal(cap.ok, true);
      assert.equal(cap.hub, true);

      // 2. recall over HTTP
      const recRes = await runNodeAsync([cliPath, 'recall', 'MOYU_REMOTE 透明转发', '--top', '3'], remoteEnv);
      assert.equal(recRes.status, 0, recRes.stderr || recRes.stdout);
      const rec = JSON.parse(recRes.stdout);
      assert.equal(rec.ok, true);
      assert.equal(rec.hits[0].vault_slug, 'tailnet-hub-test');
      assert.equal(rec.hits[0].node_id, 'Q1');

      // 3. qgraph vaults over HTTP
      const qgRes = await runNodeAsync([cliPath, 'qgraph', 'vaults'], remoteEnv);
      assert.equal(qgRes.status, 0, qgRes.stderr || qgRes.stdout);
      const qg = JSON.parse(qgRes.stdout);
      assert.equal(qg.ok, true);
      assert.ok(qg.vaults.some((v) => v.slug === 'tailnet-hub-test'));

      // 4. pele render over HTTP writes local output file
      const mmdPath = path.join(tmp, 'diagram.mmd');
      const outSvg = path.join(tmp, 'diagram.svg');
      writeFileSync(mmdPath, 'flowchart TD\n  A["Client"] --> B["Hub"]\n', 'utf8');
      const peleRes = await runNodeAsync(
        [cliPath, 'pele', 'render', '--file', mmdPath, '--format', 'svg', '--out', outSvg],
        remoteEnv
      );
      assert.equal(peleRes.status, 0, peleRes.stderr || peleRes.stdout);
      const peleJson = JSON.parse(peleRes.stdout);
      assert.equal(peleJson.ok, true);
      assert.ok(readFileSync(outSvg, 'utf8').includes('<svg'));

      // 5. brief render over HTTP writes local HTML
      const mdPath = path.join(tmp, 'report.md');
      const outHtml = path.join(tmp, 'brief.html');
      writeFileSync(mdPath, '# Remote Brief\n\nAll good.\n', 'utf8');
      const briefRes = await runNodeAsync(
        [cliPath, 'brief', 'render', '--input', mdPath, '--store', 'tailnet-hub-test', '--target', 'orca-visual', '--out', outHtml],
        remoteEnv
      );
      assert.equal(briefRes.status, 0, briefRes.stderr || briefRes.stdout);
      const briefJson = JSON.parse(briefRes.stdout);
      assert.equal(briefJson.ok, true);
      assert.ok(readFileSync(outHtml, 'utf8').includes('<!doctype html>'));

      // 6. Unauthorized token returns exit 1 + clean JSON
      const unauthRes = await runNodeAsync([cliPath, 'recall', 'MOYU_REMOTE'], {
        ...remoteEnv,
        MOYU_HUB_TOKEN: 'wrong',
      });
      assert.notEqual(unauthRes.status, 0);
      const unauthJson = JSON.parse(unauthRes.stdout);
      assert.equal(unauthJson.ok, false);
      assert.equal(unauthJson.error, 'Unauthorized');

      // 7. `moyu ui --help` advertises --token and --tailscale
      const uiHelp = await runNodeAsync([cliPath, 'ui', '--help'], process.env);
      assert.equal(uiHelp.status, 0, uiHelp.stderr);
      assert.match(uiHelp.stdout, /--token/);
      assert.match(uiHelp.stdout, /--tailscale/);
    } finally {
      await hub.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('moyu service 7x24 OS daemon manager, Tailscale detection & npm packaging', () => {
  it('generates valid macOS LaunchAgent plist via CLI --dry-run --json without writing to disk', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-service-dryrun-'));
    const fakeServiceDir = path.join(tmp, 'LaunchAgents');
    try {
      const res = spawnSync(
        process.execPath,
        [
          cliPath,
          'service',
          'install',
          '--port',
          '3947',
          '--host',
          '127.0.0.1',
          '--vault-root',
          path.join(tmp, 'vault'),
          '--token',
          'secret-hub-token',
          '--tailscale',
          '--service-dir',
          fakeServiceDir,
          '--dry-run',
          '--json',
        ],
        { encoding: 'utf8' }
      );
      assert.equal(res.status, 0, res.stderr || res.stdout);
      const data = JSON.parse(res.stdout);
      assert.equal(data.ok, true);
      assert.equal(data.dryRun, true);
      assert.equal(data.platform, process.platform);
      assert.ok(data.servicePath.startsWith(fakeServiceDir));
      assert.equal(existsSync(data.servicePath), false, '--dry-run must not write service file');
      assert.equal(existsSync(fakeServiceDir), false, '--dry-run must not create service dir');
      assert.match(data.tailscaleCommand, /serve --bg --https=3947 http:\/\/127\.0\.0\.1:3947/);

      if (process.platform === 'darwin') {
        assert.match(data.content, /<string>com\.moyu\.hub<\/string>/);
        assert.match(data.content, /<key>RunAtLoad<\/key>\s*<true\/>/);
        assert.match(data.content, /<key>KeepAlive<\/key>\s*<true\/>/);
        assert.match(data.content, /<key>HOME<\/key>/);
        assert.match(data.content, /<key>PATH<\/key>/);
        assert.match(data.content, /\/opt\/homebrew\/bin/);
        assert.match(data.content, /<string>--token<\/string>\s*<string>secret-hub-token<\/string>/);
      } else {
        assert.match(data.content, /Restart=always/);
        assert.match(data.content, /WantedBy=default\.target/);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('pure buildLaunchAgentPlist & buildSystemdUnit generators produce valid configs for both platforms', () => {
    const plist = buildLaunchAgentPlist({
      nodePath: '/opt/homebrew/bin/node',
      cliPath: '/opt/agy-moyu/scripts/agy-moyu.mjs',
      port: 3847,
      host: '127.0.0.1',
      vaultRoot: '/Users/alice/.moyu/vault',
      token: 'tok&1<2>',
      logFile: '/Users/alice/.moyu/logs/hub.log',
      envPath: '/custom/bin',
      homeDir: '/Users/alice',
    });
    assert.match(plist, new RegExp(`<string>${DEFAULT_SERVICE_LABEL}</string>`));
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
    assert.match(plist, /<key>HOME<\/key>\s*<string>\/Users\/alice<\/string>/);
    assert.match(plist, /\/opt\/homebrew\/bin:\/usr\/local\/bin:\/Users\/alice\/\.local\/bin:\/custom\/bin/);
    assert.match(plist, /<string>tok&amp;1&lt;2&gt;<\/string>/);
    assert.match(plist, /<key>StandardOutPath<\/key>\s*<string>\/Users\/alice\/\.moyu\/logs\/hub\.log<\/string>/);
    assert.match(plist, /<key>StandardErrorPath<\/key>\s*<string>\/Users\/alice\/\.moyu\/logs\/hub\.log<\/string>/);

    const plistNoToken = buildLaunchAgentPlist({
      nodePath: '/opt/homebrew/bin/node',
      cliPath: '/opt/agy-moyu/scripts/agy-moyu.mjs',
      port: 3847,
      host: '127.0.0.1',
      vaultRoot: '/Users/alice/.moyu/vault',
      homeDir: '/Users/alice',
    });
    assert.doesNotMatch(plistNoToken, /--token/);

    const unit = buildSystemdUnit({
      nodePath: '/usr/bin/node',
      cliPath: '/home/bob/agy-moyu/scripts/agy-moyu.mjs',
      port: 3847,
      host: '127.0.0.1',
      vaultRoot: '/home/bob/.moyu/vault',
      token: 'linux-secret',
      logFile: '/home/bob/.moyu/logs/hub.log',
      homeDir: '/home/bob',
    });
    assert.match(unit, /\[Unit\]/);
    assert.match(unit, /\[Service\]/);
    assert.match(unit, /ExecStart=\/usr\/bin\/node \/home\/bob\/agy-moyu\/scripts\/agy-moyu\.mjs ui --port 3847 --host 127\.0\.0\.1 --vault-root \/home\/bob\/\.moyu\/vault --token linux-secret/);
    assert.match(unit, /Restart=always/);
    assert.match(unit, /RestartSec=3/);
    assert.match(unit, /Environment="HOME=\/home\/bob"/);
    assert.match(unit, /Environment="PATH=[^"]*\/home\/bob\/\.local\/bin/);
    assert.match(unit, /\[Install\]/);
    assert.match(unit, /WantedBy=default\.target/);

    // Helper parsers
    assert.equal(parseLaunchctlPid('{\n\t"PID" = 4219;\n\t"Label" = "com.moyu.hub";\n}'), 4219);
    assert.equal(parseLaunchctlPid('{\n\t"Label" = "com.moyu.hub";\n}'), null);
    assert.deepEqual(parseSystemctlShow('ActiveState=active\nMainPID=9876\n'), {
      running: true,
      activeState: 'active',
      pid: 9876,
    });
  });

  it('detects macOS Tailscale app binary fallback and parses multi-port tailscale serve status', () => {
    const detected = findTailscaleBinary({
      env: { PATH: '/usr/bin:/bin' },
      platform: 'darwin',
      pathExists: (p) => p === MACOS_TAILSCALE_APP_BIN,
    });
    assert.equal(detected, MACOS_TAILSCALE_APP_BIN);

    const serveText = [
      'https://mac-mini.tail8ad092.ts.net:3847 (tailnet only)',
      '|-- / proxy http://127.0.0.1:3847',
      '',
      'https://mac-mini.tail8ad092.ts.net (tailnet only)',
      '|-- / proxy http://127.0.0.1:8777',
    ].join('\n');
    assert.equal(parseTailscaleServeUrl(serveText, 3847), 'https://mac-mini.tail8ad092.ts.net:3847');
    assert.equal(parseTailscaleServeUrl(serveText, 8777), 'https://mac-mini.tail8ad092.ts.net');
    assert.equal(parseTailscaleServeUrl(serveText, 9999), null);
    assert.equal(parseTailscaleServeUrl('No serve config', 3847), null);
  });

  it('reads tail lines via `moyu service logs`, advertises service in capabilities, and keeps package.json pack-ready', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-service-logs-'));
    try {
      const logPath = path.join(tmp, 'hub.log');
      writeFileSync(logPath, 'line1\nline2\nline3\nline4\n', 'utf8');
      const res = spawnSync(
        process.execPath,
        [cliPath, 'service', 'logs', '--log-file', logPath, '--lines', '2'],
        { encoding: 'utf8' }
      );
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), 'line3\nline4');

      const capRes = spawnSync(process.execPath, [cliPath, 'capabilities', '--json'], { encoding: 'utf8' });
      assert.equal(capRes.status, 0, capRes.stderr);
      const cap = JSON.parse(capRes.stdout);
      assert.deepEqual(cap.commands.service.subcommands, ['install', 'status', 'restart', 'logs', 'uninstall']);

      const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
      assert.equal(pkg.engines.node, '>=20');
      assert.ok(Array.isArray(pkg.files) && pkg.files.includes('scripts/') && pkg.files.includes('packages/moyu-console/'));
      assert.ok(existsSync(path.join(repoRoot, 'LICENSE')));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('detects macOS /Volumes/* external volume paths and resolves staged runtime plist targets', () => {
    assert.equal(isExternalVolumePath('/Volumes/NVMe2T/project/agy-moyu'), true);
    assert.equal(isExternalVolumePath('/Users/alice/project/agy-moyu'), false);

    const extMac = resolveRuntimeStaging({
      platform: 'darwin',
      repoRoot: '/Volumes/NVMe2T/project/agy-moyu',
      homeDir: '/Users/alice',
    });
    assert.equal(extMac.needsStaging, true);
    assert.equal(extMac.runtimeDir, '/Users/alice/.moyu/runtime');
    assert.equal(extMac.cliPath, '/Users/alice/.moyu/runtime/scripts/agy-moyu.mjs');

    const extCustom = resolveRuntimeStaging({
      platform: 'darwin',
      repoRoot: '/Volumes/NVMe2T/project/agy-moyu',
      homeDir: '/Users/alice',
      runtimeDir: '/Users/alice/custom-runtime',
    });
    assert.equal(extCustom.needsStaging, true);
    assert.equal(extCustom.runtimeDir, '/Users/alice/custom-runtime');
    assert.equal(extCustom.cliPath, '/Users/alice/custom-runtime/scripts/agy-moyu.mjs');

    const extLinux = resolveRuntimeStaging({
      platform: 'linux',
      repoRoot: '/Volumes/NVMe2T/project/agy-moyu',
      homeDir: '/home/alice',
    });
    assert.equal(extLinux.needsStaging, false);
    assert.equal(extLinux.runtimeDir, null);

    const forcedStage = resolveRuntimeStaging({
      platform: 'darwin',
      repoRoot: '/Users/alice/project/agy-moyu',
      homeDir: '/Users/alice',
      stageDir: '/tmp/forced-moyu-runtime',
    });
    assert.equal(forcedStage.needsStaging, true);
    assert.equal(forcedStage.runtimeDir, '/tmp/forced-moyu-runtime');
    assert.equal(forcedStage.cliPath, '/tmp/forced-moyu-runtime/scripts/agy-moyu.mjs');

    // CLI --stage-dir + --dry-run previews staged plist path without creating runtimeDir
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-stage-dryrun-'));
    const stageTarget = path.join(tmp, 'runtime');
    const fakeServiceDir = path.join(tmp, 'LaunchAgents');
    try {
      const res = spawnSync(
        process.execPath,
        [
          cliPath,
          'service',
          'install',
          '--stage-dir',
          stageTarget,
          '--service-dir',
          fakeServiceDir,
          '--dry-run',
          '--json',
        ],
        { encoding: 'utf8' }
      );
      assert.equal(res.status, 0, res.stderr || res.stdout);
      const data = JSON.parse(res.stdout);
      assert.equal(data.ok, true);
      assert.equal(data.dryRun, true);
      assert.equal(data.staged, true);
      assert.equal(data.runtimeDir, stageTarget);
      assert.equal(data.cliPath, path.join(stageTarget, 'scripts', 'agy-moyu.mjs'));
      assert.ok(data.content.includes(path.join(stageTarget, 'scripts', 'agy-moyu.mjs')));
      assert.equal(existsSync(stageTarget), false, '--dry-run must not stage runtime copy');
      assert.equal(existsSync(fakeServiceDir), false, '--dry-run must not write service dir');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('stages a clean, self-contained runtime copy into --runtime-dir excluding tests/git/caches and polls hub health', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-runtime-stage-test-'));
    const runtimeDir = path.join(tmp, 'runtime');
    try {
      // Seed a stale file to prove re-sync replaces runtimeDir cleanly
      mkdirSync(runtimeDir, { recursive: true });
      writeFileSync(path.join(runtimeDir, 'STALE_OLD_FILE.txt'), 'stale', 'utf8');

      const staged = stageRuntimeCopy({ repoRoot, runtimeDir, homeDir: tmp });
      assert.equal(staged.runtimeDir, runtimeDir);
      assert.equal(staged.cliPath, path.join(runtimeDir, 'scripts', 'agy-moyu.mjs'));

      // Stale files purged; required runtime assets present
      assert.equal(existsSync(path.join(runtimeDir, 'STALE_OLD_FILE.txt')), false);
      assert.equal(existsSync(path.join(runtimeDir, RUNTIME_META_FILE)), true);
      const runtimeMeta = JSON.parse(readFileSync(path.join(runtimeDir, RUNTIME_META_FILE), 'utf8'));
      assert.equal(runtimeMeta.stagedFrom, repoRoot);
      assert.match(runtimeMeta.currentSha, /^[0-9a-f]{7}$/i);
      assert.ok(runtimeMeta.branch && runtimeMeta.branch.length > 0);
      assert.ok(!Number.isNaN(Date.parse(runtimeMeta.stagedAt)));
      assert.equal(staged.meta?.currentSha, runtimeMeta.currentSha);
      assert.equal(existsSync(path.join(runtimeDir, 'package.json')), true);
      assert.equal(existsSync(path.join(runtimeDir, 'registry.json')), true);
      assert.equal(existsSync(path.join(runtimeDir, 'scripts', 'agy-moyu.mjs')), true);
      assert.equal(existsSync(path.join(runtimeDir, 'packages', 'moyu-console', 'server.mjs')), true);
      assert.equal(existsSync(path.join(runtimeDir, 'packages', 'moyu-console', 'public', 'manifest.webmanifest')), true);
      assert.equal(existsSync(path.join(runtimeDir, 'plugins', 'pstack', 'plugin.json')), true);
      assert.equal(existsSync(path.join(runtimeDir, 'plugins', 'pele', 'dist', 'render.mjs')), true);
      assert.equal(existsSync(path.join(runtimeDir, 'plugins', 'focus', 'plugin.json')), true);
      // Principle skill with "test" in slug must NOT be excluded
      assert.equal(
        existsSync(path.join(runtimeDir, 'plugins', 'pstack', 'skills', 'principle-test-behavior-not-implementation', 'SKILL.md')),
        true
      );

      // Excluded dirs & test files must NOT be copied
      assert.equal(existsSync(path.join(runtimeDir, '.git')), false);
      assert.equal(existsSync(path.join(runtimeDir, 'scripts', 'test')), false);
      assert.equal(existsSync(path.join(runtimeDir, 'packages', 'moyu-console', 'test')), false);
      assert.equal(existsSync(path.join(runtimeDir, 'plugins', 'pele', 'test')), false);
      assert.equal(existsSync(path.join(runtimeDir, 'plugins', 'pstack', 'sidecars', 'studio', 'test')), false);
      assert.equal(existsSync(path.join(runtimeDir, 'plugins', 'pstack', 'skills', 'topic-research', 'test')), false);
      assert.equal(
        existsSync(path.join(runtimeDir, 'plugins', 'pstack', 'skills', 'poteto-mode', 'scripts', 'watch-pr', 'cli.test.ts')),
        false
      );

      // Staged CLI executes cleanly as a standalone copy
      const capRes = spawnSync(process.execPath, [staged.cliPath, 'capabilities', '--json'], {
        encoding: 'utf8',
      });
      assert.equal(capRes.status, 0, capRes.stderr || capRes.stdout);
      const cap = JSON.parse(capRes.stdout);
      assert.equal(cap.runtime.web_console, true);
      assert.equal(cap.runtime.pele_headless, true);

      // waitForHubHealth confirms live Hub responds 200 and returns false on closed port
      const hub = await createConsoleServer({
        vaultRoot: path.join(tmp, 'vault'),
        repoRoot: runtimeDir,
        port: 0,
        host: '127.0.0.1',
        watch: false,
      });
      try {
        assert.equal(await waitForHubHealth(hub.port, '127.0.0.1', { timeoutMs: 1500 }), true);
      } finally {
        await hub.close();
      }
      assert.equal(await waitForHubHealth(hub.port, '127.0.0.1', { timeoutMs: 200, intervalMs: 50 }), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('moyu self-serving playbook CLI, recall next guidance, connect/disconnect/status & install.sh', () => {
  it('lists all 26 playbooks offline with metadata + next, and gets raw Markdown, --json (+ mermaid), and Error-as-Hint', () => {
    // Even with an unreachable MOYU_REMOTE, `moyu playbook` must work 100% locally offline!
    const offlineEnv = { ...process.env, MOYU_REMOTE: 'http://127.0.0.1:1' };

    const listRes = spawnSync(process.execPath, [cliPath, 'playbook', 'list', '--json'], {
      encoding: 'utf8',
      env: offlineEnv,
    });
    assert.equal(listRes.status, 0, listRes.stderr || listRes.stdout);
    const listJson = JSON.parse(listRes.stdout);
    assert.equal(listJson.ok, true);
    assert.equal(listJson.count, 26);
    assert.equal(listJson.playbooks.length, 26);
    assert.match(listJson.next, /moyu playbook get <name>/);

    const qg = listJson.playbooks.find((p) => p.name === 'question-graph');
    assert.ok(qg, 'Expected question-graph in playbook list');
    assert.equal(qg.command, 'moyu playbook get question-graph');
    assert.ok(qg.title && qg.summary && qg.category);

    // Filter via --query and --text
    const textRes = spawnSync(
      process.execPath,
      [cliPath, 'playbook', 'list', '--query', 'question-graph', '--text'],
      { encoding: 'utf8', env: offlineEnv }
    );
    assert.equal(textRes.status, 0, textRes.stderr);
    assert.match(textRes.stdout, /question-graph/);
    assert.match(textRes.stdout, /Next:/);

    // Default `moyu playbook get question-graph` emits clean raw Markdown directly
    const rawRes = spawnSync(process.execPath, [cliPath, 'playbook', 'get', 'question-graph'], {
      encoding: 'utf8',
      env: offlineEnv,
    });
    assert.equal(rawRes.status, 0, rawRes.stderr);
    assert.match(rawRes.stdout, /^#{1,3}\s+Question graph/i);
    assert.match(rawRes.stdout, /qgraph/i);

    // `--json` emits metadata + markdown + mermaid + next
    const jsonRes = spawnSync(process.execPath, [cliPath, 'playbook', 'get', 'question-graph', '--json'], {
      encoding: 'utf8',
      env: offlineEnv,
    });
    assert.equal(jsonRes.status, 0, jsonRes.stderr || jsonRes.stdout);
    const getJson = JSON.parse(jsonRes.stdout);
    assert.equal(getJson.ok, true);
    assert.equal(getJson.name, 'question-graph');
    assert.equal(getJson.command, 'moyu playbook get question-graph');
    assert.ok(getJson.markdown.length > 200);
    assert.match(getJson.mermaid, /^flowchart TD/);
    assert.ok(typeof getJson.next === 'string' && getJson.next.length > 10);

    // Traversal and unknown names return Error-as-Hint with exit code 1
    for (const badName of ['../etc/passwd', 'bug-fix.md', 'nonexistent-playbook-xyz']) {
      const badRes = spawnSync(process.execPath, [cliPath, 'playbook', 'get', badName], {
        encoding: 'utf8',
        env: offlineEnv,
      });
      assert.equal(badRes.status, 1, `Expected exit code 1 for ${badName}`);
      const badJson = JSON.parse(badRes.stdout);
      assert.equal(badJson.ok, false);
      assert.equal(badJson.fix, 'moyu playbook list');
    }
  });

  it('emits actionable next guidance in moyu recall for both hit and miss cases', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-recall-next-'));
    try {
      const vaultRoot = path.join(tmp, 'vault');
      const v1 = path.join(vaultRoot, 'kv-cache');
      mkdirSync(v1, { recursive: true });
      writeFileSync(path.join(v1, 'graph.mmd'), 'flowchart TD\n  Q0(("KV Cache 压缩方案"))\n', 'utf8');
      writeFileSync(
        path.join(v1, 'nodes.jsonl'),
        JSON.stringify({
          id: 'Q0',
          question: 'KV Cache 压缩方案',
          role: 'center',
          status: 'verified',
          answer_gist: 'FP8 量化可将显存占用减半且精度损失低于 1%。',
          evidence_ids: ['E01'],
        }) + '\n',
        'utf8'
      );

      const isolatedEnv = { ...process.env, MOYU_CORPUS_ROOT: '' };

      // Hit case -> next includes top hit drill_down AND fallback moyu search
      const hitRes = spawnSync(
        process.execPath,
        [cliPath, 'recall', 'KV Cache', '--vault-root', vaultRoot],
        { encoding: 'utf8', env: isolatedEnv }
      );
      assert.equal(hitRes.status, 0, hitRes.stderr || hitRes.stdout);
      const hitJson = JSON.parse(hitRes.stdout);
      assert.equal(hitJson.ok, true);
      assert.ok(hitJson.hits.length >= 1);
      assert.ok(hitJson.next.includes(hitJson.hits[0].drill_down), `Expected next to include drill_down: ${hitJson.next}`);
      assert.match(hitJson.next, /moyu search --objective/);

      // Miss case (existing vaultRoot, 0 hits) -> next points to moyu search AND moyu playbook get question-graph
      const missRes = spawnSync(
        process.execPath,
        [cliPath, 'recall', 'quantum-blockchain-unicorn-xyz', '--vault-root', vaultRoot],
        { encoding: 'utf8', env: isolatedEnv }
      );
      assert.equal(missRes.status, 0, missRes.stderr || missRes.stdout);
      const missJson = JSON.parse(missRes.stdout);
      assert.equal(missJson.ok, true);
      assert.equal(missJson.total_hits, 0);
      assert.match(missJson.next, /moyu search --objective/);
      assert.match(missJson.next, /moyu playbook get question-graph/);

      // Missing vaultRoot -> also emits next guidance
      const emptyRes = spawnSync(
        process.execPath,
        [cliPath, 'recall', 'anything', '--vault-root', path.join(tmp, 'does-not-exist')],
        { encoding: 'utf8', env: isolatedEnv }
      );
      assert.equal(emptyRes.status, 0, emptyRes.stderr || emptyRes.stdout);
      const emptyJson = JSON.parse(emptyRes.stdout);
      assert.equal(emptyJson.ok, true);
      assert.match(emptyJson.next, /moyu search --objective/);
      assert.match(emptyJson.next, /moyu playbook get question-graph/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('toggles local vs remote mode via moyu connect / status / disconnect using isolated MOYU_CONFIG_FILE', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-connect-test-'));
    let hub = null;
    try {
      const cfgFile = path.join(tmp, 'config.json');
      writeFileSync(cfgFile, JSON.stringify({ customFlag: 'preserve-me' }, null, 2) + '\n', 'utf8');
      const env = { ...process.env, MOYU_CONFIG_FILE: cfgFile, MOYU_REMOTE: '', MOYU_HUB_TOKEN: '' };

      // 1. Initial status is local
      const st0 = spawnSync(process.execPath, [cliPath, 'status', '--json'], { encoding: 'utf8', env });
      assert.equal(st0.status, 0, st0.stderr || st0.stdout);
      const st0Json = JSON.parse(st0.stdout);
      assert.equal(st0Json.ok, true);
      assert.equal(st0Json.mode, 'local');
      assert.equal(st0Json.remote, null);
      assert.equal(st0Json.configFile, cfgFile);
      assert.ok(st0Json.defaultVaultRoot);

      // 2. Connect with --no-verify persists remote + token while preserving unrelated keys
      const conn1 = spawnSync(
        process.execPath,
        [cliPath, 'connect', 'https://mac-mini.tail8ad092.ts.net:3847/', '--token', 'tok-abc', '--no-verify', '--json'],
        { encoding: 'utf8', env }
      );
      assert.equal(conn1.status, 0, conn1.stderr || conn1.stdout);
      const conn1Json = JSON.parse(conn1.stdout);
      assert.equal(conn1Json.ok, true);
      assert.equal(conn1Json.mode, 'remote');
      assert.equal(conn1Json.remote, 'https://mac-mini.tail8ad092.ts.net:3847');
      assert.equal(conn1Json.configFile, cfgFile);
      assert.ok(conn1Json.next);

      const saved = JSON.parse(readFileSync(cfgFile, 'utf8'));
      assert.equal(saved.customFlag, 'preserve-me');
      assert.equal(saved.remote, 'https://mac-mini.tail8ad092.ts.net:3847');
      assert.equal(saved.token, 'tok-abc');

      // 3. `moyu status --json` and `moyu connect --status --json` report remote mode
      for (const args of [['status', '--json'], ['connect', '--status', '--json']]) {
        const st1 = spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', env });
        assert.equal(st1.status, 0, st1.stderr || st1.stdout);
        const st1Json = JSON.parse(st1.stdout);
        assert.equal(st1Json.mode, 'remote');
        assert.equal(st1Json.remote, 'https://mac-mini.tail8ad092.ts.net:3847');
        assert.equal(st1Json.tokenConfigured, true);
      }

      // 4. Live verification probe against an ephemeral local Hub succeeds with healthy: true
      hub = await createConsoleServer({
        vaultRoot: path.join(tmp, 'hub-vault'),
        peleDataDir: path.join(tmp, 'pele-data'),
        repoRoot,
        port: 0,
        host: '127.0.0.1',
        watch: false,
      });
      const liveConn = await new Promise((resolve) => {
        execFile(process.execPath, [cliPath, 'connect', hub.url, '--json'], { encoding: 'utf8', env }, (err, stdout, stderr) => {
          resolve({
            status: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
            stdout: stdout || '',
            stderr: stderr || '',
          });
        });
      });
      assert.equal(liveConn.status, 0, liveConn.stderr || liveConn.stdout);
      const liveJson = JSON.parse(liveConn.stdout);
      assert.equal(liveJson.ok, true);
      assert.equal(liveJson.healthy, true);
      assert.equal(liveJson.remote, hub.url);

      // 5. Unreachable Hub fails cleanly without --force
      const deadConn = spawnSync(
        process.execPath,
        [cliPath, 'connect', 'http://127.0.0.1:1', '--json'],
        { encoding: 'utf8', env }
      );
      assert.equal(deadConn.status, 1);
      const deadJson = JSON.parse(deadConn.stdout);
      assert.equal(deadJson.ok, false);
      assert.equal(deadJson.healthy, false);
      assert.ok(deadJson.fix);

      // 6. Disconnect removes remote (and token when --clear-token), preserving unrelated keys
      const disc = spawnSync(
        process.execPath,
        [cliPath, 'disconnect', '--clear-token', '--json'],
        { encoding: 'utf8', env }
      );
      assert.equal(disc.status, 0, disc.stderr || disc.stdout);
      const discJson = JSON.parse(disc.stdout);
      assert.equal(discJson.ok, true);
      assert.equal(discJson.mode, 'local');
      assert.equal(discJson.tokenCleared, true);

      const afterDisc = JSON.parse(readFileSync(cfgFile, 'utf8'));
      assert.equal(afterDisc.customFlag, 'preserve-me');
      assert.equal('remote' in afterDisc, false);
      assert.equal('token' in afterDisc, false);
    } finally {
      if (hub) await hub.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('install.sh passes POSIX sh -n syntax check and links local checkout cleanly into isolated bin dir', () => {
    const installScript = path.join(repoRoot, 'install.sh');
    const syntax = spawnSync('sh', ['-n', installScript], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr || syntax.stdout);

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-install-sh-test-'));
    try {
      const homeDir = path.join(tmp, 'home');
      const binDir = path.join(tmp, 'bin');
      const moyuHome = path.join(tmp, 'moyu-home');
      const svcDir = path.join(tmp, 'services');
      mkdirSync(homeDir, { recursive: true });
      const env = {
        ...process.env,
        HOME: homeDir,
        AGY_MOYU_BIN_DIR: binDir,
        MOYU_HOME: moyuHome,
        MOYU_UPDATER_SERVICE_DIR: svcDir,
      };
      delete env.MOYU_CONFIG_FILE;
      delete env.MOYU_INSTALL_AUTO_UPDATE;
      delete env.MOYU_UPDATE_INTERVAL;

      const run = spawnSync('sh', [installScript], {
        encoding: 'utf8',
        env,
      });
      assert.equal(run.status, 0, run.stderr || run.stdout);
      assert.equal(lstatSync(path.join(binDir, 'moyu')).isSymbolicLink(), true);
      assert.equal(lstatSync(path.join(binDir, 'agy-moyu')).isSymbolicLink(), true);
      assert.equal(readlinkSync(path.join(binDir, 'moyu')), path.join(repoRoot, 'scripts', 'agy-moyu.mjs'));
      assert.match(run.stdout, /moyu help --agent/);
      assert.match(run.stdout, /moyu connect/);
      assert.match(run.stdout, /moyu service install --tailscale/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('moyu safe auto-update kernel, OS daemon & CLI background hook', () => {
  const git = (args, cwd) => {
    const res = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
    return String(res.stdout || '').trim();
  };

  it('runs full bare-git-remote lifecycle: up-to-date, check/behind, ff-only update, dirty/non-main/local-ahead guards, smoke rollback, service restart rollback & lock handling', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-updater-e2e-'));
    const bareRemote = path.join(tmp, 'remote.git');
    const clientRepo = path.join(tmp, 'client-repo');
    const authorRepo = path.join(tmp, 'author-repo');
    const nonGitDir = path.join(tmp, 'not-git');
    const homeDir = path.join(tmp, 'home');
    const moyuHome = path.join(tmp, 'moyu-home');
    const svcDir = path.join(tmp, 'LaunchAgents');

    try {
      mkdirSync(nonGitDir, { recursive: true });
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(moyuHome, { recursive: true });

      const configPath = path.join(moyuHome, 'config.json');
      writeFileSync(
        configPath,
        JSON.stringify({ remote: 'https://hub.example:3847', token: 'keep-secret', vaultRoot: '/custom/vault' }, null, 2) + '\n',
        'utf8'
      );

      const env = {
        ...process.env,
        HOME: homeDir,
        MOYU_HOME: moyuHome,
        MOYU_AUTO_UPDATE: '0',
        MOYU_REMOTE: '',
        MOYU_HUB_TOKEN: '',
        MOYU_SERVICE_DIR: svcDir,
      };
      delete env.MOYU_CONFIG_FILE;

      // Setup bare remote + initial healthy commit
      git(['init', '--bare', '-b', 'main', bareRemote], tmp);
      git(['clone', bareRemote, clientRepo], tmp);
      git(['config', 'user.name', 'tester'], clientRepo);
      git(['config', 'user.email', 'tester@example.com'], clientRepo);

      mkdirSync(path.join(clientRepo, 'scripts'), { recursive: true });
      writeFileSync(
        path.join(clientRepo, 'scripts', 'agy-moyu.mjs'),
        `const args = process.argv.slice(2);\nif (args[0] === 'capabilities') {\n  console.log(JSON.stringify({ ok: true, name: 'moyu', v: 1 }));\n}\n`,
        'utf8'
      );
      git(['add', '-A'], clientRepo);
      git(['commit', '-m', 'chore: initial cli'], clientRepo);
      git(['push', '-u', 'origin', 'main'], clientRepo);

      git(['clone', bareRemote, authorRepo], tmp);
      git(['config', 'user.name', 'author'], authorRepo);
      git(['config', 'user.email', 'author@example.com'], authorRepo);

      const statePath = path.join(moyuHome, 'update-state.json');
      const logPath = path.join(moyuHome, 'logs', 'updater.log');
      const lockPath = path.join(moyuHome, 'update.lock');

      // 1. Non-git dir -> skipped-not-git with npm reinstall fix hint
      const notGit = await runSafeUpdate({ repoRoot: nonGitDir, env, homeDir, serviceDir: svcDir, noRestart: true });
      assert.equal(notGit.ok, true);
      assert.equal(notGit.status, 'skipped-not-git');
      assert.match(notGit.fix, /npm i -g github:xianxianxianyu\/agy-moyu/);

      // 2. Clean repo up-to-date
      const up = await runSafeUpdate({ repoRoot: clientRepo, force: true, env, homeDir, serviceDir: svcDir, noRestart: true });
      assert.equal(up.ok, true);
      assert.equal(up.status, 'up-to-date');
      assert.equal(existsSync(statePath), true);
      assert.equal(existsSync(logPath), true);
      assert.equal(existsSync(lockPath), false, 'lock must always be released');

      // 3. Author pushes healthy v2 commit -> checkOnly detects behind, background throttles, force applies ff-only update
      writeFileSync(
        path.join(authorRepo, 'scripts', 'agy-moyu.mjs'),
        `const args = process.argv.slice(2);\nif (args[0] === 'capabilities') {\n  console.log(JSON.stringify({ ok: true, name: 'moyu', v: 2 }));\n}\n`,
        'utf8'
      );
      git(['add', '-A'], authorRepo);
      git(['commit', '-m', 'feat: v2'], authorRepo);
      git(['push', 'origin', 'main'], authorRepo);

      const shaBeforeV2 = git(['rev-parse', '--short=7', 'HEAD'], clientRepo);
      const checkBehind = await runSafeUpdate({
        repoRoot: clientRepo,
        checkOnly: true,
        force: true,
        env,
        homeDir,
        serviceDir: svcDir,
        noRestart: true,
      });
      assert.equal(checkBehind.ok, true);
      assert.equal(checkBehind.status, 'behind');
      assert.equal(checkBehind.behind, 1);
      assert.equal(checkBehind.commits.length, 1);
      assert.equal(git(['rev-parse', '--short=7', 'HEAD'], clientRepo), shaBeforeV2, 'checkOnly must not advance HEAD');

      // Immediate background call within cooldown window throttles without network or pull
      const throttled = await runSafeUpdate({
        repoRoot: clientRepo,
        background: true,
        env,
        homeDir,
        serviceDir: svcDir,
        noRestart: true,
      });
      assert.equal(throttled.ok, true);
      assert.equal(throttled.status, 'throttled');
      assert.equal(throttled.throttled, true);

      // Apply v2
      const applied = await runSafeUpdate({
        repoRoot: clientRepo,
        force: true,
        env,
        homeDir,
        serviceDir: svcDir,
        noRestart: true,
      });
      assert.equal(applied.ok, true);
      assert.equal(applied.status, 'updated');
      assert.equal(applied.previousSha, shaBeforeV2);
      assert.notEqual(applied.currentSha, shaBeforeV2);
      assert.equal(applied.serviceRestarted, false);

      const savedState = JSON.parse(readFileSync(statePath, 'utf8'));
      assert.equal(savedState.lastStatus, 'updated');
      assert.ok(savedState.lastUpdatedAt);
      assert.equal(savedState.currentSha, applied.currentSha);

      // Unrelated keys in config.json remain untouched
      const cfgAfter = JSON.parse(readFileSync(configPath, 'utf8'));
      assert.equal(cfgAfter.remote, 'https://hub.example:3847');
      assert.equal(cfgAfter.token, 'keep-secret');
      assert.equal(cfgAfter.vaultRoot, '/custom/vault');

      // 4. Dirty worktree -> skipped-dirty
      writeFileSync(path.join(clientRepo, 'dirty.tmp'), 'dirty\n', 'utf8');
      const dirtyRes = await runSafeUpdate({ repoRoot: clientRepo, force: true, env, homeDir, serviceDir: svcDir, noRestart: true });
      assert.equal(dirtyRes.ok, true);
      assert.equal(dirtyRes.status, 'skipped-dirty');
      rmSync(path.join(clientRepo, 'dirty.tmp'));

      // 5. Non-main branch -> skipped-non-main
      git(['checkout', '-b', 'feat/side'], clientRepo);
      const nonMain = await runSafeUpdate({ repoRoot: clientRepo, force: true, env, homeDir, serviceDir: svcDir, noRestart: true });
      assert.equal(nonMain.ok, true);
      assert.equal(nonMain.status, 'skipped-non-main');
      assert.equal(nonMain.branch, 'feat/side');
      git(['checkout', 'main'], clientRepo);

      // 6. Local-ahead commit -> skipped-local-ahead (never resets local commit)
      writeFileSync(path.join(clientRepo, 'local-only.txt'), 'local\n', 'utf8');
      git(['add', '-A'], clientRepo);
      git(['commit', '-m', 'local wip'], clientRepo);
      const localAheadSha = git(['rev-parse', '--short=7', 'HEAD'], clientRepo);
      const aheadRes = await runSafeUpdate({ repoRoot: clientRepo, force: true, env, homeDir, serviceDir: svcDir, noRestart: true });
      assert.equal(aheadRes.ok, true);
      assert.equal(aheadRes.status, 'skipped-local-ahead');
      assert.equal(aheadRes.ahead, 1);
      assert.equal(git(['rev-parse', '--short=7', 'HEAD'], clientRepo), localAheadSha);
      git(['reset', '--hard', 'origin/main'], clientRepo);

      // 7. Broken remote commit fails smoke test -> automatically rolls back via git reset --hard <prevSha>
      const healthySha = git(['rev-parse', '--short=7', 'HEAD'], clientRepo);
      writeFileSync(
        path.join(authorRepo, 'scripts', 'agy-moyu.mjs'),
        `console.error('broken release'); process.exit(1);\n`,
        'utf8'
      );
      git(['add', '-A'], authorRepo);
      git(['commit', '-m', 'chore: broken commit'], authorRepo);
      git(['push', 'origin', 'main'], authorRepo);

      const smokeFail = await runSafeUpdate({ repoRoot: clientRepo, force: true, env, homeDir, serviceDir: svcDir, noRestart: true });
      assert.equal(smokeFail.ok, false);
      assert.equal(smokeFail.status, 'rolled-back');
      assert.equal(smokeFail.previousSha, healthySha);
      assert.equal(smokeFail.currentSha, healthySha);
      assert.equal(git(['rev-parse', '--short=7', 'HEAD'], clientRepo), healthySha, 'HEAD must be reset to pre-update SHA');

      const rbState = JSON.parse(readFileSync(statePath, 'utf8'));
      assert.equal(rbState.lastStatus, 'rolled-back');
      assert.equal(rbState.currentSha, healthySha);
      assert.match(rbState.lastError, /smoke test/i);

      // 8. Healthy v3 commit + Hub service running: unhealthy restart triggers rollback + second restart; healthy restart succeeds
      writeFileSync(
        path.join(authorRepo, 'scripts', 'agy-moyu.mjs'),
        `const args = process.argv.slice(2);\nif (args[0] === 'capabilities') {\n  console.log(JSON.stringify({ ok: true, name: 'moyu', v: 3 }));\n}\n`,
        'utf8'
      );
      git(['add', '-A'], authorRepo);
      git(['commit', '-m', 'feat: v3'], authorRepo);
      git(['push', 'origin', 'main'], authorRepo);

      let unhealthyCalls = 0;
      const unhealthySvcOps = {
        async status() {
          return { installed: true, running: true };
        },
        async restart() {
          unhealthyCalls += 1;
          if (unhealthyCalls === 1) {
            return { ok: true, restarted: true, healthy: false, error: '/api/vaults returned 503' };
          }
          return { ok: true, restarted: true, healthy: true };
        },
      };
      const svcRb = await runSafeUpdate({
        repoRoot: clientRepo,
        force: true,
        env,
        homeDir,
        serviceDir: svcDir,
        serviceOps: unhealthySvcOps,
      });
      assert.equal(svcRb.ok, false);
      assert.equal(svcRb.status, 'rolled-back');
      assert.equal(unhealthyCalls, 2, 'must restart once after pull, then restart again after rollback');
      assert.equal(git(['rev-parse', '--short=7', 'HEAD'], clientRepo), healthySha);

      let healthyCalls = 0;
      const healthySvcOps = {
        async status() {
          return { installed: true, running: true };
        },
        async restart() {
          healthyCalls += 1;
          return { ok: true, restarted: true, healthy: true };
        },
      };
      const svcOk = await runSafeUpdate({
        repoRoot: clientRepo,
        force: true,
        env,
        homeDir,
        serviceDir: svcDir,
        serviceOps: healthySvcOps,
      });
      assert.equal(svcOk.ok, true);
      assert.equal(svcOk.status, 'updated');
      assert.equal(svcOk.serviceRestarted, true);
      assert.equal(healthyCalls, 1);

      // 9. Lock contention + stale lock recovery
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
        'utf8'
      );
      const lockedRes = await runSafeUpdate({ repoRoot: clientRepo, force: true, env, homeDir, serviceDir: svcDir, noRestart: true });
      assert.equal(lockedRes.ok, true);
      assert.equal(lockedRes.status, 'locked');
      rmSync(lockPath, { force: true });

      // Stale lock (dead pid + >15m age) is automatically recovered and released
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: 999999, startedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString() }),
        'utf8'
      );
      const recoveredLock = acquireUpdateLock(lockPath);
      assert.equal(recoveredLock.acquired, true);
      recoveredLock.release();
      assert.equal(existsSync(lockPath), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('generates macOS LaunchAgent / Linux systemd periodic updater configs and runs auto enable/status/logs/disable without touching host LaunchAgents', () => {
    assert.equal(parseIntervalSeconds('30m').intervalSec, 1800);
    assert.equal(parseIntervalSeconds('6h').intervalSec, 21600);
    assert.equal(parseIntervalSeconds('24h').intervalSec, 86400);
    assert.equal(parseIntervalSeconds('3600').intervalSec, 3600);
    assert.equal(parseIntervalSeconds('10s').ok, false);
    assert.equal(parseIntervalSeconds('invalid').ok, false);

    const plist = buildUpdaterLaunchAgentPlist({
      nodePath: '/opt/homebrew/bin/node',
      cliPath: '/Users/alice/.moyu/repo/scripts/agy-moyu.mjs',
      intervalSec: 21600,
      logFile: '/Users/alice/.moyu/logs/updater.log',
      moyuHome: '/Users/alice/.moyu',
      homeDir: '/Users/alice',
    });
    assert.match(plist, new RegExp(`<string>${UPDATER_LAUNCHD_LABEL}</string>`));
    assert.match(plist, /<key>StartInterval<\/key>\s*<integer>21600<\/integer>/);
    assert.match(plist, /<key>MOYU_HOME<\/key>\s*<string>\/Users\/alice\/\.moyu<\/string>/);
    assert.match(plist, /<string>update<\/string>\s*<string>--background<\/string>/);

    const unit = buildUpdaterSystemdService({
      nodePath: '/usr/bin/node',
      cliPath: '/home/bob/.moyu/repo/scripts/agy-moyu.mjs',
      logFile: '/home/bob/.moyu/logs/updater.log',
      moyuHome: '/home/bob/.moyu',
      homeDir: '/home/bob',
    });
    assert.match(unit, /Type=oneshot/);
    assert.match(unit, /ExecStart=\/usr\/bin\/node \/home\/bob\/\.moyu\/repo\/scripts\/agy-moyu\.mjs update --background/);
    assert.match(unit, /Environment="MOYU_HOME=\/home\/bob\/\.moyu"/);

    const timer = buildUpdaterSystemdTimer({ intervalSec: 21600 });
    assert.match(timer, /OnBootSec=5min/);
    assert.match(timer, /OnUnitActiveSec=21600s/);
    assert.match(timer, /Persistent=true/);
    assert.match(timer, new RegExp(`Unit=${UPDATER_SYSTEMD_SERVICE}`));
    assert.match(timer, /WantedBy=timers\.target/);

    assert.match(buildTccWarning('darwin', '/Volumes/NVMe2T/project/agy-moyu') || '', /TCC/);
    assert.equal(buildTccWarning('darwin', '/Users/alice/.moyu/repo'), null);

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-updater-auto-'));
    const homeDir = path.join(tmp, 'home');
    const moyuHome = path.join(tmp, 'moyu-home');
    const svcDir = path.join(tmp, 'services');
    try {
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(moyuHome, { recursive: true });
      const configPath = path.join(moyuHome, 'config.json');
      writeFileSync(configPath, JSON.stringify({ remote: 'https://keep.example' }, null, 2) + '\n', 'utf8');

      const env = { ...process.env, HOME: homeDir, MOYU_HOME: moyuHome };
      delete env.MOYU_CONFIG_FILE;

      // 1. --dry-run writes nothing
      const dryRes = spawnSync(
        process.execPath,
        [cliPath, 'update', 'auto', 'enable', '--interval', '6h', '--service-dir', svcDir, '--dry-run', '--json'],
        { encoding: 'utf8', env }
      );
      assert.equal(dryRes.status, 0, dryRes.stderr || dryRes.stdout);
      const dryJson = JSON.parse(dryRes.stdout);
      assert.equal(dryJson.ok, true);
      assert.equal(dryJson.dryRun, true);
      assert.equal(dryJson.intervalSec, 21600);
      assert.equal(existsSync(svcDir), false);

      // 2. Real isolated enable writes plist / unit+timer into svcDir without calling host launchctl
      const enRes = spawnSync(
        process.execPath,
        [cliPath, 'update', 'auto', 'enable', '--interval', '1h', '--service-dir', svcDir, '--json'],
        { encoding: 'utf8', env }
      );
      assert.equal(enRes.status, 0, enRes.stderr || enRes.stdout);
      const enJson = JSON.parse(enRes.stdout);
      assert.equal(enJson.ok, true);
      assert.equal(enJson.enabled, true);
      assert.equal(enJson.daemonInstalled, true);
      assert.equal(enJson.osLoadSkipped, true);
      assert.equal(existsSync(enJson.servicePath), true);
      if (process.platform === 'darwin') {
        assert.equal(path.basename(enJson.servicePath), `${UPDATER_LAUNCHD_LABEL}.plist`);
      } else {
        assert.equal(path.basename(enJson.timerPath), UPDATER_SYSTEMD_TIMER);
        assert.equal(existsSync(enJson.timerPath), true);
      }

      // 3. status reports daemonInstalled: true
      const stRes = spawnSync(
        process.execPath,
        [cliPath, 'update', 'auto', 'status', '--service-dir', svcDir, '--json'],
        { encoding: 'utf8', env }
      );
      assert.equal(stRes.status, 0, stRes.stderr || stRes.stdout);
      const stJson = JSON.parse(stRes.stdout);
      assert.equal(stJson.ok, true);
      assert.equal(stJson.daemonInstalled, true);
      assert.equal(stJson.enabled, true);
      assert.equal(stJson.intervalSec, 3600);

      // 4. logs tails $MOYU_HOME/logs/updater.log
      mkdirSync(path.join(moyuHome, 'logs'), { recursive: true });
      writeFileSync(path.join(moyuHome, 'logs', 'updater.log'), '[2026-12-13T00:00:00Z] [INFO] line-a\n[2026-12-13T00:01:00Z] [INFO] line-b\n', 'utf8');
      const logsRes = spawnSync(
        process.execPath,
        [cliPath, 'update', 'auto', 'logs', '--lines', '1'],
        { encoding: 'utf8', env }
      );
      assert.equal(logsRes.status, 0, logsRes.stderr);
      assert.equal(logsRes.stdout.trim(), '[2026-12-13T00:01:00Z] [INFO] line-b');

      // 5. disable removes files and sets enabled: false while preserving unrelated config
      const disRes = spawnSync(
        process.execPath,
        [cliPath, 'update', 'auto', 'disable', '--service-dir', svcDir, '--json'],
        { encoding: 'utf8', env }
      );
      assert.equal(disRes.status, 0, disRes.stderr || disRes.stdout);
      const disJson = JSON.parse(disRes.stdout);
      assert.equal(disJson.ok, true);
      assert.equal(disJson.enabled, false);
      assert.equal(disJson.removed, true);
      assert.equal(existsSync(enJson.servicePath), false);

      const savedCfg = JSON.parse(readFileSync(configPath, 'utf8'));
      assert.equal(savedCfg.remote, 'https://keep.example');
      assert.equal(savedCfg.autoUpdate.enabled, false);
      assert.equal(savedCfg.autoUpdate.intervalSec, 3600);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('evaluates zero-latency background throttle rules and surfaces updater info in status, capabilities & help --agent', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-updater-bg-'));
    const homeDir = path.join(tmp, 'home');
    const moyuHome = path.join(tmp, 'moyu-home');
    try {
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(moyuHome, { recursive: true });

      const cleanEnv = { ...process.env, HOME: homeDir, MOYU_HOME: moyuHome };
      delete cleanEnv.MOYU_AUTO_UPDATE;
      delete cleanEnv.MOYU_NO_AUTO_UPDATE;
      delete cleanEnv.CI;
      delete cleanEnv.NODE_TEST_CONTEXT;
      delete cleanEnv.MOYU_CONFIG_FILE;

      // Eligible by default for foreground agent commands
      assert.equal(shouldTriggerBackgroundUpdate('recall', { env: cleanEnv }).trigger, true);
      assert.equal(shouldTriggerBackgroundUpdate('search', { env: cleanEnv }).trigger, true);
      assert.equal(shouldTriggerBackgroundUpdate('qgraph', { env: cleanEnv }).trigger, true);
      assert.equal(shouldTriggerBackgroundUpdate('pele', { env: cleanEnv }).trigger, true);
      assert.equal(shouldTriggerBackgroundUpdate('playbook', { env: cleanEnv }).trigger, true);

      // Blocked by env flags, CI, test context, and skip commands
      assert.equal(shouldTriggerBackgroundUpdate('recall', { env: { ...cleanEnv, MOYU_AUTO_UPDATE: '0' } }).reason, 'env-disabled');
      assert.equal(shouldTriggerBackgroundUpdate('recall', { env: { ...cleanEnv, MOYU_NO_AUTO_UPDATE: '1' } }).reason, 'env-disabled');
      assert.equal(shouldTriggerBackgroundUpdate('recall', { env: { ...cleanEnv, CI: 'true' } }).reason, 'ci');
      assert.equal(shouldTriggerBackgroundUpdate('recall', { env: { ...cleanEnv, NODE_TEST_CONTEXT: 'child-v8' } }).reason, 'test-context');
      for (const skip of ['update', 'check', 'release', 'help', 'capabilities', 'service', 'doctor', 'test', 'install']) {
        assert.equal(shouldTriggerBackgroundUpdate(skip, { env: cleanEnv }).reason, 'skip-command');
      }

      // Blocked by fresh lock
      writeFileSync(
        path.join(moyuHome, 'update.lock'),
        JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
        'utf8'
      );
      assert.equal(shouldTriggerBackgroundUpdate('recall', { env: cleanEnv }).reason, 'locked');
      rmSync(path.join(moyuHome, 'update.lock'), { force: true });

      // Blocked by cooldown window, allowed after interval expires
      const nowMs = Date.now();
      writeFileSync(
        path.join(moyuHome, 'update-state.json'),
        JSON.stringify({ lastCheckAt: new Date(nowMs - 10 * 60 * 1000).toISOString() }),
        'utf8'
      );
      assert.equal(shouldTriggerBackgroundUpdate('recall', { env: cleanEnv, nowMs }).reason, 'cooldown');
      assert.equal(
        shouldTriggerBackgroundUpdate('recall', { env: cleanEnv, nowMs: nowMs + 2 * 3600 * 1000 }).trigger,
        true
      );

      // Blocked by config enabled: false
      writeFileSync(
        path.join(moyuHome, 'config.json'),
        JSON.stringify({ autoUpdate: { enabled: false, intervalSec: 3600 } }),
        'utf8'
      );
      assert.equal(shouldTriggerBackgroundUpdate('recall', { env: cleanEnv, nowMs: nowMs + 2 * 3600 * 1000 }).reason, 'config-disabled');

      // CLI `moyu status --json` includes updater summary
      const statusRes = spawnSync(process.execPath, [cliPath, 'status', '--json'], {
        encoding: 'utf8',
        env: cleanEnv,
      });
      assert.equal(statusRes.status, 0, statusRes.stderr || statusRes.stdout);
      const statusJson = JSON.parse(statusRes.stdout);
      assert.ok(statusJson.updater);
      assert.equal(statusJson.updater.enabled, false);
      assert.equal(statusJson.updater.intervalSec, 3600);
      assert.ok(statusJson.updater.currentSha);

      // CLI `moyu capabilities --json` includes ok:true and update subcommands
      const capRes = spawnSync(process.execPath, [cliPath, 'capabilities', '--json'], {
        encoding: 'utf8',
        env: cleanEnv,
      });
      assert.equal(capRes.status, 0, capRes.stderr || capRes.stdout);
      const capJson = JSON.parse(capRes.stdout);
      assert.equal(capJson.ok, true);
      assert.ok(capJson.commands.update.subcommands.includes('auto enable'));

      // CLI `moyu help --agent` includes `moyu update auto` and preserves compact line count
      const helpRes = spawnSync(process.execPath, [cliPath, 'help', '--agent'], {
        encoding: 'utf8',
        env: cleanEnv,
      });
      assert.equal(helpRes.status, 0, helpRes.stderr);
      assert.match(helpRes.stdout, /moyu update auto/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reads .moyu-runtime-meta.json for staged runtime copies without .git and supports checkOnly against GitHub with graceful offline fallback', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-staged-updater-'));
    const runtimeDir = path.join(tmp, 'runtime');
    const homeDir = path.join(tmp, 'home');
    const moyuHome = path.join(tmp, 'moyu-home');
    const svcDir = path.join(tmp, 'LaunchAgents');

    try {
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(moyuHome, { recursive: true });

      const staged = stageRuntimeCopy({ repoRoot, runtimeDir, homeDir });
      assert.equal(existsSync(path.join(runtimeDir, '.git')), false);
      const meta = readRuntimeMeta(runtimeDir);
      assert.ok(meta);
      assert.equal(meta.stagedFrom, repoRoot);
      assert.equal(meta.currentSha, staged.meta.currentSha);
      assert.ok(meta.currentSha.length >= 7);

      const env = { ...process.env, HOME: homeDir, MOYU_HOME: moyuHome, MOYU_AUTO_UPDATE: '0' };
      delete env.MOYU_CONFIG_FILE;

      // Seed an older stale state with skipped-not-git (prior to staging) to prove staged metadata overrides it
      const staleTs = new Date(Date.parse(meta.stagedAt) - 60_000).toISOString();
      writeFileSync(
        path.join(moyuHome, 'update-state.json'),
        JSON.stringify({
          lastCheckAt: staleTs,
          lastUpdatedAt: null,
          currentSha: '',
          remoteSha: '',
          branch: '',
          lastStatus: 'skipped-not-git',
          lastError: 'Not a git checkout',
          serviceRestarted: false,
        }),
        'utf8'
      );

      const st0 = getUpdaterStatus({ repoRoot: runtimeDir, env, homeDir, serviceDir: svcDir });
      assert.equal(st0.stagedRuntime, true);
      assert.equal(st0.stagedFrom, repoRoot);
      assert.equal(st0.currentSha, meta.currentSha);
      assert.equal(st0.branch, meta.branch);
      assert.equal(st0.lastStatus, 'ready');
      assert.equal(st0.lastError, null);

      // 1. GitHub head matches staged SHA -> up-to-date
      const fetchUpToDate = async (url) => {
        if (url.includes('/commits/')) {
          return new Response(JSON.stringify({ sha: `${meta.currentSha}000000000000000000000000000000000` }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      };
      const chkUp = await runSafeUpdate({
        repoRoot: runtimeDir,
        checkOnly: true,
        force: true,
        env,
        homeDir,
        serviceDir: svcDir,
        fetchImpl: fetchUpToDate,
      });
      assert.equal(chkUp.ok, true);
      assert.equal(chkUp.stagedRuntime, true);
      assert.equal(chkUp.status, 'up-to-date');
      assert.equal(chkUp.currentSha, meta.currentSha);

      const stAfterUp = getUpdaterStatus({ repoRoot: runtimeDir, env, homeDir, serviceDir: svcDir });
      assert.equal(stAfterUp.lastStatus, 'up-to-date');
      assert.equal(stAfterUp.currentSha, meta.currentSha);

      // 2. GitHub head is newer -> compare returns ahead -> behind
      const remoteFullSha = 'abcdef1234567890abcdef1234567890abcdef12';
      const fetchBehind = async (url) => {
        if (url.includes('/commits/')) {
          return new Response(JSON.stringify({ sha: remoteFullSha }), { status: 200 });
        }
        if (url.includes('/compare/')) {
          return new Response(
            JSON.stringify({
              status: 'ahead',
              ahead_by: 2,
              behind_by: 0,
              commits: [{ sha: remoteFullSha, commit: { message: 'feat: newer release' } }],
            }),
            { status: 200 }
          );
        }
        return new Response('{}', { status: 404 });
      };
      const chkBehind = await runSafeUpdate({
        repoRoot: runtimeDir,
        checkOnly: true,
        force: true,
        env,
        homeDir,
        serviceDir: svcDir,
        fetchImpl: fetchBehind,
      });
      assert.equal(chkBehind.ok, true);
      assert.equal(chkBehind.status, 'behind');
      assert.equal(chkBehind.remoteSha, 'abcdef1');
      assert.equal(chkBehind.behind, 2);
      assert.equal(chkBehind.commits.length, 1);

      const stAfterBehind = getUpdaterStatus({ repoRoot: runtimeDir, env, homeDir, serviceDir: svcDir });
      assert.equal(stAfterBehind.lastStatus, 'behind');
      assert.equal(stAfterBehind.remoteSha, 'abcdef1');

      // 3. GitHub compare returns 404 -> local unpushed staged SHA -> skipped-local-ahead
      const fetchAhead = async (url) => {
        if (url.includes('/commits/')) {
          return new Response(JSON.stringify({ sha: remoteFullSha }), { status: 200 });
        }
        return new Response('Not Found', { status: 404 });
      };
      const chkAhead = await runSafeUpdate({
        repoRoot: runtimeDir,
        checkOnly: true,
        force: true,
        env,
        homeDir,
        serviceDir: svcDir,
        fetchImpl: fetchAhead,
      });
      assert.equal(chkAhead.ok, true);
      assert.equal(chkAhead.status, 'skipped-local-ahead');

      // 4. Offline / network error falls back gracefully while preserving currentSha & status
      const fetchOffline = async () => {
        throw new Error('network unreachable');
      };
      const chkOffline = await runSafeUpdate({
        repoRoot: runtimeDir,
        checkOnly: true,
        force: true,
        env,
        homeDir,
        serviceDir: svcDir,
        fetchImpl: fetchOffline,
      });
      assert.equal(chkOffline.ok, true);
      assert.equal(chkOffline.stagedRuntime, true);
      assert.equal(chkOffline.currentSha, meta.currentSha);
      assert.equal(chkOffline.status, 'skipped-local-ahead');
      assert.match(chkOffline.warning, /network unreachable/);

      // 5. Non-checkOnly update on staged runtime returns skipped-staged-runtime cleanly
      const applyStaged = await runSafeUpdate({
        repoRoot: runtimeDir,
        force: true,
        env,
        homeDir,
        serviceDir: svcDir,
      });
      assert.equal(applyStaged.ok, true);
      assert.equal(applyStaged.status, 'skipped-staged-runtime');
      assert.equal(applyStaged.stagedRuntime, true);
      assert.equal(applyStaged.currentSha, meta.currentSha);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports `moyu update auto config` helper and CLI without clobbering existing config keys', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-auto-config-'));
    const homeDir = path.join(tmp, 'home');
    const moyuHome = path.join(tmp, 'moyu-home');
    try {
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(moyuHome, { recursive: true });
      const configPath = path.join(moyuHome, 'config.json');
      writeFileSync(
        configPath,
        JSON.stringify({ remote: 'https://hub.example:3847', token: 'secret-tok', vaultRoot: '/vault' }, null, 2) + '\n',
        'utf8'
      );

      const env = { ...process.env, HOME: homeDir, MOYU_HOME: moyuHome };
      delete env.MOYU_CONFIG_FILE;

      const directOk = setAutoUpdateConfig({ enabled: true, interval: '6h' }, { env });
      assert.equal(directOk.ok, true);
      assert.equal(directOk.enabled, true);
      assert.equal(directOk.intervalSec, 21600);

      const directBad = setAutoUpdateConfig({ enabled: 'maybe' }, { env });
      assert.equal(directBad.ok, false);
      assert.match(directBad.error, /--enabled/);

      const cliRes = spawnSync(
        process.execPath,
        [cliPath, 'update', 'auto', 'config', '--enabled', 'false', '--interval', '2h', '--json'],
        { encoding: 'utf8', env }
      );
      assert.equal(cliRes.status, 0, cliRes.stderr || cliRes.stdout);
      const cliJson = JSON.parse(cliRes.stdout);
      assert.equal(cliJson.ok, true);
      assert.equal(cliJson.action, 'config');
      assert.equal(cliJson.enabled, false);
      assert.equal(cliJson.intervalSec, 7200);

      const saved = JSON.parse(readFileSync(configPath, 'utf8'));
      assert.equal(saved.remote, 'https://hub.example:3847');
      assert.equal(saved.token, 'secret-tok');
      assert.equal(saved.vaultRoot, '/vault');
      assert.deepEqual(saved.autoUpdate, { enabled: false, intervalSec: 7200 });
      assert.equal(statSync(configPath).mode & 0o777, 0o600);

      const badIntervalRes = spawnSync(
        process.execPath,
        [cliPath, 'update', 'auto', 'config', '--interval', '10s', '--json'],
        { encoding: 'utf8', env }
      );
      assert.equal(badIntervalRes.status, 1);
      const badJson = JSON.parse(badIntervalRes.stdout);
      assert.equal(badJson.ok, false);
      assert.ok(badJson.fix);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('install.sh configures background auto-update modes (cli, off, daemon + graceful fallback) in isolated env without touching host LaunchAgents', () => {
    const installScript = path.join(repoRoot, 'install.sh');
    const syntax = spawnSync('sh', ['-n', installScript], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr || syntax.stdout);

    const helpRes = spawnSync('sh', [installScript, '--help'], { encoding: 'utf8' });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /--auto-update=daemon\|cli\|off/);
    assert.match(helpRes.stdout, /--no-auto-update/);
    assert.match(helpRes.stdout, /--update-interval/);
    assert.match(helpRes.stdout, /MOYU_INSTALL_AUTO_UPDATE/);
    assert.match(helpRes.stdout, /MOYU_UPDATE_INTERVAL/);
    assert.match(helpRes.stdout, /MOYU_UPDATER_SERVICE_DIR/);

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-install-auto-'));
    try {
      const homeDir = path.join(tmp, 'home');
      const binDir = path.join(tmp, 'bin');
      const moyuHome = path.join(tmp, 'moyu-home');
      const svcDir = path.join(tmp, 'services');
      const blockedSvcFile = path.join(tmp, 'blocked-svc-file');
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(moyuHome, { recursive: true });
      writeFileSync(blockedSvcFile, 'not-a-directory\n', 'utf8');

      const configPath = path.join(moyuHome, 'config.json');
      writeFileSync(
        configPath,
        JSON.stringify({ remote: 'https://hub.example:3847', token: 'keep-me' }, null, 2) + '\n',
        'utf8'
      );

      const baseEnv = {
        ...process.env,
        HOME: homeDir,
        MOYU_HOME: moyuHome,
        AGY_MOYU_BIN_DIR: binDir,
        MOYU_UPDATER_SERVICE_DIR: svcDir,
      };
      delete baseEnv.MOYU_CONFIG_FILE;
      delete baseEnv.MOYU_INSTALL_AUTO_UPDATE;
      delete baseEnv.MOYU_UPDATE_INTERVAL;

      // 1. --auto-update=cli --update-interval=6h
      const cliRun = spawnSync('sh', [installScript, '--auto-update=cli', '--update-interval=6h'], {
        encoding: 'utf8',
        env: baseEnv,
      });
      assert.equal(cliRun.status, 0, cliRun.stderr || cliRun.stdout);
      assert.match(cliRun.stdout, /Auto-update: CLI background mode \(every 6h\)/);
      assert.match(cliRun.stdout, /moyu update auto status \| moyu update auto disable/);
      assert.match(cliRun.stdout, /moyu connect https:\/\/<hub-host>:3847/);
      assert.match(cliRun.stdout, /moyu service install --tailscale/);
      assert.equal(existsSync(svcDir), false);
      const cfgAfterCli = JSON.parse(readFileSync(configPath, 'utf8'));
      assert.equal(cfgAfterCli.remote, 'https://hub.example:3847');
      assert.equal(cfgAfterCli.token, 'keep-me');
      assert.deepEqual(cfgAfterCli.autoUpdate, { enabled: true, intervalSec: 21600 });

      // 2. --auto-update=off (and --no-auto-update) preserves intervalSec and sets enabled: false
      const offRun = spawnSync('sh', [installScript, '--auto-update=off'], {
        encoding: 'utf8',
        env: baseEnv,
      });
      assert.equal(offRun.status, 0, offRun.stderr || offRun.stdout);
      assert.match(offRun.stdout, /Auto-update: disabled \(run 'moyu update auto enable' anytime\)/);
      assert.match(offRun.stdout, /moyu update auto status \| moyu update auto enable/);
      assert.equal(existsSync(svcDir), false);
      const cfgAfterOff = JSON.parse(readFileSync(configPath, 'utf8'));
      assert.equal(cfgAfterOff.remote, 'https://hub.example:3847');
      assert.deepEqual(cfgAfterOff.autoUpdate, { enabled: false, intervalSec: 21600 });

      const noAutoRun = spawnSync('sh', [installScript, '--no-auto-update'], {
        encoding: 'utf8',
        env: baseEnv,
      });
      assert.equal(noAutoRun.status, 0, noAutoRun.stderr || noAutoRun.stdout);
      assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).autoUpdate.enabled, false);

      // 3. --auto-update=daemon with isolated MOYU_HOME + MOYU_UPDATER_SERVICE_DIR
      const repoOnExtVol = process.platform === 'darwin' && isExternalVolumePath(repoRoot);
      const daemonRun = spawnSync('sh', [installScript, '--auto-update=daemon', '--update-interval=2h'], {
        encoding: 'utf8',
        env: baseEnv,
      });
      assert.equal(daemonRun.status, 0, daemonRun.stderr || daemonRun.stdout);
      const cfgAfterDaemon = JSON.parse(readFileSync(configPath, 'utf8'));
      assert.deepEqual(cfgAfterDaemon.autoUpdate, { enabled: true, intervalSec: 7200 });

      if (repoOnExtVol) {
        assert.match(
          daemonRun.stdout,
          /Auto-update: CLI background mode \(macOS external volume detected; launchd skipped to avoid TCC\)/
        );
        assert.equal(existsSync(svcDir), false);
      } else {
        assert.match(daemonRun.stdout, /Auto-update: background OS daemon enabled \(every 2h\)/);
        if (process.platform === 'darwin') {
          assert.equal(existsSync(path.join(svcDir, `${UPDATER_LAUNCHD_LABEL}.plist`)), true);
        } else {
          assert.equal(existsSync(path.join(svcDir, UPDATER_SYSTEMD_SERVICE)), true);
          assert.equal(existsSync(path.join(svcDir, UPDATER_SYSTEMD_TIMER)), true);
        }

        // 4. Graceful fallback when OS daemon installation fails (non-directory MOYU_UPDATER_SERVICE_DIR)
        const fallbackRun = spawnSync('sh', [installScript, '--auto-update=daemon'], {
          encoding: 'utf8',
          env: {
            ...baseEnv,
            MOYU_UPDATER_SERVICE_DIR: blockedSvcFile,
          },
        });
        assert.equal(fallbackRun.status, 0, fallbackRun.stderr || fallbackRun.stdout);
        assert.match(
          fallbackRun.stdout,
          /Auto-update: CLI background mode \(OS timer unavailable; falls back to silent background check on CLI use\)/
        );
        const cfgAfterFallback = JSON.parse(readFileSync(configPath, 'utf8'));
        assert.deepEqual(cfgAfterFallback.autoUpdate, { enabled: true, intervalSec: 3600 });
      }

      // 5. Invalid flags fail cleanly
      const badMode = spawnSync('sh', [installScript, '--auto-update=bogus'], {
        encoding: 'utf8',
        env: baseEnv,
      });
      assert.notEqual(badMode.status, 0);

      const badInterval = spawnSync('sh', [installScript, '--auto-update=cli', '--update-interval=10s'], {
        encoding: 'utf8',
        env: baseEnv,
      });
      assert.notEqual(badInterval.status, 0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('moyu ball multi-platform companion CLI', () => {
  it('resolves hubUrl precedence and generates valid macOS/Linux/Windows autostart entries', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-ball-precedence-'));
    try {
      const moyuHome = path.join(tmp, 'moyu-home');
      const cfgPath = path.join(moyuHome, 'config.json');
      mkdirSync(moyuHome, { recursive: true });

      const cleanEnv = { HOME: path.join(tmp, 'home'), MOYU_HOME: moyuHome };
      assert.deepEqual(resolveBallHubUrl({ env: cleanEnv }), {
        hubUrl: 'http://127.0.0.1:3847',
        hubSource: 'local-default',
      });

      writeFileSync(cfgPath, JSON.stringify({ remote: 'https://hub.tail.ts.net:3847' }), 'utf8');
      assert.deepEqual(resolveBallHubUrl({ env: cleanEnv }), {
        hubUrl: 'https://hub.tail.ts.net:3847',
        hubSource: 'remote',
      });

      assert.deepEqual(
        resolveBallHubUrl({ env: { ...cleanEnv, MOYU_REMOTE: 'https://env-remote.ts.net:3847' } }),
        { hubUrl: 'https://env-remote.ts.net:3847', hubSource: 'remote-env' }
      );

      writeFileSync(
        cfgPath,
        JSON.stringify({
          remote: 'https://hub.tail.ts.net:3847',
          ball: { hubUrl: 'http://127.0.0.1:3999' },
        }),
        'utf8'
      );
      assert.deepEqual(resolveBallHubUrl({ env: cleanEnv }), {
        hubUrl: 'http://127.0.0.1:3999',
        hubSource: 'ball-config',
      });
      assert.deepEqual(
        resolveBallHubUrl({ env: { ...cleanEnv, MOYU_BALL_HUB_URL: 'http://127.0.0.1:3888' } }),
        { hubUrl: 'http://127.0.0.1:3888', hubSource: 'env' }
      );
      assert.deepEqual(
        resolveBallHubUrl({
          explicitUrl: 'https://override.ts.net:3847/',
          env: { ...cleanEnv, MOYU_BALL_HUB_URL: 'http://127.0.0.1:3888' },
        }),
        { hubUrl: 'https://override.ts.net:3847', hubSource: 'flag' }
      );

      assert.equal(BALL_LAUNCHD_LABEL, 'com.moyu.desktop');
      const plist = buildBallLaunchAgentPlist({
        binaryPath: '/tmp/moyu-desktop',
        hubUrl: 'https://hub.tail.ts.net:3847',
        shortcut: 'Alt+P',
        moyuHome,
        homeDir: cleanEnv.HOME,
      });
      assert.match(plist, new RegExp(`<string>${BALL_LAUNCHD_LABEL}</string>`));
      assert.match(plist, /<string>\/tmp\/moyu-desktop<\/string>/);
      assert.match(plist, /<key>MOYU_BALL_HUB_URL<\/key>\s*<string>https:\/\/hub\.tail\.ts\.net:3847<\/string>/);

      const desktop = buildBallLinuxDesktopEntry({
        binaryPath: '/opt/moyu/moyu-desktop',
        hubUrl: 'http://127.0.0.1:3847',
        shortcut: 'Alt+P',
        moyuHome,
      });
      assert.match(desktop, /\[Desktop Entry\]/);
      assert.match(desktop, /^Name=moyu$/m);
      assert.doesNotMatch(desktop, /Name=Moyu Ball/);
      assert.match(desktop, /GDK_BACKEND=x11/);
      assert.match(desktop, /MOYU_BALL_HUB_URL="http:\/\/127\.0\.0\.1:3847"/);

      const desktopWaylandOverride = buildBallLinuxDesktopEntry({
        binaryPath: '/opt/moyu/moyu-desktop',
        hubUrl: 'http://127.0.0.1:3847',
        shortcut: 'Alt+P',
        moyuHome,
        env: { DISPLAY: ':0', MOYU_FORCE_WAYLAND: '1' },
      });
      assert.doesNotMatch(desktopWaylandOverride, /GDK_BACKEND=x11/);

      const desktopNoDisplay = buildBallLinuxDesktopEntry({
        binaryPath: '/opt/moyu/moyu-desktop',
        hubUrl: 'http://127.0.0.1:3847',
        shortcut: 'Alt+P',
        moyuHome,
        env: {},
      });
      assert.doesNotMatch(desktopNoDisplay, /GDK_BACKEND=x11/);

      const winCmd = buildBallWindowsStartupScript({
        binaryPath: 'C:\\moyu\\moyu-desktop.exe',
        hubUrl: 'http://127.0.0.1:3847',
        shortcut: 'Alt+P',
        moyuHome,
      });
      assert.match(winCmd, /set "MOYU_BALL_HUB_URL=http:\/\/127\.0\.0\.1:3847"/);
      assert.match(winCmd, /start "" "C:\\moyu\\moyu-desktop\.exe"/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports hermetic status, start, stop, enable, disable, build & status summary via MOYU_BALL_BIN and --service-dir', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-ball-cli-'));
    let spawnedPid = null;
    try {
      const homeDir = path.join(tmp, 'home');
      const moyuHome = path.join(tmp, 'moyu-home');
      const svcDir = path.join(tmp, 'autostart');
      const emptyPathDir = path.join(tmp, 'empty-bin');
      const mockEnvDump = path.join(tmp, 'mock-env.json');
      const mockBin = path.join(tmp, 'mock-moyu-ball');
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(moyuHome, { recursive: true });
      mkdirSync(emptyPathDir, { recursive: true });

      // Write a fast POSIX shell mock executable that records env & sleeps cleanly until SIGTERM
      writeFileSync(
        mockBin,
        [
          '#!/bin/sh',
          `printf '{"MOYU_HOME":"%s","MOYU_BALL_HUB_URL":"%s","MOYU_BALL_SHORTCUT":"%s","pid":%s}' "$MOYU_HOME" "$MOYU_BALL_HUB_URL" "$MOYU_BALL_SHORTCUT" "$$" > ${JSON.stringify(mockEnvDump)}`,
          'sleep 30 &',
          'child=$!',
          "trap 'kill $child 2>/dev/null; exit 0' TERM INT",
          'wait $child',
        ].join('\n'),
        { mode: 0o755 }
      );

      const baseEnv = {
        ...process.env,
        HOME: homeDir,
        MOYU_HOME: moyuHome,
        MOYU_BALL_SKIP_SYSTEM_SCAN: '1',
      };
      delete baseEnv.MOYU_CONFIG_FILE;
      delete baseEnv.MOYU_BALL_BIN;
      delete baseEnv.MOYU_BALL_HUB_URL;
      delete baseEnv.MOYU_REMOTE;

      // 1. Without binary: status shows installed=false, start gives actionable Error-as-Hint JSON
      const stUninstalled = spawnSync(
        process.execPath,
        [cliPath, 'ball', 'status', '--service-dir', svcDir, '--json'],
        { encoding: 'utf8', env: baseEnv }
      );
      assert.equal(stUninstalled.status, 0, stUninstalled.stderr);
      const stUninstalledJson = JSON.parse(stUninstalled.stdout);
      assert.equal(stUninstalledJson.ok, true);
      assert.equal(stUninstalledJson.installed, false);
      assert.equal(stUninstalledJson.running, false);
      assert.equal(stUninstalledJson.hubUrl, 'http://127.0.0.1:3847');

      const startMissing = spawnSync(process.execPath, [cliPath, 'ball', 'start', '--json'], {
        encoding: 'utf8',
        env: baseEnv,
      });
      assert.equal(startMissing.status, 1);
      const startMissingJson = JSON.parse(startMissing.stdout);
      assert.equal(startMissingJson.ok, false);
      assert.equal(startMissingJson.installed, false);
      assert.match(startMissingJson.fix, /moyu ball build/);

      // 2. With MOYU_BALL_BIN mock + remote Hub configured: start -> status -> moyu status -> stop
      const cfgPath = path.join(moyuHome, 'config.json');
      writeFileSync(cfgPath, JSON.stringify({ remote: 'https://mac-mini.tail123.ts.net:3847' }), 'utf8');
      const binEnv = { ...baseEnv, MOYU_BALL_BIN: mockBin };

      const startRes = spawnSync(
        process.execPath,
        [cliPath, 'ball', 'start', '--shortcut', 'Alt+Shift+P', '--json'],
        { encoding: 'utf8', env: binEnv }
      );
      assert.equal(startRes.status, 0, startRes.stderr || startRes.stdout);
      const startJson = JSON.parse(startRes.stdout);
      assert.equal(startJson.ok, true);
      assert.equal(startJson.running, true);
      assert.equal(startJson.hubUrl, 'https://mac-mini.tail123.ts.net:3847');
      assert.equal(startJson.shortcut, 'Alt+Shift+P');
      assert.ok(Number.isInteger(startJson.pid) && startJson.pid > 0);
      spawnedPid = startJson.pid;

      // Give mock child time to start (accounts for macOS first-exec check of newly written +x files)
      const deadline = Date.now() + 8000;
      while (!existsSync(mockEnvDump) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      const dumped = JSON.parse(readFileSync(mockEnvDump, 'utf8'));
      assert.equal(dumped.MOYU_BALL_HUB_URL, 'https://mac-mini.tail123.ts.net:3847');
      assert.equal(dumped.MOYU_BALL_SHORTCUT, 'Alt+Shift+P');
      assert.equal(dumped.MOYU_HOME, moyuHome);

      const stRunning = JSON.parse(
        spawnSync(process.execPath, [cliPath, 'ball', 'status', '--service-dir', svcDir, '--json'], {
          encoding: 'utf8',
          env: binEnv,
        }).stdout
      );
      assert.equal(stRunning.installed, true);
      assert.equal(stRunning.running, true);
      assert.equal(stRunning.pid, spawnedPid);
      assert.equal(stRunning.enabled, true);

      const globalStatus = JSON.parse(
        spawnSync(process.execPath, [cliPath, 'status', '--json'], {
          encoding: 'utf8',
          env: binEnv,
        }).stdout
      );
      assert.equal(globalStatus.ball.installed, true);
      assert.equal(globalStatus.ball.running, true);
      assert.equal(globalStatus.ball.hubUrl, 'https://mac-mini.tail123.ts.net:3847');

      const stopRes = JSON.parse(
        spawnSync(process.execPath, [cliPath, 'ball', 'stop', '--json'], {
          encoding: 'utf8',
          env: binEnv,
        }).stdout
      );
      assert.equal(stopRes.ok, true);
      assert.equal(stopRes.running, false);
      assert.equal(stopRes.stoppedPid, spawnedPid);
      spawnedPid = null;
      assert.equal(existsSync(path.join(moyuHome, 'ball.pid')), false);

      // 3. enable / disable with --dry-run and isolated --service-dir (never touches host LaunchAgents)
      const dryEnable = JSON.parse(
        spawnSync(
          process.execPath,
          [cliPath, 'ball', 'enable', '--service-dir', svcDir, '--dry-run', '--json'],
          { encoding: 'utf8', env: binEnv }
        ).stdout
      );
      assert.equal(dryEnable.ok, true);
      assert.equal(dryEnable.dryRun, true);
      assert.equal(existsSync(dryEnable.filePath), false);

      const realEnable = JSON.parse(
        spawnSync(
          process.execPath,
          [cliPath, 'ball', 'enable', '--service-dir', svcDir, '--json'],
          { encoding: 'utf8', env: binEnv }
        ).stdout
      );
      assert.equal(realEnable.ok, true);
      assert.equal(realEnable.autoStart, true);
      assert.equal(existsSync(realEnable.filePath), true);

      const expectedAutostartName =
        process.platform === 'darwin'
          ? `${BALL_LAUNCHD_LABEL}.plist`
          : process.platform === 'win32'
            ? BALL_WINDOWS_STARTUP_FILE
            : BALL_LINUX_DESKTOP_FILE;
      assert.equal(path.basename(realEnable.filePath), expectedAutostartName);

      const realDisable = JSON.parse(
        spawnSync(
          process.execPath,
          [cliPath, 'ball', 'disable', '--service-dir', svcDir, '--json'],
          { encoding: 'utf8', env: binEnv }
        ).stdout
      );
      assert.equal(realDisable.ok, true);
      assert.equal(realDisable.removed, true);
      assert.equal(existsSync(realEnable.filePath), false);

      // 4. build reports clear guidance when cargo/rustc are absent from PATH
      const buildRes = spawnSync(process.execPath, [cliPath, 'ball', 'build', '--json'], {
        encoding: 'utf8',
        env: { ...baseEnv, PATH: emptyPathDir },
      });
      assert.equal(buildRes.status, 1);
      const buildJson = JSON.parse(buildRes.stdout);
      assert.equal(buildJson.ok, false);
      assert.equal(buildJson.toolchainReady, false);
      assert.match(buildJson.fix, /sh\.rustup\.rs/);
    } finally {
      if (spawnedPid) {
        try {
          process.kill(spawnedPid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prioritizes moyu desktop binaries across darwin/linux/win32, falls back to legacy names, and cleans legacy autostart/processes', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-desktop-discovery-'));
    try {
      const homeDir = path.join(tmp, 'home');
      const moyuHome = path.join(tmp, 'moyu-home');
      const ballDir = path.join(moyuHome, 'ball');
      const localAppData = path.join(tmp, 'localappdata');
      const fakeRepo = path.join(tmp, 'repo');
      const svcDir = path.join(tmp, 'autostart');
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(ballDir, { recursive: true });
      mkdirSync(localAppData, { recursive: true });
      mkdirSync(svcDir, { recursive: true });

      const env = {
        HOME: homeDir,
        MOYU_HOME: moyuHome,
        LOCALAPPDATA: localAppData,
        MOYU_BALL_SKIP_SYSTEM_SCAN: '1',
      };

      // darwin candidate priority & fallback
      const darwinCands = getPlatformBinaryCandidates({
        platform: 'darwin',
        ballDir,
        repoRoot: fakeRepo,
        env,
        homeDir,
        includeSystemPaths: true,
      });
      assert.equal(darwinCands.installed[0], path.join(ballDir, 'moyu.app', 'Contents', 'MacOS', 'moyu-desktop'));
      assert.equal(darwinCands.installed[1], path.join(ballDir, 'moyu.app', 'Contents', 'MacOS', 'moyu'));
      assert.ok(darwinCands.installed.includes('/Applications/moyu.app/Contents/MacOS/moyu-desktop'));
      assert.ok(
        darwinCands.devBuild.includes(path.join(fakeRepo, 'packages', 'moyu-ball', 'src-tauri', 'target', 'release', 'moyu-desktop'))
      );

      const legacyMacBin = path.join(ballDir, 'MoyuBall.app', 'Contents', 'MacOS', 'moyu-ball');
      mkdirSync(path.dirname(legacyMacBin), { recursive: true });
      writeFileSync(legacyMacBin, '#!/bin/sh\n', { mode: 0o755 });
      assert.equal(findBallBinary({ env, platform: 'darwin', repoRoot: fakeRepo }).binaryPath, legacyMacBin);

      const newMacBin = path.join(ballDir, 'moyu.app', 'Contents', 'MacOS', 'moyu-desktop');
      mkdirSync(path.dirname(newMacBin), { recursive: true });
      writeFileSync(newMacBin, '#!/bin/sh\n', { mode: 0o755 });
      assert.equal(findBallBinary({ env, platform: 'darwin', repoRoot: fakeRepo }).binaryPath, newMacBin);

      // linux candidate priority & versioned AppImage matching
      const linuxCands = getPlatformBinaryCandidates({
        platform: 'linux',
        ballDir,
        repoRoot: fakeRepo,
        env,
        homeDir,
        includeSystemPaths: true,
      });
      assert.equal(linuxCands.installed[0], path.join(ballDir, 'moyu.AppImage'));
      assert.ok(linuxCands.installed.includes('/usr/bin/moyu-desktop'));
      assert.ok(
        linuxCands.devBuild.includes(path.join(fakeRepo, 'packages', 'moyu-ball', 'src-tauri', 'target', 'release', 'moyu-desktop'))
      );

      const legacyLinuxBin = path.join(ballDir, 'moyu-ball');
      writeFileSync(legacyLinuxBin, '#!/bin/sh\n', { mode: 0o755 });
      assert.equal(findBallBinary({ env, platform: 'linux', repoRoot: fakeRepo }).binaryPath, legacyLinuxBin);

      const versionedAppImage = path.join(ballDir, 'moyu_0.1.0_amd64.AppImage');
      writeFileSync(versionedAppImage, '#!/bin/sh\n', { mode: 0o755 });
      assert.equal(findBallBinary({ env, platform: 'linux', repoRoot: fakeRepo }).binaryPath, versionedAppImage);

      const primaryAppImage = path.join(ballDir, 'moyu.AppImage');
      writeFileSync(primaryAppImage, '#!/bin/sh\n', { mode: 0o755 });
      assert.equal(findBallBinary({ env, platform: 'linux', repoRoot: fakeRepo }).binaryPath, primaryAppImage);

      // win32 candidate priority (%LOCALAPPDATA%\moyu & legacy fallback)
      const legacyWinExe = path.join(ballDir, 'moyu-ball.exe');
      writeFileSync(legacyWinExe, 'legacy', 'utf8');
      assert.equal(findBallBinary({ env, platform: 'win32', repoRoot: fakeRepo }).binaryPath, legacyWinExe);

      const localAppWinExe = path.join(localAppData, 'moyu', 'moyu-desktop.exe');
      mkdirSync(path.dirname(localAppWinExe), { recursive: true });
      writeFileSync(localAppWinExe, 'new', 'utf8');
      assert.equal(findBallBinary({ env, platform: 'win32', repoRoot: fakeRepo }).binaryPath, localAppWinExe);

      const ballDirWinExe = path.join(ballDir, 'moyu-desktop.exe');
      writeFileSync(ballDirWinExe, 'primary', 'utf8');
      assert.equal(findBallBinary({ env, platform: 'win32', repoRoot: fakeRepo }).binaryPath, ballDirWinExe);

      // Legacy autostart cleanup across darwin / linux / win32
      for (const [plat, legacyFile, newFile] of [
        ['darwin', `${LEGACY_BALL_LAUNCHD_LABEL}.plist`, `${BALL_LAUNCHD_LABEL}.plist`],
        ['linux', LEGACY_BALL_LINUX_DESKTOP_FILE, BALL_LINUX_DESKTOP_FILE],
        ['win32', LEGACY_BALL_WINDOWS_STARTUP_FILE, BALL_WINDOWS_STARTUP_FILE],
      ]) {
        const legacyPath = path.join(svcDir, legacyFile);
        const newPath = path.join(svcDir, newFile);
        writeFileSync(legacyPath, 'legacy-entry', 'utf8');
        const enabledRes = enableBallAutoStart({
          serviceDir: svcDir,
          env,
          platform: plat,
          repoRoot: fakeRepo,
        });
        assert.equal(enabledRes.ok, true);
        assert.equal(existsSync(newPath), true);
        assert.equal(existsSync(legacyPath), false);

        writeFileSync(legacyPath, 'legacy-entry-2', 'utf8');
        const disabledRes = disableBallAutoStart({
          serviceDir: svcDir,
          env,
          platform: plat,
        });
        assert.equal(disabledRes.ok, true);
        assert.equal(disabledRes.removed, true);
        assert.equal(disabledRes.legacyRemoved, true);
        assert.equal(existsSync(newPath), false);
        assert.equal(existsSync(legacyPath), false);
      }

      // parseLegacyBallProcessPids matches only real legacy desktop binaries
      const psSample = [
        '  101 node /Users/moyu/repo/scripts/agy-moyu.mjs ball stop',
        '  102 /bin/zsh -c ps -eo pid=,args= | grep moyu-ball',
        '  103 grep -E MoyuBall.app/Contents/MacOS/moyu-ball',
        '  201 /Users/moyu/.moyu/ball/MoyuBall.app/Contents/MacOS/moyu-ball',
        '  202 /Applications/Moyu Ball.app/Contents/MacOS/moyu-ball --flag',
        '  203 /usr/bin/moyu-ball',
        '  204 /home/u/.moyu/ball/moyu-ball.AppImage',
        '  205 /Users/moyu/.moyu/ball/moyu.app/Contents/MacOS/moyu-desktop',
      ].join('\n');
      assert.deepEqual(
        parseLegacyBallProcessPids(psSample, { excludePids: new Set([203]) }),
        [201, 202, 204]
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('configures moyu desktop v2 for true transparency, Accessory policy, fullscreen always-on-top, and 2-stage quick cascade', () => {
    const tauriDir = path.join(repoRoot, 'packages', 'moyu-ball', 'src-tauri');
    const infoPlist = readFileSync(path.join(tauriDir, 'Info.plist'), 'utf8');
    assert.match(infoPlist, /<key>LSUIElement<\/key>\s*<true\/>/);
    assert.match(infoPlist, /<key>CFBundleName<\/key>\s*<string>moyu<\/string>/);
    assert.match(infoPlist, /<key>CFBundleDisplayName<\/key>\s*<string>moyu<\/string>/);
    assert.doesNotMatch(infoPlist, /CFBundleExecutable/);

    const tauriConf = JSON.parse(readFileSync(path.join(tauriDir, 'tauri.conf.json'), 'utf8'));
    assert.equal(tauriConf.productName, 'moyu');
    assert.equal(tauriConf.mainBinaryName, 'moyu-desktop');
    assert.equal(tauriConf.identifier, 'com.moyu.desktop');
    assert.deepEqual(tauriConf.app.windows, []);
    assert.equal(tauriConf.app.macOSPrivateApi, true);
    assert.equal(tauriConf.app.withGlobalTauri, true);
    assert.equal(tauriConf.bundle?.macOS?.infoPlist, 'Info.plist');

    const cargoToml = readFileSync(path.join(tauriDir, 'Cargo.toml'), 'utf8');
    assert.match(cargoToml, /^name\s*=\s*"moyu-desktop"/m);
    assert.match(cargoToml, /^name\s*=\s*"moyu_desktop_lib"/m);
    assert.match(cargoToml, /objc\s*=\s*"0\.2"/);

    const mainRs = readFileSync(path.join(tauriDir, 'src', 'main.rs'), 'utf8');
    assert.match(mainRs, /moyu_desktop_lib::run\(\);/);

    const capJson = JSON.parse(readFileSync(path.join(tauriDir, 'capabilities', 'default.json'), 'utf8'));
    assert.ok(capJson.permissions.includes('core:window:allow-set-size'));
    assert.ok(capJson.permissions.includes('allow-ball-commands'));
    for (const pat of ['http://*/*', 'https://*/*', 'http://*:*/*', 'https://*:*/*']) {
      assert.ok(capJson.remote.urls.includes(pat), `missing remote url pattern: ${pat}`);
    }
    const ballPermToml = readFileSync(path.join(tauriDir, 'permissions', 'ball-commands.toml'), 'utf8');
    assert.match(ballPermToml, /identifier\s*=\s*"allow-ball-commands"/);
    assert.match(ballPermToml, /"ball_set_quick_stage"/);
    assert.match(ballPermToml, /"ball_notify_copied"/);

    const macosRs = readFileSync(path.join(tauriDir, 'src', 'macos.rs'), 'utf8');
    assert.match(macosRs, /#!\[allow\(unexpected_cfgs\)\]/);
    assert.match(macosRs, /respondsToSelector:/);
    assert.match(macosRs, /_setDrawsBackground:/);
    assert.match(macosRs, /setDrawsBackground:/);
    assert.match(macosRs, /setHidesOnDeactivate:\s*NO/);
    assert.match(macosRs, /NS_WINDOW_COLLECTION_BEHAVIOR_FULL_SCREEN_AUXILIARY/);
    assert.doesNotMatch(macosRs, /setValue:forKey:/);

    const libRs = readFileSync(path.join(tauriDir, 'src', 'lib.rs'), 'utf8');
    assert.match(libRs, /ActivationPolicy::Accessory/);
    assert.doesNotMatch(libRs, /ActivationPolicy::Regular/);
    assert.match(libRs, /ball_set_quick_stage/);
    assert.match(libRs, /ball_get_quick_layout/);
    assert.match(libRs, /ball_prepare_drag/);
    assert.match(libRs, /BLUR_ORB_RACE_MS/);
    assert.doesNotMatch(libRs, /app\.hide\s*\(/);
    assert.match(libRs, /\.title\("moyu"\)/);
    assert.match(libRs, /TrayIconBuilder::with_id\("moyu-tray"\)/);
    assert.doesNotMatch(libRs, /Moyu\s*Ball|moyu-ball/i);

    const ballHtml = readFileSync(path.join(repoRoot, 'packages', 'moyu-ball', 'ui', 'ball.html'), 'utf8');
    assert.match(ballHtml, /<title>moyu<\/title>/);
    assert.doesNotMatch(ballHtml, /Moyu\s*Ball/i);
    assert.match(ballHtml, /width:\s*58px;\s*\n\s*height:\s*58px;/);
    assert.match(ballHtml, /width:\s*38px;\s*\n\s*height:\s*38px;/);
    assert.match(ballHtml, /ball:copied-pulse/);
    assert.doesNotMatch(ballHtml, /backdrop-filter/i);
    assert.doesNotMatch(ballHtml, /data-tauri-drag-region/);

    const workflow = readFileSync(path.join(repoRoot, '.github', 'workflows', 'release-ball.yml'), 'utf8');
    assert.match(workflow, /^name:\s*Release moyu$/m);
    assert.match(workflow, /name:\s*moyu-\$\{\{\s*matrix\.label\s*\}\}/);
    assert.doesNotMatch(workflow, /Moyu\s*Ball|moyu-ball-\$\{/i);
  });

  it('passes GDK_BACKEND=x11 on Linux unless MOYU_FORCE_WAYLAND is set and wires native GTK3/GDK3 + X11 WM verification', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-linux-env-'));
    let spawnedPid = null;
    try {
      const moyuHome = path.join(tmp, 'moyu-home');
      const mockEnvDump = path.join(tmp, 'mock-linux-env.json');
      const mockBin = path.join(tmp, 'mock-moyu-linux');
      mkdirSync(moyuHome, { recursive: true });
      writeFileSync(
        mockBin,
        [
          '#!/bin/sh',
          `printf '{"GDK_BACKEND":"%s","DISPLAY":"%s"}' "$GDK_BACKEND" "$DISPLAY" > ${JSON.stringify(mockEnvDump)}`,
          'sleep 15 &',
          'child=$!',
          "trap 'kill $child 2>/dev/null; exit 0' TERM INT",
          'wait $child',
        ].join('\n'),
        { mode: 0o755 }
      );

      const linuxBaseEnv = {
        ...process.env,
        HOME: tmp,
        MOYU_HOME: moyuHome,
        MOYU_BALL_BIN: mockBin,
        MOYU_BALL_SKIP_SYSTEM_SCAN: '1',
        DISPLAY: ':99',
      };
      delete linuxBaseEnv.GDK_BACKEND;
      delete linuxBaseEnv.MOYU_FORCE_WAYLAND;

      const x11Res = startBall({ env: linuxBaseEnv, platform: 'linux', repoRoot });
      assert.equal(x11Res.ok, true);
      spawnedPid = x11Res.pid;

      const deadline = Date.now() + 8000;
      while (!existsSync(mockEnvDump) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      const dumpedX11 = JSON.parse(readFileSync(mockEnvDump, 'utf8'));
      assert.equal(dumpedX11.GDK_BACKEND, 'x11');
      assert.equal(dumpedX11.DISPLAY, ':99');

      await stopBall({ env: linuxBaseEnv, platform: 'linux', repoRoot });
      spawnedPid = null;
      rmSync(mockEnvDump, { force: true });

      const waylandRes = startBall({
        env: { ...linuxBaseEnv, MOYU_FORCE_WAYLAND: '1' },
        platform: 'linux',
        repoRoot,
      });
      assert.equal(waylandRes.ok, true);
      spawnedPid = waylandRes.pid;

      const deadline2 = Date.now() + 8000;
      while (!existsSync(mockEnvDump) && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 40));
      }
      const dumpedWayland = JSON.parse(readFileSync(mockEnvDump, 'utf8'));
      assert.equal(dumpedWayland.GDK_BACKEND, '');

      await stopBall({ env: linuxBaseEnv, platform: 'linux', repoRoot });
      spawnedPid = null;
    } finally {
      if (spawnedPid) {
        try {
          process.kill(spawnedPid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
      rmSync(tmp, { recursive: true, force: true });
    }

    const tauriDir = path.join(repoRoot, 'packages', 'moyu-ball', 'src-tauri');
    const mainRs = readFileSync(path.join(tauriDir, 'src', 'main.rs'), 'utf8');
    assert.match(mainRs, /MOYU_FORCE_WAYLAND/);
    assert.match(mainRs, /std::env::set_var\("GDK_BACKEND",\s*"x11"\)/);

    const cargoToml = readFileSync(path.join(tauriDir, 'Cargo.toml'), 'utf8');
    assert.match(cargoToml, /\[target\.'cfg\(target_os = "linux"\)'\.dependencies\]/);
    assert.match(cargoToml, /gtk\s*=\s*\{\s*version\s*=\s*"0\.19",\s*features\s*=\s*\["v3_24"\]\s*\}/);
    assert.match(cargoToml, /gdk\s*=\s*"0\.19"/);
    assert.match(cargoToml, /glib\s*=\s*"0\.22"/);

    const linuxRs = readFileSync(path.join(tauriDir, 'src', 'linux.rs'), 'utf8');
    assert.match(linuxRs, /WindowTypeHint::Dock/);
    assert.match(linuxRs, /set_accept_focus\(false\)/);
    assert.match(linuxRs, /set_focus_on_map\(false\)/);
    assert.match(linuxRs, /set_keep_above\(true\)/);
    assert.match(linuxRs, /\.stick\(\)/);
    assert.match(linuxRs, /connect_map_event/);
    assert.match(linuxRs, /connect_window_state_event/);
    assert.match(linuxRs, /WindowTypeHint::Utility/);
    assert.match(linuxRs, /apply_quick_geometry_linux/);
    assert.match(linuxRs, /set_geometry_hints/);
    assert.match(linuxRs, /move_resize/);
    assert.match(linuxRs, /move_quick_window_linux/);
    assert.match(linuxRs, /resize_quick_window_linux/);
    assert.match(linuxRs, /popup_at_rect/);
    assert.match(linuxRs, /timeout_add_local/);
    assert.doesNotMatch(linuxRs, /Moyu\s*Ball|moyu-ball/i);

    const permissionsToml = readFileSync(path.join(tauriDir, 'permissions', 'ball-commands.toml'), 'utf8');
    assert.match(permissionsToml, /"ball_move_quick_window"/);
    assert.match(permissionsToml, /"ball_resize_quick_window"/);

    const libRs = readFileSync(path.join(tauriDir, 'src', 'lib.rs'), 'utf8');
    assert.match(libRs, /mod linux;/);
    assert.match(libRs, /BLUR_SUPPRESS_SHOW_MS:\s*u64\s*=\s*360/);
    assert.match(libRs, /ball_start_drag/);
    assert.match(libRs, /ball_move_quick_window/);
    assert.match(libRs, /ball_resize_quick_window/);
    assert.match(libRs, /popup_menu_at/);
    assert.match(libRs, /on_document_title_changed/);
    assert.match(libRs, /__MOYU_QUICK_BRIDGE__/);

    const appJs = readFileSync(
      path.join(repoRoot, 'plugins', 'pstack', 'sidecars', 'studio', 'frontend', 'app.js'),
      'utf8'
    );
    assert.match(appJs, /__MOYU_QUICK_BRIDGE__/);
    assert.match(appJs, /moyu:quick-layout/);
    assert.match(appJs, /ball_move_quick_window/);
    assert.match(appJs, /ball_resize_quick_window/);

    const ballHtml = readFileSync(path.join(repoRoot, 'packages', 'moyu-ball', 'ui', 'ball.html'), 'utf8');
    assert.match(ballHtml, /ball_start_drag/);
    assert.match(ballHtml, /ball:drag-ended/);
    assert.match(ballHtml, /ball_show_menu',\s*\{\s*x:\s*e\.clientX,\s*y:\s*e\.clientY\s*\}/);

    const workflow = readFileSync(path.join(repoRoot, '.github', 'workflows', 'release-ball.yml'), 'utf8');
    assert.match(workflow, /xvfb/);
    assert.match(workflow, /openbox/);
    assert.match(workflow, /x11-utils/);
    assert.match(workflow, /xdotool/);
    assert.match(workflow, /verify-linux-x11-wm\.sh/);

    const verifyScript = readFileSync(
      path.join(repoRoot, 'packages', 'moyu-ball', 'scripts', 'verify-linux-x11-wm.sh'),
      'utf8'
    );
    assert.match(verifyScript, /_NET_WM_WINDOW_TYPE_DOCK/);
    assert.match(verifyScript, /_NET_CLIENT_LIST_STACKING/);
    assert.match(verifyScript, /880 by 564/);
    assert.match(verifyScript, /960 by 620/);
    assert.match(verifyScript, /ball_resize_quick_window/);
    assert.match(verifyScript, /ball_move_quick_window/);
    assert.match(verifyScript, /step=stage2&native_ok=1/);
    assert.doesNotMatch(verifyScript, /Moyu\s*Ball|moyu-ball\.(?:AppImage|exe|desktop)|\/usr\/bin\/moyu-ball/i);
  });

  it('supports zero-sudo ball install/update/auto-update, SHA-256 verification, Linux AppImage fallback, install-desktop.sh & moyu update sync', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'moyu-ball-autoupdate-'));
    const serverRoutes = new Map();
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0];
      const entry = serverRoutes.get(reqPath);
      if (!entry) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': entry.contentType });
      res.end(entry.body);
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

      const buildTarGz = (entries) => {
        const stage = mkdtempSync(path.join(tmp, 'tar-stage-'));
        try {
          for (const [relPath, content] of entries) {
            const full = path.join(stage, relPath);
            mkdirSync(path.dirname(full), { recursive: true });
            writeFileSync(full, content, { mode: 0o755 });
          }
          const outTgz = path.join(tmp, `archive-${Math.random().toString(16).slice(2)}.tar.gz`);
          const tarBin = process.platform === 'darwin' ? '/usr/bin/tar' : 'tar';
          const res = spawnSync(
            tarBin,
            ['-C', stage, '-czf', outTgz, ...entries.map(([p]) => p.split('/')[0]).filter((v, i, a) => a.indexOf(v) === i)],
            { encoding: 'utf8', env: { ...process.env, COPYFILE_DISABLE: '1' } }
          );
          assert.equal(res.status, 0, res.stderr);
          return readFileSync(outTgz);
        } finally {
          rmSync(stage, { recursive: true, force: true });
        }
      };

      const linuxBinV1 = Buffer.from('#!/bin/sh\necho linux-v1\n');
      const linuxBinV2 = Buffer.from('#!/bin/sh\necho linux-v2\n');
      const linuxAppImageV1 = Buffer.from('#!/bin/sh\necho linux-appimage-v1\n');
      const macArmBinV1 = Buffer.from('#!/bin/sh\necho darwin-arm64-v1\n');
      const macArmBinV2 = Buffer.from('#!/bin/sh\necho darwin-arm64-v2\n');
      const macX64BinV1 = Buffer.from('#!/bin/sh\necho darwin-x64-v1\n');
      const winBinV1 = Buffer.from('MZ-win-v1');

      const linuxTgzV1 = buildTarGz([['moyu-desktop', linuxBinV1]]);
      const linuxTgzV2 = buildTarGz([['moyu-desktop', linuxBinV2]]);
      const macArmTgzV1 = buildTarGz([['moyu.app/Contents/MacOS/moyu-desktop', macArmBinV1]]);
      const macArmTgzV2 = buildTarGz([['moyu.app/Contents/MacOS/moyu-desktop', macArmBinV2]]);
      const macX64TgzV1 = buildTarGz([['moyu.app/Contents/MacOS/moyu-desktop', macX64BinV1]]);
      const winTgzV1 = buildTarGz([['moyu-desktop.exe', winBinV1]]);
      const tamperedTgz = Buffer.from('corrupted-not-gzip');

      const commitV1 = '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const commitV2 = '2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

      const setManifestVersion = (ver) => {
        const isV2 = ver === 'v2';
        const lTgz = isV2 ? linuxTgzV2 : linuxTgzV1;
        const mArmTgz = isV2 ? macArmTgzV2 : macArmTgzV1;
        const commit = isV2 ? commitV2 : commitV1;
        const version = isV2 ? '0.2.0' : '0.1.0';

        serverRoutes.set('/moyu-linux-x64.tar.gz', { contentType: 'application/gzip', body: lTgz });
        serverRoutes.set('/moyu-linux-x64.AppImage', { contentType: 'application/octet-stream', body: linuxAppImageV1 });
        serverRoutes.set('/moyu-macos-arm64.tar.gz', { contentType: 'application/gzip', body: mArmTgz });
        serverRoutes.set('/moyu-macos-x64.tar.gz', { contentType: 'application/gzip', body: macX64TgzV1 });
        serverRoutes.set('/moyu-windows-x64.tar.gz', { contentType: 'application/gzip', body: winTgzV1 });
        serverRoutes.set('/tampered.tar.gz', { contentType: 'application/gzip', body: tamperedTgz });

        const sums = [
          `${sha256(lTgz)}  moyu-linux-x64.tar.gz`,
          `${sha256(linuxAppImageV1)}  moyu-linux-x64.AppImage`,
          `${sha256(mArmTgz)}  moyu-macos-arm64.tar.gz`,
          `${sha256(macX64TgzV1)}  moyu-macos-x64.tar.gz`,
          `${sha256(winTgzV1)}  moyu-windows-x64.tar.gz`,
        ].join('\n') + '\n';
        serverRoutes.set('/SHA256SUMS.txt', { contentType: 'text/plain', body: Buffer.from(sums) });

        const manifest = {
          version,
          commit,
          shortCommit: commit.slice(0, 7),
          assets: {
            'linux-x64': {
              url: `${baseUrl}/moyu-linux-x64.tar.gz`,
              sha256: sha256(lTgz),
              binary: 'moyu-desktop',
              appImageUrl: `${baseUrl}/moyu-linux-x64.AppImage`,
              appImageSha256: sha256(linuxAppImageV1),
            },
            'darwin-arm64': {
              url: `${baseUrl}/moyu-macos-arm64.tar.gz`,
              sha256: sha256(mArmTgz),
              binary: 'moyu.app',
            },
            'darwin-x64': {
              url: `${baseUrl}/moyu-macos-x64.tar.gz`,
              sha256: sha256(macX64TgzV1),
              binary: 'moyu.app',
            },
            'win32-x64': {
              url: `${baseUrl}/moyu-windows-x64.tar.gz`,
              sha256: sha256(winTgzV1),
              binary: 'moyu-desktop.exe',
            },
          },
        };
        serverRoutes.set('/desktop-manifest.json', {
          contentType: 'application/json',
          body: Buffer.from(JSON.stringify(manifest)),
        });

        const tamperedManifest = {
          version: '0.9.9',
          commit: '9999999ccccccccccccccccccccccccccccccccc',
          assets: {
            'linux-x64': { url: `${baseUrl}/tampered.tar.gz`, sha256: sha256(lTgz) },
            'darwin-arm64': { url: `${baseUrl}/tampered.tar.gz`, sha256: sha256(mArmTgz) },
            'darwin-x64': { url: `${baseUrl}/tampered.tar.gz`, sha256: sha256(macX64TgzV1) },
            'win32-x64': { url: `${baseUrl}/tampered.tar.gz`, sha256: sha256(winTgzV1) },
          },
        };
        serverRoutes.set('/tampered-manifest.json', {
          contentType: 'application/json',
          body: Buffer.from(JSON.stringify(tamperedManifest)),
        });
      };

      setManifestVersion('v1');

      const homeDir = path.join(tmp, 'home');
      const moyuHome = path.join(tmp, 'moyu-home');
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(moyuHome, { recursive: true });

      const env = {
        ...process.env,
        HOME: homeDir,
        MOYU_HOME: moyuHome,
        MOYU_BALL_SKIP_SYSTEM_SCAN: '1',
        MOYU_DESKTOP_MANIFEST_URL: `${baseUrl}/desktop-manifest.json`,
      };
      delete env.MOYU_CONFIG_FILE;
      delete env.MOYU_BALL_BIN;

      assert.equal(getBallPlatformKey('linux', 'x64'), 'linux-x64');
      assert.equal(getBallPlatformKey('darwin', 'arm64'), 'darwin-arm64');
      assert.equal(getBallPlatformKey('darwin', 'x64'), 'darwin-x64');
      assert.equal(getBallPlatformKey('win32', 'x64'), 'win32-x64');
      assert.equal(readBallConfig(env).autoUpdate, true);

      const execAsync = (bin, args, opts = {}) =>
        new Promise((resolve) => {
          execFile(bin, args, { encoding: 'utf8', ...opts }, (err, stdout, stderr) => {
            resolve({
              status: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
              stdout: stdout || '',
              stderr: stderr || '',
            });
          });
        });

      // 1. CLI auto-update toggle
      const offRun = await execAsync(process.execPath, [cliPath, 'ball', 'auto-update', 'off', '--json'], { env });
      assert.equal(offRun.status, 0, offRun.stderr || offRun.stdout);
      const offRes = JSON.parse(offRun.stdout);
      assert.equal(offRes.ok, true);
      assert.equal(offRes.autoUpdate, false);
      assert.equal(readBallConfig(env).autoUpdate, false);

      const onRun = await execAsync(process.execPath, [cliPath, 'ball', 'auto-update', 'on', '--json'], { env });
      assert.equal(onRun.status, 0, onRun.stderr || onRun.stdout);
      const onRes = JSON.parse(onRun.stdout);
      assert.equal(onRes.ok, true);
      assert.equal(onRes.autoUpdate, true);

      // 2. CLI install v1 -> status reflects buildCommit & installed-build.json -> update --check up-to-date
      const installRun = await execAsync(process.execPath, [cliPath, 'ball', 'install', '--no-start', '--json'], { env });
      assert.equal(installRun.status, 0, installRun.stderr || installRun.stdout);
      const installRes = JSON.parse(installRun.stdout);
      assert.equal(installRes.ok, true, JSON.stringify(installRes));
      assert.equal(installRes.status, 'installed');
      assert.equal(installRes.commit, commitV1);
      assert.equal(existsSync(installRes.binaryPath), true);

      const statusRun = await execAsync(process.execPath, [cliPath, 'ball', 'status', '--json'], { env });
      assert.equal(statusRun.status, 0, statusRun.stderr || statusRun.stdout);
      const statusAfterInstall = JSON.parse(statusRun.stdout);
      assert.equal(statusAfterInstall.buildCommit, commitV1);
      assert.equal(statusAfterInstall.shortCommit, '1111111');
      assert.equal(statusAfterInstall.autoUpdate, true);
      assert.match(statusAfterInstall.installScriptCmd, /desktop-latest\/install-desktop\.sh/);

      const chkUpRun = await execAsync(process.execPath, [cliPath, 'ball', 'update', '--check', '--json'], { env });
      assert.equal(chkUpRun.status, 0, chkUpRun.stderr || chkUpRun.stdout);
      const chkUpToDate = JSON.parse(chkUpRun.stdout);
      assert.equal(chkUpToDate.status, 'up-to-date');

      // 3. Publish v2 on mock server -> check reports update-available -> update installs v2
      setManifestVersion('v2');
      const chkAvailRun = await execAsync(process.execPath, [cliPath, 'ball', 'update', '--check', '--json'], { env });
      assert.equal(chkAvailRun.status, 0, chkAvailRun.stderr || chkAvailRun.stdout);
      const chkAvail = JSON.parse(chkAvailRun.stdout);
      assert.equal(chkAvail.status, 'update-available');
      assert.equal(chkAvail.remoteCommit, commitV2);

      const updRun = await execAsync(process.execPath, [cliPath, 'ball', 'update', '--no-restart', '--json'], { env });
      assert.equal(updRun.status, 0, updRun.stderr || updRun.stdout);
      const updRes = JSON.parse(updRun.stdout);
      assert.equal(updRes.ok, true);
      assert.equal(updRes.status, 'updated');
      assert.equal(updRes.commit, commitV2);
      assert.equal(readInstalledBuildMeta(env).commit, commitV2);

      // 4. Tampered SHA-256 aborts without overwriting installed binary or metadata
      const tamperedRes = await updateBall({
        env: { ...env, MOYU_DESKTOP_MANIFEST_URL: `${baseUrl}/tampered-manifest.json` },
        noRestart: true,
        repoRoot,
      });
      assert.equal(tamperedRes.ok, false);
      assert.match(tamperedRes.error, /SHA-256 mismatch/);
      assert.equal(readInstalledBuildMeta(env).commit, commitV2);
      assert.equal(existsSync(path.join(moyuHome, 'ball', '.staging')), false);

      // 5. Linux ldd missing libwebkit2gtk falls back to AppImage + writes moyu.desktop; clean ldd installs native binary
      setManifestVersion('v1');
      const linuxHome = path.join(tmp, 'linux-home');
      const linuxMoyuHome = path.join(tmp, 'linux-moyu-home');
      mkdirSync(linuxHome, { recursive: true });
      const linuxEnv = {
        ...env,
        HOME: linuxHome,
        MOYU_HOME: linuxMoyuHome,
      };
      const depMissing = checkLinuxWebkitDependency('/bin/false', {
        env: linuxEnv,
        platform: 'linux',
        runLdd: () => ({ status: 0, stdout: '\tlibwebkit2gtk-4.1.so.0 => not found\n', stderr: '' }),
      });
      assert.equal(depMissing.ok, false);

      const linuxAppImgInstall = await installBall({
        noStart: true,
        env: linuxEnv,
        platform: 'linux',
        arch: 'x64',
        repoRoot,
        runLdd: () => ({ status: 0, stdout: '\tlibwebkit2gtk-4.1.so.0 => not found\n', stderr: '' }),
      });
      assert.equal(linuxAppImgInstall.ok, true, JSON.stringify(linuxAppImgInstall));
      assert.equal(linuxAppImgInstall.usedAppImageFallback, true);
      assert.equal(linuxAppImgInstall.binaryPath, path.join(linuxMoyuHome, 'ball', 'moyu.AppImage'));
      assert.equal(readFileSync(linuxAppImgInstall.binaryPath, 'utf8'), linuxAppImageV1.toString('utf8'));
      const desktopAppImg = readFileSync(path.join(linuxHome, '.local', 'share', 'applications', 'moyu.desktop'), 'utf8');
      assert.match(desktopAppImg, /Name=moyu/);
      assert.match(desktopAppImg, /moyu\.AppImage/);

      const linuxNativeInstall = await installBall({
        force: true,
        noStart: true,
        env: linuxEnv,
        platform: 'linux',
        arch: 'x64',
        repoRoot,
        runLdd: () => ({ status: 0, stdout: '\tlibwebkit2gtk-4.1.so.0 => /usr/lib/libwebkit2gtk-4.1.so.0\n', stderr: '' }),
      });
      assert.equal(linuxNativeInstall.ok, true);
      assert.equal(linuxNativeInstall.usedAppImageFallback, false);
      assert.equal(linuxNativeInstall.binaryPath, path.join(linuxMoyuHome, 'ball', 'moyu-desktop'));
      assert.equal(existsSync(path.join(linuxMoyuHome, 'ball', 'moyu.AppImage')), false);
      const desktopNative = readFileSync(path.join(linuxHome, '.local', 'share', 'applications', 'moyu.desktop'), 'utf8');
      assert.match(desktopNative, /moyu-desktop/);

      // 6. POSIX install-desktop.sh syntax + real execution for Linux AppImage fallback and Darwin arm64
      const installDesktopSh = path.join(repoRoot, 'packages', 'moyu-ball', 'scripts', 'install-desktop.sh');
      assert.equal(spawnSync('sh', ['-n', installDesktopSh], { encoding: 'utf8' }).status, 0);
      const shSrc = readFileSync(installDesktopSh, 'utf8');
      const shCode = shSrc
        .split('\n')
        .filter((line) => !line.trim().startsWith('#'))
        .join('\n');
      assert.doesNotMatch(shCode, /\*\*|(?:^|\s)\[\[(?:\s|$)|\bsudo\b|\bgh\b/m);

      const shLinuxHome = path.join(tmp, 'sh-linux-home');
      const shLinuxMoyu = path.join(tmp, 'sh-linux-moyu');
      mkdirSync(shLinuxHome, { recursive: true });
      const shLinuxRun = await execAsync('sh', [installDesktopSh], {
        env: {
          ...process.env,
          HOME: shLinuxHome,
          MOYU_HOME: shLinuxMoyu,
          MOYU_DESKTOP_RELEASE_BASE: baseUrl,
          MOYU_DESKTOP_NO_START: '1',
          MOYU_DESKTOP_FORCE_OS: 'Linux',
          MOYU_DESKTOP_FORCE_ARCH: 'x86_64',
          MOYU_BALL_SIMULATE_MISSING_WEBKIT: '1',
        },
      });
      assert.equal(shLinuxRun.status, 0, shLinuxRun.stderr || shLinuxRun.stdout);
      assert.equal(existsSync(path.join(shLinuxMoyu, 'ball', 'moyu.AppImage')), true);
      assert.equal(existsSync(path.join(shLinuxHome, '.local', 'share', 'applications', 'moyu.desktop')), true);
      assert.equal(JSON.parse(readFileSync(path.join(shLinuxMoyu, 'ball', 'installed-build.json'), 'utf8')).commit, commitV1);

      const shMacHome = path.join(tmp, 'sh-mac-home');
      const shMacMoyu = path.join(tmp, 'sh-mac-moyu');
      mkdirSync(shMacHome, { recursive: true });
      const shMacRun = await execAsync('sh', [installDesktopSh], {
        env: {
          ...process.env,
          HOME: shMacHome,
          MOYU_HOME: shMacMoyu,
          MOYU_DESKTOP_RELEASE_BASE: baseUrl,
          MOYU_DESKTOP_NO_START: '1',
          MOYU_DESKTOP_FORCE_OS: 'Darwin',
          MOYU_DESKTOP_FORCE_ARCH: 'arm64',
        },
      });
      assert.equal(shMacRun.status, 0, shMacRun.stderr || shMacRun.stdout);
      assert.equal(
        existsSync(path.join(shMacMoyu, 'ball', 'moyu.app', 'Contents', 'MacOS', 'moyu-desktop')),
        true
      );

      // 7. parseDesktopProcessPids matches current and legacy desktop binaries safely
      assert.deepEqual(
        parseDesktopProcessPids([
          '  100 node /tmp/scripts/agy-moyu.mjs ball update',
          '  201 /usr/bin/moyu-desktop',
          '  202 /Users/u/.moyu/ball/moyu.app/Contents/MacOS/moyu-desktop',
        ].join('\n')),
        [201, 202]
      );

      // 8. runSafeUpdate (`moyu update`) keeps desktop ball in sync without failing when offline
      const gitBare = path.join(tmp, 'bare.git');
      const gitWork = path.join(tmp, 'work');
      const updHome = path.join(tmp, 'upd-home');
      const updMoyu = path.join(tmp, 'upd-moyu');
      const updSvc = path.join(tmp, 'upd-svc');
      mkdirSync(updHome, { recursive: true });
      mkdirSync(updMoyu, { recursive: true });
      mkdirSync(updSvc, { recursive: true });
      spawnSync('git', ['init', '--bare', gitBare], { encoding: 'utf8' });
      spawnSync('git', ['clone', gitBare, gitWork], { encoding: 'utf8' });
      spawnSync('git', ['-C', gitWork, 'config', 'user.name', 'Test'], { encoding: 'utf8' });
      spawnSync('git', ['-C', gitWork, 'config', 'user.email', 'test@example.com'], { encoding: 'utf8' });
      writeFileSync(path.join(gitWork, 'README.md'), 'init\n');
      spawnSync('git', ['-C', gitWork, 'add', '.'], { encoding: 'utf8' });
      spawnSync('git', ['-C', gitWork, 'commit', '-m', 'init'], { encoding: 'utf8' });
      spawnSync('git', ['-C', gitWork, 'branch', '-M', 'main'], { encoding: 'utf8' });
      spawnSync('git', ['-C', gitWork, 'push', '-u', 'origin', 'main'], { encoding: 'utf8' });

      const updEnv = {
        ...env,
        HOME: updHome,
        MOYU_HOME: updMoyu,
      };
      setManifestVersion('v1');
      await installBall({ noStart: true, env: updEnv, repoRoot });
      setManifestVersion('v2');

      const updCheck = await runSafeUpdate({
        repoRoot: gitWork,
        checkOnly: true,
        force: true,
        noRestart: true,
        env: updEnv,
        homeDir: updHome,
        serviceDir: updSvc,
      });
      assert.equal(updCheck.ok, true);
      assert.equal(updCheck.desktopUpdate.status, 'update-available');

      const updApply = await runSafeUpdate({
        repoRoot: gitWork,
        force: true,
        noRestart: true,
        env: updEnv,
        homeDir: updHome,
        serviceDir: updSvc,
      });
      assert.equal(updApply.ok, true);
      assert.equal(updApply.desktopUpdate.status, 'updated');
      assert.equal(updApply.desktopUpdate.commit, commitV2);

      // 8b. `--no-ball` skips desktop ball update loop cleanly (for install-desktop.sh / updater.rs)
      setManifestVersion('v1');
      await installBall({ force: true, noStart: true, env: updEnv, repoRoot });
      setManifestVersion('v2');
      const updNoBall = await runSafeUpdate({
        repoRoot: gitWork,
        force: true,
        noRestart: true,
        noBall: true,
        env: updEnv,
        homeDir: updHome,
        serviceDir: updSvc,
      });
      assert.equal(updNoBall.ok, true);
      assert.equal(updNoBall.desktopUpdate, undefined);
      assert.equal(readInstalledBuildMeta(updEnv)?.commit, commitV1);

      const cliNoBallExit = await runUpdaterCli(['--no-ball', '--check', '--json'], {
        repoRoot: gitWork,
        env: updEnv,
        homeDir: updHome,
      });
      assert.equal(cliNoBallExit, 0);

      // 8c. install-desktop.sh invokes local MOYU_CLI_BIN update --no-ball before launch
      const mockCliHome = path.join(tmp, 'sh-sync-home');
      const mockCliMoyu = path.join(tmp, 'sh-sync-moyu');
      const mockCliLog = path.join(tmp, 'mock-cli-args.log');
      const mockCliBin = path.join(tmp, 'mock-moyu-cli.sh');
      mkdirSync(mockCliHome, { recursive: true });
      writeFileSync(
        mockCliBin,
        `#!/bin/sh\nprintf '%s|%s\\n' "$MOYU_HOME" "$*" >> ${JSON.stringify(mockCliLog)}\nexit 0\n`,
        { mode: 0o755 }
      );
      const shSyncRun = await execAsync('sh', [installDesktopSh], {
        env: {
          ...process.env,
          HOME: mockCliHome,
          MOYU_HOME: mockCliMoyu,
          MOYU_DESKTOP_RELEASE_BASE: baseUrl,
          MOYU_DESKTOP_NO_START: '1',
          MOYU_DESKTOP_FORCE_HUB_SYNC: '1',
          MOYU_DESKTOP_FORCE_OS: 'Darwin',
          MOYU_DESKTOP_FORCE_ARCH: 'arm64',
          MOYU_CLI_BIN: mockCliBin,
        },
      });
      assert.equal(shSyncRun.status, 0, shSyncRun.stderr || shSyncRun.stdout);
      assert.equal(readFileSync(mockCliLog, 'utf8').trim(), `${mockCliMoyu}|update --no-ball`);

      // 8d. `moyu ball scale` persists desktop-display.json separately from config.json
      const scaleMoyuHome = path.join(tmp, 'scale-moyu-home');
      mkdirSync(scaleMoyuHome, { recursive: true });
      const scaleConfigPath = path.join(scaleMoyuHome, 'config.json');
      const seedConfig = JSON.stringify({ remote: { url: 'https://example.ts.net:3847' } }, null, 2);
      writeFileSync(scaleConfigPath, seedConfig, 'utf8');
      const scaleEnv = { ...env, MOYU_HOME: scaleMoyuHome };

      assert.equal(await runBallCli(['scale', '--json'], { env: scaleEnv, repoRoot }), 0);
      assert.equal(readDesktopDisplayConfig({ env: scaleEnv }).effectiveScale, 1);

      assert.equal(await runBallCli(['scale', '125%', '--json'], { env: scaleEnv, repoRoot }), 0);
      assert.equal(readDesktopDisplayConfig({ env: scaleEnv }).uiScale, 1.25);
      assert.equal(readDesktopDisplayConfig({ env: scaleEnv }).effectiveScale, 1.25);
      assert.equal(readDesktopDisplayConfig({ env: scaleEnv }).isAuto, false);
      assert.equal(
        existsSync(resolveDesktopDisplayPath(scaleEnv)),
        true
      );
      assert.equal(readFileSync(scaleConfigPath, 'utf8'), seedConfig);

      assert.equal(await runBallCli(['scale', '1.5', '--json'], { env: scaleEnv, repoRoot }), 0);
      assert.equal(readDesktopDisplayConfig({ env: scaleEnv }).uiScale, 1.5);

      assert.equal(await runBallCli(['scale', 'auto', '--json'], { env: scaleEnv, repoRoot }), 0);
      assert.equal(readDesktopDisplayConfig({ env: scaleEnv }).uiScale, null);
      assert.equal(readDesktopDisplayConfig({ env: scaleEnv }).isAuto, true);

      assert.equal(await runBallCli(['scale', '300%'], { env: scaleEnv, repoRoot }), 1);

      const updOffline = await runSafeUpdate({
        repoRoot: gitWork,
        force: true,
        noRestart: true,
        env: { ...updEnv, MOYU_DESKTOP_MANIFEST_URL: 'http://127.0.0.1:1/unreachable.json' },
        homeDir: updHome,
        serviceDir: updSvc,
      });
      assert.equal(updOffline.ok, true);
      assert.equal(updOffline.desktopUpdate.status, 'warning');
    } finally {
      await new Promise((resolve) => server.close(resolve));
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('wires native build stamp, Linux exec handoff, updater module, menu check-update, display scaling, and rolling desktop-latest CI', () => {
    const tauriDir = path.join(repoRoot, 'packages', 'moyu-ball', 'src-tauri');
    const buildRs = readFileSync(path.join(tauriDir, 'build.rs'), 'utf8');
    assert.match(buildRs, /MOYU_BUILD_COMMIT/);
    assert.match(buildRs, /MOYU_BUILD_TIMESTAMP/);
    assert.match(buildRs, /git.*rev-parse/);

    const mainRs = readFileSync(path.join(tauriDir, 'src', 'main.rs'), 'utf8');
    assert.match(mainRs, /MOYU_EXEC_HANDOFF/);
    assert.match(mainRs, /MOYU_RESTART_WAIT_PID/);
    assert.match(mainRs, /CommandExt::exec|\.exec\(\)/);
    assert.doesNotMatch(mainRs, /Moyu\s*Ball|moyu-ball/i);

    const cargoToml = readFileSync(path.join(tauriDir, 'Cargo.toml'), 'utf8');
    assert.match(cargoToml, /ureq\s*=\s*\{/);
    assert.match(cargoToml, /sha2\s*=/);
    assert.match(cargoToml, /flate2\s*=/);
    assert.match(cargoToml, /tar\s*=/);

    const updaterRs = readFileSync(path.join(tauriDir, 'src', 'updater.rs'), 'utf8');
    assert.match(updaterRs, /desktop-latest\/desktop-manifest\.json/);
    assert.match(updaterRs, /\/api\/ball\/release-manifest/);
    assert.match(updaterRs, /MOYU_DESKTOP_MANIFEST_URL/);
    assert.match(updaterRs, /installed-build\.json/);
    assert.match(updaterRs, /sync_local_hub_if_needed/);
    assert.match(updaterRs, /\/api\/health/);
    assert.match(updaterRs, /--no-ball/);
    assert.doesNotMatch(updaterRs, /Moyu\s*Ball|moyu-ball/i);

    const displayRs = readFileSync(path.join(tauriDir, 'src', 'display.rs'), 'utf8');
    assert.match(displayRs, /compute_recommended_linux_ui_scale/);
    assert.match(displayRs, /desktop-display\.json/);
    assert.match(displayRs, /scaled_stage1_size/);
    assert.match(displayRs, /scaled_stage2_size/);

    const permsToml = readFileSync(path.join(tauriDir, 'permissions', 'ball-commands.toml'), 'utf8');
    assert.match(permsToml, /get_desktop_display/);
    assert.match(permsToml, /set_desktop_ui_scale/);

    const libRs = readFileSync(path.join(tauriDir, 'src', 'lib.rs'), 'utf8');
    assert.match(libRs, /mod updater;/);
    assert.match(libRs, /mod display;/);
    assert.match(libRs, /"check_update"/);
    assert.match(libRs, /检查更新/);
    assert.match(libRs, /maybe_apply_pending_restart/);
    assert.match(libRs, /start_background_updater/);
    assert.match(libRs, /set_zoom/);
    assert.match(libRs, /build_quick_url/);
    assert.match(libRs, /build_main_url/);
    assert.match(libRs, /get_desktop_display/);
    assert.match(libRs, /set_desktop_ui_scale/);
    assert.match(libRs, /界面缩放/);

    const linuxRs = readFileSync(path.join(tauriDir, 'src', 'linux.rs'), 'utf8');
    assert.match(linuxRs, /检查更新/);
    assert.match(linuxRs, /maybe_apply_pending_restart/);
    assert.match(linuxRs, /detect_recommended_linux_ui_scale/);
    assert.match(linuxRs, /gtk_xft_dpi/);
    assert.match(linuxRs, /scale_factor/);
    assert.match(linuxRs, /set_zoom/);
    assert.match(linuxRs, /界面缩放/);

    const ballHtml = readFileSync(path.join(repoRoot, 'packages', 'moyu-ball', 'ui', 'ball.html'), 'utf8');
    assert.match(ballHtml, /ball:update-pulse/);

    const workflow = readFileSync(path.join(repoRoot, '.github', 'workflows', 'release-ball.yml'), 'utf8');
    assert.match(workflow, /branches:\s*\n\s*-\s*main/);
    assert.match(workflow, /publish-release:/);
    assert.match(workflow, /desktop-latest/);
    assert.match(workflow, /desktop-manifest\.json/);
    assert.match(workflow, /SHA256SUMS\.txt/);
    assert.match(workflow, /install-desktop\.sh/);
    assert.doesNotMatch(workflow, /Moyu\s*Ball|moyu-ball-\$\{/i);
  });
});
