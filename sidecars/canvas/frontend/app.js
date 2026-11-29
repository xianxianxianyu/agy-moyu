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
const REFRESH_INTERVAL_MS = 4000;
const FALLBACK_VISIBLE_PROJECTS = 4;

const state = {
  tree: null,
  focusedSessionId: window.sidecar?.conversationId || null,
  showAllProjects: false,
  composerTarget: null,
  quickResearch: true,
  promptPreviewOpen: false,
  isSyncing: false,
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
  promptPreviewBtn: document.getElementById('prompt-preview-btn'),
  clearTargetBtn: document.getElementById('clear-target-btn'),
  promptPreviewPanel: document.getElementById('prompt-preview-panel'),
  promptPreviewCode: document.getElementById('prompt-preview-code'),
  intentInput: document.getElementById('intent-input'),
  quickResearchToggle: document.getElementById('quick-research-toggle'),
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

function projectHasActivity(project) {
  const worktrees = project.worktrees || [];
  if (worktrees.length > 1) {
    return true;
  }
  return worktrees.some((wt) => (wt.sessions?.length || 0) > 0 || Boolean(wt.dirty));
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

function selectVisibleProjects(projects) {
  if (!Array.isArray(projects) || projects.length === 0) {
    return { visible: [], total: 0, hiddenCount: 0, canCollapse: false };
  }
  const ordered = [...projects].sort((a, b) => {
    const diff = projectSortPriority(a) - projectSortPriority(b);
    if (diff !== 0) {
      return diff;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  const activeProjects = ordered.filter(projectHasActivity);
  const focusedVisible =
    activeProjects.length > 0 ? activeProjects : ordered.slice(0, FALLBACK_VISIBLE_PROJECTS);

  if (state.showAllProjects) {
    return {
      visible: ordered,
      total: ordered.length,
      hiddenCount: 0,
      canCollapse: focusedVisible.length < ordered.length,
    };
  }

  return {
    visible: focusedVisible,
    total: ordered.length,
    hiddenCount: Math.max(0, ordered.length - focusedVisible.length),
    canCollapse: false,
  };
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
  const { visible } = selectVisibleProjects(tree.projects || []);
  const firstProject = visible[0] || tree.projects?.[0];
  const firstWt = firstProject?.worktrees?.[0];
  if (firstProject && firstWt) {
    return makeSessionTarget(firstProject, firstWt);
  }
  const rootDir = tree.rootScanDirs?.[0] || '/Volumes/NVMe2T/project';
  return { kind: 'project', rootDir };
}

function makeProjectTarget() {
  const rootDir = state.tree?.rootScanDirs?.[0] || '/Volumes/NVMe2T/project';
  return { kind: 'project', rootDir };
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

function formatTargetParentLabel(target) {
  if (!target) {
    return '';
  }
  if (target.kind === 'project') {
    return target.rootDir || '';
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

function renderWorktreeGroup(project, wt) {
  const sessions = wt.sessions || [];
  const sessionsHtml = sessions.map(renderSessionRow).join('');
  return `
    <div class="worktree-group" data-worktree-id="${escapeHtml(wt.id)}">
      <div class="worktree-header">
        <svg class="branch-icon" viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
          <circle cx="4.5" cy="3.5" r="1.6" stroke="currentColor" stroke-width="1.3" />
          <circle cx="4.5" cy="12.5" r="1.6" stroke="currentColor" stroke-width="1.3" />
          <circle cx="11.5" cy="6" r="1.6" stroke="currentColor" stroke-width="1.3" />
          <path d="M4.5 5.1v5.8M4.5 9.2c0-1.6 1.5-2.6 5.4-3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
        </svg>
        <span class="worktree-branch">${escapeHtml(wt.branch || wt.name)}</span>
        ${wt.dirty ? '<span class="worktree-dirty-dot" title="Uncommitted changes"></span>' : ''}
      </div>
      <div class="session-list ${sessions.length === 0 ? 'is-empty' : ''}">
        ${sessionsHtml}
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
  return `
    <article class="project-card is-ungrouped">
      <div class="project-header">
        <div class="project-identity">
          <span class="project-name">其他会话</span>
          <span class="project-meta">${ungroupedSessions.length}</span>
        </div>
      </div>
      <div class="worktree-list">
        <div class="session-list">
          ${ungroupedSessions.map(renderSessionRow).join('')}
        </div>
      </div>
    </article>
  `;
}

function renderStage() {
  if (!dom.canvasStage) {
    return;
  }
  if (!state.tree) {
    dom.canvasStage.innerHTML = '<div class="empty-state">正在扫描工作树与会话…</div>';
    return;
  }

  const projects = state.tree.projects || [];
  const { visible, total, hiddenCount, canCollapse } = selectVisibleProjects(projects);
  const parts = [];

  if (visible.length === 0) {
    parts.push('<div class="empty-state">当前目录下暂无 Git 项目，悬停下方 + project 新建</div>');
  } else {
    for (const project of visible) {
      parts.push(renderProjectCard(project));
    }
  }

  const ungroupedHtml = renderUngroupedCard(state.tree.ungroupedSessions);
  if (ungroupedHtml) {
    parts.push(ungroupedHtml);
  }

  parts.push(`
    <div class="project-add-slot">
      <button type="button" class="ghost-pill" data-add-kind="project">+ project</button>
    </div>
  `);

  if (hiddenCount > 0) {
    parts.push(`
      <div class="filter-toggle-wrap">
        <button type="button" class="filter-toggle-btn" data-toggle-all="true">显示全部 ${total} 个项目</button>
      </div>
    `);
  } else if (canCollapse) {
    parts.push(`
      <div class="filter-toggle-wrap">
        <button type="button" class="filter-toggle-btn" data-toggle-all="true">仅显示活跃项目</button>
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
  const target = state.composerTarget;

  if (target) {
    const spec = CREATE_ACTION_SPECS[target.kind];
    dom.contextBar.classList.remove('hidden');
    dom.contextKind.textContent = target.kind.toUpperCase();
    dom.contextParent.textContent = formatTargetParentLabel(target);
    dom.contextGenerated.textContent = deriveAutoName(target.kind, intent);
    dom.intentInput.placeholder = spec?.placeholder || '输入任务意图…';

    if (state.promptPreviewOpen) {
      const built = buildCreationPrompt({
        target,
        intent,
        quickResearch: state.quickResearch,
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
    dom.promptPreviewPanel.classList.add('hidden');
    dom.promptPreviewBtn.classList.remove('is-active');
    dom.promptPreviewBtn.setAttribute('aria-expanded', 'false');
    dom.intentInput.placeholder = '悬停卡片 + 绑定目标，或输入任务意图直接启动…';
  }

  dom.quickResearchToggle.classList.toggle('is-on', state.quickResearch);
  dom.quickResearchToggle.setAttribute('aria-pressed', String(state.quickResearch));

  const canSubmit = !state.isSubmitting && intent.trim().length > 0;
  dom.submitBtn.disabled = !canSubmit;
  dom.submitBtn.textContent = state.isSubmitting ? '启动中…' : '启动';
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

async function fetchTree({ endpoint = '/api/tree', showSpinner = false } = {}) {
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
    state.tree = nextTree;
    maybeInitializeDefaultFocus(nextTree);
    recomputeLocalTreeStates();
    renderStage();
    renderComposer();
  } catch (err) {
    if (showSpinner || !state.tree) {
      showToast(err.message || '加载失败', { error: true });
    }
  } finally {
    state.inFlightTree = false;
    if (showSpinner) {
      state.isSyncing = false;
      dom.syncBtn?.classList.remove('is-syncing');
    }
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

function handleAddTriggerClick(btn) {
  const kind = btn.dataset.addKind;
  if (kind === 'project') {
    bindComposerTarget(makeProjectTarget());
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
  if (state.isSubmitting) {
    return;
  }
  const intent = (dom.intentInput?.value || '').trim();
  if (!intent) {
    return;
  }
  const target = state.composerTarget || pickDefaultSessionTarget();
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
      quickResearch: state.quickResearch,
    });
    const nextConversationId = res?.launch?.conversationId || res?.conversationId || null;

    dom.intentInput.value = '';
    autoResizeTextarea();
    state.composerTarget = null;
    state.promptPreviewOpen = false;
    if (nextConversationId) {
      state.focusedSessionId = nextConversationId;
    }

    await fetchTree({ endpoint: '/api/tree' });

    if (nextConversationId) {
      try {
        window.sidecar?.ui?.toggleConversation?.(nextConversationId);
      } catch {
        // Ignore outside Antigravity host.
      }
    }

    showToast(`已启动 ${res?.generatedName || target.kind}`);
  } catch (err) {
    showToast(err.message || '启动失败', { error: true });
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

    const addBtn = targetEl.closest('[data-add-kind]');
    if (addBtn) {
      event.stopPropagation();
      handleAddTriggerClick(addBtn);
      return;
    }

    const toggleAllBtn = targetEl.closest('[data-toggle-all]');
    if (toggleAllBtn) {
      state.showAllProjects = !state.showAllProjects;
      renderStage();
      return;
    }

    const sessionRow = targetEl.closest('[data-session-id]');
    if (sessionRow) {
      handleSessionClick(sessionRow.dataset.sessionId);
    }
  });

  dom.syncBtn.addEventListener('click', () => {
    fetchTree({ endpoint: '/api/sync', showSpinner: true });
  });

  dom.themeToggle.addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme');
    applyTheme(current === 'dark' ? 'light' : 'dark');
  });

  dom.promptPreviewBtn.addEventListener('click', () => {
    state.promptPreviewOpen = !state.promptPreviewOpen;
    renderComposer();
  });

  dom.clearTargetBtn.addEventListener('click', () => {
    clearComposerTarget();
  });

  dom.quickResearchToggle.addEventListener('click', () => {
    state.quickResearch = !state.quickResearch;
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
