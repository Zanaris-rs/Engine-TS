import fs from 'fs';
import path from 'path';

import Environment from '#/util/Environment.js';

const squares = new Map<string, Map<string, string>>();

/** The upstream loc at a tile, as "id shape angle", or null. Reads `content/maps/m{X}_{Z}.jm2`. */
export function upstreamLocAt(level: number, x: number, z: number): string | null {
    const mx = x >> 6;
    const mz = z >> 6;
    const key = `${mx}_${mz}`;

    let locs = squares.get(key);
    if (!locs) {
        locs = new Map();
        const file = path.resolve(Environment.build.srcDir, 'maps', `m${key}.jm2`);
        if (fs.existsSync(file)) {
            let section = '';
            for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
                if (line.startsWith('====')) {
                    section = line;
                    continue;
                }
                if (!section.includes('LOC')) {
                    continue;
                }
                const m = line.match(/^(\d+) (\d+) (\d+): (.+)$/);
                if (m) {
                    locs.set(`${m[1]}_${m[2]}_${m[3]}`, m[4].trim());
                }
            }
        }
        squares.set(key, locs);
    }

    return locs.get(`${level}_${x & 63}_${z & 63}`) ?? null;
}
