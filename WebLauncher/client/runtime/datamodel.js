'use strict';
// The live instance tree scripts act on, and the renderer draws from.
//
// Built from a parsed .rbxl, then mutated at runtime by Lua. Anything that
// changes a part's appearance marks it dirty so the renderer can update just
// that instance instead of rebuilding.

(function (root, factory) {
  const m = factory(typeof require === 'function' ? require('./types.js') : root.RT);
  if (typeof module !== 'undefined' && module.exports) module.exports = m;
  else root.RT = Object.assign(root.RT || {}, m);
})(typeof self !== 'undefined' ? self : this, function (T) {

const { Vector3, Vector2, CFrame, Color3, UDim2, BrickColor, Enum, enumItem } = T;

// ------------------------------------------------------------------- signals

class Connection {
  constructor(signal, fn) { this.signal = signal; this.fn = fn; this.connected = true; }
  Disconnect() {
    if (!this.connected) return;
    this.connected = false;
    const i = this.signal.handlers.indexOf(this);
    if (i >= 0) this.signal.handlers.splice(i, 1);
  }
}

class Signal {
  constructor(name) { this.name = name; this.handlers = []; this.waiters = []; }
  Connect(fn) { const c = new Connection(this, fn); this.handlers.push(c); return c; }
  Fire(...args) {
    // Copy first: a handler may disconnect itself or others.
    for (const c of this.handlers.slice()) {
      if (!c.connected) continue;
      try { c.fn(...args); } catch (e) { Signal.onError && Signal.onError(e, this.name); }
    }
    if (this.waiters.length) {
      const w = this.waiters.splice(0, this.waiters.length);
      for (const fn of w) { try { fn(...args); } catch (e) { Signal.onError && Signal.onError(e, this.name); } }
    }
  }
  // The Lua side registers a one-shot resumer here for :Wait().
  WaitFor(fn) { this.waiters.push(fn); }
}
Signal.onError = null;

// -------------------------------------------------------------- class tree

// Parent class for every class the runtime knows. Used by IsA and to decide
// defaults. Anything not listed is treated as a plain Instance.
const PARENT = {
  PVInstance: 'Instance', BasePart: 'PVInstance', FormFactorPart: 'BasePart',
  Part: 'FormFactorPart', WedgePart: 'FormFactorPart', CornerWedgePart: 'BasePart',
  TrussPart: 'BasePart', Seat: 'Part', SpawnLocation: 'Part', VehicleSeat: 'BasePart',
  MeshPart: 'BasePart', UnionOperation: 'BasePart', Terrain: 'BasePart',
  Model: 'PVInstance', Workspace: 'Model', Folder: 'Instance', Configuration: 'Instance',

  LuaSourceContainer: 'Instance', BaseScript: 'LuaSourceContainer',
  Script: 'BaseScript', LocalScript: 'BaseScript', ModuleScript: 'LuaSourceContainer',

  GuiBase: 'Instance', GuiBase2d: 'GuiBase', GuiObject: 'GuiBase2d',
  Frame: 'GuiObject', GuiButton: 'GuiObject', TextButton: 'GuiButton',
  ImageButton: 'GuiButton', GuiLabel: 'GuiObject', TextLabel: 'GuiLabel',
  ImageLabel: 'GuiLabel', TextBox: 'GuiObject', ScrollingFrame: 'GuiObject',
  LayerCollector: 'GuiBase2d', ScreenGui: 'LayerCollector', BillboardGui: 'LayerCollector',
  SurfaceGui: 'LayerCollector', GuiMain: 'ScreenGui',
  UIBase: 'Instance', UILayout: 'UIBase', UIListLayout: 'UILayout',
  UIGridLayout: 'UILayout', UIPadding: 'UIBase', UICorner: 'UIBase',

  ValueBase: 'Instance', IntValue: 'ValueBase', NumberValue: 'ValueBase',
  StringValue: 'ValueBase', BoolValue: 'ValueBase', ObjectValue: 'ValueBase',
  Vector3Value: 'ValueBase', CFrameValue: 'ValueBase', Color3Value: 'ValueBase',
  BrickColorValue: 'ValueBase', RayValue: 'ValueBase',

  BackpackItem: 'Instance', Tool: 'BackpackItem', HopperBin: 'BackpackItem',
  Humanoid: 'Instance', Player: 'Instance', Camera: 'Instance',
  JointInstance: 'Instance', Weld: 'JointInstance', Motor: 'JointInstance',
  Motor6D: 'Motor', Snap: 'JointInstance', Rotate: 'JointInstance',
  DataModelMesh: 'Instance', SpecialMesh: 'DataModelMesh', BlockMesh: 'DataModelMesh',
  CylinderMesh: 'DataModelMesh', FileMesh: 'DataModelMesh',
  FaceInstance: 'Instance', Decal: 'FaceInstance', Texture: 'Decal',
  Sound: 'Instance', Attachment: 'Instance', Accoutrement: 'Instance', Hat: 'Accoutrement',
  BodyMover: 'Instance', BodyVelocity: 'BodyMover', BodyPosition: 'BodyMover',
  BodyGyro: 'BodyMover', BodyForce: 'BodyMover',
  ClickDetector: 'Instance', Explosion: 'Instance', Fire: 'Instance', Smoke: 'Instance',
  Sparkles: 'Instance', ForceField: 'Instance', SelectionBox: 'Instance',
  CharacterAppearance: 'Instance', CharacterMesh: 'CharacterAppearance',
  Shirt: 'CharacterAppearance', Pants: 'CharacterAppearance',

  Instance_: 'Instance',
};
// Services all derive from Instance; listing them keeps IsA("Instance") true.
const SERVICES = [
  'Workspace', 'Players', 'Lighting', 'ReplicatedStorage', 'ReplicatedFirst',
  'ServerStorage', 'ServerScriptService', 'StarterGui', 'StarterPack',
  'StarterPlayer', 'RunService', 'Debris', 'UserInputService', 'TweenService',
  'SoundService', 'HttpService', 'Chat', 'TeleportService', 'CollectionService',
  'InsertService', 'MarketplaceService', 'PathfindingService', 'ContextActionService',
  'TestService', 'LocalizationService', 'PhysicsService', 'GamePassService',
  'ContentProvider', 'GuiService', 'ScriptContext', 'Teams', 'BadgeService',
  'PointsService', 'AssetService', 'DataStoreService', 'LogService', 'StarterPlayerScripts',
  'StarterCharacterScripts', 'Backpack', 'PlayerGui', 'PlayerScripts',
];
for (const s of SERVICES) if (!PARENT[s]) PARENT[s] = 'Instance';

function isA(className, target) {
  let c = className;
  let guard = 0;
  while (c && guard++ < 40) {
    if (c === target) return true;
    c = PARENT[c];
  }
  return target === 'Instance';
}

// ------------------------------------------------------------------ defaults

const BASEPART_DEFAULTS = () => ({
  Name: 'Part', Anchored: false, CanCollide: true, Transparency: 0, Reflectance: 0,
  CFrame: new CFrame(), Size: new Vector3(4, 1, 2), Color: new Color3(0.639, 0.635, 0.647),
  Material: Enum.Material.Plastic, Locked: false, Massless: false,
  Velocity: new Vector3(), RotVelocity: new Vector3(),
  TopSurface: Enum.SurfaceType.Studs, BottomSurface: Enum.SurfaceType.Inlet,
  LeftSurface: Enum.SurfaceType.Smooth, RightSurface: Enum.SurfaceType.Smooth,
  FrontSurface: Enum.SurfaceType.Smooth, BackSurface: Enum.SurfaceType.Smooth,
});

const GUI_DEFAULTS = () => ({
  Name: 'Frame', Visible: true, Position: new UDim2(0, 0, 0, 0),
  Size: new UDim2(0, 100, 0, 100), AnchorPoint: new Vector2(0, 0),
  BackgroundColor3: new Color3(1, 1, 1), BackgroundTransparency: 0,
  BorderColor3: new Color3(0.105, 0.164, 0.207), BorderSizePixel: 1,
  ZIndex: 1, Rotation: 0, ClipsDescendants: false, Active: false, Selectable: false,
  LayoutOrder: 0,
});
const TEXT_DEFAULTS = () => ({
  Text: 'Label', TextColor3: new Color3(0.105, 0.164, 0.207),
  TextTransparency: 0, TextScaled: false, TextSize: 14, TextWrapped: false,
  Font: Enum.Font.Legacy, TextXAlignment: Enum.TextXAlignment.Center,
  TextYAlignment: Enum.TextYAlignment.Center, TextStrokeTransparency: 1,
  TextStrokeColor3: new Color3(0, 0, 0),
});

function defaultsFor(className) {
  const d = { Name: className, Archivable: true };
  if (isA(className, 'BasePart')) Object.assign(d, BASEPART_DEFAULTS(), { Name: className });
  if (className === 'Part' || className === 'SpawnLocation' || className === 'Seat') {
    d.Shape = Enum.PartType.Block;
  }
  if (isA(className, 'GuiObject')) Object.assign(d, GUI_DEFAULTS(), { Name: className });
  if (isA(className, 'TextLabel') || isA(className, 'TextButton') || isA(className, 'TextBox')) {
    Object.assign(d, TEXT_DEFAULTS(), { Text: className });
  }
  if (isA(className, 'ImageLabel') || isA(className, 'ImageButton')) {
    Object.assign(d, { Image: '', ImageColor3: new Color3(1, 1, 1), ImageTransparency: 0,
                       ScaleType: Enum.ScaleType.Stretch });
  }
  if (className === 'ScreenGui' || className === 'GuiMain') {
    Object.assign(d, { Enabled: true, DisplayOrder: 0, ResetOnSpawn: true });
  }
  if (className === 'Humanoid') {
    Object.assign(d, {
      Name: 'Humanoid', Health: 100, MaxHealth: 100, WalkSpeed: 16, JumpPower: 50,
      HipHeight: 0, Sit: false, Jump: false, PlatformStand: false,
      DisplayDistanceType: 0, NameDisplayDistance: 100, HealthDisplayDistance: 100,
      AutoRotate: true, WalkToPoint: new Vector3(), MoveDirection: new Vector3(),
    });
  }
  if (isA(className, 'ValueBase')) {
    const v = { IntValue: 0, NumberValue: 0, StringValue: '', BoolValue: false,
                ObjectValue: null, Vector3Value: new Vector3(),
                CFrameValue: new CFrame(), Color3Value: new Color3(),
                BrickColorValue: BrickColor.new(194) };
    d.Value = className in v ? v[className] : 0;
  }
  if (className === 'Script' || className === 'LocalScript') {
    Object.assign(d, { Source: '', Disabled: false, LinkedSource: '' });
  }
  if (className === 'ModuleScript') d.Source = '';
  if (className === 'Tool') {
    Object.assign(d, { Name: 'Tool', RequiresHandle: true, CanBeDropped: true,
                       Enabled: true, Grip: new CFrame(), ToolTip: '' });
  }
  if (className === 'Sound') {
    Object.assign(d, { SoundId: '', Volume: 0.5, Pitch: 1, Looped: false,
                       Playing: false, PlayOnRemove: false, TimePosition: 0 });
  }
  if (className === 'Decal' || className === 'Texture') {
    Object.assign(d, { Texture: '', Transparency: 0, Face: Enum.NormalId.Front,
                       Color3: new Color3(1, 1, 1) });
  }
  if (isA(className, 'DataModelMesh')) {
    Object.assign(d, { Scale: new Vector3(1, 1, 1), Offset: new Vector3(),
                       VertexColor: new Vector3(1, 1, 1) });
    if (className === 'SpecialMesh') { d.MeshType = 5; d.MeshId = ''; d.TextureId = ''; }
  }
  if (className === 'Lighting') {
    Object.assign(d, { Ambient: new Color3(0, 0, 0), OutdoorAmbient: new Color3(0.5, 0.5, 0.5),
                       Brightness: 1, FogColor: new Color3(0.75, 0.75, 0.75),
                       FogStart: 0, FogEnd: 100000, TimeOfDay: '14:00:00',
                       ClockTime: 14, GlobalShadows: true, Outlines: false,
                       GeographicLatitude: 41.7333 });
  }
  if (className === 'Camera') {
    Object.assign(d, { CFrame: new CFrame(), Focus: new CFrame(), FieldOfView: 70,
                       CameraType: Enum.CameraType.Custom });
  }
  if (className === 'Player') {
    Object.assign(d, { Name: 'Player', UserId: 1, Character: null, TeamColor: BrickColor.new(194),
                       Neutral: true, CameraMode: 0, CharacterAppearanceId: 0,
                       AccountAge: 365, DisplayName: 'Player' });
  }
  return d;
}

// Which enum a numeric property belongs to, for values loaded from a file.
const PROP_ENUM = {
  Material: 'Material', Shape: 'PartType', shape: 'PartType', Face: 'NormalId',
  Font: 'Font', TextXAlignment: 'TextXAlignment', TextYAlignment: 'TextYAlignment',
  TopSurface: 'SurfaceType', BottomSurface: 'SurfaceType', LeftSurface: 'SurfaceType',
  RightSurface: 'SurfaceType', FrontSurface: 'SurfaceType', BackSurface: 'SurfaceType',
  CameraType: 'CameraType', ScaleType: 'ScaleType',
};

// Names the file uses that scripts know by another name, plus the lowercase
// spellings that were still valid in this era and appear throughout 2014 code
// (player.userId, part.brickColor, humanoid.health and so on).
const ALIASES = {
  size: 'Size', shape: 'Shape', Color3uint8: 'Color', formFactorRaw: 'FormFactor',
  archivable: 'Archivable',
  userId: 'UserId', className: 'ClassName', name: 'Name', parent: 'Parent',
  brickColor: 'BrickColor', position: 'Position', cFrame: 'CFrame',
  transparency: 'Transparency', reflectance: 'Reflectance', anchored: 'Anchored',
  canCollide: 'CanCollide', velocity: 'Velocity', rotVelocity: 'RotVelocity',
  formFactor: 'FormFactor', character: 'Character', health: 'Health',
  maxHealth: 'MaxHealth', walkSpeed: 'WalkSpeed', jump: 'Jump', sit: 'Sit',
  value: 'Value', text: 'Text', visible: 'Visible', enabled: 'Enabled',
  disabled: 'Disabled', source: 'Source', material: 'Material',
  backgroundColor3: 'BackgroundColor3', textColor3: 'TextColor3',
  imageColor3: 'ImageColor3', zIndex: 'ZIndex', teamColor: 'TeamColor',
  neutral: 'Neutral', loop: 'Looped', looped: 'Looped', volume: 'Volume',
  pitch: 'Pitch', soundId: 'SoundId', texture: 'Texture', face: 'Face',
  scale: 'Scale', offset: 'Offset', meshType: 'MeshType', meshId: 'MeshId',
};

// Changing any of these means the renderer has to update that instance.
const VISUAL_PROPS = new Set(['CFrame', 'Size', 'Color', 'BrickColor', 'Transparency',
                              'Material', 'Reflectance', 'Shape', 'Position', 'Orientation']);

// ------------------------------------------------------------------ Instance

let nextId = 1;

class Inst {
  constructor(className, dm) {
    this.ClassName = className;
    this.id = nextId++;
    this.props = defaultsFor(className);
    this.children = [];
    this.parent = null;
    this.dm = dm || null;
    this.destroyed = false;
    this._signals = Object.create(null);
    // Set by the renderer when this instance owns an instanced-mesh slot.
    this.slot = null;
  }

  // --- signals, created on demand ---
  signal(name) {
    let s = this._signals[name];
    if (!s) { s = this._signals[name] = new Signal(this.ClassName + '.' + name); }
    return s;
  }
  get Changed() { return this.signal('Changed'); }
  get ChildAdded() { return this.signal('ChildAdded'); }
  get ChildRemoved() { return this.signal('ChildRemoved'); }
  get AncestryChanged() { return this.signal('AncestryChanged'); }
  hasSignal(name) { return !!this._signals[name]; }

  // --- properties ---
  canon(name) { return ALIASES[name] || name; }

  get(name) {
    name = this.canon(name);
    if (name === 'Parent') return this.parent;
    if (name === 'ClassName') return this.ClassName;
    if (name === 'Position' && isA(this.ClassName, 'BasePart')) return this.props.CFrame.p;
    if (name === 'BrickColor' && isA(this.ClassName, 'BasePart')) {
      const c = this.props.Color;
      const bc = BrickColor.new(194);
      bc.Color = c; bc.Name = 'Custom';
      return bc;
    }
    if (name === 'Value' && this.ClassName === 'ObjectValue') return this.props.Value || null;
    return this.props[name];
  }

  set(name, value, quiet) {
    name = this.canon(name);
    if (name === 'Parent') { this.setParent(value); return; }
    if (name === 'Position' && isA(this.ClassName, 'BasePart')) {
      const cf = this.props.CFrame;
      this.props.CFrame = new CFrame(value, cf.r.slice());
      this.touch('CFrame', quiet);
      return;
    }
    if (name === 'BrickColor' && isA(this.ClassName, 'BasePart')) {
      this.props.Color = value && value.Color ? value.Color : new Color3(0.6, 0.6, 0.6);
      this.touch('Color', quiet);
      return;
    }
    const old = this.props[name];
    if (old === value) return;
    this.props[name] = value;
    this.touch(name, quiet);
  }

  touch(name, quiet) {
    if (this.dm && VISUAL_PROPS.has(name)) this.dm.markDirty(this);
    if (quiet) return;
    if (this._signals.Changed) this._signals.Changed.Fire(name);
    const ps = this._signals['prop:' + name];
    if (ps) ps.Fire(this.get(name));
  }

  get Name() { return this.props.Name; }
  set Name(v) { this.set('Name', v); }
  get Parent() { return this.parent; }
  set Parent(v) { this.setParent(v); }

  // --- tree ---
  setParent(p) {
    if (p === this.parent) return;
    if (p === this) return;
    // Refuse a cycle: a node cannot become its own descendant's child.
    for (let n = p; n; n = n.parent) if (n === this) return;

    const old = this.parent;
    if (old) {
      const i = old.children.indexOf(this);
      if (i >= 0) old.children.splice(i, 1);
      if (old._signals.ChildRemoved) old._signals.ChildRemoved.Fire(this);
    }
    this.parent = p || null;
    if (p) {
      p.children.push(this);
      if (!this.dm) this.dm = p.dm;
      if (p._signals.ChildAdded) p._signals.ChildAdded.Fire(this);
    }
    if (this._signals.Changed) this._signals.Changed.Fire('Parent');
    this.fireAncestry(this, p);
    if (this.dm) this.dm.onParentChanged(this, old, p);
  }

  fireAncestry(child, parent) {
    if (this._signals.AncestryChanged) this._signals.AncestryChanged.Fire(child, parent);
    for (const c of this.children) c.fireAncestry(child, parent);
  }

  FindFirstChild(name, recursive) {
    for (const c of this.children) if (c.props.Name === name) return c;
    if (recursive) {
      for (const c of this.children) { const r = c.FindFirstChild(name, true); if (r) return r; }
    }
    return null;
  }
  FindFirstChildOfClass(cls) {
    for (const c of this.children) if (c.ClassName === cls) return c;
    return null;
  }
  FindFirstChildWhichIsA(cls) {
    for (const c of this.children) if (isA(c.ClassName, cls)) return c;
    return null;
  }
  FindFirstAncestor(name) {
    for (let n = this.parent; n; n = n.parent) if (n.props.Name === name) return n;
    return null;
  }
  FindFirstAncestorOfClass(cls) {
    for (let n = this.parent; n; n = n.parent) if (n.ClassName === cls) return n;
    return null;
  }
  GetChildren() { return this.children.slice(); }
  GetDescendants() {
    const out = [];
    const walk = (n) => { for (const c of n.children) { out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  IsA(cls) { return isA(this.ClassName, cls); }
  IsDescendantOf(other) {
    for (let n = this.parent; n; n = n.parent) if (n === other) return true;
    return false;
  }
  GetFullName() {
    const parts = [];
    for (let n = this; n && n !== this.dm?.root; n = n.parent) parts.unshift(n.props.Name);
    return parts.join('.');
  }
  ClearAllChildren() { for (const c of this.children.slice()) c.Destroy(); }

  Destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const c of this.children.slice()) c.Destroy();
    this.setParent(null);
    if (this.dm) this.dm.onDestroyed(this);
    for (const k of Object.keys(this._signals)) {
      this._signals[k].handlers.length = 0;
      this._signals[k].waiters.length = 0;
    }
  }

  Clone() {
    if (this.props.Archivable === false) return null;
    const copy = new Inst(this.ClassName, this.dm);
    for (const [k, v] of Object.entries(this.props)) {
      copy.props[k] = cloneValue(v);
    }
    for (const c of this.children) {
      const cc = c.Clone();
      if (cc) cc.setParent(copy);
    }
    return copy;
  }

  toString() { return this.props.Name; }
}

function cloneValue(v) {
  if (v instanceof Vector3) return new Vector3(v.x, v.y, v.z);
  if (v instanceof Vector2) return new Vector2(v.x, v.y);
  if (v instanceof CFrame) return new CFrame(new Vector3(v.p.x, v.p.y, v.p.z), v.r.slice());
  if (v instanceof Color3) return new Color3(v.r, v.g, v.b);
  if (v instanceof UDim2) return new UDim2(v.X.Scale, v.X.Offset, v.Y.Scale, v.Y.Offset);
  // Instances referenced by a property are shared, not deep-copied, which is
  // what the engine does for ObjectValue and friends.
  return v;
}

// ----------------------------------------------------------------- DataModel

class DataModel {
  constructor() {
    this.root = new Inst('DataModel', this);
    this.root.props.Name = 'Game';
    this.root.dm = this;
    this.services = new Map();
    this.dirty = new Set();
    this.destroyedSignal = new Signal('InstanceRemoving');
    this.descendantAdded = new Signal('DescendantAdded');
  }

  GetService(name) {
    let s = this.services.get(name);
    if (s) return s;
    s = this.root.FindFirstChild(name) || this.root.children.find(c => c.ClassName === name);
    if (!s) {
      s = new Inst(name, this);
      s.props.Name = name === 'Workspace' ? 'Workspace' : name;
      s.setParent(this.root);
    }
    this.services.set(name, s);
    return s;
  }

  markDirty(inst) { this.dirty.add(inst); }
  takeDirty() { const d = this.dirty; this.dirty = new Set(); return d; }

  onParentChanged(inst, oldParent, newParent) {
    if (newParent) this.descendantAdded.Fire(inst);
    // Leaving the tree hides it; entering shows it again.
    if (this.onVisibilityChanged) this.onVisibilityChanged(inst, !!newParent);
    this.markDirty(inst);
  }
  onDestroyed(inst) {
    this.destroyedSignal.Fire(inst);
    if (this.onInstanceDestroyed) this.onInstanceDestroyed(inst);
  }

  get Workspace() { return this.GetService('Workspace'); }
}

// ------------------------------------------------- building from a place file

// Converts one parsed property into its runtime value.
function convertProp(name, p, refs) {
  switch (p.kind) {
    case 'string': return typeof p.value === 'string' ? p.value : T_bytesToText(p.value);
    case 'bool': return !!p.value;
    case 'int': case 'float': case 'double': return p.value;
    case 'color3': return new Color3(p.value[0], p.value[1], p.value[2]);
    case 'color3uint8': return new Color3(p.value[0] / 255, p.value[1] / 255, p.value[2] / 255);
    case 'vector3': return new Vector3(p.value[0], p.value[1], p.value[2]);
    case 'vector2': return new Vector2(p.value[0], p.value[1]);
    case 'vector3int16': return new Vector3(p.value[0], p.value[1], p.value[2]);
    case 'cframe': {
      const rot = rotationRowMajor(p.value.rotation);
      return new CFrame(new Vector3(p.value.position[0], p.value.position[1], p.value.position[2]), rot);
    }
    case 'udim2': return new UDim2(p.value[0], p.value[1], p.value[2], p.value[3]);
    case 'udim': return new T.UDim(p.value[0], p.value[1]);
    case 'brickcolor': return BrickColor.new(p.value);
    case 'enum': {
      const en = PROP_ENUM[name];
      return en ? enumItem(en, p.value) : p.value;
    }
    case 'ref': return { __ref: p.value };
    default: return p.value;
  }
}

let rotationRowMajor = null;   // injected, so this file does not depend on scene.js
let T_bytesToText = (b) => (typeof b === 'string' ? b : new TextDecoder().decode(b));

// Builds a DataModel from a document parsed by lib/rbxl.js.
function fromDocument(doc, helpers) {
  rotationRowMajor = helpers.rotationOf;
  if (helpers.bytesToText) T_bytesToText = helpers.bytesToText;

  const dm = new DataModel();
  const byRef = new Map();

  // Pass 1: every instance, with converted properties.
  for (const src of doc.instances.values()) {
    const inst = new Inst(src.className, dm);
    for (const [pname, p] of Object.entries(src.props)) {
      const canon = ALIASES[pname] || pname;
      // Keep Color3uint8 from being overwritten by an older BrickColor value.
      if (canon === 'Color' && pname === 'BrickColor' && src.props.Color3uint8) continue;
      try { inst.props[canon] = convertProp(canon, p, byRef); }
      catch (e) { /* a property that will not convert is simply left at its default */ }
    }
    if (!inst.props.Name) inst.props.Name = src.className;
    byRef.set(src.ref, inst);
    inst.srcRef = src.ref;
  }

  // Pass 2: parenting, mirroring the file's tree.
  for (const src of doc.instances.values()) {
    const inst = byRef.get(src.ref);
    const parent = src.parent ? byRef.get(src.parent.ref) : null;
    if (parent) { parent.children.push(inst); inst.parent = parent; }
  }

  // Pass 3: resolve reference properties now that every instance exists.
  for (const inst of byRef.values()) {
    for (const [k, v] of Object.entries(inst.props)) {
      if (v && typeof v === 'object' && '__ref' in v) {
        inst.props[k] = v.__ref === -1 ? null : (byRef.get(v.__ref) || null);
      }
    }
  }

  // Roots become services under the DataModel.
  for (const src of doc.roots) {
    const inst = byRef.get(src.ref);
    if (!inst) continue;
    inst.parent = dm.root;
    dm.root.children.push(inst);
    dm.services.set(inst.ClassName, inst);
    if (inst.ClassName === 'Workspace') inst.props.Name = 'Workspace';
  }

  // Services scripts expect, created if the file did not carry them.
  for (const s of ['Workspace', 'Players', 'Lighting', 'ReplicatedStorage',
                   'ReplicatedFirst', 'StarterGui', 'StarterPack', 'StarterPlayer',
                   'RunService', 'Debris', 'UserInputService', 'SoundService',
                   'TweenService', 'HttpService', 'CollectionService', 'Chat',
                   'ServerScriptService', 'ServerStorage', 'TestService']) {
    dm.GetService(s);
  }
  return { dm, byRef };
}

return { Inst, DataModel, Signal, Connection, isA, PARENT, fromDocument,
         defaultsFor, ALIASES, VISUAL_PROPS, PROP_ENUM, cloneValue };
});
