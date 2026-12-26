'use strict';
// Roblox value types, as plain JS classes. These are what Lua sees behind
// Vector3, CFrame, Color3 and friends.

(function (root, factory) {
  const m = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = m;
  else root.RT = Object.assign(root.RT || {}, m);
})(typeof self !== 'undefined' ? self : this, function () {

class Vector3 {
  constructor(x = 0, y = 0, z = 0) { this.x = +x || 0; this.y = +y || 0; this.z = +z || 0; }
  get X() { return this.x; } get Y() { return this.y; } get Z() { return this.z; }
  get Magnitude() { return Math.hypot(this.x, this.y, this.z); }
  get Unit() { const m = this.Magnitude || 1; return new Vector3(this.x / m, this.y / m, this.z / m); }
  add(o) { return new Vector3(this.x + o.x, this.y + o.y, this.z + o.z); }
  sub(o) { return new Vector3(this.x - o.x, this.y - o.y, this.z - o.z); }
  mul(s) { return typeof s === 'number' ? new Vector3(this.x * s, this.y * s, this.z * s)
                                        : new Vector3(this.x * s.x, this.y * s.y, this.z * s.z); }
  div(s) { return typeof s === 'number' ? new Vector3(this.x / s, this.y / s, this.z / s)
                                        : new Vector3(this.x / s.x, this.y / s.y, this.z / s.z); }
  neg() { return new Vector3(-this.x, -this.y, -this.z); }
  Dot(o) { return this.x * o.x + this.y * o.y + this.z * o.z; }
  Cross(o) {
    return new Vector3(this.y * o.z - this.z * o.y,
                       this.z * o.x - this.x * o.z,
                       this.x * o.y - this.y * o.x);
  }
  Lerp(o, a) { return new Vector3(this.x + (o.x - this.x) * a, this.y + (o.y - this.y) * a, this.z + (o.z - this.z) * a); }
  eq(o) { return o instanceof Vector3 && o.x === this.x && o.y === this.y && o.z === this.z; }
  toString() { return this.x + ', ' + this.y + ', ' + this.z; }
}
Vector3.new = (x, y, z) => new Vector3(x, y, z);

class Vector2 {
  constructor(x = 0, y = 0) { this.x = +x || 0; this.y = +y || 0; }
  get X() { return this.x; } get Y() { return this.y; }
  get Magnitude() { return Math.hypot(this.x, this.y); }
  add(o) { return new Vector2(this.x + o.x, this.y + o.y); }
  sub(o) { return new Vector2(this.x - o.x, this.y - o.y); }
  mul(s) { return typeof s === 'number' ? new Vector2(this.x * s, this.y * s) : new Vector2(this.x * s.x, this.y * s.y); }
  div(s) { return typeof s === 'number' ? new Vector2(this.x / s, this.y / s) : new Vector2(this.x / s.x, this.y / s.y); }
  eq(o) { return o instanceof Vector2 && o.x === this.x && o.y === this.y; }
  toString() { return this.x + ', ' + this.y; }
}
Vector2.new = (x, y) => new Vector2(x, y);

// CFrame: position plus a 3x3 rotation held row-major, the same layout the
// place file stores (Matrix3 is float elt[3][3]).
class CFrame {
  constructor(pos = new Vector3(), rot = [1, 0, 0, 0, 1, 0, 0, 0, 1]) {
    this.p = pos;
    this.r = rot;
  }
  get Position() { return this.p; }
  get p_() { return this.p; }
  get X() { return this.p.x; } get Y() { return this.p.y; } get Z() { return this.p.z; }
  get LookVector() { return new Vector3(-this.r[2], -this.r[5], -this.r[8]); }
  get RightVector() { return new Vector3(this.r[0], this.r[3], this.r[6]); }
  get UpVector() { return new Vector3(this.r[1], this.r[4], this.r[7]); }

  components() {
    const r = this.r;
    return [this.p.x, this.p.y, this.p.z, r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8]];
  }
  // Rotates a direction by this frame's rotation.
  vectorToWorldSpace(v) {
    const r = this.r;
    return new Vector3(r[0] * v.x + r[1] * v.y + r[2] * v.z,
                       r[3] * v.x + r[4] * v.y + r[5] * v.z,
                       r[6] * v.x + r[7] * v.y + r[8] * v.z);
  }
  pointToWorldSpace(v) { return this.vectorToWorldSpace(v).add(this.p); }
  mul(o) {
    if (o instanceof Vector3) return this.pointToWorldSpace(o);
    const a = this.r, b = o.r, out = new Array(9);
    for (let i = 0; i < 3; i++)
      for (let j = 0; j < 3; j++)
        out[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
    return new CFrame(this.pointToWorldSpace(o.p), out);
  }
  add(v) { return new CFrame(this.p.add(v), this.r.slice()); }
  sub(v) { return new CFrame(this.p.sub(v), this.r.slice()); }
  inverse() {
    const r = this.r;
    const t = [r[0], r[3], r[6], r[1], r[4], r[7], r[2], r[5], r[8]];  // rotation is orthonormal
    const p = this.p;
    const np = new Vector3(-(t[0] * p.x + t[1] * p.y + t[2] * p.z),
                           -(t[3] * p.x + t[4] * p.y + t[5] * p.z),
                           -(t[6] * p.x + t[7] * p.y + t[8] * p.z));
    return new CFrame(np, t);
  }
  Lerp(o, a) {
    // Position interpolates; rotation takes the nearer end. Good enough for the
    // tweening scripts tend to do, and avoids a quaternion slerp here.
    return new CFrame(this.p.Lerp(o.p, a), a < 0.5 ? this.r.slice() : o.r.slice());
  }
  toString() { return this.components().join(', '); }

  static new(...a) {
    if (a.length === 0) return new CFrame();
    if (a.length === 1 && a[0] instanceof Vector3) return new CFrame(a[0]);
    if (a.length === 2 && a[0] instanceof Vector3 && a[1] instanceof Vector3) {
      return CFrame.lookAt(a[0], a[1]);
    }
    if (a.length === 3) return new CFrame(new Vector3(a[0], a[1], a[2]));
    if (a.length === 12) {
      return new CFrame(new Vector3(a[0], a[1], a[2]), a.slice(3));
    }
    return new CFrame();
  }
  static lookAt(eye, target) {
    let dir = target.sub(eye);
    if (dir.Magnitude < 1e-6) dir = new Vector3(0, 0, -1);
    const f = dir.Unit;
    let up = new Vector3(0, 1, 0);
    if (Math.abs(f.Dot(up)) > 0.999) up = new Vector3(0, 0, 1);
    const right = f.Cross(up).Unit;
    const realUp = right.Cross(f);
    // Columns are right, up, -look.
    return new CFrame(eye, [right.x, realUp.x, -f.x,
                            right.y, realUp.y, -f.y,
                            right.z, realUp.z, -f.z]);
  }
  static fromEulerAnglesXYZ(rx, ry, rz) {
    const cx = Math.cos(rx), sx = Math.sin(rx);
    const cy = Math.cos(ry), sy = Math.sin(ry);
    const cz = Math.cos(rz), sz = Math.sin(rz);
    return new CFrame(new Vector3(), [
      cy * cz, -cy * sz, sy,
      sx * sy * cz + cx * sz, -sx * sy * sz + cx * cz, -sx * cy,
      -cx * sy * cz + sx * sz, cx * sy * sz + sx * cz, cx * cy,
    ]);
  }
  static Angles(x, y, z) { return CFrame.fromEulerAnglesXYZ(x, y, z); }
}

class Color3 {
  constructor(r = 0, g = 0, b = 0) { this.r = +r || 0; this.g = +g || 0; this.b = +b || 0; }
  get R() { return this.r; } get G() { return this.g; } get B() { return this.b; }
  Lerp(o, a) { return new Color3(this.r + (o.r - this.r) * a, this.g + (o.g - this.g) * a, this.b + (o.b - this.b) * a); }
  eq(o) { return o instanceof Color3 && o.r === this.r && o.g === this.g && o.b === this.b; }
  toHex() {
    const c = (v) => Math.max(0, Math.min(255, Math.round(v * 255)));
    return '#' + [c(this.r), c(this.g), c(this.b)].map(v => v.toString(16).padStart(2, '0')).join('');
  }
  toString() { return this.r + ', ' + this.g + ', ' + this.b; }
  static new(r, g, b) { return new Color3(r, g, b); }
  static fromRGB(r, g, b) { return new Color3((r || 0) / 255, (g || 0) / 255, (b || 0) / 255); }
  static fromHSV(h, s, v) {
    const i = Math.floor(h * 6), f = h * 6 - i;
    const p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
    const tbl = [[v,t,p],[q,v,p],[p,v,t],[p,q,v],[t,p,v],[v,p,q]][i % 6];
    return new Color3(tbl[0], tbl[1], tbl[2]);
  }
}

class UDim {
  constructor(scale = 0, offset = 0) { this.Scale = +scale || 0; this.Offset = Math.round(+offset || 0); }
  toString() { return this.Scale + ', ' + this.Offset; }
  static new(s, o) { return new UDim(s, o); }
}

class UDim2 {
  constructor(xs = 0, xo = 0, ys = 0, yo = 0) {
    this.X = new UDim(xs, xo);
    this.Y = new UDim(ys, yo);
  }
  get Width() { return this.X; } get Height() { return this.Y; }
  add(o) { return new UDim2(this.X.Scale + o.X.Scale, this.X.Offset + o.X.Offset,
                            this.Y.Scale + o.Y.Scale, this.Y.Offset + o.Y.Offset); }
  sub(o) { return new UDim2(this.X.Scale - o.X.Scale, this.X.Offset - o.X.Offset,
                            this.Y.Scale - o.Y.Scale, this.Y.Offset - o.Y.Offset); }
  toString() { return this.X.Scale + ', ' + this.X.Offset + ', ' + this.Y.Scale + ', ' + this.Y.Offset; }
  static new(a, b, c, d) {
    if (a instanceof UDim && b instanceof UDim) return new UDim2(a.Scale, a.Offset, b.Scale, b.Offset);
    return new UDim2(a, b, c, d);
  }
  static fromScale(x, y) { return new UDim2(x, 0, y, 0); }
  static fromOffset(x, y) { return new UDim2(0, x, 0, y); }
}

// The 2014 BrickColor palette, by palette number. Only the entries scripts
// commonly ask for by name are given names; the rest resolve by number and
// fall back to a mid grey.
const BRICK_COLORS = {
  1: ['White', 0.949, 0.953, 0.953], 2: ['Grey', 0.631, 0.647, 0.635],
  3: ['Light yellow', 0.953, 0.812, 0.608], 5: ['Brick yellow', 0.843, 0.772, 0.603],
  6: ['Light green (Mint)', 0.761, 0.854, 0.722], 9: ['Light reddish violet', 0.909, 0.729, 0.784],
  11: ['Pastel Blue', 0.501, 0.733, 0.858], 12: ['Light orange brown', 0.797, 0.517, 0.258],
  18: ['Nougat', 0.8, 0.556, 0.411], 21: ['Bright red', 0.768, 0.156, 0.109],
  22: ['Med. reddish violet', 0.769, 0.439, 0.627], 23: ['Bright blue', 0.050, 0.411, 0.672],
  24: ['Bright yellow', 0.960, 0.803, 0.188], 25: ['Earth orange', 0.384, 0.278, 0.196],
  26: ['Black', 0.105, 0.164, 0.207], 27: ['Dark grey', 0.427, 0.431, 0.423],
  28: ['Dark green', 0.156, 0.498, 0.278], 29: ['Medium green', 0.631, 0.768, 0.549],
  36: ['Light yellow', 0.953, 0.812, 0.608], 37: ['Bright green', 0.294, 0.592, 0.294],
  38: ['Dark orange', 0.627, 0.372, 0.207], 39: ['Light bluish violet', 0.757, 0.792, 0.874],
  40: ['Transparent', 0.925, 0.925, 0.925], 41: ['Tr. Red', 0.804, 0.329, 0.294],
  45: ['Light blue', 0.705, 0.823, 0.892], 101: ['Medium red', 0.859, 0.564, 0.521],
  102: ['Medium blue', 0.431, 0.600, 0.792], 103: ['Light grey', 0.780, 0.756, 0.717],
  104: ['Bright violet', 0.416, 0.196, 0.588], 105: ['Br. yellowish orange', 0.886, 0.607, 0.250],
  106: ['Bright orange', 0.854, 0.521, 0.254], 107: ['Bright bluish green', 0, 0.561, 0.611],
  119: ['Br. yellowish green', 0.643, 0.741, 0.278], 125: ['Light orange', 0.917, 0.722, 0.573],
  135: ['Sand blue', 0.455, 0.525, 0.615], 141: ['Earth green', 0.153, 0.275, 0.179],
  151: ['Sand green', 0.631, 0.701, 0.643], 153: ['Sand red', 0.584, 0.474, 0.466],
  180: ['Curry', 0.839, 0.662, 0.294], 192: ['Reddish brown', 0.411, 0.250, 0.156],
  194: ['Medium stone grey', 0.639, 0.635, 0.647], 199: ['Dark stone grey', 0.388, 0.372, 0.384],
  208: ['Light stone grey', 0.898, 0.894, 0.874], 1001: ['Institutional white', 0.972, 0.972, 0.972],
  1003: ['Really black', 0.066, 0.066, 0.066], 1004: ['Really red', 1, 0, 0],
  1011: ['Navy blue', 0, 0.125, 0.376], 1013: ['Deep blue', 0.129, 0.329, 0.725],
  1018: ['Teal', 0.070, 0.933, 0.831], 1019: ['Cyan', 0.015, 0.686, 0.925],
  1020: ['Lime green', 0, 1, 0], 1021: ['Camo', 0.227, 0.490, 0.082],
  1022: ['Grime', 0.498, 0.556, 0.392], 1023: ['Lavender', 0.549, 0.356, 0.623],
  1026: ['Pastel violet', 0.694, 0.654, 1], 1030: ['Light orange', 1, 0.952, 0.733],
  1032: ['Hot pink', 1, 0, 0.749],
};

class BrickColor {
  constructor(number) {
    const e = BRICK_COLORS[number] || BRICK_COLORS[194];
    this.Number = BRICK_COLORS[number] ? number : 194;
    this.Name = e[0];
    this.Color = new Color3(e[1], e[2], e[3]);
  }
  get r() { return this.Color.r; } get g() { return this.Color.g; } get b() { return this.Color.b; }
  toString() { return this.Name; }
  static new(a) {
    if (typeof a === 'number') return new BrickColor(a);
    if (typeof a === 'string') {
      for (const n of Object.keys(BRICK_COLORS)) if (BRICK_COLORS[n][0] === a) return new BrickColor(+n);
      return new BrickColor(194);
    }
    return new BrickColor(194);
  }
  static palette(n) { return new BrickColor(n); }
  static random() {
    const ks = Object.keys(BRICK_COLORS);
    return new BrickColor(+ks[Math.floor(Math.random() * ks.length)]);
  }
}

// Enums are looked up by name and carry both Name and Value, which is what
// scripts compare against.
class EnumItem {
  constructor(enumName, name, value) { this.EnumType = enumName; this.Name = name; this.Value = value; }
  toString() { return 'Enum.' + this.EnumType + '.' + this.Name; }
}

const ENUM_DEFS = {
  Material: { Plastic: 256, Wood: 512, Slate: 800, Concrete: 816, CorrodedMetal: 1040,
              DiamondPlate: 1056, Foil: 1072, Grass: 1280, Ice: 1536, Marble: 784,
              Granite: 832, Brick: 848, Pebble: 864, Sand: 1296, Fabric: 1312,
              SmoothPlastic: 272, Metal: 1088, WoodPlanks: 528, Cobblestone: 880,
              Air: 1792, Water: 2048, Rock: 896, Glacier: 1552, Snow: 1328,
              Sandstone: 912, Mud: 1344, Basalt: 788, Ground: 832, CrackedLava: 804,
              Neon: 288, Glass: 1568, Asphalt: 1376, LeafyGrass: 1284, Salt: 1392,
              Limestone: 1360, Pavement: 1408 },
  PartType: { Ball: 0, Block: 1, Cylinder: 2 },
  NormalId: { Right: 0, Top: 1, Back: 2, Left: 3, Bottom: 4, Front: 5 },
  Font: { Legacy: 0, Arial: 1, ArialBold: 2, SourceSans: 3, SourceSansBold: 4,
          SourceSansLight: 5, SourceSansItalic: 6, Bodoni: 7, Garamond: 8,
          Cartoon: 9, Code: 10, Highway: 11, SciFi: 12, Arcade: 13, Fantasy: 14,
          Antique: 15, SourceSansSemibold: 16 },
  TextXAlignment: { Left: 0, Center: 2, Right: 1 },
  TextYAlignment: { Top: 0, Center: 1, Bottom: 2 },
  HumanoidStateType: { Running: 8, Jumping: 1, Freefall: 3, Landed: 7, Dead: 15,
                       GettingUp: 0, Seated: 13, PlatformStanding: 14, Physics: 16,
                       Climbing: 12, Swimming: 4, None: 18 },
  KeyCode: {},   // filled below
  UserInputType: { MouseButton1: 0, MouseButton2: 1, MouseButton3: 2, MouseWheel: 3,
                   MouseMovement: 4, Touch: 7, Keyboard: 8, Focus: 9, Gamepad1: 10 },
  UserInputState: { Begin: 0, Change: 1, End: 2, None: 3 },
  SurfaceType: { Smooth: 0, Glue: 1, Weld: 2, Studs: 3, Inlet: 4, Universal: 5,
                 Hinge: 6, Motor: 7, SteppingMotor: 8, SmoothNoOutlines: 10 },
  FormFactor: { Symmetric: 0, Brick: 1, Plate: 2, Custom: 3 },
  CameraType: { Fixed: 0, Attach: 1, Watch: 2, Track: 3, Follow: 4, Custom: 5, Scriptable: 6 },
  EasingStyle: { Linear: 0, Sine: 1, Back: 2, Quad: 3, Quart: 4, Quint: 5, Bounce: 6, Elastic: 7 },
  EasingDirection: { In: 0, Out: 1, InOut: 2 },
  SortOrder: { Name: 0, Custom: 1, LayoutOrder: 2 },
  ZIndexBehavior: { Global: 0, Sibling: 1 },
  ScaleType: { Stretch: 0, Slice: 1, Tile: 2, Fit: 3, Crop: 4 },
  ChatStyle: { Classic: 0, Bubble: 1, ClassicAndBubble: 2 },
  HumanoidRigType: { R6: 0, R15: 1 },
  HumanoidDisplayDistanceType: { Viewer: 0, Subject: 1, None: 2 },
  CoreGuiType: { PlayerList: 0, Health: 1, Backpack: 2, Chat: 3, All: 4 },
  ThumbnailSize: { Size48x48: 0, Size180x180: 1, Size420x420: 2 },
  ThumbnailType: { HeadShot: 0, AvatarBust: 1, AvatarThumbnail: 2 },
  ProductPurchaseDecision: { NotProcessedYet: 0, PurchaseGranted: 1 },
  AnimationPriority: { Idle: 0, Movement: 1, Action: 2, Core: 1000 },
  PlaybackState: { Begin: 0, Playing: 2, Completed: 4, Cancelled: 3, Paused: 1 },
  RaycastFilterType: { Exclude: 0, Include: 1 },
  TeleportState: { RequestedFromServer: 0, Started: 1, InProgress: 2, Failed: 3 },
  DevComputerMovementMode: { UserChoice: 0, KeyboardMouse: 1, ClickToMove: 2 },
  Platform: { Windows: 0, OSX: 1, IOS: 2, Android: 3, XBoxOne: 4, None: 19 },
};
// A-Z, 0-9 and the common control keys, with the values Roblox uses.
for (let c = 97; c <= 122; c++) ENUM_DEFS.KeyCode[String.fromCharCode(c - 32)] = c;
for (let d = 48; d <= 57; d++) ENUM_DEFS.KeyCode['' + (d - 48)] = d;
Object.assign(ENUM_DEFS.KeyCode, {
  // Gamepad buttons, with the values the engine uses. Scripts routinely use
  // these as table keys, so a missing one is a hard error rather than a
  // silently unhandled input.
  ButtonX: 1000, ButtonY: 1001, ButtonA: 1002, ButtonB: 1003,
  ButtonR1: 1004, ButtonL1: 1005, ButtonR2: 1006, ButtonL2: 1007,
  ButtonR3: 1008, ButtonL3: 1009, ButtonStart: 1010, ButtonSelect: 1011,
  DPadLeft: 1012, DPadRight: 1013, DPadUp: 1014, DPadDown: 1015,
  Thumbstick1: 1016, Thumbstick2: 1017,
  Space: 32, Return: 13, Escape: 27, Tab: 9, Backspace: 8, LeftShift: 304,
  RightShift: 303, LeftControl: 306, RightControl: 305, LeftAlt: 308, RightAlt: 307,
  Up: 273, Down: 274, Right: 275, Left: 276,
  F1: 282, F2: 283, F3: 284, F4: 285, F5: 286, F6: 287,
});

const Enum = {};
for (const [ename, items] of Object.entries(ENUM_DEFS)) {
  const holder = { __enumName: ename, __items: {} };
  for (const [iname, val] of Object.entries(items)) {
    const item = new EnumItem(ename, iname, val);
    holder[iname] = item;
    holder.__items[val] = item;
  }
  holder.GetEnumItems = () => Object.values(items).map(v => holder.__items[v]);
  Enum[ename] = holder;
}
// Resolves a stored numeric enum value back to its item, for properties read
// out of the place file.
function enumItem(enumName, value) {
  const h = Enum[enumName];
  if (!h) return value;
  return h.__items[value] || new EnumItem(enumName, 'Unknown', value);
}

class Ray {
  constructor(origin, direction) { this.Origin = origin; this.Direction = direction; }
  toString() { return this.Origin + ' -> ' + this.Direction; }
  static new(o, d) { return new Ray(o, d); }
}

return { Vector3, Vector2, CFrame, Color3, UDim, UDim2, BrickColor, BRICK_COLORS,
         Enum, EnumItem, enumItem, Ray };
});
