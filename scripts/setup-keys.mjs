#!/usr/bin/env node
/**
 * Unified API key template initializer, status checker, and interactive wizard for agy-moyu.
 *
 * All keys live outside git in `${XDG_CONFIG_HOME:-~/.config}/secrets/keys.env` (chmod 600).
 * Focus Canvas, Pele Diagrams, and pstack Core require ZERO API keys;
 * only `topic-research` optionally reads these keys (with keyless fallbacks when unset).
 *
 * Usage:
 *   node scripts/setup-keys.mjs             # Interactive wizard (reads /dev/tty when piped)
 *   node scripts/setup-keys.mjs --status    # Show masked key status without modifying files
 *   node scripts/setup-keys.mjs --init      # Create template keys.env if missing (never overwrites)
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, createReadStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

export const KEY_SPECS = [
  {
    name: 'EXA_API_KEY',
    tier: 'recommended',
    purpose: 'Papers / GitHub / docs search ($10/mo free credit)',
    url: 'https://dashboard.exa.ai/api-keys',
  },
  {
    name: 'PARALLEL_API_KEY',
    tier: 'recommended',
    purpose: 'Web search + page extraction (free tier + monthly cap)',
    url: 'https://platform.parallel.ai',
  },
  {
    name: 'ALPHAXIV_API_KEY',
    tier: 'recommended',
    purpose: 'arXiv paper search + page-cited PDF reading (free account quota)',
    url: 'https://www.alphaxiv.org -> Settings -> API Keys',
  },
  {
    name: 'OPENALEX_API_KEY',
    tier: 'recommended',
    purpose: 'Academic paper recall (free key, $1/day budget)',
    url: 'https://openalex.org/settings/api',
  },
  {
    name: 'DEEPSEEK_API_KEY',
    tier: 'optional',
    purpose: 'Chinese source search & affordable backstop',
    url: 'https://platform.deepseek.com/api_keys',
  },
  {
    name: 'JINA_API_KEY',
    tier: 'optional',
    purpose: 'High-rate web search/reader fallback (reader also works keyless)',
    url: 'https://jina.ai/api-dashboard/key-manager',
  },
  {
    name: 'S2_API_KEY',
    tier: 'optional',
    purpose: 'Semantic Scholar citations (keyless often rate-limited)',
    url: 'https://www.semanticscholar.org/product/api',
  },
  {
    name: 'GITHUB_TOKEN',
    tier: 'optional',
    purpose: 'GitHub repo/code search (auto-reuses `gh auth login` if logged in)',
    url: 'https://github.com/settings/tokens (or run `gh auth login`)',
  },
];

export function getKeysFilePath(env = process.env) {
  const xdg = (env.XDG_CONFIG_HOME || '').trim();
  const base = xdg || path.join(os.homedir(), '.config');
  return path.join(base, 'secrets', 'keys.env');
}

export function maskSecret(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  if (s.length <= 6) return '***';
  return `${s.slice(0, 4)}***${s.slice(-2)}`;
}

export function parseEnvFile(text) {
  const map = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, '');
    let val = line.slice(eq + 1).trim();
    // Strip inline comment only when value is unquoted
    if (val && !val.startsWith('"') && !val.startsWith("'")) {
      const hashIdx = val.indexOf(' #');
      if (hashIdx !== -1) val = val.slice(0, hashIdx).trim();
    } else if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    map[key] = val;
  }
  return map;
}

export function buildTemplateContent() {
  const lines = [
    '# agy-moyu / topic-research API keys (chmod 600, never commit to git)',
    '# Focus Canvas, Pele Diagrams, and pstack Core need ZERO keys.',
    '# Only topic-research optionally reads this file (env vars override file values).',
    '',
    '# --- Recommended for topic-research (all offer free quotas) ---',
  ];
  for (const spec of KEY_SPECS.filter((k) => k.tier === 'recommended')) {
    lines.push(`# ${spec.purpose} | ${spec.url}`);
    lines.push(`${spec.name}=`);
  }
  lines.push('');
  lines.push('# --- Optional enhancements ---');
  for (const spec of KEY_SPECS.filter((k) => k.tier === 'optional')) {
    lines.push(`# ${spec.purpose} | ${spec.url}`);
    lines.push(`${spec.name}=`);
  }
  lines.push('');
  return lines.join('\n');
}

function formatEnvValue(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (/[\s#'"\\]/.test(s)) {
    return JSON.stringify(s);
  }
  return s;
}

/**
 * Update or append key/value pairs while preserving unrelated comments and custom keys.
 */
