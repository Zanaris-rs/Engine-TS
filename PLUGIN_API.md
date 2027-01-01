# Plugin API 1.6

The contract between this server and the plugins that run on it. A plugin written against
`"api": "^1.6"` keeps working on any server whose `PLUGIN_API_VERSION` is 1.x. The version lives in
`src/plugins/ApiVersion.ts`.

The API has three layers:

| layer | written in | who writes it | what it reaches |
| --- | --- | --- | --- |
| **manifest** | `plugin.json` | everyone | identity, target revision and API, settings, spawns, overrides, assets, sprites |
| **content API** | RuneScript and configs | community content: bosses, quests, items | the game's own script commands, plus the hooks below |
| **engine API** | TypeScript | server operators, reviewed code | the `ctx` facade in `src/plugins/api.ts` |

Most plugins need only the first two. A boss is configs, scripts and a manifest, and runs on any
server with this tooling. `content/scripts/plugins/kharzul` is a complete example of new content;
`content/scripts/plugins/timber` is one of changing upstream's, through a script override, a
config patch and two loc spawns.

**What changed in 1.6:** followers. An npc config may set `follower=yes` (server-side, opcode 215).
In `playerfollow` mode a follower heads for the open square beside its target nearest itself (the
square they last stepped off on a near tie, never one another npc or player stands on), finds its
way with the route finder players use, runs while it is two or more squares
from where it is going, and stands still once it is beside them. A follower walled off from its
owner for six ticks appears beside them. Its combat paths use the same route finder, so a corner
doesn't strand it short of a fight. Only 1x1 npcs follow this way; the logic is in
`src/plugins/NpcFollower.ts`. Pair it with `blockwalk=none` and `moverestrict=passthru` so the
follower neither blocks nor is blocked by the crowd it walks through.

**What changed in 1.5:** inventories. `plugin.pack` takes `inv auto <name>` for an inventory the
plugin defines in a `.inv` config, so a plugin can hold items of any kind for a player. Ids start at
1000; an inventory is server-side only, so the client never sees the id.

