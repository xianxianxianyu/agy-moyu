import { escapeHtml, renderEvidenceMarkdown, renderInlineMarkdown, renderMarkdown } from "./markdown.js";

const DEFAULT_NEW_MERMAID = `flowchart TD
  Q0(("核心研究问题：待定义"))
  Q1["前置约束与边界条件"] -->|"制约"| Q0
  Q0 -->|"推导"| Q2["主流方案与关键权衡"]
  Q0 -.->|"待探索"| Q3["潜在演进方向"]`;

const STATUS_LABELS = {
  verified: "已核实",
  draft: "待检索",
  contested: "有争议",
  gap: "信息缺口",
};

const SOURCE_DISPLAY = {
  arxiv: "arXiv",
  github: "GitHub",
  exa: "Exa",
  hn: "HN",
  parallel: "Parallel",
  web: "Web",
  pubmed: "PubMed",
  biorxiv: "bioRxiv",
  openalex: "OpenAlex",
};

const PROVIDER_SOURCE_LABELS = {
  env: "环境变量",
  "keys.env": "keys.env",
  "gh-cli": "gh CLI",
  none: "未配置",
};

const ICON_SUN = `<svg viewBox="0 0 18 18" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="9" cy="9" r="3.2"/><path d="M9 2v1.6M9 14.4V16M2 9h1.6M14.4 9H16M4.05 4.05l1.13 1.13M12.82 12.82l1.13 1.13M13.95 4.05l-1.13 1.13M5.18 12.82l-1.13 1.13"/></svg>`;
const ICON_MOON = `<svg viewBox="0 0 18 18" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 11.2A5.8 5.8 0 0 1 6.8 3.5a6.2 6.2 0 1 0 7.7 7.7Z"/></svg>`;
const ICON_COPY_MMD = `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.25" y="5.25" width="8.5" height="8.5" rx="1.6"/><path d="M10.75 5.25V3.6a1.35 1.35 0 0 0-1.35-1.35H3.6A1.35 1.35 0 0 0 2.25 3.6v5.8a1.35 1.35 0 0 0 1.35 1.35h1.65"/></svg>`;
const ICON_CHECK_MMD = `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg>`;

function formatSourceLabel(raw) {
  const key = String(raw || "").trim().toLowerCase();
  return SOURCE_DISPLAY[key] || String(raw || "").trim();
}

const UI_PREFS_STORAGE_KEY = "moyu.ui.preferences";
const UI_PREFS_CHANNEL_NAME = "moyu-ui-prefs";
const DEFAULT_UI_PREFS = { fontSize: 14, flowchartView: "readable", quickStage2Size: null };

function normalizeUiPrefsLocal(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const sizeNum = Number(src.fontSize);
  const fontSize = Number.isFinite(sizeNum) ? Math.max(12, Math.min(22, Math.round(sizeNum))) : 14;
  const flowchartView = src.flowchartView === "fit" ? "fit" : "readable";
  const sz = src.quickStage2Size;
  const quickStage2Size =
    sz && typeof sz === "object" && Number.isFinite(Number(sz.width)) && Number.isFinite(Number(sz.height))
      ? {
          width: Math.max(680, Math.min(1440, Math.round(Number(sz.width)))),
          height: Math.max(440, Math.min(960, Math.round(Number(sz.height)))),
        }
      : null;
  return { fontSize, flowchartView, quickStage2Size };
}

function loadLocalUiPrefs() {
  try {
    const raw = localStorage.getItem(UI_PREFS_STORAGE_KEY);
    if (raw) {
      return normalizeUiPrefsLocal(JSON.parse(raw));
    }
  } catch {
    // ignore storage failures
  }
  return { ...DEFAULT_UI_PREFS };
}

const uiPrefsChannel =
  typeof BroadcastChannel === "function" ? new BroadcastChannel(UI_PREFS_CHANNEL_NAME) : null;

const state = {
  route: { view: "vaults", slug: null, kind: "playbook", itemName: null, diagramId: null },
  theme: localStorage.getItem("moyu.theme") === "dark" ? "dark" : "paper",
  uiPrefs: loadLocalUiPrefs(),
  uiPrefsBusy: false,
  desktopDisplay: null,
  desktopDisplayBusy: false,

  // Vaults
  vaults: [],
  vaultFilter: "",
  activeSlug: null,
  activeVault: null,
  activeVaultTheme: null,
  selectedNodeId: null,
  focusNodeId: null,
  focusDepth: 0,
  inspectorTab: "report",
  showAllEvidence: false,
  downstreamExpanded: false,
  activeViewName: null,
  pivotSeed: null,
  popoverLinkMode: null,
  hydratingNodeId: null,

  // System / Settings / Providers
  systemInfo: null,
  providers: [],
  activeProviderId: null,
  updaterStatus: null,
  updaterBusy: false,
  ballStatus: null,
  ballBusy: false,
  ballInstallHintVisible: false,

  // Plugin explorer cache & state
  pstackCatalog: null,
  pstackStudioLoaded: false,
  pstackStudioPendingNav: null,

  peleCatalog: null,
  peleActiveDiagramId: null,
  peleActiveDiagram: null,
  peleActiveDiagramTheme: null,
  peleDiagramScale: 1,
  peleShowMermaid: false,

  // Canvas pan & zoom transform
  scale: 1,
  tx: 24,
  ty: 68,
  userTransformed: false,

  // ⌘K Palette
  paletteOpen: false,
  paletteResults: [],
  paletteIndex: 0,
};

// Lazy-loading in-memory caches & AbortControllers
const reportCache = new Map();
const viewCache = new Map();
const evidenceCache = new Map();
let vaultLoadController = null;
let reportLoadController = null;
let viewLoadController = null;
const evidenceLoadControllers = new Map();

function abortVaultLazyRequests() {
  if (reportLoadController) {
    reportLoadController.abort();
    reportLoadController = null;
  }
  if (viewLoadController) {
    viewLoadController.abort();
    viewLoadController = null;
  }
  for (const ctrl of evidenceLoadControllers.values()) {
    ctrl.abort();
  }
  evidenceLoadControllers.clear();
}

function invalidateVaultLazyCaches(slug = null) {
  if (!slug) {
    reportCache.clear();
    viewCache.clear();
    evidenceCache.clear();
    return;
  }
  reportCache.delete(slug);
  const prefix = `${slug}:`;
  for (const key of viewCache.keys()) {
    if (key.startsWith(prefix)) viewCache.delete(key);
  }
  for (const key of evidenceCache.keys()) {
    if (key.startsWith(prefix)) evidenceCache.delete(key);
  }
}

// DOM references
const el = {
  root: document.documentElement,
  btnBrandHome: document.getElementById("btn-brand-home"),
  btnOpenSearch: document.getElementById("btn-open-search"),
  navTabVaults: document.getElementById("nav-tab-vaults"),
  navTabPstack: document.getElementById("nav-tab-pstack"),
  navTabPele: document.getElementById("nav-tab-pele"),
  btnNewVault: document.getElementById("btn-new-vault"),
  btnEmptyNew: document.getElementById("btn-empty-new"),
  btnOpenSettings: document.getElementById("btn-open-settings"),
  btnTheme: document.getElementById("btn-theme"),
  themeIcon: document.getElementById("theme-icon"),
  themeLabel: document.getElementById("theme-label"),
  ssePill: document.getElementById("sse-pill"),

  // Views
  viewVaults: document.getElementById("view-vaults"),
  viewPstack: document.getElementById("view-pstack"),
  viewPele: document.getElementById("view-pele"),
  viewSettings: document.getElementById("view-settings"),

  // Settings elements
  settingsProviderGrid: document.getElementById("settings-provider-grid"),
  settingsUiCard: document.getElementById("settings-ui-card"),
  tailnetAuthHint: document.getElementById("tailnet-auth-hint"),
  settingsSetupCard: document.getElementById("settings-setup-card"),
  settingsUpdaterCard: document.getElementById("settings-updater-card"),
  settingsBallCard: document.getElementById("settings-ball-card"),

  // Vault workbench elements
  leftRail: document.getElementById("left-rail"),
  vaultFilter: document.getElementById("vault-filter"),
  vaultList: document.getElementById("vault-list"),
  canvasPane: document.getElementById("canvas-pane"),
  canvasViewport: document.getElementById("canvas-viewport"),
  canvasTransform: document.getElementById("canvas-transform"),
  canvasStage: document.getElementById("canvas-stage"),
  canvasEmpty: document.getElementById("canvas-empty"),
  btnZoomOut: document.getElementById("btn-zoom-out"),
  btnZoomIn: document.getElementById("btn-zoom-in"),
  btnZoomFit: document.getElementById("btn-zoom-fit"),
  btnCopyMmd: document.getElementById("btn-copy-mmd"),
  undoDivider: document.getElementById("undo-divider"),
  btnUndo: document.getElementById("btn-undo"),
  focusExitPill: document.getElementById("focus-exit-pill"),
  pivotBanner: document.getElementById("pivot-banner"),
  pivotBannerText: document.getElementById("pivot-banner-text"),

  nodePopover: document.getElementById("node-popover"),
  popNodeTitle: document.getElementById("pop-node-title"),
  popClose: document.getElementById("pop-close"),
  popEditForm: document.getElementById("pop-edit-form"),
  popLabelInput: document.getElementById("pop-label-input"),
  popBtnUp: document.getElementById("pop-btn-up"),
  popBtnDown: document.getElementById("pop-btn-down"),
  popBtnPivot: document.getElementById("pop-btn-pivot"),
  popBtnHydrate: document.getElementById("pop-btn-hydrate"),
  popBtnFocus1: document.getElementById("pop-btn-focus1"),
  popBtnDelete: document.getElementById("pop-btn-delete"),
  popLinkForm: document.getElementById("pop-link-form"),
  popLinkHeading: document.getElementById("pop-link-heading"),
  popLinkLabel: document.getElementById("pop-link-label"),
  popLinkEdge: document.getElementById("pop-link-edge"),
  popLinkDashed: document.getElementById("pop-link-dashed"),
  popLinkCancel: document.getElementById("pop-link-cancel"),

  rightResizer: document.getElementById("right-resizer"),
  rightInspector: document.getElementById("right-inspector"),
  inspTabs: document.querySelectorAll(".insp-tab"),
  panelReport: document.getElementById("panel-report"),
  panelEvidence: document.getElementById("panel-evidence"),
  panelPivots: document.getElementById("panel-pivots"),
  reportMarkdown: document.getElementById("report-markdown"),
  nodeInspectorCard: document.getElementById("node-inspector-card"),
  evidenceSectionTitle: document.getElementById("evidence-section-title"),
  btnToggleAllEvidence: document.getElementById("btn-toggle-all-evidence"),
  evidenceList: document.getElementById("evidence-list"),
  pivotSeedBox: document.getElementById("pivot-seed-box"),
  pivotViewsBar: document.getElementById("pivot-views-bar"),
  pivotViewMarkdown: document.getElementById("pivot-view-markdown"),

  // Plugin explorer elements
  pluginPstackPane: document.getElementById("plugin-pstack-pane"),
  pstackStudioFrame: document.getElementById("pstack-studio-frame"),

  pluginPelePane: document.getElementById("plugin-pele-pane"),
  peleStoreHint: document.getElementById("pele-store-hint"),
  peleDiagramList: document.getElementById("pele-diagram-list"),
  peleDetailStage: document.getElementById("pele-detail-stage"),

  // Provider Config Modal
  providerModal: document.getElementById("provider-modal"),
  providerModalName: document.getElementById("provider-modal-name"),
  providerModalEnv: document.getElementById("provider-modal-env"),
  providerModalHint: document.getElementById("provider-modal-hint"),
  providerModalStatus: document.getElementById("provider-modal-status"),
  providerModalDocs: document.getElementById("provider-modal-docs"),
  providerConfigForm: document.getElementById("provider-config-form"),
  providerKeyInput: document.getElementById("provider-key-input"),
  btnToggleSecret: document.getElementById("btn-toggle-secret"),
  providerFeedback: document.getElementById("provider-feedback"),
  btnCloseProviderModal: document.getElementById("btn-close-provider-modal"),
  btnProviderClear: document.getElementById("btn-provider-clear"),
  btnProviderTest: document.getElementById("btn-provider-test"),
  btnProviderSave: document.getElementById("btn-provider-save"),

  // Search & New Vault Modals + Toast
  searchModal: document.getElementById("search-modal"),
  paletteInput: document.getElementById("palette-input"),
  paletteResults: document.getElementById("palette-results"),
  newVaultModal: document.getElementById("new-vault-modal"),
  newVaultForm: document.getElementById("new-vault-form"),
  newVaultTitle: document.getElementById("new-vault-title"),
  newVaultSlug: document.getElementById("new-vault-slug"),
  newVaultMermaid: document.getElementById("new-vault-mermaid"),
  newVaultError: document.getElementById("new-vault-error"),
  btnCloseNewModal: document.getElementById("btn-close-new-modal"),
  btnCancelNewModal: document.getElementById("btn-cancel-new-modal"),

  toast: document.getElementById("toast"),
  toastMsg: document.getElementById("toast-msg"),
  toastAction: document.getElementById("toast-action"),
};

/* ==========================================================================
   Utilities & API Helpers
   ========================================================================== */

let toastTimer = null;

function showToast(message, options = {}) {
  el.toastMsg.textContent = message;
  if (options.actionLabel && typeof options.onAction === "function") {
    el.toastAction.textContent = options.actionLabel;
    el.toastAction.classList.remove("hidden");
    el.toastAction.onclick = () => {
      hideToast();
      options.onAction();
    };
  } else {
    el.toastAction.classList.add("hidden");
    el.toastAction.onclick = null;
  }
  el.toast.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, options.duration || 3200);
}

function hideToast() {
  el.toast.classList.add("hidden");
}

async function copyText(text, successMsg = "已复制到剪贴板") {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    showToast(successMsg);
  }
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

/* ==========================================================================
   Hash Router (#/, #/vault[/<slug>], #/pstack, #/pele, #/settings)
   ========================================================================== */

function parseRouteFromHash(rawHash = window.location.hash) {
  const cleaned = String(rawHash || "")
    .replace(/^#/, "")
    .replace(/^\/+/, "");
  if (!cleaned) {
    return { view: "vaults", slug: null, kind: "playbook", itemName: null, diagramId: null };
  }
  const segs = cleaned.split("/").map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });

  if (segs[0] === "settings") {
    return { view: "settings", slug: null, kind: "playbook", itemName: null, diagramId: null };
  }

  if (segs[0] === "vault" || segs[0] === "vaults") {
    return {
      view: "vaults",
      slug: segs[1] || null,
      kind: "playbook",
      itemName: null,
      diagramId: null,
    };
  }

  if (segs[0] === "pstack") {
    const kind = ["playbook", "skill", "principle"].includes(segs[1]) ? segs[1] : "playbook";
    const itemName = segs[2] || null;
    return { view: "pstack", slug: null, kind, itemName, diagramId: null };
  }

  if (segs[0] === "pele") {
    return { view: "pele", slug: null, kind: "diagram", itemName: null, diagramId: segs[1] || null };
  }

  if (segs[0] === "plugin") {
    if (segs[1] === "pstack") {
      const kind = ["playbook", "skill", "principle"].includes(segs[2]) ? segs[2] : "playbook";
      const itemName = segs[3] || null;
      return { view: "pstack", slug: null, kind, itemName, diagramId: null };
    }
    if (segs[1] === "pele") {
      return { view: "pele", slug: null, kind: "diagram", itemName: null, diagramId: segs[2] || null };
    }
    return { view: "vaults", slug: null, kind: "playbook", itemName: null, diagramId: null, redirectHash: "#/vault" };
  }

  return { view: "vaults", slug: null, kind: "playbook", itemName: null, diagramId: null };
}

function navigate(hashPath, { replace = false } = {}) {
  const target = hashPath.startsWith("#") ? hashPath : `#${hashPath.startsWith("/") ? hashPath : `/${hashPath}`}`;
  if (window.location.hash === target) {
    void applyRoute(parseRouteFromHash(target));
    return;
  }
  if (replace) {
    window.history.replaceState(null, "", target);
    void applyRoute(parseRouteFromHash(target));
  } else {
    window.location.hash = target;
  }
}

function syncSidebarForRoute(route) {
  const view = route.view;
  const tabPairs = [
    [el.navTabVaults, view === "vaults"],
    [el.navTabPstack, view === "pstack"],
    [el.navTabPele, view === "pele"],
    [el.btnOpenSettings, view === "settings"],
  ];

  for (const [btn, isActive] of tabPairs) {
    if (!btn) continue;
    btn.classList.toggle("active", isActive);
    if (isActive) {
      btn.setAttribute("aria-current", "page");
    } else {
      btn.removeAttribute("aria-current");
    }
  }

  el.viewVaults.classList.toggle("active", view === "vaults");
  el.viewPstack.classList.toggle("active", view === "pstack");
  el.viewPele.classList.toggle("active", view === "pele");
  el.viewSettings.classList.toggle("active", view === "settings");
}

async function applyRoute(route) {
  if (route.redirectHash && window.location.hash !== route.redirectHash) {
    window.history.replaceState(null, "", route.redirectHash);
  }
  state.route = route;
  closeNodePopover();
  syncSidebarForRoute(route);

  if (route.view === "settings") {
    if (!state.systemInfo) {
      await loadSystemInfo();
    } else {
      renderSettingsView();
    }
    void loadUiPreferences();
    void loadDesktopDisplay();
    void loadUpdaterStatus();
    void loadBallStatus();
    return;
  }

  if (route.view === "vaults") {
    if (state.vaults.length === 0) {
      await loadVaultList();
    }
    const targetSlug = route.slug || state.activeSlug || state.vaults[0]?.slug || null;
    if (targetSlug) {
      if (state.activeSlug !== targetSlug || !state.activeVault || state.activeVaultTheme !== state.theme) {
        if (state.activeSlug !== targetSlug) {
          state.focusNodeId = null;
          state.focusDepth = 0;
          state.selectedNodeId = null;
          state.pivotSeed = null;
          state.activeViewName = null;
          state.showAllEvidence = false;
          state.downstreamExpanded = false;
        }
        await loadVault(targetSlug, {
          preserveSelection: state.activeSlug === targetSlug,
          preserveTransform: state.activeSlug === targetSlug && state.userTransformed,
        });
      } else {
        requestAnimationFrame(() => fitToView());
      }
    } else {
      renderActiveVault();
    }
    return;
  }

  if (route.view === "pstack") {
    openPstackStudio(route);
    return;
  }

  if (route.view === "pele") {
    await enterPeleView(route);
  }
}

