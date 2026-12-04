# RFC-001: Infinite Canvas & Worktree Tag-Driven Research Graph

- Status: Draft (Planned for Phase 2)
- Owner: Focus Canvas (`agy-focus`)
- Last Updated: 2026-11-29

## 1. Motivation & Problem

When working with parallel AI agents across multiple git worktrees, two friction points remain even after unifying Project / Worktree / Session management:

1. **Wait-time attention drift**: Waiting 30 seconds to 3 minutes for an agent to finish a turn often pulls the user into unrelated web browsing or unfocused context switches.
2. **Disconnected external knowledge**: Each worktree tackles a concrete technical topic (for example, OAuth token refresh concurrency, SQLite WAL tuning, or WebGPU instancing). Relevant engineering blogs, primary docs, and recent papers live scattered across browser tabs instead of next to the worktree that needs them.

## 2. Goal

Evolve Focus Canvas from a centered vertical Group Canvas into an **Infinite 2D Spatial Canvas** that integrates a **tag-driven Research Graph**:

- Every **Worktree** carries concise topic **tags** (auto-derived from branch name, creation intent, and session titles, plus manual user edits).
- A background research collector fetches recent, high-signal **engineering blogs, official docs, GitHub repos, and academic papers** matching those tags.
- Collected resources render as **Graph Nodes** connected to their parent Worktree cards right on the infinite canvas, so the user can pan over and read relevant primary material during agent wait windows, or inject a node straight into an active session.

## 3. Non-Goals (Phase 2)

- Full-featured general-purpose note-taking or markdown knowledge base (avoid turning Focus Canvas into Obsidian).
- Unbounded automatic crawling across dozens of hops per worktree (cap collected nodes per worktree to prevent visual clutter and API spend).
- Real-time collaborative multi-user canvas sync.

## 4. Spatial Model: Infinite Canvas + Group Canvas + Research Graph

The canvas operates in a unified 2D world coordinate space (`ViewportTransform: { x, y, zoom }`, supporting trackpad pan, pinch/Ctrl+wheel zoom, and keyboard shortcuts `0` to recenter on active worktrees and `F` to fit all nodes).

```mermaid
flowchart LR
  subgraph P1["Project Card (Group Canvas)"]
    W1["Worktree: feat/token-refresh\nTags: #oauth2 #singleflight #race-condition"]
    S1["Session: Fix 401 refresh race (running)"]
    W1 --> S1
  end

  subgraph RG["Research Graph Zone"]
    N1["Blog: Preventing Token Refresh Storms"]
    N2["Paper: Formalizing OAuth 2.0 Security"]
    N3["Doc: Fetch Interceptor Singleflight Pattern"]
  end

  W1 -- "#singleflight" --> N1
  W1 -- "#oauth2" --> N2
  W1 -- "#race-condition" --> N3
  N1 -. "relates" .-> N3
```

### Visual Discipline (Experience First)

- **Default camera**: Opens centered directly on the Group Canvas project cards (`zoom = 1.0`), preserving the exact calm Zen Tree experience at rest.
- **Research Graph Orbit**: Research nodes cluster gently to the right (or user-dragged coordinates) of their owning worktree card, linked by low-contrast Bezier edges carrying the matching tag label on hover.
- **Minimal notification chrome**: Newly collected unread research nodes reuse the same **single small red dot** rule (or subtle unread indicator) with a per-worktree visible cap (default max 5 active nodes per worktree; older unread items queue quietly).

## 5. Data Model & Lock-Free Storage

Following `principle-separate-before-serializing-shared-state`, research graph state never shares write targets with `sessions/<id>.json` or `read-cursors/<id>.json`.

```text
${PLUGIN_DATA}/
├── config.json                        # Registered projects & default root
├── sessions/<conversationId>.json     # Written ONLY by lifecycle hooks
├── read-cursors/<conversationId>.json # Written ONLY by UI session reads
├── tags/<worktreeHash>.json           # Written by tag extractor & UI tag edits
├── research/<worktreeHash>.json       # Written ONLY by research collector
└── canvas-layout.json                 # Written ONLY by UI pan/zoom/drag actions
```

