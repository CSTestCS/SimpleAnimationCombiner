// Bone mapping between two skeletons and pose retargeting.

import * as THREE from 'three';
import { STRIDE, computeWorldMatrices } from './skeleton.js';
import { mmdBoneToEnglish } from './mmdNames.js';

const PREFIXES = /^(mixamorig\d*|mixamo|bip0*1|biped|bip|def|bn|jnt|bone|cc_base|rig|armature|skeleton|root_?bone)(?=[^a-z]|$)[\s_\-.:]*/;

/** Normalise a bone name for fuzzy matching across rigs. */
export function normalizeBoneName(name) {
  const mmd = mmdBoneToEnglish(name);
  if (mmd) return mmd;
  let s = String(name).toLowerCase();
  s = s.replace(/^.*[:|]/, '');
  s = s.replace(/^mixamorig\d*/, '');
  for (let i = 0; i < 2; i++) s = s.replace(PREFIXES, '');
  s = s.replace(/^(b|j)[_\-.]/, '');
  s = s.replace(/[^a-z0-9]/g, '');
  s = s.replace(/left/g, 'l').replace(/right/g, 'r');
  return s;
}

/**
 * Auto-map bones of skeleton A to skeleton B.
 * @returns {Object<string,string>} A bone name -> B bone name
 */
export function autoMap(skelA, skelB) {
  const map = {};
  const usedB = new Set();
  for (const b of skelA.bones) {
    if (skelB.nameToIndex.has(b.name)) { map[b.name] = b.name; usedB.add(b.name); }
  }
  const normB = new Map();
  for (const b of skelB.bones) {
    if (usedB.has(b.name)) continue;
    const n = normalizeBoneName(b.name);
    if (n && !normB.has(n)) normB.set(n, b.name);
  }
  for (const b of skelA.bones) {
    if (map[b.name]) continue;
    const hit = normB.get(normalizeBoneName(b.name));
    if (hit && !usedB.has(hit)) { map[b.name] = hit; usedB.add(hit); }
  }
  return map;
}

/**
 * Convert an A->B name map into an index array target->source.
 * @param {'A'|'B'} targetId which skeleton is the target
 */
export function mappingIndices(mapAB, skelA, skelB, targetId) {
  const tgt = targetId === 'A' ? skelA : skelB;
  const src = targetId === 'A' ? skelB : skelA;
  const out = new Int32Array(tgt.count).fill(-1);
  for (const [a, b] of Object.entries(mapAB)) {
    if (!b) continue;
    const ia = skelA.nameToIndex.get(a);
    const ib = skelB.nameToIndex.get(b);
    if (ia === undefined || ib === undefined) continue;
    if (targetId === 'A') { if (out[ia] < 0) out[ia] = ib; }
    else if (out[ib] < 0) out[ib] = ia;
  }
  return out;
}

/** Mean angle (degrees) between mapped bones' local rest rotations. */
export function restSimilarity(tgt, src, map) {
  let sum = 0, n = 0;
  const a = new THREE.Quaternion(), b = new THREE.Quaternion();
  for (let t = 0; t < tgt.count; t++) {
    const s = map[t];
    if (s < 0) continue;
    a.fromArray(tgt.bones[t].restQuat); b.fromArray(src.bones[s].restQuat);
    sum += THREE.MathUtils.radToDeg(a.angleTo(b)); n++;
  }
  return n ? sum / n : 180;
}

/**
 * Per target bone, the world rotation that turns its rest direction (towards
 * its nearest mapped descendants) onto the source bone's rest direction. This
 * lets a T-pose rig follow an A-pose rig (or vice versa) without a constant
 * offset. Returns the rotations and their mean angle in degrees.
 */
export function restAlignment(tgt, src, map) {
  const align = tgt.bones.map(() => new THREE.Quaternion());
  let sum = 0, n = 0;
  const isDescendant = (skel, i, ancestor) => { for (let p = skel.bones[i].parent; p >= 0; p = skel.bones[p].parent) if (p === ancestor) return true; return false; };
  for (let t = 0; t < tgt.count; t++) {
    const s = map[t];
    if (s < 0) continue;
    // Nearest mapped descendants (skipping unmapped helper/twist bones).
    const found = [];
    const stack = [...tgt.bones[t].children];
    while (stack.length) {
      const c = stack.pop();
      if (map[c] >= 0) { if (isDescendant(src, map[c], s)) found.push(c); } else stack.push(...tgt.bones[c].children);
    }
    if (!found.length) continue;
    const pt = new THREE.Vector3(), ps = new THREE.Vector3();
    for (const c of found) { pt.add(tgt.restWorldPos[c]); ps.add(src.restWorldPos[map[c]]); }
    pt.divideScalar(found.length).sub(tgt.restWorldPos[t]);
    ps.divideScalar(found.length).sub(src.restWorldPos[s]);
    if (pt.lengthSq() < 1e-12 || ps.lengthSq() < 1e-12) continue;
    align[t].setFromUnitVectors(pt.normalize(), ps.normalize());
    sum += THREE.MathUtils.radToDeg(2 * Math.acos(Math.min(1, Math.abs(align[t].w)))); n++;
  }
  return { align, meanAngle: n ? sum / n : 0 };
}

/** Can local rotations be copied directly (same bone axes and same rest pose)? */
export function directCompatible(tgt, src, map) {
  return restSimilarity(tgt, src, map) < 10 && restAlignment(tgt, src, map).meanAngle < 10;
}

