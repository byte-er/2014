'use strict';
// WebLauncher -- a local site for this engine: upload places, inspect and edit
// their scripts, and launch the desktop player into them.
//
// No dependencies, no build step: node server.js
//
// It serves two audiences on the same port:
//   /api/*  and the static site   -> your browser
//   /Game/*, /asset, /Login/*     -> the desktop player

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const RBXL = require('./lib/rbxl.js');
const LAUNCH = require('./lib/launch.js');
const SIGN = require('./lib/sign.js');

const ROOT = __dirname;
const PLACES_DIR = path.join(ROOT, 'places');
const KEYS_DIR = path.join(ROOT, 'keys');
const INDEX_FILE = path.join(PLACES_DIR, 'index.json');
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '127.0.0.1';

// Upload ceiling. Generous for a place file, bounded so a stray request cannot
// exhaust memory.
const MAX_UPLOAD = 256 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

// ------------------------------------------------------------------ storage

function loadIndex() {
  try {
    return JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
  } catch (e) {
    return { nextId: 1, places: [] };
  }
}
function saveIndex(ix) {
  fs.mkdirSync(PLACES_DIR, { recursive: true });
  fs.writeFileSync(INDEX_FILE, JSON.stringify(ix, null, 2));
}
function placeFile(id) { return path.join(PLACES_DIR, id + '.rbxl'); }
function findPlace(ix, id) { return ix.places.find(p => p.id === Number(id)); }

// Reads a place and caches the derived summary, so the place list does not
// re-parse a 28k-instance file on every request.
const statCache = new Map();
function placeStats(place) {
  const file = placeFile(place.id);
  const st = fs.statSync(file);
  const key = place.id + ':' + st.mtimeMs + ':' + st.size;
  if (statCache.has(key)) return statCache.get(key);

  let out;
  try {
    const doc = RBXL.parse(new Uint8Array(fs.readFileSync(file)));
    const sum = RBXL.summarize(doc);
    const scripts = RBXL.listScripts(doc);
    out = {
      ok: true,
      bytes: st.size,
      instanceCount: sum.instanceCount,
      classCount: sum.classCount,
      scriptCount: scripts.length,
      partCount: (sum.counts.Part || 0) + (sum.counts.WedgePart || 0) +
                 (sum.counts.TrussPart || 0) + (sum.counts.CornerWedgePart || 0),
      problems: sum.problems,
    };
  } catch (e) {
    out = { ok: false, bytes: st.size, error: e.message };
  }
  statCache.set(key, out);
  return out;
}

// ------------------------------------------------------------------- signing

// The signing key lives in keys/ and is made once, on first start. It is yours,
// not Roblox's: the original private key is not in this repo. For the player to
// accept what it signs, the matching public blob has to be compiled into the
// client -- see /api/keys, and the README.
let signingKey = null;

function loadOrCreateKey() {
  const priv = path.join(KEYS_DIR, 'private.pem');
  const pub = path.join(KEYS_DIR, 'public.pem');
  try {
    signingKey = {
      privatePem: fs.readFileSync(priv, 'utf8'),
      publicPem: fs.readFileSync(pub, 'utf8'),
      created: fs.statSync(priv).mtime.toISOString(),
    };
    log('loaded signing key from keys/');
  } catch (e) {
    const kp = SIGN.generateKeyPair();
    fs.mkdirSync(KEYS_DIR, { recursive: true });
    // The private key is a secret: keep it owner-readable.
    fs.writeFileSync(priv, kp.privatePem, { mode: 0o600 });
    fs.writeFileSync(pub, kp.publicPem);
    fs.writeFileSync(path.join(KEYS_DIR, 'rbxPrivate.blob'), SIGN.privateKeyBlob(kp.privatePem), { mode: 0o600 });
    signingKey = Object.assign({ created: new Date().toISOString() }, kp);
    log('generated a new ' + SIGN.BITS + '-bit signing key in keys/');
  }
}

// Passed into buildJoinScript so the body it builds is the body that is signed.
function signer() {
  if (!signingKey) return null;
  return (body) => SIGN.signScript(body, signingKey.privatePem);
}

// --------------------------------------------------------------- responding