**What changed in 1.4:** sprites and interfaces. A plugin can ship its own sprites, declared under
`sprites`; see [Plugin sprites](#plugin-sprites). It can replace an upstream interface with its
own copy, pinned to a hash of upstream's file under `interfaces`, and add interfaces of its own;
see [Interface overrides](#interface-overrides). Interface ids now have a plugin range, read off
the plugin's `.if` files rather than declared.

**What changed in 1.3:** map editing. A plugin can ship whole map squares that upstream does not
have, and change upstream's squares with a map patch. `MapPatch.ts` turns an edit made in any
`.jm2` map editor into a patch. See [The world](#the-world). A plugin can also ship models its
authors made, declared under `models`; see [Models you make](#models-you-make).

**What changed in 1.2:** an asset can declare its `rig`, and the importer relabels a rigged model
from another revision onto this one's animation groups. See [Imported models and rigs](#imported-models-and-rigs).

**What changed in 1.1:** loc spawns, `ctx.spawnLoc`, script overrides and config patches. All are
additions, so a 1.0 plugin runs unchanged.

## Versioning

`PLUGIN_API_VERSION` follows semver, applied to what a plugin can observe:

- **patch**: fixes only. Nothing a plugin relies on changes.
- **minor**: additions, such as a new hook, a new `ctx` method or a new manifest field. Existing
  plugins are unaffected.
- **major**: something a plugin could rely on was removed or changed meaning.

Every manifest and every engine plugin declares the range it was written for. Ranges are `^1.2`
(same major, at least 1.2), `>=1.2.0`, or an exact version. Anything else is rejected rather
than guessed at. A content plugin whose range the server does not satisfy fails verification. An
engine plugin outside the range is not loaded, and the server logs why.

## The manifest

`content/scripts/plugins/<name>/plugin.json`. Validated by `tools/plugins/VerifyPluginPacks.ts`,
in CI and before every build.

```json
{
    "name": "kharzul",
    "version": "1.0.0",
    "description": "A two-phase demon boss in the Demonic Ruins.",
    "revision": 289,
    "api": "^1.0",
    "tier": "content",
    "license": "MIT",
    "requires": { "some_other_plugin": "^1.0" },
    "settings": {
        "cape_drop_rate": { "type": "int", "default": 24, "min": 1, "description": "1 in this many kills." }
    },
    "spawns": [{ "npc": "kharzul", "coord": "0_51_60_38_40" }],
    "assets": [{ "from": "377-wip", "model": "models/obj/obj_x.ob2", "as": "plugin_x" }]
}
```

| field | required | meaning |
| --- | --- | --- |
| `name` | yes | Matches the directory. Lowercase, digits, underscores. Addresses the plugin everywhere. |
| `version` | yes | The plugin's own semver. Other plugins' `requires` compare against it. |
| `revision` | yes | The game revision it targets. Ids differ per revision, so installing across revisions is refused. |
| `api` | yes | The API range it was written against. |
| `tier` | no | `content` (default) or `engine`. Says which layers it uses, for reviewers. |
| `requires` | no | Other plugins it needs, each with a version range. |
| `settings` | no | Operator-tunable values. See below. |
| `spawns` | no | Npcs and locs to place in the world. See below. |
| `overrides` | no | Upstream scripts this plugin replaces, each with the hash of upstream's version. See [Script overrides](#script-overrides). Since 1.1. |
| `assets` | no | Models imported from the installer's own content checkout: `from` (a branch), `model` (its path there), `as` (the name here) and, since 1.2, `rig` (`human` or `chathead`) for a rigged model. See [Imported models and rigs](#imported-models-and-rigs). |
| `models` | no | Models the plugin's authors made, shipped in its `models/` folder: `model` (the name) and `rig` for a rigged one. See [Models you make](#models-you-make). Since 1.3. |
| `sprites` | no | Sprites the plugin ships, each `{ "sprite": "plugin_<plugin>_..." }`. See [Plugin sprites](#plugin-sprites). Since 1.4. |
| `interfaces` | no | Upstream interfaces this plugin replaces, as `"<interface>": "<hash>"`. See [Interface overrides](#interface-overrides). Since 1.4. |

### Settings

A setting is declared once in the manifest and set by the operator in
`engine/data/config/plugins.json`:

```json
{
    "disabled": ["ghost_chest"],
    "settings": {
        "kharzul": { "cape_drop_rate": 12 }
    }
}
```

| type | spec | in RuneScript |
| --- | --- | --- |
| `int` | `default`, optional `min`, `max` | `^kharzul_cape_drop_rate` |
| `boolean` | `default` | `^<plugin>_<name>`, as 1 or 0 |
| `string` | `default` | engine plugins only. RuneScript constants cannot carry one |

RuneScript cannot read server config at run time, so content settings are compiled in as constants
by `SyncPluginPacks.ts`. Changing one means a resync and a rebuild, which costs the same as editing
any other content.

A bad value is never fatal. A value outside the declared type or bounds, or a setting the plugin
does not have, is reported and the default is used instead: in the sync's output for content, in
the server log for engine plugins. A typo in `plugins.json` therefore costs a warning, not a world.

Read the constant into a local before passing it to a command that takes a number:

```
def_int $rate = ^kharzul_cape_drop_rate;
if (random($rate) = 0) { ... }
```

### Spawns

```json
"spawns": [
    { "npc": "kharzul", "coord": "0_51_60_38_40" },
    { "loc": "mapletree", "coord": "0_42_54_36_46", "shape": 10, "angle": 0 }
]
```

`coord` is RuneScript's own literal (`level_mx_mz_lx_lz`), so a position can be copied straight out
of `::~pos` or a script. Once the world is up, the engine's `content_spawns` plugin places each npc
the same way the map loader does: it respawns on the npc's own `respawnrate`, and
`[ai_spawn,<npc>]` runs each time it appears.

Without this, placing an npc is an edit to the region's `.jm2` map file. That is an upstream file,
so every plugin would carry a merge conflict in a different map square. A disabled plugin's spawns
are skipped. A members npc is skipped on a free world.

A loc spawn (since 1.1) takes a loc config name; `shape` defaults to 10, a centrepiece, and `angle`
to 0. It is added with its collision once the world is up and stays for the whole run. Content
treats it like a map loc: a spawned tree can be cut, turns into its stump, and grows back on the
tree's own respawn time. Verification fails if the tile already holds an upstream loc of any kind,
ground decoration included, so a spawn can never seal a doorway or stack on a fence.

A loc added at run time is sent to each player who loads its area, so the client does not draw it
on the minimap or blend its lighting with the ground. That is fine for tens or hundreds of locs;
past that, or for anything that needs a minimap icon, a map edit is the honest tool (see
[The world](#the-world)).

## The content API

A content plugin is ordinary RuneScript and configs in its own directory, using its own names. It
may use any script command, any config property, and any core proc, param or constant: those are
already the game's API. The plugin layer adds three things.

### Ids

The plugin declares the ids it needs as symbols in `plugin.pack` (`npc auto kharzul`), and the
installing server allocates them from reserved ranges and pins them in
`content/pack/plugin-ids.lock.json`. Server-side-only types (varn, vars, hunt, param, enum,
struct, dbtable, dbrow, mesanim, category) need no declaration: the build names them itself. Nor
do map squares and interfaces: the sync reads their ids off the plugin's `maps/` and `.if` files.
An inventory does need one (`inv auto <name>`, since 1.5), because the engine indexes it by id.
The id ranges and their reasons are in `content/PLUGINS.md`.

### Flags

`^plugin_<name>_enabled` is 1 unless the plugin is listed under `disabled`. Hook dispatchers check
it for you. A plugin's own triggers (`[opnpc1,my_npc]`) need no check, because a disabled plugin's
npcs are not spawned and its items do not drop.

### Hooks

RuneScript triggers have one owner each: there is exactly one `[login,_]`, so no plugin may own it.
Core content calls a generated dispatcher instead, and the dispatcher calls every enabled plugin
that defines the matching proc. To use a hook, define `[proc,<plugin>_<hook>]`:

| hook | proc | runs | active entities |
| --- | --- | --- | --- |
| `login` | `[proc,<plugin>_login]` | every login, **before** the tutorial branch | the player |
| `logout` | `[proc,<plugin>_logout]` | every logout | the player |
| `npc_death` | `[proc,<plugin>_npc_death]` | after every npc death in the game, once the npc is removed | the npc that died. `npc_type` and `npc_coord` still read it. `npc_findhero` finds the killer |

The dispatchers are written to `content/scripts/plugins/_generated/scripts/hooks.rs2` by
`SyncPluginPacks.ts`. Never edit that file.

`npc_death` covers every npc whose death script runs `gosub(npc_death)`, which is all of them in
core content. That is how a plugin adds a drop to an existing monster without editing its death
script:

```
[proc,kharzul_npc_death]
if (npc_type ! greater_demon & npc_type ! black_demon) {
    return;
}
if (npc_findhero = ^false) {
    return;
}
def_int $rate = ^kharzul_sigil_drop_rate;
if (random($rate) = 0) {
    obj_add(npc_coord, ashen_sigil, 1, ^lootdrop_duration);
}
```

Hooks run inside core scripts, so keep them short. Never `p_delay` or pause in one.

## The engine API

Engine plugins are TypeScript in `src/plugins/<name>/`, listed in `ENGINE_PLUGINS` in
`src/plugins/Plugins.ts`. They run with full access to the process, so they are trusted code:
reviewed, and shipped in this repository. Community content belongs in the content API.

```ts
import { definePlugin } from '#/plugins/api.js';

export default definePlugin({
    name: 'login_motd',
    api: '^1.0',
    settings: {
        message: { type: 'string', default: '', env: 'PLUGIN_LOGIN_MOTD' }
    },

    onLogin(ctx, player) {
        if (ctx.settings.message.length > 0) {
            player.message(ctx.settings.message);
        }
    }
});
```

### Hooks

| hook | when | notes |
| --- | --- | --- |
| `onWorldReady(ctx)` | once, on the first world cycle | maps, npcs and scripts are loaded |
| `onCycle(ctx, tick)` | every tick, before the engine's own processing | keep it cheap |
| `onLogin(ctx, player)` | a player has finished logging in | |
| `onIdleTimer(ctx, player)` | the client reports 90s without input, then every 10s | return `true` to skip the engine's idle logout. The first plugin to return `true` wins |

### `ctx`

A plugin never receives the engine's `Player`, `Npc` or `World`. It gets the facade below, which
`src/plugins/Context.ts` implements over the real objects. When upstream renames something inside
`Player`, one line in `Context.ts` changes and no plugin does. A raw class would break every plugin
on every upstream refactor.

| member | |
| --- | --- |
| `ctx.name`, `ctx.settings` | the plugin's name and its resolved, typed settings |
| `ctx.tick` | the world tick (600ms) |
| `ctx.log(msg)`, `ctx.warn(msg)` | the server log, prefixed with the plugin's name |
| `ctx.broadcast(msg)` | a game message to everyone online |
| `ctx.players()`, `ctx.findPlayer(username)` | players online, as `PluginPlayer` |
| `ctx.spawnNpc(npc, coord, { respawn })` | place an npc by config name. Returns `false` and warns on an unknown name |
| `ctx.spawnLoc(loc, coord, { shape, angle })` | place a loc by config name for the rest of the run, with its collision. If content changes it (a tree to a stump), it is restored on the tick after the change times out, as a map loc reverts. Returns `false` and warns on an unknown name or a shape or angle out of range. Since 1.1 |

`PluginPlayer`: `username`, `displayName`, `coord`, `staffLevel`, `message(text)`,
`requestLogout()`. The same player is always the same object, so a `WeakMap` keyed on it is a safe
place for per-player state.

### Engine settings

Settings work as for content, plus two fields for engine plugins: `env` names an environment
variable that overrides everything, and `legacyKey` reads a key from an older flat `plugins.json`.
Precedence is env, then `settings.<plugin>`, then the legacy key, then the default.

### Isolation

Each hook call is wrapped. A plugin that throws is logged and the world carries on. After 10
errors the plugin is switched off for the rest of the run, so one bug cannot fill the log every
tick.

## Changing upstream content (1.1)

Every RuneScript trigger has exactly one owner. Woodcutting owns `[oploc1,_tree]`, and a second
definition is a compile error, so the hooks above let a plugin *react* to the game but never
*change* it. 1.1 adds two ways to change it, both applied by the packer at build time. Upstream's
files never change in git, so a Lost City sync merges as cleanly as it did before.

Both follow one rule: **a plugin records what it expected upstream to say.** When a revision
changes what a plugin replaced, the sync and the build stop and name it. Nothing is overwritten
silently, and the fix is to re-read the one script or config upstream changed.

### Script overrides

A plugin replaces an upstream script by defining it in its own `.rs2` files and listing its
header, with a hash of upstream's version, in the manifest:

```json
"overrides": { "[label,get_logs]": "5bfcad4105" }
```

```
// content/scripts/plugins/timber/scripts/timber.rs2
[label,get_logs](dbrow $data, obj $axe)
...
```

- **Get the hash** with `npx tsx tools/plugins/Overrides.ts hash "[label,get_logs]"`.
  `Overrides.ts show` prints upstream's script and the file and line it is in, which is where an
  override starts: copy it, then change it.
- **A script runs from its header to the next header.** Trailing blank and comment lines belong to
  what follows. The hash ignores trailing whitespace on each line and nothing else.
- **The signature must match** for anything that calls it. An override is a replacement, so
  `@get_logs($data, $axe)` elsewhere in upstream keeps calling it with the same arguments.
- **How it compiles.** The compiler parses every file under its source path, and its own exclude
  list only drops a file's *output*, not its triggers, so the packer cannot simply exclude
  upstream's file. Instead it compiles a staged mirror of `content/scripts` under
  `engine/data/pack/.build/plugin-overrides/`: every `.rs2` and `.macro` hard-linked (copied where
  the filesystem refuses), and each file holding an overridden script written with that script
  blanked, line count kept. Script file names in errors and in the packed output are unchanged.
  With no overrides the packer compiles `content/scripts` as it always has.
- **One owner still.** Two plugins overriding one script fail the sync, naming both.
- **Override as little as possible.** An override is the plugin taking ownership of a script, and
  every Lost City change to it is a re-read. Override the label that does the work (`get_logs`),
  not the trigger that dispatches to it.

### Config patches

A plugin changes properties of upstream configs, or dbrows, with a `.patch` file in its `configs/`
folder:

```
// content/scripts/plugins/timber/configs/maple.patch
[dbrow maple_tree_table]
- data=successchance,rune_axe,28,87
+ data=successchance,rune_axe,35,109
```

- `[type name]` names one upstream config: `[obj rune_axe]`, `[npc goblin]`, `[dbrow ...]`. Any type
  in the packer's config order can be patched.
- `-` lines name a property line exactly as upstream has it. `+` lines go where the first removed
  line was, or at the end of the config.
- A `-` line that upstream no longer has, or a config upstream no longer defines, stops the sync
  and the build with the patch file, line and config.
- Two plugins patching the same config fail the sync, naming both. A plugin's *own* configs need no
  patch; they are its files.
- **How it applies.** The packer patches a config file's text as it reads it, before parsing, so
  a patched file behaves exactly as if upstream had written it that way. A changed patch re-encodes
  only the files it touches.

### Interface overrides

**Since 1.4.** A plugin replaces an upstream interface by shipping a file of the same name in its
own `interfaces/` folder and listing it, with a hash of upstream's file, under `interfaces`:

```json
"interfaces": { "prayer": "040b98d914" }
```

```
content/scripts/plugins/necromancy/interfaces/prayer.if
```

- **Get the hash** with `npx tsx tools/plugins/Overrides.ts hash --interface prayer`.
  `Overrides.ts show --interface prayer` prints upstream's file and where it is; copy it into the
  plugin's `interfaces/` folder and change it there.
- **The hash** is of upstream's whole `.if` file, ignoring trailing whitespace on each line, the
  same ten digits as a script override's. A whole file is replaced, never patched line by line.
- **Ids.** A component with the same name as one of upstream's keeps upstream's id, so every
  upstream script naming `prayer:prayer_thickskin` still finds it. A new component takes an id
  from the plugin range (see [New interfaces](#new-interfaces)). A component the replacement drops
  keeps its id and packs empty.
- **One owner.** Two plugins overriding one interface fail the sync, naming both. A plugin file
  named like an upstream interface but not listed under `interfaces` fails too, so a plugin cannot
  replace one by accident.
- **How it packs.** The packer keys interfaces by file name. Through a seam in
  `tools/pack/interface/Interfaces.ts` it packs the plugin's file in place of upstream's and leaves
  upstream's out. It re-checks the hash as it packs, so a build after a Lost City change to the
  interface stops rather than packing the plugin's copy over it.
- **Disabling the plugin** and re-syncing puts upstream's interface back. The plugin's new
  components keep their ids, packed empty, so its scripts still compile.

### New interfaces

A plugin's own interface is a `.if` file in its `interfaces/` folder with a name upstream does not
use, such as `content/scripts/plugins/necromancy/interfaces/necromancy.if`. It needs no manifest
entry and no `plugin.pack` line: the sync gives the interface and every component in it an id from
the plugin range, pins them in `plugin-ids.lock.json`, and adds them to `content/pack/interface.pack`
and `interface.order`. Like every plugin id they never move, and a removed component's id is
tombstoned. Re-sync after adding or renaming a component; the packer refuses a plugin component
with no id rather than handing out one upstream will want next.

Interface names are global, so two plugins cannot ship interfaces of the same name. If upstream
later adds an interface with a plugin's name, the sync reports the plugin's file as an undeclared
override.

Script reaches a new interface as it does any other: `if_settab(necromancy, ^tab_prayer)`,
`[if_button,necromancy:raise_fisher]`. A disabled plugin's interfaces stay in the cache, as its
configs do.

### The build plan

`SyncPluginPacks.ts` works out the overrides, patches and interface overrides of every enabled
plugin, checks them against upstream, and writes them to
`content/scripts/plugins/_generated/build.json`, which is committed with the other generated
files. The packer reads only that file, through its seams (`tools/pack/script/Compiler.ts`,
`tools/pack/config/Configs.ts` and `tools/pack/interface/Interfaces.ts`), so the packer never needs
to know what a plugin is. Disabling a plugin and re-syncing removes its overrides and patches.

`SyncPluginPacks.ts --check` and `VerifyPluginPacks.ts` fail when `build.json` is out of date or
any override or patch no longer matches upstream. The packer re-checks each override's hash as it
stages, so a build run after a Lost City sync but before a plugin resync stops rather than
compiling the plugin's script over a changed upstream.

## The world

**Status: loc spawns since 1.1; new map squares and map patches since 1.3.** All of it is additive,
and older plugins are unaffected. `content/scripts/plugins/gull_isle` uses both 1.3 features: nine
new squares holding an island, and a patch that puts a rowing boat on the Port Sarim beach.

A plugin can change the world in three ways. Pick the lightest that does the job:

| change | use | when it applies | merge cost |
| --- | --- | --- | --- |
| a few objects or npcs, no terrain | **loc spawns** | at run time, once the world is up | none |
| terrain, removals, anything that should show on the minimap | **map patches** | at build time | one seam, plus a re-check of the tiles the patch touches |
| a large new area | **new map squares** | at build time | none |

A fix to Lost City's own map belongs upstream, not in a plugin.

### Map files, for reference

Each map square is `content/maps/m{X}_{Z}.jm2`: 64×64 tiles on four levels, in plain text. A tile's
world position is `X*64 + localX`, `Z*64 + localZ`. Underground areas sit 100 squares north of the
surface above them. The file has three sections:

```
==== MAP ====
0 12 34: h1 u75 o12          level x z: height, underlay, overlay, shape
==== LOC ====
0 12 34: 1278 10 0           level x z: loc id, shape, angle
==== NPC ====
0 14 30: 149                 level x z: npc id
```

`content/pack/map.pack` gives every square two file ids, `m{X}_{Z}` (terrain) and `l{X}_{Z}`
(locs), which the client downloads separately. At revision 289 upstream's world lies within
x 29–56, z 20–161, using map ids 0–1109.

### Loc spawns

**Implemented in 1.1**; the reference is [Spawns](#spawns). `spawns` accepts locs as well as npcs:

```json
"spawns": [
    { "npc": "forge_master", "coord": "0_50_50_14_30" },
    { "loc": "smithy_forge", "coord": "0_50_50_12_34", "shape": 10, "angle": 1 }
]
```

`shape` defaults to 10, a centrepiece; `angle` defaults to 0. `content_spawns` adds each loc once
the world is up, with its collision, and it lasts as long as the world does. Verification fails if
the tile already holds any upstream loc. That stops a forge sealing a doorway. (It does not yet
check that the loc leaves upstream's paths open around it; place blocking locs with care.)

A loc added at run time is sent to each player who loads its area, and the client does not draw it
on the minimap or blend its lighting with the ground. Both are fine for tens or hundreds of locs.
Past that, or for anything that needs a minimap icon, use a map patch or a new square.

### New map squares

A plugin may ship whole squares that upstream does not have:

```
content/scripts/plugins/<name>/maps/m100_100.jm2
```

- **Ids.** `map` is a plugin id type, with its base at **4000**. A square's `m` and `l` ids are not
  declared in `plugin.pack`: the sync gives every `maps/m{X}_{Z}.jm2` a pair and pins them in
  `plugin-ids.lock.json` like any other plugin id, so a square upstream adds later can never take
  them.
- **Names for plugin configs.** A LOC, NPC or OBJ line may give a config name where the id goes,
  and must for the plugin's own configs, whose ids differ from server to server:
  `0 32 20: gull_isle_rowboat_back 10 0`. Upstream's configs may stay numbers. The packer resolves
  the names, and the sync refuses a plugin-range id written as a number.
- **Editing.** `MapPatch.ts edit <plugin> m101_101` writes the plugin's square into `content/maps`
  with names turned into ids, where any map editor can open it; `capture` writes it back with names
  and removes the copy. A square made from scratch in the editor is captured the same way.
- **Placement.** A plugin square must lie outside upstream's map, and should lie well clear of it:
  later revisions added land just past today's edge. Squares from x 100 to 255 are the recommended
  area. Verification fails if a plugin square already exists upstream, and the sync refuses when
  upstream grows into the plugin range, as it does for other plugin ids.
- **Members only.** A plugin square is members-only. A manifest `"free"` list, which the build
  would add to the free-world list without touching `maps/free2play.csv`, is not implemented yet:
  the engine reads that file itself, so it costs one more engine seam.
- **Getting there.** A plugin square is not joined to the mainland, so players arrive by teleport,
  ship, ladder or portal, which is a script in the plugin. Past the last square the client draws
  black, and the client shows about 50 tiles around the player, so ring a small area with squares
  of open water or cliff. `gull_isle` puts its island in the middle of a 3x3 block for this reason.

A plugin square is a full citizen of the map: it shows on the minimap, has blended lighting, and
costs nothing at run time however many locs it holds.

### Map patches

A plugin changes an existing square with a patch file beside its other assets:

```
content/scripts/plugins/<name>/maps/m50_50.patch
```

Every line records the value it expects to find as well as the value it writes:

```
# base: upstream/289
MAP  0 12 34: h1 u75          -> h1 u75 o12       # repave a tile
LOC- 0 20 20: 1278 10 0                           # remove a tree
LOC+ 0 12 34: smithy_forge 10 1                   # add a loc, by name
NPC- 0 28 15: 149
NPC+ 0 14 30: forge_master
OBJ- 0 13 33: 995 10
OBJ+ 0 13 33: bronze_bar 1                        # a ground item
```

A tile is compared in upstream's token order (height, overlay, flags, underlay), so an editor that
writes the tokens in another order makes no difference. `-` stands for a tile with no line.

- **Names, not numbers.** `LOC+`, `NPC+` and `OBJ+` take config names, so a patch can place the
  plugin's own assets, and the plugin id system resolves them. `LOC-`, `NPC-` and `OBJ-` give the
  exact line being removed. A `LOC+` into a slot that is taken (a tile holds one wall, one wall
  decoration, one centrepiece and one ground decoration) fails; remove the old loc first. The
  patch applies its removals first, then tiles, then additions.
- **Applied at build time.** The sync checks every patch against upstream and records it in
  `scripts/plugins/_generated/build.json`. The packer reads each square, applies the patches
  recorded for it, then compiles as usual. Upstream's `.jm2` files never change in git, so a revision bump
  merges them cleanly. A disabled plugin's patches are skipped.
- **Stale patches stop the build.** If a tile no longer holds the value a line expects, because
  upstream changed it, the build fails with the square, the tile, and what is there now. Nothing
  is overwritten silently. The fix is to re-check that one tile and update the line.
- **Plugins combine tile by tile.** Two plugins may patch the same square. Two plugins changing
  the same tile, or one removing a loc the other's patch expects, fail verification by naming both
  plugins.

**Making a patch.** Nobody needs to write one by hand. The map editors (AmVoidGuy's
LostCityMapEditor and its 2004sp fork, LostEngine) save straight into `content/maps`, so:

```sh
npx tsx tools/plugins/MapPatch.ts edit gull_isle m47_50       # upstream + the plugin's patch, into content/maps
# ...open m47_50 in the editor, change it, save...
npx tsx tools/plugins/MapPatch.ts capture gull_isle --restore # every changed square becomes a patch; upstream goes back
npx tsx tools/plugins/SyncPluginPacks.ts && npm run build
```

`capture` compares each square with git `HEAD`, writes additions by config name, and writes nothing
for a square that ends up identical. `MapPatch.ts diff <before> <after>` prints the patch between
any two files, and `MapPatch.ts check` runs the sync's checks for every plugin. A new square needs
none of this: edit the plugin's own `.jm2` directly.

**The seams.** Map patches and plugin squares cost two seams in the packer. The map reader
(`tools/pack/map/Maps.ts`) takes a plugin square's file, applies patches, and re-packs a square
whose patch changed. The versionlist (`tools/pack/media/VersionList.ts`) indexes squares up to
x 255 instead of 99, so the client can find squares from x 100. Loc spawns add none: they run from
`content_spawns`.

### Verification of the world

The sync and `VerifyPluginPacks.ts` check:

1. Every loc spawn's tile holds no upstream loc. (Whether the loc blocks a walkable upstream path
   is not checked yet.)
2. Every plugin square is absent from upstream's map, is shipped by one plugin only, and has its
   map ids inside the plugin range and pinned in the lock file.
3. Every patch line's expected value matches upstream as it is checked out.
4. No two enabled plugins change the same tile, or remove the same line.
5. Every name a spawn or patch uses resolves to a config.

## Imported models and rigs

An asset copies a model out of another Lost City revision's content, which the installer already
has. The `.ob2` format did not change between revisions, so an unrigged model (an inventory icon,
scenery) is a plain copy. A rigged one is not: its vertex and face labels name animation groups,
and Jagex renumbered those groups between revisions.

Since 1.2 an asset declares the skeleton family it belongs to, and the importer rewrites only its
label bytes onto this revision's numbering:

```json
{ "from": "377-wip", "model": "models/obj/obj_snakeskin_body_manwear.ob2", "as": "plugin_bogscale_body_manwear", "rig": "human" }
```

| `rig` | for |
| --- | --- |
| `human` | anything on the player's body: worn items, held weapons |
| `chathead` | `manhead` / `womanhead` dialogue heads |

The label map is derived at import time from the two revisions' own models
(`tools/plugins/import/RigMap.ts`), so it needs no table kept by hand and works for any pair of
branches the installer has. The import fails rather than guessing if the model carries a label the
map has never seen. An npc's own skeleton is not a family: an imported npc model still needs its
labels assigned by hand. `content/PLUGINS.md` has the measurements and the walkthrough.

## Models you make

A model nobody extracted can ship with the plugin. Its `.ob2` files go in the plugin's `models/`
folder; `Install.ts` moves them to `content/models/plugins/<name>/`, the only place the packer looks.
The manifest names each one, with its rig when it is worn:

```json
"models": [
    { "model": "plugin_gull_isle_souwester" },
    { "model": "plugin_gull_isle_souwester_manwear", "rig": "human" },
    { "model": "plugin_gull_isle_souwester_head", "rig": "chathead" }
]
```

Verification then checks those labels against this revision's own rig, as it does a relabelled
import. Nothing translates them: a made model is labelled as this revision's models are.

Any tool that writes `.ob2` will do. `tools/plugins/Ob2.ts` has a writer, `encodeOb2`, and
`meshFromOb2` to read a model back into arrays; the writer round-trips every untextured model in
the cache. gull_isle's sou'wester is built in code by `tools/plugins/examples/SouWester.ts`, whose
header lists what a hat needs:

- worn models sit in the player's space, y down; the bald male head's crown is at y -196, centred
  on x 0, z -8, and the face is towards -z (the first sou'wester was worn back to front by
  assuming +z);
- a worn hat carries vertex label 16 and face label 12, a chathead vertex label 5 at four times the
  size;
- the client draws a face whose `(b - a) x (c - a)` points at the camera, so every surface winds
  outward;
- colours in a model are 16-bit HSL, unlike a config's `recol`, which is 15-bit RGB.

## Plugin sprites

**Since 1.4.** A plugin's sprites are `.png` files in `content/sprites/plugins/<plugin>/`, with a
`meta/<sprite>.opt` beside them for a sheet of tiles. The `.opt` holds the tile size in the same
`WxH` form as upstream's `content/sprites/meta/*.opt`; `30x30` cuts a 120x120 sheet into sixteen
frames, as `prayeron` is cut. A plugin published on its own carries them in its `sprites/` folder,
`meta/` included, and `Install.ts` moves them into place, as it moves `models/`.

```
content/sprites/plugins/necromancy/plugin_necromancy_on.png
content/sprites/plugins/necromancy/meta/plugin_necromancy_on.opt
```

The manifest names each one:

```json
"sprites": [{ "sprite": "plugin_necromancy_on" }, { "sprite": "plugin_necromancy_off" }]
```

- **Names are global.** The client asks the media archive for a sprite by name and frame
  (`graphic=plugin_necromancy_on,2` in a `.if`), so every plugin sprite takes a `plugin_<plugin>_`
  prefix. Nothing in the client changes for a new name.
- **Verification fails** on a declared sprite with no file, a file nobody declared, a name without
  the prefix, a name that repeats any other sprite, upstream's or a plugin's, and an `.opt` with no
  sprite or no tile size.
- **Sprites have no ids**, so `plugin.pack` needs nothing for them.
- **How it packs.** The media packer walks all of `content/sprites`. A seam in
  `tools/pack/sprite/Images.ts` reads each sprite and its `.opt` from the folder the walk found it
  in, never mistakes a `meta/` file for a sprite, and stops if two files share a name.
- A disabled plugin's sprites stay in the cache, as its configs do.

## Seams

A seam is a line in an upstream file that calls into the plugin layer. Every one is marked
`// @plugin-hook` and listed in `tools/plugins/VerifySeams.ts`, which CI runs. API 1.6 has seventeen
seams: four in the engine (`onIdleTimer`, `onLogin`, `onCycle`, and the follower calls in `Npc.ts`),
three for the follower flag (`NpcType.ts`, the npc config codec and its unpacker), six in the packer (script
overrides in `Compiler.ts`, config patches in `Configs.ts`, map patches and plugin squares in
`Maps.ts` and `VersionList.ts`, interface overrides and plugin interface ids in `Interfaces.ts`,
plugin sprites in `Images.ts`), and four in content (the `login`, `logout` and `npc_death`
dispatchers, plus the plugin check in the content workflow).

`onWorldReady` and declared spawns need no seam of their own, because both run from the first
`onCycle`.

A new hook costs one seam. Add one only when a plugin cannot be written without it. It is the one
permanent cost the plugin layer puts on every upstream merge.

## Testing a plugin

- `npx tsx --test "tools/plugins/**/*.test.ts"` runs the tooling and API unit tests.
- `npx tsx tools/plugins/VerifyPluginPacks.ts` checks manifests, ids, spawns, settings, sprites
  and interface overrides.
- The `testkit` plugin's debug commands drive a plugin from a bot or by hand: `::~npchurt <npc>
  <amount>` damages the nearest npc as if you had hit it, so its own phase and death scripts run.
  `::~heal` restores hitpoints and prayer.
- 04bot's `kharzul` scenario is a worked example of an end-to-end boss test, and its `timber`
  scenario of one for overrides, patches and loc spawns: it reads the patched maple back with
  `::~timber`, finds both spawned maples, fells one for the override's windfall log, and waits for
  it to grow back.
