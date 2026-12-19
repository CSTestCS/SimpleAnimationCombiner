// Project model and the per-frame evaluation of base animation + edit layers.

import * as THREE from 'three';
import { STRIDE, sampleClip, samplePose, restClip, guessFps } from './skeleton.js';
import { autoMap, mappingIndices, directCompatible, Retargeter } from './retarget.js';

/** One imported animation file. */
export class Source {
  constructor({ id, fileName, root, clips, skeleton, meshCount = 0 }) {
    this.id = id;
    this.fileName = fileName;
    this.root = root;
    this.clips = clips;
    this.skeleton = skeleton;
    this.meshCount = meshCount;
    this.clipIndex = clips.length ? 0 : -1;
    this.cache = new Map();
    this.nativeFps = clips.length ? guessFps(clips[0]) : 30;
    /** Optional per-frame solver run while baking (MMD IK / grant bones). */
    this.postSample = null;
  }
  get clip() { return this.clipIndex >= 0 ? this.clips[this.clipIndex] : null; }
  /** Baked frames of the active clip at the given frame rate. */
  baked(fps) {
    const key = `${this.clipIndex}@${fps}`;
    let c = this.cache.get(key);
    if (!c) {
      c = this.clip ? sampleClip(this.root, this.skeleton, this.clip, fps, this.postSample) : restClip(this.skeleton, fps);
      this.cache.set(key, c);
    }
    return c;
  }
  frameCount(fps) { return this.baked(fps).frames; }
}

