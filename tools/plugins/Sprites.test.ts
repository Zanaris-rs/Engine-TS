import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { Jimp } from 'jimp';

import { image } from '#tools/pack/sprite/Images.js';
import type { Build } from '#tools/pack/core/Packer.js';
import { checkSprites, mediaSprites } from '#tools/plugins/Sprites.js';

/** A content tree with one upstream sprite and one plugin sprite sheet (two 30x30 frames). */
async function content(): Promise<string> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sprites-'));
    fs.mkdirSync(path.join(dir, 'sprites/meta'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'sprites/plugins/necro/meta'), { recursive: true });

    await new Jimp({ width: 30, height: 30, color: 0x112233ff }).write(path.join(dir, 'sprites/prayeron.png') as `${string}.png`);
    fs.writeFileSync(path.join(dir, 'sprites/meta/prayeron.opt'), '30x30\n');

    const sheet = new Jimp({ width: 60, height: 30, color: 0xff00ffff });
    for (let y = 5; y < 25; y++) {
        for (let x = 5; x < 25; x++) {
            sheet.setPixelColor(0x00ff00ff, x, y);
            sheet.setPixelColor(0x0000ffff, x + 30, y);
        }
    }
    await sheet.write(path.join(dir, 'sprites/plugins/necro/plugin_necro_on.png') as `${string}.png`);
    fs.writeFileSync(path.join(dir, 'sprites/plugins/necro/meta/plugin_necro_on.opt'), '30x30\n');
    return dir;
}

/** Just enough of a Build for image(): where the source is and an empty state store. */
function fakeBuild(src: string): Build {
    return {
        src,
        store: { get: () => null, put: () => {} },
        removed: new Set<string>(),
        isChanged: () => false,
        exists: (rel: string) => fs.existsSync(path.join(src, rel)),
        readText: (rel: string) => fs.readFileSync(path.join(src, rel), 'utf8')
    } as unknown as Build;
}

describe('plugin sprites: the media packer', () => {
    it('finds a plugin sprite where the walk put it, and never mistakes a meta/ file for one', () => {
        const found = mediaSprites(['sprites/prayeron.png', 'sprites/plugins/necro/plugin_necro_on.png', 'sprites/plugins/necro/meta/stray.png']);
        assert.deepStrictEqual(
            [...found.entries()],
            [
                ['prayeron', 'sprites/prayeron.png'],
                ['plugin_necro_on', 'sprites/plugins/necro/plugin_necro_on.png']
            ]
        );
    });

    it('refuses two files with one name rather than letting one replace the other', () => {
        assert.throws(() => mediaSprites(['sprites/prayeron.png', 'sprites/plugins/necro/prayeron.png']), /sprite prayeron is defined by both/);
    });

    it('reads a plugin sprite and its .opt from the plugin folder', async () => {
        const dir = await content();
        const file = mediaSprites(['sprites/plugins/necro/plugin_necro_on.png']).get('plugin_necro_on')!;
        const converted = await image(fakeBuild(dir), path.dirname(file), 'plugin_necro_on');

        // index.dat starts with the tile size from meta/plugin_necro_on.opt, not the 60x30 image
        assert.strictEqual((converted.index[0] << 8) | converted.index[1], 30);
        assert.strictEqual((converted.index[2] << 8) | converted.index[3], 30);
        // two 20x20 frames, cropped from their magenta backgrounds
        assert.strictEqual(converted.data.length, 2 * 20 * 20);
    });
});

describe('plugin sprites: verification', () => {
    it('passes a declared, prefixed, present sprite', async () => {
        const dir = await content();
        assert.deepStrictEqual(checkSprites(dir, new Map([['necro', ['plugin_necro_on']]])), []);
    });

    it('fails a declared sprite with no file', async () => {
        const dir = await content();
        const problems = checkSprites(dir, new Map([['necro', ['plugin_necro_on', 'plugin_necro_off']]]));
        assert.strictEqual(problems.length, 1);
        assert.match(problems[0], /declared sprite "plugin_necro_off" has no file/);
    });

    it('fails a file nobody declared', async () => {
        const dir = await content();
        const problems = checkSprites(dir, new Map([['necro', []]]));
        assert.strictEqual(problems.length, 1);
        assert.match(problems[0], /plugin_necro_on is not declared under "sprites"/);
    });

    it('fails a name without the plugin prefix', async () => {
        const dir = await content();
        fs.renameSync(path.join(dir, 'sprites/plugins/necro/plugin_necro_on.png'), path.join(dir, 'sprites/plugins/necro/skull.png'));
        fs.renameSync(path.join(dir, 'sprites/plugins/necro/meta/plugin_necro_on.opt'), path.join(dir, 'sprites/plugins/necro/meta/skull.opt'));
        const problems = checkSprites(dir, new Map([['necro', ['skull']]]));
        assert.strictEqual(problems.length, 1);
        assert.match(problems[0], /needs the prefix plugin_necro_/);
    });

    it('fails a name that repeats an upstream sprite or another plugin', async () => {
        const dir = await content();
        fs.copyFileSync(path.join(dir, 'sprites/prayeron.png'), path.join(dir, 'sprites/plugins/necro/prayeron.png'));
        fs.mkdirSync(path.join(dir, 'sprites/plugins/necro_x'));
        fs.copyFileSync(path.join(dir, 'sprites/plugins/necro/plugin_necro_on.png'), path.join(dir, 'sprites/plugins/necro_x/plugin_necro_on.png'));
        const problems = checkSprites(
            dir,
            new Map([
                ['necro', ['plugin_necro_on', 'prayeron']],
                ['necro_x', ['plugin_necro_on']]
            ])
        );
        assert.ok(problems.some(p => /upstream already has a sprite called prayeron/.test(p)));
        assert.ok(problems.some(p => /plugin_necro_on is also shipped by necro/.test(p)));
        assert.ok(problems.some(p => /necro_x: sprite "plugin_necro_on" needs the prefix plugin_necro_x_/.test(p)));
    });

    it('fails an .opt with no sprite and a bad tile size', async () => {
        const dir = await content();
        fs.writeFileSync(path.join(dir, 'sprites/plugins/necro/meta/plugin_necro_gone.opt'), 'thirty\n');
        const problems = checkSprites(dir, new Map([['necro', ['plugin_necro_on']]]));
        assert.strictEqual(problems.length, 2);
        assert.match(problems[0], /no plugin_necro_gone\.png/);
        assert.match(problems[1], /"thirty" is not a tile size/);
    });
});
