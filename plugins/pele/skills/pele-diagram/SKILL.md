---
name: pele-diagram
description: Draw clean, themeable architecture diagrams, pipelines, flowcharts, statecharts, sequence diagrams, and ER diagrams rendered via obsidianmd/pele in the Antigravity side pane (`render_mermaid` MCP App). Use whenever creating or refining a Mermaid diagram so it opens interactively in the Pele Diagrams side pane instead of plain default chat Mermaid.
---

# Pele Diagram (`agy-pele`)

Use the `agy-pele` MCP tool **`render_mermaid`** to render Mermaid diagrams via `obsidianmd/pele` directly in the Antigravity side pane (`aux_pane`), with live zoom/pan, theme switching, inline source editing, history, and SVG/PNG export.

## When to use `render_mermaid`

- **Use `render_mermaid`** whenever explaining or designing a system architecture, data/agent pipeline, control flow, state machine, sequence interaction, or ER model in chat.
- **Persistent docs (`report.md`, `README.md`, `docs/*.md`)**: still write the fenced ```` ```mermaid ```` block into the Markdown file so offline/GitHub readers see it, AND call `render_mermaid` when visual inspection in the side pane helps the user.

## Anti-slop Mermaid layout rules (prevent text overflow & tangled arrows)

Before calling `render_mermaid`, design the Mermaid source cleanly:

1. **Choose layout direction by shape, never default blindly to ultra-wide `LR`**:
   - **Layered architectures & multi-stage pipelines (4+ steps or 2+ zones)** → prefer `flowchart TB` (top-to-bottom) or `flowchart TD` with horizontal sub-branches inside subgraphs, so the diagram fits a side pane cleanly instead of stretching into a tiny strip.
   - **Short linear pipelines (3–5 steps, no long wrap-around loops)** → `flowchart LR` works well.
2. **Short, scannable node labels (zero box overflow)**:
   - Keep each line `<= 22` Chinese chars (or `<= 32` ASCII chars); break title and subtitle onto 2 lines using `<br/>`:
     `A["Python 接收器<br/>personal_stella_receiver.py"]`
   - Put long prose explanations in chat or a table, **never** inside diagram boxes.
   - Always quote labels containing parentheses, colons, brackets, slashes, or `<br/>`: `id["Label (detail)"]`.
3. **Clean subgraph hierarchy & edge hygiene**:
   - Group related components into **2–4 clear `subgraph`** zones with alphanumeric IDs: `subgraph Edge["个人电脑 · 端侧"]`.
   - Keep edge labels short (`<= 12` chars) and quoted: `A -->|"入站请求"| B`.
   - Avoid sprawling full-width wrap-around back-edges where possible; keep feedback loops adjacent to the decision gate they return to, and use dashed arrows `-.->` for async/polling/feedback paths vs solid `-->` for primary data flow.
4. **Supported Pele diagram types**:
   - `flowchart TB/TD/LR`, `sequenceDiagram`, `stateDiagram-v2`, `classDiagram`, `erDiagram`, `gantt`, `mindmap`, `timeline`, `gitGraph`, `pie`, `quadrantChart`.
5. **Handle validation errors**:
   - `render_mermaid` validates syntax on the server with `pele` before rendering. If it returns a syntax error, fix the Mermaid source and call `render_mermaid` again immediately.

## Tool usage

```json
{
  "title": "端云协同 Codex 消息总线架构",
  "mermaid": "flowchart TB\n  ...",
  "preset": "auto"
}
```

- `preset`: `"auto"` (matches Antigravity light/dark theme, default), `"paper"` (clean academic light), `"obsidian"` (Obsidian purple/slate), or `"dark"` (high-contrast dark).
- Calling `render_mermaid` again in the same conversation updates the open side pane in place and appends to history.

## Interactive Flowchart Editing & Pivot Read-Back

When `render_mermaid` renders a `flowchart` / `graph`, users can click any rendered SVG node directly in the Pele Diagrams side pane to:

- **Edit node label** inline (preserves the node's exact shape, including `Q0(("..."))` center nodes).
- **Add upstream (`+ 前置问题`) or downstream (`+ 衍生问题`) linked nodes** with optional edge labels and solid (`-->`) or dashed (`-.->`) arrows (`Q<n>` auto-increments to `Q<max+1>`; otherwise `N<max+1>`).
- **Mark or clear a Pivot center** (`★ 设为 Pivot 中心`), written to the Mermaid source as a single canonical comment line:
  ```mermaid
  %% PIVOT: Q2
  ```
- **Delete nodes** (pruning incident edges cleanly) with **Undo** (`↩ Undo` / `Ctrl/Cmd+Z`).

Every confirmed edit re-renders immediately and persists via `app_save_diagram`.

### Reading Back User Edits (`get_diagram`)

To inspect user edits or read the active Pivot marker without re-triggering the side pane UI, call **`get_diagram`**:

```json
{ "id": "d_..." }
```

- Omit `id` (`{}`) to read the most recently saved/edited diagram.
- Returns the full latest `mermaid` source, file `revision`, and parsed `pivot` (`string | null` from `%% PIVOT: <nodeId>`) in both `content` text and `structuredContent.diagram`.
- `list_diagrams` also surfaces `pivot` in each saved diagram summary.
