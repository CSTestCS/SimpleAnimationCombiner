// Import animation files (FBX, glTF/GLB, BVH, Collada, MMD PMX/PMD + VMD) into a Source.

import * as THREE from 'three';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { BVHLoader } from 'three/examples/jsm/loaders/BVHLoader.js';
import { ColladaLoader } from 'three/examples/jsm/loaders/ColladaLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { collectBoneObjects, Skeleton } from './skeleton.js';
import { Source } from './engine.js';
import { readFbxUnitScale } from './exporter.js';
import { createStandardMmdRig } from './mmdStandardRig.js';
import {
  loadMmdModel, vmdToClip, makeMmdSolver, newMmdLoader, MMD_MODEL_EXTENSIONS, MMD_MOTION_EXTENSIONS, MMD_UNIT_SCALE, MMD_FPS,
} from './mmd.js';

export const SUPPORTED_EXTENSIONS = ['fbx', 'glb', 'gltf', 'bvh', 'dae', ...MMD_MODEL_EXTENSIONS, ...MMD_MOTION_EXTENSIONS];

export function isMmdModel(name) { return MMD_MODEL_EXTENSIONS.includes(extOf(name)); }
export function isMmdMotion(name) { return MMD_MOTION_EXTENSIONS.includes(extOf(name)); }

export function extOf(name) {
  const m = /\.([^.\\/]+)$/.exec(name);
  return m ? m[1].toLowerCase() : '';
}

function makeManager() {
  const manager = new THREE.LoadingManager();
  manager.onError = (url) => console.warn('Could not load resource', url);
  return manager;
}

/**
 * @param {ArrayBuffer} buffer file contents
 * @param {string} fileName
 * @param {string} resourcePath URL (ending in '/') that relative resources resolve against
 */
export async function loadModel(buffer, fileName, resourcePath = '') {
  const ext = extOf(fileName);
  const manager = makeManager();
  let root;
  let clips = [];
  let unitScale = null;
  switch (ext) {
    case 'fbx': {
      root = new FBXLoader(manager).parse(buffer, resourcePath);
      clips = root.animations || [];
      try { unitScale = readFbxUnitScale(buffer); } catch (e) { unitScale = null; }
      break;
    }
    case 'glb':
    case 'gltf': {
      const loader = new GLTFLoader(manager);
      loader.setMeshoptDecoder(MeshoptDecoder);
      const gltf = await new Promise((resolve, reject) => loader.parse(buffer, resourcePath, resolve, reject));
      root = gltf.scene;
      clips = gltf.animations || [];
      unitScale = 100; // glTF is in metres
      break;
    }
    case 'bvh': {
      const text = new TextDecoder().decode(buffer);
      const res = new BVHLoader().parse(text);
      root = new THREE.Group();
      root.name = fileName.replace(/\.[^.]+$/, '');
      root.add(res.skeleton.bones[0]);
      clips = [res.clip];
      unitScale = 1;
      break;
    }
    case 'dae': {
      const text = new TextDecoder().decode(buffer);
      const collada = new ColladaLoader(manager).parse(text, resourcePath);
      root = collada.scene;
      clips = root.animations || [];
      break;
    }
    case 'vmd':
      throw new Error('A VMD file is only a motion: load it together with a PMX/PMD model.');
    default:
      throw new Error(`Unsupported file type ".${ext}". Supported: ${SUPPORTED_EXTENSIONS.join(', ')}`);
  }
  return { root, clips, unitScale };
}

/**
 * three.js track bindings cannot address node names containing reserved
 * characters (e.g. "mixamorig:Hips" from BVH files). Rename such nodes and the
 * tracks that target them so every clip binds correctly.
 */
function sanitizeNames(root, clips) {
  const renames = new Map();
  root.traverse((o) => {
    if (!o.name) return;
    const clean = THREE.PropertyBinding.sanitizeNodeName(o.name);
    if (clean !== o.name) { renames.set(o.name, clean); o.name = clean; }
  });
  if (!renames.size) return;
  for (const clip of clips) {
    for (const track of clip.tracks) {
      const dot = track.name.lastIndexOf('.');
      if (dot < 0) continue;
      const node = track.name.slice(0, dot);
      if (renames.has(node)) track.name = renames.get(node) + track.name.slice(dot);
    }
  }
}

