'use strict';
// Front end. Place files are parsed here in the browser with the same
// lib/rbxl.js the server uses, so the Explorer and the script list come from
// the real bytes rather than from a server-side summary.

const $ = (id) => document.getElementById(id);

const state = {
  places: [],
  selected: null,   // place record
  doc: null,        // parsed rbxl document
  scripts: [],      // listScripts() output
  current: null,    // selected script
  edits: new Map(), // ref -> edited source, not yet saved
  tab: 'explorer',
  session: null,
  viewer: null,     // the running renderer, if any
  viewerPlaceId: null,
};

// ------------------------------------------------------------------ helpers

function toast(msg, bad) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast' + (bad ? ' bad' : '');
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, bad ? 6000 : 2600);
}

function fmtBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}
const fmtNum = (n) => n.toLocaleString('en-US');

async function api(path, opts) {
  const res = await fetch(path, opts);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { /* not json */ }
  if (!res.ok) throw new Error((data && data.error) || text || ('HTTP ' + res.status));
  return data;
}

function setStatus(kind, text) {
  $('status').className = 'status ' + kind;
  $('statusText').textContent = text;
}

// -------------------------------------------------------------------- places

async function loadPlaces() {
  try {
    const d = await api('/api/places');
    state.places = d.places;
    renderPlaces();
    setStatus('ok', 'server running');
  } catch (e) {
    setStatus('bad', 'server unreachable');
    toast('Could not reach the server: ' + e.message, true);
  }
}

function renderPlaces() {
  const ul = $('placeList');
  ul.textContent = '';
  $('placesEmpty').hidden = state.places.length > 0;

  for (const p of state.places) {
    const s = p.stats || {};
    const li = document.createElement('li');
    li.className = 'placeitem' +
      (state.selected && state.selected.id === p.id ? ' active' : '') +
      (s.ok === false ? ' broken' : '');

    const top = document.createElement('div');
    top.className = 'ptop';
    const name = document.createElement('span');
    name.className = 'pname';
    name.textContent = p.name;
    const pid = document.createElement('span');
    pid.className = 'pid';
    pid.textContent = '#' + p.id;
    top.append(name, pid);

    const meta = document.createElement('div');
    meta.className = 'pmeta';
    if (s.ok === false) {
      meta.textContent = 'unreadable: ' + s.error;
    } else {
      for (const txt of [
        fmtNum(s.instanceCount || 0) + ' instances',
        fmtNum(s.scriptCount || 0) + ' scripts',
        fmtBytes(s.bytes || 0),
      ]) {
        const span = document.createElement('span');
        span.textContent = txt;
        meta.append(span);
      }
    }

    const acts = document.createElement('div');
    acts.className = 'pacts';
    const del = document.createElement('button');
    del.className = 'btn small danger';
    del.textContent = 'Delete';
    del.onclick = (ev) => { ev.stopPropagation(); deletePlace(p); };
    acts.append(del);

    li.append(top, meta, acts);
    li.onclick = () => selectPlace(p);
    ul.append(li);
  }
}

async function deletePlace(p) {
  if (!confirm('Delete "' + p.name + '"? The stored file is removed.')) return;
  try {
    await api('/api/places/' + p.id, { method: 'DELETE' });
    if (state.selected && state.selected.id === p.id) {
      state.selected = null; state.doc = null; state.scripts = []; state.current = null;
      showPane('placeholder');
      $('tabs').hidden = true;
      $('detailTitle').textContent = 'Select a place';
    }
    await loadPlaces();
    toast('Deleted "' + p.name + '"');
  } catch (e) {
    toast('Delete failed: ' + e.message, true);
  }
}

// -------------------------------------------------------------------- upload

async function uploadFiles(files) {
  for (const f of files) {
    if (!/\.rbxlx?$|\.rbxmx?$/i.test(f.name)) {
      toast('Skipped "' + f.name + '": not a .rbxl or .rbxm file', true);
      continue;
    }
    try {
      toast('Uploading ' + f.name + '...');
      const buf = await f.arrayBuffer();
      const d = await api('/api/places', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Place-Name': encodeURIComponent(f.name),
        },
        body: buf,
      });
      toast('Added "' + d.place.name + '" (' + fmtNum(d.place.stats.instanceCount) + ' instances)');
    } catch (e) {
      toast('Upload failed for ' + f.name + ': ' + e.message, true);
    }
  }
  await loadPlaces();
}

// ------------------------------------------------------------------ selection

