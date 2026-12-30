import fs from 'fs';
import path from 'path';

/**
 * Plugin sprites (API 1.4).
 *
 * A plugin's sprites live in `sprites/plugins/<plugin>/<sprite>.png`, with an optional
 * `meta/<sprite>.opt` beside them for a sheet of tiles, in the same `WxH` form as upstream's
 * `sprites/meta/*.opt`. The client asks the media archive for a sprite by name, so names are
 * global: every plugin sprite takes a `plugin_<plugin>_` prefix, and none may repeat another.
 * Sprites have no ids.
 */

/**
 * For the media packer: every sprite by name, from the `.png` files the directory walk found
 * under `sprites/`. A `meta/` folder holds `.opt` files, never sprites. Throws when two files
 * share a name, because the archive keys sprites by name and one would silently replace the other.
 */
export function mediaSprites(files: string[]): Map<string, string> {
    const byName = new Map<string, string>();
    for (const file of files) {
        if (path.basename(path.dirname(file)) === 'meta') {
            continue;
        }
        const name = path.basename(file, path.extname(file));
        const other = byName.get(name);
        if (other) {
            throw new Error(`sprite ${name} is defined by both ${other} and ${file}`);
        }
        byName.set(name, file);
    }
    return byName;
}

function walk(dir: string, out: string[]): void {
    if (!fs.existsSync(dir)) {
        return;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            walk(full, out);
        } else {
            out.push(full);
        }
    }
}

/**
 * Check every plugin's sprites against its manifest. `manifests` maps plugin name to the sprite
 * names it declares. Returns problems rather than throwing, so verification lists them all.
 */
export function checkSprites(contentDir: string, manifests: Map<string, string[]>): string[] {
    const problems: string[] = [];
    const spritesDir = path.join(contentDir, 'sprites');
    const pluginsDir = path.join(spritesDir, 'plugins');
    const rel = (full: string) => path.relative(contentDir, full).split(path.sep).join('/');

    // upstream's sprite names: every .png under sprites/ outside sprites/plugins and meta/
    const upstream = new Set<string>();
    const all: string[] = [];
    walk(spritesDir, all);
    for (const full of all) {
        if (full.startsWith(pluginsDir + path.sep) || !full.endsWith('.png') || path.basename(path.dirname(full)) === 'meta') {
            continue;
        }
        upstream.add(path.basename(full, '.png'));
    }

    const owner = new Map<string, string>();

    // what is on disk
    const found: string[] = [];
    walk(pluginsDir, found);
    for (const full of found.sort()) {
        const parts = path.relative(pluginsDir, full).split(path.sep);
        const file = rel(full);
        if (parts.length === 1) {
            problems.push(`${file}: a plugin sprite goes in sprites/plugins/<plugin>/`);
            continue;
        }
        const [plugin, ...rest] = parts;
        const declared = manifests.get(plugin);

        if (rest.length === 2 && rest[0] === 'meta') {
            if (!rest[1].endsWith('.opt')) {
                problems.push(`${file}: meta/ holds only .opt files`);
                continue;
            }
            const sprite = path.basename(rest[1], '.opt');
            if (!fs.existsSync(path.join(pluginsDir, plugin, `${sprite}.png`))) {
                problems.push(`${file}: there is no ${sprite}.png for it to describe`);
            }
            const text = fs.readFileSync(full, 'utf8').split(/\r?\n/, 1)[0].trim();
            if (!/^\d+x\d+$/.test(text)) {
                problems.push(`${file}: "${text}" is not a tile size like 30x30`);
            }
            continue;
        }
        if (rest.length !== 1 || !rest[0].endsWith('.png')) {
            problems.push(`${file}: a plugin's sprites are .png files directly in sprites/plugins/${plugin}/, with .opt files in its meta/`);
            continue;
        }

        const sprite = path.basename(rest[0], '.png');
        if (!declared) {
            problems.push(`${file}: no installed plugin is called ${plugin}`);
        } else if (!declared.includes(sprite)) {
            problems.push(`${file}: sprite ${sprite} is not declared under "sprites" in ${plugin}'s plugin.json`);
        }
        if (upstream.has(sprite)) {
            problems.push(`${file}: upstream already has a sprite called ${sprite} - sprite names are global in the client`);
        }
        const other = owner.get(sprite);
        if (other) {
            problems.push(`${file}: sprite ${sprite} is also shipped by ${other} - sprite names are global in the client`);
        }
        owner.set(sprite, plugin);
    }

    // what the manifests declare
    for (const [plugin, sprites] of manifests) {
        const prefix = `plugin_${plugin}_`;
        const seen = new Set<string>();
        for (const sprite of sprites) {
            if (!sprite.startsWith(prefix) || sprite.length === prefix.length) {
                problems.push(`${plugin}: sprite "${sprite}" needs the prefix ${prefix} - sprite names are global in the client`);
            }
            if (seen.has(sprite)) {
                problems.push(`${plugin}: sprite "${sprite}" is declared twice`);
            }
            seen.add(sprite);
            if (!fs.existsSync(path.join(pluginsDir, plugin, `${sprite}.png`))) {
                problems.push(`${plugin}: declared sprite "${sprite}" has no file - expected sprites/plugins/${plugin}/${sprite}.png`);
            }
        }
    }

    return problems;
}
