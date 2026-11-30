import { EmbedBuilder, Events } from 'discord.js';
import { logger } from '../utils/logger.js';
import { parsePrefixCommand } from '../utils/prefixParser.js';
import { executePrefixCommand, supportsPrefixExecution } from '../utils/messageAdapter.js';
import { getCommandPrefix, isCommandCategoryEnabled } from '../config/bot.js';
import { handleMusicPoolPrefix } from '../services/music/poolCoordinator.js';

const MUSIC_SHORTCUTS = new Set([
  'pause', 'resume', 'skip', 'stop', 'shuffle', 'loop',
  'remove', 'move', 'clear', 'volume', 'leave', '247',
]);

async function handleLyricsPrefix(message, client, query) {
  const player = client.riffy?.players?.get(message.guild.id);
  const info = player?.current?.info;
  const title = query || info?.title;
  const artist = query ? '' : (info?.author || '');

  if (!title) {
    await message.reply('🎵 Nothing is playing. Use `b!lyrics <song title>` to look up a song.');
    return;
  }

  const search = [title, artist].filter(Boolean).join(' ');
  const url = `https://lrclib.net/search?q=${encodeURIComponent(search)}`;
  const embed = new EmbedBuilder()
    .setColor(0x3D7A4A)
    .setTitle(`🎵 Lyrics: ${title}`)
    .setDescription(`[Open lyrics search on LRCLIB](<${url}>)`)
    .setFooter({ text: artist ? `Artist: ${artist}` : 'Barracks Music' });

  await message.reply({ embeds: [embed] });
}


export default {
  name: Events.MessageCreate,
  async execute(message, client) {
    if (!message.guild || message.author.bot) return;

    try {
      const lyricsMatch = message.content.trim().match(/^(?:b!|\\S+?)lyrics(?:\\s+([\\S]+))?$/i);
      if (lyricsMatch) {
        await handleLyricsPrefix(message, client, lyricsMatch[1]?.trim() || '');
        return;
      }
      if (await handleMusicPoolPrefix(message, client, { reportErrors: true })) return;
      const configuredPrefix = getCommandPrefix();
      const parsed = parsePrefixCommand(message.content, configuredPrefix)
        || (configuredPrefix === 'b!' ? null : parsePrefixCommand(message.content, 'b!'));
      if (!parsed) return;

      let { commandName, args } = parsed;
      const usedPrefix = message.content.startsWith('b!') ? 'b!' : configuredPrefix;

      if (MUSIC_SHORTCUTS.has(commandName)) {
        args = [commandName, ...args];
        commandName = 'music';
      }

      const command = client.commands.get(commandName);
      if (!command) return;
      if (!isCommandCategoryEnabled(command.category)) return;
      if (!supportsPrefixExecution(command)) return;

      logger.info(`Music prefix command: ${usedPrefix}${commandName} by ${message.author.tag}`);
      await executePrefixCommand(command, message, args, client, usedPrefix, null);
    } catch (error) {
      logger.error('Music prefix command failed:', error);
      await message.reply('There was an error running that music command.').catch(() => {});
    }
  },
};
