#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function resolveDataDir() {
  if (typeof process.env.PLUGIN_DATA === 'string' && process.env.PLUGIN_DATA.trim()) {
    return process.env.PLUGIN_DATA.trim();
  }
  const antigravityDir = join(homedir(), '.gemini/antigravity');
  const antigravityPluginData = join(antigravityDir, 'plugin_data/focus');
  if (existsSync(antigravityPluginData) || existsSync(antigravityDir)) {
    return antigravityPluginData;
  }
  return join(homedir(), '.gemini/config/plugin-data/focus');
}

function sanitizeConversationId(conversationId) {
  const cleaned = String(conversationId || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return null;
  }
  return cleaned;
}

function normalizeWorkspacePaths(value, fallback) {
  if (!Array.isArray(value)) {
    return Array.isArray(fallback) ? fallback : [];
  }
  return value.map((item) => String(item || '').trim()).filter(Boolean);
}

function pickString(next, prev = '') {
  return typeof next === 'string' && next.trim() ? next.trim() : prev;
}

const EVENT_TRANSITIONS = {
  SessionStart(prev, payload, now) {
    return {
      ...prev,
      runState: 'running',
      lastStartedAt: now,
      updatedAt: now,
    };
  },
  PreInvocation(prev, payload, now) {
    return {
      ...prev,
      runState: 'running',
      lastStartedAt: now,
      updatedAt: now,
    };
  },
  PostInvocation(prev, payload, now) {
    return {
      ...prev,
      runState: prev.runState || 'running',
      updatedAt: now,
    };
  },
  Stop(prev, payload, now) {
    return {
      ...prev,
      runState: 'wait',
      terminationReason: typeof payload.terminationReason === 'string' ? payload.terminationReason : '',
      lastNotifyAt: now,
      updatedAt: now,
    };
  },
};

function readExistingSnapshot(filePath) {
  if (!existsSync(filePath)) {
    return {};
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeJsonAtomic(filePath, payload) {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
  renameSync(tmpPath, filePath);
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

async function main() {
  try {
    const raw = (await readStdinText()).trim();
    if (!raw) {
      return;
    }
    const payload = JSON.parse(raw);
    if (!payload || typeof payload !== 'object') {
      return;
    }
    const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
    const safeId = sanitizeConversationId(conversationId);
    if (!safeId) {
      return;
    }

    const eventName = typeof payload.hookEventName === 'string' ? payload.hookEventName : '';
    const transition = EVENT_TRANSITIONS[eventName];
    if (!transition) {
      return;
    }

    const sessionsDir = join(resolveDataDir(), 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    const targetPath = join(sessionsDir, `${safeId}.json`);

    const prev = readExistingSnapshot(targetPath);
    const now = new Date().toISOString();
    const base = {
      ...prev,
      conversationId,
      cwd: pickString(payload.cwd, prev.cwd || ''),
      workspacePaths: normalizeWorkspacePaths(payload.workspacePaths, prev.workspacePaths),
      lastUserInput: pickString(payload.lastUserInput, prev.lastUserInput || ''),
      modelName: pickString(payload.modelName, prev.modelName || ''),
      transcriptPath: pickString(payload.transcriptPath, prev.transcriptPath || ''),
      artifactDirectoryPath: pickString(payload.artifactDirectoryPath, prev.artifactDirectoryPath || ''),
      lastEvent: eventName,
    };

    const next = transition(base, payload, now);
    writeJsonAtomic(targetPath, next);
  } catch {
    // Hooks must never block the agent loop on malformed input or transient I/O errors.
  } finally {
    process.stdout.write('{}\n');
  }
}

await main();