function send(res, code, body, type) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  res.writeHead(code, {
    'Content-Type': type || 'text/plain; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}
function sendJson(res, code, obj) {
  send(res, code, JSON.stringify(obj, null, 2), MIME['.json']);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', c => {
      total += c.length;
      if (total > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Serves files from the site directories only. Paths are resolved and then
// checked to be inside an allowed root, so "../" cannot escape.
const STATIC_ROOTS = [path.join(ROOT, 'public'), path.join(ROOT, 'lib')];
// The standalone client is served under /client/ during development; the
// shipped build is a single inlined file and needs none of this.
const CLIENT_ROOT = path.join(ROOT, 'client');
function serveStatic(res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  if (rel === '/client' || rel === '/client/') rel = '/client/index.html';
  if (rel.startsWith('/client/')) {
    const full = path.resolve(CLIENT_ROOT, '.' + rel.slice('/client'.length));
    if (full === CLIENT_ROOT || full.startsWith(CLIENT_ROOT + path.sep)) {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        return send(res, 200, fs.readFileSync(full),
                    MIME[path.extname(full)] || 'application/octet-stream');
      }
    }
    return send(res, 404, 'not found');
  }
  for (const base of STATIC_ROOTS) {
    const full = path.resolve(base, '.' + rel);
    if (full !== base && !full.startsWith(base + path.sep)) continue;
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
    return send(res, 200, fs.readFileSync(full), MIME[path.extname(full)] || 'application/octet-stream');
  }
  return send(res, 404, 'not found');
}

// ------------------------------------------------------------ session state

// One entry per launch, so the player's follow-up requests can be matched back
// to the place it was told to join.
const sessions = new Map();

function makeSession(place, cfg) {
  const id = crypto.randomUUID();
  const s = {
    sessionId: id,
    placeId: place.id,
    placeName: place.name,
    clientTicket: crypto.randomBytes(16).toString('hex'),
    created: new Date().toISOString(),
    userName: cfg.userName || 'Player',
    userId: cfg.userId || 1,
    serverPort: cfg.serverPort || 53640,
    machineAddress: cfg.machineAddress || '127.0.0.1',
    hits: [],
  };
  sessions.set(id, s);
  return s;
}

// Everything the player asks for is recorded, so the launch log in the UI shows
// how far the client actually got.
function note(sessionId, what) {
  const s = sessions.get(sessionId);
  if (s) s.hits.push({ at: new Date().toISOString(), what });
  log(what + (sessionId ? '  [session ' + sessionId.slice(0, 8) + ']' : ''));
}

const logLines = [];
function log(line) {
  const entry = { at: new Date().toISOString(), line };
  logLines.push(entry);
  if (logLines.length > 500) logLines.shift();
  console.log('[' + entry.at.slice(11, 19) + '] ' + line);
}

function baseUrlFor(req) {
  const host = req.headers.host || (HOST + ':' + PORT);
  return 'http://' + host + '/';
}

function launchOpts(req, s, place) {
  return {
    baseUrl: baseUrlFor(req),
    placeId: place.id,
    placeName: place.name,
    sessionId: s.sessionId,
    clientTicket: s.clientTicket,
    machineAddress: s.machineAddress,
    serverPort: s.serverPort,
    userId: s.userId,
    userName: s.userName,
    characterAppearance: '',
    membershipType: 'None',
    accountAge: 365,
    sign: signer(),
  };
}

// -------------------------------------------------------------------- routes

async function handle(req, res, url) {
  const p = url.pathname;
  const q = url.searchParams;

  // ---- site API ----

  if (p === '/api/places' && req.method === 'GET') {
    const ix = loadIndex();
    return sendJson(res, 200, {
      places: ix.places.map(pl => Object.assign({}, pl, { stats: placeStats(pl) })),
    });
  }

  if (p === '/api/places' && req.method === 'POST') {
    const name = decodeURIComponent(req.headers['x-place-name'] || 'Untitled Place');
    let body;
    try {
      body = await readBody(req, MAX_UPLOAD);
    } catch (e) {
      return sendJson(res, 413, { error: e.message });
    }
    if (!body.length) return sendJson(res, 400, { error: 'empty upload' });

    // Reject anything the engine could not load, before it reaches the list.
    let summary;
    try {
      summary = RBXL.summarize(RBXL.parse(new Uint8Array(body)));
    } catch (e) {
      return sendJson(res, 400, { error: 'not a binary ROBLOX place: ' + e.message });
    }

    const ix = loadIndex();
    const id = ix.nextId++;
    fs.mkdirSync(PLACES_DIR, { recursive: true });
    fs.writeFileSync(placeFile(id), body);
    const place = {
      id,
      name: name.replace(/\.rbxlx?$/i, '').replace(/^[0-9a-f]{8}-/, '') || 'Untitled Place',
      uploaded: new Date().toISOString(),
    };
    ix.places.push(place);
    saveIndex(ix);
    log('uploaded place ' + id + ' "' + place.name + '" (' + summary.instanceCount + ' instances)');
    return sendJson(res, 201, { place: Object.assign({}, place, { stats: placeStats(place) }) });
  }

  let m;
  if ((m = p.match(/^\/api\/places\/(\d+)$/))) {
    const ix = loadIndex();
    const place = findPlace(ix, m[1]);
    if (!place) return sendJson(res, 404, { error: 'no such place' });

    if (req.method === 'DELETE') {
      ix.places = ix.places.filter(x => x.id !== place.id);
      saveIndex(ix);
      try { fs.unlinkSync(placeFile(place.id)); } catch (e) { /* already gone */ }
      log('deleted place ' + place.id + ' "' + place.name + '"');
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'PATCH') {
      const body = JSON.parse((await readBody(req, 1 << 16)).toString('utf8') || '{}');
      if (body.name) { place.name = String(body.name).slice(0, 120); saveIndex(ix); }
      return sendJson(res, 200, { place });
    }
  }

  // Raw bytes, for the browser to parse client-side.
  if ((m = p.match(/^\/api\/places\/(\d+)\/file$/))) {
    const place = findPlace(loadIndex(), m[1]);
    if (!place) return sendJson(res, 404, { error: 'no such place' });
    return send(res, 200, fs.readFileSync(placeFile(place.id)), 'application/octet-stream');
  }

  // Replace one script's Source, in place, in the stored file.
  if ((m = p.match(/^\/api\/places\/(\d+)\/script$/)) && req.method === 'POST') {
    const place = findPlace(loadIndex(), m[1]);
    if (!place) return sendJson(res, 404, { error: 'no such place' });
    const body = JSON.parse((await readBody(req, 8 << 20)).toString('utf8'));
    if (typeof body.typeIndex !== 'number' || typeof body.indexInClass !== 'number' ||
        typeof body.source !== 'string') {
      return sendJson(res, 400, { error: 'need typeIndex, indexInClass and source' });
    }
    const file = placeFile(place.id);
    const before = new Uint8Array(fs.readFileSync(file));
    let after;
    try {
      after = RBXL.setScriptSource(before, body.typeIndex, body.indexInClass, body.source);
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    // Re-parse before committing: a file the parser cannot read is a file the
    // engine cannot load, so it never reaches disk.
    try {
      const check = RBXL.parse(after);
      if (check.problems.length) throw new Error(check.problems[0]);
    } catch (e) {
      return sendJson(res, 500, { error: 'refusing to save, result would not parse: ' + e.message });
    }
    fs.writeFileSync(file, Buffer.from(after));
    log('saved script in place ' + place.id + ' (' + before.length + ' -> ' + after.length + ' bytes)');
    return sendJson(res, 200, { ok: true, bytes: after.length });
  }

  // Build a launch: makes a session and returns everything needed to start.
  if ((m = p.match(/^\/api\/places\/(\d+)\/launch$/)) && req.method === 'POST') {
    const place = findPlace(loadIndex(), m[1]);
    if (!place) return sendJson(res, 404, { error: 'no such place' });
    const cfg = JSON.parse((await readBody(req, 1 << 16)).toString('utf8') || '{}');
    const s = makeSession(place, cfg);
    const opts = launchOpts(req, s, place);
    const { args, launcherUrl } = LAUNCH.buildPlayerArgs(opts);
    log('launch requested for place ' + place.id + ' as "' + s.userName + '"');
    return sendJson(res, 200, {
      sessionId: s.sessionId,
      args,
      launcherUrl,
      commandLine: (cfg.playerPath || 'RobloxPlayerBeta.exe') + ' ' +
                   args.map(LAUNCH.quoteWin).join(' '),
      batch: LAUNCH.buildBatch(Object.assign({ playerPath: cfg.playerPath }, opts)),
      uri: LAUNCH.buildProtocolUri(opts),
      joinScript: LAUNCH.buildJoinScript(opts).text,
      signed: !!signingKey,
      placeLauncherResponse: LAUNCH.buildPlaceLauncherResponse(opts),
    });
  }

  if (p === '/api/sessions' && req.method === 'GET') {
    return sendJson(res, 200, {
      sessions: [...sessions.values()].slice(-25).reverse(),
    });
  }
  if (p === '/api/keys' && req.method === 'GET') {
    if (!signingKey) return sendJson(res, 503, { error: 'no signing key' });
    const blob = SIGN.publicKeyBlob(signingKey.publicPem).toString('base64');
    return sendJson(res, 200, {
      created: signingKey.created,
      bits: SIGN.BITS,
      publicKeyBlob: blob,
      // The exact line to replace in the client.
      cryptLine: '\tstatic const char* keyB64 = "' + blob + '";',
      cryptFile: 'Base/rbx/Crypt.cpp',
      cryptLineNumber: 15,
    });
  }

  if (p === '/api/log' && req.method === 'GET') {
    return sendJson(res, 200, { lines: logLines.slice(-200) });
  }

  // ---- what the desktop player requests ----

  // Step 2: the place launcher.
  if (p === '/Game/PlaceLauncher.ashx') {
    const sessionId = q.get('sessionId');
    const placeId = Number(q.get('placeId'));
    const place = findPlace(loadIndex(), placeId);
    if (!place) {
      log('PlaceLauncher for unknown place ' + placeId);
      return sendJson(res, 200, { status: 0 }); // RETRY rather than a hard failure
    }
    const s = sessions.get(sessionId) || makeSession(place, {});
    note(s.sessionId, 'player requested PlaceLauncher for place ' + placeId);
    return sendJson(res, 200, LAUNCH.buildPlaceLauncherResponse(launchOpts(req, s, place)));
  }

  // Step 3: the join script.
  if (p === '/Game/Join.ashx') {
    const sessionId = q.get('sessionId');
    const placeId = Number(q.get('placeId'));
    const place = findPlace(loadIndex(), placeId);
    if (!place) return send(res, 404, 'no such place');
    const s = sessions.get(sessionId) || makeSession(place, {});
    note(s.sessionId, 'player fetched the join script for place ' + placeId);
    const script = LAUNCH.buildJoinScript(launchOpts(req, s, place));
    note(s.sessionId, script.signed
      ? 'join script served, signed with your key'
      : 'join script served UNSIGNED - the player will reject it');
    return send(res, 200, script.text, 'text/plain');
  }

  // The place file itself, by asset id == place id.
  if (p === '/asset' || p === '/asset/') {
    const id = Number(q.get('id'));
    const place = findPlace(loadIndex(), id);
    if (!place) return send(res, 404, 'no such asset');
    note(q.get('sessionId'), 'player downloaded asset ' + id + ' ("' + place.name + '")');
    return send(res, 200, fs.readFileSync(placeFile(place.id)), 'application/octet-stream');
  }

  // Authentication is a no-op here: there is no account system to talk to.
  if (p === '/Login/Negotiate.ashx') {
    note(q.get('sessionId'), 'player negotiated authentication');
    return send(res, 200, '');
  }
  if (p === '/Game/Ping.ashx') {
    note(q.get('sessionId'), 'player pinged');
    return send(res, 200, '');
  }

  // ---- the site itself ----
  if (req.method === 'GET') return serveStatic(res, p);
  return send(res, 404, 'not found');
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  handle(req, res, url).catch(err => {
    log('ERROR ' + req.method + ' ' + url.pathname + ': ' + err.message);
    if (!res.headersSent) sendJson(res, 500, { error: err.message });
  });
});

// On an empty library, import anything sitting in seed/ so the site is usable
// the first time it is started. Runs once: after this the index is not empty.
function seedIfEmpty() {
  const ix = loadIndex();
  if (ix.places.length) return;
  const dir = path.join(ROOT, 'seed');
  if (!fs.existsSync(dir)) return;

  for (const file of fs.readdirSync(dir).sort()) {
    if (!/\.rbxlx?$|\.rbxmx?$/i.test(file)) continue;
    const body = fs.readFileSync(path.join(dir, file));
    try {
      RBXL.parse(new Uint8Array(body)); // skip anything unreadable
    } catch (e) {
      console.log('skipping seed file "' + file + '": ' + e.message);
      continue;
    }
    const id = ix.nextId++;
    fs.mkdirSync(PLACES_DIR, { recursive: true });
    fs.writeFileSync(placeFile(id), body);
    ix.places.push({
      id,
      name: file.replace(/\.rbxlx?$|\.rbxmx?$/i, ''),
      uploaded: new Date().toISOString(),
    });
    console.log('seeded place ' + id + ' from "' + file + '"');
  }
  if (ix.places.length) saveIndex(ix);
}

server.listen(PORT, HOST, () => {
  fs.mkdirSync(PLACES_DIR, { recursive: true });
  loadOrCreateKey();
  seedIfEmpty();
  const ix = loadIndex();
  console.log('WebLauncher on http://' + HOST + ':' + PORT + '  (' + ix.places.length + ' place(s))');
});
