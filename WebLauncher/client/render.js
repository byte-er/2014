'use strict';
// Draws the live datamodel, and owns the local character.
//
// Geometry comes from the engine's own definitions, the same ones WebLauncher's
// viewer uses. The difference here is that the tree is live: scripts move,
// recolour, create and destroy parts, so every BasePart holds a slot in an
// instanced mesh and only the parts marked dirty are rewritten each frame.

(function (root, factory) {
  const m = factory(root.THREE, root.RT);
  root.RT = Object.assign(root.RT || {}, m);
})(typeof self !== 'undefined' ? self : this, function (THREE, RT) {

const { Vector3, CFrame, Color3, Inst, isA } = RT;

const GRAVITY = 196.2, EYE = 1.5, BODY = [1.5, 3, 1.5];
const SPARE_SLOTS = 1024;   // room for parts scripts create at runtime

// --------------------------------------------------------------- geometry

function polyGeometry(verts, tris) {
  const pos = [];
  for (const t of tris) for (const vi of t) pos.push(verts[vi][0], verts[vi][1], verts[vi][2]);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}
// Vertices from BulletWedgeShapeWrapper: vertical face on +Z.
function wedgeGeometry() {
  const A=[-.5,-.5,-.5],B=[.5,-.5,-.5],C=[.5,-.5,.5],D=[-.5,-.5,.5],E=[-.5,.5,.5],F=[.5,.5,.5];
  return polyGeometry([A,B,C,D,E,F],
    [[0,1,2],[0,2,3],[3,2,5],[3,5,4],[4,5,1],[4,1,0],[0,3,4],[1,5,2]]);
}
// BulletCornerWedgeShapeWrapper: apex above the +X/-Z corner.
function cornerWedgeGeometry() {
  const A=[-.5,-.5,-.5],B=[.5,-.5,-.5],C=[.5,-.5,.5],D=[-.5,-.5,.5],P=[.5,.5,-.5];
  return polyGeometry([A,B,C,D,P],
    [[0,1,2],[0,2,3],[0,4,1],[1,4,2],[0,3,4],[3,2,4]]);
}
function mergeBoxes(boxes) {
  const geos = boxes.map(([cx,cy,cz,sx,sy,sz]) => {
    const g = new THREE.BoxGeometry(sx,sy,sz); g.translate(cx,cy,cz); return g;
  });
  let total = 0; for (const g of geos) total += g.attributes.position.count;
  const pos = new Float32Array(total*3), nor = new Float32Array(total*3), idx = [];
  let vo = 0;
  for (const g of geos) {
    pos.set(g.attributes.position.array, vo*3);
    nor.set(g.attributes.normal.array, vo*3);
    for (const i of g.index.array) idx.push(i + vo);
    vo += g.attributes.position.count; g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos,3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor,3));
  out.setIndex(idx);
  return out;
}
function trussGeometry(axis) {
  const t=0.14,o=0.43,boxes=[];
  const rail=(a,b)=> axis==='y'?[a,0,b,t,1,t] : axis==='x'?[0,a,b,1,t,t] : [a,b,0,t,t,1];
  for (const a of [-o,o]) for (const b of [-o,o]) boxes.push(rail(a,b));
  for (let i=-1;i<=1;i++){ const p=i*0.4;
    if(axis==='y'){boxes.push([0,p,-o,2*o,t,t],[0,p,o,2*o,t,t],[-o,p,0,t,t,2*o],[o,p,0,t,t,2*o]);}
    else if(axis==='x'){boxes.push([p,0,-o,t,2*o,t],[p,0,o,t,2*o,t],[p,-o,0,t,t,2*o],[p,o,0,t,t,2*o]);}
    else {boxes.push([0,-o,p,2*o,t,t],[0,o,p,2*o,t,t],[-o,0,p,t,2*o,t],[o,0,p,t,2*o,t]);}
  }
  return mergeBoxes(boxes);
}
function buildGeometries() {
  const cylX = new THREE.CylinderGeometry(0.5,0.5,1,20,1); cylX.rotateZ(Math.PI/2);
  return {
    block: new THREE.BoxGeometry(1,1,1),
    ball: new THREE.SphereGeometry(0.5,14,10),
    cylinder: cylX,
    'cylinder-mesh': new THREE.CylinderGeometry(0.5,0.5,1,20,1),
    wedge: wedgeGeometry(),
    cornerwedge: cornerWedgeGeometry(),
    'truss-x': trussGeometry('x'), 'truss-y': trussGeometry('y'), 'truss-z': trussGeometry('z'),
  };
}

// Which shape an instance draws with, including the mesh children that
// override it.
function kindOf(inst) {
  for (const c of inst.children) {
    if (c.ClassName === 'CylinderMesh') return 'cylinder-mesh';
    if (c.ClassName === 'BlockMesh') return 'block';
    if (c.ClassName === 'SpecialMesh') {
      const t = c.props.MeshType;
      const n = (t && t.Value !== undefined) ? t.Value : t;
      if (n === 3 || n === 0) return 'ball';
      if (n === 4) return 'cylinder-mesh';
      if (n === 2 || n === 10) return 'wedge';
      if (n === 6) return 'block';
    }
  }
  switch (inst.ClassName) {
    case 'WedgePart': return 'wedge';
    case 'CornerWedgePart': return 'cornerwedge';
    case 'TrussPart': {
      const s = inst.props.Size;
      const m = Math.max(s.x, s.y, s.z);
      return m === s.x ? 'truss-x' : m === s.y ? 'truss-y' : 'truss-z';
    }
  }
  const sh = inst.props.Shape;
  const v = sh && sh.Value !== undefined ? sh.Value : sh;
  if (v === 0) return 'ball';
  if (v === 2) return 'cylinder';
  return 'block';
}

function meshScale(inst) {
  for (const c of inst.children) {
    if ((c.ClassName === 'CylinderMesh' || c.ClassName === 'BlockMesh' ||
         c.ClassName === 'SpecialMesh') && c.props.Scale) return c.props.Scale;
  }
  return null;
}

// ------------------------------------------------------------- collision

class Grid {
  constructor(cell = 24) { this.cell = cell; this.map = new Map(); this.big = []; this.boxes = new Map(); }
  key(x, y, z) { return x + ',' + y + ',' + z; }
  boundsOf(inst) {
    const r = inst.props.CFrame.r, p = inst.props.CFrame.p, s = inst.props.Size;
    const ex = (Math.abs(r[0])*s.x + Math.abs(r[1])*s.y + Math.abs(r[2])*s.z)/2;
    const ey = (Math.abs(r[3])*s.x + Math.abs(r[4])*s.y + Math.abs(r[5])*s.z)/2;
    const ez = (Math.abs(r[6])*s.x + Math.abs(r[7])*s.y + Math.abs(r[8])*s.z)/2;
    return [p.x-ex, p.y-ey, p.z-ez, p.x+ex, p.y+ey, p.z+ez];
  }
  add(inst) {
    if (inst.props.CanCollide === false) return;
    const box = this.boundsOf(inst);
    this.boxes.set(inst, box);
    const c = this.cell;
    const x0=Math.floor(box[0]/c), x1=Math.floor(box[3]/c);
    const y0=Math.floor(box[1]/c), y1=Math.floor(box[4]/c);
    const z0=Math.floor(box[2]/c), z1=Math.floor(box[5]/c);
    if ((x1-x0+1)*(y1-y0+1)*(z1-z0+1) > 512) { this.big.push(inst); return; }
    const cells = [];
    for (let x=x0;x<=x1;x++) for (let y=y0;y<=y1;y++) for (let z=z0;z<=z1;z++) {
      const k = this.key(x,y,z);
      let a = this.map.get(k); if (!a) { a = []; this.map.set(k, a); }
      a.push(inst); cells.push(k);
    }
    inst.__cells = cells;
  }
  remove(inst) {
    this.boxes.delete(inst);
    const i = this.big.indexOf(inst); if (i >= 0) this.big.splice(i, 1);
    if (inst.__cells) {
      for (const k of inst.__cells) {
        const a = this.map.get(k); if (!a) continue;
        const j = a.indexOf(inst); if (j >= 0) a.splice(j, 1);
      }
      inst.__cells = null;
    }
  }
  update(inst) { this.remove(inst); this.add(inst); }
  near(pos, half) {
    const c = this.cell, out = new Set(this.big);
    const x0=Math.floor((pos[0]-half[0])/c), x1=Math.floor((pos[0]+half[0])/c);
    const y0=Math.floor((pos[1]-half[1])/c), y1=Math.floor((pos[1]+half[1])/c);
    const z0=Math.floor((pos[2]-half[2])/c), z1=Math.floor((pos[2]+half[2])/c);
    for (let x=x0;x<=x1;x++) for (let y=y0;y<=y1;y++) for (let z=z0;z<=z1;z++) {
      const a = this.map.get(this.key(x,y,z));
      if (a) for (const i of a) out.add(i);
    }
    return out;
  }
  resolve(pos, half, axis, delta, hitList) {
    pos[axis] += delta;
    if (delta === 0) return false;
    let hit = false;
    for (const inst of this.near(pos, half)) {
      const b = this.boxes.get(inst); if (!b) continue;
      if (pos[0]+half[0] <= b[0] || pos[0]-half[0] >= b[3]) continue;
      if (pos[1]+half[1] <= b[1] || pos[1]-half[1] >= b[4]) continue;
      if (pos[2]+half[2] <= b[2] || pos[2]-half[2] >= b[5]) continue;
      pos[axis] = delta > 0 ? b[axis]-half[axis]-1e-3 : b[axis+3]+half[axis]+1e-3;
      hit = true;
      if (hitList) hitList.push(inst);
    }
    return hit;
  }
}

// ---------------------------------------------------------------- client

function createClient(canvas, dm, opts = {}) {
  const out = opts.output || (() => {});
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));

  const scene = new THREE.Scene();
  const lighting = dm.GetService('Lighting');
  const fogC = lighting.props.FogColor || new Color3(0.75, 0.8, 0.85);
  const fogColor = new THREE.Color(fogC.r, fogC.g, fogC.b);
  scene.background = fogColor;
  const fogEnd = lighting.props.FogEnd ?? 100000;
  if (fogEnd < 20000) scene.fog = new THREE.Fog(fogColor, lighting.props.FogStart || 0, fogEnd);

  const camera = new THREE.PerspectiveCamera(70, 1, 0.5, Math.max(4000, Math.min(fogEnd, 12000)));

  const amb = lighting.props.Ambient || new Color3(0, 0, 0);
  const outA = lighting.props.OutdoorAmbient || new Color3(0.5, 0.5, 0.5);
  scene.add(new THREE.HemisphereLight(
    new THREE.Color(Math.min(1, outA.r+0.45), Math.min(1, outA.g+0.45), Math.min(1, outA.b+0.5)),
    new THREE.Color(Math.max(0.42, amb.r), Math.max(0.40, amb.g), Math.max(0.38, amb.b)), 1.25));
  const hour = ((lighting.props.ClockTime ?? 14) % 24 + 24) % 24;
  const sunAngle = ((hour - 6) / 12) * Math.PI;
  const sun = new THREE.DirectionalLight(0xfff6e8, 1.15 * (lighting.props.Brightness ?? 1));
  scene.add(sun);
  const fill = new THREE.DirectionalLight(0xdde6f0, 0.35);
  scene.add(fill);
  scene.add(new THREE.AmbientLight(new THREE.Color(amb.r, amb.g, amb.b), 0.45));

  // ---- instanced meshes, one per shape, with a per-instance alpha ----

  const geoms = buildGeometries();
  const groups = new Map();   // kind -> { mesh, alphaAttr, free: [], next }

  // Collect the parts present at load so each mesh can be sized once.
  const initial = [];
  const walk = (n) => {
    for (const c of n.children) {
      if (isA(c.ClassName, 'BasePart') && c.ClassName !== 'Terrain') initial.push(c);
      walk(c);
    }
  };
  walk(dm.root);

  const counts = {};
  for (const p of initial) { const k = kindOf(p); counts[k] = (counts[k] || 0) + 1; }

  // Opacity has to vary per instance, which instanceColor cannot carry, so an
  // instanced float attribute is added and folded into the material's alpha.
  function makeMaterial() {
    const mat = new THREE.MeshLambertMaterial({ transparent: true, side: THREE.DoubleSide });
    mat.onBeforeCompile = (shader) => {
      shader.vertexShader = 'attribute float aAlpha;\nvarying float vAlpha;\n' +
        shader.vertexShader.replace('void main() {', 'void main() {\n  vAlpha = aAlpha;');
      shader.fragmentShader = 'varying float vAlpha;\n' +
        shader.fragmentShader.replace(
          '#include <opaque_fragment>',
          'diffuseColor.a *= vAlpha;\n#include <opaque_fragment>');
    };
    return mat;
  }

  for (const [kind, n] of Object.entries(counts)) {
    const cap = n + SPARE_SLOTS;
    const mesh = new THREE.InstancedMesh(geoms[kind], makeMaterial(), cap);
    mesh.frustumCulled = false;
    mesh.count = cap;
    const alpha = new THREE.InstancedBufferAttribute(new Float32Array(cap), 1);
    mesh.geometry.setAttribute('aAlpha', alpha);
    // Everything starts hidden; occupied slots are filled in below.
    const zero = new THREE.Matrix4().makeScale(0, 0, 0);
    for (let i = 0; i < cap; i++) mesh.setMatrixAt(i, zero);
    scene.add(mesh);
    groups.set(kind, { mesh, alpha, next: 0, free: [], cap });
  }
  // Shapes with no parts at load still need a mesh for runtime creation.
  for (const kind of Object.keys(geoms)) {
    if (groups.has(kind)) continue;
    const mesh = new THREE.InstancedMesh(geoms[kind], makeMaterial(), SPARE_SLOTS);
    mesh.frustumCulled = false;
    const alpha = new THREE.InstancedBufferAttribute(new Float32Array(SPARE_SLOTS), 1);
    mesh.geometry.setAttribute('aAlpha', alpha);
    const zero = new THREE.Matrix4().makeScale(0, 0, 0);
    for (let i = 0; i < SPARE_SLOTS; i++) mesh.setMatrixAt(i, zero);
    scene.add(mesh);
    groups.set(kind, { mesh, alpha, next: 0, free: [], cap: SPARE_SLOTS });
  }

  const grid = new Grid();
  let hideLocalCharacter = false;
  const m4 = new THREE.Matrix4();
  const col = new THREE.Color();
  const HIDDEN = new THREE.Matrix4().makeScale(0, 0, 0);

  function allocate(inst) {
    const kind = kindOf(inst);
    const g = groups.get(kind);
    if (!g) return null;
    let idx;
    if (g.free.length) idx = g.free.pop();
    else if (g.next < g.cap) idx = g.next++;
    else return null;                      // out of room; drawn next reload
    inst.slot = { kind, idx };
    return inst.slot;
  }

  function release(inst) {
    if (!inst.slot) return;
    const g = groups.get(inst.slot.kind);
    if (g) {
      g.mesh.setMatrixAt(inst.slot.idx, HIDDEN);
      g.mesh.instanceMatrix.needsUpdate = true;
      g.free.push(inst.slot.idx);
    }
    inst.slot = null;
  }

  // Writes one instance's transform, colour and alpha into its slot.
  function write(inst) {
    const visible = inst.parent && !inst.destroyed && isInWorld(inst);
    if (!visible) { if (inst.slot) release(inst); return; }

    // Its shape may have changed (a mesh child added, Shape set).
    const kind = kindOf(inst);
    if (inst.slot && inst.slot.kind !== kind) release(inst);
    if (!inst.slot && !allocate(inst)) return;

    const g = groups.get(inst.slot.kind);
    const cf = inst.props.CFrame, s = inst.props.Size;
    const r = cf.r;
    const ms = meshScale(inst);
    const sx = s.x * (ms ? ms.x : 1), sy = s.y * (ms ? ms.y : 1), sz = s.z * (ms ? ms.z : 1);
    m4.set(r[0]*sx, r[1]*sy, r[2]*sz, cf.p.x,
           r[3]*sx, r[4]*sy, r[5]*sz, cf.p.y,
           r[6]*sx, r[7]*sy, r[8]*sz, cf.p.z,
           0, 0, 0, 1);
    g.mesh.setMatrixAt(inst.slot.idx, m4);
    const c = inst.props.Color || new Color3(0.64, 0.64, 0.65);
    col.setRGB(c.r, c.g, c.b, THREE.SRGBColorSpace);
    g.mesh.setColorAt(inst.slot.idx, col);
    let a = 1 - Math.max(0, Math.min(1, inst.props.Transparency || 0));
    if (inst.__localChar && hideLocalCharacter) a = 0;
    g.alpha.array[inst.slot.idx] = a;
    g.mesh.instanceMatrix.needsUpdate = true;
    if (g.mesh.instanceColor) g.mesh.instanceColor.needsUpdate = true;
    g.alpha.needsUpdate = true;
    grid.update(inst);
  }

  function isInWorld(inst) {
    for (let n = inst; n; n = n.parent) if (n === dm.root) return true;
    return false;
  }

  for (const p of initial) { write(p); }

  // New parts and destroyed ones come through the datamodel's hooks.
  dm.onVisibilityChanged = (inst) => {
    if (isA(inst.ClassName, 'BasePart')) dm.markDirty(inst);
  };
  dm.onInstanceDestroyed = (inst) => {
    if (inst.slot) release(inst);
    grid.remove(inst);
  };

  // ------------------------------------------------------------ character

  // A real R6 character in the datamodel, so scripts can find and act on it.
  function buildCharacter(name) {
    const model = new Inst('Model', dm);
    model.props.Name = name || 'Player';
    const mk = (cls, nm, size, color) => {
      const p = new Inst(cls, dm);
      p.props.Name = nm;
      p.props.Size = size;
      p.props.Color = color;
      p.props.CanCollide = false;
      p.props.Anchored = false;
      p.setParent(model);
      return p;
    };
    const skin = new Color3(0.94, 0.8, 0.33);
    const shirt = new Color3(0.05, 0.41, 0.67);
    const pants = new Color3(0.16, 0.5, 0.28);
    const root = mk('Part', 'HumanoidRootPart', new Vector3(2, 2, 1), skin);
    root.props.Transparency = 1;
    mk('Part', 'Head', new Vector3(2, 1, 1), skin);
    mk('Part', 'Torso', new Vector3(2, 2, 1), shirt);
    mk('Part', 'Left Arm', new Vector3(1, 2, 1), skin);
    mk('Part', 'Right Arm', new Vector3(1, 2, 1), skin);
    mk('Part', 'Left Leg', new Vector3(1, 2, 1), pants);
    mk('Part', 'Right Leg', new Vector3(1, 2, 1), pants);
    const hum = new Inst('Humanoid', dm);
    hum.props.Name = 'Humanoid';
    hum.setParent(model);
    model.props.PrimaryPart = root;
    return { model, root, hum };
  }

  const spawnPoint = findSpawn();
  function findSpawn() {
    const spawns = [];
    for (const i of allParts()) if (i.ClassName === 'SpawnLocation') spawns.push(i);
    if (spawns.length) {
      const s = spawns[Math.floor(Math.random() * spawns.length)];
      return [s.props.CFrame.p.x, s.props.CFrame.p.y + s.props.Size.y * 0.5 + 4, s.props.CFrame.p.z];
    }
    const parts = initial.filter(p => (p.props.Transparency || 0) < 1);
    if (!parts.length) return [0, 10, 0];
    const med = (f) => { const a = parts.map(f).sort((x, y) => x - y); return a[a.length >> 1]; };
    const cx = med(p => p.props.CFrame.p.x), cz = med(p => p.props.CFrame.p.z);
    let top = -Infinity;
    for (const p of parts) {
      const h = Math.max(p.props.Size.x, p.props.Size.z) * 0.5;
      if (Math.abs(p.props.CFrame.p.x - cx) > h || Math.abs(p.props.CFrame.p.z - cz) > h) continue;
      const t = p.props.CFrame.p.y + p.props.Size.y * 0.5;
      if (t > top) top = t;
    }
    if (!isFinite(top)) top = med(p => p.props.CFrame.p.y);
    return [cx, top + 6, cz];
  }
  function* allParts() {
    const stack = [dm.root];
    while (stack.length) {
      const n = stack.pop();
      for (const c of n.children) { if (isA(c.ClassName, 'BasePart')) yield c; stack.push(c); }
    }
  }

  const char = buildCharacter(opts.playerName);
  for (const c of char.model.children) if (isA(c.ClassName, 'BasePart')) c.__localChar = true;
  const pos = spawnPoint.slice();
  const vel = [0, 0, 0];
  let yaw = 0, pitch = 0, onGround = false, flying = false, dead = false;
  let zoom = 12;                 // studs behind the head; 0 is first person
  const ZOOM_MIN = 0, ZOOM_MAX = 40, FIRST_PERSON_AT = 1.5;
  const keys = new Set();

  char.model.setParent(dm.GetService('Workspace'));

  // Places the character's limbs around the root position.
  function poseCharacter(t) {
    const p = pos;
    const r = [Math.cos(yaw), 0, -Math.sin(yaw), 0, 1, 0, Math.sin(yaw), 0, Math.cos(yaw)];
    const place = (part, ox, oy, oz) => {
      const wx = r[0]*ox + r[1]*oy + r[2]*oz;
      const wy = r[3]*ox + r[4]*oy + r[5]*oz;
      const wz = r[6]*ox + r[7]*oy + r[8]*oz;
      part.set('CFrame', new CFrame(new Vector3(p[0]+wx, p[1]+wy, p[2]+wz), r.slice()), true);
      dm.markDirty(part);
    };
    const moving = Math.hypot(vel[0], vel[2]) > 0.5 && onGround;
    const swing = moving ? Math.sin(t * 9) * 0.6 : 0;
    place(char.root, 0, 0, 0);
    const byName = (n) => char.model.FindFirstChild(n);
    place(byName('Torso'), 0, 0, 0);
    place(byName('Head'), 0, 1.5, 0);
    place(byName('Left Arm'), -1.5, 0, swing);
    place(byName('Right Arm'), 1.5, 0, -swing);
    place(byName('Left Leg'), -0.5, -2, -swing);
    place(byName('Right Leg'), 0.5, -2, swing);
  }

  // ------------------------------------------------------------- input

  function onKey(e, down) {
    const k = e.code;
    if (opts.isTyping && opts.isTyping()) return;
    if (down && k === 'KeyF' && opts.allowFly !== false) { flying = !flying; vel[0]=vel[1]=vel[2]=0; }
    if (down && k === 'KeyR') respawn();
    if (down) keys.add(k); else keys.delete(k);
    if (['KeyW','KeyA','KeyS','KeyD','Space','ShiftLeft','KeyF','KeyR','KeyQ','KeyE'].includes(k)) e.preventDefault();
    if (opts.onInput) opts.onInput(k, down);
  }
  const kd = (e) => onKey(e, true), ku = (e) => onKey(e, false);
  window.addEventListener('keydown', kd);
  window.addEventListener('keyup', ku);

  function onMouse(e) {
    if (document.pointerLockElement !== canvas) return;
    yaw -= e.movementX * 0.0022;
    pitch = Math.max(-1.55, Math.min(1.55, pitch - e.movementY * 0.0022));
  }
  window.addEventListener('mousemove', onMouse);
  const onClick = () => { if (opts.wantPointerLock !== false) canvas.requestPointerLock(); };
  canvas.addEventListener('click', onClick);
  const onLock = () => { if (document.pointerLockElement !== canvas) keys.clear(); };
  document.addEventListener('pointerlockchange', onLock);

  const onWheel = (e) => {
    if (!opts.allowZoom && opts.allowZoom !== undefined) return;
    e.preventDefault();
    zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, zoom + Math.sign(e.deltaY) * 1.5));
  };
  canvas.addEventListener('wheel', onWheel, { passive: false });

  function respawn() {
    const s = findSpawn();
    pos[0]=s[0]; pos[1]=s[1]; pos[2]=s[2];
    vel[0]=vel[1]=vel[2]=0;
    dead = false;
    char.hum.set('Health', char.hum.props.MaxHealth || 100);
    char.hum.__dead = false;
    if (opts.onRespawn) opts.onRespawn(char);
  }

  // ------------------------------------------------------------- stepping

  let elapsed = 0;
  const touchBuf = [];

  function step(dt) {
    elapsed += dt;

    // Humanoid drives the movement numbers, so scripts changing WalkSpeed work.
    const hum = char.hum;
    const health = hum.props.Health ?? 100;
    if (health <= 0 && !dead) {
      dead = true;
      hum.signal('Died').Fire();
      setTimeout(respawn, 2000);
    }
    const walkSpeed = dead ? 0 : (hum.props.WalkSpeed ?? 16);
    const jumpPower = hum.props.JumpPower ?? 50;

    const fwd = [-Math.sin(yaw), 0, -Math.cos(yaw)];
    const right = [Math.cos(yaw), 0, -Math.sin(yaw)];
    let mx = 0, mz = 0;
    if (keys.has('KeyW')) mz += 1;
    if (keys.has('KeyS')) mz -= 1;
    if (keys.has('KeyD')) mx += 1;
    if (keys.has('KeyA')) mx -= 1;
    const len = Math.hypot(mx, mz) || 1;
    const speed = walkSpeed * (keys.has('ShiftLeft') ? 1.6 : 1) * (flying ? 4 : 1);

    if (flying) {
      let up = 0;
      if (keys.has('Space') || keys.has('KeyE')) up += 1;
      if (keys.has('KeyQ')) up -= 1;
      const pf = [fwd[0]*Math.cos(pitch), Math.sin(pitch), fwd[2]*Math.cos(pitch)];
      pos[0] += (pf[0]*mz/len*speed + right[0]*mx/len*speed) * dt;
      pos[1] += (pf[1]*mz/len*speed + up*speed) * dt;
      pos[2] += (pf[2]*mz/len*speed + right[2]*mx/len*speed) * dt;
      onGround = false;
    } else {
      vel[0] = (fwd[0]*mz + right[0]*mx) / len * speed;
      vel[2] = (fwd[2]*mz + right[2]*mx) / len * speed;
      vel[1] = Math.max(-300, vel[1] - GRAVITY * dt);

      touchBuf.length = 0;
      grid.resolve(pos, BODY, 0, vel[0]*dt, touchBuf);
      grid.resolve(pos, BODY, 2, vel[2]*dt, touchBuf);
      const dy = vel[1]*dt;
      const hitY = grid.resolve(pos, BODY, 1, dy, touchBuf);
      if (hitY) { onGround = dy < 0; vel[1] = 0; } else onGround = false;
      if (onGround && keys.has('Space') && !dead) { vel[1] = jumpPower; onGround = false; hum.signal('Jumping').Fire(true); }
      hum.props.MoveDirection = new Vector3(vel[0], 0, vel[2]);

      // Fire Touched on whatever the body ran into, which is what most
      // obstacle and killbrick scripts listen for.
      for (const inst of touchBuf) {
        if (inst.hasSignal('Touched')) {
          inst.signal('Touched').Fire(char.model.FindFirstChild('Torso') || char.root);
        }
      }
      if (pos[1] < -500) respawn();
    }

    poseCharacter(elapsed);

    // Apply whatever scripts changed this frame.
    const dirty = dm.takeDirty();
    for (const inst of dirty) {
      if (isA(inst.ClassName, 'BasePart') && inst.ClassName !== 'Terrain') write(inst);
    }

    const eyeY = pos[1] + (flying ? 0 : EYE);
    const firstPerson = flying || zoom <= FIRST_PERSON_AT;
    if (firstPerson !== hideLocalCharacter) {
      hideLocalCharacter = firstPerson;
      for (const c of char.model.children) if (c.__localChar) dm.markDirty(c);
    }

    camera.rotation.set(0, 0, 0);
    camera.rotateY(yaw);
    camera.rotateX(pitch);
    if (firstPerson) {
      camera.position.set(pos[0], eyeY, pos[2]);
    } else {
      // Walk backwards from the head until something solid is in the way.
      const dir = [Math.sin(yaw) * Math.cos(pitch), -Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)];
      let d = zoom;
      const probe = [0, 0, 0];
      const half = [0.6, 0.6, 0.6];
      for (let t = 1; t <= 8; t++) {
        const dist = zoom * (t / 8);
        probe[0] = pos[0] + dir[0] * dist;
        probe[1] = eyeY + dir[1] * dist;
        probe[2] = pos[2] + dir[2] * dist;
        let blocked = false;
        for (const inst of grid.near(probe, half)) {
          if (inst.__localChar) continue;
          const b = grid.boxes.get(inst); if (!b) continue;
          if (probe[0]+half[0] <= b[0] || probe[0]-half[0] >= b[3]) continue;
          if (probe[1]+half[1] <= b[1] || probe[1]-half[1] >= b[4]) continue;
          if (probe[2]+half[2] <= b[2] || probe[2]-half[2] >= b[5]) continue;
          blocked = true; break;
        }
        if (blocked) { d = Math.max(0.5, zoom * ((t - 1) / 8)); break; }
      }
      camera.position.set(pos[0] + dir[0] * d, eyeY + dir[1] * d, pos[2] + dir[2] * d);
    }
    sun.position.set(pos[0] + Math.cos(sunAngle)*300, pos[1] + Math.max(0.15, Math.sin(sunAngle))*400, pos[2] + 180);
    sun.target.position.set(pos[0], pos[1], pos[2]);
    sun.target.updateMatrixWorld();
    fill.position.set(pos[0] - Math.cos(sunAngle)*300, pos[1] + 120, pos[2] - 180);
    fill.target.position.set(pos[0], pos[1], pos[2]);
    fill.target.updateMatrixWorld();

    // Keep the Workspace camera in step for scripts that read it.
    const cam = dm.GetService('Workspace').FindFirstChild('Camera');
    if (cam) cam.props.CFrame = new CFrame(new Vector3(pos[0], eyeY, pos[2]));
  }

  function resize() {
    const w = canvas.clientWidth || 1, h = canvas.clientHeight || 1;
    const pr = renderer.getPixelRatio();
    if (canvas.width !== Math.floor(w*pr) || canvas.height !== Math.floor(h*pr)) {
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }
  }

  function render() { resize(); renderer.render(scene, camera); }

  return {
    scene, camera, renderer, character: char, grid,
    step, render, respawn,
    get position() { return pos.slice(); },
    get onGround() { return onGround; },
    get flying() { return flying; },
    get zoom() { return zoom; },
    setZoom(z) { zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, z)); },
    get partCount() { return initial.length; },
    get meshCount() { return groups.size; },
    setView(y, p) { yaw = y; pitch = p; },
    teleport(p) { pos[0]=p[0]; pos[1]=p[1]; pos[2]=p[2]; vel[0]=vel[1]=vel[2]=0; },
    dispose() {
      window.removeEventListener('keydown', kd);
      window.removeEventListener('keyup', ku);
      window.removeEventListener('mousemove', onMouse);
      canvas.removeEventListener('click', onClick);
      canvas.removeEventListener('wheel', onWheel);
      document.removeEventListener('pointerlockchange', onLock);
      for (const g of groups.values()) { g.mesh.geometry.dispose(); g.mesh.material.dispose(); }
      renderer.dispose();
    },
  };
}

return { createClient, kindOf, buildGeometries };
});
