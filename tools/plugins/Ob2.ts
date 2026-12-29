/**
 * Minimal reader for the old-format `.ob2` model header.
 *
 * Stream order and the 18-byte trailer are taken from the 289 client's own decoder,
 * `Client-Java/src/main/java/jagex2/dash3d/Model.java` (see the `arg0.length - 18` block).
 *
 * The reason this exists: a model carrying face labels (TSKIN) or vertex labels (VSKIN) is
 * *rigged*, and rig labels are re-assigned per model between revisions. Geometry, colours and
 * face indices port across revisions untouched, but labels do not - so a rigged model imported
 * from another revision animates into mangled limbs. Detecting that at import time is much
 * cheaper than discovering it in game.
 */
export type Ob2Info = {
    vertexCount: number;
    faceCount: number;
    texturedFaceCount: number;
    /** TSKIN - per-face animation labels */
    hasFaceLabels: boolean;
    /** VSKIN - per-vertex animation labels */
    hasVertexLabels: boolean;
    /** true when the model carries animation rig data and so is revision-specific */
    rigged: boolean;
    /** computed body length matches the file, i.e. the model parses cleanly */
    wellFormed: boolean;
    expectedLength: number;
    actualLength: number;
};

export function readOb2(data: Buffer): Ob2Info {
    if (data.length < 18) {
        return {
            vertexCount: 0,
            faceCount: 0,
            texturedFaceCount: 0,
            hasFaceLabels: false,
            hasVertexLabels: false,
            rigged: false,
            wellFormed: false,
            expectedLength: 0,
            actualLength: data.length
        };
    }

    const t = data.subarray(data.length - 18);
    const g2 = (i: number): number => (t[i] << 8) | t[i + 1];

    const vertexCount = g2(0);
    const faceCount = g2(2);
    const texturedFaceCount = t[4];
    const hasFaceInfo = t[5] === 1;
    const hasPriority = t[6] === 255;
    const hasAlpha = t[7] === 1;
    const hasFaceLabels = t[8] === 1;
    const hasVertexLabels = t[9] === 1;
    const vertexXLen = g2(10);
    const vertexYLen = g2(12);
    const vertexZLen = g2(14);
    const faceVertexLen = g2(16);

    const expectedLength =
        vertexCount +
        faceCount +
        (hasPriority ? faceCount : 0) +
        (hasFaceLabels ? faceCount : 0) +
        (hasFaceInfo ? faceCount : 0) +
        (hasVertexLabels ? vertexCount : 0) +
        (hasAlpha ? faceCount : 0) +
        faceVertexLen +
        faceCount * 2 +
        texturedFaceCount * 6 +
        vertexXLen +
        vertexYLen +
        vertexZLen;

    return {
        vertexCount,
        faceCount,
        texturedFaceCount,
        hasFaceLabels,
        hasVertexLabels,
        rigged: hasFaceLabels || hasVertexLabels,
        wellFormed: expectedLength === data.length - 18,
        expectedLength,
        actualLength: data.length - 18
    };
}

/**
 * Where each stream of an `.ob2` sits, and what it decodes to. Same stream order as `readOb2`;
 * the vertex and face loops follow the client's own decoder.
 */
export type Ob2Model = {
    vertexCount: number;
    faceCount: number;
    /** byte offset and length of each stream that is present */
    streams: Record<string, { offset: number; length: number }>;
    x: Int32Array;
    y: Int32Array;
    z: Int32Array;
    faceA: Int32Array;
    faceB: Int32Array;
    faceC: Int32Array;
    /** VSKIN, or null when the model has none */
    vertexLabels: Uint8Array | null;
    /** TSKIN, or null when the model has none */
    faceLabels: Uint8Array | null;
};

