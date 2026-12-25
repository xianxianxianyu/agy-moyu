import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const REMOTE_FORWARD_COMMANDS = new Set([
  'capabilities',
  'recall',
  'corpus',
  'search',
  'qgraph',
  'pele',
  'brief',
]);

function expandHome(p, env = process.env) {
  if (!p) return '';
  const home = (env && env.HOME) || os.homedir();
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith(`~${path.sep}`)) {
    return path.join(home, p.slice(2));
  }
  return p;
}

export function resolveConfigFilePath(env = process.env) {
  const override = String(env?.MOYU_CONFIG_FILE || '').trim();
  if (override) {
    return path.resolve(expandHome(override, env));
  }
  const moyuHome = String(env?.MOYU_HOME || '').trim();
  if (moyuHome) {
    return path.join(path.resolve(expandHome(moyuHome, env)), 'config.json');
  }
  const home = (env && env.HOME) || os.homedir();
  return path.join(home, '.moyu', 'config.json');
}

export function loadMoyuConfig(env = process.env) {
  const cfgPath = resolveConfigFilePath(env);
  try {
    if (!existsSync(cfgPath)) return {};
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function extractRemoteArgs(argv) {
  let remoteArg = '';
  let tokenArg = '';
  const rest = [];
  let passthrough = false;

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (passthrough) {
      rest.push(tok);
      continue;
    }
    if (tok === '--') {
      passthrough = true;
      rest.push(tok);
      continue;
    }
    if (tok === '--remote' && argv[i + 1]) {
      remoteArg = argv[++i].trim();
      continue;
    }
    if (tok.startsWith('--remote=')) {
      remoteArg = tok.slice('--remote='.length).trim();
      continue;
    }
    if (tok === '--token' && argv[i + 1]) {
      tokenArg = argv[++i].trim();
      continue;
    }
    if (tok.startsWith('--token=')) {
      tokenArg = tok.slice('--token='.length).trim();
      continue;
    }
    rest.push(tok);
  }

  return { remoteArg, tokenArg, rest };
}

export function resolveRemoteTarget(remoteArg = '', tokenArg = '', env = process.env) {
  const cfg = loadMoyuConfig(env);
  const remote = String(remoteArg || env.MOYU_REMOTE || cfg.remote || '')
    .trim()
    .replace(/\/+$/, '');
  const token = String(tokenArg || env.MOYU_HUB_TOKEN || cfg.token || '').trim();
  return { remote, token };
}

function normalizeSlug(raw) {
  const val = String(raw || '')
    .trim()
    .replace(/[\\/]+$/, '');
  if (!val) return '';
  if (val.includes('..')) return val;
  if (val.includes('/') || val.includes('\\')) {
    const parts = val.replace(/\\/g, '/').split('/').filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : val;
  }
  return val;
}

function parseFlags(argv, boolFlags = new Set(), multiFlags = new Set()) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!tok.startsWith('--')) {
      positional.push(tok);
      continue;
    }
    const eq = tok.indexOf('=');
    if (eq !== -1) {
      const k = tok.slice(2, eq);
      const v = tok.slice(eq + 1);
      if (multiFlags.has(k)) {
        if (!Array.isArray(flags[k])) flags[k] = [];
        flags[k].push(v);
      } else {
        flags[k] = v;
      }
      continue;
    }
    const k = tok.slice(2);
    if (boolFlags.has(k)) {
      flags[k] = true;
      continue;
    }
    if (multiFlags.has(k)) {
      if (!Array.isArray(flags[k])) flags[k] = [];
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        flags[k].push(argv[++i]);
      }
      continue;
    }
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      flags[k] = argv[++i];
    } else {
      flags[k] = true;
    }
  }
  return { flags, positional };
}

function emitJson(obj) {
  console.log(JSON.stringify(obj, null, 2));
}

function emitError(error, fix) {
  emitJson({ ok: false, error, ...(fix ? { fix } : {}) });
  return 1;
}

function readLocalText(fileArg) {
  if (fileArg === '-') {
    return { text: readFileSync(0, 'utf8'), error: null };
  }
  const abs = path.resolve(expandHome(fileArg));
  if (!existsSync(abs)) {
    return { text: null, error: `Local file not found: ${abs}` };
  }
  return { text: readFileSync(abs, 'utf8'), error: null };
}

function writeLocalFile(outArg, content, encoding = 'utf8') {
  const abs = path.resolve(expandHome(outArg));
  mkdirSync(path.dirname(abs), { recursive: true });
  const buf = encoding === 'base64' ? Buffer.from(content, 'base64') : Buffer.from(content, 'utf8');
  writeFileSync(abs, buf);
  return { out: abs, bytes: buf.length };
}

