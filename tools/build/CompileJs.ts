// Compiles src/ and tools/ to plain JavaScript in out/, for hosts where memory
// is tight. `npm start` runs the TypeScript through tsx, which costs one esbuild
// helper process per thread plus a transpile cache in every isolate - a large
// share of a world's footprint. The compiled build runs on node alone.
//
//   npm run build:js && npm run start:small
//
// out/ mirrors the repository layout, so data/, public/ and view/ still resolve
// against the working directory and `#/...` imports map the same way.
import fs from 'fs';
import path from 'path';

import { build } from 'esbuild';

const root = process.cwd();
const outDir = path.join(root, 'out');
const sourceDirs = ['src', 'tools'];

// Declaration files are compiled too: src/server/login/index.d.ts holds runtime
// type guards that World imports. A file with only declarations compiles to an
// empty module, which costs nothing.
const entryPoints: string[] = [];
const assets: string[] = [];

function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            walk(full);
        } else if (entry.name.endsWith('.ts')) {
            entryPoints.push(full);
        } else if (/\.(m?js|wasm|json)$/.test(entry.name)) {
            assets.push(full);
        }
    }
}

for (const dir of sourceDirs) {
    walk(path.join(root, dir));
}

// Only what this script writes: out/bin/ holds the build:bin executables.
for (const dir of sourceDirs) {
    fs.rmSync(path.join(outDir, dir), { recursive: true, force: true });
}

await build({
    entryPoints,
    outdir: outDir,
    outbase: root,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    bundle: false,
    // Written beside each file but only read with --enable-source-maps, which
    // keeps every map in memory - leave it off on a small host.
    sourcemap: 'linked',
    logLevel: 'warning'
});

for (const asset of assets) {
    const dest = path.join(outDir, path.relative(root, asset));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(asset, dest);
}

// Node resolves `#/...` from the nearest package.json, which from out/src/ would
// otherwise be the root one, pointing back at the .ts sources.
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({ type: 'module', imports: pkg.imports }, null, 4) + '\n');

console.log(`Compiled ${entryPoints.length} files and copied ${assets.length} assets to out/`);
