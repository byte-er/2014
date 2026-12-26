# WebLauncher

A local site for this engine: upload `.rbxl` places, render and walk around them
in the browser, edit their scripts, sign them, and launch the desktop player
into them.

```bash
cd WebLauncher
node server.js
```

Then open <http://127.0.0.1:8080>. No dependencies and no build step; Node 18 or
newer (it uses `crypto.randomUUID` and the built-in `fetch` types).

## What it does

**Places.** Drag a `.rbxl` onto the page or use Upload. Every file is parsed
before it is stored, so a file the engine could not load never reaches the list.
Places live in `places/` and are kept out of git.

On the first start with an empty library, anything in `seed/` is imported
automatically, so a fresh checkout comes up with something to open. Place files
in `seed/` are gitignored too -- they are game files, not source.

**Explorer.** The instance tree, read from the real bytes in your browser using
the same parser the server uses. Filter by name or class; click a script to jump
to it.

**Scripts.** Every `Script`, `LocalScript` and `ModuleScript` in the place, with
its source. Edit and save (or Ctrl/Cmd+S) and the change is written back into the
stored `.rbxl`, so the next launch runs it.

**Play.** Renders the place in WebGL and drops you in to walk around: WASD to
move, Shift to run, Space to jump, F to fly, R to respawn, Esc to release the
mouse. Geometry is built in your browser from the same parse the Explorer uses.
One `InstancedMesh` per shape keeps a 26,000-part place at a few dozen draw
calls. Lighting comes from the place's own Lighting service.

What it does not do is run the place: there is no Lua VM and no physics
simulation, so scripts do not execute and nothing moves. It renders the world as
saved and lets you move through it, with gravity and collision against part
bounding boxes. Running the game itself is what the desktop player is for.

**Launch.** Generates the exact command line the player is started with, a
`.bat` you can double-click, and shows the join script the player will be
served. Once the player starts, every request it makes appears under Session
activity, so a failed join shows you how far it got.

## How the launch works

The player is started with `-a <authUrl> -t <ticket> -j <joinScriptUrl>`
(`WindowsClient/Application.cpp:962`) and then drives itself:

| Step | Request | Served by |
|---|---|---|
| 1 | `GET /Game/PlaceLauncher.ashx` | JSON with `status: 2` plus the auth and join URLs (`Application.cpp:248`) |
| 2 | `GET /Login/Negotiate.ashx` | a no-op; there is no account system here |
| 3 | `GET /Game/Join.ashx` | `<signature>\r\n{json}` -- the `\r\n{` is what routes it to `configurePlayer` (`Document.cpp:189`) |
| 4 | `GET /asset?id=N` | the place file |

The join script carries every key `Network/GameConfigurer.cpp` reads, so the
player does not fall back to defaults.

## Signing

The player will not accept a join script it cannot verify. The chain is:

- `verifyScriptSignature` (`App/util/ContentProvider.cpp:285`) requires the text
  to start `--rbxsig%<base64>%`, and signs everything after the closing `%`.
- `Crypt::verifySignatureBase64` (`Base/rbx/Crypt.cpp:46`) SHA-1 hashes that and
  checks it with RSA-1024 PKCS#1 against a public key compiled into the client,
  after reversing the signature bytes -- CryptoAPI is little-endian where the
  .NET signer was big-endian.

**The original private key is not in this repo.** `ScriptSigner/Program.cs`
loads it from `Server/RobloxWebSite/Game/rbxPrivate.blob`, which never shipped
with the source, so nothing here can produce a signature a stock client accepts.

What this does instead is generate **your** key and sign with it. On first start
the server writes `keys/private.pem`, `keys/public.pem` and
`keys/rbxPrivate.blob`, then signs every join script automatically. To make your
client trust that key:

```bash
node scriptsigner.js keyinfo
```

That prints a CryptoAPI `PUBLICKEYBLOB` in the same shape as the one the client
ships with. Paste it over the `keyB64` line in `Base/rbx/Crypt.cpp:15` and
rebuild. The same key is written as `keys/rbxPrivate.blob` in the format the C#
`ScriptSigner` imports, if you would rather keep using that tool: copy it to
`Server/RobloxWebSite/Game/rbxPrivate.blob`.

The CLI also signs files the way `ScriptSigner` did:

```bash
node scriptsigner.js sign MyScript.lua
```

```bash
node scriptsigner.js verify MyScript.lua.sgnd
```

`keys/` is gitignored. The private key is a secret; it is written `0600`.

## You still need a built player

There is no player executable in this repo. Build `WindowsClient` (see the
top-level README: VS2019 plus the v140_xp toolset and a hand-built Qt) and point
the Player executable field at the result. Until then the command line and
`.bat` are still generated so you can see exactly what will run, and the Play
tab renders the place without needing the client at all.

## Layout

```
server.js        HTTP server: the site, the API, and the player's endpoints
scriptsigner.js  CLI signer, the job ScriptSigner/Program.cs did
lib/rbxl.js      binary place reader, and the one-chunk script rewriter
lib/lz4.js       LZ4 block decompressor
lib/launch.js    join script, launcher response and command line
lib/sign.js      RSA signing and CryptoAPI key blobs
lib/scene.js     place -> drawable parts (CFrame, shapes, colours, lighting)
public/play.js   the WebGL renderer and movement
public/vendor/   three.js (MIT, see three-LICENSE.txt)
places/          uploaded places (gitignored)
seed/            places imported on first run (gitignored)
keys/            your signing key (gitignored)
```

`lib/rbxl.js` and `lib/lz4.js` run unchanged in Node and in the browser.

## Notes on the file format

Offsets and type ids are taken from this repo's own serializer,
`App/v8xml/SerializerBinary.cpp`, not from a third-party description. The parser
checks itself: a property decoder has to land exactly on the end of its chunk, or
the values are discarded and reported rather than shown. On the attached Natural
Disaster Survival place all 1,069 chunks and all 28,678 instances parse with
nothing reported.

Shapes and orientations are taken from the engine too. `CFrame` rotations are
stored three ways and all three are decoded: an orientation id
(`Math::idToMatrix3`, `App/util/Math.cpp:648`), a raw row-major `Matrix3`, or a
quaternion. The wedge and corner-wedge meshes use the vertices of the engine's
own collision hulls (`App/v8world/BulletGeometryPoolObjects.cpp:76` and `:97`),
which is how their orientation was settled -- a wedge's vertical face is on
`+Z`, and a corner wedge's apex is above the `+X`/`-Z` corner. A `Part` whose
shape is `Cylinder` has its axis on X, while a `CylinderMesh` is on Y.

Saving a script rewrites only the one `PROP` chunk holding `Source` for that
class and copies every other byte through untouched. That chunk is written
uncompressed, which the engine accepts (`compressedSize == 0` means raw,
`SerializerBinary.cpp:186`), so no LZ4 compressor is needed. The file grows once,
by the size of that one chunk, and does not grow further on later saves.