async function hubRequest(remote, method, endpoint, payload, token) {
  const url = `${remote}${endpoint}`;
  const headers = {
    Accept: 'application/json',
    'User-Agent': 'moyu-cli-forward/1.0',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const init = { method, headers };
  if (payload !== undefined) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    init.body = JSON.stringify(payload);
  }

  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    return {
      status: 0,
      data: {
        ok: false,
        error: `Cannot reach Moyu Hub at ${remote}: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'Verify MOYU_REMOTE / ~/.moyu/config.json and confirm the Moyu Hub is running.',
      },
    };
  }

  const raw = await res.text();
  let data;
  try {
    data = raw.trim() ? JSON.parse(raw) : { ok: res.ok };
  } catch {
    data = { ok: false, error: `Non-JSON response from Hub (${res.status}): ${raw.slice(0, 240)}` };
  }
  if (!res.ok && data && typeof data === 'object' && data.ok === undefined) {
    data.ok = false;
  }
  if (res.status === 401 && data && typeof data === 'object' && !data.fix) {
    data.fix = 'Set MOYU_HUB_TOKEN or add "token" to ~/.moyu/config.json.';
  }
  return { status: res.status, data };
}

export async function runRemoteCommand(cmd, args, { remote, token }) {
  if (cmd === 'capabilities') {
    const { status, data } = await hubRequest(remote, 'GET', '/api/rpc/capabilities', undefined, token);
    if (status < 200 || status >= 300 || data.ok === false) {
      emitJson(data);
      return 1;
    }
    if (args.includes('--json')) {
      emitJson(data);
      return 0;
    }
    console.log(`${data.name || 'moyu'} v${data.version || '1.0.0'} (Hub: ${remote})`);
    console.log(`Hub vault root: ${data.default_vault_root || ''}`);
    if (Array.isArray(data.endpoints)) {
      console.log(`Endpoints: ${data.endpoints.join(', ')}`);
    }
    const readyList = Object.entries(data.providers || {})
      .filter(([, v]) => v?.ready)
      .map(([k, v]) => `${k}${v.key_configured ? '(key)' : '(keyless)'}`);
    console.log(`Providers ready: ${readyList.join(', ')}`);
    return 0;
  }

  if (cmd === 'recall') {
    if (args.length === 0) {
      return emitError(
        'Missing search query for `moyu recall`.',
        'moyu recall "<query>" [--top 5] [--max-chars 6000]',
      );
    }
    const { flags, positional } = parseFlags(args, new Set(['text', 'no-read-cache', 'no-corpus', 'help']));
    if (flags.help) {
      console.log('Usage: moyu recall "<query>" [--top 5] [--max-chars 6000] [--no-corpus] [--no-read-cache] [--text]');
      return 0;
    }
    const query = String(flags.query || positional.join(' ')).trim();
    if (!query) {
      return emitError(
        'Missing search query for `moyu recall`.',
        'moyu recall "<query>" [--top 5] [--max-chars 6000]',
      );
    }
    const payload = { query };
    if (flags.top !== undefined) payload.top = Number(flags.top);
    if (flags['max-chars'] !== undefined) payload.maxChars = Number(flags['max-chars']);
    if (flags['no-read-cache']) payload.noReadCache = true;
    if (flags['no-corpus']) payload.noCorpus = true;
    if (flags.text) payload.text = true;

    const { status, data } = await hubRequest(remote, 'POST', '/api/rpc/recall', payload, token);
    if (status < 200 || status >= 300 || data.ok === false) {
      emitJson(data);
      return 1;
    }
    if (flags.text && typeof data.text === 'string') {
      console.log(data.text);
      return 0;
    }
    emitJson(data);
    return 0;
  }

  if (cmd === 'corpus') {
    if (args.length === 0) {
      return emitError(
        'Missing subcommand for `moyu corpus`. Expected: list, search, show, backlinks, migrate.',
        'moyu corpus list [--limit 20]',
      );
    }
    const sub = args[0];
    if (sub === '-h' || sub === '--help' || sub === 'help') {
      console.log('Usage: moyu corpus <list|search|show|backlinks|migrate> [options]');
      return 0;
    }
    const { flags, positional } = parseFlags(args.slice(1), new Set(['help']));
    const payload = { subcommand: sub };
    if (flags.limit !== undefined) payload.limit = Number(flags.limit);
    if (flags.top !== undefined) payload.top = Number(flags.top);
    if (flags.kind) payload.kind = String(flags.kind);
    if (sub === 'search') payload.query = positional.join(' ');
    if (sub === 'show' || sub === 'backlinks') payload.canonId = positional[0] || '';
    const { status, data } = await hubRequest(remote, 'POST', '/api/rpc/corpus', payload, token);
    emitJson(data);
    return status >= 200 && status < 300 && data.ok !== false ? 0 : 1;
  }

  if (cmd === 'search') {
    if (args.length === 0) {
      return emitError(
        'Missing query or --objective for `moyu search`.',
        'moyu search --objective "<question>" --queries "<en_q1>" "<en_q2>"',
      );
    }
    if (args[0] === '-h' || args[0] === '--help' || args[0] === 'help') {
      console.log('Usage: moyu search --objective "<question>" --queries "<en_q1>" "<en_q2>" [--save-store <slug>]');
      console.log('       moyu search read --store <slug> [--id E01 | --question-id Q1] --goal "<focus>"');
      return 0;
    }
    if (args[0] === 'read' || args[0] === 'drill-down') {
      const { flags } = parseFlags(args.slice(1), new Set(['help']), new Set(['id', 'question-id']));
      const slug = normalizeSlug(flags.store || flags.slug || '');
      const goal = String(flags.goal || '').trim();
      if (!slug) {
        return emitError('Missing --store <slug> for `moyu search read`.', 'moyu search read --store <slug> --question-id Q1 --goal "<focus>"');
      }
      if (!goal) {
        return emitError('Missing --goal for `moyu search read`.', 'moyu search read --store <slug> --question-id Q1 --goal "<focus>"');
      }
      const payload = { subcommand: 'read', slug, goal };
      if (flags.id) payload.id = flags.id;
      if (flags['question-id']) payload.questionId = flags['question-id'];
      if (flags['max-chars'] !== undefined) payload.maxChars = Number(flags['max-chars']);
      if (flags.window !== undefined) payload.window = Number(flags.window);
      const { status, data } = await hubRequest(remote, 'POST', '/api/rpc/search', payload, token);
      emitJson(data);
      return status >= 200 && status < 300 && data.ok !== false ? 0 : 1;
    }

    const searchArgs = args[0] === 'search' ? args.slice(1) : args;
    const { flags, positional } = parseFlags(
      searchArgs,
      new Set(['deep', 'no-reuse', 'reuse-first', 'fetch-fulltext', 'help']),
      new Set(['queries', 'entities']),
    );
    const payload = { subcommand: 'search' };
    if (flags.objective) payload.objective = String(flags.objective);
    if (positional.length > 0) payload.query = positional.join(' ');
    if (flags.queries) payload.queries = flags.queries;
    if (flags.entities) payload.entities = flags.entities;
    if (flags.sources) payload.sources = String(flags.sources);
    if (flags.top !== undefined) payload.top = Number(flags.top);
    if (flags.timeout !== undefined) payload.timeout = Number(flags.timeout);
    if (flags['max-chars'] !== undefined) payload.maxChars = Number(flags['max-chars']);
    if (flags.deep) payload.deep = true;
    if (flags['no-reuse']) payload.noReuse = true;
    if (flags['reuse-ttl'] !== undefined) payload.reuseTtl = Number(flags['reuse-ttl']);
    if (flags['reuse-first']) payload.reuseFirst = true;
    if (flags['reuse-threshold'] !== undefined) payload.reuseThreshold = Number(flags['reuse-threshold']);
    if (flags['fetch-fulltext']) payload.fetchFulltext = true;
    if (flags['save-store']) payload.saveSlug = normalizeSlug(flags['save-store']);
    if (flags['question-id']) payload.questionId = String(flags['question-id']);

    const { status, data } = await hubRequest(remote, 'POST', '/api/rpc/search', payload, token);
    emitJson(data);
    return status >= 200 && status < 300 && data.ok !== false ? 0 : 1;
  }

  if (cmd === 'qgraph') {
    if (args.length === 0) {
      return emitError(
        'Missing subcommand for `moyu qgraph`. Expected: sync, plan, prompt, recompile, record, index, pivot, merge-pivot, check-report, vaults, focus, reuse-check.',
        'moyu qgraph sync --store <slug> --mermaid-file <graph.mmd>',
      );
    }
    const sub = args[0];
    if (sub === '-h' || sub === '--help' || sub === 'help') {
      console.log('Usage: moyu qgraph <vaults|index|plan|prompt|recompile|pivot|sync|merge-pivot|record|focus|reuse-check|check-report> [options]');
      return 0;
    }
    const { flags } = parseFlags(
      args.slice(1),
      new Set(['merge', 'include-all', 'all', 'allow-sim', 'strict-grounding', 'json', 'help']),
      new Set(['evidence', 'source-ref', 'discover', 'question-id']),
    );
    const payload = { subcommand: sub };
    if (flags.store || flags.slug) payload.slug = normalizeSlug(flags.store || flags.slug);
    if (flags['mermaid-file']) {
      const { text, error } = readLocalText(String(flags['mermaid-file']));
      if (error) return emitError(error, `moyu qgraph ${sub} --store <slug> --mermaid-file <graph.mmd>`);
      payload.mermaid = text;
    } else if (flags.mermaid) {
      payload.mermaid = String(flags.mermaid);
    }
    if (flags.merge) payload.merge = true;
    if (flags['include-all']) payload.includeAll = true;
    if (flags.all) payload.all = true;
    if (flags.mode) payload.mode = String(flags.mode);
    if (flags['budget-min'] !== undefined) payload.budgetMin = Number(flags['budget-min']);
    if (flags['allow-sim']) payload.allowSim = true;
    if (flags['strict-grounding']) payload.strictGrounding = true;
    if (flags.id) payload.id = String(flags.id);
    if (flags.gist) payload.gist = String(flags.gist);
    if (flags.status) payload.status = String(flags.status);
    if (flags.evidence) payload.evidence = flags.evidence;
    if (flags['source-ref']) payload.sourceRefs = flags['source-ref'];
    if (flags['report-ref']) payload.reportRef = String(flags['report-ref']);
    if (flags.discover) payload.discover = flags.discover;
    if (flags['discover-edge']) payload.discoverEdge = String(flags['discover-edge']);
    if (flags.node) payload.node = String(flags.node);
    if (flags.depth !== undefined) payload.depth = Number(flags.depth);
    if (flags['max-chars'] !== undefined) payload.maxChars = Number(flags['max-chars']);
    if (flags['question-id']) payload.questionId = flags['question-id'];
    if (flags.report) {
      const { text, error } = readLocalText(String(flags.report));
      if (error) return emitError(error, 'moyu qgraph check-report --store <slug> --report <report.md>');
      payload.reportMd = text;
    }

    const { status, data } = await hubRequest(remote, 'POST', '/api/rpc/qgraph', payload, token);
    emitJson(data);
    return status >= 200 && status < 300 && data.ok !== false ? 0 : 1;
  }

  if (cmd === 'pele') {
    if (args.length === 0) {
      return emitError(
        'Missing pele subcommand. Expected one of: render, edit, get, list.',
        'moyu pele render --file <graph.mmd> --format orca-html --out <out.html>',
      );
    }
    const sub = args[0];
    if (sub === '-h' || sub === '--help' || sub === 'help') {
      console.log('Usage: moyu pele <render|edit|get|list> [options]');
      return 0;
    }
    const { flags } = parseFlags(args.slice(1), new Set(['dashed', 'clear', 'json', 'help', 'save', 'no-save']));
    const payload = { subcommand: sub };

    if (sub === 'render') {
      if (!flags.out || flags.out === true) {
        return emitError('--out <path> is required.', 'moyu pele render --file <graph.mmd> --format orca-html --out <out.html>');
      }
      if (flags.file) {
        const { text, error } = readLocalText(String(flags.file));
        if (error) return emitError(error, 'moyu pele render --file <graph.mmd> --format orca-html --out <out.html>');
        payload.mermaid = text;
        if (!flags.title && flags.file !== '-') {
          payload.title = path.basename(String(flags.file), path.extname(String(flags.file)));
        }
      } else if (flags.mermaid) {
        payload.mermaid = String(flags.mermaid);
      } else if (flags.id) {
        payload.id = String(flags.id);
      } else {
        return emitError(
          'Provide exactly one of --file <graph.mmd>, --id <diagram-id>, or --mermaid "<str>".',
          'moyu pele render --file <graph.mmd> --format orca-html --out <out.html>',
        );
      }
      if (flags.format) payload.format = String(flags.format);
      if (flags.theme) payload.theme = String(flags.theme);
      if (flags.title) payload.title = String(flags.title);
      if (flags['no-save'] || flags.save === 'false' || flags.save === '0') {
        payload.save = false;
      } else if (flags.save) {
        payload.save = true;
      }

      const { status, data } = await hubRequest(remote, 'POST', '/api/rpc/pele', payload, token);
      if (status < 200 || status >= 300 || data.ok === false) {
        emitJson(data);
        return 1;
      }
      const { out, bytes } = writeLocalFile(String(flags.out), String(data.content || ''), String(data.encoding || 'utf8'));
      const { content: _c, encoding: _e, ...receipt } = data;
      emitJson({ ...receipt, out, bytes });
      return 0;
    }

    if (sub === 'edit') {
      const localFile = flags.file;
      if (localFile) {
        const { text, error } = readLocalText(String(localFile));
        if (error) return emitError(error, 'moyu pele edit --file <graph.mmd> --op update --node Q1 --label "<text>"');
        payload.mermaid = text;
      } else if (flags.id) {
        payload.id = String(flags.id);
      } else {
        return emitError(
          'Provide exactly one of --id <diagram-id> or --file <graph.mmd>.',
          'moyu pele edit --file <graph.mmd> --op update --node Q1 --label "<text>"',
        );
      }
      if (flags.op) payload.op = String(flags.op);
      if (flags.node) payload.node = String(flags.node);
      if (flags.label !== undefined) payload.label = String(flags.label);
      if (flags['edge-label'] !== undefined) payload.edgeLabel = String(flags['edge-label']);
      if (flags.dashed) payload.dashed = true;
      if (flags.clear) payload.clear = true;

      const { status, data } = await hubRequest(remote, 'POST', '/api/rpc/pele', payload, token);
      if (status < 200 || status >= 300 || data.ok === false) {
        emitJson(data);
        return 1;
      }
      if (localFile && typeof data.mermaid === 'string') {
        const abs = path.resolve(expandHome(String(localFile)));
        const tmp = `${abs}.${process.pid}.tmp`;
        writeFileSync(tmp, data.mermaid.endsWith('\n') ? data.mermaid : `${data.mermaid}\n`, 'utf8');
        renameSync(tmp, abs);
        data.file = abs;
      }
      emitJson(data);
      return 0;
    }

    if (sub === 'get') {
      if (flags.id) payload.id = String(flags.id);
    } else if (sub === 'list') {
      if (flags.limit !== undefined) payload.limit = Number(flags.limit);
    }
    const { status, data } = await hubRequest(remote, 'POST', '/api/rpc/pele', payload, token);
    emitJson(data);
    return status >= 200 && status < 300 && data.ok !== false ? 0 : 1;
  }

  if (cmd === 'brief') {
    if (args.length === 0) {
      return emitError(
        'Missing brief subcommand. Expected: render.',
        'moyu brief render --input <report.md> --target orca-visual --out <brief.html>',
      );
    }
    const sub = args[0];
    if (sub === '-h' || sub === '--help' || sub === 'help') {
      console.log('Usage: moyu brief render --input <report.md> [--store <slug>] --target orca-visual|standalone --out <out.html>');
      return 0;
    }
    if (sub !== 'render') {
      return emitError(
        `Unknown brief subcommand: ${sub}. Expected: render`,
        'moyu brief render --input <report.md> --target orca-visual --out <brief.html>',
      );
    }
    const { flags } = parseFlags(args.slice(1), new Set(['help', 'json']));
    if (!flags.out || flags.out === true) {
      return emitError('--out <path> is required.', 'moyu brief render --input <report.md> --target orca-visual --out <brief.html>');
    }
    const payload = { target: String(flags.target || 'standalone') };
    if (flags.title) payload.title = String(flags.title);
    if (flags.store || flags.slug) payload.slug = normalizeSlug(flags.store || flags.slug);
    if (flags.input) {
      const { text, error } = readLocalText(String(flags.input));
      if (error) return emitError(error, 'moyu brief render --input <report.md> --target orca-visual --out <brief.html>');
      payload.reportMd = text;
    } else if (!payload.slug) {
      return emitError('--input <report.md> or --store <slug> is required.', 'moyu brief render --input <report.md> --target orca-visual --out <brief.html>');
    }

    const { status, data } = await hubRequest(remote, 'POST', '/api/rpc/brief', payload, token);
    if (status < 200 || status >= 300 || data.ok === false) {
      emitJson(data);
      return 1;
    }
    const { out, bytes } = writeLocalFile(String(flags.out), String(data.html || ''), 'utf8');
    const { html: _h, ...receipt } = data;
    emitJson({ ...receipt, out, bytes });
    return 0;
  }

  return emitError(`Command "${cmd}" does not support remote forwarding.`, 'moyu help --agent');
}