async function selectPlace(p) {
  disposeViewer();
  state.selected = p;
  state.current = null;
  state.edits = new Map();
  state.session = null;
  $('launchOut').hidden = true;
  $('detailTitle').textContent = p.name;
  $('tabs').hidden = false;
  renderPlaces();
  showPane(state.tab);

  $('tree').textContent = 'Reading place file...';
  try {
    const res = await fetch('/api/places/' + p.id + '/file');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const bytes = new Uint8Array(await res.arrayBuffer());
    state.doc = RBXL.parse(bytes);
    state.scripts = RBXL.listScripts(state.doc);
    renderTree();
    renderScriptList();
    renderScript(null);
  } catch (e) {
    $('tree').textContent = 'Could not parse this place: ' + e.message;
    toast('Parse failed: ' + e.message, true);
  }
}

// --------------------------------------------------------------------- tree

function renderTree() {
  const host = $('tree');
  host.textContent = '';
  if (!state.doc) return;

  const filter = $('treeFilter').value.trim().toLowerCase();
  const sum = RBXL.summarize(state.doc);
  $('treeStats').textContent =
    fmtNum(sum.instanceCount) + ' instances across ' + sum.classCount + ' classes' +
    (sum.problems.length ? '  -  ' + sum.problems.length + ' property issues' : '');

  // Services first, then everything else, each alphabetical -- the order the
  // Explorer in Studio shows.
  const roots = state.doc.roots.slice().sort((a, b) => a.name.localeCompare(b.name));

  // With a filter, show only branches that contain a match, expanded.
  const matches = filter ? new Set() : null;
  if (filter) {
    for (const inst of state.doc.instances.values()) {
      if (inst.name.toLowerCase().includes(filter) ||
          inst.className.toLowerCase().includes(filter)) {
        for (let n = inst; n; n = n.parent) matches.add(n);
      }
    }
  }

  for (const r of roots) {
    if (matches && !matches.has(r)) continue;
    host.append(nodeEl(r, matches, 0));
  }
  if (!host.childNodes.length) host.textContent = 'Nothing matches "' + filter + '".';
}

function nodeEl(inst, matches, depth) {
  const wrap = document.createElement('div');

  const row = document.createElement('div');
  row.className = 'node' + (RBXL.SCRIPT_CLASSES.has(inst.className) ? ' isScript' : '');

  const kids = inst.children
    .filter(c => !matches || matches.has(c))
    .sort((a, b) => a.name.localeCompare(b.name));

  const tw = document.createElement('span');
  tw.className = 'twisty' + (kids.length ? '' : ' leaf');
  // Deep trees stay collapsed by default; a filter expands what it matched.
  let open = !!matches || depth < 1;
  tw.textContent = kids.length ? (open ? '-' : '+') : '.';

  const nm = document.createElement('span');
  nm.className = 'nname';
  nm.textContent = inst.name;
  const cl = document.createElement('span');
  cl.className = 'ncls';
  cl.textContent = inst.className;
  row.append(tw, nm, cl);

  if (kids.length) {
    const kc = document.createElement('span');
    kc.className = 'nkids';
    kc.textContent = '(' + kids.length + ')';
    row.append(kc);
  }

  // Clicking a script jumps straight to it in the Scripts tab.
  if (RBXL.SCRIPT_CLASSES.has(inst.className)) {
    nm.style.cursor = 'pointer';
    nm.onclick = () => {
      const sc = state.scripts.find(s => s.ref === inst.ref);
      if (sc) { switchTab('scripts'); renderScript(sc); }
    };
  }

  wrap.append(row);

  if (kids.length) {
    const box = document.createElement('div');
    box.className = 'kids';
    box.hidden = !open;
    let built = false;
    const build = () => {
      if (built) return;
      for (const c of kids) box.append(nodeEl(c, matches, depth + 1));
      built = true;
    };
    if (open) build();
    const toggle = () => {
      open = !open;
      build();
      box.hidden = !open;
      tw.textContent = open ? '-' : '+';
    };
    tw.onclick = toggle;
    cl.style.cursor = 'pointer';
    cl.onclick = toggle;
    wrap.append(box);
  }
  return wrap;
}

// ------------------------------------------------------------------ scripts

function renderScriptList() {
  const ul = $('scriptItems');
  ul.textContent = '';
  const filter = $('scriptFilter').value.trim().toLowerCase();
  const list = state.scripts.filter(s =>
    !filter || s.path.toLowerCase().includes(filter) || s.className.toLowerCase().includes(filter));

  if (!list.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = state.scripts.length ? 'No scripts match.' : 'This place has no scripts.';
    ul.append(li);
    return;
  }

  for (const s of list) {
    const li = document.createElement('li');
    li.className =
      (state.current && state.current.ref === s.ref ? 'active ' : '') +
      (state.edits.has(s.ref) ? 'dirty' : '');
    const n = document.createElement('span');
    n.className = 'sname';
    n.textContent = s.name;
    const m = document.createElement('span');
    m.className = 'smeta';
    m.textContent = s.className + '  -  ' + s.path.split('.').slice(0, -1).join('.') +
                    (s.disabled ? '  -  Disabled' : '');
    li.append(n, m);
    li.onclick = () => renderScript(s);
    ul.append(li);
  }
}

