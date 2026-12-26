'use strict';
// Client boot: take a .rbxl, build a world from it, start the Lua VM, and run.
//
// The order mirrors what the engine does on join -- services, the local player,
// StarterGui and StarterPack copied into the player, then scripts started.

(function () {
const $ = (id) => document.getElementById(id);
const RT = window.RT;

const state = {
  doc: null, dm: null, lua: null, client: null, gui: null,
  placeName: 'Place', running: false, player: null, raf: 0, last: 0,
  fps: 0, acc: 0, frames: 0, equipped: null,
};

// ------------------------------------------------------------------ output

const MAX_LINES = 400;
let lines = [];
function logLine(kind, text) {
  const cls = kind === 'error' ? 'err' : kind === 'warn' ? 'warn' : kind === 'info' ? 'info' : '';
  lines.push({ cls, text: String(text) });
  if (lines.length > MAX_LINES) lines = lines.slice(-MAX_LINES);
  const out = $('cOut');
  out.innerHTML = lines.map(l =>
    '<span class="' + l.cls + '">' + escapeHtml(l.text) + '</span>').join('\n');
  out.scrollTop = out.scrollHeight;
  if (kind === 'error') console.warn('[place]', text);
}
function escapeHtml(s) {
  return s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}
function toast(msg, bad) {
  const t = document.createElement('div');
  t.className = 'toast' + (bad ? ' bad' : '');
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), bad ? 6000 : 3000);
}

// ------------------------------------------------------------- start screen

let pendingFile = null;

function wireStart() {
  const drop = $('drop'), file = $('file');
  drop.addEventListener('click', () => file.click());
  file.addEventListener('change', (e) => { if (e.target.files[0]) takeFile(e.target.files[0]); });
  for (const ev of ['dragenter', 'dragover']) {
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('hot'); });
    window.addEventListener(ev, (e) => e.preventDefault());
  }
  for (const ev of ['dragleave', 'drop']) {
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('hot'); });
  }
  const onDrop = (e) => {
    e.preventDefault();
    drop.classList.remove('hot');
    const f = e.dataTransfer && e.dataTransfer.files[0];
    if (f) takeFile(f);
  };
  drop.addEventListener('drop', onDrop);
  window.addEventListener('drop', onDrop);

  $('playBtn').onclick = () => { if (pendingFile) boot(pendingFile); };
  $('consoleBtn').onclick = toggleConsole;
}

function takeFile(f) {
  if (!/\.rbxlx?$|\.rbxmx?$/i.test(f.name)) { toast('That is not a .rbxl file', true); return; }
  pendingFile = f;
  $('drop').innerHTML = '<strong>' + escapeHtml(f.name) + '</strong><span>' +
    (f.size / 1024 / 1024).toFixed(2) + ' MB &middot; ready</span>';
  $('playBtn').disabled = false;
  // A dropped file is a clear instruction to play it.
  boot(f);
}

// ------------------------------------------------------------------- boot

function setStep(text, pct) {
  $('lStep').textContent = text;
  $('lBar').style.width = Math.round(pct * 100) + '%';
}
const breathe = () => new Promise(r => setTimeout(r, 16));

