import fs from 'fs';
import path from 'path';

import { PLUGIN_ID_BASE } from '#tools/plugins/PluginIds.js';

/**
 * Map patches and plugin map squares (API 1.3).
 *
 * A map square is `maps/m{X}_{Z}.jm2`: plain text in four sections, one line per tile entry.
 *
 *     ==== MAP ====
 *     0 12 34: h1 u75 o12          level x z: height, underlay, overlay[;shape;rotation], flags
 *     ==== LOC ====
 *     0 12 34: 1278 10 0           level x z: loc id, shape, angle
 *     ==== NPC ====
 *     0 14 30: 149                 level x z: npc id
 *     ==== OBJ ====
 *     0 13 33: 2349 1              level x z: obj id, count
 *
 * A plugin changes an upstream square with `maps/m{X}_{Z}.patch` beside its configs. Every line
 * records what it expects to find as well as what it writes, so a patch written against one
 * version of upstream refuses to apply to another rather than overwriting it:
 *
 *     MAP  0 12 34: h1 u75 -> h1 u75 o12      a tile, before and after; "-" is an absent tile
 *     LOC- 0 20 20: 1278 10 0                 remove this exact loc
 *     LOC+ 0 12 34: smithy_forge 10 1         add a loc by config name (shape and angle optional)
 *     NPC- 0 28 15: 149                       remove an npc spawn
 *     NPC+ 0 14 30: forge_master              add one by name
 *     OBJ- 0 13 33: 2349 1                    remove a ground item
 *     OBJ+ 0 13 33: bronze_bar 1              add one by name
 *
 * Removals take numbers because they name a line already in the file. Additions take names so a
 * patch can place the plugin's own content, whose ids the installing server chooses. Everything
 * after `#` is a comment.
 *
 * A plugin's own square is an ordinary `.jm2`, except that a LOC, NPC or OBJ line may give a
 * config name where the id goes (`0 32 20: gull_isle_rowboat_back 10 0`), and must for the
 * plugin's own configs: their ids differ from server to server.
 */

export type Section = 'MAP' | 'LOC' | 'NPC' | 'OBJ';
export const SECTIONS: Section[] = ['MAP', 'LOC', 'NPC', 'OBJ'];

/** One entry line, split into its tile and its data. */
export type Entry = { level: number; x: number; z: number; data: string };

export type Square = Record<Section, Entry[]>;

export type MapOp =
    | { op: 'MAP'; level: number; x: number; z: number; from: string | null; to: string | null; line: number }
    | { op: 'LOC-' | 'NPC-' | 'OBJ-'; level: number; x: number; z: number; data: string; line: number }
    | { op: 'LOC+' | 'NPC+' | 'OBJ+'; level: number; x: number; z: number; data: string; line: number };

export type MapPatch = { plugin: string; square: string; source: string; ops: MapOp[] };

/** Name lookup for the additions: the id of config `name` of a type, or -1. */
export type Resolver = (type: 'loc' | 'npc' | 'obj', name: string) => number;

/** And the reverse, for writing a diff: the config name of an id, or null. */
export type Namer = (type: 'loc' | 'npc' | 'obj', id: number) => string | null;

export const SQUARE_NAME = /^m(\d+)_(\d+)$/;

const tileKey = (e: { level: number; x: number; z: number }) => `${e.level} ${e.x} ${e.z}`;

function norm(data: string): string {
    return data.trim().split(/\s+/).join(' ');
}

/** A tile's data in upstream's token order (height, overlay, flags, underlay), so an editor that writes them in another order makes no diff. */
export function normTile(data: string): string {
    const rank = (t: string) => {
        const i = 'hofu'.indexOf(t[0]);
        return i === -1 ? 4 : i;
    };
    return norm(data)
        .split(' ')
        .filter(t => t.length)
        .sort((a, b) => rank(a) - rank(b))
        .join(' ');
}

/** A loc line's data with its defaults filled in, so `1278` and `1278 10 0` compare equal. */
function normLoc(data: string): string {
    const parts = norm(data).split(' ');
    return `${parts[0]} ${parts[1] ?? '10'} ${parts[2] ?? '0'}`;
}

/** Which of a tile's four loc slots a shape occupies: wall, wall decoration, ground, ground decoration. */
export function locLayer(shape: number): number {
    if (shape <= 3) {
        return 0;
    }
    if (shape <= 8) {
        return 1;
    }
    if (shape <= 21) {
        return 2;
    }
    return 3;
}

