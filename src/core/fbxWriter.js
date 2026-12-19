// Minimal binary FBX 7.4 writer (node tree encoder).
//
// Builds a tree of FbxNode objects and serialises it in the Kaydara binary
// format, which Blender, Maya, 3ds Max, MotionBuilder, Unity and Unreal read.

export class FbxNode {
  constructor(name, props = [], children = []) {
    this.name = name;
    this.props = props;
    this.children = children;
  }
  add(...nodes) { this.children.push(...nodes); return this; }
}

// Typed property helpers.
export const P = {
  i16: (v) => ({ t: 'Y', v }),
  bool: (v) => ({ t: 'C', v: v ? 1 : 0 }),
  i32: (v) => ({ t: 'I', v }),
  f32: (v) => ({ t: 'F', v }),
  f64: (v) => ({ t: 'D', v }),
  i64: (v) => ({ t: 'L', v: BigInt(v) }),
  str: (v) => ({ t: 'S', v }),
  raw: (v) => ({ t: 'R', v }),
  f32a: (v) => ({ t: 'f', v }),
  f64a: (v) => ({ t: 'd', v }),
  i32a: (v) => ({ t: 'i', v }),
  i64a: (v) => ({ t: 'l', v }),
};

const enc = new TextEncoder();

class ByteWriter {
  constructor(size = 1 << 20) { this.buf = new Uint8Array(size); this.view = new DataView(this.buf.buffer); this.pos = 0; }
  ensure(n) {
    if (this.pos + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.pos + n) size *= 2;
    const nb = new Uint8Array(size); nb.set(this.buf); this.buf = nb; this.view = new DataView(nb.buffer);
  }
  u8(v) { this.ensure(1); this.view.setUint8(this.pos, v); this.pos += 1; }
  i16(v) { this.ensure(2); this.view.setInt16(this.pos, v, true); this.pos += 2; }
  u32(v) { this.ensure(4); this.view.setUint32(this.pos, v, true); this.pos += 4; }
  i32(v) { this.ensure(4); this.view.setInt32(this.pos, v, true); this.pos += 4; }
  f32(v) { this.ensure(4); this.view.setFloat32(this.pos, v, true); this.pos += 4; }
  f64(v) { this.ensure(8); this.view.setFloat64(this.pos, v, true); this.pos += 8; }
  i64(v) { this.ensure(8); this.view.setBigInt64(this.pos, BigInt(v), true); this.pos += 8; }
  bytes(b) { this.ensure(b.length); this.buf.set(b, this.pos); this.pos += b.length; }
  zeros(n) { this.ensure(n); this.buf.fill(0, this.pos, this.pos + n); this.pos += n; }
  setU32(at, v) { this.view.setUint32(at, v, true); }
  result() { return this.buf.slice(0, this.pos); }
}

function writeProp(w, p) {
  w.u8(p.t.charCodeAt(0));
  switch (p.t) {
    case 'Y': w.i16(p.v); break;
    case 'C': w.u8(p.v); break;
    case 'I': w.i32(p.v); break;
    case 'F': w.f32(p.v); break;
    case 'D': w.f64(p.v); break;
    case 'L': w.i64(p.v); break;
    case 'S': case 'R': {
      const b = typeof p.v === 'string' ? enc.encode(p.v) : p.v;
      w.u32(b.length); w.bytes(b); break;
    }
    case 'f': case 'd': case 'i': case 'l': {
      const arr = p.v;
      const size = { f: 4, d: 8, i: 4, l: 8 }[p.t];
      w.u32(arr.length); w.u32(0); w.u32(arr.length * size);
      for (let i = 0; i < arr.length; i++) {
        if (p.t === 'f') w.f32(arr[i]);
        else if (p.t === 'd') w.f64(arr[i]);
        else if (p.t === 'i') w.i32(arr[i]);
        else w.i64(arr[i]);
      }
      break;
    }
    default: throw new Error(`Unknown FBX property type ${p.t}`);
  }
}

