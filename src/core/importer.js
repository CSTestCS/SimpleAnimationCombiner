// Import animation files (FBX, glTF/GLB, BVH, Collada) into a Source.

import * as THREE from 'three';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { BVHLoader } from 'three/examples/jsm/loaders/BVHLoader.js';
import { ColladaLoader } from 'three/examples/jsm/loaders/ColladaLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { collectBoneObjects, Skeleton } from './skeleton.js';
import { Source } from './engine.js';
import { readFbxUnitScale } from './exporter.js';

export const SUPPORTED_EXTENSIONS = ['fbx', 'glb', 'gltf', 'bvh', 'dae'];

function extOf(name) {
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

/** Load a file and build a Source (skeleton + clips). */
export async function importSource(id, buffer, fileName, resourcePath) {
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