/* ==========================================================================
   Theme Management
   ========================================================================== */

function applyTheme(theme, reloadSvg = false) {
  state.theme = theme === "dark" ? "dark" : "paper";
  el.root.dataset.theme = state.theme;
  el.themeIcon.innerHTML = state.theme === "dark" ? ICON_MOON : ICON_SUN;
  if (el.themeLabel) {
    el.themeLabel.textContent = state.theme === "dark" ? "深色" : "浅色";
  }
  if (el.btnTheme) {
    el.btnTheme.title = state.theme === "dark" ? "切换为浅色模式" : "切换为深色模式";
  }
  localStorage.setItem("moyu.theme", state.theme);
  syncPstackStudioTheme();
  if (!reloadSvg) return;

  if (state.route.view === "vaults" && state.activeSlug) {
    void loadVault(state.activeSlug, { preserveSelection: true, preserveTransform: true });
  } else if (state.route.view === "pele" && state.peleActiveDiagramId) {
    void loadPeleDiagram(state.peleActiveDiagramId);
  }
}

function switchInspectorTab(tabName) {
  const validTab = ["report", "evidence", "pivots"].includes(tabName) ? tabName : "report";
  state.inspectorTab = validTab;
  el.inspTabs.forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === validTab);
  });
  el.panelReport.classList.toggle("active", validTab === "report");
  el.panelEvidence.classList.toggle("active", validTab === "evidence");
  el.panelPivots.classList.toggle("active", validTab === "pivots");
  if (validTab === "report") {
    void ensureActiveReportLoaded();
  }
  if (validTab === "evidence") {
    requestAnimationFrame(() => syncEvidenceCardOverflows());
  }
  if (validTab === "pivots") {
    renderPivotsPanel();
    if (state.activeVault?.pivotNode && !state.pivotSeed) {
      void loadPivotSeed(state.activeVault.pivotNode);
    }
  }
}

/* ==========================================================================
   View 4: Settings Page (#/settings)
   ========================================================================== */

async function loadSystemInfo() {
  try {
    const info = await apiJson("/api/system");
    state.systemInfo = info;
    state.providers = info.providers || [];
    renderSettingsView();
  } catch (err) {
    showToast(`加载系统状态失败：${err.message}`);
  }
}

function applyUiPrefs(prefs, { broadcast = true } = {}) {
  const normalized = normalizeUiPrefsLocal(prefs);
  state.uiPrefs = normalized;
  el.root.style.setProperty("--moyu-font-size", `${normalized.fontSize}px`);
  try {
    localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // ignore storage failures
  }
  if (broadcast) {
    if (uiPrefsChannel) {
      try {
        uiPrefsChannel.postMessage({ type: "moyu-ui-prefs", preferences: normalized });
      } catch {
        // ignore channel failures
      }
    }
    syncPstackStudioUiPrefs();
  }
}

function hasDesktopTauriBridge() {
  return (
    typeof window.__MOYU_QUICK_BRIDGE__?.invoke === "function" ||
    typeof window.__TAURI__?.core?.invoke === "function"
  );
}

function invokeDesktopTauri(cmd, args) {
  const bridgeFn = window.__MOYU_QUICK_BRIDGE__?.invoke;
  if (typeof bridgeFn === "function") {
    return Promise.resolve(bridgeFn(cmd, args));
  }
  const nativeFn = window.__TAURI__?.core?.invoke;
  if (typeof nativeFn === "function") {
    return Promise.resolve(nativeFn(cmd, args));
  }
  return Promise.resolve(null);
}

function normalizeDesktopDisplayPayload(raw) {
  if (!raw || typeof raw !== "object") return null;
  const eff = Number(raw.effectiveScale);
  const auto = Number(raw.autoDetectedScale);
  const ui = raw.uiScale === null || raw.uiScale === undefined ? null : Number(raw.uiScale);
  return {
    uiScale: ui !== null && Number.isFinite(ui) && ui > 0 ? ui : null,
    autoDetectedScale: Number.isFinite(auto) && auto >= 1 ? auto : 1.0,
    effectiveScale: Number.isFinite(eff) && eff > 0 ? eff : 1.0,
    isAuto: ui === null || Boolean(raw.isAuto),
    presets: Array.isArray(raw.presets) && raw.presets.length > 0 ? raw.presets : [1.0, 1.15, 1.25, 1.5, 1.75],
    configPath: typeof raw.configPath === "string" ? raw.configPath : "",
    remoteBrowserHint: Boolean(raw.remoteBrowserHint),
  };
}

async function loadDesktopDisplay() {
  try {
    if (hasDesktopTauriBridge()) {
      const res = await invokeDesktopTauri("get_desktop_display");
      const norm = normalizeDesktopDisplayPayload(res);
      if (norm) {
        state.desktopDisplay = norm;
        renderSettingsUiCard();
        return;
      }
    }
    if (isLocalOrigin(window.location.origin)) {
      const res = await apiJson("/api/ball/display");
      const norm = normalizeDesktopDisplayPayload(res);
      if (norm) {
        state.desktopDisplay = norm;
        renderSettingsUiCard();
        return;
      }
    }
    state.desktopDisplay = {
      uiScale: null,
      autoDetectedScale: 1.0,
      effectiveScale: 1.0,
      isAuto: true,
      presets: [1.0, 1.15, 1.25, 1.5, 1.75],
      configPath: "",
      remoteBrowserHint: !isLocalOrigin(window.location.origin),
    };
  } catch {
    // keep existing desktopDisplay fallback
  }
  renderSettingsUiCard();
}

async function setDesktopDisplayScale({ uiScale, delta } = {}) {
  state.desktopDisplayBusy = true;
  renderSettingsUiCard();
  try {
    if (hasDesktopTauriBridge()) {
      const payload = {};
      if (delta !== undefined) {
        payload.delta = delta;
      } else {
        payload.uiScale = uiScale === undefined ? null : uiScale;
      }
      const res = await invokeDesktopTauri("set_desktop_ui_scale", payload);
      const norm = normalizeDesktopDisplayPayload(res);
      if (norm) {
        state.desktopDisplay = norm;
        const pct = Math.round(norm.effectiveScale * 100);
        showToast(
          norm.isAuto
            ? `已恢复当前设备自动推荐倍率 (${pct}%)`
            : `当前设备界面倍率已调整为 ${pct}%`,
        );
      }
      return;
    }

    if (isLocalOrigin(window.location.origin)) {
      const res = await apiJson("/api/ball/display", {
        method: "POST",
        body: JSON.stringify({ uiScale: uiScale === undefined ? null : uiScale }),
      });
      const norm = normalizeDesktopDisplayPayload(res);
      if (norm) {
        state.desktopDisplay = norm;
        const pct = Math.round(norm.effectiveScale * 100);
        showToast(`已保存当前设备倍率 ${pct}%（将在桌面端生效）`);
      }
    }
  } catch (err) {
    showToast(`更新设备倍率失败：${err.message}`);
  } finally {
    state.desktopDisplayBusy = false;
    renderSettingsUiCard();
  }
}

async function loadUiPreferences() {
  try {
    const res = await apiJson("/api/ui/preferences");
    applyUiPrefs(res, { broadcast: true });
    renderSettingsUiCard();
  } catch {
    renderSettingsUiCard();
  }
}

async function saveUiPreferences(patch, { silentToast = false } = {}) {
  const optimistic = normalizeUiPrefsLocal({
    ...state.uiPrefs,
    ...(patch.reset ? DEFAULT_UI_PREFS : patch),
  });
  applyUiPrefs(optimistic, { broadcast: true });
  renderSettingsUiCard();

  state.uiPrefsBusy = true;
  try {
    const saved = await apiJson("/api/ui/preferences", {
      method: "POST",
      body: JSON.stringify(patch),
    });
    applyUiPrefs(saved, { broadcast: true });
    renderSettingsUiCard();
    if (!silentToast) {
      showToast(
        patch.reset
          ? "已恢复默认显示与流程图设置 (14px)"
          : "显示与流程图设置已保存",
      );
    }
  } catch (err) {
    showToast(`保存显示设置失败：${err.message}`);
    await loadUiPreferences();
  } finally {
    state.uiPrefsBusy = false;
  }
}

function renderSettingsUiCard() {
  if (!el.settingsUiCard) return;
  const prefs = normalizeUiPrefsLocal(state.uiPrefs);
  const stage2Label = prefs.quickStage2Size
    ? `${prefs.quickStage2Size.width} × ${prefs.quickStage2Size.height}px`
    : "默认 880 × 564px";

  const disp = state.desktopDisplay || {
    uiScale: null,
    autoDetectedScale: 1.0,
    effectiveScale: 1.0,
    isAuto: true,
    presets: [1.0, 1.15, 1.25, 1.5, 1.75],
    remoteBrowserHint: !hasDesktopTauriBridge() && !isLocalOrigin(window.location.origin),
  };
  const effPct = Math.round((disp.effectiveScale || 1.0) * 100);
  const autoPct = Math.round((disp.autoDetectedScale || 1.0) * 100);
  const dispModeText = disp.remoteBrowserHint
    ? "在当前设备的 moyu 桌面端设置中调整，或终端运行 <code>moyu ball scale 125%</code>"
    : disp.isAuto
      ? `自动推荐 ${autoPct}% · 仅保存在本机 <code>desktop-display.json</code>，多端独立互不覆盖`
      : `手动 ${effPct}%（本机推荐 ${autoPct}%）· 仅保存在本机 <code>desktop-display.json</code>`;
  const dispDisabled = Boolean(disp.remoteBrowserHint || state.desktopDisplayBusy);
  const scalePresets = [1.0, 1.15, 1.25, 1.5, 1.75];

  el.settingsUiCard.innerHTML = `
    <div class="ui-prefs-row">
      <div class="ui-prefs-label-col">
        <span class="ui-prefs-label">当前设备界面倍率</span>
        <span class="ui-prefs-desc">${dispModeText}</span>
      </div>
      <div class="ui-segmented" role="group" aria-label="当前设备界面倍率">
        <button
          type="button"
          class="ui-seg-btn${disp.isAuto ? " active" : ""}"
          data-desktop-scale="auto"${dispDisabled ? " disabled" : ""}
        >自动 (${autoPct}%)</button>
        ${scalePresets
          .map((preset) => {
            const pct = Math.round(preset * 100);
            const active = !disp.isAuto && disp.uiScale !== null && Math.abs(disp.uiScale - preset) < 0.01;
            return `<button type="button" class="ui-seg-btn${active ? " active" : ""}" data-desktop-scale="${preset}"${dispDisabled ? " disabled" : ""}>${pct}%</button>`;
          })
          .join("")}
      </div>
    </div>

    <div class="ui-prefs-row">
      <div class="ui-prefs-label-col">
        <span class="ui-prefs-label">字体大小</span>
        <span class="ui-prefs-desc">同步缩放流程图、Playbook 列表与控制台正文（默认 14px）</span>
      </div>
      <div class="ui-font-controls">
        <button id="btn-ui-font-dec" class="btn sm quiet ui-font-step-btn" type="button"${prefs.fontSize <= 12 ? " disabled" : ""} title="缩小字号">A-</button>
        <input id="ui-font-slider" class="ui-font-slider" type="range" min="12" max="22" step="1" value="${prefs.fontSize}" aria-label="字体大小滑块" />
        <button id="btn-ui-font-inc" class="btn sm quiet ui-font-step-btn" type="button"${prefs.fontSize >= 22 ? " disabled" : ""} title="放大字号">A+</button>
        <span id="ui-font-badge" class="ui-font-badge mono">${prefs.fontSize}px</span>
        <button id="btn-ui-font-reset" class="btn sm quiet" type="button"${prefs.fontSize === 14 ? " disabled" : ""}>恢复默认 (14px)</button>
      </div>
    </div>

    <div class="ui-prefs-row">
      <div class="ui-prefs-label-col">
        <span class="ui-prefs-label">流程图默认视图</span>
        <span class="ui-prefs-desc">控制打开 Playbook 流程图时的初始缩放策略（可随时在画布中拖动或滚轮缩放）</span>
      </div>
      <div class="ui-segmented" role="group" aria-label="流程图默认视图">
        <button
          type="button"
          class="ui-seg-btn${prefs.flowchartView === "readable" ? " active" : ""}"
          data-flowchart-view="readable"
        >1:1 清晰可读（推荐）</button>
        <button
          type="button"
          class="ui-seg-btn${prefs.flowchartView === "fit" ? " active" : ""}"
          data-flowchart-view="fit"
        >全图适应窗口（Fit）</button>
      </div>
    </div>

    <div class="ui-prefs-row">
      <div class="ui-prefs-label-col">
        <span class="ui-prefs-label">悬浮球展开面板尺寸</span>
        <span class="ui-prefs-desc">拖拽 Stage 2 外边框或底角可自由调整大小，当前：<code class="mono">${escapeHtml(stage2Label)}</code></span>
      </div>
      <div class="ui-stage2-controls">
        <button id="btn-ui-reset-stage2-size" class="btn sm quiet" type="button"${prefs.quickStage2Size ? "" : " disabled"}>恢复默认尺寸</button>
      </div>
    </div>
  `;

  const decBtn = document.getElementById("btn-ui-font-dec");
  const incBtn = document.getElementById("btn-ui-font-inc");
  const sliderEl = document.getElementById("ui-font-slider");
  const resetFontBtn = document.getElementById("btn-ui-font-reset");
  const resetSizeBtn = document.getElementById("btn-ui-reset-stage2-size");

  if (decBtn) {
    decBtn.addEventListener("click", () => {
      const next = Math.max(12, state.uiPrefs.fontSize - 1);
      void saveUiPreferences({ fontSize: next });
    });
  }
  if (incBtn) {
    incBtn.addEventListener("click", () => {
      const next = Math.min(22, state.uiPrefs.fontSize + 1);
      void saveUiPreferences({ fontSize: next });
    });
  }
  if (sliderEl) {
    sliderEl.addEventListener("input", () => {
      const next = Math.max(12, Math.min(22, Math.round(Number(sliderEl.value) || 14)));
      applyUiPrefs({ ...state.uiPrefs, fontSize: next }, { broadcast: true });
      const badge = document.getElementById("ui-font-badge");
      if (badge) badge.textContent = `${next}px`;
      if (decBtn) decBtn.disabled = next <= 12;
      if (incBtn) incBtn.disabled = next >= 22;
      if (resetFontBtn) resetFontBtn.disabled = next === 14;
    });
    sliderEl.addEventListener("change", () => {
      const next = Math.max(12, Math.min(22, Math.round(Number(sliderEl.value) || 14)));
      void saveUiPreferences({ fontSize: next });
    });
  }
  if (resetFontBtn) {
    resetFontBtn.addEventListener("click", () => {
      void saveUiPreferences({ fontSize: 14 });
    });
  }
  el.settingsUiCard.querySelectorAll("[data-flowchart-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const view = btn.dataset.flowchartView === "fit" ? "fit" : "readable";
      void saveUiPreferences({ flowchartView: view });
    });
  });
  el.settingsUiCard.querySelectorAll("[data-desktop-scale]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const raw = btn.dataset.desktopScale;
      const uiScale = raw === "auto" ? null : Number(raw);
      void setDesktopDisplayScale({ uiScale });
    });
  });
  if (resetSizeBtn) {
    resetSizeBtn.addEventListener("click", () => {
      void saveUiPreferences({ quickStage2Size: null });
    });
  }
}

function renderSettingsView() {
  renderSettingsProviders();
  renderSettingsUiCard();
  renderSettingsSetupCard(state.systemInfo?.hub || {});
  renderSettingsUpdaterCard();
  renderSettingsBallCard();
}

const UPDATER_STATUS_META = {
  "up-to-date": { label: "已是最新", tone: "ok" },
  updated: { label: "已是最新", tone: "ok" },
  behind: { label: "发现新版本", tone: "behind" },
  "skipped-local-ahead": { label: "本地领先 · 已保护", tone: "protected" },
  "skipped-dirty": { label: "工作区有改动 · 已跳过", tone: "warn" },
  "skipped-non-main": { label: "非 main 分支 · 已保护", tone: "protected" },
  "skipped-staged-runtime": { label: "请在终端运行 moyu update", tone: "protected" },
  "skipped-not-git": { label: "非 Git 安装", tone: "neutral" },
  "rolled-back": { label: "已自动回滚", tone: "danger" },
  locked: { label: "更新进行中", tone: "neutral" },
  error: { label: "检查异常", tone: "danger" },
  ready: { label: "自动更新已就绪", tone: "ok" },
};

