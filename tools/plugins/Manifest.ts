import fs from 'fs';
import path from 'path';

import { PLUGIN_API_VERSION, compareVersions, isConstraint, satisfies } from '#/plugins/ApiVersion.js';
import { parseCoordLiteral } from '#/plugins/Coord.js';
import { type SettingsSchema, validateSchema } from '#/plugins/Settings.js';
import Environment from '#/util/Environment.js';
import { listPlugins, pluginsRoot } from '#tools/plugins/PluginPacks.js';

export { compareVersions };

/**
 * `plugin.json` - what a plugin says about itself.
 *
 * The field that earns its keep is `revision`. Ids are per-revision: npc and loc both have to move
 * between 289 and 377, and a plugin built against one will not merely fail on the other, it will
 * half-work - content resolving to whatever now occupies those ids. Refusing at install is the
 * only honest option.
 *
 * `assets` makes a plugin a recipe rather than a copy. Rather than shipping extracted `.ob2`
 * files, a plugin says where they come from and the installing server imports them from its own
 * content checkout.
 */
export type AssetSource = {
    /** A branch of the content repo, e.g. "377-wip". */
    from: string;
    /** Path to the model within that branch. */
    model: string;
    /** The name it is registered under here. */
    as: string;
    /**
     * For a worn model or a chathead: translate its animation labels into this revision's rig
     * ("human" or "chathead") as it is imported. Without it a rigged import keeps the labels of
     * the revision it came from and deforms when animated. Since API 1.2.
     */
    rig?: string;
};

export type Manifest = {
    name: string;
    version: string;
    description: string;
    /** The content revision this plugin's ids and configs were written against. */
    revision: number;
    authors?: string[];
    license?: string;
    repository?: string;
    /** The plugin API range it was written against, e.g. "^1.0". See PLUGIN_API.md. */
    api?: string;
    /** "content" (RuneScript and configs - the default) or "engine" (trusted TypeScript). */
    tier?: 'content' | 'engine';
    /** Other plugins that must be installed, as name -> "^1.2", ">=1.2.0" or an exact version. */
    requires?: Record<string, string>;
    /** What a server owner may tune. Compiled to `^<plugin>_<setting>` constants. */
    settings?: SettingsSchema;
    /** Npcs and locs placed in the world without a map edit. */
    spawns?: Spawn[];
    /**
     * Upstream scripts this plugin replaces, as `"[trigger,subject]": "<hash>"`. The hash is of
     * upstream's script as the plugin's author last read it; a different hash stops the sync, so
     * a changed upstream script is re-read rather than silently replaced. Since API 1.1.
     */
    overrides?: Record<string, string>;
    assets?: AssetSource[];
    /**
     * Models the plugin's authors made themselves, which ship in its `models/` folder, with the
     * rig ("human" or "chathead") each was labelled against in this revision, so verification
     * checks their labels as it does a relabelled import. Since API 1.3.
     */
    models?: { model: string; rig?: string }[];
    /**
     * Sprites the plugin ships, in `sprites/plugins/<plugin>/`. Names are global in the client's
     * media archive, so each takes a `plugin_<plugin>_` prefix. Since API 1.4.
     */
    sprites?: { sprite: string }[];
    /**
     * Upstream interfaces this plugin replaces, as `"<interface>": "<hash>"`. The plugin ships the
     * replacement as `interfaces/<interface>.if`; the hash is of upstream's whole `.if` file, so a
     * changed upstream interface stops the sync. Since API 1.4.
     */
    interfaces?: Record<string, string>;
};

export type Spawn =
    | {
          /** An npc config name - the plugin's own or any existing one. */
          npc: string;
          /** RuneScript coord literal, `level_mx_mz_lx_lz`. */
          coord: string;
      }
    | {
          /** A loc config name. Since API 1.1. */
          loc: string;
          coord: string;
          /** 0-22, default 10 (a centrepiece). */
          shape?: number;
          /** 0-3, default 0. */
          angle?: number;
      };

export type ManifestProblem = { plugin: string; message: string; hint?: string };

const NAME = /^[a-z][a-z0-9_]*$/;
const VERSION = /^\d+\.\d+\.\d+$/;

export function manifestPath(plugin: string): string {
    return path.join(pluginsRoot(), plugin, 'plugin.json');
}

export function readManifest(plugin: string): Manifest | null {
    const file = manifestPath(plugin);

    if (!fs.existsSync(file)) {
        return null;
    }

    return JSON.parse(fs.readFileSync(file, 'utf8')) as Manifest;
}

