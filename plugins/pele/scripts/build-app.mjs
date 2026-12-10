#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const entryTs = path.join(rootDir, "app", "src", "main.ts");
const serverEntry = path.join(rootDir, "server", "index.mjs");
const renderEntry = path.join(rootDir, "server", "render-headless.mjs");
const stylesCss = path.join(rootDir, "app", "src", "styles.css");
const outDir = path.join(rootDir, "dist");
const outHtml = path.join(outDir, "app.html");
const outServer = path.join(outDir, "server.mjs");
const outRender = path.join(outDir, "render.mjs");

async function build() {
  const jsResult = await esbuild.build({
    entryPoints: [entryTs],
    bundle: true,
    minify: true,
    format: "iife",
    platform: "browser",
    target: ["es2022"],
    write: false,
    legalComments: "none",
  });

  const rawJs = jsResult.outputFiles[0]?.text;
  if (!rawJs) {
    throw new Error("esbuild produced no JS output");
  }
  // Prevent any literal </script sequence in bundled code from closing the inline script tag
  const safeJs = rawJs.replace(/<\/script/gi, "<\\/script");

  const rawCss = await readFile(stylesCss, "utf8");
  const cssResult = await esbuild.transform(rawCss, {
    loader: "css",
    minify: true,
  });

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Pele Diagrams</title>
  <style>${cssResult.code}</style>
</head>
<body>
  <div class="app-root">
    <header class="topbar">
      <div class="topbar-left">
        <span class="brand-dot" aria-hidden="true"></span>
        <span id="diagram-title" class="title-text" title="Click to rename">Pele Diagrams</span>
        <span id="diagram-type" class="badge">ready</span>
      </div>
      <div class="topbar-actions">
        <select id="preset-select" class="select" aria-label="Theme preset" title="Theme preset">
          <option value="auto">Theme: Auto</option>
          <option value="paper">Theme: Paper</option>
          <option value="obsidian">Theme: Obsidian</option>
          <option value="dark">Theme: Dark</option>
        </select>
        <button id="btn-refresh" type="button" class="btn" title="Refresh latest diagram"><svg class="icon-refresh" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.67L13.5 5.75"/><path d="M13.5 2.5v3.25h-3.25"/></svg><span>Refresh</span></button>
        <button id="btn-undo" type="button" class="btn hidden" title="Undo last node edit (Ctrl/Cmd+Z)">↩ Undo</button>
        <button id="btn-editor" type="button" class="btn" title="Toggle Mermaid source editor">Source</button>
        <button id="btn-history" type="button" class="btn" title="Toggle diagram history">History <span id="history-count" class="count-pill">0</span></button>
        <button id="btn-copy" type="button" class="btn" title="Copy Mermaid source">Copy</button>
        <button id="btn-svg" type="button" class="btn" title="Download standalone SVG">SVG</button>
        <button id="btn-png" type="button" class="btn" title="Download 2x crisp PNG">PNG</button>
      </div>
    </header>

    <div class="workspace">
      <aside id="history-drawer" class="history-drawer hidden" aria-label="Saved diagrams">
        <div class="drawer-header">
          <span>Saved Diagrams</span>
          <button id="btn-close-history" type="button" class="btn icon-only" title="Close history">×</button>
        </div>
        <div class="drawer-search">
          <input id="history-search" type="search" placeholder="Filter diagrams…" autocomplete="off" />
        </div>
        <div id="history-list" class="history-list"></div>
      </aside>

      <div id="main-pane" class="main-pane">
        <section id="canvas-shell" class="canvas-shell" data-preset="auto" aria-label="Diagram canvas">
          <div id="canvas-transform" class="canvas-transform">
            <div id="canvas-stage" class="canvas-stage"></div>
          </div>

          <div id="canvas-banner" class="canvas-banner hidden" role="status"></div>
          <div id="pivot-chip" class="pivot-chip hidden" role="status" aria-live="polite">
            <span class="pivot-chip-star" aria-hidden="true">★</span>
            <span id="pivot-chip-text" class="pivot-chip-text"></span>
            <button id="btn-clear-pivot" type="button" class="pivot-chip-clear" title="Clear pivot marker">×</button>
          </div>
          <div id="node-popover" class="node-popover hidden" role="dialog" aria-label="Edit flowchart node">
            <div class="popover-header">
              <div class="popover-title-group">
                <span id="popover-node-id" class="popover-node-id"></span>
                <span id="popover-pivot-tag" class="popover-pivot-tag hidden">★ Pivot</span>
              </div>
              <button id="popover-close" type="button" class="btn icon-only popover-close" title="Close (Esc)">×</button>
            </div>
            <form id="popover-label-form" class="popover-label-form">
              <input id="popover-label-input" class="popover-input" type="text" placeholder="编辑问题 / 节点标签…" autocomplete="off" />
              <button type="submit" class="btn primary popover-save-btn">保存</button>
            </form>
            <div class="popover-actions">
              <button id="popover-btn-upstream" type="button" class="btn popover-action-btn">+ 前置问题</button>
              <button id="popover-btn-downstream" type="button" class="btn popover-action-btn">+ 衍生问题</button>
              <button id="popover-btn-pivot" type="button" class="btn popover-action-btn popover-pivot-btn">★ 设为 Pivot 中心</button>
              <button id="popover-btn-delete" type="button" class="btn popover-action-btn danger">✕ 删除节点</button>
            </div>
            <form id="popover-link-form" class="popover-link-form hidden">
              <div id="popover-link-heading" class="popover-link-heading"></div>
              <input id="popover-link-label" class="popover-input" type="text" placeholder="新节点问题 / 标签…" autocomplete="off" />
              <div class="popover-link-row">
                <input id="popover-link-edge" class="popover-input" type="text" placeholder="关系标签（可选）" autocomplete="off" />
                <label id="popover-link-dashed-wrap" class="popover-dashed-toggle" title="Use dashed edge (-.->)">
                  <input id="popover-link-dashed" type="checkbox" />
                  <span>虚线</span>
                </label>
              </div>
              <div class="popover-link-footer">
                <button id="popover-link-cancel" type="button" class="btn">取消</button>
                <button id="popover-link-submit" type="submit" class="btn primary">添加</button>
              </div>
            </form>
          </div>
          <div id="toast" class="toast" role="status" aria-live="polite"></div>

          <div class="zoom-bar" aria-label="Zoom controls">
            <button id="btn-zoom-out" type="button" class="btn icon-only" title="Zoom out">−</button>
            <span id="zoom-readout" class="zoom-readout">100%</span>
            <button id="btn-zoom-in" type="button" class="btn icon-only" title="Zoom in">+</button>
            <button id="btn-zoom-fit" type="button" class="btn" title="Fit diagram to viewport (or double-click canvas)">Fit</button>
          </div>
        </section>

        <section id="editor-pane" class="editor-pane hidden" aria-label="Mermaid source editor">
          <div class="editor-header">
            <input id="title-input" class="title-input" type="text" placeholder="Diagram title" />
            <span id="editor-status" class="editor-status">Ready</span>
            <button id="btn-save" type="button" class="btn primary" title="Save (Ctrl/Cmd+S)">Save</button>
            <button id="btn-close-editor" type="button" class="btn icon-only" title="Close editor">×</button>
          </div>
          <textarea id="source-textarea" class="source-textarea" spellcheck="false" placeholder="flowchart TB&#10;  A --> B"></textarea>
          <div id="editor-error" class="editor-error hidden" role="alert"></div>
        </section>
      </div>
    </div>
  </div>
  <script>${safeJs}</script>
</body>
</html>
`;

  // Assert zero external resource links/scripts (strict CSP default-src 'none')
  if (/<(?:script|link)[^>]+(?:src|href)\s*=\s*["']https?:/i.test(html)) {
    throw new Error("CSP violation: external script or stylesheet reference found in dist/app.html");
  }

  const sizeBytes = Buffer.byteLength(html, "utf8");
  if (sizeBytes >= 10 * 1024 * 1024) {
    throw new Error(`Bundle exceeds Antigravity 10 MiB limit (${sizeBytes} bytes)`);
  }

  await mkdir(outDir, { recursive: true });
  await writeFile(outHtml, html, "utf8");
  console.log(`Built ${path.relative(rootDir, outHtml)} (${(sizeBytes / 1024).toFixed(1)} KB, zero external assets)`);

  // Bundle zero-runtime-dependency Node MCP server into dist/server.mjs
  const serverResult = await esbuild.build({
    entryPoints: [serverEntry],
    bundle: true,
    minify: true,
    format: "esm",
    platform: "node",
    target: ["node20"],
    outfile: outServer,
    legalComments: "none",
    banner: {
      js: 'import { createRequire as __peleCreateRequire } from "node:module"; const require = __peleCreateRequire(import.meta.url);',
    },
  });
  if (serverResult.errors.length > 0) {
    throw new Error(`Server bundle errors: ${JSON.stringify(serverResult.errors)}`);
  }
  const serverBytes = Buffer.byteLength(await readFile(outServer, "utf8"), "utf8");
  console.log(`Built ${path.relative(rootDir, outServer)} (${(serverBytes / 1024).toFixed(1)} KB, zero runtime npm deps)`);

  // Bundle zero-runtime-dependency headless Node SVG renderer into dist/render.mjs
  const renderResult = await esbuild.build({
    entryPoints: [renderEntry],
    bundle: true,
    minify: true,
    format: "esm",
    platform: "node",
    target: ["node20"],
    outfile: outRender,
    legalComments: "none",
  });
  if (renderResult.errors.length > 0) {
    throw new Error(`Render bundle errors: ${JSON.stringify(renderResult.errors)}`);
  }
  const renderBytes = Buffer.byteLength(await readFile(outRender, "utf8"), "utf8");
  console.log(`Built ${path.relative(rootDir, outRender)} (${(renderBytes / 1024).toFixed(1)} KB, zero runtime npm deps)`);
}

build().catch((err) => {
  console.error("[build-app] Failed:", err);
  process.exit(1);
});
