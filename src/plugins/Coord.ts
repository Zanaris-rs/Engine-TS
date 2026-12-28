/**
 * RuneScript's coord literal, `level_mx_mz_lx_lz` - map square plus local tile - as used in
 * content and in `::~pos` replies. Manifests use the same spelling so a coordinate can be copied
 * straight out of a script. Dependency-free: the build tools import this.
 */
export type ParsedCoord = { level: number; x: number; z: number };

const LITERAL = /^(\d)_(\d{1,3})_(\d{1,3})_(\d{1,2})_(\d{1,2})$/;

export function parseCoordLiteral(literal: string): ParsedCoord | null {
    const m = LITERAL.exec(literal.trim());
    if (!m) {
        return null;
    }

    const [level, mx, mz, lx, lz] = m.slice(1).map(Number);
    if (level > 3 || lx > 63 || lz > 63) {
        return null;
    }

    return { level, x: mx * 64 + lx, z: mz * 64 + lz };
}

export function formatCoordLiteral(c: ParsedCoord): string {
    return `${c.level}_${c.x >> 6}_${c.z >> 6}_${c.x & 63}_${c.z & 63}`;
}
