import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { readMergedDiagramStores } from "../../../scripts/lib/pele-cli.mjs";
import { renderMermaidSvg } from "./pele-renderer.mjs";

const SAFE_DIAGRAM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const studioCache = new Map();

async function loadStudioModules(repoRoot) {
  const key = path.resolve(repoRoot);
  if (studioCache.has(key)) return studioCache.get(key);

  const backendDir = path.join(key, "plugins", "pstack", "sidecars", "studio", "backend");
  const metaPath = path.join(backendDir, "metadata-zh.mjs");
  const graphPath = path.join(backendDir, "playbook-graphs.mjs");

  const bundle = {
    SCENARIOS: [],
    PLAYBOOK_META: {},
    SKILL_META: {},
    PRINCIPLE_META: {},
    PLAYBOOK_GRAPHS: {},
  };

  try {
    if (existsSync(metaPath)) {
      const mod = await import(pathToFileURL(metaPath).href);
      bundle.SCENARIOS = Array.isArray(mod.SCENARIOS) ? mod.SCENARIOS : [];
      bundle.PLAYBOOK_META = mod.PLAYBOOK_META || {};
      bundle.SKILL_META = mod.SKILL_META || {};
      bundle.PRINCIPLE_META = mod.PRINCIPLE_META || {};
    }
  } catch {
    // fallback to empty metadata maps
  }

  try {
    if (existsSync(graphPath)) {
      const mod = await import(pathToFileURL(graphPath).href);
      bundle.PLAYBOOK_GRAPHS = mod.PLAYBOOK_GRAPHS || {};
    }
  } catch {
    // fallback to empty graphs map
  }

  studioCache.set(key, bundle);
  return bundle;
}

