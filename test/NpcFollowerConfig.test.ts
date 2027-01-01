import assert from 'assert';
import { describe, it } from 'node:test';

import NpcType from '#/cache/config/NpcType.js';
import Packet from '#/io/Packet.js';
import codec from '#tools/pack/config/codecs/npc.js';

// `follower=yes` (plugin API 1.6) is a server-side npc flag: the client pack must not change, and
// the server pack must round-trip it through NpcType's decoder.
function pack(lines: [string, string][]): { client: Uint8Array; server: NpcType } {
    const config = lines.map(([key, raw]) => ({ key, value: codec.parse(key, raw, null as never)! }));
    const client = Packet.alloc(1);
    const server = Packet.alloc(1);
    codec.encode('test_npc', config, null as never, client, server);
    server.p1(0);
    const type = new NpcType(0);
    type.decodeType(new Packet(server.data.subarray(0, server.pos)));
    return { client: client.data.slice(0, client.pos), server: type };
}

describe('npc follower flag', () => {
    it('parses yes and no', () => {
        assert.strictEqual(codec.parse('follower', 'yes', null as never), true);
        assert.strictEqual(codec.parse('follower', 'no', null as never), false);
    });

    it('decodes on the server and leaves the client pack alone', () => {
        const base: [string, string][] = [['name', 'Helper']];
        const plain = pack(base);
        const follower = pack([...base, ['follower', 'yes']]);
        assert.strictEqual(plain.server.follower, false);
        assert.strictEqual(follower.server.follower, true);
        assert.deepStrictEqual(follower.client, plain.client);
    });

    it('writes nothing for follower=no', () => {
        assert.strictEqual(
            pack([
                ['name', 'Helper'],
                ['follower', 'no']
            ]).server.follower,
            false
        );
    });
});
