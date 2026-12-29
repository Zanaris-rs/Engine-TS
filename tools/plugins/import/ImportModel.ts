import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import Environment from '#/util/Environment.js';
import { decodeOb2, readOb2, relabelOb2 } from '#tools/plugins/Ob2.js';
import { Rig, deriveRigMap } from '#tools/plugins/import/RigMap.js';
import { modelsRoot, pluginsRoot, readFragments } from '#tools/plugins/PluginPacks.js';

export type ImportResult = {
    name: string;
    file: string;
    bytes: number;
    rigged: boolean;
    wellFormed: boolean;
    declared: boolean;
    /** set when the model's labels were translated into this revision's rig */
    relabelled?: { rig: Rig; vertexLabels: number[]; faceLabels: number[]; doubtful: string[] };
};

/**
 * Copy a model out of another revision branch of the content repo.
 *
 * The `.ob2` format did not change across these revisions - model id 2373 is `inv_scimitar` on 289
 * and `obj_bronze_scimitar` on 377-wip, and the two files are byte-identical - so this is a plain
 * copy with no conversion. What it is *not* safe for is rigged models: labels belong to the
 * revision they came from, so a full humanoid will deform. The caller is told, rather than this
 * refusing, because a model bound to few groups (a held weapon) usually looks fine.
 *
 * Pass `rig` and the labels are translated instead, through a map learned from the models both
 * revisions share (see RigMap.ts). A label the map has never seen stops the import.
 */
export function importModel(plugin: string, branch: string, model: string, asName?: string, rig?: Rig): ImportResult {
    const contentDir = path.resolve(Environment.build.srcDir);
    const requested = asName ?? path.basename(model, '.ob2');
    // plugin assets are prefixed so they can never collide with an upstream rename
    const name = requested.startsWith('plugin_') ? requested : `plugin_${requested}`;

    let blob: Buffer;
    try {
        blob = execFileSync('git', ['show', `${branch}:${model}`], { cwd: contentDir, maxBuffer: 64 * 1024 * 1024 });
    } catch {
        throw new Error(`could not read ${branch}:${model} from ${contentDir} - check the branch exists locally (git branch -a) and the path is right`);
    }

    let relabelled: ImportResult['relabelled'];
    if (rig) {
        const map = deriveRigMap(branch, rig);
        const before = decodeOb2(blob);
        if (!before.vertexLabels && !before.faceLabels) {
            throw new Error(`${model} has no rig labels, so "rig": "${rig}" has nothing to translate - drop it`);
        }
        try {
            blob = relabelOb2(blob, map.vertex.map, map.face.map);
        } catch (err) {
            throw new Error(`${model} cannot be moved onto this revision's ${rig} rig: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
        }
        const used = (labels: Uint8Array | null) => [...new Set(labels ?? [])].sort((a, b) => a - b);
        const doubtful: string[] = [];
        for (const [kind, labels, side] of [
            ['vertex', used(before.vertexLabels), map.vertex],
            ['face', used(before.faceLabels), map.face]
        ] as const) {
            for (const label of labels) {
                const agreement = side.agreement.get(label) ?? 0;
                if (agreement < 0.75) {
                    doubtful.push(`${kind} ${label}->${side.map.get(label)} (${Math.round(agreement * 100)}% of ${side.votes.get(label)} votes)`);
                }
            }
        }
        relabelled = { rig, vertexLabels: used(before.vertexLabels), faceLabels: used(before.faceLabels), doubtful };
    }

    const modelDir = path.join(modelsRoot(), plugin);
    const scriptDir = path.join(pluginsRoot(), plugin);
    fs.mkdirSync(modelDir, { recursive: true });
    fs.mkdirSync(path.join(scriptDir, 'configs'), { recursive: true });
    fs.mkdirSync(path.join(scriptDir, 'scripts'), { recursive: true });

    const file = path.join(modelDir, `${name}.ob2`);
    fs.writeFileSync(file, blob);

    // declare the symbol if it is new; `auto` because the id belongs to the installing server
    const fragment = path.join(scriptDir, 'plugin.pack');
    const declared = readFragments().some(e => e.type === 'model' && e.name === name);

    if (!declared) {
        const header = fs.existsSync(fragment) ? '' : '# <type> <id|auto> <name>\n';
        fs.appendFileSync(fragment, `${header}model auto ${name}\n`);
    }

    const info = readOb2(blob);

    return { name, file, bytes: blob.length, rigged: info.rigged, wellFormed: info.wellFormed, declared: !declared, relabelled };
}

export function reportImport(result: ImportResult): void {
    console.log(`  ${result.name} (${result.bytes} bytes)${result.declared ? ' - declared' : ''}`);

    if (!result.wellFormed) {
        console.error('    WARNING: does not parse as an .ob2');
    } else if (result.relabelled) {
        const r = result.relabelled;
        console.log(`    relabelled onto the ${r.rig} rig: vertex labels ${r.vertexLabels.join(',') || '-'}, face labels ${r.faceLabels.join(',') || '-'}`);
        for (const d of r.doubtful) {
            console.warn(`    note: weakly supported mapping ${d} - check it animates properly in game`);
        }
    } else if (result.rigged) {
        console.warn('    note: rigged, so its labels belong to the revision it came from - a full humanoid will deform, a held weapon usually looks fine. Declare "rig" on the asset to translate them');
    }
}
