import fs from 'fs';
import path from 'path';

import IdPack from '#tools/pack/core/IdPack.js';
import { applyPatches, ConfigPatch, readPluginPatches } from '#tools/plugins/ConfigPatches.js';
import { applyMapPatches, MapPatch, parseSquare, pluginIdsInSquare, readPluginMaps, resolveSquareNames, Resolver, serializeSquare, touched } from '#tools/plugins/MapPatches.js';
import { blankScripts, hashScript, pluginScriptHeaders, splitScripts, upstreamScripts } from '#tools/plugins/Overrides.js';
import { hashInterface, upstreamInterfaces } from '#tools/plugins/PluginInterfaces.js';

/**
 * The build plan: what the packer must do differently because of plugins (API 1.1).
 *
 * The sync works it out from the enabled plugins' manifests and patch files, checks it against
 * upstream, and writes it to `scripts/plugins/_generated/build.json`. The packer only reads that
 * file, through the two seams in tools/pack, so the packer never needs to know what a plugin is.
 */

export type PlannedOverride = { plugin: string; header: string; file: string; hash: string };
export type PlannedPatch = ConfigPatch & { file: string };
/** A plugin's own map square (API 1.3); `file` is content-relative. */
export type PlannedSquare = { plugin: string; square: string; file: string };
/**
 * An upstream interface a plugin replaces (API 1.4). `file` is upstream's `.if`, `replacement`
 * the plugin's, both content-relative; `hash` is of upstream's file as the plugin last read it.
 */
export type PlannedInterface = { plugin: string; name: string; file: string; replacement: string; hash: string };
export type BuildPlan = { overrides: PlannedOverride[]; patches: PlannedPatch[]; maps: MapPatch[]; squares: PlannedSquare[]; interfaces: PlannedInterface[] };

export const PLAN_FILE = 'scripts/plugins/_generated/build.json';

type PluginInput = { name: string; dir: string; overrides: Record<string, string>; interfaces?: Record<string, string> };

function walkExt(dir: string, ext: string, out: string[]): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            walkExt(full, ext, out);
        } else if (entry.name.endsWith(ext)) {
            out.push(full);
        }
    }
}

/** Which upstream file defines config `[name]` of a type, content-relative, or null. */
function configFile(contentDir: string, type: string, name: string, cache: Map<string, Map<string, string>>): string | null {
    let index = cache.get(type);
    if (!index) {
        index = new Map();
        const files: string[] = [];
        walkExt(path.join(contentDir, 'scripts'), `.${type}`, files);
        const pluginsDir = path.join(contentDir, 'scripts', 'plugins') + path.sep;
        for (const full of files.sort()) {
            if (full.startsWith(pluginsDir)) {
                continue;
            }
            const rel = path.relative(contentDir, full).split(path.sep).join('/');
            for (const line of fs.readFileSync(full, 'utf8').split(/\r?\n/)) {
                const m = line.trim().match(/^\[([^\]]+)\]$/);
                if (m) {
                    index.set(m[1], rel);
                }
            }
        }
        cache.set(type, index);
    }
    return index.get(name) ?? null;
}

/**
 * Config names for map patch additions: this checkout's packs, plus `extra` - the plugin ids the
 * sync has just allocated, which are not in the packs until it writes them.
 */
export function packResolver(contentDir: string, extra: { type: string; name: string; id: number }[] = []): Resolver {
    const packs = new Map<string, IdPack>();
    return (type, name) => {
        const own = extra.find(e => e.type === type && e.name === name);
        if (own) {
            return own.id;
        }
        let pack = packs.get(type);
        if (!pack) {
            pack = new IdPack(type, path.join(contentDir, 'pack')).load();
            packs.set(type, pack);
        }
        return pack.getByName(name);
    };
}

