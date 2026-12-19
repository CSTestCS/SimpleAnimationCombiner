// Main UI controller for Simple Animation Combiner.

import * as THREE from 'three';
import {
  importSource, importMmdSource, importVmdSource, addMmdMotion, isMmdModel, isMmdMotion, SUPPORTED_EXTENSIONS,
} from '../core/importer.js';
import {
  Project, makeOverrideLayer, makeOverrideBone, makeSpliceLayer, layerWeight, spliceSourceFrame,
} from '../core/engine.js';
import { STRIDE, samplePose } from '../core/skeleton.js';
import { normalizeBoneName } from '../core/retarget.js';
import { exportSkeletonFbx } from '../core/exporter.js';
import { Viewport } from './viewport.js';
import { Timeline } from './timeline.js';

// ---------------------------------------------------------------------------
// Platform bridge (Electron preload). A browser fallback keeps the UI usable
// when the page is opened outside Electron.
const api = window.sac || {
  openModel: async () => (await pickFilesInBrowser(null, false))[0] || null,
  openFiles: (title, extensions, multi) => pickFilesInBrowser(extensions, multi),
  readModel: async () => { throw new Error('Not available in the browser'); },
  saveFile: async (name, data) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([data]));
    a.download = name; a.click();
    return name;
  },
  openJson: async () => null,
  showError: async (m) => alert(m),
  pathForFile: () => '',
  onMenu: () => {},
};

function pickFilesInBrowser(extensions, multi) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = !!multi;
    input.accept = (extensions || SUPPORTED_EXTENSIONS).map((e) => `.${e}`).join(',');
    input.onchange = async () => {
      const out = [];
      for (const f of input.files) out.push({ name: f.name, data: new Uint8Array(await f.arrayBuffer()), dir: '', path: '' });
      resolve(out);
    };
    input.click();
  });
}

// ---------------------------------------------------------------------------
// DOM helpers

const $ = (id) => document.getElementById(id);
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'checked' || k === 'value' || k === 'disabled' || k === 'selected') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
  return el;
}
const fmt = (v, d = 2) => (Math.abs(v) < 1e-9 ? 0 : Number(v.toFixed(d)));
const isTyping = (e) => ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName) && e.target.type !== 'checkbox';

// ---------------------------------------------------------------------------
// State

const P = new Project();
const state = {
  frame: 0,
  playing: false,
  selectedLayerId: null,
  selectedBone: -1,
  gizmoMode: 'rotate',
  showGhost: true,
  boneFilter: '',
};
let poseBuf = null;
let ghostBuf = null;

/** Stand-in used when WebGL is unavailable: editing and export still work. */
function makeNullViewport(err) {
  const note = h('div', { class: 'hint warn', style: 'position:absolute;bottom:40px;left:12px;right:12px' },
    `3D preview unavailable (WebGL could not start: ${err.message}). Editing and export still work. Updating your graphics driver usually fixes this.`);
  $('viewport').appendChild(note);
  const noop = () => {};
  return {
    slots: { main: null, ghost: null }, showMesh: true, showSkeleton: true,
    setSlot(slot, source) { this.slots[slot] = source ? { source } : null; },
    applyVisibility: noop, updateOverlays: noop, setHighlights: noop, attachGizmo: noop, frame: noop,
  };
}
let viewport;
try { viewport = new Viewport($('viewport')); } catch (e) { console.error(e); viewport = makeNullViewport(e); }
const timeline = new Timeline($('timeline'), {
  getState: () => ({ project: P, frame: state.frame, selectedLayerId: state.selectedLayerId }),
  setFrame: (f) => setFrame(f),
  selectLayer: (id) => selectLayer(id),
  beginLayerEdit: () => pushUndo(),
  layerEdited: () => { P.touch(); updatePose(); refreshLayerList(); syncRangeInputs(); },
  layerEditDone: () => refreshLayerProps(),
});

function status(msg, isError = false) {
  const el = $('status');
  el.textContent = msg;
  el.classList.toggle('error', isError);
}

const selectedLayer = () => P.layers.find((L) => L.id === state.selectedLayerId) || null;

// ---------------------------------------------------------------------------
// Undo / redo (snapshots of the editable project state)

const undoStack = [];
const redoStack = [];
let lastUndoKey = null;
let lastUndoTime = 0;

function snapshot() {
  return JSON.stringify({
    layers: P.layers, mapManual: P.mapManual, retargetMode: P.retargetMode, output: P.output, fps: P.fps,
    clipA: P.sources.A ? P.sources.A.clipIndex : -1, clipB: P.sources.B ? P.sources.B.clipIndex : -1,
  });
}
function restore(json) {
  const o = JSON.parse(json);
  P.layers = o.layers; P.mapManual = o.mapManual; P.retargetMode = o.retargetMode;
  P.output = o.output; P.fps = o.fps;
  if (P.sources.A && o.clipA >= 0) P.sources.A.clipIndex = o.clipA;
  if (P.sources.B && o.clipB >= 0) P.sources.B.clipIndex = o.clipB;
  P.touchMapping();
  if (!selectedLayer()) state.selectedLayerId = null;
  refreshAll();
}
/** Record the state before a change. Rapid repeats with the same key merge into one step. */
function pushUndo(key = null) {
  const now = performance.now();
  if (key && key === lastUndoKey && now - lastUndoTime < 1000) { lastUndoTime = now; return; }
  lastUndoKey = key; lastUndoTime = now;
  undoStack.push(snapshot());
  if (undoStack.length > 200) undoStack.shift();
  redoStack.length = 0;
}
function undo() {
  if (!undoStack.length) return status('Nothing to undo.');
  redoStack.push(snapshot()); restore(undoStack.pop()); lastUndoKey = null; status('Undo.');
}
function redo() {
  if (!redoStack.length) return status('Nothing to redo.');
  undoStack.push(snapshot()); restore(redoStack.pop()); lastUndoKey = null; status('Redo.');
}

// ---------------------------------------------------------------------------
// Importing

function toArrayBuffer(data) {
  if (data instanceof ArrayBuffer) return data;
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
}

const resourcePathFor = (file) => (file.dir ? `sac://res/${encodeURIComponent(file.dir)}/` : '');

/** Put a freshly imported source into slot A or B and refresh everything. */
function installSource(id, src, label, warnings = []) {
  const first = !P.sources.A;
  P.setSource(id, src);
  if (id === 'B') {
    const n = src.frameCount(P.fps);
    for (const L of P.layers) if (L.type === 'splice') { L.srcEnd = Math.min(L.srcEnd, n - 1); L.srcStart = Math.min(L.srcStart, L.srcEnd); }
  }
  undoStack.length = 0; redoStack.length = 0;
  state.selectedBone = -1;
  refreshAll();
  if (first || id === 'B') setTimeout(() => viewport.frame(), 0);
  const clipInfo = src.clips.length ? `${src.clips.length} clip(s), ${src.frameCount(P.fps)} frames @ ${P.fps} fps` : 'no animation clips (rest pose only)';
  const warn = warnings.length ? ` Skipped: ${warnings.join(' ')}` : '';
  status(`Loaded ${label} as ${id}: ${src.skeleton.count} bones, ${clipInfo}${src.meshCount ? `, ${src.meshCount} mesh(es)` : ''}.${warn}`, warnings.length > 0);
}

function importFailed(name, e) {
  console.error(e);
  status(`Could not import ${name}: ${e.message}`, true);
  api.showError(`Could not import ${name}:\n\n${e.message}`);
}

async function importFile(id, file) {
  if (!file) return;
  if (isMmdModel(file.name) || isMmdMotion(file.name)) return importFiles(id, [file]);
  if (id === 'B' && !P.sources.A) id = 'A';
  status(`Loading ${file.name}…`);
  try {
    const src = await importSource(id, toArrayBuffer(file.data), file.name, resourcePathFor(file));
    src.path = file.path || '';
    installSource(id, src, file.name);
  } catch (e) { importFailed(file.name, e); }
}

/** Import an MMD model (PMX/PMD) with zero or more VMD motions; each motion becomes a clip. */
async function importMmd(id, model, motions) {
  if (id === 'B' && !P.sources.A) id = 'A';
  status(`Loading ${model.name}${motions.length ? ` + ${motions.map((m) => m.name).join(', ')}` : ''}…`);
  try {
    const { source, warnings } = importMmdSource(id, toArrayBuffer(model.data), model.name, resourcePathFor(model),
      motions.map((m) => ({ name: m.name, buffer: toArrayBuffer(m.data), path: m.path || '' })));
    source.path = model.path || '';
    installSource(id, source, motions.length ? `${model.name} + ${motions.length} VMD` : model.name, warnings);
    if (!source.clips.length) {
      status(`Loaded ${model.name} (${id}) without motion${warnings.length ? ` — ${warnings.join(' ')}` : ''}. Import a VMD file onto it to add a motion clip.`, warnings.length > 0);
    }
  } catch (e) { importFailed(model.name, e); }
}