function formatUpdaterCheckTime(iso) {
  if (!iso) return "尚未检查";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return String(iso);
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${min}`;
}

async function loadUpdaterStatus() {
  try {
    state.updaterStatus = await apiJson("/api/updater/status");
    renderSettingsUpdaterCard();
  } catch {
    renderSettingsUpdaterCard();
  }
}

async function handleUpdaterConfigChange(patch) {
  state.updaterBusy = true;
  renderSettingsUpdaterCard();
  try {
    const next = await apiJson("/api/updater/config", {
      method: "POST",
      body: JSON.stringify(patch),
    });
    state.updaterStatus = next;
    showToast("自动更新配置已保存");
  } catch (err) {
    showToast(`更新配置失败：${err.message}`);
  } finally {
    state.updaterBusy = false;
    renderSettingsUpdaterCard();
  }
}

async function handleUpdaterCheck() {
  state.updaterBusy = true;
  renderSettingsUpdaterCard();
  try {
    const res = await apiJson("/api/updater/check", {
      method: "POST",
      body: JSON.stringify({}),
    });
    state.updaterStatus = res;
    if (res.lastStatus === "behind") {
      const behindCount = res.checkResult?.behind ?? res.behind ?? 1;
      showToast(`发现新版本（落后 ${behindCount} 个提交）`);
    } else if (res.ok === false || res.lastStatus === "error") {
      showToast(`检查更新失败：${res.error || res.lastError || "未知错误"}`);
    } else {
      const meta = UPDATER_STATUS_META[res.lastStatus];
      showToast(meta ? `状态：${meta.label}` : "已完成检查");
    }
  } catch (err) {
    showToast(`检查更新失败：${err.message}`);
  } finally {
    state.updaterBusy = false;
    renderSettingsUpdaterCard();
  }
}

async function handleUpdaterApply() {
  state.updaterBusy = true;
  renderSettingsUpdaterCard();
  try {
    const res = await apiJson("/api/updater/apply", {
      method: "POST",
      body: JSON.stringify({}),
    });
    state.updaterStatus = res;
    if (res.ok && res.lastStatus === "updated") {
      showToast(`已更新至 ${res.currentSha || "最新版本"}`);
    } else if (res.applyResult?.status === "skipped-staged-runtime" || res.lastStatus === "skipped-staged-runtime") {
      showToast("当前运行于托管副本，请在终端运行 moyu update 更新并重启服务");
    } else if (res.lastStatus === "rolled-back") {
      showToast(`更新未通过自检，已自动回滚：${res.error || res.lastError || ""}`);
    } else if (res.ok === false) {
      showToast(`更新失败：${res.error || res.lastError || "未知错误"}`);
    } else {
      const meta = UPDATER_STATUS_META[res.lastStatus];
      showToast(meta ? `状态：${meta.label}` : "操作完成");
    }
  } catch (err) {
    showToast(`应用更新失败：${err.message}`);
  } finally {
    state.updaterBusy = false;
    renderSettingsUpdaterCard();
  }
}

function renderSettingsUpdaterCard() {
  if (!el.settingsUpdaterCard) return;
  const u = state.updaterStatus;
  if (!u) {
    el.settingsUpdaterCard.innerHTML = `<div class="muted-text">正在读取本地仓库与更新状态…</div>`;
    return;
  }

  const badge = UPDATER_STATUS_META[u.lastStatus] || UPDATER_STATUS_META.ready;
  const sha = u.currentSha || "unknown";
  const branch = u.branch || "main";
  const enabled = u.autoEnabled !== undefined ? Boolean(u.autoEnabled) : Boolean(u.enabled);
  const intervalSec = Number(u.intervalSec) || 3600;
  const busy = Boolean(state.updaterBusy);
  const showApply = u.lastStatus === "behind" && !u.stagedRuntime;
  const showStagedBehindHint = u.lastStatus === "behind" && Boolean(u.stagedRuntime);

  const presetIntervals = [
    { sec: 3600, label: "1 小时" },
    { sec: 21600, label: "6 小时" },
    { sec: 86400, label: "24 小时" },
  ];
  const hasCustom = !presetIntervals.some((p) => p.sec === intervalSec);
  const intervalOptions = hasCustom
    ? [{ sec: intervalSec, label: `${Math.round(intervalSec / 60)} 分钟` }, ...presetIntervals]
    : presetIntervals;

  el.settingsUpdaterCard.innerHTML = `
    <div class="updater-status-row">
      <div class="updater-meta-left">
        <code class="mono-pill" title="当前提交 SHA">${escapeHtml(sha)}</code>
        <span class="updater-branch-pill mono">${escapeHtml(branch)}</span>
        <span class="updater-status-badge ${escapeHtml(badge.tone)}">
          <i class="updater-status-dot"></i>
          <span>${escapeHtml(badge.label)}</span>
        </span>
        <span class="muted-text updater-check-time">上次检查：${escapeHtml(formatUpdaterCheckTime(u.lastCheckAt))}</span>
      </div>
      <div class="updater-actions">
        <button id="btn-updater-check" class="btn sm quiet" type="button"${busy ? " disabled" : ""}>${busy ? "处理中…" : "检查更新"}</button>
        ${showApply ? `<button id="btn-updater-apply" class="btn btn-primary sm" type="button"${busy ? " disabled" : ""}>立即更新</button>` : ""}
      </div>
    </div>

    ${u.lastError ? `<div class="updater-error-note mono">${escapeHtml(u.lastError)}</div>` : ""}
    ${showStagedBehindHint ? `<p class="agent-rule-note">发现新版本 <code>${escapeHtml(u.remoteSha || "new")}</code>，请在终端运行 <code>moyu update</code> 拉取并重启服务。</p>` : ""}

    <div class="updater-controls-row">
      <label class="updater-toggle-label">
        <input id="updater-auto-toggle" class="updater-switch-input" type="checkbox"${enabled ? " checked" : ""}${busy ? " disabled" : ""} />
        <span class="updater-switch-track" aria-hidden="true"></span>
        <span class="updater-toggle-text">CLI 后台自动检查</span>
      </label>

      <div class="updater-interval-wrap">
        <label class="updater-interval-label" for="updater-interval-select">检查间隔</label>
        <select id="updater-interval-select" class="updater-select"${busy ? " disabled" : ""}>
          ${intervalOptions
            .map(
              (opt) =>
                `<option value="${opt.sec}"${opt.sec === intervalSec ? " selected" : ""}>${escapeHtml(opt.label)}</option>`
            )
            .join("")}
        </select>
      </div>
    </div>

    <div class="updater-foot">
      <p class="agent-rule-note">常驻主机可运行 <code>moyu update auto enable</code> 开启系统级定时更新</p>
      ${u.daemonInstalled ? `<span class="badge-chip cobalt">${u.daemonRunning ? "系统定时服务运行中" : "系统定时服务已安装"}</span>` : ""}
    </div>
  `;

  const toggleEl = document.getElementById("updater-auto-toggle");
  const selectEl = document.getElementById("updater-interval-select");
  const checkBtn = document.getElementById("btn-updater-check");
  const applyBtn = document.getElementById("btn-updater-apply");

  if (toggleEl) {
    toggleEl.addEventListener("change", () => {
      void handleUpdaterConfigChange({ enabled: toggleEl.checked });
    });
  }
  if (selectEl) {
    selectEl.addEventListener("change", () => {
      void handleUpdaterConfigChange({ intervalSec: Number(selectEl.value) });
    });
  }
  if (checkBtn) {
    checkBtn.addEventListener("click", () => {
      void handleUpdaterCheck();
    });
  }
  if (applyBtn) {
    applyBtn.addEventListener("click", () => {
      void handleUpdaterApply();
    });
  }
}

const BALL_INSTALL_SCRIPT_CMD =
  "curl -fsSL https://github.com/xianxianxianyu/agy-moyu/releases/download/desktop-latest/install-desktop.sh | sh";

async function loadBallStatus() {
  try {
    state.ballStatus = await apiJson("/api/ball/status");
    renderSettingsBallCard();
  } catch {
    renderSettingsBallCard();
  }
}

async function handleBallAutoUpdateToggle(enabled) {
  state.ballBusy = true;
  renderSettingsBallCard();
  try {
    const res = await apiJson("/api/ball/auto-update", {
      method: "POST",
      body: JSON.stringify({ enabled: Boolean(enabled) }),
    });
    state.ballStatus = res;
    showToast(res.autoUpdate !== false ? "已开启自动更新桌面端" : "已关闭自动更新桌面端");
  } catch (err) {
    showToast(`桌面端自动更新配置失败：${err.message}`);
  } finally {
    state.ballBusy = false;
    renderSettingsBallCard();
  }
}

async function handleBallUpdate() {
  const b = state.ballStatus;
  state.ballBusy = true;
  renderSettingsBallCard();
  try {
    const res = await apiJson("/api/ball/update", {
      method: "POST",
      body: JSON.stringify({ installIfMissing: !(b && b.installed) }),
    });
    state.ballStatus = res;
    if (!res.ok) {
      showToast(`桌面端更新失败：${res.error || "未知错误"}`);
    } else if (res.updateResult?.status === "updated") {
      state.ballInstallHintVisible = false;
      const ver = res.updateResult.version ? `v${res.updateResult.version}` : "最新版本";
      const sha = res.updateResult.shortCommit ? ` (${res.updateResult.shortCommit})` : "";
      showToast(`moyu 桌面端已更新至 ${ver}${sha}`);
    } else if (res.updateResult?.status === "up-to-date") {
      const sha = res.updateResult.shortCommit ? ` (${res.updateResult.shortCommit})` : "";
      showToast(`moyu 桌面端已是最新版本${sha}`);
    } else {
      showToast("桌面端检查完成");
    }
  } catch (err) {
    showToast(`桌面端检查更新失败：${err.message}`);
  } finally {
    state.ballBusy = false;
    renderSettingsBallCard();
  }
}

async function handleBallToggle(wantRunning) {
  const b = state.ballStatus;
  if (wantRunning && b && !b.installed) {
    state.ballInstallHintVisible = true;
    renderSettingsBallCard();
    showToast("尚未安装 moyu 桌面端，可先点击「预览快选模式 →」体验");
    return;
  }

  state.ballBusy = true;
  renderSettingsBallCard();
  try {
    const endpoint = wantRunning ? "/api/ball/start" : "/api/ball/stop";
    const res = await apiJson(endpoint, {
      method: "POST",
      body: JSON.stringify({}),
    });
    state.ballStatus = res;
    if (!res.ok && res.installed === false) {
      state.ballInstallHintVisible = true;
      showToast("尚未安装 moyu 桌面端，请下载预编译包或运行 moyu ball build");
    } else if (!res.ok) {
      showToast(`操作失败：${res.error || "未知错误"}`);
    } else if (res.running) {
      state.ballInstallHintVisible = false;
      showToast(`moyu 桌面端已启动（PID ${res.pid}）`);
    } else {
      showToast("moyu 桌面端已停止");
    }
  } catch (err) {
    showToast(`moyu 桌面端控制失败：${err.message}`);
  } finally {
    state.ballBusy = false;
    renderSettingsBallCard();
  }
}

function formatBallShortcutDisplay(shortcut) {
  const raw = String(shortcut || "Alt+P").trim() || "Alt+P";
  if (raw.toLowerCase() === "alt+p") {
    return "⌥P / Alt+P";
  }
  return raw;
}

function renderSettingsBallCard() {
  if (!el.settingsBallCard) return;
  const b = state.ballStatus;
  if (!b) {
    el.settingsBallCard.innerHTML = `<div class="muted-text">正在读取 moyu 桌面端状态…</div>`;
    return;
  }

  const busy = Boolean(state.ballBusy);
  const running = Boolean(b.running);
  const installed = Boolean(b.installed);
  const badge = running
    ? { tone: "ok", label: "运行中" }
    : installed
      ? { tone: "neutral", label: "已停止" }
      : { tone: "warn", label: "未安装桌面端" };

  const hubUrl = b.hubUrl || window.location.origin;
  const quickTheme = state.theme === "dark" ? "dark" : "light";
  const quickPreviewUrl = `/studio/pstack/?mode=quick&theme=${quickTheme}`;
  const releaseUrl = b.releaseUrl || `${GITHUB_REPO_URL}/releases`;
  const installScriptCmd = b.installScriptCmd || BALL_INSTALL_SCRIPT_CMD;
  const autoUpdate = b.autoUpdate !== false;
  const commitLabel = b.shortCommit || (b.buildCommit ? String(b.buildCommit).slice(0, 7) : "");
  const shortcutLabel = formatBallShortcutDisplay(b.shortcut);
  const remoteHost = !isLocalOrigin(window.location.origin);
  const showInstallHint = !installed && Boolean(state.ballInstallHintVisible);

  el.settingsBallCard.innerHTML = `
    <div class="updater-status-row">
      <div class="updater-meta-left">
        <span class="updater-status-badge ${escapeHtml(badge.tone)}">
          <i class="updater-status-dot"></i>
          <span>${escapeHtml(badge.label)}</span>
        </span>
        ${commitLabel ? `<code class="mono-pill" title="已安装的桌面端构建提交">${escapeHtml(commitLabel)}</code>` : ""}
        ${running && b.pid ? `<span class="updater-branch-pill mono">PID ${escapeHtml(String(b.pid))}</span>` : ""}
        <code class="mono-pill" title="目标 Hub 地址 (${escapeHtml(b.hubSource || "local-default")})">${escapeHtml(hubUrl)}</code>
      </div>
      <div class="updater-actions">
        <button id="btn-ball-update" class="btn sm quiet" type="button"${busy ? " disabled" : ""}>${busy ? "处理中…" : "检查并更新"}</button>
        <a
          id="btn-ball-preview-quick"
          class="btn sm quiet"
          href="${escapeHtml(quickPreviewUrl)}"
          target="_blank"
          rel="noopener noreferrer"
          title="在紧凑弹窗中立即体验快速复制模式"
        >预览快选模式 →</a>
      </div>
    </div>

    <div class="updater-controls-row">
      <label class="updater-toggle-label">
        <input id="ball-running-toggle" class="updater-switch-input" type="checkbox"${running ? " checked" : ""}${busy ? " disabled" : ""} />
        <span class="updater-switch-track" aria-hidden="true"></span>
        <span class="updater-toggle-text">启用 moyu 桌面悬浮球</span>
      </label>

      <label class="updater-toggle-label">
        <input id="ball-auto-update-toggle" class="updater-switch-input" type="checkbox"${autoUpdate ? " checked" : ""}${busy ? " disabled" : ""} />
        <span class="updater-switch-track" aria-hidden="true"></span>
        <span class="updater-toggle-text">自动更新桌面端</span>
      </label>

      <div class="ball-shortcut-wrap">
        <span class="updater-interval-label">全局快捷键</span>
        <kbd class="ball-kbd mono">${escapeHtml(shortcutLabel)}</kbd>
      </div>
    </div>

    <div class="hub-connect-row ball-install-row">
      <span class="hub-connect-label">零权限一键安装 / 修复</span>
      <div class="hub-connect-value-wrap">
        <code class="mono hub-connect-code" title="${escapeHtml(installScriptCmd)}">${escapeHtml(installScriptCmd)}</code>
        <button id="btn-copy-ball-install" class="btn sm quiet" type="button">复制命令</button>
      </div>
    </div>

    ${
      showInstallHint
        ? `<div class="ball-hint-box">
             <span>尚未检测到本地 moyu 桌面端：可点击右上角「检查并更新」自动安装，或在终端运行上方命令（也可前往 <a class="hub-repo-link" href="${escapeHtml(releaseUrl)}" target="_blank" rel="noopener noreferrer">GitHub Releases ↗</a>）。</span>
             <a class="ball-hint-link" href="${escapeHtml(quickPreviewUrl)}" target="_blank" rel="noopener noreferrer">直接打开快选预览 →</a>
           </div>`
        : ""
    }

    ${
      remoteHost
        ? `<p class="agent-rule-note ball-tailnet-note">当前开关控制 Hub 所在主机；本机请运行 <code>moyu ball start</code>（自动连接此 Hub）</p>`
        : ""
    }

    <div class="updater-foot">
      <p class="agent-rule-note">CLI 控制：<code>moyu ball start | stop | install | update</code></p>
      ${b.autoStart ? `<span class="badge-chip cobalt">开机自启已启用</span>` : ""}
    </div>
  `;

  const toggleEl = document.getElementById("ball-running-toggle");
  if (toggleEl) {
    toggleEl.addEventListener("change", () => {
      void handleBallToggle(toggleEl.checked);
    });
  }

  const autoUpdateToggleEl = document.getElementById("ball-auto-update-toggle");
  if (autoUpdateToggleEl) {
    autoUpdateToggleEl.addEventListener("change", () => {
      void handleBallAutoUpdateToggle(autoUpdateToggleEl.checked);
    });
  }

  const updateBtn = document.getElementById("btn-ball-update");
  if (updateBtn) {
    updateBtn.addEventListener("click", () => {
      void handleBallUpdate();
    });
  }

  const copyInstallBtn = document.getElementById("btn-copy-ball-install");
  if (copyInstallBtn) {
    copyInstallBtn.addEventListener("click", () => {
      void copyText(installScriptCmd, "已复制桌面端零权限安装命令");
    });
  }

  el.settingsBallCard.querySelectorAll("#btn-ball-preview-quick, .ball-hint-link").forEach((linkEl) => {
    linkEl.addEventListener("click", (ev) => {
      const popup = window.open(
        quickPreviewUrl,
        "moyu_ball_quick_preview",
        "width=800,height=560,resizable=yes,scrollbars=no"
      );
      if (popup) {
        ev.preventDefault();
        popup.focus?.();
      }
    });
  });
}

function renderSettingsProviders() {
  if (!el.settingsProviderGrid) return;
  const providers = state.providers || state.systemInfo?.providers || [];
  el.settingsProviderGrid.innerHTML = providers
    .map((p) => {
      const ready = Boolean(p.configured ?? p.ready);
      const statusLabel = ready ? "已就绪" : "未配置";
      const hint = ready && p.maskedHint ? p.maskedHint : "尚未配置密钥";
      return `
        <button class="provider-card" type="button" data-provider-id="${escapeHtml(p.id)}">
          <div class="provider-card-top">
            <span class="provider-name">${escapeHtml(p.name)}</span>
            <span class="provider-status-pill${ready ? " ready" : ""}">
              <i class="provider-status-dot"></i>
              <span>${statusLabel}</span>
            </span>
          </div>
          <div class="provider-hint-line${ready && p.maskedHint ? "" : " empty"}">${escapeHtml(hint)}</div>
          <div class="provider-card-foot">
            <span class="mono" style="font-size:11px;">${escapeHtml(p.envVar || p.env || "")}</span>
            <span class="provider-config-cta">配置 / 鉴权 →</span>
          </div>
        </button>`;
    })
    .join("");

  el.settingsProviderGrid.querySelectorAll("[data-provider-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openProviderModal(btn.dataset.providerId);
    });
  });
}

const MOYU_ROUTING_RULE_LINES = [
  '- 查历史沉淀与已有结论：先运行 `moyu recall "<问题>"`（<100ms 读本地检索库，按返回里的 `next` 决定下钻或补搜）。',
  '- 查外部资料、库选型或最新动态：运行 `moyu search --objective "<问题>" --queries "<en_q1>" "<en_q2>"`（自动复用本地检索库缓存）。',
  '- 需要结构化调研或工程流程剧本：运行 `moyu playbook list` / `moyu playbook get <name>`（如 `question-graph`），不熟参数时先看 `moyu help --agent`。',
  '- 绘制框架图与流程图：编写 Mermaid 源码并通过 `moyu pele render` 渲染导出 PNG，在 Orca 中内联展示该 PNG（避免手写原生 HTML/CSS 充当架构图）。',
];

const AGENT_ROUTING_RULE_SNIPPET = [
  "# Moyu CLI Self-Serving Routing",
  "",
  ...MOYU_ROUTING_RULE_LINES,
].join("\n");

const GITHUB_REPO_URL = "https://github.com/xianxianxianyu/agy-moyu";
const GITHUB_INSTALL_CMD = "curl -fsSL https://raw.githubusercontent.com/xianxianxianyu/agy-moyu/main/install.sh | sh";
const NPM_INSTALL_CMD = "npm i -g github:xianxianxianyu/agy-moyu";

function isLocalOrigin(origin) {
  try {
    const { hostname } = new URL(origin);
    return ["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"].includes(hostname);
  } catch {
    return true;
  }
}

function buildGeminiSetupPrompt(origin) {
  const cleanOrigin = String(origin || "").replace(/\/+$/, "");
  const connectLine =
    cleanOrigin && !isLocalOrigin(cleanOrigin)
      ? `2. 运行 \`moyu connect ${cleanOrigin}\` 连接检索库 Hub。`
      : "2. 本机使用无需远程连接；如需跨机共享检索库再运行 `moyu connect https://<hub-host>:3847`。";

  return [
    "请帮我从 GitHub 安装 moyu CLI 并把调用规则配置进 `~/.gemini/config/GEMINI.md`：",
    "",
    `1. 运行安装命令：\`${GITHUB_INSTALL_CMD}\`（仓库：${GITHUB_REPO_URL}）。`,
    connectLine,
    "3. 在 `~/.gemini/config/GEMINI.md`（同时兼容 `CLAUDE.md` / `Orca Bot SOUL.md`）中新增或更新以下段落（保留文件里原有其他规则）：",
    "",
    "# Moyu CLI Self-Serving Routing",
    ...MOYU_ROUTING_RULE_LINES,
    "",
    "4. 完成后运行 `moyu status` 和 `moyu help --agent` 确认可用。",
  ].join("\n");
}

