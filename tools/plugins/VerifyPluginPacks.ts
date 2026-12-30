import fs from 'fs';
import path from 'path';

import Environment from '#/util/Environment.js';
import IdPack from '#tools/pack/core/IdPack.js';
import { PLUGIN_ID_BASE, PLUGIN_ID_CEILING, PLUGIN_PACK_TYPES } from '#tools/plugins/PluginIds.js';
import { decodeOb2, readOb2 } from '#tools/plugins/Ob2.js';
import { Rig, rigLabels } from '#tools/plugins/import/RigMap.js';
import { upstreamLocAt } from '#tools/plugins/UpstreamMap.js';
import { makeBuildPlan, packResolver, PLAN_FILE, serializePlan } from '#tools/plugins/BuildPlan.js';
import { parseCoordLiteral } from '#/plugins/Coord.js';
import { pluginStates } from '#tools/plugins/GenerateContent.js';
import { validateManifests } from '#tools/plugins/Manifest.js';
import { checkSprites } from '#tools/plugins/Sprites.js';
import { PluginEntry, findDrift, headroom, listPlugins, modelsRoot, packPath, readFragments, readLock, resolve, upstreamRef } from '#tools/plugins/PluginPacks.js';

let failed = false;
let warnings = 0;

function fail(message: string, detail?: string) {
    console.error(`FAIL  ${message}`);
    if (detail) {
        console.error(`      ${detail}`);
    }
    failed = true;
}

function ok(message: string) {
    console.log(`ok    ${message}`);
}

function warn(message: string, detail?: string) {
    console.warn(`WARN  ${message}`);
    if (detail) {
        console.warn(`      ${detail}`);
    }
    warnings++;
}

function where(entry: PluginEntry): string {
    return `${entry.file}:${entry.line}`;
}

const plugins = listPlugins();
const entries = resolve(readFragments(), readLock()).entries;

if (plugins.length === 0) {
    console.log('No content plugins installed.');
    process.exit(0);
}

// 0: manifests, including how plugins relate to each other
const states = new Map(pluginStates().map(p => [p.name, p.enabled]));
const { manifests, problems } = validateManifests(name => states.get(name) ?? false);

for (const problem of problems) {
    fail(`${problem.plugin}: ${problem.message}`, problem.hint);
}
if (problems.length === 0) {
    ok(`${manifests.size} manifest(s) valid for revision ${[...manifests.values()][0]?.revision ?? '?'}`);
}

// declared assets should actually be present
for (const [name, manifest] of manifests) {
    for (const asset of manifest.assets ?? []) {
        if (!fs.existsSync(path.join(modelsRoot(), name, `${asset.as}.ob2`))) {
            fail(`${name}: declared asset "${asset.as}" is missing`, `import it with: npx tsx tools/plugins/import/FromLostCityRev.ts --plugin ${name} --from-manifest`);
        }
    }
}

// declared spawns name an npc or loc that exists, here or upstream; a loc never lands on a
// tile where the upstream map already has one
const packNames = (type: 'npc' | 'loc') =>
    new Set(
        fs
            .readFileSync(packPath(type), 'utf8')
            .split('\n')
            .map(line => line.split('=')[1]?.trim())
            .filter(Boolean)
    );
