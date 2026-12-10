#!/usr/bin/env node
/**
 * Health check & zero-dependency test runner for agy-moyu.
 *
 * Usage:
 *   node scripts/doctor.mjs          # Structural & symlink audit only
 *   node scripts/doctor.mjs --test   # Audit + run all suite & plugin tests
 */

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function main() {
  const runTests = process.argv.includes('--test');
  const registryPath = path.join(repoRoot, 'registry.json');
  const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
  const pluginsDir = path.join(os.homedir(), '.gemini', 'config', 'plugins');

  let failures = 0;
  const testFiles = [
    'packages/agy-updater/test/updater.test.mjs',
    'packages/moyu-console/test/console.test.mjs',
    'scripts/test/scripts.test.mjs',
  ];

  console.log(`[agy-moyu doctor] Suite v${registry.version} (${registry.plugins.length} plugins)`);

  for (const plugin of registry.plugins) {
    const dir = path.join(repoRoot, plugin.path);
    const manifestPath = path.join(dir, 'plugin.json');
    if (!existsSync(manifestPath)) {
      console.error(`  [FAIL] ${plugin.id}: missing ${manifestPath}`);
      failures++;
      continue;
    }

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    console.log(`  [OK]   ${plugin.id} v${manifest.version || '?'} (${plugin.kind}) — ${manifest.displayName || manifest.name}`);

    for (const artifact of plugin.requiredArtifacts || []) {
      const full = path.join(repoRoot, artifact);
      if (!existsSync(full)) {
        console.error(`  [FAIL] ${plugin.id}: missing required artifact ${artifact}`);
        failures++;
      } else if (artifact.endsWith('.html')) {
        const html = readFileSync(full, 'utf8');
        if (/<(?:script|link)[^>]+(?:src|href)\s*=\s*["']https?:/i.test(html)) {
          console.error(`  [FAIL] ${plugin.id}: CSP violation (external asset) in ${artifact}`);
          failures++;
        }
      }
    }

    // Read-only link status report (never mutates ~/.gemini/config/plugins)
    const linkPath = path.join(pluginsDir, plugin.installDir || plugin.id);
    try {
      const st = lstatSync(linkPath);
      if (st.isSymbolicLink()) {
        const target = path.resolve(path.dirname(linkPath), readlinkSync(linkPath));
        const tag = target === dir ? 'linked->agy-moyu' : `linked->other (${target})`;
        console.log(`         local link: ${linkPath} [${tag}]`);
      } else {
        console.log(`         local link: ${linkPath} [directory]`);
      }
    } catch {
      console.log(`         local link: ${linkPath} [not installed]`);
    }

    for (const t of plugin.tests || []) {
      testFiles.push(t);
    }
  }

  // Advisory prerequisite check: official scientific-literature plugin for pstack research playbooks
  const sciLitManifest = path.join(pluginsDir, 'scientific-literature', 'plugin.json');
  if (existsSync(sciLitManifest)) {
    console.log(`  [OK]   scientific-literature (official prereq) — academic search cluster ready`);
  } else {
    console.log(
      `  [WARN] scientific-literature (official prereq for pstack research) not installed.\n` +
        `         CLI: agy plugin install scientific-literature@antigravity-plugins-official\n` +
        `         App: Customizations -> Marketplace -> Scientific Literature`
    );
  }

  if (failures > 0) {
    console.error(`[agy-moyu doctor] Structural check failed with ${failures} error(s).`);
    process.exit(1);
  }

  if (runTests) {
    console.log(`\n[agy-moyu doctor] Running ${testFiles.length} test suites (zero runtime npm deps)...`);
    execFileSync(process.execPath, ['--test', ...testFiles], {
      cwd: repoRoot,
      stdio: 'inherit',
    });
  }
}

main();
