import { definePlugin } from '#/plugins/api.js';

export default definePlugin({
    name: 'login_motd',
    api: '^1.0',
    description: 'A message sent to every player as they log in.',
    settings: {
        message: { type: 'string', default: '', env: 'PLUGIN_LOGIN_MOTD', legacyKey: 'loginMotd', description: 'Empty disables.' }
    },

    onLogin(ctx, player) {
        if (ctx.settings.message.length > 0) {
            player.message(ctx.settings.message);
        }
    }
});
