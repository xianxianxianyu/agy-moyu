#!/usr/bin/env node
/**
 * Unified CLI updater entrypoint for agy-moyu (`moyu update` / `moyu check`).
 *
 * Usage:
 *   node scripts/update.mjs [--check] [--force] [--background] [--no-restart] [--json]
 *   node scripts/update.mjs auto <enable|disable|status|logs> [options]
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runUpdaterCli } from './lib/updater-cli.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

runUpdaterCli(process.argv.slice(2), { repoRoot })
  .then((code) => process.exit(code))
  .catch((err) => {
    console.log(
      JSON.stringify(
        {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          fix: 'moyu update auto status --json',
        },
        null,
        2
      )
    );
    process.exit(1);
  });
