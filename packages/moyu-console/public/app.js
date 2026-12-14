import { escapeHtml, renderEvidenceMarkdown, renderInlineMarkdown, renderMarkdown } from "./markdown.js";

const DEFAULT_NEW_MERMAID = `flowchart TD
  Q0(("核心研究问题：待定义"))
  Q1["前置约束与边界条件"] -->|"制约"| Q0
  Q0 -->|"推导"| Q2["主流方案与关键权衡"]
  Q0 -.->|"待探索"| Q3["潜在演进方向"]`;

const FLAGSHIP_PLAYBOOKS = [
  { id: "question-graph", fallbackTitle: "问题图谱持久检索" },
  { id: "quick-research", fallbackTitle: "轻量联网速查" },
  { id: "topic-research", fallbackTitle: "深度专题调研" },
  { id: "html-brief", fallbackTitle: "交互式 HTML 简报" },
  { id: "architect", fallbackTitle: "架构与边界设计", kind: "skill" },
  { id: "arena", fallbackTitle: "多方案竞技选优", kind: "skill" },
  { id: "interrogate", fallbackTitle: "对抗式代码审查", kind: "skill" },
];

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

const ICON_SUN = `<svg viewBox="0 0 18 18" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="9" cy="9" r="3.2"/><path d="M9 2v1.6M9 14.4V16M2 9h1.6M14.4 9H16M4.05 4.05l1.13 1.13M12.82 12.82l1.13 1.13M13.95 4.05l-1.13 1.13M5.18 12.82l-1.13 1.13"/></svg>`;
const ICON_MOON = `<svg viewBox="0 0 18 18" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 11.2A5.8 5.8 0 0 1 6.8 3.5a6.2 6.2 0 1 0 7.7 7.7Z"/></svg>`;
const ICON_COPY_MMD = `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.25" y="5.25" width="8.5" height="8.5" rx="1.6"/><path d="M10.75 5.25V3.6a1.35 1.35 0 0 0-1.35-1.35H3.6A1.35 1.35 0 0 0 2.25 3.6v5.8a1.35 1.35 0 0 0 1.35 1.35h1.65"/></svg>`;
const ICON_CHECK_MMD = `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg>`;

function formatSourceLabel(raw) {
  const key = String(raw || "").trim().toLowerCase();
  return SOURCE_DISPLAY[key] || String(raw || "").trim();
}

