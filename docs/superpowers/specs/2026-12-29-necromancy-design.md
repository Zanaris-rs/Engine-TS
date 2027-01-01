# Necromancy: design (proof of concept)

Date: 2026-12-29. Status: reviewed by a builder check; awaiting the owner's approval.

## Intent

Necromancy is a dark side to Prayer. It is not a new skill. A player spends prayer points to raise
an undead helper that follows them, fights beside them and does one useful thing, much as
Summoning's familiars did. It is a proof of concept: enough to play and judge, not a balanced
feature.

It is plugin work. Under the project's direction, plugins are open source and played in Zanaris
Kit, single player or with friends. Maybe one day they run as a separate server. They never ship to
the zanaris.rs worlds, which stay true to Lost City.

To build it properly as a plugin, the plugin API first gains two abilities (API 1.4): **plugins
ship their own sprites**, and **plugins replace an upstream interface** the same way they already
replace upstream scripts.

## Goals

1. **The prayer tab is split into two pages:** the 15 prayers as they are now, and a necromancy
   page. A switch on each page goes to the other one.
2. **The necromancy page has three prayers, one helper each.** All three helpers can fight and
   have their own combat stats:
   - **Fighter:** the strongest in combat.
   - **Healer:** you talk to it to be healed.
   - **Fisher:** raises your Fishing level while it is out.
3. **Plugin API 1.4:** plugin sprites, and interface overrides pinned to a hash of upstream's
   interface file.

## Non-goals

- Balance beyond "plausible for a test". The numbers below are starting points.
- New models. Helpers reuse upstream's undead models.
- A new skill, stats tab changes, or any XP of its own. Prayer XP is still earned from bones and
  altars as now.
- PvP: other players cannot attack or use your helper.
- More than one helper at a time.
- Helpers that survive logout. They are gone at logout and must be raised again.
- Helpers that start fights. A helper only joins a fight its owner is already in.
- Patching interfaces line by line. API 1.4 replaces a whole interface file.

## Anti-goals (a failure even if it works)

- **Any change to upstream files in git.** Every change to Lost City content goes through the
  plugin layer: script overrides, config patches and the new interface overrides. A Lost City sync
  must merge as cleanly as it does today.
- **Any client change.** Everything here is cache and server.
- **Shipping to the zanaris.rs fleet.**
- **Number-heavy chat.** Messages use plain words, as hot_forge's do. The owner asked for this.

## Constraints found in the code

- **The prayer tab is filled by the server.** `if_settab(prayer, ^tab_prayer)` (tutorial,
  `initalltabs`) puts an interface in the tab, so a second interface can be swapped in from script.
  The tab button's icon is drawn by the client and stays as it is.
- **The prayer page is full** (`content/scripts/skill_prayer/interfaces/prayer.if`). Its icons are
  laid out 3 across and 5 down from y=6 to about y=184. The "Prayer: x/y" readout sits below them
  at y=188–223. The hover descriptions are hidden layers, 182×76 at (5,184), drawn over the readout
  when a prayer is hovered. A switch button has to live with both.
- **The icons are sprite sheets.** `prayeron.png` and `prayeroff.png` are 120×120 sheets of 30×30
  frames (`sprites/meta/*.opt`), and `prayerglow` is the 34×34 lit backing. The client asks for a
  sprite by name and frame, so new sprite names need nothing from the client.
- **The packer reads sprites only from `content/sprites/` itself.** The directory walk recurses,
  but `tools/pack/sprite/Images.ts` reads `sprites/<name>.png` and `sprites/meta/<name>.opt`, so a
  nested file is listed but read from the wrong place.
- **Interfaces are found by file name.** `tools/pack/interface/Interfaces.ts` collects every
  `.if` under `content/scripts` and keys them by base name, so a plugin's own `prayer.if` would
  collide with upstream's. `content/pack/interface.pack` maps `interface` and `interface:component`
  names to ids. Upstream's ids are dense from 0 and currently reach 11941, and plugin ids are not
  allocated for interfaces at all.
- **Upstream already has a follower system** (the Fluffs cat, `quests/quest_fluffs/scripts/pet.rs2`):
  - `%follower_uid` (scope temp) and `%follower_obj`;
  - `npc_setmode(playerfollow)` with `%npc_attacking_uid = uid`;
  - "You already have a follower.";
  - `~follower_logout`, called from `login_logout/logout.rs2`;
  - `~remove_follower` on death in `player/scripts/death.rs2`. That proc also re-adds the
    follower's npc type at the death spot for 50 ticks.
  - `%follower_obj` is what respawns a cat at login.
