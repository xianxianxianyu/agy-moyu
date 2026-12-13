import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import { PeleError, forgetTextWidths, render as peleRender, type RenderResult } from "pele";

import {
  addDownstreamNode,
  addUpstreamNode,
  deleteNode,
  generateNextNodeId,
  getNodeInfo,
  getPivotNode,
  isFlowchart,
  setPivotNode,
  updateNodeLabel,
} from "../../shared/flowchart-editor.mjs";

type Preset = "auto" | "paper" | "obsidian" | "dark";

interface DiagramRecord {
  id: string;
  title: string;
  mermaid: string;
  preset: Preset;
  diagramType: string;
  width: number;
  height: number;
  createdAt?: string;
  updatedAt?: string;
  pivot?: string | null;
  isWelcome?: boolean;
}

interface HistoryEntry {
  id: string;
  title: string;
  diagramType: string;
  preset: Preset;
  width: number;
  height: number;
  updatedAt: string;
}

interface ToolPayload {
  active?: DiagramRecord;
  history?: HistoryEntry[];
  totalCount?: number;
  revision?: string;
}

interface SyncPayload extends ToolPayload {
  changed?: boolean;
  latestId?: string | null;
}

interface ExportResultPayload {
  path?: string;
  displayPath?: string;
  filename?: string;
  dir?: string;
  format?: "svg" | "png";
  bytes?: number;
}

const FALLBACK_MERMAID = `flowchart TB
  A["Antigravity Agent"] -->|"render_mermaid()"| B["agy-pele MCP App"]
  B --> C["obsidianmd/pele SVG"]`;

const PELE_VARS = [
  "--pele-bg",
  "--pele-fg",
  "--pele-muted",
  "--pele-line",
  "--pele-surface",
  "--pele-surface-alt",
  "--pele-border",
  "--pele-accent",
  "--pele-radius",
  "--pele-font",
  "--pele-font-mono",
] as const;

const state = {
  connected: false,
  active: null as DiagramRecord | null,
  history: [] as HistoryEntry[],
  revision: null as string | null,
  followingLatest: true,
  hasPendingUpdate: false,
  syncInFlight: false,
  toolInputPending: false,
  searchQuery: "",
  preset: "auto" as Preset,
  editorOpen: false,
  historyOpen: false,
  lastRendered: null as RenderResult | null,
  scale: 1,
  tx: 0,
  ty: 0,
  userTransformed: false,
  isDirty: false,
  isFlowchartInteractive: false,
  selectedNodeId: null as string | null,
  popoverLinkMode: null as "upstream" | "downstream" | null,
  undoStack: [] as string[],
  saveSeq: 0,
};

// DOM elements
const titleEl = document.getElementById("diagram-title") as HTMLElement;
const typeBadgeEl = document.getElementById("diagram-type") as HTMLElement;
const presetSelect = document.getElementById("preset-select") as HTMLSelectElement;
const btnRefresh = document.getElementById("btn-refresh") as HTMLButtonElement;
const btnUndo = document.getElementById("btn-undo") as HTMLButtonElement;
const btnEditor = document.getElementById("btn-editor") as HTMLButtonElement;
const btnHistory = document.getElementById("btn-history") as HTMLButtonElement;
const historyCountEl = document.getElementById("history-count") as HTMLElement;
const btnCopy = document.getElementById("btn-copy") as HTMLButtonElement;
const btnSvg = document.getElementById("btn-svg") as HTMLButtonElement;
const btnPng = document.getElementById("btn-png") as HTMLButtonElement;

const historyDrawer = document.getElementById("history-drawer") as HTMLElement;
const historySearch = document.getElementById("history-search") as HTMLInputElement;
const historyListEl = document.getElementById("history-list") as HTMLElement;
const btnCloseHistory = document.getElementById("btn-close-history") as HTMLButtonElement;

const mainPane = document.getElementById("main-pane") as HTMLElement;
const canvasShell = document.getElementById("canvas-shell") as HTMLElement;
const canvasTransform = document.getElementById("canvas-transform") as HTMLElement;
const canvasStage = document.getElementById("canvas-stage") as HTMLElement;
const canvasBanner = document.getElementById("canvas-banner") as HTMLElement;
const pivotChip = document.getElementById("pivot-chip") as HTMLElement;
const pivotChipText = document.getElementById("pivot-chip-text") as HTMLElement;
const btnClearPivot = document.getElementById("btn-clear-pivot") as HTMLButtonElement;
const nodePopover = document.getElementById("node-popover") as HTMLElement;
const popoverNodeIdEl = document.getElementById("popover-node-id") as HTMLElement;
const popoverPivotTag = document.getElementById("popover-pivot-tag") as HTMLElement;
const popoverCloseBtn = document.getElementById("popover-close") as HTMLButtonElement;
const popoverLabelForm = document.getElementById("popover-label-form") as HTMLFormElement;
const popoverLabelInput = document.getElementById("popover-label-input") as HTMLInputElement;
const popoverBtnUpstream = document.getElementById("popover-btn-upstream") as HTMLButtonElement;
const popoverBtnDownstream = document.getElementById("popover-btn-downstream") as HTMLButtonElement;
const popoverBtnPivot = document.getElementById("popover-btn-pivot") as HTMLButtonElement;
const popoverBtnDelete = document.getElementById("popover-btn-delete") as HTMLButtonElement;
const popoverLinkForm = document.getElementById("popover-link-form") as HTMLFormElement;
const popoverLinkHeading = document.getElementById("popover-link-heading") as HTMLElement;
const popoverLinkLabel = document.getElementById("popover-link-label") as HTMLInputElement;
const popoverLinkEdge = document.getElementById("popover-link-edge") as HTMLInputElement;
const popoverLinkDashed = document.getElementById("popover-link-dashed") as HTMLInputElement;
const popoverLinkCancel = document.getElementById("popover-link-cancel") as HTMLButtonElement;
const toastEl = document.getElementById("toast") as HTMLElement;