export function parseSquare(text: string, file = 'map'): Square {
    const square: Square = { MAP: [], LOC: [], NPC: [], OBJ: [] };
    let section: Section | null = null;
    const lines = text.replace(/\r/g, '').split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.length === 0) {
            continue;
        }
        const header = line.match(/^====\s*(\w+)\s*====$/);
        if (header) {
            if (!(SECTIONS as string[]).includes(header[1])) {
                throw new Error(`${file}:${i + 1}: unknown section ${header[1]}`);
            }
            section = header[1] as Section;
            continue;
        }
        const m = line.match(/^(\d) (\d+) (\d+):\s?(.*)$/);
        if (!m || !section) {
            throw new Error(`${file}:${i + 1}: expected "level x z: data" inside a section, got "${line}"`);
        }
        square[section].push({ level: Number(m[1]), x: Number(m[2]), z: Number(m[3]), data: m[4] });
    }
    return square;
}

export function serializeSquare(square: Square): string {
    const out: string[] = [];
    for (const section of SECTIONS) {
        if (section !== 'MAP' && square[section].length === 0) {
            continue;
        }
        out.push(`==== ${section} ====`);
        for (const e of square[section]) {
            out.push(`${e.level} ${e.x} ${e.z}: ${e.data}`);
        }
    }
    return out.join('\n') + '\n';
}

function checkTile(level: number, x: number, z: number, where: string): void {
    if (level > 3 || x > 63 || z > 63) {
        throw new Error(`${where}: tile ${level} ${x} ${z} is outside a map square (level 0-3, x and z 0-63)`);
    }
}

export function parsePatch(text: string, plugin: string, square: string, source: string): MapPatch {
    const ops: MapOp[] = [];
    const lines = text.replace(/\r/g, '').split('\n');
    for (let i = 0; i < lines.length; i++) {
        const where = `${source}:${i + 1}`;
        const line = lines[i].split('#')[0].trim();
        if (line.length === 0) {
            continue;
        }
        const m = line.match(/^(MAP|LOC[+-]|NPC[+-]|OBJ[+-])\s+(\d)\s+(\d+)\s+(\d+):\s*(.*)$/);
        if (!m) {
            throw new Error(`${where}: expected "<MAP|LOC-|LOC+|NPC-|NPC+|OBJ-|OBJ+> level x z: data", got "${lines[i].trim()}"`);
        }
        const [, op, l, x, z, rest] = m;
        const level = Number(l);
        const tx = Number(x);
        const tz = Number(z);
        checkTile(level, tx, tz, where);

        if (op === 'MAP') {
            const arrow = rest.split('->');
            if (arrow.length !== 2) {
                throw new Error(`${where}: a MAP line needs "<before> -> <after>", with "-" for an absent tile`);
            }
            const side = (s: string) => (norm(s) === '-' ? null : normTile(s));
            ops.push({ op, level, x: tx, z: tz, from: side(arrow[0]), to: side(arrow[1]), line: i + 1 });
            continue;
        }

        const data = norm(rest);
        const parts = data.split(' ');
        const isAdd = op.endsWith('+');
        const want = op.startsWith('LOC') ? [1, 3] : op.startsWith('NPC') ? [1, 1] : [2, 2];
        if (parts.length < want[0] || parts.length > want[1] || data.length === 0) {
            throw new Error(`${where}: ${op} takes ${op.startsWith('LOC') ? '"<loc> [shape] [angle]"' : op.startsWith('NPC') ? '"<npc>"' : '"<obj> <count>"'}`);
        }
        if (!isAdd && !/^\d+$/.test(parts[0])) {
            throw new Error(`${where}: ${op} removes a line already in the square, so it takes the id as it is written there, not a name`);
        }
        if (isAdd && /^\d+$/.test(parts[0])) {
            throw new Error(`${where}: ${op} takes a config name, not an id - ids are chosen by the installing server`);
        }
        if (parts.slice(1).some(p => !/^\d+$/.test(p))) {
            throw new Error(`${where}: shape, angle and count are numbers`);
        }
        if (op.startsWith('LOC') && parts.length > 1 && (Number(parts[1]) > 22 || Number(parts[2] ?? 0) > 3)) {
            throw new Error(`${where}: loc shape is 0-22 and angle 0-3`);
        }
        ops.push({ op: op as 'LOC+', level, x: tx, z: tz, data, line: i + 1 });
    }
    return { plugin, square, source, ops };
}

/**
 * Apply patches to one square. Removals first, then tiles, then additions, so a patch can replace
 * a loc in one slot. Throws naming the patch line on anything that does not match.
 */
