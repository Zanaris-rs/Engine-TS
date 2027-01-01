import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { describe, it } from 'node:test';

import { BODY_RGB15, billetDir, billetModel, END_RGB15 } from '#tools/plugins/examples/Billet.js';
import ColorConversion from '#/util/ColorConversion.js';
import Environment from '#/util/Environment.js';
import { encodeOb2, meshFromOb2 } from '#tools/plugins/Ob2.js';

describe("hot_forge's billet", () => {
    const file = path.join(billetDir(), 'plugin_hot_forge_billet.ob2');

    it('is exactly what its source makes', { skip: !fs.existsSync(file) && 'hot_forge is not installed here' }, () => {
        assert.ok(fs.readFileSync(file).equals(encodeOb2(billetModel())), 'plugin_hot_forge_billet.ob2 is stale: npx tsx tools/plugins/examples/Billet.ts');
    });

    it('winds every face outward', () => {
        const m = billetModel();
        const inside = [0, -9, 0];
        for (const [a, b, c] of m.faces) {
            const P = [m.x, m.y, m.z];
            const A = P.map(axis => axis[a]);
            const u = P.map((axis, k) => axis[b] - A[k]);
            const w = P.map((axis, k) => axis[c] - A[k]);
            const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
            const g = P.map((axis, k) => (axis[a] + axis[b] + axis[c]) / 3 - inside[k]);
            assert.ok(n[0] * g[0] + n[1] * g[1] + n[2] * g[2] > 0, `face ${a},${b},${c} points inward`);
        }
    });

    it("shares the bar model's body colour, so the bars' recolours fit it", () => {
        const bar = meshFromOb2(fs.readFileSync(path.resolve(Environment.build.srcDir, 'models/inv/inv_orebar.ob2')));
        assert.deepStrictEqual([...new Set(bar.colours)], [ColorConversion.rgb15toHsl16(BODY_RGB15)]);
        const colours = new Set(billetModel().colours);
        assert.deepStrictEqual([...colours].sort(), [ColorConversion.rgb15toHsl16(BODY_RGB15), ColorConversion.rgb15toHsl16(END_RGB15)].sort());
    });
});
