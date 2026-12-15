/**
 * @fileoverview pstack Studio v2 Frontend — Minimalist Master–Detail Workspace.
 *
 * Zero emojis, zero badge soup, region-scoped DOM updates (preserving Chinese
 * IME composition and cursor focus), two-column Master–Detail on >=680px and
 * clean drill-down on narrow Auxiliary Side Panes (<680px).
 */

import {
  composePrompt,
  composeQuickNodePrompt,
  composeQuickPlaybookPrompt,
} from '/shared/prompt-composer.mjs';
import {
  computeFlowchartPlacement,
  renderFlowchartSvg,
  toMermaidCode,
} from '/shared/flowchart-svg.mjs';
import {
  extractUserGoalFromMarkdown,
  markdownToWysiwygHtml,
  serializeWysiwygElement,
  syncComposedIntoUserMarkdown,
} from '/shared/markdown-wysiwyg.mjs';

const ZERO_ARG_SKILLS = new Set([
  'ketchup',
  'ketchup-video',
  'bro',
  'setup-pstack',
  'create-verification-skill',
  'maintain-verification-skill',
  'maintain-formal-verification-skill',
]);

const LAUNCH_MODES = [
  {
    id: 'send-current',
    label: '发送到当前对话',
    menuTitle: '直接发送到当前对话',
    desc: '立即发给当前对话执行（不经过输入框）',
  },
  {
    id: 'copy-to-chat',
    label: '复制到剪贴板',
    menuTitle: '复制到剪贴板',
    desc: '复制到剪贴板，去输入框 Ctrl/⌘+V 粘贴后可继续 @文件 或微调',
  },
  {
    id: 'send-new-conv',
    label: '新开对话执行',
    menuTitle: '新开对话执行',
    desc: '在当前项目新建独立对话并直接开始',
  },
];

const FONT_OPTIONS = [
  {
    id: 'system',
    name: '系统默认',
    sample: '简洁清晰 Aa',
    previewStyle: '-apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", sans-serif',
  },
  {
    id: 'sans-cn',
    name: '现代无衬线',
    sample: '工程文档 Aa',
    previewStyle: '"Inter", "Noto Sans SC", "PingFang SC", sans-serif',
  },
  {
    id: 'mono',
    name: '等宽工程风',
    sample: 'Code / 01',
    previewStyle: '"JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace',
  },
  {
    id: 'serif',
    name: '人文衬线',
    sample: '深度阅读 Aa',
    previewStyle: '"Noto Serif SC", "Songti SC", Georgia, serif',
  },
];

const FONT_SIZE_OPTIONS = [
  { size: 12, label: '12px 紧凑' },
  { size: 13, label: '13px 偏小' },
  { size: 14, label: '14px 标准' },
  { size: 15, label: '15px 舒适' },
  { size: 16, label: '16px 偏大' },
  { size: 18, label: '18px 大号' },
  { size: 20, label: '20px 特大' },
  { size: 22, label: '22px 超大' },
];

const MOYU_UI_PREFS_KEY = 'moyu.ui.preferences';
const MOYU_UI_PREFS_CHANNEL = 'moyu-ui-prefs';
const MIN_MOYU_FONT_SIZE = 12;
const MAX_MOYU_FONT_SIZE = 22;
const DEFAULT_MOYU_FONT_SIZE = 14;

function clampMoyuFontSize(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_MOYU_FONT_SIZE;
  return Math.max(MIN_MOYU_FONT_SIZE, Math.min(MAX_MOYU_FONT_SIZE, Math.round(n)));
}

function normalizeFlowchartView(raw) {
  return raw === 'fit' ? 'fit' : 'readable';
}

const studioUiPrefsChannel =
  typeof BroadcastChannel === 'function' ? new BroadcastChannel(MOYU_UI_PREFS_CHANNEL) : null;

const SETTINGS_TABS = [
  { id: 'general', title: '通用', sub: 'General' },
  { id: 'playbooks', title: '流程', sub: 'Playbooks' },
  { id: 'skills', title: '技能', sub: 'Skills' },
  { id: 'principles', title: '原则', sub: 'Principles' },
];

const urlParams = new URLSearchParams(window.location.search);
const isMoyuEmbed = urlParams.get('embed') === 'moyu';
const isQuickMode = urlParams.get('mode') === 'quick';
const isTauriShell = urlParams.get('shell') === 'tauri';
const initialThemeParam = urlParams.get('theme');
const initialExpandDirParam = urlParams.get('expandDir');
const initialAnchorVParam = urlParams.get('anchorV');
const initialPlaybookParam = urlParams.get('playbook');
const initialSkillParam = urlParams.get('skill');
const initialPrincipleParam = urlParams.get('principle');

if (isMoyuEmbed) {
  document.documentElement.setAttribute('data-embed', 'moyu');
}
if (isQuickMode) {
  document.documentElement.setAttribute('data-mode', 'quick');
  document.documentElement.setAttribute('data-quick-stage', 'list');
  document.documentElement.setAttribute(
    'data-expand-dir',
    initialExpandDirParam === 'right' ? 'right' : 'left'
  );
  document.documentElement.setAttribute(
    'data-anchor-v',
    initialAnchorVParam === 'above' ? 'above' : 'below'
  );
}
if (isTauriShell) {
  document.documentElement.setAttribute('data-shell', 'tauri');
}

function loadSavedLaunchMode() {
  try {
    const saved = window.localStorage?.getItem('pstack_studio_launch_mode');
    if (LAUNCH_MODES.some((m) => m.id === saved)) return saved;
  } catch {
    // Ignore restricted storage
  }
  return isMoyuEmbed ? 'copy-to-chat' : 'send-current';
}

function loadLocalUiPrefs() {
  let themeMode = 'auto';
  let fontFamily = 'system';
  let fontSize = DEFAULT_MOYU_FONT_SIZE;
  let flowchartView = 'readable';
  let quickStage2Size = null;
  try {
    const rawStudio = window.localStorage?.getItem('pstack_studio_ui_prefs');
    if (rawStudio) {
      const parsed = JSON.parse(rawStudio);
      if (['auto', 'light', 'dark'].includes(parsed.themeMode)) themeMode = parsed.themeMode;
      if (FONT_OPTIONS.some((f) => f.id === parsed.fontFamily)) fontFamily = parsed.fontFamily;
      if (Number.isFinite(Number(parsed.fontSize))) fontSize = clampMoyuFontSize(parsed.fontSize);
      if (parsed.flowchartView) flowchartView = normalizeFlowchartView(parsed.flowchartView);
    }
    const rawMoyu = window.localStorage?.getItem(MOYU_UI_PREFS_KEY);
    if (rawMoyu) {
      const parsedMoyu = JSON.parse(rawMoyu);
      if (Number.isFinite(Number(parsedMoyu.fontSize))) {
        fontSize = clampMoyuFontSize(parsedMoyu.fontSize);
      }
      if (parsedMoyu.flowchartView) {
        flowchartView = normalizeFlowchartView(parsedMoyu.flowchartView);
      }
      if (
        parsedMoyu.quickStage2Size &&
        typeof parsedMoyu.quickStage2Size === 'object' &&
        Number.isFinite(Number(parsedMoyu.quickStage2Size.width)) &&
        Number.isFinite(Number(parsedMoyu.quickStage2Size.height))
      ) {
        quickStage2Size = {
          width: Math.max(680, Math.min(1440, Math.round(Number(parsedMoyu.quickStage2Size.width)))),
          height: Math.max(440, Math.min(960, Math.round(Number(parsedMoyu.quickStage2Size.height)))),
        };
      }
    }
  } catch {
    // Ignore restricted storage
  }
  return { themeMode, fontFamily, fontSize, flowchartView, quickStage2Size };
}

function saveLocalUiPrefs(ui) {
  try {
    const fontSize = clampMoyuFontSize(ui?.fontSize);
    const flowchartView = normalizeFlowchartView(ui?.flowchartView);
    window.localStorage?.setItem(
      'pstack_studio_ui_prefs',
      JSON.stringify({
        themeMode: ui?.themeMode || state.themeMode,
        fontFamily: ui?.fontFamily || state.fontFamily,
        fontSize,
        flowchartView,
      })
    );
    window.localStorage?.setItem(
      MOYU_UI_PREFS_KEY,
      JSON.stringify({
        fontSize,
        flowchartView,
        quickStage2Size: ui?.quickStage2Size !== undefined ? ui.quickStage2Size : state.quickStage2Size || null,
      })
    );
  } catch {
    // Ignore restricted storage
  }
}

function loadLocalUsage() {
  try {
    const raw = window.localStorage?.getItem('pstack_studio_usage');
    if (raw) {
      const p = JSON.parse(raw);
      return {
        presets: p?.presets && typeof p.presets === 'object' ? p.presets : {},
        playbooks: p?.playbooks && typeof p.playbooks === 'object' ? p.playbooks : {},
        skills: p?.skills && typeof p.skills === 'object' ? p.skills : {},
        principles: p?.principles && typeof p.principles === 'object' ? p.principles : {},
      };
    }
  } catch {
    // Ignore restricted storage
  }
  return { presets: {}, playbooks: {}, skills: {}, principles: {} };
}

function saveLocalUsage(usage) {
  try {
    window.localStorage?.setItem('pstack_studio_usage', JSON.stringify(usage));
  } catch {
    // Ignore restricted storage
  }
}

const initialUiPrefs = loadLocalUiPrefs();
const resolvedInitialThemeMode =
  (isMoyuEmbed || isQuickMode) && initialThemeParam
    ? initialThemeParam === 'dark'
      ? 'dark'
      : 'light'
    : initialUiPrefs.themeMode;

const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

const state = {
  catalog: null,
  health: null,
  updateInfo: null,
  updateChecking: false,
  updateApplying: false,
  workspaceUris: [],
  resolvedProjectId: '',
  themeMode: resolvedInitialThemeMode, // 'auto' | 'light' | 'dark'
  fontFamily: initialUiPrefs.fontFamily, // 'system' | 'sans-cn' | 'mono' | 'serif'
  fontSize: initialUiPrefs.fontSize, // 12..22
  flowchartView: initialUiPrefs.flowchartView || 'readable', // 'readable' | 'fit'
  quickStage2Size: initialUiPrefs.quickStage2Size || null,
  settingsOpen: false,
  settingsTab: 'general', // 'general' | 'playbooks' | 'skills' | 'principles'
  settingsDraft: {
    playbookIdea: '',
    skillPath: '',
    skillLabel: '',
    skillIdea: '',
    prinTitleZh: '',
    prinSlug: '',
    prinGroup: 'core',
    prinSummary: '',
  },
  usage: loadLocalUsage(),

  // Master list state (Playbooks only, usage-ranked)
  selectedNavKey: 'playbook:bug-fix',
  lastPlaybookId: 'bug-fix',
  viewingPrincipleId: null,
  mobileDetailOpen: false,

  // Composer state (WYSIWYG Markdown top + 3-layer option shelf below)
  customizeOpen: true,
  layerOpen: { native: true, skills: true, principles: true },
  showAllShelfSkills: true,
  showAllShelfPrinciples: true,
  launchMode: loadSavedLaunchMode(),
  launchMenuOpen: false,
  lang: 'zh', // 'zh' | 'en'

  primary: { type: 'playbook', id: 'bug-fix' },
  activeNodeId: null,
  addonSkills: ['tdd'],
  principles: ['principle-fix-root-causes', 'principle-prove-it-works'],
  constraints: ['repro-first', 'real-proof'],
  nativeModifiers: [],
  goal: '',
  doneCheck: '',
  goalPlaceholder: '描述具体缺陷现象、触发路径或异常日志…',
  doneCheckPlaceholder: '原复现路径验证通过，关联流程无回归',
  markdownDoc: '',
  lastEmptyWarnAt: 0,
  sending: false,

  // Source Markdown / Flowchart Lightbox Modal
  canvasZoom: 100, // 75..140
  modal: null, // { kind: 'source'|'flowchart', title?, relPath?, content?, loading?, graph? }

  // Quick-copy floating ball mode (`?mode=quick`, 2-stage progressive cascade)
  quickStage: 'list', // 'list' | 'detail'
  quickActivePlaybookId: null,
  quickExpandDir: initialExpandDirParam === 'right' ? 'right' : 'left',
  quickAnchorV: initialAnchorVParam === 'above' ? 'above' : 'below',
  quickFocusIndex: 0,
  quickVisiblePlaybookIds: [],
  quickFilter: '',
  quickPinned: false,
  copiedNodeId: null,
  copiedPlaybookFlash: false,
  desktopDisplay: {
    effectiveScale: 1.0,
    autoDetectedScale: 1.0,
    uiScale: null,
    isAuto: true,
  },
};

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function resolveStudioUrl(url) {
  const base = String(window.__STUDIO_BASE_PATH__ || '').replace(/\/+$/, '');
  if (!base || typeof url !== 'string' || !url.startsWith('/')) return url;
  if (url === base || url.startsWith(`${base}/`)) return url;
  return `${base}${url}`;
}

function apiFetch(url, options = {}) {
  const targetUrl = resolveStudioUrl(url);
  if (window.sidecar?.fetch) {
    return window.sidecar.fetch(targetUrl, options);
  }
  const headers = new Headers(options.headers || {});
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  return fetch(targetUrl, { ...options, headers });
}

let toastTimer = null;
function showToast(msg, durationMs = 2600) {
  const el = document.getElementById('toast-el');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), durationMs);
}

function isDarkCssColor(raw) {
  const hex = raw.match(/^#([0-9a-f]{3,8})$/i);
  if (hex) {
    let h = hex[1];
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return 0.299 * r + 0.587 * g + 0.114 * b < 128;
  }
  const rgb = raw.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
  if (rgb) {
    return 0.299 * Number(rgb[1]) + 0.587 * Number(rgb[2]) + 0.114 * Number(rgb[3]) < 128;
  }
  return false;
}

function applyThemeAttr() {
  const root = document.documentElement;
  if (state.themeMode === 'dark') {
    root.setAttribute('data-theme', 'dark');
  } else if (state.themeMode === 'light') {
    root.removeAttribute('data-theme');
  } else if (isQuickMode) {
    if (window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
      root.setAttribute('data-theme', 'dark');
    } else {
      root.removeAttribute('data-theme');
    }
  } else {
    const bg = getComputedStyle(root).getPropertyValue('--background').trim();
    if (bg && isDarkCssColor(bg)) {
      root.setAttribute('data-theme', 'dark');
    } else if (!bg && window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
      root.setAttribute('data-theme', 'dark');
    } else {
      root.removeAttribute('data-theme');
    }
  }
}

function applyUiPreferences() {
  applyThemeAttr();
  const root = document.documentElement;
  if (state.fontFamily && state.fontFamily !== 'system') {
    root.setAttribute('data-font', state.fontFamily);
  } else {
    root.removeAttribute('data-font');
  }
  const size = clampMoyuFontSize(state.fontSize);
  state.fontSize = size;
  root.style.setProperty('--moyu-font-size', `${size}px`);
  root.style.setProperty('--ps-base-size', `${size}px`);
}

function getPlaybookUsage(id) {
  return Number(state.usage?.playbooks?.[id] || 0);
}

function getSkillUsage(id) {
  return Number(state.usage?.skills?.[id] || 0);
}

function getPrincipleUsage(id) {
  return Number(state.usage?.principles?.[id] || 0);
}

function sortByUsageDesc(items, scoreFn) {
  return items
    .map((item, idx) => ({ item, idx, score: scoreFn(item) }))
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx))
    .map((x) => x.item);
}

function recordCurrentDispatchUsage() {
  const playbookId = state.primary.type === 'playbook' ? state.primary.id : '';
  const skillIds = [
    ...(state.primary.type === 'skill' ? [state.primary.id] : []),
    ...state.addonSkills,
  ];
  const principleIds = [...state.principles];

  // Optimistic update for immediate sorting feedback
  if (playbookId) {
    state.usage.playbooks[playbookId] = (state.usage.playbooks[playbookId] || 0) + 1;
  }
  for (const sid of new Set(skillIds)) {
    state.usage.skills[sid] = (state.usage.skills[sid] || 0) + 1;
  }
  for (const pid of new Set(principleIds)) {
    state.usage.principles[pid] = (state.usage.principles[pid] || 0) + 1;
  }
  saveLocalUsage(state.usage);
  renderSidebarList();
  renderStageRegion();
  if (state.settingsOpen) renderSettingsRegion();

  void apiFetch('/api/usage/record', {
    method: 'POST',
    body: JSON.stringify({ playbookId, skillIds, principleIds }),
  })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      if (data?.usage) {
        state.usage = data.usage;
        saveLocalUsage(state.usage);
        renderSidebarList();
        renderStageRegion();
        if (state.settingsOpen) renderSettingsRegion();
      }
    })
    .catch(() => {});
}

function getComposed() {
  if (!state.catalog) {
    return { prompt: '', titleSuggestion: 'pstack', hasPlaceholder: true, hostOnlySlashes: [] };
  }
  return composePrompt(state, state.catalog);
}

function captureUserGoalFromEditor() {
  const editorEl = document.getElementById('wysiwyg-editor');
  if (editorEl) {
    state.markdownDoc = serializeWysiwygElement(editorEl);
    const slot = editorEl.querySelector('.md-goal-slot');
    if (slot) {
      const val = (slot.textContent || '').replace(/\u00a0/g, ' ').trim();
      const nextGoal = !val || /^<.+>$/.test(val) ? '' : val;
      // Do not overwrite user goal with a skill's built-in examplePrompt unless user edited it
      if (state.primary.type === 'skill') {
        const curSkill = findSkill(state.primary.id);
        const curExampleTail = curSkill?.examplePrompt
          ? extractUserGoalFromMarkdown(curSkill.examplePrompt)
          : '';
        if (curExampleTail && nextGoal === curExampleTail && !state.goal) {
          return;
        }
      }
      state.goal = nextGoal;
      return;
    }
  }
  const extracted = extractUserGoalFromMarkdown(state.markdownDoc);
  if (extracted) {
    state.goal = extracted;
  }
}

function getEffectivePrompt() {
  captureUserGoalFromEditor();
  return (state.markdownDoc || getComposed().prompt).trim();
}

function resetMarkdownFromState() {
  state.markdownDoc = getComposed().prompt;
}

function syncMarkdownFromOptions({ flash = true } = {}) {
  const editorEl = document.getElementById('wysiwyg-editor');
  if (editorEl) {
    state.markdownDoc = serializeWysiwygElement(editorEl);
  }
  const fresh = getComposed().prompt;
  state.markdownDoc = syncComposedIntoUserMarkdown({
    currentMarkdown: state.markdownDoc,
    freshComposedMarkdown: fresh,
    primaryType: state.primary.type,
    constraints: state.catalog?.constraints || [],
  });

  if (flash) {
    requestAnimationFrame(() => {
      const el = document.getElementById('wysiwyg-editor');
      if (el) {
        el.classList.remove('sync-flash');
        void el.offsetWidth;
        el.classList.add('sync-flash');
      }
    });
  }
}

function findPlaybook(id) {
  return state.catalog?.playbooks.find((p) => p.id === id) || null;
}

function findSkill(id) {
  return state.catalog?.skills.find((s) => s.id === id) || null;
}

function findPrinciple(id) {
  return state.catalog?.principles.find((p) => p.id === id) || null;
}

function findScenarioTitle(scId) {
  return state.catalog?.scenarios.find((s) => s.id === scId)?.titleZh || '';
}

function recordExplicitSkillUsage(skillId) {
  if (!skillId) return;
  state.usage.skills[skillId] = (state.usage.skills[skillId] || 0) + 1;
  saveLocalUsage(state.usage);
  renderStageRegion();
  if (state.settingsOpen) renderSettingsRegion();

  void apiFetch('/api/usage/record', {
    method: 'POST',
    body: JSON.stringify({ skillIds: [skillId] }),
  })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      if (data?.usage) {
        state.usage = data.usage;
        saveLocalUsage(state.usage);
        renderStageRegion();
      }
    })
    .catch(() => {});
}

function groupSkillsByLine(skillsList) {
  const configuredLines =
    Array.isArray(state.catalog?.skillLines) && state.catalog.skillLines.length > 0
      ? state.catalog.skillLines
      : [
          { id: 'verify', titleZh: '验证与校验', titleEn: 'Verification' },
          { id: 'understand', titleZh: '理解与表达', titleEn: 'Understand & Prompt' },
          { id: 'retro', titleZh: '复盘与沉淀', titleEn: 'Recap & Retro' },
          { id: 'engineering', titleZh: '工程实践与入口', titleEn: 'Practice & Entry' },
        ];
  const lineOrder = new Map(configuredLines.map((l, i) => [l.id, i]));
  const lineMeta = new Map(configuredLines.map((l) => [l.id, l]));

  const buckets = new Map();
  for (const sk of skillsList) {
    const hasConfiguredLine = Boolean(sk.line && lineMeta.has(sk.line));
    let key;
    let label;
    let isBuiltinLine = false;

    if (hasConfiguredLine) {
      const lm = lineMeta.get(sk.line);
      key = lm.id;
      label = lm.titleZh;
      isBuiltinLine = true;
    } else if (sk.origin === 'builtin') {
      const lm = lineMeta.get('engineering') || { id: 'engineering', titleZh: '工程实践与入口' };
      key = lm.id;
      label = lm.titleZh;
      isBuiltinLine = true;
    } else {
      const authorKey = sk.author || 'other';
      key = `ext:${authorKey}`;
      label = sk.authorLabel || (authorKey === 'other' ? '扩展技能' : `@${authorKey}`);
      isBuiltinLine = false;
    }

    if (!buckets.has(key)) {
      buckets.set(key, {
        key,
        label,
        isBuiltinLine,
        items: [],
      });
    }
    buckets.get(key).items.push(sk);
  }

  const groups = [];
  for (const g of buckets.values()) {
    g.items = sortByUsageDesc(g.items, (s) => getSkillUsage(s.id));
    g.totalUsage = g.items.reduce((sum, s) => sum + getSkillUsage(s.id), 0);
    groups.push(g);
  }

  groups.sort((a, b) => {
    if (a.isBuiltinLine && b.isBuiltinLine) {
      return (lineOrder.get(a.key) ?? 99) - (lineOrder.get(b.key) ?? 99);
    }
    if (a.isBuiltinLine !== b.isBuiltinLine) {
      return a.isBuiltinLine ? -1 : 1;
    }
    if (a.key === 'ext:other') return 1;
    if (b.key === 'ext:other') return -1;
    if (b.totalUsage !== a.totalUsage) return b.totalUsage - a.totalUsage;
    return a.key.localeCompare(b.key);
  });

  return groups;
}

