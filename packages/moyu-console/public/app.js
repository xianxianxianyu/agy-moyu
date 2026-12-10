import { escapeHtml, renderMarkdown } from "./markdown.js";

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

const ROLE_LABELS = {
  center: "核心问题",
  up: "前置问题",
  down: "衍生推导",
  fringe: "探索边缘",
};

const state = {
  view: "vaults", // "vaults" | "system"
  theme: localStorage.getItem("moyu.theme") === "dark" ? "dark" : "paper",
  vaults: [],
  vaultFilter: "",
  activeSlug: null,
  activeVault: null,
  selectedNodeId: null,
  focusNodeId: null,
  focusDepth: 0, // 0 = full, 1 = 1-hop, 2 = 2-hop
  inspectorTab: "report", // "report" | "evidence" | "pivots" | "source"
  showAllEvidence: false,
  activeViewName: null,
  pivotSeed: null,
  popoverLinkMode: null, // "add-up" | "add-down" | null
  hydratingNodeId: null,
  systemInfo: null,
  playbookFilter: "",
  // Pan & zoom transform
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
  leftRail: document.getElementById("left-rail"),
  navTabs: document.querySelectorAll(".nav-tab"),
  viewVaults: document.getElementById("view-vaults"),
  viewSystem: document.getElementById("view-system"),
  btnOpenSearch: document.getElementById("btn-open-search"),
  btnNewVault: document.getElementById("btn-new-vault"),
  btnEmptyNew: document.getElementById("btn-empty-new"),
  btnTheme: document.getElementById("btn-theme"),
  themeIcon: document.getElementById("theme-icon"),
  ssePill: document.getElementById("sse-pill"),
  sseText: document.getElementById("sse-text"),

  vaultCountPill: document.getElementById("vault-count-pill"),
  vaultFilter: document.getElementById("vault-filter"),
  vaultList: document.getElementById("vault-list"),

  canvasPane: document.getElementById("canvas-pane"),
  canvasViewport: document.getElementById("canvas-viewport"),
  canvasTransform: document.getElementById("canvas-transform"),
  canvasStage: document.getElementById("canvas-stage"),
  canvasEmpty: document.getElementById("canvas-empty"),
  btnFocusAll: document.getElementById("btn-focus-all"),
  btnFocus1: document.getElementById("btn-focus-1"),
  btnFocus2: document.getElementById("btn-focus-2"),
  btnZoomOut: document.getElementById("btn-zoom-out"),
  btnZoomIn: document.getElementById("btn-zoom-in"),
  btnZoomFit: document.getElementById("btn-zoom-fit"),
  zoomReadout: document.getElementById("zoom-readout"),
  btnUndo: document.getElementById("btn-undo"),
  graphMetaChip: document.getElementById("graph-meta-chip"),
  pivotBanner: document.getElementById("pivot-banner"),
  pivotBannerText: document.getElementById("pivot-banner-text"),

  nodePopover: document.getElementById("node-popover"),
  popNodeId: document.getElementById("pop-node-id"),
  popNodeStatus: document.getElementById("pop-node-status"),
  popNodeEvCount: document.getElementById("pop-node-ev-count"),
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
  tabEvidenceCount: document.getElementById("tab-evidence-count"),
  tabPivotsCount: document.getElementById("tab-pivots-count"),
  panelReport: document.getElementById("panel-report"),
  panelEvidence: document.getElementById("panel-evidence"),
  panelPivots: document.getElementById("panel-pivots"),
  panelSource: document.getElementById("panel-source"),
  reportMarkdown: document.getElementById("report-markdown"),
  nodeInspectorCard: document.getElementById("node-inspector-card"),
  evidenceSectionTitle: document.getElementById("evidence-section-title"),
  btnToggleAllEvidence: document.getElementById("btn-toggle-all-evidence"),
  evidenceList: document.getElementById("evidence-list"),
  pivotSeedBox: document.getElementById("pivot-seed-box"),
  pivotViewsBar: document.getElementById("pivot-views-bar"),
  pivotViewMarkdown: document.getElementById("pivot-view-markdown"),
  sourceEditor: document.getElementById("source-editor"),
  sourceError: document.getElementById("source-error"),
  btnSourceReset: document.getElementById("btn-source-reset"),
  btnSourceSave: document.getElementById("btn-source-save"),

  // System view
  btnRefreshSystem: document.getElementById("btn-refresh-system"),
  sysKeysHint: document.getElementById("sys-keys-hint"),
  providerGrid: document.getElementById("provider-grid"),
  pluginGrid: document.getElementById("plugin-grid"),
  playbooksCount: document.getElementById("playbooks-count"),
  playbookFilter: document.getElementById("playbook-filter"),
  playbookGrid: document.getElementById("playbook-grid"),
  orcaRootHint: document.getElementById("orca-root-hint"),
  orcaTableWrap: document.getElementById("orca-table-wrap"),

  // Modals & Toast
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

function formatRelativeTime(iso) {
  if (!iso) return "";
  const diff = Date.now() - Date.parse(iso);
  if (!Number.isFinite(diff) || diff < 0) return "刚刚";
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return "刚刚";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}小时前`;
  const days = Math.floor(hr / 24);
  return `${days}天前`;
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
   Theme & View Management
   ========================================================================== */

function applyTheme(theme, reloadSvg = false) {
  state.theme = theme === "dark" ? "dark" : "paper";
  el.root.dataset.theme = state.theme;
  el.themeIcon.textContent = state.theme === "dark" ? "🌙" : "☀️";
  localStorage.setItem("moyu.theme", state.theme);
  if (reloadSvg && state.activeSlug) {
    void loadVault(state.activeSlug, { preserveSelection: true, preserveTransform: true });
  }
}

function switchMainView(viewName) {
  state.view = viewName === "system" ? "system" : "vaults";
  el.navTabs.forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === state.view);
  });
  el.viewVaults.classList.toggle("active", state.view === "vaults");
  el.viewSystem.classList.toggle("active", state.view === "system");
  if (state.view === "system" && !state.systemInfo) {
    void loadSystemInfo();
  }
}

function switchInspectorTab(tabName) {
  state.inspectorTab = tabName;
  el.inspTabs.forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tabName);
  });
  el.panelReport.classList.toggle("active", tabName === "report");
  el.panelEvidence.classList.toggle("active", tabName === "evidence");
  el.panelPivots.classList.toggle("active", tabName === "pivots");
  el.panelSource.classList.toggle("active", tabName === "source");
  if (tabName === "pivots" && state.activeVault?.pivotNode && !state.pivotSeed) {
    void loadPivotSeed(state.activeVault.pivotNode);
  }
}

/* ==========================================================================
   Vault List & Active Vault Loading
   ========================================================================== */

async function loadVaultList({ selectIfEmpty = false } = {}) {
  const data = await apiJson("/api/vaults");
  state.vaults = data.vaults || [];
  renderVaultList();

  if (selectIfEmpty && !state.activeSlug && state.vaults.length > 0) {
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

  el.vaultCountPill.textContent = String(state.vaults.length);
  if (filtered.length === 0) {
    el.vaultList.innerHTML = `<div class="rail-empty">${
      state.vaults.length === 0 ? "还没有知识库，点击右上角「新建问题图」开始。" : "没有匹配的知识库。"
    }</div>`;
    return;
  }

  el.vaultList.innerHTML = filtered
    .map((v) => {
      const activeClass = v.slug === state.activeSlug ? " active" : "";
      const badges = [];
      if (v.reusedCount > 0) {
        badges.push(`<span class="badge-chip emerald">复用 ${v.reusedCount}</span>`);
      }
      if (v.pivotCount > 0) {
        badges.push(`<span class="badge-chip violet">Pivot ×${v.pivotCount}</span>`);
      }
      if (v.fringeCount > 0) {
        badges.push(`<span class="badge-chip neutral">探索 ${v.fringeCount}</span>`);
      }
      return `
        <button class="vault-card${activeClass}" type="button" data-slug="${escapeHtml(v.slug)}">
          <div class="vault-card-top">
            <span class="vault-card-title">${escapeHtml(v.title)}</span>
            <span class="vault-card-time">${escapeHtml(formatRelativeTime(v.updatedAt))}</span>
          </div>
          <div class="vault-card-stats">
            <span>已核实 <strong>${v.verifiedCount}/${v.nodesCount}</strong></span>
            <span>证据 ${v.evidenceCount}</span>
          </div>
          ${badges.length > 0 ? `<div class="vault-card-badges">${badges.join("")}</div>` : ""}
        </button>`;
    })
    .join("");

  el.vaultList.querySelectorAll(".vault-card").forEach((card) => {
    card.addEventListener("click", () => {
      const slug = card.dataset.slug;
      if (slug && slug !== state.activeSlug) {
        state.focusNodeId = null;
        state.focusDepth = 0;
        state.selectedNodeId = null;
        state.pivotSeed = null;
        state.activeViewName = null;
        state.showAllEvidence = false;
        closeNodePopover();
        void loadVault(slug);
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
  el.zoomReadout.textContent = `${Math.round(state.scale * 100)}%`;
}

function fitToView() {
  const vault = state.activeVault;
  if (!vault || !vault.svg) return;
  const rect = el.canvasViewport.getBoundingClientRect();
  if (rect.width < 40 || rect.height < 40) return;

  const naturalW = Math.max(vault.svgWidth || 400, 1);
  const naturalH = Math.max(vault.svgHeight || 300, 1);
  const padTop = 76;
  const padBottom = 46;
  const padX = 40;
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

    // Remove previous custom badges if re-decorating
    g.querySelectorAll(".moyu-node-badge").forEach((b) => b.remove());

    // Position crisp tiny status/pivot badges on top-right corner of node shape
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
    el.graphMetaChip.textContent = "";
    el.btnUndo.disabled = true;
    el.reportMarkdown.innerHTML = '<div class="md-empty">请选择左侧知识库。</div>';
    el.nodeInspectorCard.innerHTML = "";
    el.evidenceList.innerHTML = "";
    el.sourceEditor.value = "";
    return;
  }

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

  // Top floating bar state
  el.btnUndo.disabled = !vault.canUndo;
  el.btnFocusAll.classList.toggle("active", state.focusDepth === 0);
  el.btnFocus1.classList.toggle("active", state.focusDepth === 1);
  el.btnFocus2.classList.toggle("active", state.focusDepth === 2);

  if (vault.focus) {
    el.graphMetaChip.textContent = `聚焦 ${vault.focus.nodeId} · 显示 ${vault.focus.shownCount}/${vault.focus.totalNodes} 节点（折叠 ${vault.focus.hiddenCount}）`;
  } else {
    el.graphMetaChip.textContent = `${vault.nodes.length} 节点 · ${vault.edges.length} 关系`;
  }

  // Pivot floating pill
  if (vault.pivotNode) {
    const pNode = vault.nodes.find((n) => n.id === vault.pivotNode);
    const shortQ = pNode ? pNode.question.slice(0, 26) : vault.pivotNode;
    el.pivotBannerText.textContent = `Pivot: ${vault.pivotNode} · ${shortQ}`;
    el.pivotBanner.classList.remove("hidden");
  } else {
    el.pivotBanner.classList.add("hidden");
  }

  // Inspector counters
  el.tabEvidenceCount.textContent = String(vault.evidence.length);
  el.tabPivotsCount.textContent = String(Math.max(vault.views.length, (vault.pivotHistory || []).length));

  // Report tab
  el.reportMarkdown.innerHTML = renderMarkdown(vault.reportMd);

  // Source tab
  if (document.activeElement !== el.sourceEditor) {
    el.sourceEditor.value = vault.graphMmd;
  }
  el.sourceError.classList.add("hidden");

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

  el.popLinkHeading.textContent =
    mode === "add-up"
      ? `新增前置问题 → ${state.selectedNodeId}`
      : `${state.selectedNodeId} → 新增衍生问题`;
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
  decorateSvgNodes();
  renderNodeAndEvidencePanel();

  el.popNodeId.textContent = node.id;
  el.popNodeStatus.textContent = STATUS_LABELS[node.status] || node.status;
  el.popNodeStatus.className = `status-pill ${node.status || "draft"}`;
  const evCount = getNodeEvidence(vault, node).length;
  el.popNodeEvCount.textContent = `${evCount} 条证据`;

  el.popLabelInput.value = node.label || node.question || node.id;
  const isPivot = vault.pivotNode === node.id;
  el.popBtnPivot.textContent = isPivot ? "★ 取消 Pivot 中心" : "★ 设为 Pivot 新中心";
  el.popBtnPivot.classList.toggle("is-active", isPivot);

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
      : '<span class="btn-label">⚡ 检索此节点</span>';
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
    if (options.showInSourceError) {
      el.sourceError.textContent = err.message;
      el.sourceError.classList.remove("hidden");
    } else {
      showToast(`操作失败：${err.message}`, { duration: 4200 });
    }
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
  showToast(`正在检索 ${nodeId} 的一手证据…`, { duration: 4500 });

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
      showToast(`检索 ${nodeId} 返回提示：${stat.error}`, { duration: 4500 });
    } else {
      showToast(`已完成 ${nodeId} 检索，入库 ${stat?.itemsCount || 0} 条证据`);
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

  const incoming = vault.edges.filter((e) => e.to === node.id);
  const outgoing = vault.edges.filter((e) => e.from === node.id);
  const nodeById = new Map(vault.nodes.map((n) => [n.id, n]));
  const isHydrating = state.hydratingNodeId === node.id;

  const renderNeighbors = (edges, dir) => {
    if (edges.length === 0) return "";
    const label = dir === "in" ? "前置依赖" : "衍生推导";
    const chips = edges
      .map((e) => {
        const otherId = dir === "in" ? e.from : e.to;
        const other = nodeById.get(otherId);
        const rel = e.label ? `${e.label} · ` : "";
        const text = `${dir === "in" ? "← " : ""}${rel}${otherId}${other ? ` ${other.question.slice(0, 18)}` : ""}${dir === "out" ? " →" : ""}`;
        return `<button class="neighbor-chip" type="button" data-jump-node="${escapeHtml(otherId)}" title="${escapeHtml(other?.question || otherId)}">${escapeHtml(text)}</button>`;
      })
      .join("");
    return `<div class="causal-group"><span class="causal-label">${label}</span>${chips}</div>`;
  };

  el.nodeInspectorCard.innerHTML = `
    <div class="node-insp-head">
      <div class="popover-head-left">
        <span class="mono-pill">${escapeHtml(node.id)}</span>
        <span class="badge-chip neutral">${escapeHtml(ROLE_LABELS[node.role] || node.role)}</span>
        <span class="status-pill ${escapeHtml(node.status)}">${escapeHtml(STATUS_LABELS[node.status] || node.status)}</span>
        ${node.isPivot ? '<span class="badge-chip amber">★ Pivot</span>' : ""}
      </div>
      <div style="display:flex;gap:6px;">
        <button class="btn sm" type="button" id="insp-btn-focus">1-hop</button>
        <button class="btn sm" type="button" id="insp-btn-hydrate" ${state.hydratingNodeId ? "disabled" : ""}>
          ${isHydrating ? '<span class="spinner"></span> 检索中' : "⚡ 检索"}
        </button>
      </div>
    </div>
    <h3 class="node-insp-question">${escapeHtml(node.question)}</h3>
    ${
      node.answer_gist
        ? `<div class="node-gist-box">${escapeHtml(node.answer_gist)}</div>`
        : '<div class="muted-text">该节点尚未记录结论摘要，可点击「⚡ 检索」获取一手证据。</div>'
    }
    ${
      incoming.length > 0 || outgoing.length > 0
        ? `<div class="causal-links">${renderNeighbors(incoming, "in")}${renderNeighbors(outgoing, "out")}</div>`
        : ""
    }
  `;

  el.nodeInspectorCard.querySelector("#insp-btn-focus")?.addEventListener("click", () => {
    void setFocusDepth(1, node.id);
  });
  el.nodeInspectorCard.querySelector("#insp-btn-hydrate")?.addEventListener("click", () => {
    void hydrateNode(node.id);
  });
  el.nodeInspectorCard.querySelectorAll("[data-jump-node]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.jumpNode;
      if (targetId) selectNodeById(targetId, { openPopover: false });
    });
  });

  // Evidence cards
  const linkedEv = getNodeEvidence(vault, node);
  const itemsToShow = state.showAllEvidence ? vault.evidence : linkedEv;
  const reusedShown = itemsToShow.filter((ev) => Boolean(ev.reused_from_vault || ev.reused_from)).length;
  const reuseSuffix = reusedShown > 0 ? ` · 复用 ${reusedShown}` : "";
  el.evidenceSectionTitle.textContent = state.showAllEvidence
    ? `全部知识库证据 (${vault.evidence.length}${reuseSuffix})`
    : `${node.id} 关联证据 (${linkedEv.length}${reuseSuffix})`;
  el.btnToggleAllEvidence.textContent = state.showAllEvidence
    ? `仅看 ${node.id} 证据 (${linkedEv.length})`
    : `查看全部证据 (${vault.evidence.length})`;

  if (itemsToShow.length === 0) {
    el.evidenceList.innerHTML = `<div class="md-empty">${
      state.showAllEvidence ? "当前知识库暂无入库证据。" : `节点 ${escapeHtml(node.id)} 暂无关联证据。`
    }</div>`;
    return;
  }

  el.evidenceList.innerHTML = itemsToShow
    .map((ev, idx) => {
      const sources = Array.isArray(ev.sources) ? ev.sources : ev.source ? [ev.source] : [];
      const rawSnippet = String(ev.snippet || ev.raw_text || ev.readme || "")
        .replace(/^#{1,6}\s+/gm, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      const snippetText = rawSnippet;
      const safeUrl = ev.url || ev.canonical_url || "";
      const metricsParts = [];
      if (ev.metrics?.stars != null) metricsParts.push(`★ ${ev.metrics.stars}`);
      if (ev.published) metricsParts.push(String(ev.published).slice(0, 10));
      return `
        <article class="evidence-card" data-ev-idx="${idx}">
          <div class="evidence-card-top">
            <div>
              ${
                safeUrl
                  ? `<a class="evidence-title" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(ev.title || safeUrl)}</a>`
                  : `<span class="evidence-title">${escapeHtml(ev.title || ev.evidence_id || "未命名证据")}</span>`
              }
            </div>
            ${ev.evidence_id ? `<span class="mono-pill">${escapeHtml(ev.evidence_id)}</span>` : ""}
          </div>
          <div class="evidence-meta-row">
            ${sources.map((s) => `<span class="source-tag">${escapeHtml(s)}</span>`).join("")}
            ${
              ev.reused_from_vault || ev.reused_from
                ? `<span class="badge-chip emerald">复用自 ${escapeHtml(ev.reused_from_vault || ev.reused_from)}</span>`
                : ""
            }
            ${metricsParts.map((m) => `<span class="muted-pill">${escapeHtml(m)}</span>`).join("")}
          </div>
          ${
            snippetText
              ? `<div class="evidence-snippet"><div class="evidence-snippet-text clamped" data-snippet>${escapeHtml(snippetText)}</div></div>
                 ${
                   snippetText.length > 210
                     ? '<button class="link-btn" type="button" data-expand-snippet style="align-self:flex-start;">展开原文摘录</button>'
                     : ""
                 }`
              : ""
          }
        </article>`;
    })
    .join("");

  el.evidenceList.querySelectorAll("[data-expand-snippet]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const card = btn.closest(".evidence-card");
      const box = card?.querySelector("[data-snippet]");
      if (!box) return;
      const expanded = !box.classList.toggle("clamped");
      btn.textContent = expanded ? "收起原文摘录" : "展开原文摘录";
    });
  });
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
  const historyHtml =
    pivotHistory.length > 0
      ? `<div class="pivot-history-strip">
          <div class="muted-text" style="font-size:11.5px;margin-bottom:6px;">已归档 Pivot 历史（${pivotHistory.length} 次）</div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;">
            ${pivotHistory
              .map((ph) => {
                const pid = ph.pivot_node || "Pivot";
                const added = Array.isArray(ph.added_nodes) ? ph.added_nodes.length : 0;
                const dateStr = ph.merged_at ? String(ph.merged_at).slice(0, 10) : "";
                return `<span class="badge-chip violet">${escapeHtml(pid)}${added > 0 ? ` +${added}节点` : ""}${dateStr ? ` · ${escapeHtml(dateStr)}` : ""}</span>`;
              })
              .join("")}
          </div>
        </div>`
      : "";

  if (state.pivotSeed && state.pivotSeed.focal_node) {
    const focal = state.pivotSeed.focal_node;
    const bridges = state.pivotSeed.bridge_edges || [];
    const answered = state.pivotSeed.answered_questions || [];
    el.pivotSeedBox.innerHTML = `
      <div class="node-insp-head">
        <div class="popover-head-left">
          <span class="badge-chip amber">★ 当前 Pivot 1-hop Seed</span>
          <span class="mono-pill">${escapeHtml(focal.id)}</span>
        </div>
        <div style="display:flex;gap:6px;">
          <button class="btn sm" type="button" id="btn-copy-pivot-cmd">复制 CLI</button>
          <button class="btn btn-primary sm" type="button" id="btn-copy-pivot-prompt">复制 Agent 提示词</button>
        </div>
      </div>
      <div style="font-weight:600;font-size:13.5px;">${escapeHtml(focal.question)}</div>
      <div class="muted-text">1-hop 因果桥接：${bridges.length} 条边 · 知识库已核实防重复：${answered.length} 项</div>
      <div class="seed-cmd-box">
        <code class="seed-cmd-code">${escapeHtml(state.pivotSeed.cliCommand || "")}</code>
      </div>
      ${historyHtml}
    `;
    el.pivotSeedBox.querySelector("#btn-copy-pivot-cmd")?.addEventListener("click", () => {
      void copyText(state.pivotSeed.cliCommand || "", "已复制 Pivot CLI 命令");
    });
    el.pivotSeedBox.querySelector("#btn-copy-pivot-prompt")?.addEventListener("click", () => {
      void copyText(state.pivotSeed.promptTemplate || "", "已复制 Agent Pivot 提示词");
    });
  } else {
    el.pivotSeedBox.innerHTML = `
      <div class="muted-text">
        尚未激活 <code>%% PIVOT</code> 中心节点。点击画布任意节点并选择 <strong>★ 设为 Pivot 新中心</strong>，即可生成 O(1) 1-hop Seed 上下文。
      </div>
      ${historyHtml}`;
  }

  const views = vault.views || [];
  if (views.length === 0) {
    el.pivotViewsBar.innerHTML = "";
    el.pivotViewMarkdown.innerHTML = '<div class="md-empty">当前知识库还没有 Pivot 专题视图（<code>views/*.md</code>）。</div>';
    return;
  }

  if (!views.some((v) => v.name === state.activeViewName)) {
    state.activeViewName = views[0].name;
  }

  el.pivotViewsBar.innerHTML = views
    .map(
      (v) =>
        `<button class="view-pill-btn${v.name === state.activeViewName ? " active" : ""}" type="button" data-view-name="${escapeHtml(v.name)}">${escapeHtml(v.nodeId)} · ${escapeHtml(v.title)}</button>`,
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
  decorateSvgNodes();
  renderNodeAndEvidencePanel();
  const svgEl = findNodeSvgEl(nodeId);
  if (openPopover && svgEl) {
    openNodePopover(nodeId, svgEl);
  }
}

/* ==========================================================================
   View 2: System / Plugins / Providers / Orca Bridge
   ========================================================================== */

async function loadSystemInfo() {
  try {
    state.systemInfo = await apiJson("/api/system");
    renderSystemView();
  } catch (err) {
    showToast(`加载系统状态失败：${err.message}`);
  }
}

function renderSystemView() {
  const info = state.systemInfo;
  if (!info) return;

  el.sysKeysHint.textContent = info.keysFileFound
    ? "已检测到 ~/.config/secrets/keys.env（仅展示布尔状态，绝不暴露密钥）"
    : "未检测到 keys.env，可使用 npm run keys 配置检索通道";

  // Providers
  el.providerGrid.innerHTML = (info.providers || [])
    .map((p) => {
      const badge = p.ready
        ? '<span class="badge-chip emerald">就绪</span>'
        : '<span class="badge-chip amber">未配置</span>';
      return `
        <div class="provider-card">
          <div class="provider-card-top">
            <span class="provider-name">${escapeHtml(p.name)}</span>
            ${badge}
          </div>
          <div class="provider-note">${escapeHtml(p.note)}</div>
          <div class="mono muted-text" style="font-size:11px;">${escapeHtml(p.env)}</div>
        </div>`;
    })
    .join("");

  // Plugins
  el.pluginGrid.innerHTML = (info.plugins || [])
    .map((pl) => {
      const statusBadge = pl.installed
        ? '<span class="badge-chip emerald">已安装</span>'
        : '<span class="badge-chip amber">缺失</span>';
      return `
        <article class="plugin-card">
          <div class="plugin-card-head">
            <span class="plugin-name">${escapeHtml(pl.name)} <span class="muted-text mono">v${escapeHtml(pl.version)}</span></span>
            ${statusBadge}
          </div>
          <p class="plugin-desc">${escapeHtml(pl.description)}</p>
          <div class="plugin-metrics">
            <span>Skills: <strong>${pl.skillsCount}</strong></span>
            ${pl.principlesCount > 0 ? `<span>Principles: <strong>${pl.principlesCount}</strong></span>` : ""}
            ${pl.playbooksCount > 0 ? `<span>Playbooks: <strong>${pl.playbooksCount}</strong></span>` : ""}
          </div>
          <div class="plugin-caps">
            ${(pl.capabilities || []).map((c) => `<span class="badge-chip neutral">${escapeHtml(c)}</span>`).join("")}
          </div>
        </article>`;
    })
    .join("");

  // Playbooks
  renderPlaybooksGrid();

  // Orca Bots
  const orca = info.orca || { bots: [] };
  el.orcaRootHint.textContent = orca.botsRoot || "~/.orca/bots";
  if (!orca.bots || orca.bots.length === 0) {
    el.orcaTableWrap.innerHTML =
      '<div class="md-empty" style="border:none;">本机未检测到 <code>~/.orca/bots/*</code> 目录。配置 Orca Bot 后可运行 <code>moyu orca setup --bot &lt;name&gt;</code> 一键挂载技能。</div>';
    return;
  }

  el.orcaTableWrap.innerHTML = `
    <table class="sys-table">
      <thead>
        <tr>
          <th>Bot 名称</th>
          <th>已链接技能套件</th>
          <th>已挂载数量</th>
          <th>一键桥接命令</th>
        </tr>
      </thead>
      <tbody>
        ${orca.bots
          .map((bot) => {
            const tags = [];
            if (bot.hasMoyu) tags.push('<span class="badge-chip cobalt">moyu</span>');
            if (bot.hasPstack) tags.push('<span class="badge-chip emerald">pstack</span>');
            if (bot.hasPele) tags.push('<span class="badge-chip violet">pele</span>');
            if (tags.length === 0) tags.push('<span class="badge-chip neutral">未链接</span>');
            return `
              <tr>
                <td><strong>${escapeHtml(bot.name)}</strong></td>
                <td><div style="display:flex;gap:5px;flex-wrap:wrap;">${tags.join("")}</div></td>
                <td class="mono">${bot.skillsCount}</td>
                <td>
                  <div style="display:flex;align-items:center;gap:8px;">
                    <code class="mono" style="font-size:12px;">${escapeHtml(bot.setupCommand)}</code>
                    <button class="btn sm" type="button" data-copy-cmd="${escapeHtml(bot.setupCommand)}">复制</button>
                  </div>
                </td>
              </tr>`;
          })
          .join("")}
      </tbody>
    </table>`;

  el.orcaTableWrap.querySelectorAll("[data-copy-cmd]").forEach((btn) => {
    btn.addEventListener("click", () => {
      void copyText(btn.dataset.copyCmd || "", "已复制 Orca Bridge 命令");
    });
  });
}

function renderPlaybooksGrid() {
  const pstack = state.systemInfo?.plugins?.find((p) => p.id === "pstack");
  const all = pstack?.playbooks || [];
  const q = state.playbookFilter.trim().toLowerCase();
  const filtered = q
    ? all.filter((pb) => pb.id.toLowerCase().includes(q) || pb.summary.toLowerCase().includes(q))
    : all;

  el.playbooksCount.textContent = String(all.length);
  el.playbookGrid.innerHTML = filtered
    .map(
      (pb) => `
      <div class="playbook-card">
        <span class="playbook-id">${escapeHtml(pb.id)}</span>
        <span class="playbook-summary">${escapeHtml(pb.summary || pb.title)}</span>
      </div>`,
    )
    .join("");
}

/* ==========================================================================
   ⌘K Command Search Palette
   ========================================================================== */

let searchDebounce = null;

function openSearchPalette() {
  state.paletteOpen = true;
  el.searchModal.classList.remove("hidden");
  el.paletteInput.value = "";
  state.paletteResults = [];
  state.paletteIndex = 0;
  el.paletteResults.innerHTML = '<div class="palette-empty">输入关键词开始跨库检索，使用 ↑ ↓ 选择，Enter 直接跳转。</div>';
  el.paletteInput.focus();
}

function closeSearchPalette() {
  state.paletteOpen = false;
  el.searchModal.classList.add("hidden");
}

async function runPaletteSearch(query) {
  const trimmed = query.trim();
  if (!trimmed) {
    state.paletteResults = [];
    el.paletteResults.innerHTML = '<div class="palette-empty">输入关键词开始跨库检索，使用 ↑ ↓ 选择，Enter 直接跳转。</div>';
    return;
  }
  try {
    const data = await apiJson(`/api/search?q=${encodeURIComponent(trimmed)}`);
    state.paletteResults = data.results || [];
    state.paletteIndex = 0;
    renderPaletteResults();
  } catch (err) {
    el.paletteResults.innerHTML = `<div class="palette-empty">检索出错：${escapeHtml(err.message)}</div>`;
  }
}

function renderPaletteResults() {
  if (state.paletteResults.length === 0) {
    el.paletteResults.innerHTML = '<div class="palette-empty">没有找到匹配的问题、证据或报告。</div>';
    return;
  }
  const kindBadge = {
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
              <span class="muted-pill">${escapeHtml(item.vaultTitle)}</span>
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
  switchMainView("vaults");
  state.focusDepth = 0;
  state.focusNodeId = null;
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
  el.ssePill.className = "sse-pill connecting";
  el.sseText.textContent = "连接中";

  sseSource = new EventSource("/api/events");
  sseSource.onopen = () => {
    el.ssePill.className = "sse-pill live";
    el.sseText.textContent = "实时同步";
  };
  sseSource.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === "vault-changed") {
        if (sseRefreshTimer) clearTimeout(sseRefreshTimer);
        sseRefreshTimer = setTimeout(async () => {
          await loadVaultList();
          if (state.activeSlug && (!msg.slug || msg.slug === state.activeSlug)) {
            await loadVault(state.activeSlug, { preserveSelection: true, preserveTransform: true });
          }
        }, 160);
      }
    } catch {
      // ignore malformed SSE event
    }
  };
  sseSource.onerror = () => {
    el.ssePill.className = "sse-pill connecting";
    el.sseText.textContent = "重连中";
  };
}

/* ==========================================================================
   Event Wiring (Pan/Zoom, Popover, Resizer, Modals, Keyboard)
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
  });
}

function setupEvents() {
  // Top navigation & theme
  el.btnToggleRail.addEventListener("click", () => {
    el.leftRail.classList.toggle("collapsed");
  });

  el.navTabs.forEach((tab) => {
    tab.addEventListener("click", () => switchMainView(tab.dataset.view));
  });

  el.btnTheme.addEventListener("click", () => {
    applyTheme(state.theme === "dark" ? "paper" : "dark", true);
  });

  el.btnOpenSearch.addEventListener("click", openSearchPalette);

  // Vault filter
  el.vaultFilter.addEventListener("input", () => {
    state.vaultFilter = el.vaultFilter.value;
    renderVaultList();
  });

  // Canvas floating controls
  el.btnFocusAll.addEventListener("click", () => void setFocusDepth(0));
  el.btnFocus1.addEventListener("click", () => void setFocusDepth(1));
  el.btnFocus2.addEventListener("click", () => void setFocusDepth(2));

  el.btnZoomOut.addEventListener("click", () => {
    const r = el.canvasViewport.getBoundingClientRect();
    zoomAt(0.84, r.left + r.width / 2, r.top + r.height / 2);
  });
  el.btnZoomIn.addEventListener("click", () => {
    const r = el.canvasViewport.getBoundingClientRect();
    zoomAt(1.18, r.left + r.width / 2, r.top + r.height / 2);
  });
  el.btnZoomFit.addEventListener("click", () => fitToView());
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
    await mutateGraph({ op: "update", nodeId: state.selectedNodeId, label }, `已更新节点 ${state.selectedNodeId}`);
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
      wasPivot ? "已取消 Pivot 中心" : `已将 ${state.selectedNodeId} 设为 Pivot 中心`,
      { openPivotTab: !wasPivot },
    );
    closeNodePopover();
  });

  el.popBtnHydrate.addEventListener("click", () => {
    if (state.selectedNodeId) void hydrateNode(state.selectedNodeId);
  });

  el.popBtnFocus1.addEventListener("click", () => {
    if (state.selectedNodeId) void setFocusDepth(1, state.selectedNodeId);
  });

  el.popBtnDelete.addEventListener("click", async () => {
    if (!state.selectedNodeId) return;
    const id = state.selectedNodeId;
    await mutateGraph({ op: "delete", nodeId: id }, `已删除节点 ${id}`, { offerUndo: true });
  });

  // Inspector tabs & controls
  el.inspTabs.forEach((tab) => {
    tab.addEventListener("click", () => switchInspectorTab(tab.dataset.tab));
  });

  el.btnToggleAllEvidence.addEventListener("click", () => {
    state.showAllEvidence = !state.showAllEvidence;
    renderNodeAndEvidencePanel();
  });

  el.btnSourceReset.addEventListener("click", () => {
    if (state.activeVault) {
      el.sourceEditor.value = state.activeVault.graphMmd;
      el.sourceError.classList.add("hidden");
    }
  });

  el.btnSourceSave.addEventListener("click", async () => {
    el.sourceError.classList.add("hidden");
    await mutateGraph(
      { op: "raw", mermaid: el.sourceEditor.value },
      "Mermaid 源码已验证并保存",
      { showInSourceError: true },
    );
  });

  // System view
  el.btnRefreshSystem.addEventListener("click", () => void loadSystemInfo());
  el.playbookFilter.addEventListener("input", () => {
    state.playbookFilter = el.playbookFilter.value;
    renderPlaybooksGrid();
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
      switchMainView("vaults");
      state.focusDepth = 0;
      state.focusNodeId = null;
      await loadVaultList();
      state.activeSlug = created.slug;
      state.activeVault = created;
      state.selectedNodeId = created.nodes[0]?.id || null;
      renderVaultList();
      renderActiveVault({ fit: true });
      showToast(`已创建知识库「${created.title}」`);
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
      else if (!el.newVaultModal.classList.contains("hidden")) closeNewModal();
      else closeNodePopover();
      return;
    }
    const inEditable =
      document.activeElement &&
      ["INPUT", "TEXTAREA"].includes(document.activeElement.tagName);
    if (!inEditable && (ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "z" && !ev.shiftKey) {
      if (state.activeVault?.canUndo) {
        ev.preventDefault();
        void undoGraph();
      }
    }
  });
}

/* ==========================================================================
   Bootstrap
   ========================================================================== */

async function bootstrap() {
  applyTheme(state.theme, false);
  setupCanvasInteractions();
  setupRightResizer();
  setupEvents();
  connectSSE();

  try {
    await loadVaultList({ selectIfEmpty: true });
  } catch (err) {
    showToast(`初始化失败：${err.message}`, { duration: 5000 });
  }
}

void bootstrap();