export function upsertEnvContent(existingText, updates) {
  const base = existingText && existingText.trim().length > 0 ? existingText : buildTemplateContent();
  const remaining = new Map(Object.entries(updates));
  const lines = base.split(/\r?\n/);
  const out = lines.map((line) => {
    const match = line.match(/^(\s*(?:export\s+)?)([A-Z0-9_]+)\s*=(.*)$/);
    if (!match) return line;
    const [, prefix, key] = match;
    if (!remaining.has(key)) return line;
    const nextVal = remaining.get(key);
    remaining.delete(key);
    return `${prefix}${key}=${formatEnvValue(nextVal)}`;
  });

  if (remaining.size > 0) {
    if (out.length > 0 && out[out.length - 1] !== '') out.push('');
    for (const [key, val] of remaining.entries()) {
      out.push(`${key}=${formatEnvValue(val)}`);
    }
  }
  return `${out.join('\n').replace(/\n+$/, '')}\n`;
}

function writeFileSecure(filePath, content) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
}

export function initKeysFile(filePath = getKeysFilePath()) {
  if (existsSync(filePath)) {
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // ignore
    }
    return { created: false, filePath };
  }
  writeFileSecure(filePath, buildTemplateContent());
  return { created: true, filePath };
}

function hasGhAuthToken() {
  try {
    const out = execFileSync('gh', ['auth', 'token'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      timeout: 2000,
    }).trim();
    return Boolean(out);
  } catch {
    return false;
  }
}

export function inspectKeysStatus(filePath = getKeysFilePath(), env = process.env) {
  const fileExists = existsSync(filePath);
  const fileValues = fileExists ? parseEnvFile(readFileSync(filePath, 'utf8')) : {};
  const ghAuthed = hasGhAuthToken();

  const items = KEY_SPECS.map((spec) => {
    const envVal = String(env[spec.name] || '').trim();
    const fileVal = String(fileValues[spec.name] || '').trim();
    let source = 'unset';
    let masked = '';
    if (envVal) {
      source = 'env';
      masked = maskSecret(envVal);
    } else if (fileVal) {
      source = 'file';
      masked = maskSecret(fileVal);
    } else if (spec.name === 'GITHUB_TOKEN' && ghAuthed) {
      source = 'gh-auth';
      masked = 'gh auth token';
    }
    return {
      ...spec,
      configured: source !== 'unset',
      source,
      masked,
      fileValue: fileVal,
    };
  });

  const recommended = items.filter((i) => i.tier === 'recommended');
  return {
    filePath,
    fileExists,
    items,
    recommendedConfigured: recommended.filter((i) => i.configured).length,
    recommendedTotal: recommended.length,
    totalConfigured: items.filter((i) => i.configured).length,
    totalCount: items.length,
  };
}

