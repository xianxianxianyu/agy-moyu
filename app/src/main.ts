import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import { PeleError, forgetTextWidths, render as peleRender, type RenderResult } from "pele";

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
};

// DOM elements
const titleEl = document.getElementById("diagram-title") as HTMLElement;
const typeBadgeEl = document.getElementById("diagram-type") as HTMLElement;
const presetSelect = document.getElementById("preset-select") as HTMLSelectElement;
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

function showToast(msg: string): void {
  toastEl.textContent = msg;
  toastEl.classList.add("visible");
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.classList.remove("visible");
  }, 1800);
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

function applyPayload(payload: ToolPayload | undefined, shouldFit = true): void {
  if (!payload) return;
  if (Array.isArray(payload.history)) {
    state.history = payload.history;
  }
  if (payload.active) {
    state.active = payload.active;
    state.isDirty = false;
    titleEl.textContent = payload.active.title;
    titleInput.value = payload.active.title;
    sourceTextarea.value = payload.active.mermaid;
    applyPreset(payload.active.preset || "auto");
    renderSource(payload.active.mermaid, shouldFit);
  }
  renderHistoryList();
}

function buildStandaloneSvg(): { svgText: string; width: number; height: number } | null {
  const rendered = state.lastRendered;
  const liveSvg = canvasStage.querySelector("svg");
  if (!rendered || !liveSvg) return null;

  const clone = liveSvg.cloneNode(true) as SVGSVGElement;
  const cs = getComputedStyle(canvasShell);
  const bg = cs.getPropertyValue("--pele-bg").trim() || cs.getPropertyValue("--canvas-bg").trim() || "#ffffff";

  // Bake all resolved --pele-* variables onto the root SVG so standalone exports match the active theme
  const bakedVars: string[] = [];
  for (const name of PELE_VARS) {
    const val = cs.getPropertyValue(name).trim();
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

function exportSvg(): void {
  const built = buildStandaloneSvg();
  if (!built) {
    showToast("Nothing to export");
    return;
  }
  const blob = new Blob([built.svgText], { type: "image/svg+xml;charset=utf-8" });
  downloadBlob(blob, slugFilename(state.active?.title || "diagram", "svg"));
  showToast("Exported SVG");
}

function exportPng(): void {
  const built = buildStandaloneSvg();
  if (!built) {
    showToast("Nothing to export");
    return;
  }
  const scale = 2;
  const svgBlob = new Blob([built.svgText], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(svgBlob);
  const img = new Image();
  img.onload = () => {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(built.width * scale));
    canvas.height = Math.max(1, Math.round(built.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      URL.revokeObjectURL(url);
      showToast("Canvas export unavailable");
      return;
    }
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0, built.width, built.height);
    URL.revokeObjectURL(url);
    canvas.toBlob(
      (pngBlob) => {
        if (!pngBlob) {
          showToast("PNG export failed");
          return;
        }
        downloadBlob(pngBlob, slugFilename(state.active?.title || "diagram", "png"));
        showToast("Exported 2× PNG");
      },
      "image/png",
    );
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    showToast("PNG render failed");
  };
  img.src = url;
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
    if (res.isError) {
      if (!silent) showToast("Fix syntax before saving");
      return;
    }
    const payload = res.structuredContent as ToolPayload | undefined;
    if (payload?.active) {
      state.active = payload.active;
      state.isDirty = false;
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
      applyPayload(res.structuredContent as ToolPayload | undefined, true);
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
      applyPayload(res.structuredContent as ToolPayload | undefined, state.active?.id === id);
      showToast("Deleted");
    }
  } catch (err) {
    console.error("[agy-pele] Delete failed:", err);
  }
}

// Register MCP App handlers BEFORE app.connect()
app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

app.ontoolinput = (params) => {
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
  if (result.isError) {
    const text = result.content?.find((c) => c.type === "text")?.text || "Render error";
    showBanner(text, true);
    return;
  }
  applyPayload(result.structuredContent as ToolPayload | undefined, true);
};

app.ontoolcancelled = () => {
  showBanner(null);
};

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

btnEditor.addEventListener("click", () => setEditorOpen(!state.editorOpen));
btnCloseEditor.addEventListener("click", () => setEditorOpen(false));
btnHistory.addEventListener("click", () => setHistoryOpen(!state.historyOpen));
btnCloseHistory.addEventListener("click", () => setHistoryOpen(false));
btnCopy.addEventListener("click", () => void copyMermaid());
btnSvg.addEventListener("click", () => exportSvg());
btnPng.addEventListener("click", () => exportPng());
btnSave.addEventListener("click", () => void persistActive(false));
titleEl.addEventListener("click", () => {
  setEditorOpen(true);
  titleInput.focus();
  titleInput.select();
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

// Canvas pan & zoom
let dragging = false;
let dragStartX = 0;
let dragStartY = 0;
let startTx = 0;
let startTy = 0;

canvasShell.addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0) return;
  if ((ev.target as HTMLElement).closest(".zoom-bar, .canvas-banner")) return;
  dragging = true;
  dragStartX = ev.clientX;
  dragStartY = ev.clientY;
  startTx = state.tx;
  startTy = state.ty;
  canvasShell.classList.add("dragging");
  canvasShell.setPointerCapture(ev.pointerId);
});

canvasShell.addEventListener("pointermove", (ev) => {
  if (!dragging) return;
  state.userTransformed = true;
  setTransform(state.scale, startTx + (ev.clientX - dragStartX), startTy + (ev.clientY - dragStartY));
});

function endDrag(ev: PointerEvent): void {
  if (!dragging) return;
  dragging = false;
  canvasShell.classList.remove("dragging");
  try {
    canvasShell.releasePointerCapture(ev.pointerId);
  } catch {
    // ignore if already released
  }
}

canvasShell.addEventListener("pointerup", endDrag);
canvasShell.addEventListener("pointercancel", endDrag);
canvasShell.addEventListener("dblclick", (ev) => {
  if ((ev.target as HTMLElement).closest(".zoom-bar")) return;
  fitToView();
});

canvasShell.addEventListener(
  "wheel",
  (ev) => {
    ev.preventDefault();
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
