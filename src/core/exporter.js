// Build a skeletal-animation FBX from a skeleton and baked per-frame poses.

import * as THREE from 'three';
import { STRIDE } from './skeleton.js';
import { FbxNode, P, P70, encodeFbx, FILE_ID, CREATION_TIME, KTIME_PER_SECOND } from './fbxWriter.js';

const RAD2DEG = 180 / Math.PI;
const TWO_PI = Math.PI * 2;

// FBX "eEulerXYZ" (X applied first) == three.js Euler order 'ZYX'.
const _e = new THREE.Euler(0, 0, 0, 'ZYX');
const _q = new THREE.Quaternion();

function unwrapNear(a, ref) {
  return a + TWO_PI * Math.round((ref - a) / TWO_PI);
}

/** Quaternion -> FBX XYZ euler (radians) choosing the solution closest to `prev`. */
function quatToFbxEuler(x, y, z, w, prev) {
  _q.set(x, y, z, w);
  _e.setFromQuaternion(_q, 'ZYX');
  const a = [_e.x, _e.y, _e.z];
  if (!prev) return a;
  const b = [_e.x + Math.PI, Math.PI - _e.y, _e.z + Math.PI];
  for (let i = 0; i < 3; i++) { a[i] = unwrapNear(a[i], prev[i]); b[i] = unwrapNear(b[i], prev[i]); }
  const da = Math.abs(a[0] - prev[0]) + Math.abs(a[1] - prev[1]) + Math.abs(a[2] - prev[2]);
  const db = Math.abs(b[0] - prev[0]) + Math.abs(b[1] - prev[1]) + Math.abs(b[2] - prev[2]);
  return db < da ? b : a;
}

const TIME_MODES = { 120: 1, 100: 2, 60: 3, 50: 4, 48: 5, 30: 6, 25: 10, 24: 11, 96: 15, 72: 16 };

function ktime(frame, fps) {
  return BigInt(Math.round((frame / fps) * KTIME_PER_SECOND));
}

/** Mixamo rigs lose the ':' in "mixamorig:Hips" when loaded; put it back for engine compatibility. */
export function restoreMixamoName(name) {
  return name.replace(/^(mixamorig\d*)(?=[A-Z])/, '$1:');
}

/**
 * @param {object} opts
 * @param {import('./skeleton.js').Skeleton} opts.skeleton
 * @param {Float32Array[]} opts.frames  local poses, one per frame
 * @param {number} opts.fps
 * @param {string} [opts.takeName]
 * @param {number} [opts.unitScaleFactor] FBX UnitScaleFactor (1 = centimetres, 100 = metres)
 * @param {number} [opts.translationScale] multiplier applied to all translations
 * @param {boolean} [opts.mixamoNames]
 * @returns {Uint8Array}
 */