function renderSettingsSetupCard(hubInfo = {}) {
  if (!el.settingsSetupCard) return;
  const origin = window.location.origin.replace(/\/+$/, "");
  const geminiPrompt = buildGeminiSetupPrompt(origin);

  if (el.tailnetAuthHint) {
    el.tailnetAuthHint.textContent = hubInfo.authRequired
      ? "Bearer Token 已启用 · API Keys 仅保留在本机 Hub"
      : "API Keys 仅保留在本机 Hub · 支持本地或 Tailnet 接入";
  }

  el.settingsSetupCard.innerHTML = `
    <div class="hub-install-box">
      <div class="hub-connect-row">
        <span class="hub-connect-label">GitHub 仓库链接</span>
        <div class="hub-connect-value-wrap">
          <a class="hub-repo-link mono" href="${escapeHtml(GITHUB_REPO_URL)}" target="_blank" rel="noopener noreferrer">${escapeHtml(GITHUB_REPO_URL)} ↗</a>
          <button class="btn sm quiet" type="button" data-copy-kind="repo-url">复制链接</button>
        </div>
      </div>
      <div class="hub-connect-row">
        <span class="hub-connect-label">一键安装命令</span>
        <div class="hub-connect-value-wrap">
          <code class="mono hub-connect-code" title="${escapeHtml(GITHUB_INSTALL_CMD)}">${escapeHtml(GITHUB_INSTALL_CMD)}</code>
          <button class="btn sm quiet" type="button" data-copy-kind="install-cmd">复制命令</button>
        </div>
        <span class="hub-connect-alt mono">或 ${escapeHtml(NPM_INSTALL_CMD)}</span>
      </div>
    </div>

    <div class="gemini-prompt-block">
      <div class="gemini-prompt-head">
        <div class="gemini-prompt-copy">
          <span class="gemini-prompt-title">配置进 <code>GEMINI.md</code> 的 Prompt</span>
          <p class="gemini-prompt-sub">发给任意 Agent 自动安装并写入 <code>~/.gemini/config/GEMINI.md</code>（同时兼容 <code>CLAUDE.md</code>、<code>Orca Bot SOUL.md</code>）</p>
        </div>
        <div class="gemini-prompt-actions">
          <button id="btn-copy-agent-rule" class="btn sm quiet" type="button" data-copy-kind="agent-rule">仅复制规则</button>
          <button id="btn-copy-gemini-prompt" class="btn btn-primary sm" type="button" data-copy-kind="gemini-prompt">复制 Prompt</button>
        </div>
      </div>
      <pre class="agent-rule-pre gemini-prompt-pre"><code class="mono">${escapeHtml(geminiPrompt)}</code></pre>
      <p class="agent-rule-note">Playbook 由 <code>moyu playbook get</code> 按需自服务，无需拷贝 Skill 目录。</p>
    </div>
  `;

  const copyMap = {
    "repo-url": { value: GITHUB_REPO_URL, msg: "已复制 GitHub 仓库链接" },
    "install-cmd": { value: GITHUB_INSTALL_CMD, msg: "已复制 GitHub 安装命令" },
    "agent-rule": { value: AGENT_ROUTING_RULE_SNIPPET, msg: "已复制 GEMINI.md 路由规则" },
    "gemini-prompt": { value: geminiPrompt, msg: "已复制 GEMINI.md 配置 Prompt" },
  };

  el.settingsSetupCard.querySelectorAll("[data-copy-kind]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const entry = copyMap[btn.dataset.copyKind];
      if (entry) void copyText(entry.value, entry.msg);
    });
  });
}

/* ==========================================================================
   Provider Config / Auth Modal
   ========================================================================== */

function getProviderById(id) {
  return (state.providers || []).find((p) => p.id === id) || null;
}

function setProviderFeedback(type, message) {
  if (!message) {
    el.providerFeedback.className = "provider-feedback hidden";
    el.providerFeedback.textContent = "";
    return;
  }
  el.providerFeedback.className = `provider-feedback ${type || ""}`.trim();
  el.providerFeedback.textContent = message;
}

function syncProviderModalView(provider) {
  if (!provider) return;
  el.providerModalName.textContent = `${provider.name} 检索通道`;
  el.providerModalEnv.textContent = provider.envVar || provider.env || "";
  el.providerModalHint.textContent = provider.authHint || provider.note || "";
  el.providerModalDocs.href = provider.docsUrl || "#";

  const ready = Boolean(provider.configured ?? provider.ready);
  const sourceLabel = PROVIDER_SOURCE_LABELS[provider.source] || provider.source || "未配置";
  const hint = provider.maskedHint ? ` · ${provider.maskedHint}` : "";

  el.providerModalStatus.innerHTML = `
    <span class="provider-status-pill${ready ? " ready" : ""}">
      <i class="provider-status-dot"></i>
      <span>${ready ? "已就绪" : "未配置"}</span>
    </span>
    <span class="muted-text mono" style="font-size:11.5px;">${escapeHtml(sourceLabel)}${escapeHtml(hint)}</span>
  `;

  const canClear = provider.source === "keys.env" || provider.source === "env";
  el.btnProviderClear.disabled = !canClear;
  el.btnProviderClear.style.opacity = canClear ? "1" : "0.4";
}

function openProviderModal(providerId) {
  const provider = getProviderById(providerId);
  if (!provider) return;
  state.activeProviderId = providerId;
  el.providerKeyInput.value = "";
  el.providerKeyInput.type = "password";
  setProviderFeedback(null, "");
  syncProviderModalView(provider);
  el.providerModal.classList.remove("hidden");
  el.providerKeyInput.focus();
}

function closeProviderModal() {
  state.activeProviderId = null;
  el.providerKeyInput.value = "";
  el.providerKeyInput.type = "password";
  el.providerModal.classList.add("hidden");
}

function updateProviderInState(updatedProvider) {
  if (!updatedProvider) return;
  const idx = state.providers.findIndex((p) => p.id === updatedProvider.id);
  if (idx !== -1) {
    state.providers[idx] = updatedProvider;
  } else {
    state.providers.push(updatedProvider);
  }
  if (state.systemInfo) {
    state.systemInfo.providers = state.providers;
  }
  renderSettingsProviders();
  if (state.activeProviderId === updatedProvider.id) {
    syncProviderModalView(updatedProvider);
  }
}

async function handleSaveProviderConfig(ev) {
  ev.preventDefault();
  const id = state.activeProviderId;
  if (!id) return;
  const val = el.providerKeyInput.value.trim();
  if (!val) {
    setProviderFeedback("err", "请先输入 API Key 或 Token。");
    return;
  }

  el.btnProviderSave.disabled = true;
  setProviderFeedback("", "正在写入 ~/.config/secrets/keys.env（chmod 600）并刷新内存环境…");
  try {
    const res = await apiJson(`/api/providers/${encodeURIComponent(id)}/config`, {
      method: "POST",
      body: JSON.stringify({ value: val }),
    });
    el.providerKeyInput.value = "";
    updateProviderInState(res.provider);
    setProviderFeedback("ok", `已安全保存并立即生效（${res.provider?.maskedHint || "已配置"}）。可点击「测试连通性」验证。`);
    showToast(`${res.provider?.name || id} 凭据已更新`);
  } catch (err) {
    setProviderFeedback("err", `保存失败：${err.message}`);
  } finally {
    el.btnProviderSave.disabled = false;
  }
}

async function handleClearProviderConfig() {
  const id = state.activeProviderId;
  if (!id) return;
  el.btnProviderClear.disabled = true;
  try {
    const res = await apiJson(`/api/providers/${encodeURIComponent(id)}/config`, {
      method: "POST",
      body: JSON.stringify({ clear: true }),
    });
    el.providerKeyInput.value = "";
    updateProviderInState(res.provider);
    setProviderFeedback("ok", "已从 keys.env 与当前运行环境中清除该凭据。");
    showToast("已清除通道密钥");
  } catch (err) {
    setProviderFeedback("err", `清除失败：${err.message}`);
  }
}

async function handleTestProviderConnectivity() {
  const id = state.activeProviderId;
  if (!id) return;
  el.btnProviderTest.disabled = true;
  el.btnProviderTest.innerHTML = '<span class="spinner"></span><span>测试中…</span>';
  setProviderFeedback("", "正在发起轻量连通性探测（5 秒超时）…");
  try {
    const res = await apiJson(`/api/providers/${encodeURIComponent(id)}/test`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    setProviderFeedback(res.ok ? "ok" : "err", res.message || (res.ok ? "连通正常" : "连通失败"));
  } catch (err) {
    setProviderFeedback("err", `测试异常：${err.message}`);
  } finally {
    el.btnProviderTest.disabled = false;
    el.btnProviderTest.textContent = "测试连通性";
  }
}

/* ==========================================================================
   Views 2 & 3: pstack Studio & agy-pele Gallery
   ========================================================================== */

async function ensurePstackCatalog() {
  if (!state.pstackCatalog) {
    state.pstackCatalog = await apiJson("/api/plugins/pstack");
  }
  return state.pstackCatalog;
}

async function ensurePeleCatalog(forceRefresh = false) {
  if (!state.peleCatalog || forceRefresh) {
    state.peleCatalog = await apiJson("/api/plugins/pele");
  }
  return state.peleCatalog;
}

function getStudioThemeName() {
  return state.theme === "dark" ? "dark" : "light";
}

function buildPstackStudioUrl(route = {}) {
  const params = new URLSearchParams();
  params.set("embed", "moyu");
  params.set("theme", getStudioThemeName());
  if (route.itemName) {
    const key = route.kind === "skill" ? "skill" : route.kind === "principle" ? "principle" : "playbook";
    params.set(key, route.itemName);
  }
  return `/studio/pstack/?${params.toString()}`;
}

function postToPstackStudio(payload) {
  const win = el.pstackStudioFrame?.contentWindow;
  if (!win || !state.pstackStudioLoaded) return false;
  win.postMessage(payload, window.location.origin);
  return true;
}

function syncPstackStudioTheme() {
  postToPstackStudio({ type: "moyu-theme", theme: getStudioThemeName() });
}

function syncPstackStudioUiPrefs() {
  postToPstackStudio({ type: "moyu-ui-prefs", preferences: state.uiPrefs });
}

function openPstackStudio(route = {}) {
  if (!el.pstackStudioFrame) return;
  const navPayload = route.itemName
    ? { type: "moyu-navigate", kind: route.kind || "playbook", id: route.itemName }
    : null;

  if (!el.pstackStudioFrame.getAttribute("src")) {
    state.pstackStudioLoaded = false;
    state.pstackStudioPendingNav = null;
    el.pstackStudioFrame.src = buildPstackStudioUrl(route);
    return;
  }

  if (!state.pstackStudioLoaded) {
    if (navPayload) {
      state.pstackStudioPendingNav = navPayload;
    }
    return;
  }

  syncPstackStudioTheme();
  syncPstackStudioUiPrefs();
  if (navPayload) {
    postToPstackStudio(navPayload);
  }
}

function shortenHomePath(rawPath) {
  return String(rawPath || "").replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

function formatPeleStoreHint(catalog) {
  const active = Array.isArray(catalog?.activeDataDirs) ? catalog.activeDataDirs.filter(Boolean) : [];
  const scanned = Array.isArray(catalog?.dataDirs) ? catalog.dataDirs.filter(Boolean) : [];
  const primary = catalog?.dataDir || "~/.cache/agy-pele";
  const dirs = active.length > 0 ? active : [primary];
  const shortPrimary = shortenHomePath(dirs[0]);
  const label = dirs.length > 1 ? `${shortPrimary} +${dirs.length - 1} 目录` : shortPrimary;
  const tooltipLines = [];
  if (active.length > 0) {
    tooltipLines.push(`已发现 ${active.length} 个图表目录：`, ...active.map(shortenHomePath));
  } else {
    tooltipLines.push(`默认存储目录：${shortenHomePath(primary)}`);
  }
  if (scanned.length > dirs.length) {
    tooltipLines.push("", "已扫描路径：", ...scanned.map(shortenHomePath));
  }
  return { label, title: tooltipLines.join("\n") };
}

async function enterPeleView(route = {}, { forceReloadDiagram = false } = {}) {
  try {
    const catalog = await ensurePeleCatalog(true);
    const hint = formatPeleStoreHint(catalog);
    el.peleStoreHint.textContent = hint.label;
    el.peleStoreHint.title = hint.title;

    const diagrams = catalog.diagrams || [];
    const requestedId = route.diagramId;
    let resolvedId = null;
    if (diagrams.length > 0) {
      if (requestedId && diagrams.some((d) => d.id === requestedId)) {
        resolvedId = requestedId;
      } else if (state.peleActiveDiagramId && diagrams.some((d) => d.id === state.peleActiveDiagramId)) {
        resolvedId = state.peleActiveDiagramId;
      } else {
        resolvedId = diagrams[0].id;
      }
    }

    const activeSummary = resolvedId ? diagrams.find((d) => d.id === resolvedId) || null : null;
    const alreadyRendered =
      !forceReloadDiagram &&
      state.peleActiveDiagramId === resolvedId &&
      (!resolvedId
        ? el.peleDetailStage.querySelector("#pele-empty-state") !== null
        : state.peleActiveDiagramTheme === state.theme &&
          state.peleActiveDiagram?.updatedAt === activeSummary?.updatedAt &&
          el.peleDetailStage.querySelector("#pele-svg-inner") !== null);

    state.peleActiveDiagramId = resolvedId;
    if (!resolvedId) {
      state.peleActiveDiagram = null;
    }
    renderPeleList();
    if (alreadyRendered) return;

    if (!resolvedId) {
      renderPeleEmptyView();
    } else {
      await loadPeleDiagram(resolvedId);
    }
  } catch (err) {
    el.peleDetailStage.innerHTML = `<div class="md-empty">加载 agy-pele 失败：${escapeHtml(err.message)}</div>`;
  }
}

function renderPeleList() {
  const diagrams = state.peleCatalog?.diagrams || [];
  if (diagrams.length === 0) {
    el.peleDiagramList.innerHTML =
      '<div class="muted-text" style="padding:12px 10px;font-size:12px;">暂无已备份流程图</div>';
    return;
  }

  el.peleDiagramList.innerHTML = diagrams
    .map((d) => {
      const active = d.id === state.peleActiveDiagramId ? " active" : "";
      return `
        <button class="plugin-list-item${active}" type="button" data-pele-id="${escapeHtml(d.id)}">
          <div class="plugin-list-item-top">
            <span class="plugin-list-title">${escapeHtml(d.title || d.id)}</span>
          </div>
          <span class="plugin-list-summary mono">${escapeHtml(d.diagramType || "flowchart")}</span>
        </button>`;
    })
    .join("");

  el.peleDiagramList.querySelectorAll("[data-pele-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.peleId;
      if (id) navigate(`#/pele/${encodeURIComponent(id)}`);
    });
  });
}

