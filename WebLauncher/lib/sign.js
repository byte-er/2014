'use strict';
// Script signing, matching what the client actually verifies.
//
// Chain, read off this repo:
//   ContentProvider::verifyScriptSignature (App/util/ContentProvider.cpp:285)
//     expects the text to start "--rbxsig%<base64>%", and everything after the
//     closing % is what was signed.
//   Crypt::verifySignatureBase64 (Base/rbx/Crypt.cpp:46)
//     SHA-1 hashes that remainder and checks it with CryptVerifySignature
//     against the RSA-1024 public key baked in at Crypt.cpp:15 -- after
//     REVERSING the signature bytes, because CryptoAPI is little-endian while
//     .NET (which produced the signatures) is big-endian.
//
// The matching private key, Server/RobloxWebSite/Game/rbxPrivate.blob, is not
// in this repo and never leaked with the source, so nothing here can produce a
// signature the stock client accepts. What this does instead is generate YOUR
// key pair and sign with it; you paste the generated public blob into
// Crypt.cpp so your build trusts your key. That is the same arrangement the
// original had, with your key in place of Roblox's.

const crypto = require('crypto');

const BITS = 1024;          // Crypt.cpp's key is 1024-bit; keep the blob shape identical
const PUBEXP = 65537;

// ------------------------------------------------------------------ key pair

function generateKeyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: BITS,
    publicExponent: PUBEXP,
  });
  return {
    privatePem: privateKey.export({ type: 'pkcs1', format: 'pem' }),
    publicPem: publicKey.export({ type: 'pkcs1', format: 'pem' }),
  };
}

// JWK gives the key's numbers as base64url, big-endian and minimally sized.
// CryptoAPI blobs want them little-endian and padded to a fixed width.
function leField(b64u, width) {
  const be = Buffer.from(b64u, 'base64url');
  const out = Buffer.alloc(width);
  for (let i = 0; i < be.length && i < width; i++) out[i] = be[be.length - 1 - i];
  return out;
}

// PUBLICKEYBLOB: the value that replaces keyB64 in Base/rbx/Crypt.cpp.
// Verified against the shipped key, which decodes to exactly this shape:
// bType 6, bVersion 2, aiKeyAlg 0xA400, "RSA1", 1024, 65537, 128-byte modulus.
function publicKeyBlob(publicPem) {
  const jwk = crypto.createPublicKey(publicPem).export({ format: 'jwk' });
  const head = Buffer.alloc(20);
  head[0] = 0x06;                       // PUBLICKEYBLOB
  head[1] = 0x02;                       // CUR_BLOB_VERSION
  head.writeUInt16LE(0, 2);             // reserved
  head.writeUInt32LE(0x0000a400, 4);    // CALG_RSA_KEYX
  head.write('RSA1', 8, 'ascii');
  head.writeUInt32LE(BITS, 12);
  head.writeUInt32LE(PUBEXP, 16);
  return Buffer.concat([head, leField(jwk.n, BITS / 8)]);
}

// PRIVATEKEYBLOB, the format the C# ScriptSigner loads via ImportCspBlob.
// Writing this lets the existing ScriptSigner project be used with your key:
// drop it in as Server/RobloxWebSite/Game/rbxPrivate.blob.
function privateKeyBlob(privatePem) {
  const jwk = crypto.createPrivateKey(privatePem).export({ format: 'jwk' });
  const half = BITS / 16;
  const head = Buffer.alloc(20);
  head[0] = 0x07;                       // PRIVATEKEYBLOB
  head[1] = 0x02;
  head.writeUInt16LE(0, 2);
  head.writeUInt32LE(0x0000a400, 4);
  head.write('RSA2', 8, 'ascii');
  head.writeUInt32LE(BITS, 12);
  head.writeUInt32LE(PUBEXP, 16);
  return Buffer.concat([
    head,
    leField(jwk.n, BITS / 8),
    leField(jwk.p, half),
    leField(jwk.q, half),
    leField(jwk.dp, half),
    leField(jwk.dq, half),
    leField(jwk.qi, half),
    leField(jwk.d, BITS / 8),
  ]);
}

// -------------------------------------------------------------------- signing

// The bytes that get hashed are the bytes served over the wire: the C++ side
// hashes std::string data directly, so this must not re-encode.
function messageBytes(text) {
  return Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8');
}

// Produces the base64 signature, byte-reversed the way the client expects.
function createSignature(text, privatePem) {
  const sig = crypto.sign('sha1', messageBytes(text), {
    key: privatePem,
    padding: crypto.constants.RSA_PKCS1_PADDING,
  });
  return Buffer.from(sig).reverse().toString('base64');
}

// The same check the client runs, so a signature can be proven good locally
// instead of only at the player.
function verifySignature(text, signatureB64, publicPem) {
  const rev = Buffer.from(signatureB64, 'base64');
  const sig = Buffer.from(rev).reverse();   // undo the client-side reversal
  return crypto.verify('sha1', messageBytes(text), {
    key: publicPem,
    padding: crypto.constants.RSA_PKCS1_PADDING,
  }, sig);
}

// "--rbxsig%<sig>%" + body. ContentProvider finds the closing % and verifies
// everything after it, so the prefix itself is outside the signed region.
function signScript(text, privatePem) {
  return '--rbxsig%' + createSignature(text, privatePem) + '%' + text;
}

// Splits a signed script back into its parts, for checking one.
function parseSigned(text) {
  const header = '--rbxsig%';
  if (!text.startsWith(header)) return null;
  const end = text.indexOf('%', header.length);
  if (end === -1) return null;
  return { signature: text.slice(header.length, end), body: text.slice(end + 1) };
}

module.exports = {
  BITS, generateKeyPair, publicKeyBlob, privateKeyBlob,
  createSignature, verifySignature, signScript, parseSigned,
};
