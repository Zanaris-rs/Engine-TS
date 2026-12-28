import NpcType from '#/cache/config/NpcType.js';
import World from '#/engine/World.js';
import { EntityLifeCycle } from '#/engine/entity/EntityLifeCycle.js';
import Npc from '#/engine/entity/Npc.js';
import type Player from '#/engine/entity/Player.js';
import type { Coord, PluginContext, PluginPlayer, SpawnOptions } from '#/plugins/api.js';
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
        }
    };
}
