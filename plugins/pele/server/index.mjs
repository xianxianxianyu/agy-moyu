#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PeleError, render as peleRender } from "pele";
import { z } from "zod";

import { getPivotNode } from "../shared/flowchart-editor.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RESOURCE_URI = "ui://pele/app.html";
const MAX_HISTORY = 50;
const MAX_EXPORT_BYTES = 25 * 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PRESETS = ["auto", "paper", "obsidian", "dark"];

const DEFAULT_WELCOME_MERMAID = `flowchart TB
  subgraph Chat["Antigravity Conversation"]
    U["User Prompt<br/>Ask for architecture / pipeline"] --> A["Agent + pele-diagram Skill<br/>Clean layout & short labels"]
  end

  subgraph Plugin["agy-pele MCP App Plugin"]
    A -->|"render_mermaid()"| S["Node MCP Server<br/>Server-side Pele syntax check"]
    S -->|"Save JSON"| D[("Local Diagram History<br/>diagrams.json")]
    S -->|"structuredContent"| V["Side Pane Webview (aux_pane)<br/>obsidianmd/pele@1.13.0 SVG"]
  end

  V -.->|"Edit / Save / Export SVG & 2x PNG"| S`;

function resolveXdgDownloadDir(homeDir) {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(homeDir, ".config");
  const userDirsFile = path.join(configHome, "user-dirs.dirs");
  try {
    const content = readFileSync(userDirsFile, "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const match = line.match(/^XDG_DOWNLOAD_DIR\s*=\s*"((?:[^"\\]|\\.)*)"$/);
      if (!match) continue;
      const unescaped = match[1].replace(/\\(.)/g, "$1");
      const expanded = unescaped.replace(/^\$HOME(?=\/|$)/, homeDir);
      if (path.isAbsolute(expanded)) {
        return path.normalize(expanded);
      }
    }
  } catch {
    // ignore missing or unreadable XDG user-dirs.dirs
  }
  return "";
}

function resolveDefaultExportDir() {
  const homeDir = os.homedir();
  const xdgDir = resolveXdgDownloadDir(homeDir);
  if (xdgDir) return xdgDir;

  const candidates = [path.join(homeDir, "Downloads"), path.join(homeDir, "下载")];
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return candidates[0];
}

function parseArgs(argv) {
  let dataDir = process.env.PELE_DATA_DIR || "";
  let exportDir = process.env.PELE_EXPORT_DIR || "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--export-dir=")) {
      exportDir = arg.slice("--export-dir=".length);
    } else if (arg === "--export-dir" && argv[i + 1]) {
      exportDir = argv[i + 1];
      i += 1;
    }
  }
  if (!dataDir || dataDir.includes("${PLUGIN_DATA}")) {
    dataDir = path.join(os.homedir(), ".cache", "agy-pele");
  }
  if (!exportDir) {
    exportDir = resolveDefaultExportDir();
  }
  const siblingHtml = path.join(__dirname, "app.html");
  const defaultHtml = existsSync(siblingHtml)
    ? siblingHtml
    : path.resolve(__dirname, "..", "dist", "app.html");
  const htmlPath = process.env.PELE_APP_HTML || defaultHtml;
  return { dataDir, exportDir, htmlPath };
}

function sanitizeExportFilename(rawName, format) {
  const ext = `.${format}`;
  const base = path.basename(String(rawName || "")).trim();
  const withoutExt = base.replace(/\.(?:svg|png)$/i, "");
  const cleaned = withoutExt
    .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 80);
  const stem = !cleaned || cleaned === "." || cleaned === ".." ? "pele-diagram" : cleaned;
  return { stem, ext, filename: `${stem}${ext}` };
}

