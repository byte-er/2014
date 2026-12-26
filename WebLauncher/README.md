# WebLauncher

A local site for this engine: upload `.rbxl` places, inspect them, edit their
scripts, and launch the desktop player into them.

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

## Two things you need before a place will actually run

**There is no player in this repo.** Build `WindowsClient` (see the top-level
README: VS2019 plus the v140_xp toolset and a hand-built Qt) and point the
Player executable field at the result. Until then the command line and `.bat`
are still generated, so you can see exactly what will run.

**The join script is unsigned.** The player checks it at
`ContentProvider::verifyScriptSignature` (`Document.cpp:170`) and will reject
`--rbxsig%UNSIGNED%`. Either sign it with the key matching the client's baked-in
public key (the `ScriptSigner` project in this repo), or build a client with that
check patched out. To sign, pass a `signature` through to `buildJoinScript` in
`lib/launch.js`.

## Layout

```
server.js        HTTP server: the site, the API, and the player's endpoints
lib/rbxl.js      binary place reader, and the one-chunk script rewriter
lib/lz4.js       LZ4 block decompressor
lib/launch.js    join script, launcher response and command line
public/          the site
places/          uploaded places (gitignored)
seed/            places imported on first run (gitignored)
```

`lib/rbxl.js` and `lib/lz4.js` run unchanged in Node and in the browser.

## Notes on the file format

Offsets and type ids are taken from this repo's own serializer,
`App/v8xml/SerializerBinary.cpp`, not from a third-party description. The parser
checks itself: a property decoder has to land exactly on the end of its chunk, or
the values are discarded and reported rather than shown. On the attached Natural
Disaster Survival place all 1,069 chunks and all 28,678 instances parse with
nothing reported.

Saving a script rewrites only the one `PROP` chunk holding `Source` for that
class and copies every other byte through untouched. That chunk is written
uncompressed, which the engine accepts (`compressedSize == 0` means raw,
`SerializerBinary.cpp:186`), so no LZ4 compressor is needed. The file grows once,
by the size of that one chunk, and does not grow further on later saves.
