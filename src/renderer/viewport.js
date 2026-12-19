// 3D preview: scene, camera controls, skeleton overlay, bone picking and gizmo.

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';

const DISPLAY_HEIGHT = 1.8;

class SkeletonOverlay {
  constructor(skel, color, jointSize) {
    this.skel = skel;
    const n = skel.count;
    const pairs = skel.bones.filter((b) => b.parent >= 0).length;
    this.lineGeom = new THREE.BufferGeometry();
    this.lineGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pairs * 6), 3));
    this.lines = new THREE.LineSegments(this.lineGeom, new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.85 }));
    this.lines.renderOrder = 10;
    this.lines.frustumCulled = false;
    this.pointGeom = new THREE.BufferGeometry();
    this.pointGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    const colors = new Float32Array(n * 3);
    this.baseColor = new THREE.Color(color);
    for (let i = 0; i < n; i++) this.baseColor.toArray(colors, i * 3);
    this.pointGeom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    this.points = new THREE.Points(this.pointGeom, new THREE.PointsMaterial({ size: jointSize, sizeAttenuation: false, vertexColors: true, depthTest: false, transparent: true }));
    this.points.renderOrder = 11;
    this.points.frustumCulled = false;
    this.group = new THREE.Group();
    this.group.add(this.lines, this.points);
    this.worldPos = skel.bones.map(() => new THREE.Vector3());
    this.highlight = new Map();
  }

  update() {
    const pos = this.pointGeom.attributes.position.array;
    const lp = this.lineGeom.attributes.position.array;
    let j = 0;
    for (let i = 0; i < this.skel.count; i++) {
      const b = this.skel.bones[i];
      b.object.getWorldPosition(this.worldPos[i]);
      this.worldPos[i].toArray(pos, i * 3);
      if (b.parent >= 0) {
        this.worldPos[b.parent].toArray(lp, j); this.worldPos[i].toArray(lp, j + 3); j += 6;
      }
    }
    this.pointGeom.attributes.position.needsUpdate = true;
    this.lineGeom.attributes.position.needsUpdate = true;
  }

  setHighlights(map) {
    const col = this.pointGeom.attributes.color.array;
    for (let i = 0; i < this.skel.count; i++) {
      const c = map.get(i);
      (c ? new THREE.Color(c) : this.baseColor).toArray(col, i * 3);
    }
    this.pointGeom.attributes.color.needsUpdate = true;
  }

  dispose() { this.lineGeom.dispose(); this.pointGeom.dispose(); this.lines.material.dispose(); this.points.material.dispose(); }
}

