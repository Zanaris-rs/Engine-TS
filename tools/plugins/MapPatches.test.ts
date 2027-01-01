import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import Environment from '#/util/Environment.js';
import { applyMapPatches, diffSquares, nameSquareIds, normTile, parsePatch, parseSquare, pluginIdsInSquare, resolveSquareNames, Resolver, serializeSquare, Square } from '#tools/plugins/MapPatches.js';

const names: Record<string, Record<string, number>> = { loc: { smithy_forge: 12000, tree: 1276 }, npc: { forge_master: 1900 }, obj: { bronze_bar: 2349 } };
const resolveName: Resolver = (type, name) => names[type][name] ?? -1;
const nameOf = (type: 'loc' | 'npc' | 'obj', id: number) => Object.entries(names[type]).find(([, v]) => v === id)?.[0] ?? null;

const SQUARE = `==== MAP ====
0 12 34: h1 u75
0 12 35: u75
==== LOC ====
0 20 20: 1278 10 0
0 21 20: 1102 0 1
==== NPC ====
0 28 15: 149
==== OBJ ====
0 13 33: 995 10
`;

function canon(square: Square): string {
    const copy = structuredClone(square);
    copy.MAP = copy.MAP.map(e => ({ ...e, data: normTile(e.data) }));
    for (const section of ['MAP', 'LOC', 'NPC', 'OBJ'] as const) {
        copy[section].sort((a, b) => `${a.level} ${a.x} ${a.z} ${a.data}`.localeCompare(`${b.level} ${b.x} ${b.z} ${b.data}`));
    }
    return serializeSquare(copy);
}