function renderSkillPillWithHoverCard(s) {
  const on = state.addonSkills.includes(s.id);
  const originBadge =
    s.origin === 'workspace'
      ? '<span class="origin-tag">项目默认</span>'
      : s.origin === 'global'
        ? '<span class="origin-tag">全局默认</span>'
        : s.origin === 'external'
          ? '<span class="origin-tag">外部挂载</span>'
          : s.origin === 'custom'
            ? '<span class="origin-tag">自定义</span>'
            : '';

  return `
    <span class="skill-pill-wrap">
      <button
        type="button"
        class="opt-pill skill-pill-btn ${on ? 'on' : ''}"
        data-action="toggle-addon-skill"
        data-id="${esc(s.id)}"
      >
        <span>${esc(s.slash)} ${esc(s.titleZh)}</span>
      </button>
      <div class="skill-hover-card" role="tooltip">
        <div class="shc-top">
          <span class="shc-slash">${esc(s.slash)}</span>
          ${originBadge}
        </div>
        <div class="shc-desc">${esc(s.shortDesc || s.titleZh)}</div>
        <div class="shc-actions">
          <button type="button" class="shc-btn shc-btn-primary" data-action="run-skill-solo" data-id="${esc(s.id)}">单跑此技能</button>
          <button type="button" class="shc-btn" data-action="copy-skill-slash" data-id="${esc(s.id)}">复制命令</button>
        </div>
      </div>
    </span>
  `;
}

function hasTauriBridge() {
  return (
    typeof window.__MOYU_QUICK_BRIDGE__?.invoke === 'function' ||
    typeof window.__TAURI__?.core?.invoke === 'function'
  );
}

function invokeTauri(cmd, args) {
  const bridgeFn = window.__MOYU_QUICK_BRIDGE__?.invoke;
  if (typeof bridgeFn === 'function') {
    try {
      return Promise.resolve(bridgeFn(cmd, args)).catch(() => null);
    } catch {
      return Promise.resolve(null);
    }
  }
  const fn = window.__TAURI__?.core?.invoke;
  if (typeof fn !== 'function') return Promise.resolve(null);
  try {
    return Promise.resolve(fn(cmd, args)).catch(() => {
      if (
        typeof cmd === 'string' &&
        (cmd.startsWith('ball_') ||
          cmd === 'get_desktop_display' ||
          cmd === 'set_desktop_ui_scale')
      ) {
        window.__MOYU_QUICK_BRIDGE__?.send?.(cmd, args || {});
      }
      return null;
    });
  } catch {
    if (typeof cmd === 'string' && cmd.startsWith('ball_')) {
      window.__MOYU_QUICK_BRIDGE__?.send?.(cmd, args || {});
    }
    return Promise.resolve(null);
  }
}

function syncQuickShellAttrs() {
  if (!isQuickMode) return;
  const root = document.documentElement;
  const shell = document.getElementById('quick-shell');
  const detailCard = document.getElementById('quick-detail-card');
  const pinBtn = document.getElementById('quick-pin-btn');

  root.setAttribute('data-quick-stage', state.quickStage);
  root.setAttribute('data-expand-dir', state.quickExpandDir);
  root.setAttribute('data-anchor-v', state.quickAnchorV);

  if (shell) {
    shell.setAttribute('data-quick-stage', state.quickStage);
    shell.setAttribute('data-expand-dir', state.quickExpandDir);
    shell.setAttribute('data-side', state.quickExpandDir);
    shell.setAttribute('data-anchor-v', state.quickAnchorV);
  }
  root.setAttribute('data-side', state.quickExpandDir);
  if (detailCard) {
    detailCard.setAttribute('data-side', state.quickExpandDir);
    detailCard.setAttribute('aria-hidden', state.quickStage === 'detail' ? 'false' : 'true');
  }
  if (pinBtn) {
    pinBtn.classList.toggle('active', Boolean(state.quickPinned));
    pinBtn.setAttribute('aria-pressed', state.quickPinned ? 'true' : 'false');
    pinBtn.title = state.quickPinned ? '已固定（复制后不自动收起）' : '固定面板（复制后不自动收起）';
  }
}

function applyQuickLayoutPayload(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (payload.expandDir === 'left' || payload.expandDir === 'right') {
    state.quickExpandDir = payload.expandDir;
  }
  if (payload.anchorV === 'below' || payload.anchorV === 'above') {
    state.quickAnchorV = payload.anchorV;
  }
  syncQuickShellAttrs();
}

function openQuickDetail(playbookId) {
  const pb = findPlaybook(playbookId);
  if (!pb) return;
  state.quickStage = 'detail';
  state.quickActivePlaybookId = pb.id;
  state.primary = { type: 'playbook', id: pb.id };
  state.selectedNavKey = `playbook:${pb.id}`;
  state.copiedNodeId = null;
  state.copiedPlaybookFlash = false;

  const idx = state.quickVisiblePlaybookIds.indexOf(pb.id);
  if (idx >= 0) state.quickFocusIndex = idx;

  syncQuickShellAttrs();
  renderSidebarList();
  renderStageRegion();
  void invokeTauri('ball_set_quick_stage', { stage: 'detail' }).then((layout) => {
    if (layout) applyQuickLayoutPayload(layout);
  });
}

function collapseQuickDetail() {
  state.quickStage = 'list';
  state.quickActivePlaybookId = null;
  state.copiedNodeId = null;
  state.copiedPlaybookFlash = false;
  syncQuickShellAttrs();
  renderSidebarList();
  renderStageRegion();
  void invokeTauri('ball_set_quick_stage', { stage: 'list' }).then((layout) => {
    if (layout) applyQuickLayoutPayload(layout);
  });
}

function resetQuickToList() {
  state.quickFilter = '';
  state.quickStage = 'list';
  state.quickActivePlaybookId = null;
  state.quickFocusIndex = 0;
  state.copiedNodeId = null;
  state.copiedPlaybookFlash = false;
  const inp = document.getElementById('quick-search-input');
  const clr = document.getElementById('quick-search-clear');
  if (inp) inp.value = '';
  if (clr) clr.classList.add('hidden');
  syncQuickShellAttrs();
  renderSidebarList();
  renderStageRegion();
  requestAnimationFrame(() => {
    const searchEl = document.getElementById('quick-search-input');
    if (searchEl) searchEl.focus();
  });
}

function mountShell() {
  const root = document.getElementById('studio-root');
  if (isQuickMode) {
    root.innerHTML = `
      <div
        id="quick-shell"
        class="quick-shell"
        data-quick-stage="${esc(state.quickStage)}"
        data-expand-dir="${esc(state.quickExpandDir)}"
        data-side="${esc(state.quickExpandDir)}"
        data-anchor-v="${esc(state.quickAnchorV)}"
      >
        <aside id="quick-sidebar-card" class="quick-card quick-sidebar-card" aria-label="Playbooks">
          <header class="quick-sidebar-header">
            <span class="quick-sidebar-title">Playbooks</span>
            <div class="quick-sidebar-controls">
              <button
                id="quick-pin-btn"
                type="button"
                class="quick-icon-btn ${state.quickPinned ? 'active' : ''}"
                data-action="toggle-quick-pin"
                aria-pressed="${state.quickPinned ? 'true' : 'false'}"
                title="固定面板（复制后不自动收起）"
                aria-label="固定面板"
              >
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
                  <path d="M9.8 2.4 13.6 6.2 12 7.8l-.6-.6-2.8 2.8.5 2-.9.9-2.4-2.4-2.8 2.8-.6-.6 2.8-2.8-2.4-2.4.9-.9 2 .5L8.8 4.2l-.6-.6 1.6-1.2Z" stroke-linejoin="round"></path>
                </svg>
              </button>
              <button
                id="quick-close-btn"
                type="button"
                class="quick-icon-btn"
                data-action="close-quick-window"
                title="关闭 (Esc)"
                aria-label="关闭"
              >
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" aria-hidden="true">
                  <path d="M4 4l8 8M12 4l-8 8"></path>
                </svg>
              </button>
            </div>
          </header>
          <div class="quick-search-box">
            <div class="search-wrap quick-search-wrap">
              <svg class="search-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
                <circle cx="7" cy="7" r="4.5"></circle>
                <path d="M10.4 10.4 13.8 13.8" stroke-linecap="round"></path>
              </svg>
              <input
                id="quick-search-input"
                type="search"
                class="search-input quick-search-input"
                placeholder="搜索 Playbook…"
                autocomplete="off"
                spellcheck="false"
                aria-label="搜索 Playbook"
              />
              <button
                id="quick-search-clear"
                type="button"
                class="search-clear hidden"
                data-action="clear-quick-search"
                title="清空搜索"
              >×</button>
            </div>
          </div>
          <div id="sidebar-list" class="nav-list quick-nav-list" role="listbox" aria-label="Playbook 列表"></div>
        </aside>

        <section
          id="quick-detail-card"
          class="quick-card quick-detail-card"
          data-side="${esc(state.quickExpandDir)}"
          aria-label="Playbook 流程图详情"
          aria-hidden="${state.quickStage === 'detail' ? 'false' : 'true'}"
        >
          <div id="stage-region" class="quick-detail-inner"></div>
          <div class="quick-resize-edge edge-left" data-resize-edge="left" title="拖拽调整宽度"></div>
          <div class="quick-resize-edge edge-right" data-resize-edge="right" title="拖拽调整宽度"></div>
          <div class="quick-resize-edge edge-bottom" data-resize-edge="bottom" title="拖拽调整高度"></div>
          <div class="quick-resize-corner corner-bl" data-resize-edge="bottom-left" title="拖拽调整面板大小">
            <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true">
              <path d="M2 5v5h5M5 8.5 1.5 5"/>
            </svg>
          </div>
          <div class="quick-resize-corner corner-br" data-resize-edge="bottom-right" title="拖拽调整面板大小">
            <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true">
              <path d="M10 5v5H5M7 8.5 10.5 5"/>
            </svg>
          </div>
        </section>

        <div id="toast-el" class="toast hidden"></div>
      </div>
    `;

    const searchInput = document.getElementById('quick-search-input');
    const clearBtn = document.getElementById('quick-search-clear');
    if (searchInput) {
      searchInput.addEventListener('input', (ev) => {
        state.quickFilter = ev.target.value || '';
        state.quickFocusIndex = 0;
        if (clearBtn) clearBtn.classList.toggle('hidden', !state.quickFilter.trim());
        renderSidebarList();
      });
    }

    syncQuickShellAttrs();
    bindQuickWindowDragAndResize();
    root.addEventListener('click', handleDelegatedClick);
    window.addEventListener('keydown', handleGlobalKeydown);
    return;
  }

  const pbCount = state.catalog?.counts?.playbooks || 26;
  const skCount = state.catalog?.counts?.skills || 37;
  const prCount = state.catalog?.counts?.principles || 24;
  const topbarLeftHtml = isMoyuEmbed
    ? `<span class="embed-subbar-label">pstack Studio · ${pbCount} Playbooks · ${skCount} Skills · ${prCount} Principles · 点击流程节点可定位并组装指令</span>`
    : `<span class="brand">pstack</span>`;
  root.innerHTML = `
    <header class="topbar">
      <div class="topbar-left">
        ${topbarLeftHtml}
      </div>

      <div class="topbar-right">
        <span id="topbar-update-slot"></span>
        <button id="settings-btn" type="button" class="quiet-icon-btn" data-action="toggle-settings" title="打开插件设置">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" aria-hidden="true">
            <circle cx="8" cy="8" r="2.3"></circle>
            <path d="M8 1.8v1.5M8 12.7v1.5M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M1.8 8h1.5M12.7 8h1.5M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1" stroke-linecap="round"></path>
          </svg>
          <span id="settings-btn-label">设置</span>
        </button>
      </div>
    </header>

    <div id="workspace-grid" class="workspace">
      <aside class="sidebar">
        <div id="sidebar-list" class="nav-list"></div>
      </aside>

      <main id="stage-scroll" class="stage">
        <div id="stage-region" class="stage-inner"></div>
      </main>
    </div>

    <div id="settings-view" class="settings-workspace hidden"></div>

    <div id="modal-region"></div>
    <div id="toast-el" class="toast hidden"></div>
  `;

  root.addEventListener('click', handleDelegatedClick);
  window.addEventListener('keydown', handleGlobalKeydown);
}

function syncMobileClass() {
  document.getElementById('workspace-grid')?.classList.toggle('mobile-detail', state.mobileDetailOpen);
}

function syncSettingsVisibility() {
  const wsEl = document.getElementById('workspace-grid');
  const setEl = document.getElementById('settings-view');
  const btn = document.getElementById('settings-btn');
  const lbl = document.getElementById('settings-btn-label');
  if (wsEl) wsEl.classList.toggle('hidden', state.settingsOpen);
  if (setEl) setEl.classList.toggle('hidden', !state.settingsOpen);
  if (btn) btn.classList.toggle('active', state.settingsOpen);
  if (lbl) lbl.textContent = state.settingsOpen ? '返回工作台' : '设置';
}