function decodeExportPayload(format, data) {
  if (format === "svg") {
    const buf = Buffer.from(data, "utf8");
    if (buf.byteLength === 0 || buf.byteLength > MAX_EXPORT_BYTES) {
      throw new Error(`SVG payload size out of bounds (${buf.byteLength} bytes).`);
    }
    if (!/<svg[\s>]/i.test(data)) {
      throw new Error("Invalid SVG payload: missing <svg> root element.");
    }
    return buf;
  }

  const base64 = data.replace(/^data:image\/png;base64,/i, "").replace(/\s+/g, "");
  if (!base64) {
    throw new Error("Empty PNG payload.");
  }
  const buf = Buffer.from(base64, "base64");
  if (buf.byteLength < PNG_MAGIC.byteLength || buf.byteLength > MAX_EXPORT_BYTES) {
    throw new Error(`PNG payload size out of bounds (${buf.byteLength} bytes).`);
  }
  if (!buf.subarray(0, PNG_MAGIC.byteLength).equals(PNG_MAGIC)) {
    throw new Error("Invalid PNG payload: missing PNG signature.");
  }
  return buf;
}

async function writeUniqueExportFile(dir, rawName, format, buffer) {
  await mkdir(dir, { recursive: true });
  const { stem, ext } = sanitizeExportFilename(rawName, format);
  for (let attempt = 1; attempt <= 999; attempt += 1) {
    const candidateName = attempt === 1 ? `${stem}${ext}` : `${stem}-${attempt}${ext}`;
    const candidatePath = path.join(dir, candidateName);
    try {
      await writeFile(candidatePath, buffer, { flag: "wx" });
      return { path: candidatePath, filename: candidateName };
    } catch (err) {
      if (err && err.code === "EEXIST") continue;
      throw err;
    }
  }
  throw new Error(`Could not allocate unique export filename for ${stem}${ext}`);
}

function formatDisplayPath(filePath) {
  const homeDir = os.homedir();
  if (filePath === homeDir) return "~";
  if (filePath.startsWith(`${homeDir}${path.sep}`)) {
    return `~${filePath.slice(homeDir.length)}`;
  }
  return filePath;
}

