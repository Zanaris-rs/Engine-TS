import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { CACHE_ARCHIVES, allCdnKeys, archiveIndex, cacheKey, clientKey, normalizeCdnBase } from '#/cdn/CdnKeys.js';
import { CdnRedirects, type HeadCheck } from '#/cdn/CdnRedirects.js';
import { createDefaultWorldConfig, normalizeWorldConfig } from '#/util/WorldConfig.js';

const BASE = 'https://cdn.example.com';

// CrcTable is indexed by archive; 0 is the unused archive 0
const CRCS = [0, 11, -22, 33, 44, 55, 66, 77, -2147483648];

test('the 8 archives are in the order the server numbers them', () => {
    assert.deepEqual([...CACHE_ARCHIVES], ['title', 'config', 'interface', 'media', 'versionlist', 'textures', 'wordenc', 'sounds']);
    assert.equal(archiveIndex('title'), 1);
    assert.equal(archiveIndex('sounds'), 8);
});

test('a cache key is the archive name and the signed crc the client asks for', () => {
    assert.equal(cacheKey('title', 123456), 'cache/title/123456');
    assert.equal(cacheKey('config', -98765), 'cache/config/-98765');
    // an unsigned crc gives the same key as its signed form
    assert.equal(cacheKey('media', 0xfffffffe), 'cache/media/-2');
});

test('a client key is the first 16 hex of the sha256 and the file name', () => {
    const data = new TextEncoder().encode('soundfont bytes');
    const hex = createHash('sha256').update(data).digest('hex');
    assert.equal(clientKey('SCC1_Florestan.sf2', data), `client/${hex.slice(0, 16)}/SCC1_Florestan.sf2`);
    assert.match(clientKey('tinymidipcm.wasm', data), /^client\/[0-9a-f]{16}\/tinymidipcm\.wasm$/);
});

test('allCdnKeys lists the 8 archives then the client files that were read', () => {
    const wasm = new Uint8Array([0, 97, 115, 109]);
    const keys = allCdnKeys(CRCS, new Map([['tinymidipcm.wasm', wasm]]));
    assert.equal(keys.length, 9);
    assert.deepEqual(keys[0], { name: 'title', key: 'cache/title/11' });
    assert.deepEqual(keys[1], { name: 'config', key: 'cache/config/-22' });
    assert.deepEqual(keys[7], { name: 'sounds', key: 'cache/sounds/-2147483648' });
    assert.deepEqual(keys[8], { name: 'tinymidipcm.wasm', key: clientKey('tinymidipcm.wasm', wasm) });
    assert.deepEqual(allCdnKeys([], new Map()), []);
});

test('web.cdn is normalised to a base URL with no trailing slash, or off', () => {
    assert.equal(normalizeCdnBase(''), '');
    assert.equal(normalizeCdnBase(undefined), '');
    assert.equal(normalizeCdnBase('   '), '');
    assert.equal(normalizeCdnBase('https://cdn.example.com/'), 'https://cdn.example.com');
    assert.equal(normalizeCdnBase(' https://cdn.example.com/game// '), 'https://cdn.example.com/game');
    assert.equal(normalizeCdnBase('cdn.example.com'), '');
    assert.equal(normalizeCdnBase('ftp://cdn.example.com'), '');
});

test('web.cdn defaults to empty and is read from world.json', () => {
    assert.equal(createDefaultWorldConfig().web.cdn, '');
    assert.equal(normalizeWorldConfig({}).web.cdn, '');
    assert.equal(normalizeWorldConfig({ web: { cdn: BASE } }).web.cdn, BASE);
});

function fakeHead(on: Set<string>, seen: string[] = []): HeadCheck {
    return async url => {
        seen.push(url);
        return on.has(url);
    };
}

const KEYS = allCdnKeys(CRCS, new Map([['SCC1_Florestan.sf2', new Uint8Array([1, 2, 3])]]));

test('nothing redirects before a check, or when the CDN is off', async () => {
    const all = new Set(KEYS.map(k => `${BASE}/${k.key}`));

    const before = new CdnRedirects(BASE, () => KEYS, fakeHead(all));
    assert.equal(before.redirectFor('cache/title/11'), null);

    const seen: string[] = [];
    const off = new CdnRedirects('', () => KEYS, fakeHead(all, seen));
    assert.equal(off.enabled, false);
    assert.deepEqual(await off.check(), { onCdn: 0, total: KEYS.length });
    assert.equal(off.redirectFor('cache/title/11'), null);
    assert.deepEqual(seen, []);
});

test('only keys that answered 200 redirect; the rest are checked again', async () => {
    const on = new Set([`${BASE}/cache/title/11`, `${BASE}/${KEYS[8].key}`]);
    const seen: string[] = [];
    const cdn = new CdnRedirects(BASE, () => KEYS, fakeHead(on, seen));

    assert.deepEqual(await cdn.check(), { onCdn: 2, total: 9 });
    assert.equal(seen.length, 9);
    assert.equal(cdn.redirectFor('cache/title/11'), `${BASE}/cache/title/11`);
    assert.equal(cdn.redirectFor('cache/config/-22'), null);
    assert.equal(cdn.redirectFor(cdn.keyFor('SCC1_Florestan.sf2')), `${BASE}/${KEYS[8].key}`);
    assert.equal(cdn.redirectFor(cdn.keyFor('tinymidipcm.wasm')), null);
    assert.equal(cdn.redirectFor(undefined), null);

    // a key for a crc the CDN was never asked about (a reloaded cache) stays local
    assert.equal(cdn.redirectFor('cache/title/999'), null);

    // the next round asks only about the 7 misses; one has arrived since
    on.add(`${BASE}/cache/config/-22`);
    seen.length = 0;
    assert.deepEqual(await cdn.check(), { onCdn: 3, total: 9 });
    assert.equal(seen.length, 7);
    assert.ok(!seen.includes(`${BASE}/cache/title/11`));
    assert.equal(cdn.redirectFor('cache/config/-22'), `${BASE}/cache/config/-22`);
});

test('a CDN that throws or a key list that throws means serve locally', async () => {
    const throwing = new CdnRedirects(
        BASE,
        () => KEYS,
        async () => {
            throw new Error('network down');
        }
    );
    assert.deepEqual(await throwing.check(), { onCdn: 0, total: 9 });
    assert.equal(throwing.redirectFor('cache/title/11'), null);

    const broken = new CdnRedirects(BASE, () => {
        throw new Error('no crcs yet');
    });
    assert.deepEqual(await broken.check(), { onCdn: 0, total: 0 });
});

test('start logs one summary line and never waits on the CDN', async () => {
    const lines: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => (release = resolve));
    const cdn = new CdnRedirects(
        BASE,
        () => KEYS,
        async url => {
            await gate;
            return url.endsWith('/cache/title/11');
        }
    );

    cdn.start(line => lines.push(line), 60_000);
    // start returned before any HEAD finished
    assert.deepEqual(lines, []);
    assert.equal(cdn.redirectFor('cache/title/11'), null);

    release();
    await new Promise(resolve => setImmediate(resolve));
    cdn.stop();

    assert.equal(lines.length, 1);
    assert.match(lines[0], /^CDN: 1 of 9 static client files on https:\/\/cdn\.example\.com; 8 served here/);
    assert.equal(cdn.redirectFor('cache/title/11'), `${BASE}/cache/title/11`);
});
