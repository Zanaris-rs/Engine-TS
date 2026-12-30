import fs from 'fs';
import path from 'path';

import { stripComments } from '#tools/pack/core/Text.js';
import { hashScript } from '#tools/plugins/Overrides.js';
import type { RawEntry } from '#tools/plugins/PluginPacks.js';

/**
 * Plugin interfaces (API 1.4).
 *
 * A plugin's `.if` files live in its `interfaces/` folder. One named like an upstream interface
 * replaces it, pinned to a hash of upstream's file under `interfaces` in the manifest. Any other
 * is a new interface of the plugin's own.
 *
 * Interface ids are not declared in `plugin.pack`: the sync reads them off the files. A
 * replacement's components that upstream also has keep upstream's ids, so every upstream script
 * naming `prayer:prayer_thickskin` still finds it. Its new components, and the root and every
 * component of a new interface, take ids from the plugin range and are pinned in
 * `plugin-ids.lock.json` like any other plugin id.
 */

const PLUGINS = 'scripts/plugins/';

function walkIf(dir: string, out: string[]): void {
    if (!fs.existsSync(dir)) {
        return;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            walkIf(full, out);
        } else if (entry.name.endsWith('.if')) {
            out.push(full);
        }
    }
}

function rel(contentDir: string, full: string): string {
    return path.relative(contentDir, full).split(path.sep).join('/');
}

/** The hash a manifest records for an upstream interface: its whole file, trailing whitespace on each line ignored. */
export function hashInterface(text: string): string {
    return hashScript(text);
}

/** Component names in one `.if` file, in file order. */
export function componentNames(text: string, file: string): string[] {
    return stripComments(text, file)
        .filter(line => line.startsWith('['))
        .map(line => line.substring(1, line.length - 1));
}

/** Upstream's interfaces by name: every `.if` under `scripts/` outside `scripts/plugins`, content-relative. */
export function upstreamInterfaces(contentDir: string): Map<string, string> {
    const files: string[] = [];
    walkIf(path.join(contentDir, 'scripts'), files);
    const index = new Map<string, string>();
    for (const full of files.sort()) {
        const file = rel(contentDir, full);
        if (!file.startsWith(PLUGINS)) {
            index.set(path.basename(file, '.if'), file);
        }
    }
    return index;
}

/** A plugin's own `.if` files, content-relative, sorted. */
export function pluginInterfaceFiles(contentDir: string, plugin: string): string[] {
    const files: string[] = [];
    walkIf(path.join(contentDir, 'scripts', 'plugins', plugin), files);
    return files.map(full => rel(contentDir, full)).sort();
}

/**
 * The interface ids every plugin needs, derived from its `.if` files. Disabled plugins count
 * too: like every other plugin id, an interface id is pinned whether or not the plugin is on.
 *
 * Throws when two plugins ship a new interface of the same name, or one plugin ships two files
 * of one name, because the packer keys interfaces by file name.
 */
export function interfaceEntriesIn(contentDir: string, plugins: string[]): RawEntry[] {
    const upstream = upstreamInterfaces(contentDir);
    const entries: RawEntry[] = [];
    const shippedBy = new Map<string, string>();

    for (const plugin of plugins) {
        for (const file of pluginInterfaceFiles(contentDir, plugin)) {
            const name = path.basename(file, '.if');
            const full = path.join(contentDir, file);
            const other = shippedBy.get(name);
            if (other) {
                throw new Error(`${file}: interface ${name} is also shipped as ${other} - interfaces are keyed by file name, so each needs its own`);
            }
            shippedBy.set(name, file);

            const coms = componentNames(fs.readFileSync(full, 'utf8'), full);
            const upstreamFile = upstream.get(name);
            const line = (n: string) => ({ type: 'interface' as const, id: 'auto' as const, plugin, file: full, line: 1, name: n });

            if (upstreamFile) {
                // a replacement: only what upstream does not have is the plugin's
                const own = new Set(componentNames(fs.readFileSync(path.join(contentDir, upstreamFile), 'utf8'), upstreamFile));
                for (const com of coms.filter(c => !own.has(c))) {
                    entries.push(line(`${name}:${com}`));
                }
            } else {
                entries.push(line(name));
                for (const com of coms) {
                    entries.push(line(`${name}:${com}`));
                }
            }
        }
    }

    return entries;
}

/**
 * `pack/interface.order` with the plugin ids in it. The packer writes components in this order
 * and refuses one that is missing, so it is derived like the pack: every id at or above the
 * base is dropped, then the plugin ids are appended in id order. Upstream's lines never move.
 */
export function interfaceOrder(text: string, ids: number[], base: number): string {
    const kept = text
        .split(/\r?\n/)
        .filter(line => line.length > 0)
        .filter(line => {
            const id = parseInt(line, 10);
            return !(Number.isInteger(id) && id >= base);
        });
    return [...kept, ...[...ids].sort((a, b) => a - b).map(String)].join('\n') + '\n';
}