- **Follow mode does not catch up** (`src/engine/entity/Npc.ts`, `playerFollowMode`). It paths to
  the player and nothing more, so a teleport leaves the helper behind.
- **NPC against NPC works.** `ai_opnpc` modes exist, and the Monkey Madness final battle damages an
  npc with `.npc_queue(2, damage, delay)`. Generic `[ai_queue2,_]` (`skill_combat/scripts/npc/npc_combat.rs2`)
  applies the hit and death. The dwarf multicannon (`quest_mcannon/scripts/cannon_fire.rs2`) is the
  precedent for damage a player owns but does not deal: it rolls with
  `~player_npc_hit_roll`, credits the owner with `npc_heropoints`, and queues `npc_queue(2, ...)`.
- **Monsters attack players only, today.** An npc's attack and retaliation (`[ai_opplayer2,_]`,
  `npc_default_retaliate`, `~npc_retaliate`) all go through `%npc_aggressive_player`, a player.
  But upstream defines **no generic `[ai_opnpc2,_]`** (only specific Monkey Madness npcs have
  `ai_opnpc2` scripts; `[ai_opnpc3,_]` is taken by `npc/scripts/npc_following.rs2`). So a plugin can
  add a generic "this npc attacks an npc" script without overriding anything. An npc's specific
  trigger still wins over `_`, as everywhere in RuneScript.
- **The player side records who is fighting whom.** `~npc_set_attack_vars` sets the player's
  `%lastcombat`, `%npc_attacking_uid` and `%aggressive_npc`, and `~npc_check_notcombat` applies the
  single-way rules from them.
- **Prayer drain** is upstream's `[timer,prayer_drain]` in `skill_prayer/scripts/prayer.rs2`. It
  uses `%prayer_drain_effect`, `%prayer_drain_counter` and `%prayer_drain_resistance`, and calls
  `~prayer_deactivate_all` at 0 points, which knows only `%prayer0`–`%prayer14`.
- **Commands exist** for everything else: `if_settab`, `if_sethide`, `stat_heal`, `stat_boost`,
  `healenergy`, `npc_add`, `npc_del`, `npc_tele`, `npc_setmode`, `npc_heropoints`.
- **Id ranges** (`content/PLUGINS.md`): npc 1792–2048 has about 196 left, and varp 1200–2000.

## Approaches considered

1. **Extend the plugin API first (chosen).** Plugins get their own sprites and interface overrides,
   then necromancy is a plain plugin. It costs packer work up front, about the size of 1.3's own
   models. It keeps necromancy switchable and shippable to Kit, and the next plugin with icons or
   an interface gets it free.
2. **A shortcut with no API work.** Borrow upstream sprites as stand-in icons, and open the
   necromancy page from an item instead of a switch on the prayer tab. Fastest, but not the split
   tab the owner asked for, and placeholder art.
3. **Edit upstream files on the plugin branch.** Change `prayer.if` and add the icons to
   `content/sprites/`. The real look soonest, but it is no longer a plugin, it conflicts on every
   Lost City sync, and it puts necromancy into the Lost City tree, against the project's direction.

The owner chose 1.

## Part A: Plugin API 1.4

### A1. Plugin sprites

- A plugin ships sprites in its own `sprites/` folder: `<sprite>.png`, plus `meta/<sprite>.opt` for
  a sheet. `Install.ts` moves them to `content/sprites/plugins/<plugin>/`, mirroring how 1.3 models
  move to `content/models/plugins/<plugin>/`.
- The manifest declares them, as with `models`: `"sprites": [{ "sprite": "plugin_necromancy_on" }]`.
- **Names are global** in the client's media archive. Plugin sprites take a `plugin_<plugin>_`
  prefix. Verification fails on a missing declared sprite, on an undeclared file, and on a name
  that duplicates any other sprite.
- `Images.ts` learns to read a sprite and its `.opt` from wherever the walk found it. This is a seam,
  marked `// @plugin-hook` and added to `tools/plugins/VerifySeams.ts`.
- Sprites have no ids, so `plugin.pack` needs no entries for them.

### A2. Interface overrides

- A plugin replaces an upstream interface by shipping a file of the same name in its own
  `interfaces/` folder and listing it in the manifest with a hash of upstream's file:
  `"interfaces": { "prayer": "<hash>" }`. This is a new manifest field, kept apart from the
  script-override map.
- The hash works like a script override's: of upstream's whole `.if` file, ignoring trailing
  whitespace on each line. `tools/plugins/Overrides.ts` gains `hash` and `show` for interfaces.
