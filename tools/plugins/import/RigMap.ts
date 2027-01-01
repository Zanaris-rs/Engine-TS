import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import Environment from '#/util/Environment.js';
import { PLUGIN_ID_BASE } from '#tools/plugins/PluginIds.js';
import { Ob2Model, decodeOb2 } from '#tools/plugins/Ob2.js';

/**
 * Translate rig labels from another revision into this one's.
 *
 * A worn model's vertices and faces carry labels (VSKIN, TSKIN) that animations move as groups.
 * Between 289 and 377 Jagex renumbered those groups, so a 377 platebody worn here would have its
 * sleeves follow the legs. But most worn models exist in both revisions with the same model id,
 * and the label renumbering is the only thing that changed in them: the 289 coif and the 377
 * leather cowl are the same geometry, with vertex labels 1, 2, 3 in one and 16, 18, 17 in the other.
 *
 * So the map is learned rather than written down. Every model id present in both revisions is a
 * pair; where a vertex sits at the same coordinates in both, its two labels are a vote. Votes are
 * counted across the whole rig - every worn model, or every chathead - and each source label takes
 * the target label most of its votes agree on. Matching by coordinates rather than vertex index
 * lets pairs whose geometry was re-exported still vote for the vertices that did not move.
 */
export const RIGS = {
    /** worn equipment and the player body: every animation of a player moves these */
    human: /^(man|woman|human)_/,
    /** dialogue heads, animated by the chat expressions */
    chathead: /^chat_/
} as const;

export type Rig = keyof typeof RIGS;

export function isRig(value: string): value is Rig {
    return Object.prototype.hasOwnProperty.call(RIGS, value);
}

export type LabelMap = {
    /** source label -> target label */
    map: Map<number, number>;
    /** for each source label, the share of its votes that agreed with the chosen target */
    agreement: Map<number, number>;
    votes: Map<number, number>;
};

export type RigMap = {
    rig: Rig;
    from: string;
    pairs: number;
    vertex: LabelMap;
    face: LabelMap;
};

function contentDir(): string {
    return path.resolve(Environment.build.srcDir);
}

function readPack(text: string): Map<number, string> {
    const out = new Map<number, string>();
    for (const line of text.split('\n')) {
        const eq = line.indexOf('=');
        if (eq > 0) {
            out.set(Number(line.slice(0, eq)), line.slice(eq + 1).trim());
        }
    }
    return out;
}

function walkModels(root: string): Map<string, string> {
    const out = new Map<string, string>();
    const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                // plugin models are this server's own additions, never a pair
                if (entry.name !== 'plugins') {
                    walk(full);
                }
            } else if (entry.name.endsWith('.ob2')) {
                out.set(entry.name.slice(0, -4), full);
            }
        }
    };
    walk(root);
    return out;
}

/** Read many blobs from a branch in one git process. */
function readBlobs(branch: string, paths: string[]): Buffer[] {
    if (paths.length === 0) {
        return [];
    }
    const out = execFileSync('git', ['cat-file', '--batch'], { cwd: contentDir(), input: paths.map(p => `${branch}:${p}`).join('\n') + '\n', maxBuffer: 1 << 30 });
    const blobs: Buffer[] = [];
    let at = 0;
    for (const p of paths) {
        const nl = out.indexOf(10, at);
        const header = out.subarray(at, nl).toString();
        if (header.endsWith('missing')) {
            throw new Error(`${branch}:${p} is missing`);
        }
        const size = Number(header.split(' ')[2]);
        blobs.push(out.subarray(nl + 1, nl + 1 + size));
        at = nl + 1 + size + 1;
    }
    return blobs;
}

type Votes = Map<number, Map<number, number>>;

function vote(votes: Votes, from: number, to: number): void {
    let row = votes.get(from);
    if (!row) {
        row = new Map();
        votes.set(from, row);
    }
    row.set(to, (row.get(to) ?? 0) + 1);
}

function tally(votes: Votes): LabelMap {
    const map = new Map<number, number>();
    const agreement = new Map<number, number>();
    const counts = new Map<number, number>();
    for (const [from, row] of votes) {
        let best = -1;
        let bestCount = 0;
        let total = 0;
        for (const [to, n] of row) {
            total += n;
            // ties go to the lower label, so the map never depends on the order pairs were read
            if (n > bestCount || (n === bestCount && to < best)) {
                best = to;
                bestCount = n;
            }
        }
        map.set(from, best);
        agreement.set(from, bestCount / total);
        counts.set(from, total);
    }
    return { map, agreement, votes: counts };
}