const npcNames = packNames('npc');
const locNames = packNames('loc');
for (const [name, manifest] of manifests) {
    for (const spawn of (Array.isArray(manifest.spawns) ? manifest.spawns : []) as Record<string, unknown>[]) {
        if (typeof spawn?.npc === 'string' && !npcNames.has(spawn.npc)) {
            fail(`${name}: spawns "${spawn.npc}", which is not an npc`, 'declare it in plugin.pack and give it a .npc config, or use an existing npc name');
        }
        if (typeof spawn?.loc === 'string') {
            if (!locNames.has(spawn.loc)) {
                fail(`${name}: spawns "${spawn.loc}", which is not a loc`, 'declare it in plugin.pack and give it a .loc config, or use an existing loc name');
            }
            const coord = typeof spawn.coord === 'string' ? parseCoordLiteral(spawn.coord) : null;
            const clash = coord ? upstreamLocAt(coord.level, coord.x, coord.z) : null;
            if (clash) {
                fail(`${name}: loc spawn ${spawn.loc} at ${spawn.coord} lands on an upstream loc (${clash})`, 'move it to an empty tile');
            }
        }
    }
}
// API 1.1: overrides and config patches still match upstream
{
    const contentDir = path.resolve(Environment.build.srcDir);
    const inputs = [...manifests.entries()]
        .filter(([name]) => states.get(name))
        .map(([name, manifest]) => ({ name, dir: path.join(contentDir, 'scripts', 'plugins', name), overrides: manifest.overrides ?? {}, interfaces: manifest.interfaces ?? {} }));
    const { plan, problems: planProblems } = makeBuildPlan(contentDir, inputs, packResolver(contentDir, entries));
    for (const problem of planProblems) {
        fail(problem, 'see "Script overrides", "Config patches", "Map patches" and "Interface overrides" in PLUGIN_API.md');
    }
    const planFile = path.join(contentDir, PLAN_FILE);
    if (planProblems.length === 0 && (fs.existsSync(planFile) ? fs.readFileSync(planFile, 'utf8') : '') !== serializePlan(plan)) {
        fail(`${PLAN_FILE} is out of date`, 'run: npx tsx tools/plugins/SyncPluginPacks.ts');
    } else if (planProblems.length === 0 && plan.overrides.length + plan.patches.length > 0) {
        ok(`${plan.overrides.length} script override(s) and ${plan.patches.length} config patch(es) match upstream`);
    }
    if (planProblems.length === 0 && plan.maps.length + plan.squares.length > 0) {
        ok(`${plan.maps.length} map patch(es) apply to upstream, ${plan.squares.length} plugin square(s) clear of upstream's map`);
    }
    if (planProblems.length === 0 && plan.interfaces.length > 0) {
        ok(`${plan.interfaces.length} interface override(s) match upstream`);
    }
}

// API 1.4: every plugin sprite is declared, prefixed, present and named uniquely
{
    const contentDir = path.resolve(Environment.build.srcDir);
    const declared = new Map([...manifests.entries()].map(([name, manifest]) => [name, (Array.isArray(manifest.sprites) ? manifest.sprites : []).map(s => s?.sprite).filter((s): s is string => typeof s === 'string')]));
    const spriteProblems = checkSprites(contentDir, declared);
    for (const problem of spriteProblems) {
        fail(problem, 'see "Plugin sprites" in PLUGIN_API.md');
    }
    const count = [...declared.values()].reduce((n, list) => n + list.length, 0);
    if (spriteProblems.length === 0 && count > 0) {
        ok(`${count} plugin sprite(s) declared, present and uniquely named`);
    }
}
for (const problem of [...pluginStates().values()].flatMap(s => s.problems)) {
    console.warn(`WARN  ${problem}`);
}

// 1 + 2: every declared id sits inside its type's reserved window
for (const entry of entries) {
    const base = PLUGIN_ID_BASE[entry.type];
    const ceiling = PLUGIN_ID_CEILING[entry.type];

    if (entry.id < base) {
        fail(`${entry.type} ${entry.id} (${entry.name}) is below the plugin base ${base}`, `${where(entry)} - ids below the base belong to upstream`);
    } else if (entry.id >= ceiling) {
        const reasons: Partial<Record<string, string>> = {
            npc: 'npc ids are 11 bits and mask silently above 2047',
            interface: 'the client reads interface ids as u16, with 65535 a marker and overlayers written as id + 0x100'
        };
        const why = reasons[entry.type] ?? 'the packer index buffer holds 50,000 entries';
        fail(`${entry.type} ${entry.id} (${entry.name}) is at or above the ceiling ${ceiling}`, `${where(entry)} - ${why}`);
    }
}
if (!failed) {
    ok(`${entries.length} declared id(s) within their reserved ranges`);
}

