import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { renderMermaidSvg } from "../../../plugins/pele/dist/render.mjs";
import { renderBrief } from "../../../scripts/lib/brief-cli.mjs";
import { buildCapabilitiesManifest } from "../../../scripts/lib/capabilities.mjs";
import {
  backlinksCorpusNode,
  listCorpusNode,
  migrateToCorpusNode,
  searchCorpusNode,
  showCorpusNode,
} from "../../../scripts/lib/corpus-cli.mjs";
import {
  buildOrcaHtml,
  editDiagram,
  getDiagram,
  listDiagrams,
  readMergedDiagramStores,
  renderDiagram,
  upsertDiagramInStore,
} from "../../../scripts/lib/pele-cli.mjs";
import {
  DEFAULT_MAX_CHARS,
  DEFAULT_TOP,
  formatRecallText,
  recallVaults,
} from "../../../scripts/lib/recall-cli.mjs";
import { getPlaybook, listPlaybooks } from "../../../scripts/lib/playbook-cli.mjs";
import { isValidSlug } from "./vault-store.mjs";

const execFileAsync = promisify(execFile);

export const HUB_RPC_ENDPOINTS = [
  "/api/rpc/recall",
  "/api/rpc/corpus",
  "/api/rpc/search",
  "/api/rpc/qgraph",
  "/api/rpc/pele",
  "/api/rpc/brief",
  "/api/rpc/playbook",
  "/mcp",
  "/client/moyu",
  "/client/install.sh",
];

const VALID_QGRAPH_SUBCOMMANDS = new Set([
  "sync",
  "merge-pivot",
  "plan",
  "prompt",
  "recompile",
  "record",
  "index",
  "pivot",
  "check-report",
  "vaults",
  "focus",
  "reuse-check",
]);

const MUTATING_QGRAPH_SUBCOMMANDS = new Set(["sync", "merge-pivot", "record"]);
const VALID_PELE_FORMATS = new Set(["svg", "orca-html", "png"]);
const VALID_PELE_THEMES = new Set(["auto", "paper", "obsidian", "dark"]);
const ORCA_HTML_MAX_BYTES = 512 * 1024;

function rpcError(statusCode, error, fix) {
  const err = new Error(error);
  err.statusCode = statusCode;
  err.payload = {
    ok: false,
    error,
    ...(fix ? { fix } : {}),
  };
  return err;
}

/**
 * Strictly resolve a vault slug (or absolute path strictly inside vaultRoot) into `<vaultRoot>/<slug>`.
 * Rejects `..`, null bytes, nested traversal, or any path escaping `vaultRoot` with HTTP 400.
 */
export function resolveSafeVaultDir(vaultRoot, rawSlug) {
  const raw = String(rawSlug ?? "").trim();
  if (!raw) {
    throw rpcError(400, "Missing vault slug.", 'Provide a valid vault slug, e.g. "kv-cache-serving".');
  }
  if (raw.includes("\0") || raw.includes("..")) {
    throw rpcError(400, `Invalid vault slug "${raw}": path traversal is not allowed.`);
  }

  const resolvedRoot = path.resolve(vaultRoot);

  // If caller passed an absolute path, only allow a direct child strictly inside vaultRoot.
  if (path.isAbsolute(raw)) {
    const candidate = path.resolve(raw);
    const rel = path.relative(resolvedRoot, candidate);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes("/") || rel.includes("\\")) {
      throw rpcError(400, `Vault path "${raw}" is outside vaultRoot and rejected.`);
    }
    if (!isValidSlug(rel)) {
      throw rpcError(400, `Invalid vault slug "${rel}".`);
    }
    return { slug: rel, storeDir: candidate };
  }

  // Relative path must be a single clean slug segment (no slashes or backslashes).
  if (raw.includes("/") || raw.includes("\\") || !isValidSlug(raw)) {
    throw rpcError(400, `Invalid vault slug "${raw}". Expected a single slug like "my-topic".`);
  }

  const storeDir = path.resolve(resolvedRoot, raw);
  const rel = path.relative(resolvedRoot, storeDir);
  if (rel !== raw || !storeDir.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw rpcError(400, `Vault slug "${raw}" escapes vaultRoot.`);
  }
  return { slug: raw, storeDir };
}

