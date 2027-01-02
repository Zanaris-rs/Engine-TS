import fs from 'fs';
import path from 'path';

import ejs from 'ejs';
import Fastify from 'fastify';
import FastifyStatic from '@fastify/static';
import FastifyView from '@fastify/view';
import FastifyWebsocket from '@fastify/websocket';
import { register } from 'prom-client';

import { CrcBuffer, CrcTable } from '#/cache/CrcTable.js';

import { CACHE_ARCHIVES, CLIENT_FILES, type CdnKey, allCdnKeys, cacheKey, normalizeCdnBase } from '#/cdn/CdnKeys.js';
import { CdnRedirects, readClientFiles } from '#/cdn/CdnRedirects.js';

import OnDemand from '#/engine/OnDemand.js';
import World from '#/engine/World.js';

import NullClientSocket from '#/server/NullClientSocket.js';

import { LoggerEventType } from '#/server/logger/LoggerEventType.js';

import { setupRoutes } from '#/server/setup/SetupRoutes.js';

import WSClientSocket from '#/server/ws/WSClientSocket.js';

import Environment from '#/util/Environment.js';
import { printInfo } from '#/util/Logger.js';
import { requestShutdown } from '#/util/Shutdown.js';
import { tryParseInt } from '#/util/TryParse.js';

function resolveContentPath(name: string): string | null {
    let decodedName: string;
    try {
        decodedName = decodeURIComponent(name);
    } catch {
        return null;
    }

    const contentRoot = path.resolve(Environment.build.srcDir);
    const targetPath = path.resolve(contentRoot, decodedName);
    const relativePath = path.relative(contentRoot, targetPath);

    if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
        return null;
    }

    return targetPath;
}

function fileExists(filePath: string): boolean {
    try {
        return fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}

// empty = ignore forwarded headers, 'true' = trust any proxy, otherwise a comma-separated list of proxy IPs/CIDRs
function resolveTrustProxy(value: string): boolean | string {
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed === 'false') {
        return false;
    } else if (trimmed === 'true') {
        return true;
    }

    return trimmed;
}

// The cache keys follow CrcTable as it is now; the client files are hashed once,
// on the first check, since public/ does not change under a running world.
let clientCdnKeys: CdnKey[] | null = null;
const cdn = new CdnRedirects(normalizeCdnBase(Environment.web.cdn), () => {
    clientCdnKeys ??= allCdnKeys([], readClientFiles(path.join(process.cwd(), 'public', 'client')));
    return [...allCdnKeys(CrcTable, new Map()), ...clientCdnKeys];
});

// the fleet sits behind Caddy on loopback, so it needs 'loopback' here for req.ip
// (and with it the per-address login limits) to be the player rather than Caddy
const fastify = Fastify({
    trustProxy: resolveTrustProxy(Environment.web.trustProxy)
    // logger: true
});

fastify.register(FastifyView, {
    engine: {
        ejs
    },
    root: 'view'
});

await fastify.register(FastifyWebsocket, {
    options: {
        maxPayload: 1600,
        perMessageDeflate: false,
        verifyClient: function (info, next) {
            if (Environment.web.allowedOrigin && info.req.headers.origin !== Environment.web.allowedOrigin) {
                next(false);
                return;
            }

            next(true);
        }
    }
});

// general routes

fastify.route({
    method: 'GET',
    url: '/',
    handler: (_req, reply) => {
        return reply.redirect('/rs2.cgi', 302);
    },
    wsHandler: (socket, req) => {
        const client = new WSClientSocket(
            {
                send(data: Uint8Array) {
                    socket.send(data);
                },
                close() {
                    socket.close();
                },
                terminate() {
                    socket.terminate();
                }
            },
            req.ip ?? 'unknown'
        );

        socket.on('message', (message: Buffer<ArrayBufferLike>) => {
            try {
                if (client.state === -1 || client.remaining <= 0) {
                    client.terminate();
                    return;
                }

                client.buffer(message);

                if (client.state === 0) {
                    World.onClientData(client);
                } else if (client.state === 2) {
                    OnDemand.onClientData(client);
                }
            } catch {
                socket.terminate();
            }
        });

        socket.on('close', () => {
            client.state = -1;
            OnDemand.onClientClosed(client);

            if (client.player) {
                client.player.addSessionLog(LoggerEventType.ENGINE, 'WS socket closed');
                client.player.client = new NullClientSocket();
            }
        });

        socket.on('error', () => {
            socket.terminate();
        });
    }
});

