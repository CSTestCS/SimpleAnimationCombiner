// End-to-end UI test: launches the Electron app, imports files, adds layers,
// exports an FBX and saves screenshots to test/out/.
// Usage: xvfb-run -a node test/e2e-electron.mjs <fileA> <fileB>
import { createRequire } from 'module';
import path from 'path';
import fs from 'fs';
const require = createRequire(import.meta.url);
const { _electron: electron } = require('playwright');

const [fileA, fileB] = process.argv.slice(2).map((p) => path.resolve(p));
const out = path.resolve('test/out');
fs.mkdirSync(out, { recursive: true });
const exportPath = path.join(out, 'e2e_export.fbx');

const app = await electron.launch({ args: ['.', '--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'], executablePath: require('electron') });
const page = await app.firstWindow();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
await page.setViewportSize?.({ width: 1500, height: 920 });
await page.waitForSelector('#toolbar');

// Stub native dialogs in the main process.
await app.evaluate(({ dialog }, { fileA, fileB, exportPath }) => {
  const queue = [fileA, fileB];
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [queue.shift()] });
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: exportPath });
  dialog.showErrorBox = (t, m) => console.error('ERRORBOX', m);
}, { fileA, fileB, exportPath });

await page.click('#btnImportA');
await page.waitForFunction(() => window.__app.P.sources.A, null, { timeout: 60000 });
await page.waitForTimeout(500);
await page.screenshot({ path: path.join(out, 'shot1_imported_A.png') });
await page.click('#btnImportB');
await page.waitForFunction(() => window.__app.P.sources.B, null, { timeout: 60000 });

// Override layer on a bone, frames 20-90.
await page.evaluate(() => window.__app.setFrame(20));
await page.click('#btnAddOverride');
const info = await page.evaluate(() => {
  const { P } = window.__app;
  const L = P.layers[0];
  L.start = 20; L.end = 90; L.blendIn = 5; L.blendOut = 5;
  const skel = P.outSkel;
  const i = skel.bones.findIndex((b) => /LeftArm$/i.test(b.name)) >= 0 ? skel.bones.findIndex((b) => /LeftArm$/i.test(b.name)) : 3;
  window.__app.selectBone(i);
  P.touch(); window.__app.refreshAll();
  return { bone: skel.bones[i].name, frames: P.frameCount() };
});
await page.click('#layerProps button:has-text("+ Add")');
// Type a rotation into the first vector input (Z rotation of the bone card).
const rotZ = page.locator('#layerProps .bone-card input[data-field="rot"][data-c="2"]');
await rotZ.fill('-60');
await page.evaluate(() => window.__app.setFrame(50));
await page.waitForTimeout(300);
await page.screenshot({ path: path.join(out, 'shot2_override.png') });

// Splice: upper body from B for frames 100-160.
await page.evaluate(() => window.__app.setFrame(100));
await page.click('#btnAddSplice');
await page.click('#layerProps .presets button:has-text("Upper body")');
await page.evaluate(() => { const { P } = window.__app; const L = P.layers[1]; L.end = 160; L.timing = 'stretch'; P.touch(); window.__app.refreshAll(); window.__app.setFrame(130); });
await page.waitForTimeout(300);
await page.screenshot({ path: path.join(out, 'shot3_splice.png') });

// Export via the dialog.
await page.click('#btnExport');
await page.waitForSelector('#modal:not(.hidden)');
await page.screenshot({ path: path.join(out, 'shot4_export_dialog.png') });
await page.click('#modal .modal-actions button.primary');
await page.waitForFunction(() => /Exported/.test(document.getElementById('status').textContent), null, { timeout: 60000 });
const statusText = await page.textContent('#status');

// Switch output skeleton to B and take a screenshot.
await page.selectOption('#outputSkel', 'B');
await page.waitForTimeout(400);
await page.screenshot({ path: path.join(out, 'shot5_output_B.png') });

// Export on skeleton B too.
const exportPathB = path.join(out, 'e2e_export_B.fbx');
await app.evaluate(({ dialog }, p) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: p }); }, exportPathB);
await page.evaluate(() => window.__app.doExport({ skel: 'B', start: 0, end: window.__app.P.frameCount() - 1, take: 'Take 001', unit: window.__app.P.sources.B.unitScale, tscale: 1, mixamo: true }));

console.log(JSON.stringify({ info, statusText, exportBytes: fs.statSync(exportPath).size, errors }, null, 2));
await app.close();
