# Plugin API 1.0

The contract between this server and the plugins that run on it. A plugin written against
`"api": "^1.0"` keeps working on any server whose `PLUGIN_API_VERSION` is 1.x. The version lives in
`src/plugins/ApiVersion.ts`.

The API has three layers:

| layer | written in | who writes it | what it reaches |
| --- | --- | --- | --- |
| **manifest** | `plugin.json` | everyone | identity, target revision and API, settings, spawns, assets |
| **content API** | RuneScript and configs | community content: bosses, quests, items | the game's own script commands, plus the hooks below |
| **engine API** | TypeScript | server operators, reviewed code | the `ctx` facade in `src/plugins/api.ts` |

Most plugins need only the first two. A boss is configs, scripts and a manifest, and runs on any
server with this tooling. `content/scripts/plugins/kharzul` is a complete example.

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
| `spawns` | no | Npcs to place in the world. See below. |
| `assets` | no | Models imported from the installer's own content checkout. See `content/PLUGINS.md`. |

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
"spawns": [{ "npc": "kharzul", "coord": "0_51_60_38_40" }]
```

`coord` is RuneScript's own literal (`level_mx_mz_lx_lz`), so a position can be copied straight out
of `::~pos` or a script. Once the world is up, the engine's `content_spawns` plugin places each npc
the same way the map loader does: it respawns on the npc's own `respawnrate`, and
`[ai_spawn,<npc>]` runs each time it appears.

Without this, placing an npc is an edit to the region's `.jm2` map file. That is an upstream file,
so every plugin would carry a merge conflict in a different map square. A disabled plugin's spawns
are skipped. A members npc is skipped on a free world.

## The content API

A content plugin is ordinary RuneScript and configs in its own directory, using its own names. It
may use any script command, any config property, and any core proc, param or constant: those are
already the game's API. The plugin layer adds three things.

### Ids

The plugin declares the ids it needs as symbols in `plugin.pack` (`npc auto kharzul`), and the
installing server allocates them from reserved ranges and pins them in
`content/pack/plugin-ids.lock.json`. Server-side-only types (varn, vars, hunt, param, enum,
struct, dbtable, dbrow, mesanim, category) need no declaration: the build names them itself. The
id ranges and their reasons are in `content/PLUGINS.md`.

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

## Seams

A seam is a line in an upstream file that calls into the plugin layer. Every one is marked
`// @plugin-hook` and listed in `tools/plugins/VerifySeams.ts`, which CI runs. API 1.0 has seven
seams: three in the engine (`onIdleTimer`, `onLogin`, `onCycle`) and four in content (the `login`,
`logout` and `npc_death` dispatchers, plus the plugin check in the content workflow).

`onWorldReady` and declared spawns need no seam of their own, because both run from the first
`onCycle`.

A new hook costs one seam. Add one only when a plugin cannot be written without it. It is the one
permanent cost the plugin layer puts on every upstream merge.

## Testing a plugin

- `npx tsx --test tools/plugins/*.test.ts` runs the tooling and API unit tests.
- `npx tsx tools/plugins/VerifyPluginPacks.ts` checks manifests, ids, spawns and settings.
- The `testkit` plugin's debug commands drive a plugin from a bot or by hand: `::~npchurt <npc>
  <amount>` damages the nearest npc as if you had hit it, so its own phase and death scripts run.
  `::~heal` restores hitpoints and prayer.
- 04bot's `kharzul` scenario is a worked example of an end-to-end boss test.
