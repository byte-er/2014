A browser client for this engine's place files, as one self-contained HTML file.

Download **roblox-client.html**, open it in a browser, and drop a `.rbxl` on it. No server, no install, no network — everything is inlined.

### What it does

- **Runs the place's Lua.** `Script`s and `LocalScript`s execute in a Lua VM (fengari). `wait`, `spawn`, `delay`, `Signal:Wait()` and `WaitForChild` yield properly, each script on its own coroutine. Natural Disaster Survival's nine scripts, including its 62 KB `MainScript`, run with no errors.
- **Draws the world.** One `InstancedMesh` per shape, so ~26,000 parts cost a few dozen draw calls. When a script moves or recolours a part, only that part is rewritten.
- **Shows the place's own UI.** `ScreenGui` trees are copied from `StarterGui` into `PlayerGui` and rendered as DOM, so text and fonts are real and buttons fire `MouseButton1Click` back into Lua.
- **Gives you a character.** A real R6 model in the datamodel with a `Humanoid`, so scripts can find it and `WalkSpeed`/`Health` are obeyed. Third person by default, scroll to zoom, zoom all the way in for first person.

WASD move · Shift run · Space jump · F fly · R respawn · `1`–`9` equip · `/` chat · `` ` `` developer console (runs Lua against the live place).

### What it is not

- **No server.** `Script` and `LocalScript` share one VM; remote events go nowhere.
- **No physics solver.** Parts don't fall or collide with each other. The character has gravity and collides with part bounds; everything else is static unless a script moves it.
- **No assets.** Meshes, images, sounds and anything behind `rbxassetid://` need roblox.com and aren't fetched.
- **Lua 5.3, not 5.1.** `unpack`, `loadstring` and `math.pow` are aliased back; `setfenv`/`getfenv` are gone.
- **CSG unions** draw as their bounding box.

Geometry and file-format details come from this repository's own source — `SerializerBinary.cpp` for the format, `Math::idToMatrix3` for orientations, and the Bullet collision hulls for the wedge and corner-wedge shapes.

Bundled: three.js r160 (MIT) and fengari 0.1.4 (MIT).

Built from `WebLauncher/` on `claude/hopeful-ramanujan-cc5oda`.
