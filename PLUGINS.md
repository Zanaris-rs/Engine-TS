# Plugins

Opt-in features for this fork, kept isolated so that syncing with `upstream/LostCityRS/Engine-TS`
stays trivial.

**The plugin API contract (versions, manifest, hooks, `ctx`, settings, spawns) is in
[PLUGIN_API.md](PLUGIN_API.md).** This file covers how the fork stays mergeable.

## The rule

All plugin logic lives in **new files** under `src/plugins/`. New files never conflict on a rebase.

An upstream file may gain **at most two added lines** — one import, one call — and **must never have
an existing line modified**. Both carry a `// @plugin-hook` marker so a conflict is greppable.

Every hook returns a "not handled" default, so with no configuration this fork behaves byte-for-byte
like stock upstream.

## Configuration

Precedence: environment variable → `settings.<plugin>.<key>` in `data/config/plugins.json`
(gitignored) → the older flat key → default.

```json
{ "settings": { "idle_timeout": { "seconds": 300 } } }
```

| Env | `settings` key | Old flat key | Default | Effect |
| --- | --- | --- | --- | --- |
| `PLUGIN_IDLE_TIMEOUT` | `idle_timeout.seconds` | `idleTimeout` | `90` | Seconds of no client input before logout. `90` or less = stock behaviour. |
| `PLUGIN_LOGIN_MOTD` | `login_motd.message` | `loginMotd` | `''` | Message sent on login. Empty disables. |
| `PLUGIN_ANNOUNCE_INTERVAL` | `world_announce.interval_seconds` | `announceInterval` | `0` | Seconds between world broadcasts. `0` disables. |
| `PLUGIN_ANNOUNCE_MESSAGE` | `world_announce.message` | `announceMessage` | `''` | Message used by the above. Empty disables. |

The flat keys still work, so existing `plugins.json` files need no change. A value that fails its
setting's type or bounds is logged and the default is used.

`start.js` spawns the engine with inherited environment, so `PLUGIN_IDLE_TIMEOUT=300 ./start.sh`
works from the repository root.

## Seam manifest

Mirrored in `tools/plugins/VerifySeams.ts`. Keep both in step when adding a seam.

### `src/network/game/client/handler/IdleTimerHandler.ts`

```ts
import Plugins from '#/plugins/Plugins.js'; // @plugin-hook
```

First line of `handle()`:

```ts
        if (Plugins.onIdleTimer(player)) return true; // @plugin-hook
```

### `src/engine/entity/Player.ts`

```ts
import Plugins from '#/plugins/Plugins.js'; // @plugin-hook
```

End of `onLogin()`, immediately before `this.isActive = true;`:

```ts
        Plugins.onLogin(this); // @plugin-hook
```

### `src/engine/World.ts`

```ts
import Plugins from '#/plugins/Plugins.js'; // @plugin-hook
```

First line inside the `try` in `cycle()`:

```ts
            Plugins.onCycle(this.currentTick); // @plugin-hook
```

### `tools/pack/script/Compiler.ts` (API 1.1, script overrides)

```ts
import { readBuildPlan, scriptOverrideRoot } from '#tools/plugins/BuildPlan.js'; // @plugin-hook
```

In `compile()`, just before `CompileServerScript`, and the source path it is given:

```ts
    // @plugin-hook: plugin script overrides compile a staged copy of the tree (API 1.1)
    const pluginRoot = scriptOverrideRoot(src, out);
    ...
        sourcePaths: [pluginRoot ?? `${src}/scripts`],
```

In `compileScripts()`, after the varbit line of the fingerprint:

```ts
    h.update(readBuildPlan(b.src).text); // @plugin-hook: which scripts plugins override (API 1.1)
```

### `tools/pack/config/Configs.ts` (API 1.1, config patches)

The import, `patchConfigText(...)` around `b.readText(file)` in `encodeFile()`, the
`changedPatchFiles` lookup and dirty loop in `packConfigs()`, and storing `fp/plugin-plan` after
the type loop: five marked lines.

## Plugins

- **`idle_timeout`** — the real feature. Idleness is measured by the *client*: it sends
  `IDLE_TIMER` after 90s with no mouse or keyboard input, then re-sends every 10s while still idle.
  The plugin counts that packet streak per player and only sets `requestIdleLogout` once
  `idleTimeout` seconds have accumulated. It never touches `preventLogoutUntil`, so the logout
  button, the combat antilog, `::kick`, world shutdown and the 30s/60s connection timeouts are all
  unaffected.
- **`login_motd`** — trivial; exists to exercise the player-lifecycle seam.
- **`world_announce`** — trivial; exists to exercise the world-cycle seam, in the busiest upstream
  file, as a stress test of the discipline.
- **`content_spawns`** — places the npcs content plugins declare under `spawns` in `plugin.json`,
  once the world is up. Needs no seam of its own, and uses only the public API.

## Updating from upstream

```sh
git fetch upstream
git rebase upstream/289          # only the seam commits can conflict
npx tsx tools/plugins/VerifySeams.ts
npm run lint
```

Keep the seam edits in a single commit, separate from commits that add `src/plugins/**`. If a seam
conflicts, take upstream's version of the surrounding code and re-add the two marked lines from the
manifest above.

## Content plugins

Optional *content* (items, npcs, scenery and their models) is packaged the same way, but the
constraint is different: content has no seams to protect, it has **ids**. Those live in shared,
git-tracked pack files (`content/pack/*.pack`) that cannot sit inside a plugin folder, and cannot
even be annotated — `PackFile.save()` re-emits only sorted `id=name` lines, stripping comments on
every repack.

So the pack files become *derived*. Each plugin declares its ids in its own `plugin.pack` fragment
and the tooling here regenerates the pack files from all fragments, dropping everything at or above
the reserved base first. Ids below the base are never touched, so it cannot damage upstream data.

| tool | purpose |
| --- | --- |
| `tools/plugins/PluginIds.ts` | reserved id bases and protocol ceilings |
| `tools/plugins/PluginPacks.ts` | fragment parsing and pack rebuilding, shared by the CLIs |
| `tools/plugins/SyncPluginPacks.ts` | fragments → `content/pack/*.pack` (`--check` for CI) |
| `tools/plugins/VerifyPluginPacks.ts` | id ranges, duplicates, upstream name clashes, orphan models, `build.verify` |
| `tools/plugins/import/FromLostCityRev.ts` | copy a model out of another revision branch and allocate it an id |
| `tools/plugins/GenerateContent.ts` | generates the enabled-flag constants and the hook dispatchers |
| `tools/plugins/Ob2.ts` | reads model headers, to spot rigged imports |
| `tools/plugins/*.test.ts` | `npx tsx --test tools/plugins/*.test.ts` |

The tests are drift detectors rather than unit tests. Each id ceiling is a field width or array
bound somewhere in the engine or client, and every one truncates silently, so the tests re-derive
them from that source: if `Loc` stops masking to 14 bits, or the npc field widens, or the client's
varp array is resized, they fail rather than letting content be placed under the wrong id. The
`.ob2` reader is checked against all ~5,000 models in the content tree, which is the only
convincing test of a hand-written binary layout.

```sh
npx tsx tools/plugins/SyncPluginPacks.ts
npx tsx tools/plugins/VerifyPluginPacks.ts
npm run build
```

Full documentation, including the id table, the asset-import routes and the gotchas, is in
`content/PLUGINS.md`.