const SENTINEL = 13; // 3 x uint32 + uint8 null record (FBX < 7.5)

function writeNode(w, node) {
  const start = w.pos;
  w.u32(0); // end offset (patched)
  w.u32(node.props.length);
  w.u32(0); // property list length (patched)
  const name = enc.encode(node.name);
  w.u8(name.length); w.bytes(name);
  const propStart = w.pos;
  for (const p of node.props) writeProp(w, p);
  const propLen = w.pos - propStart;
  if (node.children.length) {
    for (const c of node.children) writeNode(w, c);
    w.zeros(SENTINEL);
  } else if (!node.props.length) {
    w.zeros(SENTINEL);
  }
  w.setU32(start, w.pos);
  w.setU32(start + 8, propLen);
}

const HEADER = 'Kaydara FBX Binary  \x00';
const FOOT_ID = [0xfa, 0xbc, 0xab, 0x09, 0xd0, 0xc8, 0xd4, 0x66, 0xb1, 0x76, 0xfb, 0x83, 0x1c, 0xf7, 0x26, 0x7e];
const FOOT_MAGIC = [0xf8, 0x5a, 0x8c, 0x6a, 0xde, 0xf5, 0xd9, 0x7e, 0xec, 0xe9, 0x0c, 0xe3, 0x75, 0x8f, 0x29, 0x0b];
export const FILE_ID = new Uint8Array([0x28, 0xb3, 0x2a, 0xeb, 0xb6, 0x24, 0xcc, 0xc2, 0xbf, 0xc8, 0xb0, 0x2a, 0xa9, 0x2b, 0xfc, 0xf1]);
export const CREATION_TIME = '1970-01-01 10:00:00:000';

/** Serialise top-level nodes to a binary FBX file. */
export function encodeFbx(nodes, version = 7400) {
  const w = new ByteWriter();
  w.bytes(enc.encode(HEADER));
  w.u8(0x1a); w.u8(0x00);
  w.u32(version);
  for (const n of nodes) writeNode(w, n);
  w.zeros(SENTINEL);
  w.bytes(FOOT_ID);
  w.zeros(4);
  const pad = ((w.pos + 15) & ~15) - w.pos;
  w.zeros(pad === 0 ? 16 : pad);
  w.u32(version);
  w.zeros(120);
  w.bytes(FOOT_MAGIC);
  return w.result();
}

// --- Properties70 helpers ---------------------------------------------------

export const P70 = {
  int: (name, v) => new FbxNode('P', [P.str(name), P.str('int'), P.str('Integer'), P.str(''), P.i32(v)]),
  bool: (name, v) => new FbxNode('P', [P.str(name), P.str('bool'), P.str(''), P.str(''), P.i32(v ? 1 : 0)]),
  enum: (name, v) => new FbxNode('P', [P.str(name), P.str('enum'), P.str(''), P.str(''), P.i32(v)]),
  double: (name, v) => new FbxNode('P', [P.str(name), P.str('double'), P.str('Number'), P.str(''), P.f64(v)]),
  number: (name, v, flags = 'A') => new FbxNode('P', [P.str(name), P.str('Number'), P.str(''), P.str(flags), P.f64(v)]),
  ktime: (name, v) => new FbxNode('P', [P.str(name), P.str('KTime'), P.str('Time'), P.str(''), P.i64(v)]),
  string: (name, v) => new FbxNode('P', [P.str(name), P.str('KString'), P.str(''), P.str(''), P.str(v)]),
  object: (name) => new FbxNode('P', [P.str(name), P.str('object'), P.str(''), P.str('')]),
  color: (name, r, g, b) => new FbxNode('P', [P.str(name), P.str('ColorRGB'), P.str('Color'), P.str(''), P.f64(r), P.f64(g), P.f64(b)]),
  vec: (name, type, label, flags, x, y, z) => new FbxNode('P', [P.str(name), P.str(type), P.str(label), P.str(flags), P.f64(x), P.f64(y), P.f64(z)]),
};

export const KTIME_PER_SECOND = 46186158000;
