#!/usr/bin/env node
/**
 * Self-serving Playbook CLI (`moyu playbook list` & `moyu playbook get <name>`).
 *
 * Works 100% locally offline (never requires a remote Hub): reads authoritative
 * playbooks from `plugins/pstack/skills/poteto-mode/playbooks/*.md`, enriched
 * with bilingual metadata from `plugins/pstack/sidecars/studio/backend/metadata-zh.mjs`
 * and optional Mermaid control-flow graphs from `playbook-graphs.mjs`.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..');

export const PLAYBOOK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const studioModuleCache = new Map();

async function loadStudioMetadata(repoRoot = DEFAULT_REPO_ROOT) {
  const key = path.resolve(repoRoot);
  if (studioModuleCache.has(key)) {
    return studioModuleCache.get(key);
  }

  const backendDir = path.join(key, 'plugins', 'pstack', 'sidecars', 'studio', 'backend');
  const metaPath = path.join(backendDir, 'metadata-zh.mjs');
  const graphPath = path.join(backendDir, 'playbook-graphs.mjs');

  const bundle = {
    SCENARIOS: [],
    PLAYBOOK_META: {},
    PLAYBOOK_GRAPHS: {},
  };

  try {
    if (existsSync(metaPath)) {
      const mod = await import(pathToFileURL(metaPath).href);
      bundle.SCENARIOS = Array.isArray(mod.SCENARIOS) ? mod.SCENARIOS : [];
      bundle.PLAYBOOK_META = mod.PLAYBOOK_META || {};
    }
  } catch {
    // Fallback to raw markdown headers when metadata-zh.mjs is unavailable
  }

  try {
    if (existsSync(graphPath)) {
      const mod = await import(pathToFileURL(graphPath).href);
      bundle.PLAYBOOK_GRAPHS = mod.PLAYBOOK_GRAPHS || {};
    }
  } catch {
    // Optional graphs map
  }

  studioModuleCache.set(key, bundle);
  return bundle;
}

function extractH1(markdown, fallback) {
  for (const line of String(markdown || '').split(/\r?\n/)) {
    const m = line.match(/^#{1,3}\s+(.+)$/);
    if (m && m[1].trim()) return m[1].trim();
  }
  return fallback;
}

function extractFirstParagraph(markdown) {
  for (const line of String(markdown || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith('---') || t.startsWith('>') || t.startsWith('```')) {
      continue;
    }
    return t.replace(/[`*_]/g, '').slice(0, 160);
  }
  return '';
}

function escapeMermaidLabel(text) {
  return String(text || '')
    .replace(/"/g, '#quot;')
    .replace(/\r?\n/g, '<br/>')
    .trim();
}

export function playbookGraphToMermaid(graph) {
  if (!graph || !Array.isArray(graph.rows) || graph.rows.length === 0) {
    return null;
  }

  const formatNode = (node) => {
    const label = escapeMermaidLabel(node.label || node.id);
    if (node.type === 'decision') return `${node.id}{"${label}"}`;
    if (node.type === 'subroutine') return `${node.id}[["${label}"]]`;
    return `${node.id}["${label}"]`;
  };

  const subgraphs = Array.isArray(graph.subgraphs) ? graph.subgraphs : [];
  const rowToSubgraph = new Map();
  for (const sg of subgraphs) {
    if (typeof sg.fromRow === 'number' && typeof sg.toRow === 'number') {
      for (let r = sg.fromRow; r <= sg.toRow; r += 1) {
        rowToSubgraph.set(r, sg);
      }
    }
  }

  const lines = ['flowchart TD'];
  const openedSubgraphs = new Set();

  for (let r = 0; r < graph.rows.length; r += 1) {
    const row = Array.isArray(graph.rows[r]) ? graph.rows[r] : [];
    const sg = rowToSubgraph.get(r);
    if (sg && !openedSubgraphs.has(sg.id)) {
      lines.push(`  subgraph ${sg.id}["${escapeMermaidLabel(sg.label || sg.id)}"]`);
      openedSubgraphs.add(sg.id);
    }

    const indent = sg ? '    ' : '  ';
    for (const node of row) {
      if (!node || !node.id) continue;
      lines.push(`${indent}${formatNode(node)}`);
    }

    if (sg && r === sg.toRow) {
      lines.push('  end');
    }
  }

  for (const edge of graph.edges || []) {
    if (!edge || !edge.from || !edge.to) continue;
    const isDashed = edge.style === 'loop' || edge.style === 'dashed';
    const arrow = isDashed ? '-.->' : '-->';
    const edgeLabel = edge.label ? `|"${escapeMermaidLabel(edge.label)}"|` : '';
    lines.push(`  ${edge.from} ${arrow}${edgeLabel} ${edge.to}`);
  }

  return `${lines.join('\n')}\n`;
}

function getPlaybooksDir(repoRoot = DEFAULT_REPO_ROOT) {
  return path.join(path.resolve(repoRoot), 'plugins', 'pstack', 'skills', 'poteto-mode', 'playbooks');
}

export async function listPlaybooks({ query = '', category = '', repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const playbooksDir = getPlaybooksDir(repoRoot);
  if (!existsSync(playbooksDir)) {
    return {
      ok: false,
      error: `Playbooks directory not found: ${playbooksDir}`,
      fix: 'moyu doctor',
    };
  }

  const studio = await loadStudioMetadata(repoRoot);
  const scenarioById = new Map((studio.SCENARIOS || []).map((s) => [s.id, s]));
  const metaOrder = new Map(Object.keys(studio.PLAYBOOK_META || {}).map((k, idx) => [k, idx]));

  const entries = readdirSync(playbooksDir, { withFileTypes: true });
  const records = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const name = entry.name.replace(/\.md$/i, '');
    if (!PLAYBOOK_NAME_RE.test(name)) continue;

    const raw = readFileSync(path.join(playbooksDir, entry.name), 'utf8');
    const meta = studio.PLAYBOOK_META[name] || null;
    const scenarioObj = meta?.scenario ? scenarioById.get(meta.scenario) : null;
    const title = meta?.titleZh || extractH1(raw, name);
    const titleEn = meta?.titleEn || extractH1(raw, name);
    const cat = meta?.scenario || 'workflow';
    const categoryLabel = scenarioObj?.titleZh || meta?.intensityLabel || cat;
    const summary = meta?.shortDesc || extractFirstParagraph(raw);

    records.push({
      name,
      title,
      category: cat,
      summary,
      command: `moyu playbook get ${name}`,
      _titleEn: titleEn,
      _categoryLabel: categoryLabel,
    });
  }

  records.sort((a, b) => {
    const ai = metaOrder.has(a.name) ? metaOrder.get(a.name) : 9999;
    const bi = metaOrder.has(b.name) ? metaOrder.get(b.name) : 9999;
    if (ai !== bi) return ai - bi;
    return a.name.localeCompare(b.name);
  });

  const qLower = String(query || '').trim().toLowerCase();
  const catLower = String(category || '').trim().toLowerCase();

  const filtered = records
    .filter((item) => {
      if (catLower) {
        const matchCat =
          item.category.toLowerCase() === catLower ||
          item._categoryLabel.toLowerCase().includes(catLower);
        if (!matchCat) return false;
      }
      if (qLower) {
        const haystack = `${item.name} ${item.title} ${item._titleEn} ${item.category} ${item._categoryLabel} ${item.summary}`.toLowerCase();
        if (!haystack.includes(qLower)) return false;
      }
      return true;
    })
    .map(({ _titleEn, _categoryLabel, ...pub }) => pub);

  return {
    ok: true,
    count: filtered.length,
    playbooks: filtered,
    next: 'Run `moyu playbook get <name>` to load the full playbook instructions into your agent loop.',
  };
}

export async function getPlaybook(rawName, { repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const name = String(rawName || '').trim();
  if (!name) {
    return {
      ok: false,
      error: 'Missing playbook name for `moyu playbook get <name>`.',
      fix: 'moyu playbook list',
    };
  }
  if (!PLAYBOOK_NAME_RE.test(name)) {
    return {
      ok: false,
      error: `Invalid playbook name "${name}". Expected alphanumeric characters, hyphens, or underscores only.`,
      fix: 'moyu playbook list',
    };
  }

  const playbooksDir = getPlaybooksDir(repoRoot);
  const filePath = path.resolve(playbooksDir, `${name}.md`);
  const rel = path.relative(path.resolve(playbooksDir), filePath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel !== `${name}.md` || !existsSync(filePath)) {
    return {
      ok: false,
      error: `Unknown playbook "${name}".`,
      fix: 'moyu playbook list',
    };
  }

  const markdown = readFileSync(filePath, 'utf8');
  const studio = await loadStudioMetadata(repoRoot);
  const meta = studio.PLAYBOOK_META[name] || null;
  const graph = studio.PLAYBOOK_GRAPHS[name] || null;
  const mermaid = playbookGraphToMermaid(graph);

  const title = meta?.titleZh || extractH1(markdown, name);
  const category = meta?.scenario || 'workflow';
  const summary = meta?.shortDesc || extractFirstParagraph(markdown);

  return {
    ok: true,
    name,
    title,
    category,
    summary,
    command: `moyu playbook get ${name}`,
    markdown,
    ...(mermaid ? { mermaid } : {}),
    next: 'Follow the playbook instructions above step by step; run `moyu help --agent` for CLI commands.',
  };
}

export function formatPlaybooksText(result) {
  const lines = [`# moyu playbooks (${result.count})`, ''];
  if (!result.playbooks || result.playbooks.length === 0) {
    lines.push('No matching playbooks found.');
  } else {
    for (const pb of result.playbooks) {
      lines.push(`- ${pb.name} [${pb.category}] — ${pb.title}: ${pb.summary}`);
    }
  }
  if (result.next) {
    lines.push('', `Next: ${result.next}`);
  }
  return lines.join('\n');
}

function parseFlags(argv, boolFlags = new Set()) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (tok === '-h' || tok === '--help') {
      flags.help = true;
      continue;
    }
    if (!tok.startsWith('--')) {
      positional.push(tok);
      continue;
    }
    const eq = tok.indexOf('=');
    if (eq !== -1) {
      flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      continue;
    }
    const key = tok.slice(2);
    if (boolFlags.has(key)) {
      flags[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { flags, positional };
}

function printHelp() {
  console.log(`moyu playbook — Self-serving local Playbook catalog & reader (100% offline)

Usage:
  moyu playbook list [--query "<kw>"] [--category "<cat>"] [--text] [--json]
  moyu playbook get <name> [--json]

Examples:
  moyu playbook list
  moyu playbook list --query research --text
  moyu playbook get question-graph
  moyu playbook get bug-fix --json`);
}

export async function runPlaybookCli(argv, { repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const [sub, ...rest] = argv;
  if (!sub) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          error: 'Missing subcommand for `moyu playbook`. Expected: list, get.',
          fix: 'moyu playbook list',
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

  if (sub === 'list') {
    const { flags } = parseFlags(rest, new Set(['text', 'json', 'help']));
    if (flags.help) {
      printHelp();
      return 0;
    }
    const res = await listPlaybooks({
      query: typeof flags.query === 'string' ? flags.query : '',
      category: typeof flags.category === 'string' ? flags.category : '',
      repoRoot,
    });
    if (!res.ok) {
      console.log(JSON.stringify(res, null, 2));
      return 1;
    }
    if (flags.text && !flags.json) {
      console.log(formatPlaybooksText(res));
    } else {
      console.log(JSON.stringify(res, null, 2));
    }
    return 0;
  }

  if (sub === 'get') {
    const { flags, positional } = parseFlags(rest, new Set(['json', 'help']));
    if (flags.help) {
      printHelp();
      return 0;
    }
    const name = typeof flags.name === 'string' ? flags.name : positional[0] || '';
    const res = await getPlaybook(name, { repoRoot });
    if (!res.ok) {
      console.log(JSON.stringify(res, null, 2));
      return 1;
    }
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      const md = String(res.markdown || '');
      process.stdout.write(md.endsWith('\n') ? md : `${md}\n`);
    }
    return 0;
  }

  console.log(
    JSON.stringify(
      {
        ok: false,
        error: `Unknown playbook subcommand: "${sub}". Expected: list, get.`,
        fix: 'moyu playbook list',
      },
      null,
      2
    )
  );
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPlaybookCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.log(
        JSON.stringify(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            fix: 'moyu playbook list',
          },
          null,
          2
        )
      );
      process.exit(1);
    });
}