const btnZoomOut = document.getElementById("btn-zoom-out") as HTMLButtonElement;
const btnZoomIn = document.getElementById("btn-zoom-in") as HTMLButtonElement;
const btnZoomFit = document.getElementById("btn-zoom-fit") as HTMLButtonElement;
const zoomReadout = document.getElementById("zoom-readout") as HTMLElement;

const editorPane = document.getElementById("editor-pane") as HTMLElement;
const titleInput = document.getElementById("title-input") as HTMLInputElement;
const editorStatus = document.getElementById("editor-status") as HTMLElement;
const btnSave = document.getElementById("btn-save") as HTMLButtonElement;
const btnCloseEditor = document.getElementById("btn-close-editor") as HTMLButtonElement;
const sourceTextarea = document.getElementById("source-textarea") as HTMLTextAreaElement;
const editorError = document.getElementById("editor-error") as HTMLElement;

let toastTimer: number | null = null;
let renderDebounce: number | null = null;
let saveDebounce: number | null = null;

function showToast(msg: string, durationMs = 1800): void {
  toastEl.textContent = msg;
  toastEl.title = msg;
  toastEl.classList.add("visible");
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.classList.remove("visible");
  }, durationMs);
}

function showBanner(msg: string | null, isError = false): void {
  if (!msg) {
    canvasBanner.classList.add("hidden");
    canvasBanner.classList.remove("error");
    canvasBanner.textContent = "";
    return;
  }
  canvasBanner.textContent = msg;
  canvasBanner.classList.toggle("error", isError);
  canvasBanner.classList.remove("hidden");
}

function setTransform(scale: number, tx: number, ty: number): void {
  state.scale = Math.max(0.15, Math.min(5, scale));
  state.tx = tx;
  state.ty = ty;
  canvasTransform.style.transform = `translate3d(${state.tx.toFixed(1)}px, ${state.ty.toFixed(1)}px, 0) scale(${state.scale.toFixed(4)})`;
  zoomReadout.textContent = `${Math.round(state.scale * 100)}%`;
}

function fitToView(padding = 32): void {
  const rendered = state.lastRendered;
  if (!rendered) return;
  const rect = canvasShell.getBoundingClientRect();
  if (rect.width < 20 || rect.height < 20) return;

  const naturalW = Math.max(rendered.width, 1);
  const naturalH = Math.max(rendered.height, 1);
  const availW = Math.max(rect.width - padding * 2, 40);
  const availH = Math.max(rect.height - padding * 2, 40);

  const fitScale = Math.min(availW / naturalW, availH / naturalH, 1.35);
  const clamped = Math.max(0.18, fitScale);
  const tx = (rect.width - naturalW * clamped) / 2;
  const ty = (rect.height - naturalH * clamped) / 2;
  state.userTransformed = false;
  setTransform(clamped, tx, ty);
}

function zoomAt(factor: number, clientX: number, clientY: number): void {
  const rect = canvasShell.getBoundingClientRect();
  const px = clientX - rect.left;
  const py = clientY - rect.top;
  const nextScale = Math.max(0.15, Math.min(5, state.scale * factor));
  const ratio = nextScale / state.scale;
  const nextTx = px - (px - state.tx) * ratio;
  const nextTy = py - (py - state.ty) * ratio;
  state.userTransformed = true;
  setTransform(nextScale, nextTx, nextTy);
}

function getComputedFonts(): { fontFamily: string; fontFamilyMono: string } {
  const cs = getComputedStyle(canvasShell);
  return {
    fontFamily: cs.getPropertyValue("--pele-font").trim() || "sans-serif",
    fontFamilyMono: cs.getPropertyValue("--pele-font-mono").trim() || "monospace",
  };
}

function renderSource(source: string, shouldFit: boolean): boolean {
  const trimmed = source.trim();
  if (!trimmed) {
    editorStatus.textContent = "Empty";
    editorStatus.className = "editor-status";
    return false;
  }

  const t0 = performance.now();
  try {
    const { fontFamily, fontFamilyMono } = getComputedFonts();
    const result = peleRender(trimmed, {
      padding: 20,
      fontFamily,
      fontFamilyMono,
    });
    const elapsed = Math.max(1, Math.round(performance.now() - t0));

    state.lastRendered = result;
    canvasStage.innerHTML = result.svg;
    const svg = canvasStage.querySelector("svg");
    if (svg) {
      svg.style.width = `${result.width}px`;
      svg.style.height = `${result.height}px`;
      svg.style.maxWidth = "none";
      svg.style.height = `${result.height}px`;
    }

    typeBadgeEl.textContent = result.type || result.mermaidType || "diagram";
    editorStatus.textContent = `OK · ${elapsed}ms`;
    editorStatus.className = "editor-status ok";
    editorError.classList.add("hidden");
    editorError.textContent = "";
    showBanner(null);
    applyFlowchartDecorations(trimmed);

    if (shouldFit) {
      requestAnimationFrame(() => fitToView());
    }
    return true;
  } catch (err) {
    const label = err instanceof PeleError ? `Pele (${err.code || "PARSE"})` : "Syntax error";
    const msg = err instanceof Error ? err.message : String(err);
    editorStatus.textContent = label;
    editorStatus.className = "editor-status err";
    editorError.textContent = msg;
    editorError.classList.remove("hidden");
    if (!state.lastRendered) {
      showBanner(`${label}: ${msg}`, true);
    }
    return false;
  }
}

function applyPreset(preset: Preset): void {
  state.preset = preset;
  canvasShell.dataset.preset = preset;
  presetSelect.value = preset;
}

function formatRelativeTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "now";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  return `${days}d ago`;
}

