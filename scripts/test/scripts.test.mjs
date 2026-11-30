import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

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