/** Work out and check the plan. Returns problems rather than throwing, so the sync lists them all. */
export function makeBuildPlan(contentDir: string, plugins: PluginInput[], resolve: Resolver = packResolver(contentDir)): { plan: BuildPlan; problems: string[] } {
    const problems: string[] = [];
    const plan: BuildPlan = { overrides: [], patches: [], maps: [], squares: [], interfaces: [] };

    const wantsOverrides = plugins.some(p => Object.keys(p.overrides).length > 0);
    const upstream = wantsOverrides ? upstreamScripts(contentDir) : new Map();
    const overriddenBy = new Map<string, string>();

    for (const plugin of plugins) {
        const own = Object.keys(plugin.overrides).length > 0 ? pluginScriptHeaders(plugin.dir) : new Set<string>();

        for (const [rawHeader, hash] of Object.entries(plugin.overrides)) {
            const header = rawHeader.toLowerCase();
            const block = upstream.get(header);
            if (!block) {
                problems.push(`${plugin.name}: overrides ${header}, which upstream does not define`);
                continue;
            }
            const actual = hashScript(block.text);
            if (actual !== hash) {
                problems.push(`${plugin.name}: upstream ${header} changed (${block.file}:${block.start + 1}, hash ${actual}, the override was written against ${hash}) - re-read it, update the override, then the hash`);
            }
            if (!own.has(header)) {
                problems.push(`${plugin.name}: overrides ${header} but does not define it in its own scripts`);
            }
            const other = overriddenBy.get(header);
            if (other) {
                problems.push(`${header} is overridden by both ${other} and ${plugin.name}`);
            }
            overriddenBy.set(header, plugin.name);
            plan.overrides.push({ plugin: plugin.name, header, file: block.file, hash });
        }
    }

    const configCache = new Map<string, Map<string, string>>();
    const patchedBy = new Map<string, string>();

    for (const plugin of plugins) {
        const { patches, errors } = readPluginPatches(plugin.name, plugin.dir);
        problems.push(...errors);

        for (const patch of patches) {
            const key = `${patch.type} ${patch.name}`;
            const file = configFile(contentDir, patch.type, patch.name, configCache);
            if (!file) {
                problems.push(`${patch.source}: no upstream ${patch.type} config [${patch.name}] - a plugin's own configs need no patch`);
                continue;
            }
            const other = patchedBy.get(key);
            if (other && other !== plugin.name) {
                problems.push(`${patch.source}: [${key}] is patched by both ${other} and ${plugin.name}`);
            }
            patchedBy.set(key, plugin.name);
            plan.patches.push({ ...patch, file });
        }
    }

    // every patch must apply cleanly to today's upstream
    for (const file of new Set(plan.patches.map(p => p.file))) {
        try {
            applyPatches(
                fs.readFileSync(path.join(contentDir, file), 'utf8'),
                plan.patches.filter(p => p.file === file)
            );
        } catch (err) {
            problems.push(err instanceof Error ? err.message : String(err));
        }
    }

    // API 1.3: plugin map squares and map patches
    const squareOwner = new Map<string, string>();
    const maps: MapPatch[] = [];
    for (const plugin of plugins) {
        const found = readPluginMaps(plugin.name, plugin.dir);
        problems.push(...found.errors);
        for (const { square, file } of found.squares) {
            if (fs.existsSync(path.join(contentDir, 'maps', `${square}.jm2`))) {
                problems.push(`${plugin.name}/maps/${square}.jm2: upstream already has square ${square} - change it with ${square}.patch instead`);
                continue;
            }
            const other = squareOwner.get(square);
            if (other) {
                problems.push(`square ${square} is shipped by both ${other} and ${plugin.name}`);
                continue;
            }
            squareOwner.set(square, plugin.name);
            const where = `${plugin.name}/maps/${square}.jm2`;
            try {
                const parsed = parseSquare(fs.readFileSync(file, 'utf8'), where);
                for (const line of pluginIdsInSquare(parsed)) {
                    problems.push(`${where}: "${line}" gives a plugin id as a number - write the config name instead, so the square installs on any server`);
                }
                resolveSquareNames(parsed, resolve, where);
            } catch (err) {
                problems.push((err as Error).message);
                continue;
            }
            plan.squares.push({ plugin: plugin.name, square, file: path.relative(contentDir, file).split(path.sep).join('/') });
        }
        maps.push(...found.patches);
    }

    const tileOwner = new Map<string, string>();
    const removeOwner = new Map<string, string>();
    for (const patch of maps) {
        if (!fs.existsSync(path.join(contentDir, 'maps', `${patch.square}.jm2`))) {
            const owner = squareOwner.get(patch.square);
            problems.push(owner ? `${patch.source}: ${patch.square} is ${owner}'s own square - edit its .jm2 instead of patching it` : `${patch.source}: upstream has no square ${patch.square}`);
            continue;
        }
        const { tiles, removes } = touched(patch);
        for (const tile of tiles) {
            const key = `${patch.square} ${tile}`;
            const other = tileOwner.get(key);
            if (other && other !== patch.plugin) {
                problems.push(`${patch.source}: tile ${tile} of ${patch.square} is changed by both ${other} and ${patch.plugin}`);
            }
            tileOwner.set(key, patch.plugin);
        }
        for (const line of removes) {
            const key = `${patch.square} ${line}`;
            const other = removeOwner.get(key);
            if (other && other !== patch.plugin) {
                problems.push(`${patch.source}: ${line} in ${patch.square} is removed by both ${other} and ${patch.plugin}`);
            }
            removeOwner.set(key, patch.plugin);
        }
        plan.maps.push(patch);
    }

    // every map patch must apply cleanly to today's upstream square
    for (const square of new Set(plan.maps.map(p => p.square))) {
        try {
            const text = fs.readFileSync(path.join(contentDir, 'maps', `${square}.jm2`), 'utf8');
            applyMapPatches(
                parseSquare(text, `maps/${square}.jm2`),
                plan.maps.filter(p => p.square === square),
                resolve
            );
        } catch (err) {
            problems.push(err instanceof Error ? err.message : String(err));
        }
    }

    // API 1.4: interface overrides, one owner each, pinned to upstream's file
    const upstreamIfs = upstreamInterfaces(contentDir);
    const interfaceOwner = new Map<string, string>();
    for (const plugin of plugins) {
        const declared = plugin.interfaces ?? {};
        const shipped = new Map<string, string>();
        if (fs.existsSync(plugin.dir)) {
            const files: string[] = [];
            walkExt(plugin.dir, '.if', files);
            for (const full of files.sort()) {
                shipped.set(path.basename(full, '.if'), path.relative(contentDir, full).split(path.sep).join('/'));
            }
        }

        for (const [name, hash] of Object.entries(declared)) {
            const file = upstreamIfs.get(name);
            if (!file) {
                problems.push(`${plugin.name}: overrides interface ${name}, which upstream does not have - a plugin's own interface needs no entry under "interfaces"`);
                continue;
            }
            const actual = hashInterface(fs.readFileSync(path.join(contentDir, file), 'utf8'));
            if (actual !== hash) {
                problems.push(`${plugin.name}: upstream interface ${name} changed (${file}, hash ${actual}, the override was written against ${hash}) - re-read it, update interfaces/${name}.if, then the hash`);
            }
            const replacement = shipped.get(name);
            if (!replacement) {
                problems.push(`${plugin.name}: overrides interface ${name} but ships no interfaces/${name}.if`);
            }
            const other = interfaceOwner.get(name);
            if (other) {
                problems.push(`interface ${name} is overridden by both ${other} and ${plugin.name}`);
            }
            interfaceOwner.set(name, plugin.name);
            if (replacement) {
                plan.interfaces.push({ plugin: plugin.name, name, file, replacement, hash });
            }
        }

        for (const [name, file] of shipped) {
            const upstreamFile = upstreamIfs.get(name);
            if (upstreamFile && !Object.hasOwn(declared, name)) {
                problems.push(
                    `${file}: replaces upstream's ${name} interface (${upstreamFile}) without declaring it - add "interfaces": { "${name}": "<hash>" } to plugin.json (npx tsx tools/plugins/Overrides.ts hash --interface ${name}), or give it a name of its own`
                );
            }
        }
    }

    return { plan, problems };
}

