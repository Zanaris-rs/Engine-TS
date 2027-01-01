/**
 * Reserved id ranges for content shipped by plugins.
 *
 * Upstream allocates ids densely from 0, so anything a plugin claims just above the current
 * maximum will collide the moment upstream adds content. Plugins therefore allocate from a
 * reserved base far above upstream's range, which also makes plugin content trivially
 * identifiable: every id at or above the base belongs to a plugin and nothing else.
 *
 * Sparse ids are safe. The packers iterate 0..max and write an empty entry for gaps
 * (`ObjConfig.ts` falls through to `client.next()`), the versionlist writes version 0 for a
 * missing model, and the client's on-demand loop never requests a version-0 file. The cost is
 * memory for default config objects across the gap - roughly 13-15 MB for the bases below.
 */
export const PLUGIN_PACK_TYPES = ['obj', 'loc', 'npc', 'model', 'seq', 'spotanim', 'varp', 'varbit', 'map', 'interface', 'inv'] as const;

export type PluginPackType = (typeof PLUGIN_PACK_TYPES)[number];

export const PLUGIN_ID_BASE: Record<PluginPackType, number> = {
    obj: 20000,
    model: 20000,
    seq: 20000,
    spotanim: 20000,

    // loc has its own ceiling, so its base has to sit below it - see PLUGIN_ID_CEILING
    loc: 12000,

    // varp is the tightest range after npc. The client stores live values in a fixed
    // `int[2000]` (Client.java: `varps = new int[2000]`), so ids must stay under 2000 - the
    // 16-bit wire field is not the limit. Upstream uses 393 at 289 and 724 at 377, so 1200
    // clears the next revision while leaving 800 slots.
    varp: 1200,

    // varbit values are resolved to their varp before transmission, so there is no fixed client
    // array - but upstream grows fast here (178 at 289, 2112 at 377), so the base has to sit
    // well clear of that.
    varbit: 4000,

    // map file ids (API 1.3): each plugin square takes two, m{X}_{Z} and l{X}_{Z}, derived from
    // its maps/*.jm2 rather than declared. Upstream uses 0-1109 at 289; the client keys map files
    // by a 16-bit id in the versionlist's map_index.
    map: 4000,

    // interface and component ids (API 1.4): derived from a plugin's .if files rather than
    // declared. Upstream uses 0-11941 at 289 and reaches 18785 at 377-wip, so 40000 clears both
    // with room for later revisions to grow.
    interface: 40000,

    // inventories (API 1.5): server-side only - the client never loads inv configs, and the wire
    // names an inventory by the interface component showing it. Upstream uses 0-227 at 289.
    inv: 1000,

    // npc is the exception. Npc type ids are packed into 11 bits by the player/npc info encoder
    // (`src/network/rsbuf/info.ts` -> `pbit(11, ntype)`), and `pbit` masks silently rather than
    // throwing, so an id of 2048 or above renders as a completely different npc with no error.
    npc: 1792
};

/**
 * Exclusive upper bound per type. Beyond the protocol limits, the packers build their index
 * buffers with `Packet.alloc(3)` - a fixed 100,000 bytes with no growth - at 2 bytes per entry,
 * so any transmitted pack must stay under 50,000 entries or the build throws a RangeError.
 */
export const PLUGIN_ID_CEILING: Record<PluginPackType, number> = {
    obj: 50000,

    // hard client limit: values live in `int[2000]`, indexed by varp id
    varp: 2000,

    // no fixed client array; bounded only by the packer's index buffer
    varbit: 50000,
    model: 50000,
    seq: 50000,
    spotanim: 50000,

    // Loc packs type, shape, angle and layer into a single int and gives the type 14 bits
    // (`src/engine/entity/Loc.ts` -> `(type & 0x3fff) | ...`). The getter masks on the way back
    // out, so a loc above 16383 is placed silently as `id & 0x3fff` - a completely different
    // loc - and loc_find can never see it.
    loc: 16384,

    // 11-bit protocol limit in the info encoder, and pbit masks silently too.
    npc: 2048,

    // map_index stores file ids as u16; the packer's index buffer is the tighter bound
    map: 50000,

    // Interfaces are not an indexed pack: every component goes into one `data` file, so the
    // packer's 50,000-entry index buffer does not apply. The client reads ids as u16 and sizes
    // `IfType.list` from the count the packer writes (sparse ids leave null slots, which every
    // loop over the list skips). 65535 marks a new root layer in that file, and an overlayer is
    // written as `id + 0x100` in a u16, so the highest usable id is 65279.
    interface: 65280,

    // server-side only; bounded by the packer's index buffer
    inv: 50000
};

export function isPluginPackType(value: string): value is PluginPackType {
    return (PLUGIN_PACK_TYPES as readonly string[]).includes(value);
}
