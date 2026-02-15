/**
 * VoiceManager — core voice connection manager for OpenClaw Discord voice.
 *
 * Adapted from ElizaOS VoiceManager, rewritten for @buape/carbon + @discordjs/voice.
 * Uses carbon's VoicePlugin for the gateway adapter creator instead of discord.js Client.
 */

import {
  type VoiceConnection,
  VoiceConnectionStatus,
  entersState,
  getVoiceConnection,
  joinVoiceChannel,
} from "@discordjs/voice";
import { EventEmitter } from "node:events";
import { pipeline } from "node:stream";
import * as prism from "prism-media";

const Opus = prism.opus;
import type { VoicePlugin } from "@buape/carbon/voice";
import type { SubsystemLogger } from "../../logging/subsystem.js";
import type { VoiceStateUpdateEvent } from "./types.js";

// ── Audio constants ──────────────────────────────────────────────────────────

/** Sample rate for decoded PCM audio (48 kHz, Discord standard). */
const DECODE_SAMPLE_RATE = 48_000;
/** Opus frame size (960 samples = 20 ms at 48 kHz). */
const DECODE_FRAME_SIZE = 960;

// ── Types ────────────────────────────────────────────────────────────────────

export interface VoiceManagerOptions {
  voicePlugin: VoicePlugin;
  botUserId: string;
  logger: SubsystemLogger;
}

interface MonitoredStream {
  /** The opus decoder transform stream (outputs PCM). */
  decoder: InstanceType<typeof Opus.Decoder>;
  /** Cleanup callback to tear down pipeline listeners. */
  cleanup: () => void;
}

// ── Events ───────────────────────────────────────────────────────────────────

export interface VoiceManagerEvents {
  /** Emitted when a user's decoded audio stream is ready. */
  userStream: [userId: string, decodedStream: InstanceType<typeof Opus.Decoder>];
  /** Emitted when a user starts speaking. */
  speakingStart: [userId: string];
  /** Emitted when a user stops speaking. */
  speakingEnd: [userId: string];
}

// ── Manager ──────────────────────────────────────────────────────────────────

export class VoiceManager extends EventEmitter {
  private readonly voicePlugin: VoicePlugin;
  private readonly botUserId: string;
  private readonly log: SubsystemLogger;

  /**
   * Map of channelId → VoiceConnection for channels we're currently in.
   * We also track guildId → channelId for reverse lookups.
   */
  private readonly connections = new Map<string, VoiceConnection>();
  /** channelId → guildId reverse mapping. */
  private readonly channelGuilds = new Map<string, string>();
  /** guildId → channelId mapping. */
  private readonly guildChannels = new Map<string, string>();

  /** userId → monitored stream info. */
  private readonly monitors = new Map<string, MonitoredStream>();

  /** Set of userIds currently in voice channels where the bot is present. */
  private readonly trackedUsers = new Map<string, string>(); // userId → channelId

  constructor(opts: VoiceManagerOptions) {
    super();
    this.voicePlugin = opts.voicePlugin;
    this.botUserId = opts.botUserId;
    this.log = opts.logger;
  }

  // ── Join / Leave ─────────────────────────────────────────────────────────

