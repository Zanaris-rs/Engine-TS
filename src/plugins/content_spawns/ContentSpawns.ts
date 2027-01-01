import fs from 'fs';
import path from 'path';

import { definePlugin } from '#/plugins/api.js';
import { parseCoordLiteral } from '#/plugins/Coord.js';
import { disabledPlugins, readPluginsConfig } from '#/plugins/Settings.js';
import Environment from '#/util/Environment.js';

/**
 * Places the npcs and locs that content plugins declare under `"spawns"` in their plugin.json.
 *
 * World placement is otherwise a map edit: npc spawns live in the region's `.jm2`, an upstream
 * file, so every plugin that placed something would carry a seam in a different map square. A
 * declared spawn needs none - this reads the manifests once the world is up and adds each npc
 * exactly as the map loader does, so it respawns on the npc's own `respawnrate`.
 *
 * It is an engine plugin itself, built only on the public API, which is also the proof that the
 * API is enough to write one.
 */
type DeclaredSpawn = { npc?: string; loc?: string; coord: string; shape?: number; angle?: number };

function pluginsDir(): string {
    return path.resolve(Environment.build.srcDir, 'scripts', 'plugins');
}

export function readDeclaredSpawns(): { plugin: string; spawn: DeclaredSpawn }[] {
    const dir = pluginsDir();
    if (!fs.existsSync(dir)) {
        return [];
    }

    const disabled = disabledPlugins(readPluginsConfig().config);
    const found: { plugin: string; spawn: DeclaredSpawn }[] = [];

    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('_') || disabled.has(entry.name)) {
            continue;
        }

        const manifest = path.join(dir, entry.name, 'plugin.json');
        if (!fs.existsSync(manifest)) {
            continue;
        }

        try {
            const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8')) as { spawns?: DeclaredSpawn[] };
            for (const spawn of parsed.spawns ?? []) {
                found.push({ plugin: entry.name, spawn });
            }
        } catch {
            // VerifyPluginPacks reports broken manifests; a world should still start
        }
    }

    return found;
}

export default definePlugin({
    name: 'content_spawns',
    api: '^1.0',
    description: 'Places npcs and locs that content plugins declare under "spawns" in plugin.json.',

    onWorldReady(ctx) {
        let npcs = 0;
        let locs = 0;

        for (const { plugin, spawn } of readDeclaredSpawns()) {
            const what = spawn.npc ?? spawn.loc ?? '?';
            const coord = parseCoordLiteral(spawn.coord);
            if (!coord) {
                ctx.warn(`${plugin}: "${spawn.coord}" is not a level_mx_mz_lx_lz coordinate, skipping ${what}`);
                continue;
            }

            if (spawn.npc && ctx.spawnNpc(spawn.npc, coord)) {
                npcs++;
            } else if (spawn.loc && ctx.spawnLoc(spawn.loc, coord, { shape: spawn.shape, angle: spawn.angle })) {
                locs++;
            }
        }

        if (npcs + locs > 0) {
            ctx.log(`placed ${npcs} npc(s) and ${locs} loc(s) declared by content plugins`);
        }
    }
});