// 3: no id claimed twice within a type, no name claimed twice at all
const seenId = new Map<string, PluginEntry>();
const seenName = new Map<string, PluginEntry>();
for (const entry of entries) {
    const idKey = `${entry.type}:${entry.id}`;
    const previousId = seenId.get(idKey);
    if (previousId) {
        fail(`${entry.type} id ${entry.id} declared twice`, `${where(previousId)} and ${where(entry)}`);
    }
    seenId.set(idKey, entry);

    // interface names are their own namespace (components carry a colon), so they only clash with each other
    const nameKey = entry.type === 'interface' ? `interface:${entry.name}` : entry.name;
    const previousName = seenName.get(nameKey);
    if (previousName) {
        fail(`name "${entry.name}" declared twice`, `${where(previousName)} and ${where(entry)}`);
    }
    seenName.set(nameKey, entry);
}

// 4: a declared name must not already exist upstream - IdPack.register silently rebinds a
// duplicate name to the new id, which would quietly repoint upstream content at plugin data
for (const type of PLUGIN_PACK_TYPES) {
    const upstream = new IdPack(type, path.resolve(`${Environment.build.srcDir}/pack`)).load();
    const base = PLUGIN_ID_BASE[type];

    for (const entry of entries.filter(e => e.type === type)) {
        const existing = upstream.getByName(entry.name);

        if (existing !== -1 && existing < base) {
            fail(`${type} name "${entry.name}" already exists upstream as id ${existing}`, `${where(entry)} - rename the plugin asset (a duplicate name silently rebinds)`);
        }
    }
}

// 5: content/pack matches what the fragments describe
const drift = findDrift(entries);
if (drift.length > 0) {
    fail(`content/pack is stale for: ${drift.map(d => d.label).join(', ')}`, 'run: npx tsx tools/plugins/SyncPluginPacks.ts');
} else {
    ok('content/pack matches the plugin fragments');
}

// 6: every declared model has a file, and every plugin model file is declared
const declaredModels = new Map<string, PluginEntry>();
const declaredRig = (entry: PluginEntry): Rig | undefined => {
    const manifest = manifests.get(entry.plugin);
    return (manifest?.assets?.find(a => a.as === entry.name)?.rig ?? manifest?.models?.find(m => m.model === entry.name)?.rig) as Rig | undefined;
};
const rigLabelCache = new Map<Rig, ReturnType<typeof rigLabels>>();
const rigLabelsFor = (rig: Rig) => {
    let labels = rigLabelCache.get(rig);
    if (!labels) {
        labels = rigLabels(rig);
        rigLabelCache.set(rig, labels);
    }
    return labels;
};
let relabelledModels = 0;
for (const entry of entries.filter(e => e.type === 'model')) {
    declaredModels.set(entry.name, entry);

    const file = path.join(modelsRoot(), entry.plugin, `${entry.name}.ob2`);
    if (!fs.existsSync(file)) {
        fail(`model "${entry.name}" has no file`, `${where(entry)} - expected ${path.relative(process.cwd(), file)}`);
        continue;
    }

    const model = readOb2(fs.readFileSync(file));

    if (!model.wellFormed) {
        fail(`model "${entry.name}.ob2" does not parse as an .ob2`, `body is ${model.actualLength} bytes, header describes ${model.expectedLength}`);
    } else if (model.rigged && declaredRig(entry) !== undefined) {
        // translated on import: every label must be one this revision's own rig uses
        const rig = declaredRig(entry)!;
        const known = rigLabelsFor(rig);
        const m = decodeOb2(fs.readFileSync(file));
        const strays = [...new Set([...(m.vertexLabels ?? [])].filter(l => !known.vertex.has(l)).concat([...(m.faceLabels ?? [])].filter(l => !known.face.has(l))))];
        if (strays.length > 0) {
            warn(
                `model "${entry.name}.ob2" declares rig "${rig}" but uses label(s) ${strays.join(', ')} that no ${rig} model here uses`,
                `re-import it (npx tsx tools/plugins/import/FromLostCityRev.ts --plugin ${entry.plugin} --from-manifest), or for a model you made, label it as that rig's 289 models are`
            );
        } else {
            relabelledModels++;
        }
    } else if (model.rigged) {
        // rig labels are re-assigned per model between revisions, so an imported rigged model
        // animates into mangled limbs unless it has been re-labelled for this revision
        const which = [model.hasVertexLabels ? 'VSKIN' : '', model.hasFaceLabels ? 'TSKIN' : ''].filter(Boolean).join('+');
        warn(
            `model "${entry.name}.ob2" is rigged (${which})`,
            'if imported from another revision its labels belong to that revision - a full humanoid will deform, a model bound to few groups (a held weapon) often looks fine. See content/PLUGINS.md'
        );
    }
}

