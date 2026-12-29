import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import Environment from '#/util/Environment.js';
import IdPack from '#tools/pack/core/IdPack.js';
import { makeBuildPlan, packResolver } from '#tools/plugins/BuildPlan.js';
import { readManifest } from '#tools/plugins/Manifest.js';
import { applyMapPatches, diffSquares, nameSquareIds, Namer, parsePatch, parseSquare, resolveSquareNames, serializeSquare } from '#tools/plugins/MapPatches.js';
import { listPlugins, readFragments, readLock, resolve } from '#tools/plugins/PluginPacks.js';

/**
 * Turn map edits into plugin map patches, and back (API 1.3).
 *
 *   MapPatch.ts edit <plugin> <square>        write upstream's square, with the plugin's patch applied,
 *                                             over content/maps/<square>.jm2, ready for a map editor; for
 *                                             the plugin's own square, write it there with ids for names
 *   MapPatch.ts capture <plugin> [--restore]  every content/maps/*.jm2 that differs from git HEAD becomes
 *                                             <plugin>/maps/<square>.patch, and every square git does not
 *                                             know becomes the plugin's own <square>.jm2, plugin ids
 *                                             written as names; --restore puts content/maps back
 *   MapPatch.ts diff <before.jm2> <after.jm2> print the patch between two files
 *   MapPatch.ts check                         check every enabled plugin's map files against upstream
 *
 * The editors (see _tools/README.md) all save straight into content/maps, so the round trip is:
 * edit, open the square in the editor, change it, capture --restore, sync, build.
 */

const contentDir = path.resolve(Environment.build.srcDir);
const pluginResolver = () => packResolver(contentDir, resolve(readFragments(), readLock()).entries);
const ownSquare = (plugin: string, square: string) => path.join(contentDir, 'scripts', 'plugins', plugin, 'maps', `${square}.jm2`);

function namer(): Namer {
    const packs = new Map<string, IdPack>();
    const entries = resolve(readFragments(), readLock()).entries;
    return (type, id) => {
        const own = entries.find(e => e.type === type && e.id === id);
        if (own) {
            return own.name;
        }
        let pack = packs.get(type);
        if (!pack) {
            pack = new IdPack(type, path.join(contentDir, 'pack')).load();
            packs.set(type, pack);
        }
        return pack.getById(id) || null;
    };
}

