import { successEmbed } from '../../utils/embeds.js';
import { getGuildMusicData } from './playerStore.js';
import { getPlayer } from './musicActions.js';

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

    // Discord's channel member cache reflects the voice-state update. Bots do not
    // keep the music session alive when everyone has left.
    const humansInChannel = voiceChannel.members.filter((member) => !member.user.bot);
    if (humansInChannel.size > 0) {
        return;
    }

    const guildData = getGuildMusicData(guildId);
    const textChannelId = guildData.playerChannelId || player.textChannel;

    try {
        player.destroy();
    } catch {
        // The player may already have been destroyed by another voice-state event.
    }

    guildData.autoPaused = false;

    if (textChannelId) {
        const channel = client.channels.cache.get(textChannelId);
        if (channel) {
            channel.send({
                embeds: [successEmbed('Disconnected', 'Everyone left the voice channel. Barracks Music has left the call.')],
            }).catch(() => null);
        }
    }
}
