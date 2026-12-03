import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

/**
 * Minimal zero-dependency MCP stdio JSON-RPC client so tests verify
 * the bundled dist/server.mjs without requiring node_modules.
 */
class StdioMcpClient {
  constructor(command, args, options = {}) {
    this.proc = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], ...options });
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";

    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && this.pending.has(msg.id)) {
            const { resolve, reject } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) {
              reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            } else {
              resolve(msg.result);
            }
          }
        } catch {
          // ignore non-JSON lines
        }
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 8000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async initialize() {
    const res = await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "agy-pele-zero-dep-test", version: "0.1.0" },
    });
    this.notify("notifications/initialized", {});
    return res;
  }

  async close() {
    this.proc.stdin.end();
    this.proc.kill("SIGTERM");
    await new Promise((resolve) => this.proc.once("exit", resolve));
  }
}

describe("agy-pele bundled MCP App server (zero runtime deps)", () => {
  let tmpDir;
  let exportDir;
  let client;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "agy-pele-test-"));
    exportDir = path.join(tmpDir, "downloads");
    client = new StdioMcpClient(process.execPath, [
      path.join(rootDir, "dist", "server.mjs"),
      `--data-dir=${tmpDir}`,
      `--export-dir=${exportDir}`,
    ]);
    await client.initialize();
  });

  after(async () => {
    try {
      await client?.close();
    } finally {
      if (tmpDir) {
        await rm(tmpDir, { recursive: true, force: true });
      }
    }
  });

  it("advertises render_mermaid with aux_pane + global entrypoints and app-only tools", async () => {
    const { tools } = await client.request("tools/list");
    const byName = new Map(tools.map((t) => [t.name, t]));

    const renderTool = byName.get("render_mermaid");
    assert.ok(renderTool, "render_mermaid must be registered");
    assert.equal(renderTool._meta?.ui?.resourceUri, "ui://pele/app.html");

    const entrypoints = renderTool._meta?.["com.google.antigravity/ui"]?.entrypoints;
    assert.ok(Array.isArray(entrypoints), "entrypoints must be an array");
    const types = entrypoints.map((e) => e.type).sort();
    assert.deepEqual(types, ["aux_pane", "global"]);

    for (const appToolName of [
      "app_list_diagrams",
      "app_sync_state",
      "app_get_diagram",
      "app_save_diagram",
      "app_delete_diagram",
      "app_export_diagram",
    ]) {
      const t = byName.get(appToolName);
      assert.ok(t, `${appToolName} must be registered`);
      assert.deepEqual(t._meta?.ui?.visibility, ["app"]);
    }
  });

  it("serves self-contained ui://pele/app.html with MCP App MIME and zero external assets", async () => {
    const res = await client.request("resources/read", { uri: "ui://pele/app.html" });
    assert.equal(res.contents.length, 1);
    const [item] = res.contents;
    assert.equal(item.mimeType, "text/html;profile=mcp-app");
    assert.ok(typeof item.text === "string" && item.text.length > 10_000);
    assert.match(item.text, /^<!doctype html>/i);
    assert.match(item.text, /id="canvas-stage"/);
    assert.match(item.text, /id="btn-refresh"/);
    assert.doesNotMatch(item.text, /<(?:script|link)[^>]+(?:src|href)\s*=\s*["']https?:/i);
  });

  it("returns welcome diagram when render_mermaid is invoked with empty {}", async () => {
    const res = await client.request("tools/call", { name: "render_mermaid", arguments: {} });
    assert.ok(!res.isError);
    assert.equal(res.structuredContent?.active?.id, "welcome");
    assert.equal(res.structuredContent?.totalCount, 0);
  });

  it("renders valid Chinese architecture Mermaid, validates via Pele, and persists to disk", async () => {
    const sample = `flowchart TB
  subgraph Edge["个人电脑 · 端侧"]
    R["Python 接收器<br/>personal_stella_receiver.py"] --> SM["本地线程状态机"]
  end
  SM -->|"入站请求"| WB["云端 Workbench"]
  WB -.->|"长轮询补取"| R`;

    const res = await client.request("tools/call", {
      name: "render_mermaid",
      arguments: {
        title: "端云协同 Codex 架构",
        mermaid: sample,
        preset: "paper",
      },
    });

    assert.ok(!res.isError, `Unexpected error: ${JSON.stringify(res)}`);
    const active = res.structuredContent?.active;
    assert.equal(active?.title, "端云协同 Codex 架构");
    assert.equal(active?.diagramType, "flowchart");
    assert.equal(active?.preset, "paper");
    assert.ok(active?.width > 0 && active?.height > 0);
    assert.equal(res.structuredContent?.totalCount, 1);

    const disk = JSON.parse(await readFile(path.join(tmpDir, "diagrams.json"), "utf8"));
    assert.equal(disk.diagrams.length, 1);
    assert.equal(disk.diagrams[0].id, active.id);

    const reopen = await client.request("tools/call", { name: "render_mermaid", arguments: {} });
    assert.equal(reopen.structuredContent?.active?.id, active.id);
  });

  it("returns an actionable error on invalid Mermaid syntax without corrupting history", async () => {
    const res = await client.request("tools/call", {
      name: "render_mermaid",
      arguments: {
        title: "Broken",
        mermaid: "flowchart TD\n  A -->",
      },
    });
    assert.equal(res.isError, true);
    const text = res.content?.[0]?.text || "";
    assert.match(text, /Mermaid syntax error/i);
  });

  it("supports app-only save, get, and delete lifecycle", async () => {
    const saved = await client.request("tools/call", {
      name: "app_save_diagram",
      arguments: {
        title: "Sequence Test",
        mermaid: "sequenceDiagram\n  Client->>Server: render_mermaid\n  Server-->>Client: structuredContent",
        preset: "obsidian",
      },
    });
    assert.ok(!saved.isError);
    const id = saved.structuredContent?.active?.id;
    assert.ok(id);

    const loaded = await client.request("tools/call", {
      name: "app_get_diagram",
      arguments: { id },
    });
    assert.ok(!loaded.isError);
    assert.equal(loaded.structuredContent?.active?.title, "Sequence Test");
    assert.equal(loaded.structuredContent?.active?.diagramType, "sequence");

    const deleted = await client.request("tools/call", {
      name: "app_delete_diagram",
      arguments: { id },
    });
    assert.ok(!deleted.isError);
    assert.equal(deleted.structuredContent?.deleted, true);
    assert.equal(deleted.structuredContent?.totalCount, 1);
  });

  it("supports app_sync_state short-circuiting, live latest tracking, and history pinning", async () => {
    const initial = await client.request("tools/call", {
      name: "app_sync_state",
      arguments: {},
    });
    assert.ok(!initial.isError);
    assert.equal(initial.structuredContent?.changed, true);
    const rev1 = initial.structuredContent?.revision;
    const oldId = initial.structuredContent?.active?.id;
    assert.ok(rev1 && rev1 !== "empty");
    assert.ok(oldId);

    // Same revision short-circuits without returning full diagram payload
    const unchanged = await client.request("tools/call", {
      name: "app_sync_state",
      arguments: { knownRevision: rev1 },
    });
    assert.ok(!unchanged.isError);
    assert.equal(unchanged.structuredContent?.changed, false);
    assert.equal(unchanged.structuredContent?.revision, rev1);
    assert.equal(unchanged.structuredContent?.active, undefined);

    // Force refresh bypasses revision short-circuit
    const forced = await client.request("tools/call", {
      name: "app_sync_state",
      arguments: { knownRevision: rev1, force: true },
    });
    assert.ok(!forced.isError);
    assert.equal(forced.structuredContent?.changed, true);
    assert.equal(forced.structuredContent?.active?.id, oldId);

    // External render_mermaid creates a newer diagram
    const newer = await client.request("tools/call", {
      name: "render_mermaid",
      arguments: {
        title: "Live Synced Flow",
        mermaid: "flowchart LR\n  A[Start] --> B[Synced]",
      },
    });
    assert.ok(!newer.isError);
    const newId = newer.structuredContent?.active?.id;
    assert.ok(newId && newId !== oldId);

    // followLatest=true returns the new diagram
    const syncedLatest = await client.request("tools/call", {
      name: "app_sync_state",
      arguments: { knownRevision: rev1, activeId: oldId, followLatest: true },
    });
    assert.ok(!syncedLatest.isError);
    assert.equal(syncedLatest.structuredContent?.changed, true);
    assert.notEqual(syncedLatest.structuredContent?.revision, rev1);
    assert.equal(syncedLatest.structuredContent?.active?.id, newId);
    assert.equal(syncedLatest.structuredContent?.latestId, newId);

    // followLatest=false keeps user's pinned older diagram while reporting latestId
    const syncedPinned = await client.request("tools/call", {
      name: "app_sync_state",
      arguments: { knownRevision: rev1, activeId: oldId, followLatest: false },
    });
    assert.ok(!syncedPinned.isError);
    assert.equal(syncedPinned.structuredContent?.changed, true);
    assert.equal(syncedPinned.structuredContent?.active?.id, oldId);
    assert.equal(syncedPinned.structuredContent?.latestId, newId);
  });

  it("exports SVG and PNG files to the configured download dir with collision safety", async () => {
    const svgText = '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>';
    const firstSvg = await client.request("tools/call", {
      name: "app_export_diagram",
      arguments: {
        format: "svg",
        filename: "../../系统架构图.svg",
        data: svgText,
      },
    });
    assert.ok(!firstSvg.isError, `Unexpected SVG export error: ${JSON.stringify(firstSvg)}`);
    assert.equal(firstSvg.structuredContent?.filename, "系统架构图.svg");
    assert.equal(firstSvg.structuredContent?.path, path.join(exportDir, "系统架构图.svg"));
    assert.equal(await readFile(firstSvg.structuredContent.path, "utf8"), svgText);

    const secondSvg = await client.request("tools/call", {
      name: "app_export_diagram",
      arguments: {
        format: "svg",
        filename: "系统架构图.svg",
        data: svgText,
      },
    });
    assert.ok(!secondSvg.isError);
    assert.equal(secondSvg.structuredContent?.filename, "系统架构图-2.svg");
    assert.equal(secondSvg.structuredContent?.path, path.join(exportDir, "系统架构图-2.svg"));

    // 1x1 transparent PNG
    const tinyPngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    const pngRes = await client.request("tools/call", {
      name: "app_export_diagram",
      arguments: {
        format: "png",
        filename: "architecture-view.png",
        data: `data:image/png;base64,${tinyPngBase64}`,
      },
    });
    assert.ok(!pngRes.isError, `Unexpected PNG export error: ${JSON.stringify(pngRes)}`);
    assert.equal(pngRes.structuredContent?.filename, "architecture-view.png");
    const writtenPng = await readFile(pngRes.structuredContent.path);
    assert.deepEqual(writtenPng, Buffer.from(tinyPngBase64, "base64"));

    const invalidPng = await client.request("tools/call", {
      name: "app_export_diagram",
      arguments: {
        format: "png",
        filename: "bad.png",
        data: Buffer.from("not-a-png").toString("base64"),
      },
    });
    assert.equal(invalidPng.isError, true);
  });

  it("resolves XDG_DOWNLOAD_DIR from user-dirs.dirs by default", async () => {
    const xdgRoot = await mkdtemp(path.join(os.tmpdir(), "agy-pele-xdg-"));
    const xdgConfig = path.join(xdgRoot, "config");
    const customDownloads = path.join(xdgRoot, "自定义下载");
    let xdgClient;
    try {
      await mkdir(xdgConfig, { recursive: true });
      await writeFile(
        path.join(xdgConfig, "user-dirs.dirs"),
        `XDG_DOWNLOAD_DIR="${customDownloads}"\n`,
        "utf8",
      );
      xdgClient = new StdioMcpClient(
        process.execPath,
        [path.join(rootDir, "dist", "server.mjs"), `--data-dir=${path.join(xdgRoot, "data")}`],
        {
          env: {
            ...process.env,
            XDG_CONFIG_HOME: xdgConfig,
            PELE_EXPORT_DIR: "",
          },
        },
      );
      await xdgClient.initialize();
      const exported = await xdgClient.request("tools/call", {
        name: "app_export_diagram",
        arguments: {
          format: "svg",
          filename: "xdg-check.svg",
          data: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
        },
      });
      assert.ok(!exported.isError, `Unexpected error: ${JSON.stringify(exported)}`);
      assert.equal(exported.structuredContent?.path, path.join(customDownloads, "xdg-check.svg"));
    } finally {
      await xdgClient?.close();
      await rm(xdgRoot, { recursive: true, force: true });
    }
  });
});