export function serializePlan(plan: BuildPlan): string {
    return JSON.stringify(plan, null, 4) + '\n';
}

// --- the packer's side ---------------------------------------------------------------------

const EMPTY: BuildPlan = { overrides: [], patches: [], maps: [], squares: [], interfaces: [] };

function parsePlan(text: string): BuildPlan {
    return text ? { ...EMPTY, ...(JSON.parse(text) as Partial<BuildPlan>) } : EMPTY;
}
let cached: { src: string; text: string; plan: BuildPlan } | null = null;

export function readBuildPlan(src: string): { plan: BuildPlan; text: string } {
    const file = path.join(src, PLAN_FILE);
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (cached && cached.src === src && cached.text === text) {
        return cached;
    }
    const plan = parsePlan(text);
    cached = { src, text, plan };
    return cached;
}

/**
 * For the script compiler: the directory to compile instead of `content/scripts`, or null when
 * no plugin overrides a script.
 *
 * The compiler parses every .rs2 under its source paths, and its excludePaths only keep a
 * script out of the output - an excluded file's triggers still clash with the override. So the
 * build stages a mirror of the script tree: every .rs2 and .macro linked in place (hard links,
 * copies where the filesystem refuses), and each file with an overridden script written with
 * that script blanked. Relative names match upstream's, so script file names in errors and in
 * the packed output are unchanged. Throws if an overridden script changed since the last sync.
 */
