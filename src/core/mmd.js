// MikuMikuDance (MMD) support: PMD/PMX models and VMD motions.
//
// A VMD file only stores keyframes by bone name, so it needs a PMD/PMX model
// to provide the skeleton. Motions are baked with MMD's IK (legs/feet) and
// "grant" (付与, rotation inheritance) bones solved, so the baked result is a
// plain per-bone animation that can be edited, retargeted and exported.
// Physics (hair/skirt rigid bodies) is not simulated.

import * as THREE from 'three';
import { CCDIKSolver } from 'three/examples/jsm/animation/CCDIKSolver.js';
import { MMDLoader } from '../vendor/three-mmd/MMDLoader.js';

export const MMD_MODEL_EXTENSIONS = ['pmx', 'pmd'];
export const MMD_MOTION_EXTENSIONS = ['vmd'];

/** MMD models are authored at roughly 1 unit = 8 cm. */
export const MMD_UNIT_SCALE = 8;
export const MMD_FPS = 30;

/** Load a PMD/PMX model as a SkinnedMesh. */
export function loadMmdModel(buffer, resourcePath = '', manager) {
  const loader = new MMDLoader(manager);
  const parser = loader._getParser();
  const ext = loader._extractModelExtension(buffer);
  if (ext !== 'pmd' && ext !== 'pmx') throw new Error('This is not a PMD/PMX model file.');
  const data = ext === 'pmd' ? parser.parsePmd(buffer, true) : parser.parsePmx(buffer, true);
  const mesh = loader.meshBuilder.build(data, resourcePath, undefined, (e) => console.warn('MMD texture error', e));
  mesh.name = mesh.name || data.metadata.modelName || 'MMD model';
  return { mesh, loader, format: ext };
}

/** Parse a VMD file. */
export function parseVmd(buffer) {
  return new MMDLoader()._getParser().parseVmd(buffer, true);
}

/**
 * Build an AnimationClip for `mesh` from a VMD buffer.
 * `clip.mmdUnmatched` lists VMD bone names that the mesh doesn't have.
 */
export function vmdToClip(loader, mesh, buffer, name) {
  const vmd = parseVmd(buffer);
  if (!vmd.metadata.motionCount && !vmd.metadata.morphCount) {
    throw new Error(`"${name}" has no character motion (it may be a camera or light motion).`);
  }
  const clip = loader.animationBuilder.build(vmd, mesh);
  const boneTracks = clip.tracks.filter((t) => t.name.startsWith('.bones['));
  if (!boneTracks.length) {
    throw new Error(`"${name}" doesn't animate any bone of this model (no bone names match).`);
  }
  const have = new Set(mesh.skeleton.bones.map((b) => b.name));
  clip.mmdUnmatched = [...new Set(vmd.motions.map((m) => m.boneName))].filter((n) => !have.has(n));
  clip.name = name;
  // A clip with a single key per bone (a pose) still gets one frame.
  if (!(clip.duration > 0)) clip.duration = 1 / MMD_FPS;
  return clip;
}

/** A loader instance for converting VMDs (no model file needed). */
export function newMmdLoader(manager) { return new MMDLoader(manager); }

const _q = new THREE.Quaternion();

/** Port of three.js r171 MMDAnimationHelper's GrantSolver. */
class GrantSolver {
  constructor(mesh, grants = []) { this.mesh = mesh; this.grants = grants; }
  update() {
    const bones = this.mesh.skeleton.bones;
    for (const grant of this.grants) {
      if (grant.isLocal || !grant.affectRotation) continue;
      const bone = bones[grant.index];
      const parentBone = bones[grant.parentIndex];
      _q.set(0, 0, 0, 1).slerp(parentBone.quaternion, grant.ratio);
      bone.quaternion.multiply(_q);
    }
  }
}

/**
 * Returns a function that applies MMD's IK and grant bones to the mesh's
 * current pose. Call it after the mixer has set the keyed bones.
 */
export function makeMmdSolver(mesh, iks = null, grants = null) {
  const mmd = (mesh.geometry && mesh.geometry.userData.MMD) || {};
  iks = iks || mmd.iks || [];
  grants = grants || mmd.grants || [];
  for (const ik of iks) for (const link of ik.links) link.enabled = true;
  const ikSolver = iks.length ? new CCDIKSolver(mesh, iks) : null;
  const grantSolver = new GrantSolver(mesh, grants);
  return () => {
    if (ikSolver) { mesh.updateMatrixWorld(true); ikSolver.update(); }
    grantSolver.update();
  };
}

export { mmdBoneToEnglish } from './mmdNames.js';
