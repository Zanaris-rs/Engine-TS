import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import Environment from '#/util/Environment.js';
import { encodeOb2, Ob2Mesh } from '#tools/plugins/Ob2.js';

/**
 * The source of gull_isle's sou'wester: a model made from scratch, not taken from any revision.
 *
 *   npx tsx tools/plugins/examples/SouWester.ts
 *
 * writes content/models/plugins/gull_isle/plugin_gull_isle_souwester{,_manwear,_womanwear,_head}.ob2.
 *
 * It is also the worked example of building a model in code. The numbers that make a hat fit come
 * from upstream's own hats and heads (man_hat_piratehat, man_head_bald and their woman and
 * chathead versions):
 * - worn models sit in the player's space: y grows downward, the bald male head's crown is at
 *   y -196, centred on x 0, z -8, and the face is towards -z: the nose is at z -20 and long hair
 *   falls towards +z. The female head is about 3 units lower and 8% smaller.
 * - a worn hat carries vertex label 16 and face label 12 on every vertex and face, so the head's
 *   animations move it. A chathead hat carries vertex label 5, no face labels, at 4x scale, offset
 *   (0, 717, 20) from the worn male model.
 * - the inventory model is the worn one moved to the origin, unlabelled.
 * - the client draws a face whose (b - a) x (c - a) points at the camera, so every surface here
 *   winds outward, and the brim has a top and an underside.
 * - colours are 16-bit HSL: 6 bits hue, 3 saturation, 7 lightness.
 */

const hsl = (h: number, s: number, l: number): number => (h << 10) | (s << 7) | l;
const OILSKIN = hsl(10, 6, 74);
const OILSKIN_SHADE = hsl(10, 6, 58);
const CORD = hsl(7, 3, 34);

const SEGMENTS = 14;
const CX = 0;
const CZ = -8;

type V = [number, number, number];

function build(): { mesh: Ob2Mesh; parts: ('crown' | 'cord' | 'brim')[] } {
    const verts: V[] = [];
    const faces: [number, number, number][] = [];
    const colours: number[] = [];
    const parts: ('crown' | 'cord' | 'brim')[] = [];

    // a ring of SEGMENTS vertices; angle 0 points to the back of the head (+z), pi to the face
    const ring = (y: (a: number) => number, rx: (a: number) => number, rz: (a: number) => number): number => {
        const start = verts.length;
        for (let i = 0; i < SEGMENTS; i++) {
            const a = (i / SEGMENTS) * Math.PI * 2;
            verts.push([Math.round(CX + Math.sin(a) * rx(a)), Math.round(y(a)), Math.round(CZ + Math.cos(a) * rz(a))]);
        }
        return start;
    };
    const tri = (a: number, b: number, c: number, colour: number, part: 'crown' | 'cord' | 'brim'): void => {
        faces.push([a, b, c]);
        colours.push(colour);
        parts.push(part);
    };
    // quads between two rings. Seen from outside the hat with `lo` below `hi` (or, on the flat
    // brim, outer before inner on top and inner before outer underneath), this winds them outward.
    const band = (lo: number, hi: number, colour: number, part: 'crown' | 'cord' | 'brim'): void => {
        for (let i = 0; i < SEGMENTS; i++) {
            const j = (i + 1) % SEGMENTS;
            tri(lo + i, hi + j, lo + j, colour, part);
            tri(lo + i, hi + i, hi + j, colour, part);
        }
    };
    const k = (v: number) => () => v;

    // the crown: a soft dome over the head
    const base = ring(k(-189), k(13.5), k(14));
    const cordTop = ring(k(-192), k(13.4), k(13.9));
    const r1 = ring(k(-198), k(12.6), k(13.1));
    const r2 = ring(k(-204), k(10.2), k(10.8));
    const r3 = ring(k(-207.5), k(6), k(6.5));
    const apex = verts.length;
    verts.push([CX, -209, CZ]);
    band(base, cordTop, CORD, 'cord');
    band(cordTop, r1, OILSKIN, 'crown');
    band(r1, r2, OILSKIN, 'crown');
    band(r2, r3, OILSKIN, 'crown');
    for (let i = 0; i < SEGMENTS; i++) {
        tri(r3 + i, apex, r3 + ((i + 1) % SEGMENTS), OILSKIN, 'crown');
    }

    // the brim: short at the front, long and drooping at the back, as a sou'wester sheds rain
    const reach = (a: number) => 19.5 + 4.5 * Math.cos(a);
    const droop = (a: number) => -188 + 2.5 * (1 + Math.cos(a));
    const outerTop = ring(droop, reach, reach);
    const outerBottom = ring(a => droop(a) + 1.5, reach, reach);
    const innerBottom = ring(k(-187.5), k(13), k(13.5));
    band(outerTop, base, OILSKIN, 'brim'); // the top looks up
    band(outerBottom, outerTop, OILSKIN_SHADE, 'brim'); // the rim faces out
    band(innerBottom, outerBottom, OILSKIN_SHADE, 'brim'); // the underside looks down

    return {
        mesh: { x: verts.map(v => v[0]), y: verts.map(v => v[1]), z: verts.map(v => v[2]), faces, colours },
        parts
    };
}

function moved(mesh: Ob2Mesh, f: (x: number, y: number, z: number) => V): Ob2Mesh {
    const out = mesh.x.map((x, i) => f(x, mesh.y[i], mesh.z[i]).map(Math.round) as V);
    return { ...mesh, x: out.map(v => v[0]), y: out.map(v => v[1]), z: out.map(v => v[2]) };
}

/** The four models, by the name each is declared under in gull_isle's plugin.pack. */
export function souwesterModels(): Record<string, Ob2Mesh> {
    const { mesh, parts } = build();
    const priority = parts.map(p => (p === 'brim' ? 9 : 8));
    const worn = (m: Ob2Mesh): Ob2Mesh => ({ ...m, priority, vertexLabels: m.x.map(() => 16), faceLabels: m.faces.map(() => 12) });
    return {
        plugin_gull_isle_souwester: { ...moved(mesh, (x, y, z) => [x, y + 190, z + 8]), priority },
        plugin_gull_isle_souwester_manwear: worn(mesh),
        plugin_gull_isle_souwester_womanwear: worn(moved(mesh, (x, y, z) => [x * 0.92, -186 + (y + 189) * 0.95, -6.5 + (z - CZ) * 0.92])),
        plugin_gull_isle_souwester_head: { ...moved(mesh, (x, y, z) => [x * 4, y * 4 + 717, z * 4 + 20]), priority, vertexLabels: mesh.x.map(() => 5) }
    };
}

export const souwesterDir = (): string => path.resolve(Environment.build.srcDir, 'models', 'plugins', 'gull_isle');

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
    const dir = souwesterDir();
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, m] of Object.entries(souwesterModels())) {
        fs.writeFileSync(path.join(dir, `${name}.ob2`), encodeOb2(m));
        console.log(`wrote  ${path.relative(process.cwd(), path.join(dir, name))}.ob2 (${m.x.length} vertices, ${m.faces.length} faces)`);
    }
}
