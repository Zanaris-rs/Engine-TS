import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import ColorConversion from '#/util/ColorConversion.js';
import Environment from '#/util/Environment.js';
import { encodeOb2, Ob2Mesh } from '#tools/plugins/Ob2.js';

/**
 * The source of hot_forge's billet: a thick forged blank with chamfered edges and drawn-down ends,
 * made from scratch.
 *
 *   npx tsx tools/plugins/examples/Billet.ts
 *
 * writes content/models/plugins/hot_forge/plugin_hot_forge_billet.ob2.
 *
 * One model serves all eighteen billets (six metals, three heats); the obj configs recolour it. It
 * has two colours, so a hot billet can glow brighter at its ends than along its sides:
 * - the body is BODY_RGB15, the same source colour as upstream's bar model (inv_orebar), so the
 *   bars' own recol1d values carry over;
 * - the end faces are END_RGB15, recoloured by recol2.
 * Config recolours are 15-bit RGB and the packer turns them into the 16-bit HSL a model holds, so
 * the model is written with the converted values.
 *
 * Its faces are flat-shaded: smooth shading rounds an octagon into a capsule.
 *
 * It lies along z, resting on y 0 (y grows downward), like inv_orebar, so the bar's inventory
 * camera angles fit it.
 */

export const BODY_RGB15 = 11488;
export const END_RGB15 = 9513;

const HALF_LENGTH = 25;
const HALF_WIDTH = 10;
const HALF_HEIGHT = 9;
const CHAMFER = 3.5;

type V = [number, number, number];

export function billetModel(): Ob2Mesh {
    const body = ColorConversion.rgb15toHsl16(BODY_RGB15);
    const end = ColorConversion.rgb15toHsl16(END_RGB15);
    const verts: V[] = [];
    const faces: [number, number, number][] = [];
    const colours: number[] = [];
    const centre: V = [0, -HALF_HEIGHT, 0];

    // the cross-section, an octagon: a square with its edges chamfered off
    const w = HALF_WIDTH;
    const h = HALF_HEIGHT;
    const c = CHAMFER;
    const section: [number, number][] = [
        [-w + c, -h],
        [w - c, -h],
        [w, -h + c],
        [w, h - c],
        [w - c, h],
        [-w + c, h],
        [-w, h - c],
        [-w, -h + c]
    ];
    const ring = (z: number, scale: number): number => {
        const start = verts.length;
        for (const [u, v] of section) {
            verts.push([Math.round(u * scale), Math.round(centre[1] - v * scale), z]);
        }
        return start;
    };
    // every face is wound to look away from the centre: the solid is convex, so that is outward
    const tri = (a: number, b: number, cc: number, colour: number): void => {
        const A = verts[a],
            B = verts[b],
            C = verts[cc];
        const u = [B[0] - A[0], B[1] - A[1], B[2] - A[2]];
        const t = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
        const n = [u[1] * t[2] - u[2] * t[1], u[2] * t[0] - u[0] * t[2], u[0] * t[1] - u[1] * t[0]];
        const g = [0, 1, 2].map(k => (A[k] + B[k] + C[k]) / 3 - centre[k]);
        faces.push(n[0] * g[0] + n[1] * g[1] + n[2] * g[2] >= 0 ? [a, b, cc] : [a, cc, b]);
        colours.push(colour);
    };
    const band = (p: number, q: number, colour: number): void => {
        for (let i = 0; i < section.length; i++) {
            const j = (i + 1) % section.length;
            tri(p + i, p + j, q + j, colour);
            tri(p + i, q + j, q + i, colour);
        }
    };
    const cap = (r: number, z: number): void => {
        const hub = verts.length;
        verts.push([centre[0], centre[1], z]);
        for (let i = 0; i < section.length; i++) {
            tri(hub, r + i, r + ((i + 1) % section.length), end);
        }
    };

    // drawn down at both ends, and a touch fuller in the middle where the hammer has spread it
    const front = ring(-HALF_LENGTH, 0.72);
    const frontShoulder = ring(-HALF_LENGTH + 5, 1);
    const middle = ring(0, 1.04);
    const backShoulder = ring(HALF_LENGTH - 5, 1);
    const back = ring(HALF_LENGTH, 0.72);
    band(front, frontShoulder, body);
    band(frontShoulder, middle, body);
    band(middle, backShoulder, body);
    band(backShoulder, back, body);
    cap(front, -HALF_LENGTH);
    cap(back, HALF_LENGTH);

    // flat-shaded, so the chamfers read as hammered facets rather than smoothing into a cylinder
    return { x: verts.map(v => v[0]), y: verts.map(v => v[1]), z: verts.map(v => v[2]), faces, colours, faceInfo: faces.map(() => 1) };
}

export const billetDir = (): string => path.resolve(Environment.build.srcDir, 'models', 'plugins', 'hot_forge');

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
    const dir = billetDir();
    fs.mkdirSync(dir, { recursive: true });
    const m = billetModel();
    const file = path.join(dir, 'plugin_hot_forge_billet.ob2');
    fs.writeFileSync(file, encodeOb2(m));
    console.log(`wrote  ${path.relative(process.cwd(), file)} (${m.x.length} vertices, ${m.faces.length} faces)`);
}