function makeId() {
  return `d_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
}

function inferTitle(mermaid, diagramType) {
  const lines = mermaid.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("%%")) continue;
    const titleMatch = line.match(/^title\s*:\s*(.+)$/i) || line.match(/^title\s+(.+)$/i);
    if (titleMatch && titleMatch[1].trim()) {
      return titleMatch[1].trim().slice(0, 80);
    }
    const accMatch = line.match(/^accTitle\s*:\s*(.+)$/i);
    if (accMatch && accMatch[1].trim()) {
      return accMatch[1].trim().slice(0, 80);
    }
  }
  const pretty = diagramType ? diagramType.replace(/[-_]/g, " ") : "diagram";
  return `Untitled ${pretty}`;
}

function validateMermaid(source) {
  const trimmed = source.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: "Mermaid source is empty. Provide valid Mermaid diagram syntax.",
    };
  }
  try {
    const rendered = peleRender(trimmed, { padding: 16 });
    return {
      ok: true,
      diagramType: rendered.type || rendered.mermaidType || "diagram",
      width: Math.round(rendered.width || 0),
      height: Math.round(rendered.height || 0),
    };
  } catch (err) {
    const label = err instanceof PeleError ? `PeleError (${err.code || "PARSE"})` : err?.name || "Error";
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `${label}: ${msg}`,
    };
  }
}

function makeWelcomeDiagram() {
  const check = validateMermaid(DEFAULT_WELCOME_MERMAID);
  const now = new Date().toISOString();
  return {
    id: "welcome",
    title: "Pele Diagrams — Quick Overview",
    mermaid: DEFAULT_WELCOME_MERMAID,
    preset: "auto",
    diagramType: check.ok ? check.diagramType : "flowchart",
    width: check.ok ? check.width : 520,
    height: check.ok ? check.height : 420,
    createdAt: now,
    updatedAt: now,
    isWelcome: true,
  };
}

function withPivot(entry) {
  if (!entry) return entry;
  return {
    ...entry,
    pivot: getPivotNode(entry.mermaid),
  };
}

function summarizeHistory(items) {
  return items.map((item) => ({
    id: item.id,
    title: item.title,
    diagramType: item.diagramType,
    preset: item.preset,
    width: item.width,
    height: item.height,
    pivot: getPivotNode(item.mermaid),
    updatedAt: item.updatedAt,
  }));
}

class DiagramStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, "diagrams.json");
    this.queue = Promise.resolve();
  }

  enqueue(fn) {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  async readRaw() {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.diagrams)) {
        return parsed.diagrams;
      }
      if (Array.isArray(parsed)) {
        return parsed;
      }
      return [];
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.name === "SyntaxError")) {
        return [];
      }
      throw err;
    }
  }

  async writeRaw(diagrams) {
    await mkdir(this.dataDir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    const payload = JSON.stringify({ version: 1, diagrams }, null, 2);
    await writeFile(tmpPath, payload, "utf8");
    await rename(tmpPath, this.filePath);
  }

  async getRevision() {
    try {
      const info = await stat(this.filePath, { bigint: true });
      return `${info.ino}:${info.size}:${info.mtimeNs}`;
    } catch (err) {
      if (err && err.code === "ENOENT") {
        return "empty";
      }
      throw err;
    }
  }

  async list() {
    return this.enqueue(async () => this.readRaw());
  }

  async getById(id) {
    return this.enqueue(async () => {
      const diagrams = await this.readRaw();
      const found = diagrams.find((d) => d.id === id) || null;
      return { found, diagrams };
    });
  }

  async upsert({ id, title, mermaid, preset, diagramType, width, height }) {
    return this.enqueue(async () => {
      const diagrams = await this.readRaw();
      const now = new Date().toISOString();
      const existingIdx = id && id !== "welcome" ? diagrams.findIndex((d) => d.id === id) : -1;
      const existing = existingIdx >= 0 ? diagrams[existingIdx] : null;

      const entry = {
        id: existing ? existing.id : makeId(),
        title: (title && title.trim()) || existing?.title || inferTitle(mermaid, diagramType),
        mermaid: mermaid.trim(),
        preset: PRESETS.includes(preset) ? preset : existing?.preset || "auto",
        diagramType,
        width,
        height,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };

      const next = diagrams.filter((d) => d.id !== entry.id);
      next.unshift(entry);
      const trimmed = next.slice(0, MAX_HISTORY);
      await this.writeRaw(trimmed);
      return { entry, diagrams: trimmed };
    });
  }

  async deleteById(id) {
    return this.enqueue(async () => {
      const diagrams = await this.readRaw();
      const next = diagrams.filter((d) => d.id !== id);
      const deleted = next.length !== diagrams.length;
      if (deleted) {
        await this.writeRaw(next);
      }
      return { deleted, diagrams: next };
    });
  }
}

const { dataDir, exportDir, htmlPath } = parseArgs(process.argv.slice(2));
const store = new DiagramStore(dataDir);

const server = new McpServer({
  name: "agy-pele",
  version: "0.1.0",
});

registerAppResource(
  server,
  "Pele Diagrams View",
  RESOURCE_URI,
  {
    description: "Interactive obsidianmd/pele Mermaid diagram viewer & live editor.",
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => {
    const html = await readFile(htmlPath, "utf8");
    return {
      contents: [
        {
          uri: RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: html,
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    };
  },
);

const presetEnum = z.enum(["auto", "paper", "obsidian", "dark"]);

registerAppTool(
  server,
  "render_mermaid",
  {
    title: "Render Mermaid Diagram",
    description:
      "Render a Mermaid diagram (architecture, pipeline, flowchart, sequence, statechart, class, ER, etc.) with obsidianmd/pele in the interactive Pele Diagrams side pane. Validates syntax on the server and saves to local history. Calling with {} opens the latest saved diagram.",
    inputSchema: z.object({
      mermaid: z
        .string()
        .optional()
        .describe("Mermaid diagram source code. Omit to open the latest saved diagram."),
      title: z
        .string()
        .optional()
        .describe("Concise human-readable title shown in the side pane header."),
      preset: presetEnum
        .optional()
        .describe("Visual theme preset: 'auto' (follows Antigravity theme), 'paper', 'obsidian', or 'dark'."),
      id: z
        .string()
        .optional()
        .describe("Optional existing diagram ID to update in place or reopen."),
    }),
    _meta: {
      ui: {
        resourceUri: RESOURCE_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Pele Diagrams" },
          { type: "global", title: "Pele Diagrams" },
        ],
      },
    },
  },
  async (args = {}) => {
    const { mermaid, title, preset, id } = args ?? {};

    if (typeof mermaid === "string" && mermaid.trim().length > 0) {
      const check = validateMermaid(mermaid);
      if (!check.ok) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Mermaid syntax error — ${check.error}\nFix the Mermaid source and call render_mermaid again.`,
            },
          ],
        };
      }

      const { entry, diagrams } = await store.upsert({
        id,
        title,
        mermaid,
        preset,
        diagramType: check.diagramType,
        width: check.width,
        height: check.height,
      });
      const revision = await store.getRevision();

      return {
        content: [
          {
            type: "text",
            text: `Rendered "${entry.title}" (${entry.diagramType}, ${entry.width}x${entry.height}, id: ${entry.id}) in Pele Diagrams side pane.`,
          },
        ],
        structuredContent: {
          active: withPivot(entry),
          history: summarizeHistory(diagrams),
          totalCount: diagrams.length,
          revision,
        },
      };
    }

    // Empty {} or id-only lookup (entrypoint launch or reopen)
    const diagrams = await store.list();
    const revision = await store.getRevision();
    let active = id ? diagrams.find((d) => d.id === id) : diagrams[0];
    if (!active) {
      active = makeWelcomeDiagram();
    } else if (preset && PRESETS.includes(preset) && active.preset !== preset) {
      active = { ...active, preset };
    }

    return {
      content: [
        {
          type: "text",
          text: active.isWelcome
            ? "Opened Pele Diagrams with the welcome overview diagram (no saved diagrams yet)."
            : `Opened saved diagram "${active.title}" (${active.diagramType}, id: ${active.id}).`,
        },
      ],
      structuredContent: {
        active: withPivot(active),
        history: summarizeHistory(diagrams),
        totalCount: diagrams.length,
        revision,
      },
    };
  },
);

