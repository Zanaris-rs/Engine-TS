import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { interfaceFiles, makeBuildPlan, PLAN_FILE, pluginInterfaceIds, serializePlan } from '#tools/plugins/BuildPlan.js';
import { hashScript } from '#tools/plugins/Overrides.js';
import { PLUGIN_ID_BASE } from '#tools/plugins/PluginIds.js';
import { hashInterface, interfaceEntriesIn, interfaceOrder, upstreamInterfaces } from '#tools/plugins/PluginInterfaces.js';
import { Lock, parseFragment, resolve } from '#tools/plugins/PluginPacks.js';

const UPSTREAM_PRAYER = `type=overlay

[thickskin]
type=graphic
x=6
y=6

[readout]
type=text
x=0
y=188
`;

const PLUGIN_PRAYER = `type=overlay

[thickskin]
type=graphic
x=6
y=6

[readout]
type=text
x=0
y=188

[to_necromancy]
type=text
x=150
y=0
`;

const NECROMANCY = `[raise_fisher]
type=graphic

[raise_healer]
type=graphic

[to_prayers]
type=text
`;

const BASE = PLUGIN_ID_BASE.interface;

/** A content tree with upstream's prayer.if and a plugin "necro" that replaces it and adds necromancy.if. */
function content(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ifaces-'));
    fs.mkdirSync(path.join(dir, 'scripts/skill_prayer/interfaces'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'scripts/skill_prayer/interfaces/prayer.if'), UPSTREAM_PRAYER);
    fs.mkdirSync(path.join(dir, 'scripts/plugins/necro/interfaces'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'scripts/plugins/necro/interfaces/prayer.if'), PLUGIN_PRAYER);
    fs.writeFileSync(path.join(dir, 'scripts/plugins/necro/interfaces/necromancy.if'), NECROMANCY);
    return dir;
}

const hash = hashInterface(UPSTREAM_PRAYER);
const input = (dir: string, name: string, interfaces: Record<string, string>) => ({ name, dir: path.join(dir, 'scripts/plugins', name), overrides: {}, interfaces });

function writePlan(dir: string, plan: unknown): void {
    fs.mkdirSync(path.dirname(path.join(dir, PLAN_FILE)), { recursive: true });
    fs.writeFileSync(path.join(dir, PLAN_FILE), serializePlan(plan as Parameters<typeof serializePlan>[0]));
}

const ALL_FILES = ['scripts/plugins/necro/interfaces/necromancy.if', 'scripts/plugins/necro/interfaces/prayer.if', 'scripts/skill_prayer/interfaces/prayer.if'];

describe('interface overrides: the hash', () => {
    it('is a script override hash of the whole file, trailing whitespace ignored', () => {
        assert.strictEqual(hashInterface(UPSTREAM_PRAYER), hashScript(UPSTREAM_PRAYER));
        assert.strictEqual(hashInterface(UPSTREAM_PRAYER.replace('x=6', 'x=6   ')), hash);
        assert.notStrictEqual(hashInterface(UPSTREAM_PRAYER.replace('x=6', 'x=7')), hash);
        assert.match(hash, /^[0-9a-f]{10}$/);
    });
});

