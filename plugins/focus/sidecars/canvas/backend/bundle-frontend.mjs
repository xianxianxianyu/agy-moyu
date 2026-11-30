import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function stripEsmModuleSyntax(source) {
  return String(source || '')
    .replace(/^import\s+[\s\S]*?\s+from\s+['"]\/shared\/[^'"]+['"];?\s*$/gm, '')
    .replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gm, '');
}

export function buildClassicAppBundle(canvasDir) {
  const sharedDir = join(canvasDir, 'shared');
  const frontendDir = join(canvasDir, 'frontend');

  const files = [
    join(sharedDir, 'domain.mjs'),
    join(sharedDir, 'prompt-builder.mjs'),
    join(frontendDir, 'app.js'),
  ];

  const chunks = files.map((filePath) => stripEsmModuleSyntax(readFileSync(filePath, 'utf-8')));
  return `(function() {\n'use strict';\n${chunks.join('\n\n')}\n})();\n`;
}