export function applyMapPatches(square: Square, patches: MapPatch[], resolve: Resolver): Square {
    const out: Square = { MAP: [...square.MAP], LOC: [...square.LOC], NPC: [...square.NPC], OBJ: [...square.OBJ] };
    const at = (p: MapPatch, op: MapOp) => `${p.source}:${op.line}`;
    const order = (op: MapOp) => (op.op.endsWith('-') ? 0 : op.op === 'MAP' ? 1 : 2);
    const ops = patches.flatMap(p => p.ops.map(op => ({ p, op }))).sort((a, b) => order(a.op) - order(b.op));

    for (const { p, op } of ops) {
        const key = tileKey(op);
        if (op.op === 'MAP') {
            const i = out.MAP.findIndex(e => tileKey(e) === key);
            const now = i === -1 ? null : normTile(out.MAP[i].data);
            if (now !== op.from) {
                throw new Error(`${at(p, op)}: tile ${key} of ${p.square} is "${now ?? '-'}", but the patch expects "${op.from ?? '-'}" - upstream changed it; re-check the tile and update the line`);
            }
            if (op.to === null) {
                out.MAP.splice(i, 1);
            } else if (i === -1) {
                out.MAP.push({ level: op.level, x: op.x, z: op.z, data: op.to });
            } else {
                out.MAP[i] = { ...out.MAP[i], data: op.to };
            }
            continue;
        }

        const section = op.op.slice(0, 3) as Section;
        if (op.op.endsWith('-')) {
            const same = section === 'LOC' ? (d: string) => normLoc(d) === normLoc(op.data) : (d: string) => norm(d) === op.data;
            const i = out[section].findIndex(e => tileKey(e) === key && same(e.data));
            if (i === -1) {
                const there = out[section].filter(e => tileKey(e) === key).map(e => `"${norm(e.data)}"`);
                throw new Error(`${at(p, op)}: ${p.square} has no ${section.toLowerCase()} "${op.data}" at ${key} (${there.length ? `there: ${there.join(', ')}` : 'nothing there'}) - upstream changed it; re-check the tile and update the line`);
            }
            out[section].splice(i, 1);
            continue;
        }

        const type = section.toLowerCase() as 'loc' | 'npc' | 'obj';
        const parts = op.data.split(' ');
        const id = resolve(type, parts[0]);
        if (id < 0) {
            throw new Error(`${at(p, op)}: no ${type} config named "${parts[0]}"`);
        }
        let data = [String(id), ...parts.slice(1)].join(' ');
        if (section === 'LOC') {
            data = normLoc(data);
            const layer = locLayer(Number(data.split(' ')[1]));
            const clash = out.LOC.find(e => tileKey(e) === key && locLayer(Number(normLoc(e.data).split(' ')[1])) === layer);
            if (clash) {
                throw new Error(`${at(p, op)}: tile ${key} of ${p.square} already holds loc "${norm(clash.data)}" in the same slot - remove it first with LOC-`);
            }
        }
        out[section].push({ level: op.level, x: op.x, z: op.z, data });
    }
    return out;
}

/**
 * The patch that turns `before` into `after`. Additions are written by name, so the patch is
 * portable between servers; an addition whose id has no name is an error, because the patch
 * could not place it anywhere else.
 */
export function diffSquares(before: Square, after: Square, name: Namer): string {
    const lines: string[] = [];

    const tiles = (s: Square) => new Map(s.MAP.map(e => [tileKey(e), normTile(e.data)]));
    const a = tiles(before);
    const b = tiles(after);
    const keys = [...new Set([...a.keys(), ...b.keys()])].sort(compareKeys);
    for (const key of keys) {
        const from = a.get(key) ?? null;
        const to = b.get(key) ?? null;
        if (from !== to) {
            lines.push(`MAP  ${key}: ${from ?? '-'} -> ${to ?? '-'}`);
        }
    }

    for (const section of ['LOC', 'NPC', 'OBJ'] as const) {
        const type = section.toLowerCase() as 'loc' | 'npc' | 'obj';
        const canon = section === 'LOC' ? normLoc : norm;
        const count = (s: Square) => {
            const m = new Map<string, number>();
            for (const e of s[section]) {
                const k = `${tileKey(e)}: ${canon(e.data)}`;
                m.set(k, (m.get(k) ?? 0) + 1);
            }
            return m;
        };
        const was = count(before);
        const now = count(after);
        const removed: string[] = [];
        const added: string[] = [];
        for (const k of new Set([...was.keys(), ...now.keys()])) {
            const d = (now.get(k) ?? 0) - (was.get(k) ?? 0);
            for (let i = 0; i < Math.abs(d); i++) {
                (d < 0 ? removed : added).push(k);
            }
        }
        for (const k of removed.sort(compareEntries)) {
            lines.push(`${section}- ${k}`);
        }
        for (const k of added.sort(compareEntries)) {
            const [tile, data] = k.split(': ');
            const parts = data.split(' ');
            const n = name(type, Number(parts[0]));
            if (!n) {
                throw new Error(`the edited square adds ${type} ${parts[0]} at ${tile}, which has no name in pack/${type}.pack`);
            }
            lines.push(`${section}+ ${tile}: ${[n, ...parts.slice(1)].join(' ')}`);
        }
    }
    return lines.length ? lines.join('\n') + '\n' : '';
}