/**
 * Validate every installed plugin's manifest, including how they relate to each other.
 * Returns the problems rather than throwing, so a caller can report them all at once.
 */
export function validateManifests(enabled: (plugin: string) => boolean): { manifests: Map<string, Manifest>; problems: ManifestProblem[] } {
    const manifests = new Map<string, Manifest>();
    const problems: ManifestProblem[] = [];

    for (const plugin of listPlugins()) {
        let manifest: Manifest | null;

        try {
            manifest = readManifest(plugin);
        } catch (err) {
            problems.push({ plugin, message: `plugin.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}` });
            continue;
        }

        if (!manifest) {
            problems.push({ plugin, message: 'has no plugin.json', hint: `create ${path.relative(process.cwd(), manifestPath(plugin))} with name, version, description and revision` });
            continue;
        }

        for (const field of ['name', 'version', 'description', 'revision'] as const) {
            if (manifest[field] === undefined) {
                problems.push({ plugin, message: `plugin.json is missing "${field}"` });
            }
        }

        if (manifest.name !== undefined && manifest.name !== plugin) {
            problems.push({ plugin, message: `plugin.json says name "${manifest.name}" but the directory is "${plugin}"`, hint: 'the name addresses the plugin in config and generated constants, so they have to agree' });
        }

        if (manifest.name !== undefined && !NAME.test(manifest.name)) {
            problems.push({ plugin, message: `"${manifest.name}" is not a usable name`, hint: 'lowercase letters, digits and underscores, starting with a letter - it becomes part of a generated constant' });
        }

        if (manifest.version !== undefined && !VERSION.test(manifest.version)) {
            problems.push({ plugin, message: `version "${manifest.version}" is not major.minor.patch` });
        }

        if (manifest.revision !== undefined && manifest.revision !== Environment.engine.revision) {
            problems.push({
                plugin,
                message: `targets revision ${manifest.revision}, but this server is ${Environment.engine.revision}`,
                hint: 'ids are per-revision - npc and loc both move between 289 and 377, so this would half-work rather than fail'
            });
        }

        if (manifest.api === undefined) {
            problems.push({ plugin, message: 'plugin.json is missing "api"', hint: `add "api": "^1.0" - the plugin API range it was written against (this server provides ${PLUGIN_API_VERSION})` });
        } else if (!isConstraint(manifest.api)) {
            problems.push({ plugin, message: `api "${manifest.api}" is not a version range`, hint: 'use "^1.0", ">=1.0.0" or an exact version' });
        } else if (!satisfies(PLUGIN_API_VERSION, manifest.api)) {
            problems.push({ plugin, message: `written for plugin API ${manifest.api}, but this server provides ${PLUGIN_API_VERSION}`, hint: 'a hook it relies on may not exist or may behave differently here' });
        }

        if (manifest.tier !== undefined && manifest.tier !== 'content' && manifest.tier !== 'engine') {
            problems.push({ plugin, message: `tier "${String(manifest.tier)}" is not "content" or "engine"` });
        }

        for (const p of validateSchema(manifest.settings)) {
            problems.push({ plugin, message: p });
        }

        for (const [name, spec] of Object.entries(manifest.settings ?? {})) {
            if (spec?.type === 'string') {
                problems.push({ plugin, message: `setting "${name}" is a string, but content settings become RuneScript int constants`, hint: 'use int or boolean' });
            }
        }

        for (const [dep, constraint] of Object.entries(manifest.requires ?? {})) {
            if (!isConstraint(constraint)) {
                problems.push({ plugin, message: `requires ${dep} "${constraint}", which is not a version range` });
            }
        }

        if (manifest.spawns !== undefined && !Array.isArray(manifest.spawns)) {
            problems.push({ plugin, message: '"spawns" must be a list of { npc, coord }' });
        }
        for (const spawn of (Array.isArray(manifest.spawns) ? manifest.spawns : []) as Record<string, unknown>[]) {
            const isNpc = typeof spawn?.npc === 'string' && spawn.npc.length > 0;
            const isLoc = typeof spawn?.loc === 'string' && spawn.loc.length > 0;
            if (isNpc === isLoc) {
                problems.push({ plugin, message: `a spawn needs exactly one of "npc" or "loc": ${JSON.stringify(spawn)}` });
            }
            if (isLoc) {
                const shape = spawn.shape ?? 10;
                const angle = spawn.angle ?? 0;
                if (!Number.isInteger(shape) || (shape as number) < 0 || (shape as number) > 22) {
                    problems.push({ plugin, message: `loc spawn ${spawn.loc}: shape ${JSON.stringify(shape)} is not 0-22` });
                }
                if (!Number.isInteger(angle) || (angle as number) < 0 || (angle as number) > 3) {
                    problems.push({ plugin, message: `loc spawn ${spawn.loc}: angle ${JSON.stringify(angle)} is not 0-3` });
                }
            }
            if (typeof spawn?.coord !== 'string' || parseCoordLiteral(spawn.coord) === null) {
                problems.push({ plugin, message: `spawn coord ${JSON.stringify(spawn?.coord)} is not level_mx_mz_lx_lz`, hint: 'copy it from ::~pos, e.g. "0_51_60_30_42"' });
            }
        }

        for (const asset of Array.isArray(manifest.assets) ? manifest.assets : []) {
            if (asset?.rig !== undefined && asset.rig !== 'human' && asset.rig !== 'chathead') {
                problems.push({ plugin, message: `asset ${asset.as}: rig "${String(asset.rig)}" is not "human" or "chathead"` });
            }
        }

        if (manifest.models !== undefined && !Array.isArray(manifest.models)) {
            problems.push({ plugin, message: '"models" must be a list of { "model": name, "rig"?: "human" | "chathead" }' });
        }
        for (const own of Array.isArray(manifest.models) ? manifest.models : []) {
            if (typeof own?.model !== 'string') {
                problems.push({ plugin, message: `models: ${JSON.stringify(own)} has no "model" name` });
            } else if (own.rig !== undefined && own.rig !== 'human' && own.rig !== 'chathead') {
                problems.push({ plugin, message: `model ${own.model}: rig "${String(own.rig)}" is not "human" or "chathead"` });
            }
        }

        if (manifest.overrides !== undefined) {
            const ok = typeof manifest.overrides === 'object' && manifest.overrides !== null && !Array.isArray(manifest.overrides);
            for (const [header, hash] of ok ? Object.entries(manifest.overrides) : []) {
                if (!/^\[[a-z0-9_]+,[^\]]+\]$/.test(header)) {
                    problems.push({ plugin, message: `override "${header}" is not a script header like "[label,cut_tree]"` });
                }
                if (typeof hash !== 'string' || !/^[0-9a-f]{10}$/.test(hash)) {
                    problems.push({ plugin, message: `override ${header}: "${String(hash)}" is not a 10-digit hash`, hint: 'npx tsx tools/plugins/Overrides.ts hash "<header>"' });
                }
            }
            if (!ok) {
                problems.push({ plugin, message: '"overrides" must be an object of "[trigger,subject]": "<hash>"' });
            }
        }

        if (manifest.sprites !== undefined && !Array.isArray(manifest.sprites)) {
            problems.push({ plugin, message: '"sprites" must be a list of { "sprite": name }' });
        }
        for (const own of Array.isArray(manifest.sprites) ? manifest.sprites : []) {
            if (typeof own?.sprite !== 'string' || own.sprite.length === 0) {
                problems.push({ plugin, message: `sprites: ${JSON.stringify(own)} has no "sprite" name` });
            }
        }

        if (manifest.interfaces !== undefined) {
            const ok = typeof manifest.interfaces === 'object' && manifest.interfaces !== null && !Array.isArray(manifest.interfaces);
            for (const [name, hash] of ok ? Object.entries(manifest.interfaces) : []) {
                if (!/^[a-z0-9_]+$/.test(name)) {
                    problems.push({ plugin, message: `interface override "${name}" is not an interface name like "prayer"` });
                }
                if (typeof hash !== 'string' || !/^[0-9a-f]{10}$/.test(hash)) {
                    problems.push({ plugin, message: `interface override ${name}: "${String(hash)}" is not a 10-digit hash`, hint: `npx tsx tools/plugins/Overrides.ts hash --interface ${name}` });
                }
            }
            if (!ok) {
                problems.push({ plugin, message: '"interfaces" must be an object of "<interface>": "<hash>"' });
            }
        }

        if (manifest.name !== undefined) {
            manifests.set(manifest.name, manifest);
        }
    }

    // dependencies, once every manifest is known
    for (const [name, manifest] of manifests) {
        for (const [dep, constraint] of Object.entries(manifest.requires ?? {})) {
            const found = manifests.get(dep);

            if (!found) {
                problems.push({ plugin: name, message: `requires "${dep}", which is not installed` });
                continue;
            }

            if (!enabled(dep)) {
                problems.push({ plugin: name, message: `requires "${dep}", which is installed but disabled` });
                continue;
            }

            if (!satisfies(found.version, constraint)) {
                problems.push({ plugin: name, message: `requires ${dep} ${constraint}, but ${found.version} is installed` });
            }
        }
    }

    return { manifests, problems };
}
