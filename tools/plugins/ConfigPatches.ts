import fs from 'fs';
import path from 'path';

/**
 * Config patches (API 1.1): a plugin changes properties of upstream configs without touching
 * upstream's files. A patch file lives in the plugin's `configs/` folder:
 *
 *     [dbrow normal_tree_table]
 *     - data=productexp,250
 *     + data=productexp,300
 *
 * `-` lines name a property line exactly as upstream has it; `+` lines are added where the
 * first removed line was, or at the end of the config. The packer applies patches as it reads
 * the file, so a patch can never be applied to a line upstream has since changed: that stops
 * the sync and the build, naming the config and the line.
 *
 * Patches change properties only. New configs belong in the plugin's own config files.
 */

export const PATCHABLE = ['param', 'dbtable', 'dbrow', 'enum', 'inv', 'mesanim', 'struct', 'seq', 'loc', 'flo', 'spotanim', 'npc', 'obj', 'idk', 'varp', 'varbit', 'hunt', 'varn', 'vars'];

export type ConfigPatch = {
    plugin: string;
    type: string;
    name: string;
    remove: string[];
    add: string[];
    /** Where the patch came from, for messages: "kharzul/configs/x.patch:12". */
    source: string;
};

export function parsePatchFile(plugin: string, file: string, text: string): { patches: ConfigPatch[]; errors: string[] } {
    const patches: ConfigPatch[] = [];
    const errors: string[] = [];
    let current: ConfigPatch | null = null;

    text.split(/\r?\n/).forEach((raw, i) => {
        const line = raw.trim();
        const where = `${file}:${i + 1}`;
        if (line === '' || line.startsWith('//') || line.startsWith('#')) {
            return;
        }

        const header = line.match(/^\[([a-z]+) ([a-z0-9_]+)\]$/);
        if (header) {
            if (!PATCHABLE.includes(header[1])) {
                errors.push(`${where}: "${header[1]}" is not a config type`);
            }
            current = { plugin, type: header[1], name: header[2], remove: [], add: [], source: where };
            patches.push(current);
            return;
        }

        const op = line.match(/^([-+])\s*(\S.*)$/);
        if (!op || !current) {
            errors.push(`${where}: expected "[type name]", "- key=value" or "+ key=value", got: ${line}`);
            return;
        }
        if (!op[2].includes('=')) {
            errors.push(`${where}: "${op[2]}" is not a key=value line`);
            return;
        }
        (op[1] === '-' ? current.remove : current.add).push(op[2].trim());
    });

    return { patches, errors };
}

/** Every patch in one plugin's configs/ folder. */
export function readPluginPatches(plugin: string, pluginDir: string): { patches: ConfigPatch[]; errors: string[] } {
    const dir = path.join(pluginDir, 'configs');
    const out = { patches: [] as ConfigPatch[], errors: [] as string[] };
    if (!fs.existsSync(dir)) {
        return out;
    }
    for (const name of fs.readdirSync(dir).sort()) {
        if (!name.endsWith('.patch')) {
            continue;
        }
        const r = parsePatchFile(plugin, `${plugin}/configs/${name}`, fs.readFileSync(path.join(dir, name), 'utf8'));
        out.patches.push(...r.patches);
        out.errors.push(...r.errors);
    }
    return out;
}

/** Find the config block `[name]` in a config file's lines: [first property line, end). */
function findBlock(lines: string[], name: string): [number, number] | null {
    const at = lines.findIndex(l => l.trim() === `[${name}]`);
    if (at === -1) {
        return null;
    }
    let end = at + 1;
    while (end < lines.length && !lines[end].trim().startsWith('[')) {
        end++;
    }
    while (end > at + 1 && lines[end - 1].trim() === '') {
        end--;
    }
    return [at + 1, end];
}

/**
 * Apply the patches for one file. Throws, naming the patch, when a config or a `-` line is not
 * where the patch expects it.
 */
export function applyPatches(text: string, patches: ConfigPatch[]): string {
    let lines = text.split(/\r?\n/);

    for (const patch of patches) {
        const block = findBlock(lines, patch.name);
        if (!block) {
            throw new Error(`${patch.source}: config [${patch.name}] is gone from upstream`);
        }

        const [start, end] = block;
        const body = lines.slice(start, end);
        let insertAt = body.length;

        for (const want of patch.remove) {
            const i = body.findIndex(l => l.trim() === want);
            if (i === -1) {
                throw new Error(`${patch.source}: [${patch.name}] no longer has "${want}" - upstream changed it; re-read the config and update the patch`);
            }
            body.splice(i, 1);
            insertAt = Math.min(insertAt, i);
        }
        body.splice(insertAt, 0, ...patch.add);

        lines = [...lines.slice(0, start), ...body, ...lines.slice(end)];
    }

    return lines.join('\n');
}
