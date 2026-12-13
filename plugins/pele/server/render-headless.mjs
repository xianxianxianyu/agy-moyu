import { PeleError, render as peleRender } from "pele";

import { getPivotNode, isFlowchart, parseFlowchartNodes } from "../shared/flowchart-editor.mjs";

export const PELE_THEME_PRESETS = {
  auto: null,
  paper: {
    "--pele-bg": "#ffffff",
    "--pele-fg": "#18181b",
    "--pele-muted": "#52525b",
    "--pele-line": "#334155",
    "--pele-surface": "#f8fafc",
    "--pele-surface-alt": "#f1f5f9",
    "--pele-border": "#cbd5e1",
    "--pele-accent": "#3b5bdb",
    "--pele-radius": "8px",
    "--pele-font": "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Noto Sans CJK SC', sans-serif",
    "--pele-font-mono": "ui-monospace, 'SFMono-Regular', Menlo, Monaco, Consolas, monospace",
  },
  obsidian: {
    "--pele-bg": "#1e1e1e",
    "--pele-fg": "#dcddde",
    "--pele-muted": "#9ca3af",
    "--pele-line": "#94a3b8",
    "--pele-surface": "#26262a",
    "--pele-surface-alt": "#303038",
    "--pele-border": "#484857",
    "--pele-accent": "#8b5cf6",
    "--pele-radius": "7px",
    "--pele-font": "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Noto Sans CJK SC', sans-serif",
    "--pele-font-mono": "ui-monospace, 'SFMono-Regular', Menlo, Monaco, Consolas, monospace",
  },
  dark: {
    "--pele-bg": "#0f1117",
    "--pele-fg": "#e2e8f0",
    "--pele-muted": "#94a3b8",
    "--pele-line": "#8b9ab5",
    "--pele-surface": "#171c26",
    "--pele-surface-alt": "#212838",
    "--pele-border": "#364154",
    "--pele-accent": "#60a5fa",
    "--pele-radius": "8px",
    "--pele-font": "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Noto Sans CJK SC', sans-serif",
    "--pele-font-mono": "ui-monospace, 'SFMono-Regular', Menlo, Monaco, Consolas, monospace",
  },
};

function formatStyleAttrValue(value) {
  return String(value ?? "")
    .replace(/"/g, "'")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function applySvgTheme(svg, theme = "auto", { withBackground = false } = {}) {
  const preset = PELE_THEME_PRESETS[theme];
  if (!preset) return svg;
  const vars = Object.entries(preset)
    .map(([k, v]) => `${k}:${formatStyleAttrValue(v)}`)
    .join(";");
  const bgStyle = withBackground ? `;background:${formatStyleAttrValue(preset["--pele-bg"])}` : "";
  if (/<svg\b[^>]*\bstyle="([^"]*)"/i.test(svg)) {
    return svg.replace(
      /(<svg\b[^>]*\bstyle=")([^"]*)"/i,
      (_, prefix, existing) => `${prefix}${vars};${existing}${bgStyle}"`,
    );
  }
  return svg.replace(/<svg\b/i, `<svg style="${vars}${bgStyle}"`);
}

export function validateMermaid(source) {
  const trimmed = String(source ?? "").trim();
  if (!trimmed) {
    return {
      ok: false,
      error: "Mermaid source is empty. Provide valid Mermaid diagram syntax.",
    };
  }
  try {
    const rendered = peleRender(trimmed, { padding: 16 });
    return {
      ok: true,
      diagramType: rendered.type || rendered.mermaidType || "diagram",
      width: Math.round(rendered.width || 0),
      height: Math.round(rendered.height || 0),
    };
  } catch (err) {
    const label = err instanceof PeleError ? `PeleError (${err.code || "PARSE"})` : err?.name || "Error";
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `${label}: ${msg}`,
    };
  }
}

export function renderMermaidSvg(source, options = {}) {
  const trimmed = String(source ?? "").trim();
  if (!trimmed) {
    return {
      ok: false,
      error: "Mermaid source is empty. Provide valid Mermaid diagram syntax.",
    };
  }
  const theme = Object.prototype.hasOwnProperty.call(PELE_THEME_PRESETS, options.theme)
    ? options.theme
    : "auto";
  const padding = Number.isFinite(options.padding) ? options.padding : 16;
  const withBackground = Boolean(options.withBackground);

  try {
    const rendered = peleRender(trimmed, { padding });
    const svg = applySvgTheme(rendered.svg, theme, { withBackground });
    const flowchart = isFlowchart(trimmed);
    const nodes = flowchart ? parseFlowchartNodes(trimmed) : [];
    const pivotNode = flowchart ? getPivotNode(trimmed) : null;
    return {
      ok: true,
      svg,
      width: Math.round(rendered.width || 0),
      height: Math.round(rendered.height || 0),
      diagramType: rendered.type || rendered.mermaidType || "diagram",
      nodeCount: nodes.length,
      nodes,
      pivotNode,
      theme,
    };
  } catch (err) {
    const label = err instanceof PeleError ? `PeleError (${err.code || "PARSE"})` : err?.name || "Error";
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `${label}: ${msg}`,
    };
  }
}
