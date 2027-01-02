// Builds the world server as one executable with Bun: the runtime, the engine
// and its workers in a single file, with no node_modules beside it.
//
//   npm run build:bin                              # for this machine
//   npm run build:bin -- --target=bun-linux-x64    # or bun-linux-arm64, ...
//
// Needs `bun` on the PATH. Run the result from a world directory, the same as
// `npm start`: it reads data/, public/ and view/ from the working directory.
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const root = process.cwd();
const src = path.join(root, 'src');

// Every worker the engine spawns, taken from its workerUrl() calls, so a new
// worker cannot be left out of the executable.
const workers = new Set<string>();
function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            walk(full);
        } else if (entry.name.endsWith('.ts')) {
            for (const match of fs.readFileSync(full, 'utf8').matchAll(/workerUrl\('([^']+\.ts)'\)/g)) {
                workers.add(path.join('src', match[1]));
            }
        }
    }
}
walk(src);

const target = process.argv.find(arg => arg.startsWith('--target='))?.slice('--target='.length);
const outfile = path.join('out', 'bin', target ? `world-${target.replace(/^bun-/, '')}` : 'world');

const args = [
    'build',
    '--compile',
    '--minify-whitespace',
    '--minify-syntax',
    // The bzip2 module reads bzip2.wasm from beside itself at startup.
    '--asset-naming=[name].[ext]',
    // Keep each worker at its path under src/, where workerUrl() looks for it.
    '--root=src',
    ...(target ? [`--target=${target}`] : []),
    '--outfile',
    outfile,
    'src/app.ts',
    ...[...workers].sort(),
    'src/3rdparty/bzip2-wasm/bzip2-1.0.8/bzip2.wasm'
];

console.log(`bun ${args.join(' ')}`);
const result = spawnSync('bun', args, { stdio: 'inherit' });
if (result.error) {
    console.error(`Could not run bun: ${result.error.message}. Install it from https://bun.sh.`);
    process.exit(1);
}
if (result.status !== 0) {
    process.exit(result.status ?? 1);
}

// Bun appends the engine to its own runtime after the linker has signed it,
// which leaves a stale ad-hoc signature that macOS kills on launch. Re-sign it
// ad hoc (no identity) when the executable is for this Mac.
if (process.platform === 'darwin' && (!target || target.includes('darwin'))) {
    const sign = spawnSync('codesign', ['--force', '--sign', '-', outfile], { stdio: 'inherit' });
    process.exit(sign.status ?? 1);
}