function renderHistoryList(): void {
  historyCountEl.textContent = String(state.history.length);
  const q = state.searchQuery.trim().toLowerCase();
  const filtered = q
    ? state.history.filter(
        (item) =>
          item.title.toLowerCase().includes(q) || item.diagramType.toLowerCase().includes(q),
      )
    : state.history;

  historyListEl.innerHTML = "";
  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = state.history.length === 0 ? "No saved diagrams yet." : "No matching diagrams.";
    historyListEl.appendChild(empty);
    return;
  }

  for (const item of filtered) {
    const row = document.createElement("div");
    row.className = `history-item${state.active?.id === item.id ? " active" : ""}`;
    row.setAttribute("role", "button");
    row.tabIndex = 0;

    const meta = document.createElement("div");
    meta.className = "history-meta";

    const t = document.createElement("div");
    t.className = "history-title";
    t.textContent = item.title;
    t.title = item.title;

    const sub = document.createElement("div");
    sub.className = "history-sub";
    sub.textContent = `${item.diagramType} · ${formatRelativeTime(item.updatedAt)}`;

    meta.appendChild(t);
    meta.appendChild(sub);

    const del = document.createElement("button");
    del.type = "button";
    del.className = "history-del";
    del.title = "Delete diagram";
    del.textContent = "×";
    del.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void deleteDiagram(item.id);
    });

    row.addEventListener("click", () => {
      void selectHistoryDiagram(item.id);
    });
    row.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        void selectHistoryDiagram(item.id);
      }
    });

    row.appendChild(meta);
    row.appendChild(del);
    historyListEl.appendChild(row);
  }
}

function setHasPendingUpdate(pending: boolean): void {
  state.hasPendingUpdate = pending;
  btnRefresh.classList.toggle("has-update", pending);
  btnRefresh.title = pending
    ? "New diagram available — click to refresh"
    : "Refresh latest diagram";
}

function isSameDiagramContent(a: DiagramRecord | null, b: DiagramRecord | undefined): boolean {
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.mermaid === b.mermaid &&
    a.title === b.title &&
    a.preset === b.preset
  );
}

function applyPayload(payload: ToolPayload | undefined, shouldFit = true): void {
  if (!payload) return;
  if (typeof payload.revision === "string") {
    state.revision = payload.revision;
  }
  if (Array.isArray(payload.history)) {
    state.history = payload.history;
  }
  if (payload.active) {
    const switchedDiagram = state.active?.id !== payload.active.id;
    state.active = payload.active;
    state.isDirty = false;
    if (switchedDiagram) {
      state.undoStack = [];
      updateUndoButton();
    }
    closeNodePopover();
    titleEl.textContent = payload.active.title;
    titleInput.value = payload.active.title;
    sourceTextarea.value = payload.active.mermaid;
    applyPreset(payload.active.preset || "auto");
    renderSource(payload.active.mermaid, shouldFit);
    if (payload.active.isWelcome || payload.active.id === state.history[0]?.id) {
      setHasPendingUpdate(false);
    }
  }
  renderHistoryList();
}

function buildStandaloneSvg(): { svgText: string; width: number; height: number } | null {
  const rendered = state.lastRendered;
  const liveSvg = canvasStage.querySelector("svg");
  if (!rendered || !liveSvg) return null;

  const clone = liveSvg.cloneNode(true) as SVGSVGElement;
  clone.querySelectorAll(".is-selected").forEach((el) => el.classList.remove("is-selected"));
  const cs = getComputedStyle(canvasShell);
  const bg = cs.getPropertyValue("--pele-bg").trim() || cs.getPropertyValue("--canvas-bg").trim() || "#ffffff";

  // Bake all resolved --pele-* variables onto the root SVG so standalone exports match the active theme
  const bakedVars: string[] = [];
  for (const name of PELE_VARS) {
    const val = cs.getPropertyValue(name).trim().replace(/"/g, "'");
    if (val) bakedVars.push(`${name}:${val}`);
  }
  const existingStyle = clone.getAttribute("style") || "";
  clone.setAttribute("style", `${bakedVars.join(";")};${existingStyle}`);
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("width", String(Math.ceil(rendered.width)));
  clone.setAttribute("height", String(Math.ceil(rendered.height)));

  // Insert solid background rect so viewers / PNG canvas get clean opaque theme canvas
  const bgRect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  bgRect.setAttribute("x", "0");
  bgRect.setAttribute("y", "0");
  bgRect.setAttribute("width", "100%");
  bgRect.setAttribute("height", "100%");
  bgRect.setAttribute("fill", bg);
  clone.insertBefore(bgRect, clone.firstChild);

  const serializer = new XMLSerializer();
  const svgText = `<?xml version="1.0" encoding="UTF-8"?>\n${serializer.serializeToString(clone)}`;
  return { svgText, width: Math.ceil(rendered.width), height: Math.ceil(rendered.height) };
}

function slugFilename(title: string, ext: string): string {
  const clean = (title || "pele-diagram")
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, "-")
    .slice(0, 64);
  return `${clean || "pele-diagram"}.${ext}`;
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function saveExportViaServer(format: "svg" | "png", filename: string, data: string): Promise<void> {
  const res = await app.callServerTool({
    name: "app_export_diagram",
    arguments: { format, filename, data },
  });
  if (res.isError) {
    const errText = res.content?.find((c) => c.type === "text")?.text || "Export failed";
    showToast(errText, 3200);
    return;
  }
  const payload = res.structuredContent as ExportResultPayload | undefined;
  const savedTo = payload?.displayPath || payload?.path || payload?.filename || filename;
  showToast(`Saved: ${savedTo}`, 3600);
}

function loadSvgImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("SVG image load failed"));
    img.src = src;
  });
}