const state = {
  route: { view: "home", slug: null, pluginId: null, kind: "playbook", itemName: null, diagramId: null },
  theme: localStorage.getItem("moyu.theme") === "dark" ? "dark" : "paper",

  // Vaults
  vaults: [],
  vaultFilter: "",
  activeSlug: null,
  activeVault: null,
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

  // System / Home / Providers
  systemInfo: null,
  providers: [],
  activeProviderId: null,

  // Plugin explorer cache & state
  pstackCatalog: null,
  pstackStudioLoaded: false,
  pstackStudioPendingNav: null,

  peleCatalog: null,
  peleActiveDiagramId: null,
  peleActiveDiagram: null,
  peleDiagramScale: 1,
  peleShowMermaid: false,

  focusCatalog: null,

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

// DOM references
const el = {
  root: document.documentElement,
  btnToggleRail: document.getElementById("btn-toggle-rail"),
  btnBrandHome: document.getElementById("btn-brand-home"),
  topbarBreadcrumb: document.getElementById("topbar-breadcrumb"),
  crumbLabel: document.getElementById("crumb-label"),
  btnBackHome: document.getElementById("btn-back-home"),
  btnOpenSearch: document.getElementById("btn-open-search"),
  btnEnterVaults: document.getElementById("btn-enter-vaults"),
  btnNewVault: document.getElementById("btn-new-vault"),
  btnEmptyNew: document.getElementById("btn-empty-new"),
  btnOpenSettings: document.getElementById("btn-open-settings"),
  btnTheme: document.getElementById("btn-theme"),
  themeIcon: document.getElementById("theme-icon"),
  ssePill: document.getElementById("sse-pill"),

  // Views
  viewHome: document.getElementById("view-home"),
  viewVaults: document.getElementById("view-vaults"),
  viewPlugin: document.getElementById("view-plugin"),
  viewSettings: document.getElementById("view-settings"),

  // Home elements
  btnHomeNewVault: document.getElementById("btn-home-new-vault"),
  btnHomeEnterVaults: document.getElementById("btn-home-enter-vaults"),
  btnHomeAllVaults: document.getElementById("btn-home-all-vaults"),
  homeRecentVaults: document.getElementById("home-recent-vaults"),
  homeVaultsFooter: document.getElementById("home-vaults-footer"),
  homePluginGrid: document.getElementById("home-plugin-grid"),
  homePlaybookStrip: document.getElementById("home-playbook-strip"),

  // Settings elements
  settingsProviderGrid: document.getElementById("settings-provider-grid"),
  tailnetAuthHint: document.getElementById("tailnet-auth-hint"),
  settingsSetupCard: document.getElementById("settings-setup-card"),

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

  pluginFocusPane: document.getElementById("plugin-focus-pane"),
  focusDetailStage: document.getElementById("focus-detail-stage"),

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
   Hash Router (#/, #/vault[/<slug>], #/plugin/<id>[/...], #/settings)
   ========================================================================== */

function parseRouteFromHash(rawHash = window.location.hash) {
  const cleaned = String(rawHash || "")
    .replace(/^#/, "")
    .replace(/^\/+/, "");
  if (!cleaned) {
    return { view: "home", slug: null, pluginId: null, kind: "playbook", itemName: null, diagramId: null };
  }
  const segs = cleaned.split("/").map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });

  if (segs[0] === "settings") {
    return { view: "settings", slug: null, pluginId: null, kind: "playbook", itemName: null, diagramId: null };
  }

  if (segs[0] === "vault" || segs[0] === "vaults") {
    return {
      view: "vault",
      slug: segs[1] || null,
      pluginId: null,
      kind: "playbook",
      itemName: null,
      diagramId: null,
    };
  }

  if (segs[0] === "plugin") {
    const pluginId = ["pstack", "pele", "focus"].includes(segs[1]) ? segs[1] : "pstack";
    if (pluginId === "pstack") {
      const kind = ["playbook", "skill", "principle"].includes(segs[2]) ? segs[2] : "playbook";
      const itemName = segs[3] || null;
      return { view: "plugin", slug: null, pluginId, kind, itemName, diagramId: null };
    }
    if (pluginId === "pele") {
      return { view: "plugin", slug: null, pluginId, kind: "diagram", itemName: null, diagramId: segs[2] || null };
    }
    return { view: "plugin", slug: null, pluginId: "focus", kind: "skill", itemName: null, diagramId: null };
  }

  return { view: "home", slug: null, pluginId: null, kind: "playbook", itemName: null, diagramId: null };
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

function syncTopbarForRoute(route) {
  const isHome = route.view === "home";
  const isVault = route.view === "vault";
  const isPlugin = route.view === "plugin";
  const isSettings = route.view === "settings";

  el.btnBrandHome.classList.toggle("is-home", isHome);
  el.btnToggleRail.classList.toggle("hidden", !isVault);
  el.topbarBreadcrumb.classList.toggle("hidden", isHome);

  if (isVault) {
    el.crumbLabel.textContent = "检索库";
  } else if (isPlugin) {
    const pluginTitles = { pstack: "pstack", pele: "agy-pele", focus: "focus" };
    el.crumbLabel.textContent = pluginTitles[route.pluginId] || route.pluginId;
  } else if (isSettings) {
    el.crumbLabel.textContent = "设置";
  }

  el.btnEnterVaults.classList.toggle("hidden", isVault);
  el.btnNewVault.classList.toggle("hidden", !isVault);
  el.btnOpenSettings.classList.toggle("active", isSettings);
  if (isSettings) {
    el.btnOpenSettings.setAttribute("aria-current", "page");
  } else {
    el.btnOpenSettings.removeAttribute("aria-current");
  }

  el.viewHome.classList.toggle("active", isHome);
  el.viewVaults.classList.toggle("active", isVault);
  el.viewPlugin.classList.toggle("active", isPlugin);
  el.viewSettings.classList.toggle("active", isSettings);
}

async function applyRoute(route) {
  state.route = route;
  closeNodePopover();
  syncTopbarForRoute(route);

  if (route.view === "home") {
    if (!state.systemInfo) {
      await loadSystemInfo();
    } else {
      renderHomeView();
    }
    return;
  }

  if (route.view === "settings") {
    if (!state.systemInfo) {
      await loadSystemInfo();
    } else {
      renderSettingsView();
    }
    return;
  }

  if (route.view === "vault") {
    if (state.vaults.length === 0) {
      await loadVaultList();
    }
    const targetSlug = route.slug || state.activeSlug || state.vaults[0]?.slug || null;
    if (targetSlug) {
      if (state.activeSlug !== targetSlug || !state.activeVault) {
        state.focusNodeId = null;
        state.focusDepth = 0;
        state.selectedNodeId = null;
        state.pivotSeed = null;
        state.activeViewName = null;
        state.showAllEvidence = false;
        state.downstreamExpanded = false;
        await loadVault(targetSlug);
      } else {
        requestAnimationFrame(() => fitToView());
      }
    } else {
      renderActiveVault();
    }
    return;
  }

  if (route.view === "plugin") {
    await enterPluginRoute(route);
  }
}

/* ==========================================================================
   Theme Management
   ========================================================================== */

function applyTheme(theme, reloadSvg = false) {
  state.theme = theme === "dark" ? "dark" : "paper";
  el.root.dataset.theme = state.theme;
  el.themeIcon.innerHTML = state.theme === "dark" ? ICON_MOON : ICON_SUN;
  localStorage.setItem("moyu.theme", state.theme);
  syncPstackStudioTheme();
  if (!reloadSvg) return;

  if (state.route.view === "vault" && state.activeSlug) {
    void loadVault(state.activeSlug, { preserveSelection: true, preserveTransform: true });
  } else if (state.route.view === "plugin") {
    if (state.route.pluginId === "pele" && state.peleActiveDiagramId && state.peleActiveDiagramId !== "__docs__") {
      void loadPeleDiagram(state.peleActiveDiagramId);
    }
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
  if (validTab === "evidence") {
    requestAnimationFrame(() => syncEvidenceCardOverflows());
  }
  if (validTab === "pivots" && state.activeVault?.pivotNode && !state.pivotSeed) {
    void loadPivotSeed(state.activeVault.pivotNode);
  }
}

/* ==========================================================================
   View 1: Unified moyu Home Page
   ========================================================================== */

async function loadSystemInfo() {
  try {
    const info = await apiJson("/api/system");
    state.systemInfo = info;
    state.providers = info.providers || [];
    renderHomeView();
    renderSettingsView();
  } catch (err) {
    showToast(`加载系统状态失败：${err.message}`);
  }
}

function renderHomeView() {
  renderHomeRecentVaults();
  renderHomePlugins();
}

function renderSettingsView() {
  renderSettingsProviders();
  renderSettingsSetupCard(state.systemInfo?.hub || {});
}

function renderHomeRecentVaults() {
  const recent = state.vaults.slice(0, 4);
  if (recent.length === 0) {
    el.homeRecentVaults.innerHTML = `
      <div class="md-empty" style="grid-column:1 / -1;">
        还没有检索库，点击上方 <strong>+ 新建问题图</strong> 或运行 <code>moyu qgraph sync</code> 创建第一个专题。
      </div>`;
    el.homeVaultsFooter.classList.add("hidden");
    return;
  }

  el.homeRecentVaults.innerHTML = recent
    .map((v) => {
      const subtitle = v.centerQuestion || (v.pivotNode ? "含延伸焦点专题" : "点击查看问题图与一手证据");
      return `
        <button class="home-vault-card" type="button" data-open-vault="${escapeHtml(v.slug)}">
          <span class="home-vault-title">${escapeHtml(v.title)}</span>
          <span class="home-vault-sub">${escapeHtml(subtitle)}</span>
        </button>`;
    })
    .join("");

  el.homeRecentVaults.querySelectorAll("[data-open-vault]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const slug = btn.dataset.openVault;
      if (slug) navigate(`#/vault/${encodeURIComponent(slug)}`);
    });
  });

  el.homeVaultsFooter.classList.toggle("hidden", state.vaults.length <= 4);
}

function renderHomePlugins() {
  const plugins = state.systemInfo?.plugins || [
    { id: "pstack", name: "pstack", description: "工程技能、原则体系与 26 套实战 Playbook。", capabilities: ["Playbooks", "Skills", "Principles"] },
    { id: "pele", name: "agy-pele", description: "Mermaid 流程图渲染与本地历史画廊。", capabilities: ["Mermaid SVG", "Pivot 焦点", "历史画廊"] },
    { id: "focus", name: "focus", description: "多仓库项目、Git Worktree 与工作区编排。", capabilities: ["Project CRUD", "Worktree 管理", "智能路由"] },
  ];

  const subtitleMap = {
    pstack: "Playbooks · Skills · Principles",
    pele: "Mermaid 流程图与历史画廊",
    focus: "项目与工作区管理",
  };

  el.homePluginGrid.innerHTML = plugins
    .map((pl) => {
      const caps = pl.capabilities?.length ? pl.capabilities : [];
      return `
        <button class="home-plugin-card" type="button" data-open-plugin="${escapeHtml(pl.id)}">
          <div class="home-plugin-top">
            <span class="home-plugin-name">${escapeHtml(pl.name)}</span>
            <span class="home-plugin-arrow">浏览 →</span>
          </div>
          <p class="home-plugin-desc">${escapeHtml(subtitleMap[pl.id] || pl.description)}</p>
          <div class="home-plugin-tags">
            ${caps.map((c) => `<span class="home-plugin-tag">${escapeHtml(c)}</span>`).join("")}
          </div>
        </button>`;
    })
    .join("");

  el.homePluginGrid.querySelectorAll("[data-open-plugin]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.dataset.openPlugin;
      if (pid) navigate(`#/plugin/${encodeURIComponent(pid)}`);
    });
  });

  // Flagship Playbook quick-launch strip
  const pstack = plugins.find((p) => p.id === "pstack");
  const playbookMap = new Map((pstack?.playbooks || []).map((pb) => [pb.id, pb]));
  const totalPlaybooks = pstack?.playbooksCount || pstack?.playbooks?.length || 26;

  const chipsHtml = FLAGSHIP_PLAYBOOKS.map((item) => {
    const kind = item.kind || "playbook";
    const meta = kind === "playbook" ? playbookMap.get(item.id) : null;
    const label = meta?.titleZh || item.fallbackTitle;
    return `
      <button class="playbook-chip" type="button" data-pb-kind="${escapeHtml(kind)}" data-pb-id="${escapeHtml(item.id)}">
        <span>${escapeHtml(label)}</span>
        <span class="chip-slug">${escapeHtml(item.id)}</span>
      </button>`;
  }).join("");

  el.homePlaybookStrip.innerHTML = `
    <span class="playbook-strip-label">常用剧本</span>
    ${chipsHtml}
    <button class="playbook-chip playbook-chip-all" type="button" id="btn-all-playbooks">全部 ${totalPlaybooks} 个 Playbook →</button>
  `;

  el.homePlaybookStrip.querySelectorAll("[data-pb-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const kind = btn.dataset.pbKind || "playbook";
      const id = btn.dataset.pbId;
      navigate(`#/plugin/pstack/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`);
    });
  });
  el.homePlaybookStrip.querySelector("#btn-all-playbooks")?.addEventListener("click", () => {
    navigate("#/plugin/pstack");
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
   View 3: Interactive Plugin & Playbook Explorer
   ========================================================================== */

async function ensurePstackCatalog() {
  if (!state.pstackCatalog) {
    state.pstackCatalog = await apiJson("/api/plugins/pstack");
  }
  return state.pstackCatalog;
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

function openPstackStudio(route) {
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
    state.pstackStudioPendingNav = navPayload;
    return;
  }

  syncPstackStudioTheme();
  if (navPayload) {
    postToPstackStudio(navPayload);
  }
}

async function enterPluginRoute(route) {
  el.pluginPstackPane.classList.toggle("hidden", route.pluginId !== "pstack");
  el.pluginPelePane.classList.toggle("hidden", route.pluginId !== "pele");
  el.pluginFocusPane.classList.toggle("hidden", route.pluginId !== "focus");

  if (route.pluginId === "pstack") {
    openPstackStudio(route);
    return;
  }

  if (route.pluginId === "pele") {
    try {
      state.peleCatalog = await apiJson("/api/plugins/pele");
      el.peleStoreHint.textContent = state.peleCatalog.dataDir || "~/.cache/agy-pele";
      const diagrams = state.peleCatalog.diagrams || [];
      const targetId = route.diagramId || diagrams[0]?.id || "__docs__";
      state.peleActiveDiagramId = targetId;
      renderPeleList();
      if (targetId === "__docs__") {
        renderPeleDocsView();
      } else {
        await loadPeleDiagram(targetId);
      }
    } catch (err) {
      el.peleDetailStage.innerHTML = `<div class="md-empty">加载 agy-pele 失败：${escapeHtml(err.message)}</div>`;
    }
    return;
  }

  if (route.pluginId === "focus") {
    try {
      if (!state.focusCatalog) {
        state.focusCatalog = await apiJson("/api/plugins/focus");
      }
      renderFocusPluginView(state.focusCatalog);
    } catch (err) {
      el.focusDetailStage.innerHTML = `<div class="md-empty">加载 focus 插件失败：${escapeHtml(err.message)}</div>`;
    }
  }
}

function renderPeleList() {
  const diagrams = state.peleCatalog?.diagrams || [];
  const itemsHtml = diagrams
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

  const docsActive = state.peleActiveDiagramId === "__docs__" ? " active" : "";
  el.peleDiagramList.innerHTML = `
    ${itemsHtml}
    <button class="plugin-list-item${docsActive}" type="button" data-pele-id="__docs__">
      <div class="plugin-list-item-top">
        <span class="plugin-list-title">pele-diagram 技能文档</span>
      </div>
      <span class="plugin-list-summary">渲染规范、Pivot 焦点与 CLI 用法</span>
    </button>
  `;

  el.peleDiagramList.querySelectorAll("[data-pele-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.peleId;
      if (!id) return;
      if (id === "__docs__") {
        state.peleActiveDiagramId = "__docs__";
        renderPeleList();
        renderPeleDocsView();
      } else {
        navigate(`#/plugin/pele/${encodeURIComponent(id)}`);
      }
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

function renderPeleDocsView() {
  const pele = state.peleCatalog || {};
  const emptyNote =
    (pele.diagrams || []).length === 0
      ? `<div class="md-empty" style="text-align:left;padding:16px 18px;">
          当前 <code>${escapeHtml(pele.dataDir || "~/.cache/agy-pele")}</code> 中尚无已保存流程图。运行 <code>moyu pele render --file graph.mmd --save</code> 或在对话中调用 <code>render_mermaid</code> 后，历史图表将自动出现在左侧画廊。
        </div>`
      : "";

  el.peleDetailStage.innerHTML = `
    <div class="plugin-detail-inner">
      <header class="plugin-detail-header">
        <div class="plugin-detail-meta">
          <span class="badge-chip cobalt">agy-pele</span>
          <span class="muted-text mono">v${escapeHtml(pele.version || "0.1.0")}</span>
        </div>
        <div class="plugin-detail-title-row">
          <h1 class="plugin-detail-title">agy-pele · Mermaid 渲染与历史画廊</h1>
          <button class="command-pill" type="button" id="pele-copy-skill-cmd">
            <span>/pele-diagram</span>
            <span class="command-pill-copy">复制</span>
          </button>
        </div>
        <p class="plugin-detail-summary">${escapeHtml(pele.description || "")}</p>
      </header>
      ${emptyNote}
      <section class="plugin-doc-card">
        <article class="editorial-md">${renderMarkdown(pele.skillMarkdown || pele.readmeMarkdown || "")}</article>
      </section>
    </div>`;

  el.peleDetailStage.querySelector("#pele-copy-skill-cmd")?.addEventListener("click", () => {
    void copyText("/pele-diagram", "已复制 /pele-diagram");
  });
}

function renderFocusPluginView(focus) {
  const capsHtml = (focus.capabilities || [])
    .map(
      (c) => `
      <div class="focus-cap-card">
        <h4>${escapeHtml(c.title)}</h4>
        <p>${escapeHtml(c.desc)}</p>
      </div>`,
    )
    .join("");

  el.focusDetailStage.innerHTML = `
    <header class="plugin-detail-header">
      <div class="plugin-detail-meta">
        <span class="badge-chip cobalt">focus</span>
        <span class="muted-text mono">v${escapeHtml(focus.version || "0.1.0")}</span>
      </div>
      <div class="plugin-detail-title-row">
        <h1 class="plugin-detail-title">Focus · 项目与工作区编排</h1>
        <button class="command-pill" type="button" id="focus-copy-cmd">
          <span>${escapeHtml(focus.command || "/project-manager")}</span>
          <span class="command-pill-copy">复制</span>
        </button>
      </div>
      <p class="plugin-detail-summary">${escapeHtml(focus.description || "")}</p>
    </header>
    ${capsHtml ? `<div class="focus-cap-grid">${capsHtml}</div>` : ""}
    <section class="plugin-doc-card">
      <article class="editorial-md">${renderMarkdown(focus.skillMarkdown || focus.readmeMarkdown || "")}</article>
    </section>
  `;

  el.focusDetailStage.querySelector("#focus-copy-cmd")?.addEventListener("click", () => {
    void copyText(focus.command || "/project-manager", "已复制 /project-manager");
  });
}

/* ==========================================================================
   View 2: 检索库 Workbench (Vault List, Canvas, Popover, Right Inspector)
   ========================================================================== */

async function loadVaultList({ selectIfEmpty = false } = {}) {
  const data = await apiJson("/api/vaults");
  state.vaults = data.vaults || [];
  renderVaultList();
  if (state.route.view === "home") {
    renderHomeRecentVaults();
  }

  if (selectIfEmpty && state.route.view === "vault" && !state.activeSlug && state.vaults.length > 0) {
    await loadVault(state.vaults[0].slug);
  } else if (state.vaults.length === 0) {
    state.activeSlug = null;
    state.activeVault = null;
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
      state.vaults.length === 0 ? "还没有检索库，点击右上角「新建」开始。" : "没有匹配的检索库。"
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
  const params = new URLSearchParams();
  params.set("theme", state.theme);
  if (state.focusDepth > 0 && state.focusNodeId) {
    params.set("focus", state.focusNodeId);
    params.set("depth", String(state.focusDepth));
  }
  const vault = await apiJson(`/api/vaults/${encodeURIComponent(slug)}?${params.toString()}`);
  state.activeSlug = vault.slug;
  state.activeVault = vault;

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

  el.reportMarkdown.innerHTML = renderMarkdown(vault.reportMd);

  renderNodeAndEvidencePanel();
  renderPivotsPanel();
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
      }),
    });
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
      }),
    });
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
      }),
    });
    if (res.vault) {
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
  const focalHtml = `
    <section class="focal-node-card${isPivot ? " is-pivot" : ""}" aria-label="当前焦点问题">
      <div class="focal-node-head">
        <div class="node-status-inline">
          <i class="status-dot ${escapeHtml(focalDot.cls)}"></i>
          <span>${escapeHtml(STATUS_LABELS[node.status] || node.status || "待检索")}</span>
          ${isPivot ? '<span class="node-pivot-inline">· ★ 延伸焦点</span>' : ""}
        </div>
        <button class="btn sm quiet focal-hydrate-btn" type="button" id="insp-btn-hydrate" ${state.hydratingNodeId ? "disabled" : ""}>
          ${isHydrating ? '<span class="spinner"></span> 检索中' : "⚡ 检索"}
        </button>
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

      const snippetText = String(ev.snippet || "").trim();
      const rawText = String(ev.raw_text || ev.readme || "").trim();
      const hasDistinctLongerRaw = Boolean(
        snippetText &&
          rawText &&
          rawText.length > snippetText.length + 40 &&
          !rawText.startsWith(snippetText.slice(0, 48)),
      );
      const collapsedSource = hasDistinctLongerRaw
        ? snippetText
        : rawText.length >= snippetText.length
          ? rawText
          : snippetText;
      const expandedSource = hasDistinctLongerRaw ? rawText : collapsedSource;

      const collapsedHtml = collapsedSource ? renderEvidenceMarkdown(collapsedSource) : "";
      const expandedHtml = hasDistinctLongerRaw ? renderEvidenceMarkdown(expandedSource) : collapsedHtml;
      if (hasDistinctLongerRaw) {
        evidencePayloadByIdx.set(idx, { collapsedHtml, expandedHtml });
      }

      return `
        <article class="evidence-card" data-ev-idx="${idx}" data-has-longer-raw="${hasDistinctLongerRaw ? "1" : "0"}">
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
    btn.addEventListener("click", () => {
      const card = btn.closest(".evidence-card");
      if (!card) return;
      const expanded = card.classList.toggle("is-expanded");
      const idx = Number(card.dataset.evIdx);
      const swap = evidencePayloadByIdx.get(idx);
      if (swap) {
        const body = card.querySelector("[data-ev-body]");
        if (body) body.innerHTML = expanded ? swap.expandedHtml : swap.collapsedHtml;
      }
      btn.setAttribute("aria-expanded", expanded ? "true" : "false");
      const labelEl = btn.querySelector("[data-expand-label]");
      if (labelEl) labelEl.textContent = expanded ? "收起" : "展开全文";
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
  el.pivotViewMarkdown.innerHTML = renderMarkdown(activeView.content);
}

function selectNodeById(nodeId, { openPopover = false } = {}) {
  state.selectedNodeId = nodeId;
  state.downstreamExpanded = false;
  decorateSvgNodes();
  renderNodeAndEvidencePanel();
  const svgEl = findNodeSvgEl(nodeId);
  if (openPopover && svgEl) {
    openNodePopover(nodeId, svgEl);
  }
}

/* ==========================================================================
   ⌘K Unified Search Palette (检索库 + Playbooks / Skills / Principles)
   ========================================================================== */

let searchDebounce = null;

function openSearchPalette() {
  state.paletteOpen = true;
  el.searchModal.classList.remove("hidden");
  el.paletteInput.value = "";
  state.paletteResults = [];
  state.paletteIndex = 0;
  el.paletteResults.innerHTML =
    '<div class="palette-empty">输入关键词同时搜索检索库与 Playbook / 技能目录，使用 ↑ ↓ 选择，Enter 跳转。</div>';
  el.paletteInput.focus();
  void ensurePstackCatalog().catch(() => {});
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

async function runPaletteSearch(query) {
  const trimmed = query.trim();
  if (!trimmed) {
    state.paletteResults = [];
    el.paletteResults.innerHTML =
      '<div class="palette-empty">输入关键词同时搜索检索库与 Playbook / 技能目录，使用 ↑ ↓ 选择，Enter 跳转。</div>';
    return;
  }
  try {
    const [vaultData] = await Promise.all([
      apiJson(`/api/search?q=${encodeURIComponent(trimmed)}`),
      ensurePstackCatalog().catch(() => null),
    ]);
    const vaultHits = (vaultData.results || []).map((r) => ({ ...r, type: "vault-hit" }));
    const pluginHits = matchCatalogItems(trimmed);
    state.paletteResults = [...pluginHits.slice(0, 6), ...vaultHits];
    state.paletteIndex = 0;
    renderPaletteResults();
  } catch (err) {
    el.paletteResults.innerHTML = `<div class="palette-empty">检索出错：${escapeHtml(err.message)}</div>`;
  }
}

function renderPaletteResults() {
  if (state.paletteResults.length === 0) {
    el.paletteResults.innerHTML = '<div class="palette-empty">没有找到匹配的检索库条目或 Playbook。</div>';
    return;
  }
  const kindBadge = {
    playbook: '<span class="badge-chip amber">Playbook</span>',
    skill: '<span class="badge-chip cobalt">Skill</span>',
    principle: '<span class="badge-chip neutral">Principle</span>',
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

function connectSSE() {
  if (sseSource) sseSource.close();
  el.ssePill.className = "sse-status connecting";
  el.ssePill.title = "正在连接本地实时同步…";

  sseSource = new EventSource("/api/events");
  sseSource.onopen = () => {
    el.ssePill.className = "sse-status live";
    el.ssePill.title = "与本地检索库实时同步中";
  };
  sseSource.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === "vault-changed") {
        if (sseRefreshTimer) clearTimeout(sseRefreshTimer);
        sseRefreshTimer = setTimeout(async () => {
          await loadVaultList();
          if (state.route.view === "vault" && state.activeSlug && (!msg.slug || msg.slug === state.activeSlug)) {
            await loadVault(state.activeSlug, { preserveSelection: true, preserveTransform: true });
          }
        }, 160);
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
  // Top navigation
  el.btnToggleRail.addEventListener("click", () => {
    el.leftRail.classList.toggle("collapsed");
  });

  el.btnBrandHome.addEventListener("click", () => navigate("#/"));
  el.btnBackHome.addEventListener("click", () => navigate("#/"));
  el.btnEnterVaults.addEventListener("click", () => navigate("#/vault"));
  el.btnHomeEnterVaults.addEventListener("click", () => navigate("#/vault"));
  el.btnHomeAllVaults.addEventListener("click", () => navigate("#/vault"));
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
  el.btnHomeNewVault.addEventListener("click", openNewModal);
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
      document.activeElement && ["INPUT", "TEXTAREA"].includes(document.activeElement.tagName);
    if (!inEditable && (ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "z" && !ev.shiftKey) {
      if (state.route.view === "vault" && state.activeVault?.canUndo) {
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
  setupCanvasInteractions();
  setupRightResizer();
  setupEvents();
  registerServiceWorker();
  connectSSE();

  try {
    await Promise.all([loadVaultList(), loadSystemInfo()]);
    const initialRoute = parseRouteFromHash(window.location.hash);
    await applyRoute(initialRoute);
  } catch (err) {
    showToast(`初始化失败：${err.message}`, { duration: 5000 });
  }
}

void bootstrap();
