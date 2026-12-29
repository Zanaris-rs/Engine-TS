import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { describe, it } from 'node:test';

import { souwesterDir, souwesterModels } from '#tools/plugins/examples/SouWester.js';
import Environment from '#/util/Environment.js';
import { encodeOb2, meshFromOb2 } from '#tools/plugins/Ob2.js';

/**
 * The sou'wester ships as files, but its source is the generator. These keep the two together and
 * check the one thing a model made in code most easily gets wrong: which way its faces point.
 */
describe("gull_isle's sou'wester", () => {
    const dir = souwesterDir();
    const installed = fs.existsSync(dir);

    it('is exactly what its source makes', { skip: !installed && 'gull_isle is not installed here' }, () => {
        for (const [name, mesh] of Object.entries(souwesterModels())) {
            const file = path.join(dir, `${name}.ob2`);
            assert.ok(fs.readFileSync(file).equals(encodeOb2(mesh)), `${name}.ob2 is stale: npx tsx tools/plugins/examples/SouWester.ts`);
        }
    });

    it('winds every face away from the inside of the hat', () => {
        const m = souwesterModels().plugin_gull_isle_souwester_manwear;
        // the point inside the crown, a little below the brim's plane, that every face should look away from
        const inside = [0, -196, -8];
        let inward = 0;
        for (const [a, b, c] of m.faces) {
            const A = [m.x[a], m.y[a], m.z[a]];
            const u = [m.x[b] - A[0], m.y[b] - A[1], m.z[b] - A[2]];
            const w = [m.x[c] - A[0], m.y[c] - A[1], m.z[c] - A[2]];
            const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
            const g = [0, 1, 2].map(k => (A[k] + [m.x, m.y, m.z][k][b] + [m.x, m.y, m.z][k][c]) / 3 - inside[k]);
            if (n[0] * g[0] + n[1] * g[1] + n[2] * g[2] <= 0) inward++;
        }
        // only the brim's underside faces back towards the head, by design
        assert.ok(inward <= 28, `${inward} faces point into the hat`);
    });

    it('puts the long brim over the back of the neck, away from the face', () => {
        // upstream's own heads face -z: the bald head's nose is at z -20, and long hair falls to +z
        const nose = meshFromOb2(fs.readFileSync(path.resolve(Environment.build.srcDir, 'models/human/man/head/man_head_bald.ob2')));
        const noseZ = Math.min(...nose.z.filter((_, i) => nose.x[i] === 0 && nose.y[i] > -185 && nose.y[i] < -170));
        assert.ok(noseZ < -15, `the bald head's nose is at z ${noseZ}, so the face is no longer towards -z`);

        const m = souwesterModels().plugin_gull_isle_souwester_manwear;
        const brim = m.x.map((_, i) => i).filter(i => m.y[i] > -190);
        const front = Math.min(...brim.map(i => m.z[i]));
        const back = Math.max(...brim.map(i => m.z[i]));
        assert.ok(back - -8 > -8 - front + 5, `the brim reaches ${back - -8} behind and ${-8 - front} in front`);
    });

    it('is labelled so the head animates it', () => {
        const models = souwesterModels();
        for (const name of ['plugin_gull_isle_souwester_manwear', 'plugin_gull_isle_souwester_womanwear']) {
            assert.deepStrictEqual([...new Set(models[name].vertexLabels)], [16], name);
            assert.deepStrictEqual([...new Set(models[name].faceLabels)], [12], name);
        }
        assert.deepStrictEqual([...new Set(models.plugin_gull_isle_souwester_head.vertexLabels)], [5]);
        assert.strictEqual(models.plugin_gull_isle_souwester.vertexLabels, undefined);
    });
});
