// Skeleton extraction and pose utilities.
//
// A "pose" is a Float32Array with STRIDE floats per bone:
//   [px, py, pz, qx, qy, qz, qw, sx, sy, sz]
// holding each bone's LOCAL transform (relative to its parent bone, or for a
// root bone relative to its parent object in the imported scene).

import * as THREE from 'three';

export const STRIDE = 10;

/** Collect the objects that make up the animated skeleton of an imported scene. */
export function collectBoneObjects(root, clips = []) {
  const bones = [];
  root.traverse((o) => {
    if (!o.isBone) return;
    // FBXLoader duplicates bones shared by several skinned meshes as childless
    // children with the same name; they carry no animation, so skip them.
    if (o.parent && o.parent.isBone && o.parent.name === o.name && o.children.length === 0) return;
    bones.push(o);
  });
  if (bones.length) return bones;

  // No THREE.Bone objects (e.g. node-based rigs): use every animated node plus
  // the ancestors that connect them, so the hierarchy stays intact.
  const keep = new Set();
  for (const clip of clips) {
    for (const track of clip.tracks) {
      let node = null;
      try {
        const parsed = THREE.PropertyBinding.parseTrackName(track.name);
        node = THREE.PropertyBinding.findNode(root, parsed.nodeName);
      } catch (e) { node = null; }
      for (let p = node; p && p !== root; p = p.parent) keep.add(p);
    }
  }
  root.traverse((o) => { if (keep.has(o)) bones.push(o); });
  return bones;
}

export class Skeleton {
  /**
   * @param {THREE.Object3D} root  imported scene root
   * @param {THREE.Object3D[]} objects bone objects (parents must come before children)
   */
  constructor(root, objects) {
    this.root = root;
    const savedScale = root.scale.clone();
    const savedPos = root.position.clone();
    const savedQuat = root.quaternion.clone();
    root.position.set(0, 0, 0); root.quaternion.identity(); root.scale.set(1, 1, 1);
    root.updateMatrixWorld(true);

    const index = new Map();
    objects.forEach((o, i) => index.set(o, i));
    const used = new Set();
    this.bones = objects.map((o, i) => {
      let name = o.name || `Bone_${i}`;
      if (used.has(name)) { let k = 1; while (used.has(`${name}_${k}`)) k++; name = `${name}_${k}`; }
      used.add(name);
      let parent = -1;
      for (let p = o.parent; p && p !== root.parent; p = p.parent) {
        if (index.has(p)) { parent = index.get(p); break; }
      }
      return {
        name,
        object: o,
        parent,
        children: [],
        restPos: o.position.toArray(),
        restQuat: o.quaternion.toArray(),
        restScale: o.scale.toArray(),
        // For root bones: matrix of the parent object relative to the scene root.
        parentMatrix: null,
        parentName: null,
      };
    });
    for (let i = 0; i < this.bones.length; i++) {
      const b = this.bones[i];
      if (b.parent >= 0) { this.bones[b.parent].children.push(i); continue; }
      const m = new THREE.Matrix4();
      if (b.object.parent && b.object.parent !== root) {
        m.copy(b.object.parent.matrixWorld);
        b.parentName = b.object.parent.name || 'Armature';
      }
      b.parentMatrix = m;
    }
    this.nameToIndex = new Map(this.bones.map((b, i) => [b.name, i]));
    this.count = this.bones.length;

    // Rest pose and world-space rest data.
    this.restPose = new Float32Array(this.count * STRIDE);
    this.readPose(this.restPose);
    this.restWorldMat = computeWorldMatrices(this, this.restPose);
    this.restWorldQuat = this.restWorldMat.map((m) => new THREE.Quaternion().setFromRotationMatrix(extractRotation(m)));
    this.restWorldPos = this.restWorldMat.map((m) => new THREE.Vector3().setFromMatrixPosition(m));

    const box = new THREE.Box3();
    this.restWorldPos.forEach((p) => box.expandByPoint(p));
    const size = new THREE.Vector3(); box.getSize(size);
    this.height = size.y > 1e-6 ? size.y : Math.max(size.x, size.y, size.z, 1e-3);
    this.size = Math.max(size.x, size.y, size.z, 1e-3);
    this.minY = box.min.y;

    root.position.copy(savedPos); root.quaternion.copy(savedQuat); root.scale.copy(savedScale);
    root.updateMatrixWorld(true);
  }

  /** Write the bones' current local transforms into a pose array. */
  readPose(out, offset = 0) {
    for (let i = 0; i < this.count; i++) {
      const o = this.bones[i].object;
      const k = offset + i * STRIDE;
      out[k] = o.position.x; out[k + 1] = o.position.y; out[k + 2] = o.position.z;
      out[k + 3] = o.quaternion.x; out[k + 4] = o.quaternion.y; out[k + 5] = o.quaternion.z; out[k + 6] = o.quaternion.w;
      out[k + 7] = o.scale.x; out[k + 8] = o.scale.y; out[k + 9] = o.scale.z;
    }
    return out;
  }

