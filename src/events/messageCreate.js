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
    await message.reply('🎵 Nothing is playing. Use `b!lyrics <song title>` to search for lyrics.');
    return;
  }

  await message.channel.sendTyping().catch(() => {});
  const searchText = [title, artist].filter(Boolean).join(' ');
  const response = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(searchText)}`, {
    headers: { 'User-Agent': 'Barracks Music Bot/1.0' },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`LRCLIB request failed: HTTP ${response.status}`);

  const results = await response.json();
  const record = Array.isArray(results)
    ? results.find(item => item.plainLyrics?.trim() || item.syncedLyrics?.trim())
    : null;
  if (!record) {
    await message.reply(`❌ I couldn't find lyrics for **${title}**.`);
    return;
  }

  let lyrics = record.plainLyrics?.trim() || '';
  if (!lyrics && record.syncedLyrics) {
    lyrics = record.syncedLyrics
      .split(/\\r?\\n/)
      .map(line => line.replace(/^\\[\\d{1,2}:\\d{2}(?:\\.\\d{1,3})?\\]\\s*/, '').trim())
      .filter(Boolean)
      .join('\\n');
  }
  if (!lyrics) {
    await message.reply(`❌ Lyrics are unavailable for **${title}**.`);
    return;
  }

  const chunks = [];
  let remaining = lyrics;
  const maxLength = 3600;
  while (remaining.length) {
    if (remaining.length <= maxLength) {
      chunks.push(remaining);
      break;
    }
    let splitAt = remaining.lastIndexOf('\\n', maxLength);
    if (splitAt < maxLength * 0.55) splitAt = maxLength;
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).replace(/^\\n+/, '');
  }

  const displayTitle = record.trackName || title;
  const displayArtist = record.artistName || artist || 'Unknown artist';
  const embeds = chunks.map((chunk, index) => new EmbedBuilder()
    .setColor(0x3D7A4A)
    .setTitle(displayTitle.slice(0, 256))
    .setDescription(`**Page ${index + 1}/${chunks.length}**\\n\\n${chunk}`)
    .setFooter({ text: displayArtist.slice(0, 200) }));

  await message.reply({ embeds: [embeds[0]] });
  for (let index = 1; index < embeds.length; index++) {
    await message.channel.send({ embeds: [embeds[index]] });
  }
}


export default {
  name: Events.MessageCreate,
  async execute(message, client) {
    if (!message.guild || message.author.bot) return;

    try {
      if (await handleMusicPoolPrefix(message, client, { reportErrors: true })) return;
      const configuredPrefix = getCommandPrefix();
      const parsed = parsePrefixCommand(message.content, configuredPrefix)
        || (configuredPrefix === 'b!' ? null : parsePrefixCommand(message.content, 'b!'));
      if (!parsed) return;

      let { commandName, args } = parsed;
      if (commandName === 'lyrics') {
        await handleLyricsPrefix(message, client, args.join(' ').trim());
        return;
      }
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
