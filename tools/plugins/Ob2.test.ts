import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { describe, it } from 'node:test';

import Environment from '#/util/Environment.js';
import { decodeOb2, encodeOb2, meshFromOb2, readOb2, relabelOb2 } from '#tools/plugins/Ob2.js';

/**
 * The reader hand-parses a binary format from its 18-byte trailer, and an earlier attempt at the
 * stream order summed to the right total on one model while attributing the wrong bytes to the
 * wrong streams. The only convincing check is the whole corpus: if the layout is wrong, some
 * model somewhere will not add up.
 */
function everyModel(): string[] {
    const root = path.resolve(`${Environment.build.srcDir}/models`);
    const out: string[] = [];

    const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.name.endsWith('.ob2')) {
                out.push(full);
            }
        }
    };

    if (fs.existsSync(root)) {
        walk(root);
    }
    return out;
}

describe('ob2 reader', () => {
    it('parses every model in the content tree', () => {
        const models = everyModel();

        if (models.length === 0) {
            return; // content not checked out
        }

        assert.ok(models.length > 1000, `expected the full model corpus, found only ${models.length}`);

        const broken: string[] = [];
        for (const file of models) {
            const info = readOb2(fs.readFileSync(file));
            if (!info.wellFormed) {
                broken.push(`${path.basename(file)} (body ${info.actualLength}, header describes ${info.expectedLength})`);
            }
        }

        assert.deepStrictEqual(broken, [], `${broken.length} of ${models.length} models did not parse`);
    });

    it('reports rigging, which is what makes a cross-revision import unsafe', () => {
        const root = path.resolve(`${Environment.build.srcDir}/models`);
        const worn = path.join(root, 'human/weapons/human_weapons_scimitar.ob2');
        const inv = path.join(root, 'inv/inv_scimitar.ob2');

        if (!fs.existsSync(worn) || !fs.existsSync(inv)) {
            return;
        }

        // a worn model is animated by the player's skeleton, so it carries labels
        assert.strictEqual(readOb2(fs.readFileSync(worn)).rigged, true, 'a worn model should be detected as rigged');
        // an inventory icon never animates, which is why item icons port between revisions cleanly
        assert.strictEqual(readOb2(fs.readFileSync(inv)).rigged, false, 'an inventory icon should not be detected as rigged');
    });

    it('rejects a truncated model rather than guessing', () => {
        const models = everyModel();
        if (models.length === 0) {
            return;
        }

        const good = fs.readFileSync(models[0]);
        const truncated = good.subarray(0, good.length - 4);
        assert.strictEqual(readOb2(truncated).wellFormed, false);
        assert.strictEqual(readOb2(Buffer.alloc(4)).wellFormed, false);
    });

    it('decodes every model to the end of each stream, with every face inside its vertices', () => {
        const models = everyModel();
        if (models.length === 0) {
            return;
        }

        const broken: string[] = [];
        for (const file of models) {
            try {
                decodeOb2(fs.readFileSync(file));
            } catch (err) {
                broken.push(`${path.basename(file)}: ${err instanceof Error ? err.message : String(err)}`);
            }
        }

        assert.deepStrictEqual(broken, [], `${broken.length} of ${models.length} models did not decode`);
    });

    it('relabels only the label bytes', () => {
        const worn = path.resolve(`${Environment.build.srcDir}/models/human/weapons/human_weapons_scimitar.ob2`);
        if (!fs.existsSync(worn)) {
            return;
        }

        const data = fs.readFileSync(worn);
        const before = decodeOb2(data);
        const shift = (labels: Uint8Array | null) => new Map([...new Set(labels ?? [])].map(l => [l, (l + 1) & 0xff]));
        const after = relabelOb2(data, shift(before.vertexLabels), shift(before.faceLabels));

        const decoded = decodeOb2(after);
        assert.deepStrictEqual([...decoded.x], [...before.x]);
        assert.deepStrictEqual([...decoded.faceC], [...before.faceC]);
        assert.deepStrictEqual(
            [...decoded.vertexLabels!],
            [...before.vertexLabels!].map(l => (l + 1) & 0xff)
        );

        // everything outside the two label streams is byte-for-byte what it was
        const labelBytes = new Set<number>();
        for (const name of ['vertexLabels', 'faceLabels']) {
            const s = before.streams[name];
            for (let i = s ? s.offset : 0; s && i < s.offset + s.length; i++) labelBytes.add(i);
        }
        for (let i = 0; i < data.length; i++) {
            if (!labelBytes.has(i)) {
                assert.strictEqual(after[i], data[i], `byte ${i} changed`);
            }
        }

        assert.throws(() => relabelOb2(data, new Map(), new Map()), /no mapping for vertex label/);
    });

    it('writes every untextured model back to a file that reads the same', () => {
        let checked = 0;
        for (const file of everyModel()) {
            const data = fs.readFileSync(file);
            if (data.subarray(data.length - 18)[4] !== 0) {
                continue; // textured: the writer refuses these
            }
            const mesh = meshFromOb2(data);
            const again = encodeOb2(mesh);
            assert.ok(readOb2(again).wellFormed, file);
            assert.deepStrictEqual(meshFromOb2(again), mesh, file);
            checked++;
        }
        assert.ok(checked > 1000, `only ${checked} models checked`);
    });

    it('writes a triangle the client can read, and refuses what the format cannot hold', () => {
        const tri = { x: [0, 100, 0], y: [0, 0, -100], z: [0, 0, 0], faces: [[0, 1, 2]] as [number, number, number][], colours: [11206] };
        const back = decodeOb2(encodeOb2({ ...tri, vertexLabels: [16, 16, 16], faceLabels: [12], priority: 8 }));
        assert.deepStrictEqual(
            [Array.from(back.x), Array.from(back.y), [back.faceA[0], back.faceB[0], back.faceC[0]]],
            [
                [0, 100, 0],
                [0, 0, -100],
                [0, 1, 2]
            ]
        );
        assert.deepStrictEqual(Array.from(back.vertexLabels!), [16, 16, 16]);
        assert.throws(() => encodeOb2({ ...tri, faces: [[0, 1, 3]] }), /not one of the 3 vertices/);
        assert.throws(() => encodeOb2({ ...tri, x: [0, 20000, 0] }), /outside what a model delta can hold/);
        assert.throws(() => encodeOb2({ ...tri, colours: [70000] }), /not a 16-bit value/);
    });
});
