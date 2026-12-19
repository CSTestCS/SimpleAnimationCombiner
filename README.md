# Simple Animation Combiner

A Windows desktop app for previewing, editing and combining 3D skeletal animations, then exporting the result as **FBX**.

- **Import** FBX, GLB/glTF, BVH, Collada (DAE) and **MikuMikuDance** files (a VMD motion alone, or with its PMX/PMD model), and preview them in 3D with mesh and skeleton.
- **Bone overrides.** Change any bone's rotation, position or scale over a frame range (for example frames 20 → 90). Overrides can blend in and out, and work in *additive* mode (an offset on top of the animation) or *absolute* mode (replaces the bone's pose). You can pose bones directly with a viewport gizmo or type exact values.
- **Splicing.** Import a second animation (B) and use it to replace part of the primary animation (A). For each splice you set:
  - the output frame range it replaces,
  - which part of B to use (start/end frame),
  - the timing: play at a chosen speed (with optional looping), or stretch B's range to fit the duration,
  - blend in/out frames and overall weight,
  - which bones are affected (presets such as upper body, lower body, arms, legs and head, or individual bones),
  - root motion: keep A's, continue B's movement from where A is, or use B's absolute position.
- **Retargeting.** Bones of A and B are matched by name: prefixes like `mixamorig:` are ignored, and standard Japanese MMD bone names (左腕, 右ひざ, 上半身, …) match their English equivalents. You can edit the matching in *Bone Mapping…*. Rigs with different bone axes or rest poses (for example an A-pose MMD model and a T-pose Mixamo rig) are retargeted in world space with their rest poses aligned.
- **Export to FBX** on **either skeleton**, A or B. The file is binary FBX 7.4 with the skeleton and a baked animation that has a key on every frame. Blender, Maya, 3ds Max, MotionBuilder, Unity and Unreal can import it.
- Undo and redo, project save and open (`.sacproj`), drag and drop, and keyboard shortcuts.

## Download / run

Pick one of these:

- **Prebuilt:** download `SimpleAnimationCombiner-<version>-portable.exe` from the repository's Releases page, or from the *Build Windows app* GitHub Actions run (artifact `SimpleAnimationCombiner-windows`). Run it; it doesn't need installing.
- **From source (Windows, macOS or Linux):**
  ```bash
  npm install
  npm start
  ```

## Build the Windows .exe

On Windows:

```bash
npm install
npm run dist:win
```

This creates `release/SimpleAnimationCombiner-<version>-portable.exe` (a single file, no install) and `release/SimpleAnimationCombiner-<version>-setup.exe` (an installer).

On Linux or macOS without Wine, you can build only the portable exe:

```bash
npm run dist:win-portable
```

## How to use

1. **Import Primary… (A).** This is the base animation. Choose its clip in the dropdown if the file has several.
   For **MMD**, you can import a **VMD motion on its own**. It plays on a built-in standard MMD rig: the standard body, arm, finger and leg bones, typical proportions, and leg IK. Bones specific to one model, such as hair, skirt or accessories, are ignored, and the status bar says how many. For the exact original character, select the PMX/PMD model **and** its VMD motion(s) together. Each VMD becomes a clip, and importing more VMD files later adds them as clips to the same rig or model.
2. *(Optional)* **Import Secondary… (B).** This is the animation you'll splice in. It appears next to A for reference.
3. **+ Bone Override.** Set Start/End and blend frames. Select a bone by clicking a joint in the viewport or a name in the Skeleton list. Then drag the gizmo (<kbd>R</kbd> rotate, <kbd>T</kbd> move, <kbd>S</kbd> scale), or type values in the bone's card.
4. **+ Splice from B.** Set the output range, B's start/end, the timing, blending, root motion, and the affected bones.
5. Drag layer bars in the timeline to move them, or drag their edges to change the range. Layers apply from top to bottom.
6. Use **Skeleton: A / B** in the toolbar to preview the result on either rig.
7. **Export FBX…** Choose the skeleton (A or B), the frame range, the units and the take name, then save.

Shortcuts:

| Key | Action |
| --- | --- |
| <kbd>Space</kbd> | Play / pause |
| <kbd>←</kbd> / <kbd>→</kbd> | Step one frame (hold <kbd>Shift</kbd> for 10) |
| <kbd>Home</kbd> / <kbd>End</kbd> | First / last frame |
| <kbd>F</kbd> | Frame the view |
| <kbd>Del</kbd> | Delete the selected layer |
| <kbd>Ctrl+Z</kbd> / <kbd>Ctrl+Y</kbd> | Undo / redo |
| <kbd>Ctrl+O</kbd> / <kbd>Ctrl+Shift+O</kbd> | Import A / B |
| <kbd>Ctrl+S</kbd> | Save project |
| <kbd>Ctrl+E</kbd> | Export |
| <kbd>F1</kbd> | Open the quick guide |

## Notes and limitations

- Exported FBX files hold the **skeleton and its animation only, no mesh**. Use them as animation clips in Unity, Unreal or Blender with the matching character, the same way as Mixamo's "without skin" downloads.
- File units default to the source's units: centimetres for most FBX files, metres for glTF. You can change them in the export dialog.
- **MMD:** IK (legs and feet) and rotation-inheritance (付与) bones are solved while the motion is baked, so the result is ordinary per-bone animation. Physics (hair and skirt rigid bodies) isn't simulated, and those bones follow only their keyframes. Camera, light and facial-morph data in VMD files isn't exported. Because IK is baked in, override the leg bones themselves, not the 足ＩＫ bones. MMD exports default to 1 unit = 8 cm.
- Bone names that contained `:` (for example `mixamorig:Hips`) are restored on export. You can turn this off in the export dialog.

## Development

```
src/core/       engine (import, sampling, retargeting, layer evaluation, FBX writer, MMD); no UI code
src/vendor/     MMD loader and parser vendored from three.js r171 (MIT)
src/renderer/   UI: viewport (three.js), timeline, panels
src/main/       Electron main process and preload
test/           core tests (npm test) and an Electron end-to-end test
```

- `npm test` runs the core tests: import, overrides, splices, retargeting, and an FBX export → re-import round trip. To also round-trip your own `.fbx` and `.bvh` files (and a `.pmx`/`.pmd` + `.vmd` pair), set `SAC_SAMPLES=<folder>`.
- `xvfb-run -a node test/e2e-mmd.mjs <model.pmx> <motion.vmd> <other.fbx>` runs the MMD flow in the real app.
- `xvfb-run -a npm run test:e2e -- <fileA> <fileB>` drives the real app through Playwright and writes screenshots to `test/out/`. It needs Playwright installed.
