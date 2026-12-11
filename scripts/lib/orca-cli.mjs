#!/usr/bin/env node
/**
 * Cross-Engine Orca Bridge (`moyu orca setup`).
 *
 * Idempotently symlinks selected skills from `plugins/pstack/skills/`,
 * `plugins/pele/skills/`, and host-agnostic wrappers in `scripts/lib/orca-skills/`
 * into `<bots-root>/<bot>/skills/` (default: `~/.orca/bots/<bot>/skills/`).
 */

import { existsSync, lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..', '..');
export const DEFAULT_ORCA_SKILLS = ['moyu-cli', 'quick-research', 'question-graph', 'pele-diagram', 'html-brief'];

function expandHome(p) {
  if (!p) return '';
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

export function resolveSkillSourceDir(skillName, repoRoot = REPO_ROOT) {
  const clean = String(skillName || '').trim();
  if (!clean || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(clean)) {
    return null;
  }
  const candidates = [
    path.join(repoRoot, 'plugins', 'pstack', 'skills', clean),
    path.join(repoRoot, 'plugins', 'pele', 'skills', clean),
    path.join(repoRoot, 'plugins', 'focus', 'skills', clean),
    path.join(repoRoot, 'scripts', 'lib', 'orca-skills', clean),
  ];
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'SKILL.md'))) {
      return dir;
    }
  }
  return null;
}

export function setupOrcaBot(opts) {
  const bot = String(opts.bot || '').trim();
  if (!bot) {
    return { ok: false, error: '--bot <name> is required.', fix: 'moyu orca setup --bot <name>' };
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bot)) {
    return {
      ok: false,
      error: `Invalid --bot name "${bot}". Use letters, digits, ".", "_", or "-" without path separators.`,
      fix: 'moyu orca setup --bot my-bot',
    };
  }

  const rawSkills = opts.skills
    ? String(opts.skills)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [...DEFAULT_ORCA_SKILLS];

  if (rawSkills.length === 0) {
    return {
      ok: false,
      error: '--skills must specify at least one skill.',
      fix: `moyu orca setup --bot ${bot} --skills ${DEFAULT_ORCA_SKILLS.join(',')}`,
    };
  }

  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : REPO_ROOT;
  const botsRoot = opts.botsRoot
    ? path.resolve(expandHome(opts.botsRoot))
    : path.join(os.homedir(), '.orca', 'bots');
  const skillsDir = path.join(botsRoot, bot, 'skills');
  const dryRun = Boolean(opts.dryRun);

  const missing = [];
  const resolved = [];
  for (const name of rawSkills) {
    const src = resolveSkillSourceDir(name, repoRoot);
    if (!src) {
      missing.push(name);
    } else {
      resolved.push({ name, source: src });
    }
  }
  if (missing.length > 0) {
    return {
      ok: false,
      error: `Unknown skill(s): ${missing.join(', ')}`,
      hint: `Default skills: ${DEFAULT_ORCA_SKILLS.join(', ')}. Any skill directory under plugins/pstack/skills/ or plugins/pele/skills/ is also supported.`,
      fix: `moyu orca setup --bot ${bot} --skills ${DEFAULT_ORCA_SKILLS.join(',')}`,
    };
  }

  if (!dryRun) {
    mkdirSync(skillsDir, { recursive: true });
  }

  const linked = [];
  const alreadyLinked = [];
  const updated = [];
  const skipped = [];

  for (const { name, source } of resolved) {
    const dest = path.join(skillsDir, name);
    let st = null;
    try {
      st = lstatSync(dest);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }

    if (!st) {
      if (!dryRun) {
        symlinkSync(source, dest, 'dir');
      }
      linked.push({ skill: name, source, dest });
      continue;
    }

    if (st.isSymbolicLink()) {
      const currentTarget = path.resolve(path.dirname(dest), readlinkSync(dest));
      if (currentTarget === path.resolve(source)) {
        alreadyLinked.push({ skill: name, source, dest });
      } else {
        if (!dryRun) {
          unlinkSync(dest);
          symlinkSync(source, dest, 'dir');
        }
        updated.push({ skill: name, source, dest, previousTarget: currentTarget });
      }
      continue;
    }

    skipped.push({
      skill: name,
      dest,
      reason: 'Existing non-symlink path preserved to avoid data loss.',
    });
  }

  const peleServerPath = path.join(repoRoot, 'plugins', 'pele', 'dist', 'server.mjs');
  const mcpHint = `orca bot tools add --bot ${bot} --mcp pele --command node --args "${peleServerPath}"`;

  return {
    ok: true,
    bot,
    botsRoot,
    skillsDir,
    dryRun,
    skills: rawSkills,
    linked,
    alreadyLinked,
    updated,
    skipped,
    mcpHint,
  };
}

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (!tok.startsWith('--')) continue;
    const eq = tok.indexOf('=');
    if (eq !== -1) {
      flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      continue;
    }
    const k = tok.slice(2);
    if (['dry-run', 'json', 'help'].includes(k)) {
      flags[k] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[k] = next;
      i += 1;
    } else {
      flags[k] = true;
    }
  }
  return flags;
}

function printHelp() {
  console.log(`moyu orca — Cross-engine Orca bot skill bridge

Usage:
  moyu orca setup --bot <name> [--skills ${DEFAULT_ORCA_SKILLS.join(',')}] [--bots-root <dir>] [--dry-run] [--json]`);
}

export function runOrcaCli(argv) {
  const [sub, ...rest] = argv;
  if (!sub) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          error: 'Missing orca subcommand. Expected: setup.',
          fix: 'moyu orca setup --bot <name>',
        },
        null,
        2
      )
    );
    return 1;
  }
  if (sub === '-h' || sub === '--help' || sub === 'help') {
    printHelp();
    return 0;
  }
  const flags = parseFlags(rest);
  if (flags.help) {
    printHelp();
    return 0;
  }
  if (sub !== 'setup') {
    console.log(
      JSON.stringify(
        {
          ok: false,
          error: `Unknown orca subcommand: ${sub}. Expected: setup`,
          fix: 'moyu orca setup --bot <name>',
        },
        null,
        2
      )
    );
    return 1;
  }

  const res = setupOrcaBot({
    bot: flags.bot,
    skills: flags.skills,
    botsRoot: flags['bots-root'],
    dryRun: Boolean(flags['dry-run']),
  });

  if (flags.json || !res.ok) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`[moyu orca setup] bot=${res.bot}${res.dryRun ? ' (dry-run)' : ''} -> ${res.skillsDir}`);
    for (const item of res.linked) console.log(`  [LINK] ${item.skill} -> ${item.source}`);
    for (const item of res.alreadyLinked) console.log(`  [OK]   ${item.skill} (already linked)`);
    for (const item of res.updated) console.log(`  [UPD]  ${item.skill} -> ${item.source}`);
    for (const item of res.skipped) console.log(`  [SKIP] ${item.skill}: ${item.reason}`);
    console.log(`\nOptional Pele MCP attachment:\n  ${res.mcpHint}`);
  }
  return res.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(runOrcaCli(process.argv.slice(2)));
}