function printStatus(status) {
  console.log(`[agy-moyu keys] File: ${status.filePath} (${status.fileExists ? 'exists, chmod 600' : 'not created yet'})`);
  console.log('  0-key plugins (ready out of the box): Focus Canvas, Pele Diagrams, pstack Core');
  console.log('');
  console.log('  topic-research Recommended Keys (free tiers):');
  for (const item of status.items.filter((i) => i.tier === 'recommended')) {
    const badge = item.configured ? `[OK:${item.source} ${item.masked}]` : '[unset]';
    console.log(`    - ${item.name.padEnd(18)} ${badge.padEnd(24)} ${item.purpose}`);
  }
  console.log('');
  console.log('  topic-research Optional Keys:');
  for (const item of status.items.filter((i) => i.tier === 'optional')) {
    const badge = item.configured ? `[OK:${item.source} ${item.masked}]` : '[unset]';
    console.log(`    - ${item.name.padEnd(18)} ${badge.padEnd(24)} ${item.purpose}`);
  }
}

function openInteractiveStreams() {
  if (process.stdin.isTTY) {
    return { input: process.stdin, closeInput: false };
  }
  try {
    const tty = createReadStream('/dev/tty');
    return { input: tty, closeInput: true };
  } catch {
    return null;
  }
}

async function runInteractiveWizard(filePath) {
  const streams = openInteractiveStreams();
  if (!streams) {
    const init = initKeysFile(filePath);
    console.log(
      `[agy-moyu keys] Non-interactive terminal detected; ${init.created ? 'created template' : 'kept existing'} ${filePath}`
    );
    printStatus(inspectKeysStatus(filePath));
    return;
  }

  const rl = readline.createInterface({ input: streams.input, output: process.stdout });
  const ask = (prompt) => new Promise((resolve) => rl.question(prompt, resolve));

  try {
    initKeysFile(filePath);
    const status = inspectKeysStatus(filePath);
    console.log('');
    console.log('=== agy-moyu API Key Setup (topic-research) ===');
    console.log(`Keys are stored locally at ${filePath} (chmod 600, never synced to git).`);
    console.log('Press Enter to keep/skip a key, or type "-" to clear a saved value.\n');

    const updates = {};

    const promptGroup = async (group) => {
      for (const item of group) {
        const cur = item.configured ? `current: ${item.source} ${item.masked}` : 'unset';
        console.log(`${item.name} — ${item.purpose}`);
        console.log(`  Get key: ${item.url}`);
        const answer = (await ask(`  Enter value [${cur}]: `)).trim();
        if (answer === '-') {
          updates[item.name] = '';
        } else if (answer.length > 0) {
          updates[item.name] = answer;
        }
      }
    };

    await promptGroup(status.items.filter((i) => i.tier === 'recommended'));
    const more = (await ask('\nConfigure optional keys (DeepSeek / Jina / Semantic Scholar / GitHub)? [y/N]: '))
      .trim()
      .toLowerCase();
    if (more === 'y' || more === 'yes') {
      console.log('');
      await promptGroup(status.items.filter((i) => i.tier === 'optional'));
    }

    if (Object.keys(updates).length > 0) {
      const existing = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
      const nextContent = upsertEnvContent(existing, updates);
      writeFileSecure(filePath, nextContent);
      console.log(`\n[agy-moyu keys] Saved ${Object.keys(updates).length} key change(s) to ${filePath} (chmod 600).`);
    } else {
      console.log('\n[agy-moyu keys] No changes made.');
    }

    console.log('');
    printStatus(inspectKeysStatus(filePath));
  } finally {
    rl.close();
    if (streams.closeInput) {
      streams.input.destroy();
    }
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const filePath = getKeysFilePath();

  if (args.has('--init')) {
    const init = initKeysFile(filePath);
    const status = inspectKeysStatus(filePath);
    console.log(
      `[agy-moyu keys] ${init.created ? 'Initialized template' : 'Verified existing'} ${filePath} (${status.recommendedConfigured}/${status.recommendedTotal} recommended keys set)`
    );
    return;
  }

  if (args.has('--status')) {
    printStatus(inspectKeysStatus(filePath));
    return;
  }

  await runInteractiveWizard(filePath);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[agy-moyu keys] Error:', err?.message || err);
    process.exit(1);
  });
}