function formatCheckedTime(isoStr) {
  if (!isoStr) return '尚未检查';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '尚未检查';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderTopbarUpdateSlot() {
  const slot = document.getElementById('topbar-update-slot');
  if (!slot) return;
  const info = state.updateInfo;
  if (!info || !info.hasUpdate || info.dismissed) {
    slot.innerHTML = '';
    return;
  }
  const badgeText =
    info.aheadBy > 0
      ? `有更新 (+${info.aheadBy})`
      : info.mode === 'version' && info.remoteVersion
        ? `有更新 v${info.remoteVersion}`
        : '有更新';
  slot.innerHTML = `
    <button
      type="button"
      class="topbar-update-pill"
      data-action="open-update-modal"
      title="检测到插件新版本，点击查看详情并一键更新"
    >
      <span class="topbar-update-dot" aria-hidden="true"></span>
      <span>${esc(badgeText)}</span>
    </button>
  `;
}

function renderAll() {
  applyUiPreferences();
  syncSettingsVisibility();
  renderTopbarUpdateSlot();
  renderSidebarList();
  renderStageRegion();
  if (state.settingsOpen) {
    renderSettingsRegion();
  }
  renderModalRegion();
  syncMobileClass();
}

// ---------------------------------------------------------------------------
// Left Sidebar Rendering (Playbooks Only, Usage-Frequency Ranked)
// ---------------------------------------------------------------------------

function renderSidebarList() {
  const el = document.getElementById('sidebar-list');
  if (!el || !state.catalog) return;
  el.innerHTML = renderGroupedPlaybooks();
}

function renderNavRow({ navKey, action, id, title, enLabel, active, origin = '' }) {
  const originTag =
    origin === 'custom'
      ? '<span class="origin-tag">自定义</span>'
      : origin === 'external'
        ? '<span class="origin-tag">外部</span>'
        : '';
  return `
    <button
      type="button"
      class="nav-item ${active ? 'active' : ''}"
      data-action="${action}"
      data-id="${esc(id)}"
      data-nav-key="${esc(navKey)}"
    >
      <div class="nav-item-top">
        <span class="nav-item-title-wrap">
          <span class="nav-item-title">${esc(title)}</span>
          ${originTag}
        </span>
        <span class="nav-item-meta">
          <span class="nav-item-en">${esc(enLabel)}</span>
        </span>
      </div>
    </button>
  `;
}

function matchesQuickFilter(pb, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  const hay = [pb.id, pb.titleZh, pb.titleEn, pb.shortDesc, pb.whenToUse]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

function renderQuickNavRow(pb, idx) {
  const isSelected = state.quickStage === 'detail' && state.quickActivePlaybookId === pb.id;
  const isFocused = idx === state.quickFocusIndex;
  const stepCount = pb.rawStepCount || (Array.isArray(pb.steps) ? pb.steps.length : 0);
  return `
    <button
      type="button"
      role="option"
      aria-selected="${isSelected ? 'true' : 'false'}"
      class="quick-nav-item ${isSelected ? 'active' : ''} ${isFocused ? 'focused' : ''}"
      data-action="select-playbook"
      data-id="${esc(pb.id)}"
      data-quick-index="${idx}"
    >
      <span class="quick-nav-title">${esc(pb.titleZh)}</span>
      <span class="quick-nav-right">
        <span class="quick-step-pill">${stepCount} 步</span>
        <span class="quick-nav-chevron" aria-hidden="true">›</span>
      </span>
    </button>
  `;
}

function renderGroupedPlaybooks() {
  const cat = state.catalog;
  const order = ['debug', 'build', 'understand', 'design', 'verify', 'autopilot'];
  const chunks = [];
  const filterQuery = isQuickMode ? state.quickFilter : '';
  const sourcePlaybooks = filterQuery.trim()
    ? cat.playbooks.filter((p) => matchesQuickFilter(p, filterQuery))
    : cat.playbooks;

  if (sourcePlaybooks.length === 0) {
    if (isQuickMode) {
      state.quickVisiblePlaybookIds = [];
      state.quickFocusIndex = 0;
    }
    return `<div class="empty-list">未找到匹配的 Playbook</div>`;
  }

  const visibleIds = [];
  const renderPb = (pb) => {
    if (isQuickMode) {
      const idx = visibleIds.length;
      visibleIds.push(pb.id);
      return renderQuickNavRow(pb, idx);
    }
    const navKey = `playbook:${pb.id}`;
    const isSelected =
      !state.viewingPrincipleId &&
      state.primary.type === 'playbook' &&
      state.primary.id === pb.id;
    return renderNavRow({
      navKey,
      action: 'select-playbook',
      id: pb.id,
      title: pb.titleZh,
      enLabel: pb.titleEn || pb.id,
      origin: pb.origin === 'custom' ? 'custom' : '',
      active: isSelected,
    });
  };

  const used = sortByUsageDesc(
    sourcePlaybooks.filter((p) => getPlaybookUsage(p.id) > 0),
    (p) => getPlaybookUsage(p.id)
  );
  const usedIds = new Set(used.map((p) => p.id));

  if (used.length > 0) {
    chunks.push(`<div class="group-heading">高频使用</div>`);
    for (const pb of used) chunks.push(renderPb(pb));
  }

  const unusedCustom = sourcePlaybooks.filter((p) => p.origin === 'custom' && !usedIds.has(p.id));
  if (unusedCustom.length > 0) {
    chunks.push(`<div class="group-heading">自定义流程 Custom</div>`);
    for (const pb of unusedCustom) chunks.push(renderPb(pb));
  }

  const unusedAuthoredBuiltin = sourcePlaybooks.filter(
    (p) => p.origin !== 'custom' && p.author && p.author !== 'poteto' && !usedIds.has(p.id)
  );
  if (unusedAuthoredBuiltin.length > 0) {
    const byAuthor = new Map();
    for (const pb of unusedAuthoredBuiltin) {
      if (!byAuthor.has(pb.author)) byAuthor.set(pb.author, []);
      byAuthor.get(pb.author).push(pb);
    }
    for (const [authorKey, items] of byAuthor.entries()) {
      chunks.push(`<div class="group-heading">原创流程 · @${esc(authorKey)}</div>`);
      for (const pb of items) chunks.push(renderPb(pb));
    }
  }

  for (const scId of order) {
    const items = sourcePlaybooks.filter(
      (p) =>
        p.origin !== 'custom' &&
        (!p.author || p.author === 'poteto') &&
        p.scenario === scId &&
        !usedIds.has(p.id)
    );
    if (items.length === 0) continue;
    chunks.push(`<div class="group-heading">${esc(findScenarioTitle(scId))}</div>`);
    for (const pb of items) chunks.push(renderPb(pb));
  }
  if (isQuickMode) {
    state.quickVisiblePlaybookIds = visibleIds;
    if (state.quickStage === 'detail' && state.quickActivePlaybookId) {
      const activeIdx = visibleIds.indexOf(state.quickActivePlaybookId);
      if (activeIdx >= 0) {
        state.quickFocusIndex = activeIdx;
      }
    }
    if (state.quickFocusIndex >= visibleIds.length) {
      state.quickFocusIndex = Math.max(0, visibleIds.length - 1);
    }
  }
  return chunks.join('');
}

// ---------------------------------------------------------------------------
// Right Stage Rendering (Header + Visual Pipeline + Direct Composer)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Interactive Flowchart Viewport (Drag-Pan, Cursor-Anchored Zoom, HUD) & Quick Drag/Resize
// ---------------------------------------------------------------------------

const fcView = {
  playbookId: null,
  zoom: 1,
  panX: 0,
  panY: 18,
  mode: initialUiPrefs.flowchartView || 'readable',
  userInteracted: false,
  suppressNextClick: false,
  pendingCenterNorm: null,
  lastW: 0,
  lastH: 0,
};

let fcResizeObserver = null;
let quickShellDragSuppressClick = false;
let quickDragResizeBound = false;

function getFlowchartElements() {
  const viewportEl = document.getElementById('flowchart-viewport');
  const transformEl = document.getElementById('flowchart-canvas-transform');
  const svgEl = transformEl ? transformEl.querySelector('.fc-svg') : null;
  if (!viewportEl || !transformEl || !svgEl) return null;
  const svgW = Number(svgEl.getAttribute('width')) || svgEl.getBoundingClientRect().width || 600;
  const svgH = Number(svgEl.getAttribute('height')) || svgEl.getBoundingClientRect().height || 400;
  const vw = viewportEl.clientWidth || viewportEl.getBoundingClientRect().width || 0;
  const vh = viewportEl.clientHeight || viewportEl.getBoundingClientRect().height || 0;
  return { viewportEl, transformEl, svgEl, svgW, svgH, vw, vh };
}

function applyDesktopDisplayPayload(payload) {
  if (!payload || typeof payload !== 'object') return;
  const eff = Number(payload.effectiveScale);
  const auto = Number(payload.autoDetectedScale);
  const ui =
    payload.uiScale === null || payload.uiScale === undefined ? null : Number(payload.uiScale);
  state.desktopDisplay = {
    effectiveScale: Number.isFinite(eff) && eff > 0 ? eff : 1.0,
    autoDetectedScale: Number.isFinite(auto) && auto >= 1.0 ? auto : 1.0,
    uiScale: ui !== null && Number.isFinite(ui) && ui > 0 ? ui : null,
    isAuto: ui === null || Boolean(payload.isAuto),
  };
  updateFlowchartHudDom();
}

async function adjustDesktopUiScale({ uiScale, delta } = {}) {
  if (!hasTauriBridge()) return;
  const payload = {};
  if (delta !== undefined) {
    payload.delta = delta;
  } else {
    payload.uiScale = uiScale === undefined ? null : uiScale;
  }
  const res = await invokeTauri('set_desktop_ui_scale', payload);
  if (res && typeof res === 'object') {
    applyDesktopDisplayPayload(res);
  }
}

function updateFlowchartHudDom() {
  const fontValEl = document.getElementById('fc-hud-font-val');
  if (fontValEl) fontValEl.textContent = `${state.fontSize}px`;
  const zoomValEl = document.getElementById('fc-hud-zoom-val');
  if (zoomValEl) zoomValEl.textContent = `${Math.round(fcView.zoom * 100)}%`;

  const scaleValEl = document.getElementById('fc-hud-scale-val');
  if (scaleValEl) {
    const eff = state.desktopDisplay?.effectiveScale || 1.0;
    const pct = Math.round(eff * 100);
    const autoPct = Math.round((state.desktopDisplay?.autoDetectedScale || 1.0) * 100);
    scaleValEl.textContent = state.desktopDisplay?.isAuto ? `${pct}%` : `${pct}%`;
    scaleValEl.classList.toggle('active', !state.desktopDisplay?.isAuto);
    scaleValEl.title = state.desktopDisplay?.isAuto
      ? `界面倍率：自动推荐 ${autoPct}% (点击重置)`
      : `界面倍率：手动 ${pct}% · 点击重置为自动 (${autoPct}%)`;
  }

  const decBtn = document.querySelector('.flowchart-hud [data-action="step-font-size"][data-delta="-1"]');
  const incBtn = document.querySelector('.flowchart-hud [data-action="step-font-size"][data-delta="1"]');
  if (decBtn) decBtn.disabled = state.fontSize <= MIN_MOYU_FONT_SIZE;
  if (incBtn) incBtn.disabled = state.fontSize >= MAX_MOYU_FONT_SIZE;

  const readBtn = document.querySelector('.flowchart-hud [data-action="fc-view-readable"]');
  const fitBtn = document.querySelector('.flowchart-hud [data-action="fc-view-fit"]');
  if (readBtn) readBtn.classList.toggle('active', fcView.mode === 'readable');
  if (fitBtn) fitBtn.classList.toggle('active', fcView.mode === 'fit');
}

function applyFcTransform() {
  const els = getFlowchartElements();
  if (!els) return;
  els.transformEl.style.transform = `translate3d(${Math.round(fcView.panX * 100) / 100}px, ${Math.round(fcView.panY * 100) / 100}px, 0) scale(${fcView.zoom})`;
  updateFlowchartHudDom();
}

function applyFlowchartPlacement(requestedMode) {
  const mode = normalizeFlowchartView(requestedMode || state.flowchartView);
  fcView.mode = mode;
  const els = getFlowchartElements();
  if (!els || els.vw <= 0 || els.vh <= 0) return false;
  const { vw, vh, svgW, svgH } = els;
  const placement = computeFlowchartPlacement({
    mode,
    viewportW: vw,
    viewportH: vh,
    svgW,
    svgH,
  });
  fcView.zoom = placement.zoom;
  fcView.panX = placement.panX;
  fcView.panY = placement.panY;
  fcView.lastW = vw;
  fcView.lastH = vh;
  applyFcTransform();
  return true;
}

function captureFcCenterNorm() {
  const els = getFlowchartElements();
  if (!els || els.vw <= 0 || els.vh <= 0 || els.svgW <= 0 || els.svgH <= 0) return null;
  const scaledW = els.svgW * fcView.zoom;
  const scaledH = els.svgH * fcView.zoom;
  return {
    x: (els.vw / 2 - fcView.panX) / scaledW,
    y: (els.vh / 2 - fcView.panY) / scaledH,
  };
}

function zoomFlowchartAt(factor, clientX = null, clientY = null) {
  const els = getFlowchartElements();
  if (!els || els.vw <= 0 || els.vh <= 0) return;
  const rect = els.viewportEl.getBoundingClientRect();
  const mx = clientX !== null ? clientX - rect.left : els.vw / 2;
  const my = clientY !== null ? clientY - rect.top : els.vh / 2;
  const oldZoom = fcView.zoom || 1;
  const newZoom = Math.max(0.35, Math.min(2.6, oldZoom * factor));
  if (Math.abs(newZoom - oldZoom) < 0.0005) return;
  const ratio = newZoom / oldZoom;
  fcView.panX = mx - (mx - fcView.panX) * ratio;
  fcView.panY = my - (my - fcView.panY) * ratio;
  fcView.zoom = newZoom;
  fcView.userInteracted = true;
  applyFcTransform();
}

function renderFlowchartHudHtml() {
  const showDesktopScale = isQuickMode && hasTauriBridge();
  const scalePct = Math.round((state.desktopDisplay?.effectiveScale || 1.0) * 100);
  const autoPct = Math.round((state.desktopDisplay?.autoDetectedScale || 1.0) * 100);
  const scaleTitle = state.desktopDisplay?.isAuto
    ? `界面倍率：自动推荐 ${autoPct}% (点击重置)`
    : `界面倍率：手动 ${scalePct}% · 点击重置为自动 (${autoPct}%)`;

  return `
    <div class="flowchart-hud" role="toolbar" aria-label="流程图字体与缩放控制">
      <div class="fc-hud-group" aria-label="字体大小">
        <button
          type="button"
          class="fc-hud-btn"
          data-action="step-font-size"
          data-delta="-1"
          ${state.fontSize <= MIN_MOYU_FONT_SIZE ? 'disabled' : ''}
          title="缩小字体"
        >A-</button>
        <span id="fc-hud-font-val" class="fc-hud-val" title="当前字体大小">${state.fontSize}px</span>
        <button
          type="button"
          class="fc-hud-btn"
          data-action="step-font-size"
          data-delta="1"
          ${state.fontSize >= MAX_MOYU_FONT_SIZE ? 'disabled' : ''}
          title="放大字体"
        >A+</button>
      </div>
      <div class="fc-hud-sep" aria-hidden="true"></div>
      <div class="fc-hud-group" aria-label="画布缩放">
        <button type="button" class="fc-hud-btn" data-action="fc-zoom-step" data-factor="0.85" title="缩小画布">−</button>
        <span id="fc-hud-zoom-val" class="fc-hud-val" title="当前画布缩放">${Math.round(fcView.zoom * 100)}%</span>
        <button type="button" class="fc-hud-btn" data-action="fc-zoom-step" data-factor="1.18" title="放大画布">+</button>
        <button type="button" class="fc-hud-btn ${fcView.mode === 'readable' ? 'active' : ''}" data-action="fc-view-readable" title="1:1 清晰可读视图">1:1</button>
        <button type="button" class="fc-hud-btn ${fcView.mode === 'fit' ? 'active' : ''}" data-action="fc-view-fit" title="全图适应窗口">全览</button>
      </div>
      ${
        showDesktopScale
          ? `<div class="fc-hud-sep" aria-hidden="true"></div>
             <div class="fc-hud-group" aria-label="桌面端界面倍率">
               <button type="button" class="fc-hud-btn" data-action="desktop-scale-step" data-delta="-0.1" title="界面缩小 10% (Ctrl/⌘ -)">−</button>
               <button type="button" id="fc-hud-scale-val" class="fc-hud-btn fc-hud-scale-btn ${state.desktopDisplay?.isAuto ? '' : 'active'}" data-action="desktop-scale-reset" title="${esc(scaleTitle)}">${scalePct}%</button>
               <button type="button" class="fc-hud-btn" data-action="desktop-scale-step" data-delta="0.1" title="界面放大 10% (Ctrl/⌘ +)">+</button>
             </div>`
          : ''
      }
    </div>
  `;
}

function renderFlowchartViewportHtml(pb, { isQuick = false, activeTokens = new Set(), activeNodeId = null } = {}) {
  const svgHtml = renderFlowchartSvg(pb.graph, {
    activeTokens,
    activeNodeId,
    quickCopy: isQuick,
    copiedNodeId: isQuick ? state.copiedNodeId || '' : '',
    fontSize: state.fontSize,
  });

  return `
    <div
      id="flowchart-viewport"
      class="flowchart-viewport ${isQuick ? 'quick-canvas-viewport' : 'flowchart-viewport-studio'}"
      tabindex="0"
      data-playbook-id="${esc(pb.id)}"
      aria-label="可拖拽和缩放的 Playbook 流程图画布"
    >
      <div id="flowchart-canvas-transform" class="flowchart-canvas-transform">
        ${svgHtml}
      </div>
      ${renderFlowchartHudHtml()}
    </div>
  `;
}

function bindFlowchartViewport() {
  if (fcResizeObserver) {
    fcResizeObserver.disconnect();
    fcResizeObserver = null;
  }
  const els = getFlowchartElements();
  if (!els) return;
  const { viewportEl, svgW, svgH, vw, vh } = els;
  const pbId = viewportEl.dataset.playbookId || '';

  if (fcView.playbookId !== pbId) {
    fcView.playbookId = pbId;
    fcView.userInteracted = false;
    fcView.mode = normalizeFlowchartView(state.flowchartView);
    fcView.pendingCenterNorm = null;
    fcView.lastW = 0;
    fcView.lastH = 0;
  }

  if (fcView.pendingCenterNorm && vw > 0 && vh > 0) {
    const norm = fcView.pendingCenterNorm;
    fcView.pendingCenterNorm = null;
    fcView.panX = Math.round(vw / 2 - norm.x * svgW * fcView.zoom);
    fcView.panY = Math.round(vh / 2 - norm.y * svgH * fcView.zoom);
    fcView.lastW = vw;
    fcView.lastH = vh;
    applyFcTransform();
  } else if (!fcView.userInteracted) {
    if (!applyFlowchartPlacement(fcView.mode)) {
      requestAnimationFrame(() => applyFlowchartPlacement(fcView.mode));
    }
  } else {
    applyFcTransform();
  }

  if (typeof ResizeObserver === 'function') {
    fcResizeObserver = new ResizeObserver(() => {
      const cur = getFlowchartElements();
      if (!cur || cur.vw <= 0 || cur.vh <= 0) return;
      if (!fcView.userInteracted) {
        applyFlowchartPlacement(fcView.mode);
        return;
      }
      if (fcView.lastW > 0 && cur.vw !== fcView.lastW) {
        fcView.panX += (cur.vw - fcView.lastW) / 2;
      }
      fcView.lastW = cur.vw;
      fcView.lastH = cur.vh;
      applyFcTransform();
    });
    fcResizeObserver.observe(viewportEl);
  }

  let panning = false;
  let didPan = false;
  let activePointerId = null;
  let startX = 0;
  let startY = 0;
  let startPanX = 0;
  let startPanY = 0;

  const onPointerMove = (ev) => {
    if (!panning) return;
    const dx = ev.clientX - startX;
    const dy = ev.clientY - startY;
    if (!didPan && Math.hypot(dx, dy) > 5) {
      didPan = true;
      fcView.userInteracted = true;
      viewportEl.classList.add('is-panning');
      try {
        viewportEl.setPointerCapture(activePointerId);
      } catch {
        // Ignore capture errors for synthetic pointer events
      }
    }
    if (didPan) {
      fcView.panX = startPanX + dx;
      fcView.panY = startPanY + dy;
      applyFcTransform();
    }
  };

  const endPan = () => {
    if (!panning) return;
    panning = false;
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', endPan);
    window.removeEventListener('pointercancel', endPan);
    viewportEl.classList.remove('is-panning');
    if (activePointerId !== null) {
      try {
        if (viewportEl.hasPointerCapture?.(activePointerId)) {
          viewportEl.releasePointerCapture(activePointerId);
        }
      } catch {
        // Ignore
      }
      activePointerId = null;
    }
    if (didPan) {
      fcView.suppressNextClick = true;
      setTimeout(() => {
        fcView.suppressNextClick = false;
      }, 120);
    }
    didPan = false;
  };

  viewportEl.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 && ev.button !== 1) return;
    if (ev.target.closest('.flowchart-hud') || ev.target.closest('[data-resize-edge]')) return;
    if (ev.button === 1) ev.preventDefault();
    panning = true;
    didPan = false;
    activePointerId = ev.pointerId;
    startX = ev.clientX;
    startY = ev.clientY;
    startPanX = fcView.panX;
    startPanY = fcView.panY;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', endPan);
    window.addEventListener('pointercancel', endPan);
  });

  viewportEl.addEventListener(
    'click',
    (ev) => {
      if (!fcView.suppressNextClick) return;
      ev.preventDefault();
      ev.stopPropagation();
      fcView.suppressNextClick = false;
    },
    true
  );

  viewportEl.addEventListener(
    'wheel',
    (ev) => {
      if (ev.target.closest('.flowchart-hud')) return;
      ev.preventDefault();
      const factor = Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.0045 : 0.0018));
      zoomFlowchartAt(factor, ev.clientX, ev.clientY);
    },
    { passive: false }
  );

  viewportEl.addEventListener('dblclick', (ev) => {
    if (ev.target.closest('.flowchart-hud') || ev.target.closest('.fc-node')) return;
    const nextMode = fcView.mode === 'fit' ? 'readable' : 'fit';
    fcView.userInteracted = false;
    applyFlowchartPlacement(nextMode);
  });
}

function bindQuickWindowDragAndResize() {
  if (quickDragResizeBound) return;
  const shell = document.getElementById('quick-shell');
  if (!shell) return;
  quickDragResizeBound = true;

  let mode = null; // 'move' | 'resize'
  let resizeEdge = '';
  let didDrag = false;
  let startScreenX = 0;
  let startScreenY = 0;
  let lastMoveSentX = 0;
  let lastMoveSentY = 0;
  let startWinW = 0;
  let startWinH = 0;
  let pendingResize = null;
  let rafId = 0;

  const flushFrame = () => {
    rafId = 0;
    if (mode === 'move') {
      const dx = lastMoveSentX;
      const dy = lastMoveSentY;
      lastMoveSentX = 0;
      lastMoveSentY = 0;
      if (dx !== 0 || dy !== 0) {
        void invokeTauri('ball_move_quick_window', { dx, dy });
      }
    } else if (mode === 'resize' && pendingResize) {
      const payload = pendingResize;
      pendingResize = null;
      void invokeTauri('ball_resize_quick_window', payload);
    }
  };

  let prevScreenX = 0;
  let prevScreenY = 0;

  const handleMove = (ev) => {
    if (!mode) return;
    if (mode === 'move') {
      const totalDx = ev.screenX - startScreenX;
      const totalDy = ev.screenY - startScreenY;
      if (!didDrag && Math.hypot(totalDx, totalDy) > 4) {
        didDrag = true;
        shell.classList.add('quick-window-dragging');
      }
      if (!didDrag) return;
      const stepDx = ev.screenX - prevScreenX;
      const stepDy = ev.screenY - prevScreenY;
      prevScreenX = ev.screenX;
      prevScreenY = ev.screenY;
      lastMoveSentX += stepDx;
      lastMoveSentY += stepDy;
      if (!rafId) rafId = requestAnimationFrame(flushFrame);
      return;
    }

    if (mode === 'resize') {
      const uiScale = state.desktopDisplay?.effectiveScale || 1.0;
      const dx = (ev.screenX - startScreenX) / uiScale;
      const dy = (ev.screenY - startScreenY) / uiScale;
      if (!didDrag && Math.hypot(dx, dy) > 2) {
        didDrag = true;
      }
      let nextW = startWinW;
      let nextH = startWinH;
      if (resizeEdge.includes('left')) nextW = startWinW - dx;
      if (resizeEdge.includes('right')) nextW = startWinW + dx;
      if (resizeEdge.includes('bottom')) nextH = startWinH + dy;

      nextW = Math.max(680, Math.min(1440, Math.round(nextW)));
      nextH = Math.max(440, Math.min(960, Math.round(nextH)));
      pendingResize = {
        width: nextW,
        height: nextH,
        anchorRight: state.quickExpandDir === 'left',
      };
      if (!rafId) rafId = requestAnimationFrame(flushFrame);
    }
  };

  const endDragOrResize = () => {
    if (!mode) return;
    const finishedMode = mode;
    const hadDrag = didDrag;
    if (rafId) {
      cancelAnimationFrame(rafId);
      flushFrame();
    }
    mode = null;
    didDrag = false;
    shell.classList.remove('quick-window-dragging');
    window.removeEventListener('pointermove', handleMove);
    window.removeEventListener('pointerup', endDragOrResize);
    window.removeEventListener('pointercancel', endDragOrResize);

    if (hadDrag) {
      quickShellDragSuppressClick = true;
      setTimeout(() => {
        quickShellDragSuppressClick = false;
      }, 100);
      if (finishedMode === 'resize' && hasTauriBridge()) {
        const finalW = Math.max(680, Math.min(1440, Math.round(window.innerWidth)));
        const finalH = Math.max(440, Math.min(960, Math.round(window.innerHeight)));
        void persistMoyuUiPreferences({ quickStage2Size: { width: finalW, height: finalH } });
      }
    }
  };

  shell.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    const resizeTarget = ev.target.closest('[data-resize-edge]');
    if (resizeTarget) {
      ev.preventDefault();
      ev.stopPropagation();
      mode = 'resize';
      resizeEdge = resizeTarget.dataset.resizeEdge || '';
      didDrag = false;
      startScreenX = ev.screenX;
      startScreenY = ev.screenY;
      startWinW = window.innerWidth;
      startWinH = window.innerHeight;
      pendingResize = null;
      window.addEventListener('pointermove', handleMove);
      window.addEventListener('pointerup', endDragOrResize);
      window.addEventListener('pointercancel', endDragOrResize);
      return;
    }

    const headerTarget = ev.target.closest('.quick-sidebar-header, .quick-detail-header');
    if (!headerTarget) return;
    if (ev.target.closest('button, input, a, select, textarea')) return;
    mode = 'move';
    didDrag = false;
    startScreenX = ev.screenX;
    startScreenY = ev.screenY;
    prevScreenX = ev.screenX;
    prevScreenY = ev.screenY;
    lastMoveSentX = 0;
    lastMoveSentY = 0;
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', endDragOrResize);
    window.addEventListener('pointercancel', endDragOrResize);
  });
}

function renderQuickPlaybookStage(pb) {
  if (state.quickStage !== 'detail' || !pb) return '';
  const hasGraph = Boolean(pb.graph && Array.isArray(pb.graph.rows));

  return `
    <header class="quick-detail-header">
      <div class="quick-detail-title-group">
        <h1 class="quick-detail-title">${esc(pb.titleZh)}</h1>
        <span class="quick-stage-hint">点击节点即复制</span>
      </div>
      <div class="quick-detail-actions">
        <button
          type="button"
          class="quick-head-btn quick-copy-all-btn ${state.copiedPlaybookFlash ? 'copied' : ''}"
          data-action="quick-copy-playbook"
          data-id="${esc(pb.id)}"
          title="复制整条 Playbook 的精简执行 Prompt"
        >${state.copiedPlaybookFlash ? '✓ 已复制' : '复制全流程'}</button>
        <button
          type="button"
          class="quick-icon-btn"
          data-action="collapse-quick-detail"
          title="收起详情 (Esc)"
          aria-label="收起详情"
        >
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8"></path>
          </svg>
        </button>
      </div>
    </header>

    <section class="fc-canvas-surface quick-canvas-surface" aria-label="快速复制流程图">
      ${
        hasGraph
          ? renderFlowchartViewportHtml(pb, { isQuick: true })
          : `<div class="empty-list">该 Playbook 暂无可视化流程图</div>`
      }
    </section>
  `;
}

function renderStageRegion() {
  const el = document.getElementById('stage-region');
  if (!el || !state.catalog) return;

  if (isQuickMode) {
    if (state.quickStage !== 'detail') {
      if (fcResizeObserver) {
        fcResizeObserver.disconnect();
        fcResizeObserver = null;
      }
      el.innerHTML = '';
      return;
    }
    const pb = findPlaybook(state.quickActivePlaybookId);
    el.innerHTML = renderQuickPlaybookStage(pb);
    bindFlowchartViewport();
    return;
  }

  const fallbackAttr = state.catalog.plugin?.defaultAttribution || null;

  if (state.viewingPrincipleId) {
    const pr = findPrinciple(state.viewingPrincipleId);
    if (pr) {
      el.innerHTML =
        renderPrincipleStage(pr) +
        renderComposerBlock() +
        renderAuthorPlaque(pr.attribution || fallbackAttr);
      bindComposerInputs();
      bindFlowchartViewport();
      return;
    }
  }

  if (state.primary.type === 'playbook') {
    const pb = findPlaybook(state.primary.id) || state.catalog.playbooks[0];
    el.innerHTML =
      renderPlaybookStage(pb) +
      renderComposerBlock() +
      renderAuthorPlaque(pb?.attribution || fallbackAttr);
  } else {
    const sk = findSkill(state.primary.id) || state.catalog.skills[0];
    el.innerHTML =
      renderSkillStage(sk) +
      renderComposerBlock() +
      renderAuthorPlaque(sk?.attribution || fallbackAttr);
  }

  bindComposerInputs();
  bindFlowchartViewport();
}

/**
 * Compact single-line Author Attribution Plaque.
 * Displays the author's circular avatar, "原创作者" label, and author name/handle.
 */
function renderAuthorPlaque(attribution) {
  const attr = attribution || state.catalog?.plugin?.defaultAttribution;
  if (!attr) return '';

  const isCustom = attr.theme === 'custom';
  const themeClass = isCustom ? 'plaque-custom' : 'plaque-poteto';
  const kickerText = attr.kickerZh || '原创作者';
  const authorSlug = String(attr.author || 'poteto').trim();
  const handleText = `@${authorSlug}`;
  const displayName = String(attr.authorName || authorSlug).trim();
  const showAuthorName =
    Boolean(attr.authorName) &&
    displayName.toLowerCase() !== authorSlug.toLowerCase();
  const fallbackInitial = (displayName || authorSlug || 'A').slice(0, 1).toUpperCase();
  const avatarUrl = resolveStudioUrl(String(attr.avatarUrl || '').trim());

  const avatarHtml = avatarUrl
    ? `<span class="plaque-avatar">
         <img class="plaque-avatar-img" src="${esc(avatarUrl)}" alt="${esc(displayName)}" loading="lazy" decoding="async" onerror="this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.style.display='inline-flex';" />
         <span class="plaque-avatar-fallback" style="display:none;" aria-hidden="true">${esc(fallbackInitial)}</span>
       </span>`
    : `<span class="plaque-avatar">
         <span class="plaque-avatar-fallback" aria-hidden="true">${esc(fallbackInitial)}</span>
       </span>`;

  const handleBtnHtml = attr.repoUrl
    ? `<a class="plaque-handle" href="${esc(attr.repoUrl)}" target="_blank" rel="noopener noreferrer" title="打开原版出处：${esc(attr.repoUrl)}">${esc(handleText)} ↗</a>`
    : `<span class="plaque-handle">${esc(handleText)}</span>`;

  return `
    <section class="tribute-plaque ${themeClass}" aria-label="原创作者信息">
      <div class="plaque-header">
        <div class="plaque-header-left">
          ${avatarHtml}
          <div class="plaque-identity">
            <span class="plaque-kicker">${esc(kickerText)}</span>
            ${showAuthorName ? `<span class="plaque-name">${esc(displayName)}</span>` : ''}
            ${handleBtnHtml}
          </div>
        </div>
      </div>
    </section>
  `;
}