function upstreamText(square: string): string | null {
    try {
        return execFileSync('git', ['-C', contentDir, 'show', `HEAD:maps/${square}.jm2`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
        return null;
    }
}

function usage(): never {
    console.error('usage: MapPatch.ts edit <plugin> <square> | capture <plugin> [--restore] | diff <before.jm2> <after.jm2> | check');
    process.exit(1);
}

const [command, ...args] = process.argv.slice(2);

if (command === 'diff') {
    if (args.length !== 2) {
        usage();
    }
    const [before, after] = args.map(file => parseSquare(fs.readFileSync(file, 'utf8'), file));
    process.stdout.write(diffSquares(before, after, namer()));
} else if (command === 'edit') {
    const [plugin, square] = args;
    if (!plugin || !square || !listPlugins().includes(plugin)) {
        usage();
    }
    const text = upstreamText(square);
    if (text === null) {
        const own = ownSquare(plugin, square);
        if (!fs.existsSync(own)) {
            console.error(`neither upstream nor ${plugin} has ${square} - make it in the editor, then capture it into ${plugin}`);
            process.exit(1);
        }
        const where = path.relative(contentDir, own);
        fs.writeFileSync(path.join(contentDir, 'maps', `${square}.jm2`), serializeSquare(resolveSquareNames(parseSquare(fs.readFileSync(own, 'utf8'), where), pluginResolver(), where)));
        console.log(`maps/${square}.jm2 now holds ${plugin}'s own square. Edit it, then: npx tsx tools/plugins/MapPatch.ts capture ${plugin} --restore`);
        process.exit();
    }
    const patchFile = path.join(contentDir, 'scripts', 'plugins', plugin, 'maps', `${square}.patch`);
    let out = text;
    if (fs.existsSync(patchFile)) {
        const patch = parsePatch(fs.readFileSync(patchFile, 'utf8'), plugin, square, path.relative(contentDir, patchFile));
        out = serializeSquare(applyMapPatches(parseSquare(text, `maps/${square}.jm2`), [patch], pluginResolver()));
    }
    fs.writeFileSync(path.join(contentDir, 'maps', `${square}.jm2`), out);
    console.log(`maps/${square}.jm2 now holds upstream${fs.existsSync(patchFile) ? ` with ${plugin}'s patch` : ''}. Edit it, then: npx tsx tools/plugins/MapPatch.ts capture ${plugin} --restore`);
} else if (command === 'capture') {
    const [plugin] = args;
    if (!plugin || !listPlugins().includes(plugin)) {
        usage();
    }
    const squares = (out: string) => out.split('\n').filter(f => /^maps\/m\d+_\d+\.jm2$/.test(f));
    const changed = squares(execFileSync('git', ['-C', contentDir, 'diff', '--name-only', 'HEAD', '--', 'maps'], { encoding: 'utf8' }));
    const added = squares(execFileSync('git', ['-C', contentDir, 'ls-files', '--others', '--exclude-standard', '--', 'maps'], { encoding: 'utf8' }));
    if (changed.length === 0 && added.length === 0) {
        console.log('no square in content/maps differs from git HEAD - nothing to capture');
        process.exit();
    }
    const name = namer();
    const dir = path.join(contentDir, 'scripts', 'plugins', plugin, 'maps');
    for (const file of added) {
        const square = path.basename(file, '.jm2');
        const owner = listPlugins().find(other => other !== plugin && fs.existsSync(ownSquare(other, square)));
        if (owner) {
            console.error(`skip   ${file}: ${square} is ${owner}'s own square - capture it into ${owner}`);
            continue;
        }
        const target = ownSquare(plugin, square);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(target, serializeSquare(nameSquareIds(parseSquare(fs.readFileSync(path.join(contentDir, file), 'utf8'), file), name, file)));
        console.log(`wrote  ${path.relative(contentDir, target)} (${plugin}'s own square)`);
        if (args.includes('--restore')) {
            fs.rmSync(path.join(contentDir, file));
            console.log(`       removed ${file}`);
        }
    }
    for (const file of changed) {
        const square = path.basename(file, '.jm2');
        const before = upstreamText(square);
        if (before === null) {
            continue;
        }
        const patch = diffSquares(parseSquare(before, `HEAD:${file}`), parseSquare(fs.readFileSync(path.join(contentDir, file), 'utf8'), file), name);
        const target = path.join(dir, `${square}.patch`);
        if (patch.length === 0) {
            fs.rmSync(target, { force: true });
            console.log(`same   ${square}: matches upstream, no patch`);
        } else {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(target, `# ${plugin}: changes to upstream ${square}, written by MapPatch.ts capture\n${patch}`);
            console.log(`wrote  ${path.relative(contentDir, target)} (${patch.trimEnd().split('\n').length} line(s))`);
        }
        if (args.includes('--restore')) {
            execFileSync('git', ['-C', contentDir, 'checkout', 'HEAD', '--', file]);
            console.log(`       restored ${file} from git HEAD`);
        }
    }
    console.log('next:  npx tsx tools/plugins/SyncPluginPacks.ts && npm run build');
} else if (command === 'check') {
    const inputs = listPlugins().map(name => ({ name, dir: path.join(contentDir, 'scripts', 'plugins', name), overrides: readManifest(name)?.overrides ?? {} }));
    const { plan, problems } = makeBuildPlan(contentDir, inputs, packResolver(contentDir, resolve(readFragments(), readLock()).entries));
    for (const problem of problems) {
        console.error(`FAIL  ${problem}`);
    }
    console.log(`${plan.maps.length} map patch(es), ${plan.squares.length} plugin square(s)${problems.length ? '' : ', all apply'}`);
    process.exitCode = problems.length ? 1 : 0;
} else {
    usage();
}