async function boot(file) {
  $('start').classList.add('hidden');
  $('loading').classList.add('show');
  state.placeName = file.name.replace(/\.rbxlx?$|\.rbxmx?$/i, '');
  $('lName').textContent = state.placeName;

  try {
    setStep('Reading place file', 0.05); await breathe();
    const bytes = new Uint8Array(await file.arrayBuffer());

    setStep('Parsing instances', 0.15); await breathe();
    const doc = window.RBXL.parse(bytes);
    state.doc = doc;
    logLine('info', 'Parsed ' + doc.instances.size.toLocaleString('en-US') +
                    ' instances from ' + file.name);
    if (doc.problems.length) logLine('warn', doc.problems.length + ' property issues while parsing');

    setStep('Building the world', 0.35); await breathe();
    const built = RT.fromDocument(doc, {
      rotationOf: window.Scene.rotationOf,
      bytesToText: window.RBXL.bytesToText,
    });
    state.dm = built.dm;

    setStep('Setting up the player', 0.5); await breathe();
    setupPlayer(state.dm);

    setStep('Starting the renderer', 0.6); await breathe();
    state.client = RT.createClient($('view'), state.dm, {
      playerName: state.player.props.Name,
      output: logLine,
      isTyping: () => document.activeElement === $('cChatInput') || document.activeElement === $('cIn'),
      wantPointerLock: true,
      onRespawn: onCharacterSpawned,
    });
    // The character the renderer made is the player's.
    state.player.props.Character = state.client.character.model;
    state.client.character.model.props.Name = state.player.props.Name;

    setStep('Starting Lua', 0.72); await breathe();
    state.lua = RT.createLuaRuntime({
      dm: state.dm,
      output: logLine,
      getPlayers: () => [state.player],
      isKeyDown: (kc) => isKeyDown(kc),
      onChat: (msg) => addChat('System', String(msg)),
    });
    installPlayerGlobals();

    setStep('Showing the interface', 0.82); await breathe();
    state.gui = RT.createGuiRenderer($('guihost'), state.dm, {});
    state.gui.watch(state.player.FindFirstChild('PlayerGui'));
    copyStarterGui();

    setStep('Running scripts', 0.92); await breathe();
    const n = runScripts();
    logLine('info', 'Started ' + n + ' script' + (n === 1 ? '' : 's'));

    setStep('Ready', 1); await breathe();
    $('loading').classList.remove('show');
    $('chrome').classList.add('show');
    $('cPlaceName').textContent = state.placeName;
    buildHotbar();
    showHint('Click to look around &middot; WASD move &middot; Space jump &middot; / chat &middot; ` console');
    state.running = true;
    state.last = 0;
    state.raf = requestAnimationFrame(frame);
  } catch (e) {
    $('loading').classList.remove('show');
    $('start').classList.remove('hidden');
    $('startNote').textContent = 'Could not load that place: ' + e.message;
    logLine('error', 'load failed: ' + (e.stack || e.message));
    toast('Could not load that place: ' + e.message, true);
  }
}

// ---------------------------------------------------------------- player

function setupPlayer(dm) {
  const Inst = RT.Inst;
  const players = dm.GetService('Players');
  const p = new Inst('Player', dm);
  p.props.Name = 'Player1';
  p.props.UserId = 1;
  p.setParent(players);

  const gui = new Inst('PlayerGui', dm); gui.props.Name = 'PlayerGui'; gui.setParent(p);
  const bp = new Inst('Backpack', dm); bp.props.Name = 'Backpack'; bp.setParent(p);
  const ps = new Inst('PlayerScripts', dm); ps.props.Name = 'PlayerScripts'; ps.setParent(p);

  players.props.LocalPlayer = p;
  state.player = p;

  // Workspace needs a Camera for scripts that reach for it.
  const ws = dm.GetService('Workspace');
  if (!ws.FindFirstChild('Camera')) {
    const cam = new Inst('Camera', dm);
    cam.props.Name = 'Camera';
    cam.setParent(ws);
    ws.props.CurrentCamera = cam;
  }
}

// Players.LocalPlayer and the handful of service members scripts expect to
// find that are not plain children.
function installPlayerGlobals() {
  const dm = state.dm;
  const players = dm.GetService('Players');
  players.props.LocalPlayer = state.player;
  players.props.NumPlayers = 1;
  players.props.MaxPlayers = 1;
  players.props.CharacterAutoLoads = true;

  // RunService signals the renderer fires each frame.
  const rs = dm.GetService('RunService');
  rs.signal('Heartbeat');
  rs.signal('RenderStepped');
  rs.signal('Stepped');

  // UserInputService needs its signals to exist before scripts connect.
  const uis = dm.GetService('UserInputService');
  uis.signal('InputBegan');
  uis.signal('InputEnded');

  onCharacterSpawned(state.client.character);
}

function onCharacterSpawned(ch) {
  if (!state.player) return;
  state.player.props.Character = ch.model;
  state.player.signal('CharacterAdded').Fire(ch.model);
  const players = state.dm.GetService('Players');
  players.signal('PlayerAdded').Fire(state.player);
  copyStarterCharacterScripts(ch.model);
}

// StarterGui is copied into PlayerGui, the way the engine does on spawn.
function copyStarterGui() {
  const sg = state.dm.GetService('StarterGui');
  const pg = state.player.FindFirstChild('PlayerGui');
  for (const c of sg.GetChildren()) {
    const copy = c.Clone();
    if (copy) copy.setParent(pg);
  }
  // StarterPack goes to the Backpack.
  const sp = state.dm.GetService('StarterPack');
  const bp = state.player.FindFirstChild('Backpack');
  for (const c of sp.GetChildren()) {
    const copy = c.Clone();
    if (copy) copy.setParent(bp);
  }
}

function copyStarterCharacterScripts(model) {
  const sp = state.dm.GetService('StarterPlayer');
  const scs = sp && sp.FindFirstChild('StarterCharacterScripts');
  if (!scs) return;
  for (const c of scs.GetChildren()) {
    const copy = c.Clone();
    if (copy) { copy.setParent(model); if (state.lua) state.lua.runScript(copy); }
  }
}