function renderVsHintBar(vsHint) {
  if (!vsHint) return '';
  return `
    <div class="vs-callout">
      <span>${esc(vsHint.text)}</span>
      <button
        type="button"
        class="vs-jump-btn"
        data-action="follow-vs-hint"
        data-target-type="${esc(vsHint.targetType)}"
        data-target-id="${esc(vsHint.targetId)}"
      >${esc(vsHint.targetLabel)} →</button>
    </div>
  `;
}

function getActiveMountTokenSet() {
  const set = new Set();
  for (const sk of state.addonSkills) set.add(`/${sk}`);
  for (const nm of state.nativeModifiers) set.add(`/${nm}`);
  for (const pr of state.principles) set.add(pr.replace(/^principle-/, ''));
  return set;
}

function findGraphNode(pb, nodeId) {
  if (!pb?.graph || !nodeId) return null;
  for (const row of pb.graph.rows || []) {
    for (const n of row) {
      if (n.id === nodeId) return n;
    }
  }
  return null;
}

function renderPlaybookStage(pb) {
  const scTitle = findScenarioTitle(pb.scenario);
  const activeTokens = getActiveMountTokenSet();
  const hasGraph = Boolean(pb.graph && Array.isArray(pb.graph.rows));
  const focusedNode = hasGraph ? findGraphNode(pb, state.activeNodeId) : null;

  return `
    <button type="button" class="mobile-back-btn" data-action="mobile-back">← 返回目录</button>

    <section class="stage-header">
      <div class="stage-kicker-row">
        <span class="stage-kicker">Playbook 流程${pb.author && pb.author !== 'poteto' ? ` · @${esc(pb.author)}` : ''} · ${esc(scTitle)} · ${esc(pb.intensityLabel)}</span>
        <button type="button" class="text-link" data-action="open-source" data-path="${esc(pb.relPath)}">查看原文</button>
      </div>
      <div class="stage-title-row">
        <h1 class="stage-title">${esc(pb.titleZh)}</h1>
        <span class="stage-en-name">${esc(pb.titleEn)}</span>
        <span class="stage-slug">${esc(pb.id)}</span>
      </div>
      <p class="stage-summary">${esc(pb.whenToUse)}</p>
      ${renderVsHintBar(pb.vsHint)}
    </section>

    <section class="fc-canvas-block">
      <div class="fc-canvas-surface">
        <div class="fc-floating-bar">
          <div class="fc-toolbar-left">
            <span class="block-label">执行流程图</span>
            ${
              focusedNode
                ? `
              <span class="fc-focus-pill">
                <span>定位节点: ${esc(focusedNode.label)}</span>
                <button type="button" class="fc-focus-clear" data-action="clear-graph-node" title="取消节点定位，恢复完整流程">×</button>
              </span>
            `
                : pb.graph?.topologyLabel
                  ? `<span class="fc-topology-tag">${esc(pb.graph.topologyLabel)} · 拖拽平移 / 滚轮缩放 / 点击节点</span>`
                  : ''
            }
          </div>
          ${
            hasGraph
              ? `
            <div class="fc-toolbar-actions">
              <button type="button" class="text-link" data-action="copy-mermaid" data-id="${esc(pb.id)}">复制 Mermaid</button>
              <button type="button" class="text-link" data-action="open-flowchart-modal" data-id="${esc(pb.id)}">全屏</button>
            </div>
          `
              : ''
          }
        </div>

        ${
          hasGraph
            ? renderFlowchartViewportHtml(pb, {
                isQuick: false,
                activeTokens,
                activeNodeId: state.activeNodeId,
              })
            : ''
        }
      </div>

      <div class="fc-deliverable-note">
        <strong>交付结果：</strong>${esc(pb.deliverable)}
      </div>
    </section>
  `;
}

function renderStepMountPill(mountToken) {
  // Interactive if workflow skill (/xxx), native modifier (/browser, /swarm, /goal), or principle shortSlug
  if (mountToken.startsWith('/')) {
    const slug = mountToken.slice(1);
    if (findSkill(slug)) {
      const pinned = state.addonSkills.includes(slug);
      return `<button type="button" class="mount-pill ${pinned ? 'pinned' : ''}" data-action="toggle-addon-skill" data-id="${esc(slug)}" title="点击在本次指令中强制点名 ${esc(mountToken)}">${pinned ? '✓ ' : ''}${esc(mountToken)}</button>`;
    }
    const nativeMatch = state.catalog.nativeModifiers.find((n) => n.id === slug);
    if (nativeMatch) {
      const on = state.nativeModifiers.includes(slug);
      return `<button type="button" class="mount-pill ${on ? 'pinned' : ''}" data-action="toggle-native" data-id="${esc(slug)}" title="点击开关 ${esc(mountToken)}">${on ? '✓ ' : ''}${esc(mountToken)}</button>`;
    }
  }
  const fullPrinId = `principle-${mountToken}`;
  if (findPrinciple(fullPrinId)) {
    const pinned = state.principles.includes(fullPrinId);
    return `<button type="button" class="mount-pill ${pinned ? 'pinned' : ''}" data-action="toggle-principle" data-id="${esc(fullPrinId)}" title="点击强化该原则">${pinned ? '✓ ' : ''}${esc(mountToken)}</button>`;
  }
  return `<span class="mount-pill" title="子代理自动调度">${esc(mountToken)}</span>`;
}

function renderSkillStage(sk) {
  const scTitle = findScenarioTitle(sk.scenario);
  const relatedCloseCall = state.catalog.closeCalls.find((cc) =>
    cc.items.some((it) => it.ref === sk.slash)
  );
  const lastPb = findPlaybook(state.lastPlaybookId) || state.catalog.playbooks[0];

  const pairs = (sk.recommendedPairs || []).map((id) => findSkill(id)).filter(Boolean);

  return `
    <button type="button" class="mobile-back-btn" data-action="mobile-back">← 返回目录</button>

    <section class="stage-header">
      <div class="stage-kicker-row">
        <span class="stage-kicker">单跑技能 · ${esc(sk.authorLabel || 'Other')} · ${esc(sk.roleTag)}</span>
        <div style="display:flex;align-items:center;gap:8px;">
          ${
            lastPb
              ? `<button type="button" class="text-link" data-action="return-to-playbook">← 返回流程（${esc(lastPb.titleZh)}）</button>`
              : ''
          }
          <button type="button" class="text-link" data-action="open-source" data-path="${esc(sk.relPath)}">查看原文</button>
        </div>
      </div>
      <div class="stage-title-row">
        <h1 class="stage-title">${esc(sk.titleZh)}</h1>
        <span class="stage-en-name">${esc(sk.titleEn)}</span>
        <span class="stage-slug">${esc(sk.slash)}</span>
      </div>
      <p class="stage-summary">${esc(sk.whenToUse)}</p>
      ${renderVsHintBar(sk.vsHint)}
    </section>

    ${
      pairs.length > 0 || relatedCloseCall
        ? `
      <section class="flow-section">
        ${
          pairs.length > 0
            ? `
          <div class="pair-row">
            <span class="block-label" style="margin-right:4px;">常搭配一起跑：</span>
            ${pairs
              .map((p) => {
                const on = state.addonSkills.includes(p.id);
                return `
                <button
                  type="button"
                  class="opt-pill ${on ? 'on' : ''}"
                  data-action="toggle-addon-skill"
                  data-id="${esc(p.id)}"
                >${on ? '✓ 已搭配 ' : '+ 搭配 '}${esc(p.slash)}（${esc(p.titleZh)}）</button>
              `;
              })
              .join('')}
          </div>
        `
            : ''
        }

        ${
          relatedCloseCall
            ? `
          <div style="${pairs.length > 0 ? 'border-top:1px solid var(--ps-line);padding-top:12px;' : ''}display:flex;flex-direction:column;gap:6px;">
            <div class="block-label">相近命令怎么选（${esc(relatedCloseCall.title)}）</div>
            ${relatedCloseCall.items
              .map((it) => {
                const isSelf = it.ref === sk.slash;
                return `
                <div style="display:flex;gap:10px;font-size:12.5px;align-items:baseline;">
                  <button
                    type="button"
                    class="vs-jump-btn"
                    style="font-family:var(--ps-mono);min-width:130px;text-align:left;${isSelf ? 'color:var(--ps-fg);text-decoration:none;cursor:default;' : ''}"
                    ${isSelf ? '' : `data-action="jump-ref" data-ref="${esc(it.ref)}"`}
                  >${esc(it.ref)}${isSelf ? ' (当前)' : ''}</button>
                  <span style="color:var(--ps-muted);">${esc(it.diff)}</span>
                </div>
              `;
              })
              .join('')}
          </div>
        `
            : ''
        }
      </section>
    `
        : ''
    }
  `;
}

function renderPrincipleStage(pr) {
  const pinned = state.principles.includes(pr.id);
  const currentOwnerLabel =
    state.primary.type === 'playbook'
      ? `Playbook: ${findPlaybook(state.primary.id)?.titleZh || state.primary.id}`
      : `技能: /${state.primary.id}`;

  return `
    <button type="button" class="mobile-back-btn" data-action="mobile-back">← 返回目录</button>

    <section class="stage-header">
      <div class="stage-kicker-row">
        <span class="stage-kicker">工程原则 · ${esc(pr.groupLabel)}</span>
        <button type="button" class="text-link" data-action="open-source" data-path="${esc(pr.relPath)}">查看原文</button>
      </div>
      <div class="stage-title-row">
        <h1 class="stage-title">${esc(pr.titleZh)}</h1>
        <span class="stage-en-name">${esc(pr.titleEn)}</span>
        <span class="stage-slug">${esc(pr.shortSlug)}</span>
      </div>
      <p class="stage-summary">${esc(pr.summary)}</p>
    </section>

    <section class="flow-section">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
        <span style="font-size:13px;color:var(--ps-fg-2);">
          当前准备发送的主流程为 <strong>${esc(currentOwnerLabel)}</strong>，可将此原则作为硬性护栏附加进去：
        </span>
        <button
          type="button"
          class="btn ${pinned ? 'btn-primary' : 'btn-secondary'}"
          data-action="toggle-principle"
          data-id="${esc(pr.id)}"
        >${pinned ? '✓ 已加入当前指令护栏' : '+ 加入当前指令护栏'}</button>
      </div>
    </section>
  `;
}

// ---------------------------------------------------------------------------
// Direct Integrated Composer Block
// ---------------------------------------------------------------------------

function renderComposerBlock() {
  const composed = getComposed();
  if (!state.markdownDoc) {
    state.markdownDoc = composed.prompt;
  }

  return `
    <section class="composer-card" id="composer-card">
      <div class="wysiwyg-topbar">
        <span class="wysiwyg-title">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
            <path d="M11.3 2.5a1.5 1.5 0 0 1 2.1 2.1L5.6 12.4 2.5 13.5l1.1-3.1 7.7-7.9Z" stroke-linejoin="round"></path>
          </svg>
          <span>编辑发送指令</span>
        </span>
        <div class="wysiwyg-launch-slot">
          ${renderSplitLaunchButton()}
        </div>
        <div class="wysiwyg-tools">
          <button type="button" class="text-link" data-action="toggle-lang">
            语言: ${state.lang === 'zh' ? '中文' : 'English'}
          </button>
          <button type="button" class="text-link" data-action="reset-markdown" title="重新按当前搭配生成默认内容">
            重置
          </button>
        </div>
      </div>

      <div class="wysiwyg-well">
        <div
          id="wysiwyg-editor"
          class="wysiwyg-editor"
          contenteditable="true"
          spellcheck="false"
          role="textbox"
          aria-multiline="true"
          aria-label="所见即所得 Markdown 指令输入框"
        >${markdownToWysiwygHtml(state.markdownDoc)}</div>
        <div class="wysiwyg-well-footer">
          <span>点击任意位置直接打字修改 · 下方勾选项将实时同步至此</span>
          <span>⌘/Ctrl + Enter 发送</span>
        </div>
      </div>

      <div id="host-hint-el" class="host-hint ${composed.hostOnlySlashes.length > 0 ? '' : 'hidden'}">
        已附加客户端原生命令 <strong>${esc(composed.hostOnlySlashes.join(' '))}</strong>：建议在上方下拉切到「复制到剪贴板」粘贴至输入框发送以激活客户端模式，或直接发送作为提示词。
      </div>

      ${state.customizeOpen ? renderCustomizeShelfHtml() : ''}

      <div class="composer-footer">
        <button type="button" class="text-link" data-action="toggle-customize">
          ${state.customizeOpen ? '收起搭配选项 ▴' : '展开全部搭配选项 ▾'}
        </button>
      </div>
    </section>
  `;
}

function renderSplitLaunchButton() {
  const activeMode = LAUNCH_MODES.find((m) => m.id === state.launchMode) || LAUNCH_MODES[0];
  return `
    <div class="split-launch" id="split-launch-wrap">
      <button
        type="button"
        class="btn btn-primary split-main-btn"
        data-action="execute-launch"
        ${state.sending ? 'disabled' : ''}
      >
        <span>${state.sending ? '处理中…' : esc(activeMode.label)}</span>
        <span class="btn-kbd">⌘↵</span>
      </button>
      <button
        type="button"
        class="btn btn-primary split-caret-btn"
        data-action="toggle-launch-menu"
        aria-haspopup="menu"
        aria-expanded="${state.launchMenuOpen ? 'true' : 'false'}"
        title="切换发送或复制方式"
        ${state.sending ? 'disabled' : ''}
      >▾</button>
      ${
        state.launchMenuOpen
          ? `
        <div class="split-menu" role="menu">
          ${LAUNCH_MODES.map(
            (m) => `
            <button
              type="button"
              role="menuitem"
              class="split-menu-item ${m.id === activeMode.id ? 'active' : ''}"
              data-action="select-launch-mode"
              data-mode="${esc(m.id)}"
            >
              <span class="split-menu-title">
                <span>${esc(m.menuTitle)}</span>
                <span>${m.id === activeMode.id ? '✓' : ''}</span>
              </span>
              <span class="split-menu-desc">${esc(m.desc)}</span>
            </button>
          `
          ).join('')}
        </div>
      `
          : ''
      }
    </div>
  `;
}

function renderCustomizeShelfHtml() {
  const cat = state.catalog;
  const quickSkillIds = [
    'blast-radius',
    'how',
    'teach',
    'recall',
    'sharpen',
    'reframe',
    'reflect',
    'correct',
    'no-prose',
    'statechart',
    'typescript-best-practices',
  ];
  const allSelectableSkills = sortByUsageDesc(
    cat.skills.filter(
      (s) => !s.inAnyPlaybook && !(state.primary.type === 'skill' && state.primary.id === s.id)
    ),
    (s) => getSkillUsage(s.id)
  );
  const selectableSkillIdSet = new Set(allSelectableSkills.map((s) => s.id));
  const shownSkills = state.showAllShelfSkills
    ? allSelectableSkills
    : (() => {
        const usedTop = allSelectableSkills.filter((s) => getSkillUsage(s.id) > 0);
        const defaults = quickSkillIds
          .map((id) => findSkill(id))
          .filter((s) => s && selectableSkillIdSet.has(s.id));
        const seen = new Set();
        const merged = [];
        for (const s of [...usedTop, ...defaults]) {
          if (!seen.has(s.id)) {
            seen.add(s.id);
            merged.push(s);
          }
          if (merged.length >= 10) break;
        }
        return merged;
      })();

  const quickPrincipleIds = [
    'principle-prove-it-works',
    'principle-fix-root-causes',
    'principle-laziness-protocol',
    'principle-model-the-domain',
    'principle-subtract-before-you-add',
    'principle-minimize-reader-load',
  ];
  const builtinPrinciples = sortByUsageDesc(
    cat.principles.filter((p) => p.origin !== 'custom'),
    (p) => getPrincipleUsage(p.id)
  );
  const customPrinciples = sortByUsageDesc(
    cat.principles.filter((p) => p.origin === 'custom'),
    (p) => getPrincipleUsage(p.id)
  );
  const shownBuiltinPrinciples = state.showAllShelfPrinciples
    ? builtinPrinciples
    : (() => {
        const activeOrUsed = builtinPrinciples.filter(
          (p) => state.principles.includes(p.id) || getPrincipleUsage(p.id) > 0
        );
        const defaults = quickPrincipleIds.map((id) => findPrinciple(id)).filter(Boolean);
        const seen = new Set();
        const merged = [];
        for (const p of [...activeOrUsed, ...defaults]) {
          if (!seen.has(p.id)) {
            seen.add(p.id);
            merged.push(p);
          }
          if (merged.length >= 8) break;
        }
        return merged;
      })();

  const sessionModes = cat.nativeModifiers.filter((nm) => (nm.group || (nm.hostInterceptOnly ? 'session' : 'engine')) === 'session');
  const runtimeEngines = cat.nativeModifiers.filter((nm) => (nm.group || (nm.hostInterceptOnly ? 'session' : 'engine')) === 'engine');
  const sessionOps = cat.nativeModifiers.filter((nm) => nm.group === 'ops');

  const nativeSelectedCount = state.nativeModifiers.length;
  const skillsSelectedCount = state.addonSkills.filter((id) => selectableSkillIdSet.has(id)).length;
  const principlesSelectedCount = state.constraints.length + state.principles.length;

  const renderNativePill = (nm) => {
    const on = state.nativeModifiers.includes(nm.id);
    return `<button type="button" class="opt-pill ${on ? 'on' : ''}" data-action="toggle-native" data-id="${esc(nm.id)}" title="${esc(nm.summary)}">${esc(nm.slash)} ${esc(nm.titleZh)}</button>`;
  };

  const renderPrinciplePill = (pr) => {
    const on = state.principles.includes(pr.id);
    return `<button type="button" class="opt-pill ${on ? 'on' : ''}" data-action="toggle-principle" data-id="${esc(pr.id)}" title="${esc(pr.titleEn)}：${esc(pr.summary)}"><span>${esc(pr.titleZh)}</span></button>`;
  };

  return `
    <div class="customize-shelf">
      <div class="done-check-row">
        <span class="shelf-title" style="flex-shrink:0;">验收标准：</span>
        <input
          id="done-check-input"
          type="text"
          class="done-input"
          placeholder="选填，例如：${esc(state.doneCheckPlaceholder || '测试通过且页面实测无报错')}"
          value="${esc(state.doneCheck)}"
        />
      </div>

      <!-- Layer 1: Native Capabilities -->
      <div class="shelf-layer" data-layer="native">
        <button type="button" class="shelf-layer-head" data-action="toggle-shelf-layer" data-layer="native" aria-expanded="${state.layerOpen.native ? 'true' : 'false'}">
          <span class="shelf-layer-left">
            <span class="shelf-layer-index">1</span>
            <span class="shelf-layer-title">原生能力</span>
            <span class="shelf-layer-en">Native</span>
            ${nativeSelectedCount > 0 ? `<span class="layer-selected-badge">已选 ${nativeSelectedCount}</span>` : ''}
          </span>
          <span class="shelf-layer-chevron">${state.layerOpen.native ? '收起 ▴' : '展开 ▾'}</span>
        </button>
        ${
          state.layerOpen.native
            ? `
          <div class="shelf-layer-body">
            <div class="native-subgroups-row">
              <div class="shelf-subgroup">
                <div class="shelf-subgroup-left">
                  <span class="shelf-subgroup-tag">会话模式</span>
                  <span class="skill-author-count">${sessionModes.length}</span>
                </div>
                <div class="shelf-pills">
                  ${sessionModes.map(renderNativePill).join('')}
                </div>
              </div>
              <div class="shelf-subgroup">
                <div class="shelf-subgroup-left">
                  <span class="shelf-subgroup-tag">执行引擎</span>
                  <span class="skill-author-count">${runtimeEngines.length}</span>
                </div>
                <div class="shelf-pills">
                  ${runtimeEngines.map(renderNativePill).join('')}
                </div>
              </div>
              ${
                sessionOps.length > 0
                  ? `
                <div class="shelf-subgroup">
                  <div class="shelf-subgroup-left">
                    <span class="shelf-subgroup-tag">会话与自动化</span>
                    <span class="skill-author-count">${sessionOps.length}</span>
                  </div>
                  <div class="shelf-pills">
                    ${sessionOps.map(renderNativePill).join('')}
                  </div>
                </div>
              `
                  : ''
              }
            </div>
          </div>
        `
            : ''
        }
      </div>

      <!-- Layer 2: Skills (Multi-Line Functional Lanes, Silently Usage-Ranked) -->
      <div class="shelf-layer" data-layer="skills">
        <button type="button" class="shelf-layer-head" data-action="toggle-shelf-layer" data-layer="skills" aria-expanded="${state.layerOpen.skills ? 'true' : 'false'}">
          <span class="shelf-layer-left">
            <span class="shelf-layer-index">2</span>
            <span class="shelf-layer-title">叠加技能</span>
            <span class="shelf-layer-en">Skills · ${allSelectableSkills.length}</span>
            ${skillsSelectedCount > 0 ? `<span class="layer-selected-badge">已选 ${skillsSelectedCount}</span>` : ''}
          </span>
          <span class="shelf-layer-chevron">${state.layerOpen.skills ? '收起 ▴' : '展开 ▾'}</span>
        </button>
        ${
          state.layerOpen.skills
            ? `
          <div class="shelf-layer-body">
            <div class="skill-line-groups">
              ${groupSkillsByLine(shownSkills)
                .map(
                  (grp, idx) => `
                <div class="skill-line-block" data-skill-line="${esc(grp.key)}">
                  <div class="shelf-subgroup-head">
                    <div class="shelf-subgroup-left">
                      <span class="shelf-subgroup-tag ${grp.isBuiltinLine ? 'is-skill-line' : ''}">${esc(grp.label)}</span>
                      <span class="skill-author-count">${grp.items.length}</span>
                    </div>
                    ${
                      idx === 0
                        ? `<button type="button" class="text-link" data-action="toggle-shelf-skills">${state.showAllShelfSkills ? '收起为常用 ▴' : `展开全部 ${allSelectableSkills.length} 个 ▾`}</button>`
                        : ''
                    }
                  </div>
                  <div class="shelf-pills">
                    ${grp.items.map((s) => renderSkillPillWithHoverCard(s)).join('')}
                  </div>
                </div>
              `
                )
                .join('')}
            </div>
          </div>
        `
            : ''
        }
      </div>

      <!-- Layer 3: Principles & Guardrails (Execution Guardrails + Engineering Principles) -->
      <div class="shelf-layer" data-layer="principles">
        <button type="button" class="shelf-layer-head" data-action="toggle-shelf-layer" data-layer="principles" aria-expanded="${state.layerOpen.principles ? 'true' : 'false'}">
          <span class="shelf-layer-left">
            <span class="shelf-layer-index">3</span>
            <span class="shelf-layer-title">原则与护栏</span>
            <span class="shelf-layer-en">Principles & Guardrails</span>
            ${principlesSelectedCount > 0 ? `<span class="layer-selected-badge">已选 ${principlesSelectedCount}</span>` : ''}
          </span>
          <span class="shelf-layer-chevron">${state.layerOpen.principles ? '收起 ▴' : '展开 ▾'}</span>
        </button>
        ${
          state.layerOpen.principles
            ? `
          <div class="shelf-layer-body">
            <div class="shelf-subgroup" data-principle-group="guardrails">
              <div class="shelf-subgroup-left">
                <span class="shelf-subgroup-tag is-guardrail">执行护栏</span>
                <span class="skill-author-count">${cat.constraints.length}</span>
              </div>
              <div class="shelf-pills">
                ${cat.constraints
                  .map((c) => {
                    const on = state.constraints.includes(c.id);
                    return `<button type="button" class="opt-pill ${on ? 'on' : ''}" data-action="toggle-constraint" data-id="${esc(c.id)}">${esc(c.label)}</button>`;
                  })
                  .join('')}
              </div>
            </div>

            <div class="shelf-subgroup" data-principle-group="poteto">
              <div class="shelf-subgroup-head">
                <div class="shelf-subgroup-left">
                  <span class="skill-author-badge is-poteto">@poteto · 工程原则</span>
                  <span class="skill-author-count">${builtinPrinciples.length}</span>
                </div>
                <button type="button" class="text-link" data-action="toggle-shelf-principles">
                  ${state.showAllShelfPrinciples ? '收起为常用 ▴' : `展开全部 ${builtinPrinciples.length} 条 ▾`}
                </button>
              </div>
              <div class="shelf-pills">
                ${shownBuiltinPrinciples.map(renderPrinciplePill).join('')}
              </div>
            </div>

            ${
              customPrinciples.length > 0
                ? `
              <div class="shelf-subgroup" data-principle-group="custom">
                <div class="shelf-subgroup-left">
                  <span class="skill-author-badge">自定义原则</span>
                  <span class="skill-author-count">${customPrinciples.length}</span>
                </div>
                <div class="shelf-pills">
                  ${customPrinciples.map(renderPrinciplePill).join('')}
                </div>
              </div>
            `
                : ''
            }
          </div>
        `
            : ''
        }
      </div>
    </div>
  `;
}

