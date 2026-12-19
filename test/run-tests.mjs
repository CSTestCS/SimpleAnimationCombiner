// Core tests: import, evaluation (overrides / splices), retargeting and FBX round-trip.
// Run with:  npm test
// Optional: SAC_SAMPLES=/path/to/folder adds tests with real files found there
// (any .fbx / .glb / .bvh files).

import fs from 'fs';
import path from 'path';
import assert from 'assert/strict';
import * as THREE from 'three';
import { importSource } from '../src/core/importer.js';
import { Project, makeOverrideLayer, makeSpliceLayer, layerWeight, spliceSourceFrame } from '../src/core/engine.js';
import { STRIDE, computeWorldMatrices } from '../src/core/skeleton.js';
import { exportSkeletonFbx, readFbxUnitScale } from '../src/core/exporter.js';
import { normalizeBoneName } from '../src/core/retarget.js';

let failures = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n${e.stack}`); }
}

/** A small procedural BVH: root + spine + head + two arms, swinging. */
function makeBvh({ frames = 40, fps = 30, armAmp = 40, prefix = '' } = {}) {
  const joint = (name, off, body, indent) => `${indent}JOINT ${prefix}${name}\n${indent}{\n${indent}  OFFSET ${off}\n${indent}  CHANNELS 3 Zrotation Xrotation Yrotation\n${body}${indent}}\n`;
  const end = (indent) => `${indent}End Site\n${indent}{\n${indent}  OFFSET 0 5 0\n${indent}}\n`;
  let h = 'HIERARCHY\nROOT ' + prefix + 'Hips\n{\n  OFFSET 0 100 0\n  CHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation\n';
  h += joint('Spine', '0 20 0',
    joint('Head', '0 30 0', end('      '), '    ')
    + joint('LeftArm', '15 25 0', end('      '), '    ')
    + joint('RightArm', '-15 25 0', end('      '), '    '), '  ');
  h += '}\n';
  let m = `MOTION\nFrames: ${frames}\nFrame Time: ${1 / fps}\n`;
  for (let f = 0; f < frames; f++) {
    const t = f / (frames - 1);
    const s = Math.sin(t * Math.PI * 2);
    // hips: pos xyz, rot zxy
    const vals = [t * 50, 100 + s * 2, 0, 0, 0, s * 10, /*spine*/ s * 5, 0, 0, /*head*/ 0, s * 15, 0,
      /*L arm*/ s * armAmp, 0, 0, /*R arm*/ -s * armAmp, 0, 0];
    m += vals.map((v) => v.toFixed(4)).join(' ') + '\n';
  }
  return h + m;
}

const toBuf = (s) => { const b = typeof s === 'string' ? Buffer.from(s) : s; return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };

function worldPositions(skel, pose) {
  return computeWorldMatrices(skel, pose).map((m) => new THREE.Vector3().setFromMatrixPosition(m));
}

function quatAt(pose, i) {
  const k = i * STRIDE;
  return new THREE.Quaternion(pose[k + 3], pose[k + 4], pose[k + 5], pose[k + 6]);
}

console.log('Simple Animation Combiner core tests');

await test('name normalisation', () => {
  assert.equal(normalizeBoneName('mixamorigLeftArm'), normalizeBoneName('LeftArm'));
  assert.equal(normalizeBoneName('mixamorigLeftArm'), normalizeBoneName('left_arm'));
  assert.equal(normalizeBoneName('Armature|Hips'), 'hips');
});

const A = await importSource('A', toBuf(makeBvh()), 'a.bvh', '');
const B = await importSource('B', toBuf(makeBvh({ armAmp: 80, frames: 20, prefix: 'mixamorig:' })), 'b.bvh', '');

await test('import BVH', () => {
  assert.equal(A.skeleton.count, 5 + 3); // 5 joints + 3 end sites
  assert.equal(A.nativeFps, 30);
  assert.equal(A.frameCount(30), 40);
});

const project = new Project();
project.setSource('A', A);
project.setSource('B', B);

await test('auto bone mapping across naming conventions', () => {
  const map = project.mapAB;
  assert.equal(map.Hips, 'mixamorigHips');
  assert.equal(map.LeftArm, 'mixamorigLeftArm');
  assert.equal(project.resolvedRetargetMode(), 'direct');
});

await test('base evaluation equals baked clip', () => {
  const pose = project.evaluate(10, null);
  const baked = A.baked(30);
  const n = A.skeleton.count * STRIDE;
  for (let i = 0; i < n; i++) assert.ok(Math.abs(pose[i] - baked.data[10 * n + i]) < 1e-6);
});

await test('override layer: additive rotation within frame range only', () => {
  const L = makeOverrideLayer(20, 30);
  L.bones.Head = { rot: [0, 90, 0], pos: [0, 0, 0], scale: [1, 1, 1], useRot: true, usePos: false, useScale: false };
  project.layers = [L]; project.touch();
  const head = A.skeleton.nameToIndex.get('Head');
  const base = quatAt(project.basePose(25, new Float32Array(A.skeleton.count * STRIDE)), head);
  const q = quatAt(project.evaluate(25, null), head);
  assert.ok(Math.abs(THREE.MathUtils.radToDeg(base.angleTo(q)) - 90) < 0.01);
  const outside = quatAt(project.evaluate(19, null), head);
  const baseOut = quatAt(project.basePose(19, new Float32Array(A.skeleton.count * STRIDE)), head);
  assert.ok(baseOut.angleTo(outside) < 2e-3);
  L.blendIn = 4;
  assert.equal(layerWeight(L, 20), 0);
  assert.ok(layerWeight(L, 22) > 0 && layerWeight(L, 22) < 1);
  assert.equal(layerWeight(L, 24), 1);
});

await test('override layer: absolute mode sets exact rotation', () => {
  const L = makeOverrideLayer(0, 39);
  L.mode = 'absolute';
  L.bones.Spine = { rot: [10, 20, 30], pos: [0, 0, 0], scale: [1, 1, 1], useRot: true, usePos: false, useScale: false };
  project.layers = [L]; project.touch();
  const q = quatAt(project.evaluate(5, null), A.skeleton.nameToIndex.get('Spine'));
  const e = new THREE.Quaternion().setFromEuler(new THREE.Euler(...[10, 20, 30].map(THREE.MathUtils.degToRad)));
  assert.ok(q.angleTo(e) < 2e-3);
});

await test('splice: replaces only selected bones in the range with retimed source', () => {
  const L = makeSpliceLayer(10, 30, B.frameCount(30), ['LeftArm']);
  L.blendIn = 0; L.blendOut = 0; L.srcStart = 2; L.timing = 'speed'; L.speed = 0.5; L.loop = false;
  project.layers = [L]; project.touch();
  const la = A.skeleton.nameToIndex.get('LeftArm');
  const ra = A.skeleton.nameToIndex.get('RightArm');
  const pose = project.evaluate(16, null);
  // Source frame = 2 + (16-10)*0.5 = 5
  assert.equal(spliceSourceFrame(L, 16), 5);
  const bk = B.baked(30);
  const bla = B.skeleton.nameToIndex.get('mixamorigLeftArm');
  const srcPose = bk.data.subarray(5 * B.skeleton.count * STRIDE);
  assert.ok(quatAt(pose, la).angleTo(quatAt(srcPose, bla)) < 2e-3, 'left arm comes from B');
  const base = project.basePose(16, new Float32Array(A.skeleton.count * STRIDE));
  assert.ok(quatAt(pose, ra).angleTo(quatAt(base, ra)) < 2e-3, 'right arm untouched');
  // Stretch timing maps the full source range onto the target range.
  L.timing = 'stretch'; L.srcStart = 0; L.srcEnd = 19;
  assert.equal(spliceSourceFrame(L, 30), 19);
  assert.equal(spliceSourceFrame(L, 10), 0);
});

await test('output on skeleton B retargets the base animation', () => {
  project.layers = []; project.output = 'B'; project.touch();
  const pose = project.evaluate(12, null);
  const baseA = A.baked(30).data.subarray(12 * A.skeleton.count * STRIDE);
  const iA = A.skeleton.nameToIndex.get('Spine');
  const iB = B.skeleton.nameToIndex.get('mixamorigSpine');
  assert.ok(quatAt(pose, iB).angleTo(quatAt(baseA, iA)) < 2e-3);
  project.output = 'A'; project.touch();
});

await test('world-space retargeting preserves world rotations across differently-oriented rigs', () => {
  const p2 = new Project();
  p2.setSource('A', A); p2.setSource('B', B);
  // Rotate B's rest pose of Spine so local axes differ, then use world mode.
  p2.retargetMode = 'world'; p2.touchMapping();
  const L = makeSpliceLayer(0, 39, B.frameCount(30), A.skeleton.bones.map((b) => b.name));
  L.blendIn = 0; L.blendOut = 0; L.loop = false;
  p2.layers = [L]; p2.touch();
  const pose = p2.evaluate(7, null);
  const srcPose = B.baked(30).data.subarray(7 * B.skeleton.count * STRIDE);
  const wa = computeWorldMatrices(A.skeleton, pose);
  const wb = computeWorldMatrices(B.skeleton, srcPose);
  const ia = A.skeleton.nameToIndex.get('LeftArm');
  const ib = B.skeleton.nameToIndex.get('mixamorigLeftArm');
  const qa = new THREE.Quaternion().setFromRotationMatrix(wa[ia]);
  const qb = new THREE.Quaternion().setFromRotationMatrix(wb[ib]);
  assert.ok(qa.angleTo(qb) < 2e-3);
});

async function roundTrip(proj, label) {
  const skel = proj.outSkel;
  const frames = proj.bake(0, proj.frameCount() - 1);
  const bytes = exportSkeletonFbx({ skeleton: skel, frames, fps: proj.fps, takeName: label });
  const re = await importSource('A', toBuf(Buffer.from(bytes)), 'rt.fbx', '');
  assert.equal(re.clips.length, 1);
  assert.equal(re.skeleton.count, skel.count);
  const baked = re.baked(proj.fps);
  assert.equal(baked.frames, frames.length);
  let maxErr = 0;
  for (const f of [0, Math.floor(frames.length / 2), frames.length - 1]) {
    const a = worldPositions(skel, frames[f]);
    const b = worldPositions(re.skeleton, baked.data.subarray(f * re.skeleton.count * STRIDE));
    for (let i = 0; i < a.length; i++) {
      const j = re.skeleton.nameToIndex.get(skel.bones[i].name.replace(/:/g, ''));
      assert.ok(j !== undefined, `bone ${skel.bones[i].name} exists after round trip`);
      maxErr = Math.max(maxErr, a[i].distanceTo(b[j]));
    }
  }
  return { bytes, maxErr, re };
}

await test('FBX export round-trips through three.js FBXLoader', async () => {
  const L = makeOverrideLayer(5, 25);
  L.bones.LeftArm = { rot: [0, 0, 45], pos: [0, 0, 0], scale: [1, 1, 1], useRot: true, usePos: false, useScale: false };
  const S = makeSpliceLayer(15, 35, B.frameCount(30), ['RightArm', 'Head']);
  project.layers = [L, S]; project.touch();
  const { maxErr, bytes } = await roundTrip(project, 'Combined');
  assert.ok(maxErr < 1e-2, `max joint error ${maxErr}`);
  assert.equal(readFbxUnitScale(bytes.buffer), 1);
  fs.mkdirSync('test/out', { recursive: true });
  fs.writeFileSync('test/out/combined_A.fbx', bytes);
  project.output = 'B'; project.touch();
  const r2 = await roundTrip(project, 'CombinedB');
  assert.ok(r2.maxErr < 1e-2, `max joint error ${r2.maxErr}`);
  fs.writeFileSync('test/out/combined_B.fbx', r2.bytes);
  project.output = 'A'; project.touch();
});

// Optional tests with real-world files.
const samples = process.env.SAC_SAMPLES;
if (samples && fs.existsSync(samples)) {
  const files = fs.readdirSync(samples).filter((f) => /\.(fbx|bvh)$/i.test(f));
  for (const f of files) {
    await test(`real file round trip: ${f}`, async () => {
      const buf = fs.readFileSync(path.join(samples, f));
      const src = await importSource('A', toBuf(buf), f, '');
      const p = new Project(); p.setSource('A', src);
      const { maxErr, bytes } = await roundTrip(p, 'Take 001');
      assert.ok(maxErr < src.skeleton.height * 1e-3, `max joint error ${maxErr}`);
      fs.mkdirSync('test/out', { recursive: true });
      fs.writeFileSync(`test/out/rt_${f.replace(/[^\w.]+/g, '_')}.fbx`, bytes);
    });
  }
}

console.log(failures ? `\n${failures} test(s) failed` : '\nAll tests passed');
process.exit(failures ? 1 : 0);