function toStringArray(value) {
  if (Array.isArray(value)) {
    return value.map((v) => String(v ?? "").trim()).filter(Boolean);
  }
  if (typeof value === "string" && value.trim()) {
    return [value.trim()];
  }
  return [];
}

async function runPythonJson(scriptPath, args, { env, timeoutMs = 120_000 } = {}) {
  const pythonBin = env?.PYTHON || process.env.PYTHON || "python3";
  let stdout = "";
  let stderr = "";
  let exitCode = 0;

  try {
    const res = await execFileAsync(pythonBin, [scriptPath, ...args], {
      env,
      maxBuffer: 12 * 1024 * 1024,
      timeout: timeoutMs,
    });
    stdout = res.stdout || "";
    stderr = res.stderr || "";
  } catch (err) {
    stdout = err.stdout || "";
    stderr = err.stderr || "";
    exitCode = typeof err.code === "number" ? err.code : 1;
  }

  const trimmed = String(stdout).trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      return { exitCode, data: parsed };
    } catch {
      // fall through to structured error
    }
  }

  return {
    exitCode: exitCode || 1,
    data: {
      ok: false,
      error: (stderr || trimmed || `Subprocess exited with code ${exitCode}`).trim(),
    },
  };
}

function inferMermaidTitle(mermaid, diagramType) {
  for (const raw of String(mermaid || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("%%")) continue;
    const m = line.match(/^title\s*:\s*(.+)$/i) || line.match(/^title\s+(.+)$/i);
    if (m && m[1].trim()) return m[1].trim().slice(0, 80);
    const acc = line.match(/^accTitle\s*:\s*(.+)$/i);
    if (acc && acc[1].trim()) return acc[1].trim().slice(0, 80);
  }
  const pretty = diagramType ? diagramType.replace(/[-_]/g, " ") : "diagram";
  return `Untitled ${pretty}`;
}