function renderScript(s) {
  state.current = s;
  const ta = $('scriptSource');
  if (!s) {
    $('scriptName').textContent = 'No script selected';
    $('scriptPath').textContent = '';
    ta.value = '';
    ta.disabled = true;
    $('saveBtn').disabled = true;
    $('revertBtn').disabled = true;
    renderScriptList();
    return;
  }
  $('scriptName').textContent = s.name + '  (' + s.className + ')';
  $('scriptPath').textContent = s.path;
  ta.disabled = false;
  ta.value = state.edits.has(s.ref) ? state.edits.get(s.ref) : s.source;
  setSaveState('');
  updateDirty();
  renderScriptList();
}

function setSaveState(text, kind) {
  const el = $('saveState');
  el.textContent = text;
  el.className = 'savestate' + (kind ? ' ' + kind : '');
}

function updateDirty() {
  const s = state.current;
  if (!s) return;
  const dirty = $('scriptSource').value !== s.source;
  if (dirty) state.edits.set(s.ref, $('scriptSource').value);
  else state.edits.delete(s.ref);
  $('saveBtn').disabled = !dirty;
  $('revertBtn').disabled = !dirty;
  if (dirty) setSaveState('unsaved changes', '');
  renderScriptList();
}

async function saveScript() {
  const s = state.current;
  if (!s) return;
  const source = $('scriptSource').value;
  $('saveBtn').disabled = true;
  setSaveState('saving...');
  try {
    await api('/api/places/' + state.selected.id + '/script', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ typeIndex: s.typeIndex, indexInClass: s.indexInClass, source }),
    });
    // Re-read the file so the in-memory document matches what is now on disk.
    s.source = source;
    state.edits.delete(s.ref);
    setSaveState('saved to place', 'ok');
    updateDirty();
    await loadPlaces();
    toast('Saved ' + s.path);
  } catch (e) {
    setSaveState('save failed', 'err');
    $('saveBtn').disabled = false;
    toast('Save failed: ' + e.message, true);
  }
}

// ------------------------------------------------------------------- launch

async function buildLaunch() {
  if (!state.selected) return;
  const cfg = {
    playerPath: $('playerPath').value.trim() || undefined,
    userName: $('userName').value.trim() || 'Player',
    userId: Number($('userId').value) || 1,
    serverPort: Number($('serverPort').value) || 53640,
  };
  try {
    const d = await api('/api/places/' + state.selected.id + '/launch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cfg),
    });
    state.session = d;
    $('cmdOut').textContent = d.commandLine;
    $('joinOut').textContent = d.joinScript;
    $('launchOut').hidden = false;
    renderHits([]);
    toast('Launch built. Run the command, or download the .bat.');
  } catch (e) {
    toast('Could not build launch: ' + e.message, true);
  }
}

function renderHits(hits) {
  const ul = $('hits');
  ul.textContent = '';
  if (!hits.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'No requests yet. They appear once the player starts.';
    ul.append(li);
    return;
  }
  for (const h of hits) {
    const li = document.createElement('li');
    const w = document.createElement('span');
    w.className = 'when';
    w.textContent = h.at.slice(11, 19);
    li.append(w, document.createTextNode(' ' + h.what));
    ul.append(li);
  }
}