export function exportSkeletonFbx(opts) {
  const {
    skeleton, frames, fps, takeName = 'Take 001', unitScaleFactor = 1,
    translationScale = 1, mixamoNames = true, creator = 'Simple Animation Combiner',
  } = opts;
  const nFrames = frames.length;
  const ts = translationScale;
  let nextId = 1000000;
  const newId = () => nextId++;

  const objects = new FbxNode('Objects');
  const connections = new FbxNode('Connections');
  const conOO = (c, p) => connections.add(new FbxNode('C', [P.str('OO'), P.i64(c), P.i64(p)]));
  const conOP = (c, p, prop) => connections.add(new FbxNode('C', [P.str('OP'), P.i64(c), P.i64(p), P.str(prop)]));
  const counts = { Model: 0, NodeAttribute: 0, AnimationCurveNode: 0, AnimationCurve: 0 };

  const boneName = (n) => (mixamoNames ? restoreMixamoName(n) : n);

  function addModel(name, type, t, rDeg, s) {
    const id = newId();
    const attrId = newId();
    objects.add(new FbxNode('NodeAttribute', [P.i64(attrId), P.str(`${name}\x00\x01NodeAttribute`), P.str(type)], [
      new FbxNode('Properties70', [], type === 'LimbNode' ? [P70.double('Size', 100)] : []),
      new FbxNode('TypeFlags', [P.str(type === 'LimbNode' ? 'Skeleton' : 'Null')]),
    ]));
    objects.add(new FbxNode('Model', [P.i64(id), P.str(`${name}\x00\x01Model`), P.str(type)], [
      new FbxNode('Version', [P.i32(232)]),
      new FbxNode('Properties70', [], [
        P70.enum('InheritType', 1),
        P70.int('DefaultAttributeIndex', 0),
        P70.vec('Lcl Translation', 'Lcl Translation', '', 'A', ...t),
        P70.vec('Lcl Rotation', 'Lcl Rotation', '', 'A', ...rDeg),
        P70.vec('Lcl Scaling', 'Lcl Scaling', '', 'A', ...s),
      ]),
      new FbxNode('Shading', [P.bool(true)]),
      new FbxNode('Culling', [P.str('CullingOff')]),
    ]));
    conOO(attrId, id);
    counts.Model++; counts.NodeAttribute++;
    return id;
  }

  // --- Hierarchy ---------------------------------------------------------
  const parentNullIds = new Map(); // key -> model id
  const modelIds = [];
  const m = new THREE.Matrix4();
  for (let i = 0; i < skeleton.count; i++) {
    const b = skeleton.bones[i];
    const k = i * STRIDE;
    const rp = skeleton.restPose;
    const t = [rp[k] * ts, rp[k + 1] * ts, rp[k + 2] * ts];
    const r = quatToFbxEuler(rp[k + 3], rp[k + 4], rp[k + 5], rp[k + 6]).map((v) => v * RAD2DEG);
    const s = [rp[k + 7], rp[k + 8], rp[k + 9]];
    const id = addModel(boneName(b.name), 'LimbNode', t, r, s);
    modelIds.push(id);
    if (b.parent >= 0) { conOO(id, modelIds[b.parent]); continue; }
    m.copy(b.parentMatrix);
    if (m.equals(new THREE.Matrix4())) { conOO(id, 0); continue; }
    const key = m.elements.map((v) => v.toFixed(6)).join(',');
    let nullId = parentNullIds.get(key);
    if (!nullId) {
      const pos = new THREE.Vector3(), quat = new THREE.Quaternion(), scl = new THREE.Vector3();
      m.decompose(pos, quat, scl);
      const nr = quatToFbxEuler(quat.x, quat.y, quat.z, quat.w).map((v) => v * RAD2DEG);
      nullId = addModel(b.parentName || 'Armature', 'Null', [pos.x * ts, pos.y * ts, pos.z * ts], nr, scl.toArray());
      conOO(nullId, 0);
      parentNullIds.set(key, nullId);
    }
    conOO(id, nullId);
  }

  // --- Animation ---------------------------------------------------------
  const stackId = newId();
  const layerId = newId();
  const tStart = 0n;
  const tStop = ktime(Math.max(0, nFrames - 1), fps);
  objects.add(new FbxNode('AnimationStack', [P.i64(stackId), P.str(`${takeName}\x00\x01AnimStack`), P.str('')], [
    new FbxNode('Properties70', [], [
      P70.ktime('LocalStart', tStart), P70.ktime('LocalStop', tStop),
      P70.ktime('ReferenceStart', tStart), P70.ktime('ReferenceStop', tStop),
    ]),
  ]));
  objects.add(new FbxNode('AnimationLayer', [P.i64(layerId), P.str('BaseLayer\x00\x01AnimLayer'), P.str('')]));
  conOO(layerId, stackId);

  const keyTimes = new Array(nFrames);
  for (let f = 0; f < nFrames; f++) keyTimes[f] = ktime(f, fps);

  function addChannel(modelId, prop, short, values) {
    const cnId = newId();
    objects.add(new FbxNode('AnimationCurveNode', [P.i64(cnId), P.str(`${short}\x00\x01AnimCurveNode`), P.str('')], [
      new FbxNode('Properties70', [], [
        P70.number('d|X', values[0][0]), P70.number('d|Y', values[1][0]), P70.number('d|Z', values[2][0]),
      ]),
    ]));
    conOO(cnId, layerId);
    conOP(cnId, modelId, prop);
    counts.AnimationCurveNode++;
    ['d|X', 'd|Y', 'd|Z'].forEach((axis, c) => {
      const cid = newId();
      objects.add(new FbxNode('AnimationCurve', [P.i64(cid), P.str('\x00\x01AnimCurve'), P.str('')], [
        new FbxNode('Default', [P.f64(values[c][0])]),
        new FbxNode('KeyVer', [P.i32(4009)]),
        new FbxNode('KeyTime', [P.i64a(keyTimes)]),
        new FbxNode('KeyValueFloat', [P.f32a(values[c])]),
        new FbxNode('KeyAttrFlags', [P.i32a([(1 << 2) | (1 << 8)])]), // linear interpolation
        new FbxNode('KeyAttrDataFloat', [P.f32a([0, 0, 0, 0])]),
        new FbxNode('KeyAttrRefCount', [P.i32a([nFrames])]),
      ]));
      conOP(cid, cnId, axis);
      counts.AnimationCurve++;
    });
  }

  for (let i = 0; i < skeleton.count; i++) {
    const k = i * STRIDE;
    const T = [new Float32Array(nFrames), new Float32Array(nFrames), new Float32Array(nFrames)];
    const R = [new Float32Array(nFrames), new Float32Array(nFrames), new Float32Array(nFrames)];
    const S = [new Float32Array(nFrames), new Float32Array(nFrames), new Float32Array(nFrames)];
    let prev = null;
    let scaleVaries = false;
    for (let f = 0; f < nFrames; f++) {
      const p = frames[f];
      const e = quatToFbxEuler(p[k + 3], p[k + 4], p[k + 5], p[k + 6], prev);
      prev = e;
      for (let c = 0; c < 3; c++) {
        T[c][f] = p[k + c] * ts;
        R[c][f] = e[c] * RAD2DEG;
        S[c][f] = p[k + 7 + c];
        if (Math.abs(S[c][f] - 1) > 1e-5) scaleVaries = true;
      }
    }
    addChannel(modelIds[i], 'Lcl Translation', 'T', T);
    addChannel(modelIds[i], 'Lcl Rotation', 'R', R);
    if (scaleVaries) addChannel(modelIds[i], 'Lcl Scaling', 'S', S);
  }

  // --- File sections -----------------------------------------------------
  const now = new Date();
  const header = new FbxNode('FBXHeaderExtension', [], [
    new FbxNode('FBXHeaderVersion', [P.i32(1003)]),
    new FbxNode('FBXVersion', [P.i32(7400)]),
    new FbxNode('EncryptionType', [P.i32(0)]),
    new FbxNode('CreationTimeStamp', [], [
      new FbxNode('Version', [P.i32(1000)]),
      new FbxNode('Year', [P.i32(now.getFullYear())]),
      new FbxNode('Month', [P.i32(now.getMonth() + 1)]),
      new FbxNode('Day', [P.i32(now.getDate())]),
      new FbxNode('Hour', [P.i32(now.getHours())]),
      new FbxNode('Minute', [P.i32(now.getMinutes())]),
      new FbxNode('Second', [P.i32(now.getSeconds())]),
      new FbxNode('Millisecond', [P.i32(0)]),
    ]),
    new FbxNode('Creator', [P.str(creator)]),
    new FbxNode('SceneInfo', [P.str('GlobalInfo\x00\x01SceneInfo'), P.str('UserData')], [
      new FbxNode('Type', [P.str('UserData')]),
      new FbxNode('Version', [P.i32(100)]),
      new FbxNode('MetaData', [], [
        new FbxNode('Version', [P.i32(100)]),
        new FbxNode('Title', [P.str('')]),
        new FbxNode('Subject', [P.str('')]),
        new FbxNode('Author', [P.str('')]),
        new FbxNode('Keywords', [P.str('')]),
        new FbxNode('Revision', [P.str('')]),
        new FbxNode('Comment', [P.str('')]),
      ]),
    ]),
  ]);

  const timeMode = TIME_MODES[Math.round(fps)] && Math.abs(fps - Math.round(fps)) < 1e-6 ? TIME_MODES[Math.round(fps)] : 14;
  const globalSettings = new FbxNode('GlobalSettings', [], [
    new FbxNode('Version', [P.i32(1000)]),
    new FbxNode('Properties70', [], [
      P70.int('UpAxis', 1), P70.int('UpAxisSign', 1),
      P70.int('FrontAxis', 2), P70.int('FrontAxisSign', 1),
      P70.int('CoordAxis', 0), P70.int('CoordAxisSign', 1),
      P70.int('OriginalUpAxis', 1), P70.int('OriginalUpAxisSign', 1),
      P70.double('UnitScaleFactor', unitScaleFactor),
      P70.double('OriginalUnitScaleFactor', unitScaleFactor),
      P70.color('AmbientColor', 0, 0, 0),
      P70.string('DefaultCamera', 'Producer Perspective'),
      P70.enum('TimeMode', timeMode),
      P70.enum('TimeProtocol', 2),
      P70.enum('SnapOnFrameMode', 0),
      P70.ktime('TimeSpanStart', tStart),
      P70.ktime('TimeSpanStop', tStop),
      P70.double('CustomFrameRate', fps),
      P70.ktime('CurrentTimeMarker', -1),
    ]),
  ]);

  const docId = newId();
  const documents = new FbxNode('Documents', [], [
    new FbxNode('Count', [P.i32(1)]),
    new FbxNode('Document', [P.i64(docId), P.str('Scene'), P.str('Scene')], [
      new FbxNode('Properties70', [], [P70.object('SourceObject'), P70.string('ActiveAnimStackName', takeName)]),
      new FbxNode('RootNode', [P.i64(0)]),
    ]),
  ]);

  const typeCount = (type, n) => new FbxNode('ObjectType', [P.str(type)], [new FbxNode('Count', [P.i32(n)])]);
  const total = 1 + counts.Model + counts.NodeAttribute + 2 + counts.AnimationCurveNode + counts.AnimationCurve;
  const definitions = new FbxNode('Definitions', [], [
    new FbxNode('Version', [P.i32(100)]),
    new FbxNode('Count', [P.i32(total)]),
    typeCount('GlobalSettings', 1),
    typeCount('Model', counts.Model),
    typeCount('NodeAttribute', counts.NodeAttribute),
    typeCount('AnimationStack', 1),
    typeCount('AnimationLayer', 1),
    typeCount('AnimationCurveNode', counts.AnimationCurveNode),
    typeCount('AnimationCurve', counts.AnimationCurve),
  ]);

  const takes = new FbxNode('Takes', [], [
    new FbxNode('Current', [P.str('')]),
    new FbxNode('Take', [P.str(takeName)], [
      new FbxNode('FileName', [P.str(`${takeName.replace(/[^\w-]+/g, '_')}.tak`)]),
      new FbxNode('LocalTime', [P.i64(tStart), P.i64(tStop)]),
      new FbxNode('ReferenceTime', [P.i64(tStart), P.i64(tStop)]),
    ]),
  ]);

  return encodeFbx([
    header,
    new FbxNode('FileId', [P.raw(FILE_ID)]),
    new FbxNode('CreationTime', [P.str(CREATION_TIME)]),
    new FbxNode('Creator', [P.str(creator)]),
    globalSettings,
    documents,
    new FbxNode('References'),
    definitions,
    objects,
    connections,
    takes,
  ]);
}

/** Read UnitScaleFactor from an FBX file (binary or ASCII). Returns null if not found. */
export function readFbxUnitScale(buffer) {
  const bytes = new Uint8Array(buffer);
  const head = new TextDecoder().decode(bytes.subarray(0, 20));
  if (head.startsWith('Kaydara FBX Binary')) {
    const needle = new TextEncoder().encode('UnitScaleFactor');
    outer: for (let i = 0; i < bytes.length - needle.length; i++) {
      for (let j = 0; j < needle.length; j++) if (bytes[i + j] !== needle[j]) continue outer;
      // Skip the following three string properties ("double", "Number", "") then read 'D'.
      let p = i + needle.length;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let s = 0; s < 3; s++) {
        if (bytes[p] !== 0x53) continue outer; // 'S'
        p += 5 + view.getUint32(p + 1, true);
      }
      if (bytes[p] === 0x44) return view.getFloat64(p + 1, true); // 'D'
    }
    return null;
  }
  const text = new TextDecoder().decode(bytes);
  const mt = /"UnitScaleFactor",\s*"double",\s*"Number",\s*"[^"]*",\s*([-+0-9.eE]+)/.exec(text);
  return mt ? parseFloat(mt[1]) : null;
}