export function scriptOverrideRoot(src: string, out: string): string | null {
    const { plan } = readBuildPlan(src);
    const staged = path.join(out, '.build', 'plugin-overrides', 'scripts');
    fs.rmSync(path.dirname(staged), { recursive: true, force: true });

    if (plan.overrides.length === 0) {
        return null;
    }

    const byFile = new Map<string, PlannedOverride[]>();
    for (const o of plan.overrides) {
        byFile.set(o.file, [...(byFile.get(o.file) ?? []), o]);
    }

    const scriptsDir = path.join(src, 'scripts');
    const files: string[] = [];
    walkExt(scriptsDir, '.rs2', files);
    walkExt(scriptsDir, '.macro', files);

    for (const full of files) {
        const rel = path.relative(src, full).split(path.sep).join('/');
        const target = path.join(staged, path.relative(scriptsDir, full));
        fs.mkdirSync(path.dirname(target), { recursive: true });

        const overrides = byFile.get(rel);
        if (!overrides) {
            try {
                fs.linkSync(full, target);
            } catch {
                fs.copyFileSync(full, target);
            }
            continue;
        }

        const original = fs.readFileSync(full, 'utf8');
        const blocks = new Map(splitScripts(rel, original).map(b => [b.header, b]));
        for (const o of overrides) {
            const block = blocks.get(o.header);
            if (!block || hashScript(block.text) !== o.hash) {
                throw new Error(`${o.plugin}: upstream ${o.header} in ${rel} changed since the plugin sync. Run: npx tsx tools/plugins/SyncPluginPacks.ts`);
            }
        }
        fs.writeFileSync(target, blankScripts(rel, original, new Set(overrides.map(o => o.header))).text);
    }

    return staged;
}

/** For the config packer: apply this file's patches, if any. */
export function patchConfigText(src: string, file: string, text: string): string {
    const patches = readBuildPlan(src).plan.patches.filter(p => p.file === file);
    return patches.length === 0 ? text : applyPatches(text, patches);
}

/**
 * Config files to re-encode because the patches changed since the last build: every file the
 * previous plan or this one patches. Empty when the plan text is unchanged.
 */
export function changedPatchFiles(src: string, previousText: string): string[] {
    const { plan, text } = readBuildPlan(src);
    if (text === previousText) {
        return [];
    }
    const previous = parsePlan(previousText);
    return [...new Set([...previous.patches, ...plan.patches].map(p => p.file))];
}

// --- the map packer's side (API 1.3) ---------------------------------------------------------

/** For the map packer: the content-relative source of square `m{xz}` when a plugin ships it, else null. */
export function pluginSquareFile(src: string, xz: string): string | null {
    return readBuildPlan(src).plan.squares.find(s => s.square === `m${xz}`)?.file ?? null;
}

/** For the map packer: resolve a plugin square's names, or apply every enabled plugin's patches for square `m{xz}`. */
export function patchMapText(src: string, xz: string, text: string, resolve: Resolver): string {
    const { plan } = readBuildPlan(src);
    const own = plan.squares.find(s => s.square === `m${xz}`);
    if (own) {
        // a plugin's own square names its plugin configs; nothing patches it
        return serializeSquare(resolveSquareNames(parseSquare(text, own.file), resolve, own.file));
    }
    const patches = plan.maps.filter(p => p.square === `m${xz}`);
    if (patches.length === 0) {
        return text;
    }
    return serializeSquare(applyMapPatches(parseSquare(text, `maps/m${xz}.jm2`), patches, resolve));
}

