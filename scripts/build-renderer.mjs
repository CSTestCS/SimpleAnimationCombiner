// Bundles the renderer (three.js + app code) into dist/ for Electron.
import { build } from 'esbuild';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
fs.mkdirSync(dist, { recursive: true });

await build({
  entryPoints: [path.join(root, 'src/renderer/app.js')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['chrome120'],
  outfile: path.join(dist, 'renderer.js'),
  sourcemap: false,
  minify: process.argv.includes('--minify'),
  logLevel: 'info',
});
for (const f of ['index.html', 'styles.css']) {
  fs.copyFileSync(path.join(root, 'src/renderer', f), path.join(dist, f));
}
console.log('Renderer built to dist/');