async function loadPeleDiagram(diagramId) {
  el.peleDetailStage.innerHTML = '<div class="plugin-detail-inner"><div class="md-empty">正在渲染 Pele SVG 图表…</div></div>';
  try {
    const d = await apiJson(
      `/api/plugins/pele/diagrams/${encodeURIComponent(diagramId)}?theme=${encodeURIComponent(state.theme)}`,
    );
    state.peleActiveDiagramId = d.id;
    state.peleActiveDiagram = d;
    state.peleActiveDiagramTheme = state.theme;
    state.peleDiagramScale = 1;
    renderPeleList();

    el.peleDetailStage.innerHTML = `
      <div class="plugin-detail-inner">
        <header class="plugin-detail-header">
          <div class="plugin-detail-meta">
            <span class="badge-chip cobalt">${escapeHtml(d.diagramType || "flowchart")}</span>
            ${d.pivotNode ? `<span class="badge-chip amber">★ PIVOT: ${escapeHtml(d.pivotNode)}</span>` : ""}
            <span class="muted-text mono" style="font-size:11.5px;">${escapeHtml(d.id)}</span>
          </div>
          <div class="plugin-detail-title-row">
            <h1 class="plugin-detail-title">${escapeHtml(d.title || d.id)}</h1>
            <button class="command-pill" type="button" id="pele-copy-mmd">
              <span>复制 Mermaid</span>
            </button>
          </div>
        </header>
        <div class="workflow-diagram-card">
          <div class="workflow-diagram-bar">
            <div class="workflow-diagram-title"><span>obsidianmd/pele 实时矢量预览</span></div>
            <div class="workflow-diagram-controls">
              <button class="bar-btn icon-only" type="button" id="pele-zoom-out" title="缩小">−</button>
              <button class="bar-btn" type="button" id="pele-zoom-fit" title="重置缩放">适应</button>
              <button class="bar-btn icon-only" type="button" id="pele-zoom-in" title="放大">+</button>
              <div class="bar-divider"></div>
              <button class="bar-btn" type="button" id="pele-toggle-mmd">Mermaid 源码</button>
            </div>
          </div>
          <div class="workflow-svg-viewport">
            <div id="pele-svg-inner" class="workflow-svg-inner">${d.svg}</div>
          </div>
          <pre id="pele-mmd-pre" class="workflow-mermaid-box hidden"><code>${escapeHtml(d.mermaid || "")}</code></pre>
        </div>
      </div>`;

    const svgInner = el.peleDetailStage.querySelector("#pele-svg-inner");
    const applyScale = (next) => {
      state.peleDiagramScale = Math.max(0.5, Math.min(2.2, next));
      if (svgInner) {
        svgInner.classList.toggle("zoomed", Math.abs(state.peleDiagramScale - 1) > 0.01);
        svgInner.style.transform =
          Math.abs(state.peleDiagramScale - 1) > 0.01
            ? `scale(${state.peleDiagramScale.toFixed(2)})`
            : "";
      }
    };
    el.peleDetailStage.querySelector("#pele-zoom-out")?.addEventListener("click", () => applyScale(state.peleDiagramScale * 0.85));
    el.peleDetailStage.querySelector("#pele-zoom-in")?.addEventListener("click", () => applyScale(state.peleDiagramScale * 1.18));
    el.peleDetailStage.querySelector("#pele-zoom-fit")?.addEventListener("click", () => applyScale(1));
    el.peleDetailStage.querySelector("#pele-toggle-mmd")?.addEventListener("click", () => {
      el.peleDetailStage.querySelector("#pele-mmd-pre")?.classList.toggle("hidden");
    });
    el.peleDetailStage.querySelector("#pele-copy-mmd")?.addEventListener("click", () => {
      void copyText(d.mermaid || "", "已复制 Mermaid 源码");
    });
  } catch (err) {
    el.peleDetailStage.innerHTML = `<div class="plugin-detail-inner"><div class="md-empty">加载图表失败：${escapeHtml(err.message)}</div></div>`;
  }
}

function renderPeleEmptyView() {
  const pele = state.peleCatalog || {};
  const displayDir = shortenHomePath(pele.dataDir || "~/.cache/agy-pele");
  el.peleDetailStage.innerHTML = `
    <div class="plugin-detail-inner">
      <div id="pele-empty-state" class="md-empty" style="text-align:left;padding:20px 22px;">
        <div style="font-weight:600;color:var(--fg);margin-bottom:6px;">尚无已备份的 Mermaid 流程图</div>
        <div>
          通过 <code>moyu pele render</code> 渲染图表或调用 <code>render_mermaid</code> 时，Mermaid 源码会自动备份至 <code>${escapeHtml(displayDir)}</code>，并实时显示在左侧画廊。
        </div>
      </div>
    </div>`;
}

/* ==========================================================================
   View 1: 检索库 Workbench (Vault List, Canvas, Popover, Right Inspector)
   ========================================================================== */

async function loadVaultList({ selectIfEmpty = false } = {}) {
  const data = await apiJson("/api/vaults");
  state.vaults = data.vaults || [];
  renderVaultList();

  if (selectIfEmpty && state.route.view === "vaults" && !state.activeSlug && state.vaults.length > 0) {
    await loadVault(state.vaults[0].slug);
  } else if (state.vaults.length === 0) {
    state.activeSlug = null;
    state.activeVault = null;
    state.activeVaultTheme = null;
    renderActiveVault();
  }
}

function renderVaultList() {
  const q = state.vaultFilter.trim().toLowerCase();
  const filtered = q
    ? state.vaults.filter(
        (v) => v.title.toLowerCase().includes(q) || v.slug.toLowerCase().includes(q),
      )
    : state.vaults;

  if (filtered.length === 0) {
    el.vaultList.innerHTML = `<div class="rail-empty">${
      state.vaults.length === 0 ? "还没有检索库，点击上方「+ 新建」开始。" : "没有匹配的检索库。"
    }</div>`;
    return;
  }

  el.vaultList.innerHTML = filtered
    .map((v) => {
      const activeClass = v.slug === state.activeSlug ? " active" : "";
      const pivotHint = v.pivotNode ? '<span class="vault-card-sub">★ 正在延伸</span>' : "";
      return `
        <button class="vault-card${activeClass}" type="button" data-slug="${escapeHtml(v.slug)}">
          <span class="vault-card-title">${escapeHtml(v.title)}</span>
          ${pivotHint}
        </button>`;
    })
    .join("");

  el.vaultList.querySelectorAll(".vault-card").forEach((card) => {
    card.addEventListener("click", () => {
      const slug = card.dataset.slug;
      if (slug && slug !== state.activeSlug) {
        navigate(`#/vault/${encodeURIComponent(slug)}`);
      }
    });
  });
}

async function loadVault(slug, options = {}) {
  if (vaultLoadController) {
    vaultLoadController.abort();
  }
  const controller = new AbortController();
  vaultLoadController = controller;
  if (state.activeSlug !== slug) {
    abortVaultLazyRequests();
  }

  const params = new URLSearchParams();
  params.set("theme", state.theme);
  params.set("lite", "1");
  if (state.focusDepth > 0 && state.focusNodeId) {
    params.set("focus", state.focusNodeId);
    params.set("depth", String(state.focusDepth));
  }

  let vault;
  try {
    vault = await apiJson(`/api/vaults/${encodeURIComponent(slug)}?${params.toString()}`, {
      signal: controller.signal,
    });
  } catch (err) {
    if (err?.name === "AbortError") return;
    throw err;
  }
  if (controller !== vaultLoadController) return;
  vaultLoadController = null;

  state.activeSlug = vault.slug;
  state.activeVault = vault;
  state.activeVaultTheme = state.theme;

  if (!options.preserveSelection) {
    const center = vault.nodes.find((n) => n.role === "center") || vault.nodes[0];
    state.selectedNodeId = center ? center.id : null;
  } else if (state.selectedNodeId && !vault.nodes.some((n) => n.id === state.selectedNodeId)) {
    state.selectedNodeId = vault.nodes[0]?.id || null;
  }

  if (!state.activeViewName && vault.views?.length > 0) {
    state.activeViewName = vault.views[0].name;
  }

  renderVaultList();
  renderActiveVault({ fit: !options.preserveTransform });
  if (vault.pivotNode) {
    void loadPivotSeed(vault.pivotNode);
  } else {
    state.pivotSeed = null;
    renderPivotsPanel();
  }
}

/* ==========================================================================
   Canvas Rendering, Decorations, Pan & Zoom
   ========================================================================== */

function setTransform(scale, tx, ty) {
  state.scale = Math.max(0.18, Math.min(4.5, scale));
  state.tx = tx;
  state.ty = ty;
  el.canvasTransform.style.transform = `translate3d(${state.tx.toFixed(1)}px, ${state.ty.toFixed(1)}px, 0) scale(${state.scale.toFixed(4)})`;
}

function fitToView() {
  const vault = state.activeVault;
  if (!vault || !vault.svg) return;
  const rect = el.canvasViewport.getBoundingClientRect();
  if (rect.width < 40 || rect.height < 40) return;

  const naturalW = Math.max(vault.svgWidth || 400, 1);
  const naturalH = Math.max(vault.svgHeight || 300, 1);
  const padTop = 44;
  const padBottom = 64;
  const padX = 36;
  const availW = Math.max(rect.width - padX * 2, 80);
  const availH = Math.max(rect.height - padTop - padBottom, 80);

  const fitScale = Math.max(0.22, Math.min(availW / naturalW, availH / naturalH, 1.25));
  const tx = (rect.width - naturalW * fitScale) / 2;
  const ty = padTop + (availH - naturalH * fitScale) / 2;
  state.userTransformed = false;
  setTransform(fitScale, tx, ty);
}

function zoomAt(factor, clientX, clientY) {
  const rect = el.canvasViewport.getBoundingClientRect();
  const px = clientX - rect.left;
  const py = clientY - rect.top;
  const nextScale = Math.max(0.18, Math.min(4.5, state.scale * factor));
  const ratio = nextScale / state.scale;
  const nextTx = px - (px - state.tx) * ratio;
  const nextTy = py - (py - state.ty) * ratio;
  state.userTransformed = true;
  setTransform(nextScale, nextTx, nextTy);
}

function extractNodeId(svgEl) {
  const dataId = svgEl.getAttribute("data-id");
  if (dataId && dataId.trim()) return dataId.trim();
  const idAttr = svgEl.getAttribute("id") || "";
  const m = idAttr.match(/^flowchart-(.+)-\d+$/);
  return m?.[1] || null;
}

function decorateSvgNodes() {
  const vault = state.activeVault;
  if (!vault) return;
  const nodeMap = new Map(vault.nodes.map((n) => [n.id, n]));
  const svgNodes = el.canvasStage.querySelectorAll(".pele-node");
  const svgNs = "http://www.w3.org/2000/svg";

  for (const g of svgNodes) {
    const id = extractNodeId(g);
    if (!id) continue;
    const node = nodeMap.get(id);
    g.classList.toggle("is-selected", id === state.selectedNodeId);
    g.classList.toggle("is-pivot", Boolean(vault.pivotNode && id === vault.pivotNode));
    if (node) {
      g.classList.toggle("status-verified", node.status === "verified");
      g.classList.toggle("status-draft", node.status === "draft");
      g.classList.toggle("role-fringe", node.role === "fringe");
    }

    g.querySelectorAll(".moyu-node-badge").forEach((b) => b.remove());

    let anchorX = 36;
    let anchorY = -20;
    const rectEl = g.querySelector("rect");
    const circleEl = g.querySelector("circle");
    if (rectEl) {
      const rx = Number(rectEl.getAttribute("x") || 0);
      const ry = Number(rectEl.getAttribute("y") || 0);
      const rw = Number(rectEl.getAttribute("width") || 80);
      anchorX = rx + rw - 4;
      anchorY = ry + 2;
    } else if (circleEl) {
      const r = Number(circleEl.getAttribute("r") || 32);
      anchorX = r * 0.7;
      anchorY = -r * 0.7;
    }

    if (vault.pivotNode === id) {
      const badge = document.createElementNS(svgNs, "g");
      badge.setAttribute("class", "moyu-node-badge");
      badge.setAttribute("transform", `translate(${anchorX.toFixed(1)}, ${anchorY.toFixed(1)})`);
      const bg = document.createElementNS(svgNs, "circle");
      bg.setAttribute("r", "9");
      bg.setAttribute("fill", "#d97706");
      bg.setAttribute("stroke", state.theme === "dark" ? "#0f1117" : "#ffffff");
      bg.setAttribute("stroke-width", "1.8");
      const star = document.createElementNS(svgNs, "text");
      star.setAttribute("text-anchor", "middle");
      star.setAttribute("y", "3.5");
      star.setAttribute("fill", "#ffffff");
      star.setAttribute("font-size", "10");
      star.setAttribute("font-weight", "700");
      star.textContent = "★";
      badge.appendChild(bg);
      badge.appendChild(star);
      g.appendChild(badge);
    } else if (node?.status === "verified") {
      const dot = document.createElementNS(svgNs, "circle");
      dot.setAttribute("class", "moyu-node-badge");
      dot.setAttribute("cx", anchorX.toFixed(1));
      dot.setAttribute("cy", anchorY.toFixed(1));
      dot.setAttribute("r", "5");
      dot.setAttribute("fill", "#16a34a");
      dot.setAttribute("stroke", state.theme === "dark" ? "#0f1117" : "#ffffff");
      dot.setAttribute("stroke-width", "1.6");
      g.appendChild(dot);
    }
  }
}

function renderActiveVault({ fit = true } = {}) {
  const vault = state.activeVault;
  if (!vault) {
    el.canvasStage.innerHTML = "";
    el.canvasEmpty.classList.remove("hidden");
    el.pivotBanner.classList.add("hidden");
    el.focusExitPill.classList.add("hidden");
    el.btnCopyMmd.disabled = true;
    el.btnUndo.disabled = true;
    el.btnUndo.classList.add("hidden");
    el.undoDivider.classList.add("hidden");
    el.reportMarkdown.innerHTML = '<div class="md-empty">请选择左侧检索库。</div>';
    el.nodeInspectorCard.innerHTML = "";
    el.evidenceList.innerHTML = "";
    return;
  }

  el.btnCopyMmd.disabled = !vault.graphMmd;

  el.canvasEmpty.classList.add("hidden");
  el.canvasStage.innerHTML = vault.svg || "";
  const svg = el.canvasStage.querySelector("svg");
  if (svg && vault.svgWidth && vault.svgHeight) {
    svg.style.width = `${vault.svgWidth}px`;
    svg.style.height = `${vault.svgHeight}px`;
    svg.style.maxWidth = "none";
  }

  decorateSvgNodes();
  if (fit) {
    requestAnimationFrame(() => fitToView());
  }

  const canUndo = Boolean(vault.canUndo);
  el.btnUndo.disabled = !canUndo;
  el.btnUndo.classList.toggle("hidden", !canUndo);
  el.undoDivider.classList.toggle("hidden", !canUndo);

  el.focusExitPill.classList.toggle("hidden", !vault.focus);

  if (vault.pivotNode) {
    const pNode = vault.nodes.find((n) => n.id === vault.pivotNode);
    const shortQ = pNode ? pNode.question.slice(0, 26) : "延伸焦点";
    el.pivotBannerText.textContent = shortQ;
    el.pivotBanner.classList.remove("hidden");
  } else {
    el.pivotBanner.classList.add("hidden");
  }

  renderReportPanel();

  renderNodeAndEvidencePanel();
  renderPivotsPanel();
}

function renderReportPanel() {
  const vault = state.activeVault;
  if (!vault) {
    el.reportMarkdown.innerHTML = '<div class="md-empty">请选择左侧检索库。</div>';
    return;
  }
  if (typeof vault.reportMd === "string") {
    el.reportMarkdown.innerHTML = renderMarkdown(vault.reportMd);
    return;
  }
  if (!vault.hasReport) {
    el.reportMarkdown.innerHTML = renderMarkdown("");
    return;
  }
  const cached = reportCache.get(vault.slug);
  if (cached && cached.updatedAt === vault.updatedAt) {
    el.reportMarkdown.innerHTML = renderMarkdown(cached.reportMd);
    return;
  }
  if (state.inspectorTab === "report") {
    void ensureActiveReportLoaded();
  } else {
    el.reportMarkdown.innerHTML = '<div class="md-empty">打开「报告」标签时按需加载全景报告。</div>';
  }
}

async function ensureActiveReportLoaded() {
  const vault = state.activeVault;
  if (!vault) return;
  if (typeof vault.reportMd === "string") {
    el.reportMarkdown.innerHTML = renderMarkdown(vault.reportMd);
    return;
  }
  if (!vault.hasReport) {
    el.reportMarkdown.innerHTML = renderMarkdown("");
    return;
  }
  const slug = vault.slug;
  const expectedUpdatedAt = vault.updatedAt;
  const cached = reportCache.get(slug);
  if (cached && cached.updatedAt === expectedUpdatedAt) {
    el.reportMarkdown.innerHTML = renderMarkdown(cached.reportMd);
    return;
  }
  if (reportLoadController) {
    reportLoadController.abort();
  }
  const controller = new AbortController();
  reportLoadController = controller;
  el.reportMarkdown.innerHTML = '<div class="md-empty"><span class="spinner"></span> 正在加载全景报告…</div>';
  try {
    const data = await apiJson(`/api/vaults/${encodeURIComponent(slug)}/report`, {
      signal: controller.signal,
    });
    if (controller !== reportLoadController) return;
    reportLoadController = null;
    const reportMd = data.reportMd || "";
    reportCache.set(slug, { updatedAt: expectedUpdatedAt, reportMd });
    if (state.activeSlug === slug) {
      el.reportMarkdown.innerHTML = renderMarkdown(reportMd);
    }
  } catch (err) {
    if (err?.name === "AbortError") return;
    if (controller === reportLoadController) reportLoadController = null;
    if (state.activeSlug === slug) {
      el.reportMarkdown.innerHTML = `<div class="md-empty">加载全景报告失败：${escapeHtml(err.message)}</div>`;
    }
  }
}

/* ==========================================================================
   Smart Viewport-Clamped Node Popover
   ========================================================================== */

function findNodeSvgEl(nodeId) {
  for (const g of el.canvasStage.querySelectorAll(".pele-node")) {
    if (extractNodeId(g) === nodeId) return g;
  }
  return null;
}

function positionPopover(anchorEl) {
  el.nodePopover.classList.remove("hidden");
  const paneRect = el.canvasPane.getBoundingClientRect();
  const nodeRect = anchorEl.getBoundingClientRect();
  const popRect = el.nodePopover.getBoundingClientRect();
  const margin = 12;
  const topSafe = 66;

  let left = nodeRect.left - paneRect.left + nodeRect.width / 2 - popRect.width / 2;
  left = Math.max(margin, Math.min(paneRect.width - popRect.width - margin, left));

  const below = nodeRect.bottom - paneRect.top + 12;
  const above = nodeRect.top - paneRect.top - popRect.height - 12;
  let top = below;
  if (below + popRect.height > paneRect.height - margin && above >= topSafe) {
    top = above;
  } else {
    top = Math.max(topSafe, Math.min(paneRect.height - popRect.height - margin, below));
  }

  el.nodePopover.style.left = `${Math.round(left)}px`;
  el.nodePopover.style.top = `${Math.round(top)}px`;
}

function setPopoverLinkMode(mode) {
  state.popoverLinkMode = mode;
  el.popBtnUp.classList.toggle("active", mode === "add-up");
  el.popBtnDown.classList.toggle("active", mode === "add-down");

  if (!mode || !state.selectedNodeId) {
    el.popLinkForm.classList.add("hidden");
    return;
  }

  el.popLinkHeading.textContent = mode === "add-up" ? "新增前置问题" : "新增衍生问题";
  el.popLinkLabel.value = "";
  el.popLinkEdge.value = "";
  el.popLinkDashed.checked = mode === "add-down";
  el.popLinkForm.classList.remove("hidden");

  const anchor = findNodeSvgEl(state.selectedNodeId);
  if (anchor) positionPopover(anchor);
  el.popLinkLabel.focus();
}

