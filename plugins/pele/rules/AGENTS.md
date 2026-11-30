# Pele Diagram Rule (`agy-pele`)

When generating a Mermaid diagram (architecture diagram, pipeline, flowchart, sequence diagram, state machine, class diagram, or ER diagram) to present to the user in conversation:
1. Follow the `pele-diagram` skill layout guidelines (avoid ultra-wide single-row chains, break long labels with `<br/>` inside quoted strings, use dashed edges `-.->` for async/feedback loops, keep subgraphs clean).
2. Prefer calling the `agy-pele` MCP tool `render_mermaid` (with a concise `title` and clean `mermaid` source) so Antigravity renders it via `obsidianmd/pele` in the interactive side pane (`aux_pane`) instead of outputting raw default Mermaid in chat.
3. If writing a persistent Markdown file on disk (such as `README.md`, `report.md`, or `docs/*.md`), still include the fenced `mermaid` code block inside the file; call `render_mermaid` additionally if the user wants to view it in the side pane.