### Core Type Definitions

```ts
export interface WorktreeTag {
  id: string;                             // Normalized lowercase slug, e.g. "oauth2"
  label: string;                          // Display text, e.g. "OAuth2"
  source: 'auto' | 'manual';
  derivedFrom?: 'branch' | 'intent' | 'session';
  muted?: boolean;                        // User dismissed this auto-tag
  updatedAt: string;                      // RFC 3339
}

export type ResearchNodeKind = 'paper' | 'blog' | 'doc' | 'repo';
export type ResearchNodeStatus = 'fresh' | 'read' | 'pinned' | 'dismissed';

export interface ResearchNode {
  id: string;                             // SHA-256 prefix of canonicalUrl
  worktreeId: string;                     // Canonical worktree path
  projectId: string;                      // Canonical project path
  kind: ResearchNodeKind;
  title: string;
  canonicalUrl: string;
  domain: string;                         // e.g. "arxiv.org", "engineering.fb.com"
  authors?: string[];
  publishedAt?: string;                   // ISO date when available
  tldr: string;                           // <= 2 lines concise summary
  keyTakeaways: string[];                 // 2-3 concrete bullet points
  matchedTags: string[];                  // Tag IDs that pulled this resource in
  provider: 'parallel' | 'exa' | 'arxiv' | 'hn' | 'manual';
  freshnessScore: number;                 // 0..100 ranking score
  status: ResearchNodeStatus;
  fetchedAt: string;                      // RFC 3339
  readAt?: string;                        // RFC 3339
}

export interface ResearchEdge {
  id: string;
  fromId: string;                         // Worktree ID or ResearchNode ID
  toId: string;                           // ResearchNode ID
  relation: 'tagged_for' | 'related_to' | 'cites';
  tagId?: string;                         // Present when relation === 'tagged_for'
  weight: number;                         // 0..1
}

export interface CanvasLayoutState {
  viewport: { x: number; y: number; zoom: number };
  nodePositions: Record<string, { x: number; y: number; pinned?: boolean }>;
  updatedAt: string;
}
```

## 6. Tag Extraction & Research Collection Pipeline

### Step 1: Worktree Tag Extraction
1. **Branch parsing**: Split branch slugs (`feat/token-refresh-race` -> `token-refresh`, `race`).
2. **Intent & session mining**: Extract technical terms from the worktree's initial creation intent and active session titles.
3. **Manual refinement**: Hovering a worktree row reveals tiny inline `#tag` chips and a `+ tag` trigger so the user can add precise search anchors (for example, `#tla-plus`, `#sqlite-wal`, `#mcp-apps`) or mute noisy auto-tags.

### Step 2: External Collection (Reusing `pstack` Research Tooling)
Reuse the search backends already proven in `pstack`'s Quick research / Topic research workflow (`skills/topic-research/scripts/ops/*.py` + `scientific-literature` academic cluster):

- **Blogs & engineering posts**: Query via `parallel` / `exa` filtered by recency and technical depth, plus `hn` signal when community discussion adds counter-evidence.
- **Academic papers**: Query `arxiv` / `exa` for recent papers and surveys matching the tag set.
- **Primary verification & deduplication**:
  - Canonicalize URLs (strip tracking params, normalize trailing slashes, collapse arXiv `abs`/`pdf` variants into one node).
  - Fetch primary page metadata or abstract before persisting a node; never store unverified snippet-only links.
  - Rank candidates by `freshnessScore` (recency + primary-source authority + tag overlap) and cap active visible nodes at `N = 5` per worktree (configurable).

