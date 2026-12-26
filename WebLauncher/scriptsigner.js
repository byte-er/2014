#!/usr/bin/env node
'use strict';
// Command-line signer: the job ScriptSigner/ScriptSigner/Program.cs does, but
// runnable here. Program.cs reads Server/RobloxWebSite/Game/rbxPrivate.blob and
// writes "<file>.sgnd"; this uses the key in keys/ and does the same, in the
// format ContentProvider::verifyScriptSignature expects.
//
//   node scriptsigner.js keyinfo              what to paste into Crypt.cpp
//   node scriptsigner.js sign <file>...       writes <file>.sgnd
//   node scriptsigner.js verify <file>...     checks a signed file
//   node scriptsigner.js newkey [--force]     makes a fresh key pair

const fs = require('fs');
const path = require('path');
const SIGN = require('./lib/sign.js');

const KEYS = path.join(__dirname, 'keys');
const PRIV = path.join(KEYS, 'private.pem');
const PUB = path.join(KEYS, 'public.pem');
const BLOB = path.join(KEYS, 'rbxPrivate.blob');

function makeKey(force) {
  if (fs.existsSync(PRIV) && !force) {
    console.error('A key already exists in keys/. Pass --force to replace it.');
    console.error('Replacing it invalidates everything signed with the old key,');
    console.error('and the client must be rebuilt with the new public blob.');
    process.exit(1);
  }
  const kp = SIGN.generateKeyPair();
  fs.mkdirSync(KEYS, { recursive: true });
  fs.writeFileSync(PRIV, kp.privatePem, { mode: 0o600 });
  fs.writeFileSync(PUB, kp.publicPem);
  fs.writeFileSync(BLOB, SIGN.privateKeyBlob(kp.privatePem), { mode: 0o600 });
  console.log('Wrote keys/private.pem, keys/public.pem and keys/rbxPrivate.blob');
  return kp;
}

function loadKey() {
  if (!fs.existsSync(PRIV)) return makeKey(false);
  return {
    privatePem: fs.readFileSync(PRIV, 'utf8'),
    publicPem: fs.readFileSync(PUB, 'utf8'),
  };
}

function keyInfo() {
  const kp = loadKey();
  const blob = SIGN.publicKeyBlob(kp.publicPem).toString('base64');
  console.log('Public key blob (' + SIGN.BITS + '-bit RSA, CryptoAPI PUBLICKEYBLOB):');
  console.log();
  console.log(blob);
  console.log();
  console.log('For the player to accept scripts signed with this key, replace the');
  console.log('keyB64 line in Base/rbx/Crypt.cpp (line 15) with:');
  console.log();
  console.log('\tstatic const char* keyB64 = "' + blob + '";');
  console.log();
  console.log('then rebuild the client. keys/rbxPrivate.blob is the same key in the');
  console.log('format the C# ScriptSigner loads, if you would rather use that tool:');
  console.log('copy it to Server/RobloxWebSite/Game/rbxPrivate.blob.');
}

function main() {
  const [cmd, ...args] = process.argv.slice(2);

  if (cmd === 'newkey') { makeKey(args.includes('--force')); return; }
  if (cmd === 'keyinfo' || !cmd) { keyInfo(); return; }

  if (cmd === 'sign') {
    if (!args.length) { console.error('usage: scriptsigner.js sign <file>...'); process.exit(1); }
    const kp = loadKey();
    for (const f of args) {
      const text = fs.readFileSync(f, 'utf8');
      const out = f + '.sgnd';
      fs.writeFileSync(out, SIGN.signScript(text, kp.privatePem));
      console.log('signed ' + f + ' -> ' + out);
    }
    return;
  }

  if (cmd === 'verify') {
    if (!args.length) { console.error('usage: scriptsigner.js verify <file>...'); process.exit(1); }
    const kp = loadKey();
    let bad = 0;
    for (const f of args) {
      const text = fs.readFileSync(f, 'utf8');
      const parsed = SIGN.parseSigned(text);
      if (!parsed) { console.log('NOT SIGNED  ' + f); bad++; continue; }
      const ok = SIGN.verifySignature(parsed.body, parsed.signature, kp.publicPem);
      console.log((ok ? 'ok          ' : 'BAD         ') + f);
      if (!ok) bad++;
    }
    process.exit(bad ? 1 : 0);
  }

  console.error('unknown command: ' + cmd);
  console.error('usage: scriptsigner.js [keyinfo|newkey|sign <file>...|verify <file>...]');
  process.exit(1);
}

main();