- `SyncPluginPacks.ts` checks the hash and writes the override into `_generated/build.json`.
  `Interfaces.ts` reads the plan through a seam, packs the plugin's file in place of upstream's and
  re-checks the hash as it packs. One owner per interface: two plugins overriding the same one fail
  the sync, naming both. Disabling the plugin and re-syncing puts upstream's back.
- **Ids.** In an override, a component with the same name as upstream's keeps upstream's id, so
  every upstream script that names `prayer:prayer_thickskin` keeps working. New components, and
  every component of a plugin's own new interface, take ids from a new reserved plugin range for
  `interface`, pinned in `content/pack/plugin-ids.lock.json`, never moved and tombstoned when
  removed. This follows the rules in `content/PLUGINS.md`. Choose a base well above upstream's 11941
  and check the ceiling against the client's interface loading (ids travel as 16-bit values).
- A plugin's own new interface (here `necromancy.if`) packs from its `interfaces/` folder. Confirm
  the packer's folder validator accepts that folder; if not, extend it at the same seam.

### A3. Docs and version

`PLUGIN_API_VERSION` becomes 1.4. Add a "What changed in 1.4" section to `PLUGIN_API.md`, plus
sections on sprites and interface overrides, and the new id row in `content/PLUGINS.md`'s table.
Tests go alongside the existing override and patch tests.

## Part B: the necromancy plugin

`content/scripts/plugins/necromancy/`, with `"api": "^1.4"`.

### The tab

- **The overridden `prayer.if`** is upstream's with one addition: a "Necromancy" switch button. It
  must stay usable when the hover descriptions are showing over the readout area.
- **The new `necromancy.if`** has:
  - three prayer buttons, laid out like the prayer page's top row;
  - the same lit backing (`prayerglow`) and the same hover descriptions (level, name, one line of
    effect);
  - the same "Prayer: x/y" readout;
  - a "Prayers" switch back.
- **Switching** is `if_settab(necromancy, ^tab_prayer)` and back. Upstream resets the tab to the
  prayer page at login and death (`initalltabs`), which is fine.
- **Icons** are the plugin's own sprites: an on/off pair of sheets with 30×30 frames, like
  `prayeron`/`prayeroff`. They are drawn to suit (a skull, a wisp, a fish-bone, say). Like upstream's
  prayer icons, they light up only once the player's Prayer level unlocks them.

### Prayers and cost

| Prayer | Unlocks at Prayer | Helper (upstream model) | Drain | Specialty |
| --- | --- | --- | --- | --- |
| Raise Fisher | 10 | zombie | low | +3 Fishing while out |
| Raise Healer | 25 | ghost | medium | Talk-to heals |
| Raise Fighter | 35 | skeleton | as a protection prayer | strongest fighter |

- **Toggles.** One varp per necromancy prayer. The plugin's own dbtable holds name, level, drain
  and helper npc. Upstream's prayer dbtable is not touched.
- **Turning one on:**
  - needs at least 1 prayer point and the level, with upstream's messages and sounds;
  - turns off the other necromancy prayers and dismisses any helper you have;
  - refuses with "You already have a follower." if a cat is out.
- **Drain.** The plugin's own drain timer uses the same counter maths and prayer-bonus resistance
  as upstream's, so necromancy and normal prayers drain the same points side by side. No upstream
  override is needed.
- **Running out.** When points reach 0, the helper is dismissed and the necromancy toggles go off.
  The plugin's timer checks `stat(prayer) = 0` every tick, which also covers upstream's drain
  reaching 0 first.
- **Turning it off** dismisses the helper.
- **Settings.** Drains, unlock levels, heal amount, heal cooldown and fishing boost are manifest
  settings, so they can be tuned without a code change.

### Helpers

- **Spawning.** Raised beside the player with `npc_add`. Sets `%follower_uid`, sets
  `%npc_attacking_uid = uid` and uses `npc_setmode(playerfollow)`, so upstream's follower code
  treats it as a follower:
  - logout removes it;
  - a cat can't be out at the same time.
- **`%follower_obj` stays null**, so nothing respawns at login.
- **Catching up.** If the player teleports or gets more than a few tiles away, the helper is moved
  beside them with `npc_tele`.
- **Death.** Upstream's death script removes the follower and briefly leaves a copy of its npc
  type at the death spot for 50 ticks. That is a known quirk; the builder may avoid it if it is
  cheap. The plugin notices a toggle that is on with no helper, and turns the toggle off.