describe('map patches', () => {
    it('applies every kind of line', () => {
        const patch = parsePatch(
            `# base: upstream/289
MAP  0 12 34: h1 u75 -> h1 u75 o12   # repave
LOC- 0 20 20: 1278                   # the defaults compare equal
LOC+ 0 20 20: smithy_forge 10 1
NPC- 0 28 15: 149
NPC+ 0 14 30: forge_master
OBJ+ 0 13 33: bronze_bar 1
MAP  0 40 40: - -> h2 u50
`,
            'forge',
            'm50_50',
            'forge/maps/m50_50.patch'
        );
        const out = applyMapPatches(parseSquare(SQUARE), [patch], resolveName);
        assert.deepStrictEqual(
            out.MAP.map(e => `${e.x} ${e.z}: ${e.data}`),
            ['12 34: h1 o12 u75', '12 35: u75', '40 40: h2 u50']
        );
        assert.deepStrictEqual(
            out.LOC.map(e => `${e.x} ${e.z}: ${e.data}`),
            ['21 20: 1102 0 1', '20 20: 12000 10 1']
        );
        assert.deepStrictEqual(
            out.NPC.map(e => e.data),
            ['1900']
        );
        assert.deepStrictEqual(
            out.OBJ.map(e => e.data),
            ['995 10', '2349 1']
        );
    });

    it('refuses a stale line and says what is there now', () => {
        const stale = parsePatch('MAP 0 12 34: h3 u75 -> h1 u75 o12\n', 'p', 'm50_50', 'p/maps/m50_50.patch');
        assert.throws(() => applyMapPatches(parseSquare(SQUARE), [stale], resolveName), /p\/maps\/m50_50.patch:1: tile 0 12 34 of m50_50 is "h1 u75", but the patch expects "h3 u75"/);

        const gone = parsePatch('LOC- 0 20 20: 1279 10 0\n', 'p', 'm50_50', 'p/maps/m50_50.patch');
        assert.throws(() => applyMapPatches(parseSquare(SQUARE), [gone], resolveName), /no loc "1279 10 0" at 0 20 20 \(there: "1278 10 0"\)/);
    });

    it('refuses a loc in an occupied slot, but not in a free one', () => {
        const clash = parsePatch('LOC+ 0 20 20: smithy_forge\n', 'p', 'm50_50', 'x');
        assert.throws(() => applyMapPatches(parseSquare(SQUARE), [clash], resolveName), /already holds loc "1278 10 0" in the same slot/);

        // a wall (shape 0) and a centrepiece (shape 10) share a tile happily
        const wall = parsePatch('LOC+ 0 20 20: tree 0 2\n', 'p', 'm50_50', 'x');
        assert.strictEqual(applyMapPatches(parseSquare(SQUARE), [wall], resolveName).LOC.length, 3);
    });

    it('rejects names in removals, ids in additions and unknown names', () => {
        assert.throws(() => parsePatch('LOC- 0 1 1: tree\n', 'p', 'm50_50', 'x'), /takes the id as it is written there/);
        assert.throws(() => parsePatch('NPC+ 0 1 1: 149\n', 'p', 'm50_50', 'x'), /takes a config name, not an id/);
        assert.throws(() => parsePatch('MAP 0 64 1: - -> h1\n', 'p', 'm50_50', 'x'), /outside a map square/);
        const unknown = parsePatch('OBJ+ 0 1 1: no_such_thing 1\n', 'p', 'm50_50', 'x');
        assert.throws(() => applyMapPatches(parseSquare(SQUARE), [unknown], resolveName), /no obj config named "no_such_thing"/);
    });

    it('treats tile tokens in any order as the same tile', () => {
        const before = parseSquare(SQUARE);
        const after = parseSquare(SQUARE.replace('0 12 34: h1 u75', '0 12 34: u75 h1'));
        assert.strictEqual(diffSquares(before, after, nameOf), '');
    });

    it('diffs an edited upstream square into a patch that reproduces the edit', () => {
        const file = path.resolve(Environment.build.srcDir, 'maps', 'm50_50.jm2');
        if (!fs.existsSync(file)) {
            return;
        }
        const upstream = parseSquare(fs.readFileSync(file, 'utf8'));
        const edited = structuredClone(upstream);
        edited.MAP[100] = { ...edited.MAP[100], data: 'h7 o12 u75' };
        edited.MAP.splice(200, 1);
        const removedLoc = edited.LOC.splice(5, 1)[0];
        edited.LOC.push({ level: 0, x: 63, z: 63, data: '12000 10 2' });
        edited.NPC.push({ level: 1, x: 3, z: 4, data: '1900' });
        edited.OBJ.splice(0, 1);

        const text = diffSquares(upstream, edited, nameOf);
        assert.match(text, new RegExp(`^LOC- ${removedLoc.level} ${removedLoc.x} ${removedLoc.z}: `, 'm'));
        assert.match(text, /^LOC\+ 0 63 63: smithy_forge 10 2$/m);
        assert.match(text, /^NPC\+ 1 3 4: forge_master$/m);

        const patch = parsePatch(text, 'p', 'm50_50', 'p/maps/m50_50.patch');
        assert.strictEqual(canon(applyMapPatches(upstream, [patch], resolveName)), canon(edited));
    });

    it('refuses to diff an addition that has no name', () => {
        const after = parseSquare(SQUARE + '0 1 1: 555 1\n');
        assert.throws(() => diffSquares(parseSquare(SQUARE), after, nameOf), /adds obj 555 at 0 1 1, which has no name/);
    });

    it('lets a plugin square name its own configs, and round-trips them through ids', () => {
        const named = parseSquare(SQUARE);
        named.LOC.push({ level: 0, x: 40, z: 40, data: 'smithy_forge 10 1' });
        named.NPC.push({ level: 0, x: 41, z: 41, data: 'forge_master' });
        assert.deepStrictEqual(pluginIdsInSquare(named), []);

        const ids = resolveSquareNames(named, resolveName, 'p/maps/m100_100.jm2');
        assert.ok(ids.LOC.some(e => e.data === '12000 10 1'));
        assert.ok(ids.NPC.some(e => e.data === '1900'));
        assert.deepStrictEqual(pluginIdsInSquare(ids), ['0 40 40: 12000 10 1', '0 41 41: 1900']);

        // capture writes only plugin-range ids back as names; upstream ids stay numbers
        const back = nameSquareIds(ids, nameOf, 'maps/m100_100.jm2');
        assert.strictEqual(serializeSquare(back), serializeSquare(named));
        assert.ok(back.LOC.some(e => e.data === '1278 10 0'));

        assert.throws(() => resolveSquareNames(parseSquare('==== MAP ====\n==== LOC ====\n0 1 1: no_such_loc 10 0\n'), resolveName, 'f'), /f: 0 1 1: no loc named "no_such_loc"/);
    });
});