/** Add VMD motions as extra clips to the MMD model already in slot `id`. */
function addMotions(id, motions) {
  const src = P.sources[id];
  const errors = [];
  let added = 0;
  pushUndo();
  for (const m of motions) {
    try { addMmdMotion(src, toArrayBuffer(m.data), m.name, m.path || ''); added++; } catch (e) { errors.push(e.message); }
  }
  P.touch();
  refreshAll();
  if (added) status(`Added ${added} VMD motion(s) to ${src.fileName} (${id}); now playing "${src.clip.name}". Switch clips in the toolbar.${errors.length ? ` Skipped: ${errors.join(' ')}` : ''}`, errors.length > 0);
  else { status(errors.join(' '), true); api.showError(errors.join('\n')); }
}

/**
 * Import one or more picked/dropped files into slot `id`.
 * MMD needs a model for its motions: whichever half is missing is asked for.
 */
async function importFiles(id, files) {
  if (!files || !files.length) return;
  const models = files.filter((f) => isMmdModel(f.name));
  const motions = files.filter((f) => isMmdMotion(f.name));
  const others = files.filter((f) => !isMmdModel(f.name) && !isMmdMotion(f.name));
  if (others.length) {
    if (files.length > 1) status(`Several files were chosen; importing ${others[0].name}.`);
    return importFile(id, others[0]);
  }
  if (models.length) {
    let mot = motions;
    if (!mot.length && api.openFiles) {
      mot = await api.openFiles(`VMD motion(s) for ${models[0].name} (Cancel = load model without motion)`, ['vmd'], true);
    }
    return importMmd(id, models[0], mot || []);
  }
  if (id === 'B' && !P.sources.A) id = 'A';
  if (P.sources[id] && P.sources[id].isMMD) return addMotions(id, motions);
  return importVmdOnly(id, motions);
}

/** VMD motion(s) without a model: play them on the built-in standard MMD rig. */
function importVmdOnly(id, motions) {
  if (id === 'B' && !P.sources.A) id = 'A';
  status(`Loading ${motions.map((m) => m.name).join(', ')}…`);
  try {
    const { source, warnings, ignoredBones } = importVmdSource(id,
      motions.map((m) => ({ name: m.name, buffer: toArrayBuffer(m.data), path: m.path || '' })));
    installSource(id, source, `${source.fileName} (standard MMD rig)`, warnings);
    const ignored = ignoredBones.length
      ? ` ${ignoredBones.length} model-specific bone(s) in the motion were ignored (e.g. ${ignoredBones.slice(0, 4).join(', ')}).`
      : '';
    status(`Loaded ${source.fileName} as ${id} on the built-in standard MMD rig: ${source.clips.length} clip(s), ${source.frameCount(P.fps)} frames.${ignored}${warnings.length ? ` Skipped: ${warnings.join(' ')}` : ''} For the exact original look, import the PMX/PMD model together with the VMD.`, warnings.length > 0);
  } catch (e) { importFailed(motions[0].name, e); }
}

async function importDialog(id) {
  const title = id === 'A' ? 'Import primary animation (A)' : 'Import secondary animation (B)';
  if (api.openFiles) {
    const files = await api.openFiles(`${title} — MMD: a VMD alone, or a PMX/PMD model plus its VMD(s)`, null, true);
    if (files.length) await importFiles(id, files);
  } else {
    const file = await api.openModel(title);
    if (file) await importFile(id, file);
  }
}

// Drag & drop: left half = A, right half = B.
(function setupDrop() {
  const zones = $('dropZones');
  const vp = $('viewport');
  let depth = 0;
  const target = (e) => {
    const r = vp.getBoundingClientRect();
    return e.clientX - r.left < r.width / 2 ? 'A' : 'B';
  };
  window.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; zones.classList.add('active'); });
  window.addEventListener('dragleave', (e) => { e.preventDefault(); if (--depth <= 0) { depth = 0; zones.classList.remove('active'); } });
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    const t = target(e);
    zones.querySelectorAll('div').forEach((d) => d.classList.toggle('hover', d.dataset.target === t));
  });
  window.addEventListener('drop', async (e) => {
    e.preventDefault(); depth = 0; zones.classList.remove('active');
    const dropped = [...e.dataTransfer.files];
    if (!dropped.length) return;
    const id = target(e);
    const files = [];
    for (const f of dropped) {
      const p = api.pathForFile(f);
      let file = null;
      if (p) { try { file = await api.readModel(p); } catch (err) { file = null; } }
      files.push(file || { name: f.name, data: new Uint8Array(await f.arrayBuffer()), dir: '', path: '' });
    }
    await importFiles(id, files);
  });
})();

// ---------------------------------------------------------------------------
// Pose update / playback

function setFrame(f) {
  const total = P.frameCount();
  state.frame = Math.max(0, Math.min(total - 1, Math.round(f)));
  updatePose();
}

function updatePose() {
  const skel = P.outSkel;
  const total = P.frameCount();
  if (state.frame > total - 1) state.frame = total - 1;
  $('frameInput').value = state.frame;
  $('frameTotal').textContent = `/ ${total - 1}`;
  if (skel) {
    if (!poseBuf || poseBuf.length !== skel.count * STRIDE) poseBuf = new Float32Array(skel.count * STRIDE);
    P.evaluate(state.frame, poseBuf);
    skel.applyPose(poseBuf);
    const ghost = ghostSource();
    if (ghost) {
      let gf = state.frame;
      const L = selectedLayer();
      if (ghost.id === 'B' && L && L.type === 'splice') gf = spliceSourceFrame(L, Math.max(L.start, Math.min(L.end, state.frame)));
      const baked = ghost.baked(P.fps);
      gf = Math.min(gf, baked.frames - 1);
      if (!ghostBuf || ghostBuf.length !== ghost.skeleton.count * STRIDE) ghostBuf = new Float32Array(ghost.skeleton.count * STRIDE);
      ghost.skeleton.applyPose(samplePose(baked, gf, ghostBuf));
      $('ghostLabel').textContent = `Right: ${ghost.id} (${ghost.fileName}) frame ${fmt(gf, 1)}${ghost.id === 'B' && L && L.type === 'splice' ? ` — source of "${L.name}"` : ''}`;
    } else {
      $('ghostLabel').textContent = '';
    }
    viewport.updateOverlays();
    updateHighlights();
    updateGizmo();
  }
  timeline.draw();
}

function ghostSource() {
  if (!state.showGhost) return null;
  const other = P.otherId(P.output);
  return P.sources[other] || null;
}

let lastTick = 0;
let frameAcc = 0;
function tick(t) {
  if (!state.playing) return;
  const dt = Math.min(0.25, (t - lastTick) / 1000);
  lastTick = t;
  frameAcc += dt * P.fps * parseFloat($('playSpeed').value);
  if (frameAcc >= 1) {
    const steps = Math.floor(frameAcc);
    frameAcc -= steps;
    const total = P.frameCount();
    let f = state.frame + steps;
    if (f > total - 1) {
      if ($('loopPlay').checked) f %= total;
      else { f = total - 1; setPlaying(false); }
    }
    setFrame(f);
  }
  requestAnimationFrame(tick);
}
function setPlaying(on) {
  if (on && !P.outSkel) return;
  state.playing = on;
  $('btnPlay').textContent = on ? '❚❚' : '▶';
  if (on) { lastTick = performance.now(); frameAcc = 0; requestAnimationFrame(tick); }
}

// ---------------------------------------------------------------------------
// Viewport / gizmo

function refreshViewportSources() {
  const main = P.outSource || null;
  const ghost = ghostSource();
  const cur = viewport.slots;
  if ((cur.main && cur.main.source) !== main || (cur.ghost && cur.ghost.source) !== ghost) {
    viewport.setSlot('main', null);
    viewport.setSlot('ghost', null);
    if (main) viewport.setSlot('main', main, 0);
    if (ghost) viewport.setSlot('ghost', ghost, 1.6);
  }
  $('emptyHint').classList.toggle('hidden', !!main);
}

