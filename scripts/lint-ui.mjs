#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const candidates = [
  path.join(ROOT, 'node_modules', '@wgq', 'workbench-ui', 'bin', 'workbench-ui-lint.mjs'),
];
// Allow sibling checkout only in local non-CI dev (or explicit WORKBENCH_UI_LOCAL=1).
if (process.env.WORKBENCH_UI_LOCAL === '1' || (!process.env.CI && process.env.WORKBENCH_UI_LOCAL !== '0')) {
  candidates.push(path.resolve(ROOT, '..', 'workbench-ui-kit', 'bin', 'workbench-ui-lint.mjs'));
}

const linter = candidates.find((p) => fs.existsSync(p));
if (!linter) {
  console.error('workbench-ui-lint not found. Install @wgq/workbench-ui or place workbench-ui-kit alongside this repo.');
  process.exit(1);
}

try {
  execFileSync(process.execPath, [linter, ...process.argv.slice(2)], {
    cwd: ROOT,
    stdio: 'inherit',
  });
} catch (err) {
  process.exit(typeof err.status === 'number' ? err.status : 1);
}
