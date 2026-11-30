import { successEmbed } from '../../utils/embeds.js';
import { getGuildMusicData } from './playerStore.js';
import { getPlayer } from './musicActions.js';

const EMPTY_VOICE_DISCONNECT_MS = 60 * 1000;

export async function handleMusicVoiceState(client, oldState, newState) {
    if (!client.riffy) {
        return;
    }

    const guildId = newState.guild?.id || oldState.guild?.id;
    if (!guildId) {
        return;
    }

    const player = getPlayer(client, guildId);
    if (!player?.voiceChannel) {
        return;
    }

    // Only react to changes affecting the channel the music player is connected to.
    if (oldState.channelId !== player.voiceChannel && newState.channelId !== player.voiceChannel) {
        return;
    }

    const voiceChannel = client.channels.cache.get(player.voiceChannel);
    if (!voiceChannel) {
        return;
    }

    const guildData = getGuildMusicData(guildId);
    const humansInChannel = voiceChannel.members.filter((member) => !member.user.bot);

    // Any human returning before the grace period cancels the pending disconnect.
    if (humansInChannel.size > 0) {
        if (guildData.voiceEmptyTimeout) {
            clearTimeout(guildData.voiceEmptyTimeout);
            guildData.voiceEmptyTimeout = null;
        }
        return;
    }

    // Start only one timer while the channel remains empty.
    if (guildData.voiceEmptyTimeout) {
        return;
    }

    const playerVoiceChannelId = player.voiceChannel;
    guildData.voiceEmptyTimeout = setTimeout(async () => {
        guildData.voiceEmptyTimeout = null;

        const currentPlayer = getPlayer(client, guildId);
        if (!currentPlayer || currentPlayer.voiceChannel !== playerVoiceChannelId) {
            return;
        }

        const currentVoiceChannel = client.channels.cache.get(playerVoiceChannelId);
        if (!currentVoiceChannel) {
            return;
        }

        const currentHumans = currentVoiceChannel.members.filter((member) => !member.user.bot);
        if (currentHumans.size > 0) {
            return;
        }

        const textChannelId = guildData.playerChannelId || currentPlayer.textChannel;
        try {
            currentPlayer.destroy();
        } catch {
            // The player may already have been destroyed by another event.
        }

        guildData.autoPaused = false;

        if (textChannelId) {
            const channel = client.channels.cache.get(textChannelId);
            if (channel) {
                channel.send({
                    embeds: [successEmbed('Disconnected', 'The voice channel was empty for 1 minute. Barracks Music has left the call.')],
                }).catch(() => null);
            }
        }
    }, EMPTY_VOICE_DISCONNECT_MS);
}