### Step 3: Trigger Cadence (Non-Blocking & Rate-Limited)
- **Event-triggered**: Enqueue one collection job when a new worktree is created with intent or when the user adds a new manual tag.
- **Scheduled refresh**: Low-frequency background refresh (default once per 24 hours per active worktree, skipped for idle worktrees with no activity in 7 days).
- **Manual trigger**: Click a worktree's `Refresh Research` action to force an immediate update.

## 7. Graph Node Interactions & Session Synergy

1. **Quick Reader Drawer**: Clicking a Research Graph node on the canvas opens a lightweight right-side drawer showing title, publication date, source domain, 2-line TL;DR, key takeaways, and external link. Opening marks `status = 'read'` and clears its red dot.
2. **One-Click Context Injection into Session**: Inside the node drawer, clicking **"注入到当前会话"** copies or injects a structured citation block (`[Reference] <title> (<url>): <keyTakeaways>`) directly into the bottom Focus Canvas composer bound to that worktree, or sends it to the active conversation via `window.sidecar.agent.sendMessage(...)`.
3. **Node Hygiene**: Every node supports `Pin` (keep permanently anchored on canvas), `Dismiss` (hide and block re-collection of that URL), and drag-to-reposition (persisted in `canvas-layout.json`).

## 8. Sidecar API Extensions

New endpoints added to `sidecars/canvas/backend/api-handlers.mjs` (shared by `main.mjs` and `standalone.mjs`):

| Endpoint | Method | Purpose |
| :--- | :--- | :--- |
| `/api/graph` | `GET` / `POST` | Return all worktree tags, research nodes, edges, and saved canvas layout |
| `/api/worktrees/tags` | `POST` | Add, edit, or mute tags for a specific `worktreeId` |
| `/api/research/collect` | `POST` | Trigger async background collection for a `worktreeId` (returns job status immediately) |
| `/api/research/node` | `POST` | Update node status (`read`, `pinned`, `dismissed`) |
| `/api/canvas/layout` | `POST` | Persist debounced pan/zoom viewport and dragged node coordinates |

## 9. Phased Delivery Plan

- **Phase 2A (Infinite Canvas Foundation + Worktree Tags)**:
  - Add pan/zoom 2D transform container around the existing Group Canvas cards with `0` recenter shortcut and `canvas-layout.json` persistence.
  - Add `tags/<worktreeHash>.json` store, automatic branch/intent tag extractor, and minimal inline worktree `#tag` UI.
- **Phase 2B (Research Collector + Graph Rendering)**:
  - Build async collector calling `pstack` research providers (`parallel`, `exa`, `arxiv`, `hn`) with URL canonicalization, deduplication, and per-worktree rate limiting.
  - Render connected Research Nodes (`paper` / `blog` / `doc` / `repo`) on the infinite canvas with SVG Bezier edges and quick-reader drawer.
- **Phase 2C (Agent Loop Integration)**:
  - Wire **"注入到当前会话"** from Research Node drawer to `window.sidecar.agent.sendMessage` and the bottom Spotlight composer.
  - Add optional auto-clustering by shared tags across different worktrees when two worktrees investigate overlapping concepts.

## 10. Risks & Mitigations

| Risk | Mitigation |
| :--- | :--- |
| Canvas turns into an unreadable hairball when many papers accumulate | Hard cap visible nodes (`max 5` per worktree), collapse older nodes into a quiet stack counter, show edge labels only on hover |
| Low-quality SEO blogs pollute the graph | Prefer primary docs, arXiv, official engineering blogs, and high-signal repos; apply `Dismiss` URL blocklist per worktree |
| API rate limits or slow network blocks the canvas | Run collection strictly asynchronously in a background queue with per-worktree cooldown (`>= 10 min` manual, `24h` scheduled); never block `/api/tree` or `/api/graph` reads |
| Pan/zoom fights trackpad scrolling inside project cards | Keep wheel scrolling inside tall cards until edge, or require `Space + drag` / canvas background drag for pan and `Ctrl/Cmd + wheel` for zoom |