- **Own npc configs.** Each helper has its own npc config with combat stats: the fighter high, the
  other two low. Each reuses an upstream model, recoloured if wanted.
- **Ownership.** Only the owner can interact with a helper. Other players can't attack it.

### Fighting

- **What it attacks.** A helper attacks what its owner is attacking, and what is attacking its
  owner.
- **Hits** follow the cannon's pattern: roll the hit from the helper's stats against the target's
  defence, queue `npc_queue(2, damage, delay)` on the target, and credit the owner with
  `npc_heropoints` so drops are the owner's.
- **No XP.** Helper damage gives the player no XP. That is the designer's call, so a helper is not
  free training.
- **Monsters fight back, and helpers can die (the owner's decision).**
  - When a helper hits a monster, the monster turns on the helper rather than the owner. The
    helper's own hit script sets the monster to attack it (with `ai_opnpc2`, finding the helper
    the way Monkey Madness's hunt does). Upstream's own retaliation is not called, so the owner
    isn't pulled into a fight the helper started on their behalf.
  - **The plugin adds the generic `[ai_opnpc2,_]`.** A monster attacking a helper rolls from its
    own combat stats against the helper's defence, and queues the hit on the helper. Upstream's
    attack-roll procs are reused where they fit; the npc-against-npc defence roll is the plugin's
    own.
  - If the owner hits that monster too, upstream's normal retaliation turns it back on the owner.
    A monster fights whoever hit it last, which is good enough for a test.
  - A monster with its own specific `ai_opnpc2` (the Monkey Madness npcs) keeps its own. Bosses
    with scripted combat use the generic one unless they define their own.
  - **The aim is no upstream overrides.** If one turns out to be needed (for example, a monster's
    hunt script that keeps dragging it back to the owner), it is a normal hash-pinned script
    override, listed in the manifest. Keep it to the label that does the work.
  - **Helper hitpoints and death.** Each helper type has its own `[ai_queue2,...]` and
    `[ai_queue3,...]` (specific triggers win over upstream's `_`). At 0 hitpoints it plays a death
    animation, drops nothing, turns its prayer off, stops the drain if no necromancy prayer is left
    on, and tells the owner in plain words ("Your skeleton falls apart."). Helpers regenerate
    hitpoints as npcs normally do.
  - **Balance now matters for the fighter.** Its defence and hitpoints decide how long it lasts,
    so its stats should let it hold its own against monsters near the owner's combat level, but
    not stand up to a boss alone.

### The healer

- **Talk-to** is owner only. Anyone else gets a one-line brush-off.
- It opens a short chat in the usual npc dialogue style. Choosing **"Heal me"** restores about 10%
  of the owner's hitpoints, at most once a minute. Asking again too soon gets a line saying it
  needs time.
- **"Go away"** dismisses it and turns its prayer off.

### The fisher

- While it is out, the owner's Fishing is kept at base +3. A timer tops the boost back up as it
  wears down. That is the size of a cup of tea or a dwarven stout.
- When it is dismissed the boost wears off naturally, as any boost does.

### Messages

Plain words, short enough not to clip in the chat box (under about 70 characters a line). For
example: "You call on the dead. A skeleton claws its way up beside you."

## Decisions after review

- **Monsters can hit helpers, and helpers can die** (the owner, after a builder check). See
  [Fighting](#fighting).

## Testing

- **API 1.4.** Unit tests for:
  - plugin sprites: the path is read, and a duplicate or undeclared name fails verification;
  - interface overrides: hash mismatch, two owners, ids kept and allocated, disable and resync.
  Run the existing plugin test suite; `VerifyPluginPacks` and `VerifySeams` must pass.
- **In game.** On a local character:
  - switch pages;
  - raise and dismiss each helper;
  - run out of points;
  - teleport;
  - log out;
  - die;
  - fight with each helper, including a monster turning on the helper, the owner taking the
    monster back, and a helper dying;
  - heal (and the cooldown);
  - fish with the boost.

## Left to the builder

- Icon art.
- Exact coordinates on both pages.
- The switch's look.
- Drain numbers.
- The hit-roll formula from helper stats.
- Timer lengths.
- Dialogue wording.
- Which upstream undead models fit best.

## Part C: the full book (2026-12-30)

The owner settled a fifteen-prayer book, one prayer every three levels from 1 to 43, the same
ladder as the normal prayer book. Every prayer raises one helper; one helper at a time is what
keeps the book from being too powerful. Asked for: interesting npcs, and right-click options that
do something useful (the healer's own Heal option, for example).

| Lv | Prayer | Helper | Does | Right-click |
|---|---|---|---|---|
| 1 | Grave Rat | grave rat | weak fighter, cheap | Talk-to |
| 4 | Hearth Shade | hearth shade (ember shade) | Cooking +3 | Talk-to |
| 7 | Drowned Fisher | drowned fisherman (zombie) | Fishing +3 | Talk-to |
| 10 | Woodsman's Wake | rotting woodsman (skeleton with a hatchet) | Woodcutting +3 | Talk-to |
| 13 | Pack of Bones | skeletal packhound | carries 3 items | Check-pack, Unload; use an item on it to load |
| 16 | Barrow Delver | skeletal miner | Mining +3 | Talk-to |
| 19 | Restless Step | restless spirit (ghost) | slowly restores run energy | Draw-strength (a burst, on a cooldown) |
| 22 | Mourner's Touch | mourning ghost | heals 10% when asked, once a minute | Heal |
| 25 | Rattling Guard | skeleton guard | middling fighter | Talk-to |
| 28 | Carrion Lure | bloated corpse (wide zombie) | monsters fighting you turn on it | Taunt (pulls nearby monsters onto it) |
| 31 | Cold Forge | skeletal smith (apron, hammer) | Smithing +3 | Talk-to |
| 34 | Pale Fingers | zombie monkey | Thieving +3 | Talk-to |
| 37 | Grave Champion | crowned skeleton knight (human rig: skull, crown, rusted plate, longsword, kiteshield) | strongest fighter | Talk-to |
| 40 | Nightshade | nightshade (dark shade) | Herblore +3 | Identify-herbs |
| 43 | Gravedigger | gravedigger (ghoul with a spade) | buries the bones of your kills, normal Prayer experience | Bury-bones |

Owner rulings: names are the prayer's own, not "Raise ..."; the pack holds 3 items, not 6;
sending items to the bank is a 90+ idea and stays out; Cooking sits low because it is cheap to
train.

Calls made in building it:

- Raise cost is never more than the prayer's level, so a player at exactly that level can raise
  it. Drain uses the prayer book's table; the strongest fighter drains like a protection prayer.
- The pack is a three-slot perm inventory, so its contents survive a logout and come back with the
  hound. It is an inventory, not obj varps, because RuneScript can't turn an `obj` read from a varp
  back into the `namedobj` that `inv_add` needs; the inv move commands carry the item across instead.
  That needed `inv` in the plugin id types: plugin API 1.5. Dismissing it, or running out of points, hands its load back, dropping what
  doesn't fit. If the hound is killed, or its owner dies with it out, the load drops where it was.
  Untradeable items can't be loaded.
- Which prayer is on is one server-side varp; fifteen transmitted toggles mirror it for the buttons.
- Cooking on the hearth shade was considered and left out: upstream's cooking script needs a real
  fire or range loc. Lighting dark caves was left out too: every dark area checks its own light.
- The gravedigger works from the npc_death hook: when its owner is credited with a kill, it buries
  the bones dropped on that tile a tick later.
- Recolours in an npc config are 15-bit RGB, which the packer converts to the models' 16-bit HSL. A
  recolour source must be the RGB value that packs to the model's colour exactly; the helpers' sources
  were found by trying all 32,768. RGB 0 packs to HSL 0, so a shade's black robe recolours from
  source 0 (as upstream's Mort'ton shades do with `recol1s=0`).
- Helpers are followers (`follower=yes`, plugin API 1.6). Upstream's playerfollow walks naively at
  the player's own square, so in a doorway or corridor it pressed into walls and shuffled at random,
  and it could never keep up with a running player, which is why the first build teleported it up
  every few squares. A follower takes the open square beside its owner nearest itself (their last
  footstep on a near tie, never a square another npc or player stands on), routes there with the
  players' route finder, runs while two or more squares off, and stands still once beside them.
  Its combat routes use the same finder, so a fence or corner doesn't stall it short of a fight.
  The script only teleports it on a level change or past 12 squares; the engine puts it beside its
  owner after six ticks walled off.
- A fight it can't reach: twelve ticks in opnpc2 without a swing and it gives that monster up for
  25 ticks and comes back to follow.
- Helpers are `blockwalk=none` and `moverestrict=passthru`, so they never body-block their owner or
  another npc, and the packhound is size 1 (resized up) so it fits through a door with you.
- Raising plays the crumble-undead cast and impact; dismissing leaves a puff of smoke. The info box
  under each prayer says what raising it costs.
