# Client

A browser client for this engine's place files. Drop a `.rbxl` in, and it builds
the world, runs the place's Lua, draws its parts and shows its own UI.

Two ways to run it:

```bash
node ../server.js      # then open http://127.0.0.1:8080/client/
```

```bash
node ../build-client.js    # writes dist/roblox-client.html, open it directly
```

The built file is one self-contained HTML document: no server, no network, no
install. It is the file attached to the release.

## What it does

**Parses the place** with the same reader the launcher uses, then builds a live
instance tree: properties, parents, references, signals.

**Runs the Lua.** Scripts and LocalScripts execute in fengari, a Lua 5.3 VM in
JavaScript. `wait`, `spawn`, `delay`, `Signal:Wait()` and `WaitForChild` all
yield properly, each script on its own coroutine. Natural Disaster Survival's
nine scripts, including its 62 KB `MainScript`, run with no errors.

**Draws the world** with one `InstancedMesh` per shape, so 26,000 parts cost a
few dozen draw calls. When a script moves or recolours a part, only that part is
rewritten. Parts created at runtime take a free slot.

**Shows the place's UI.** `ScreenGui` trees under `StarterGui` are copied into
`PlayerGui` and rendered as DOM, so text, fonts and wrapping are real, and
buttons fire `MouseButton1Click` back into Lua.

**Gives you a character.** A real R6 model in the datamodel -- `Humanoid`,
`HumanoidRootPart`, torso, arms, legs -- so scripts can find it. Third person by
default with scroll to zoom; zoom all the way in for first person. `Humanoid`
drives the movement, so a script setting `WalkSpeed` or `Health` is obeyed.

Keys: WASD move, Shift run, Space jump, F fly, R respawn, `1`-`9` equip,
`/` chat, `` ` `` developer console (which runs Lua against the live place).

## What it does not do

Worth being plain about, because the gap is large:

- **No server.** There is no client/server split, so `Script` and `LocalScript`
  share one VM and one machine. Remote events go nowhere.
- **No physics solver.** Parts do not fall, collide with each other or respond
  to forces. The character has gravity and collides with part bounding boxes;
  everything else is static unless a script moves it.
- **No assets.** Meshes, images, sounds, decals and anything behind
  `rbxassetid://` need roblox.com and are not fetched. `ImageLabel` shows a
  tinted placeholder.
- **No data stores, purchases, badges or teleports.** Those services exist and
  answer, so scripts do not crash, but a data store only lasts the session and
  nothing is purchasable.
- **Lua 5.3, not 5.1.** `unpack`, `loadstring` and `math.pow` are aliased back,
  but `setfenv` and `getfenv` are gone, and integer division differs.
- **CSG unions** draw as their bounding box; their mesh data is not decoded.

## Layout

```
index.html        page shell (dev build)
client.css        chrome and place-UI styles
app.js            boot: file -> world -> Lua -> loop
render.js         instanced renderer, character, camera, collision
gui.js            ScreenGui -> DOM
runtime/types.js      Vector3, CFrame, Color3, UDim2, BrickColor, Enum
runtime/datamodel.js  live instance tree, signals, dirty tracking
runtime/lua.js        fengari bindings and the task scheduler
vendor/           three.js r160 and fengari 0.1.4, both MIT
```

`../build-client.js` inlines all of it into one file. It checks the result:
exactly one closing script tag, no external references, and every bundled file
present byte for byte -- that last check is what caught `$&` in a replacement
string silently corrupting three.js.