function updateHighlights() {
  const map = new Map();
  const L = selectedLayer();
  if (L && P.outSkel) {
    if (L.type === 'override') for (const name of Object.keys(L.bones)) { const i = P.resolveBone(name); if (i >= 0) map.set(i, 0x66bb6a); }
    else for (const name of L.bones) { const i = P.resolveBone(name); if (i >= 0) map.set(i, 0xffa726); }
  }
  if (state.selectedBone >= 0) map.set(state.selectedBone, 0xffeb3b);
  viewport.setHighlights(map);
}

function updateGizmo() {
  const L = selectedLayer();
  const skel = P.outSkel;
  if (skel && L && L.type === 'override' && state.selectedBone >= 0 && state.selectedBone < skel.count) {
    viewport.attachGizmo(skel.bones[state.selectedBone].object, state.gizmoMode);
  } else {
    viewport.attachGizmo(null);
  }
}

function quatPow(q, t) {
  const r = q.clone();
  if (r.w < 0) r.set(-r.x, -r.y, -r.z, -r.w);
  const angle = 2 * Math.acos(Math.min(1, r.w));
  const s = Math.sqrt(Math.max(0, 1 - r.w * r.w));
  if (s < 1e-8) return new THREE.Quaternion();
  const axis = new THREE.Vector3(r.x / s, r.y / s, r.z / s);
  return new THREE.Quaternion().setFromAxisAngle(axis, angle * t);
}

/** Key under which a bone is stored in an override layer (may be the other skeleton's name). */
function overrideKeyFor(L, boneIndex) {
  for (const name of Object.keys(L.bones)) if (P.resolveBone(name) === boneIndex) return name;
  return null;
}

viewport.onGizmoDrag = (dragging) => { if (dragging) pushUndo(); };
viewport.onGizmoChange = () => {
  const L = selectedLayer();
  const skel = P.outSkel;
  const i = state.selectedBone;
  if (!L || L.type !== 'override' || !skel || i < 0) return;
  const w = layerWeight(L, state.frame);
  if (w < 1e-3) {
    status(`Move the playhead inside "${L.name}" (frames ${L.start}–${L.end}, outside the blend ramps) to pose with the gizmo.`, true);
    updatePose();
    return;
  }
  const obj = skel.bones[i].object;
  const before = P.evaluate(state.frame, new Float32Array(skel.count * STRIDE), P.layers.indexOf(L));
  const k = i * STRIDE;
  const qB = new THREE.Quaternion(before[k + 3], before[k + 4], before[k + 5], before[k + 6]);
  const pB = new THREE.Vector3(before[k], before[k + 1], before[k + 2]);
  const sB = new THREE.Vector3(before[k + 7], before[k + 8], before[k + 9]);
  let key = overrideKeyFor(L, i);
  if (!key) { key = skel.bones[i].name; L.bones[key] = makeOverrideBone(L.mode, before, i); L.bones[key].useRot = false; L.bones[key].usePos = false; L.bones[key].useScale = false; refreshLayerProps(); }
  const o = L.bones[key];
  const mode = state.gizmoMode;
  if (mode === 'rotate') {
    const delta = quatPow(qB.clone().invert().multiply(obj.quaternion), 1 / w);
    const q = L.mode === 'absolute' ? qB.clone().multiply(delta) : delta;
    const e = new THREE.Euler().setFromQuaternion(q);
    o.rot = [e.x, e.y, e.z].map((v) => fmt(THREE.MathUtils.radToDeg(v), 3));
    o.useRot = true;
  } else if (mode === 'translate') {
    const d = obj.position.clone().sub(pB).divideScalar(w);
    o.pos = (L.mode === 'absolute' ? pB.clone().add(d) : d).toArray().map((v) => fmt(v, 4));
    o.usePos = true;
  } else {
    const s = obj.scale.clone();
    const ratio = new THREE.Vector3(s.x / sB.x, s.y / sB.y, s.z / sB.z);
    const r = new THREE.Vector3(1 + (ratio.x - 1) / w, 1 + (ratio.y - 1) / w, 1 + (ratio.z - 1) / w);
    o.scale = (L.mode === 'absolute' ? new THREE.Vector3(sB.x * r.x, sB.y * r.y, sB.z * r.z) : r).toArray().map((v) => fmt(v, 4));
    o.useScale = true;
  }
  P.touch();
  syncOverrideInputs();
  updatePose();
  refreshBoneTreeMarks();
};

viewport.onPick = (i) => { if (i >= 0) selectBone(i); };

// ---------------------------------------------------------------------------
// Toolbar

function refreshToolbar() {
  for (const id of ['A', 'B']) {
    const sel = $(`clip${id}`);
    const src = P.sources[id];
    sel.innerHTML = '';
    if (!src) { sel.appendChild(h('option', {}, '(no file)')); sel.disabled = true; continue; }
    sel.disabled = src.clips.length < 2;
    if (!src.clips.length) sel.appendChild(h('option', {}, '(rest pose)'));
    src.clips.forEach((c, i) => sel.appendChild(h('option', { value: i, selected: i === src.clipIndex }, `${c.name} (${fmt(c.duration, 2)}s)`)));
    sel.title = `${src.fileName}`;
    $(`btnImport${id}`).textContent = src.fileName.length > 22 ? `${src.fileName.slice(0, 20)}…` : src.fileName;
    $(`btnImport${id}`).title = `${src.fileName} — click to import a different file`;
  }
  $('fps').value = P.fps;
  const out = $('outputSkel');
  out.value = P.output;
  out.querySelector('option[value=B]').disabled = !P.sources.B;
  out.querySelector('option[value=A]').textContent = P.sources.A ? `A: ${P.sources.A.fileName}` : 'A';
  out.querySelector('option[value=B]').textContent = P.sources.B ? `B: ${P.sources.B.fileName}` : 'B';
  $('btnMapping').disabled = !(P.sources.A && P.sources.B);
  $('btnSwap').disabled = !(P.sources.A && P.sources.B);
  $('btnExport').disabled = !P.sources.A;
  $('btnAddSplice').disabled = !(P.sources.A && P.sources.B);
  $('btnAddOverride').disabled = !P.sources.A;
}

$('btnImportA').onclick = () => importDialog('A');
$('btnImportB').onclick = () => importDialog('B');
for (const id of ['A', 'B']) {
  $(`clip${id}`).onchange = (e) => {
    pushUndo();
    P.sources[id].clipIndex = parseInt(e.target.value, 10);
    P.touch();
    refreshAll();
  };
}
$('fps').onchange = (e) => {
  const v = Math.max(1, Math.min(240, parseFloat(e.target.value) || 30));
  pushUndo(); P.fps = v; P.touch(); refreshAll();
  status(`Frame rate set to ${v} fps. Layer frame numbers are unchanged.`);
};
$('outputSkel').onchange = (e) => {
  pushUndo(); P.output = e.target.value; P.touch();
  state.selectedBone = -1; poseBuf = null;
  refreshAll();
  setTimeout(() => viewport.frame(), 0);
};
$('btnSwap').onclick = () => {
  pushUndo(); P.swapSources(); state.selectedBone = -1; poseBuf = null; ghostBuf = null;
  undoStack.length = 0; redoStack.length = 0;
  refreshAll();
  status('Swapped A and B. Note: existing splice layers now pull from the new B.');
};
$('btnMapping').onclick = () => openMappingDialog();
$('btnExport').onclick = () => openExportDialog();
$('btnHelp').onclick = () => openHelp();

$('showMesh').onchange = (e) => { viewport.showMesh = e.target.checked; viewport.applyVisibility(); };
$('showSkel').onchange = (e) => { viewport.showSkeleton = e.target.checked; viewport.applyVisibility(); };
$('showGhost').onchange = (e) => { state.showGhost = e.target.checked; refreshViewportSources(); updatePose(); };
$('btnFrame').onclick = () => viewport.frame();
document.querySelectorAll('.gizmo-mode').forEach((b) => { b.onclick = () => setGizmoMode(b.dataset.mode); });
function setGizmoMode(mode) {
  state.gizmoMode = mode;
  document.querySelectorAll('.gizmo-mode').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  updateGizmo();
}

// Transport
$('btnPlay').onclick = () => setPlaying(!state.playing);
$('btnFirst').onclick = () => setFrame(0);
$('btnLast').onclick = () => setFrame(P.frameCount() - 1);
$('btnPrev').onclick = () => setFrame(state.frame - 1);
$('btnNext').onclick = () => setFrame(state.frame + 1);
$('frameInput').onchange = (e) => setFrame(parseInt(e.target.value, 10) || 0);
$('btnAddOverride').onclick = () => addOverrideLayer();
$('btnAddSplice').onclick = () => addSpliceLayer();

