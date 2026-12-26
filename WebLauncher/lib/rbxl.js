'use strict';
// Reader for ROBLOX binary place/model files (.rbxl / .rbxm).
//
// Every offset, encoding and type id below is taken from this repo's own
// serializer, App/v8xml/SerializerBinary.cpp, so the parse matches the engine
// that will load the file back:
//
//   FileHeader   : magic[8] signature[6] uint16 version, uint32 types,
//                  uint32 objects, uint32 reserved[2]          (32 bytes)
//   ChunkHeader  : name[4] uint32 compressedSize uint32 size
//                  uint32 reserved                             (16 bytes)
//                  compressedSize == 0  =>  payload is raw
//   INST payload : uint32 typeIndex, string typeName, int8 format,
//                  uint32 idCount, idVector(idCount)
//                  [+ idCount bools when format == bofServiceType]
//   PROP payload : uint32 typeIndex, string propName, int8 bpf, values...
//   PRNT payload : int8 format, uint32 linkCount, idVector, idVector
//   END          : terminates the chunk stream

(function (root, factory) {
  const mod = factory(
    typeof require === 'function' ? require('./lz4.js') : root.LZ4
  );
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  else root.RBXL = mod;
})(typeof self !== 'undefined' ? self : this, function (lz4) {

const lz4Decompress = lz4.lz4Decompress;

const MAGIC = '<roblox!';
const SIGNATURE = [0x89, 0xff, 0x0d, 0x0a, 0x1a, 0x0a];

// BinaryPropertyFormat, SerializerBinary.cpp:65
const BPF = {
  UNKNOWN: 0, STRING: 1, BOOL: 2, INT: 3, FLOAT: 4, DOUBLE: 5, UDIM: 6,
  UDIM2: 7, RAY: 8, FACES: 9, AXES: 10, BRICKCOLOR: 11, COLOR3: 12,
  VECTOR2: 13, VECTOR3: 14, VECTOR2INT16: 15, CFRAMEMATRIX: 16,
  CFRAMEQUAT: 17, ENUM: 18, REF: 19, VECTOR3INT16: 20, NUMBERSEQUENCE: 21,
  COLORSEQUENCE: 22, NUMBERRANGE: 23, RECT2D: 24, PHYSICALPROPERTIES: 25,
  // Written by Studio versions newer than this repo's enum (SerializerBinary.cpp:65
  // stops at PHYSICALPROPERTIES); the attached place file uses it.
  COLOR3UINT8: 26,
};
const BPF_NAME = Object.keys(BPF).reduce((a, k) => (a[BPF[k]] = k, a), {});

// ---------------------------------------------------------------- bit tricks

// decodeInt, SerializerBinary.cpp:274 -- zigzag, sign bit in the LSB.
function decodeInt(v) { return ((v >>> 1) ^ -(v & 1)) | 0; }

// decodeFloat, SerializerBinary.cpp:413 -- sign bit rotated to the end.
const _fbuf = new ArrayBuffer(4);
const _fu32 = new Uint32Array(_fbuf);
const _ff32 = new Float32Array(_fbuf);
function decodeFloat(v) {
  _fu32[0] = ((v >>> 1) | (v << 31)) >>> 0;
  return _ff32[0];
}

// ------------------------------------------------------------------- reading

class Reader {
  constructor(bytes) { this.b = bytes; this.o = 0; }
  get left() { return this.b.length - this.o; }
  need(n) {
    if (this.o + n > this.b.length) {
      throw new Error('read past end of chunk (' + n + ' bytes at ' + this.o + ')');
    }
  }
  u8() { this.need(1); return this.b[this.o++]; }
  i8() { const v = this.u8(); return v > 127 ? v - 256 : v; }
  u32() {
    this.need(4);
    const b = this.b, o = this.o;
    this.o += 4;
    return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  }
  f32() {
    this.need(4);
    const dv = new DataView(this.b.buffer, this.b.byteOffset + this.o, 4);
    this.o += 4;
    return dv.getFloat32(0, true);
  }
  bytes(n) {
    this.need(n);
    const s = this.b.subarray(this.o, this.o + n);
    this.o += n;
    return s;
  }
  f64() {
    this.need(8);
    const dv = new DataView(this.b.buffer, this.b.byteOffset + this.o, 8);
    this.o += 8;
    return dv.getFloat64(0, true);
  }
  // readString, SerializerBinary.cpp:244 -- uint32 length then raw bytes.
  str() {
    const len = this.u32();
    this.need(len);
    const slice = this.b.subarray(this.o, this.o + len);
    this.o += len;
    return slice;
  }
  strText() { return bytesToText(this.str()); }

  // readIntVector, SerializerBinary.cpp:281 -- byte-interleaved big-endian.
  intVector(count) {
    this.need(count * 4);
    const b = this.b, o = this.o, out = new Array(count);
    for (let i = 0; i < count; i++) {
      const v = (b[o + i] << 24) | (b[o + count + i] << 16) |
                (b[o + count * 2 + i] << 8) | b[o + count * 3 + i];
      out[i] = decodeInt(v);
    }
    this.o += count * 4;
    return out;
  }
  // readUIntVector -- same interleave, no zigzag.
  uintVector(count) {
    this.need(count * 4);
    const b = this.b, o = this.o, out = new Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = (((b[o + i] << 24) | (b[o + count + i] << 16) |
                 (b[o + count * 2 + i] << 8) | b[o + count * 3 + i]) >>> 0);
    }
    this.o += count * 4;
    return out;
  }
  // readFloatVector, SerializerBinary.cpp:421
  floatVector(count) {
    this.need(count * 4);
    const b = this.b, o = this.o, out = new Array(count);
    for (let i = 0; i < count; i++) {
      const v = ((b[o + i] << 24) | (b[o + count + i] << 16) |
                 (b[o + count * 2 + i] << 8) | b[o + count * 3 + i]) >>> 0;
      out[i] = decodeFloat(v);
    }
    this.o += count * 4;
    return out;
  }
  // readIdVector, SerializerBinary.cpp:369 -- intVector then accumulate.
  idVector(count) {
    const v = this.intVector(count);
    let last = 0;
    for (let i = 0; i < count; i++) { v[i] += last; last = v[i]; }
    return v;
  }
}

function bytesToText(bytes) {
  if (typeof TextDecoder !== 'undefined') {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
  return Buffer.from(bytes).toString('utf8');
}
function textToBytes(text) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text);
  return new Uint8Array(Buffer.from(text, 'utf8'));
}

