'use strict';
// Turns a parsed place into a flat list of drawable parts.
//
// Keeps all the engine-specific decoding in one place so the renderer only
// deals with matrices and colours. Runs in Node and in the browser.

(function (root, factory) {
  const mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  else root.Scene = mod;
})(typeof self !== 'undefined' ? self : this, function () {

// LegacyPartType, PartInstance.h:87
const SHAPE_BALL = 0, SHAPE_BLOCK = 1, SHAPE_CYLINDER = 2;

// normalIdToVector3, App/util/NormalId.cpp:224 -- axis is id % 3, and the
// direction is negative for NORM_X_NEG and above.
function normalVec(id) {
  const v = [0, 0, 0];
  v[id % 3] = id < 3 ? 1 : -1;
  return v;
}

// Math::idToMatrix3, App/util/Math.cpp:648. The orientation id packs the two
// axes the rotation sends X and Y to; Z is their cross product. The result is
// returned row-major, which is how Matrix3 stores it (float elt[3][3]).
const ORIENT_CACHE = [];
function orientMatrix(orientId) {
  if (ORIENT_CACHE[orientId]) return ORIENT_CACHE[orientId];
  const vX = normalVec(Math.floor(orientId / 6));
  const vY = normalVec(orientId % 6);
  const vZ = [
    vX[1] * vY[2] - vX[2] * vY[1],
    vX[2] * vY[0] - vX[0] * vY[2],
    vX[0] * vY[1] - vX[1] * vY[0],
  ];
  // Columns are the axis vectors, so element [r][c] is axis c's r-th component.
  const m = [
    vX[0], vY[0], vZ[0],
    vX[1], vY[1], vZ[1],
    vX[2], vY[2], vZ[2],
  ];
  ORIENT_CACHE[orientId] = m;
  return m;
}

function quatMatrix(q) {
  // Quaternion is stored x, y, z, w (App/include/util/Quaternion.h:11).
  let [x, y, z, w] = q;
  const len = Math.hypot(x, y, z, w) || 1;
  x /= len; y /= len; z /= len; w /= len;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  return [
    1 - (yy + zz), xy - wz,       xz + wy,
    xy + wz,       1 - (xx + zz), yz - wx,
    xz - wy,       yz + wx,       1 - (xx + yy),
  ];
}

// Row-major 3x3 for any of the three ways a rotation can be stored.
function rotationOf(rot) {
  if (!rot) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  if (rot.matrix) return rot.matrix;        // CFRAMEMATRIX: raw Matrix3, row-major
  if (rot.quat) return quatMatrix(rot.quat);
  if (rot.orientId !== undefined) return orientMatrix(rot.orientId);
  return [1, 0, 0, 0, 1, 0, 0, 0, 1];
}

// Which geometry to draw this instance with.
function kindOf(inst) {
  switch (inst.className) {
    case 'WedgePart': return 'wedge';
    case 'CornerWedgePart': return 'cornerwedge';
    case 'TrussPart': return 'truss';
    default: break;
  }
  const shape = inst.props.shape;
  if (shape) {
    if (shape.value === SHAPE_BALL) return 'ball';
    if (shape.value === SHAPE_CYLINDER) return 'cylinder';
    return 'block';
  }
  // Seats, SpawnLocations, unions and anything else with a size: a box is the
  // right approximation. Unions would need their rendered mesh, which is stored
  // separately as CSG data and is not decoded here.
  return 'block';
}

const num = (p, d) => (p && typeof p.value === 'number' ? p.value : d);

// A mesh child can change the shape a part is drawn with, which is how most
// spheres, cylinders and wedges in older places are actually made.
const MESH_KIND = {
  CylinderMesh: 'cylinder-mesh',
  BlockMesh: 'block',
  SpecialMesh: null, // depends on MeshType, handled below
};

function meshKindFor(inst) {
  for (const c of inst.children) {
    if (c.className === 'CylinderMesh') return { kind: 'cylinder-mesh', scale: c.props.Scale };
    if (c.className === 'BlockMesh') return { kind: 'block', scale: c.props.Scale };
    if (c.className === 'SpecialMesh') {
      // MeshType: 0 Head, 1 Torso, 2 Wedge, 3 Sphere, 4 Cylinder, 5 FileMesh,
      // 6 Brick, 7 Prism, 8 Pyramid, 9 ParallelRamp, 10 RightAngleRamp
      const t = num(c.props.MeshType, 5);
      const scale = c.props.Scale;
      if (t === 3 || t === 0) return { kind: 'ball', scale };
      if (t === 4) return { kind: 'cylinder-mesh', scale };
      if (t === 2 || t === 10) return { kind: 'wedge', scale };
      if (t === 6) return { kind: 'block', scale };
      return null; // FileMesh and friends: keep the part's own shape
    }
  }
  return null;
}

// Pulls out everything the renderer needs, in one pass.
function build(doc) {
  const parts = [];
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const spawns = [];
  let skipped = 0;

  for (const inst of doc.instances.values()) {
    const cf = inst.props.CFrame;
    const size = inst.props.size || inst.props.Size;
    if (!cf || !size || !cf.value || !size.value) continue;
    if (inst.className === 'Camera' || inst.className === 'Terrain') continue;

    const col = inst.props.Color3uint8;
    if (!col) { skipped++; }
    const pos = cf.value.position;
    if (!isFinite(pos[0]) || !isFinite(pos[1]) || !isFinite(pos[2])) continue;

    // Spawn pads are frequently invisible, so they are collected before the
    // visibility test rather than after it.
    if (inst.className === 'SpawnLocation') {
      spawns.push({ pos, size: size.value });
    }

    const transparency = num(inst.props.Transparency, 0);
    if (transparency >= 1) continue;             // fully invisible, nothing to draw

    let [sx, sy, sz] = size.value;
    let kind = kindOf(inst);

    // A mesh child overrides the drawn shape, and scales it.
    const mesh = meshKindFor(inst);
    if (mesh) {
      kind = mesh.kind;
      if (mesh.scale && mesh.scale.value) {
        sx *= mesh.scale.value[0]; sy *= mesh.scale.value[1]; sz *= mesh.scale.value[2];
      }
    }

    parts.push({
      kind,
      pos,
      rot: rotationOf(cf.value.rotation),
      size: [Math.abs(sx) || 0.05, Math.abs(sy) || 0.05, Math.abs(sz) || 0.05],
      color: col ? col.value : [163, 162, 165],
      transparency,
      reflectance: num(inst.props.Reflectance, 0),
      canCollide: !(inst.props.CanCollide && inst.props.CanCollide.value === false),
      name: inst.name,
      className: inst.className,
    });

    // World bounds, from the part centres expanded by half the largest extent.
    const r = Math.max(sx, sy, sz) * 0.5;
    for (let i = 0; i < 3; i++) {
      if (pos[i] - r < min[i]) min[i] = pos[i] - r;
      if (pos[i] + r > max[i]) max[i] = pos[i] + r;
    }
  }

  return {
    parts,
    bounds: { min, max },
    spawns,
    lighting: lightingOf(doc),
    partsWithoutColor: skipped,
  };
}

// Reads the Lighting service so the scene is lit roughly the way the place
// author set it up.
function lightingOf(doc) {
  let L = null;
  for (const r of doc.roots) if (r.className === 'Lighting') { L = r; break; }
  const c3 = (p, d) => (p && p.value ? p.value : d);
  if (!L) {
    return { ambient: [0, 0, 0], outdoorAmbient: [0.56, 0.56, 0.56],
             colorShiftTop: [0, 0, 0], clockTime: 14, geographicLatitude: 41.7333,
             fogColor: [0.75, 0.75, 0.75], fogStart: 0, fogEnd: 100000, brightness: 1 };
  }
  return {
    ambient: c3(L.props.Ambient, [0, 0, 0]),
    outdoorAmbient: c3(L.props.OutdoorAmbient, [0.56, 0.56, 0.56]),
    colorShiftTop: c3(L.props.ColorShift_Top, [0, 0, 0]),
    clockTime: num(L.props.TimeOfDay, num(L.props.ClockTime, 14)),
    geographicLatitude: num(L.props.GeographicLatitude, 41.7333),
    fogColor: c3(L.props.FogColor, [0.75, 0.75, 0.75]),
    fogStart: num(L.props.FogStart, 0),
    fogEnd: num(L.props.FogEnd, 100000),
    brightness: num(L.props.Brightness, 1),
  };
}

// Where the character starts. A SpawnLocation wins. Otherwise aim for where the
// map actually is: the median x/z of all parts, which ignores strays at the
// world edge, then the highest surface directly under that point. Using the
// bounding box instead would start the camera above the furthest outlier.
function spawnPoint(scene) {
  if (scene.spawns.length) {
    const s = scene.spawns[0];
    return [s.pos[0], s.pos[1] + s.size[1] * 0.5 + 4, s.pos[2]];
  }
  if (!scene.parts.length) return [0, 10, 0];

  const median = (vals) => {
    const a = vals.slice().sort((p, q) => p - q);
    return a[a.length >> 1];
  };
  const cx = median(scene.parts.map(p => p.pos[0]));
  const cz = median(scene.parts.map(p => p.pos[2]));

  // Highest top surface whose footprint covers that column.
  let top = -Infinity;
  for (const p of scene.parts) {
    const hx = Math.max(p.size[0], p.size[2]) * 0.5;
    if (Math.abs(p.pos[0] - cx) > hx || Math.abs(p.pos[2] - cz) > hx) continue;
    const t = p.pos[1] + p.size[1] * 0.5;
    if (t > top) top = t;
  }
  if (!isFinite(top)) top = median(scene.parts.map(p => p.pos[1]));
  return [cx, top + 6, cz];
}

return { build, rotationOf, orientMatrix, quatMatrix, spawnPoint, normalVec };
});
