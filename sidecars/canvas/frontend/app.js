import {
  deriveHasRedDot,
  deriveSessionVisualState,
  summarizeTreeCounts,
} from '/shared/domain.mjs';
import {
  buildCreationPrompt,
  CREATE_ACTION_SPECS,
  deriveAutoName,
} from '/shared/prompt-builder.mjs';

const THEME_STORAGE_KEY = 'focus_canvas_theme';
const REFRESH_INTERVAL_MS = 3000;
const PATH_LIKE_INPUT_RE = /^(\/|~\/|\.\.?\/)/;
const PROJECT_NEW_PLACEHOLDER =
  '描述你想新建的项目与任务意图（自动建 main worktree 与默认会话），或直接输入已有 Git 目录路径…';
const PROJECT_EXISTING_PLACEHOLDER =
  '输入你想在这个项目里做什么或改什么（留空直接回车仅添加到画布）…';
const DEFAULT_COMPOSER_PLACEHOLDER =
  '输入你想做什么、要改什么，或直接管理 project / worktree / session…';

const state = {
  tree: null,
  loadError: null,
  focusedSessionId: window.sidecar?.conversationId || null,
  expandedGroupKey: null,
  composerTarget: null,
  skillMode: 'project-manager',
  promptPreviewOpen: false,
  isSyncing: false,
  isPickingDirectory: false,
  isSubmitting: false,
  hasInitializedFocus: false,
  inFlightTree: false,
};

const dom = {
  liveSummary: document.getElementById('live-summary'),
  syncBtn: document.getElementById('sync-btn'),
  themeToggle: document.getElementById('theme-toggle'),
  canvasStage: document.getElementById('canvas-stage'),
  contextBar: document.getElementById('composer-context-bar'),
  contextKind: document.getElementById('context-kind'),
  contextParent: document.getElementById('context-parent'),
  contextGenerated: document.getElementById('context-generated'),
  pickDirBtn: document.getElementById('pick-dir-btn'),
  promptPreviewBtn: document.getElementById('prompt-preview-btn'),
  clearTargetBtn: document.getElementById('clear-target-btn'),
  promptPreviewPanel: document.getElementById('prompt-preview-panel'),
  promptPreviewCode: document.getElementById('prompt-preview-code'),
  intentInput: document.getElementById('intent-input'),
  projectManagerToggle: document.getElementById('project-manager-toggle'),
  submitBtn: document.getElementById('submit-btn'),
  toast: document.getElementById('toast'),
};

function apiFetch(url, options = {}) {
  if (window.sidecar?.fetch) {
    return window.sidecar.fetch(url, options);
  }
  const headers = new Headers(options.headers || {});
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return fetch(url, { ...options, headers });
}

