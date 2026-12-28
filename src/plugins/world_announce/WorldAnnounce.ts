import { definePlugin } from '#/plugins/api.js';

// World.TICKRATE is private and documented as fixed.
const MS_PER_TICK: number = 600;

let nextAnnounceTick: number = -1;

export default definePlugin({
    name: 'world_announce',
    api: '^1.0',
    description: 'Broadcasts a message to everyone online on a fixed interval.',
    settings: {
        interval_seconds: { type: 'int', default: 0, min: 0, env: 'PLUGIN_ANNOUNCE_INTERVAL', legacyKey: 'announceInterval', description: '0 disables.' },
        message: { type: 'string', default: '', env: 'PLUGIN_ANNOUNCE_MESSAGE', legacyKey: 'announceMessage', description: 'Empty disables.' }
    },

    onCycle(ctx, tick) {
        if (ctx.settings.interval_seconds <= 0 || ctx.settings.message.length === 0) {
            return;
        }

        const interval: number = Math.max(1, Math.round((ctx.settings.interval_seconds * 1000) / MS_PER_TICK));

        // don't broadcast on the very first cycle, wait a full interval
        if (nextAnnounceTick === -1) {
            nextAnnounceTick = tick + interval;
            return;
        }

        if (tick >= nextAnnounceTick) {
            nextAnnounceTick = tick + interval;
            ctx.broadcast(ctx.settings.message);
        }
    }
});
