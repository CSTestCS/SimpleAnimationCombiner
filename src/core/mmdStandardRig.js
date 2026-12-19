// A generic MMD skeleton with the standard (準標準 / semi-standard) bone names,
// used when a VMD motion is imported without a PMX/PMD model.
//
// MMD bones have no rest rotation: a VMD stores each bone's rotation and a
// position offset from its rest position. With the standard bone names, a
// typical hierarchy, typical proportions (≈20 units ≈ 1.6 m) and the standard
// leg IK, most body motions play as they would on a real model. Positions are
// in three.js space after MMD's left→right conversion: Y up, character facing +Z.

import * as THREE from 'three';

// [name, parent, x, y, z] — world rest positions; left side only for limbs.
const CENTER = [
  ['全ての親', null, 0, 0, 0],
  ['センター', '全ての親', 0, 8.0, 0],
  ['グルーブ', 'センター', 0, 8.2, 0],
  ['腰', 'グルーブ', 0, 12.0, 0.1],
  ['上半身', '腰', 0, 12.6, 0.1],
  ['上半身2', '上半身', 0, 14.0, 0.1],
  ['首', '上半身2', 0, 16.4, 0],
  ['頭', '首', 0, 17.0, 0],
  ['両目', '頭', 0, 18.2, 1.0],
  ['下半身', '腰', 0, 12.6, 0.1],
];

const SIDE = [
  ['目', '頭', 0.35, 17.9, 0.5],
  ['肩', '上半身2', 0.15, 16.0, -0.1],
  ['腕', '肩', 1.0, 15.7, -0.15],
  ['腕捩', '腕', 2.0, 15.0, -0.15],
  ['ひじ', '腕捩', 3.4, 14.0, -0.15],
  ['手捩', 'ひじ', 4.0, 13.5, -0.15],
  ['手首', '手捩', 5.1, 12.6, -0.15],
  ['親指０', '手首', 5.25, 12.35, 0.2],
  ['親指１', '親指０', 5.5, 12.05, 0.35],
  ['親指２', '親指１', 5.7, 11.8, 0.45],
  ['人指１', '手首', 5.95, 11.95, 0.05],
  ['人指２', '人指１', 6.2, 11.75, 0.05],
  ['人指３', '人指２', 6.4, 11.6, 0.05],
  ['中指１', '手首', 6.0, 11.9, -0.15],
  ['中指２', '中指１', 6.28, 11.68, -0.15],
  ['中指３', '中指２', 6.5, 11.5, -0.15],
  ['薬指１', '手首', 5.95, 11.9, -0.35],
  ['薬指２', '薬指１', 6.2, 11.7, -0.35],
  ['薬指３', '薬指２', 6.4, 11.55, -0.35],
  ['小指１', '手首', 5.85, 11.95, -0.52],
  ['小指２', '小指１', 6.05, 11.78, -0.52],
  ['小指３', '小指２', 6.2, 11.65, -0.52],
  ['足', '下半身', 0.8, 10.8, 0.0],
  ['ひざ', '足', 0.75, 6.0, 0.05],
  ['足首', 'ひざ', 0.85, 1.3, 0.0],
  ['つま先', '足首', 0.9, 0.0, 2.0],
  ['足ＩＫ', '全ての親', 0.85, 1.3, 0.0],
  ['つま先ＩＫ', '足ＩＫ', 0.9, 0.0, 2.0],
];

function boneTable() {
  const rows = CENTER.map((r) => r.slice());
  for (const [side, sx] of [['左', 1], ['右', -1]]) {
    for (const [n, p, x, y, z] of SIDE) {
      const parent = CENTER.some((c) => c[0] === p) ? p : side + p;
      rows.push([side + n, parent, x * sx, y, z]);
    }
  }
  return rows;
}

/** Bone names in the built-in rig. */
export const STANDARD_RIG_BONES = boneTable().map((r) => r[0]);

/**
 * Build the rig. Returns an object shaped like an MMD SkinnedMesh as far as the
 * VMD animation builder and the IK solver are concerned (skeleton,
 * morphTargetDictionary), plus the IK and grant definitions.
 */
export function createStandardMmdRig() {
  const rows = boneTable();
  const world = new Map();
  const bones = [];
  const byName = new Map();
  for (const [name, parent, x, y, z] of rows) {
    const bone = new THREE.Bone();
    bone.name = name;
    const w = new THREE.Vector3(x, y, z);
    world.set(name, w);
    if (parent) {
      bone.position.copy(w).sub(world.get(parent));
      byName.get(parent).add(bone);
    } else {
      bone.position.copy(w);
    }
    bones.push(bone);
    byName.set(name, bone);
  }
  const index = (n) => bones.indexOf(byName.get(n));

  const rig = new THREE.Group();
  rig.name = 'MMD standard rig';
  rig.add(bones[0]);
  rig.skeleton = new THREE.Skeleton(bones);
  rig.morphTargetDictionary = {};

  const iks = [];
  for (const side of ['左', '右']) {
    iks.push({
      target: index(`${side}足ＩＫ`), effector: index(`${side}足首`), iteration: 40, maxAngle: 2,
      links: [
        { index: index(`${side}ひざ`), enabled: true, limitation: new THREE.Vector3(1, 0, 0) },
        { index: index(`${side}足`), enabled: true },
      ],
    });
    iks.push({
      target: index(`${side}つま先ＩＫ`), effector: index(`${side}つま先`), iteration: 3, maxAngle: 4,
      links: [{ index: index(`${side}足首`), enabled: true }],
    });
  }
  // Both eyes follow 両目 (as on semi-standard models).
  const grants = ['左目', '右目'].map((n) => ({
    index: index(n), parentIndex: index('両目'), ratio: 1, isLocal: false, affectRotation: true, affectPosition: false,
  }));
  return { rig, iks, grants };
}
