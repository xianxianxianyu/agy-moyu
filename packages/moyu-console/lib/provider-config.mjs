import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const PROVIDER_SPECS = [
  {
    id: "parallel",
    name: "Parallel",
    envVar: "PARALLEL_API_KEY",
    authHint: "Web 深度搜索与整页正文抽取（推荐配置，含免费额度）",
    docsUrl: "https://platform.parallel.ai",
  },
  {
    id: "exa",
    name: "Exa",
    envVar: "EXA_API_KEY",
    authHint: "语义检索论文、GitHub 与技术文档（推荐配置，含免费额度）",
    docsUrl: "https://dashboard.exa.ai/api-keys",
  },
  {
    id: "github",
    name: "GitHub",
    envVar: "GITHUB_TOKEN",
    authHint: "仓库核验与代码检索（未填 Token 时自动复用本机 gh CLI 凭据）",
    docsUrl: "https://github.com/settings/tokens",
  },
  {
    id: "alphaxiv",
    name: "alphaXiv",
    envVar: "ALPHAXIV_API_KEY",
    authHint: "arXiv 论文检索与页码引用精读（可选，提升学术召回质量）",
    docsUrl: "https://www.alphaxiv.org",
  },
];

const PROVIDER_MAP = new Map(PROVIDER_SPECS.map((spec) => [spec.id, spec]));

function makeHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export function resolveSecretsFile(explicitPath) {
  if (explicitPath && String(explicitPath).trim()) {
    const raw = String(explicitPath).trim();
    if (raw === "~") return os.homedir();
    if (raw.startsWith("~/")) return path.join(os.homedir(), raw.slice(2));
    return path.resolve(raw);
  }
  if (process.env.TOPIC_RESEARCH_KEYS && process.env.TOPIC_RESEARCH_KEYS.trim()) {
    return path.resolve(process.env.TOPIC_RESEARCH_KEYS.trim());
  }
  return path.join(os.homedir(), ".config", "secrets", "keys.env");
}

export function maskSecretValue(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.length >= 12) {
    return `${s.slice(0, 4)}••••${s.slice(-4)}`;
  }
  return "••••••";
}

export function parseSecretsEnv(content) {
  const values = new Map();
  if (!content) return values;
  for (const rawLine of String(content).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).replace(/^export\s+/, "").trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    } else if (val) {
      const hashIdx = val.indexOf(" #");
      if (hashIdx !== -1) val = val.slice(0, hashIdx).trim();
    }
    if (key && val) {
      values.set(key, val);
    }
  }
  return values;
}