describe('interface overrides: the plan', () => {
    it('plans a replacement pinned to upstream', () => {
        const dir = content();
        const { plan, problems } = makeBuildPlan(dir, [input(dir, 'necro', { prayer: hash })]);
        assert.deepStrictEqual(problems, []);
        assert.deepStrictEqual(plan.interfaces, [{ plugin: 'necro', name: 'prayer', file: 'scripts/skill_prayer/interfaces/prayer.if', replacement: 'scripts/plugins/necro/interfaces/prayer.if', hash }]);
    });

    it('stops when upstream changed since the hash was taken', () => {
        const dir = content();
        fs.writeFileSync(path.join(dir, 'scripts/skill_prayer/interfaces/prayer.if'), UPSTREAM_PRAYER.replace('y=188', 'y=190'));
        const { problems } = makeBuildPlan(dir, [input(dir, 'necro', { prayer: hash })]);
        assert.strictEqual(problems.length, 1);
        assert.match(problems[0], /necro: upstream interface prayer changed \(scripts\/skill_prayer\/interfaces\/prayer\.if, hash [0-9a-f]{10}, the override was written against/);
    });

    it('names both plugins when two override one interface', () => {
        const dir = content();
        fs.mkdirSync(path.join(dir, 'scripts/plugins/other/interfaces'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'scripts/plugins/other/interfaces/prayer.if'), UPSTREAM_PRAYER);
        const { problems } = makeBuildPlan(dir, [input(dir, 'necro', { prayer: hash }), input(dir, 'other', { prayer: hash })]);
        assert.deepStrictEqual(problems, ['interface prayer is overridden by both necro and other']);
    });

    it('refuses a replacement that is not declared, a declaration with no file, and one upstream lacks', () => {
        const dir = content();
        assert.match(makeBuildPlan(dir, [input(dir, 'necro', {})]).problems[0], /replaces upstream's prayer interface .* without declaring it/);

        fs.rmSync(path.join(dir, 'scripts/plugins/necro/interfaces/prayer.if'));
        assert.deepStrictEqual(makeBuildPlan(dir, [input(dir, 'necro', { prayer: hash })]).problems, ['necro: overrides interface prayer but ships no interfaces/prayer.if']);
        assert.match(makeBuildPlan(dir, [input(dir, 'necro', { necromancy: hash })]).problems[0], /overrides interface necromancy, which upstream does not have/);
    });
});

describe('interface overrides: the packer', () => {
    it('packs the plugin file in place of upstream, alongside the plugin own interface', () => {
        const dir = content();
        writePlan(dir, makeBuildPlan(dir, [input(dir, 'necro', { prayer: hash })]).plan);
        assert.deepStrictEqual(interfaceFiles(dir, ALL_FILES), ['scripts/plugins/necro/interfaces/necromancy.if', 'scripts/plugins/necro/interfaces/prayer.if']);
    });

    it('puts upstream back once the plugin is disabled and resynced', () => {
        const dir = content();
        writePlan(dir, makeBuildPlan(dir, [input(dir, 'necro', { prayer: hash })]).plan);
        // disabled: the sync leaves the plugin out of the plan
        const { plan, problems } = makeBuildPlan(dir, []);
        assert.deepStrictEqual(problems, []);
        assert.deepStrictEqual(plan.interfaces, []);
        writePlan(dir, plan);
        assert.deepStrictEqual(interfaceFiles(dir, ALL_FILES), ['scripts/plugins/necro/interfaces/necromancy.if', 'scripts/skill_prayer/interfaces/prayer.if']);
    });

    it('re-checks the hash as it packs, so a Lost City change stops the build', () => {
        const dir = content();
        writePlan(dir, makeBuildPlan(dir, [input(dir, 'necro', { prayer: hash })]).plan);
        fs.writeFileSync(path.join(dir, 'scripts/skill_prayer/interfaces/prayer.if'), UPSTREAM_PRAYER + '\n[new]\ntype=text\n');
        assert.throws(() => interfaceFiles(dir, ALL_FILES), /necro: upstream interface prayer .* changed since the plugin sync/);
    });

    it('never allocates a plugin interface id itself', () => {
        const ids = new Set(['prayer', 'prayer:thickskin']);
        assert.strictEqual(
            pluginInterfaceIds('scripts/skill_prayer/interfaces/prayer.if', 'prayer', ['thickskin', 'new'], n => ids.has(n)),
            false
        );
        assert.throws(() => pluginInterfaceIds('scripts/plugins/necro/interfaces/prayer.if', 'prayer', ['thickskin', 'to_necromancy'], n => ids.has(n)), /prayer:to_necromancy has no interface id\. Run: npx tsx tools\/plugins\/SyncPluginPacks\.ts/);
        ids.add('prayer:to_necromancy');
        assert.strictEqual(
            pluginInterfaceIds('scripts/plugins/necro/interfaces/prayer.if', 'prayer', ['thickskin', 'to_necromancy'], n => ids.has(n)),
            true
        );
    });
});

describe('interface ids', () => {
    const empty = (): Lock => ({ version: 1, assigned: {}, tombstoned: {} });

    it('are derived from the files: upstream names keep upstream ids, everything new is the plugin own', () => {
        const dir = content();
        const entries = interfaceEntriesIn(dir, ['necro']);
        assert.deepStrictEqual(
            entries.map(e => e.name),
            ['necromancy', 'necromancy:raise_fisher', 'necromancy:raise_healer', 'necromancy:to_prayers', 'prayer:to_necromancy']
        );
        assert.ok(entries.every(e => e.type === 'interface' && e.id === 'auto' && e.plugin === 'necro'));
        assert.strictEqual(upstreamInterfaces(dir).get('prayer'), 'scripts/skill_prayer/interfaces/prayer.if');
    });

    it('come from the plugin range, never move, and are tombstoned when a component goes', () => {
        const dir = content();
        const first = resolve(interfaceEntriesIn(dir, ['necro']), empty());
        assert.deepStrictEqual(
            first.entries.map(e => [e.name, e.id]),
            [
                ['necromancy', BASE],
                ['necromancy:raise_fisher', BASE + 1],
                ['necromancy:raise_healer', BASE + 2],
                ['necromancy:to_prayers', BASE + 3],
                ['prayer:to_necromancy', BASE + 4]
            ]
        );

        // a new component above the others, one removed: nothing else moves, and the removed id stays taken
        fs.writeFileSync(path.join(dir, 'scripts/plugins/necro/interfaces/necromancy.if'), '[raise_fighter]\ntype=graphic\n\n' + NECROMANCY.replace('[raise_healer]\ntype=graphic\n\n', ''));
        const second = resolve(interfaceEntriesIn(dir, ['necro']), first.lock);
        const ids = Object.fromEntries(second.entries.map(e => [e.name, e.id]));
        assert.strictEqual(ids['necromancy'], BASE);
        assert.strictEqual(ids['necromancy:raise_fisher'], BASE + 1);
        assert.strictEqual(ids['prayer:to_necromancy'], BASE + 4);
        assert.strictEqual(ids['necromancy:raise_fighter'], BASE + 5);
        assert.deepStrictEqual(second.lock.tombstoned.interface, { 'necromancy:raise_healer': BASE + 2 });

        // the whole plugin removed: every id is tombstoned, none freed
        const third = resolve([], second.lock);
        assert.ok(third.changed);
        assert.deepStrictEqual(third.lock.assigned.interface, {});
        assert.strictEqual(Object.keys(third.lock.tombstoned.interface ?? {}).length, 6);
    });

    it('go into interface.order after upstream, which never moves', () => {
        const order = '0\n2\n1\n';
        assert.strictEqual(interfaceOrder(order, [BASE + 1, BASE], BASE), `0\n2\n1\n${BASE}\n${BASE + 1}\n`);
        assert.strictEqual(interfaceOrder(`0\n2\n1\n${BASE}\n${BASE + 7}\n`, [BASE], BASE), `0\n2\n1\n${BASE}\n`);
        assert.strictEqual(interfaceOrder(order, [], BASE), order);
    });

    it('are not declared in plugin.pack', () => {
        assert.throws(() => parseFragment('interface auto necromancy\n', 'necro', 'plugin.pack'), /interface ids are not declared/);
    });

    it('refuse two plugins shipping one new interface name', () => {
        const dir = content();
        fs.mkdirSync(path.join(dir, 'scripts/plugins/other/interfaces'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'scripts/plugins/other/interfaces/necromancy.if'), NECROMANCY);
        assert.throws(() => interfaceEntriesIn(dir, ['necro', 'other']), /interface necromancy is also shipped as scripts\/plugins\/necro\/interfaces\/necromancy\.if/);
    });
});
