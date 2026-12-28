import type Player from '#/engine/entity/Player.js';
import type { EnginePlugin, PluginContext } from '#/plugins/api.js';
import { PLUGIN_API_VERSION, satisfies } from '#/plugins/ApiVersion.js';
import { createContext, restoreKeptLocs, wrapPlayer } from '#/plugins/Context.js';
import { disabledPlugins, readPluginsConfig, resolveSettings, validateSchema } from '#/plugins/Settings.js';
import ContentSpawns from '#/plugins/content_spawns/ContentSpawns.js';
import IdleTimeout from '#/plugins/idle_timeout/IdleTimeout.js';
import LoginMotd from '#/plugins/login_motd/LoginMotd.js';
import WorldAnnounce from '#/plugins/world_announce/WorldAnnounce.js';

/**
 * The single entry point every engine seam imports. Seams are two added lines - an import and a
 * call - and never modify an existing line, so they rebase cleanly onto new upstream revisions.
 * The methods here keep the engine's own types; plugins only ever see the API in `api.ts`.
 *
 * To add an engine plugin, import it and list it in `ENGINE_PLUGINS`. See PLUGIN_API.md.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ENGINE_PLUGINS: EnginePlugin<any>[] = [IdleTimeout, LoginMotd, WorldAnnounce, ContentSpawns];

/** A plugin that throws this many times is switched off, so one bug cannot flood the log every tick. */
const MAX_ERRORS = 10;

type Loaded = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    plugin: EnginePlugin<any>;
    ctx: PluginContext;
    errors: number;
};

let loaded: Loaded[] | null = null;
let worldReady = false;

/** Resolve settings, check API compatibility and drop disabled plugins - once, on first use. */
function load(): Loaded[] {
    if (loaded) {
        return loaded;
    }

    const { config, problem } = readPluginsConfig();
    if (problem) {
        console.warn(`[plugins] ${problem}`);
    }
    const disabled = disabledPlugins(config);
    loaded = [];

    for (const plugin of ENGINE_PLUGINS) {
        if (disabled.has(plugin.name)) {
            continue;
        }

        if (!satisfies(PLUGIN_API_VERSION, plugin.api)) {
            console.warn(`[plugins] not loading ${plugin.name}: written for API ${plugin.api}, this server provides ${PLUGIN_API_VERSION}`);
            continue;
        }

        const schemaProblems = validateSchema(plugin.settings);
        if (schemaProblems.length > 0) {
            console.warn(`[plugins] not loading ${plugin.name}: ${schemaProblems.join('; ')}`);
            continue;
        }

        const { values, problems } = resolveSettings(plugin.name, plugin.settings, config);
        for (const p of problems) {
            console.warn(`[plugins] ${p}`);
        }

        loaded.push({ plugin, ctx: createContext(plugin.name, values), errors: 0 });
    }

    return loaded;
}

/** Run one plugin's hook, containing anything it throws. Returns undefined when it threw. */
function guarded<T>(entry: Loaded, hook: string, call: () => T): T | undefined {
    if (entry.errors >= MAX_ERRORS) {
        return undefined;
    }

    try {
        return call();
    } catch (err) {
        entry.errors++;
        console.error(`[plugin:${entry.plugin.name}] ${hook} threw:`, err);
        if (entry.errors >= MAX_ERRORS) {
            console.error(`[plugin:${entry.plugin.name}] switched off after ${MAX_ERRORS} errors`);
        }
        return undefined;
    }
}

export default {
    /** Returns true when a plugin handled the packet and the engine default must be skipped. */
    onIdleTimer(player: Player): boolean {
        for (const entry of load()) {
            const hook = entry.plugin.onIdleTimer;
            if (hook && guarded(entry, 'onIdleTimer', () => hook(entry.ctx, wrapPlayer(player))) === true) {
                return true;
            }
        }
        return false;
    },

    onLogin(player: Player): void {
        for (const entry of load()) {
            const hook = entry.plugin.onLogin;
            if (hook) {
                guarded(entry, 'onLogin', () => hook(entry.ctx, wrapPlayer(player)));
            }
        }
    },

    onCycle(currentTick: number): void {
        const plugins = load();

        // the first cycle is the earliest point at which maps, npcs and scripts are all loaded,
        // and using it means world-ready needs no seam of its own
        if (!worldReady) {
            worldReady = true;
            for (const entry of plugins) {
                const hook = entry.plugin.onWorldReady;
                if (hook) {
                    guarded(entry, 'onWorldReady', () => hook(entry.ctx));
                }
            }
        }

        restoreKeptLocs();

        for (const entry of plugins) {
            const hook = entry.plugin.onCycle;
            if (hook) {
                guarded(entry, 'onCycle', () => hook(entry.ctx, currentTick));
            }
        }
    },

    /** For tests and `::` tooling: what loaded, with its resolved settings. */
    loaded(): { name: string; settings: Record<string, unknown> }[] {
        return load().map(e => ({ name: e.plugin.name, settings: { ...e.ctx.settings } }));
    }
};
