import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

describe("agy-pele MCP App server", () => {
  let tmpDir;
  let client;
  let transport;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "agy-pele-test-"));
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(rootDir, "server", "index.mjs"), `--data-dir=${tmpDir}`],
      stderr: "pipe",
    });
    client = new Client({ name: "agy-pele-test-client", version: "0.1.0" });
    await client.connect(transport);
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
    const { tools } = await client.listTools();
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
      "app_get_diagram",
      "app_save_diagram",
      "app_delete_diagram",
    ]) {
      const t = byName.get(appToolName);
      assert.ok(t, `${appToolName} must be registered`);
      assert.deepEqual(t._meta?.ui?.visibility, ["app"]);
    }
  });

  it("serves self-contained ui://pele/app.html with MCP App MIME and zero external assets", async () => {
    const res = await client.readResource({ uri: "ui://pele/app.html" });
    assert.equal(res.contents.length, 1);
    const [item] = res.contents;
    assert.equal(item.mimeType, "text/html;profile=mcp-app");
    assert.ok(typeof item.text === "string" && item.text.length > 10_000);
    assert.match(item.text, /^<!doctype html>/i);
    assert.match(item.text, /id="canvas-stage"/);
    assert.doesNotMatch(item.text, /<(?:script|link)[^>]+(?:src|href)\s*=\s*["']https?:/i);
  });

  it("returns welcome diagram when render_mermaid is invoked with empty {}", async () => {
    const res = await client.callTool({ name: "render_mermaid", arguments: {} });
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

    const res = await client.callTool({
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

    // Calling {} now reopens the latest saved diagram
    const reopen = await client.callTool({ name: "render_mermaid", arguments: {} });
    assert.equal(reopen.structuredContent?.active?.id, active.id);
  });

  it("returns an actionable error on invalid Mermaid syntax without corrupting history", async () => {
    const res = await client.callTool({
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
    const saved = await client.callTool({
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

    const loaded = await client.callTool({
      name: "app_get_diagram",
      arguments: { id },
    });
    assert.ok(!loaded.isError);
    assert.equal(loaded.structuredContent?.active?.title, "Sequence Test");
    assert.equal(loaded.structuredContent?.active?.diagramType, "sequence");

    const deleted = await client.callTool({
      name: "app_delete_diagram",
      arguments: { id },
    });
    assert.ok(!deleted.isError);
    assert.equal(deleted.structuredContent?.deleted, true);
    assert.equal(deleted.structuredContent?.totalCount, 1);
  });
});