// ---------------------------------------------------------------- scripts

// Runs everything that would run on join. With no server/client split here,
// Scripts and LocalScripts share one VM; that is the honest simplification.
function runScripts() {
  const dm = state.dm;
  const toRun = [];
  const collect = (root, classes) => {
    if (!root) return;
    for (const d of root.GetDescendants()) {
      if (classes.includes(d.ClassName) && !d.get('Disabled')) toRun.push(d);
    }
  };

  collect(dm.GetService('Workspace'), ['Script']);
  collect(dm.GetService('ServerScriptService'), ['Script']);
  collect(dm.GetService('ReplicatedFirst'), ['Script', 'LocalScript']);

  // LocalScripts only run where they would on a client.
  const pg = state.player.FindFirstChild('PlayerGui');
  const bp = state.player.FindFirstChild('Backpack');
  collect(pg, ['LocalScript']);
  collect(bp, ['LocalScript']);

  const sp = dm.GetService('StarterPlayer');
  const sps = sp && sp.FindFirstChild('StarterPlayerScripts');
  if (sps) {
    const target = state.player.FindFirstChild('PlayerScripts');
    for (const c of sps.GetChildren()) {
      const copy = c.Clone();
      if (!copy) continue;
      copy.setParent(target);
      if (copy.ClassName === 'LocalScript') toRun.push(copy);
    }
  }

  for (const s of toRun) {
    try { state.lua.runScript(s); }
    catch (e) { logLine('error', s.GetFullName() + ': ' + e.message); }
  }
  return toRun.length;
}

// ------------------------------------------------------------------ chrome

function buildHotbar() {
  const bar = $('cHotbar');
  bar.innerHTML = '';
  const bp = state.player.FindFirstChild('Backpack');
  const tools = bp ? bp.GetChildren().filter(c => c.IsA('Tool')) : [];
  for (let i = 0; i < Math.max(tools.length, 0); i++) {
    const t = tools[i];
    const el = document.createElement('div');
    el.className = 'slot';
    el.innerHTML = '<span class="num">' + (i + 1) + '</span><span class="nm">' +
                   escapeHtml(t.props.Name) + '</span>';
    el.onclick = () => equip(i);
    bar.appendChild(el);
  }
  bar.style.display = tools.length ? 'flex' : 'none';
}

function equip(i) {
  const bp = state.player.FindFirstChild('Backpack');
  const ch = state.client.character.model;
  const tools = bp.GetChildren().filter(c => c.IsA('Tool'));
  const tool = tools[i];
  if (!tool) return;
  // Unequip whatever is held.
  for (const c of ch.GetChildren()) if (c.IsA('Tool')) { c.signal('Unequipped').Fire(); c.setParent(bp); }
  if (state.equipped === i) { state.equipped = null; buildHotbar(); return; }
  tool.setParent(ch);
  tool.signal('Equipped').Fire();
  state.equipped = i;
  for (const [j, el] of [...$('cHotbar').children].entries()) el.classList.toggle('active', j === i);
}

function updateHealth() {
  const hum = state.client.character.hum;
  const h = Math.max(0, hum.props.Health ?? 100);
  const max = hum.props.MaxHealth || 100;
  const pct = Math.max(0, Math.min(1, h / max));
  const bar = $('cHealth');
  $('cHealthFill').style.width = (pct * 100) + '%';
  bar.classList.toggle('low', pct <= 0.5 && pct > 0.2);
  bar.classList.toggle('critical', pct <= 0.2);
}

function addChat(who, text) {
  const log = $('cChatLog');
  const d = document.createElement('div');
  d.innerHTML = '<span class="' + (who === 'System' ? 'sys' : 'who') + '">' +
                escapeHtml(who) + ':</span> ' + escapeHtml(text);
  log.appendChild(d);
  log.scrollTop = log.scrollHeight;
  while (log.children.length > 40) log.removeChild(log.firstChild);
}

let hintTimer = 0;
function showHint(html) {
  const h = $('cHint');
  h.innerHTML = html;
  h.classList.remove('fade');
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => h.classList.add('fade'), 6000);
}

// ------------------------------------------------------------------- input

