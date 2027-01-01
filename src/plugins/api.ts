import type { SettingsOf, SettingsSchema } from '#/plugins/Settings.js';

/**
 * The engine plugin API: what a TypeScript plugin may see and do.
 *
 * Plugins never receive the engine's `Player`, `Npc` or `World`. They get the small surfaces
 * below, which `Context.ts` implements over the real objects. That indirection is the whole
 * point: when upstream renames something inside `Player`, one line in `Context.ts` changes and
 * every plugin keeps working. Hand a plugin the raw class and every upstream refactor breaks it.
 *
 * Engine plugins run with full access to the process, so they are trusted code - reviewed, and
 * shipped in this repository. Community content belongs in RuneScript content plugins, which can
 * only use the game's own script commands.
 */

export type Coord = { readonly level: number; readonly x: number; readonly z: number };

export interface PluginPlayer {
    readonly username: string;
    readonly displayName: string;
    readonly coord: Coord;
    /** Staff level, 0 for players. */
    readonly staffLevel: number;
    /** A game-channel message to this player. */
    message(text: string): void;
    /** Ask the engine to log this player out at its next safe opportunity, as idling does. */
    requestLogout(): void;
}

export type SpawnOptions = {
    /** Respawn after death like a map-placed npc (default), or vanish for good. */
    respawn?: boolean;
};

export type LocSpawnOptions = {
    /** Loc shape, 0-22. Defaults to 10, a centrepiece. */
    shape?: number;
    /** 0-3, a quarter turn each. Defaults to 0. */
    angle?: number;
};

export interface PluginContext<S extends SettingsSchema = SettingsSchema> {
    readonly name: string;
    readonly settings: SettingsOf<S>;
    /** The world tick, 600ms each. */
    readonly tick: number;
    log(message: string): void;
    warn(message: string): void;
    /** A game message to everyone online. */
    broadcast(message: string): void;
    players(): PluginPlayer[];
    findPlayer(username: string): PluginPlayer | null;
    /**
     * Place an npc by config name. Returns false, and warns, when the name is unknown or the npc
     * is members-only on a free world - a spawn list is not worth crashing a world over.
     */
    spawnNpc(npc: string, coord: Coord, options?: SpawnOptions): boolean;
    /**
     * Place a loc by config name for the rest of the run, with its collision. Added at run time,
     * so the client does not draw it on the minimap. Returns false, and warns, on an unknown name
     * or a shape or angle out of range. Since API 1.1.
     */
    spawnLoc(loc: string, coord: Coord, options?: LocSpawnOptions): boolean;
}

export interface EnginePlugin<S extends SettingsSchema = SettingsSchema> {
    /** Lowercase, digits and underscores. Addresses the plugin in plugins.json. */
    readonly name: string;
    /** The API range this plugin was written against, e.g. "^1.0". */
    readonly api: string;
    readonly description?: string;
    readonly settings?: S;

    /** Once, on the first world cycle - after maps, npcs and scripts are loaded. */
    onWorldReady?(ctx: PluginContext<S>): void;
    /** Every tick, before the engine's own processing. Keep it cheap. */
    onCycle?(ctx: PluginContext<S>, tick: number): void;
    /** A player has finished logging in. */
    onLogin?(ctx: PluginContext<S>, player: PluginPlayer): void;
    /**
     * The client reported it has been idle. Return true to take responsibility and skip the
     * engine's idle logout; the first plugin to return true wins.
     */
    onIdleTimer?(ctx: PluginContext<S>, player: PluginPlayer): boolean;
}

/** Identity function that pins the settings type, so `ctx.settings.foo` is typed. */
export function definePlugin<S extends SettingsSchema>(plugin: EnginePlugin<S>): EnginePlugin<S> {
    return plugin;
}
