import { MessageFlags } from 'discord.js';
import { logger } from '../utils/logger.js';
import { handleInteractionError } from '../utils/errorHandler.js';

export default {
  name: 'interactionCreate',
  async execute(interaction, client) {
    try {
      if (interaction.isChatInputCommand()) {
        const command = client.commands.get(interaction.commandName);
        if (!command) {
          logger.error(`Received unregistered slash command: ${interaction.commandName}`);
          if (!interaction.replied && !interaction.deferred) {
            await interaction.reply({
              content: 'This command is not available right now. Please try again later.',
              flags: MessageFlags.Ephemeral,
            }).catch((error) => logger.error('Could not reply to unregistered command:', error));
          }
          return;
        }

        // Acknowledge every slash command immediately, before any database,
        // Lavalink, or Discord API work can exceed Discord's 3-second deadline.
        if (!interaction.deferred && !interaction.replied) {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        }

        logger.info(`Slash command received: /${interaction.commandName} (guild: ${interaction.guildId || 'DM'})`);
        await command.execute(interaction, null, client);
        return;
      }

      if (interaction.isButton()) {
        const button = client.buttons.get(interaction.customId);
        if (!button) return;
        await button.execute(interaction, client, []);
      }
    } catch (error) {
      logger.error('Music interaction failed:', {
        command: interaction?.commandName,
        guildId: interaction?.guildId,
        error: error?.message || String(error),
        stack: error?.stack,
      });
      await handleInteractionError(interaction, error, { type: 'music_interaction' }).catch((handlerError) => {
        logger.error('Could not send interaction error response:', handlerError);
      });
    }
  },
};