export class Viewport {
  constructor(container) {
    this.container = container;
    try {
      this.renderer = new THREE.WebGLRenderer({ antialias: true });
    } catch (e) {
      // Fall back to a renderer without antialiasing (some drivers / remote sessions).
      this.renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'low-power' });
    }
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x2a2d34);
    this.camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
    this.camera.position.set(2.2, 1.6, 3.6);

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x444455, 2.2));
    const dir = new THREE.DirectionalLight(0xffffff, 2.0);
    dir.position.set(3, 6, 4);
    this.scene.add(dir);
    const grid = new THREE.GridHelper(20, 40, 0x666a75, 0x3a3e48);
    this.scene.add(grid);

    this.orbit = new OrbitControls(this.camera, this.renderer.domElement);
    this.orbit.target.set(0, 0.9, 0);
    this.orbit.update();

    this.gizmo = new TransformControls(this.camera, this.renderer.domElement);
    this.gizmo.setSpace('local');
    this.gizmo.setSize(0.8);
    this.scene.add(this.gizmo.getHelper());
    this.gizmo.addEventListener('dragging-changed', (e) => {
      this.orbit.enabled = !e.value;
      if (this.onGizmoDrag) this.onGizmoDrag(e.value);
    });
    this.gizmo.addEventListener('objectChange', () => { if (this.onGizmoChange) this.onGizmoChange(); });

    this.slots = { main: null, ghost: null };
    this.showMesh = true;
    this.showSkeleton = true;

    this._down = null;
    const el = this.renderer.domElement;
    el.addEventListener('pointerdown', (e) => { this._down = { x: e.clientX, y: e.clientY }; });
    el.addEventListener('pointerup', (e) => {
      if (!this._down || this.gizmo.dragging) return;
      const moved = Math.hypot(e.clientX - this._down.x, e.clientY - this._down.y);
      this._down = null;
      if (moved > 4 || e.button !== 0) return;
      const hit = this.pick(e.clientX, e.clientY);
      if (this.onPick) this.onPick(hit);
    });

    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    this.renderer.setAnimationLoop(() => this.render());
  }

  resize() {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  /** Show a source in the 'main' (editable output) or 'ghost' (reference) slot. */
  setSlot(slot, source, offsetX = 0) {
    const old = this.slots[slot];
    if (old) {
      if (this.gizmo.object && old.source && old.source.skeleton.bones.some((b) => b.object === this.gizmo.object)) this.gizmo.detach();
      old.wrapper.remove(old.source.root);
      this.scene.remove(old.wrapper);
      this.scene.remove(old.overlay.group);
      old.overlay.dispose();
      this.slots[slot] = null;
    }
    if (!source) return;
    const wrapper = new THREE.Group();
    const s = DISPLAY_HEIGHT / source.skeleton.height;
    wrapper.scale.setScalar(Number.isFinite(s) && s > 0 ? s : 1);
    wrapper.position.x = offsetX;
    wrapper.add(source.root);
    this.scene.add(wrapper);
    const overlay = new SkeletonOverlay(source.skeleton, slot === 'main' ? 0x4fc3f7 : 0x9e9e9e, slot === 'main' ? 9 : 5);
    this.scene.add(overlay.group);
    this.slots[slot] = { source, wrapper, overlay };
    this.applyVisibility();
  }

  applyVisibility() {
    for (const slot of Object.values(this.slots)) {
      if (!slot) continue;
      slot.source.root.traverse((o) => { if (o.isMesh || o.isSkinnedMesh) o.visible = this.showMesh; });
      slot.overlay.group.visible = this.showSkeleton || slot.source.meshCount === 0;
    }
  }

  /** Call after poses have been applied to the bone objects. */
  updateOverlays() {
    this.scene.updateMatrixWorld(true);
    for (const slot of Object.values(this.slots)) if (slot) slot.overlay.update();
  }

  setHighlights(map) { if (this.slots.main) this.slots.main.overlay.setHighlights(map); }

  pick(clientX, clientY) {
    const main = this.slots.main;
    if (!main) return -1;
    const rect = this.renderer.domElement.getBoundingClientRect();
    let best = -1, bestD = 14;
    const v = new THREE.Vector3();
    main.overlay.worldPos.forEach((p, i) => {
      v.copy(p).project(this.camera);
      if (v.z > 1) return;
      const x = rect.left + (v.x + 1) / 2 * rect.width;
      const y = rect.top + (1 - v.y) / 2 * rect.height;
      const d = Math.hypot(x - clientX, y - clientY);
      if (d < bestD) { bestD = d; best = i; }
    });
    return best;
  }

  attachGizmo(object, mode) {
    if (!object) { this.gizmo.detach(); return; }
    if (this.gizmo.object !== object) this.gizmo.attach(object);
    this.gizmo.setMode(mode);
    this.gizmo.setSpace(mode === 'translate' ? 'world' : 'local');
  }

  frame() {
    const main = this.slots.main;
    if (!main) return;
    const box = new THREE.Box3();
    main.overlay.worldPos.forEach((p) => box.expandByPoint(p));
    if (this.slots.ghost) this.slots.ghost.overlay.worldPos.forEach((p) => box.expandByPoint(p));
    if (box.isEmpty()) return;
    const c = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3()).length();
    const dirv = this.camera.position.clone().sub(this.orbit.target).normalize();
    this.orbit.target.copy(c);
    this.camera.position.copy(c).addScaledVector(dirv, Math.max(1.5, size * 1.4));
    this.orbit.update();
  }

  render() { this.renderer.render(this.scene, this.camera); }
}
