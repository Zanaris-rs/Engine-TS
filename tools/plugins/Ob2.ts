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

/**
 * A model to write: plain arrays, one entry per vertex or face. Colours are the client's 16-bit
 * HSL (6 bits hue, 3 saturation, 7 lightness), the same numbers a model file stores - not the
 * 15-bit RGB that configs write for `recol`.
 */
export type Ob2Mesh = {
    x: number[];
    y: number[];
    z: number[];
    /** corners a, b, c; the client draws a face whose (b - a) x (c - a) points at the camera */
    faces: [number, number, number][];
    colours: number[];
    /** one priority for every face, or one per face (0-255); default 0 */
    priority?: number | number[];
    /** per-face transparency, 0 opaque to 255 */
    alphas?: number[];
    /** per-face info: bit 0 flat-shaded, bit 1 textured (unsupported here) */
    faceInfo?: number[];
    /** VSKIN, the rig group of each vertex */
    vertexLabels?: number[];
    /** TSKIN, the rig group of each face */
    faceLabels?: number[];
};

/** Write a mesh as an `.ob2`, in the stream order `decodeOb2` reads. Every face is written as a fresh triangle. */
export function encodeOb2(mesh: Ob2Mesh): Buffer {
    const vc = mesh.x.length;
    const fc = mesh.faces.length;
    if (mesh.y.length !== vc || mesh.z.length !== vc) {
        throw new Error('x, y and z need one entry per vertex');
    }
    if (mesh.colours.length !== fc) {
        throw new Error('colours need one entry per face');
    }
    if (vc > 0xffff || fc > 0xffff) {
        throw new Error('an .ob2 holds at most 65535 vertices and faces');
    }
    const perFace = (name: string, a: number[] | undefined): void => {
        if (a && a.length !== fc) throw new Error(`${name} needs one entry per face`);
    };
    perFace('alphas', mesh.alphas);
    perFace('faceInfo', mesh.faceInfo);
    perFace('faceLabels', mesh.faceLabels);
    if (Array.isArray(mesh.priority)) perFace('priority', mesh.priority);
    if (mesh.vertexLabels && mesh.vertexLabels.length !== vc) {
        throw new Error('vertexLabels needs one entry per vertex');
    }
    if ((mesh.faceInfo ?? []).some(i => (i & 2) !== 0)) {
        throw new Error('textured faces are not supported');
    }

    const smart = (out: number[], v: number): void => {
        if (v >= -64 && v < 64) {
            out.push(v + 64);
        } else if (v >= -16384 && v < 16384) {
            const s = v + 0xc000;
            out.push(s >> 8, s & 0xff);
        } else {
            throw new Error(`${v} is outside what a model delta can hold (-16384..16383)`);
        }
    };

    const flags: number[] = [];
    const xs: number[] = [];
    const ys: number[] = [];
    const zs: number[] = [];
    let px = 0;
    let py = 0;
    let pz = 0;
    for (let v = 0; v < vc; v++) {
        const dx = mesh.x[v] - px;
        const dy = mesh.y[v] - py;
        const dz = mesh.z[v] - pz;
        flags.push((dx !== 0 ? 1 : 0) | (dy !== 0 ? 2 : 0) | (dz !== 0 ? 4 : 0));
        if (dx !== 0) smart(xs, dx);
        if (dy !== 0) smart(ys, dy);
        if (dz !== 0) smart(zs, dz);
        px = mesh.x[v];
        py = mesh.y[v];
        pz = mesh.z[v];
    }

    const types: number[] = [];
    const idx: number[] = [];
    let last = 0;
    for (const [a, b, c] of mesh.faces) {
        for (const corner of [a, b, c]) {
            if (!Number.isInteger(corner) || corner < 0 || corner >= vc) throw new Error(`face corner ${corner} is not one of the ${vc} vertices`);
        }
        types.push(1);
        smart(idx, a - last);
        smart(idx, b - a);
        smart(idx, c - b);
        last = c;
    }

    const colours: number[] = [];
    for (const c of mesh.colours) {
        if (!Number.isInteger(c) || c < 0 || c > 0xffff) throw new Error(`colour ${c} is not a 16-bit value`);
        colours.push(c >> 8, c & 0xff);
    }

    const byte = (name: string, a: number[]): number[] => {
        for (const v of a) if (!Number.isInteger(v) || v < 0 || v > 255) throw new Error(`${name} value ${v} is not a byte`);
        return a;
    };
    const perFacePriority = Array.isArray(mesh.priority);
    const body = [
        ...flags,
        ...types,
        ...(perFacePriority ? byte('priority', mesh.priority as number[]) : []),
        ...(mesh.faceLabels ? byte('faceLabels', mesh.faceLabels) : []),
        ...(mesh.faceInfo ? byte('faceInfo', mesh.faceInfo) : []),
        ...(mesh.vertexLabels ? byte('vertexLabels', mesh.vertexLabels) : []),
        ...(mesh.alphas ? byte('alphas', mesh.alphas) : []),
        ...idx,
        ...colours,
        ...xs,
        ...ys,
        ...zs
    ];
    const global = perFacePriority ? 255 : ((mesh.priority as number | undefined) ?? 0);
    if (!perFacePriority && (!Number.isInteger(global) || global < 0 || global > 254)) {
        throw new Error(`a model-wide priority must be 0-254, not ${global}`);
    }
    const p2 = (v: number): number[] => [v >> 8, v & 0xff];
    const trailer = [...p2(vc), ...p2(fc), 0, mesh.faceInfo ? 1 : 0, global, mesh.alphas ? 1 : 0, mesh.faceLabels ? 1 : 0, mesh.vertexLabels ? 1 : 0, ...p2(xs.length), ...p2(ys.length), ...p2(zs.length), ...p2(idx.length)];
    return Buffer.from([...body, ...trailer]);
}

/** Read an `.ob2` back into a mesh, e.g. to reshape an existing model. Textured models are refused. */
export function meshFromOb2(data: Buffer): Ob2Mesh {
    const m = decodeOb2(data);
    const t = data.subarray(data.length - 18);
    if (t[4] !== 0) {
        throw new Error('textured models are not supported');
    }
    const bytes = (name: string): number[] | undefined => (m.streams[name] ? Array.from(data.subarray(m.streams[name].offset, m.streams[name].offset + m.streams[name].length)) : undefined);
    const cs = m.streams.faceColours.offset;
    return {
        x: Array.from(m.x),
        y: Array.from(m.y),
        z: Array.from(m.z),
        faces: Array.from({ length: m.faceCount }, (_, f) => [m.faceA[f], m.faceB[f], m.faceC[f]] as [number, number, number]),
        colours: Array.from({ length: m.faceCount }, (_, f) => data.readUInt16BE(cs + f * 2)),
        priority: bytes('facePriorities') ?? t[6],
        alphas: bytes('faceAlphas'),
        faceInfo: bytes('faceInfo'),
        vertexLabels: bytes('vertexLabels'),
        faceLabels: bytes('faceLabels')
    };
}
