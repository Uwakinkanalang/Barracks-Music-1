import { EmbedBuilder, Events } from 'discord.js';
import { logger } from '../utils/logger.js';
import { parsePrefixCommand } from '../utils/prefixParser.js';
import { executePrefixCommand, supportsPrefixExecution } from '../utils/messageAdapter.js';
import { getCommandPrefix, isCommandCategoryEnabled } from '../config/bot.js';
import { handleMusicPoolPrefix, isMusicPoolEnabled, isMusicPoolSessionOwner } from '../services/music/poolCoordinator.js';

const MUSIC_SHORTCUTS = new Set([
  'pause', 'resume', 'skip', 'stop', 'shuffle', 'loop',
  'remove', 'move', 'clear', 'volume', 'leave', '247',
]);

async function handleLyricsPrefix(message, client, query) {
  const player = client.riffy?.players?.get(message.guild.id);
  const info = player?.current?.info;
  const memberVoiceChannelId = message.member?.voice?.channelId;
  // Lyrics only respond from the bot currently playing in the command user's
  // exact voice channel. Ignore commands from users in another channel.
  if (!info || !player?.voiceChannel || !memberVoiceChannelId) return;
  if (String(memberVoiceChannelId) !== String(player.voiceChannel)) return;
  if (isMusicPoolEnabled()) {
    const ownsSession = await isMusicPoolSessionOwner({
      guildId: message.guild.id,
      voiceChannelId: player.voiceChannel,
      botId: client.user.id,
    }).catch(() => false);
    if (!ownsSession) return;
  }

  const rawTitle = String(query || info.title || '').trim();
  if (!rawTitle) {
    await message.reply('🎵 Nothing is playing. Use b!lyrics <song title> to search for lyrics.');
    return;
  }

  const stripExtras = value => String(value || '')
    .replace(/\s*\|\s*.*$/, '')
    .replace(/\s*[\[(](?:official\s*)?(?:lyrics?|lyric\s*video|lyric\s*visualizer|visualizer|audio|music\s*video|video)[^\])]*[\])]/ig, '')
    .replace(/\s*[-|]\s*(?:official\s*)?(?:lyrics?|lyric\s*video|lyric\s*visualizer|visualizer|audio|music\s*video|video)\s*$/i, '')
    .replace(/\s+/g, ' ').trim().replace(/^["'“”]+|["'“”]+$/g, '');

  const parseArtistTitle = value => {
    const clean = stripExtras(value);
    const match = clean.match(/^(.+?)\s*[-–—]\s*["'“”]?(.+?)["'“”]?$/);
    return match ? { artist: match[1].trim(), title: match[2].trim() } : { artist: String(info.author || '').trim(), title: clean };
  };
  const parsed = parseArtistTitle(rawTitle);
  const title = stripExtras(parsed.title);
  const artist = String(parsed.artist || info.author || '').trim().replace(/\s+(?:ft\.?|feat\.?|featuring)\s+.+$/i, '').trim();

  await message.channel.sendTyping().catch(() => {});
  const searchTerms = [...new Set([[title, artist].filter(Boolean).join(' '), title, [stripExtras(rawTitle), artist].filter(Boolean).join(' ')].map(x => x.trim()).filter(Boolean))];
  const normalize = value => String(value || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
  const targetTitle = normalize(title), targetArtist = normalize(artist);
  let record = null, bestScore = -1;

  for (const searchText of searchTerms) {
    const response = await fetch('https://lrclib.net/api/search?q=' + encodeURIComponent(searchText), {
      headers: { 'User-Agent': 'Barracks Music Bot/1.0' }, signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) { if (response.status === 404) continue; throw new Error('LRCLIB request failed: HTTP ' + response.status); }
    const results = await response.json();
    if (!Array.isArray(results)) continue;
    for (const item of results) {
      if (!item.plainLyrics?.trim() && !item.syncedLyrics?.trim()) continue;
      const candidateTitle = normalize(item.trackName), candidateArtist = normalize(item.artistName);
      const wantedWords = targetTitle.split(' ').filter(Boolean), foundWords = new Set(candidateTitle.split(' ').filter(Boolean));
      const overlap = wantedWords.length ? wantedWords.filter(word => foundWords.has(word)).length / wantedWords.length : 0;
      let score = candidateTitle === targetTitle ? 100 : candidateTitle.includes(targetTitle) || targetTitle.includes(candidateTitle) ? 75 : Math.round(overlap * 55);
      if (targetArtist && candidateArtist) score += candidateArtist === targetArtist ? 35 : candidateArtist.includes(targetArtist) || targetArtist.includes(candidateArtist) ? 20 : 0;
      if (score > bestScore) { bestScore = score; record = item; }
    }
    if (record && bestScore >= 130) break;
  }

  if (!record || bestScore < 45) {
    await message.reply('❌ I could not find lyrics for **' + title + '** in the lyrics database. Try b!lyrics song title.');
    return;
  }

  let lyrics = record.plainLyrics?.trim() || '';
  if (!lyrics && record.syncedLyrics) {
    lyrics = record.syncedLyrics.split(/\r?\n/)
      .map(line => line.replace(/^\[\d{1,2}:\d{2}(?:\.\d{1,3})?\]\s*/, '').trim())
      .filter(Boolean).join('\n');
  }
  if (!lyrics) { await message.reply('❌ Lyrics are unavailable for **' + title + '**.'); return; }

  const chunks = [];
  let remaining = lyrics;
  const maxLength = 3600;
  while (remaining.length) {
    if (remaining.length <= maxLength) { chunks.push(remaining); break; }
    let splitAt = remaining.lastIndexOf('\n', maxLength);
    if (splitAt < maxLength * 0.55) splitAt = maxLength;
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).replace(/^\n+/, '');
  }
  const embeds = chunks.map((chunk, index) => new EmbedBuilder()
    .setColor(0x3D7A4A)
    .setTitle((record.trackName || title).slice(0, 256))
    .setDescription('**Page ' + (index + 1) + '/' + chunks.length + '**\n\n' + chunk)
    .setFooter({ text: (record.artistName || artist || 'Unknown artist').slice(0, 200) }));
  await message.reply({ embeds: [embeds[0]] });
  for (let index = 1; index < embeds.length; index++) await message.channel.send({ embeds: [embeds[index]] });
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
