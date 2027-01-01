/**
 * npm run cdn:export -- <out dir>
 *
 * Writes the static client files under the keys a world with web.cdn set
 * redirects to (src/cdn/CdnKeys.ts), ready to upload as they are:
 *
 *   <out>/cache/<archive>/<crc>            the 8 archives from data/pack
 *   <out>/client/<sha256 16>/<file>        from public/client
 *
 * Reads data/pack and public/client from the current directory, the same
 * paths the world serves them from.
 */
import fs from 'fs';
import path from 'path';

import { CACHE_ARCHIVES, CLIENT_FILES, archiveIndex, cacheKey, clientKey } from '#/cdn/CdnKeys.js';
import { readClientFiles } from '#/cdn/CdnRedirects.js';
import FileStream from '#/io/FileStream.js';
import Packet from '#/io/Packet.js';

function fail(message: string): never {
    console.error(`cdn:export: ${message}`);
    process.exit(1);
}

const out = process.argv[2];
if (!out) {
    fail('usage: npm run cdn:export -- <out dir>');
}

const packDir = path.resolve('data/pack');
if (!fs.existsSync(path.join(packDir, 'main_file_cache.dat')) || !fs.existsSync(path.join(packDir, 'main_file_cache.idx0'))) {
    fail(`no packed cache in ${packDir} (run npm run build first)`);
}

const written: { key: string; bytes: number }[] = [];

function write(key: string, data: Uint8Array) {
    const file = path.join(out, key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    written.push({ key, bytes: data.length });
}

const cache = new FileStream(packDir, false, true);
try {
    for (const archive of CACHE_ARCHIVES) {
        const data = cache.read(0, archiveIndex(archive));
        if (!data) {
            fail(`archive ${archive} (cache 0, file ${archiveIndex(archive)}) is missing from ${packDir}`);
        }

        // the same crc makeCrcs() puts in CrcTable, so the key is the one the world redirects to
        write(cacheKey(archive, Packet.getcrc(data, 0, data.length)), data);
    }
} finally {
    cache.close();
}

const clientDir = path.resolve('public/client');
const clientFiles = readClientFiles(clientDir);
for (const file of CLIENT_FILES) {
    const data = clientFiles.get(file);
    if (!data) {
        fail(`missing ${path.join(clientDir, file)}`);
    }

    write(clientKey(file, data), data);
}

for (const { key, bytes } of written) {
    console.log(`${key}\t${bytes}`);
}
console.log(`cdn:export: wrote ${written.length} files to ${path.resolve(out)}`);