server.registerTool(
  "list_diagrams",
  {
    title: "List Saved Pele Diagrams",
    description: "List recently rendered Mermaid diagrams stored in local Pele Diagrams history.",
    inputSchema: z.object({
      limit: z.number().int().min(1).max(MAX_HISTORY).optional().describe("Max diagrams to return (default 20)."),
    }),
  },
  async (args = {}) => {
    const limit = args?.limit ?? 20;
    const diagrams = await store.list();
    const summary = summarizeHistory(diagrams.slice(0, limit));
    const lines = summary.length
      ? summary
          .map((d, idx) => {
            const pivotTag = d.pivot ? `, pivot: ${d.pivot}` : "";
            return `${idx + 1}. [${d.id}] ${d.title} (${d.diagramType}${pivotTag}, updated ${d.updatedAt})`;
          })
          .join("\n")
      : "No saved diagrams yet.";
    return {
      content: [{ type: "text", text: lines }],
      structuredContent: {
        history: summary,
        totalCount: diagrams.length,
      },
    };
  },
);

server.registerTool(
  "get_diagram",
  {
    title: "Get Saved Pele Diagram",
    description:
      "Read back the full latest Mermaid source, revision, and parsed %% PIVOT marker for a saved Pele diagram (by ID, or the most recently edited diagram when id is omitted). Use after a user interactively edits a diagram in the Pele Diagrams side pane.",
    inputSchema: z.object({
      id: z
        .string()
        .optional()
        .describe("Saved diagram ID. Omit to read the latest saved/edited diagram."),
    }),
  },
  async (args = {}) => {
    const id = typeof args?.id === "string" && args.id.trim() ? args.id.trim() : null;
    let found = null;
    if (id) {
      const res = await store.getById(id);
      found = res.found;
      if (!found) {
        return {
          isError: true,
          content: [{ type: "text", text: `Diagram "${id}" not found.` }],
        };
      }
    } else {
      const diagrams = await store.list();
      found = diagrams[0] || null;
      if (!found) {
        return {
          isError: true,
          content: [{ type: "text", text: "No saved diagrams yet." }],
        };
      }
    }

    const revision = await store.getRevision();
    const diagram = withPivot(found);
    const header = `Diagram: "${diagram.title}" (id: ${diagram.id}, type: ${diagram.diagramType}, revision: ${revision}, pivot: ${diagram.pivot ?? "none"})`;
    return {
      content: [
        {
          type: "text",
          text: `${header}\n\n\`\`\`mermaid\n${diagram.mermaid}\n\`\`\``,
        },
      ],
      structuredContent: {
        diagram,
        pivot: diagram.pivot,
        revision,
      },
    };
  },
);

