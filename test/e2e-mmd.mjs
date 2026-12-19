// End-to-end MMD test: PMX/PMD model + VMD import, VMD-only import onto the
// loaded model, splicing a second animation, and FBX export.
// Usage: xvfb-run -a node test/e2e-mmd.mjs <model.pmx|pmd> <motion.vmd> <other animation (fbx/glb)>
import { createRequire } from 'module';
import path from 'path';
import fs from 'fs';
const require = createRequire(import.meta.url);
const { _electron: electron } = require('playwright');

const [model, motion, other] = process.argv.slice(2).map((p) => path.resolve(p));
const out = path.resolve('test/out');
fs.mkdirSync(out, { recursive: true });

const app = await electron.launch({ args: ['.', '--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'], executablePath: require('electron') });
const page = await app.firstWindow();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|404/.test(m.text())) errors.push(m.text()); });
await page.waitForSelector('#toolbar');

// Each showOpenDialog call returns the next list of paths.
const setDialogs = (queue, savePath) => app.evaluate(({ dialog }, { queue, savePath }) => {
  dialog.showOpenDialog = async () => { const next = queue.shift() || []; return { canceled: !next.length, filePaths: next }; };
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: savePath });
  dialog.showErrorBox = (t, m) => console.error('ERRORBOX', m);
}, { queue, savePath });
const statusText = () => page.textContent('#status');
const result = {};

// 1) Model + motion selected together as A.
await setDialogs([[model, motion]], path.join(out, 'mmd_A.fbx'));
await page.click('#btnImportA');
await page.waitForFunction(() => window.__app.P.sources.A && window.__app.P.sources.A.clips.length === 1, null, { timeout: 60000 });
result.afterModel = await statusText();
await page.evaluate(() => window.__app.setFrame(600));
await page.waitForTimeout(400);
await page.screenshot({ path: path.join(out, 'mmd1_model_motion.png') });

// 2) VMD alone onto the loaded MMD model: adds a second clip.
await setDialogs([[motion]], '');
await page.click('#btnImportA');
await page.waitForFunction(() => window.__app.P.sources.A.clips.length === 2, null, { timeout: 60000 });
result.afterVmdOnly = await statusText();

// 3) Other animation as B, splice its upper body into the MMD dance.
await setDialogs([[other]], '');
await page.click('#btnImportB');
await page.waitForFunction(() => window.__app.P.sources.B, null, { timeout: 60000 });
result.mapping = await page.evaluate(() => {
  const { P } = window.__app;
  return { mapped: Object.keys(P.mapAB).length, of: P.sources.A.skeleton.count, mode: P.resolvedRetargetMode(), sample: Object.entries(P.mapAB).slice(0, 8) };
});
await page.evaluate(() => window.__app.setFrame(300));
await page.click('#btnAddSplice');
await page.click('#layerProps .presets button:has-text("Upper body")');
await page.evaluate(() => window.__app.setFrame(340));
await page.waitForTimeout(400);
await page.screenshot({ path: path.join(out, 'mmd2_splice.png') });

// 4) Export on the MMD skeleton (A) and on B.
await setDialogs([], path.join(out, 'mmd_A.fbx'));
await page.evaluate(() => window.__app.doExport({ skel: 'A', start: 0, end: 400, take: 'Take 001', unit: window.__app.P.sources.A.unitScale, tscale: 1, mixamo: true }));
result.exportA = await statusText();
await setDialogs([], path.join(out, 'mmd_B.fbx'));
await page.evaluate(() => window.__app.doExport({ skel: 'B', start: 0, end: 400, take: 'Take 001', unit: window.__app.P.sources.B.unitScale, tscale: 1, mixamo: true }));
result.exportB = await statusText();
await page.selectOption('#outputSkel', 'B');
await page.evaluate(() => window.__app.setFrame(200));
await page.waitForTimeout(400);
await page.screenshot({ path: path.join(out, 'mmd3_on_B.png') });

// 5) VMD alone as B: plays on the built-in standard MMD rig, no model prompt.
await page.selectOption('#outputSkel', 'A');
await setDialogs([[motion]], path.join(out, 'vmd_only_B.fbx'));
await page.click('#btnImportB');
await page.waitForFunction(() => window.__app.P.sources.B && window.__app.P.sources.B.standardRig, null, { timeout: 60000 });
result.vmdOnly = await statusText();
await page.selectOption('#outputSkel', 'B');
await page.evaluate(() => window.__app.setFrame(600));
await page.waitForTimeout(400);
await page.screenshot({ path: path.join(out, 'mmd4_vmd_only.png') });
await page.evaluate(() => window.__app.doExport({ skel: 'B', start: 0, end: 300, take: 'Take 001', unit: 8, tscale: 1, mixamo: true }));
result.exportVmdOnly = await statusText();

result.errors = errors;
console.log(JSON.stringify(result, null, 2));
await app.close();