  /** Apply a pose array to the bone objects. */
  applyPose(pose, offset = 0) {
    for (let i = 0; i < this.count; i++) {
      const o = this.bones[i].object;
      const k = offset + i * STRIDE;
      o.position.set(pose[k], pose[k + 1], pose[k + 2]);
      o.quaternion.set(pose[k + 3], pose[k + 4], pose[k + 5], pose[k + 6]);
      o.scale.set(pose[k + 7], pose[k + 8], pose[k + 9]);
    }
  }

  applyRest() { this.applyPose(this.restPose); }

  /** Indices of a bone and all its descendants. */
  branch(i) {
    const out = [];
    const stack = [i];
    while (stack.length) { const j = stack.pop(); out.push(j); stack.push(...this.bones[j].children); }
    return out;
  }

  depth(i) { let d = 0; for (let p = this.bones[i].parent; p >= 0; p = this.bones[p].parent) d++; return d; }
}

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();

function extractRotation(m) { return new THREE.Matrix4().extractRotation(m); }

/** World (scene-root relative) matrices for every bone of a pose. */
export function computeWorldMatrices(skel, pose, out) {
  out = out || skel.bones.map(() => new THREE.Matrix4());
  for (let i = 0; i < skel.count; i++) {
    const b = skel.bones[i];
    const k = i * STRIDE;
    _p.set(pose[k], pose[k + 1], pose[k + 2]);
    _q.set(pose[k + 3], pose[k + 4], pose[k + 5], pose[k + 6]);
    _s.set(pose[k + 7], pose[k + 8], pose[k + 9]);
    _m.compose(_p, _q, _s);
    const parent = b.parent >= 0 ? out[b.parent] : b.parentMatrix;
    out[i].multiplyMatrices(parent, _m);
  }
  return out;
}

/** Guess the authoring frame rate of a clip from its key spacing. */
export function guessFps(clip) {
  const deltas = [];
  for (const t of clip.tracks) {
    for (let i = 1; i < t.times.length && deltas.length < 2000; i++) {
      const d = t.times[i] - t.times[i - 1];
      if (d > 1e-5) deltas.push(d);
    }
  }
  if (!deltas.length) return 30;
  deltas.sort((a, b) => a - b);
  const d = deltas[Math.floor(deltas.length * 0.25)];
  const fps = 1 / d;
  for (const c of [24, 25, 30, 48, 50, 60, 72, 96, 100, 120]) {
    if (Math.abs(fps - c) / c < 0.04) return c;
  }
  return Math.min(240, Math.max(1, Math.round(fps)));
}

/**
 * Bake a THREE.AnimationClip into per-frame local poses.
 *
 * Each track is evaluated with its own interpolant and written through a
 * PropertyBinding, so any track THREE can bind (including custom interpolants
 * such as MMD's Bézier curves) is supported. An AnimationMixer is deliberately
 * not used: it skips writing values that did not change since its last update,
 * which would leave held poses at the rest pose after the per-frame reset.
 * `postProcess` runs after each frame is set (e.g. MMD IK / grant solving).
 */
export function sampleClip(root, skel, clip, fps, postProcess = null) {
  const frames = Math.max(1, Math.round(clip.duration * fps) + 1);
  const n = skel.count;
  const data = new Float32Array(frames * n * STRIDE);
  const channels = [];
  for (const track of clip.tracks) {
    const binding = new THREE.PropertyBinding(root, track.name);
    binding.bind();
    if (!binding.node) continue;
    channels.push({ binding, interpolant: track.createInterpolant() });
  }
  for (let f = 0; f < frames; f++) {
    skel.applyRest();
    const t = Math.min(f / fps, clip.duration);
    for (const c of channels) c.binding.setValue(c.interpolant.evaluate(t), 0);
    if (postProcess) postProcess();
    skel.readPose(data, f * n * STRIDE);
  }
  for (const c of channels) c.binding.unbind();
  skel.applyRest();
  return { name: clip.name, fps, frames, boneCount: n, data };
}

/** A clip with no keys: holds the rest pose for one frame. */
export function restClip(skel, fps) {
  return { name: '(rest pose)', fps, frames: 1, boneCount: skel.count, data: skel.restPose.slice() };
}

/** Sample a baked clip at a (possibly fractional) frame. */
export function samplePose(clipData, frame, out) {
  const n = clipData.boneCount;
  const last = clipData.frames - 1;
  const f = Math.min(Math.max(frame, 0), last);
  const f0 = Math.floor(f);
  const f1 = Math.min(f0 + 1, last);
  const t = f - f0;
  const d = clipData.data;
  const o0 = f0 * n * STRIDE;
  if (t < 1e-6 || f0 === f1) {
    out.set(d.subarray(o0, o0 + n * STRIDE));
    return out;
  }
  const o1 = f1 * n * STRIDE;
  for (let i = 0; i < n; i++) {
    const k = i * STRIDE;
    for (let c = 0; c < 3; c++) out[k + c] = d[o0 + k + c] + (d[o1 + k + c] - d[o0 + k + c]) * t;
    THREE.Quaternion.slerpFlat(out, k + 3, d, o0 + k + 3, d, o1 + k + 3, t);
    for (let c = 7; c < 10; c++) out[k + c] = d[o0 + k + c] + (d[o1 + k + c] - d[o0 + k + c]) * t;
  }
  return out;
}