function bindComposerInputs() {
  const editorEl = document.getElementById('wysiwyg-editor');
  const doneEl = document.getElementById('done-check-input');

  if (editorEl) {
    editorEl.addEventListener('input', () => {
      editorEl.classList.remove('warn-empty');
      // Keep the soft blue goal-slot background, only drop muted placeholder style once typed
      for (const ph of editorEl.querySelectorAll('.md-placeholder')) {
        if (!/^<.+>$/.test((ph.textContent || '').trim())) {
          ph.classList.remove('md-placeholder');
        }
      }
      captureUserGoalFromEditor();
    });
    editorEl.addEventListener('keydown', handleSubmitShortcut);
    // Select inner contents of placeholder so typing replaces text while keeping the blue slot pill
    editorEl.addEventListener('click', (e) => {
      const ph = e.target.closest?.('.md-placeholder');
      if (ph) {
        const range = document.createRange();
        range.selectNodeContents(ph);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
    });
  }

  if (doneEl) {
    doneEl.addEventListener('input', (e) => {
      state.doneCheck = e.target.value;
      syncMarkdownFromOptions({ flash: false });
      const liveEd = document.getElementById('wysiwyg-editor');
      if (liveEd) liveEd.innerHTML = markdownToWysiwygHtml(state.markdownDoc);
    });
    doneEl.addEventListener('keydown', handleSubmitShortcut);
  }
}

function executeActiveLaunchMode() {
  if (state.launchMode === 'copy-to-chat') {
    void copyPrompt();
  } else if (state.launchMode === 'send-new-conv') {
    void sendToNewConversation();
  } else {
    void sendToCurrentConversation();
  }
}

function handleSubmitShortcut(e) {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    executeActiveLaunchMode();
  }
}

// ---------------------------------------------------------------------------
// Settings Full-Pane View (General / Playbooks / Skills / Principles)
// ---------------------------------------------------------------------------

function sumCountMap(map) {
  return Object.values(map || {}).reduce((acc, n) => acc + (Number(n) || 0), 0);
}

function renderSettingsRegion() {
  const el = document.getElementById('settings-view');
  if (!el || !state.catalog) return;

  const navHtml = `
    <nav class="settings-nav" aria-label="设置分类">
      <div class="settings-nav-heading">设置 Settings</div>
      ${SETTINGS_TABS.map(
        (t) => `
        <button
          type="button"
          class="settings-nav-item ${state.settingsTab === t.id ? 'active' : ''}"
          data-action="switch-settings-tab"
          data-tab="${t.id}"
        >
          <span>${esc(t.title)}</span>
          <span class="settings-nav-sub">${esc(t.sub)}</span>
        </button>
      `
      ).join('')}
      <div class="settings-nav-footer">
        <button type="button" class="settings-nav-item" data-action="refresh-catalog">
          <span>重新扫描目录</span>
          <span class="settings-nav-sub">Refresh</span>
        </button>
        <button type="button" class="settings-nav-item" data-action="toggle-settings">
          <span>← 返回工作台</span>
          <span class="settings-nav-sub">Esc</span>
        </button>
      </div>
    </nav>
  `;

  let bodyHtml = '';
  if (state.settingsTab === 'general') {
    bodyHtml = renderSettingsGeneralTab();
  } else if (state.settingsTab === 'playbooks') {
    bodyHtml = renderSettingsPlaybooksTab();
  } else if (state.settingsTab === 'skills') {
    bodyHtml = renderSettingsSkillsTab();
  } else {
    bodyHtml = renderSettingsPrinciplesTab();
  }

  el.innerHTML = `${navHtml}<div class="settings-body"><div class="settings-inner">${bodyHtml}</div></div>`;
  bindSettingsInputs();
}

function renderUpdateCommitListHtml(commits = []) {
  if (!Array.isArray(commits) || commits.length === 0) return '';
  return `
    <ul class="update-commit-list">
      ${commits
        .map(
          (c) => `
        <li class="update-commit-item">
          <code class="update-commit-sha">${esc(c.shortSha)}</code>
          <span class="update-commit-msg">${esc(c.message)}</span>
        </li>
      `
        )
        .join('')}
    </ul>
  `;
}

function renderSettingsUpdateCard() {
  const info = state.updateInfo;
  const pluginVer = info?.localVersion || state.catalog?.plugin?.version || '1.3.0';
  const localRef = info?.localShortSha ? `v${pluginVer} · ${info.localShortSha}` : `v${pluginVer}`;
  const branchText = info?.branch ? ` (${info.branch})` : '';
  const checkedText = info?.checkedAt ? `上次检查：${formatCheckedTime(info.checkedAt)}` : '尚未检查';

  let statusClass = 'is-muted';
  let statusText = '等待检查';
  if (state.updateChecking) {
    statusClass = 'is-muted';
    statusText = '正在检查远程更新…';
  } else if (info) {
    if (info.status === 'update-available') {
      statusClass = 'is-update';
      statusText =
        info.aheadBy > 0
          ? `发现 ${info.aheadBy} 条新提交（最新 ${info.remoteShortSha || info.remoteVersion}）`
          : `发现新版本（${info.remoteShortSha || info.remoteVersion}）`;
    } else if (info.status === 'diverged') {
      statusClass = 'is-warn';
      statusText = '本地与远程分支已分叉，建议手动同步';
    } else if (info.status === 'local-ahead') {
      statusClass = 'is-ok';
      statusText = '本地提交领先于远程';
    } else if (info.status === 'up-to-date') {
      statusClass = 'is-ok';
      statusText = '已是最新版本';
    } else if (info.status === 'error') {
      statusClass = 'is-warn';
      statusText = `检查失败：${info.error || '无法连接远程仓库'}`;
    }
  }

  return `
    <section class="settings-card">
      <div class="settings-card-head">
        <div>
          <h2 class="settings-card-title">插件更新（Updates）</h2>
          <p class="settings-card-sub">每 6 小时静默检查一次远程仓库更新（本地缓存不阻塞启动），也可随时手动触发检查并执行安全快进更新。</p>
        </div>
        <button
          type="button"
          class="btn btn-secondary"
          data-action="check-update-manual"
          ${state.updateChecking || state.updateApplying ? 'disabled' : ''}
        >${state.updateChecking ? '检查中…' : '立即检查更新'}</button>
      </div>

      <div class="update-status-row">
        <span class="update-badge ${statusClass}">${esc(statusText)}</span>
        <span class="update-meta-text">当前：<code>${esc(localRef + branchText)}</code> · ${esc(checkedText)}</span>
      </div>

      ${
        info?.hasUpdate && info.isDirty
          ? `
        <div class="update-warn-box">
          检测到插件目录存在 ${info.dirtyFilesCount} 处未提交改动，为保护本地修改已禁用自动拉取；请先清理或手动执行更新命令。
        </div>
      `
          : ''
      }

      ${info?.hasUpdate ? renderUpdateCommitListHtml(info.commits) : ''}

      ${
        info?.hasUpdate
          ? `
        <div class="update-actions-row">
          ${
            info.canAutoUpdate
              ? `<button type="button" class="btn btn-primary" data-action="apply-update" ${state.updateApplying ? 'disabled' : ''}>${state.updateApplying ? '正在拉取更新…' : '一键安全更新'}</button>`
              : ''
          }
          ${
            info.manualCommand
              ? `<button type="button" class="btn btn-ghost" data-action="copy-path" data-path="${esc(info.manualCommand)}">复制更新命令</button>`
              : ''
          }
          ${
            info.compareUrl
              ? `<a class="btn btn-ghost" href="${esc(info.compareUrl)}" target="_blank" rel="noopener noreferrer">查看 GitHub 变更 ↗</a>`
              : ''
          }
        </div>
      `
          : ''
      }
    </section>
  `;
}

function renderSettingsGeneralTab() {
  const themeChoices = [
    { id: 'auto', label: '跟随宿主 (自动)' },
    { id: 'light', label: '浅色 Light' },
    { id: 'dark', label: '深色 Dark' },
  ];
  const pbTotal = sumCountMap(state.usage?.playbooks);
  const skTotal = sumCountMap(state.usage?.skills);

  return `
    <div class="settings-header">
      <div>
        <h1 class="settings-title">通用设置</h1>
        <p class="settings-desc">配置面板外观主题、字体族与界面字号，所有设置均保存在本地用户配置目录，不影响上游插件更新。</p>
      </div>
    </div>

    <section class="settings-card">
      <div>
        <h2 class="settings-card-title">主题颜色</h2>
        <p class="settings-card-sub">选择跟随 Antigravity 宿主明暗外观，或手动锁定为浅色 / 深色。</p>
      </div>
      <div class="seg-group">
        ${themeChoices
          .map(
            (t) => `
          <button
            type="button"
            class="seg-btn ${state.themeMode === t.id ? 'active' : ''}"
            data-action="set-theme-mode"
            data-value="${t.id}"
          >${esc(t.label)}</button>
        `
          )
          .join('')}
      </div>
    </section>

    <section class="settings-card">
      <div>
        <h2 class="settings-card-title">界面字体</h2>
        <p class="settings-card-sub">即时切换左侧目录、流程图说明与所见即所得编辑器的正文字体。</p>
      </div>
      <div class="font-grid">
        ${FONT_OPTIONS.map(
          (f) => `
          <button
            type="button"
            class="font-card ${state.fontFamily === f.id ? 'active' : ''}"
            data-action="set-font-family"
            data-value="${f.id}"
          >
            <span class="font-card-sample" style="font-family:${esc(f.previewStyle)};">${esc(f.sample)}</span>
            <span class="font-card-name">${esc(f.name)}</span>
          </button>
        `
        ).join('')}
      </div>
    </section>

    <section class="settings-card">
      <div>
        <h2 class="settings-card-title">字号大小（当前 ${state.fontSize}px）</h2>
        <p class="settings-card-sub">按比例协调缩放全局字号，方便在高分屏或窄侧边栏下阅读。</p>
      </div>
      <div class="seg-group">
        ${FONT_SIZE_OPTIONS.map(
          (opt) => `
          <button
            type="button"
            class="seg-btn ${state.fontSize === opt.size ? 'active' : ''}"
            data-action="set-font-size"
            data-value="${opt.size}"
          >${esc(opt.label)}</button>
        `
        ).join('')}
      </div>
    </section>

    <section class="settings-card">
      <div class="settings-card-head">
        <div>
          <h2 class="settings-card-title">使用频次排序统计</h2>
          <p class="settings-card-sub">每次发送或复制指令时自动记录流程与技能使用次数，高频条目会自动排在左侧流程列表与右侧搭配选项最前方。</p>
        </div>
        <button type="button" class="btn btn-ghost" data-action="reset-usage">重置所有计数</button>
      </div>
      <div class="settings-stats-grid">
        <div class="settings-stat-box">
          <div class="settings-stat-num">${pbTotal}</div>
          <div class="settings-stat-label">流程累计执行</div>
        </div>
        <div class="settings-stat-box">
          <div class="settings-stat-num">${skTotal}</div>
          <div class="settings-stat-label">技能累计调用</div>
        </div>
      </div>
    </section>

    ${renderSettingsUpdateCard()}

    <section class="settings-card">
      <div>
        <h2 class="settings-card-title">原创作者（Credits）</h2>
        <p class="settings-card-sub">自定义流程可在 Frontmatter 中填写 <code>author</code>、<code>authorName</code>、<code>avatarUrl</code>，右侧工作台会自动展示对应头像与作者署名。</p>
      </div>
      ${renderAuthorPlaque(state.catalog?.plugin?.defaultAttribution)}
    </section>
  `;
}

function renderSettingsPlaybooksTab() {
  const cat = state.catalog;
  const userDir = cat.userPaths?.playbooksDir || '~/.gemini/config/pstack-studio/playbooks';
  const customPlaybooks = cat.playbooks.filter((p) => p.origin === 'custom');

  return `
    <div class="settings-header">
      <div>
        <h1 class="settings-title">流程管理（Playbooks）</h1>
        <p class="settings-desc">内置 ${cat.counts.builtinPlaybooks ?? 26} 条流程保持只读以持续跟随上游更新；新增自定义流程存放于本地独立目录，写入后自动发现并生成可点击流程图。</p>
      </div>
      <button type="button" class="btn btn-secondary" data-action="refresh-catalog">刷新扫描</button>
    </div>

    <section class="settings-card">
      <div>
        <h2 class="settings-card-title">通过主对话让 Agent 新建流程</h2>
        <p class="settings-card-sub">直接将固定目录路径、Frontmatter 规范与已有技能清单发送给主对话 Agent，由 Agent 装配写入文件，无需额外注册工具。</p>
      </div>
      <div class="settings-path-box">
        <span>${esc(userDir)}</span>
        <button type="button" class="text-link" data-action="copy-path" data-path="${esc(userDir)}">复制路径</button>
      </div>
      <textarea
        id="settings-playbook-idea"
        class="settings-textarea"
        placeholder="选填：描述你想装配的新流程（例如：后端接口发布前依次执行影响面分析 /blast-radius、红绿单测 /tdd 与对抗审查 /interrogate）…"
      >${esc(state.settingsDraft.playbookIdea)}</textarea>
      <div class="settings-form-row">
        <button type="button" class="btn btn-primary" data-action="agent-create-playbook">发送到主对话新建流程</button>
        <button type="button" class="btn btn-ghost" data-action="copy-agent-create-playbook">复制新建规范提示词</button>
      </div>
      <details class="settings-schema-details">
        <summary>查看自定义流程文件格式约定（&lt;slug&gt;.md + 可选 &lt;slug&gt;.graph.json）</summary>
        <pre class="settings-schema-pre">---
titleZh: 接口发布前检查
titleEn: Release Gate
author: your-handle
authorName: 你的名字
pack: Team Flow
quote: Ship small, verify on the real surface.
scenario: verify        # debug | build | understand | design | verify | autopilot
whenToUse: 合并高风险后端改动前依次检查影响面与测试证据
deliverable: 影响面清单、测试输出与审查结论
builtinSkills: blast-radius, interrogate
builtinPrinciples: principle-prove-it-works
---

# Release Gate

1. 评估变更影响面：运行 /blast-radius 列出受影响调用方。
2. 补齐边界测试：调用 /tdd 验证核心与异常路径。
3. 合入前对抗审查：执行 /interrogate 复核关键风险。

**Reply:** 汇总影响面、测试证据与最终放行结论。</pre>
      </details>
    </section>

    <section class="settings-card">
      <div class="settings-card-head">
        <h2 class="settings-card-title">自定义流程（${customPlaybooks.length}）</h2>
        <span class="settings-card-sub">内置只读：${cat.counts.builtinPlaybooks ?? 26} 条</span>
      </div>
      ${
        customPlaybooks.length === 0
          ? `<div class="empty-list" style="padding:14px 8px;">暂无自定义流程。点击上方「发送到主对话新建流程」，或在目录中新增 <code>.md</code> 后点刷新扫描。</div>`
          : `
        <div class="settings-item-list">
          ${customPlaybooks
            .map(
              (pb) => `
            <div class="settings-item-row">
              <div class="settings-item-main">
                <div class="settings-item-title">
                  <span>${esc(pb.titleZh)}</span>
                  <span class="origin-tag">${esc(pb.id)}</span>
                </div>
                <div class="settings-item-path">${esc(pb.sourceFilePath || pb.relPath)}</div>
              </div>
              <div class="settings-item-actions">
                <button type="button" class="text-link" data-action="open-item-from-settings" data-kind="playbook" data-id="${esc(pb.id)}">去使用</button>
                <button type="button" class="text-link" data-action="open-source" data-path="${esc(pb.relPath)}">查看原文</button>
                <button type="button" class="btn-danger-link" data-action="delete-user-item" data-kind="playbook" data-id="${esc(pb.id)}">删除</button>
              </div>
            </div>
          `
            )
            .join('')}
        </div>
      `
      }
    </section>
  `;
}