registerAppTool(
  server,
  "app_list_diagrams",
  {
    title: "App: List Saved Diagrams",
    description: "Internal UI tool to refresh saved diagram history.",
    inputSchema: z.object({}),
    _meta: {
      ui: {
        resourceUri: RESOURCE_URI,
        visibility: ["app"],
      },
    },
  },
  async () => {
    const diagrams = await store.list();
    const revision = await store.getRevision();
    return {
      content: [{ type: "text", text: `${diagrams.length} saved diagrams.` }],
      structuredContent: {
        history: summarizeHistory(diagrams),
        totalCount: diagrams.length,
        revision,
      },
    };
  },
);

registerAppTool(
  server,
  "app_sync_state",
  {
    title: "App: Sync Diagram State",
    description:
      "Internal UI tool for lightweight live sync and manual refresh. Uses file stat revision to short-circuit when unchanged.",
    inputSchema: z.object({
      knownRevision: z.string().optional(),
      activeId: z.string().optional(),
      followLatest: z.boolean().optional(),
      force: z.boolean().optional(),
    }),
    _meta: {
      ui: {
        resourceUri: RESOURCE_URI,
        visibility: ["app"],
      },
    },
  },
  async ({ knownRevision, activeId, followLatest = true, force = false } = {}) => {
    const revision = await store.getRevision();
    if (!force && knownRevision && knownRevision === revision) {
      return {
        content: [{ type: "text", text: "Up to date." }],
        structuredContent: {
          changed: false,
          revision,
        },
      };
    }

    const diagrams = await store.list();
    const latestId = diagrams[0]?.id ?? null;
    let active;
    if (followLatest) {
      active = diagrams[0] || makeWelcomeDiagram();
    } else {
      active = (activeId && diagrams.find((d) => d.id === activeId)) || diagrams[0] || makeWelcomeDiagram();
    }

    return {
      content: [
        {
          type: "text",
          text: active.isWelcome ? "Synced (no saved diagrams yet)." : `Synced "${active.title}".`,
        },
      ],
      structuredContent: {
        changed: true,
        revision,
        latestId,
        active: withPivot(active),
        history: summarizeHistory(diagrams),
        totalCount: diagrams.length,
      },
    };
  },
);