/** The part of the plan the map packer depends on, stored between builds. */
export function mapPlanText(src: string): string {
    const { plan } = readBuildPlan(src);
    return JSON.stringify({ maps: plan.maps, squares: plan.squares });
}

/** Squares (`xz`) to re-pack because their patches or plugin source changed since the last build. */
export function changedPluginSquares(src: string, previousText: string): string[] {
    const text = mapPlanText(src);
    if (text === previousText) {
        return [];
    }
    const previous = previousText ? (JSON.parse(previousText) as Pick<BuildPlan, 'maps' | 'squares'>) : { maps: [], squares: [] };
    const now = JSON.parse(text) as Pick<BuildPlan, 'maps' | 'squares'>;
    const all = [...previous.maps, ...now.maps, ...previous.squares, ...now.squares].map(p => p.square.substring(1));
    return [...new Set(all)];
}

// --- the interface packer's side (API 1.4) ----------------------------------------------------

const PLUGIN_SCRIPTS = 'scripts/plugins/';

/** Whether a content-relative `.if` file belongs to a plugin. */
export function isPluginInterface(file: string): boolean {
    return file.startsWith(PLUGIN_SCRIPTS);
}

/**
 * For the interface packer: the `.if` files to pack, from every one found under `scripts/`.
 *
 * The packer keys interfaces by file name. Where a plugin replaces an upstream interface, the
 * plugin's file is packed and upstream's left out. A plugin file named like an upstream
 * interface but not in the plan (its plugin is disabled) is left out, so upstream's stands. A
 * plugin's own new interface packs like any other. Throws if an overridden upstream file changed
 * since the last sync, or if two files would pack under one name.
 */
export function interfaceFiles(src: string, files: string[]): string[] {
    const { plan } = readBuildPlan(src);
    const replaced = new Set(plan.interfaces.map(i => i.file));
    const replacements = new Set(plan.interfaces.map(i => i.replacement));
    const upstreamNames = new Set(files.filter(f => !isPluginInterface(f)).map(f => path.basename(f, '.if')));

    for (const i of plan.interfaces) {
        const full = path.join(src, i.file);
        if (!fs.existsSync(full) || hashInterface(fs.readFileSync(full, 'utf8')) !== i.hash) {
            throw new Error(`${i.plugin}: upstream interface ${i.name} (${i.file}) changed since the plugin sync. Run: npx tsx tools/plugins/SyncPluginPacks.ts`);
        }
        if (!files.includes(i.replacement)) {
            throw new Error(`${i.plugin}: ${i.replacement} replaces upstream's ${i.name} but is missing. Run: npx tsx tools/plugins/SyncPluginPacks.ts`);
        }
    }

    const out = files.filter(file => {
        if (replaced.has(file)) {
            return false;
        }
        if (!isPluginInterface(file) || replacements.has(file)) {
            return true;
        }
        return !upstreamNames.has(path.basename(file, '.if'));
    });

    const byName = new Map<string, string>();
    for (const file of out) {
        const name = path.basename(file, '.if');
        const other = byName.get(name);
        if (other) {
            throw new Error(`interface ${name} is defined by both ${other} and ${file}`);
        }
        byName.set(name, file);
    }
    return out;
}

/**
 * For the interface packer's id step: a plugin's interface ids are allocated by the sync from
 * the plugin range, never densely by the packer, which would hand out ids upstream will want
 * next. Returns false for an upstream file. For a plugin file, throws if any id is missing.
 */
export function pluginInterfaceIds(file: string, inter: string, coms: string[], has: (name: string) => boolean): boolean {
    if (!isPluginInterface(file)) {
        return false;
    }
    for (const name of [inter, ...coms.map(com => `${inter}:${com}`)]) {
        if (!has(name)) {
            throw new Error(`${file}: ${name} has no interface id. Run: npx tsx tools/plugins/SyncPluginPacks.ts`);
        }
    }
    return true;
}