function compareKeys(a: string, b: string): number {
    const pa = a.split(' ').map(Number);
    const pb = b.split(' ').map(Number);
    return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2];
}

function compareEntries(a: string, b: string): number {
    return compareKeys(a.split(':')[0], b.split(':')[0]) || a.localeCompare(b);
}

/** Tiles and loc lines a patch touches, for conflicts between plugins. */
export function touched(patch: MapPatch): { tiles: Set<string>; removes: Set<string> } {
    const tiles = new Set<string>();
    const removes = new Set<string>();
    for (const op of patch.ops) {
        if (op.op === 'MAP') {
            tiles.add(tileKey(op));
        } else if (op.op.endsWith('-')) {
            removes.add(`${op.op.slice(0, 3)} ${tileKey(op)}: ${op.op === 'LOC-' ? normLoc(op.data) : op.data}`);
        }
    }
    return { tiles, removes };
}

/** A plugin's map files: `maps/*.patch` for upstream squares, `maps/*.jm2` for its own. */
export function readPluginMaps(plugin: string, dir: string): { patches: MapPatch[]; squares: { square: string; file: string }[]; errors: string[] } {
    const mapsDir = path.join(dir, 'maps');
    const patches: MapPatch[] = [];
    const squares: { square: string; file: string }[] = [];
    const errors: string[] = [];
    if (!fs.existsSync(mapsDir)) {
        return { patches, squares, errors };
    }
    for (const name of fs.readdirSync(mapsDir).sort()) {
        const full = path.join(mapsDir, name);
        const ext = path.extname(name);
        const square = path.basename(name, ext);
        const source = `${plugin}/maps/${name}`;
        if (ext !== '.patch' && ext !== '.jm2') {
            continue;
        }
        const m = square.match(SQUARE_NAME);
        if (!m || Number(m[1]) > 255 || Number(m[2]) > 255) {
            errors.push(`${source}: a map file is named m{X}_{Z} with X and Z 0-255`);
            continue;
        }
        try {
            const text = fs.readFileSync(full, 'utf8');
            if (ext === '.patch') {
                patches.push(parsePatch(text, plugin, square, source));
            } else {
                parseSquare(text, source);
                squares.push({ square, file: full });
            }
        } catch (err) {
            errors.push(err instanceof Error ? err.message : String(err));
        }
    }
    return { patches, squares, errors };
}

// --- names in a plugin's own square ----------------------------------------------------------

const ENTITY = { LOC: 'loc', NPC: 'npc', OBJ: 'obj' } as const;
const ENTITY_SECTIONS = ['LOC', 'NPC', 'OBJ'] as const;

/** Whether `id` lies in the range plugins allocate from, so it means something different on each server. */
export function isPluginId(type: 'loc' | 'npc' | 'obj', id: number): boolean {
    return id >= PLUGIN_ID_BASE[type];
}

function mapIds(square: Square, each: (type: 'loc' | 'npc' | 'obj', first: string, e: Entry) => string): Square {
    const out: Square = { ...square };
    for (const section of ENTITY_SECTIONS) {
        out[section] = square[section].map(e => {
            const [first, ...rest] = e.data.trim().split(/\s+/);
            const next = each(ENTITY[section], first, e);
            return next === first ? e : { ...e, data: [next, ...rest].join(' ') };
        });
    }
    return out;
}

/** For the packer: replace the config names in a plugin square with this server's ids. */
export function resolveSquareNames(square: Square, resolve: Resolver, file: string): Square {
    return mapIds(square, (type, first, e) => {
        if (/^\d+$/.test(first)) {
            return first;
        }
        const id = resolve(type, first);
        if (id === -1) {
            throw new Error(`${file}: ${e.level} ${e.x} ${e.z}: no ${type} named "${first}"`);
        }
        return String(id);
    });
}

/** For MapPatch capture: write ids from the plugin ranges back as names, so the square installs anywhere. */
export function nameSquareIds(square: Square, name: Namer, file: string): Square {
    return mapIds(square, (type, first, e) => {
        if (!/^\d+$/.test(first) || !isPluginId(type, Number(first))) {
            return first;
        }
        const named = name(type, Number(first));
        if (!named) {
            throw new Error(`${file}: ${e.level} ${e.x} ${e.z}: ${type} ${first} is in the plugin range but has no name`);
        }
        return named;
    });
}

/** Lines of a plugin square that give a plugin-range id as a number. */
export function pluginIdsInSquare(square: Square): string[] {
    const found: string[] = [];
    mapIds(square, (type, first, e) => {
        if (/^\d+$/.test(first) && isPluginId(type, Number(first))) {
            found.push(`${e.level} ${e.x} ${e.z}: ${e.data}`);
        }
        return first;
    });
    return found;
}
