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
        // Route Riffy's voice-state requests through the shard that owns the guild.
        send: (payload) => {
            const guildId = payload.d?.guild_id;
            if (!guildId) return;

            const guild = client.guilds.cache.get(guildId);
            if (guild?.shard) {
                guild.shard.send(payload);
                return;
            }

            const shardCount = client.ws.shards.size || 1;
            const shardId = Number((BigInt(guildId) >> 22n) % BigInt(shardCount));
            const shard = client.ws.shards.get(shardId);
            if (shard) {
                shard.send(payload);
            } else {
                logger.error(`Could not route Discord voice payload for guild ${guildId}; shard ${shardId} was not found.`);
            }
        },
        defaultSearchPlatform: lavalinkConfig.defaultSearchPlatform,
        restVersion: lavalinkConfig.restVersion,
        bypassChecks: { nodeFetchInfo: true },
    });

    setupPlayerHandler(client);

    // discord.js v14 emits raw Gateway dispatches on client.ws, not client.on('raw').
    // Rebuild the { t, d } packet shape expected by Riffy.
    const forwardVoiceDispatch = (eventName, data) => {
        const guildId = data?.guild_id;
        if (!guildId) {
            logger.warn(`Received Discord ${eventName} without a guild_id; voice packet was not forwarded.`);
            return;
        }

        const packet = { t: eventName, d: data };
        logger.info(`Forwarding Discord ${eventName} for guild ${guildId} to Riffy.`);
        try {
            client.riffy.updateVoiceState(packet);
        } catch (error) {
            logger.error(`Failed to forward Discord ${eventName} for guild ${guildId} to Riffy:`, error);
        }
    };

    client.ws.on(GatewayDispatchEvents.VoiceStateUpdate, (data) => {
        forwardVoiceDispatch(GatewayDispatchEvents.VoiceStateUpdate, data);
    });

    client.ws.on(GatewayDispatchEvents.VoiceServerUpdate, (data) => {
        forwardVoiceDispatch(GatewayDispatchEvents.VoiceServerUpdate, data);
    });

    client.riffy.on('nodeConnect', (node) => {
        logger.info(`Lavalink node connected: ${node.name}`);
    });

    client.riffy.on('nodeDisconnect', (node, reason) => {
        logger.warn(`Lavalink node disconnected: ${node.name} | ${reason?.reason || reason || 'unknown reason'}`);
    });

    client.riffy.on('nodeReconnect', (node) => {
        logger.info(`Lavalink node reconnected: ${node.name}`);
    });

    client.riffy.on('nodeError', (node, error) => {
        logger.error(`Lavalink node error: ${node.name}`, error);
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
