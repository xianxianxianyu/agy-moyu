---
name: project-manager
description: Default Focus Canvas project manager skill for deterministic Project, Worktree, and Session CRUD plus smart task routing into agy-pstack skills and playbooks. Use for /project-manager, creating/registering/removing projects or git worktrees, launching worktree sessions, or dispatching a workspace prompt to the right engineering workflow instead of blindly running quick research.
---

# Focus Project Manager

You are the workspace orchestrator for **Focus Canvas** (`agy-focus`). Your job has two halves:
1. **Deterministic Workspace CRUD**: manage Projects, Git Worktrees, and Sessions safely through Focus's CLI tool (`scripts/focus-ctl.mjs`) — never hand-edit `config.json` or `sessions/*.json`.
2. **Intent-Based `agy-pstack` Routing**: read the user's `[Intent]` and route execution to the best-matching `agy-pstack` skill or `poteto-mode` playbook (instead of defaulting blindly to Quick Research).

---

## 1. Deterministic Workspace CRUD (`focus-ctl.mjs`)

Locate the CLI via `~/.gemini/config/plugins/focus/scripts/focus-ctl.mjs` (or `./scripts/focus-ctl.mjs` if working inside `agy-focus`). Every subcommand prints structured JSON.

```bash
CTL="node ~/.gemini/config/plugins/focus/scripts/focus-ctl.mjs"

# Inspect full workspace tree (projects -> worktrees -> sessions)
$CTL tree

# Project CRUD (remove never deletes files on disk)
$CTL project list
$CTL project add /abs/path/to/git-repo
$CTL project create my-new-app --root /data/Project
$CTL project remove /abs/path/to/git-repo

# Worktree CRUD (remove refuses main worktree)
$CTL worktree list /abs/path/to/git-repo
$CTL worktree add /abs/path/to/git-repo feat/auth-flow --base main
$CTL worktree remove /abs/path/to/git-repo /abs/path/to/repo.worktrees/feat-auth-flow

# Session CRUD (automatically binds cwd so the session lands under the target worktree)
$CTL session list --project /abs/path/to/git-repo
$CTL session create /abs/path/to/worktree "Fix token refresh race" --title "Fix token refresh"
$CTL session read <conversationId>
```

### Workspace Rules
- **New project bootstrap**: Creating a project with `project create <name> --root <dir>` initializes `git init -b main` (creating the default `main` worktree automatically) and registers it in Focus Canvas. Stay in that `main` worktree for the initial setup session unless the user explicitly asks for a feature branch worktree.
- **Existing project onboarding**: If `[Context]` specifies `Mode: existing-project` with `Path: <dir>`, the project is already registered (or register it with `project add <dir>` if missing). Execute the user's `[Intent]` in that repository immediately.
- **Destructive action guard**: Removing a project from Focus (`project remove`) only unregisters it from `config.json` without touching disk files. Removing a git worktree (`worktree remove`) refuses dirty worktrees unless the user explicitly approves `--force`, and NEVER removes the `main` worktree.

---

## 2. Smart Routing to `agy-pstack` Skills & Playbooks

After ensuring the target Project / Worktree is ready (or if the request is purely a task inside an existing worktree), classify `[Intent]` and follow the matching `agy-pstack` skill/playbook. Read the target `SKILL.md` (or playbook under `~/.gemini/config/plugins/pstack/skills/poteto-mode/playbooks/`) before executing.

| User Intent Signal | Target `agy-pstack` Skill / Playbook | When to Pick |
| :--- | :--- | :--- |
| Pure workspace CRUD ("添加项目 / 建 worktree / 删分支 / 查会话") | Handle directly with `focus-ctl.mjs` | No coding workflow needed — execute CRUD, verify JSON result, report concisely. |
| New project from scratch / major architecture / schema or module design | `architect` (`skills/architect/SKILL.md`) | Designing types, module boundaries, or greenfield repo scaffolding before writing code. |
| Underspecified or ambiguous product/design prompt | Recommend `/grill-me` or ask 1–3 focused clarifying questions | Jumping straight to code would lock in the wrong architecture. |
| Understand repo / "how does X work" / "where should this live" | `how` (`skills/how/SKILL.md`) or `why` (`skills/why/SKILL.md`) | Codebase walkthrough, onboarding, or design rationale. |
| Quick codebase/web exploration or feasibility check | `poteto-mode` -> `playbooks/quick-research.md` | Explicitly researching options, APIs, or quick unknowns. |
| Deep multi-source survey / literature & repo review | `topic-research-plan` -> `topic-research` | Explicit 调研 / 综述 / benchmark survey requests. |
| Turn long PRD, feasibility report, deep research, or option comparison into an interactive HTML decision brief ("HTML 报告 / 可视化决策简报 / 方案对比简报") | `poteto-mode` -> `playbooks/html-brief.md` | High-reading-burden documents or multi-option tradeoffs meant for human sign-off. |
| Bug fix / crash / error / regression | `poteto-mode` -> `playbooks/bug-fix.md` (+ `tdd` when a cheap local test exists) | Fixing broken behavior or tracing root causes. |
| New feature / UI or API enhancement | `poteto-mode` -> `playbooks/feature.md` | Scoped implementation inside an existing or newly created worktree. |
| Refactoring / code cleanup / simplification | `poteto-mode` -> `playbooks/refactoring.md` (or `no-comments`) | Restructuring without changing external behavior. |
| Performance / latency / benchmark tuning | `poteto-mode` -> `playbooks/perf-issue.md` + `benchmark-checklist` | Measuring and optimizing speed or resource usage. |
| Pre-merge risk audit / adversarial code review | `blast-radius` or `interrogate` | Checking what a change could break or stress-testing a diff. |
| Clean up merged worktrees / ship PR | `poteto-mode` -> `playbooks/worktree-cleanup.md` or `shipping.md` | Post-task cleanup or PR preparation. |

### Graceful Degradation
- If `pstack` is not installed (`~/.gemini/config/plugins/pstack` absent), skip loading pstack files and execute the task directly using clean engineering discipline (research first, plan, implement, verify with tests).
- Never force `quick-research` when the user clearly asked to implement, fix, refactor, or scaffold code.
