/**
 * Discord voice slash commands (/join, /leave).
 *
 * Uses @buape/carbon Command classes for registration and interaction handling.
 */

import { Command, type CommandInteraction, type CommandOptions } from "@buape/carbon";
import { ApplicationCommandOptionType, ApplicationCommandType } from "discord-api-types/v10";
import type { VoiceOrchestrator } from "./orchestrator.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("discord:voice:commands");

// ── Shared state ─────────────────────────────────────────────────────────────
// The orchestrator is injected after construction via `setOrchestrator()`.
// This avoids circular dependencies and allows commands to be registered
// before voice is fully initialized.

let orchestrator: VoiceOrchestrator | null = null;

/**
 * Inject the VoiceOrchestrator instance that commands delegate to.
 * Must be called before any slash command is executed.
 */
export function setOrchestrator(orch: VoiceOrchestrator): void {
  orchestrator = orch;
}

// ── /join ────────────────────────────────────────────────────────────────────

export class JoinVoiceCommand extends Command {
  name = "join";
  description = "Join a voice channel";
  defer = true;
  ephemeral = true;
  type = ApplicationCommandType.ChatInput;

  options: CommandOptions = [
    {
      name: "channel",
      description: "Voice channel to join (defaults to your current channel)",
      type: ApplicationCommandOptionType.Channel,
      required: false,
      // Channel types: GuildVoice = 2, GuildStageVoice = 13
      channel_types: [2, 13],
    },
  ];

  async run(interaction: CommandInteraction): Promise<void> {
    if (!orchestrator) {
      log.warn("Join command invoked but no orchestrator is set");
      await interaction.reply({ content: "❌ Voice support is not initialized.", ephemeral: true });
      return;
    }

    const guildId = interaction.guild?.id;
    if (!guildId) {
      await interaction.reply({
        content: "❌ This command can only be used in a server.",
        ephemeral: true,
      });
      return;
    }

    // Try to get explicit channel param
    let channelId = (await interaction.options.getChannelId("channel")) ?? undefined;

    // If no channel param, try to resolve the user's current voice channel via REST
    if (!channelId && interaction.user?.id) {
      try {
        channelId = await resolveUserVoiceChannel(interaction, guildId, interaction.user.id);
      } catch (err) {
        log.warn(
          `Failed to resolve user voice channel: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (!channelId) {
      await interaction.reply({
        content: "❌ Please specify a voice channel or join one first.",
        ephemeral: true,
      });
      return;
    }

    try {
      await orchestrator.start(guildId, channelId);
      log.info(`Joined voice channel ${channelId} in guild ${guildId} via /join`);
      await interaction.reply({
        content: `🔊 Joined <#${channelId}>`,
        ephemeral: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`Failed to join voice channel ${channelId}: ${msg}`);
      await interaction.reply({
        content: `❌ Failed to join voice channel: ${msg}`,
        ephemeral: true,
      });
    }
  }
}

// ── /leave ───────────────────────────────────────────────────────────────────

export class LeaveVoiceCommand extends Command {
  name = "leave";
  description = "Leave the current voice channel";
  defer = true;
  ephemeral = true;
  type = ApplicationCommandType.ChatInput;

  async run(interaction: CommandInteraction): Promise<void> {
    if (!orchestrator) {
      log.warn("Leave command invoked but no orchestrator is set");
      await interaction.reply({ content: "❌ Voice support is not initialized.", ephemeral: true });
      return;
    }

    const guildId = interaction.guild?.id;
    if (!guildId) {
      await interaction.reply({
        content: "❌ This command can only be used in a server.",
        ephemeral: true,
      });
      return;
    }

    try {
      orchestrator.stop(guildId);
      log.info(`Left voice channel in guild ${guildId} via /leave`);
      await interaction.reply({
        content: "🔇 Left the voice channel.",
        ephemeral: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`Failed to leave voice channel: ${msg}`);
      await interaction.reply({
        content: `❌ Failed to leave: ${msg}`,
        ephemeral: true,
      });
    }
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Resolve the user's current voice channel via the Discord REST API.
 *
 * Uses the carbon client attached to the interaction to fetch the guild's
 * voice states endpoint.
 */
async function resolveUserVoiceChannel(
  interaction: CommandInteraction,
  guildId: string,
  userId: string,
): Promise<string | undefined> {
  try {
    // Use the REST client from carbon to fetch the member's voice state
    // GET /guilds/{guild.id}/voice-states/{user.id}  (Discord API v10)
    const rest = interaction.client?.rest;
    if (!rest) {
      log.debug("No REST client available on interaction");
      return undefined;
    }

    const voiceState = (await rest.get(`/guilds/${guildId}/voice-states/${userId}`)) as {
      channel_id?: string | null;
    } | null;

    return voiceState?.channel_id ?? undefined;
  } catch (err) {
    // 404 means user is not in a voice channel — that's expected
    const status = (err as { status?: number })?.status;
    if (status === 404) {
      return undefined;
    }
    throw err;
  }
}

// ── Export all voice commands for registration ───────────────────────────────

/**
 * Create instances of all voice slash commands.
 * Add these to the carbon Client's commands array.
 */
export function createVoiceCommands(): Command[] {
  return [new JoinVoiceCommand(), new LeaveVoiceCommand()];
}
