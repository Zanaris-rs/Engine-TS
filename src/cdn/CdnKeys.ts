import { createHash } from 'crypto';

/**
 * The object keys the static web client files live under on the CDN (web.cdn).
 *
 * The engine redirects to these keys and tools/server/cdn-export.ts writes
 * them, so both sides compute them here and nowhere else.
 *
 * - `cache/<archive>/<crc>` for the 8 jag archives. The crc is the signed
 *   decimal the client itself asks for (`/title<crc>`), which is CrcTable[i].
 * - `client/<first 16 hex of sha256>/<file>` for the two files the client
 *   fetches next to client.js.
 */

/** Cache archive names in index order: CACHE_ARCHIVES[i - 1] is archive i of cache 0. */
export const CACHE_ARCHIVES = ['title', 'config', 'interface', 'media', 'versionlist', 'textures', 'wordenc', 'sounds'] as const;

export type CacheArchive = (typeof CACHE_ARCHIVES)[number];

/** Files under public/client that the client fetches relative to client.js. */
export const CLIENT_FILES = ['SCC1_Florestan.sf2', 'tinymidipcm.wasm'] as const;

export type ClientFile = (typeof CLIENT_FILES)[number];

/** Archive i of cache 0 (1..8) for an archive name. */
export function archiveIndex(archive: CacheArchive): number {
    return CACHE_ARCHIVES.indexOf(archive) + 1;
}

export function cacheKey(archive: CacheArchive, crc: number): string {
    return `cache/${archive}/${crc | 0}`;
}

export function sha256Prefix(data: Uint8Array): string {
    return createHash('sha256').update(data).digest('hex').slice(0, 16);
}

export function clientKey(file: ClientFile, data: Uint8Array): string {
    return `client/${sha256Prefix(data)}/${file}`;
}

/**
 * A web.cdn value as a base URL with no trailing slash, or '' when it is unset
 * or not an http(s) URL (which turns the CDN off).
 */
export function normalizeCdnBase(value: string | undefined | null): string {
    const trimmed = (value ?? '').trim().replace(/\/+$/, '');
    if (trimmed.length === 0) {
        return '';
    }

    try {
        const url = new URL(trimmed);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') {
            return '';
        }
    } catch {
        return '';
    }

    return trimmed;
}

export function cdnUrl(base: string, key: string): string {
    return `${base}/${key}`;
}

export interface CdnKey {
    /** What the engine serves locally: an archive name or a client file name. */
    name: CacheArchive | ClientFile;
    key: string;
}

/**
 * Every key for one build: the 8 archives from a crc table indexed like
 * CrcTable (index 0 unused here), then the client files that could be read.
 */
export function allCdnKeys(crcTable: readonly number[], clientFiles: ReadonlyMap<ClientFile, Uint8Array>): CdnKey[] {
    const keys: CdnKey[] = [];

    for (const archive of CACHE_ARCHIVES) {
        const crc = crcTable[archiveIndex(archive)];
        if (typeof crc === 'number') {
            keys.push({ name: archive, key: cacheKey(archive, crc) });
        }
    }

    for (const file of CLIENT_FILES) {
        const data = clientFiles.get(file);
        if (data) {
            keys.push({ name: file, key: clientKey(file, data) });
        }
    }

    return keys;
}