const downKeys = new Set();
function isKeyDown(kc) {
  const v = kc && kc.Value !== undefined ? kc.Value : kc;
  for (const code of downKeys) if (keyCodeValue(code) === v) return true;
  return false;
}
function keyCodeValue(code) {
  if (code.startsWith('Key')) return code.charCodeAt(3) + 32;
  if (code.startsWith('Digit')) return code.charCodeAt(5);
  const map = { Space: 32, Enter: 13, Escape: 27, Tab: 9, ShiftLeft: 304, ControlLeft: 306 };
  return map[code] || 0;
}

function wireInput() {
  window.addEventListener('keydown', (e) => {
    const typing = document.activeElement === $('cChatInput') || document.activeElement === $('cIn');
    if (e.key === '`' || e.key === '~') { if (!typing) { e.preventDefault(); toggleConsole(); } return; }
    if (typing) return;
    if (e.key === '/' && state.running) {
      e.preventDefault();
      $('cChatInput').classList.add('show');
      $('cChatInput').focus();
      return;
    }
    downKeys.add(e.code);
    if (state.running && /^Digit[1-9]$/.test(e.code)) equip(+e.code.slice(5) - 1);
    fireInputSignal(e.code, true);
  });
  window.addEventListener('keyup', (e) => {
    downKeys.delete(e.code);
    fireInputSignal(e.code, false);
  });

  $('cChatInput').addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      const v = e.target.value.trim();
      e.target.value = '';
      e.target.classList.remove('show');
      e.target.blur();
      if (v) {
        addChat(state.player.props.Name, v);
        state.player.signal('Chatted').Fire(v);
      }
    } else if (e.key === 'Escape') {
      e.target.value = ''; e.target.classList.remove('show'); e.target.blur();
    }
  });

  $('cIn').addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key !== 'Enter') return;
    const code = e.target.value;
    if (!code.trim()) return;
    e.target.value = '';
    logLine('', '> ' + code);
    if (!state.lua) { logLine('error', 'no place loaded'); return; }
    const r = state.lua.eval(code, 'console');
    if (!r.ok) logLine('error', r.error);
    else if (r.values && r.values.length) logLine('', r.values.join('  '));
  });
}

// Feeds keyboard input to UserInputService for scripts that listen.
function fireInputSignal(code, began) {
  if (!state.dm || !state.running) return;
  const uis = state.dm.GetService('UserInputService');
  const RTT = RT;
  const obj = {
    KeyCode: RTT.enumItem('KeyCode', keyCodeValue(code)),
    UserInputType: RTT.Enum.UserInputType.Keyboard,
    UserInputState: began ? RTT.Enum.UserInputState.Begin : RTT.Enum.UserInputState.End,
  };
  uis.signal(began ? 'InputBegan' : 'InputEnded').Fire(obj, false);
}

function toggleConsole() {
  const c = $('console');
  c.classList.toggle('show');
  if (c.classList.contains('show')) $('cIn').focus();
}

// -------------------------------------------------------------------- loop

function frame(t) {
  if (!state.running) return;
  state.raf = requestAnimationFrame(frame);
  const dt = Math.min(0.05, state.last ? (t - state.last) / 1000 : 0.016);
  state.last = t;

  state.acc += dt; state.frames++;
  if (state.acc >= 0.5) { state.fps = Math.round(state.frames / state.acc); state.acc = 0; state.frames = 0; }

  // Scripts run first so their changes are drawn this frame.
  try { state.lua.step(dt); } catch (e) { logLine('error', 'scheduler: ' + e.message); }

  const rs = state.dm.GetService('RunService');
  try {
    rs.signal('Stepped').Fire(state.lua.scheduler.clock, dt);
    rs.signal('Heartbeat').Fire(dt);
    rs.signal('RenderStepped').Fire(dt);
  } catch (e) { logLine('error', 'RunService: ' + e.message); }

  state.client.step(dt);
  state.client.render();
  state.gui.refreshScaledText();
  updateHealth();

  const p = state.client.position;
  $('cStats').textContent = state.fps + ' fps  ' +
    p[0].toFixed(0) + ', ' + p[1].toFixed(0) + ', ' + p[2].toFixed(0) +
    '  ' + state.client.partCount.toLocaleString('en-US') + ' parts';
}

// ------------------------------------------------------------------- init

wireStart();
wireInput();
logLine('info', 'Client ready. Drop a .rbxl to begin.');

// Lets the launcher hand a place straight to the client via ?place=
const q = new URLSearchParams(location.search);
if (q.get('place')) {
  fetch(q.get('place')).then(r => r.blob()).then(b => {
    const name = q.get('name') || 'Place';
    boot(new File([b], name + '.rbxl'));
  }).catch(e => logLine('error', 'could not fetch place: ' + e.message));
}

window.__client = state;
})();
