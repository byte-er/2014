'use strict';
// Binds the datamodel into a Lua VM (fengari, Lua 5.3).
//
// Instances are Lua tables carrying the JS object under a light-userdata key
// that Lua code cannot name, with one shared metatable doing __index and
// __newindex. Each instance gets exactly one table, cached, so `a == b` is
// true for the same instance. Value types get their own metatables with __eq,
// __add and so on.
//
// Scripts each run in their own coroutine. wait(), Signal:Wait() and friends
// yield; the scheduler resumes them.

(function (root, factory) {
  const m = factory(typeof require === 'function' ? require('./types.js') : root.RT,
                    typeof require === 'function' ? require('./datamodel.js') : root.RT);
  if (typeof module !== 'undefined' && module.exports) module.exports = m;
  else root.RT = Object.assign(root.RT || {}, m);
})(typeof self !== 'undefined' ? self : this, function (T, DM) {

const { Vector3, Vector2, CFrame, Color3, UDim, UDim2, BrickColor, Enum, EnumItem, Ray } = T;
const { Inst, Signal, isA } = DM;

function createLuaRuntime(opts) {
  const F = (typeof window !== 'undefined' ? window.fengari : null) || opts.fengari;
  if (!F) throw new Error('fengari is not loaded');
  const { lua, lauxlib, lualib, to_luastring, to_jsstring } = F;

  const dm = opts.dm;
  const output = opts.output || ((kind, text) => console.log(kind, text));

  const L = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(L);

  // Keys only this module holds, so Lua cannot rawget its way to the payload.
  const OBJ = {};        // instance tables
  const VAL = {};        // value-type tables

  const S = to_luastring;
  const js = (i) => to_jsstring(i);

  // ------------------------------------------------------------- scheduler

  const scheduler = {
    clock: 0,
    threads: [],          // { ref, resumeAt, args, name }
    pending: [],
  };

  // Keeps a Lua thread alive in the registry while it is suspended.
  function refThread(th) {
    lua.lua_pushthread(th);
    lua.lua_xmove(th, L, 1);
    return lauxlib.luaL_ref(L, lua.LUA_REGISTRYINDEX);
  }
  function threadFromRef(ref) {
    lua.lua_rawgeti(L, lua.LUA_REGISTRYINDEX, ref);
    const th = lua.lua_tothread(L, -1);
    lua.lua_pop(L, 1);
    return th;
  }
  function unref(ref) { lauxlib.luaL_unref(L, lua.LUA_REGISTRYINDEX, ref); }

  // Resumes a thread with the given JS values, reporting any error.
  function resume(ref, args, name) {
    const th = threadFromRef(ref);
    if (!th) return;
    for (const a of (args || [])) pushValue(th, a);
    const status = lua.lua_resume(th, L, (args || []).length);
    if (status === lua.LUA_OK) {
      unref(ref);                                  // finished
    } else if (status === lua.LUA_YIELD) {
      // The yielding primitive registered how it wants to be woken.
      // Nothing to do here.
    } else {
      const err = lua.lua_tostring(th, -1);
      output('error', (name || 'script') + ': ' + (err ? js(err) : 'unknown error'));
      unref(ref);
    }
  }

  // Yields the current thread and schedules it to resume after `seconds`.
  function yieldFor(th, seconds, nresults) {
    const ref = refThread(th);
    scheduler.threads.push({ ref, resumeAt: scheduler.clock + Math.max(0, seconds || 0) });
    return lua.lua_yield(th, nresults || 0);
  }

  // Yields until a signal fires; the signal's arguments come back from yield.
  function yieldForSignal(th, signal) {
    const ref = refThread(th);
    signal.WaitFor((...args) => {
      scheduler.pending.push({ ref, args });
    });
    return lua.lua_yield(th, 0);
  }

  scheduler.step = function (dt) {
    scheduler.clock += dt;
    // Signal wakeups first, then timed ones.
    if (scheduler.pending.length) {
      const due = scheduler.pending.splice(0, scheduler.pending.length);
      for (const d of due) resume(d.ref, d.args, d.name);
    }
    if (!scheduler.threads.length) return;
    const ready = [];
    const keep = [];
    for (const t of scheduler.threads) {
      if (t.resumeAt <= scheduler.clock) ready.push(t); else keep.push(t);
    }
    scheduler.threads = keep;
    for (const t of ready) resume(t.ref, [scheduler.clock - t.resumeAt, scheduler.clock], t.name);
  };

  // ----------------------------------------------------------- value push

  const instCache = new Map();   // Inst -> registry ref of its Lua table
  const valueMeta = {};          // type name -> registry ref of its metatable
  const signalCache = new Map();

  function pushNumber(st, v) {
    if (Number.isInteger(v) && Math.abs(v) < 2 ** 53) lua.lua_pushinteger(st, v);
    else lua.lua_pushnumber(st, v);
  }

  function pushValue(st, v) {
    if (v === null || v === undefined) { lua.lua_pushnil(st); return; }
    switch (typeof v) {
      case 'boolean': lua.lua_pushboolean(st, v); return;
      case 'number': pushNumber(st, v); return;
      case 'string': lua.lua_pushstring(st, S(v)); return;
      case 'function': lua.lua_pushjsfunction(st, v); return;
    }
    if (v instanceof Inst) { pushInstance(st, v); return; }
    if (v instanceof Signal) { pushSignal(st, v); return; }
    if (v instanceof Vector3) { pushTyped(st, v, 'Vector3'); return; }
    if (v instanceof Vector2) { pushTyped(st, v, 'Vector2'); return; }
    if (v instanceof CFrame) { pushTyped(st, v, 'CFrame'); return; }
    if (v instanceof Color3) { pushTyped(st, v, 'Color3'); return; }
    if (v instanceof UDim2) { pushTyped(st, v, 'UDim2'); return; }
    if (v instanceof UDim) { pushTyped(st, v, 'UDim'); return; }
    if (v instanceof BrickColor) { pushTyped(st, v, 'BrickColor'); return; }
    if (v instanceof EnumItem) { pushTyped(st, v, 'EnumItem'); return; }
    if (v instanceof Ray) { pushTyped(st, v, 'Ray'); return; }
    if (v && v.__enumName) { pushTyped(st, v, 'Enum'); return; }
    if (v && v.__isConnection) { pushTyped(st, v, 'Connection'); return; }
    if (v && v.__native) { pushNative(st, v); return; }
    if (Array.isArray(v)) {
      lua.lua_createtable(st, v.length, 0);
      v.forEach((item, i) => { pushValue(st, item); lua.lua_rawseti(st, -2, i + 1); });
      return;
    }
    if (typeof v === 'object') {
      // A plain table of values, e.g. the result of a service call.
      lua.lua_createtable(st, 0, Object.keys(v).length);
      for (const [k, val] of Object.entries(v)) {
        pushValue(st, val);
        lua.lua_setfield(st, -2, S(k));
      }
      return;
    }
    lua.lua_pushnil(st);
  }

  // A plain object of callable members, for the service handles that are not
  // Instances (a DataStore, a Tween). Members are assumed to be called with a
  // colon, so the first argument is skipped.
  function pushNative(st, obj) {
    const entries = Object.entries(obj.__native);
    lua.lua_createtable(st, 0, entries.length);
    for (const [k, fn] of entries) {
      if (typeof fn !== 'function') { pushValue(st, fn); lua.lua_setfield(st, -2, S(k)); continue; }
      lua.lua_pushjsfunction(st, (st2) => {
        const args = [];
        for (let i = 2; i <= lua.lua_gettop(st2); i++) args.push(toValue(st2, i));
        const r = fn(args);
        if (r === undefined) return 0;
        pushValue(st2, r);
        return 1;
      });
      lua.lua_setfield(st, -2, S(k));
    }
  }

  function pushTyped(st, v, typeName) {
    lua.lua_createtable(st, 0, 1);
    lua.lua_pushlightuserdata(st, v);
    lua.lua_rawsetp(st, -2, VAL);
    lua.lua_rawgeti(st, lua.LUA_REGISTRYINDEX, valueMeta[typeName]);
    lua.lua_setmetatable(st, -2);
  }

  function pushInstance(st, inst) {
    let ref = instCache.get(inst);
    if (ref === undefined) {
      lua.lua_createtable(L, 0, 1);
      lua.lua_pushlightuserdata(L, inst);
      lua.lua_rawsetp(L, -2, OBJ);
      lua.lua_rawgeti(L, lua.LUA_REGISTRYINDEX, valueMeta.Instance);
      lua.lua_setmetatable(L, -2);
      ref = lauxlib.luaL_ref(L, lua.LUA_REGISTRYINDEX);
      instCache.set(inst, ref);
    }
    lua.lua_rawgeti(st, lua.LUA_REGISTRYINDEX, ref);
  }

  function pushSignal(st, sig) {
    let ref = signalCache.get(sig);
    if (ref === undefined) {
      lua.lua_createtable(L, 0, 1);
      lua.lua_pushlightuserdata(L, sig);
      lua.lua_rawsetp(L, -2, VAL);
      lua.lua_rawgeti(L, lua.LUA_REGISTRYINDEX, valueMeta.Signal);
      lua.lua_setmetatable(L, -2);
      ref = lauxlib.luaL_ref(L, lua.LUA_REGISTRYINDEX);
      signalCache.set(sig, ref);
    }
    lua.lua_rawgeti(st, lua.LUA_REGISTRYINDEX, ref);
  }

  // Reads a Lua value at `idx` back into JS.
  function toValue(st, idx) {
    const t = lua.lua_type(st, idx);
    switch (t) {
      case lua.LUA_TNIL: case lua.LUA_TNONE: return null;
      case lua.LUA_TBOOLEAN: return lua.lua_toboolean(st, idx);
      case lua.LUA_TNUMBER: return lua.lua_tonumber(st, idx);
      case lua.LUA_TSTRING: return js(lua.lua_tostring(st, idx));
      case lua.LUA_TFUNCTION: {
        // Keep a reference so the function survives, and call it later.
        lua.lua_pushvalue(st, idx);
        const ref = lauxlib.luaL_ref(st, lua.LUA_REGISTRYINDEX);
        const fn = (...args) => callRef(ref, args);
        fn.__luaRef = ref;
        return fn;
      }
      case lua.LUA_TTABLE: {
        lua.lua_rawgetp(st, idx, OBJ);
        if (!lua.lua_isnil(st, -1)) { const o = lua.lua_touserdata(st, -1); lua.lua_pop(st, 1); return o; }
        lua.lua_pop(st, 1);
        lua.lua_rawgetp(st, idx, VAL);
        if (!lua.lua_isnil(st, -1)) { const o = lua.lua_touserdata(st, -1); lua.lua_pop(st, 1); return o; }
        lua.lua_pop(st, 1);
        // A plain Lua table: shallow-convert to a JS array or object.
        const out = {};
        const n = lua.lua_rawlen(st, idx);
        if (n > 0) {
          const arr = [];
          for (let i = 1; i <= n; i++) { lua.lua_rawgeti(st, idx, i); arr.push(toValue(st, -1)); lua.lua_pop(st, 1); }
          return arr;
        }
        lua.lua_pushnil(st);
        const ai = idx < 0 ? idx - 1 : idx;
        while (lua.lua_next(st, ai) !== 0) {
          const k = js(lauxlib.luaL_tolstring(st, -2)); lua.lua_pop(st, 1);
          out[k] = toValue(st, -1);
          lua.lua_pop(st, 1);
        }
        return out;
      }
      default: return null;
    }
  }

  // Calls a stored Lua function from JS, on its own thread so it may yield.
  function callRef(ref, args) {
    const th = lua.lua_newthread(L);
    const thRef = lauxlib.luaL_ref(L, lua.LUA_REGISTRYINDEX);
    lua.lua_rawgeti(th, lua.LUA_REGISTRYINDEX, ref);
    for (const a of (args || [])) pushValue(th, a);
    const status = lua.lua_resume(th, L, (args || []).length);
    if (status === lua.LUA_OK) { unref(thRef); return; }
    if (status === lua.LUA_YIELD) return;           // a scheduler entry holds it
    const err = lua.lua_tostring(th, -1);
    output('error', err ? js(err) : 'error in connected function');
    unref(thRef);
  }

  function argObj(st, idx) {
    lua.lua_rawgetp(st, idx, OBJ);
    if (lua.lua_isnil(st, -1)) {
      lua.lua_pop(st, 1);
      lua.lua_rawgetp(st, idx, VAL);
    }
    const o = lua.lua_touserdata(st, -1);
    lua.lua_pop(st, 1);
    return o;
  }
  function selfObj(st) { return argObj(st, 1); }

  function err(st, msg) { return lauxlib.luaL_error(st, S(msg)); }

  // ------------------------------------------------------ instance methods

  // Signals exposed as properties. Reading one creates it on demand.
  const SIGNAL_PROPS = new Set([
    'Changed', 'ChildAdded', 'ChildRemoved', 'DescendantAdded', 'DescendantRemoving',
    'AncestryChanged', 'Touched', 'TouchEnded', 'Died', 'HealthChanged', 'Running',
    'Jumping', 'StateChanged', 'Climbing', 'FreeFalling', 'Seated',
    'MouseButton1Click', 'MouseButton1Down', 'MouseButton1Up', 'MouseButton2Click',
    'MouseEnter', 'MouseLeave', 'InputBegan', 'InputEnded', 'InputChanged',
    'Activated', 'Deactivated', 'Equipped', 'Unequipped', 'MouseClick',
    'PlayerAdded', 'PlayerRemoving', 'CharacterAdded', 'CharacterRemoving',
    'Chatted', 'FocusLost', 'Ended', 'Play', 'Heartbeat', 'RenderStepped', 'Stepped',
    'LocalPlayerArrivedFromTeleport', 'PromptPurchaseFinished', 'ChildrenChanged',
    // Humanoid states and the service events 2014 code connects to.
    'Swimming', 'FallingDown', 'GettingUp', 'PlatformStanding', 'FreeFalling',
    'MoveToFinished', 'Strafing', 'Climbing2', 'HealthChanged2',
    'PointsAwarded', 'PlayerPointsChanged', 'PromptProductPurchaseFinished',
    'Destroying', 'DescendantRemoving', 'TouchTap', 'TouchLongPress',
    'ItemChanged', 'SelectionChanged', 'Graphic', 'Completed', 'Paused',
    'Changed2', 'LocalPlayerChatted', 'Chatted2', 'TeleportInitFailed',
    'JumpRequest', 'TextBoxFocused', 'FocusReleased', 'WindowFocused',
    'WindowFocusReleased', 'ScreenOrientationChanged', 'GamepadConnected',
    'GamepadDisconnected', 'StateEnabledChanged', 'Seated2', 'Running2',
  ]);

  const METHODS = {
    FindFirstChild: (i, a) => i.FindFirstChild(a[0], !!a[1]),
    findFirstChild: (i, a) => i.FindFirstChild(a[0], !!a[1]),
    FindFirstChildOfClass: (i, a) => i.FindFirstChildOfClass(a[0]),
    FindFirstChildWhichIsA: (i, a) => i.FindFirstChildWhichIsA(a[0]),
    FindFirstAncestor: (i, a) => i.FindFirstAncestor(a[0]),
    FindFirstAncestorOfClass: (i, a) => i.FindFirstAncestorOfClass(a[0]),
    GetChildren: (i) => i.GetChildren(),
    getChildren: (i) => i.GetChildren(),
    GetDescendants: (i) => i.GetDescendants(),
    IsA: (i, a) => i.IsA(a[0]),
    isA: (i, a) => i.IsA(a[0]),
    IsDescendantOf: (i, a) => i.IsDescendantOf(a[0]),
    Destroy: (i) => { i.Destroy(); },
    Remove: (i) => { i.setParent(null); },
    remove: (i) => { i.setParent(null); },
    Clone: (i) => i.Clone(),
    clone: (i) => i.Clone(),
    ClearAllChildren: (i) => { i.ClearAllChildren(); },
    GetFullName: (i) => i.GetFullName(),
    GetPropertyChangedSignal: (i, a) => i.signal('prop:' + i.canon(a[0])),
    GetService: (i, a) => dm.GetService(a[0]),
    service: (i, a) => dm.GetService(a[0]),
    GetMass: () => 1,
    BreakJoints: () => {}, MakeJoints: () => {},
    SetPrimaryPartCFrame: (i, a) => {
      const prim = i.props.PrimaryPart || i.FindFirstChildWhichIsA('BasePart');
      if (!prim || !a[0]) return;
      const delta = a[0].p.sub(prim.props.CFrame.p);
      for (const d of i.GetDescendants()) {
        if (d.IsA('BasePart')) d.set('CFrame', new CFrame(d.props.CFrame.p.add(delta), d.props.CFrame.r.slice()));
      }
    },
    GetPrimaryPartCFrame: (i) => {
      const prim = i.props.PrimaryPart || i.FindFirstChildWhichIsA('BasePart');
      return prim ? prim.props.CFrame : new CFrame();
    },
    MoveTo: (i, a) => {
      if (i.IsA('Humanoid')) { i.props.WalkToPoint = a[0]; return; }
      const prim = i.props.PrimaryPart || i.FindFirstChildWhichIsA('BasePart');
      if (!prim || !a[0]) return;
      const delta = a[0].sub(prim.props.CFrame.p);
      for (const d of [i, ...i.GetDescendants()]) {
        if (d.IsA('BasePart')) d.set('CFrame', new CFrame(d.props.CFrame.p.add(delta), d.props.CFrame.r.slice()));
      }
    },
    TakeDamage: (i, a) => {
      if (!i.IsA('Humanoid')) return;
      const h = Math.max(0, (i.props.Health || 0) - (a[0] || 0));
      i.set('Health', h);
      i.signal('HealthChanged').Fire(h);
      if (h <= 0 && !i.__dead) { i.__dead = true; i.signal('Died').Fire(); }
    },
    LoadAnimation: () => ({ Play: () => {}, Stop: () => {}, AdjustSpeed: () => {} }),
    Play: (i) => { if (opts.onSoundPlay) opts.onSoundPlay(i); i.set('Playing', true); },
    Stop: (i) => { i.set('Playing', false); },
    Pause: (i) => { i.set('Playing', false); },
    Resume: (i) => { i.set('Playing', true); },
    AddItem: (i, a) => {
      const item = a[0], after = a[1] === undefined ? 10 : a[1];
      if (item) setTimeoutScheduled(() => item.Destroy(), after);
    },
    GetPlayers: () => (opts.getPlayers ? opts.getPlayers() : []),
    players: () => (opts.getPlayers ? opts.getPlayers() : []),
    Kick: () => {},
    GetMouse: () => (opts.getMouse ? opts.getMouse() : null),
    IsKeyDown: (i, a) => (opts.isKeyDown ? opts.isKeyDown(a[0]) : false),
    GetFocusedTextBox: () => null,
    Create: (i, a) => (opts.tweenCreate ? opts.tweenCreate(a[0], a[1], a[2]) : null),
    JSONEncode: (i, a) => JSON.stringify(a[0]),
    JSONDecode: (i, a) => { try { return JSON.parse(a[0]); } catch (e) { return null; } },
    GenerateGUID: () => '{' + (crypto.randomUUID ? crypto.randomUUID() : Date.now()) + '}',
    GetTags: () => [], HasTag: () => false, AddTag: () => {}, RemoveTag: () => {},
    GetTagged: () => [],
    Chat: (i, a) => { if (opts.onChat) opts.onChat(a[0], a[1]); },
    SetCore: () => {}, GetCore: () => null, SetCoreGuiEnabled: () => {},
    Preload: () => {}, PreloadAsync: () => {},
    GetRoleInGroup: () => 'Guest', IsInGroup: () => false, IsFriendsWith: () => false,
    FireServer: () => {}, FireClient: () => {}, InvokeServer: () => null,
    PivotTo: (i, a) => { if (i.IsA('BasePart')) i.set('CFrame', a[0]); },

    // DataStoreService. There is no backend, so stores live in memory for the
    // session: scripts that save and read back within one run still work.
    GetDataStore: (i, a) => makeDataStore('ds:' + (a[0] || '') + ':' + (a[1] || '')),
    GetGlobalDataStore: () => makeDataStore('ds:global'),
    GetOrderedDataStore: (i, a) => makeDataStore('ods:' + (a[0] || '')),

    // MarketplaceService / BadgeService / PointsService: nothing is purchasable
    // or awardable offline, so these answer "no" rather than erroring.
    GetProductInfo: (i, a) => ({ Name: 'Item ' + (a[0] || 0), PriceInRobux: 0, Description: '',
                                 Creator: { Name: 'local' }, AssetId: a[0] || 0 }),
    PlayerOwnsAsset: () => false,
    UserOwnsGamePassAsync: () => false,
    PlayerHasPass: () => false,
    PromptPurchase: () => {}, PromptProductPurchase: () => {},
    PromptGamePassPurchase: () => {},
    AwardBadge: () => false, UserHasBadge: () => false, UserHasBadgeAsync: () => false,
    AwardPoints: () => 0, GetGamePointBalance: () => 0, GetAwardablePoints: () => 0,
    GetPointBalance: () => 0,

    // TeleportService cannot leave the page.
    Teleport: () => {}, TeleportToPlaceInstance: () => {}, TeleportPartyAsync: () => '',

    // InsertService / ContentProvider have no asset host behind them.
    LoadAsset: () => null, LoadAssetVersion: () => null,
    GetUserThumbnailAsync: () => ['', false],

    // GuiService
    SetMenuIsOpen: () => {}, IsTenFootInterface: () => false,
    GetScreenResolution: () => null,

    // HttpService: outbound requests are not available.
    GetAsync: (i, a) => {
      if (i && i.__store) return i.__store.get(a[0]);
      throw new Error('HttpService is not available offline');
    },
    PostAsync: () => { throw new Error('HttpService is not available offline'); },
    RequestAsync: () => { throw new Error('HttpService is not available offline'); },
    GetPivot: (i) => (i.IsA('BasePart') ? i.props.CFrame : new CFrame()),
  };

  // Session-scoped stand-in for a DataStore.
  const dataStores = new Map();
  function makeDataStore(key) {
    if (dataStores.has(key)) return dataStores.get(key);
    const map = new Map();
    const handle = {
      __native: {
        GetAsync: (a) => (map.has(a[0]) ? map.get(a[0]) : null),
        SetAsync: (a) => { map.set(a[0], a[1]); },
        UpdateAsync: (a) => {
          const fn = a[1];
          const cur = map.has(a[0]) ? map.get(a[0]) : null;
          const next = typeof fn === 'function' ? fn(cur) : cur;
          if (next !== null && next !== undefined) map.set(a[0], next);
          return next;
        },
        IncrementAsync: (a) => {
          const cur = (map.get(a[0]) || 0) + (a[1] === undefined ? 1 : a[1]);
          map.set(a[0], cur);
          return cur;
        },
        RemoveAsync: (a) => { const v = map.get(a[0]); map.delete(a[0]); return v === undefined ? null : v; },
        GetSortedAsync: () => ({ __native: { GetCurrentPage: () => [], IsFinished: () => true, AdvanceToNextPageAsync: () => {} } }),
        OnUpdate: () => {},
      },
    };
    dataStores.set(key, handle);
    return handle;
  }

  // Debris:AddItem and similar need a clock the scheduler drives.
  const timers = [];
  function setTimeoutScheduled(fn, seconds) {
    timers.push({ at: scheduler.clock + (seconds || 0), fn });
  }

  // ---------------------------------------------------------- metatables

  function buildInstanceMeta() {
    lua.lua_createtable(L, 0, 6);

    lua.lua_pushjsfunction(L, (st) => {           // __index
      const inst = selfObj(st);
      if (!inst) { lua.lua_pushnil(st); return 1; }
      const key = js(lauxlib.luaL_checkstring(st, 2));

      // 1. a method
      const m = METHODS[key];
      if (m) {
        lua.lua_pushjsfunction(st, (st2) => {
          const self = selfObj(st2);
          const args = [];
          for (let i = 2; i <= lua.lua_gettop(st2); i++) args.push(toValue(st2, i));
          const r = m(self, args);
          if (r === undefined) return 0;
          pushValue(st2, r);
          return 1;
        });
        return 1;
      }
      // 2. WaitForChild yields, so it is handled here rather than in METHODS
      if (key === 'WaitForChild' || key === 'waitForChild') {
        lua.lua_pushjsfunction(st, (st2) => {
          const self = selfObj(st2);
          const name = js(lauxlib.luaL_checkstring(st2, 2));
          const found = self.FindFirstChild(name);
          if (found) { pushValue(st2, found); return 1; }
          // Wait for a matching ChildAdded.
          const sig = self.signal('ChildAdded');
          const ref = refThread(st2);
          const conn = sig.Connect((c) => {
            if (c.props.Name !== name) return;
            conn.Disconnect();
            scheduler.pending.push({ ref, args: [c] });
          });
          return lua.lua_yield(st2, 0);
        });
        return 1;
      }
      // 3. a signal
      if (SIGNAL_PROPS.has(key) || key.startsWith('On')) {
        pushSignal(st, inst.signal(key));
        return 1;
      }
      // 4. a property
      const canon = inst.canon(key);
      if (canon in inst.props || canon === 'Parent' || canon === 'ClassName' ||
          canon === 'Position' || canon === 'BrickColor' || canon === 'Name') {
        pushValue(st, inst.get(canon));
        return 1;
      }
      // 5. a child
      const child = inst.FindFirstChild(key);
      if (child) { pushValue(st, child); return 1; }
      // 6. a service, when indexing game
      if (inst === dm.root) {
        const svc = dm.services.get(key) || dm.root.FindFirstChild(key);
        if (svc) { pushValue(st, svc); return 1; }
      }
      lua.lua_pushnil(st);
      return 1;
    });
    lua.lua_setfield(L, -2, S('__index'));

    lua.lua_pushjsfunction(L, (st) => {           // __newindex
      const inst = selfObj(st);
      if (!inst) return 0;
      const key = js(lauxlib.luaL_checkstring(st, 2));
      const value = toValue(st, 3);
      try { inst.set(key, value); }
      catch (e) { return err(st, 'cannot set ' + key + ': ' + e.message); }
      return 0;
    });
    lua.lua_setfield(L, -2, S('__newindex'));

    lua.lua_pushjsfunction(L, (st) => {           // __tostring
      const inst = selfObj(st);
      lua.lua_pushstring(st, S(inst ? inst.props.Name : 'Instance'));
      return 1;
    });
    lua.lua_setfield(L, -2, S('__tostring'));

    lua.lua_pushstring(L, S('Instance'));
    lua.lua_setfield(L, -2, S('__metatable'));    // hide the metatable

    valueMeta.Instance = lauxlib.luaL_ref(L, lua.LUA_REGISTRYINDEX);
  }

  // One metatable per value type, driven by a small description.
  function buildValueMeta(name, def) {
    lua.lua_createtable(L, 0, 8);

    lua.lua_pushjsfunction(L, (st) => {
      const self = selfObj(st);
      const key = js(lauxlib.luaL_checkstring(st, 2));
      if (def.methods && def.methods[key]) {
        const fn = def.methods[key];
        lua.lua_pushjsfunction(st, (st2) => {
          const s2 = selfObj(st2);
          const args = [];
          for (let i = 2; i <= lua.lua_gettop(st2); i++) args.push(toValue(st2, i));
          const r = fn(s2, args);
          if (r === undefined) return 0;
          pushValue(st2, r);
          return 1;
        });
        return 1;
      }
      const v = def.get ? def.get(self, key) : self[key];
      pushValue(st, v === undefined ? null : v);
      return 1;
    });
    lua.lua_setfield(L, -2, S('__index'));

    if (def.newindex) {
      lua.lua_pushjsfunction(L, (st) => {
        const self = selfObj(st);
        def.newindex(self, js(lauxlib.luaL_checkstring(st, 2)), toValue(st, 3));
        return 0;
      });
      lua.lua_setfield(L, -2, S('__newindex'));
    }

    for (const op of ['add', 'sub', 'mul', 'div', 'unm', 'eq', 'lt', 'le', 'concat']) {
      if (!def[op]) continue;
      lua.lua_pushjsfunction(L, (st) => {
        const a = toValue(st, 1), b = toValue(st, 2);
        const r = def[op](a, b);
        pushValue(st, r === undefined ? null : r);
        return 1;
      });
      lua.lua_setfield(L, -2, S('__' + op));
    }

    lua.lua_pushjsfunction(L, (st) => {
      const self = selfObj(st);
      lua.lua_pushstring(st, S(def.tostring ? def.tostring(self) : String(self)));
      return 1;
    });
    lua.lua_setfield(L, -2, S('__tostring'));

    lua.lua_pushstring(L, S(name));
    lua.lua_setfield(L, -2, S('__metatable'));
    valueMeta[name] = lauxlib.luaL_ref(L, lua.LUA_REGISTRYINDEX);
  }

  function num(v) { return typeof v === 'number' ? v : (v && v.Magnitude !== undefined ? v : 0); }

  function buildAllValueMeta() {
    buildValueMeta('Vector3', {
      methods: {
        Dot: (s, a) => s.Dot(a[0]), Cross: (s, a) => s.Cross(a[0]),
        Lerp: (s, a) => s.Lerp(a[0], a[1]),
      },
      add: (a, b) => a.add(b), sub: (a, b) => a.sub(b),
      mul: (a, b) => (typeof a === 'number' ? b.mul(a) : a.mul(b)),
      div: (a, b) => a.div(b), unm: (a) => a.neg(),
      eq: (a, b) => a.eq(b), tostring: (v) => v.toString(),
    });
    buildValueMeta('Vector2', {
      add: (a, b) => a.add(b), sub: (a, b) => a.sub(b),
      mul: (a, b) => (typeof a === 'number' ? b.mul(a) : a.mul(b)),
      div: (a, b) => a.div(b), eq: (a, b) => a.eq(b), tostring: (v) => v.toString(),
    });
    buildValueMeta('CFrame', {
      methods: {
        components: (s) => s.components(),
        inverse: (s) => s.inverse(), Inverse: (s) => s.inverse(),
        lerp: (s, a) => s.Lerp(a[0], a[1]), Lerp: (s, a) => s.Lerp(a[0], a[1]),
        toWorldSpace: (s, a) => s.mul(a[0]),
        pointToWorldSpace: (s, a) => s.pointToWorldSpace(a[0]),
        vectorToWorldSpace: (s, a) => s.vectorToWorldSpace(a[0]),
        pointToObjectSpace: (s, a) => s.inverse().pointToWorldSpace(a[0]),
        toObjectSpace: (s, a) => s.inverse().mul(a[0]),
      },
      mul: (a, b) => a.mul(b), add: (a, b) => a.add(b), sub: (a, b) => a.sub(b),
      tostring: (v) => v.toString(),
    });
    buildValueMeta('Color3', {
      methods: { lerp: (s, a) => s.Lerp(a[0], a[1]), Lerp: (s, a) => s.Lerp(a[0], a[1]) },
      eq: (a, b) => a.eq(b), tostring: (v) => v.toString(),
    });
    buildValueMeta('UDim2', {
      add: (a, b) => a.add(b), sub: (a, b) => a.sub(b), tostring: (v) => v.toString(),
    });
    buildValueMeta('UDim', { tostring: (v) => v.toString() });
    buildValueMeta('BrickColor', { tostring: (v) => v.Name });
    buildValueMeta('Ray', { tostring: (v) => v.toString() });
    buildValueMeta('EnumItem', {
      eq: (a, b) => !!(a && b && a.EnumType === b.EnumType && a.Value === b.Value),
      tostring: (v) => v.toString(),
    });
    buildValueMeta('Enum', {
      methods: { GetEnumItems: (s) => s.GetEnumItems() },
      get: (s, k) => s[k], tostring: (v) => 'Enum.' + v.__enumName,
    });
    buildValueMeta('Connection', {
      methods: { Disconnect: (s) => { s.Disconnect(); }, disconnect: (s) => { s.Disconnect(); } },
      get: (s, k) => (k === 'Connected' ? s.connected : undefined),
      tostring: () => 'Connection',
    });

    // Signals need to yield for :Wait(), so they are built by hand.
    lua.lua_createtable(L, 0, 3);
    lua.lua_pushjsfunction(L, (st) => {
      const sig = selfObj(st);
      const key = js(lauxlib.luaL_checkstring(st, 2));
      if (key === 'Connect' || key === 'connect') {
        lua.lua_pushjsfunction(st, (st2) => {
          const s = selfObj(st2);
          const fn = toValue(st2, 2);
          if (typeof fn !== 'function') return err(st2, 'Connect expects a function');
          const conn = s.Connect((...args) => fn(...args));
          conn.__isConnection = true;
          pushValue(st2, conn);
          return 1;
        });
        return 1;
      }
      if (key === 'Wait' || key === 'wait') {
        lua.lua_pushjsfunction(st, (st2) => {
          const s = selfObj(st2);
          return yieldForSignal(st2, s);
        });
        return 1;
      }
      if (key === 'Fire' || key === 'fire') {
        lua.lua_pushjsfunction(st, (st2) => {
          const s = selfObj(st2);
          const args = [];
          for (let i = 2; i <= lua.lua_gettop(st2); i++) args.push(toValue(st2, i));
          s.Fire(...args);
          return 0;
        });
        return 1;
      }
      lua.lua_pushnil(st);
      return 1;
    });
    lua.lua_setfield(L, -2, S('__index'));
    lua.lua_pushstring(L, S('RBXScriptSignal'));
    lua.lua_setfield(L, -2, S('__metatable'));
    valueMeta.Signal = lauxlib.luaL_ref(L, lua.LUA_REGISTRYINDEX);
  }

  // ------------------------------------------------------------- globals

  function reg(name, fn) {
    lua.lua_pushjsfunction(L, fn);
    lua.lua_setglobal(L, S(name));
  }

  function installGlobals() {
    // game / workspace / Workspace
    pushInstance(L, dm.root); lua.lua_setglobal(L, S('game'));
    pushInstance(L, dm.GetService('Workspace')); lua.lua_setglobal(L, S('workspace'));
    pushInstance(L, dm.GetService('Workspace')); lua.lua_setglobal(L, S('Workspace'));

    // Instance.new
    lua.lua_createtable(L, 0, 1);
    lua.lua_pushjsfunction(L, (st) => {
      const cls = js(lauxlib.luaL_checkstring(st, 1));
      const inst = new Inst(cls, dm);
      if (lua.lua_gettop(st) >= 2 && !lua.lua_isnil(st, 2)) {
        const p = argObj(st, 2);
        if (p instanceof Inst) inst.setParent(p);
      }
      pushValue(st, inst);
      return 1;
    });
    lua.lua_setfield(L, -2, S('new'));
    lua.lua_setglobal(L, S('Instance'));

    // Constructors for the value types.
    const ctor = (name, build, extra) => {
      lua.lua_createtable(L, 0, 2);
      lua.lua_pushjsfunction(L, (st) => {
        const args = [];
        for (let i = 1; i <= lua.lua_gettop(st); i++) args.push(toValue(st, i));
        pushValue(st, build(args));
        return 1;
      });
      lua.lua_setfield(L, -2, S('new'));
      for (const [k, fn] of Object.entries(extra || {})) {
        lua.lua_pushjsfunction(L, (st) => {
          const args = [];
          for (let i = 1; i <= lua.lua_gettop(st); i++) args.push(toValue(st, i));
          pushValue(st, fn(args));
          return 1;
        });
        lua.lua_setfield(L, -2, S(k));
      }
      lua.lua_setglobal(L, S(name));
    };

    ctor('Vector3', (a) => new Vector3(a[0], a[1], a[2]), {
      FromNormalId: (a) => new Vector3(0, 1, 0),
    });
    ctor('Vector2', (a) => new Vector2(a[0], a[1]));
    ctor('CFrame', (a) => CFrame.new(...a), {
      Angles: (a) => CFrame.Angles(a[0], a[1], a[2]),
      fromEulerAnglesXYZ: (a) => CFrame.fromEulerAnglesXYZ(a[0], a[1], a[2]),
      lookAt: (a) => CFrame.lookAt(a[0], a[1]),
      new: (a) => CFrame.new(...a),
    });
    ctor('Color3', (a) => new Color3(a[0], a[1], a[2]), {
      fromRGB: (a) => Color3.fromRGB(a[0], a[1], a[2]),
      fromHSV: (a) => Color3.fromHSV(a[0], a[1], a[2]),
      new: (a) => new Color3(a[0], a[1], a[2]),
    });
    ctor('UDim2', (a) => UDim2.new(a[0], a[1], a[2], a[3]), {
      fromScale: (a) => UDim2.fromScale(a[0], a[1]),
      fromOffset: (a) => UDim2.fromOffset(a[0], a[1]),
    });
    ctor('UDim', (a) => new UDim(a[0], a[1]));
    ctor('BrickColor', (a) => BrickColor.new(a[0]), {
      palette: (a) => BrickColor.palette(a[0]),
      Random: () => BrickColor.random(),
      random: () => BrickColor.random(),
      New: (a) => BrickColor.new(a[0]),
    });
    ctor('Ray', (a) => new Ray(a[0], a[1]));

    // Enum
    lua.lua_createtable(L, 0, 20);
    for (const [name, holder] of Object.entries(Enum)) {
      pushTyped(L, holder, 'Enum');
      lua.lua_setfield(L, -2, S(name));
    }
    lua.lua_setglobal(L, S('Enum'));

    // Output
    const printLike = (kind) => (st) => {
      const parts = [];
      const n = lua.lua_gettop(st);
      for (let i = 1; i <= n; i++) {
        parts.push(js(lauxlib.luaL_tolstring(st, i)));
        lua.lua_pop(st, 1);
      }
      output(kind, parts.join(' '));
      return 0;
    };
    reg('print', printLike('print'));
    reg('warn', printLike('warn'));

    // Timing
    reg('tick', (st) => { lua.lua_pushnumber(st, Date.now() / 1000); return 1; });
    reg('time', (st) => { lua.lua_pushnumber(st, scheduler.clock); return 1; });
    reg('elapsedTime', (st) => { lua.lua_pushnumber(st, scheduler.clock); return 1; });

    reg('wait', (st) => {
      const t = lua.lua_isnumber(st, 1) ? lua.lua_tonumber(st, 1) : 0.03;
      return yieldFor(st, t, 0);
    });
    reg('spawn', (st) => {
      const fn = toValue(st, 1);
      if (typeof fn !== 'function') return err(st, 'spawn expects a function');
      // Roblox runs the body on the next step, not inline.
      timers.push({ at: scheduler.clock, fn: () => fn() });
      return 0;
    });
    reg('delay', (st) => {
      const t = lua.lua_tonumber(st, 1);
      const fn = toValue(st, 2);
      if (typeof fn !== 'function') return err(st, 'delay expects a function');
      timers.push({ at: scheduler.clock + t, fn: () => fn() });
      return 0;
    });
    reg('typeof', (st) => {
      const v = toValue(st, 1);
      let t = 'nil';
      if (v instanceof Inst) t = 'Instance';
      else if (v instanceof Vector3) t = 'Vector3';
      else if (v instanceof Vector2) t = 'Vector2';
      else if (v instanceof CFrame) t = 'CFrame';
      else if (v instanceof Color3) t = 'Color3';
      else if (v instanceof UDim2) t = 'UDim2';
      else if (v instanceof BrickColor) t = 'BrickColor';
      else if (v instanceof EnumItem) t = 'EnumItem';
      else if (typeof v === 'number') t = 'number';
      else if (typeof v === 'string') t = 'string';
      else if (typeof v === 'boolean') t = 'boolean';
      else if (typeof v === 'function') t = 'function';
      else if (v && typeof v === 'object') t = 'table';
      lua.lua_pushstring(st, S(t));
      return 1;
    });

    // Lua 5.1 names that 5.3 moved or dropped.
    lauxlib.luaL_dostring(L, S(`
      unpack = unpack or table.unpack
      loadstring = loadstring or load
      table.getn = table.getn or function(t) return #t end
      math.pow = math.pow or function(a,b) return a^b end
      if not newproxy then
        function newproxy(withMeta)
          local t = {}
          if withMeta then setmetatable(t, {}) end
          return t
        end
      end
      Game = game
      script = nil
    `));
  }

  // ------------------------------------------------------------- require

  const moduleResults = new Map();
  function installRequire() {
    reg('require', (st) => {
      const mod = argObj(st, 1);
      if (!(mod instanceof Inst) || mod.ClassName !== 'ModuleScript') {
        // A numeric asset id cannot be fetched offline.
        lua.lua_pushnil(st);
        return 1;
      }
      if (moduleResults.has(mod)) { pushValue(st, moduleResults.get(mod)); return 1; }
      const src = mod.get('Source') || '';
      const chunk = '--[[' + mod.GetFullName() + ']]\n' + src;
      if (lauxlib.luaL_loadbuffer(st, S(chunk), null, S('@' + mod.GetFullName())) !== lua.LUA_OK) {
        const e = js(lua.lua_tostring(st, -1));
        return err(st, 'module failed to load: ' + e);
      }
      // Give the module its own `script` global while it runs.
      pushInstance(st, mod);
      lua.lua_setglobal(st, S('script'));
      if (lua.lua_pcall(st, 0, 1, 0) !== lua.LUA_OK) {
        const e = js(lua.lua_tostring(st, -1));
        return err(st, 'module error: ' + e);
      }
      const result = toValue(st, -1);
      moduleResults.set(mod, result);
      return 1;
    });
  }

  // ----------------------------------------------------------- run scripts

  let scriptCount = 0;

  // Runs one Script or LocalScript on its own coroutine.
  function runScript(inst) {
    const src = inst.get('Source') || '';
    if (!src.trim()) return;
    if (inst.get('Disabled')) return;
    const name = inst.GetFullName();

    const th = lua.lua_newthread(L);
    const thRef = lauxlib.luaL_ref(L, lua.LUA_REGISTRYINDEX);

    if (lauxlib.luaL_loadbuffer(th, S(src), null, S('@' + name)) !== lua.LUA_OK) {
      output('error', name + ': ' + js(lua.lua_tostring(th, -1)));
      unref(thRef);
      return;
    }
    // `script` is per-thread: set it as a global just before the call. Scripts
    // capture it at the top, which is how they use it in practice.
    pushInstance(th, inst);
    lua.lua_setglobal(th, S('script'));

    scriptCount++;
    const status = lua.lua_resume(th, L, 0);
    if (status === lua.LUA_OK) { unref(thRef); return; }
    if (status === lua.LUA_YIELD) return;
    output('error', name + ': ' + js(lua.lua_tostring(th, -1)));
    unref(thRef);
  }

  Signal.onError = (e, where) => output('error', (where || 'signal') + ': ' + (e && e.message ? e.message : e));

  buildInstanceMeta();
  buildAllValueMeta();
  installGlobals();
  installRequire();

  function step(dt) {
    // Timers first (spawn, delay, Debris).
    if (timers.length) {
      const due = [];
      for (let i = timers.length - 1; i >= 0; i--) {
        if (timers[i].at <= scheduler.clock) { due.push(timers[i]); timers.splice(i, 1); }
      }
      for (const t of due.reverse()) {
        try { t.fn(); } catch (e) { output('error', String(e && e.message || e)); }
      }
    }
    scheduler.step(dt);
  }

  return {
    L, lua, lauxlib, scheduler, step, runScript, pushValue, toValue,
    get scriptCount() { return scriptCount; },
    eval(code, chunkName) {
      const th = lua.lua_newthread(L);
      const ref = lauxlib.luaL_ref(L, lua.LUA_REGISTRYINDEX);
      if (lauxlib.luaL_loadbuffer(th, S(code), null, S('@' + (chunkName || 'console'))) !== lua.LUA_OK) {
        const e = js(lua.lua_tostring(th, -1));
        unref(ref);
        return { ok: false, error: e };
      }
      const st = lua.lua_resume(th, L, 0);
      if (st === lua.LUA_OK) {
        const n = lua.lua_gettop(th);
        const vals = [];
        for (let i = 1; i <= n; i++) vals.push(js(lauxlib.luaL_tolstring(th, i)));
        unref(ref);
        return { ok: true, values: vals };
      }
      if (st === lua.LUA_YIELD) return { ok: true, values: ['(yielded)'] };
      const e = js(lua.lua_tostring(th, -1));
      unref(ref);
      return { ok: false, error: e };
    },
  };
}

return { createLuaRuntime };
});