// ---------------------------------------------------------------------------
// Bone tree (left panel)

function refreshBoneTree() {
  const tree = $('boneTree');
  tree.innerHTML = '';
  const skel = P.outSkel;
  $('skelInfo').textContent = skel ? `(${P.output}, ${skel.count} bones)` : '';
  if (!skel) { refreshBoneActions(); return; }
  const filter = state.boneFilter.toLowerCase();
  skel.bones.forEach((b, i) => {
    if (filter && !b.name.toLowerCase().includes(filter)) return;
    const depth = filter ? 0 : skel.depth(i);
    tree.appendChild(h('div', {
      class: `bone${i === state.selectedBone ? ' sel' : ''}`, 'data-i': i, style: `padding-left:${6 + depth * 10}px`,
      onclick: () => selectBone(i),
    }, h('span', { class: 'dot' }), b.name));
  });
  refreshBoneTreeMarks();
  refreshBoneActions();
}

function refreshBoneTreeMarks() {
  const L = selectedLayer();
  const marks = new Map();
  if (L && P.outSkel) {
    const names = L.type === 'override' ? Object.keys(L.bones) : L.bones;
    for (const n of names) { const i = P.resolveBone(n); if (i >= 0) marks.set(i, L.type === 'override' ? 'ov' : 'sp'); }
  }
  $('boneTree').querySelectorAll('.bone').forEach((el) => {
    const i = parseInt(el.dataset.i, 10);
    el.classList.toggle('sel', i === state.selectedBone);
    el.firstChild.className = `dot ${marks.get(i) || ''}`;
  });
}

$('boneFilter').oninput = (e) => { state.boneFilter = e.target.value; refreshBoneTree(); };

function selectBone(i) {
  state.selectedBone = i;
  refreshBoneTreeMarks();
  refreshBoneActions();
  const el = $('boneTree').querySelector(`.bone[data-i="${i}"]`);
  if (el) el.scrollIntoView({ block: 'nearest' });
  const L = selectedLayer();
  if (L && L.type === 'override') {
    document.querySelectorAll('.bone-card').forEach((c) => c.classList.toggle('active', P.resolveBone(c.dataset.key) === i));
  }
  updateHighlights();
  updateGizmo();
}

function refreshBoneActions() {
  const box = $('boneActions');
  box.innerHTML = '';
  const skel = P.outSkel;
  if (!skel || state.selectedBone < 0) {
    box.appendChild(h('div', { class: 'hint' }, 'Click a joint in the viewport or a bone in the list to select it.'));
    return;
  }
  const name = skel.bones[state.selectedBone].name;
  box.appendChild(h('div', {}, h('b', {}, name)));
  const L = selectedLayer();
  if (L && L.type === 'override') {
    const has = overrideKeyFor(L, state.selectedBone) !== null;
    box.appendChild(h('button', { disabled: has, onclick: () => addBoneToOverride(L, state.selectedBone) }, has ? `In "${L.name}"` : `Add to "${L.name}"`));
  }
  box.appendChild(h('button', {
    onclick: () => addOverrideLayer(state.selectedBone),
    title: 'Create a new override layer for this bone starting at the current frame',
  }, `New override for this bone`));
}

// ---------------------------------------------------------------------------
// Layers

function addOverrideLayer(boneIndex = -1) {
  if (!P.outSkel) return;
  pushUndo();
  const total = P.frameCount();
  const start = Math.min(state.frame, total - 2);
  const L = makeOverrideLayer(Math.max(0, start), Math.min(total - 1, Math.max(start + 1, start + 30)));
  P.layers.push(L);
  if (boneIndex >= 0) {
    const before = P.evaluate(state.frame, null, P.layers.length - 1);
    L.bones[P.outSkel.bones[boneIndex].name] = makeOverrideBone(L.mode, before, boneIndex);
  }
  P.touch();
  state.selectedLayerId = L.id;
  refreshAll();
  status(`Added "${L.name}" (frames ${L.start}–${L.end}). Select a bone and drag the gizmo, or type values on the right.`);
}

function addBoneToOverride(L, i) {
  if (overrideKeyFor(L, i) !== null) return;
  pushUndo();
  const before = P.evaluate(Math.max(L.start, Math.min(L.end, state.frame)), null, P.layers.indexOf(L));
  L.bones[P.outSkel.bones[i].name] = makeOverrideBone(L.mode, before, i);
  P.touch();
  refreshLayerProps(); refreshBoneActions(); refreshBoneTreeMarks(); updatePose();
}

function addSpliceLayer() {
  if (!P.sources.A || !P.sources.B) return;
  pushUndo();
  const total = P.frameCount();
  const bFrames = P.sources.B.frameCount(P.fps);
  const start = Math.min(state.frame, total - 2);
  const end = Math.min(total - 1, start + Math.max(1, bFrames - 1));
  const skel = P.outSkel;
  const L = makeSpliceLayer(Math.max(0, start), Math.max(start + 1, end), bFrames, skel.bones.map((b) => b.name));
  P.layers.push(L);
  P.touch();
  state.selectedLayerId = L.id;
  refreshAll();
  status(`Added "${L.name}": frames ${L.start}–${L.end} now come from B. Choose bones and timing on the right.`);
}

function selectLayer(id) {
  if (state.selectedLayerId === id) return;
  state.selectedLayerId = id;
  refreshLayerList(); refreshLayerProps(); refreshBoneTreeMarks(); refreshBoneActions(); updatePose();
}

function moveLayer(L, dir) {
  const i = P.layers.indexOf(L);
  const j = i + dir;
  if (j < 0 || j >= P.layers.length) return;
  pushUndo();
  P.layers.splice(i, 1); P.layers.splice(j, 0, L);
  P.touch(); refreshLayerList(); updatePose();
}

function deleteLayer(L) {
  pushUndo();
  P.layers = P.layers.filter((x) => x !== L);
  if (state.selectedLayerId === L.id) state.selectedLayerId = null;
  P.touch(); refreshAll();
  status(`Deleted "${L.name}".`);
}