function renderSettingsSkillsTab() {
  const cat = state.catalog;
  const userSkillsDir = cat.userPaths?.skillsDir || '~/.gemini/config/pstack-studio/skills';
  const skillDirs = cat.settings?.skillDirs || [];
  const defaultSources = cat.settings?.defaultSkillSources || [];
  const customSkills = cat.skills.filter((s) => s.origin !== 'builtin');

  return `
    <div class="settings-header">
      <div>
        <h1 class="settings-title">技能管理（Skills）</h1>
        <p class="settings-desc">内置 ${cat.counts.builtinSkills ?? 37} 个技能保持只读以持续接收上游更新。插件会自动发现全局与当前工作区默认加载的技能，也支持按路径挂载外部目录；有 <code>author</code> 的按作者分组，未署名的自动归入 <code>Other</code>。</p>
      </div>
      <button type="button" class="btn btn-secondary" data-action="refresh-catalog">刷新扫描</button>
    </div>

    ${
      defaultSources.length > 0
        ? `
      <section class="settings-card">
        <div>
          <h2 class="settings-card-title">已自动发现的默认加载技能目录</h2>
          <p class="settings-card-sub">来自 Antigravity 全局配置或当前工作区 <code>.agents/skills</code>，无需手动配置路径。</p>
        </div>
        <div class="settings-item-list">
          ${defaultSources
            .map(
              (src) => `
            <div class="settings-item-row">
              <div class="settings-item-main">
                <div class="settings-item-title">
                  <span class="status-dot"></span>
                  <span>${esc(src.label)}</span>
                  <span class="origin-tag">自动加载 ${src.loadedIds.length} 个</span>
                </div>
                <div class="settings-item-path">${esc(src.path)}</div>
                <div class="settings-card-sub">${esc(src.loadedIds.map((x) => `/${x}`).join('、'))}</div>
              </div>
            </div>
          `
            )
            .join('')}
        </div>
      </section>
    `
        : ''
    }

    <section class="settings-card">
      <div>
        <h2 class="settings-card-title">按路径挂载外部技能文件夹</h2>
        <p class="settings-card-sub">支持填写单个含 <code>SKILL.md</code> 的技能目录，或包含多个 <code>&lt;skill&gt;/SKILL.md</code> 子目录的父文件夹（支持 <code>~/</code> 开头）。</p>
      </div>
      <div class="settings-form-row">
        <input
          id="settings-skill-dir-path"
          type="text"
          class="settings-input grow"
          placeholder="例如：~/my-skills 或 /data/team-repo/.agents/skills"
          value="${esc(state.settingsDraft.skillPath)}"
        />
        <input
          id="settings-skill-dir-label"
          type="text"
          class="settings-input"
          style="width:140px;"
          placeholder="备注名（选填）"
          value="${esc(state.settingsDraft.skillLabel)}"
        />
        <button type="button" class="btn btn-primary" data-action="add-skill-dir">添加路径</button>
      </div>

      ${
        skillDirs.length === 0
          ? `<div class="empty-list" style="padding:10px 4px;">尚未挂载外部技能文件夹。</div>`
          : `
        <div class="settings-item-list">
          ${skillDirs
            .map(
              (d) => `
            <div class="settings-item-row">
              <div class="settings-item-main">
                <div class="settings-item-title">
                  <span class="status-dot ${d.exists ? '' : 'warn'}"></span>
                  <span>${esc(d.label || d.path)}</span>
                  <span class="origin-tag">${d.exists ? `发现 ${d.discoveredCount} 个技能` : '目录不存在'}</span>
                </div>
                <div class="settings-item-path">${esc(d.resolvedPath || d.path)}</div>
                ${
                  d.loadedIds?.length
                    ? `<div class="settings-card-sub">已载入：${esc(d.loadedIds.map((x) => `/${x}`).join('、'))}</div>`
                    : ''
                }
                ${
                  d.skippedConflicts?.length
                    ? `<div class="settings-card-sub">跳过与内置重名项：${esc(d.skippedConflicts.join('、'))}</div>`
                    : ''
                }
              </div>
              <div class="settings-item-actions">
                <button type="button" class="btn-danger-link" data-action="remove-skill-dir" data-path="${esc(d.path)}">移除</button>
              </div>
            </div>
          `
            )
            .join('')}
        </div>
      `
      }
    </section>

    <section class="settings-card">
      <div>
        <h2 class="settings-card-title">通过主对话让 Agent 新建自定义技能</h2>
        <p class="settings-card-sub">Agent 直接将新技能写入固定扩展目录，插件自动读取，且拼装指令时会自动附带文件路径，无需修改插件源码。</p>
      </div>
      <div class="settings-path-box">
        <span>${esc(userSkillsDir)}</span>
        <button type="button" class="text-link" data-action="copy-path" data-path="${esc(userSkillsDir)}">复制路径</button>
      </div>
      <textarea
        id="settings-skill-idea"
        class="settings-textarea"
        placeholder="选填：描述你想新建的技能用途（例如：按团队规范自动生成数据库迁移脚本与回滚 SQL）…"
      >${esc(state.settingsDraft.skillIdea)}</textarea>
      <div class="settings-form-row">
        <button type="button" class="btn btn-primary" data-action="agent-create-skill">发送到主对话新建技能</button>
        <button type="button" class="btn btn-ghost" data-action="copy-agent-create-skill">复制新建规范提示词</button>
      </div>
    </section>

    <section class="settings-card">
      <div class="settings-card-head">
        <h2 class="settings-card-title">已扩展的技能（${customSkills.length}）</h2>
        <span class="settings-card-sub">内置只读：${cat.counts.builtinSkills ?? 37} 个</span>
      </div>
      ${
        customSkills.length === 0
          ? `<div class="empty-list" style="padding:12px 4px;">暂无扩展技能。挂载目录或让 Agent 新建后会自动出现在这里与右侧搭配区。</div>`
          : `
        <div class="settings-item-list">
          ${customSkills
            .map(
              (sk) => `
            <div class="settings-item-row">
              <div class="settings-item-main">
                <div class="settings-item-title">
                  <span>${esc(sk.titleZh)}</span>
                  <span class="origin-tag">${esc(sk.slash)}</span>
                  <span class="origin-tag">${sk.origin === 'external' ? '外部路径' : '自定义目录'}</span>
                </div>
                <div class="settings-item-path">${esc(sk.sourceFilePath || sk.relPath)}</div>
              </div>
              <div class="settings-item-actions">
                <button type="button" class="text-link" data-action="open-item-from-settings" data-kind="skill" data-id="${esc(sk.id)}">去使用</button>
                <button type="button" class="text-link" data-action="open-source" data-path="${esc(sk.relPath)}">查看原文</button>
                ${
                  sk.origin === 'custom'
                    ? `<button type="button" class="btn-danger-link" data-action="delete-user-item" data-kind="skill" data-id="${esc(sk.id)}">删除</button>`
                    : ''
                }
              </div>
            </div>
          `
            )
            .join('')}
        </div>
      `
      }
    </section>
  `;
}

function renderSettingsPrinciplesTab() {
  const cat = state.catalog;
  const userPrinDir = cat.userPaths?.principlesDir || '~/.gemini/config/pstack-studio/principles';
  const customPrinciples = cat.principles.filter((p) => p.origin === 'custom');

  return `
    <div class="settings-header">
      <div>
        <h1 class="settings-title">原则管理（Principles）</h1>
        <p class="settings-desc">内置 ${cat.counts.builtinPrinciples ?? 24} 条原则保持只读以同步上游演进；在此新增团队或个人工程原则，自动加入左侧原则列表与右侧搭配护栏。</p>
      </div>
      <button type="button" class="btn btn-secondary" data-action="refresh-catalog">刷新扫描</button>
    </div>

    <section class="settings-card">
      <div>
        <h2 class="settings-card-title">快速新增工程原则</h2>
        <p class="settings-card-sub">保存为 Markdown 文件至 <code>${esc(userPrinDir)}</code>，也可一键交给主对话 Agent 润色生成。</p>
      </div>
      <div class="settings-form-row">
        <input
          id="settings-prin-title"
          type="text"
          class="settings-input grow"
          placeholder="中文名称，例如：接口向后兼容优先"
          value="${esc(state.settingsDraft.prinTitleZh)}"
        />
        <input
          id="settings-prin-slug"
          type="text"
          class="settings-input"
          style="width:190px;"
          placeholder="英文 slug，如 api-compat"
          value="${esc(state.settingsDraft.prinSlug)}"
        />
        <select id="settings-prin-group" class="settings-select">
          <option value="core" ${state.settingsDraft.prinGroup === 'core' ? 'selected' : ''}>核心原则 Core</option>
          <option value="architecture" ${state.settingsDraft.prinGroup === 'architecture' ? 'selected' : ''}>架构原则 Architecture</option>
          <option value="verification" ${state.settingsDraft.prinGroup === 'verification' ? 'selected' : ''}>验证原则 Verification</option>
          <option value="delegation" ${state.settingsDraft.prinGroup === 'delegation' ? 'selected' : ''}>协同原则 Delegation</option>
          <option value="meta" ${state.settingsDraft.prinGroup === 'meta' ? 'selected' : ''}>元原则 Meta</option>
        </select>
      </div>
      <textarea
        id="settings-prin-summary"
        class="settings-textarea"
        placeholder="一句话工程准则（例如：对外部公开接口只做增量扩展，变更已有字段前必须保留兼容过渡并验证旧调用方）"
      >${esc(state.settingsDraft.prinSummary)}</textarea>
      <div class="settings-form-row">
        <button type="button" class="btn btn-primary" data-action="create-principle">直接保存原则</button>
        <button type="button" class="btn btn-secondary" data-action="agent-create-principle">发送到主对话让 Agent 撰写</button>
        <button type="button" class="btn btn-ghost" data-action="copy-agent-create-principle">复制规范提示词</button>
      </div>
    </section>

    <section class="settings-card">
      <div class="settings-card-head">
        <h2 class="settings-card-title">自定义原则（${customPrinciples.length}）</h2>
        <span class="settings-card-sub">内置只读：${cat.counts.builtinPrinciples ?? 24} 条</span>
      </div>
      ${
        customPrinciples.length === 0
          ? `<div class="empty-list" style="padding:12px 4px;">暂无自定义原则。填写上方表单保存，或让主对话 Agent 直接在目录中创建。</div>`
          : `
        <div class="settings-item-list">
          ${customPrinciples
            .map(
              (pr) => `
            <div class="settings-item-row">
              <div class="settings-item-main">
                <div class="settings-item-title">
                  <span>${esc(pr.titleZh)}</span>
                  <span class="origin-tag">${esc(pr.shortSlug)}</span>
                </div>
                <div class="settings-card-sub">${esc(pr.summary)}</div>
                <div class="settings-item-path">${esc(pr.sourceFilePath || pr.relPath)}</div>
              </div>
              <div class="settings-item-actions">
                <button type="button" class="text-link" data-action="open-source" data-path="${esc(pr.relPath)}">查看原文</button>
                <button type="button" class="btn-danger-link" data-action="delete-user-item" data-kind="principle" data-id="${esc(pr.id)}">删除</button>
              </div>
            </div>
          `
            )
            .join('')}
        </div>
      `
      }
    </section>
  `;
}

function bindSettingsInputs() {
  const bind = (id, key) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('input', (e) => {
      state.settingsDraft[key] = e.target.value;
    });
    el.addEventListener('change', (e) => {
      state.settingsDraft[key] = e.target.value;
    });
  };
  bind('settings-playbook-idea', 'playbookIdea');
  bind('settings-skill-dir-path', 'skillPath');
  bind('settings-skill-dir-label', 'skillLabel');
  bind('settings-skill-idea', 'skillIdea');
  bind('settings-prin-title', 'prinTitleZh');
  bind('settings-prin-slug', 'prinSlug');
  bind('settings-prin-group', 'prinGroup');
  bind('settings-prin-summary', 'prinSummary');
}

function buildAgentAuthoringPrompt(kind) {
  const paths = state.catalog?.userPaths || {};
  const knownSkills = (state.catalog?.skills || []).slice(0, 18).map((s) => s.slash).join('、');

  if (kind === 'playbook') {
    const idea = (state.settingsDraft.playbookIdea || '').trim() || '<请先向我确认要装配的流程目标、触发条件和关键步骤>';
    return [
      `请在 pstack Studio 用户自定义流程目录中新建一条 Playbook（切勿修改插件内置的 \`skills/poteto-mode/playbooks/\` 文件，以保持上游更新无冲突）：`,
      ``,
      `- 目标目录：\`${paths.playbooksDir || '~/.gemini/config/pstack-studio/playbooks'}\``,
      `- 命名规范：\`<english-slug>.md\`（可选配对 \`<english-slug>.graph.json\` 定义分支/循环拓扑；若不写 \`.graph.json\`，插件会自动按编号步骤生成可点击流程图）。`,
      `- Frontmatter 字段：\`titleZh\`、\`titleEn\`、\`author\`（开发者代号）、\`authorName\`（署名）、\`pack\`（流派名）、\`quote\`（可选格言）、\`scenario\`（\`debug|build|understand|design|verify|autopilot\`）、\`whenToUse\`、\`deliverable\`、\`builtinSkills\`、\`builtinPrinciples\`。`,
      `- 正文规范：使用编号步骤 \`1. 标题：具体动作\`，可直接装配现有技能（如 ${knownSkills} 等），末尾附 \`**Reply:**\` 交付契约。`,
      ``,
      `流程需求：${idea}`,
      ``,
      `写完文件后告诉我文件路径，我在 pstack Studio 点击「刷新扫描」即可立即生效。`,
    ].join('\n');
  }

  if (kind === 'skill') {
    const idea = (state.settingsDraft.skillIdea || '').trim() || '<请先向我确认新技能的名称、触发场景和执行步骤>';
    return [
      `请在 pstack Studio 用户自定义技能目录中新建一个 Skill（切勿修改插件内置的 \`skills/\` 文件，以保持上游更新无冲突）：`,
      ``,
      `- 目标目录：\`${paths.skillsDir || '~/.gemini/config/pstack-studio/skills'}/<english-slug>/SKILL.md\``,
      `- Frontmatter 字段：\`name\`、\`titleZh\`、\`titleEn\`、\`scenario\`（\`debug|build|understand|design|verify|autopilot\`）、\`description\`、\`whenToUse\`。`,
      `- 如需导入已存在的外部技能文件夹，也可以告诉我文件夹路径，我直接在「设置 → 技能」里按路径挂载。`,
      ``,
      `技能需求：${idea}`,
      ``,
      `写完后告诉我文件路径，我在 pstack Studio 点击「刷新扫描」即可立即出现在技能列表与搭配区。`,
    ].join('\n');
  }

  const titleHint = (state.settingsDraft.prinTitleZh || '').trim();
  const sumHint = (state.settingsDraft.prinSummary || '').trim();
  const idea =
    titleHint || sumHint
      ? `名称：${titleHint || '待定'}；准则要点：${sumHint || '待补充'}`
      : '<请先向我确认原则名称、适用场景与核心约束>';
  return [
    `请在 pstack Studio 用户自定义原则目录中新建一条工程原则（切勿修改插件内置的 \`skills/principle-*\` 文件，以保持上游更新无冲突）：`,
    ``,
    `- 目标目录：\`${paths.principlesDir || '~/.gemini/config/pstack-studio/principles'}/<english-slug>.md\``,
    `- Frontmatter 字段：\`name: principle-<slug>\`、\`titleZh\`、\`titleEn\`、\`group\`（\`core|architecture|verification|delegation|meta\`）、\`summary\`、\`description\`。`,
    ``,
    `原则需求：${idea}`,
    ``,
    `写完后告诉我文件路径，我在 pstack Studio 点击「刷新扫描」即可立即生效。`,
  ].join('\n');
}

async function dispatchAuthoringPromptToChat(kind, copyOnly = false) {
  const prompt = buildAgentAuthoringPrompt(kind);
  if (copyOnly) {
    await copyTextRaw(prompt, '已复制规范提示词，可粘贴到主对话让 Agent 执行');
    return;
  }
  const convId = window.sidecar?.conversationId;
  if (!convId || !window.sidecar?.agent?.sendMessage) {
    await copyTextRaw(prompt, '未检测到关联对话，已复制规范提示词供粘贴');
    return;
  }
  try {
    await window.sidecar.agent.sendMessage(prompt, convId);
    showToast(
      window.sidecar.isStandalonePreview
        ? '预览模式：已模拟发送新建任务到主对话'
        : '已发送到主对话，Agent 写完文件后点击「刷新扫描」即可生效'
    );
  } catch (err) {
    await copyTextRaw(prompt, `发送失败已改复制到剪贴板：${err.message}`);
  }
}

function applyIncomingMoyuUiPrefs(rawPrefs) {
  if (!rawPrefs || typeof rawPrefs !== 'object') return;
  const nextSize =
    rawPrefs.fontSize !== undefined ? clampMoyuFontSize(rawPrefs.fontSize) : state.fontSize;
  const nextView =
    rawPrefs.flowchartView !== undefined
      ? normalizeFlowchartView(rawPrefs.flowchartView)
      : state.flowchartView;
  const nextStage2Size =
    rawPrefs.quickStage2Size !== undefined ? rawPrefs.quickStage2Size : state.quickStage2Size;

  const fontChanged = nextSize !== state.fontSize;
  const viewChanged = nextView !== state.flowchartView;

  if (fontChanged) {
    fcView.pendingCenterNorm = captureFcCenterNorm();
  }
  state.fontSize = nextSize;
  state.flowchartView = nextView;
  state.quickStage2Size = nextStage2Size;
  if (viewChanged && !fcView.userInteracted) {
    fcView.mode = nextView;
  }

  applyUiPreferences();
  saveLocalUiPrefs({
    themeMode: state.themeMode,
    fontFamily: state.fontFamily,
    fontSize: state.fontSize,
    flowchartView: state.flowchartView,
    quickStage2Size: state.quickStage2Size,
  });

  if (state.settingsOpen) renderSettingsRegion();
  if (fontChanged || viewChanged) {
    renderStageRegion();
    if (state.modal?.kind === 'flowchart') renderModalRegion();
  }
}

async function persistMoyuUiPreferences(patch = {}) {
  const nextSize =
    patch.fontSize !== undefined ? clampMoyuFontSize(patch.fontSize) : state.fontSize;
  const nextView =
    patch.flowchartView !== undefined
      ? normalizeFlowchartView(patch.flowchartView)
      : state.flowchartView;
  const nextStage2Size =
    patch.quickStage2Size !== undefined ? patch.quickStage2Size : state.quickStage2Size;

  const fontChanged = nextSize !== state.fontSize;
  const viewChanged = nextView !== state.flowchartView;

  if (fontChanged) {
    fcView.pendingCenterNorm = captureFcCenterNorm();
  }
  state.fontSize = nextSize;
  state.flowchartView = nextView;
  state.quickStage2Size = nextStage2Size;
  if (viewChanged && !fcView.userInteracted) {
    fcView.mode = nextView;
  }

  applyUiPreferences();
  saveLocalUiPrefs({
    themeMode: state.themeMode,
    fontFamily: state.fontFamily,
    fontSize: state.fontSize,
    flowchartView: state.flowchartView,
    quickStage2Size: state.quickStage2Size,
  });

  const payload = {
    fontSize: state.fontSize,
    flowchartView: state.flowchartView,
    quickStage2Size: state.quickStage2Size,
  };
  if (studioUiPrefsChannel) {
    try {
      studioUiPrefsChannel.postMessage({ type: 'moyu-ui-prefs', preferences: payload });
    } catch {
      // Ignore BroadcastChannel errors
    }
  }
  if (isMoyuEmbed) {
    try {
      window.parent?.postMessage({ type: 'moyu-ui-prefs', preferences: payload }, window.location.origin);
    } catch {
      // Ignore cross-frame postMessage errors
    }
  }

  if (state.settingsOpen) renderSettingsRegion();
  if (fontChanged || viewChanged) {
    renderStageRegion();
    if (state.modal?.kind === 'flowchart') renderModalRegion();
  }

  try {
    await fetch('/api/ui/preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
  } catch {
    // Ignore when running standalone without Console backend
  }
}

async function persistUiSettings(patch) {
  Object.assign(state, patch);
  if (patch.fontSize !== undefined) {
    state.fontSize = clampMoyuFontSize(patch.fontSize);
  }
  applyUiPreferences();
  saveLocalUiPrefs({
    themeMode: state.themeMode,
    fontFamily: state.fontFamily,
    fontSize: state.fontSize,
    flowchartView: state.flowchartView,
    quickStage2Size: state.quickStage2Size,
  });
  if (state.settingsOpen) renderSettingsRegion();
  if (patch.fontSize !== undefined) {
    const syncPatch = { fontSize: state.fontSize };
    if (studioUiPrefsChannel) {
      try {
        studioUiPrefsChannel.postMessage({
          type: 'moyu-ui-prefs',
          preferences: {
            fontSize: state.fontSize,
            flowchartView: state.flowchartView,
            quickStage2Size: state.quickStage2Size,
          },
        });
      } catch {
        // Ignore
      }
    }
    if (isMoyuEmbed) {
      try {
        window.parent?.postMessage(
          {
            type: 'moyu-ui-prefs',
            preferences: {
              fontSize: state.fontSize,
              flowchartView: state.flowchartView,
              quickStage2Size: state.quickStage2Size,
            },
          },
          window.location.origin
        );
      } catch {
        // Ignore
      }
    }
    void fetch('/api/ui/preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(syncPatch),
    }).catch(() => {});
  }
  try {
    const res = await apiFetch('/api/settings/ui', {
      method: 'POST',
      body: JSON.stringify(patch),
    });
    if (res.ok) {
      const data = await res.json();
      if (data.catalog) state.catalog = data.catalog;
    }
  } catch {
    // Local fallback already applied
  }
}