async function apiJson(url, payload) {
  const res = await apiFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Request failed (${res.status})`);
  }
  return data;
}

let toastTimer = null;
function showToast(message, { error = false, durationMs = 2600 } = {}) {
  if (!dom.toast) {
    return;
  }
  dom.toast.textContent = message;
  dom.toast.classList.toggle('is-error', Boolean(error));
  dom.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    dom.toast.classList.add('hidden');
  }, durationMs);
}

function loadTheme() {
  try {
    const saved = window.localStorage?.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') {
      return saved;
    }
  } catch {
    // Restricted storage environment.
  }
  return 'dark';
}

function applyTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  try {
    window.localStorage?.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // Ignore storage failures.
  }
}

function formatRelativeTime(isoString) {
  const ms = Date.parse(isoString || '');
  if (!Number.isFinite(ms)) {
    return '';
  }
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) {
    return '刚刚';
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin}m`;
  }
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) {
    return `${diffHr}h`;
  }
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d`;
}

function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isPathLikeProjectInput(rawIntent) {
  return PATH_LIKE_INPUT_RE.test(String(rawIntent || '').trim());
}

function projectSortPriority(project) {
  let hasUnread = false;
  let hasRunning = false;
  let hasSession = false;
  for (const wt of project.worktrees || []) {
    for (const s of wt.sessions || []) {
      hasSession = true;
      if (s.hasRedDot) {
        hasUnread = true;
      }
      if (s.visualState === 'running' || s.visualState === 'active') {
        hasRunning = true;
      }
    }
  }
  if (hasUnread) return 0;
  if (hasRunning) return 1;
  if (hasSession) return 2;
  if ((project.worktrees || []).length > 1) return 3;
  return 4;
}

function orderProjects(projects) {
  if (!Array.isArray(projects) || projects.length === 0) {
    return [];
  }
  return [...projects].sort((a, b) => {
    const diff = projectSortPriority(a) - projectSortPriority(b);
    if (diff !== 0) {
      return diff;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
}

function findSessionById(tree, sessionId) {
  if (!tree || !sessionId) {
    return null;
  }
  for (const project of tree.projects || []) {
    for (const wt of project.worktrees || []) {
      for (const s of wt.sessions || []) {
        if (s.id === sessionId) {
          return { session: s, project, worktree: wt };
        }
      }
    }
  }
  for (const s of tree.ungroupedSessions || []) {
    if (s.id === sessionId) {
      return { session: s, project: null, worktree: null };
    }
  }
  return null;
}

function makeProjectTarget(overrides = {}) {
  const rootDir = overrides.rootDir ?? state.tree?.defaultProjectRoot ?? '';
  return {
    kind: 'project',
    rootDir,
    selectedPath: overrides.selectedPath || null,
    projectName: overrides.projectName || '',
    isGitRepo: Boolean(overrides.isGitRepo),
  };
}

function makeWorktreeTarget(project) {
  return {
    kind: 'worktree',
    projectId: project.id,
    projectName: project.name,
    projectPath: project.path,
    baseBranch: project.defaultBranch || 'main',
    worktreesDir: project.worktreesDir,
  };
}

function makeSessionTarget(project, worktree) {
  return {
    kind: 'session',
    projectId: project.id,
    projectName: project.name,
    worktreeId: worktree.id,
    worktreeName: worktree.name,
    worktreePath: worktree.path,
    branch: worktree.branch || 'HEAD',
  };
}

function pickDefaultSessionTarget() {
  const tree = state.tree;
  if (!tree) {
    return null;
  }
  if (state.focusedSessionId) {
    const focused = findSessionById(tree, state.focusedSessionId);
    if (focused?.project && focused?.worktree) {
      return makeSessionTarget(focused.project, focused.worktree);
    }
  }
  const ordered = orderProjects(tree.projects || []);
  const firstProject = ordered[0];
  const firstWt = firstProject?.worktrees?.[0];
  if (firstProject && firstWt) {
    return makeSessionTarget(firstProject, firstWt);
  }
  return makeProjectTarget();
}

function formatTargetParentLabel(target) {
  if (!target) {
    return '';
  }
  if (target.kind === 'project') {
    return target.rootDir ? `新建 · ${target.rootDir}` : '新建';
  }
  if (target.kind === 'worktree') {
    return `${target.projectName} · ${target.baseBranch || 'main'}`;
  }
  return `${target.projectName} / ${target.branch || target.worktreeName || ''}`;
}

function renderLiveSummary() {
  if (!dom.liveSummary || !state.tree) {
    return;
  }
  const counts = state.tree.counts || { unread: 0, running: 0 };
  const parts = [];
  if (counts.unread > 0) {
    parts.push(
      `<span class="summary-metric" title="未读通知"><span class="summary-dot summary-dot-red"></span>${counts.unread}</span>`
    );
  }
  if (counts.running > 0) {
    parts.push(
      `<span class="summary-metric" title="运行中"><span class="summary-dot summary-dot-running"></span>${counts.running}</span>`
    );
  }
  dom.liveSummary.innerHTML = parts.join('');
}

function renderSessionRow(session) {
  const visualState = session.visualState || deriveSessionVisualState(session, state.focusedSessionId);
  const hasRedDot = Boolean(session.hasRedDot);
  const relTime = formatRelativeTime(session.updatedAt);

  return `
    <button
      type="button"
      class="session-row state-${escapeHtml(visualState)}"
      data-session-id="${escapeHtml(session.id)}"
    >
      <span class="session-row-left">
        <span class="status-dot state-${escapeHtml(visualState)}" aria-hidden="true"></span>
        <span class="session-title">${escapeHtml(session.title)}</span>
      </span>
      <span class="session-row-right">
        ${relTime ? `<span class="session-time">${escapeHtml(relTime)}</span>` : ''}
        ${hasRedDot ? '<span class="red-dot" aria-label="Unread notification"></span>' : ''}
      </span>
    </button>
  `;
}

function worktreeGroupKey(projectId, worktreeId) {
  return `wt:${projectId}::${worktreeId}`;
}

function renderChevronIcon() {
  return `
    <svg class="collapse-chevron" viewBox="0 0 16 16" width="11" height="11" fill="none" aria-hidden="true">
      <path d="M6 3.75 10.25 8 6 12.25" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  `;
}

function renderWorktreeGroup(project, wt) {
  const sessions = wt.sessions || [];
  const groupKey = worktreeGroupKey(project.id, wt.id);
  const isExpanded = state.expandedGroupKey === groupKey;
  const hasUnread = sessions.some((s) => Boolean(s.hasRedDot));
  const hasRunning = sessions.some(
    (s) => (s.visualState || deriveSessionVisualState(s, state.focusedSessionId)) === 'running'
  );
  const sessionsHtml = sessions.map(renderSessionRow).join('');

  return `
    <div class="worktree-group ${isExpanded ? 'is-expanded' : ''}" data-worktree-id="${escapeHtml(wt.id)}">
      <div class="worktree-header-wrap">
        <button
          type="button"
          class="worktree-header ${isExpanded ? 'is-expanded' : ''}"
          data-toggle-group="${escapeHtml(groupKey)}"
          aria-expanded="${isExpanded ? 'true' : 'false'}"
        >
          <span class="worktree-header-left">
            ${renderChevronIcon()}
            <svg class="branch-icon" viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
              <circle cx="4.5" cy="3.5" r="1.6" stroke="currentColor" stroke-width="1.3" />
              <circle cx="4.5" cy="12.5" r="1.6" stroke="currentColor" stroke-width="1.3" />
              <circle cx="11.5" cy="6" r="1.6" stroke="currentColor" stroke-width="1.3" />
              <path d="M4.5 5.1v5.8M4.5 9.2c0-1.6 1.5-2.6 5.4-3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
            </svg>
            <span class="worktree-branch">${escapeHtml(wt.branch || wt.name)}</span>
            ${wt.dirty ? '<span class="worktree-dirty-dot" title="Uncommitted changes"></span>' : ''}
          </span>
          <span class="worktree-header-right">
            ${!isExpanded && hasRunning ? '<span class="status-dot state-running" aria-label="Running session"></span>' : ''}
            ${!isExpanded && hasUnread ? '<span class="red-dot" aria-label="Unread notification"></span>' : ''}
            ${sessions.length > 0 ? `<span class="worktree-session-count">${sessions.length}</span>` : ''}
          </span>
        </button>
        <button
          type="button"
          class="ghost-pill ghost-pill-xs worktree-add-btn"
          data-add-kind="session"
          data-project-id="${escapeHtml(project.id)}"
          data-worktree-id="${escapeHtml(wt.id)}"
        >+ session</button>
      </div>
      ${
        isExpanded
          ? `
        <div class="session-list ${sessions.length === 0 ? 'is-empty' : ''}">
          ${sessions.length > 0 ? sessionsHtml : '<div class="session-empty-hint">暂无会话</div>'}
        </div>
        <div class="session-add-slot">
          <span class="session-add-line" aria-hidden="true"></span>
          <button
            type="button"
            class="ghost-pill ghost-pill-xs"
            data-add-kind="session"
            data-project-id="${escapeHtml(project.id)}"
            data-worktree-id="${escapeHtml(wt.id)}"
          >+ session</button>
        </div>
      `
          : ''
      }
    </div>
  `;
}

function renderProjectCard(project) {
  const worktrees = project.worktrees || [];
  const wtCountText = worktrees.length > 1 ? `${worktrees.length}` : '';
  return `
    <article class="project-card" data-project-id="${escapeHtml(project.id)}">
      <div class="project-header">
        <div class="project-identity">
          <svg class="project-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
            <path d="M2 4.3A1.3 1.3 0 0 1 3.3 3h2.8l1.3 1.4h5.3A1.3 1.3 0 0 1 14 5.7v6A1.3 1.3 0 0 1 12.7 13H3.3A1.3 1.3 0 0 1 2 11.7V4.3Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
          </svg>
          <span class="project-name">${escapeHtml(project.name)}</span>
          ${wtCountText ? `<span class="project-meta">${escapeHtml(wtCountText)}</span>` : ''}
        </div>
        <div class="project-add-zone">
          <button
            type="button"
            class="ghost-pill"
            data-add-kind="worktree"
            data-project-id="${escapeHtml(project.id)}"
          >+ worktree</button>
          <button
            type="button"
            class="ghost-pill ghost-pill-remove"
            data-remove-project-id="${escapeHtml(project.id)}"
            title="从 Canvas 移出（不删除本地文件）"
            aria-label="从 Canvas 移出 ${escapeHtml(project.name)}"
          >×</button>
        </div>
      </div>
      <div class="worktree-list">
        ${worktrees.map((wt) => renderWorktreeGroup(project, wt)).join('')}
      </div>
    </article>
  `;
}

function renderUngroupedCard(ungroupedSessions) {
  if (!Array.isArray(ungroupedSessions) || ungroupedSessions.length === 0) {
    return '';
  }
  const isExpanded = state.expandedGroupKey === 'ungrouped';
  const hasUnread = ungroupedSessions.some((s) => Boolean(s.hasRedDot));
  const hasRunning = ungroupedSessions.some(
    (s) => (s.visualState || deriveSessionVisualState(s, state.focusedSessionId)) === 'running'
  );
  return `
    <article class="project-card is-ungrouped ${isExpanded ? 'is-expanded' : ''}">
      <button
        type="button"
        class="ungrouped-header ${isExpanded ? 'is-expanded' : ''}"
        data-toggle-group="ungrouped"
        aria-expanded="${isExpanded ? 'true' : 'false'}"
      >
        <span class="project-identity">
          ${renderChevronIcon()}
          <span class="project-name">其他会话</span>
          <span class="project-meta">${ungroupedSessions.length}</span>
        </span>
        <span class="worktree-header-right">
          ${!isExpanded && hasRunning ? '<span class="status-dot state-running" aria-label="Running session"></span>' : ''}
          ${!isExpanded && hasUnread ? '<span class="red-dot" aria-label="Unread notification"></span>' : ''}
        </span>
      </button>
      ${
        isExpanded
          ? `
        <div class="worktree-list">
          <div class="session-list">
            ${ungroupedSessions.map(renderSessionRow).join('')}
          </div>
        </div>
      `
          : ''
      }
    </article>
  `;
}

function renderStage() {
  if (!dom.canvasStage) {
    return;
  }
  if (!state.tree) {
    if (state.loadError) {
      dom.canvasStage.innerHTML = `
        <div class="empty-state-card">
          <div class="empty-state-title">工作区加载失败</div>
          <div class="empty-state-desc">${escapeHtml(state.loadError)}</div>
          <button type="button" class="empty-add-btn" data-retry-load="true">重试加载</button>
        </div>
      `;
      return;
    }
    dom.canvasStage.innerHTML = '<div class="empty-state">正在加载工作区…</div>';
    return;
  }

  const projects = orderProjects(state.tree.projects || []);
  const parts = [];

  if (projects.length === 0) {
    parts.push(`
      <div class="empty-state-card">
        <div class="empty-state-title">还没有添加项目</div>
        <div class="empty-state-desc">点击下方按钮通过系统文件夹选择已有仓库，或直接输入想法新建项目</div>
        <button type="button" class="empty-add-btn" data-add-kind="project">+ 添加 Project</button>
      </div>
    `);
  } else {
    for (const project of projects) {
      parts.push(renderProjectCard(project));
    }
  }

  const ungroupedHtml = renderUngroupedCard(state.tree.ungroupedSessions);
  if (ungroupedHtml) {
    parts.push(ungroupedHtml);
  }

  if (projects.length > 0) {
    parts.push(`
      <div class="project-add-slot">
        <button type="button" class="ghost-pill" data-add-kind="project">+ project</button>
      </div>
    `);
  }

  dom.canvasStage.innerHTML = parts.join('');
  renderLiveSummary();
}

function autoResizeTextarea() {
  const el = dom.intentInput;
  if (!el) {
    return;
  }
  el.style.height = 'auto';
  el.style.height = `${Math.min(120, Math.max(26, el.scrollHeight))}px`;
}

function renderComposer() {
  const intent = dom.intentInput?.value || '';
  const trimmedIntent = intent.trim();
  const target = state.composerTarget;
  const hasSelectedExistingProject =
    target?.kind === 'project' && Boolean(target.selectedPath);
  const isTypingExistingPath =
    target?.kind === 'project' && !hasSelectedExistingProject && isPathLikeProjectInput(intent);
  const isRegisterOnly =
    isTypingExistingPath || (hasSelectedExistingProject && trimmedIntent.length === 0);

  if (target) {
    const spec = CREATE_ACTION_SPECS[target.kind];
    dom.contextBar.classList.remove('hidden');
    dom.contextKind.textContent = target.kind.toUpperCase();
    dom.pickDirBtn?.classList.toggle('hidden', target.kind !== 'project');

    if (target.kind === 'project') {
      if (dom.pickDirBtn) {
        dom.pickDirBtn.textContent = state.isPickingDirectory
          ? '选择中…'
          : hasSelectedExistingProject
            ? '重选目录'
            : '选目录';
        dom.pickDirBtn.disabled = state.isPickingDirectory;
      }

      if (hasSelectedExistingProject) {
        dom.intentInput.placeholder = PROJECT_EXISTING_PLACEHOLDER;
        dom.contextParent.textContent = '已有仓库';
        dom.contextGenerated.textContent = target.selectedPath;
      } else if (isTypingExistingPath) {
        dom.intentInput.placeholder = PROJECT_NEW_PLACEHOLDER;
        dom.contextParent.textContent = '登记已有目录';
        dom.contextGenerated.textContent = trimmedIntent;
      } else {
        dom.intentInput.placeholder = PROJECT_NEW_PLACEHOLDER;
        dom.contextParent.textContent = target.rootDir ? `新建于 ${target.rootDir}` : '新建项目';
        dom.contextGenerated.textContent = `${deriveAutoName('project', intent)} · main`;
      }
    } else {
      dom.contextParent.textContent = formatTargetParentLabel(target);
      dom.contextGenerated.textContent = deriveAutoName(target.kind, intent);
      dom.intentInput.placeholder = spec?.placeholder || '输入任务意图…';
    }

    dom.promptPreviewBtn.classList.toggle('hidden', isRegisterOnly);

    if (state.promptPreviewOpen && !isRegisterOnly) {
      const built = buildCreationPrompt({
        target,
        intent,
        skillMode: state.skillMode,
      });
      dom.promptPreviewCode.textContent = built.finalPrompt;
      dom.promptPreviewPanel.classList.remove('hidden');
      dom.promptPreviewBtn.classList.add('is-active');
      dom.promptPreviewBtn.setAttribute('aria-expanded', 'true');
    } else {
      dom.promptPreviewPanel.classList.add('hidden');
      dom.promptPreviewBtn.classList.remove('is-active');
      dom.promptPreviewBtn.setAttribute('aria-expanded', 'false');
    }
  } else {
    dom.contextBar.classList.add('hidden');
    dom.pickDirBtn?.classList.add('hidden');
    dom.promptPreviewPanel.classList.add('hidden');
    dom.promptPreviewBtn.classList.remove('hidden', 'is-active');
    dom.promptPreviewBtn.setAttribute('aria-expanded', 'false');
    dom.intentInput.placeholder = DEFAULT_COMPOSER_PLACEHOLDER;
  }

  const isPmOn = state.skillMode === 'project-manager';
  dom.projectManagerToggle?.classList.toggle('hidden', isRegisterOnly);
  dom.projectManagerToggle?.classList.toggle('is-on', isPmOn);
  dom.projectManagerToggle?.setAttribute('aria-pressed', String(isPmOn));

  const canSubmit =
    !state.isSubmitting &&
    !state.isPickingDirectory &&
    (trimmedIntent.length > 0 || hasSelectedExistingProject);
  dom.submitBtn.disabled = !canSubmit;

  if (state.isSubmitting) {
    dom.submitBtn.textContent = isRegisterOnly ? '添加中…' : '启动中…';
  } else if (hasSelectedExistingProject) {
    dom.submitBtn.textContent = trimmedIntent.length > 0 ? '添加并启动' : '仅添加';
  } else if (isTypingExistingPath) {
    dom.submitBtn.textContent = '添加';
  } else if (target?.kind === 'project') {
    dom.submitBtn.textContent = '新建并启动';
  } else {
    dom.submitBtn.textContent = '启动';
  }
}

function bindComposerTarget(target) {
  state.composerTarget = target;
  renderComposer();
  dom.intentInput?.focus();
}

function clearComposerTarget() {
  state.composerTarget = null;
  state.promptPreviewOpen = false;
  renderComposer();
}

function recomputeLocalTreeStates() {
  if (!state.tree) {
    return;
  }
  const focused = state.focusedSessionId;
  const updateSession = (s) => {
    s.hasRedDot = deriveHasRedDot(s, focused);
    s.visualState = deriveSessionVisualState(s, focused);
  };
  for (const project of state.tree.projects || []) {
    for (const wt of project.worktrees || []) {
      for (const s of wt.sessions || []) {
        updateSession(s);
      }
    }
  }
  for (const s of state.tree.ungroupedSessions || []) {
    updateSession(s);
  }
  state.tree.focusedSessionId = focused;
  state.tree.counts = summarizeTreeCounts(
    state.tree.projects,
    focused,
    state.tree.ungroupedSessions
  );
}

function maybeInitializeDefaultFocus(tree) {
  if (state.hasInitializedFocus || state.focusedSessionId) {
    state.hasInitializedFocus = true;
    return;
  }
  state.hasInitializedFocus = true;
  for (const project of tree.projects || []) {
    for (const wt of project.worktrees || []) {
      for (const s of wt.sessions || []) {
        if (!s.hasRedDot && s.visualState === 'idle') {
          state.focusedSessionId = s.id;
          return;
        }
      }
    }
  }
}

async function fetchTree({
  endpoint = '/api/tree',
  showSpinner = false,
  showSyncToast = false,
} = {}) {
  if (state.inFlightTree) {
    return;
  }
  state.inFlightTree = true;
  if (showSpinner) {
    state.isSyncing = true;
    dom.syncBtn?.classList.add('is-syncing');
  }
  try {
    const nextTree = await apiJson(endpoint, {
      focusedSessionId: state.focusedSessionId,
    });
    state.loadError = null;
    state.tree = nextTree;
    maybeInitializeDefaultFocus(nextTree);
    recomputeLocalTreeStates();
    renderStage();
    renderComposer();
    if (showSyncToast) {
      const count = nextTree?.projects?.length ?? 0;
      const ms = Number.isFinite(nextTree?.scanDurationMs) ? nextTree.scanDurationMs : 0;
      showToast(`已同步 ${count} 个项目 · ${ms}ms`);
    }
  } catch (err) {
    const message = err?.message || '加载失败';
    if (!state.tree) {
      state.loadError = message;
      renderStage();
    }
    if (showSpinner || !state.tree) {
      showToast(message, { error: true });
    }
  } finally {
    state.inFlightTree = false;
    if (showSpinner) {
      state.isSyncing = false;
      dom.syncBtn?.classList.remove('is-syncing');
    }
  }
}

async function handleRemoveProject(projectId) {
  const project = (state.tree?.projects || []).find((p) => p.id === projectId);
  if (!project) {
    return;
  }
  try {
    const res = await apiJson('/api/projects/remove', {
      projectPath: project.path,
      focusedSessionId: state.focusedSessionId,
    });
    if (res?.tree) {
      state.tree = res.tree;
      if (state.composerTarget?.projectId === project.id) {
        state.composerTarget = null;
        state.promptPreviewOpen = false;
      }
      if (state.expandedGroupKey?.startsWith(`wt:${project.id}::`)) {
        state.expandedGroupKey = null;
      }
      recomputeLocalTreeStates();
      renderStage();
      renderComposer();
    } else {
      await fetchTree({ endpoint: '/api/tree' });
    }
    showToast(`已移出 ${project.name}（本地文件未删除）`);
  } catch (err) {
    showToast(err.message || '移出项目失败', { error: true });
  }
}

async function handleSessionClick(sessionId) {
  const found = findSessionById(state.tree, sessionId);
  if (!found) {
    return;
  }
  const nowIso = new Date().toISOString();
  found.session.lastReadAt = nowIso;
  state.focusedSessionId = sessionId;
  recomputeLocalTreeStates();
  renderStage();

  try {
    await apiJson('/api/sessions/read', {
      conversationId: sessionId,
      readAt: nowIso,
    });
  } catch (err) {
    showToast(err.message || '标记已读失败', { error: true });
  }

  try {
    window.sidecar?.ui?.toggleConversation?.(sessionId);
  } catch {
    // Ignore outside Antigravity Sidecar host.
  }
}

async function handlePickProjectDirectory() {
  if (state.isPickingDirectory) {
    return;
  }
  state.isPickingDirectory = true;
  if (!state.composerTarget || state.composerTarget.kind !== 'project') {
    state.composerTarget = makeProjectTarget();
  }
  renderComposer();
  try {
    const initialDir =
      state.composerTarget?.selectedPath ||
      state.composerTarget?.rootDir ||
      state.tree?.defaultProjectRoot ||
      '';
    const picked = await apiJson('/api/pick-directory', {
      initialDir,
      title: '选择项目文件夹（已有 Git 仓库，或用于新建项目的父目录）',
    });
    if (!picked?.cancelled && picked?.path) {
      if (picked.isGitRepo) {
        bindComposerTarget(
          makeProjectTarget({
            selectedPath: picked.path,
            projectName: picked.name || '',
            isGitRepo: true,
          })
        );
        showToast(`已选中 ${picked.name || picked.path}，输入任务意图即可启动`);
      } else {
        bindComposerTarget(
          makeProjectTarget({
            rootDir: picked.path,
            selectedPath: null,
            isGitRepo: false,
          })
        );
        showToast(`非 Git 仓库，将作为新建项目的存放目录：${picked.path}`);
      }
      return;
    }
    bindComposerTarget(state.composerTarget || makeProjectTarget());
  } catch (err) {
    showToast(err?.message || '无法打开系统文件夹选择器，请手动输入路径', { error: true });
    bindComposerTarget(state.composerTarget || makeProjectTarget());
  } finally {
    state.isPickingDirectory = false;
    renderComposer();
  }
}

function handleAddTriggerClick(btn) {
  const kind = btn.dataset.addKind;
  if (kind === 'project') {
    handlePickProjectDirectory();
    return;
  }

  const projectId = btn.dataset.projectId;
  const project = (state.tree?.projects || []).find((p) => p.id === projectId);
  if (!project) {
    return;
  }

  if (kind === 'worktree') {
    bindComposerTarget(makeWorktreeTarget(project));
    return;
  }

  if (kind === 'session') {
    const worktreeId = btn.dataset.worktreeId;
    const wt = (project.worktrees || []).find((w) => w.id === worktreeId);
    if (wt) {
      bindComposerTarget(makeSessionTarget(project, wt));
    }
  }
}

async function handleSubmit() {
  if (state.isSubmitting || state.isPickingDirectory) {
    return;
  }
  const intent = (dom.intentInput?.value || '').trim();
  const target = state.composerTarget || pickDefaultSessionTarget();
  const allowEmptyIntent = target?.kind === 'project' && Boolean(target.selectedPath);
  if (!intent && !allowEmptyIntent) {
    return;
  }
  if (!target) {
    showToast('请先选择一个目标位置', { error: true });
    return;
  }

  state.isSubmitting = true;
  renderComposer();

  try {
    const res = await apiJson('/api/actions', {
      kind: target.kind,
      target,
      intent,
      skillMode: state.skillMode,
    });
    const nextConversationId = res?.launch?.conversationId || res?.conversationId || null;

    dom.intentInput.value = '';
    autoResizeTextarea();
    state.composerTarget = null;
    state.promptPreviewOpen = false;
    if (nextConversationId) {
      state.focusedSessionId = nextConversationId;
    }

    if (target.kind === 'session' && target.projectId && target.worktreeId) {
      state.expandedGroupKey = worktreeGroupKey(target.projectId, target.worktreeId);
    }

    await fetchTree({ endpoint: '/api/tree' });

    if (state.tree) {
      const expandWorktreePath =
        res?.worktreePath ||
        res?.created?.path ||
        (res?.kind === 'project' && nextConversationId ? res?.projectPath : null);
      if (expandWorktreePath) {
        for (const proj of state.tree.projects || []) {
          const matchedWt = (proj.worktrees || []).find((w) => w.path === expandWorktreePath);
          if (matchedWt) {
            state.expandedGroupKey = worktreeGroupKey(proj.id, matchedWt.id);
            renderStage();
            break;
          }
        }
      }
    }

    if (nextConversationId) {
      try {
        window.sidecar?.ui?.toggleConversation?.(nextConversationId);
      } catch {
        // Ignore outside Antigravity host.
      }
    }

    if (res?.mode === 'registered') {
      showToast(`已添加项目 ${res?.generatedName || ''}`.trim());
    } else if (res?.mode === 'registered-and-launched') {
      showToast(`已添加 ${res?.generatedName || ''} 并启动会话`.trim());
    } else if (res?.mode === 'created') {
      showToast(`已新建项目 ${res?.generatedName || ''}（main worktree）`.trim());
    } else {
      showToast(`已启动 ${res?.generatedName || target.kind}`);
    }
  } catch (err) {
    showToast(err.message || '操作失败', { error: true });
  } finally {
    state.isSubmitting = false;
    renderComposer();
  }
}

function isUserTypingInComposer() {
  return (
    document.activeElement === dom.intentInput &&
    (dom.intentInput?.value?.trim().length || 0) > 0
  );
}

function wireEvents() {
  dom.canvasStage.addEventListener('click', (event) => {
    const targetEl = event.target instanceof Element ? event.target : null;
    if (!targetEl) {
      return;
    }

    const retryBtn = targetEl.closest('[data-retry-load]');
    if (retryBtn) {
      event.stopPropagation();
      state.loadError = null;
      renderStage();
      fetchTree({ endpoint: '/api/tree', showSpinner: true });
      return;
    }

    const removeBtn = targetEl.closest('[data-remove-project-id]');
    if (removeBtn) {
      event.stopPropagation();
      handleRemoveProject(removeBtn.dataset.removeProjectId);
      return;
    }

    const addBtn = targetEl.closest('[data-add-kind]');
    if (addBtn) {
      event.stopPropagation();
      handleAddTriggerClick(addBtn);
      return;
    }

    const toggleGroupBtn = targetEl.closest('[data-toggle-group]');
    if (toggleGroupBtn) {
      const groupKey = toggleGroupBtn.dataset.toggleGroup;
      state.expandedGroupKey = state.expandedGroupKey === groupKey ? null : groupKey;
      renderStage();
      return;
    }

    const sessionRow = targetEl.closest('[data-session-id]');
    if (sessionRow) {
      handleSessionClick(sessionRow.dataset.sessionId);
    }
  });

  dom.syncBtn.addEventListener('click', () => {
    fetchTree({ endpoint: '/api/sync', showSpinner: true, showSyncToast: true });
  });

  dom.themeToggle.addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme');
    applyTheme(current === 'dark' ? 'light' : 'dark');
  });

  dom.pickDirBtn?.addEventListener('click', () => {
    handlePickProjectDirectory();
  });

  dom.promptPreviewBtn.addEventListener('click', () => {
    state.promptPreviewOpen = !state.promptPreviewOpen;
    renderComposer();
  });

  dom.clearTargetBtn.addEventListener('click', () => {
    clearComposerTarget();
  });

  dom.projectManagerToggle?.addEventListener('click', () => {
    state.skillMode = state.skillMode === 'project-manager' ? 'none' : 'project-manager';
    renderComposer();
  });

  dom.intentInput.addEventListener('input', () => {
    autoResizeTextarea();
    renderComposer();
  });

  dom.intentInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      handleSubmit();
    } else if (event.key === 'Escape') {
      if (state.promptPreviewOpen) {
        state.promptPreviewOpen = false;
        renderComposer();
      } else if (state.composerTarget) {
        clearComposerTarget();
      }
    }
  });

  dom.submitBtn.addEventListener('click', () => {
    handleSubmit();
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !isUserTypingInComposer()) {
      fetchTree({ endpoint: '/api/tree' });
    }
  });

  setInterval(() => {
    if (document.hidden || isUserTypingInComposer() || state.isSubmitting) {
      return;
    }
    fetchTree({ endpoint: '/api/tree' });
  }, REFRESH_INTERVAL_MS);
}

applyTheme(loadTheme());
wireEvents();
renderComposer();
fetchTree({ endpoint: '/api/tree' });