async function readTextSafe(filePath) {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

async function checkGhAuth() {
  try {
    const { stdout } = await execFileAsync("gh", ["auth", "token"], { timeout: 2500 });
    return Boolean(String(stdout || "").trim());
  } catch {
    return false;
  }
}

function resolveProviderEntry(spec, fileValues, ghCliReady) {
  const envVal = String(process.env[spec.envVar] || "").trim();
  const fileVal = String(fileValues.get(spec.envVar) || "").trim();
  const activeVal = envVal || fileVal;

  let configured = Boolean(activeVal);
  let source = envVal ? "env" : fileVal ? "keys.env" : "none";
  let maskedHint = activeVal ? maskSecretValue(activeVal) : "";
  let mode = configured ? (spec.id === "github" ? "token" : "keyed") : spec.id === "alphaxiv" ? "optional" : "missing";
  let note = configured ? `已配置 (${maskedHint})` : `点击配置 ${spec.envVar}`;

  if (spec.id === "github" && !configured) {
    if (ghCliReady) {
      configured = true;
      source = "gh-cli";
      maskedHint = "gh CLI 已登录";
      mode = "gh-cli";
      note = "已复用本机 gh CLI 鉴权";
    } else {
      mode = "keyless";
      note = "未配置 Token（匿名访问受限）";
    }
  }

  return {
    id: spec.id,
    name: spec.name,
    envVar: spec.envVar,
    env: spec.envVar,
    configured,
    ready: configured,
    source,
    mode,
    maskedHint,
    authHint: spec.authHint,
    note,
    docsUrl: spec.docsUrl,
  };
}

export async function getProvidersStatus({ secretsFile } = {}) {
  const resolvedFile = resolveSecretsFile(secretsFile);
  const raw = await readTextSafe(resolvedFile);
  const fileValues = parseSecretsEnv(raw);

  const hasGhToken = Boolean(
    (process.env.GITHUB_TOKEN && process.env.GITHUB_TOKEN.trim()) || fileValues.get("GITHUB_TOKEN"),
  );
  const ghCliReady = hasGhToken ? true : await checkGhAuth();

  const providers = PROVIDER_SPECS.map((spec) => resolveProviderEntry(spec, fileValues, ghCliReady));
  return {
    secretsFileExists: existsSync(resolvedFile),
    secretsFilePath: resolvedFile,
    providers,
  };
}

function escapeDoubleQuotedEnv(val) {
  return String(val).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$");
}

function applySecretsEnvUpdate(existingText, envVar, nextValue, isClear) {
  const lineRe = new RegExp(`^\\s*(?:export\\s+)?${envVar}\\s*=.*$`);
  const rawLines = existingText ? String(existingText).split(/\r?\n/) : [];
  // Remove trailing empty lines so we normalize cleanly
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  if (isClear) {
    const filtered = rawLines.filter((line) => !lineRe.test(line));
    return filtered.length > 0 ? `${filtered.join("\n")}\n` : "";
  }

  const formatted = `export ${envVar}="${escapeDoubleQuotedEnv(nextValue)}"`;
  let replaced = false;
  const out = rawLines.map((line) => {
    if (!replaced && lineRe.test(line)) {
      replaced = true;
      return formatted;
    }
    return line;
  });

  if (!replaced) {
    if (out.length === 0) {
      out.push("# agy-moyu search provider keys (chmod 600, never commit to git)");
    }
    out.push(formatted);
  }
  return `${out.join("\n")}\n`;
}

export async function updateProviderConfig(providerId, body = {}, { secretsFile } = {}) {
  const spec = PROVIDER_MAP.get(String(providerId || "").trim().toLowerCase());
  if (!spec) {
    throw makeHttpError(400, `Unsupported provider "${providerId}". Allowed: parallel, exa, github, alphaxiv.`);
  }

  const isClear = body?.clear === true;
  const cleanValue = isClear ? "" : String(body?.value ?? "").replace(/[\r\n\0]/g, "").trim();
  if (!isClear && !cleanValue) {
    throw makeHttpError(400, `Missing API key value for ${spec.name}. Provide { value } or { clear: true }.`);
  }

  const targetFile = resolveSecretsFile(secretsFile);
  const parentDir = path.dirname(targetFile);
  await mkdir(parentDir, { recursive: true, mode: 0o700 });
  try {
    await chmod(parentDir, 0o700);
  } catch {
    // ignore if directory permissions cannot be tightened on exotic FS
  }

  const existing = (await readTextSafe(targetFile)) || "";
  const nextContent = applySecretsEnvUpdate(existing, spec.envVar, cleanValue, isClear);

  const tmpPath = `${targetFile}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, nextContent, { encoding: "utf8", mode: 0o600 });
  await chmod(tmpPath, 0o600);
  await rename(tmpPath, targetFile);
  await chmod(targetFile, 0o600);

  if (isClear) {
    delete process.env[spec.envVar];
  } else {
    process.env[spec.envVar] = cleanValue;
  }

  const status = await getProvidersStatus({ secretsFile: targetFile });
  const provider = status.providers.find((p) => p.id === spec.id);
  return { ok: true, provider };
}

function getEffectiveSecret(spec, fileValues) {
  const envVal = String(process.env[spec.envVar] || "").trim();
  if (envVal) return envVal;
  return String(fileValues.get(spec.envVar) || "").trim();
}

export async function testProviderConnectivity(providerId, { secretsFile } = {}) {
  const spec = PROVIDER_MAP.get(String(providerId || "").trim().toLowerCase());
  if (!spec) {
    throw makeHttpError(400, `Unsupported provider "${providerId}". Allowed: parallel, exa, github, alphaxiv.`);
  }

  const startedAt = Date.now();
  const targetFile = resolveSecretsFile(secretsFile);
  const fileValues = parseSecretsEnv(await readTextSafe(targetFile));
  const secret = getEffectiveSecret(spec, fileValues);

  if (!secret && spec.id === "github") {
    try {
      const { stdout, stderr } = await execFileAsync("gh", ["auth", "status"], { timeout: 5000 });
      const latencyMs = Date.now() - startedAt;
      const summaryLine = String(stdout || stderr || "")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => /logged in/i.test(s));
      return {
        ok: true,
        status: "gh-cli",
        latencyMs,
        message: summaryLine || "gh CLI 已完成鉴权，GitHub 检索可用。",
      };
    } catch {
      return {
        ok: false,
        status: "unconfigured",
        latencyMs: Date.now() - startedAt,
        message: "未配置 GITHUB_TOKEN，且本机 gh CLI 未登录。",
      };
    }
  }

  if (!secret) {
    return {
      ok: false,
      status: "unconfigured",
      latencyMs: 0,
      message: `尚未配置 ${spec.envVar}，请先保存密钥后再测试。`,
    };
  }

  const signal = AbortSignal.timeout(5000);

  try {
    let res;
    if (spec.id === "github") {
      res = await fetch("https://api.github.com/user", {
        method: "GET",
        headers: {
          Authorization: `Bearer ${secret}`,
          "User-Agent": "moyu-console",
          Accept: "application/vnd.github+json",
        },
        signal,
      });
    } else if (spec.id === "exa") {
      res = await fetch("https://api.exa.ai/search", {
        method: "POST",
        headers: {
          "x-api-key": secret,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query: "connectivity test", numResults: 1 }),
        signal,
      });
    } else if (spec.id === "parallel") {
      res = await fetch("https://api.parallel.ai/v1beta/search", {
        method: "POST",
        headers: {
          "x-api-key": secret,
          "parallel-beta": "search-extract-2025-10-10",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ objective: "connectivity check", search_queries: ["hello"], max_results: 1 }),
        signal,
      });
    } else {
      // alphaxiv
      res = await fetch("https://api.alphaxiv.org/v2/papers/search?q=attention&limit=1", {
        method: "GET",
        headers: {
          Authorization: `Bearer ${secret}`,
          Accept: "application/json",
        },
        signal,
      });
    }

    const latencyMs = Date.now() - startedAt;
    if (res.ok) {
      return {
        ok: true,
        status: res.status,
        latencyMs,
        message: `连通正常（HTTP ${res.status}，${latencyMs} ms）`,
      };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        status: res.status,
        latencyMs,
        message: `鉴权失败（HTTP ${res.status}），请检查 ${spec.envVar} 是否有效。`,
      };
    }
    if (res.status === 429) {
      return {
        ok: true,
        status: res.status,
        latencyMs,
        message: `密钥有效但触发限流（HTTP 429，${latencyMs} ms）`,
      };
    }
    return {
      ok: false,
      status: res.status,
      latencyMs,
      message: `服务端返回 HTTP ${res.status}（${latencyMs} ms）`,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const isTimeout = err?.name === "TimeoutError" || err?.name === "AbortError";
    return {
      ok: false,
      status: isTimeout ? "timeout" : "network_error",
      latencyMs,
      message: isTimeout
        ? `连接 ${spec.name} 超时（>5s），请检查网络或代理设置。`
        : `无法连接 ${spec.name}（网络异常，${latencyMs} ms）。`,
    };
  }
}
