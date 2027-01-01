import assert from 'node:assert/strict';
import test from 'node:test';

import { workerUrl } from '#/util/WorkerUrl.js';

test('under tsx a worker is the .ts file beside the caller', () => {
    assert.equal(workerUrl('./OnDemandThread.ts', 'file:///engine/src/engine/OnDemand.ts').href, 'file:///engine/src/engine/OnDemandThread.ts');
});

test('in the compiled build a worker is the .js file beside the caller', () => {
    assert.equal(workerUrl('./OnDemandThread.ts', 'file:///engine/out/src/engine/OnDemand.js').href, 'file:///engine/out/src/engine/OnDemandThread.js');
    assert.equal(workerUrl('../server/login/LoginThread.ts', 'file:///engine/out/src/engine/World.js').href, 'file:///engine/out/src/server/login/LoginThread.js');
});