export function decodeOb2(data: Buffer): Ob2Model {
    const info = readOb2(data);
    if (!info.wellFormed) {
        throw new Error(`not a well-formed .ob2 (body ${info.actualLength} bytes, header describes ${info.expectedLength})`);
    }

    const t = data.subarray(data.length - 18);
    const g2 = (i: number): number => (t[i] << 8) | t[i + 1];
    const vc = info.vertexCount;
    const fc = info.faceCount;

    const streams: Ob2Model['streams'] = {};
    let pos = 0;
    const stream = (name: string, length: number): void => {
        streams[name] = { offset: pos, length };
        pos += length;
    };

    stream('vertexFlags', vc);
    stream('faceTypes', fc);
    if (t[6] === 255) stream('facePriorities', fc);
    if (info.hasFaceLabels) stream('faceLabels', fc);
    if (t[5] === 1) stream('faceInfo', fc);
    if (info.hasVertexLabels) stream('vertexLabels', vc);
    if (t[7] === 1) stream('faceAlphas', fc);
    stream('faceVertices', g2(16));
    stream('faceColours', fc * 2);
    stream('textures', info.texturedFaceCount * 6);
    stream('vertexX', g2(10));
    stream('vertexY', g2(12));
    stream('vertexZ', g2(14));

    // the client's gsmarts: one byte for -64..63, otherwise two bytes biased by 0xc000
    const reader = (name: string) => {
        let at = streams[name].offset;
        const end = at + streams[name].length;
        return {
            /** the stream was read to exactly its end - the check that the layout is right */
            done: (): boolean => at === end,
            g1: (): number => data[at++],
            smart: (): number => {
                if (data[at] < 128) {
                    return data[at++] - 64;
                }
                const v = ((data[at] << 8) | data[at + 1]) - 0xc000;
                at += 2;
                return v;
            }
        };
    };

    const flags = reader('vertexFlags');
    const rx = reader('vertexX');
    const ry = reader('vertexY');
    const rz = reader('vertexZ');
    const x = new Int32Array(vc);
    const y = new Int32Array(vc);
    const z = new Int32Array(vc);
    let px = 0;
    let py = 0;
    let pz = 0;
    for (let v = 0; v < vc; v++) {
        const f = flags.g1();
        px += f & 1 ? rx.smart() : 0;
        py += f & 2 ? ry.smart() : 0;
        pz += f & 4 ? rz.smart() : 0;
        x[v] = px;
        y[v] = py;
        z[v] = pz;
    }

    // triangle strips: type 1 is a fresh triangle, 2-4 reuse two corners of the last one
    const types = reader('faceTypes');
    const idx = reader('faceVertices');
    const faceA = new Int32Array(fc);
    const faceB = new Int32Array(fc);
    const faceC = new Int32Array(fc);
    let a = 0;
    let b = 0;
    let c = 0;
    let last = 0;
    for (let f = 0; f < fc; f++) {
        const type = types.g1();
        if (type === 1) {
            a = idx.smart() + last;
            b = idx.smart() + a;
            c = idx.smart() + b;
        } else if (type === 2) {
            b = c;
            c = idx.smart() + last;
        } else if (type === 3) {
            a = c;
            c = idx.smart() + last;
        } else if (type === 4) {
            const swap = a;
            a = b;
            b = swap;
            c = idx.smart() + last;
        }
        last = c;
        faceA[f] = a;
        faceB[f] = b;
        faceC[f] = c;
    }

    if (!rx.done() || !ry.done() || !rz.done() || !idx.done()) {
        throw new Error('vertex or face streams did not decode to their stated lengths');
    }
    for (let f = 0; f < fc; f++) {
        if (faceA[f] < 0 || faceA[f] >= vc || faceB[f] < 0 || faceB[f] >= vc || faceC[f] < 0 || faceC[f] >= vc) {
            throw new Error(`face ${f} points outside the ${vc} vertices`);
        }
    }

    const slice = (name: string): Uint8Array | null => (streams[name] ? Uint8Array.from(data.subarray(streams[name].offset, streams[name].offset + streams[name].length)) : null);

    return { vertexCount: vc, faceCount: fc, streams, x, y, z, faceA, faceB, faceC, vertexLabels: slice('vertexLabels'), faceLabels: slice('faceLabels') };
}

/**
 * Rewrite a model's rig labels through a map, leaving every other byte as it was. Labels are a
 * plain byte per vertex (VSKIN) and per face (TSKIN), so this cannot disturb geometry. Throws,
 * naming them, if the model uses a label the map has no entry for.
 */
export function relabelOb2(data: Buffer, vertexMap: ReadonlyMap<number, number>, faceMap: ReadonlyMap<number, number>): Buffer {
    const model = decodeOb2(data);
    const out = Buffer.from(data);
    const missing: string[] = [];

    for (const [name, map] of [
        ['vertexLabels', vertexMap],
        ['faceLabels', faceMap]
    ] as const) {
        const s = model.streams[name];
        if (!s) {
            continue;
        }
        const unmapped = new Set<number>();
        for (let i = s.offset; i < s.offset + s.length; i++) {
            const to = map.get(out[i]);
            if (to === undefined) {
                unmapped.add(out[i]);
            } else {
                out[i] = to;
            }
        }
        if (unmapped.size > 0) {
            missing.push(`${name === 'vertexLabels' ? 'vertex' : 'face'} label(s) ${[...unmapped].sort((p, q) => p - q).join(', ')}`);
        }
    }

    if (missing.length > 0) {
        throw new Error(`no mapping for ${missing.join(' and ')}`);
    }
    return out;
}
