import { definePlugin, type PluginPlayer } from '#/plugins/api.js';
import Environment from '#/util/Environment.js';

// Idleness is measured by the client, not the server. It fires IDLE_TIMER after 4500 frames at
// 20ms (90s) with no mouse or keyboard input, then subtracts 500 frames so it re-fires every 10s
// while still idle. Only raw input resets it - walking and game actions do not.
const CLIENT_FIRST_IDLE_SECONDS: number = 90;
const CLIENT_REPEAT_IDLE_SECONDS: number = 10;

// Two missed repeats (10s is ~17 ticks). The client only stops sending on real input, so a gap
// longer than this means the streak ended and idleness restarted.
const STREAK_RESET_TICKS: number = 34;

type IdleStreak = {
    lastTick: number;
    seconds: number;
};

// Keyed on the player wrapper, which is stable per player, so entries are collected with it.
const streaks: WeakMap<PluginPlayer, IdleStreak> = new WeakMap();

export default definePlugin({
    name: 'idle_timeout',
    api: '^1.0',
    description: 'Lets players idle longer than the client default of 90 seconds before logout.',
    settings: {
        seconds: {
            type: 'int',
            default: CLIENT_FIRST_IDLE_SECONDS,
            min: 0,
            env: 'PLUGIN_IDLE_TIMEOUT',
            legacyKey: 'idleTimeout',
            description: 'Seconds of no input before logout. 90 or less keeps the engine default.'
        }
    },

    onIdleTimer(ctx, player) {
        // debug mode disables idle logout outright; leave that to the engine default
        if (Environment.node.debug) {
            return false;
        }

        // anything at or below the client's own threshold is stock behaviour
        if (ctx.settings.seconds <= CLIENT_FIRST_IDLE_SECONDS) {
            return false;
        }

        const previous = streaks.get(player);
        const continuing = typeof previous !== 'undefined' && ctx.tick - previous.lastTick <= STREAK_RESET_TICKS;

        // packet k of a streak arrives at 90 + 10(k - 1) seconds of idleness
        const streak: IdleStreak = {
            lastTick: ctx.tick,
            seconds: continuing ? previous.seconds + CLIENT_REPEAT_IDLE_SECONDS : CLIENT_FIRST_IDLE_SECONDS
        };
        streaks.set(player, streak);

        if (streak.seconds >= ctx.settings.seconds) {
            player.requestLogout();
        }

        return true;
    }
});