function downloadBat() {
  if (!state.session) return;
  const name = (state.selected.name || 'place').replace(/[^\w.-]+/g, '_');
  const blob = new Blob([state.session.batch], { type: 'application/bat' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'play-' + name + '.bat';
  a.click();
  URL.revokeObjectURL(a.href);
}

// --------------------------------------------------------------------- tabs

function disposeViewer() {
  if (state.viewer) {
    state.viewer.dispose();
    state.viewer = null;
    state.viewerPlaceId = null;
  }
  const ov = $('playOverlay');
  if (ov) ov.hidden = false;
  $('hud').hidden = true;
  $('crosshair').hidden = true;
  $('playBtn').disabled = false;
  $('playBtn').textContent = 'Render and play';
}

// The renderer only runs while its tab is open: a hidden canvas should not
// hold a requestAnimationFrame loop.
function onTabChanged(which) {
  if (!state.viewer) return;
  if (which === 'play') state.viewer.start(); else state.viewer.stop();
}

async function startViewer() {
  if (!state.doc) return;
  const btn = $('playBtn');
  btn.disabled = true;
  btn.textContent = 'Building geometry...';
  $('playNote').textContent = 'Reading parts out of the place file.';

  try {
    // Yield once so the button text paints before the heavy work starts.
    await new Promise(r => setTimeout(r, 16));
    const sceneData = Scene.build(state.doc);
    if (!sceneData.parts.length) throw new Error('this place has nothing to draw');

    btn.textContent = 'Uploading to the GPU...';
    await new Promise(r => setTimeout(r, 16));

    const mod = await import('/play.js');
    const spawn = Scene.spawnPoint(sceneData);
    state.viewer = mod.createViewer($('view'), sceneData, {
      spawn,
      onFrame: (st) => {
        $('hudFps').textContent = st.fps + ' fps';
        const p = st.position;
        $('hudPos').textContent =
          p[0].toFixed(0) + ', ' + p[1].toFixed(0) + ', ' + p[2].toFixed(0);
        $('hudMode').textContent = st.flying ? 'flying' : (st.onGround ? 'on ground' : 'falling');
      },
    });
    state.viewerPlaceId = state.selected.id;
    // Handy from the console: __viewer.teleport([x,y,z]), __viewer.state
    window.__viewer = state.viewer;
    window.__scene = sceneData;
    state.viewer.start();
    $('playOverlay').hidden = true;
    $('hud').hidden = false;
    $('crosshair').hidden = false;
    toast(sceneData.parts.length.toLocaleString('en-US') + ' parts rendered. Click the view to look around.');
  } catch (e) {
    btn.disabled = false;
    btn.textContent = 'Render and play';
    $('playNote').textContent = 'Could not render: ' + e.message;
    toast('Render failed: ' + e.message, true);
  }
}

function showPane(which) {
  for (const id of ['placeholder', 'explorer', 'scripts', 'play', 'launch', 'log']) {
    const el = $('pane-' + id);
    if (el) el.hidden = (id !== which);
  }
}
function switchTab(which) {
  state.tab = which;
  for (const t of document.querySelectorAll('.tab')) {
    t.classList.toggle('active', t.dataset.tab === which);
  }
  showPane(state.selected ? which : 'placeholder');
  onTabChanged(which);
}

// -------------------------------------------------------------------- polling

async function poll() {
  try {
    const d = await api('/api/log');
    $('logOut').textContent = d.lines.map(l => '[' + l.at.slice(11, 19) + '] ' + l.line).join('\n');
    setStatus('ok', 'server running');
  } catch (e) {
    setStatus('bad', 'server unreachable');
  }
  if (state.session) {
    try {
      const d = await api('/api/sessions');
      const s = d.sessions.find(x => x.sessionId === state.session.sessionId);
      if (s) renderHits(s.hits);
    } catch (e) { /* shown by the status dot */ }
  }
}

// ----------------------------------------------------------------- wiring up

$('pickBtn').onclick = () => $('fileInput').click();
$('fileInput').onchange = (e) => { uploadFiles([...e.target.files]); e.target.value = ''; };

const dz = $('dropzone');
for (const ev of ['dragenter', 'dragover']) {
  dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('hot'); });
}
for (const ev of ['dragleave', 'drop']) {
  dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('hot'); });
}
dz.addEventListener('drop', (e) => uploadFiles([...e.dataTransfer.files]));
// A drop anywhere else should not make the browser navigate to the file.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

for (const t of document.querySelectorAll('.tab')) {
  t.onclick = () => switchTab(t.dataset.tab);
}

$('treeFilter').oninput = () => renderTree();
$('scriptFilter').oninput = () => renderScriptList();
$('scriptSource').oninput = () => updateDirty();
$('saveBtn').onclick = saveScript;
$('revertBtn').onclick = () => {
  if (!state.current) return;
  $('scriptSource').value = state.current.source;
  updateDirty();
  setSaveState('reverted');
};
// Ctrl/Cmd+S saves the open script.
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') {
    e.preventDefault();
    if (!$('saveBtn').disabled) saveScript();
  }
});

$('playBtn').onclick = startViewer;
$('buildLaunchBtn').onclick = buildLaunch;
$('dlBat').onclick = downloadBat;
$('clearLogView').onclick = () => { $('logOut').textContent = ''; };
for (const b of document.querySelectorAll('[data-copy]')) {
  b.onclick = async () => {
    try {
      await navigator.clipboard.writeText($(b.dataset.copy).textContent);
      toast('Copied');
    } catch (e) {
      toast('Clipboard blocked; select the text instead', true);
    }
  };
}

// Warn before leaving with unsaved script edits.
window.addEventListener('beforeunload', (e) => {
  if (state.edits.size) { e.preventDefault(); e.returnValue = ''; }
});

$('exeNote').textContent =
  'This repo contains no built player. Build WindowsClient, then point this at the ' +
  'resulting executable. Until then the command and .bat are still generated so you ' +
  'can see exactly what will run.';

switchTab('explorer');
loadPlaces();
poll();
setInterval(poll, 2000);
