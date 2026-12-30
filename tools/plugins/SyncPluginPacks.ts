import fs from 'fs';
import path from 'path';

import Environment from '#/util/Environment.js';
import { makeBuildPlan, packResolver, PLAN_FILE, serializePlan } from '#tools/plugins/BuildPlan.js';
import { readManifest } from '#tools/plugins/Manifest.js';

import { pluginStates, write as generateContent } from '#tools/plugins/GenerateContent.js';
import { listPlugins, findDrift, headroom, readFragments, readLock, resolve, upstreamRef, writeLock } from '#tools/plugins/PluginPacks.js';

const check = process.argv.includes('--check');
const plugins = listPlugins();
const raw = readFragments();
const { entries, lock, changed } = resolve(raw, readLock());

const autos = raw.filter(e => e.id === 'auto').length;
console.log(`${plugins.length} plugin(s), ${entries.length} declared id(s)${autos ? `, ${autos} allocated automatically` : ''}`);

if (changed && !check) {
    writeLock(lock);
    console.log('updated pack/plugin-ids.lock.json');
} else if (changed && check) {
    console.error('DRIFT  plugin-ids.lock.json is out of date');
    process.exitCode = 1;
}

// Rebuilding a pack means deleting every id at or above the base, so refuse outright if
// upstream has grown into that range - otherwise this quietly destroys upstream content.
const collisions = headroom().filter(h => h.upstreamMax !== null && h.upstreamMax >= h.base);

if (collisions.length > 0) {
    for (const h of collisions) {
        console.error(`REFUSING  ${h.type}: upstream reaches ${h.upstreamMax} at ${upstreamRef()}, at or above the plugin base ${h.base}`);
        console.error(`          syncing would delete upstream entries between ${h.base} and ${h.upstreamMax}`);
    }
    console.error('\nRaise the affected bases in tools/plugins/PluginIds.ts, then re-run. See content/PLUGINS.md.');
    process.exit(1);
}

if (!check) {
    const states = generateContent();
    const on = states.filter(s => s.enabled);
    const hooked = states.filter(s => s.hooks.length > 0);
    console.log(`generated flags for ${states.length} plugin(s), ${on.length} enabled${hooked.length ? `, ${hooked.length} with hooks` : ''}`);
    for (const s of states.filter(s => !s.enabled)) {
        console.log(`  disabled: ${s.name}`);
    }
    for (const problem of states.flatMap(s => s.problems)) {
        console.warn(`  WARNING ${problem}`);
    }
}

// API 1.1, 1.3 and 1.4: script overrides, config patches, map patches, plugin squares and interface overrides, checked against upstream and written for the packer
{
    const contentDir = path.resolve(Environment.build.srcDir);
    const enabled = new Set(
        pluginStates()
            .filter(s => s.enabled)
            .map(s => s.name)
    );
    const inputs = plugins
        .filter(name => enabled.has(name))
        .map(name => {
            const manifest = readManifest(name);
            return { name, dir: path.join(contentDir, 'scripts', 'plugins', name), overrides: manifest?.overrides ?? {}, interfaces: manifest?.interfaces ?? {} };
        });
    const { plan, problems } = makeBuildPlan(contentDir, inputs, packResolver(contentDir, entries));

    for (const problem of problems) {
        console.error(`PLAN   ${problem}`);
    }
    if (problems.length > 0) {
        console.error('\nA plugin override, config patch, map patch or interface override no longer matches upstream. Nothing was written.');
        process.exit(1);
    }

    const planSummary = `${plan.overrides.length} override(s), ${plan.patches.length} config patch(es), ${plan.maps.length} map patch(es), ${plan.squares.length} plugin square(s), ${plan.interfaces.length} interface override(s)`;
    const file = path.join(contentDir, PLAN_FILE);
    const expected = serializePlan(plan);
    const actual = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (expected !== actual) {
        if (check) {
            console.error(`DRIFT  ${PLAN_FILE}`);
            process.exitCode = 1;
        } else {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, expected);
            console.log(`wrote  ${PLAN_FILE} (${planSummary})`);
        }
    } else if (plan.overrides.length + plan.patches.length + plan.maps.length + plan.squares.length + plan.interfaces.length > 0) {
        console.log(`plan   ${planSummary}, all current`);
    }
}

const drift = findDrift(entries);

if (drift.length === 0) {
    console.log('content/pack is already in sync.');
    process.exit();
}

for (const { label, file, expected, actual } of drift) {
    const before = actual.length === 0 ? 0 : actual.trimEnd().split('\n').length;
    const after = expected.trimEnd().split('\n').length;

    if (check) {
        console.error(`DRIFT  ${label} (${before} -> ${after} lines)`);
        continue;
    }

    fs.writeFileSync(file, expected);
    console.log(`wrote  ${label} (${before} -> ${after} lines)`);
}

if (check) {
    console.error('\ncontent/pack is out of sync with the plugin fragments. Run: npx tsx tools/plugins/SyncPluginPacks.ts');
    process.exitCode = 1;
}