async function refreshCatalogLive(showFeedback = true) {
  try {
    const res = await apiFetch('/api/catalog', {
      method: 'POST',
      body: JSON.stringify({ force: true, workspaceUris: state.workspaceUris }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.catalog = await res.json();
    if (state.catalog.usage) {
      state.usage = state.catalog.usage;
      saveLocalUsage(state.usage);
    }
    renderAll();
    if (showFeedback) {
      showToast(
        `已重新扫描：${state.catalog.counts.playbooks} 条流程 · ${state.catalog.counts.skills} 个技能 · ${state.catalog.counts.principles} 条原则`
      );
    }
  } catch (err) {
    showToast(`刷新失败：${err.message}`, 3400);
  }
}

async function handleAddSkillDir() {
  const pathVal = (state.settingsDraft.skillPath || '').trim();
  const labelVal = (state.settingsDraft.skillLabel || '').trim();
  if (!pathVal) {
    showToast('请先输入技能文件夹路径');
    return;
  }
  try {
    const res = await apiFetch('/api/settings/skill-dirs/add', {
      method: 'POST',
      body: JSON.stringify({ path: pathVal, label: labelVal }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '添加失败');
    if (data.catalog) state.catalog = data.catalog;
    state.settingsDraft.skillPath = '';
    state.settingsDraft.skillLabel = '';
    renderAll();
    showToast(`已挂载目录，扫描到 ${data.discoveredCount || 0} 个技能`);
  } catch (err) {
    showToast(err.message, 3600);
  }
}

async function handleRemoveSkillDir(dirPath) {
  try {
    const res = await apiFetch('/api/settings/skill-dirs/remove', {
      method: 'POST',
      body: JSON.stringify({ path: dirPath }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '移除失败');
    if (data.catalog) state.catalog = data.catalog;
    renderAll();
    showToast('已移除外部技能目录');
  } catch (err) {
    showToast(err.message, 3400);
  }
}

async function handleCreatePrinciple() {
  const { prinTitleZh, prinSlug, prinGroup, prinSummary } = state.settingsDraft;
  if (!prinTitleZh.trim()) {
    showToast('请填写原则中文名称');
    return;
  }
  try {
    const res = await apiFetch('/api/settings/create-principle', {
      method: 'POST',
      body: JSON.stringify({
        titleZh: prinTitleZh,
        slug: prinSlug,
        group: prinGroup,
        summary: prinSummary,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '创建失败');
    if (data.catalog) state.catalog = data.catalog;
    state.settingsDraft.prinTitleZh = '';
    state.settingsDraft.prinSlug = '';
    state.settingsDraft.prinSummary = '';
    renderAll();
    showToast(`已新增自定义原则：${data.created?.id || prinTitleZh}`);
  } catch (err) {
    showToast(err.message, 3600);
  }
}

async function handleDeleteUserItem(kind, id) {
  try {
    const res = await apiFetch('/api/settings/delete-item', {
      method: 'POST',
      body: JSON.stringify({ kind, id }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '删除失败');
    if (data.catalog) state.catalog = data.catalog;
    if (kind === 'playbook' && state.primary.type === 'playbook' && state.primary.id === id) {
      state.primary = { type: 'playbook', id: 'bug-fix' };
      resetMarkdownFromState();
    } else if (kind === 'skill' && state.primary.type === 'skill' && state.primary.id === id) {
      state.primary = { type: 'playbook', id: 'bug-fix' };
      resetMarkdownFromState();
    }
    renderAll();
    showToast('已删除自定义条目');
  } catch (err) {
    showToast(err.message, 3400);
  }
}

async function checkPluginUpdate({ force = false, silent = false } = {}) {
  if (state.updateChecking) return;
  state.updateChecking = true;
  if (state.settingsOpen) renderSettingsRegion();
  try {
    const res = await apiFetch('/api/update/check', {
      method: 'POST',
      body: JSON.stringify({ force }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    state.updateInfo = data;
    renderTopbarUpdateSlot();
    if (state.settingsOpen) renderSettingsRegion();
    if (state.modal?.kind === 'update') renderModalRegion();

    if (!silent) {
      if (data.status === 'update-available') {
        const countStr = data.aheadBy > 0 ? `（新增 ${data.aheadBy} 条提交）` : '';
        showToast(`发现插件更新${countStr}`, 3200);
      } else if (data.status === 'up-to-date') {
        showToast('当前插件已是最新版本');
      } else if (data.status === 'local-ahead') {
        showToast('本地提交领先于远程仓库，无需更新');
      } else if (data.status === 'diverged') {
        showToast('本地与远程分支存在分叉，请手动同步', 3600);
      } else if (data.status === 'error') {
        showToast(`检查更新失败：${data.error || '网络异常'}`, 3600);
      }
    }
  } catch (err) {
    if (!silent) {
      showToast(`检查更新失败：${err.message}`, 3600);
    }
  } finally {
    state.updateChecking = false;
    if (state.settingsOpen) renderSettingsRegion();
    if (state.modal?.kind === 'update') renderModalRegion();
  }
}

async function handleDismissPluginUpdate() {
  const info = state.updateInfo;
  const target = info?.remoteSha || info?.remoteVersion || '';
  if (info) {
    state.updateInfo = { ...info, dismissed: true, dismissedTarget: target };
  }
  if (state.modal?.kind === 'update') {
    state.modal = null;
  }
  renderTopbarUpdateSlot();
  renderModalRegion();
  try {
    await apiFetch('/api/update/dismiss', {
      method: 'POST',
      body: JSON.stringify({ target }),
    });
    showToast('已忽略当前版本提醒，下次有新发布时再通知');
  } catch {
    // Non-fatal
  }
}

async function handleApplyPluginUpdate() {
  if (state.updateApplying) return;
  state.updateApplying = true;
  if (state.settingsOpen) renderSettingsRegion();
  if (state.modal?.kind === 'update') renderModalRegion();
  try {
    const res = await apiFetch('/api/update/apply', {
      method: 'POST',
      body: JSON.stringify({ workspaceUris: state.workspaceUris }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '更新失败');

    if (data.updateInfo) {
      state.updateInfo = data.updateInfo;
    }
    if (data.catalog) {
      state.catalog = data.catalog;
    }
    if (state.modal?.kind === 'update') {
      state.modal = null;
    }
    renderAll();

    if (data.requiresRestart) {
      showToast(`已更新至 ${data.afterShortSha}，正在重载 pstack Studio…`, 3200);
      window.setTimeout(() => {
        window.location.reload();
      }, 1500);
    } else if (data.requiresReload) {
      showToast(`已更新至 ${data.afterShortSha}，正在刷新界面…`, 2400);
      window.setTimeout(() => {
        window.location.reload();
      }, 900);
    } else if (data.updated) {
      showToast(`插件已安全更新至 ${data.afterShortSha}，目录已刷新`);
    } else {
      showToast('当前已是最新版本');
    }
  } catch (err) {
    showToast(`更新未完成：${err.message}`, 4500);
  } finally {
    state.updateApplying = false;
    if (state.settingsOpen) renderSettingsRegion();
    if (state.modal?.kind === 'update') renderModalRegion();
  }
}

async function handleResetUsage() {
  state.usage = { presets: {}, playbooks: {}, skills: {}, principles: {} };
  saveLocalUsage(state.usage);
  try {
    await apiFetch('/api/usage/reset', { method: 'POST', body: '{}' });
  } catch {
    // Non-fatal
  }
  renderAll();
  showToast('已重置所有流程与技能使用计数');
}

// ---------------------------------------------------------------------------
// Source Modal
// ---------------------------------------------------------------------------

function renderModalRegion() {
  const el = document.getElementById('modal-region');
  if (!el) return;
  if (!state.modal) {
    el.innerHTML = '';
    return;
  }
  if (state.modal.kind === 'update') {
    const info = state.updateInfo || {};
    const targetLabel = info.remoteShortSha || info.remoteVersion || '最新版本';
    const localLabel = info.localShortSha || info.localVersion || '当前版本';
    const dismissTarget = info.remoteSha || info.remoteVersion || '';
    el.innerHTML = `
      <div class="modal-backdrop" data-action="close-modal-backdrop">
        <div class="modal-sheet update-modal-sheet" role="dialog" aria-modal="true" aria-label="插件更新详情">
          <div class="modal-header">
            <span class="modal-path">检测到插件更新：${esc(localLabel)} → ${esc(targetLabel)}</span>
            <button type="button" class="quiet-icon-btn" data-action="close-modal">关闭</button>
          </div>
          <div class="update-modal-body">
            <p class="settings-card-sub" style="margin:0;">
              ${
                info.aheadBy > 0
                  ? `远程仓库有 ${info.aheadBy} 条新提交可同步至本地插件目录。`
                  : '远程仓库有新版本可同步至本地插件目录。'
              }
            </p>
            ${
              info.isDirty
                ? `
              <div class="update-warn-box">
                插件目录存在 ${info.dirtyFilesCount} 处未提交改动，为避免覆盖已暂停自动拉取。请复制下方命令手动更新。
              </div>
            `
                : info.status === 'diverged'
                  ? `
              <div class="update-warn-box">
                本地分支与远程分支存在分叉，无法安全快进合并（--ff-only），请在终端手动处理。
              </div>
            `
                  : ''
            }
            ${renderUpdateCommitListHtml(info.commits)}
            <div class="update-actions-row">
              ${
                info.canAutoUpdate
                  ? `<button type="button" class="btn btn-primary" data-action="apply-update" ${state.updateApplying ? 'disabled' : ''}>${state.updateApplying ? '正在拉取更新…' : '一键安全更新'}</button>`
                  : ''
              }
              ${
                info.manualCommand
                  ? `<button type="button" class="btn btn-secondary" data-action="copy-path" data-path="${esc(info.manualCommand)}">复制更新命令</button>`
                  : ''
              }
              ${
                info.compareUrl
                  ? `<a class="btn btn-ghost" href="${esc(info.compareUrl)}" target="_blank" rel="noopener noreferrer">查看变更 ↗</a>`
                  : ''
              }
              ${
                dismissTarget
                  ? `<button type="button" class="btn btn-ghost" data-action="dismiss-update">忽略此版本</button>`
                  : ''
              }
            </div>
          </div>
        </div>
      </div>
    `;
    return;
  }
  if (state.modal.kind === 'flowchart') {
    const activeTokens = getActiveMountTokenSet();
    const svg = renderFlowchartSvg(state.modal.graph, {
      activeTokens,
      activeNodeId: state.activeNodeId,
      width: 940,
      fontSize: state.fontSize,
    });
    el.innerHTML = `
      <div class="modal-backdrop" data-action="close-modal-backdrop">
        <div class="modal-sheet" style="width:min(1040px, 100%);" role="dialog" aria-modal="true">
          <div class="modal-header">
            <span class="modal-path">${esc(state.modal.title)}</span>
            <div style="display:flex;gap:6px;">
              <button type="button" class="quiet-icon-btn" data-action="copy-mermaid" data-id="${esc(state.modal.playbookId)}">复制 Mermaid</button>
              <button type="button" class="quiet-icon-btn" data-action="close-modal">关闭</button>
            </div>
          </div>
          <div class="fc-lightbox-body">${svg}</div>
        </div>
      </div>
    `;
    return;
  }
  el.innerHTML = `
    <div class="modal-backdrop" data-action="close-modal-backdrop">
      <div class="modal-sheet" role="dialog" aria-modal="true">
        <div class="modal-header">
          <span class="modal-path">${esc(state.modal.relPath)}</span>
          <button type="button" class="quiet-icon-btn" data-action="close-modal">关闭</button>
        </div>
        <pre class="modal-content">${
          state.modal.loading ? '正在读取文件…' : esc(state.modal.content)
        }</pre>
      </div>
    </div>
  `;
}

async function openSourceModal(relPath) {
  state.modal = { relPath, content: '', loading: true };
  renderModalRegion();
  try {
    const res = await apiFetch('/api/source', {
      method: 'POST',
      body: JSON.stringify({ relPath, workspaceUris: state.workspaceUris }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '读取失败');
    state.modal = { relPath: data.relPath, content: data.content, loading: false };
  } catch (err) {
    state.modal = { relPath, content: `无法读取文件：${err.message}`, loading: false };
  }
  renderModalRegion();
}

// ---------------------------------------------------------------------------
// Selection & Dispatch Actions
// ---------------------------------------------------------------------------

function toggleArrayItem(arr, val) {
  const i = arr.indexOf(val);
  if (i >= 0) arr.splice(i, 1);
  else arr.push(val);
}

function selectPlaybook(playbookId) {
  const pb = findPlaybook(playbookId);
  if (!pb) return;
  captureUserGoalFromEditor();
  const matchedRecipe = (state.catalog?.recipes || []).find(
    (r) => r.primary?.type === 'playbook' && r.primary?.id === pb.id
  );
  state.selectedNavKey = `playbook:${pb.id}`;
  state.lastPlaybookId = pb.id;
  state.viewingPrincipleId = null;
  state.primary = { type: 'playbook', id: pb.id };
  state.activeNodeId = null;
  if (matchedRecipe) {
    state.addonSkills = [...matchedRecipe.addonSkills];
    state.principles = [...matchedRecipe.principles];
    state.constraints = [...matchedRecipe.constraints];
    state.nativeModifiers = [...matchedRecipe.nativeModifiers];
    state.goalPlaceholder = matchedRecipe.goalPlaceholder || `描述「${pb.titleZh}」的具体目标、问题现象或涉及模块…`;
    state.doneCheckPlaceholder = matchedRecipe.doneCheckPlaceholder || pb.deliverable;
  } else {
    state.addonSkills = [];
    state.principles = pb.builtinPrinciples.slice(0, 1);
    state.constraints = pb.intensity === 'light' && pb.id === 'investigation' ? ['read-only'] : [];
    state.nativeModifiers = [];
    state.goalPlaceholder = `描述「${pb.titleZh}」的具体目标、问题现象或涉及模块…`;
    state.doneCheckPlaceholder = pb.deliverable;
  }
  state.doneCheck = '';
  resetMarkdownFromState();
  state.mobileDetailOpen = true;
  renderSidebarList();
  renderStageRegion();
  syncMobileClass();
  document.getElementById('stage-scroll')?.scrollTo({ top: 0 });
}

function selectSkill(skillId) {
  const sk = findSkill(skillId);
  if (!sk) return;
  captureUserGoalFromEditor();
  state.selectedNavKey = `skill:${sk.id}`;
  state.viewingPrincipleId = null;
  state.primary = { type: 'skill', id: sk.id };
  state.activeNodeId = null;
  state.addonSkills = [];
  state.principles = [];
  state.constraints = [];
  state.nativeModifiers = [];
  state.goalPlaceholder = ZERO_ARG_SKILLS.has(sk.id)
    ? '可直接点右下角发送（也可补充额外说明）…'
    : `输入传给 ${sk.slash} 的具体内容或目标模块…`;
  state.doneCheckPlaceholder = '';
  state.doneCheck = '';
  resetMarkdownFromState();
  state.mobileDetailOpen = true;
  renderSidebarList();
  renderStageRegion();
  syncMobileClass();
  document.getElementById('stage-scroll')?.scrollTo({ top: 0 });
}

function checkReadyBeforeSend() {
  const text = getEffectivePrompt();
  if (!text) {
    showToast('请先输入指令内容');
    return false;
  }
  const hasPlaceholder = /<在此填写|<Describe your/i.test(text);
  if (!hasPlaceholder) return true;
  if (state.primary.type === 'skill' && ZERO_ARG_SKILLS.has(state.primary.id)) {
    return true;
  }
  const now = Date.now();
  if (now - state.lastEmptyWarnAt < 4500) {
    return true;
  }
  state.lastEmptyWarnAt = now;
  const editorEl = document.getElementById('wysiwyg-editor');
  if (editorEl) {
    editorEl.classList.add('warn-empty');
    editorEl.focus();
    const ph = editorEl.querySelector('.md-placeholder');
    if (ph) {
      const range = document.createRange();
      range.selectNodeContents(ph);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }
  showToast('请先替换提示词中的占位目标（再点一次可直接发送模板）', 3200);
  return false;
}

async function copyTextRaw(text, okMsg) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    showToast(okMsg);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    showToast(okMsg);
  }
}

let copiedFlashTimer = null;
let copiedPlaybookTimer = null;

function recordQuickPlaybookUsage(playbookId) {
  if (!playbookId) return;
  state.usage.playbooks[playbookId] = (state.usage.playbooks[playbookId] || 0) + 1;
  saveLocalUsage(state.usage);
  renderSidebarList();
  void apiFetch('/api/usage/record', {
    method: 'POST',
    body: JSON.stringify({ playbookId }),
  })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      if (data?.usage) {
        state.usage = data.usage;
        saveLocalUsage(state.usage);
        renderSidebarList();
      }
    })
    .catch(() => {});
}

function notifyBallCopied({ playbookId, nodeId = null, text = '' }) {
  const payload = {
    type: 'moyu-ball-copied',
    playbookId,
    nodeId,
    text,
    pinned: Boolean(state.quickPinned),
  };
  try {
    window.parent?.postMessage(payload, '*');
  } catch {
    // Ignore cross-origin frame restrictions
  }
  try {
    window.dispatchEvent(new CustomEvent('ball:copied', { detail: payload }));
  } catch {
    // Ignore
  }
  if (hasTauriBridge()) {
    const delayMs = state.quickPinned ? 0 : 220;
    setTimeout(() => {
      void invokeTauri('ball_notify_copied', {
        text,
        playbookId,
        nodeId,
        pinned: Boolean(state.quickPinned),
      });
    }, delayMs);
  }
}

async function copyPrompt() {
  const text = getEffectivePrompt();
  await copyTextRaw(text, '已复制指令，可粘贴到对话框并继续 @文件');
  recordCurrentDispatchUsage();
}

async function sendToCurrentConversation() {
  if (state.sending) return;
  if (!checkReadyBeforeSend()) return;

  const text = getEffectivePrompt();
  const convId = window.sidecar?.conversationId;
  if (!convId || !window.sidecar?.agent?.sendMessage) {
    await copyPrompt();
    showToast('未检测到关联对话，已复制指令供直接粘贴');
    return;
  }

  state.sending = true;
  renderStageRegion();
  try {
    await window.sidecar.agent.sendMessage(text, convId);
    state.sending = false;
    state.lastEmptyWarnAt = 0;
    recordCurrentDispatchUsage();
    showToast(
      window.sidecar.isStandalonePreview
        ? '预览模式：已模拟发送到当前对话'
        : '已发送到当前对话'
    );
  } catch (err) {
    state.sending = false;
    renderStageRegion();
    showToast(`发送失败：${err.message}（可点复制手动粘贴）`, 3600);
  }
}

async function sendToNewConversation() {
  if (state.sending) return;
  if (!checkReadyBeforeSend()) return;

  const text = getEffectivePrompt();
  const { titleSuggestion } = getComposed();

  state.sending = true;
  renderStageRegion();
  try {
    const res = await apiFetch('/api/new-conversation', {
      method: 'POST',
      body: JSON.stringify({
        message: text,
        title: titleSuggestion,
        projectId: state.resolvedProjectId || undefined,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '启动新对话失败');

    state.sending = false;
    state.lastEmptyWarnAt = 0;
    recordCurrentDispatchUsage();

    const newConvId =
      data?.conversationId ||
      data?.response?.conversationId ||
      data?.response?.conversation_id ||
      '';
    if (newConvId && window.sidecar?.ui?.toggleConversation) {
      window.sidecar.ui.toggleConversation(newConvId);
    }
    showToast(
      window.sidecar?.isStandalonePreview
        ? '预览模式：已模拟创建新对话'
        : '已开启新对话并开始执行'
    );
  } catch (err) {
    state.sending = false;
    renderStageRegion();
    showToast(`开启新对话失败：${err.message}`, 3600);
  }
}

function handleDelegatedClick(e) {
  if (fcView.suppressNextClick || quickShellDragSuppressClick) {
    e.preventDefault();
    e.stopPropagation();
    fcView.suppressNextClick = false;
    quickShellDragSuppressClick = false;
    return;
  }

  if (state.launchMenuOpen && !e.target.closest('#split-launch-wrap')) {
    state.launchMenuOpen = false;
    renderStageRegion();
  }

  const target = e.target.closest('[data-action]');
  if (!target) return;
  const action = target.dataset.action;

  switch (action) {
    case 'toggle-settings': {
      state.settingsOpen = !state.settingsOpen;
      syncSettingsVisibility();
      if (state.settingsOpen) {
        renderSettingsRegion();
      } else {
        void refreshCatalogLive(false);
      }
      break;
    }
    case 'switch-settings-tab': {
      state.settingsTab = target.dataset.tab || 'general';
      renderSettingsRegion();
      break;
    }
    case 'set-theme-mode': {
      const val = target.dataset.value;
      if (['auto', 'light', 'dark'].includes(val)) {
        void persistUiSettings({ themeMode: val });
      }
      break;
    }
    case 'set-font-family': {
      const val = target.dataset.value;
      if (FONT_OPTIONS.some((f) => f.id === val)) {
        void persistUiSettings({ fontFamily: val });
      }
      break;
    }
    case 'set-font-size': {
      const val = Number(target.dataset.value);
      if (Number.isFinite(val)) {
        void persistUiSettings({ fontSize: val });
      }
      break;
    }
    case 'reset-usage': {
      void handleResetUsage();
      break;
    }
    case 'refresh-catalog': {
      void refreshCatalogLive(true);
      break;
    }
    case 'add-skill-dir': {
      void handleAddSkillDir();
      break;
    }
    case 'remove-skill-dir': {
      void handleRemoveSkillDir(target.dataset.path || '');
      break;
    }
    case 'create-principle': {
      void handleCreatePrinciple();
      break;
    }
    case 'delete-user-item': {
      void handleDeleteUserItem(target.dataset.kind, target.dataset.id);
      break;
    }
    case 'agent-create-playbook': {
      void dispatchAuthoringPromptToChat('playbook', false);
      break;
    }
    case 'copy-agent-create-playbook': {
      void dispatchAuthoringPromptToChat('playbook', true);
      break;
    }
    case 'agent-create-skill': {
      void dispatchAuthoringPromptToChat('skill', false);
      break;
    }
    case 'copy-agent-create-skill': {
      void dispatchAuthoringPromptToChat('skill', true);
      break;
    }
    case 'agent-create-principle': {
      void dispatchAuthoringPromptToChat('principle', false);
      break;
    }
    case 'copy-agent-create-principle': {
      void dispatchAuthoringPromptToChat('principle', true);
      break;
    }
    case 'copy-path': {
      void copyTextRaw(target.dataset.path || '', '已复制链接/路径');
      break;
    }
    case 'open-item-from-settings': {
      const kind = target.dataset.kind;
      const id = target.dataset.id;
      state.settingsOpen = false;
      syncSettingsVisibility();
      if (kind === 'playbook') {
        selectPlaybook(id);
      } else if (kind === 'skill') {
        selectSkill(id);
      }
      break;
    }
    case 'select-playbook': {
      const id = target.dataset.id;
      if (isQuickMode) {
        if (state.quickStage === 'detail' && state.quickActivePlaybookId === id) {
          collapseQuickDetail();
        } else {
          openQuickDetail(id);
        }
        break;
      }
      selectPlaybook(id);
      break;
    }
    case 'select-skill': {
      selectSkill(target.dataset.id);
      break;
    }
    case 'inspect-principle': {
      state.viewingPrincipleId = target.dataset.id;
      state.mobileDetailOpen = true;
      renderSidebarList();
      renderStageRegion();
      syncMobileClass();
      break;
    }
    case 'mobile-back': {
      state.mobileDetailOpen = false;
      syncMobileClass();
      break;
    }
    case 'follow-vs-hint': {
      const tType = target.dataset.targetType;
      const tId = target.dataset.targetId;
      if (tType === 'playbook') {
        selectPlaybook(tId);
      } else if (tType === 'skill') {
        selectSkill(tId);
      } else if (tType === 'native') {
        if (!state.nativeModifiers.includes(tId)) state.nativeModifiers.push(tId);
        renderStageRegion();
        showToast(`已附加 /${tId}`);
      }
      break;
    }
    case 'jump-ref': {
      const ref = target.dataset.ref || '';
      if (ref.startsWith('/')) {
        const id = ref.slice(1);
        if (findSkill(id)) {
          selectSkill(id);
        } else if (state.catalog.nativeModifiers.some((n) => n.id === id)) {
          toggleArrayItem(state.nativeModifiers, id);
          renderStageRegion();
          showToast(`已切换 ${ref}`);
        }
      } else if (findPlaybook(ref)) {
        selectPlaybook(ref);
      }
      break;
    }
    case 'toggle-addon-skill': {
      toggleArrayItem(state.addonSkills, target.dataset.id);
      syncMarkdownFromOptions();
      renderStageRegion();
      break;
    }
    case 'run-skill-solo': {
      e.stopPropagation();
      const skillId = target.dataset.id;
      if (state.primary.type === 'playbook') {
        state.lastPlaybookId = state.primary.id;
      }
      selectSkill(skillId);
      showToast(`已切换为单跑模式：/${skillId}`);
      break;
    }
    case 'copy-skill-slash': {
      e.stopPropagation();
      const skillId = target.dataset.id;
      const sk = findSkill(skillId);
      if (sk) {
        void copyTextRaw(sk.slash, `已复制技能命令 ${sk.slash}`);
        recordExplicitSkillUsage(skillId);
      }
      break;
    }
    case 'return-to-playbook': {
      selectPlaybook(state.lastPlaybookId || 'bug-fix');
      break;
    }
    case 'toggle-principle': {
      toggleArrayItem(state.principles, target.dataset.id);
      syncMarkdownFromOptions();
      renderSidebarList();
      renderStageRegion();
      break;
    }
    case 'toggle-constraint': {
      toggleArrayItem(state.constraints, target.dataset.id);
      syncMarkdownFromOptions();
      renderStageRegion();
      break;
    }
    case 'toggle-native': {
      toggleArrayItem(state.nativeModifiers, target.dataset.id);
      syncMarkdownFromOptions();
      renderStageRegion();
      break;
    }
    case 'toggle-customize': {
      state.customizeOpen = !state.customizeOpen;
      renderStageRegion();
      break;
    }
    case 'toggle-shelf-layer': {
      const layer = target.dataset.layer;
      if (layer && Object.prototype.hasOwnProperty.call(state.layerOpen, layer)) {
        state.layerOpen[layer] = !state.layerOpen[layer];
        renderStageRegion();
      }
      break;
    }
    case 'toggle-shelf-skills': {
      state.showAllShelfSkills = !state.showAllShelfSkills;
      renderStageRegion();
      break;
    }
    case 'toggle-shelf-principles': {
      state.showAllShelfPrinciples = !state.showAllShelfPrinciples;
      renderStageRegion();
      break;
    }
    case 'toggle-editor-view': {
      if (state.editorView === 'wysiwyg') {
        const ed = document.getElementById('wysiwyg-editor');
        if (ed) state.markdownDoc = serializeWysiwygElement(ed);
        state.editorView = 'source';
      } else {
        const src = document.getElementById('markdown-source-input');
        if (src) state.markdownDoc = src.value;
        state.editorView = 'wysiwyg';
      }
      renderStageRegion();
      break;
    }
    case 'reset-markdown': {
      state.activeNodeId = null;
      state.goal = '';
      resetMarkdownFromState();
      renderStageRegion();
      showToast('已重置为当前组合的默认 Markdown 指令');
      break;
    }
    case 'clear-graph-node': {
      state.activeNodeId = null;
      syncMarkdownFromOptions();
      renderStageRegion();
      if (state.modal?.kind === 'flowchart') renderModalRegion();
      showToast('已取消节点定位，恢复执行完整 Playbook');
      break;
    }
    case 'clear-quick-search': {
      state.quickFilter = '';
      state.quickFocusIndex = 0;
      const inp = document.getElementById('quick-search-input');
      const clr = document.getElementById('quick-search-clear');
      if (inp) {
        inp.value = '';
        inp.focus();
      }
      if (clr) clr.classList.add('hidden');
      renderSidebarList();
      break;
    }
    case 'toggle-quick-pin': {
      state.quickPinned = !state.quickPinned;
      syncQuickShellAttrs();
      void invokeTauri('ball_set_pinned', { pinned: state.quickPinned });
      showToast(state.quickPinned ? '已固定面板（复制后不自动收起）' : '已取消固定（复制后自动收起）', 1800);
      break;
    }
    case 'collapse-quick-detail': {
      collapseQuickDetail();
      break;
    }
    case 'close-quick-window': {
      void invokeTauri('ball_hide_quick');
      break;
    }
    case 'quick-copy-playbook': {
      const pb = findPlaybook(target.dataset.id || state.primary.id);
      const res = composeQuickPlaybookPrompt(pb, { lang: state.lang });
      if (!pb || !res) break;
      const preview = res.prompt.split('\n')[0].slice(0, 42);
      void copyTextRaw(res.prompt, `✓ 已复制「${pb.titleZh}」整条流程 · ${preview}`);
      state.copiedPlaybookFlash = true;
      clearTimeout(copiedPlaybookTimer);
      copiedPlaybookTimer = setTimeout(() => {
        state.copiedPlaybookFlash = false;
        renderStageRegion();
      }, 1400);
      renderStageRegion();
      recordQuickPlaybookUsage(pb.id);
      notifyBallCopied({ playbookId: pb.id, nodeId: null, text: res.prompt });
      break;
    }
    case 'select-graph-node': {
      const nodeId = target.dataset.nodeId || '';
      if (!nodeId || state.primary.type !== 'playbook') break;
      const pb = findPlaybook(state.primary.id);
      const node = findGraphNode(pb, nodeId);
      if (!node) break;

      if (isQuickMode) {
        const res = composeQuickNodePrompt(pb, nodeId, { lang: state.lang });
        if (!res) break;
        const preview = res.prompt.replace(/\s+/g, ' ').slice(0, 44);
        void copyTextRaw(res.prompt, `✓ 已复制「${res.label}」· ${preview}`);
        state.copiedNodeId = nodeId;
        clearTimeout(copiedFlashTimer);
        copiedFlashTimer = setTimeout(() => {
          state.copiedNodeId = null;
          renderStageRegion();
        }, 1500);
        renderStageRegion();
        recordQuickPlaybookUsage(pb.id);
        notifyBallCopied({ playbookId: pb.id, nodeId, text: res.prompt });
        break;
      }

      if (state.activeNodeId === nodeId) {
        state.activeNodeId = null;
        syncMarkdownFromOptions();
        renderStageRegion();
        if (state.modal?.kind === 'flowchart') renderModalRegion();
        showToast('已取消节点定位，恢复执行完整 Playbook');
        break;
      }

      state.activeNodeId = nodeId;
      // Auto-load any skills / native modifiers / principles mounted on this node
      const autoLoaded = [];
      for (const tok of node.mounts || []) {
        if (tok.startsWith('/')) {
          const slug = tok.slice(1);
          if (findSkill(slug) && !state.addonSkills.includes(slug)) {
            state.addonSkills.push(slug);
            autoLoaded.push(tok);
          } else if (
            state.catalog.nativeModifiers.some((n) => n.id === slug) &&
            !state.nativeModifiers.includes(slug)
          ) {
            state.nativeModifiers.push(slug);
            autoLoaded.push(tok);
          }
        } else {
          const prinId = `principle-${tok}`;
          if (findPrinciple(prinId) && !state.principles.includes(prinId)) {
            state.principles.push(prinId);
            autoLoaded.push(tok);
          }
        }
      }

      syncMarkdownFromOptions();
      renderStageRegion();
      if (state.modal?.kind === 'flowchart') renderModalRegion();
      const extraHint = autoLoaded.length > 0 ? `（已自动装载 ${autoLoaded.join('、')}）` : '';
      showToast(`已定位至「${node.label}」${extraHint}`);
      break;
    }
    case 'toggle-lang': {
      state.lang = state.lang === 'zh' ? 'en' : 'zh';
      syncMarkdownFromOptions();
      renderStageRegion();
      break;
    }
    case 'toggle-graph-mount': {
      e.stopPropagation();
      const tok = target.dataset.token || '';
      if (tok.startsWith('/')) {
        const slug = tok.slice(1);
        if (findSkill(slug)) {
          toggleArrayItem(state.addonSkills, slug);
          syncMarkdownFromOptions();
          renderStageRegion();
          if (state.modal?.kind === 'flowchart') renderModalRegion();
          showToast(state.addonSkills.includes(slug) ? `已强化技能 ${tok}` : `已取消强化 ${tok}`);
        } else if (state.catalog.nativeModifiers.some((n) => n.id === slug)) {
          toggleArrayItem(state.nativeModifiers, slug);
          syncMarkdownFromOptions();
          renderStageRegion();
          if (state.modal?.kind === 'flowchart') renderModalRegion();
          showToast(state.nativeModifiers.includes(slug) ? `已附加 ${tok}` : `已移除 ${tok}`);
        }
      } else {
        const prinId = `principle-${tok}`;
        if (findPrinciple(prinId)) {
          toggleArrayItem(state.principles, prinId);
          syncMarkdownFromOptions();
          renderStageRegion();
          if (state.modal?.kind === 'flowchart') renderModalRegion();
          showToast(state.principles.includes(prinId) ? `已附加原则 ${tok}` : `已移除原则 ${tok}`);
        } else {
          showToast(`${tok} 将由流程自动委派调度`);
        }
      }
      break;
    }
    case 'step-font-size': {
      const delta = parseInt(target.dataset.delta || '0', 10);
      if (!Number.isFinite(delta) || delta === 0) break;
      const nextSize = clampMoyuFontSize(state.fontSize + delta);
      if (nextSize === state.fontSize) break;
      void persistMoyuUiPreferences({ fontSize: nextSize });
      break;
    }
    case 'fc-zoom-step': {
      const factor = Number(target.dataset.factor);
      if (Number.isFinite(factor) && factor > 0) {
        zoomFlowchartAt(factor);
      }
      break;
    }
    case 'fc-view-readable': {
      fcView.userInteracted = false;
      applyFlowchartPlacement('readable');
      break;
    }
    case 'fc-view-fit': {
      fcView.userInteracted = false;
      applyFlowchartPlacement('fit');
      break;
    }
    case 'desktop-scale-step': {
      const delta = Number(target.dataset.delta);
      if (Number.isFinite(delta) && delta !== 0) {
        void adjustDesktopUiScale({ delta });
      }
      break;
    }
    case 'desktop-scale-reset': {
      void adjustDesktopUiScale({ uiScale: null });
      break;
    }
    case 'zoom-canvas': {
      if (target.dataset.reset) {
        fcView.userInteracted = false;
        applyFlowchartPlacement('readable');
      } else {
        const delta = parseInt(target.dataset.delta || '0', 10);
        zoomFlowchartAt(delta > 0 ? 1.15 : 0.87);
      }
      break;
    }
    case 'open-flowchart-modal': {
      const pb = findPlaybook(target.dataset.id);
      if (pb?.graph) {
        state.modal = {
          kind: 'flowchart',
          playbookId: pb.id,
          title: `${pb.titleZh} (${pb.titleEn}) · ${pb.graph.topologyLabel || '执行流程图'}`,
          graph: pb.graph,
        };
        renderModalRegion();
      }
      break;
    }
    case 'copy-mermaid': {
      const pb = findPlaybook(target.dataset.id);
      if (pb?.graph) {
        const code = toMermaidCode(pb.graph);
        void copyTextRaw(code, '已复制标准 Mermaid flowchart 代码');
      }
      break;
    }
    case 'open-source': {
      void openSourceModal(target.dataset.path);
      break;
    }
    case 'open-update-modal': {
      state.modal = { kind: 'update' };
      renderModalRegion();
      break;
    }
    case 'check-update-manual': {
      void checkPluginUpdate({ force: true, silent: false });
      break;
    }
    case 'apply-update': {
      void handleApplyPluginUpdate();
      break;
    }
    case 'dismiss-update': {
      void handleDismissPluginUpdate();
      break;
    }
    case 'close-modal': {
      state.modal = null;
      renderModalRegion();
      break;
    }
    case 'close-modal-backdrop': {
      if (e.target === target) {
        state.modal = null;
        renderModalRegion();
      }
      break;
    }
    case 'execute-launch': {
      state.launchMenuOpen = false;
      executeActiveLaunchMode();
      break;
    }
    case 'toggle-launch-menu': {
      state.launchMenuOpen = !state.launchMenuOpen;
      renderStageRegion();
      break;
    }
    case 'select-launch-mode': {
      const nextMode = target.dataset.mode;
      if (LAUNCH_MODES.some((m) => m.id === nextMode)) {
        state.launchMode = nextMode;
        state.launchMenuOpen = false;
        try {
          window.localStorage?.setItem('pstack_studio_launch_mode', nextMode);
        } catch {
          // Ignore restricted storage
        }
        renderStageRegion();
        if (nextMode === 'copy-to-chat') {
          void copyPrompt();
        } else {
          const modeObj = LAUNCH_MODES.find((m) => m.id === nextMode);
          showToast(`已切换主按钮为「${modeObj?.label || nextMode}」，点击主按钮即可执行`);
        }
      }
      break;
    }
    case 'copy-prompt': {
      void copyPrompt();
      break;
    }
    case 'send-current': {
      void sendToCurrentConversation();
      break;
    }
    case 'send-new-conv': {
      void sendToNewConversation();
      break;
    }
    default:
      break;
  }
}

function handleGlobalKeydown(e) {
  const activeEl = document.activeElement;
  const inEditable =
    activeEl &&
    (['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName) || activeEl.isContentEditable);

  if (!inEditable && isQuickMode && hasTauriBridge() && (e.metaKey || e.ctrlKey)) {
    if (e.key === '=' || e.key === '+') {
      e.preventDefault();
      void adjustDesktopUiScale({ delta: 0.1 });
      return;
    }
    if (e.key === '-') {
      e.preventDefault();
      void adjustDesktopUiScale({ delta: -0.1 });
      return;
    }
    if (e.key === '0') {
      e.preventDefault();
      void adjustDesktopUiScale({ uiScale: null });
      return;
    }
  }

  if (!inEditable && (e.metaKey || e.ctrlKey) && document.getElementById('flowchart-viewport')) {
    if (e.key === '=' || e.key === '+') {
      e.preventDefault();
      zoomFlowchartAt(1.18);
      return;
    }
    if (e.key === '-') {
      e.preventDefault();
      zoomFlowchartAt(0.85);
      return;
    }
    if (e.key === '0') {
      e.preventDefault();
      fcView.userInteracted = false;
      applyFlowchartPlacement('readable');
      return;
    }
  }

  if (isQuickMode) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const ids = state.quickVisiblePlaybookIds;
      if (ids.length > 0) {
        e.preventDefault();
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        state.quickFocusIndex = (state.quickFocusIndex + delta + ids.length) % ids.length;
        renderSidebarList();
        document.querySelector('#sidebar-list .quick-nav-item.focused')?.scrollIntoView({ block: 'nearest' });
      }
      return;
    }
    if (e.key === 'Enter') {
      const ids = state.quickVisiblePlaybookIds;
      const activeEl = document.activeElement;
      if (
        ids.length > 0 &&
        (!activeEl ||
          activeEl === document.body ||
          activeEl.id === 'quick-search-input' ||
          activeEl.classList.contains('quick-nav-item'))
      ) {
        e.preventDefault();
        const targetId = ids[state.quickFocusIndex] || ids[0];
        if (targetId) openQuickDetail(targetId);
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (state.quickStage === 'detail') {
        collapseQuickDetail();
        document.getElementById('quick-search-input')?.focus();
        return;
      }
      if (state.quickFilter.trim()) {
        state.quickFilter = '';
        state.quickFocusIndex = 0;
        const inp = document.getElementById('quick-search-input');
        const clr = document.getElementById('quick-search-clear');
        if (inp) inp.value = '';
        if (clr) clr.classList.add('hidden');
        renderSidebarList();
        return;
      }
      void invokeTauri('ball_hide_quick');
      return;
    }
  }
  if (isMoyuEmbed && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    window.parent?.postMessage({ type: 'moyu-open-search' }, '*');
    return;
  }
  if (e.key === 'Escape') {
    if (state.launchMenuOpen) {
      state.launchMenuOpen = false;
      renderStageRegion();
    } else if (state.modal) {
      state.modal = null;
      renderModalRegion();
    } else if (state.settingsOpen) {
      state.settingsOpen = false;
      syncSettingsVisibility();
      void refreshCatalogLive(false);
    }
  }
}

function applyExternalSelection(kind, id) {
  if (!state.catalog || !id) return;
  state.settingsOpen = false;
  syncSettingsVisibility();
  if (kind === 'playbook' && findPlaybook(id)) {
    selectPlaybook(id);
  } else if (kind === 'skill' && findSkill(id)) {
    selectSkill(id);
  } else if (kind === 'principle' && findPrinciple(id)) {
    state.viewingPrincipleId = id;
    state.mobileDetailOpen = true;
    renderSidebarList();
    renderStageRegion();
    syncMobileClass();
    document.getElementById('stage-scroll')?.scrollTo({ top: 0 });
  }
  requestAnimationFrame(() => {
    document.querySelector('#sidebar-list .nav-item.active')?.scrollIntoView({ block: 'nearest' });
  });
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

async function refreshHealth(workspaceUris) {
  try {
    const res = await apiFetch('/api/health', {
      method: 'POST',
      body: JSON.stringify({ workspaceUris }),
    });
    if (res.ok) {
      state.health = await res.json();
    }
  } catch {
    // Non-fatal
  }
}

async function resolveProjectId() {
  const convId = window.sidecar?.conversationId;
  if (!convId || !window.sidecar?.agent?.getConversationMetadata) return;
  try {
    const data = await window.sidecar.agent.getConversationMetadata(convId);
    const metaEvent = data?.response?.conversationMetadata || data?.response?.conversation_metadata;
    state.resolvedProjectId = metaEvent?.metadata?.projectId || metaEvent?.metadata?.project_id || '';
  } catch {
    // Non-fatal
  }
}

async function init() {
  window.addEventListener('message', (ev) => {
    if (ev.data?.type === 'theme-change') {
      requestAnimationFrame(applyThemeAttr);
    } else if (ev.data?.type === 'moyu-theme') {
      state.themeMode = ev.data.theme === 'dark' ? 'dark' : 'light';
      applyThemeAttr();
    } else if (ev.data?.type === 'moyu-navigate') {
      applyExternalSelection(ev.data.kind || 'playbook', ev.data.id || '');
    } else if (ev.data?.type === 'moyu-ui-prefs' && ev.data.preferences) {
      applyIncomingMoyuUiPrefs(ev.data.preferences);
    }
  });
  if (studioUiPrefsChannel) {
    studioUiPrefsChannel.onmessage = (ev) => {
      if (ev.data?.type === 'moyu-ui-prefs' && ev.data.preferences) {
        applyIncomingMoyuUiPrefs(ev.data.preferences);
      }
    };
  }
  window.addEventListener('storage', (ev) => {
    if (ev.key === MOYU_UI_PREFS_KEY && ev.newValue) {
      try {
        applyIncomingMoyuUiPrefs(JSON.parse(ev.newValue));
      } catch {
        // Ignore invalid JSON
      }
    }
  });
  applyUiPreferences();

  if (window.sidecar?.getWorkspaceUris) {
    try {
      state.workspaceUris = (await window.sidecar.getWorkspaceUris()) || [];
    } catch {
      state.workspaceUris = [];
    }
  }

  try {
    const res = await apiFetch('/api/catalog', {
      method: 'POST',
      body: JSON.stringify({ workspaceUris: state.workspaceUris }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.catalog = await res.json();
  } catch (err) {
    const root = document.getElementById('studio-root');
    if (root) {
      root.innerHTML = `<div class="empty-list">加载失败：${esc(err.message)}</div>`;
    }
    return;
  }

  // Hydrate persisted UI preferences & usage counters from user store, then overlay moyu Console prefs
  if (state.catalog?.settings?.ui) {
    if (!(isMoyuEmbed || isQuickMode) || !initialThemeParam) {
      state.themeMode = state.catalog.settings.ui.themeMode || state.themeMode;
    }
    state.fontFamily = state.catalog.settings.ui.fontFamily || state.fontFamily;
    state.fontSize = clampMoyuFontSize(state.catalog.settings.ui.fontSize ?? state.fontSize);
    state.flowchartView = normalizeFlowchartView(
      state.catalog.settings.ui.flowchartView ?? state.flowchartView
    );
  }
  try {
    const moyuPrefsRes = await fetch('/api/ui/preferences', { cache: 'no-store' });
    if (moyuPrefsRes.ok) {
      const moyuPrefs = await moyuPrefsRes.json();
      if (moyuPrefs && typeof moyuPrefs === 'object') {
        if (moyuPrefs.fontSize !== undefined) {
          state.fontSize = clampMoyuFontSize(moyuPrefs.fontSize);
        }
        if (moyuPrefs.flowchartView !== undefined) {
          state.flowchartView = normalizeFlowchartView(moyuPrefs.flowchartView);
        }
        if (moyuPrefs.quickStage2Size !== undefined) {
          state.quickStage2Size = moyuPrefs.quickStage2Size;
        }
      }
    }
  } catch {
    // Ignore when running standalone without Moyu Console backend
  }
  saveLocalUiPrefs({
    themeMode: state.themeMode,
    fontFamily: state.fontFamily,
    fontSize: state.fontSize,
    flowchartView: state.flowchartView,
    quickStage2Size: state.quickStage2Size,
  });
  fcView.mode = state.flowchartView;
  if (state.catalog?.usage) {
    state.usage = state.catalog.usage;
    saveLocalUsage(state.usage);
  }

  mountShell();
  renderAll();

  if (isQuickMode) {
    if (initialPlaybookParam && findPlaybook(initialPlaybookParam)) {
      openQuickDetail(initialPlaybookParam);
    }

    const mediaQuery = window.matchMedia?.('(prefers-color-scheme: dark)');
    mediaQuery?.addEventListener?.('change', () => {
      if (state.themeMode === 'auto') applyThemeAttr();
    });

    let lastQuickResetAt = 0;
    const handleQuickReset = () => {
      const now = Date.now();
      if (now - lastQuickResetAt < 80) return;
      lastQuickResetAt = now;
      resetQuickToList();
    };

    const tauriListen = window.__TAURI__?.event?.listen;
    if (typeof tauriListen === 'function') {
      void tauriListen('ball:quick-layout', (ev) => {
        applyQuickLayoutPayload(ev?.payload);
      }).catch(() => {});
      void tauriListen('ball:quick-reset', handleQuickReset).catch(() => {});
      void tauriListen('ball:display-changed', (ev) => {
        applyDesktopDisplayPayload(ev?.payload);
      }).catch(() => {});
    }

    window.addEventListener('moyu:quick-layout', (ev) => {
      applyQuickLayoutPayload(ev?.detail);
    });
    window.addEventListener('moyu:quick-reset', handleQuickReset);
    window.addEventListener('moyu:display-changed', (ev) => {
      applyDesktopDisplayPayload(ev?.detail);
    });

    if (isTauriShell || hasTauriBridge()) {
      void invokeTauri('ball_get_quick_layout').then((layout) => {
        if (layout) applyQuickLayoutPayload(layout);
      });
      void invokeTauri('get_desktop_display').then((disp) => {
        if (disp) applyDesktopDisplayPayload(disp);
      });
    }

    requestAnimationFrame(() => {
      document.getElementById('quick-search-input')?.focus();
    });
    return;
  }

  if (initialPlaybookParam && findPlaybook(initialPlaybookParam)) {
    applyExternalSelection('playbook', initialPlaybookParam);
  } else if (initialSkillParam && findSkill(initialSkillParam)) {
    applyExternalSelection('skill', initialSkillParam);
  } else if (initialPrincipleParam && findPrinciple(initialPrincipleParam)) {
    applyExternalSelection('principle', initialPrincipleParam);
  }

  void resolveProjectId();
  void checkPluginUpdate({ force: false, silent: true });
  window.setInterval(() => {
    void checkPluginUpdate({ force: false, silent: true });
  }, UPDATE_CHECK_INTERVAL_MS);

  if (window.sidecar?.getWorkspaceUris) {
    await refreshHealth(state.workspaceUris);
    window.sidecar.onWorkspaceChange?.((nextUris) => {
      state.workspaceUris = Array.isArray(nextUris) ? nextUris : [];
      void refreshHealth(state.workspaceUris);
      void refreshCatalogLive(false);
    });
  } else {
    await refreshHealth([]);
  }
}

void init();
