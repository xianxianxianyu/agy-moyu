import { existsSync } from "node:fs";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { getPstackPlaybookSummaries } from "./plugin-catalog.mjs";
import { getProvidersStatus } from "./provider-config.mjs";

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

async function scanSkillsDir(skillsDir) {
  if (!existsSync(skillsDir)) return [];
  const entries = await readdir(skillsDir, { withFileTypes: true });
  const skills = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillMd = path.join(skillsDir, entry.name, "SKILL.md");
    if (existsSync(skillMd)) {
      skills.push(entry.name);
    }
  }
  return skills.sort();
}

async function scanPlugin(repoRoot, pluginId, meta = {}) {
  const pluginDir = path.join(repoRoot, "plugins", pluginId);
  const exists = existsSync(pluginDir);
  const manifest = await readJsonSafe(path.join(pluginDir, "plugin.json"));
  const readme = await readTextSafe(path.join(pluginDir, "README.md"));
  const skills = await scanSkillsDir(path.join(pluginDir, "skills"));
  const principlesCount = skills.filter((s) => s.startsWith("principle-")).length;
  const playbooks = pluginId === "pstack" ? await getPstackPlaybookSummaries(repoRoot) : [];

  return {
    id: pluginId,
    name: manifest?.name || meta.name || pluginId,
    version: manifest?.version || "0.1.0",
    description: manifest?.description || meta.description || "",
    installed: exists,
    hasReadme: Boolean(readme),
    skillsCount: skills.length,
    principlesCount,
    playbooksCount: playbooks.length,
    skills,
    playbooks,
    capabilities: meta.capabilities || [],
  };
}

export async function scanOrcaBots(homeDir = os.homedir(), explicitBotsRoot = null) {
  const botsRoot = explicitBotsRoot
    ? path.resolve(explicitBotsRoot)
    : path.join(homeDir, ".orca", "bots");
  if (!existsSync(botsRoot)) return { botsRoot, detected: false, bots: [] };

  let entries = [];
  try {
    entries = await readdir(botsRoot, { withFileTypes: true });
  } catch {
    return { botsRoot, detected: false, bots: [] };
  }

  const bots = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const botName = entry.name;
    const botDir = path.join(botsRoot, botName);
    const skillDirs = [
      path.join(botDir, "skills"),
      path.join(botDir, ".agents", "skills"),
    ];
    const linkedSkills = new Set();
    let hasMoyu = false;
    let hasPstack = false;
    let hasPele = false;

    for (const sDir of skillDirs) {
      if (!existsSync(sDir)) continue;
      let sEntries = [];
      try {
        sEntries = await readdir(sDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const se of sEntries) {
        const full = path.join(sDir, se.name);
        let target = "";
        try {
          const st = await lstat(full);
          if (st.isSymbolicLink()) {
            target = await readlink(full);
          }
        } catch {
          // ignore
        }
        const nameLower = se.name.toLowerCase();
        const targetLower = target.toLowerCase();
        linkedSkills.add(se.name);
        if (nameLower.includes("moyu") || targetLower.includes("agy-moyu")) hasMoyu = true;
        if (
          nameLower.includes("pstack") ||
          nameLower.includes("poteto") ||
          nameLower.includes("quick-research") ||
          nameLower.includes("question-graph") ||
          nameLower.includes("topic-research") ||
          targetLower.includes("/pstack/")
        ) {
          hasPstack = true;
        }
        if (nameLower.includes("pele") || targetLower.includes("/pele/")) {
          hasPele = true;
        }
      }
    }

    bots.push({
      name: botName,
      path: botDir,
      skillsCount: linkedSkills.size,
      linkedSkills: Array.from(linkedSkills).sort().slice(0, 24),
      hasMoyu,
      hasPstack,
      hasPele,
      setupCommand: `moyu orca setup --bot ${botName}`,
    });
  }

  bots.sort((a, b) => a.name.localeCompare(b.name));
  return { botsRoot, detected: bots.length > 0, bots };
}

export async function getSystemStatus({ repoRoot, vaultRoot, extraRoots = [], secretsFile, botsRoot }) {
  const homeDir = os.homedir();
  const [providerState, pstack, pele, focus, orca] = await Promise.all([
    getProvidersStatus({ secretsFile }),
    scanPlugin(repoRoot, "pstack", {
      name: "pstack",
      description: "工程技能、原则体系、多源检索算子与 26 套实战 Playbook。",
      capabilities: ["Playbooks", "Skills", "Principles"],
    }),
    scanPlugin(repoRoot, "pele", {
      name: "agy-pele",
      description: "高速 obsidianmd/pele Mermaid 流程图渲染与本地历史画廊。",
      capabilities: ["Mermaid SVG", "Pivot 焦点", "历史画廊"],
    }),
    scanPlugin(repoRoot, "focus", {
      name: "focus",
      description: "Focus Canvas 多仓库项目、Git Worktree 与工作区任务路由。",
      capabilities: ["Project CRUD", "Worktree 管理", "智能路由"],
    }),
    scanOrcaBots(homeDir, botsRoot),
  ]);

  return {
    generatedAt: new Date().toISOString(),
    vaultRoot,
    extraRoots,
    keysFileFound: providerState.secretsFileExists,
    plugins: [pstack, pele, focus],
    providers: providerState.providers,
    orca,
  };
}