async function readTextSafe(filePath) {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

async function readJsonSafe(filePath) {
  const raw = await readTextSafe(filePath);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function parseFrontmatter(markdown) {
  const text = String(markdown || "");
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) {
    return { data: {}, body: text };
  }
  const endIdx = text.search(/\r?\n---\r?\n/);
  if (endIdx === -1) return { data: {}, body: text };
  const rawBlock = text.slice(4, endIdx);
  const afterMatch = text.slice(endIdx).match(/^\r?\n---\r?\n/);
  const body = text.slice(endIdx + (afterMatch ? afterMatch[0].length : 5));
  const data = {};
  let currentKey = null;

  for (const line of rawBlock.split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (kv) {
      currentKey = kv[1];
      let val = kv[2].trim();
      if (val === ">" || val === "|" || val === ">-" || val === "|-") {
        data[currentKey] = "";
      } else {
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        data[currentKey] = val;
      }
    } else if (currentKey && /^\s+/.test(line)) {
      const chunk = line.trim();
      if (chunk) {
        data[currentKey] = data[currentKey] ? `${data[currentKey]} ${chunk}` : chunk;
      }
    }
  }
  return { data, body };
}

function makeHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function extractFirstParagraph(markdown) {
  const lines = String(markdown || "").split(/\r?\n/);
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith("#") || t.startsWith("---") || t.startsWith(">") || t.startsWith("```")) continue;
    return t.replace(/[`*_]/g, "").slice(0, 160);
  }
  return "";
}

function extractH1(markdown, fallback) {
  for (const line of String(markdown || "").split(/\r?\n/)) {
    const m = line.match(/^#\s+(.+)$/);
    if (m && m[1].trim()) return m[1].trim();
  }
  return fallback;
}

function buildScenarioMap(scenarios) {
  const map = new Map();
  for (const sc of scenarios || []) {
    map.set(sc.id, sc);
  }
  return map;
}

export async function getPstackPlaybookSummaries(repoRoot) {
  const studio = await loadStudioModules(repoRoot);
  const scenarioMap = buildScenarioMap(studio.SCENARIOS);
  const playbooksDir = path.join(repoRoot, "plugins", "pstack", "skills", "poteto-mode", "playbooks");
  if (!existsSync(playbooksDir)) return [];

  const entries = await readdir(playbooksDir, { withFileTypes: true });
  const items = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const id = entry.name.replace(/\.md$/i, "");
    const raw = await readTextSafe(path.join(playbooksDir, entry.name));
    const meta = studio.PLAYBOOK_META[id] || null;
    const scenarioObj = meta?.scenario ? scenarioMap.get(meta.scenario) : null;
    items.push({
      id,
      name: id,
      title: meta?.titleZh || extractH1(raw, id),
      titleZh: meta?.titleZh || extractH1(raw, id),
      titleEn: meta?.titleEn || extractH1(raw, id),
      summary: meta?.shortDesc || extractFirstParagraph(raw),
      category: meta?.scenario || "workflow",
      categoryLabel: scenarioObj?.titleZh || meta?.intensityLabel || "剧本",
      intensityLabel: meta?.intensityLabel || "",
      hasGraph: Boolean(studio.PLAYBOOK_GRAPHS[id]),
      command: `/poteto-mode ${id}`,
    });
  }

  // Keep canonical PLAYBOOK_META order first, then alphabetical for any extras
  const metaOrder = new Map(Object.keys(studio.PLAYBOOK_META).map((k, idx) => [k, idx]));
  items.sort((a, b) => {
    const ai = metaOrder.has(a.id) ? metaOrder.get(a.id) : 9999;
    const bi = metaOrder.has(b.id) ? metaOrder.get(b.id) : 9999;
    if (ai !== bi) return ai - bi;
    return a.id.localeCompare(b.id);
  });
  return items;
}

export async function getPluginDetail(pluginId, { repoRoot, peleDataDir, env } = {}) {
  const id = String(pluginId || "").trim().toLowerCase();
  if (!["pstack", "pele", "focus"].includes(id)) {
    throw makeHttpError(404, `Unknown plugin: "${pluginId}". Expected pstack, pele, or focus.`);
  }

  const pluginDir = path.join(repoRoot, "plugins", id);
  const manifest = await readJsonSafe(path.join(pluginDir, "plugin.json"));

  if (id === "pstack") {
    const studio = await loadStudioModules(repoRoot);
    const scenarioMap = buildScenarioMap(studio.SCENARIOS);
    const playbooks = await getPstackPlaybookSummaries(repoRoot);

    const skillsDir = path.join(pluginDir, "skills");
    const skills = [];
    const principles = [];

    if (existsSync(skillsDir)) {
      const entries = await readdir(skillsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const skillMd = path.join(skillsDir, entry.name, "SKILL.md");
        if (!existsSync(skillMd)) continue;
        const raw = await readTextSafe(skillMd);
        const { data, body } = parseFrontmatter(raw);
        if (entry.name.startsWith("principle-")) {
          const pMeta = studio.PRINCIPLE_META[entry.name] || null;
          principles.push({
            id: entry.name,
            name: entry.name,
            title: pMeta?.titleZh || entry.name.replace(/^principle-/, ""),
            titleEn: pMeta?.titleEn || entry.name,
            summary: pMeta?.summary || data.description || extractFirstParagraph(body),
            category: pMeta?.group || "principle",
            categoryLabel: pMeta?.groupLabel || "工程原则",
            command: entry.name,
          });
        } else {
          const sMeta = studio.SKILL_META[entry.name] || null;
          const sc = sMeta?.scenario ? scenarioMap.get(sMeta.scenario) : null;
          skills.push({
            id: entry.name,
            name: entry.name,
            title: sMeta?.titleZh || data.name || entry.name,
            titleEn: sMeta?.titleEn || data.name || entry.name,
            summary: sMeta?.shortDesc || data.description || extractFirstParagraph(body),
            category: sMeta?.scenario || "skill",
            categoryLabel: sc?.titleZh || sMeta?.roleTag || "技能",
            command: `/${entry.name}`,
          });
        }
      }
    }

    skills.sort((a, b) => a.name.localeCompare(b.name));
    principles.sort((a, b) => a.name.localeCompare(b.name));

    return {
      id: "pstack",
      name: manifest?.name || "pstack",
      version: manifest?.version || "0.1.0",
      description: manifest?.description || "工程技能、原则、检索算子与 26 套实战 Playbook。",
      scenarios: studio.SCENARIOS,
      playbooks,
      skills,
      principles,
    };
  }

  if (id === "pele") {
    const store = readMergedDiagramStores(peleDataDir, env);
    const diagrams = store.diagrams.map((d) => ({
      id: d.id,
      title: d.title || d.id,
      diagramType: d.diagramType || "flowchart",
      preset: d.preset || "auto",
      ...(d.theme ? { theme: d.theme } : {}),
      width: d.width || 0,
      height: d.height || 0,
      createdAt: d.createdAt || null,
      updatedAt: d.updatedAt || d.createdAt || null,
      sourceDir: store.sourceById.get(d.id) || store.primaryDir,
      mermaidPreview: String(d.mermaid || "").split(/\r?\n/).slice(0, 3).join("\n"),
    }));

    const skillRaw = await readTextSafe(path.join(pluginDir, "skills", "pele-diagram", "SKILL.md"));
    const readmeRaw = await readTextSafe(path.join(pluginDir, "README.md"));
    const { body: skillBody } = parseFrontmatter(skillRaw || "");

    return {
      id: "pele",
      name: "agy-pele",
      version: manifest?.version || "0.1.0",
      description: manifest?.description || "高速 obsidianmd/pele Mermaid 渲染引擎与本地流程图画廊。",
      dataDir: store.primaryDir,
      dataDirs: store.dirs,
      activeDataDirs: store.activeDataDirs,
      diagramsCount: diagrams.length,
      diagrams,
      skillMarkdown: skillBody.trim(),
      readmeMarkdown: (readmeRaw || "").trim(),
    };
  }

  // focus
  const skillRaw = await readTextSafe(path.join(pluginDir, "skills", "project-manager", "SKILL.md"));
  const readmeRaw = await readTextSafe(path.join(pluginDir, "README.md"));
  const { data: fm, body: skillBody } = parseFrontmatter(skillRaw || "");

  return {
    id: "focus",
    name: manifest?.name || "focus",
    version: manifest?.version || "0.1.0",
    description: manifest?.description || fm.description || "Focus Canvas 项目、Git Worktree 与多会话工作区编排。",
    capabilities: [
      { title: "Project CRUD", desc: "确定性创建、注册与管理多仓库项目配置。" },
      { title: "Worktree Manager", desc: "一键派生隔离 Git Worktree 并自动管理生命周期。" },
      { title: "Smart Task Routing", desc: "将工作区任务智能路由至最合适的 pstack Playbook 与技能。" },
    ],
    command: "/project-manager",
    skillName: fm.name || "project-manager",
    skillDescription: fm.description || "",
    skillMarkdown: skillBody.trim(),
    readmeMarkdown: (readmeRaw || "").trim(),
  };
}

export async function getPeleDiagramDetail(diagramId, { peleDataDir, env, theme = "paper" } = {}) {
  const cleanId = String(diagramId || "").trim();
  if (!cleanId || !SAFE_DIAGRAM_ID_RE.test(cleanId) || cleanId.includes("..")) {
    throw makeHttpError(400, `Invalid Pele diagram id "${diagramId}".`);
  }
  const store = readMergedDiagramStores(peleDataDir, env);
  const found = store.diagrams.find((d) => d.id === cleanId);
  if (!found) {
    throw makeHttpError(404, `Pele diagram "${cleanId}" not found.`);
  }

  const mermaid = String(found.mermaid || "").trim();
  const pivotMatch = mermaid.match(/^\s*%%\s*PIVOT\s*:\s*([A-Za-z0-9_-]+)/im);
  const rendered = await renderMermaidSvg(mermaid, { theme });

  return {
    id: found.id,
    title: found.title || found.id,
    mermaid,
    svg: rendered.svg,
    svgWidth: rendered.width,
    svgHeight: rendered.height,
    diagramType: rendered.diagramType || found.diagramType || "flowchart",
    pivotNode: pivotMatch ? pivotMatch[1] : null,
    createdAt: found.createdAt || null,
    updatedAt: found.updatedAt || found.createdAt || null,
    sourceDir: store.sourceById.get(found.id) || store.primaryDir,
  };
}