function openNodePopover(nodeId, anchorEl) {
  const vault = state.activeVault;
  if (!vault) return;
  const node = vault.nodes.find((n) => n.id === nodeId);
  if (!node) return;

  state.selectedNodeId = nodeId;
  state.downstreamExpanded = false;
  if (state.inspectorTab === "pivots") {
    const matchingView = (vault.views || []).find((v) => v.nodeId === nodeId);
    if (matchingView && matchingView.name !== state.activeViewName) {
      state.activeViewName = matchingView.name;
      renderPivotsPanel();
    }
  }
  decorateSvgNodes();
  renderNodeAndEvidencePanel();

  const labelText = node.label || node.question || "";
  el.popNodeTitle.textContent = labelText;
  el.popLabelInput.value = labelText;

  const isPivot = vault.pivotNode === node.id;
  el.popBtnPivot.textContent = isPivot ? "★ 取消新中心" : "★ 设为新中心";
  el.popBtnPivot.classList.toggle("is-active", isPivot);

  const isFocusedHere = state.focusDepth > 0 && state.focusNodeId === node.id;
  el.popBtnFocus1.textContent = isFocusedHere ? "返回全景" : "只看相关分支";

  updateHydrateButtonState();
  setPopoverLinkMode(null);
  if (anchorEl) {
    positionPopover(anchorEl);
  }
}

function closeNodePopover() {
  state.popoverLinkMode = null;
  el.nodePopover.classList.add("hidden");
  el.popLinkForm.classList.add("hidden");
  el.popBtnUp.classList.remove("active");
  el.popBtnDown.classList.remove("active");
}

function updateHydrateButtonState() {
  const busy = state.hydratingNodeId !== null;
  el.popBtnHydrate.disabled = busy;
  el.popBtnHydrate.classList.toggle("loading", busy && state.hydratingNodeId === state.selectedNodeId);
  el.popBtnHydrate.innerHTML =
    busy && state.hydratingNodeId === state.selectedNodeId
      ? '<span class="spinner"></span><span>检索中…</span>'
      : '<span class="btn-label">⚡ 检索</span>';
}

/* ==========================================================================
   Graph Mutations, Undo, Focus & Live Hydration
   ========================================================================== */

async function mutateGraph(payload, toastMsg, options = {}) {
  if (!state.activeSlug) return null;
  try {
    const updated = await apiJson(`/api/vaults/${encodeURIComponent(state.activeSlug)}/mutate`, {
      method: "POST",
      body: JSON.stringify({
        ...payload,
        focus: state.focusDepth > 0 ? state.focusNodeId : null,
        depth: state.focusDepth || 1,
        theme: state.theme,
        lite: true,
      }),
    });
    invalidateVaultLazyCaches(state.activeSlug);
    state.activeVault = updated;
    if (payload.op === "delete" && state.selectedNodeId === payload.nodeId) {
      state.selectedNodeId = updated.nodes[0]?.id || null;
      closeNodePopover();
    }
    renderActiveVault({ fit: false });
    void loadVaultList();

    if (options.openPivotTab && updated.pivotNode) {
      switchInspectorTab("pivots");
      void loadPivotSeed(updated.pivotNode);
    }

    if (toastMsg) {
      showToast(toastMsg, options.offerUndo ? { actionLabel: "撤销", onAction: () => void undoGraph() } : {});
    }
    return updated;
  } catch (err) {
    showToast(`操作失败：${err.message}`, { duration: 4200 });
    return null;
  }
}

async function undoGraph() {
  if (!state.activeSlug || !state.activeVault?.canUndo) return;
  try {
    const updated = await apiJson(`/api/vaults/${encodeURIComponent(state.activeSlug)}/undo`, {
      method: "POST",
      body: JSON.stringify({
        focus: state.focusDepth > 0 ? state.focusNodeId : null,
        depth: state.focusDepth || 1,
        theme: state.theme,
        lite: true,
      }),
    });
    invalidateVaultLazyCaches(state.activeSlug);
    state.activeVault = updated;
    closeNodePopover();
    renderActiveVault({ fit: false });
    void loadVaultList();
    showToast("已撤销上一步图谱变更");
  } catch (err) {
    showToast(`撤销失败：${err.message}`);
  }
}

async function setFocusDepth(depth, explicitNodeId = null) {
  if (!state.activeVault) return;
  if (depth === 0) {
    state.focusDepth = 0;
    state.focusNodeId = null;
  } else {
    const target =
      explicitNodeId ||
      state.selectedNodeId ||
      state.activeVault.pivotNode ||
      state.activeVault.nodes.find((n) => n.role === "center")?.id ||
      state.activeVault.nodes[0]?.id;
    if (!target) return;
    state.focusNodeId = target;
    state.focusDepth = depth;
    state.selectedNodeId = target;
  }
  closeNodePopover();
  await loadVault(state.activeSlug, { preserveSelection: true, preserveTransform: false });
}

async function hydrateNode(nodeId) {
  if (!state.activeSlug || !nodeId || state.hydratingNodeId) return;
  state.hydratingNodeId = nodeId;
  updateHydrateButtonState();
  renderNodeAndEvidencePanel();
  showToast("正在检索一手证据…", { duration: 4500 });

  try {
    const res = await apiJson(`/api/vaults/${encodeURIComponent(state.activeSlug)}/hydrate`, {
      method: "POST",
      body: JSON.stringify({
        nodeId,
        theme: state.theme,
        focus: state.focusDepth > 0 ? state.focusNodeId : null,
        depth: state.focusDepth || 1,
        lite: true,
      }),
    });
    if (res.vault) {
      invalidateVaultLazyCaches(state.activeSlug);
      state.activeVault = res.vault;
      renderActiveVault({ fit: false });
      void loadVaultList();
      switchInspectorTab("evidence");
    }
    const stat = res.hydrated?.[0];
    if (stat?.error) {
      showToast(`检索提示：${stat.error}`, { duration: 4500 });
    } else {
      showToast("已完成检索并更新证据");
    }
  } catch (err) {
    showToast(`检索失败：${err.message}`, { duration: 4200 });
  } finally {
    state.hydratingNodeId = null;
    updateHydrateButtonState();
    renderNodeAndEvidencePanel();
  }
}

/* ==========================================================================
   Right Inspector: Node Evidence & Pivot Views
   ========================================================================== */

const EVIDENCE_COLLAPSED_HEIGHT = 128;

function safeExternalUrl(raw) {
  const trimmed = String(raw || "").trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return "";
}