// -------------------------------------------------------------- chunk layer

// Splits the file into its chunks without interpreting any payload.
// Each record keeps the exact byte span it occupied so a single chunk can be
// rewritten later without touching the rest of the file.
function readChunks(bytes) {
  if (bytesToText(bytes.subarray(0, 8)) !== MAGIC) {
    throw new Error('not a binary ROBLOX file (bad magic)');
  }
  for (let i = 0; i < SIGNATURE.length; i++) {
    if (bytes[8 + i] !== SIGNATURE[i]) throw new Error('bad header signature');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  const header = {
    version: dv.getUint16(14, true),
    types: dv.getUint32(16, true),
    objects: dv.getUint32(20, true),
  };

  const chunks = [];
  let o = 32;
  while (o + 16 <= bytes.length) {
    const name = bytesToText(bytes.subarray(o, o + 4)).replace(/\0+$/, '');
    const compressedSize = dv.getUint32(o + 4, true);
    const size = dv.getUint32(o + 8, true);
    const payloadStart = o + 16;
    const stored = compressedSize === 0 ? size : compressedSize;
    if (payloadStart + stored > bytes.length) {
      throw new Error('chunk "' + name + '" runs past end of file');
    }
    const raw = bytes.subarray(payloadStart, payloadStart + stored);

    chunks.push({
      name,
      compressedSize,
      size,
      start: o,                       // first byte of the 16-byte header
      end: payloadStart + stored,     // one past the payload
      raw,
      // Decompressed payload, produced on demand and cached.
      get payload() {
        if (this._p === undefined) {
          this._p = this.compressedSize === 0 ? this.raw : lz4Decompress(this.raw, this.size);
        }
        return this._p;
      },
    });

    o = payloadStart + stored;
    if (name === 'END') break;
  }
  return { header, chunks, bytes };
}

// ------------------------------------------------------------- property read

// Decodes one PROP payload. Types this does not know are reported rather than
// guessed -- each property lives in its own chunk, so an unknown type costs
// only that one property and never desyncs the rest of the parse.
function readPropertyValues(r, bpf, count) {
  switch (bpf) {
    case BPF.STRING: {
      const out = new Array(count);
      for (let i = 0; i < count; i++) out[i] = r.str();
      return { kind: 'string', values: out };
    }
    case BPF.BOOL: {
      const out = new Array(count);
      for (let i = 0; i < count; i++) out[i] = r.u8() !== 0;
      return { kind: 'bool', values: out };
    }
    case BPF.INT:
      return { kind: 'int', values: r.intVector(count) };
    case BPF.FLOAT:
      return { kind: 'float', values: r.floatVector(count) };
    case BPF.DOUBLE: {
      const out = new Array(count);
      for (let i = 0; i < count; i++) out[i] = r.f64();
      return { kind: 'double', values: out };
    }
    case BPF.ENUM:
      return { kind: 'enum', values: r.uintVector(count) };
    case BPF.REF:
      return { kind: 'ref', values: r.idVector(count) };
    case BPF.BRICKCOLOR:
      return { kind: 'brickcolor', values: r.uintVector(count) };
    case BPF.COLOR3: {
      const rr = r.floatVector(count), gg = r.floatVector(count), bb = r.floatVector(count);
      return { kind: 'color3', values: rr.map((v, i) => [v, gg[i], bb[i]]) };
    }
    case BPF.VECTOR2: {
      const x = r.floatVector(count), y = r.floatVector(count);
      return { kind: 'vector2', values: x.map((v, i) => [v, y[i]]) };
    }
    case BPF.VECTOR3: {
      const x = r.floatVector(count), y = r.floatVector(count), z = r.floatVector(count);
      return { kind: 'vector3', values: x.map((v, i) => [v, y[i], z[i]]) };
    }
    case BPF.UDIM2: {
      const sx = r.floatVector(count), sy = r.floatVector(count);
      const ox = r.intVector(count), oy = r.intVector(count);
      return { kind: 'udim2', values: sx.map((v, i) => [v, ox[i], sy[i], oy[i]]) };
    }
    case BPF.UDIM: {
      const s = r.floatVector(count), o = r.intVector(count);
      return { kind: 'udim', values: s.map((v, i) => [v, o[i]]) };
    }
    // SerializerBinary.cpp:888 -- all rotations first, then the three position
    // vectors. Each rotation is an orientation id, or 0 followed by the full
    // rotation: CFRAMEMATRIX stores a raw Matrix3 (9 floats,
    // readCFrameRotationExact:503), CFRAMEQUAT a quaternion
    // (4 floats, readCFrameRotation:465).
    case BPF.CFRAMEMATRIX:
    case BPF.CFRAMEQUAT: {
      const rot = new Array(count);
      for (let i = 0; i < count; i++) {
        const orientId = r.u8();
        if (orientId !== 0) {
          rot[i] = { orientId: orientId - 1 };
        } else if (bpf === BPF.CFRAMEMATRIX) {
          const m = new Array(9);
          for (let k = 0; k < 9; k++) m[k] = r.f32();
          rot[i] = { matrix: m };
        } else {
          rot[i] = { quat: [r.f32(), r.f32(), r.f32(), r.f32()] };
        }
      }
      const x = r.floatVector(count), y = r.floatVector(count), z = r.floatVector(count);
      return {
        kind: 'cframe',
        values: x.map((v, i) => ({ position: [v, y[i], z[i]], rotation: rot[i] })),
      };
    }
    case BPF.RECT2D: {
      const x0 = r.floatVector(count), y0 = r.floatVector(count);
      const x1 = r.floatVector(count), y1 = r.floatVector(count);
      return { kind: 'rect2d', values: x0.map((v, i) => [v, y0[i], x1[i], y1[i]]) };
    }
    // readPhysicalProperties, SerializerBinary.cpp:533
    case BPF.PHYSICALPROPERTIES: {
      const out = new Array(count);
      for (let i = 0; i < count; i++) {
        out[i] = r.u8() !== 0
          ? { custom: true, density: r.f32(), friction: r.f32(), elasticity: r.f32(),
              frictionWeight: r.f32(), elasticityWeight: r.f32() }
          : { custom: false };
      }
      return { kind: 'physicalproperties', values: out };
    }
    // NumberRange is a raw 2-float struct, read per instance.
    case BPF.NUMBERRANGE: {
      const out = new Array(count);
      for (let i = 0; i < count; i++) out[i] = [r.f32(), r.f32()];
      return { kind: 'numberrange', values: out };
    }
    // NumberSequenceKeypoint: time, value, envelope (NumberSequence.h:12).
    case BPF.NUMBERSEQUENCE: {
      const out = new Array(count);
      for (let i = 0; i < count; i++) {
        const n = r.u32(), keys = new Array(n);
        for (let k = 0; k < n; k++) keys[k] = { time: r.f32(), value: r.f32(), envelope: r.f32() };
        out[i] = keys;
      }
      return { kind: 'numbersequence', values: out };
    }
    // ColorSequenceKeypoint: time, Color3, envelope (ColorSequence.h:12).
    case BPF.COLORSEQUENCE: {
      const out = new Array(count);
      for (let i = 0; i < count; i++) {
        const n = r.u32(), keys = new Array(n);
        for (let k = 0; k < n; k++) {
          keys[k] = { time: r.f32(), value: [r.f32(), r.f32(), r.f32()], envelope: r.f32() };
        }
        out[i] = keys;
      }
      return { kind: 'colorsequence', values: out };
    }
    // Three byte planes, one per channel, in the same interleaved layout.
    case BPF.COLOR3UINT8: {
      const rr = r.bytes(count), gg = r.bytes(count), bb = r.bytes(count);
      const out = new Array(count);
      for (let i = 0; i < count; i++) out[i] = [rr[i], gg[i], bb[i]];
      return { kind: 'color3uint8', values: out };
    }
    case BPF.VECTOR2INT16: {
      const x = r.intVector(count), y = r.intVector(count);
      return { kind: 'vector2int16', values: x.map((v, i) => [v, y[i]]) };
    }
    case BPF.VECTOR3INT16: {
      const x = r.intVector(count), y = r.intVector(count), z = r.intVector(count);
      return { kind: 'vector3int16', values: x.map((v, i) => [v, y[i], z[i]]) };
    }
    case BPF.FACES:
    case BPF.AXES: {
      const out = new Array(count);
      for (let i = 0; i < count; i++) out[i] = r.u8();
      return { kind: bpf === BPF.FACES ? 'faces' : 'axes', values: out };
    }
    default:
      return { kind: 'unsupported', bpf, values: null };
  }
}

// -------------------------------------------------------------------- parse

function parse(bytes) {
  const { header, chunks } = readChunks(bytes);

  const classes = [];          // typeIndex -> { name, isService, ids }
  const instances = new Map(); // referent -> instance
  const problems = [];

  // Pass 1: INST -- declares which referents exist and what class they are.
  for (const c of chunks) {
    if (c.name !== 'INST') continue;
    try {
      const r = new Reader(c.payload);
      const typeIndex = r.u32();
      const typeName = r.strText();
      const format = r.i8();
      const idCount = r.u32();
      const ids = r.idVector(idCount);
      if (format === 1) for (let i = 0; i < idCount; i++) r.u8(); // isServiceRooted
      classes[typeIndex] = { typeIndex, name: typeName, isService: format === 1, ids };
      for (const id of ids) {
        instances.set(id, { ref: id, className: typeName, props: {}, children: [], parent: null });
      }
    } catch (e) {
      problems.push('INST chunk at ' + c.start + ': ' + e.message);
    }
  }

  // Pass 2: PROP -- one property of one class per chunk.
  for (const c of chunks) {
    if (c.name !== 'PROP') continue;
    try {
      const r = new Reader(c.payload);
      const typeIndex = r.u32();
      const propName = r.strText();
      const cls = classes[typeIndex];
      if (!cls) { problems.push('PROP for unknown type index ' + typeIndex); continue; }
      const bpf = r.i8();
      const decoded = readPropertyValues(r, bpf, cls.ids.length);
      if (decoded.kind === 'unsupported') {
        problems.push(cls.name + '.' + propName + ': unhandled type ' +
                      (BPF_NAME[decoded.bpf] || decoded.bpf));
        continue;
      }
      // A decoder with the right layout lands exactly on the end of the chunk.
      // Anything left over means the encoding is wrong, so the values are not
      // trusted rather than silently shown.
      if (r.left !== 0) {
        problems.push(cls.name + '.' + propName + ': decoder left ' + r.left +
                      ' of ' + c.payload.length + ' bytes unread (type ' +
                      (BPF_NAME[bpf] || bpf) + ') - values discarded');
        continue;
      }
      for (let i = 0; i < cls.ids.length; i++) {
        const inst = instances.get(cls.ids[i]);
        if (!inst) continue;
        inst.props[propName] = { kind: decoded.kind, value: decoded.values[i] };
      }
    } catch (e) {
      problems.push('PROP chunk at ' + c.start + ': ' + e.message);
    }
  }

  // Pass 3: PRNT -- child/parent referent pairs.
  const roots = [];
  for (const c of chunks) {
    if (c.name !== 'PRNT') continue;
    try {
      const r = new Reader(c.payload);
      r.i8();                       // format, bplfPlain
      const linkCount = r.u32();
      const oids = r.idVector(linkCount);
      const pids = r.idVector(linkCount);
      for (let i = 0; i < linkCount; i++) {
        const child = instances.get(oids[i]);
        if (!child) continue;
        if (pids[i] === -1) { roots.push(child); continue; }
        const parent = instances.get(pids[i]);
        if (!parent) { roots.push(child); continue; }
        child.parent = parent;
        parent.children.push(child);
      }
    } catch (e) {
      problems.push('PRNT chunk at ' + c.start + ': ' + e.message);
    }
  }

  // Resolve a display name for every instance.
  for (const inst of instances.values()) {
    const n = inst.props.Name;
    inst.name = n && n.kind === 'string' ? bytesToText(n.value) : inst.className;
  }

  return { header, chunks, classes, instances, roots, problems };
}

// --------------------------------------------------------------- script view

const SCRIPT_CLASSES = new Set(['Script', 'LocalScript', 'ModuleScript', 'CoreScript']);

// Every script in the file, with the path you would see in the Explorer.
function listScripts(doc) {
  const out = [];
  for (const cls of doc.classes) {
    if (!cls || !SCRIPT_CLASSES.has(cls.name)) continue;
    cls.ids.forEach((ref, indexInClass) => {
      const inst = doc.instances.get(ref);
      if (!inst) return;
      const src = inst.props.Source;
      out.push({
        ref,
        typeIndex: cls.typeIndex,
        indexInClass,                 // position within this class's PROP streams
        className: cls.name,
        name: inst.name,
        path: pathOf(inst),
        disabled: !!(inst.props.Disabled && inst.props.Disabled.value),
        source: src && src.kind === 'string' ? bytesToText(src.value) : '',
        hasSource: !!src,
      });
    });
  }
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

function pathOf(inst) {
  const parts = [];
  for (let n = inst; n; n = n.parent) parts.unshift(n.name);
  return parts.join('.');
}

// ------------------------------------------------------------- script write

// Replaces one script's Source and returns a new file.
//
// This rewrites only the single PROP chunk that holds Source for that class and
// copies every other byte through untouched. Re-serializing the whole document
// would mean re-encoding ~30 property types correctly; rewriting one chunk means
// getting one type right. The rebuilt chunk is stored uncompressed, which
// readChunk() accepts (compressedSize == 0 => raw), so no LZ4 compressor is needed.
function setScriptSource(bytes, typeIndex, indexInClass, newSource) {
  const doc = readChunks(bytes);

  let target = null;
  for (const c of doc.chunks) {
    if (c.name !== 'PROP') continue;
    const r = new Reader(c.payload);
    if (r.u32() !== typeIndex) continue;
    if (r.strText() !== 'Source') continue;
    if (r.i8() !== BPF.STRING) continue;
    target = { chunk: c, valuesStart: r.o };
    break;
  }
  if (!target) {
    throw new Error('no Source property chunk for type index ' + typeIndex +
                    ' (the file may store script source differently)');
  }

  // Split the value stream into its individual strings.
  const payload = target.chunk.payload;
  const r = new Reader(payload);
  r.o = target.valuesStart;
  const strings = [];
  while (r.left > 0) strings.push(r.str());
  if (indexInClass >= strings.length) {
    throw new Error('script index ' + indexInClass + ' out of range (' + strings.length + ' scripts)');
  }
  strings[indexInClass] = textToBytes(newSource);

  // Rebuild the payload: header part unchanged, then every string re-emitted.
  let total = target.valuesStart;
  for (const s of strings) total += 4 + s.length;
  const out = new Uint8Array(total);
  out.set(payload.subarray(0, target.valuesStart), 0);
  let p = target.valuesStart;
  for (const s of strings) {
    out[p] = s.length & 0xff;
    out[p + 1] = (s.length >>> 8) & 0xff;
    out[p + 2] = (s.length >>> 16) & 0xff;
    out[p + 3] = (s.length >>> 24) & 0xff;
    p += 4;
    out.set(s, p);
    p += s.length;
  }

  // Stitch the file back together around the replaced chunk.
  const head = bytes.subarray(0, target.chunk.start);
  const tail = bytes.subarray(target.chunk.end);
  const result = new Uint8Array(head.length + 16 + out.length + tail.length);
  result.set(head, 0);
  let q = head.length;
  result.set(textToBytes('PROP'), q);
  const dv = new DataView(result.buffer);
  dv.setUint32(q + 4, 0, true);           // compressedSize 0 => stored raw
  dv.setUint32(q + 8, out.length, true);  // size
  dv.setUint32(q + 12, 0, true);          // reserved
  q += 16;
  result.set(out, q);
  q += out.length;
  result.set(tail, q);
  return result;
}

// ---------------------------------------------------------------- summary

// Counts used by the place cards in the UI.
function summarize(doc) {
  const counts = {};
  for (const inst of doc.instances.values()) {
    counts[inst.className] = (counts[inst.className] || 0) + 1;
  }
  return {
    version: doc.header.version,
    classCount: doc.header.types,
    instanceCount: doc.instances.size,
    declaredInstanceCount: doc.header.objects,
    counts,
    problems: doc.problems,
  };
}

return {
  BPF, BPF_NAME, parse, readChunks, listScripts, setScriptSource, summarize,
  pathOf, bytesToText, textToBytes, SCRIPT_CLASSES,
};
});