if (fs.existsSync(modelsRoot())) {
    for (const plugin of fs.readdirSync(modelsRoot(), { withFileTypes: true }).filter(e => e.isDirectory())) {
        const dir = path.join(modelsRoot(), plugin.name);

        for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.ob2'))) {
            const name = path.basename(file, '.ob2');

            if (!declaredModels.has(name)) {
                // an undeclared .ob2 is a hard build failure in validateFilesPack, so catch it here
                fail(`model file "${name}.ob2" is not declared in any plugin.pack`, `${path.relative(process.cwd(), path.join(dir, file))}`);
            }
        }
    }
}
if (!failed) {
    ok(`${declaredModels.size} model file(s) match their declarations`);
}
if (relabelledModels > 0) {
    ok(`${relabelledModels} rigged model(s), imported or made, carry only this revision's rig labels`);
}

// 6b: upstream must still sit below every plugin base. Sync rebuilds a pack by deleting
// everything at or above the base, so if a revision bump moves upstream content into that
// range the sync would delete it - silently, and the build would still pass.
let checkedHeadroom = false;
for (const h of headroom()) {
    if (h.upstreamMax === null) {
        continue;
    }

    checkedHeadroom = true;

    if (h.upstreamMax >= h.base) {
        fail(
            `${h.type}: upstream reaches id ${h.upstreamMax} at ${upstreamRef()}, at or above the plugin base ${h.base}`,
            `syncing would DELETE upstream entries in that range - raise ${h.type} in tools/plugins/PluginIds.ts above ${h.upstreamMax}` +
                (h.upstreamMax >= h.ceiling - 1 ? `, but the ceiling is ${h.ceiling}, so this revision has outgrown the range entirely` : '')
        );
    } else if (h.clearance !== null && h.clearance < 256) {
        warn(`${h.type}: only ${h.clearance} ids between upstream's ${h.upstreamMax} and the base ${h.base}`, 'a revision bump will likely push upstream into the plugin range');
    }
}
if (checkedHeadroom && !failed) {
    ok(`plugin ranges clear of upstream at ${upstreamRef()}`);
}

// 7: adding any transmitted config fails the packer's CRC gate unless verify is off
if (Environment.build.verify) {
    fail('build.verify is true, which rejects any added obj/npc/loc', 'set "build": { "verify": false } in engine/data/config/world.json');
} else {
    ok('build.verify is false');
}

if (failed) {
    console.error('\nPlugin pack verification failed. See content/PLUGINS.md.');
    process.exitCode = 1;
} else if (warnings > 0) {
    console.log(`\nAll checks passed for ${plugins.length} plugin(s), with ${warnings} warning(s).`);
} else {
    console.log(`\nAll checks passed for ${plugins.length} plugin(s).`);
}