const _qa = new THREE.Quaternion();
const _qb = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _mi = new THREE.Matrix4();

/**
 * Retargets poses from a source skeleton onto a target skeleton.
 *
 * Modes:
 *  - 'direct': copy local rotations bone-for-bone (identical / same-convention rigs).
 *  - 'world':  transfer each bone's world-space rotation change relative to its
 *              rest pose (works across rigs whose bone axes differ). Rest poses
 *              are aligned first, so e.g. A-pose and T-pose rigs match up.
 * Root ("hips") translation is always transferred as a world-space offset from
 * the rest position, scaled by the ratio of hip heights.
 */
export class Retargeter {
  constructor(tgt, src, map, mode = 'world') {
    this.tgt = tgt; this.src = src; this.map = map; this.mode = mode;
    this.ratio = tgt.height / src.height;
    // Translation bones: mapped target bones with no mapped ancestor.
    this.transBone = new Uint8Array(tgt.count);
    for (let t = 0; t < tgt.count; t++) {
      if (map[t] < 0) continue;
      let ok = true;
      for (let p = tgt.bones[t].parent; p >= 0; p = tgt.bones[p].parent) if (map[p] >= 0) { ok = false; break; }
      this.transBone[t] = ok ? 1 : 0;
    }
    // Scale root motion by hip height (leg length) rather than overall height,
    // so feet stay on the ground when proportions differ.
    for (let t = 0; t < tgt.count; t++) {
      if (!this.transBone[t]) continue;
      const hs = src.restWorldPos[map[t]].y - src.minY;
      const ht = tgt.restWorldPos[t].y - tgt.minY;
      if (hs > 1e-6 * src.height && ht > 1e-6 * tgt.height) { this.ratio = ht / hs; break; }
    }
    // Pre-computed inverse(source rest world) * align * (target rest world):
    // target world = source world * restDelta.
    const { align } = restAlignment(tgt, src, map);
    this.restDelta = [];
    for (let t = 0; t < tgt.count; t++) {
      const s = map[t];
      if (s < 0) { this.restDelta.push(null); continue; }
      this.restDelta.push(src.restWorldQuat[s].clone().invert().multiply(align[t]).multiply(tgt.restWorldQuat[t]));
    }
    this.parentQuat = tgt.bones.map((b) => b.parentMatrix ? new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().extractRotation(b.parentMatrix)) : null);
    this.srcWorld = src.bones.map(() => new THREE.Matrix4());
    this.srcWorldQuat = src.bones.map(() => new THREE.Quaternion());
    this.tgtWorld = tgt.bones.map(() => new THREE.Matrix4());
    this.tgtWorldQuat = tgt.bones.map(() => new THREE.Quaternion());
  }

  /** Is target bone t driven by the source? */
  mapped(t) { return this.map[t] >= 0; }

  /**
   * @param {Float32Array} srcPose source local pose
   * @param {Float32Array} fallback target pose used for unmapped bones (may equal out)
   * @param {Float32Array} out target local pose
   * @param {boolean} translate transfer root translation
   */
  retarget(srcPose, fallback, out, translate = true) {
    const { tgt, src, map } = this;
    if (out !== fallback) out.set(fallback);
    const world = this.mode === 'world';
    if (world || translate) {
      computeWorldMatrices(src, srcPose, this.srcWorld);
      if (world) for (let s = 0; s < src.count; s++) this.srcWorldQuat[s].setFromRotationMatrix(_mi.extractRotation(this.srcWorld[s]));
    }
    for (let t = 0; t < tgt.count; t++) {
      const b = tgt.bones[t];
      const s = map[t];
      const k = t * STRIDE;
      const parentM = b.parent >= 0 ? this.tgtWorld[b.parent] : b.parentMatrix;
      const parentQ = b.parent >= 0 ? this.tgtWorldQuat[b.parent] : this.parentQuat[t];
      if (s >= 0) {
        const ks = s * STRIDE;
        if (world) {
          _qa.copy(parentQ).invert().multiply(this.srcWorldQuat[s]).multiply(this.restDelta[t]).normalize();
        } else {
          _qa.set(srcPose[ks + 3], srcPose[ks + 4], srcPose[ks + 5], srcPose[ks + 6]);
        }
        out[k + 3] = _qa.x; out[k + 4] = _qa.y; out[k + 5] = _qa.z; out[k + 6] = _qa.w;
        if (translate && this.transBone[t]) {
          _v.setFromMatrixPosition(this.srcWorld[s]).sub(src.restWorldPos[s]).multiplyScalar(this.ratio).add(tgt.restWorldPos[t]);
          _mi.copy(parentM).invert();
          _v.applyMatrix4(_mi);
          out[k] = _v.x; out[k + 1] = _v.y; out[k + 2] = _v.z;
        }
      }
      _v.set(out[k], out[k + 1], out[k + 2]);
      _qb.set(out[k + 3], out[k + 4], out[k + 5], out[k + 6]);
      _s.set(out[k + 7], out[k + 8], out[k + 9]);
      _m.compose(_v, _qb, _s);
      this.tgtWorld[t].multiplyMatrices(parentM, _m);
      this.tgtWorldQuat[t].multiplyQuaternions(parentQ, _qb);
    }
    return out;
  }
}