registerAppTool(
  server,
  "app_get_diagram",
  {
    title: "App: Get Diagram",
    description: "Internal UI tool to load a specific saved diagram by ID.",
    inputSchema: z.object({
      id: z.string(),
    }),
    _meta: {
      ui: {
        resourceUri: RESOURCE_URI,
        visibility: ["app"],
      },
    },
  },
  async ({ id }) => {
    const { found, diagrams } = await store.getById(id);
    if (!found) {
      return {
        isError: true,
        content: [{ type: "text", text: `Diagram "${id}" not found.` }],
      };
    }
    const revision = await store.getRevision();
    return {
      content: [{ type: "text", text: `Loaded "${found.title}".` }],
      structuredContent: {
        active: withPivot(found),
        history: summarizeHistory(diagrams),
        totalCount: diagrams.length,
        revision,
      },
    };
  },
);

registerAppTool(
  server,
  "app_save_diagram",
  {
    title: "App: Save Diagram",
    description: "Internal UI tool to eagerly persist user edits or preset changes.",
    inputSchema: z.object({
      id: z.string().optional(),
      title: z.string().optional(),
      mermaid: z.string(),
      preset: presetEnum.optional(),
    }),
    _meta: {
      ui: {
        resourceUri: RESOURCE_URI,
        visibility: ["app"],
      },
    },
  },
  async ({ id, title, mermaid, preset }) => {
    const check = validateMermaid(mermaid);
    if (!check.ok) {
      return {
        isError: true,
        content: [{ type: "text", text: check.error }],
      };
    }
    const { entry, diagrams } = await store.upsert({
      id,
      title,
      mermaid,
      preset,
      diagramType: check.diagramType,
      width: check.width,
      height: check.height,
    });
    const revision = await store.getRevision();
    return {
      content: [{ type: "text", text: `Saved "${entry.title}".` }],
      structuredContent: {
        active: withPivot(entry),
        history: summarizeHistory(diagrams),
        totalCount: diagrams.length,
        revision,
      },
    };
  },
);

registerAppTool(
  server,
  "app_delete_diagram",
  {
    title: "App: Delete Diagram",
    description: "Internal UI tool to delete a diagram from local history.",
    inputSchema: z.object({
      id: z.string(),
    }),
    _meta: {
      ui: {
        resourceUri: RESOURCE_URI,
        visibility: ["app"],
      },
    },
  },
  async ({ id }) => {
    const { deleted, diagrams } = await store.deleteById(id);
    const revision = await store.getRevision();
    const active = diagrams[0] || makeWelcomeDiagram();
    return {
      content: [{ type: "text", text: deleted ? `Deleted diagram ${id}.` : `Diagram ${id} not found.` }],
      structuredContent: {
        deleted,
        deletedId: id,
        active: withPivot(active),
        history: summarizeHistory(diagrams),
        totalCount: diagrams.length,
        revision,
      },
    };
  },
);

registerAppTool(
  server,
  "app_export_diagram",
  {
    title: "App: Export Diagram",
    description: "Internal UI tool to write an exported SVG or PNG diagram file to the local Downloads folder.",
    inputSchema: z.object({
      format: z.enum(["svg", "png"]),
      filename: z.string().min(1).max(160),
      data: z.string().min(1),
    }),
    _meta: {
      ui: {
        resourceUri: RESOURCE_URI,
        visibility: ["app"],
      },
    },
  },
  async ({ format, filename, data }) => {
    try {
      const buffer = decodeExportPayload(format, data);
      const saved = await writeUniqueExportFile(exportDir, filename, format, buffer);
      const displayPath = formatDisplayPath(saved.path);
      return {
        content: [{ type: "text", text: `Saved ${format.toUpperCase()} to ${displayPath}` }],
        structuredContent: {
          path: saved.path,
          displayPath,
          filename: saved.filename,
          dir: exportDir,
          format,
          bytes: buffer.byteLength,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: "text", text: `Export failed: ${msg}` }],
      };
    }
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[agy-pele] MCP server ready (dataDir=${dataDir}, exportDir=${exportDir}, html=${htmlPath})`);
}

main().catch((err) => {
  console.error("[agy-pele] Fatal error:", err);
  process.exit(1);
});
