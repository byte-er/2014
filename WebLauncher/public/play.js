// Renders a parsed place and lets you walk around in it.
//
// Geometry conventions come from the engine: a Part's cylinder axis is X
// (PartInstance), a CylinderMesh's is Y, and wedges keep their vertical face on
// -Z. Everything is drawn with one InstancedMesh per shape so a 26k-part place
// is a few dozen draw calls instead of 26k.

import * as THREE from './vendor/three.module.js';

const STUD = 1;                 // one stud is one world unit
const GRAVITY = 196.2;          // studs/s^2, the engine default
const WALK_SPEED = 16;          // studs/s, matches Humanoid.WalkSpeed
const RUN_SPEED = 28;
const JUMP_SPEED = 50;          // matches Humanoid.JumpPower
const EYE_HEIGHT = 4.5;
const BODY_HALF = [1, 2.5, 1];  // half extents of the character box

// ------------------------------------------------------------------ geometry

// Builds one BufferGeometry from a list of boxes, for the truss lattices.
function mergeBoxes(boxes) {
  const geos = boxes.map(([cx, cy, cz, sx, sy, sz]) => {
    const g = new THREE.BoxGeometry(sx, sy, sz);
    g.translate(cx, cy, cz);
    return g;
  });
  // Concatenate manually: this build of three is the core only, with no
  // BufferGeometryUtils.
  let total = 0;
  for (const g of geos) total += g.attributes.position.count;
  const pos = new Float32Array(total * 3);
  const nor = new Float32Array(total * 3);
  const idx = [];
  let vo = 0;
  for (const g of geos) {
    pos.set(g.attributes.position.array, vo * 3);
    nor.set(g.attributes.normal.array, vo * 3);
    const gi = g.index.array;
    for (let i = 0; i < gi.length; i++) idx.push(gi[i] + vo);
    vo += g.attributes.position.count;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setIndex(idx);
  return out;
}

function polyGeometry(verts, tris) {
  const pos = [];
  for (const t of tris) {
    for (const vi of t) pos.push(verts[vi][0], verts[vi][1], verts[vi][2]);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

// A wedge. The vertices are the engine's own collision hull,
// BulletWedgeShapeWrapper (App/v8world/BulletGeometryPoolObjects.cpp:76):
// the top edge sits at +Z, so the full vertical face is +Z and the surface
// slopes down toward -Z. Winding puts every face normal outside the solid.
function wedgeGeometry() {
  const A = [-0.5, -0.5, -0.5], B = [0.5, -0.5, -0.5];
  const C = [0.5, -0.5, 0.5],   D = [-0.5, -0.5, 0.5];
  const E = [-0.5, 0.5, 0.5],   F = [0.5, 0.5, 0.5];   // top edge, at +Z
  return polyGeometry([A, B, C, D, E, F], [
    [0, 1, 2], [0, 2, 3],   // bottom,   -Y
    [3, 2, 5], [3, 5, 4],   // vertical, +Z
    [4, 5, 1], [4, 1, 0],   // slope,    +Y-Z
    [0, 3, 4],              // left,     -X
    [1, 5, 2],              // right,    +X
  ]);
}

// A corner wedge. Again the engine's hull,
// BulletCornerWedgeShapeWrapper (BulletGeometryPoolObjects.cpp:97): the full
// bottom face, with the apex above the +X/-Z corner.
function cornerWedgeGeometry() {
  const A = [-0.5, -0.5, -0.5], B = [0.5, -0.5, -0.5];
  const C = [0.5, -0.5, 0.5],   D = [-0.5, -0.5, 0.5];
  const P = [0.5, 0.5, -0.5];   // apex, above B
  return polyGeometry([A, B, C, D, P], [
    [0, 1, 2], [0, 2, 3],   // bottom
    [0, 4, 1],              // back,  -Z
    [1, 4, 2],              // right, +X
    [0, 3, 4],              // slope toward -X
    [3, 2, 4],              // slope toward +Z
  ]);
}

// Four rails plus rungs, along one axis, inside the unit cube.
function trussGeometry(axis) {
  const t = 0.14, o = 0.43, boxes = [];
  const rail = (a, b) => (axis === 'y' ? [a, 0, b, t, 1, t]
                        : axis === 'x' ? [0, a, b, 1, t, t]
                                       : [a, b, 0, t, t, 1]);
  for (const a of [-o, o]) for (const b of [-o, o]) boxes.push(rail(a, b));
  for (let i = -1; i <= 1; i++) {
    const p = i * 0.4;
    if (axis === 'y') {
      boxes.push([0, p, -o, 2 * o, t, t], [0, p, o, 2 * o, t, t]);
      boxes.push([-o, p, 0, t, t, 2 * o], [o, p, 0, t, t, 2 * o]);
    } else if (axis === 'x') {
      boxes.push([p, 0, -o, t, 2 * o, t], [p, 0, o, t, 2 * o, t]);
      boxes.push([p, -o, 0, t, t, 2 * o], [p, o, 0, t, t, 2 * o]);
    } else {
      boxes.push([0, -o, p, 2 * o, t, t], [0, o, p, 2 * o, t, t]);
      boxes.push([-o, 0, p, t, 2 * o, t], [o, 0, p, t, 2 * o, t]);
    }
  }
  return mergeBoxes(boxes);
}

function buildGeometries() {
  // A Part whose shape is Cylinder has its axis along X, so the Y-axis
  // cylinder three gives us is rotated onto X.
  const cylX = new THREE.CylinderGeometry(0.5, 0.5, 1, 24, 1);
  cylX.rotateZ(Math.PI / 2);

  return {
    block: new THREE.BoxGeometry(1, 1, 1),
    ball: new THREE.SphereGeometry(0.5, 16, 12),
    cylinder: cylX,
    'cylinder-mesh': new THREE.CylinderGeometry(0.5, 0.5, 1, 24, 1),
    wedge: wedgeGeometry(),
    cornerwedge: cornerWedgeGeometry(),
    'truss-x': trussGeometry('x'),
    'truss-y': trussGeometry('y'),
    'truss-z': trussGeometry('z'),
  };
}

// A truss's lattice runs along its longest axis.
function trussKind(size) {
  const m = Math.max(size[0], size[1], size[2]);
  return m === size[0] ? 'truss-x' : m === size[1] ? 'truss-y' : 'truss-z';
}

// ------------------------------------------------------------------- collision

// Uniform grid over the world-axis-aligned bounds of every solid part. Good
// enough to walk on: it treats each part as its enclosing box.
class CollisionGrid {
  constructor(parts, cell = 24) {
    this.cell = cell;
    this.map = new Map();
    this.boxes = [];
    for (const p of parts) {
      if (!p.canCollide) continue;
      // Extent of an oriented box along each world axis.
      const r = p.rot, s = p.size;
      const ex = (Math.abs(r[0]) * s[0] + Math.abs(r[1]) * s[1] + Math.abs(r[2]) * s[2]) / 2;
      const ey = (Math.abs(r[3]) * s[0] + Math.abs(r[4]) * s[1] + Math.abs(r[5]) * s[2]) / 2;
      const ez = (Math.abs(r[6]) * s[0] + Math.abs(r[7]) * s[1] + Math.abs(r[8]) * s[2]) / 2;
      const box = [p.pos[0] - ex, p.pos[1] - ey, p.pos[2] - ez,
                   p.pos[0] + ex, p.pos[1] + ey, p.pos[2] + ez];
      const id = this.boxes.push(box) - 1;
      const x0 = Math.floor(box[0] / cell), x1 = Math.floor(box[3] / cell);
      const y0 = Math.floor(box[1] / cell), y1 = Math.floor(box[4] / cell);
      const z0 = Math.floor(box[2] / cell), z1 = Math.floor(box[5] / cell);
      // A part spanning a huge number of cells (a baseplate) would flood the
      // grid, so very large parts are kept in a separate always-checked list.
      if ((x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1) > 512) { this.big = this.big || []; this.big.push(id); continue; }
      for (let x = x0; x <= x1; x++)
        for (let y = y0; y <= y1; y++)
          for (let z = z0; z <= z1; z++) {
            const k = x + ',' + y + ',' + z;
            let a = this.map.get(k);
            if (!a) { a = []; this.map.set(k, a); }
            a.push(id);
          }
    }
    this.big = this.big || [];
  }

  near(cx, cy, cz, half) {
    const c = this.cell, out = new Set(this.big);
    const x0 = Math.floor((cx - half[0]) / c), x1 = Math.floor((cx + half[0]) / c);
    const y0 = Math.floor((cy - half[1]) / c), y1 = Math.floor((cy + half[1]) / c);
    const z0 = Math.floor((cz - half[2]) / c), z1 = Math.floor((cz + half[2]) / c);
    for (let x = x0; x <= x1; x++)
      for (let y = y0; y <= y1; y++)
        for (let z = z0; z <= z1; z++) {
          const a = this.map.get(x + ',' + y + ',' + z);
          if (a) for (const i of a) out.add(i);
        }
    return out;
  }

  // Moves one axis at a time and pushes back out of whatever it hits, which
  // keeps the character from tunnelling into a wall at a corner.
  resolveAxis(pos, half, axis, delta) {
    pos[axis] += delta;
    if (delta === 0) return false;
    let hit = false;
    for (const i of this.near(pos[0], pos[1], pos[2], half)) {
      const b = this.boxes[i];
      if (pos[0] + half[0] <= b[0] || pos[0] - half[0] >= b[3]) continue;
      if (pos[1] + half[1] <= b[1] || pos[1] - half[1] >= b[4]) continue;
      if (pos[2] + half[2] <= b[2] || pos[2] - half[2] >= b[5]) continue;
      pos[axis] = delta > 0 ? b[axis] - half[axis] - 1e-3
                            : b[axis + 3] + half[axis] + 1e-3;
      hit = true;
    }
    return hit;
  }
}

// --------------------------------------------------------------------- player

export function createViewer(canvas, sceneData, opts = {}) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = false;

  const scene = new THREE.Scene();
  const L = sceneData.lighting;

  const fogColor = new THREE.Color(L.fogColor[0], L.fogColor[1], L.fogColor[2]);
  scene.background = fogColor;
  // FogEnd defaults to 100000, which would be no fog at all; only honour it
  // when the place actually set something closer.
  if (L.fogEnd < 20000) scene.fog = new THREE.Fog(fogColor, L.fogStart, L.fogEnd);

  const camera = new THREE.PerspectiveCamera(70, 1, 0.5, Math.max(4000, L.fogEnd));

  // Ambient from the Lighting service, plus a sun placed from ClockTime.
  // The engine's lighting is flat: surfaces facing away from the sun stay
  // clearly readable rather than going black, so the ground half of the
  // hemisphere light is kept bright. Without that, interiors like the lobby
  // at the NDS spawn render almost unlit.
  const amb = new THREE.Color(L.ambient[0], L.ambient[1], L.ambient[2]);
  const out = new THREE.Color(L.outdoorAmbient[0], L.outdoorAmbient[1], L.outdoorAmbient[2]);
  const sky = new THREE.HemisphereLight(
    new THREE.Color(Math.min(1, out.r + 0.45), Math.min(1, out.g + 0.45), Math.min(1, out.b + 0.5)),
    new THREE.Color(Math.max(0.42, amb.r), Math.max(0.40, amb.g), Math.max(0.38, amb.b)),
    1.25);
  scene.add(sky);

  const hour = ((L.clockTime % 24) + 24) % 24;
  const sunAngle = ((hour - 6) / 12) * Math.PI;   // 6am on the horizon, noon overhead
  const sun = new THREE.DirectionalLight(0xfff6e8, 1.15 * (L.brightness || 1));
  sun.position.set(Math.cos(sunAngle) * 300, Math.max(0.15, Math.sin(sunAngle)) * 400, 180);
  scene.add(sun);
  // A dim fill from the opposite side, so shaded faces keep their colour.
  const fill = new THREE.DirectionalLight(0xdde6f0, 0.35);
  fill.position.set(-Math.cos(sunAngle) * 300, 120, -180);
  scene.add(fill);
  scene.add(new THREE.AmbientLight(amb, 0.45));

  // ---- build the instanced meshes ----

  const geoms = buildGeometries();

  // Grouped by shape and, for see-through parts, by rounded transparency:
  // instance colour cannot carry per-instance alpha, so each alpha level needs
  // its own mesh. Rounding to 0.1 keeps that to a handful.
  const groups = new Map();
  for (const p of sceneData.parts) {
    const kind = p.kind === 'truss' ? trussKind(p.size) : p.kind;
    const alpha = p.transparency > 0.01 ? Math.min(0.9, Math.round(p.transparency * 10) / 10) : 0;
    const key = kind + '|' + alpha;
    let g = groups.get(key);
    if (!g) { g = { kind, alpha, items: [] }; groups.set(key, g); }
    g.items.push(p);
  }

  const meshes = [];
  const m4 = new THREE.Matrix4();
  const colour = new THREE.Color();
  let drawn = 0;

  for (const g of groups.values()) {
    const geo = geoms[g.kind];
    if (!geo) continue;
    const mat = new THREE.MeshLambertMaterial({
      vertexColors: false,
      transparent: g.alpha > 0,
      opacity: g.alpha > 0 ? 1 - g.alpha : 1,
      side: g.alpha > 0 ? THREE.DoubleSide : THREE.FrontSide,
      depthWrite: g.alpha === 0,
    });
    const mesh = new THREE.InstancedMesh(geo, mat, g.items.length);
    mesh.frustumCulled = false;   // one mesh spans the whole map

    g.items.forEach((p, i) => {
      const r = p.rot, s = p.size;
      // Row-major 3x3 from the file, scaled by the part size, with the
      // translation in the last column. Matrix4.set takes row-major too.
      m4.set(
        r[0] * s[0], r[1] * s[1], r[2] * s[2], p.pos[0],
        r[3] * s[0], r[4] * s[1], r[5] * s[2], p.pos[1],
        r[6] * s[0], r[7] * s[1], r[8] * s[2], p.pos[2],
        0, 0, 0, 1,
      );
      mesh.setMatrixAt(i, m4);
      colour.setRGB(p.color[0] / 255, p.color[1] / 255, p.color[2] / 255, THREE.SRGBColorSpace);
      mesh.setColorAt(i, colour);
      drawn++;
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    scene.add(mesh);
    meshes.push(mesh);
  }

  // ---- movement ----

  const grid = new CollisionGrid(sceneData.parts);
  const spawn = opts.spawn || [0, 20, 0];
  const pos = [spawn[0], spawn[1], spawn[2]];
  const vel = [0, 0, 0];
  let yaw = 0, pitch = 0, onGround = false, flying = !!opts.fly;

  const keys = new Set();
  const state = {
    get position() { return pos.slice(); },
    get flying() { return flying; },
    onGround: false,
    parts: drawn,
    meshes: meshes.length,
    fps: 0,
  };

  function onKey(e, down) {
    const k = e.code;
    if (down && k === 'KeyF') { flying = !flying; vel[0] = vel[1] = vel[2] = 0; }
    if (down && k === 'KeyR') { pos[0] = spawn[0]; pos[1] = spawn[1]; pos[2] = spawn[2]; vel[0] = vel[1] = vel[2] = 0; }
    if (down) keys.add(k); else keys.delete(k);
    if (['KeyW','KeyA','KeyS','KeyD','Space','ShiftLeft','KeyF','KeyR','KeyQ','KeyE'].includes(k)) e.preventDefault();
  }
  const kd = (e) => onKey(e, true), ku = (e) => onKey(e, false);
  window.addEventListener('keydown', kd);
  window.addEventListener('keyup', ku);

  function onMouse(e) {
    if (document.pointerLockElement !== canvas) return;
    yaw -= e.movementX * 0.0022;
    pitch -= e.movementY * 0.0022;
    pitch = Math.max(-Math.PI / 2 + 0.01, Math.min(Math.PI / 2 - 0.01, pitch));
  }
  window.addEventListener('mousemove', onMouse);
  const onClick = () => canvas.requestPointerLock();
  canvas.addEventListener('click', onClick);
  // Releasing the pointer should not leave a key stuck down.
  const onLockChange = () => { if (document.pointerLockElement !== canvas) keys.clear(); };
  document.addEventListener('pointerlockchange', onLockChange);

  function step(dt) {
    const fwd = [-Math.sin(yaw), 0, -Math.cos(yaw)];
    const right = [Math.cos(yaw), 0, -Math.sin(yaw)];
    let mx = 0, mz = 0;
    if (keys.has('KeyW')) mz += 1;
    if (keys.has('KeyS')) mz -= 1;
    if (keys.has('KeyD')) mx += 1;
    if (keys.has('KeyA')) mx -= 1;
    const len = Math.hypot(mx, mz) || 1;
    const speed = (keys.has('ShiftLeft') ? RUN_SPEED : WALK_SPEED) * (flying ? 3 : 1);
    const wish = [
      (fwd[0] * mz + right[0] * mx) / len * speed,
      0,
      (fwd[2] * mz + right[2] * mx) / len * speed,
    ];

    if (flying) {
      // Free camera: no gravity, no collision, vertical on Space / Q / E.
      let up = 0;
      if (keys.has('Space') || keys.has('KeyE')) up += 1;
      if (keys.has('KeyQ')) up -= 1;
      const pitchFwd = [fwd[0] * Math.cos(pitch), Math.sin(pitch), fwd[2] * Math.cos(pitch)];
      pos[0] += (pitchFwd[0] * mz / len * speed + right[0] * mx / len * speed) * dt;
      pos[1] += (pitchFwd[1] * mz / len * speed + up * speed) * dt;
      pos[2] += (pitchFwd[2] * mz / len * speed + right[2] * mx / len * speed) * dt;
      state.onGround = false;
    } else {
      vel[0] = wish[0];
      vel[2] = wish[2];
      vel[1] -= GRAVITY * dt;
      if (vel[1] < -300) vel[1] = -300;

      grid.resolveAxis(pos, BODY_HALF, 0, vel[0] * dt);
      grid.resolveAxis(pos, BODY_HALF, 2, vel[2] * dt);
      const dy = vel[1] * dt;
      const hitY = grid.resolveAxis(pos, BODY_HALF, 1, dy);
      if (hitY) {
        onGround = dy < 0;
        vel[1] = 0;
      } else {
        onGround = false;
      }
      if (onGround && keys.has('Space')) { vel[1] = JUMP_SPEED; onGround = false; }
      state.onGround = onGround;

      // Falling out of the world: back to the spawn, as the engine does.
      if (pos[1] < sceneData.bounds.min[1] - 200) {
        pos[0] = spawn[0]; pos[1] = spawn[1]; pos[2] = spawn[2];
        vel[0] = vel[1] = vel[2] = 0;
      }
    }

    camera.position.set(pos[0], pos[1] + (flying ? 0 : EYE_HEIGHT - BODY_HALF[1]), pos[2]);
    camera.rotation.set(0, 0, 0);
    camera.rotateY(yaw);
    camera.rotateX(pitch);
    // Keep the sun with the camera so distant geometry stays lit the same way.
    sun.position.set(pos[0] + Math.cos(sunAngle) * 300,
                     pos[1] + Math.max(0.15, Math.sin(sunAngle)) * 400,
                     pos[2] + 180);
    sun.target.position.set(pos[0], pos[1], pos[2]);
    sun.target.updateMatrixWorld();
  }

  // ---- loop ----

  let raf = 0, last = 0, acc = 0, frames = 0, running = false;

  function resize() {
    const w = canvas.clientWidth || 1, h = canvas.clientHeight || 1;
    if (canvas.width !== w * renderer.getPixelRatio() || canvas.height !== h * renderer.getPixelRatio()) {
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }
  }

  function frame(t) {
    if (!running) return;
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.05, last ? (t - last) / 1000 : 0.016);
    last = t;
    acc += dt; frames++;
    if (acc >= 0.5) { state.fps = Math.round(frames / acc); acc = 0; frames = 0; }
    resize();
    step(dt);
    renderer.render(scene, camera);
    if (opts.onFrame) opts.onFrame(state);
  }

  return {
    state,
    three: { scene, camera, renderer, sun, meshes },
    setView(y, pitchRad) { yaw = y; pitch = pitchRad; },
    start() { if (!running) { running = true; last = 0; raf = requestAnimationFrame(frame); } },
    stop() { running = false; cancelAnimationFrame(raf); },
    teleport(p) { pos[0] = p[0]; pos[1] = p[1]; pos[2] = p[2]; vel[0] = vel[1] = vel[2] = 0; },
    dispose() {
      this.stop();
      window.removeEventListener('keydown', kd);
      window.removeEventListener('keyup', ku);
      window.removeEventListener('mousemove', onMouse);
      canvas.removeEventListener('click', onClick);
      document.removeEventListener('pointerlockchange', onLockChange);
      for (const m of meshes) { m.geometry.dispose(); m.material.dispose(); }
      for (const g of Object.values(geoms)) g.dispose();
      renderer.dispose();
    },
  };
}