fastify.get<{ Querystring: { plugin?: string; lowmem?: string } }>('/rs2.cgi', async (req, reply) => {
    const plugin = tryParseInt(req.query.plugin, 0);
    const lowmem = tryParseInt(req.query.lowmem, 0);

    if (Environment.node.debug && plugin === 1) {
        return reply.viewAsync('java.ejs', {
            portoff: Environment.node.port - 43594,
            nodeid: Environment.node.id,
            members: Environment.node.members,
            lowmem
        });
    } else {
        return reply.viewAsync('client.ejs', {
            nodeid: Environment.node.id,
            members: Environment.node.members,
            lowmem
        });
    }
});

// public world info, consumed by the world-select website

fastify.get('/world.json', async (_req, reply) => {
    reply.header('Access-Control-Allow-Origin', '*');
    reply.header('Cache-Control', 'public, max-age=10');
    return {
        // The public world number, not the protocol node id. node.id is
        // 10-based because the client renders a friend's world as
        // "World-" + (nodeId - 9), while this endpoint, the wN hostnames and
        // the world-select site all key off 1, 2, ...
        id: Environment.node.id - 9,
        members: Environment.node.members,
        players: World.getTotalPlayers(),
        maxPlayers: Environment.node.maxConnected
    };
});

// cache routes

fastify.get('/crc:cachebust', async (_req, reply) => {
    reply.send(CrcBuffer.data);
});

// Each archive is served under its crc only, so a stale client 404s rather
// than caching the wrong bytes. With web.cdn set, an archive the CDN is known to
// hold is a 302 there instead; the client follows it and checks the crc itself.
CACHE_ARCHIVES.forEach((archive, index) => {
    const id = index + 1;

    fastify.get<{ Params: { crc: string } }>(`/${archive}:crc`, async (req, reply) => {
        const { crc } = req.params;

        if (tryParseInt(crc, -1) !== CrcTable[id]) {
            reply.status(404);
            return;
        }

        const url = cdn.redirectFor(cacheKey(archive, CrcTable[id]));
        if (url) {
            return reply.redirect(url, 302);
        }

        reply.send(OnDemand.cache.read(0, id));
    });
});

// The client fetches these next to client.js. Only with web.cdn set do they get
// a route of their own, ahead of FastifyStatic's wildcard; otherwise
// FastifyStatic serves them exactly as before.
if (cdn.enabled) {
    for (const file of CLIENT_FILES) {
        fastify.get(`/client/${file}`, async (_req, reply) => {
            const url = cdn.redirectFor(cdn.keyFor(file));
            if (url) {
                return reply.redirect(url, 302);
            }

            return reply.sendFile(`client/${file}`);
        });
    }
}

// map editor routes

if (Environment.node.debug) {
    fastify.get('/worldmap.jag', async (_req, reply) => {
        const filePath = 'data/pack/mapview/worldmap.jag';

        if (!fileExists(filePath)) {
            reply.status(404);
            return;
        }

        return reply.type('application/octet-stream').send(fs.createReadStream(filePath));
    });

    fastify.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
        done(null, body);
    });

    fastify.get('/maped', async (_req, reply) => {
        return reply.viewAsync('maped.ejs');
    });

    if (fs.existsSync(Environment.build.srcDir)) {
        await fastify.register(FastifyStatic, {
            root: path.resolve(Environment.build.srcDir),
            prefix: '/content/',
            decorateReply: false
        });
    }

    await fastify.register(FastifyStatic, {
        root: path.join(process.cwd(), 'data'),
        prefix: '/data/',
        decorateReply: false
    });

    fastify.put<{ Params: { '*': string } }>('/content/*', async (req, reply) => {
        const filePath = resolveContentPath(req.params['*']);
        if (!filePath) {
            reply.status(400);
            return;
        }

        await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
        await fs.promises.writeFile(filePath, req.body as Uint8Array);
    });
}

fastify.register(FastifyStatic, {
    root: path.join(process.cwd(), 'public')
});

export async function startWeb() {
    await fastify.listen({ port: Environment.web.port, host: Environment.web.host });

    // not awaited: the CDN check runs in the background and never holds up boot
    cdn.start(printInfo);
}

// management routes

const management = Fastify();

management.register(FastifyView, {
    engine: {
        ejs
    },
    root: 'view'
});

management.get('/prometheus', async (_req, reply) => {
    reply.header('Content-Type', register.contentType);
    return register.metrics();
});

management.register(setupRoutes, { running: true });

// The kit's single player stops its world this way: loopback only, like the
// rest of the management surface, and the same path as a signal, so saves flush.
management.post('/shutdown', async (_req, reply) => {
    const accepted = requestShutdown(() => World.rebootTimer(0));
    reply.status(202);
    return { stopping: true, alreadyStopping: !accepted };
});

export async function startManagementWeb() {
    // loopback only: this server is not behind Caddy and bootstrap.sh sets no
    // host firewall, so reach it with `ssh -L 8898:localhost:8898` like the rest
    // of the fleet's admin surface
    await management.listen({ port: Environment.web.managementPort, host: '127.0.0.1' });
}
