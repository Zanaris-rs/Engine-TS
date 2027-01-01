import LocType from '#/cache/config/LocType.js';
import NpcType from '#/cache/config/NpcType.js';
import World from '#/engine/World.js';
import { EntityLifeCycle } from '#/engine/entity/EntityLifeCycle.js';
import Loc from '#/engine/entity/Loc.js';
import Npc from '#/engine/entity/Npc.js';
import type Player from '#/engine/entity/Player.js';
import type { Coord, LocSpawnOptions, PluginContext, PluginPlayer, SpawnOptions } from '#/plugins/api.js';
import type { SettingsOf, SettingsSchema } from '#/plugins/Settings.js';
import Environment from '#/util/Environment.js';

/**
 * The one file that knows both sides: the plugin API's surfaces, implemented over the engine's
 * real classes. When upstream changes `Player` or `World`, this is what gets fixed.
 *
 * World is only touched inside functions, never at module load: World.ts imports the plugin
 * registry, which imports this, so World is still initialising when this module is evaluated.
 */

const wrappers: WeakMap<Player, PluginPlayer> = new WeakMap();

type KeptLoc = { level: number; x: number; z: number; type: number; width: number; length: number; shape: number; angle: number; loc: Loc | null };

/**
 * Locs placed by spawnLoc. The client draws static locs from its own map files, so a plugin's
 * loc has to be a dynamic one, which the zone sends to every player who loads it. But when
 * content changes a dynamic loc - a tree to its stump - the engine removes it for good once
 * the change times out, where a map loc would revert. So these are put back, as they were, on
 * the tick after the engine removes them: the stump stays its full respawn time, as a map
 * tree's does.
 */
const keptLocs: KeptLoc[] = [];

function placeKept(kept: KeptLoc): void {
    kept.loc = new Loc(kept.level, kept.x, kept.z, kept.width, kept.length, EntityLifeCycle.DESPAWN, kept.type, kept.shape, kept.angle);
    World.addLoc(kept.loc, -1);
}

/** Called by the registry each tick: restore plugin locs the engine has removed. */
export function restoreKeptLocs(): void {
    for (const kept of keptLocs) {
        if (kept.loc && !kept.loc.isActive) {
            placeKept(kept);
        }
    }
}

/** One stable wrapper per player, so plugins can key a WeakMap on it. */
export function wrapPlayer(player: Player): PluginPlayer {
    let wrapped = wrappers.get(player);

    if (!wrapped) {
        wrapped = {
            get username() {
                return player.username;
            },
            get displayName() {
                return player.displayName;
            },
            get coord(): Coord {
                return { level: player.level, x: player.x, z: player.z };
            },
            get staffLevel() {
                return player.staffModLevel;
            },
            message(text: string) {
                player.messageGame(text);
            },
            requestLogout() {
                player.requestIdleLogout = true;
            }
        };
        wrappers.set(player, wrapped);
    }

    return wrapped;
}

export function createContext<S extends SettingsSchema>(name: string, settings: SettingsOf<S>): PluginContext<S> {
    return {
        name,
        settings,
        get tick() {
            return World.currentTick;
        },
        log(message: string) {
            console.log(`[plugin:${name}] ${message}`);
        },
        warn(message: string) {
            console.warn(`[plugin:${name}] ${message}`);
        },
        broadcast(message: string) {
            World.broadcastMes(message);
        },
        players() {
            return Array.from(World.playerLoop.all(), wrapPlayer);
        },
        findPlayer(username: string) {
            const player = World.getPlayerByUsername(username);
            return player ? wrapPlayer(player) : null;
        },
        spawnNpc(npc: string, coord: Coord, options: SpawnOptions = {}) {
            const type = NpcType.getByName(npc);

            if (!type) {
                console.warn(`[plugin:${name}] cannot spawn "${npc}": no npc by that name`);
                return false;
            }
            if (type.members && !Environment.node.members) {
                console.warn(`[plugin:${name}] not spawning members npc "${npc}" on a free world`);
                return false;
            }

            // exactly what GameMap.loadNpcs does for a map-placed npc
            const lifecycle = options.respawn === false ? EntityLifeCycle.DESPAWN : EntityLifeCycle.RESPAWN;
            const spawned = new Npc(coord.level, coord.x, coord.z, type.size, type.size, lifecycle, World.getNextNid(), type.id, type.blockwalk);
            World.addNpc(spawned, -1);
            return true;
        },

        spawnLoc(loc: string, coord: Coord, options: LocSpawnOptions = {}) {
            const type = LocType.getByName(loc);
            if (!type) {
                console.warn(`[plugin:${name}] cannot spawn "${loc}": no loc by that name`);
                return false;
            }

            const shape = options.shape ?? 10;
            const angle = options.angle ?? 0;
            if (!Number.isInteger(shape) || shape < 0 || shape > 22 || !Number.isInteger(angle) || angle < 0 || angle > 3) {
                console.warn(`[plugin:${name}] cannot spawn "${loc}": shape ${shape} / angle ${angle} out of range`);
                return false;
            }

            // a dynamic loc that never expires: World.addLoc adds its collision, as the map loader
            // does for a static one, and the zone sends it to everyone who loads the area
            const kept = { level: coord.level, x: coord.x, z: coord.z, type: type.id, width: type.width, length: type.length, shape, angle, loc: null as Loc | null };
            placeKept(kept);
            keptLocs.push(kept);
            return true;
        }
    };
}