/**
 * Load an MMD model plus any number of VMD motions (each becomes a clip).
 * @param {{name:string, buffer:ArrayBuffer, path?:string}[]} motions
 * @returns {{source: Source, warnings: string[]}}
 */
export function importMmdSource(id, buffer, fileName, resourcePath, motions = []) {
  const { mesh, loader } = loadMmdModel(buffer, resourcePath, makeManager());
  const warnings = [];
  const clips = [];
  const motionPaths = [];
  for (const m of motions) {
    try { clips.push(vmdToClip(loader, mesh, m.buffer, m.name.replace(/\.vmd$/i, ''))); motionPaths.push(m.path || ''); }
    catch (e) { warnings.push(e.message); }
  }
  const skeleton = new Skeleton(mesh, collectBoneObjects(mesh, clips));
  mesh.frustumCulled = false;
  const source = new Source({ id, fileName, root: mesh, clips, skeleton, meshCount: 1 });
  source.isMMD = true;
  source.mmdLoader = loader;
  source.motionPaths = motionPaths;
  source.postSample = makeMmdSolver(mesh);
  source.nativeFps = MMD_FPS;
  source.unitScale = MMD_UNIT_SCALE;
  return { source, warnings };
}

/**
 * Load VMD motions on their own, on the built-in standard MMD rig.
 * @param {{name:string, buffer:ArrayBuffer, path?:string}[]} motions
 * @returns {{source: Source, warnings: string[], ignoredBones: string[]}}
 */
export function importVmdSource(id, motions) {
  if (!motions.length) throw new Error('No VMD motion given.');
  const { rig, iks, grants } = createStandardMmdRig();
  const loader = newMmdLoader(makeManager());
  const warnings = [];
  const clips = [];
  const motionPaths = [];
  const ignored = new Set();
  for (const m of motions) {
    try {
      const clip = vmdToClip(loader, rig, m.buffer, m.name.replace(/\.vmd$/i, ''));
      clip.mmdUnmatched.forEach((n) => ignored.add(n));
      clips.push(clip); motionPaths.push(m.path || '');
    } catch (e) { warnings.push(e.message); }
  }
  if (!clips.length) throw new Error(warnings.join(' ') || 'No usable motion.');
  const skeleton = new Skeleton(rig, collectBoneObjects(rig, clips)); // depth-first order
  const fileName = motions.length === 1 ? motions[0].name : `${motions[0].name} (+${motions.length - 1})`;
  const source = new Source({ id, fileName, root: rig, clips, skeleton, meshCount: 0 });
  source.isMMD = true;
  source.standardRig = true;
  source.mmdLoader = loader;
  source.motionPaths = motionPaths;
  source.postSample = makeMmdSolver(rig, iks, grants);
  source.nativeFps = MMD_FPS;
  source.unitScale = MMD_UNIT_SCALE;
  source.path = '';
  return { source, warnings, ignoredBones: [...ignored] };
}

/** Add a VMD motion to an already-loaded MMD source as a new clip (and select it). */
export function addMmdMotion(source, buffer, name, path = '') {
  if (!source || !source.isMMD) throw new Error('Load a PMX/PMD model before adding a VMD motion.');
  const clip = vmdToClip(source.mmdLoader, source.root, buffer, name.replace(/\.vmd$/i, ''));
  source.clips.push(clip);
  source.motionPaths.push(path);
  source.clipIndex = source.clips.length - 1;
  return clip;
}

/** Load a file and build a Source (skeleton + clips). */
export async function importSource(id, buffer, fileName, resourcePath) {
  if (isMmdModel(fileName)) return importMmdSource(id, buffer, fileName, resourcePath).source;
  let { root, clips, unitScale } = await loadModel(buffer, fileName, resourcePath);
  sanitizeNames(root, clips);
  const objects = collectBoneObjects(root, clips);
  if (!objects.length) throw new Error('No skeleton or animated nodes were found in this file.');
  const usable = clips.filter((c) => c.tracks.length > 0 && c.duration > 0);
  clips = usable.length ? usable : clips.filter((c) => c.tracks.length > 0);
  clips.forEach((c, i) => { if (!c.name) c.name = `Clip ${i + 1}`; });
  const skeleton = new Skeleton(root, objects);
  let meshCount = 0;
  root.traverse((o) => { if (o.isMesh) { meshCount++; o.frustumCulled = false; } });
  const src = new Source({ id, fileName, root, clips, skeleton, meshCount });
  src.unitScale = unitScale ?? 1;
  return src;
}