function extractHostname(rawUrl) {
  if (!rawUrl) return "";
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

function getNodeDotSpec(node, edge = null) {
  if (node?.role === "fringe" || edge?.dashed) {
    return { cls: "fringe", title: "延伸方向" };
  }
  const st = node?.status || "draft";
  return { cls: st, title: STATUS_LABELS[st] || st };
}

function syncEvidenceCardOverflows() {
  if (!el.panelEvidence.classList.contains("active")) return;
  if (!el.evidenceList || el.evidenceList.offsetParent === null) return;
  el.evidenceList.querySelectorAll(".evidence-card").forEach((card) => {
    const body = card.querySelector("[data-ev-body]");
    if (!body) {
      card.classList.remove("is-overflowing");
      return;
    }
    if (card.classList.contains("is-expanded")) {
      card.classList.add("is-overflowing");
      return;
    }
    const hasLongerRaw = card.dataset.hasLongerRaw === "1";
    const overflows = hasLongerRaw || body.scrollHeight > EVIDENCE_COLLAPSED_HEIGHT + 8;
    card.classList.toggle("is-overflowing", overflows);
  });
}

function getNodeEvidence(vault, node) {
  if (!vault || !node) return [];
  const idSet = new Set((node.evidence_ids || []).map((x) => String(x).toUpperCase()));
  return (vault.evidence || []).filter((ev) => {
    const eid = String(ev.evidence_id || "").toUpperCase();
    const qids = Array.isArray(ev.question_ids) ? ev.question_ids : [];
    return (eid && idSet.has(eid)) || qids.includes(node.id);
  });
}

function renderNodeAndEvidencePanel() {
  const vault = state.activeVault;
  if (!vault) return;

  const node = vault.nodes.find((n) => n.id === state.selectedNodeId) || vault.nodes[0];
  if (!node) {
    el.nodeInspectorCard.innerHTML = '<div class="muted-text">当前图谱暂无节点。</div>';
    el.evidenceList.innerHTML = "";
    return;
  }

  const incoming = (vault.edges || []).filter((e) => e.to === node.id);
  const outgoing = (vault.edges || []).filter((e) => e.from === node.id);
  const nodeById = new Map(vault.nodes.map((n) => [n.id, n]));
  const isHydrating = state.hydratingNodeId === node.id;
  const isPivot = Boolean(node.isPivot || vault.pivotNode === node.id);

  const renderConnector = () => `
    <div class="causal-connector" aria-hidden="true">
      <span class="causal-stem"></span>
      <svg class="causal-chevron" viewBox="0 0 12 7" width="12" height="7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
        <path d="M2 1.5L6 5.5L10 1.5"/>
      </svg>
    </div>`;

  const renderNeighborCard = (e, dir) => {
    const otherId = dir === "in" ? e.from : e.to;
    const other = nodeById.get(otherId);
    const title = other ? other.question : otherId;
    const isFringe = Boolean(other?.role === "fringe" || e.dashed);
    const dot = getNodeDotSpec(other, e);
    const relLabel = e.label ? e.label : dir === "in" ? "前置" : isFringe ? "延伸方向" : "推导";
    const relMuted = e.label ? "" : " is-muted";

    return `
      <button class="causal-node-card ${dir === "in" ? "is-upstream" : "is-downstream"}${isFringe ? " is-fringe" : ""}" type="button" data-jump-node="${escapeHtml(otherId)}" title="${escapeHtml(title)}">
        <div class="causal-card-eyebrow">
          <span class="causal-rel-chip${relMuted}">${escapeHtml(relLabel)}</span>
          <span class="causal-card-trail">
            <i class="causal-status-dot ${escapeHtml(dot.cls)}" title="${escapeHtml(dot.title)}"></i>
            ${dir === "out" ? '<span class="causal-hover-arrow" aria-hidden="true">→</span>' : ""}
          </span>
        </div>
        <div class="causal-card-question">${escapeHtml(title)}</div>
      </button>`;
  };

  const upstreamHtml =
    incoming.length > 0
      ? `
        <section class="causal-tier causal-tier-up" aria-label="前置由来">
          <div class="causal-tier-head">
            <span class="causal-tier-label">前置由来</span>
          </div>
          <div class="causal-grid ${incoming.length <= 2 ? "cols-1" : "cols-2"}">
            ${incoming.map((e) => renderNeighborCard(e, "in")).join("")}
          </div>
        </section>
        ${renderConnector()}`
      : "";

  const focalDot = getNodeDotSpec(node);
  const nodeReport = (vault.views || []).find((v) => v.nodeId === node.id) || null;
  const focalHtml = `
    <section class="focal-node-card${isPivot ? " is-pivot" : ""}" aria-label="当前焦点问题">
      <div class="focal-node-head">
        <div class="node-status-inline">
          <i class="status-dot ${escapeHtml(focalDot.cls)}"></i>
          <span>${escapeHtml(STATUS_LABELS[node.status] || node.status || "待检索")}</span>
          ${isPivot ? '<span class="node-pivot-inline">· ★ 延伸焦点</span>' : ""}
        </div>
        <div class="focal-node-actions">
          ${nodeReport ? `<button class="btn sm quiet" type="button" id="insp-btn-node-report" data-report-name="${escapeHtml(nodeReport.name)}">📄 节点报告</button>` : ""}
          <button class="btn sm quiet focal-hydrate-btn" type="button" id="insp-btn-hydrate" ${state.hydratingNodeId ? "disabled" : ""}>
            ${isHydrating ? '<span class="spinner"></span> 检索中' : "⚡ 检索"}
          </button>
        </div>
      </div>
      <h3 class="focal-node-question">${escapeHtml(node.question)}</h3>
      ${
        node.answer_gist
          ? `<div class="focal-gist-box">${renderInlineMarkdown(node.answer_gist)}</div>`
          : '<div class="focal-gist-empty">尚未记录结论摘要，可点击「⚡ 检索」补充一手证据。</div>'
      }
    </section>`;

  const hasOverflowDownstream = outgoing.length > 6;
  const visibleOutgoing = hasOverflowDownstream && !state.downstreamExpanded ? outgoing.slice(0, 6) : outgoing;
  const downstreamHtml =
    outgoing.length > 0
      ? `
        ${renderConnector()}
        <section class="causal-tier causal-tier-down" aria-label="下游延伸">
          <div class="causal-tier-head">
            <span class="causal-tier-label">下游延伸</span>
          </div>
          <div class="causal-grid ${outgoing.length === 1 ? "cols-1" : "cols-2"}">
            ${visibleOutgoing.map((e) => renderNeighborCard(e, "out")).join("")}
          </div>
          ${
            hasOverflowDownstream
              ? `<button class="causal-more-btn" type="button" id="btn-toggle-downstream">${
                  state.downstreamExpanded ? "收起部分延伸 ▴" : "展开其余延伸 ▾"
                }</button>`
              : ""
          }
        </section>`
      : "";

  el.nodeInspectorCard.innerHTML = `${upstreamHtml}${focalHtml}${downstreamHtml}`;

  el.nodeInspectorCard.querySelector("#insp-btn-node-report")?.addEventListener("click", (ev) => {
    const rName = ev.currentTarget.dataset.reportName;
    if (rName) {
      state.activeViewName = rName;
      switchInspectorTab("pivots");
    }
  });
  el.nodeInspectorCard.querySelector("#insp-btn-hydrate")?.addEventListener("click", () => {
    void hydrateNode(node.id);
  });
  el.nodeInspectorCard.querySelector("#btn-toggle-downstream")?.addEventListener("click", () => {
    state.downstreamExpanded = !state.downstreamExpanded;
    renderNodeAndEvidencePanel();
  });
  el.nodeInspectorCard.querySelectorAll("[data-jump-node]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.jumpNode;
      if (targetId) {
        selectNodeById(targetId, { openPopover: false });
        el.panelEvidence.scrollTo({ top: 0, behavior: "smooth" });
      }
    });
  });

  const linkedEv = getNodeEvidence(vault, node);
  const itemsToShow = state.showAllEvidence ? vault.evidence : linkedEv;
  el.evidenceSectionTitle.textContent = state.showAllEvidence ? "全部证据" : "关联证据";
  el.btnToggleAllEvidence.textContent = state.showAllEvidence ? "仅看当前节点" : "查看全部";

  if (itemsToShow.length === 0) {
    el.evidenceList.innerHTML = `<div class="md-empty">${
      state.showAllEvidence ? "当前检索库暂无入库证据。" : "该节点暂无关联证据。"
    }</div>`;
    return;
  }

  const evidencePayloadByIdx = new Map();

  el.evidenceList.innerHTML = itemsToShow
    .map((ev, idx) => {
      const rawSources = Array.isArray(ev.sources) ? ev.sources : ev.source ? [ev.source] : [];
      const seenSources = new Set();
      const sources = [];
      for (const s of rawSources) {
        const label = formatSourceLabel(s);
        const key = label.toLowerCase();
        if (label && !seenSources.has(key)) {
          seenSources.add(key);
          sources.push(label);
        }
      }

      const safeUrl = safeExternalUrl(ev.url || ev.canonical_url || "");
      const hostname = extractHostname(safeUrl);
      const isReused = Boolean(ev.reused_from_vault || ev.reused_from);

      const evId = String(ev.evidence_id || "").trim();
      const cacheKey = evId ? `${vault.slug}:${evId}` : "";
      const cachedEv = cacheKey ? evidenceCache.get(cacheKey) : null;
      const validCachedEv = cachedEv && cachedEv.updatedAt === vault.updatedAt ? cachedEv : null;

      const snippetText = String(ev.snippet || "").trim();
      const rawText = String(ev.raw_text || ev.readme || validCachedEv?.raw_text || validCachedEv?.readme || "").trim();
      const needsLazyRaw = Boolean(vault.lite && evId && ev.has_raw_text && !rawText);

      const hasDistinctLongerRaw = needsLazyRaw
        ? Boolean(ev.has_longer_raw ?? ev.has_raw_text)
        : Boolean(
            snippetText &&
              rawText &&
              (rawText.length > snippetText.length + 20 ||
                (rawText.length > snippetText.length && !rawText.startsWith(snippetText.slice(0, 48)))),
          );
      const collapsedSource = hasDistinctLongerRaw
        ? snippetText || rawText
        : rawText.length >= snippetText.length
          ? rawText
          : snippetText;
      const expandedSource = rawText ? (hasDistinctLongerRaw ? rawText : collapsedSource) : "";

      const collapsedHtml = collapsedSource ? renderEvidenceMarkdown(collapsedSource) : "";
      const expandedHtml = expandedSource
        ? hasDistinctLongerRaw
          ? renderEvidenceMarkdown(expandedSource)
          : collapsedHtml
        : "";
      if (hasDistinctLongerRaw && expandedHtml) {
        evidencePayloadByIdx.set(idx, { collapsedHtml, expandedHtml });
      } else if (needsLazyRaw) {
        evidencePayloadByIdx.set(idx, { collapsedHtml, expandedHtml: null, needsLazyRaw: true, evId });
      }

      return `
        <article class="evidence-card" data-ev-idx="${idx}" data-ev-id="${escapeHtml(evId)}" data-has-longer-raw="${hasDistinctLongerRaw ? "1" : "0"}">
          <header class="evidence-card-head">
            <div class="evidence-card-top">
              ${
                safeUrl
                  ? `<a class="evidence-title" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer"><span class="evidence-title-text">${escapeHtml(ev.title || hostname || safeUrl)}</span><span class="evidence-ext-icon" aria-hidden="true">↗</span></a>`
                  : `<span class="evidence-title"><span class="evidence-title-text">${escapeHtml(ev.title || "未命名证据")}</span></span>`
              }
            </div>
            ${
              hostname || sources.length > 0 || isReused
                ? `<div class="evidence-meta-row">
                    ${hostname ? `<span class="evidence-domain">${escapeHtml(hostname)}</span>` : ""}
                    ${
                      sources.length > 0
                        ? `<span class="evidence-sources">${sources
                            .map((s) => `<span class="source-tag">${escapeHtml(s)}</span>`)
                            .join("")}</span>`
                        : ""
                    }
                    ${isReused ? '<span class="evidence-reuse-hint">来自过往调研</span>' : ""}
                  </div>`
                : ""
            }
          </header>
          ${
            collapsedHtml
              ? `<div class="ev-body-wrap" data-ev-wrap>
                   <div class="ev-body" data-ev-body>${collapsedHtml}</div>
                   <div class="ev-body-fade" aria-hidden="true"></div>
                 </div>
                 <div class="ev-card-foot">
                   <button class="ev-expand-btn" type="button" data-expand-evidence aria-expanded="false">
                     <span data-expand-label>展开全文</span>
                   </button>
                 </div>`
              : ""
          }
        </article>`;
    })
    .join("");

  el.evidenceList.querySelectorAll("[data-expand-evidence]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const card = btn.closest(".evidence-card");
      if (!card) return;
      const idx = Number(card.dataset.evIdx);
      const evId = String(card.dataset.evId || "").trim();
      const body = card.querySelector("[data-ev-body]");
      const labelEl = btn.querySelector("[data-expand-label]");
      const entry = evidencePayloadByIdx.get(idx);

      if (card.classList.contains("is-expanded")) {
        card.classList.remove("is-expanded");
        if (entry?.collapsedHtml && body) {
          body.innerHTML = entry.collapsedHtml;
        }
        btn.setAttribute("aria-expanded", "false");
        if (labelEl) labelEl.textContent = "展开全文";
        return;
      }

      if (entry?.needsLazyRaw && !entry.expandedHtml && evId) {
        const slug = vault.slug;
        const expectedUpdatedAt = vault.updatedAt;
        const prevCtrl = evidenceLoadControllers.get(evId);
        if (prevCtrl) prevCtrl.abort();
        const controller = new AbortController();
        evidenceLoadControllers.set(evId, controller);

        btn.disabled = true;
        if (labelEl) labelEl.textContent = "加载原文…";
        try {
          const full = await apiJson(
            `/api/vaults/${encodeURIComponent(slug)}/evidence/${encodeURIComponent(evId)}`,
            { signal: controller.signal },
          );
          if (evidenceLoadControllers.get(evId) === controller) {
            evidenceLoadControllers.delete(evId);
          }
          const fullText = String(full.raw_text || full.readme || full.snippet || "").trim();
          evidenceCache.set(`${slug}:${evId}`, {
            updatedAt: expectedUpdatedAt,
            raw_text: full.raw_text || "",
            readme: full.readme || "",
            snippet: full.snippet || "",
          });
          if (!card.isConnected || state.activeSlug !== slug) return;
          const expandedHtml = fullText ? renderEvidenceMarkdown(fullText) : entry.collapsedHtml;
          evidencePayloadByIdx.set(idx, {
            collapsedHtml: entry.collapsedHtml,
            expandedHtml,
            needsLazyRaw: false,
            evId,
          });
          if (body && expandedHtml) body.innerHTML = expandedHtml;
          card.classList.add("is-expanded");
          btn.setAttribute("aria-expanded", "true");
          if (labelEl) labelEl.textContent = "收起";
        } catch (err) {
          if (err?.name === "AbortError") return;
          if (evidenceLoadControllers.get(evId) === controller) {
            evidenceLoadControllers.delete(evId);
          }
          if (labelEl) labelEl.textContent = "展开全文";
          showToast(`加载原文失败：${err.message}`);
        } finally {
          btn.disabled = false;
        }
        return;
      }

      card.classList.add("is-expanded");
      if (entry?.expandedHtml && body) {
        body.innerHTML = entry.expandedHtml;
      }
      btn.setAttribute("aria-expanded", "true");
      if (labelEl) labelEl.textContent = "收起";
    });
  });

  requestAnimationFrame(() => syncEvidenceCardOverflows());
}

async function loadPivotSeed(nodeId) {
  if (!state.activeSlug) return;
  try {
    const seed = await apiJson(`/api/vaults/${encodeURIComponent(state.activeSlug)}/pivot-seed`, {
      method: "POST",
      body: JSON.stringify({ nodeId }),
    });
    state.pivotSeed = seed;
    renderPivotsPanel();
  } catch {
    state.pivotSeed = null;
    renderPivotsPanel();
  }
}

function renderPivotsPanel() {
  const vault = state.activeVault;
  if (!vault) return;

  const pivotHistory = Array.isArray(vault.pivotHistory) ? vault.pivotHistory : [];
  const nodeById = new Map((vault.nodes || []).map((n) => [n.id, n]));
  const historyHtml =
    pivotHistory.length > 0
      ? `<div class="pivot-history-strip">
          <div class="muted-text" style="font-size:11.5px;margin-bottom:6px;">已归档延伸方向</div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;">
            ${pivotHistory
              .map((ph) => {
                const n = nodeById.get(ph.pivot_node);
                const label = n ? n.question.slice(0, 24) : ph.pivot_node || "延伸专题";
                return `<span class="source-tag">${escapeHtml(label)}</span>`;
              })
              .join("")}
          </div>
        </div>`
      : "";

  if (state.pivotSeed && state.pivotSeed.focal_node) {
    const focal = state.pivotSeed.focal_node;
    el.pivotSeedBox.innerHTML = `
      <div class="node-insp-head">
        <span class="node-pivot-inline">★ 当前延伸焦点</span>
        <div style="display:flex;gap:6px;">
          <button class="btn sm quiet" type="button" id="btn-copy-pivot-cmd">复制命令</button>
          <button class="btn btn-primary sm" type="button" id="btn-copy-pivot-prompt">复制提示词</button>
        </div>
      </div>
      <div style="font-weight:600;font-size:14px;line-height:1.45;">${escapeHtml(focal.question)}</div>
      <div class="seed-cmd-box">
        <code class="seed-cmd-code">${escapeHtml(state.pivotSeed.cliCommand || "")}</code>
      </div>
      ${historyHtml}
    `;
    el.pivotSeedBox.querySelector("#btn-copy-pivot-cmd")?.addEventListener("click", () => {
      void copyText(state.pivotSeed.cliCommand || "", "已复制延伸命令");
    });
    el.pivotSeedBox.querySelector("#btn-copy-pivot-prompt")?.addEventListener("click", () => {
      void copyText(state.pivotSeed.promptTemplate || "", "已复制延伸提示词");
    });
  } else {
    el.pivotSeedBox.innerHTML = `
      <div class="muted-text">
        点击画布中的任意节点并选择 <strong>★ 设为新中心</strong>，即可围绕该问题展开延伸专题。
      </div>
      ${historyHtml}`;
  }

  const views = vault.views || [];
  if (views.length === 0) {
    el.pivotViewsBar.innerHTML = "";
    el.pivotViewMarkdown.innerHTML = '<div class="md-empty">当前检索库暂无延伸专题报告。</div>';
    return;
  }

  if (!views.some((v) => v.name === state.activeViewName)) {
    state.activeViewName = views[0].name;
  }

  el.pivotViewsBar.innerHTML = views
    .map(
      (v) =>
        `<button class="view-pill-btn${v.name === state.activeViewName ? " active" : ""}" type="button" data-view-name="${escapeHtml(v.name)}">${escapeHtml(v.title)}</button>`,
    )
    .join("");

  el.pivotViewsBar.querySelectorAll(".view-pill-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeViewName = btn.dataset.viewName;
      renderPivotsPanel();
    });
  });

  const activeView = views.find((v) => v.name === state.activeViewName) || views[0];
  if (typeof activeView.content === "string") {
    el.pivotViewMarkdown.innerHTML = renderMarkdown(activeView.content);
    return;
  }
  const cacheKey = `${vault.slug}:${activeView.nodeId}`;
  const cachedView = viewCache.get(cacheKey);
  if (cachedView && cachedView.updatedAt === vault.updatedAt) {
    el.pivotViewMarkdown.innerHTML = renderMarkdown(cachedView.content);
    return;
  }
  if (state.inspectorTab === "pivots") {
    void ensureActiveViewLoaded(activeView);
  } else {
    el.pivotViewMarkdown.innerHTML = '<div class="md-empty">切换至「延伸专题」或点击节点报告后按需加载。</div>';
  }
}

async function ensureActiveViewLoaded(viewObj = null) {
  const vault = state.activeVault;
  if (!vault) return;
  const views = vault.views || [];
  const activeView = viewObj || views.find((v) => v.name === state.activeViewName) || views[0];
  if (!activeView) {
    el.pivotViewMarkdown.innerHTML = '<div class="md-empty">当前检索库暂无延伸专题报告。</div>';
    return;
  }
  if (typeof activeView.content === "string") {
    el.pivotViewMarkdown.innerHTML = renderMarkdown(activeView.content);
    return;
  }
  const slug = vault.slug;
  const nodeId = activeView.nodeId;
  const expectedUpdatedAt = vault.updatedAt;
  const cacheKey = `${slug}:${nodeId}`;
  const cached = viewCache.get(cacheKey);
  if (cached && cached.updatedAt === expectedUpdatedAt) {
    el.pivotViewMarkdown.innerHTML = renderMarkdown(cached.content);
    return;
  }
  if (viewLoadController) {
    viewLoadController.abort();
  }
  const controller = new AbortController();
  viewLoadController = controller;
  el.pivotViewMarkdown.innerHTML = '<div class="md-empty"><span class="spinner"></span> 正在加载节点报告…</div>';
  try {
    const data = await apiJson(
      `/api/vaults/${encodeURIComponent(slug)}/reports/${encodeURIComponent(nodeId)}`,
      { signal: controller.signal },
    );
    if (controller !== viewLoadController) return;
    viewLoadController = null;
    const content = data.content || "";
    viewCache.set(cacheKey, {
      updatedAt: expectedUpdatedAt,
      content,
      title: data.title || activeView.title,
      relPath: data.relPath || activeView.relPath,
    });
    if (state.activeSlug === slug && state.activeViewName === activeView.name) {
      el.pivotViewMarkdown.innerHTML = renderMarkdown(content);
    }
  } catch (err) {
    if (err?.name === "AbortError") return;
    if (controller === viewLoadController) viewLoadController = null;
    if (state.activeSlug === slug && state.activeViewName === activeView.name) {
      el.pivotViewMarkdown.innerHTML = `<div class="md-empty">加载节点报告失败：${escapeHtml(err.message)}</div>`;
    }
  }
}

function selectNodeById(nodeId, { openPopover = false } = {}) {
  state.selectedNodeId = nodeId;
  state.downstreamExpanded = false;
  if (state.inspectorTab === "pivots" && state.activeVault) {
    const matchingView = (state.activeVault.views || []).find((v) => v.nodeId === nodeId);
    if (matchingView && matchingView.name !== state.activeViewName) {
      state.activeViewName = matchingView.name;
      renderPivotsPanel();
    }
  }
  decorateSvgNodes();
  renderNodeAndEvidencePanel();
  const svgEl = findNodeSvgEl(nodeId);
  if (openPopover && svgEl) {
    openNodePopover(nodeId, svgEl);
  }
}

/* ==========================================================================
   ⌘K Unified Search Palette (检索库 + pstack + Pele)
   ========================================================================== */

let searchDebounce = null;

function isFocusItem(item) {
  if (!item || typeof item !== "object") return false;
  const pluginId = String(item.pluginId || "").trim().toLowerCase();
  const kind = String(item.kind || "").trim().toLowerCase();
  const name = String(item.name || item.id || "").trim().toLowerCase();
  return pluginId === "focus" || kind === "focus" || name === "focus";
}

function openSearchPalette() {
  state.paletteOpen = true;
  el.searchModal.classList.remove("hidden");
  el.paletteInput.value = "";
  state.paletteResults = [];
  state.paletteIndex = 0;
  el.paletteResults.innerHTML =
    '<div class="palette-empty">输入关键词同时搜索检索库、Playbooks / 技能与 Pele 流程图，使用 ↑ ↓ 选择，Enter 跳转。</div>';
  el.paletteInput.focus();
  void ensurePstackCatalog().catch(() => {});
  void ensurePeleCatalog().catch(() => {});
}

function closeSearchPalette() {
  state.paletteOpen = false;
  el.searchModal.classList.add("hidden");
}

function matchCatalogItems(query) {
  const catalog = state.pstackCatalog;
  if (!catalog) return [];
  const q = query.toLowerCase();
  const hits = [];
  const scan = (arr, kind) => {
    for (const item of arr || []) {
      const hay = `${item.name} ${item.title || ""} ${item.titleEn || ""} ${item.summary || ""}`.toLowerCase();
      if (!hay.includes(q)) continue;
      const score = item.name.toLowerCase().includes(q) ? 2 : 1;
      hits.push({
        type: "plugin-item",
        kind,
        name: item.name,
        title: `${item.title || item.name}`,
        vaultTitle: `pstack · ${item.name}`,
        snippet: item.summary || "",
        score,
      });
    }
  };
  scan(catalog.playbooks, "playbook");
  scan(catalog.skills, "skill");
  scan(catalog.principles, "principle");
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, 10);
}

function matchPeleDiagrams(query) {
  const catalog = state.peleCatalog;
  if (!catalog) return [];
  const q = query.toLowerCase();
  const hits = [];
  for (const d of catalog.diagrams || []) {
    const title = d.title || d.id || "";
    const hay = `${title} ${d.id || ""} ${d.diagramType || ""}`.toLowerCase();
    if (!hay.includes(q)) continue;
    const score = title.toLowerCase().includes(q) ? 2 : 1;
    hits.push({
      type: "pele-diagram",
      kind: "diagram",
      diagramId: d.id,
      title,
      vaultTitle: `pele · ${d.diagramType || "flowchart"}`,
      snippet: d.id,
      score,
    });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, 6);
}

async function runPaletteSearch(query) {
  const trimmed = query.trim();
  if (!trimmed) {
    state.paletteResults = [];
    el.paletteResults.innerHTML =
      '<div class="palette-empty">输入关键词同时搜索检索库、Playbooks / 技能与 Pele 流程图，使用 ↑ ↓ 选择，Enter 跳转。</div>';
    return;
  }
  try {
    const [vaultData] = await Promise.all([
      apiJson(`/api/search?q=${encodeURIComponent(trimmed)}`),
      ensurePstackCatalog().catch(() => null),
      ensurePeleCatalog().catch(() => null),
    ]);
    const vaultHits = (vaultData.results || []).map((r) => ({ ...r, type: "vault-hit" }));
    const pluginHits = matchCatalogItems(trimmed);
    const peleHits = matchPeleDiagrams(trimmed);
    state.paletteResults = [...pluginHits.slice(0, 6), ...peleHits.slice(0, 4), ...vaultHits].filter(
      (item) => !isFocusItem(item),
    );
    state.paletteIndex = 0;
    renderPaletteResults();
  } catch (err) {
    el.paletteResults.innerHTML = `<div class="palette-empty">检索出错：${escapeHtml(err.message)}</div>`;
  }
}

function renderPaletteResults() {
  if (state.paletteResults.length === 0) {
    el.paletteResults.innerHTML = '<div class="palette-empty">没有找到匹配的检索库条目、Playbook 或流程图。</div>';
    return;
  }
  const kindBadge = {
    playbook: '<span class="badge-chip amber">Playbook</span>',
    skill: '<span class="badge-chip cobalt">Skill</span>',
    principle: '<span class="badge-chip neutral">Principle</span>',
    diagram: '<span class="badge-chip violet">流程图</span>',
    node: '<span class="badge-chip cobalt">问题节点</span>',
    evidence: '<span class="badge-chip emerald">一手证据</span>',
    report: '<span class="badge-chip violet">全景报告</span>',
  };
  el.paletteResults.innerHTML = state.paletteResults
    .map((item, idx) => {
      const sel = idx === state.paletteIndex ? " selected" : "";
      return `
        <button class="palette-item${sel}" type="button" data-idx="${idx}">
          <div class="palette-item-top">
            <span class="palette-item-title">${escapeHtml(item.title)}</span>
            <div style="display:flex;gap:5px;align-items:center;flex-shrink:0;">
              <span class="muted-pill">${escapeHtml(item.vaultTitle || "")}</span>
              ${kindBadge[item.kind] || ""}
            </div>
          </div>
          <div class="palette-item-snippet">${escapeHtml(item.snippet || "")}</div>
        </button>`;
    })
    .join("");

  el.paletteResults.querySelectorAll(".palette-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.idx);
      void jumpToSearchResult(state.paletteResults[idx]);
    });
  });
}

async function jumpToSearchResult(item) {
  if (!item) return;
  closeSearchPalette();
  if (item.type === "plugin-item") {
    navigate(`#/plugin/pstack/${encodeURIComponent(item.kind)}/${encodeURIComponent(item.name)}`);
    return;
  }
  if (item.type === "pele-diagram") {
    navigate(`#/pele/${encodeURIComponent(item.diagramId)}`);
    return;
  }

  state.focusDepth = 0;
  state.focusNodeId = null;
  navigate(`#/vault/${encodeURIComponent(item.slug)}`);
  if (state.activeSlug !== item.slug) {
    await loadVault(item.slug);
  }
  if (item.kind === "report") {
    switchInspectorTab("report");
  } else if (item.nodeId) {
    selectNodeById(item.nodeId, { openPopover: false });
    state.showAllEvidence = false;
    switchInspectorTab("evidence");
  } else if (item.kind === "evidence") {
    state.showAllEvidence = true;
    renderNodeAndEvidencePanel();
    switchInspectorTab("evidence");
  }
}

/* ==========================================================================
   SSE Live File Sync
   ========================================================================== */

let sseSource = null;
let sseRefreshTimer = null;
let ssePeleRefreshTimer = null;

