/**
 * The plugin API's version and the hooks it promises. Deliberately dependency-free, so the build
 * tools can import it without pulling in the engine.
 *
 * The hook lists ARE the API. Adding a hook is a minor bump; changing what a hook passes, when it
 * fires, or removing one is a major bump. A plugin declares the range it was written against in
 * its manifest (`"api": "^1.0"`) and is refused when this server cannot honour it, rather than
 * being allowed to half-work.
 *
 * See PLUGIN_API.md for what each hook guarantees.
 */
export const PLUGIN_API_VERSION = '1.6.0';

/** RuneScript hooks: core content calls `~plugin_<hook>`, plugins define `[proc,<plugin>_<hook>]`. */
export const CONTENT_HOOKS = ['login', 'logout', 'npc_death'] as const;
export type ContentHook = (typeof CONTENT_HOOKS)[number];

/** TypeScript hooks an engine plugin may implement. */
export const ENGINE_HOOKS = ['onWorldReady', 'onCycle', 'onLogin', 'onIdleTimer'] as const;
export type EngineHook = (typeof ENGINE_HOOKS)[number];

function parse(version: string): [number, number, number] | null {
    const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(version.trim());
    return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : null;
}

/** Compare two `major.minor.patch` strings; a missing component counts as zero. */
export function compareVersions(a: string, b: string): number {
    const pa = parse(a) ?? [0, 0, 0];
    const pb = parse(b) ?? [0, 0, 0];

    for (let i = 0; i < 3; i++) {
        if (pa[i] !== pb[i]) {
            return pa[i] - pb[i];
        }
    }

    return 0;
}

/**
 * Whether `version` satisfies `constraint`. Supports `^1.2` (same major, at least 1.2), `>=1.2.0`
 * and an exact version. Anything else is rejected rather than guessed at.
 */
export function satisfies(version: string, constraint: string): boolean {
    const c = constraint.trim();

    if (c.startsWith('^')) {
        const want = parse(c.slice(1));
        const have = parse(version);
        return want !== null && have !== null && have[0] === want[0] && compareVersions(version, c.slice(1)) >= 0;
    }

    if (c.startsWith('>=')) {
        return parse(c.slice(2)) !== null && compareVersions(version, c.slice(2)) >= 0;
    }

    return parse(c) !== null && compareVersions(version, c) === 0;
}

/** True when a constraint string is one `satisfies` understands. */
export function isConstraint(constraint: string): boolean {
    const c = constraint.trim();
    const body = c.startsWith('^') ? c.slice(1) : c.startsWith('>=') ? c.slice(2) : c;
    return parse(body) !== null;
}
