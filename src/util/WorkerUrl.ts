/**
 * The URL of a worker module, named by its path under src/:
 * `workerUrl('engine/OnDemandThread.ts')`.
 *
 * The engine runs in three shapes, and the file a worker lives in differs:
 *
 * - tsx or Bun on the sources: src/engine/OnDemandThread.ts
 * - the compiled build (`npm run build:js`): out/src/engine/OnDemandThread.js
 * - a single executable (`npm run build:bin`): the whole engine is one bundle,
 *   so every module's import.meta.url is the executable itself, and each worker
 *   is a separate entry point beside it, `engine/OnDemandThread.js`
 *
 * So workers are found from the src/ root, and their extension follows this
 * file's own.
 */
export function resolveWorkerUrl(fromSrc: string, here: string): URL {
    const unbundled = /\/util\/WorkerUrl\.[jt]s$/.test(here);
    const srcRoot = new URL(unbundled ? '../' : './', here);
    const ext = here.endsWith('.ts') ? '.ts' : '.js';
    return new URL(fromSrc.replace(/\.ts$/, ext), srcRoot);
}

export function workerUrl(fromSrc: string): URL {
    return resolveWorkerUrl(fromSrc, import.meta.url);
}
