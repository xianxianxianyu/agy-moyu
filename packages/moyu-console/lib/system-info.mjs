import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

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

function parseKeysEnvFile(content) {
  const present = new Set();
  if (!content) return present;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).replace(/^export\s+/, "").trim();
    const val = line
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (key && val) {
      present.add(key);
    }
  }
  return present;
}

async function checkGhAuth() {
  try {
    const { stdout } = await execFileAsync("gh", ["auth", "token"], { timeout: 2500 });
    return Boolean(String(stdout || "").trim());
  } catch {
    return false;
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

function parsePlaybookSummary(filename, content) {
  const id = filename.replace(/\.md$/i, "");
  let title = id;
  let summary = "";
  const lines = String(content || "").split(/\r?\n/);
  for (const line of lines) {
    const h1 = line.match(/^#\s+(.+)$/);
    if (h1 && title === id) {
      title = h1[1].trim();
      continue;
    }
    const trimmed = line.trim();
    if (!summary && trimmed && !trimmed.startsWith("#") && !trimmed.startsWith("---") && !trimmed.startsWith(">")) {
      summary = trimmed.replace(/[`*_]/g, "").slice(0, 140);
      break;
    }
  }
  return { id, title, summary };
}

async function scanPlaybooks(playbooksDir) {
  if (!existsSync(playbooksDir)) return [];
  const entries = await readdir(playbooksDir, { withFileTypes: true });
  const playbooks = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const content = await readTextSafe(path.join(playbooksDir, entry.name));
    playbooks.push(parsePlaybookSummary(entry.name, content));
  }
  return playbooks.sort((a, b) => a.id.localeCompare(b.id));
}

async function scanPlugin(repoRoot, pluginId, meta = {}) {
  const pluginDir = path.join(repoRoot, "plugins", pluginId);
  const exists = existsSync(pluginDir);
  const manifest = await readJsonSafe(path.join(pluginDir, "plugin.json"));
  const readme = await readTextSafe(path.join(pluginDir, "README.md"));
  const skills = await scanSkillsDir(path.join(pluginDir, "skills"));
  const principlesCount = skills.filter((s) => s.startsWith("principle-")).length;
  const playbooks =
    pluginId === "pstack"
      ? await scanPlaybooks(path.join(pluginDir, "skills", "poteto-mode", "playbooks"))
      : [];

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

async function scanOrcaBots(homeDir) {
  const botsRoot = path.join(homeDir, ".orca", "bots");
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

export async function getSystemStatus({ repoRoot, vaultRoot, extraRoots = [] }) {
  const homeDir = os.homedir();
  const keysFile = process.env.TOPIC_RESEARCH_KEYS || path.join(homeDir, ".config", "secrets", "keys.env");
  const keysRaw = await readTextSafe(keysFile);
  const fileKeys = parseKeysEnvFile(keysRaw);

  const hasSecret = (envName) => Boolean((process.env[envName] && process.env[envName].trim()) || fileKeys.has(envName));
  const ghCliReady = hasSecret("GITHUB_TOKEN") ? true : await checkGhAuth();

  // Strictly booleans ONLY — never expose secret values
  const providers = [
    {
      id: "parallel",
      name: "Parallel",
      env: "PARALLEL_API_KEY",
      ready: hasSecret("PARALLEL_API_KEY"),
      mode: hasSecret("PARALLEL_API_KEY") ? "keyed" : "missing",
      note: hasSecret("PARALLEL_API_KEY") ? "API key detected" : "Add PARALLEL_API_KEY in keys.env",
    },
    {
      id: "exa",
      name: "Exa",
      env: "EXA_API_KEY",
      ready: hasSecret("EXA_API_KEY"),
      mode: hasSecret("EXA_API_KEY") ? "keyed" : "missing",
      note: hasSecret("EXA_API_KEY") ? "API key detected" : "Add EXA_API_KEY in keys.env",
    },
    {
      id: "github",
      name: "GitHub",
      env: "GITHUB_TOKEN",
      ready: hasSecret("GITHUB_TOKEN") || ghCliReady,
      mode: hasSecret("GITHUB_TOKEN") ? "token" : ghCliReady ? "gh-cli" : "keyless",
      note: hasSecret("GITHUB_TOKEN")
        ? "GITHUB_TOKEN detected"
        : ghCliReady
          ? "Authenticated via gh CLI"
          : "Public rate-limited (run gh auth login)",
    },
    {
      id: "alphaxiv",
      name: "alphaXiv",
      env: "ALPHAXIV_API_KEY",
      ready: hasSecret("ALPHAXIV_API_KEY"),
      mode: hasSecret("ALPHAXIV_API_KEY") ? "keyed" : "optional",
      note: hasSecret("ALPHAXIV_API_KEY")
        ? "API key detected"
        : "Optional key for arXiv deep paper enrichment",
    },
  ];

  const [pstack, pele, focus, orca] = await Promise.all([
    scanPlugin(repoRoot, "pstack", {
      name: "pstack",
      description: "Engineering skills, principles, research operators (quick/qgraph), and 26 playbooks.",
      capabilities: ["Question-Graph Vault", "Hourglass Search", "26 Playbooks", "Skills & Principles"],
    }),
    scanPlugin(repoRoot, "pele", {
      name: "agy-pele",
      description: "Fast obsidianmd/pele Mermaid renderer, interactive flowchart editor, and Pivot markers.",
      capabilities: ["obsidianmd/pele SVG", "Flowchart Node Editor", "%% PIVOT Marker", "Zero-Dep Bundle"],
    }),
    scanPlugin(repoRoot, "focus", {
      name: "focus",
      description: "Focus Canvas project, git worktree, and multi-session workspace orchestration.",
      capabilities: ["Project CRUD", "Worktree Manager", "Smart Task Routing"],
    }),
    scanOrcaBots(homeDir),
  ]);

  return {
    generatedAt: new Date().toISOString(),
    vaultRoot,
    extraRoots,
    keysFileFound: existsSync(keysFile),
    plugins: [pstack, pele, focus],
    providers,
    orca,
  };
}