let layerSeq = 1;
const newLayerId = () => `L${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export function makeOverrideLayer(start, end) {
  return {
    id: newLayerId(), type: 'override', name: `Bone Override ${layerSeq++}`, enabled: true,
    start, end, blendIn: 0, blendOut: 0, weight: 1,
    mode: 'additive', // 'additive' | 'absolute'
    bones: {}, // boneName -> { rot:[x,y,z] deg, pos:[x,y,z], scale:[x,y,z], useRot, usePos, useScale }
  };
}

export function makeOverrideBone(mode, pose, idx) {
  if (mode === 'absolute' && pose && idx >= 0) {
    const k = idx * STRIDE;
    const e = new THREE.Euler().setFromQuaternion(new THREE.Quaternion(pose[k + 3], pose[k + 4], pose[k + 5], pose[k + 6]));
    return {
      rot: [e.x, e.y, e.z].map(THREE.MathUtils.radToDeg),
      pos: [pose[k], pose[k + 1], pose[k + 2]],
      scale: [pose[k + 7], pose[k + 8], pose[k + 9]],
      useRot: true, usePos: false, useScale: false,
    };
  }
  return { rot: [0, 0, 0], pos: [0, 0, 0], scale: [1, 1, 1], useRot: true, usePos: true, useScale: true };
}

export function makeSpliceLayer(start, end, srcFrames, boneNames) {
  return {
    id: newLayerId(), type: 'splice', name: `Splice ${layerSeq++}`, enabled: true,
    start, end, blendIn: 5, blendOut: 5, weight: 1,
    srcStart: 0, srcEnd: Math.max(0, srcFrames - 1),
    timing: 'speed', // 'speed' | 'stretch'
    speed: 1, loop: true,
    rootMotion: 'none', // 'none' | 'absolute' | 'relative'
    bones: boneNames.slice(),
  };
}

const smooth = (w) => w * w * (3 - 2 * w);

export function layerWeight(L, f) {
  if (!L.enabled || f < L.start || f > L.end) return 0;
  let w = 1;
  if (L.blendIn > 0 && f < L.start + L.blendIn) w = Math.min(w, (f - L.start) / L.blendIn);
  if (L.blendOut > 0 && f > L.end - L.blendOut) w = Math.min(w, (L.end - f) / L.blendOut);
  return smooth(Math.max(0, Math.min(1, w))) * (L.weight ?? 1);
}

export function spliceSourceFrame(L, f) {
  const rel = f - L.start;
  const len = L.srcEnd - L.srcStart;
  if (L.timing === 'stretch') {
    const span = Math.max(1, L.end - L.start);
    return L.srcStart + rel * len / span;
  }
  const s = rel * Math.max(0.001, L.speed);
  if (L.loop && len > 0) return L.srcStart + (((s % len) + len) % len);
  return Math.min(L.srcStart + s, L.srcEnd);
}

const _q0 = new THREE.Quaternion();
const _q1 = new THREE.Quaternion();
const _e = new THREE.Euler();
const _id = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();

export class Project {
  constructor() {
    this.sources = { A: null, B: null };
    this.output = 'A';
    this.fps = 30;
    this.layers = [];
    this.mapAuto = {};
    this.mapManual = {}; // A bone name -> B bone name ('' = explicitly unmapped)
    this.retargetMode = 'auto'; // 'auto' | 'direct' | 'world'
    this.version = 0;
    this._rt = new Map();
    this._caches = new Map();
    this._tmp = {};
  }

  touch() { this.version++; this._caches.clear(); }
  touchMapping() { this._rt.clear(); this.touch(); }

  setSource(id, src) {
    this.sources[id] = src;
    if (id === 'A' && src) this.fps = src.nativeFps;
    if (!this.sources.B && this.output === 'B') this.output = 'A';
    this.recomputeAutoMap();
  }

  swapSources() {
    const { A, B } = this.sources;
    this.sources = { A: B, B: A };
    if (this.sources.A) { this.sources.A.id = 'A'; }
    if (this.sources.B) { this.sources.B.id = 'B'; }
    const inv = {};
    for (const [a, b] of Object.entries(this.mapManual)) if (b) inv[b] = a;
    this.mapManual = inv;
    this.output = this.output === 'A' ? 'B' : 'A';
    this.recomputeAutoMap();
  }

  recomputeAutoMap() {
    const { A, B } = this.sources;
    this.mapAuto = A && B ? autoMap(A.skeleton, B.skeleton) : {};
    this.touchMapping();
  }

  /** Effective A->B bone name map (auto + manual edits). */
  get mapAB() {
    const m = { ...this.mapAuto };
    for (const [a, b] of Object.entries(this.mapManual)) {
      if (b) { for (const k of Object.keys(m)) if (m[k] === b) delete m[k]; m[a] = b; } else delete m[a];
    }
    return m;
  }

  get outSource() { return this.sources[this.output] || this.sources.A; }
  get outSkel() { return this.outSource ? this.outSource.skeleton : null; }
  otherId(id) { return id === 'A' ? 'B' : 'A'; }

  /** Retargeter that maps skeleton `srcId` onto skeleton `tgtId`. */
  retargeter(tgtId) {
    const key = tgtId;
    let r = this._rt.get(key);
    if (!r) {
      const { A, B } = this.sources;
      const map = mappingIndices(this.mapAB, A.skeleton, B.skeleton, tgtId);
      const tgt = this.sources[tgtId].skeleton;
      const src = this.sources[this.otherId(tgtId)].skeleton;
      let mode = this.retargetMode;
      if (mode === 'auto') mode = directCompatible(tgt, src, map) ? 'direct' : 'world';
      r = new Retargeter(tgt, src, map, mode);
      this._rt.set(key, r);
    }
    return r;
  }

  resolvedRetargetMode() {
    if (!this.sources.A || !this.sources.B) return null;
    return this.retargeter('A').mode;
  }

  baseFrames() { return this.sources.A ? this.sources.A.frameCount(this.fps) : 1; }
  frameCount() {
    let n = this.baseFrames();
    for (const L of this.layers) if (L.enabled) n = Math.max(n, Math.floor(L.end) + 1);
    return n;
  }

  /** Resolve a bone name (from either skeleton) to an index in the output skeleton. */
  resolveBone(name) {
    const skel = this.outSkel;
    if (!skel) return -1;
    const direct = skel.nameToIndex.get(name);
    if (direct !== undefined) return direct;
    if (!this.sources.A || !this.sources.B) return -1;
    const cacheKey = `resolve:${this.output}`;
    let m = this._caches.get(cacheKey);
    if (!m) {
      m = new Map();
      for (const [a, b] of Object.entries(this.mapAB)) {
        if (this.output === 'B') m.set(a, skel.nameToIndex.get(b));
        else m.set(b, skel.nameToIndex.get(a));
      }
      this._caches.set(cacheKey, m);
    }
    const r = m.get(name);
    return r === undefined ? -1 : r;
  }

  _tmpPose(key, n) {
    let t = this._tmp[key];
    if (!t || t.length !== n * STRIDE) { t = new Float32Array(n * STRIDE); this._tmp[key] = t; }
    return t;
  }

  /** Base animation (A's clip) expressed on the output skeleton. */
  basePose(frame, out) {
    const A = this.sources.A;
    const skel = this.outSkel;
    if (!A) return out;
    if (this.output === 'A' || !this.sources.B) {
      samplePose(A.baked(this.fps), frame, out);
    } else {
      const srcPose = this._tmpPose('baseSrc', A.skeleton.count);
      samplePose(A.baked(this.fps), frame, srcPose);
      this.retargeter('B').retarget(srcPose, skel.restPose, out, true);
    }
    return out;
  }

  /**
   * Evaluate the final pose of the output skeleton.
   * @param {number} frame
   * @param {Float32Array} out
   * @param {number} until evaluate only layers with index < until
   */
  evaluate(frame, out, until = Infinity) {
    const skel = this.outSkel;
    if (!skel) return out;
    if (!out) out = new Float32Array(skel.count * STRIDE);
    this.basePose(frame, out);
    const n = Math.min(until, this.layers.length);
    for (let li = 0; li < n; li++) {
      const L = this.layers[li];
      const w = layerWeight(L, frame);
      if (w <= 0) continue;
      if (L.type === 'override') this._applyOverride(L, w, out);
      else if (L.type === 'splice') this._applySplice(L, li, frame, w, out);
    }
    return out;
  }

  _applyOverride(L, w, out) {
    for (const [name, o] of Object.entries(L.bones)) {
      const i = this.resolveBone(name);
      if (i < 0) continue;
      const k = i * STRIDE;
      if (o.useRot) {
        _e.set(...o.rot.map(THREE.MathUtils.degToRad));
        _q1.setFromEuler(_e);
        _q0.set(out[k + 3], out[k + 4], out[k + 5], out[k + 6]);
        if (L.mode === 'absolute') _q0.slerp(_q1, w);
        else _q0.multiply(_id.identity().slerp(_q1, w));
        out[k + 3] = _q0.x; out[k + 4] = _q0.y; out[k + 5] = _q0.z; out[k + 6] = _q0.w;
      }
      for (let c = 0; c < 3; c++) {
        if (o.usePos) {
          if (L.mode === 'absolute') out[k + c] += (o.pos[c] - out[k + c]) * w;
          else out[k + c] += o.pos[c] * w;
        }
        if (o.useScale) {
          if (L.mode === 'absolute') out[k + 7 + c] += (o.scale[c] - out[k + 7 + c]) * w;
          else out[k + 7 + c] *= 1 + (o.scale[c] - 1) * w;
        }
      }
    }
  }

  /** Pose of the secondary animation (B), at a source frame, on the output skeleton. */
  _splicePose(srcFrame, fallback, out, translate) {
    const B = this.sources.B;
    if (this.output === 'B') {
      samplePose(B.baked(this.fps), srcFrame, out);
      return { mapped: null, trans: null };
    }
    const srcPose = this._tmpPose('spliceSrc', B.skeleton.count);
    samplePose(B.baked(this.fps), srcFrame, srcPose);
    const rt = this.retargeter('A');
    rt.retarget(srcPose, fallback, out, translate);
    return { mapped: rt.map, trans: rt.transBone };
  }

  _selection(L) {
    const key = `sel:${L.id}`;
    let sel = this._caches.get(key);
    if (!sel) {
      sel = new Uint8Array(this.outSkel.count);
      for (const name of L.bones) { const i = this.resolveBone(name); if (i >= 0) sel[i] = 1; }
      this._caches.set(key, sel);
    }
    return sel;
  }

  _rootBones() {
    let r = this._caches.get('rootBones');
    if (!r) {
      const skel = this.outSkel;
      r = new Uint8Array(skel.count);
      if (this.output === 'A' && this.sources.B) {
        const rt = this.retargeter('A');
        for (let i = 0; i < skel.count; i++) r[i] = rt.transBone[i];
      } else {
        // On its own skeleton the translation bones are the top-level bones.
        for (let i = 0; i < skel.count; i++) r[i] = skel.bones[i].parent < 0 ? 1 : 0;
        // Prefer the first bone with children if the root is a static "Root" bone (e.g. hips below root).
        for (let i = 0; i < skel.count; i++) {
          if (skel.bones[i].parent >= 0 && skel.bones[skel.bones[i].parent].parent < 0 && /hip|pelvis/i.test(skel.bones[i].name)) r[i] = 1;
        }
      }
      this._caches.set('rootBones', r);
    }
    return r;
  }

  _applySplice(L, li, frame, w, out) {
    if (!this.sources.B) return;
    const skel = this.outSkel;
    const tmp = this._tmpPose(`splice${li}`, skel.count);
    const translate = L.rootMotion !== 'none';
    const sf = spliceSourceFrame(L, frame);
    const { mapped } = this._splicePose(sf, out, tmp, translate);
    const sel = this._selection(L);
    const roots = translate ? this._rootBones() : null;
    const offset = L.rootMotion === 'relative' ? this._relativeOffset(L, li) : null;
    for (let i = 0; i < skel.count; i++) {
      if (!sel[i] || (mapped && mapped[i] < 0)) continue;
      const k = i * STRIDE;
      _q0.set(out[k + 3], out[k + 4], out[k + 5], out[k + 6]);
      _q1.set(tmp[k + 3], tmp[k + 4], tmp[k + 5], tmp[k + 6]);
      _q0.slerp(_q1, w);
      out[k + 3] = _q0.x; out[k + 4] = _q0.y; out[k + 5] = _q0.z; out[k + 6] = _q0.w;
      if (roots && roots[i]) {
        for (let c = 0; c < 3; c++) {
          const target = tmp[k + c] + (offset ? offset[k + c] : 0);
          out[k + c] += (target - out[k + c]) * w;
        }
      }
    }
  }

  /** Offset that makes a 'relative' splice start where the animation underneath is (horizontally). */
  _relativeOffset(L, li) {
    const key = `rel:${L.id}`;
    let off = this._caches.get(key);
    if (off) return off;
    const skel = this.outSkel;
    off = new Float32Array(skel.count * STRIDE);
    const below = this.evaluate(L.start, new Float32Array(skel.count * STRIDE), li);
    const src = new Float32Array(skel.count * STRIDE);
    this._splicePose(spliceSourceFrame(L, L.start), below, src, true);
    const roots = this._rootBones();
    for (let i = 0; i < skel.count; i++) {
      if (!roots[i]) continue;
      const b = skel.bones[i];
      const parentM = b.parent >= 0 ? skel.restWorldMat[b.parent] : b.parentMatrix;
      // World up expressed in the parent's local space: keep vertical position absolute.
      _m.copy(parentM).invert();
      const up = new THREE.Vector3(0, 1, 0).transformDirection(_m);
      const k = i * STRIDE;
      _v.set(below[k] - src[k], below[k + 1] - src[k + 1], below[k + 2] - src[k + 2]);
      _v.addScaledVector(up, -_v.dot(up));
      off[k] = _v.x; off[k + 1] = _v.y; off[k + 2] = _v.z;
    }
    this._caches.set(key, off);
    return off;
  }

  /** Evaluate every frame in [start, end] for export. */
  bake(start, end) {
    const skel = this.outSkel;
    const frames = [];
    for (let f = start; f <= end; f++) frames.push(this.evaluate(f, new Float32Array(skel.count * STRIDE)));
    return frames;
  }
}
