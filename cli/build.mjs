// Bundles the CLI into one file, dist/brain.mjs. Written to a temp file and renamed, so a concurrent
// build or a test reading the bundle never sees a half-written file.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { build } from 'esbuild';

const root = import.meta.dirname;
const out = path.join(root, 'dist', 'brain.mjs');
const result = await build({
  entryPoints: [path.join(root, 'src', 'index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  banner: { js: '#!/usr/bin/env node' },
  outfile: out,
  write: false,
  logLevel: 'warning',
});
fs.mkdirSync(path.dirname(out), { recursive: true });
const tmp = `${out}.${process.pid}.tmp`;
fs.writeFileSync(tmp, result.outputFiles[0].contents, { mode: 0o755 });
fs.renameSync(tmp, out);
