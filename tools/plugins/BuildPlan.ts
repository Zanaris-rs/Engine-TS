import fs from 'fs';
import path from 'path';

import { applyPatches, ConfigPatch, readPluginPatches } from '#tools/plugins/ConfigPatches.js';
import { blankScripts, hashScript, pluginScriptHeaders, splitScripts, upstreamScripts } from '#tools/plugins/Overrides.js';

/**
 * The build plan: what the packer must do differently because of plugins (API 1.1).
 *
 * The sync works it out from the enabled plugins' manifests and patch files, checks it against
 * upstream, and writes it to `scripts/plugins/_generated/build.json`. The packer only reads that
 * file, through the two seams in tools/pack, so the packer never needs to know what a plugin is.
 */

export type PlannedOverride = { plugin: string; header: string; file: string; hash: string };
export type PlannedPatch = ConfigPatch & { file: string };
export type BuildPlan = { overrides: PlannedOverride[]; patches: PlannedPatch[] };

export const PLAN_FILE = 'scripts/plugins/_generated/build.json';

type PluginInput = { name: string; dir: string; overrides: Record<string, string> };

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

/** Work out and check the plan. Returns problems rather than throwing, so the sync lists them all. */
export function makeBuildPlan(contentDir: string, plugins: PluginInput[]): { plan: BuildPlan; problems: string[] } {
    const problems: string[] = [];
    const plan: BuildPlan = { overrides: [], patches: [] };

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

    return { plan, problems };
}

export function serializePlan(plan: BuildPlan): string {
    return JSON.stringify(plan, null, 4) + '\n';
}

// --- the packer's side ---------------------------------------------------------------------

const EMPTY: BuildPlan = { overrides: [], patches: [] };
let cached: { src: string; text: string; plan: BuildPlan } | null = null;

export function readBuildPlan(src: string): { plan: BuildPlan; text: string } {
    const file = path.join(src, PLAN_FILE);
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (cached && cached.src === src && cached.text === text) {
        return cached;
    }
    const plan = text ? (JSON.parse(text) as BuildPlan) : EMPTY;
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
    const previous: BuildPlan = previousText ? (JSON.parse(previousText) as BuildPlan) : EMPTY;
    return [...new Set([...previous.patches, ...plan.patches].map(p => p.file))];
}
