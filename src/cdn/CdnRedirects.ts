import fs from 'fs';
import path from 'path';

import { CLIENT_FILES, type CdnKey, type ClientFile, cdnUrl } from '#/cdn/CdnKeys.js';

/** Answers whether a CDN URL serves the object (HTTP 200). Must not throw. */
export type HeadCheck = (url: string, timeoutMs: number) => Promise<boolean>;

export const CDN_CHECK_TIMEOUT_MS = 5000;
export const CDN_RECHECK_INTERVAL_MS = 10 * 60 * 1000;

export const headOk: HeadCheck = async (url, timeoutMs) => {
    try {
        const response = await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
        return response.status === 200;
    } catch {
        return false;
    }
};

/** Reads the client files that exist under dir (public/client); a missing one is left out. */
export function readClientFiles(dir: string): Map<ClientFile, Uint8Array> {
    const files = new Map<ClientFile, Uint8Array>();

    for (const file of CLIENT_FILES) {
        try {
            files.set(file, fs.readFileSync(path.join(dir, file)));
        } catch {
            // not there: served (or 404'd) locally as before
        }
    }

    return files;
}

export interface CdnCheckResult {
    onCdn: number;
    total: number;
}

/**
 * Which static client files are redirected to the CDN.
 *
 * A key is redirected only once a HEAD to it has answered 200. Keys that have
 * not are served locally and checked again on the next round. Nothing here
 * throws or waits on the caller: a dead or slow CDN means local serving.
 */
export class CdnRedirects {
    private readonly available = new Set<string>();
    private keys: CdnKey[] = [];
    private timer: NodeJS.Timeout | null = null;
    private running = false;

    constructor(
        readonly base: string,
        private readonly listKeys: () => CdnKey[],
        private readonly head: HeadCheck = headOk,
        private readonly timeoutMs: number = CDN_CHECK_TIMEOUT_MS
    ) {}

    get enabled(): boolean {
        return this.base.length > 0;
    }

    /** The CDN URL to send a request for this key to, or null to serve it locally. */
    redirectFor(key: string | null | undefined): string | null {
        if (!this.enabled || !key || !this.available.has(key)) {
            return null;
        }

        return cdnUrl(this.base, key);
    }

    /** The key last listed for a file or archive name. */
    keyFor(name: string): string | undefined {
        return this.keys.find(entry => entry.name === name)?.key;
    }

    /** HEADs every listed key not yet known to be on the CDN. */
    async check(): Promise<CdnCheckResult> {
        let keys: CdnKey[];
        try {
            keys = this.listKeys();
        } catch {
            keys = [];
        }
        this.keys = keys;

        if (!this.enabled) {
            return { onCdn: 0, total: keys.length };
        }

        const missing = keys.filter(entry => !this.available.has(entry.key));
        const results = await Promise.all(
            missing.map(async entry => {
                try {
                    return { key: entry.key, ok: await this.head(cdnUrl(this.base, entry.key), this.timeoutMs) };
                } catch {
                    return { key: entry.key, ok: false };
                }
            })
        );

        for (const result of results) {
            if (result.ok) {
                this.available.add(result.key);
            }
        }

        return { onCdn: keys.filter(entry => this.available.has(entry.key)).length, total: keys.length };
    }

    /**
     * Checks now, in the background, and again every intervalMs. Logs one line
     * after the first check and one whenever the count changes.
     */
    start(log: (message: string) => void, intervalMs: number = CDN_RECHECK_INTERVAL_MS): void {
        if (!this.enabled || this.timer) {
            return;
        }

        let last = -1;
        const round = async () => {
            if (this.running) {
                return;
            }

            this.running = true;
            try {
                const { onCdn, total } = await this.check();
                if (onCdn !== last) {
                    last = onCdn;
                    const rest = total - onCdn;
                    log(`CDN: ${onCdn} of ${total} static client files on ${this.base}` + (rest > 0 ? `; ${rest} served here, checked again every ${Math.round(intervalMs / 60000)} min` : ''));
                }
            } catch (err) {
                log(`CDN: check failed (${err instanceof Error ? err.message : String(err)}); serving locally`);
            } finally {
                this.running = false;
            }
        };

        void round();
        this.timer = setInterval(() => void round(), intervalMs);
        this.timer.unref();
    }

    stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
}