  /**
   * Join a voice channel using @discordjs/voice with carbon's adapter creator.
   */
  async joinChannel(channelId: string, guildId: string): Promise<VoiceConnection> {
    // Destroy any existing connection for this guild first
    const existingChannelId = this.guildChannels.get(guildId);
    if (existingChannelId) {
      this.log.info(`Destroying existing connection for guild ${guildId} before rejoining`);
      this.destroyConnection(existingChannelId);
    }

    const adapterCreator = this.voicePlugin.getGatewayAdapterCreator(guildId);

    const connection = joinVoiceChannel({
      channelId,
      guildId,
      adapterCreator,
      selfDeaf: false,
      selfMute: false,
      group: this.botUserId,
    });

    try {
      // Wait for the connection to become ready or at least signalling
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Ready, 20_000),
        entersState(connection, VoiceConnectionStatus.Signalling, 20_000),
      ]);

      this.log.info(
        `Voice connection established in channel ${channelId} (status: ${connection.state.status})`,
      );
    } catch (error) {
      this.log.error(
        `Failed to establish voice connection to ${channelId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      connection.destroy();
      throw error;
    }

    // Store mappings
    this.connections.set(channelId, connection);
    this.channelGuilds.set(channelId, guildId);
    this.guildChannels.set(guildId, channelId);

    // ── Connection state change monitoring ──────────────────────────────

    connection.on("stateChange", async (_oldState, newState) => {
      this.log.debug(`Voice connection state change: ${_oldState.status} → ${newState.status}`);

      if (newState.status === VoiceConnectionStatus.Disconnected) {
        try {
          // Attempt to reconnect
          await Promise.race([
            entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
            entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
          ]);
          this.log.info(`Reconnecting voice in channel ${channelId}`);
        } catch {
          // Real disconnect — destroy and clean up
          this.log.warn(`Voice disconnected from ${channelId}, cleaning up`);
          this.destroyConnection(channelId);
        }
      } else if (newState.status === VoiceConnectionStatus.Destroyed) {
        this.cleanupMappings(channelId);
      } else if (
        !this.connections.has(channelId) &&
        (newState.status === VoiceConnectionStatus.Ready ||
          newState.status === VoiceConnectionStatus.Signalling)
      ) {
        // Re-register if we somehow lost the mapping
        this.connections.set(channelId, connection);
        this.channelGuilds.set(channelId, guildId);
        this.guildChannels.set(guildId, channelId);
      }
    });

    connection.on("error", (error) => {
      this.log.error(
        `Voice connection error in ${channelId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      // Let stateChange handler deal with recovery
    });

    // ── Speaking events ────────────────────────────────────────────────

    connection.receiver.speaking.on("start", (userId: string) => {
      if (userId === this.botUserId) {
        return;
      }
      this.emit("speakingStart", userId);

      // Auto-monitor if not already monitoring
      if (!this.monitors.has(userId)) {
        this.monitorMember(userId, channelId);
      }
    });

    connection.receiver.speaking.on("end", (userId: string) => {
      if (userId === this.botUserId) {
        return;
      }
      this.emit("speakingEnd", userId);
    });

    return connection;
  }

  /**
   * Leave a voice channel, destroying the connection and cleaning up all monitors.
   */
  leaveChannel(channelId: string): void {
    this.destroyConnection(channelId);
    this.log.info(`Left voice channel ${channelId}`);
  }

  // ── Voice State Tracking ─────────────────────────────────────────────────

  /**
   * Handle a raw gateway VOICE_STATE_UPDATE event.
   * Tracks users joining/leaving channels where the bot is present.
   */
  handleVoiceStateUpdate(
    oldState: VoiceStateUpdateEvent | null,
    newState: VoiceStateUpdateEvent,
  ): void {
    const userId = newState.user_id;

    // Ignore the bot's own state changes
    if (userId === this.botUserId) {
      return;
    }

    const oldChannelId = oldState?.channel_id ?? null;
    const newChannelId = newState.channel_id;

    // Ignore mute/unmute (same channel)
    if (oldChannelId === newChannelId) {
      return;
    }

    // User left a channel where we have a connection
    if (oldChannelId && this.connections.has(oldChannelId)) {
      this.log.debug(`User ${userId} left monitored channel ${oldChannelId}`);
      this.stopMonitoringMember(userId);
      this.trackedUsers.delete(userId);
    }

    // User joined a channel where we have a connection
    if (newChannelId && this.connections.has(newChannelId)) {
      this.log.debug(`User ${userId} joined monitored channel ${newChannelId}`);
      this.trackedUsers.set(userId, newChannelId);
      // Actual audio monitoring starts when they speak (via speaking event)
    }
  }

  // ── Per-User Audio Monitoring ────────────────────────────────────────────

  /**
   * Subscribe to a user's audio receive stream, decode Opus → PCM,
   * and emit the decoded stream via the "userStream" event.
   */
  monitorMember(userId: string, channelId: string): void {
    if (this.monitors.has(userId)) {
      this.log.debug(`Already monitoring user ${userId}`);
      return;
    }

    const guildId = this.channelGuilds.get(channelId);
    if (!guildId) {
      this.log.warn(`Cannot monitor user ${userId}: no guild mapping for channel ${channelId}`);
      return;
    }

    const connection = this.connections.get(channelId);
    if (!connection) {
      this.log.warn(`Cannot monitor user ${userId}: no connection for channel ${channelId}`);
      return;
    }

    const receiveStream = connection.receiver.subscribe(userId, {
      autoDestroy: true,
      emitClose: true,
    });

    if (!receiveStream) {
      this.log.warn(`No receive stream available for user ${userId}`);
      return;
    }

    // Create opus decoder (Opus → PCM s16le)
    let decoder: InstanceType<typeof Opus.Decoder>;
    try {
      decoder = new Opus.Decoder({
        channels: 1,
        rate: DECODE_SAMPLE_RATE,
        frameSize: DECODE_FRAME_SIZE,
      });
    } catch (error) {
      this.log.error(
        `Failed to create opus decoder for user ${userId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }

    // Set up pipeline: receiveStream → decoder
    pipeline(receiveStream, decoder, (err) => {
      if (err) {
        this.log.debug(`Opus pipeline ended for user ${userId}: ${err.message}`);
      } else {
        this.log.debug(`Opus pipeline finished cleanly for user ${userId}`);
      }
    });

    // Error handling on decoder
    const onDecoderError = (err: Error) => {
      this.log.debug(`Opus decode error for user ${userId}: ${err.message}`);
    };
    decoder.on("error", onDecoderError);

    // Cleanup when streams close
    const onDecoderClose = () => {
      this.log.debug(`Opus decoder closed for user ${userId}`);
      decoder.removeListener("error", onDecoderError);
      decoder.removeListener("close", onDecoderClose);
      receiveStream.removeListener("close", onReceiveClose);
      this.monitors.delete(userId);
    };
    const onReceiveClose = () => {
      this.log.debug(`Receive stream closed for user ${userId}`);
      this.monitors.delete(userId);
    };

    decoder.on("close", onDecoderClose);
    receiveStream.on("close", onReceiveClose);

    const cleanup = () => {
      decoder.removeListener("error", onDecoderError);
      decoder.removeListener("close", onDecoderClose);
      receiveStream.removeListener("close", onReceiveClose);
      try {
        decoder.destroy();
      } catch {
        // already destroyed
      }
      try {
        receiveStream.destroy();
      } catch {
        // already destroyed
      }
    };

    this.monitors.set(userId, { decoder, cleanup });
    this.trackedUsers.set(userId, channelId);

    this.log.debug(`Now monitoring audio for user ${userId} in channel ${channelId}`);
    this.emit("userStream", userId, decoder);
  }

  /**
   * Stop monitoring a specific user's audio.
   */
  stopMonitoringMember(userId: string): void {
    const monitor = this.monitors.get(userId);
    if (!monitor) {
      return;
    }

    monitor.cleanup();
    this.monitors.delete(userId);
    this.log.debug(`Stopped monitoring user ${userId}`);
  }

  // ── Connection Lookup ────────────────────────────────────────────────────

  /**
   * Get the active voice connection for a guild.
   */
  getConnection(guildId: string): VoiceConnection | undefined {
    // Try our local map first (preferred, since we track by channel)
    const channelId = this.guildChannels.get(guildId);
    if (channelId) {
      return this.connections.get(channelId);
    }
    // Fallback to @discordjs/voice global registry
    return getVoiceConnection(guildId, this.botUserId);
  }

  // ── Guild Scanning ───────────────────────────────────────────────────────

  /**
   * Auto-join a voice channel in a guild.
   *
   * If channelId is provided, joins that specific channel.
   * Otherwise this is a stub that joins the given channelId — full "most populated"
   * scanning requires REST API calls which will be handled by a higher-level orchestrator.
   */
  async scanGuild(guildId: string, channelId?: string): Promise<VoiceConnection | null> {
    if (channelId) {
      return this.joinChannel(channelId, guildId);
    }

    // Without Discord.js guild/channel objects, we can't enumerate voice channels.
    // The orchestrator layer should resolve the best channel and call joinChannel directly.
    this.log.warn(
      `scanGuild called for guild ${guildId} without channelId — ` +
        `channel resolution must be handled by the orchestrator`,
    );
    return null;
  }

  // ── Cleanup Helpers ──────────────────────────────────────────────────────

  /**
   * Destroy a voice connection and clean up all associated state.
   */
  private destroyConnection(channelId: string): void {
    // Stop monitoring all users in this channel
    for (const [userId, userChannelId] of Array.from(this.trackedUsers.entries())) {
      if (userChannelId === channelId) {
        this.stopMonitoringMember(userId);
        this.trackedUsers.delete(userId);
      }
    }

    const connection = this.connections.get(channelId);
    if (connection) {
      try {
        connection.destroy();
      } catch (error) {
        this.log.error(
          `Error destroying connection for ${channelId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    this.cleanupMappings(channelId);
  }

  /**
   * Remove internal tracking maps for a channel.
   */
  private cleanupMappings(channelId: string): void {
    const guildId = this.channelGuilds.get(channelId);
    this.connections.delete(channelId);
    this.channelGuilds.delete(channelId);
    if (guildId) {
      this.guildChannels.delete(guildId);
    }
  }

  /**
   * Destroy all connections and clean up everything. Call on shutdown.
   */
  destroy(): void {
    for (const channelId of Array.from(this.connections.keys())) {
      this.destroyConnection(channelId);
    }
    this.removeAllListeners();
    this.log.info("VoiceManager destroyed");
  }
}
