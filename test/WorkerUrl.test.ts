import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveWorkerUrl, workerUrl } from '#/util/WorkerUrl.js';

test('on the sources a worker is the .ts file under src/', () => {
    assert.equal(resolveWorkerUrl('engine/OnDemandThread.ts', 'file:///engine/src/util/WorkerUrl.ts').href, 'file:///engine/src/engine/OnDemandThread.ts');
});

test('in the compiled build a worker is the .js file under out/src/', () => {
    assert.equal(resolveWorkerUrl('server/login/LoginThread.ts', 'file:///engine/out/src/util/WorkerUrl.js').href, 'file:///engine/out/src/server/login/LoginThread.js');
});

test('in a single executable a worker is a .js entry point beside the bundle', () => {
    assert.equal(resolveWorkerUrl('engine/OnDemandThread.ts', 'file:///$bunfs/root/zanaris-world').href, 'file:///$bunfs/root/engine/OnDemandThread.js');
    assert.equal(resolveWorkerUrl('login.ts', 'file:///$bunfs/root/zanaris-world').href, 'file:///$bunfs/root/login.js');
});

test('this checkout resolves its own workers to files that exist', async () => {
    const { existsSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    for (const worker of ['engine/OnDemandThread.ts', 'server/login/LoginThread.ts', 'server/friend/FriendThread.ts', 'server/logger/LoggerThread.ts', 'cache/DevThread.ts', 'login.ts', 'friend.ts', 'logger.ts']) {
        assert.ok(existsSync(fileURLToPath(workerUrl(worker))), worker);
    }
});
