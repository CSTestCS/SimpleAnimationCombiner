# Vendored MMD support (from three.js r171)

three.js removed `MMDLoader` after r171. These files are copied from three.js r171
(`examples/jsm`). Changes: import paths, and the deprecation `console.warn` in
the `MMDLoader` constructor is removed.

- `MMDLoader.js` (loaders/MMDLoader.js): PMD/PMX models and VMD motions
- `mmdparser.module.js` (libs/mmdparser.module.js): MMD binary parser by takahirox (MIT)
- `MMDToonShader.js` (shaders/MMDToonShader.js)

License: MIT (see LICENSE-three.txt).
