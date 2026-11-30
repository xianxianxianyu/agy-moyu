/**
 * @fileoverview pstack Studio plugin updater bridge.
 * Delegates to the shared monorepo `packages/agy-updater` engine when running inside
 * `agy-moyu` (enabling unified suite update checks, shared 6h cache, and ff-only updates),
 * preserving exact API compatibility with Studio endpoints & tests.
 */

import {
  DEFAULT_CHECK_INTERVAL_MS,
  applyUpdate,
  checkForUpdate,
  compareSemver,
  dismissUpdate,
  getUpdateCachePath as sharedGetUpdateCachePath,
  inspectLocalRepo,
  parseGithubRepo,
} from '../../../../../packages/agy-updater/index.mjs';
import { getUserStudioDir } from './user-store.mjs';

export { DEFAULT_CHECK_INTERVAL_MS, compareSemver, parseGithubRepo };

export function getUpdateCachePath(overrideUserDir) {
  return sharedGetUpdateCachePath(getUserStudioDir(overrideUserDir));
}

export async function inspectLocalPluginRepo(pluginRoot) {
  return inspectLocalRepo(pluginRoot);
}

export async function checkForPluginUpdate({
  pluginRoot,
  userDir,
  force = false,
  intervalMs = DEFAULT_CHECK_INTERVAL_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const resolvedCacheDir = userDir ? getUserStudioDir(userDir) : undefined;
  return checkForUpdate({
    targetPath: pluginRoot,
    cacheDir: resolvedCacheDir,
    force,
    intervalMs,
    fetchImpl,
  });
}

export function dismissPluginUpdate({ target = '', userDir } = {}) {
  const resolvedCacheDir = userDir ? getUserStudioDir(userDir) : undefined;
  return dismissUpdate({ target, cacheDir: resolvedCacheDir });
}

export async function applyPluginUpdate({ pluginRoot, userDir } = {}) {
  const resolvedCacheDir = userDir ? getUserStudioDir(userDir) : undefined;
  return applyUpdate({ targetPath: pluginRoot, cacheDir: resolvedCacheDir });
}