export function createHubRpc({ repoRoot, vaultRoot, corpusRoot, peleDataDir, peleEnv, token, broadcast }) {
  const quickScript = path.join(
    repoRoot,
    "plugins",
    "pstack",
    "skills",
    "topic-research",
    "scripts",
    "ops",
    "quick.py",
  );
  const qgraphScript = path.join(
    repoRoot,
    "plugins",
    "pstack",
    "skills",
    "topic-research",
    "scripts",
    "ops",
    "qgraph.py",
  );

  function buildHubEnv() {
    return {
      ...(peleEnv || process.env),
      MOYU_VAULT_ROOT: vaultRoot,
      ...(peleDataDir ? { PELE_DATA_DIR: peleDataDir } : {}),
    };
  }

  function handleCapabilities() {
    const manifest = buildCapabilitiesManifest(buildHubEnv(), { repoRoot });
    return {
      statusCode: 200,
      body: {
        ok: true,
        ...manifest,
        hub: true,
        auth_required: Boolean(token),
        endpoints: HUB_RPC_ENDPOINTS,
      },
    };
  }

  function handleRecall(body = {}) {
    const query = String(body.query ?? "").trim();
    if (!query) {
      throw rpcError(
        400,
        "Missing search query for `moyu recall`.",
        'moyu recall "<query>" [--top 5] [--max-chars 6000]',
      );
    }

    const top = body.top !== undefined ? Number(body.top) : DEFAULT_TOP;
    if (!Number.isFinite(top) || top <= 0) {
      throw rpcError(400, `Invalid top value "${body.top}". Expected a positive integer.`, `moyu recall "${query}" --top 5`);
    }

    const maxChars = body.maxChars !== undefined ? Number(body.maxChars) : DEFAULT_MAX_CHARS;
    if (!Number.isFinite(maxChars) || maxChars < 200) {
      throw rpcError(
        400,
        `Invalid maxChars value "${body.maxChars}". Expected an integer >= 200.`,
        `moyu recall "${query}" --max-chars 6000`,
      );
    }

    const result = recallVaults({
      query,
      top,
      vaultRoot,
      maxChars,
      includeReadCache: !body.noReadCache,
      includeCorpus: !body.noCorpus,
      corpusRoot: body.corpusRoot || corpusRoot || "",
      env: buildHubEnv(),
    });

    if (!result.ok) {
      return { statusCode: 400, body: result };
    }

    if (body.text) {
      return {
        statusCode: 200,
        body: {
          ...result,
          text: formatRecallText(result, maxChars),
        },
      };
    }

    return { statusCode: 200, body: result };
  }

  async function handleSearch(body = {}) {
    if (!existsSync(quickScript)) {
      throw rpcError(500, `Missing quick search script: ${quickScript}`, "moyu doctor");
    }

    const sub = String(body.subcommand || "search").trim().toLowerCase();
    const env = buildHubEnv();

    if (sub === "read" || sub === "drill-down") {
      const { storeDir } = resolveSafeVaultDir(vaultRoot, body.slug ?? body.store);
      const goal = String(body.goal ?? "").trim();
      if (!goal) {
        throw rpcError(
          400,
          'Missing "goal" for search read.',
          'moyu search read --store <slug> --question-id Q1 --goal "<focus>"',
        );
      }

      const args = ["read", "--store", storeDir, "--goal", goal];
      const ids = toStringArray(body.id ?? body.ids);
      if (ids.length > 0) args.push("--id", ...ids);
      const qids = toStringArray(body.questionId ?? body.questionIds);
      if (qids.length > 0) args.push("--question-id", ...qids);
      if (body.maxChars !== undefined) args.push("--max-chars", String(body.maxChars));
      if (body.window !== undefined) args.push("--window", String(body.window));

      const { exitCode, data } = await runPythonJson(quickScript, args, { env });
      if (exitCode !== 0 || data?.ok === false) {
        return { statusCode: 400, body: { ok: false, ...data } };
      }
      return { statusCode: 200, body: { ok: true, ...data } };
    }

    if (sub !== "search") {
      throw rpcError(
        400,
        `Unknown search subcommand "${sub}". Expected "search" or "read".`,
        'moyu search --objective "<question>" --queries "<en_q1>" "<en_q2>"',
      );
    }

    const objective = String(body.objective ?? "").trim();
    const query = String(body.query ?? "").trim();
    const queries = toStringArray(body.queries);
    const entities = toStringArray(body.entities);

    if (!objective && !query && queries.length === 0) {
      throw rpcError(
        400,
        "Missing query or objective for `moyu search`.",
        'moyu search --objective "<question>" --queries "<en_q1>" "<en_q2>"',
      );
    }

    const args = ["search", "--vault-root", vaultRoot];
    if (objective) args.push("--objective", objective);
    if (queries.length > 0) args.push("--queries", ...queries);
    if (entities.length > 0) args.push("--entities", ...entities);
    if (body.sources) args.push("--sources", String(body.sources));
    if (body.top !== undefined) args.push("--top", String(body.top));
    if (body.timeout !== undefined) args.push("--timeout", String(body.timeout));
    if (body.maxChars !== undefined) args.push("--max-chars", String(body.maxChars));
    if (body.deep) args.push("--deep");
    if (body.noReuse) args.push("--no-reuse");
    if (body.reuseTtl !== undefined) args.push("--reuse-ttl", String(body.reuseTtl));
    if (body.reuseFirst) args.push("--reuse-first");
    if (body.reuseThreshold !== undefined) args.push("--reuse-threshold", String(body.reuseThreshold));
    if (body.fetchFulltext) args.push("--fetch-fulltext");
    if (body.corpusRoot || corpusRoot) args.push("--corpus-root", String(body.corpusRoot || corpusRoot));

    let savedSlug = null;
    if (body.saveSlug || body.saveStore) {
      const resolved = resolveSafeVaultDir(vaultRoot, body.saveSlug ?? body.saveStore);
      savedSlug = resolved.slug;
      args.push("--save-store", resolved.storeDir);
    }
    if (body.questionId) args.push("--question-id", String(body.questionId));
    if (query) args.push(query);

    const { exitCode, data } = await runPythonJson(quickScript, args, { env });
    if (exitCode !== 0 || data?.ok === false) {
      return { statusCode: 400, body: { ok: false, ...data } };
    }
    if (savedSlug && broadcast) {
      broadcast({ type: "vault-changed", slug: savedSlug, timestamp: new Date().toISOString() });
    }
    return { statusCode: 200, body: { ok: true, ...data } };
  }

  async function handleQgraph(body = {}) {
    if (!existsSync(qgraphScript)) {
      throw rpcError(500, `Missing qgraph script: ${qgraphScript}`, "moyu doctor");
    }

    const sub = String(body.subcommand || "").trim().toLowerCase();
    if (!sub || !VALID_QGRAPH_SUBCOMMANDS.has(sub)) {
      throw rpcError(
        400,
        `Invalid or missing qgraph subcommand "${sub}". Expected one of: ${Array.from(VALID_QGRAPH_SUBCOMMANDS).join(", ")}.`,
        "moyu qgraph vaults",
      );
    }

    const env = buildHubEnv();

    if (sub === "vaults") {
      const { exitCode, data } = await runPythonJson(qgraphScript, ["vaults", "--vault-root", vaultRoot], { env });
      if (exitCode !== 0 || data?.ok === false) {
        return { statusCode: 400, body: { ok: false, ...data } };
      }
      return { statusCode: 200, body: { ok: true, ...data } };
    }

    const { slug, storeDir } = resolveSafeVaultDir(vaultRoot, body.slug ?? body.store);
    const args = [sub, "--store", storeDir];

    let tmpDir = null;
    try {
      if (sub === "sync" || sub === "merge-pivot") {
        const mermaidText = typeof body.mermaid === "string" ? body.mermaid : "";
        if (!mermaidText.trim()) {
          throw rpcError(
            400,
            `Missing "mermaid" text for qgraph ${sub}.`,
            `moyu qgraph ${sub} --store ${slug} --mermaid-file <graph.mmd>`,
          );
        }
        tmpDir = await mkdtemp(path.join(os.tmpdir(), "moyu-hub-qgraph-"));
        const mmdPath = path.join(tmpDir, "graph.mmd");
        await writeFile(mmdPath, mermaidText, "utf8");
        args.push("--mermaid-file", mmdPath);
        if (sub === "sync" && body.merge) {
          args.push("--merge");
        }
      } else if (sub === "plan") {
        if (body.includeAll) args.push("--include-all");
      } else if (sub === "prompt" || sub === "recompile") {
        if (body.node) args.push("--node", String(body.node));
        if (body.all) args.push("--all");
        if (body.mode) args.push("--mode", String(body.mode));
        if (body.budgetMin !== undefined) args.push("--budget-min", String(body.budgetMin));
        if (sub === "prompt" && body.allowSim) args.push("--allow-sim");
        if (sub === "recompile" && (body.corpusRoot || corpusRoot)) {
          args.push("--corpus-root", String(body.corpusRoot || corpusRoot));
        }
      } else if (sub === "record") {
        if (!body.id) {
          throw rpcError(400, 'Missing "id" for qgraph record.', `moyu qgraph record --store ${slug} --id Q1 --gist "..." --status verified`);
        }
        if (!body.gist) {
          throw rpcError(400, 'Missing "gist" for qgraph record.', `moyu qgraph record --store ${slug} --id ${body.id} --gist "..." --status verified`);
        }
        if (!body.status) {
          throw rpcError(400, 'Missing "status" for qgraph record.', `moyu qgraph record --store ${slug} --id ${body.id} --gist "..." --status verified`);
        }
        args.push("--id", String(body.id), "--gist", String(body.gist), "--status", String(body.status));
        const ev = toStringArray(body.evidence);
        if (ev.length > 0) args.push("--evidence", ...ev);
        const srcRefs = toStringArray(body.sourceRefs ?? body.sourceRef);
        if (srcRefs.length > 0) args.push("--source-ref", ...srcRefs);
        if (body.reportRef) args.push("--report-ref", String(body.reportRef));
        const discovers = toStringArray(body.discover);
        for (const d of discovers) {
          args.push("--discover", d);
        }
        if (body.discoverEdge) args.push("--discover-edge", String(body.discoverEdge));
      } else if (sub === "index") {
        if (body.maxChars !== undefined) args.push("--max-chars", String(body.maxChars));
      } else if (sub === "pivot") {
        if (body.node) args.push("--node", String(body.node));
        if (body.maxChars !== undefined) args.push("--max-chars", String(body.maxChars));
      } else if (sub === "focus") {
        if (body.node) args.push("--node", String(body.node));
        if (body.depth !== undefined) args.push("--depth", String(body.depth));
      } else if (sub === "reuse-check") {
        args.push("--vault-root", vaultRoot);
        const qids = toStringArray(body.questionId ?? body.questionIds);
        if (qids.length > 0) args.push("--question-id", ...qids);
      } else if (sub === "check-report") {
        if (body.mode) args.push("--mode", String(body.mode));
        if (body.strictGrounding) args.push("--strict-grounding");
        if (body.corpusRoot || corpusRoot) args.push("--corpus-root", String(body.corpusRoot || corpusRoot));
        if (typeof body.reportMd === "string") {
          tmpDir = await mkdtemp(path.join(os.tmpdir(), "moyu-hub-qgraph-"));
          const repPath = path.join(tmpDir, "report.md");
          await writeFile(repPath, body.reportMd, "utf8");
          args.push("--report", repPath);
        }
      }

      const { exitCode, data } = await runPythonJson(qgraphScript, args, { env });
      if (sub === "check-report") {
        const hasErrors = Array.isArray(data?.errors) && data.errors.length > 0;
        if (data?.ok === false) {
          return { statusCode: 400, body: data };
        }
        return {
          statusCode: 200,
          body: { ok: exitCode === 0 && !hasErrors, ...data },
        };
      }
      if (exitCode !== 0 || data?.ok === false) {
        return { statusCode: 400, body: { ok: false, ...data } };
      }
      if (MUTATING_QGRAPH_SUBCOMMANDS.has(sub) && broadcast) {
        broadcast({ type: "vault-changed", slug, timestamp: new Date().toISOString() });
      }
      return { statusCode: 200, body: { ok: true, ...data } };
    } finally {
      if (tmpDir) {
        await rm(tmpDir, { recursive: true, force: true });
      }
    }
  }

  async function handlePele(body = {}) {
    const sub = String(body.subcommand ?? body.action ?? "").trim().toLowerCase();
    const hubEnv = buildHubEnv();

    if (sub === "list") {
      const res = listDiagrams({ limit: body.limit, dataDir: peleDataDir, env: hubEnv });
      return { statusCode: res.ok ? 200 : 400, body: res };
    }

    if (sub === "get") {
      const res = getDiagram({ id: body.id, dataDir: peleDataDir, env: hubEnv });
      return { statusCode: res.ok ? 200 : 400, body: res };
    }

    if (sub === "render") {
      const format = String(body.format || "svg").trim().toLowerCase();
      if (!VALID_PELE_FORMATS.has(format)) {
        throw rpcError(
          400,
          `Invalid format "${format}". Expected one of: svg, orca-html, png.`,
          "moyu pele render --file <graph.mmd> --format orca-html --out <out.html>",
        );
      }
      const theme = String(body.theme || "auto").trim().toLowerCase();
      if (!VALID_PELE_THEMES.has(theme)) {
        throw rpcError(400, `Invalid theme "${theme}". Expected one of: auto, paper, obsidian, dark.`);
      }

      const hasMermaid = typeof body.mermaid === "string" && body.mermaid.trim().length > 0;
      const hasId = typeof body.id === "string" && body.id.trim().length > 0;
      if (hasMermaid === hasId) {
        throw rpcError(
          400,
          'Provide exactly one of "mermaid" or "id" for pele render.',
          "moyu pele render --file <graph.mmd> --format orca-html --out <out.html>",
        );
      }

      let mermaid = "";
      let resolvedTitle = typeof body.title === "string" ? body.title.trim() : "";
      let diagramId = null;

      if (hasId) {
        const store = readMergedDiagramStores(peleDataDir, hubEnv);
        const found = store.diagrams.find((d) => d.id === body.id.trim());
        if (!found) {
          throw rpcError(404, `Diagram "${body.id}" not found.`, "moyu pele list --json");
        }
        mermaid = found.mermaid;
        diagramId = found.id;
        if (!resolvedTitle) resolvedTitle = found.title;
      } else {
        mermaid = body.mermaid;
      }

      const renderTheme = format === "png" && theme === "auto" ? "paper" : theme;
      const rendered = renderMermaidSvg(mermaid, {
        theme: renderTheme,
        padding: 16,
        withBackground: format === "svg" && renderTheme !== "auto",
      });
      if (!rendered.ok) {
        return {
          statusCode: 400,
          body: {
            ok: false,
            error: rendered.error,
            fix: "moyu pele render --file <graph.mmd> --format orca-html --out <out.html>",
          },
        };
      }

      const trimmedMermaid = mermaid.trim();
      const finalTitle = resolvedTitle || inferMermaidTitle(trimmedMermaid, rendered.diagramType);
      const shouldSave = !hasId && body.save !== false && !body.noSave;
      const maybeAutoSave = (meta) => {
        if (!shouldSave) {
          return { ...(diagramId ? { id: diagramId } : {}), saved: false };
        }
        const store = readMergedDiagramStores(peleDataDir, hubEnv);
        const crossMatch = !store.explicit
          ? store.diagrams.find(
              (d) =>
                String(d.title || "").trim() === finalTitle &&
                String(d.mermaid || "").trim() === trimmedMermaid,
            ) || null
          : null;
        const { entry } = upsertDiagramInStore(store.primaryDir, {
          id: crossMatch?.id,
          createdAt: crossMatch?.createdAt,
          title: finalTitle,
          mermaid: trimmedMermaid,
          preset: theme,
          diagramType: meta.diagramType,
          width: meta.width,
          height: meta.height,
          deduplicateByContent: true,
        });
        broadcast?.({ type: "pele-changed", id: entry.id, timestamp: new Date().toISOString() });
        return { saved: true, id: entry.id, dataDir: store.primaryDir };
      };

      if (format === "svg") {
        const content = `<?xml version="1.0" encoding="UTF-8"?>\n${rendered.svg}\n`;
        const saveMeta = maybeAutoSave(rendered);
        return {
          statusCode: 200,
          body: {
            ok: true,
            format: "svg",
            encoding: "utf8",
            content,
            bytes: Buffer.byteLength(content, "utf8"),
            nodeCount: rendered.nodeCount,
            pivotNode: rendered.pivotNode,
            diagramType: rendered.diagramType,
            width: rendered.width,
            height: rendered.height,
            ...saveMeta,
          },
        };
      }

      if (format === "orca-html") {
        const content = buildOrcaHtml({
          svg: rendered.svg,
          mermaid: trimmedMermaid,
          title: finalTitle,
          theme,
          pivotNode: rendered.pivotNode,
          nodes: rendered.nodes,
          diagramId,
        });
        const bytes = Buffer.byteLength(content, "utf8");
        if (bytes >= ORCA_HTML_MAX_BYTES) {
          return {
            statusCode: 400,
            body: {
              ok: false,
              error: `Generated orca-html exceeds 512 KB Orca inline visual limit (${bytes} bytes).`,
              hint: "Use `moyu qgraph focus --depth 1` to narrow large graphs before rendering.",
            },
          };
        }
        const saveMeta = maybeAutoSave(rendered);
        return {
          statusCode: 200,
          body: {
            ok: true,
            format: "orca-html",
            encoding: "utf8",
            content,
            bytes,
            nodeCount: rendered.nodeCount,
            pivotNode: rendered.pivotNode,
            diagramType: rendered.diagramType,
            width: rendered.width,
            height: rendered.height,
            ...saveMeta,
          },
        };
      }

      // png: render via pele-cli into temp file and return base64 content
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "moyu-hub-pele-"));
      try {
        const outPng = path.join(tmpDir, "out.png");
        const res = renderDiagram({
          mermaid,
          format: "png",
          theme: renderTheme,
          title: finalTitle,
          out: outPng,
          save: false,
          dataDir: peleDataDir,
          env: hubEnv,
        });
        if (!res.ok) {
          return { statusCode: 400, body: res };
        }
        const buf = await readFile(outPng);
        const saveMeta = maybeAutoSave(res);
        return {
          statusCode: 200,
          body: {
            ok: true,
            format: "png",
            encoding: "base64",
            content: buf.toString("base64"),
            bytes: buf.length,
            nodeCount: res.nodeCount,
            pivotNode: res.pivotNode,
            diagramType: res.diagramType,
            width: res.width,
            height: res.height,
            ...saveMeta,
          },
        };
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    }

    if (sub === "edit") {
      const hasMermaid = typeof body.mermaid === "string" && body.mermaid.trim().length > 0;
      const hasId = typeof body.id === "string" && body.id.trim().length > 0;
      if (hasMermaid === hasId) {
        throw rpcError(
          400,
          'Provide exactly one of "mermaid" or "id" for pele edit.',
          'moyu pele edit --file <graph.mmd> --op update --node Q1 --label "<text>"',
        );
      }

      if (hasId) {
        const res = editDiagram({
          id: body.id.trim(),
          op: body.op,
          node: body.node,
          label: body.label,
          edgeLabel: body.edgeLabel,
          dashed: Boolean(body.dashed),
          clear: Boolean(body.clear),
          dataDir: peleDataDir,
          env: hubEnv,
        });
        if (res.ok) {
          broadcast?.({ type: "pele-changed", id: res.id, timestamp: new Date().toISOString() });
        }
        return { statusCode: res.ok ? 200 : 400, body: res };
      }

      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "moyu-hub-pele-edit-"));
      try {
        const tmpFile = path.join(tmpDir, "graph.mmd");
        await writeFile(tmpFile, body.mermaid, "utf8");
        const res = editDiagram({
          file: tmpFile,
          op: body.op,
          node: body.node,
          label: body.label,
          edgeLabel: body.edgeLabel,
          dashed: Boolean(body.dashed),
          clear: Boolean(body.clear),
          dataDir: peleDataDir,
          env: hubEnv,
        });
        if (!res.ok) {
          return { statusCode: 400, body: res };
        }
        const { file: _omitTmpFile, ...clean } = res;
        return { statusCode: 200, body: clean };
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    }

    throw rpcError(
      400,
      `Unknown pele subcommand "${sub}". Expected: render, edit, get, list.`,
      "moyu pele render --file <graph.mmd> --format orca-html --out <out.html>",
    );
  }

  async function handleBrief(body = {}) {
    const target = String(body.target || "standalone").trim().toLowerCase();
    let storeDir = null;
    if (body.slug || body.store) {
      storeDir = resolveSafeVaultDir(vaultRoot, body.slug ?? body.store).storeDir;
    }

    const hasInlineReport = typeof body.reportMd === "string" && body.reportMd.trim().length > 0;
    if (!hasInlineReport && !storeDir) {
      throw rpcError(
        400,
        'Provide "reportMd" (Markdown text) or "slug" with a saved report.md.',
        "moyu brief render --input <report.md> --target orca-visual --out <brief.html>",
      );
    }

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "moyu-hub-brief-"));
    try {
      let inputPath;
      if (hasInlineReport) {
        inputPath = path.join(tmpDir, "report.md");
        await writeFile(inputPath, body.reportMd, "utf8");
      } else {
        inputPath = path.join(storeDir, "report.md");
        if (!existsSync(inputPath)) {
          throw rpcError(404, `Vault "${body.slug}" does not have a report.md yet.`);
        }
      }

      const outPath = path.join(tmpDir, "brief.html");
      const res = renderBrief({
        input: inputPath,
        store: storeDir || undefined,
        target,
        out: outPath,
        title: body.title,
      });
      if (!res.ok) {
        return { statusCode: 400, body: res };
      }
      const html = await readFile(outPath, "utf8");
      return {
        statusCode: 200,
        body: {
          ok: true,
          target: res.target,
          title: res.title,
          html,
          bytes: res.bytes,
          hasGraphSvg: res.hasGraphSvg,
          evidenceCount: res.evidenceCount,
        },
      };
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }

  function handleCorpus(body = {}) {
    const sub = String(body.subcommand ?? body.action ?? "list").trim().toLowerCase();
    const env = buildHubEnv();
    const effectiveCorpusRoot = body.corpusRoot || corpusRoot || "";
    if (sub === "list") {
      const res = listCorpusNode({
        corpusRoot: effectiveCorpusRoot,
        limit: body.limit !== undefined ? Number(body.limit) : 20,
        kind: body.kind || "",
        env,
      });
      return { statusCode: res.ok ? 200 : 400, body: res };
    }
    if (sub === "search") {
      const res = searchCorpusNode({
        query: body.query || "",
        top: body.top !== undefined ? Number(body.top) : 8,
        kind: body.kind || "",
        corpusRoot: effectiveCorpusRoot,
        env,
      });
      return { statusCode: res.ok ? 200 : 400, body: res };
    }
    if (sub === "show") {
      const res = showCorpusNode({
        canonId: body.canonId ?? body.id ?? "",
        corpusRoot: effectiveCorpusRoot,
        env,
      });
      if (!res.ok) {
        const isNotFound = /not found/i.test(res.error || "");
        return { statusCode: isNotFound ? 404 : 400, body: res };
      }
      return { statusCode: 200, body: res };
    }
    if (sub === "backlinks") {
      const res = backlinksCorpusNode({
        canonId: body.canonId ?? body.id ?? "",
        corpusRoot: effectiveCorpusRoot,
        vaultRoot,
        env,
      });
      if (!res.ok) {
        const isNotFound = /not found/i.test(res.error || "");
        return { statusCode: isNotFound ? 404 : 400, body: res };
      }
      return { statusCode: 200, body: res };
    }
    if (sub === "migrate") {
      const res = migrateToCorpusNode({
        vaultRoot,
        cacheDir: body.cacheDir || "",
        corpusRoot: effectiveCorpusRoot,
        env,
      });
      return { statusCode: res.ok ? 200 : 400, body: res };
    }
    throw rpcError(
      400,
      `Unknown corpus subcommand "${sub}". Expected: list, search, show, backlinks, migrate.`,
      "moyu corpus list",
    );
  }

  async function handlePlaybook(body = {}) {
    const rawSub = String(body.subcommand ?? body.action ?? "").trim().toLowerCase();
    const sub = rawSub || (body.name ? "get" : "list");

    if (sub === "list") {
      const res = await listPlaybooks({
        query: typeof body.query === "string" ? body.query : "",
        category: typeof body.category === "string" ? body.category : "",
        repoRoot,
      });
      return { statusCode: res.ok ? 200 : 400, body: res };
    }

    if (sub === "get") {
      const res = await getPlaybook(body.name, { repoRoot });
      if (!res.ok) {
        const isNotFound = /Unknown playbook/.test(res.error || "");
        return { statusCode: isNotFound ? 404 : 400, body: res };
      }
      return { statusCode: 200, body: res };
    }

    throw rpcError(
      400,
      `Unknown playbook action "${sub}". Expected "list" or "get".`,
      "moyu playbook list",
    );
  }

  return {
    handleCapabilities,
    handleRecall,
    handleCorpus,
    handleSearch,
    handleQgraph,
    handlePele,
    handleBrief,
    handlePlaybook,
  };
}
