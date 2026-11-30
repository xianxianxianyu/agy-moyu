#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RESOURCE_URI = "ui://pele/app.html";
const MAX_HISTORY = 50;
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

function parseArgs(argv) {
  let dataDir = process.env.PELE_DATA_DIR || "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = argv[i + 1];
      i += 1;
    }
  }
  if (!dataDir || dataDir.includes("${PLUGIN_DATA}")) {
    dataDir = path.join(os.homedir(), ".cache", "agy-pele");
  }
  const siblingHtml = path.join(__dirname, "app.html");
  const defaultHtml = existsSync(siblingHtml)
    ? siblingHtml
    : path.resolve(__dirname, "..", "dist", "app.html");
  const htmlPath = process.env.PELE_APP_HTML || defaultHtml;
  return { dataDir, htmlPath };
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

function summarizeHistory(items) {
  return items.map((item) => ({
    id: item.id,
    title: item.title,
    diagramType: item.diagramType,
    preset: item.preset,
    width: item.width,
    height: item.height,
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

const { dataDir, htmlPath } = parseArgs(process.argv.slice(2));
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

      return {
        content: [
          {
            type: "text",
            text: `Rendered "${entry.title}" (${entry.diagramType}, ${entry.width}x${entry.height}, id: ${entry.id}) in Pele Diagrams side pane.`,
          },
        ],
        structuredContent: {
          active: entry,
          history: summarizeHistory(diagrams),
          totalCount: diagrams.length,
        },
      };
    }

    // Empty {} or id-only lookup (entrypoint launch or reopen)
    const diagrams = await store.list();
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
        active,
        history: summarizeHistory(diagrams),
        totalCount: diagrams.length,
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
      ? summary.map((d, idx) => `${idx + 1}. [${d.id}] ${d.title} (${d.diagramType}, updated ${d.updatedAt})`).join("\n")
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
    return {
      content: [{ type: "text", text: `${diagrams.length} saved diagrams.` }],
      structuredContent: {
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
    return {
      content: [{ type: "text", text: `Loaded "${found.title}".` }],
      structuredContent: {
        active: found,
        history: summarizeHistory(diagrams),
        totalCount: diagrams.length,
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
    return {
      content: [{ type: "text", text: `Saved "${entry.title}".` }],
      structuredContent: {
        active: entry,
        history: summarizeHistory(diagrams),
        totalCount: diagrams.length,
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
    const active = diagrams[0] || makeWelcomeDiagram();
    return {
      content: [{ type: "text", text: deleted ? `Deleted diagram ${id}.` : `Diagram ${id} not found.` }],
      structuredContent: {
        deleted,
        deletedId: id,
        active,
        history: summarizeHistory(diagrams),
        totalCount: diagrams.length,
      },
    };
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[agy-pele] MCP server ready (dataDir=${dataDir}, html=${htmlPath})`);
}

main().catch((err) => {
  console.error("[agy-pele] Fatal error:", err);
  process.exit(1);
});