function connectSSE() {
  if (sseSource) sseSource.close();
  el.ssePill.className = "sse-status connecting";
  el.ssePill.title = "正在连接实时同步…";

  sseSource = new EventSource("/api/events");
  sseSource.onopen = () => {
    el.ssePill.className = "sse-status live";
    el.ssePill.title = "实时同步已连接";
  };
  sseSource.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === "vault-changed") {
        invalidateVaultLazyCaches(msg.slug || null);
        if (sseRefreshTimer) clearTimeout(sseRefreshTimer);
        sseRefreshTimer = setTimeout(async () => {
          await loadVaultList();
          if (state.route.view === "vaults" && state.activeSlug && (!msg.slug || msg.slug === state.activeSlug)) {
            await loadVault(state.activeSlug, { preserveSelection: true, preserveTransform: true });
          }
        }, 160);
      } else if (msg.type === "pele-changed") {
        state.peleCatalog = null;
        if (ssePeleRefreshTimer) clearTimeout(ssePeleRefreshTimer);
        ssePeleRefreshTimer = setTimeout(async () => {
          if (state.route.view === "pele") {
            await enterPeleView(state.route, { forceReloadDiagram: true });
          }
        }, 160);
      } else if (msg.type === "ui-preferences-changed" && msg.preferences) {
        applyUiPrefs(msg.preferences, { broadcast: true });
        renderSettingsUiCard();
      }
    } catch {
      // ignore malformed SSE event
    }
  };
  sseSource.onerror = () => {
    el.ssePill.className = "sse-status connecting";
    el.ssePill.title = "实时同步重连中…";
  };
}

/* ==========================================================================
   Event Wiring (Canvas, Resizer, Routing, Modals, Keyboard)
   ========================================================================== */

function setupCanvasInteractions() {
  let pointerDown = false;
  let dragging = false;
  let startX = 0;
  let startY = 0;
  let startTx = 0;
  let startTy = 0;

  el.canvasViewport.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    if (ev.target.closest(".node-popover")) return;
    pointerDown = true;
    dragging = false;
    startX = ev.clientX;
    startY = ev.clientY;
    startTx = state.tx;
    startTy = state.ty;
  });

  window.addEventListener("pointermove", (ev) => {
    if (!pointerDown) return;
    const dx = ev.clientX - startX;
    const dy = ev.clientY - startY;
    if (!dragging && Math.hypot(dx, dy) > 5) {
      dragging = true;
      el.canvasViewport.classList.add("dragging");
      closeNodePopover();
    }
    if (dragging) {
      state.userTransformed = true;
      setTransform(state.scale, startTx + dx, startTy + dy);
    }
  });

  window.addEventListener("pointerup", (ev) => {
    if (!pointerDown) return;
    const wasDragging = dragging;
    pointerDown = false;
    dragging = false;
    el.canvasViewport.classList.remove("dragging");
    if (wasDragging) return;

    const nodeEl = ev.target instanceof Element ? ev.target.closest(".pele-node") : null;
    if (nodeEl && el.canvasStage.contains(nodeEl)) {
      const nodeId = extractNodeId(nodeEl);
      if (nodeId) {
        openNodePopover(nodeId, nodeEl);
        return;
      }
    }
    if (ev.target instanceof Element && el.canvasViewport.contains(ev.target)) {
      closeNodePopover();
    }
  });

  el.canvasViewport.addEventListener(
    "wheel",
    (ev) => {
      ev.preventDefault();
      const factor = ev.deltaY < 0 ? 1.12 : 0.89;
      zoomAt(factor, ev.clientX, ev.clientY);
      if (!el.nodePopover.classList.contains("hidden") && state.selectedNodeId) {
        const anchor = findNodeSvgEl(state.selectedNodeId);
        if (anchor) positionPopover(anchor);
      }
    },
    { passive: false },
  );

  el.canvasViewport.addEventListener("dblclick", (ev) => {
    if (ev.target instanceof Element && ev.target.closest(".pele-node")) return;
    fitToView();
  });
}

function setupRightResizer() {
  let resizing = false;
  let startX = 0;
  let startW = 0;

  el.rightResizer.addEventListener("pointerdown", (ev) => {
    resizing = true;
    startX = ev.clientX;
    startW = el.rightInspector.getBoundingClientRect().width;
    el.rightResizer.classList.add("dragging");
    document.body.style.cursor = "col-resize";
    ev.preventDefault();
  });

  window.addEventListener("pointermove", (ev) => {
    if (!resizing) return;
    const delta = startX - ev.clientX;
    const nextW = Math.max(320, Math.min(760, startW + delta));
    el.rightInspector.style.width = `${Math.round(nextW)}px`;
  });

  window.addEventListener("pointerup", () => {
    if (!resizing) return;
    resizing = false;
    el.rightResizer.classList.remove("dragging");
    document.body.style.cursor = "";
    requestAnimationFrame(() => syncEvidenceCardOverflows());
  });
}

function setupEvents() {
  // Left sidebar navigation & utility controls
  el.btnBrandHome.addEventListener("click", () => {
    navigate(state.activeSlug ? `#/vault/${encodeURIComponent(state.activeSlug)}` : "#/vault");
  });
  el.navTabVaults.addEventListener("click", () => {
    navigate(state.activeSlug ? `#/vault/${encodeURIComponent(state.activeSlug)}` : "#/vault");
  });
  el.navTabPstack.addEventListener("click", () => navigate("#/pstack"));
  el.navTabPele.addEventListener("click", () => {
    navigate(state.peleActiveDiagramId ? `#/pele/${encodeURIComponent(state.peleActiveDiagramId)}` : "#/pele");
  });
  el.btnOpenSettings.addEventListener("click", () => navigate("#/settings"));

  el.btnTheme.addEventListener("click", () => {
    applyTheme(state.theme === "dark" ? "paper" : "dark", true);
  });

  el.btnOpenSearch.addEventListener("click", openSearchPalette);

  // Hash navigation
  window.addEventListener("hashchange", () => {
    void applyRoute(parseRouteFromHash(window.location.hash));
  });

  // Embedded pstack Studio lifecycle & cross-frame bridge
  el.pstackStudioFrame?.addEventListener("load", () => {
    if (!el.pstackStudioFrame.getAttribute("src")) return;
    state.pstackStudioLoaded = true;
    syncPstackStudioTheme();
    syncPstackStudioUiPrefs();
    if (state.pstackStudioPendingNav) {
      const pending = state.pstackStudioPendingNav;
      state.pstackStudioPendingNav = null;
      postToPstackStudio(pending);
    }
  });

  window.addEventListener("message", (ev) => {
    if (ev.origin !== window.location.origin) return;
    if (ev.data?.type === "moyu-open-search") {
      openSearchPalette();
    } else if (ev.data?.type === "moyu-ui-prefs" && ev.data.preferences) {
      applyUiPrefs(ev.data.preferences, { broadcast: false });
      if (uiPrefsChannel) {
        try {
          uiPrefsChannel.postMessage({ type: "moyu-ui-prefs", preferences: state.uiPrefs });
        } catch {
          // ignore
        }
      }
      renderSettingsUiCard();
    }
  });

  if (uiPrefsChannel) {
    uiPrefsChannel.onmessage = (ev) => {
      if (ev.data?.type === "moyu-ui-prefs" && ev.data.preferences) {
        applyUiPrefs(ev.data.preferences, { broadcast: false });
        syncPstackStudioUiPrefs();
        renderSettingsUiCard();
      }
    };
  }

  window.addEventListener("storage", (ev) => {
    if (ev.key === UI_PREFS_STORAGE_KEY && ev.newValue) {
      try {
        applyUiPrefs(JSON.parse(ev.newValue), { broadcast: false });
        syncPstackStudioUiPrefs();
        renderSettingsUiCard();
      } catch {
        // ignore invalid json
      }
    }
  });

  // Provider Config Modal
  el.btnCloseProviderModal.addEventListener("click", closeProviderModal);
  el.providerModal.addEventListener("click", (ev) => {
    if (ev.target === el.providerModal) closeProviderModal();
  });
  el.btnToggleSecret.addEventListener("click", () => {
    el.providerKeyInput.type = el.providerKeyInput.type === "password" ? "text" : "password";
  });
  el.providerConfigForm.addEventListener("submit", handleSaveProviderConfig);
  el.btnProviderClear.addEventListener("click", () => void handleClearProviderConfig());
  el.btnProviderTest.addEventListener("click", () => void handleTestProviderConnectivity());

  // Vault filter
  el.vaultFilter.addEventListener("input", () => {
    state.vaultFilter = el.vaultFilter.value;
    renderVaultList();
  });

  // Canvas floating controls
  el.focusExitPill.addEventListener("click", () => void setFocusDepth(0));
  el.btnZoomOut.addEventListener("click", () => {
    const r = el.canvasViewport.getBoundingClientRect();
    zoomAt(0.84, r.left + r.width / 2, r.top + r.height / 2);
  });
  el.btnZoomIn.addEventListener("click", () => {
    const r = el.canvasViewport.getBoundingClientRect();
    zoomAt(1.18, r.left + r.width / 2, r.top + r.height / 2);
  });
  el.btnZoomFit.addEventListener("click", () => fitToView());

  let copyMmdTimer = null;
  el.btnCopyMmd.addEventListener("click", async () => {
    const mmd = state.activeVault?.graphMmd;
    if (!mmd) {
      showToast("当前检索库暂无可复制的 graph.mmd");
      return;
    }
    await copyText(mmd, "已复制 graph.mmd 到剪贴板");
    el.btnCopyMmd.innerHTML = ICON_CHECK_MMD;
    el.btnCopyMmd.classList.add("is-copied");
    if (copyMmdTimer) clearTimeout(copyMmdTimer);
    copyMmdTimer = setTimeout(() => {
      el.btnCopyMmd.innerHTML = ICON_COPY_MMD;
      el.btnCopyMmd.classList.remove("is-copied");
      copyMmdTimer = null;
    }, 1800);
  });

  el.btnUndo.addEventListener("click", () => void undoGraph());

  el.pivotBanner.addEventListener("click", () => {
    switchInspectorTab("pivots");
    if (state.activeVault?.pivotNode) {
      void loadPivotSeed(state.activeVault.pivotNode);
    }
  });

  // Popover actions
  el.popClose.addEventListener("click", closeNodePopover);

  el.popEditForm.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const label = el.popLabelInput.value.trim();
    if (!state.selectedNodeId || !label) return;
    await mutateGraph({ op: "update", nodeId: state.selectedNodeId, label }, "已更新节点");
    closeNodePopover();
  });

  el.popBtnUp.addEventListener("click", () => {
    setPopoverLinkMode(state.popoverLinkMode === "add-up" ? null : "add-up");
  });

  el.popBtnDown.addEventListener("click", () => {
    setPopoverLinkMode(state.popoverLinkMode === "add-down" ? null : "add-down");
  });

  el.popLinkCancel.addEventListener("click", () => setPopoverLinkMode(null));

  el.popLinkForm.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const label = el.popLinkLabel.value.trim();
    if (!state.selectedNodeId || !state.popoverLinkMode || !label) return;
    const op = state.popoverLinkMode;
    await mutateGraph(
      {
        op,
        nodeId: state.selectedNodeId,
        label,
        edgeLabel: el.popLinkEdge.value.trim(),
        dashed: el.popLinkDashed.checked,
      },
      op === "add-up" ? "已添加前置问题" : "已添加衍生问题",
    );
    closeNodePopover();
  });

  el.popBtnPivot.addEventListener("click", async () => {
    if (!state.selectedNodeId) return;
    const wasPivot = state.activeVault?.pivotNode === state.selectedNodeId;
    await mutateGraph(
      { op: "pivot", nodeId: state.selectedNodeId },
      wasPivot ? "已取消延伸中心" : "已设为延伸新中心",
      { openPivotTab: !wasPivot },
    );
    closeNodePopover();
  });

  el.popBtnHydrate.addEventListener("click", () => {
    if (state.selectedNodeId) void hydrateNode(state.selectedNodeId);
  });

  el.popBtnFocus1.addEventListener("click", () => {
    if (!state.selectedNodeId) return;
    const isFocusedHere = state.focusDepth > 0 && state.focusNodeId === state.selectedNodeId;
    void setFocusDepth(isFocusedHere ? 0 : 1, state.selectedNodeId);
  });

  el.popBtnDelete.addEventListener("click", async () => {
    if (!state.selectedNodeId) return;
    const id = state.selectedNodeId;
    await mutateGraph({ op: "delete", nodeId: id }, "已删除节点", { offerUndo: true });
  });

  // Inspector tabs & controls
  el.inspTabs.forEach((tab) => {
    tab.addEventListener("click", () => switchInspectorTab(tab.dataset.tab));
  });

  el.btnToggleAllEvidence.addEventListener("click", () => {
    state.showAllEvidence = !state.showAllEvidence;
    renderNodeAndEvidencePanel();
  });

  // ⌘K Search palette
  el.searchModal.addEventListener("click", (ev) => {
    if (ev.target === el.searchModal) closeSearchPalette();
  });

  el.paletteInput.addEventListener("input", () => {
    if (searchDebounce) clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => void runPaletteSearch(el.paletteInput.value), 120);
  });

  el.paletteInput.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      if (state.paletteResults.length > 0) {
        state.paletteIndex = (state.paletteIndex + 1) % state.paletteResults.length;
        renderPaletteResults();
      }
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      if (state.paletteResults.length > 0) {
        state.paletteIndex = (state.paletteIndex - 1 + state.paletteResults.length) % state.paletteResults.length;
        renderPaletteResults();
      }
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      if (state.paletteResults[state.paletteIndex]) {
        void jumpToSearchResult(state.paletteResults[state.paletteIndex]);
      }
    } else if (ev.key === "Escape") {
      closeSearchPalette();
    }
  });

  // New Vault Modal
  const openNewModal = () => {
    el.newVaultTitle.value = "";
    el.newVaultSlug.value = "";
    el.newVaultSlug.dataset.touched = "";
    el.newVaultMermaid.value = DEFAULT_NEW_MERMAID;
    el.newVaultError.classList.add("hidden");
    el.newVaultModal.classList.remove("hidden");
    el.newVaultTitle.focus();
  };
  const closeNewModal = () => el.newVaultModal.classList.add("hidden");

  el.btnNewVault.addEventListener("click", openNewModal);
  el.btnEmptyNew.addEventListener("click", openNewModal);
  el.btnCloseNewModal.addEventListener("click", closeNewModal);
  el.btnCancelNewModal.addEventListener("click", closeNewModal);
  el.newVaultModal.addEventListener("click", (ev) => {
    if (ev.target === el.newVaultModal) closeNewModal();
  });

  el.newVaultTitle.addEventListener("input", () => {
    if (!el.newVaultSlug.dataset.touched) {
      const ascii = el.newVaultTitle.value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48);
      if (ascii) el.newVaultSlug.value = ascii;
    }
  });
  el.newVaultSlug.addEventListener("input", () => {
    el.newVaultSlug.dataset.touched = el.newVaultSlug.value ? "1" : "";
  });

  el.newVaultForm.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    el.newVaultError.classList.add("hidden");
    try {
      const created = await apiJson("/api/vaults", {
        method: "POST",
        body: JSON.stringify({
          title: el.newVaultTitle.value.trim(),
          slug: el.newVaultSlug.value.trim(),
          mermaid: el.newVaultMermaid.value,
          theme: state.theme,
        }),
      });
      closeNewModal();
      state.focusDepth = 0;
      state.focusNodeId = null;
      await loadVaultList();
      state.activeSlug = created.slug;
      state.activeVault = created;
      state.selectedNodeId = created.nodes[0]?.id || null;
      navigate(`#/vault/${encodeURIComponent(created.slug)}`);
      renderVaultList();
      renderActiveVault({ fit: true });
      showToast(`已创建检索库「${created.title}」`);
    } catch (err) {
      el.newVaultError.textContent = err.message;
      el.newVaultError.classList.remove("hidden");
    }
  });

  window.addEventListener("moyu:display-changed", (ev) => {
    const norm = normalizeDesktopDisplayPayload(ev?.detail);
    if (norm) {
      state.desktopDisplay = norm;
      renderSettingsUiCard();
    }
  });

  if (window.__TAURI__?.event?.listen) {
    window.__TAURI__.event
      .listen("ball:display-changed", (ev) => {
        const norm = normalizeDesktopDisplayPayload(ev?.payload);
        if (norm) {
          state.desktopDisplay = norm;
          renderSettingsUiCard();
        }
      })
      .catch(() => {});
  }

  // Global keyboard shortcuts
  window.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
      ev.preventDefault();
      if (state.paletteOpen) closeSearchPalette();
      else openSearchPalette();
      return;
    }
    if (ev.key === "Escape") {
      if (state.paletteOpen) closeSearchPalette();
      else if (!el.providerModal.classList.contains("hidden")) closeProviderModal();
      else if (!el.newVaultModal.classList.contains("hidden")) closeNewModal();
      else closeNodePopover();
      return;
    }
    const inEditable =
      document.activeElement &&
      (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName) ||
        document.activeElement.isContentEditable);
    if (!inEditable && hasDesktopTauriBridge() && (ev.metaKey || ev.ctrlKey)) {
      if (ev.key === "=" || ev.key === "+") {
        ev.preventDefault();
        void setDesktopDisplayScale({ delta: 0.1 });
        return;
      }
      if (ev.key === "-") {
        ev.preventDefault();
        void setDesktopDisplayScale({ delta: -0.1 });
        return;
      }
      if (ev.key === "0") {
        ev.preventDefault();
        void setDesktopDisplayScale({ uiScale: null });
        return;
      }
    }
    if (!inEditable && (ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "z" && !ev.shiftKey) {
      if (state.route.view === "vaults" && state.activeVault?.canUndo) {
        ev.preventDefault();
        void undoGraph();
      }
    }
  });
}

/* ==========================================================================
   Bootstrap
   ========================================================================== */

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  const { protocol, hostname } = window.location;
  const isSecureContext =
    protocol === "https:" || hostname === "localhost" || hostname === "127.0.0.1";
  if (!isSecureContext) return;
  navigator.serviceWorker.register("/sw.js").catch(() => {
    // Silent catch to avoid console noise when Service Workers are disabled or restricted.
  });
}

async function bootstrap() {
  applyTheme(state.theme, false);
  applyUiPrefs(state.uiPrefs, { broadcast: false });
  setupCanvasInteractions();
  setupRightResizer();
  setupEvents();
  registerServiceWorker();
  connectSSE();

  try {
    await Promise.all([
      loadVaultList(),
      loadSystemInfo(),
      loadUpdaterStatus(),
      loadUiPreferences(),
      loadDesktopDisplay(),
    ]);
    const initialRoute = parseRouteFromHash(window.location.hash);
    await applyRoute(initialRoute);
  } catch (err) {
    showToast(`初始化失败：${err.message}`, { duration: 5000 });
  }
}

void bootstrap();
