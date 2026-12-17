import { createRequire } from 'module';
import { GatewayDispatchEvents } from 'discord.js';
import { logger } from '../../utils/logger.js';
import lavalinkConfig from '../../config/music/lavalink.js';
import { setupPlayerHandler } from './playerHandler.js';

const require = createRequire(import.meta.url);
const { Riffy } = require('riffy');

export function initializeMusic(client) {
    if (!lavalinkConfig.nodes?.length) {
        logger.error('No Lavalink nodes configured. Add lavalink/nodes.json, set LAVALINK_NODES, or set LAVALINK_HOST in your environment.');
        return;
    }

    client.riffy = new Riffy(client, lavalinkConfig.nodes, {
        send: (payload) => {
            const guildId = payload.d?.guild_id;
            if (!guildId) return;

            const shardCount = client.ws.shards.size || 1;
            const shardId = Number((BigInt(guildId) >> 22n) % BigInt(shardCount));
            client.ws.shards.get(shardId)?.send(payload);
        },
        defaultSearchPlatform: lavalinkConfig.defaultSearchPlatform,
        restVersion: lavalinkConfig.restVersion,
        bypassChecks: { nodeFetchInfo: true },
    });

    setupPlayerHandler(client);

    // discord.js 14.26 exposes raw Gateway dispatches on client.ws.
    // Forward the two voice packets Riffy needs, preserving their packet type.
    client.ws.on(GatewayDispatchEvents.VoiceStateUpdate, (data) => {
        if (data?.guild_id) {
            logger.debug(`Discord voice state received for guild ${data.guild_id}.`);
            client.riffy.updateVoiceState({ t: GatewayDispatchEvents.VoiceStateUpdate, d: data });
        }
    });

    client.ws.on(GatewayDispatchEvents.VoiceServerUpdate, (data) => {
        if (data?.guild_id) {
            logger.debug(`Discord voice server received for guild ${data.guild_id}.`);
            client.riffy.updateVoiceState({ t: GatewayDispatchEvents.VoiceServerUpdate, d: data });
        }
    });

    client.riffy.on('playerError', (player, error) => {
        logger.error(`Music player error in guild ${player.guildId}:`, error);
    });

    logger.info(`Music initialized with ${lavalinkConfig.nodes.length} Lavalink node(s).`);
}

export function initRiffyAfterReady(client) {
    if (client.riffy && client.user?.id) {
        client.riffy.init(client.user.id);
        logger.info('Riffy voice connection manager initialized.');
    }
}
