import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONSOLE_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(CONSOLE_ROOT, "..", "..");

export const THEME_PRESETS = {
  paper: {
    "--pele-bg": "#ffffff",
    "--pele-fg": "#111827",
    "--pele-muted": "#64748b",
    "--pele-line": "#475569",
    "--pele-surface": "#f8fafc",
    "--pele-surface-alt": "#f1f5f9",
    "--pele-border": "#cbd5e1",
    "--pele-accent": "#2563eb",
    "--pele-radius": "10px",
    "--pele-font":
      "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Inter', 'PingFang SC', 'Noto Sans CJK SC', sans-serif",
    "--pele-font-mono": "ui-monospace, 'SFMono-Regular', Menlo, Monaco, Consolas, monospace",
  },
  dark: {
    "--pele-bg": "#0f1117",
    "--pele-fg": "#f1f5f9",
    "--pele-muted": "#94a3b8",
    "--pele-line": "#7c8ea8",
    "--pele-surface": "#161b26",
    "--pele-surface-alt": "#1f2636",
    "--pele-border": "#334155",
    "--pele-accent": "#60a5fa",
    "--pele-radius": "10px",
    "--pele-font":
      "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Inter', 'PingFang SC', 'Noto Sans CJK SC', sans-serif",
    "--pele-font-mono": "ui-monospace, 'SFMono-Regular', Menlo, Monaco, Consolas, monospace",
  },
  obsidian: {
    "--pele-bg": "#15151a",
    "--pele-fg": "#ececf1",
    "--pele-muted": "#9ca3af",
    "--pele-line": "#94a3b8",
    "--pele-surface": "#1f1f27",
    "--pele-surface-alt": "#292935",
    "--pele-border": "#3f3f52",
    "--pele-accent": "#8b5cf6",
    "--pele-radius": "10px",
    "--pele-font":
      "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Inter', 'PingFang SC', 'Noto Sans CJK SC', sans-serif",
    "--pele-font-mono": "ui-monospace, 'SFMono-Regular', Menlo, Monaco, Consolas, monospace",
  },
};

let peleModulePromise = null;

async function loadPele() {
  if (!peleModulePromise) {
    peleModulePromise = (async () => {
      const candidates = [
        path.join(REPO_ROOT, "plugins", "pele", "node_modules", "pele", "dist", "pele.js"),
        path.join(CONSOLE_ROOT, "vendor", "pele.mjs"),
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          return import(pathToFileURL(candidate).href);
        }
      }
      return import("pele");
    })();
  }
  return peleModulePromise;
}

function normalizeTheme(theme) {
  const key = String(theme || "paper").trim().toLowerCase();
  return THEME_PRESETS[key] ? key : "paper";
}

function formatCssAttrValue(value) {
  return String(value ?? "")
    .replace(/"/g, "'")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function injectThemeStyle(svg, themeKey) {
  const vars = THEME_PRESETS[themeKey] || THEME_PRESETS.paper;
  // Convert double quotes to single quotes so style="..." attribute is never prematurely terminated
  const cssPairs = Object.entries(vars)
    .map(([k, v]) => `${k}:${formatCssAttrValue(v)}`)
    .join(";");

  return svg.replace(/<svg\b([^>]*)>/i, (full, attrs) => {
    const withThemeAttr = attrs.includes("data-pele-theme=")
      ? attrs
      : `${attrs} data-pele-theme="${themeKey}"`;
    if (/style\s*=\s*"/i.test(withThemeAttr)) {
      return `<svg${withThemeAttr.replace(/style\s*=\s*"([^"]*)"/i, (_, existing) => {
        return `style="${cssPairs};${existing}"`;
      })}>`;
    }
    return `<svg${withThemeAttr} style="${cssPairs}">`;
  });
}

export async function validateMermaid(source) {
  const trimmed = String(source ?? "").trim();
  if (!trimmed) {
    return {
      ok: false,
      error: "Mermaid source is empty. Provide valid Mermaid diagram syntax.",
    };
  }
  const { PeleError, render } = await loadPele();
  try {
    const rendered = render(trimmed, { padding: 20 });
    return {
      ok: true,
      diagramType: rendered.type || rendered.mermaidType || "diagram",
      width: Math.round(rendered.width || 0),
      height: Math.round(rendered.height || 0),
    };
  } catch (err) {
    const label =
      PeleError && err instanceof PeleError
        ? `PeleError (${err.code || "PARSE"})`
        : err?.name || "SyntaxError";
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `${label}: ${msg}`,
    };
  }
}

export async function renderMermaidSvg(source, options = {}) {
  const trimmed = String(source ?? "").trim();
  if (!trimmed) {
    throw new Error("Mermaid source is empty.");
  }
  const themeKey = normalizeTheme(options.theme);
  const padding = Number.isFinite(options.padding) ? options.padding : 24;
  const vars = THEME_PRESETS[themeKey];
  const { render } = await loadPele();
  const rendered = render(trimmed, {
    padding,
    fontFamily: vars["--pele-font"],
    fontFamilyMono: vars["--pele-font-mono"],
  });
  return {
    svg: injectThemeStyle(rendered.svg, themeKey),
    width: Math.round(rendered.width || 0),
    height: Math.round(rendered.height || 0),
    diagramType: rendered.type || rendered.mermaidType || "flowchart",
    theme: themeKey,
  };
}