const key = (m: Ob2Model, v: number): string => `${m.x[v]},${m.y[v]},${m.z[v]}`;

const faceKey = (m: Ob2Model, f: number): string => [key(m, m.faceA[f]), key(m, m.faceB[f]), key(m, m.faceC[f])].sort().join('|');

/** Cast one pair's votes: source labels on the left, target labels on the right. */
function votePair(source: Ob2Model, target: Ob2Model, vertexVotes: Votes, faceVotes: Votes): void {
    const sides: [Uint8Array | null, Uint8Array | null, number, number, (m: Ob2Model, i: number) => string, Votes][] = [
        [source.vertexLabels, target.vertexLabels, source.vertexCount, target.vertexCount, key, vertexVotes],
        [source.faceLabels, target.faceLabels, source.faceCount, target.faceCount, faceKey, faceVotes]
    ];

    for (const [from, to, fromCount, toCount, keyOf, votes] of sides) {
        if (!from || !to) {
            continue;
        }
        // a coordinate shared by differently-labelled elements in the target says nothing
        const labelAt = new Map<string, number>();
        for (let i = 0; i < toCount; i++) {
            const k = keyOf(target, i);
            const seen = labelAt.get(k);
            labelAt.set(k, seen === undefined || seen === to[i] ? to[i] : -1);
        }
        for (let i = 0; i < fromCount; i++) {
            const label = labelAt.get(keyOf(source, i));
            if (label !== undefined && label !== -1) {
                vote(votes, from[i], label);
            }
        }
    }
}

const cache = new Map<string, RigMap>();

/** Learn how `rig` labels on `from` (a content branch) map onto this checkout's. */
export function deriveRigMap(from: string, rig: Rig): RigMap {
    const cached = cache.get(`${from}:${rig}`);
    if (cached) {
        return cached;
    }

    const dir = contentDir();
    const here = readPack(fs.readFileSync(path.join(dir, 'pack', 'model.pack'), 'utf8'));
    const there = readPack(execFileSync('git', ['show', `${from}:pack/model.pack`], { cwd: dir, maxBuffer: 1 << 26 }).toString());
    const files = walkModels(path.join(dir, 'models'));
    const theirFiles = new Map<string, string>();
    for (const p of execFileSync('git', ['ls-tree', '-r', '--name-only', from, '--', 'models'], { cwd: dir, maxBuffer: 1 << 28 })
        .toString()
        .split('\n')) {
        if (p.endsWith('.ob2')) {
            theirFiles.set(path.basename(p, '.ob2'), p);
        }
    }

    const pairs: { mine: string; theirs: string }[] = [];
    for (const [id, name] of here) {
        if (id >= PLUGIN_ID_BASE.model || !RIGS[rig].test(name)) {
            continue;
        }
        const theirName = there.get(id);
        const mine = files.get(name);
        const theirs = theirName ? theirFiles.get(theirName) : undefined;
        if (mine && theirs) {
            pairs.push({ mine, theirs });
        }
    }

    const blobs = readBlobs(
        from,
        pairs.map(p => p.theirs)
    );
    const vertexVotes: Votes = new Map();
    const faceVotes: Votes = new Map();
    pairs.forEach((pair, i) => {
        votePair(decodeOb2(blobs[i]), decodeOb2(fs.readFileSync(pair.mine)), vertexVotes, faceVotes);
    });

    const result: RigMap = { rig, from, pairs: pairs.length, vertex: tally(vertexVotes), face: tally(faceVotes) };
    cache.set(`${from}:${rig}`, result);
    return result;
}

/** Every label this checkout's own `rig` models use - what a correctly relabelled import must stay within. */
export function rigLabels(rig: Rig): { vertex: Set<number>; face: Set<number> } {
    const dir = contentDir();
    const here = readPack(fs.readFileSync(path.join(dir, 'pack', 'model.pack'), 'utf8'));
    const files = walkModels(path.join(dir, 'models'));
    const vertex = new Set<number>();
    const face = new Set<number>();
    for (const [id, name] of here) {
        const file = files.get(name);
        if (id >= PLUGIN_ID_BASE.model || !RIGS[rig].test(name) || !file) {
            continue;
        }
        const m = decodeOb2(fs.readFileSync(file));
        m.vertexLabels?.forEach(l => vertex.add(l));
        m.faceLabels?.forEach(l => face.add(l));
    }
    return { vertex, face };
}
