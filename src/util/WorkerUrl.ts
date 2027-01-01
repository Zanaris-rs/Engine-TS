/**
 * The URL of a worker module that sits beside the caller.
 *
 * Callers name the TypeScript file, `./OnDemandThread.ts`. Under tsx that is
 * the file that runs. In the compiled build (`npm run build:js`, into `out/`)
 * the caller is itself a `.js` file and only `.js` files exist beside it, so
 * the extension follows the caller's own.
 */
export function workerUrl(relative: string, base: string): URL {
    return new URL(base.endsWith('.js') ? relative.replace(/\.ts$/, '.js') : relative, base);
}