function duplicateLayer(L) {
  pushUndo();
  const copy = JSON.parse(JSON.stringify(L));
  copy.id = `L${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  copy.name = `${L.name} copy`;
  P.layers.splice(P.layers.indexOf(L) + 1, 0, copy);
  state.selectedLayerId = copy.id;
  P.touch(); refreshAll();
}

function refreshLayerList() {
  const list = $('layerList');
  list.innerHTML = '';
  if (!P.layers.length) {
    list.appendChild(h('div', { class: 'empty-note' }, P.sources.A
      ? 'No layers yet. Use “+ Bone Override” to change bones over a frame range, or “+ Splice from B” to replace part of A with B.'
      : 'Import an animation to start.'));
    return;
  }
  P.layers.forEach((L, idx) => {
    list.appendChild(h('div', { class: `layer-item${L.id === state.selectedLayerId ? ' sel' : ''}`, onclick: () => selectLayer(L.id) },
      h('input', {
        type: 'checkbox', checked: L.enabled, title: 'Enable / disable',
        onclick: (e) => e.stopPropagation(),
        onchange: (e) => { pushUndo(); L.enabled = e.target.checked; P.touch(); refreshLayerList(); updatePose(); },
      }),
      h('span', { class: `ltype ${L.type}` }, L.type === 'splice' ? 'SPLICE' : 'OVERRIDE'),
      h('span', { class: 'lname', title: L.name }, L.name),
      h('span', { class: 'range' }, `${L.start}–${L.end}`),
      h('button', { class: 'small', title: 'Move up', disabled: idx === 0, onclick: (e) => { e.stopPropagation(); moveLayer(L, -1); } }, '↑'),
      h('button', { class: 'small', title: 'Move down', disabled: idx === P.layers.length - 1, onclick: (e) => { e.stopPropagation(); moveLayer(L, 1); } }, '↓'),
      h('button', { class: 'small', title: 'Duplicate', onclick: (e) => { e.stopPropagation(); duplicateLayer(L); } }, '⧉'),
      h('button', { class: 'small danger', title: 'Delete', onclick: (e) => { e.stopPropagation(); deleteLayer(L); } }, '✕'),
    ));
  });
}

// --- property editors -------------------------------------------------------

function onLayerValueChanged(L, key, { rebuild = false } = {}) {
  P.touch();
  if (rebuild) refreshLayerProps();
  refreshLayerList();
  updatePose();
}

function numInput(L, prop, { min = -Infinity, max = Infinity, step = 1, int = true, onSet = null, width = null } = {}) {
  return h('input', {
    type: 'number', step, value: L[prop], 'data-prop': prop, style: width ? `width:${width}px` : null,
    oninput: (e) => {
      let v = parseFloat(e.target.value);
      if (!Number.isFinite(v)) return;
      v = Math.max(min, Math.min(max, int ? Math.round(v) : v));
      pushUndo(`${L.id}.${prop}`);
      L[prop] = v;
      if (onSet) onSet(v);
      onLayerValueChanged(L, prop);
    },
  });
}

function syncRangeInputs() {
  const L = selectedLayer();
  if (!L) return;
  document.querySelectorAll('#layerProps input[data-prop]').forEach((el) => {
    if (document.activeElement === el) return;
    const p = el.dataset.prop;
    if (p === 'duration') el.value = L.end - L.start;
    else if (p in L) el.value = L[p];
  });
  const info = document.getElementById('spliceInfo');
  if (info && L.type === 'splice') info.textContent = spliceInfoText(L);
}

function rangeRows(L) {
  const total = P.frameCount();
  return [
    h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'Name'),
      h('input', { type: 'text', value: L.name, oninput: (e) => { pushUndo(`${L.id}.name`); L.name = e.target.value; refreshLayerList(); timeline.draw(); } })),
    h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'Enabled'),
      h('input', { type: 'checkbox', checked: L.enabled, onchange: (e) => { pushUndo(); L.enabled = e.target.checked; onLayerValueChanged(L); } })),
    h('div', { class: 'section' }, 'Frame range (in the output timeline)'),
    h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'Start / End'),
      numInput(L, 'start', { min: 0, onSet: (v) => { if (L.end <= v) L.end = v + 1; syncRangeInputs(); } }),
      numInput(L, 'end', { min: 1, onSet: (v) => { if (L.start >= v) L.start = Math.max(0, v - 1); syncRangeInputs(); } }),
      h('button', { class: 'small', title: 'Set start to the current frame', onclick: () => { pushUndo(); L.start = Math.min(state.frame, L.end - 1); syncRangeInputs(); onLayerValueChanged(L); } }, '⇤'),
      h('button', { class: 'small', title: 'Set end to the current frame', onclick: () => { pushUndo(); L.end = Math.max(state.frame, L.start + 1); syncRangeInputs(); onLayerValueChanged(L); } }, '⇥')),
    h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'Duration'),
      h('input', {
        type: 'number', min: 1, step: 1, value: L.end - L.start, 'data-prop': 'duration',
        oninput: (e) => { const v = Math.max(1, Math.round(parseFloat(e.target.value) || 1)); pushUndo(`${L.id}.dur`); L.end = L.start + v; syncRangeInputs(); onLayerValueChanged(L); },
      }), h('span', { class: 'muted' }, `frames (timeline has ${total})`)),
    h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'Blend in / out'),
      numInput(L, 'blendIn', { min: 0 }), numInput(L, 'blendOut', { min: 0 }), h('span', { class: 'muted' }, 'frames')),
    h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'Weight'),
      h('input', {
        type: 'range', min: 0, max: 100, value: Math.round((L.weight ?? 1) * 100), style: 'flex:1',
        oninput: (e) => { pushUndo(`${L.id}.weight`); L.weight = e.target.value / 100; e.target.nextSibling.textContent = `${e.target.value}%`; onLayerValueChanged(L); },
      }), h('span', { style: 'width:40px' }, `${Math.round((L.weight ?? 1) * 100)}%`)),
  ];
}

function refreshLayerProps() {
  const box = $('layerProps');
  box.innerHTML = '';
  const L = selectedLayer();
  if (!L) {
    box.appendChild(h('div', { class: 'hint' }, P.layers.length ? 'Select a layer to edit it.' : ''));
    return;
  }
  box.appendChild(h('div', { class: 'section', style: 'margin-top:0' }, L.type === 'override' ? 'Bone override' : 'Splice from B'));
  box.append(...rangeRows(L));
  if (L.type === 'override') buildOverrideProps(box, L);
  else buildSpliceProps(box, L);
}

function convertOverrideMode(L, newMode) {
  const skel = P.outSkel;
  const ref = Math.max(L.start, Math.min(L.end, state.frame));
  const before = P.evaluate(ref, new Float32Array(skel.count * STRIDE), P.layers.indexOf(L));
  for (const [name, o] of Object.entries(L.bones)) {
    const i = P.resolveBone(name);
    if (i < 0) continue;
    const k = i * STRIDE;
    const qB = new THREE.Quaternion(before[k + 3], before[k + 4], before[k + 5], before[k + 6]);
    const qO = new THREE.Quaternion().setFromEuler(new THREE.Euler(...o.rot.map(THREE.MathUtils.degToRad)));
    const q = newMode === 'absolute' ? qB.clone().multiply(qO) : qB.clone().invert().multiply(qO);
    const e = new THREE.Euler().setFromQuaternion(q);
    o.rot = [e.x, e.y, e.z].map((v) => fmt(THREE.MathUtils.radToDeg(v), 3));
    for (let c = 0; c < 3; c++) {
      o.pos[c] = fmt(newMode === 'absolute' ? before[k + c] + o.pos[c] : o.pos[c] - before[k + c], 4);
      o.scale[c] = fmt(newMode === 'absolute' ? before[k + 7 + c] * o.scale[c] : o.scale[c] / (before[k + 7 + c] || 1), 4);
    }
  }
  L.mode = newMode;
}

function vecInputs(L, key, field, step) {
  const o = L.bones[key];
  return h('span', { class: 'vec' }, ...[0, 1, 2].map((c) => h('input', {
    type: 'number', step, value: o[field][c], 'data-key': key, 'data-field': field, 'data-c': c,
    title: ['X', 'Y', 'Z'][c],
    oninput: (e) => {
      const v = parseFloat(e.target.value);
      if (!Number.isFinite(v)) return;
      pushUndo(`${L.id}.${key}.${field}`);
      o[field][c] = v;
      const flag = { rot: 'useRot', pos: 'usePos', scale: 'useScale' }[field];
      if (!o[flag]) { o[flag] = true; const cb = e.target.closest('.row').querySelector('input[type=checkbox]'); if (cb) cb.checked = true; }
      P.touch(); updatePose();
    },
  })));
}

function syncOverrideInputs() {
  const L = selectedLayer();
  if (!L || L.type !== 'override') return;
  document.querySelectorAll('#layerProps input[data-field]').forEach((el) => {
    if (document.activeElement === el) return;
    const o = L.bones[el.dataset.key];
    if (o) el.value = o[el.dataset.field][+el.dataset.c];
  });
  document.querySelectorAll('#layerProps input[data-flag]').forEach((el) => {
    const o = L.bones[el.dataset.key];
    if (o) el.checked = !!o[el.dataset.flag];
  });
}

function buildOverrideProps(box, L) {
  box.appendChild(h('div', { class: 'section' }, 'Mode'));
  box.appendChild(h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'Mode'),
    h('select', {
      onchange: (e) => { pushUndo(); convertOverrideMode(L, e.target.value); onLayerValueChanged(L, 'mode', { rebuild: true }); },
    }, h('option', { value: 'additive', selected: L.mode === 'additive' }, 'Additive (offset on top of animation)'),
    h('option', { value: 'absolute', selected: L.mode === 'absolute' }, 'Absolute (replace bone pose)'))));
  box.appendChild(h('div', { class: 'hint' }, L.mode === 'additive'
    ? 'Values are added to the animation: rotation in degrees around the bone\'s local axes, position as an offset, scale as a multiplier.'
    : 'Values replace the bone\'s local transform (rotation in degrees, position, scale) for this frame range.'));

  box.appendChild(h('div', { class: 'section' }, `Bones (${Object.keys(L.bones).length})`));
  const skel = P.outSkel;
  if (!Object.keys(L.bones).length) {
    box.appendChild(h('div', { class: 'hint' }, 'No bones yet. Select a bone (click a joint in the viewport or in the Skeleton list) and drag the gizmo, or press the button below.'));
  }
  for (const key of Object.keys(L.bones)) {
    const o = L.bones[key];
    const idx = P.resolveBone(key);
    const card = h('div', { class: `bone-card${idx === state.selectedBone ? ' active' : ''}`, 'data-key': key },
      h('div', { class: 'head' },
        h('span', { class: 'name', title: 'Select this bone', onclick: () => idx >= 0 && selectBone(idx) }, key + (idx < 0 ? ' (not in this skeleton)' : '')),
        h('button', { class: 'small', title: 'Reset values', onclick: () => { pushUndo(); Object.assign(o, makeOverrideBone(L.mode, P.evaluate(Math.max(L.start, Math.min(L.end, state.frame)), null, P.layers.indexOf(L)), idx)); P.touch(); refreshLayerProps(); updatePose(); } }, 'Reset'),
        h('button', { class: 'small danger', title: 'Remove bone from layer', onclick: () => { pushUndo(); delete L.bones[key]; P.touch(); refreshLayerProps(); refreshBoneTreeMarks(); refreshBoneActions(); updatePose(); } }, '✕')),
      ...[['useRot', 'Rotate°', 'rot', 1], ['usePos', 'Move', 'pos', 0.01], ['useScale', 'Scale', 'scale', 0.01]].map(([flag, label, field, step]) =>
        h('div', { class: 'row' },
          h('label', { style: 'width:80px' }, h('input', {
            type: 'checkbox', checked: o[flag], 'data-key': key, 'data-flag': flag,
            onchange: (e) => { pushUndo(); o[flag] = e.target.checked; P.touch(); updatePose(); },
          }), label),
          vecInputs(L, key, field, step))));
    box.appendChild(card);
  }
  const canAdd = skel && state.selectedBone >= 0 && overrideKeyFor(L, state.selectedBone) === null;
  box.appendChild(h('div', { class: 'row' },
    h('button', { disabled: !canAdd, onclick: () => addBoneToOverride(L, state.selectedBone) },
      canAdd ? `+ Add "${skel.bones[state.selectedBone].name}"` : '+ Add selected bone')));
  box.appendChild(h('div', { class: 'hint' }, 'Gizmo: ', h('kbd', {}, 'R'), ' rotate, ', h('kbd', {}, 'T'), ' move, ', h('kbd', {}, 'S'), ' scale. Dragging the gizmo on a selected bone writes into this layer (the playhead must be inside the layer\'s range).'));
}

function spliceInfoText(L) {
  const len = L.srcEnd - L.srcStart;
  const tgt = Math.max(1, L.end - L.start);
  if (L.timing === 'stretch') return `B frames ${L.srcStart}→${L.srcEnd} are stretched over output frames ${L.start}→${L.end} (effective speed ${fmt(len / tgt, 3)}×).`;
  const used = tgt * L.speed;
  const loops = len > 0 ? used / len : 0;
  return `B plays from frame ${L.srcStart} at ${L.speed}× over ${tgt} output frames` + (L.loop ? ` (${fmt(loops, 2)} pass(es) of ${L.srcStart}→${L.srcEnd}, looping).` : ` (holds frame ${L.srcEnd} if it runs out).`);
}

function presetIndices(kind) {
  const skel = P.outSkel;
  const all = skel.bones.map((_, i) => i);
  const norm = skel.bones.map((b) => normalizeBoneName(b.name));
  const shallowest = (re) => {
    let best = -1, bd = Infinity;
    norm.forEach((n, i) => { if (re.test(n)) { const d = skel.depth(i); if (d < bd) { bd = d; best = i; } } });
    return best;
  };
  const branch = (i) => (i >= 0 ? skel.branch(i) : []);
  switch (kind) {
    case 'all': return all;
    case 'none': return [];
    case 'upper': return branch(shallowest(/spine|chest|torso|abdomen|back/));
    case 'lower': { const up = new Set(branch(shallowest(/spine|chest|torso|abdomen|back/))); return up.size ? all.filter((i) => !up.has(i)) : []; }
    case 'larm': return branch(shallowest(/^l(shoulder|clavicle|collar|arm|uparm|upperarm)|^(shoulder|clavicle|collar|upperarm|arm)l$/));
    case 'rarm': return branch(shallowest(/^r(shoulder|clavicle|collar|arm|uparm|upperarm)|^(shoulder|clavicle|collar|upperarm|arm)r$/));
    case 'lleg': return branch(shallowest(/^l(upleg|thigh|upperleg|hip|leg)|^(upleg|thigh|upperleg|leg)l$/));
    case 'rleg': return branch(shallowest(/^r(upleg|thigh|upperleg|hip|leg)|^(upleg|thigh|upperleg|leg)r$/));
    case 'head': return branch(shallowest(/neck|head/));
    default: return [];
  }
}

function setSpliceBones(L, indices, on, replace = false) {
  const skel = P.outSkel;
  const idx = new Set(indices);
  let names = replace ? [] : L.bones.filter((n) => !idx.has(P.resolveBone(n)));
  if (on) names = names.concat(indices.map((i) => skel.bones[i].name));
  L.bones = [...new Set(names)];
  P.touch();
}

function buildSpliceProps(box, L) {
  const B = P.sources.B;
  if (!B) { box.appendChild(h('div', { class: 'hint warn' }, 'Import a secondary animation (B) to use this layer.')); return; }
  const bFrames = B.frameCount(P.fps);
  box.appendChild(h('div', { class: 'section' }, `Source: B — ${B.clip ? B.clip.name : 'rest pose'} (${bFrames} frames)`));
  box.appendChild(h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'B start / end'),
    numInput(L, 'srcStart', { min: 0, max: bFrames - 1, onSet: (v) => { if (L.srcEnd < v) L.srcEnd = v; syncRangeInputs(); } }),
    numInput(L, 'srcEnd', { min: 0, max: bFrames - 1, onSet: (v) => { if (L.srcStart > v) L.srcStart = v; syncRangeInputs(); } }),
    h('button', { class: 'small', onclick: () => { pushUndo(); L.srcStart = 0; L.srcEnd = bFrames - 1; syncRangeInputs(); onLayerValueChanged(L); } }, 'Whole clip')));
  box.appendChild(h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'Timing'),
    h('select', { onchange: (e) => { pushUndo(); L.timing = e.target.value; onLayerValueChanged(L, 'timing', { rebuild: true }); } },
      h('option', { value: 'speed', selected: L.timing === 'speed' }, 'Play at speed'),
      h('option', { value: 'stretch', selected: L.timing === 'stretch' }, 'Stretch B range to fit duration'))));
  if (L.timing === 'speed') {
    box.appendChild(h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'Speed'),
      numInput(L, 'speed', { min: 0.01, max: 100, step: 0.05, int: false, onSet: () => syncRangeInputs() }), h('span', { class: 'muted' }, '×'),
      h('label', {}, h('input', { type: 'checkbox', checked: L.loop, onchange: (e) => { pushUndo(); L.loop = e.target.checked; syncRangeInputs(); onLayerValueChanged(L); } }), 'Loop B range'),
      h('button', {
        class: 'small', title: 'Set duration so B\'s range plays exactly once at this speed',
        onclick: () => { pushUndo(); L.end = L.start + Math.max(1, Math.round((L.srcEnd - L.srcStart) / L.speed)); syncRangeInputs(); onLayerValueChanged(L); },
      }, 'Fit duration')));
  }
  box.appendChild(h('div', { class: 'hint', id: 'spliceInfo' }, spliceInfoText(L)));
  box.appendChild(h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'Root motion'),
    h('select', { onchange: (e) => { pushUndo(); L.rootMotion = e.target.value; onLayerValueChanged(L); } },
      h('option', { value: 'none', selected: L.rootMotion === 'none' }, 'Keep A\'s root position'),
      h('option', { value: 'relative', selected: L.rootMotion === 'relative' }, 'B\'s movement, continuing from A'),
      h('option', { value: 'absolute', selected: L.rootMotion === 'absolute' }, 'B\'s absolute root position'))));

  // Bone selection
  const skel = P.outSkel;
  const sel = P._selection(L);
  const count = sel.reduce((a, b) => a + b, 0);
  box.appendChild(h('div', { class: 'section' }, `Affected bones (${count} of ${skel.count})`));
  const presets = [['all', 'All'], ['none', 'None'], ['upper', 'Upper body'], ['lower', 'Lower body'], ['head', 'Head/neck'], ['larm', 'Left arm'], ['rarm', 'Right arm'], ['lleg', 'Left leg'], ['rleg', 'Right leg']];
  box.appendChild(h('div', { class: 'presets' }, ...presets.map(([k, label]) => h('button', {
    title: k === 'all' || k === 'none' ? '' : 'Shift+click to add to the current selection',
    onclick: (e) => {
      pushUndo();
      const idx = presetIndices(k);
      if (!idx.length && k !== 'none') { status(`Could not find ${label.toLowerCase()} bones by name — tick them manually.`, true); return; }
      setSpliceBones(L, idx, true, !e.shiftKey || k === 'none');
      onLayerValueChanged(L, 'bones', { rebuild: true }); refreshBoneTreeMarks(); updateHighlights();
    },
  }, label))));
  const mapped = P.output === 'A' ? P.retargeter('A').map : null;
  const tree = h('div', { class: 'chk-tree' });
  skel.bones.forEach((b, i) => {
    const unmapped = mapped && mapped[i] < 0;
    tree.appendChild(h('div', { class: `crow${unmapped ? ' unmapped' : ''}`, style: `padding-left:${skel.depth(i) * 10}px`, title: unmapped ? 'No matching bone in B (see Bone Mapping)' : '' },
      h('input', {
        type: 'checkbox', checked: !!sel[i],
        onchange: (e) => { pushUndo(); setSpliceBones(L, [i], e.target.checked); onLayerValueChanged(L, 'bones', { rebuild: true }); refreshBoneTreeMarks(); updateHighlights(); },
      }),
      b.children.length ? h('button', {
        title: 'Toggle this bone and all its children',
        onclick: () => { pushUndo(); setSpliceBones(L, skel.branch(i), !sel[i]); onLayerValueChanged(L, 'bones', { rebuild: true }); refreshBoneTreeMarks(); updateHighlights(); },
      }, '⤵') : null,
      h('span', { style: 'cursor:pointer', onclick: () => selectBone(i) }, b.name)));
  });
  box.appendChild(tree);
  if (P.output === 'A') {
    const mode = P.resolvedRetargetMode();
    box.appendChild(h('div', { class: 'hint' }, `B is retargeted onto A using ${mode === 'direct' ? 'direct local rotations' : 'world-space rotation transfer'} (change in Bone Mapping…). Greyed bones have no match in B.`));
  }
}

// ---------------------------------------------------------------------------
// Dialogs

function openModal(title, body, actions) {
  const m = $('modal');
  m.querySelector('.modal-title').textContent = title;
  const b = m.querySelector('.modal-body'); b.innerHTML = ''; b.append(...[].concat(body));
  const a = m.querySelector('.modal-actions'); a.innerHTML = ''; a.append(...actions);
  m.classList.remove('hidden');
}
function closeModal() { $('modal').classList.add('hidden'); }
$('modal').addEventListener('mousedown', (e) => { if (e.target.id === 'modal') closeModal(); });

function openMappingDialog() {
  const { A, B } = P.sources;
  if (!A || !B) return;
  const render = () => {
    const map = P.mapAB;
    const bNames = B.skeleton.bones.map((b) => b.name);
    const mappedCount = Object.keys(map).length;
    const table = h('table', { class: 'map' },
      h('tr', {}, h('th', {}, `A: ${A.fileName}`), h('th', {}, `B: ${B.fileName}`)),
      ...A.skeleton.bones.map((b) => h('tr', { class: b.name in P.mapManual ? 'manual' : '' },
        h('td', { style: `padding-left:${6 + A.skeleton.depth(A.skeleton.nameToIndex.get(b.name)) * 8}px` }, b.name),
        h('td', {}, h('select', {
          onchange: (e) => { pushUndo(); P.mapManual[b.name] = e.target.value; P.touchMapping(); refreshAll(); render(); },
        }, h('option', { value: '' }, '(none)'), ...bNames.map((n) => h('option', { value: n, selected: map[b.name] === n }, n)))))));
    const modeSel = h('select', { onchange: (e) => { pushUndo(); P.retargetMode = e.target.value; P.touchMapping(); refreshAll(); render(); } },
      ...[['auto', 'Auto'], ['direct', 'Direct (copy local rotations — same rig)'], ['world', 'World-space (different rigs / rest poses)']]
        .map(([v, l]) => h('option', { value: v, selected: P.retargetMode === v }, l)));
    openModal('Bone Mapping (A ↔ B)', [
      h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'Retarget'), modeSel, h('span', { class: 'muted' }, `→ using ${P.resolvedRetargetMode()}`)),
      h('div', { class: 'hint' }, `${mappedCount} of ${A.skeleton.count} A bones are matched to B. Bones are matched automatically by name (ignoring prefixes like "mixamorig:"); manual choices are highlighted.`),
      table,
    ], [
      h('button', { onclick: () => { pushUndo(); P.mapManual = {}; P.touchMapping(); refreshAll(); render(); } }, 'Reset to automatic'),
      h('button', { class: 'primary', onclick: closeModal }, 'Close'),
    ]);
  };
  render();
}

function openExportDialog() {
  if (!P.sources.A) return;
  const opts = {
    skel: P.output,
    start: 0,
    end: P.frameCount() - 1,
    take: 'Take 001',
    unit: null,
    tscale: 1,
    mixamo: true,
  };
  const unitFor = (id) => (P.sources[id] ? P.sources[id].unitScale || 1 : 1);
  opts.unit = unitFor(opts.skel);
  const unitSel = h('select', { onchange: (e) => { opts.unit = parseFloat(e.target.value); } });
  const fillUnits = () => {
    unitSel.innerHTML = '';
    const choices = [[1, 'Centimetres (1.0)'], [100, 'Metres (100.0)'], [2.54, 'Inches (2.54)']];
    if (!choices.some(([v]) => Math.abs(v - opts.unit) < 1e-9)) choices.unshift([opts.unit, `From source (${opts.unit})`]);
    choices.forEach(([v, l]) => unitSel.appendChild(h('option', { value: v, selected: Math.abs(v - opts.unit) < 1e-9 }, l)));
  };
  fillUnits();
  const skelRow = h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'Skeleton'),
    ...['A', 'B'].filter((id) => P.sources[id]).map((id) => h('label', {},
      h('input', { type: 'radio', name: 'expSkel', checked: opts.skel === id, onchange: () => { opts.skel = id; opts.unit = unitFor(id); fillUnits(); } }),
      `${id}: ${P.sources[id].fileName} (${P.sources[id].skeleton.count} bones)`)));
  const total = P.frameCount();
  const body = [
    skelRow,
    h('div', { class: 'hint' }, 'The combined animation is baked onto the chosen skeleton (keys on every frame).'),
    h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'Frames'),
      h('input', { type: 'number', min: 0, max: total - 1, value: opts.start, oninput: (e) => { opts.start = parseInt(e.target.value, 10) || 0; } }),
      h('span', {}, 'to'),
      h('input', { type: 'number', min: 0, max: total - 1, value: opts.end, oninput: (e) => { opts.end = parseInt(e.target.value, 10) || 0; } }),
      h('span', { class: 'muted' }, `at ${P.fps} fps`)),
    h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'Take name'), h('input', { type: 'text', value: opts.take, oninput: (e) => { opts.take = e.target.value || 'Take 001'; } })),
    h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'File units'), unitSel),
    h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'Scale'), h('input', { type: 'number', step: 0.01, value: 1, oninput: (e) => { opts.tscale = parseFloat(e.target.value) || 1; } }), h('span', { class: 'muted' }, '× all translations')),
    h('div', { class: 'row' }, h('label', {}, h('input', { type: 'checkbox', checked: true, onchange: (e) => { opts.mixamo = e.target.checked; } }), 'Restore "mixamorig:" bone name prefix (Mixamo rigs)')),
  ];
  openModal('Export FBX', body, [
    h('button', { onclick: closeModal }, 'Cancel'),
    h('button', { class: 'primary', onclick: async () => { closeModal(); await doExport(opts); } }, 'Export…'),
  ]);
}

async function doExport(opts) {
  const prevOut = P.output;
  try {
    status('Baking animation…');
    P.output = opts.skel; P.touch();
    const total = P.frameCount();
    const start = Math.max(0, Math.min(total - 1, opts.start));
    const end = Math.max(start, Math.min(total - 1, opts.end));
    const frames = P.bake(start, end);
    const skel = P.outSkel;
    const bytes = exportSkeletonFbx({
      skeleton: skel, frames, fps: P.fps, takeName: opts.take,
      unitScaleFactor: opts.unit, translationScale: opts.tscale, mixamoNames: opts.mixamo,
    });
    P.output = prevOut; P.touch();
    const base = (P.sources.A.fileName || 'animation').replace(/\.[^.]+$/, '');
    const saved = await api.saveFile(`${base}_combined.fbx`, bytes);
    status(saved ? `Exported ${frames.length} frames on skeleton ${opts.skel} (${skel.count} bones) to ${saved}` : 'Export cancelled.');
  } catch (e) {
    console.error(e);
    status(`Export failed: ${e.message}`, true);
    api.showError(`Export failed:\n\n${e.message}`);
  } finally {
    if (P.output !== prevOut) { P.output = prevOut; P.touch(); }
    updatePose();
  }
}

function openHelp() {
  openModal('Quick Guide', h('div', { class: 'guide', style: 'max-width:640px' },
    h('h4', {}, '1. Import'),
    h('p', {}, 'Import the primary animation (A) — this is the base of your result. Optionally import a secondary animation (B) to splice from. Supported: FBX, GLB/glTF, BVH, Collada (DAE) and MikuMikuDance. A VMD motion can be imported on its own (it plays on a built-in standard MMD rig), or together with its PMX/PMD model for the exact original character. Each VMD becomes a clip, and importing more VMDs later adds clips to the same rig/model. You can also drag files onto the viewport (left half = A, right half = B).'),
    h('h4', {}, '2. Bone overrides'),
    h('p', {}, 'Click “+ Bone Override”. Set its Start/End frames (e.g. 20 → 90), optional blend in/out frames, then select a bone (click a joint) and drag the gizmo, or type rotation/position/scale values. Additive mode adds an offset to the animation; Absolute mode replaces the bone\'s pose.'),
    h('h4', {}, '3. Splicing B into A'),
    h('p', {}, 'Click “+ Splice from B”. Choose the output frame range it replaces, which part of B to use (B start/end), the timing (speed with optional looping, or stretch to fit), blend in/out, root motion, and which bones are affected (presets like Upper body, or tick bones individually).'),
    h('h4', {}, '4. Export'),
    h('p', {}, 'Click “Export FBX…”, choose which skeleton (A or B) to bake onto, the frame range and units, and save. The FBX contains the skeleton and the baked animation.'),
    h('h4', {}, 'Shortcuts'),
    h('p', {}, h('kbd', {}, 'Space'), ' play/pause · ', h('kbd', {}, '←'), h('kbd', {}, '→'), ' step · ', h('kbd', {}, 'Home'), h('kbd', {}, 'End'), ' first/last · ', h('kbd', {}, 'R'), h('kbd', {}, 'T'), h('kbd', {}, 'S'), ' gizmo mode · ', h('kbd', {}, 'F'), ' frame view · ', h('kbd', {}, 'Del'), ' delete layer · ', h('kbd', {}, 'Ctrl+Z'), '/', h('kbd', {}, 'Ctrl+Y'), ' undo/redo · ', h('kbd', {}, 'Ctrl+S'), ' save project · ', h('kbd', {}, 'Ctrl+E'), ' export'),
  ), [h('button', { class: 'primary', onclick: closeModal }, 'Close')]);
}

// ---------------------------------------------------------------------------
// Project files

function sourceEntry(src) {
  const e = { path: src.path, clipIndex: src.clipIndex };
  if (src.isMMD) e.motions = src.motionPaths; // VMD files, one per clip
  if (src.standardRig) e.standardRig = true; // VMDs on the built-in rig (no model file)
  return e;
}

/** Re-load a source saved in a project (MMD models are re-loaded with their VMD motions). */
async function loadProjectSource(id, entry) {
  if (entry.standardRig) {
    const motions = [];
    for (const p of (entry.motions || []).filter(Boolean)) motions.push(await api.readModel(p));
    importVmdOnly(id, motions);
  } else if (entry.motions && entry.motions.length) {
    const motions = [];
    for (const p of entry.motions.filter(Boolean)) motions.push(await api.readModel(p));
    await importMmd(id, await api.readModel(entry.path), motions);
  } else if (isMmdModel(entry.path)) {
    await importMmd(id, await api.readModel(entry.path), []);
  } else {
    await importFile(id, await api.readModel(entry.path));
  }
}

async function saveProject() {
  if (!P.sources.A) return status('Nothing to save yet.');
  const hasPaths = (src) => (src.standardRig ? src.motionPaths.every(Boolean) : !!src.path);
  if (!hasPaths(P.sources.A) || (P.sources.B && !hasPaths(P.sources.B))) {
    status('Projects store file paths; files dropped from outside the file system cannot be saved in a project.', true);
  }
  const data = {
    app: 'SimpleAnimationCombiner', version: 1,
    A: sourceEntry(P.sources.A),
    B: P.sources.B ? sourceEntry(P.sources.B) : null,
    fps: P.fps, output: P.output, layers: P.layers, mapManual: P.mapManual, retargetMode: P.retargetMode,
  };
  const saved = await api.saveFile('project.sacproj', new TextEncoder().encode(JSON.stringify(data, null, 2)), [{ name: 'Animation Combiner Project', extensions: ['sacproj'] }]);
  if (saved) status(`Project saved to ${saved}`);
}

async function openProject() {
  const res = await api.openJson();
  if (!res) return;
  try {
    const data = JSON.parse(res.text);
    if (data.app !== 'SimpleAnimationCombiner') throw new Error('Not a Simple Animation Combiner project.');
    P.sources = { A: null, B: null };
    await loadProjectSource('A', data.A);
    if (data.B && data.B.path) await loadProjectSource('B', data.B);
    if (P.sources.A && data.A.clipIndex >= 0 && data.A.clipIndex < P.sources.A.clips.length) P.sources.A.clipIndex = data.A.clipIndex;
    if (P.sources.B && data.B.clipIndex >= 0 && data.B.clipIndex < P.sources.B.clips.length) P.sources.B.clipIndex = data.B.clipIndex;
    P.fps = data.fps; P.output = P.sources.B ? data.output : 'A';
    P.layers = data.layers || []; P.mapManual = data.mapManual || {}; P.retargetMode = data.retargetMode || 'auto';
    P.touchMapping();
    state.selectedLayerId = null;
    undoStack.length = 0; redoStack.length = 0;
    refreshAll();
    status(`Opened project ${res.path}`);
  } catch (e) {
    status(`Could not open project: ${e.message}`, true);
    api.showError(`Could not open project:\n\n${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// Keyboard & menu

window.addEventListener('keydown', (e) => {
  if (!$('modal').classList.contains('hidden')) { if (e.key === 'Escape') closeModal(); return; }
  if (isTyping(e)) return;
  const k = e.key;
  if (k === ' ') { e.preventDefault(); setPlaying(!state.playing); }
  else if (k === 'ArrowLeft') setFrame(state.frame - (e.shiftKey ? 10 : 1));
  else if (k === 'ArrowRight') setFrame(state.frame + (e.shiftKey ? 10 : 1));
  else if (k === 'Home') setFrame(0);
  else if (k === 'End') setFrame(P.frameCount() - 1);
  else if (k === 'r' || k === 'R') setGizmoMode('rotate');
  else if (k === 't' || k === 'T') setGizmoMode('translate');
  else if (k === 's' && !e.ctrlKey) setGizmoMode('scale');
  else if (k === 'f' || k === 'F') viewport.frame();
  else if (k === 'Delete' && selectedLayer()) deleteLayer(selectedLayer());
  else if (k === 'F1') openHelp();
  // In Electron, Ctrl+Z / Ctrl+Y arrive through the application menu instead.
  else if (!window.sac && e.ctrlKey && (k === 'z' || k === 'Z')) undo();
  else if (!window.sac && e.ctrlKey && (k === 'y' || k === 'Y')) redo();
});

api.onMenu((cmd) => {
  switch (cmd) {
    case 'importA': importDialog('A'); break;
    case 'importB': importDialog('B'); break;
    case 'export': openExportDialog(); break;
    case 'saveProject': saveProject(); break;
    case 'openProject': openProject(); break;
    case 'undo': if (!isTyping({ target: document.activeElement })) undo(); break;
    case 'redo': if (!isTyping({ target: document.activeElement })) redo(); break;
    case 'frame': viewport.frame(); break;
    case 'help': openHelp(); break;
    default: break;
  }
});

// ---------------------------------------------------------------------------

function refreshAll() {
  refreshToolbar();
  refreshViewportSources();
  refreshBoneTree();
  refreshLayerList();
  refreshLayerProps();
  updatePose();
}

refreshAll();

// Exposed for automated UI tests and debugging from DevTools.
window.__app = { P, state, importFile, setFrame, addOverrideLayer, addSpliceLayer, selectBone, selectLayer, doExport, refreshAll, undo, redo, viewport };