async function renderSvgToCanvas(
  svgText: string,
  width: number,
  height: number,
  scale: number,
): Promise<HTMLCanvasElement> {
  const svgBlob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
  const blobUrl = URL.createObjectURL(svgBlob);
  let img: HTMLImageElement;
  try {
    img = await loadSvgImage(blobUrl);
  } catch {
    const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgText)}`;
    img = await loadSvgImage(dataUrl);
  } finally {
    URL.revokeObjectURL(blobUrl);
  }

  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Canvas export unavailable");
  }
  ctx.scale(scale, scale);
  ctx.drawImage(img, 0, 0, width, height);
  return canvas;
}

async function exportSvg(): Promise<void> {
  const built = buildStandaloneSvg();
  if (!built) {
    showToast("Nothing to export");
    return;
  }
  const filename = slugFilename(state.active?.title || "diagram", "svg");
  if (!state.connected) {
    const blob = new Blob([built.svgText], { type: "image/svg+xml;charset=utf-8" });
    downloadBlob(blob, filename);
    showToast("Exported SVG");
    return;
  }

  btnSvg.disabled = true;
  try {
    await saveExportViaServer("svg", filename, built.svgText);
  } catch (err) {
    console.error("[agy-pele] SVG export failed:", err);
    showToast("SVG export failed", 3000);
  } finally {
    btnSvg.disabled = false;
  }
}

async function exportPng(): Promise<void> {
  const built = buildStandaloneSvg();
  if (!built) {
    showToast("Nothing to export");
    return;
  }
  const filename = slugFilename(state.active?.title || "diagram", "png");
  btnPng.disabled = true;
  try {
    const canvas = await renderSvgToCanvas(built.svgText, built.width, built.height, 2);
    if (!state.connected) {
      const pngBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!pngBlob) {
        showToast("PNG export failed");
        return;
      }
      downloadBlob(pngBlob, filename);
      showToast("Exported 2× PNG");
      return;
    }

    const dataUrl = canvas.toDataURL("image/png");
    await saveExportViaServer("png", filename, dataUrl);
  } catch (err) {
    console.error("[agy-pele] PNG export failed:", err);
    const msg = err instanceof Error ? err.message : "PNG export failed";
    showToast(msg, 3000);
  } finally {
    btnPng.disabled = false;
  }
}

async function copyMermaid(): Promise<void> {
  const text = sourceTextarea.value || state.active?.mermaid || "";
  if (!text.trim()) return;
  try {
    await navigator.clipboard.writeText(text);
    showToast("Copied Mermaid source");
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    showToast("Copied Mermaid source");
  }
}

function setEditorOpen(open: boolean): void {
  state.editorOpen = open;
  editorPane.classList.toggle("hidden", !open);
  mainPane.classList.toggle("editor-open", open);
  btnEditor.classList.toggle("active", open);
  if (open) {
    sourceTextarea.focus();
  }
  requestAnimationFrame(() => {
    if (!state.userTransformed) fitToView();
  });
}

function setHistoryOpen(open: boolean): void {
  state.historyOpen = open;
  historyDrawer.classList.toggle("hidden", !open);
  btnHistory.classList.toggle("active", open);
  if (open) {
    renderHistoryList();
  }
}

// --- MCP App Bridge ---
const app = new App({ name: "agy-pele", version: "0.1.0" });

function applyHostContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.hostTheme = ctx.theme;
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if (ctx.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts);
  }
  // Re-measure text when host fonts/theme change
  forgetTextWidths();
  if (state.active) {
    renderSource(sourceTextarea.value || state.active.mermaid, !state.userTransformed);
  }
}

async function persistActive(silent = false): Promise<void> {
  if (!state.connected) return;
  const mermaid = sourceTextarea.value.trim();
  if (!mermaid) return;
  const title = titleInput.value.trim() || state.active?.title || "Untitled diagram";
  const mySeq = ++state.saveSeq;
  try {
    const res = await app.callServerTool({
      name: "app_save_diagram",
      arguments: {
        id: state.active && !state.active.isWelcome ? state.active.id : undefined,
        title,
        mermaid,
        preset: state.preset,
      },
    });
    if (mySeq !== state.saveSeq) return;
    if (res.isError) {
      if (!silent) showToast("Fix syntax before saving");
      return;
    }
    const payload = res.structuredContent as ToolPayload | undefined;
    if (typeof payload?.revision === "string") {
      state.revision = payload.revision;
    }
    if (payload?.active) {
      state.active = payload.active;
      if (sourceTextarea.value.trim() === mermaid) {
        state.isDirty = false;
      }
      state.followingLatest = true;
      setHasPendingUpdate(false);
      titleEl.textContent = payload.active.title;
      titleInput.value = payload.active.title;
    }
    if (Array.isArray(payload?.history)) {
      state.history = payload.history;
      renderHistoryList();
    }
    if (!silent) showToast("Saved");
  } catch (err) {
    console.error("[agy-pele] Save failed:", err);
  }
}

async function selectHistoryDiagram(id: string): Promise<void> {
  if (!state.connected) return;
  try {
    const res = await app.callServerTool({
      name: "app_get_diagram",
      arguments: { id },
    });
    if (!res.isError) {
      const payload = res.structuredContent as ToolPayload | undefined;
      const latestId = payload?.history?.[0]?.id ?? state.history[0]?.id;
      state.followingLatest = !latestId || id === latestId;
      applyPayload(payload, true);
    }
  } catch (err) {
    console.error("[agy-pele] Load failed:", err);
  }
}

async function deleteDiagram(id: string): Promise<void> {
  if (!state.connected) return;
  try {
    const res = await app.callServerTool({
      name: "app_delete_diagram",
      arguments: { id },
    });
    if (!res.isError) {
      if (state.active?.id === id) {
        state.followingLatest = true;
      }
      applyPayload(res.structuredContent as ToolPayload | undefined, state.active?.id === id);
      showToast("Deleted");
    }
  } catch (err) {
    console.error("[agy-pele] Delete failed:", err);
  }
}

const LIVE_SYNC_INTERVAL_MS = 2000;
let liveSyncTimer: number | null = null;

async function syncWithServer(options: { manual?: boolean } = {}): Promise<void> {
  const manual = Boolean(options.manual);
  if (!state.connected) {
    if (manual) showToast("Standalone preview");
    return;
  }
  if (!manual && (document.visibilityState === "hidden" || state.toolInputPending)) {
    return;
  }
  if (state.syncInFlight) return;

  state.syncInFlight = true;
  if (manual) {
    btnRefresh.disabled = true;
    btnRefresh.classList.add("spinning");
  }

  try {
    const followLatest = manual ? true : state.followingLatest;
    const res = await app.callServerTool({
      name: "app_sync_state",
      arguments: {
        knownRevision: manual ? undefined : (state.revision ?? undefined),
        activeId: state.active && !state.active.isWelcome ? state.active.id : undefined,
        followLatest,
        force: manual,
      },
    });
    if (res.isError) {
      if (manual) showToast("Refresh failed");
      return;
    }

    const payload = res.structuredContent as SyncPayload | undefined;
    if (!payload) return;
    if (typeof payload.revision === "string") {
      state.revision = payload.revision;
    }
    if (!payload.changed) {
      if (manual) {
        state.followingLatest = true;
        setHasPendingUpdate(false);
        showToast("Already up to date");
      }
      return;
    }

    if (Array.isArray(payload.history)) {
      state.history = payload.history;
      renderHistoryList();
    }

    const incoming = payload.active;
    const sameContent = isSameDiagramContent(state.active, incoming);

    if (manual) {
      state.followingLatest = true;
      setHasPendingUpdate(false);
      if (incoming && (!sameContent || state.isDirty)) {
        const idChanged = incoming.id !== state.active?.id;
        applyPayload(payload, idChanged || !state.userTransformed);
        showToast(incoming.isWelcome ? "Synced" : `Refreshed: ${incoming.title}`);
      } else {
        showToast("Already up to date");
      }
      return;
    }

    // Background auto-sync: never clobber unsaved local edits
    if (state.isDirty) {
      if (incoming && !sameContent) {
        setHasPendingUpdate(true);
      }
      return;
    }

    if (!incoming) return;

    if (state.followingLatest) {
      if (!sameContent) {
        const hadActive = Boolean(state.active && !state.active.isWelcome);
        const idChanged = incoming.id !== state.active?.id;
        applyPayload(payload, idChanged || !state.userTransformed);
        setHasPendingUpdate(false);
        if (hadActive && !incoming.isWelcome) {
          showToast(`Updated: ${incoming.title}`, 2000);
        }
      }
    } else {
      // User is inspecting an older diagram from History
      if (incoming.id === state.active?.id && !sameContent) {
        applyPayload(payload, !state.userTransformed);
      }
      if (payload.latestId && payload.latestId !== state.active?.id) {
        setHasPendingUpdate(true);
      }
    }
  } catch (err) {
    if (manual) {
      console.error("[agy-pele] Manual refresh failed:", err);
      showToast("Refresh failed");
    }
  } finally {
    state.syncInFlight = false;
    if (manual) {
      btnRefresh.disabled = false;
      btnRefresh.classList.remove("spinning");
    }
  }
}

function startLiveSync(): void {
  if (liveSyncTimer !== null) window.clearInterval(liveSyncTimer);
  liveSyncTimer = window.setInterval(() => {
    void syncWithServer({ manual: false });
  }, LIVE_SYNC_INTERVAL_MS);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      void syncWithServer({ manual: false });
    }
  });
  window.addEventListener("focus", () => {
    void syncWithServer({ manual: false });
  });

  // Fallback initial sync if host opened the pane without pushing ontoolresult
  window.setTimeout(() => {
    if (!state.active && !state.toolInputPending) {
      void syncWithServer({ manual: false });
    }
  }, 450);
}

// Register MCP App handlers BEFORE app.connect()
app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

app.ontoolinput = (params) => {
  state.toolInputPending = true;
  state.followingLatest = true;
  setHasPendingUpdate(false);
  const args = params.arguments as { mermaid?: string; title?: string; preset?: Preset } | undefined;
  if (args?.title) {
    titleEl.textContent = args.title;
  }
  if (args?.preset) {
    applyPreset(args.preset);
  }
  if (typeof args?.mermaid === "string" && args.mermaid.trim()) {
    showBanner("Rendering diagram…");
    sourceTextarea.value = args.mermaid;
    renderSource(args.mermaid, true);
  }
};

app.ontoolresult = (result) => {
  state.toolInputPending = false;
  if (result.isError) {
    const text = result.content?.find((c) => c.type === "text")?.text || "Render error";
    showBanner(text, true);
    return;
  }
  state.followingLatest = true;
  applyPayload(result.structuredContent as ToolPayload | undefined, true);
};

app.ontoolcancelled = () => {
  state.toolInputPending = false;
  showBanner(null);
};

// --- Interactive Flowchart Node Popover & Undo ---
const MAX_UNDO_STEPS = 30;

function getCurrentSource(): string {
  return sourceTextarea.value || state.active?.mermaid || "";
}

function extractNodeId(el: Element): string | null {
  const dataId = el.getAttribute("data-id");
  if (dataId && dataId.trim()) return dataId.trim();
  const rawId = el.getAttribute("id") || "";
  const m = rawId.match(/^flowchart-(.+)-\d+$/);
  return m?.[1] || null;
}

function findNodeSvgElement(nodeId: string): SVGGElement | null {
  const nodes = canvasStage.querySelectorAll<SVGGElement>(".pele-node");
  for (const el of nodes) {
    if (extractNodeId(el) === nodeId) {
      return el;
    }
  }
  return null;
}

function findClickedFlowchartNode(target: EventTarget | null): { el: Element; nodeId: string } | null {
  if (!state.isFlowchartInteractive || !(target instanceof Element)) return null;
  const nodeEl = target.closest(".pele-node");
  if (!nodeEl || !canvasStage.contains(nodeEl)) return null;
  const nodeId = extractNodeId(nodeEl);
  if (!nodeId) return null;
  return { el: nodeEl, nodeId };
}

function updateUndoButton(): void {
  const count = state.undoStack.length;
  btnUndo.classList.toggle("hidden", count === 0);
  btnUndo.disabled = count === 0;
  btnUndo.title =
    count > 0
      ? `Undo last flowchart edit (${count} step${count === 1 ? "" : "s"}, Ctrl/Cmd+Z)`
      : "Undo last flowchart edit";
}

function applyFlowchartDecorations(source: string): void {
  const renderedIsFlowchart =
    state.lastRendered?.type === "flowchart" ||
    Boolean(canvasStage.querySelector("svg.pele-flowchart"));
  const interactive = isFlowchart(source) && renderedIsFlowchart;
  state.isFlowchartInteractive = interactive;
  canvasShell.classList.toggle("flowchart-interactive", interactive);

  if (!interactive) {
    pivotChip.classList.add("hidden");
    closeNodePopover();
    return;
  }

  const pivotId = getPivotNode(source);
  let selectedStillExists = false;
  const nodes = canvasStage.querySelectorAll(".pele-node");
  for (const el of nodes) {
    const id = extractNodeId(el);
    el.classList.toggle("is-pivot", Boolean(pivotId && id === pivotId));
    const isSel = Boolean(state.selectedNodeId && id === state.selectedNodeId);
    el.classList.toggle("is-selected", isSel);
    if (isSel) selectedStillExists = true;
  }

  if (pivotId) {
    const info = getNodeInfo(source, pivotId);
    const shortLabel = info && info.label !== pivotId ? info.label.replace(/<br\s*\/?>/gi, " ") : "";
    pivotChipText.textContent = shortLabel ? `Pivot: ${pivotId} · ${shortLabel}` : `Pivot: ${pivotId}`;
    pivotChip.title = `Active Pivot center: ${pivotId}`;
    pivotChip.classList.remove("hidden");
  } else {
    pivotChip.classList.add("hidden");
  }

  if (state.selectedNodeId && !selectedStillExists) {
    closeNodePopover();
  }
}

function positionNodePopover(anchorEl: Element): void {
  nodePopover.classList.remove("hidden");
  const shellRect = canvasShell.getBoundingClientRect();
  const nodeRect = anchorEl.getBoundingClientRect();
  const popRect = nodePopover.getBoundingClientRect();
  const margin = 10;

  let left = nodeRect.left - shellRect.left + nodeRect.width / 2 - popRect.width / 2;
  left = Math.max(margin, Math.min(shellRect.width - popRect.width - margin, left));

  const topBelow = nodeRect.bottom - shellRect.top + 10;
  const topAbove = nodeRect.top - shellRect.top - popRect.height - 10;
  let top = topBelow;
  if (topBelow + popRect.height > shellRect.height - margin && topAbove >= margin) {
    top = topAbove;
  } else {
    top = Math.max(margin, Math.min(shellRect.height - popRect.height - margin, topBelow));
  }

  nodePopover.style.left = `${Math.round(left)}px`;
  nodePopover.style.top = `${Math.round(top)}px`;
}

function syncPopoverContent(nodeId: string): void {
  const source = getCurrentSource();
  const info = getNodeInfo(source, nodeId);
  const isPivot = getPivotNode(source) === nodeId;

  popoverNodeIdEl.textContent = nodeId;
  popoverPivotTag.classList.toggle("hidden", !isPivot);
  popoverLabelInput.value = info?.label ?? nodeId;
  popoverBtnPivot.textContent = isPivot ? "★ 取消 Pivot" : "★ 设为 Pivot 中心";
  popoverBtnPivot.classList.toggle("is-active-pivot", isPivot);
}

function setPopoverLinkMode(mode: "upstream" | "downstream" | null): void {
  state.popoverLinkMode = mode;
  popoverBtnUpstream.classList.toggle("active", mode === "upstream");
  popoverBtnDownstream.classList.toggle("active", mode === "downstream");

  if (!mode || !state.selectedNodeId) {
    popoverLinkForm.classList.add("hidden");
    return;
  }

  popoverLinkHeading.textContent =
    mode === "upstream"
      ? `前置问题 → ${state.selectedNodeId}`
      : `${state.selectedNodeId} → 衍生问题`;
  popoverLinkLabel.value = "";
  popoverLinkEdge.value = "";
  popoverLinkDashed.checked = false;
  popoverLinkForm.classList.remove("hidden");

  const anchor = findNodeSvgElement(state.selectedNodeId);
  if (anchor) {
    positionNodePopover(anchor);
  }
  popoverLinkLabel.focus();
}

function openNodePopover(nodeId: string, anchorEl: Element): void {
  if (!state.isFlowchartInteractive) return;
  state.selectedNodeId = nodeId;
  setPopoverLinkMode(null);
  syncPopoverContent(nodeId);
  for (const el of canvasStage.querySelectorAll(".pele-node")) {
    el.classList.toggle("is-selected", extractNodeId(el) === nodeId);
  }
  positionNodePopover(anchorEl);
  popoverLabelInput.focus();
  popoverLabelInput.select();
}

function closeNodePopover(): void {
  if (state.selectedNodeId === null && nodePopover.classList.contains("hidden")) return;
  state.selectedNodeId = null;
  state.popoverLinkMode = null;
  nodePopover.classList.add("hidden");
  popoverLinkForm.classList.add("hidden");
  popoverBtnUpstream.classList.remove("active");
  popoverBtnDownstream.classList.remove("active");
  for (const el of canvasStage.querySelectorAll(".pele-node.is-selected")) {
    el.classList.remove("is-selected");
  }
}

function commitFlowchartMutation(
  nextSource: string,
  toastMessage: string,
  options: { pushUndo?: boolean; keepPopoverForNode?: string | null } = {},
): boolean {
  const prevSource = getCurrentSource();
  if (nextSource === prevSource) return false;

  const pushUndo = options.pushUndo !== false;
  if (pushUndo) {
    state.undoStack.push(prevSource);
    if (state.undoStack.length > MAX_UNDO_STEPS) {
      state.undoStack.shift();
    }
  }

  if (renderDebounce !== null) {
    window.clearTimeout(renderDebounce);
    renderDebounce = null;
  }
  if (saveDebounce !== null) {
    window.clearTimeout(saveDebounce);
    saveDebounce = null;
  }

  sourceTextarea.value = nextSource;
  state.isDirty = true;
  const ok = renderSource(nextSource, false);
  if (!ok) {
    if (pushUndo) state.undoStack.pop();
    sourceTextarea.value = prevSource;
    renderSource(prevSource, false);
    updateUndoButton();
    showToast("编辑导致语法异常，已自动回滚", 2600);
    return false;
  }

  if (!state.connected && state.active) {
    state.active = {
      ...state.active,
      mermaid: nextSource,
      pivot: getPivotNode(nextSource),
    };
  }

  updateUndoButton();
  if (options.keepPopoverForNode) {
    const updatedEl = findNodeSvgElement(options.keepPopoverForNode);
    if (updatedEl) {
      syncPopoverContent(options.keepPopoverForNode);
      positionNodePopover(updatedEl);
    } else {
      closeNodePopover();
    }
  } else {
    closeNodePopover();
  }

  void persistActive(true);
  showToast(toastMessage);
  return true;
}

function undoLastFlowchartEdit(): void {
  const prev = state.undoStack.pop();
  if (prev === undefined) return;
  updateUndoButton();
  commitFlowchartMutation(prev, "已撤销上一步编辑", { pushUndo: false });
}

// --- UI Events ---
presetSelect.addEventListener("change", () => {
  const next = presetSelect.value as Preset;
  applyPreset(next);
  if (state.active) {
    state.active.preset = next;
    if (!state.active.isWelcome) {
      void persistActive(true);
    }
  }
});

btnRefresh.addEventListener("click", () => void syncWithServer({ manual: true }));
btnUndo.addEventListener("click", () => undoLastFlowchartEdit());
btnEditor.addEventListener("click", () => setEditorOpen(!state.editorOpen));
btnCloseEditor.addEventListener("click", () => setEditorOpen(false));
btnHistory.addEventListener("click", () => {
  const nextOpen = !state.historyOpen;
  setHistoryOpen(nextOpen);
  if (nextOpen) {
    void syncWithServer({ manual: false });
  }
});
btnCloseHistory.addEventListener("click", () => setHistoryOpen(false));
btnCopy.addEventListener("click", () => void copyMermaid());
btnSvg.addEventListener("click", () => void exportSvg());
btnPng.addEventListener("click", () => void exportPng());
btnSave.addEventListener("click", () => void persistActive(false));
titleEl.addEventListener("click", () => {
  setEditorOpen(true);
  titleInput.focus();
  titleInput.select();
});

btnClearPivot.addEventListener("click", () => {
  const source = getCurrentSource();
  if (!getPivotNode(source)) return;
  const next = setPivotNode(source, null);
  commitFlowchartMutation(next, "已取消 Pivot 中心", {
    keepPopoverForNode: state.selectedNodeId,
  });
});

popoverCloseBtn.addEventListener("click", () => closeNodePopover());

popoverLabelForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const nodeId = state.selectedNodeId;
  if (!nodeId) return;
  const nextLabel = popoverLabelInput.value.trim();
  if (!nextLabel) {
    showToast("节点标签不能为空");
    popoverLabelInput.focus();
    return;
  }
  const source = getCurrentSource();
  const next = updateNodeLabel(source, nodeId, nextLabel);
  if (next === source) {
    closeNodePopover();
    return;
  }
  commitFlowchartMutation(next, `已更新节点 ${nodeId}`);
});

popoverBtnUpstream.addEventListener("click", () => {
  setPopoverLinkMode(state.popoverLinkMode === "upstream" ? null : "upstream");
});

popoverBtnDownstream.addEventListener("click", () => {
  setPopoverLinkMode(state.popoverLinkMode === "downstream" ? null : "downstream");
});

popoverBtnPivot.addEventListener("click", () => {
  const nodeId = state.selectedNodeId;
  if (!nodeId) return;
  const source = getCurrentSource();
  const currentPivot = getPivotNode(source);
  const nextPivot = currentPivot === nodeId ? null : nodeId;
  const next = setPivotNode(source, nextPivot);
  commitFlowchartMutation(
    next,
    nextPivot ? `已设为 Pivot 中心：${nextPivot}` : "已取消 Pivot 中心",
    { keepPopoverForNode: nodeId },
  );
});

popoverBtnDelete.addEventListener("click", () => {
  const nodeId = state.selectedNodeId;
  if (!nodeId) return;
  const source = getCurrentSource();
  const next = deleteNode(source, nodeId);
  commitFlowchartMutation(next, `已删除节点 ${nodeId}（可撤销）`);
});

popoverLinkCancel.addEventListener("click", () => {
  setPopoverLinkMode(null);
  if (state.selectedNodeId) {
    const anchor = findNodeSvgElement(state.selectedNodeId);
    if (anchor) positionNodePopover(anchor);
  }
});

popoverLinkForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const nodeId = state.selectedNodeId;
  const mode = state.popoverLinkMode;
  if (!nodeId || !mode) return;
  const label = popoverLinkLabel.value.trim();
  if (!label) {
    showToast("请输入新节点内容");
    popoverLinkLabel.focus();
    return;
  }
  const edgeLabel = popoverLinkEdge.value.trim();
  const dashed = popoverLinkDashed.checked;
  const source = getCurrentSource();
  const newNodeId = generateNextNodeId(source);
  const next =
    mode === "upstream"
      ? addUpstreamNode(source, nodeId, label, edgeLabel, dashed)
      : addDownstreamNode(source, nodeId, label, edgeLabel, dashed);
  commitFlowchartMutation(
    next,
    mode === "upstream" ? `已添加前置节点 ${newNodeId}` : `已添加衍生节点 ${newNodeId}`,
  );
});

document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && state.selectedNodeId !== null) {
    ev.preventDefault();
    closeNodePopover();
    return;
  }
  if ((ev.metaKey || ev.ctrlKey) && !ev.shiftKey && ev.key.toLowerCase() === "z") {
    const activeEl = document.activeElement;
    const isTextInput =
      activeEl instanceof HTMLInputElement ||
      activeEl instanceof HTMLTextAreaElement ||
      (activeEl instanceof HTMLElement && activeEl.isContentEditable);
    if (!isTextInput && state.undoStack.length > 0) {
      ev.preventDefault();
      undoLastFlowchartEdit();
    }
  }
});

document.addEventListener("pointerdown", (ev) => {
  if (state.selectedNodeId === null) return;
  const target = ev.target;
  if (target instanceof Element && target.closest("#node-popover, .pele-node")) {
    return;
  }
  closeNodePopover();
});

historySearch.addEventListener("input", () => {
  state.searchQuery = historySearch.value;
  renderHistoryList();
});

function scheduleEditUpdate(): void {
  state.isDirty = true;
  titleEl.textContent = titleInput.value.trim() || "Untitled diagram";
  if (renderDebounce !== null) window.clearTimeout(renderDebounce);
  renderDebounce = window.setTimeout(() => {
    const ok = renderSource(sourceTextarea.value, false);
    if (ok) {
      if (saveDebounce !== null) window.clearTimeout(saveDebounce);
      saveDebounce = window.setTimeout(() => {
        void persistActive(true);
      }, 900);
    }
  }, 120);
}

sourceTextarea.addEventListener("input", scheduleEditUpdate);
titleInput.addEventListener("input", scheduleEditUpdate);
sourceTextarea.addEventListener("keydown", (ev) => {
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "s") {
    ev.preventDefault();
    void persistActive(false);
    return;
  }
  if (ev.key === "Tab") {
    ev.preventDefault();
    const start = sourceTextarea.selectionStart;
    const end = sourceTextarea.selectionEnd;
    sourceTextarea.value = `${sourceTextarea.value.slice(0, start)}  ${sourceTextarea.value.slice(end)}`;
    sourceTextarea.selectionStart = sourceTextarea.selectionEnd = start + 2;
    scheduleEditUpdate();
  }
});

// Canvas pan & zoom (with click vs drag disambiguation for flowchart nodes)
const DRAG_THRESHOLD_PX = 5;
let pointerActive = false;
let didDrag = false;
let dragStartX = 0;
let dragStartY = 0;
let startTx = 0;
let startTy = 0;
let pointerDownNode: { el: Element; nodeId: string } | null = null;

canvasShell.addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0) return;
  if (ev.target instanceof Element && ev.target.closest(".zoom-bar, .canvas-banner, .node-popover, .pivot-chip")) {
    return;
  }
  pointerActive = true;
  didDrag = false;
  dragStartX = ev.clientX;
  dragStartY = ev.clientY;
  startTx = state.tx;
  startTy = state.ty;
  pointerDownNode = findClickedFlowchartNode(ev.target);
  try {
    canvasShell.setPointerCapture(ev.pointerId);
  } catch {
    // ignore synthetic/untracked pointerId
  }
});

canvasShell.addEventListener("pointermove", (ev) => {
  if (!pointerActive) return;
  const dx = ev.clientX - dragStartX;
  const dy = ev.clientY - dragStartY;
  if (!didDrag) {
    if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
    didDrag = true;
    canvasShell.classList.add("dragging");
    closeNodePopover();
  }
  state.userTransformed = true;
  setTransform(state.scale, startTx + dx, startTy + dy);
});

function endPointer(ev: PointerEvent, cancelled: boolean): void {
  if (!pointerActive) return;
  const clickedNode = !cancelled && !didDrag ? pointerDownNode : null;
  pointerActive = false;
  didDrag = false;
  pointerDownNode = null;
  canvasShell.classList.remove("dragging");
  try {
    canvasShell.releasePointerCapture(ev.pointerId);
  } catch {
    // ignore if already released
  }
  if (clickedNode) {
    openNodePopover(clickedNode.nodeId, clickedNode.el);
  }
}

canvasShell.addEventListener("pointerup", (ev) => endPointer(ev, false));
canvasShell.addEventListener("pointercancel", (ev) => endPointer(ev, true));
canvasShell.addEventListener("dblclick", (ev) => {
  if (ev.target instanceof Element && ev.target.closest(".zoom-bar, .node-popover, .pivot-chip")) return;
  if (state.isFlowchartInteractive && ev.target instanceof Element && ev.target.closest(".pele-node")) return;
  fitToView();
});

canvasShell.addEventListener(
  "wheel",
  (ev) => {
    if (ev.target instanceof Element && ev.target.closest(".node-popover")) return;
    ev.preventDefault();
    closeNodePopover();
    const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
    zoomAt(factor, ev.clientX, ev.clientY);
  },
  { passive: false },
);

btnZoomIn.addEventListener("click", () => {
  const rect = canvasShell.getBoundingClientRect();
  zoomAt(1.2, rect.left + rect.width / 2, rect.top + rect.height / 2);
});
btnZoomOut.addEventListener("click", () => {
  const rect = canvasShell.getBoundingClientRect();
  zoomAt(1 / 1.2, rect.left + rect.width / 2, rect.top + rect.height / 2);
});
btnZoomFit.addEventListener("click", () => fitToView());

const resizeObserver = new ResizeObserver(() => {
  if (!state.userTransformed && state.lastRendered) {
    fitToView();
  }
});
resizeObserver.observe(canvasShell);

// Connect to Antigravity MCP App host (with graceful standalone preview fallback)
async function boot(): Promise<void> {
  // Detect OS dark mode as initial fallback until hostContext arrives
  if (window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    document.documentElement.dataset.hostTheme = "dark";
  }

  try {
    await app.connect();
    state.connected = true;
    applyHostContext(app.getHostContext());
    startLiveSync();
  } catch {
    // Standalone browser preview fallback (no MCP host iframe)
    state.connected = false;
    applyPayload(
      {
        active: {
          id: "standalone",
          title: "Pele Diagrams (Standalone Preview)",
          mermaid: FALLBACK_MERMAID,
          preset: "auto",
          diagramType: "flowchart",
          width: 360,
          height: 240,
          isWelcome: true,
        },
        history: [],
      },
      true,
    );
  }
}

void boot();
