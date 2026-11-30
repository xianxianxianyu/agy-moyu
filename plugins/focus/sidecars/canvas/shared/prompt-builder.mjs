export const FOCUS_PROJECT_MANAGER_PREFIX =
  '/project-manager 请作为 Focus Project Manager 处理以下工作区任务：按需使用 Focus CRUD 工具管理 project / worktree / session，并根据用户意图自动路由最合适的 agy-pstack skill 或 playbook。';

export const PSTACK_QUICK_RESEARCH_PREFIX =
  '/poteto-mode 请按 Quick research Playbook (skills/poteto-mode/playbooks/quick-research.md) 执行。';

const FIX_INTENT_RE =
  /\b(fix|bug|bugfix|hotfix|repair|patch|broken|crash|error|regression|issue)\b|修复|修补|排查|报错|缺陷|崩溃/i;

const MAX_SLUG_LENGTH = 40;
const MAX_SESSION_TITLE_LENGTH = 28;

function shortStableHash(input) {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0').slice(0, 6);
}

function toAsciiKebabSlug(intent) {
  const tokens = String(intent || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) {
    return '';
  }
  let slug = tokens.join('-');
  if (slug.length > MAX_SLUG_LENGTH) {
    slug = slug.slice(0, MAX_SLUG_LENGTH).replace(/-+$/, '');
  }
  return slug;
}

function joinPosix(base, child) {
  const cleanBase = String(base || '').replace(/\/+$/, '');
  if (!cleanBase) {
    return child;
  }
  return `${cleanBase}/${child}`;
}

export const CREATE_ACTION_SPECS = Object.freeze({
  project: Object.freeze({
    kind: 'project',
    label: 'New Project',
    nameLabel: 'Folder Name',
    placeholder: 'Describe the new project you want to initialize...',
    deriveName(intent) {
      const cleaned = String(intent || '').trim();
      if (!cleaned) {
        return 'new-project';
      }
      const slug = toAsciiKebabSlug(cleaned);
      return slug || `project-${shortStableHash(cleaned)}`;
    },
    formatContextLines(target, generatedName) {
      if (typeof target.selectedPath === 'string' && target.selectedPath.trim()) {
        const selectedPath = target.selectedPath.trim();
        const projectName =
          (typeof target.projectName === 'string' && target.projectName.trim()) ||
          selectedPath.split('/').filter(Boolean).pop() ||
          generatedName ||
          'project';
        const lines = [
          `Mode: existing-project`,
          `Project: ${projectName}`,
          `Path: ${selectedPath}`,
          `Worktree: main`,
        ];
        if (target.baseBranch) {
          lines.push(`Branch: ${target.baseBranch}`);
        }
        return lines;
      }
      const root = target.rootDir || '';
      const lines = [`Mode: new-project`, `Root: ${root}`];
      if (generatedName) {
        lines.push(`Folder: ${generatedName}`);
        if (root) {
          lines.push(`Path: ${joinPosix(root, generatedName)}`);
        }
      }
      lines.push('DefaultWorktree: main');
      return lines;
    },
  }),
  worktree: Object.freeze({
    kind: 'worktree',
    label: 'New Worktree',
    nameLabel: 'Branch Name',
    placeholder: 'Describe the feature or bugfix for this worktree...',
    deriveName(intent) {
      const cleaned = String(intent || '').trim();
      const prefix = FIX_INTENT_RE.test(cleaned) ? 'fix' : 'feat';
      if (!cleaned) {
        return `${prefix}/new-worktree`;
      }
      const rawSlug = toAsciiKebabSlug(cleaned);
      const dedupedSlug = rawSlug.replace(/^(?:fix|bugfix|hotfix|feat|feature)-(.+)$/, '$1');
      const slug = dedupedSlug || `task-${shortStableHash(cleaned)}`;
      return `${prefix}/${slug}`;
    },
    formatContextLines(target, generatedName) {
      const project = target.projectName || '';
      const projectPath = target.projectPath || target.path || '';
      const baseBranch = target.baseBranch || target.defaultBranch || 'main';
      const worktreesDir = target.worktreesDir || target.worktreesRoot || '';
      const lines = [
        `Project: ${project}`,
        `Path: ${projectPath}`,
        `BaseBranch: ${baseBranch}`,
        `WorktreesDir: ${worktreesDir}`,
      ];
      if (generatedName) {
        lines.push(`Branch: ${generatedName}`);
      }
      return lines;
    },
  }),
  session: Object.freeze({
    kind: 'session',
    label: 'New Session',
    nameLabel: 'Session Title',
    placeholder: 'Describe the task for this conversation...',
    deriveName(intent) {
      const collapsed = String(intent || '').replace(/\s+/g, ' ').trim();
      if (!collapsed) {
        return 'New Session';
      }
      if (collapsed.length <= MAX_SESSION_TITLE_LENGTH) {
        return collapsed;
      }
      return `${collapsed.slice(0, MAX_SESSION_TITLE_LENGTH - 1).trimEnd()}…`;
    },
    formatContextLines(target) {
      const project = target.projectName || '';
      const worktree = target.worktreeName || target.worktreePath || target.path || '';
      const branch = target.branch || '';
      const lines = [
        `Project: ${project}`,
        `Worktree: ${worktree}`,
        `Branch: ${branch}`,
      ];
      if (target.worktreePath && target.worktreePath !== worktree) {
        lines.push(`Path: ${target.worktreePath}`);
      }
      return lines;
    },
  }),
});

export function deriveAutoName(kind, intent) {
  const spec = CREATE_ACTION_SPECS[kind];
  if (!spec) {
    throw new Error(`Unsupported creation kind: ${String(kind)}`);
  }
  return spec.deriveName(intent);
}

export function resolveSkillMode({ skillMode, quickResearch } = {}) {
  if (skillMode === 'project-manager' || skillMode === 'quick-research' || skillMode === 'none') {
    return skillMode;
  }
  if (quickResearch === true) {
    return 'quick-research';
  }
  if (quickResearch === false) {
    return 'none';
  }
  return 'project-manager';
}

export function buildCreationPrompt({
  target = {},
  intent = '',
  skillMode,
  quickResearch,
} = {}) {
  const kind = target?.kind;
  const spec = CREATE_ACTION_SPECS[kind];
  if (!spec) {
    throw new Error(`Unsupported creation target kind: ${String(kind)}`);
  }

  const trimmedIntent = String(intent || '').trim();
  const customName = typeof target.customName === 'string' ? target.customName.trim() : '';
  const generatedName = customName || spec.deriveName(trimmedIntent);
  const contextLines = spec.formatContextLines(target, generatedName);
  const effectiveSkillMode = resolveSkillMode({ skillMode, quickResearch });

  const sections = [];
  if (effectiveSkillMode === 'project-manager') {
    sections.push(FOCUS_PROJECT_MANAGER_PREFIX);
  } else if (effectiveSkillMode === 'quick-research') {
    sections.push(PSTACK_QUICK_RESEARCH_PREFIX);
  }
  sections.push(['[Context]', ...contextLines].join('\n'));
  sections.push(['[Intent]', trimmedIntent || spec.label].join('\n'));

  return {
    generatedName,
    skillMode: effectiveSkillMode,
    contextLines,
    finalPrompt: sections.join('\n\n'),
  };
}
