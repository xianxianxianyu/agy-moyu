#!/usr/bin/env node
import { launchConversation } from '../sidecars/canvas/backend/action-executor.mjs';
import {
  addRegisteredProject,
  buildWorkspaceTree,
  fetchLiveConversations,
  markSessionRead,
  readConfig,
  removeRegisteredProject,
} from '../sidecars/canvas/backend/session-store.mjs';
import {
  createProjectFolder,
  createWorktree,
  getDefaultProjectRoot,
  inspectProjectAsync,
  removeWorktree,
} from '../sidecars/canvas/backend/workspace-maintainer.mjs';

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function printJson(payload) {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

function usage() {
  return [
    'Usage: node scripts/focus-ctl.mjs <command> [args] [options]',
    '',
    'Commands:',
    '  tree                                                 Show registered projects, worktrees, and sessions',
    '  project list                                         List registered git project paths',
    '  project add <path>                                   Register an existing git repository',
    '  project create <folderName> [--root <dir>]           Init a new git repo (main worktree) and register it',
    '  project remove <path>                                Unregister project from Focus (keeps disk files)',
    '  worktree list <projectPath>                          List git worktrees for a project',
    '  worktree add <projectPath> <branch> [--base <ref>]   Create a linked git worktree',
    '  worktree remove <projectPath> <wtPath> [--force]     Remove a linked git worktree (never main)',
    '  session list [--project <path>]                      List tracked & live sessions',
    '  session create <worktreePath> <prompt> [--title <t>] [--model <m>] [--dry-run]',
    '                                                       Start a conversation bound to a worktree',
    '  session read <conversationId>                        Mark a session notification as read',
    '',
    'Global options:',
    '  --data-dir <dir>                                     Override PLUGIN_DATA directory',
  ].join('\n');
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const dataDir = typeof flags['data-dir'] === 'string' ? flags['data-dir'] : undefined;
  const [group, sub, ...rest] = positionals;

  if (!group || group === 'help' || flags.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  if (group === 'tree') {
    const liveConversations = await fetchLiveConversations();
    const tree = await buildWorkspaceTree({ dataDir, liveConversations });
    printJson(tree);
    return;
  }

  if (group === 'project') {
    if (sub === 'list') {
      const cfg = readConfig(dataDir);
      printJson({ ok: true, projects: cfg.projects, defaultProjectRoot: cfg.defaultProjectRoot });
      return;
    }
    if (sub === 'add') {
      const rawPath = rest[0];
      const res = addRegisteredProject(dataDir, rawPath);
      printJson({ ok: true, projectPath: res.projectPath, added: res.added });
      return;
    }
    if (sub === 'create') {
      const folderName = rest[0];
      const rootDir =
        (typeof flags.root === 'string' && flags.root.trim()) ||
        readConfig(dataDir).defaultProjectRoot ||
        getDefaultProjectRoot();
      const created = createProjectFolder({ rootDir, folderName });
      addRegisteredProject(dataDir, created.path);
      printJson({ ok: true, created, defaultWorktree: 'main' });
      return;
    }
    if (sub === 'remove') {
      const rawPath = rest[0];
      const res = removeRegisteredProject(dataDir, rawPath);
      printJson({ ok: true, projectPath: res.projectPath, removed: res.removed });
      return;
    }
    throw new Error(`Unknown project subcommand: ${String(sub)}`);
  }

  if (group === 'worktree') {
    if (sub === 'list') {
      const projectPath = rest[0];
      const inspected = await inspectProjectAsync(projectPath);
      if (!inspected) {
        throw new Error(`Invalid or inaccessible git project: ${String(projectPath)}`);
      }
      printJson({ ok: true, project: inspected.path, worktrees: inspected.worktrees });
      return;
    }
    if (sub === 'add') {
      const [projectPath, branchName] = rest;
      const created = createWorktree({
        projectPath,
        branchName,
        defaultBranch: typeof flags.base === 'string' ? flags.base : undefined,
        worktreesRoot: typeof flags['worktrees-root'] === 'string' ? flags['worktrees-root'] : undefined,
      });
      printJson({ ok: true, worktree: created });
      return;
    }
    if (sub === 'remove') {
      const [projectPath, worktreePath] = rest;
      const removed = removeWorktree({
        projectPath,
        worktreePath,
        force: Boolean(flags.force),
      });
      printJson({ ok: true, ...removed });
      return;
    }
    throw new Error(`Unknown worktree subcommand: ${String(sub)}`);
  }

  if (group === 'session') {
    if (sub === 'list') {
      const liveConversations = await fetchLiveConversations();
      const tree = await buildWorkspaceTree({ dataDir, liveConversations });
      const filterProject = typeof flags.project === 'string' ? flags.project.trim() : '';
      const matchedProjects = filterProject
        ? tree.projects.filter((p) => p.path === filterProject || p.name === filterProject)
        : tree.projects;
      const sessions = matchedProjects.flatMap((p) =>
        p.worktrees.flatMap((wt) =>
          wt.sessions.map((s) => ({
            id: s.id,
            title: s.title,
            visualState: s.visualState,
            hasRedDot: s.hasRedDot,
            project: p.name,
            worktree: wt.branch || wt.name,
            worktreePath: wt.path,
            updatedAt: s.updatedAt,
          }))
        )
      );
      printJson({
        ok: true,
        sessions,
        ungroupedCount: tree.ungroupedSessions.length,
        counts: tree.counts,
      });
      return;
    }
    if (sub === 'create') {
      const [worktreePath, ...promptParts] = rest;
      const message = promptParts.join(' ').trim();
      if (!worktreePath) {
        throw new Error('worktreePath is required');
      }
      if (!message) {
        throw new Error('prompt message is required');
      }
      const launch = await launchConversation({
        worktreePath,
        message,
        title: typeof flags.title === 'string' ? flags.title : undefined,
        model: typeof flags.model === 'string' ? flags.model : undefined,
        dataDir,
        dryRun: Boolean(flags['dry-run']),
      });
      printJson({ ok: true, launch });
      return;
    }
    if (sub === 'read') {
      const conversationId = rest[0];
      const cursor = markSessionRead(dataDir, conversationId);
      printJson({ ok: true, cursor });
      return;
    }
    throw new Error(`Unknown session subcommand: ${String(sub)}`);
  }

  throw new Error(`Unknown command: ${group}`);
}

main().catch((err) => {
  process.stderr.write(`${JSON.stringify({ ok: false, error: err?.message || String(err) })}\n`);
  process.exit(1);
});
