import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(__dirname, '..', 'agy-moyu.mjs');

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
