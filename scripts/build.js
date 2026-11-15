// Bundles the PWA (the voice SDK and avatar are split out and loaded only when a call starts), and the
// avatar camera that computers inject into Google Meet.
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outdir = path.join(root, 'web', 'public', 'assets');
rmSync(outdir, { recursive: true, force: true });
await build({
  entryPoints: [path.join(root, 'web', 'src', 'main.js')],
  outdir,
  bundle: true,
  format: 'esm',
  splitting: true,
  minify: true,
  sourcemap: true,
  target: ['es2022'],
  logLevel: 'warning',
});
await build({
  entryPoints: [path.join(root, 'web', 'src', 'avatar-camera.js')],
  outfile: path.join(root, 'node-agent', 'assets', 'avatar-camera.js'),
  bundle: true,
  format: 'iife',
  minify: true,
  target: ['es2022'],
  logLevel: 'warning',
});
