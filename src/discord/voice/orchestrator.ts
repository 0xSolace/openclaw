/**
 * VoiceOrchestrator — wires VoiceManager events to the transcription/playback pipeline.
 *
 * Coordinates the full voice flow:
 *   speakingStart → AudioMonitor recording
 *   speakingEnd   → buffer → transcription (TODO: WP4)
 *   transcription  → inbound message to session pipeline (TODO: WP4)
 *   agent response → TTS playback (TODO: WP4)
 */

import type { DiscordVoiceConfig } from "../../config/types.discord.js";
import type { SubsystemLogger } from "../../logging/subsystem.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { AudioMonitor } from "./audio.js";
import { VoiceManager, type VoiceManagerOptions } from "./manager.js";

// ── Constants ────────────────────────────────────────────────────────────────

/** Maximum audio buffer size per user (10 MB). */
const MAX_AUDIO_BUFFER = 10 * 1024 * 1024;

// ── Types ────────────────────────────────────────────────────────────────────

export interface VoiceOrchestratorOptions {
  /** The voice config from the discord channel config. */
  voiceConfig: DiscordVoiceConfig;
  /** Options forwarded to VoiceManager construction. */
  managerOptions: VoiceManagerOptions;
}

interface GuildVoiceState {
  /** The VoiceManager instance for this guild. */
  manager: VoiceManager;
  /** Active AudioMonitors keyed by userId. */
  monitors: Map<string, AudioMonitor>;
  /** The channel ID the bot is connected to. */
  channelId?: string;
}

// ── Orchestrator ─────────────────────────────────────────────────────────────

export class VoiceOrchestrator {
  private readonly log: SubsystemLogger;
  private readonly voiceConfig: DiscordVoiceConfig;
  private readonly managerOptions: VoiceManagerOptions;

  /** Per-guild voice state. */
  private readonly guilds = new Map<string, GuildVoiceState>();

  constructor(opts: VoiceOrchestratorOptions) {
    this.log = createSubsystemLogger("discord:voice:orchestrator");
    this.voiceConfig = opts.voiceConfig;
    this.managerOptions = opts.managerOptions;
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  /**
   * Initialize voice for a guild.
   *
   * Creates a VoiceManager, wires speaking events to AudioMonitors,
   * and joins the specified (or configured default) channel.
   */
  async start(guildId: string, channelId?: string): Promise<void> {
    if (!this.voiceConfig.enabled) {
      this.log.warn(`Voice is disabled in config; ignoring start for guild ${guildId}`);
      return;
    }

    // Tear down any existing state for this guild
    if (this.guilds.has(guildId)) {
      this.log.info(`Restarting voice for guild ${guildId}`);
      this.stop(guildId);
    }

    const manager = new VoiceManager(this.managerOptions);
    const state: GuildVoiceState = {
      manager,
      monitors: new Map(),
      channelId: channelId ?? this.voiceConfig.channelId,
    };

    this.guilds.set(guildId, state);

    // ── Wire speaking events ─────────────────────────────────────────────

    manager.on("speakingStart", (userId: string) => {
      this.log.debug(`[${guildId}] Speaking started: ${userId}`);
      // AudioMonitor creation happens in "userStream" since we need the decoded stream
    });

    manager.on("speakingEnd", (userId: string) => {
      this.log.debug(`[${guildId}] Speaking ended: ${userId}`);
      // The AudioMonitor's internal "speakingStopped" event handles buffer collection.
      // The actual handoff to transcription happens in the onData callback below.
    });

    manager.on("userStream", (userId: string, decodedStream: NodeJS.ReadableStream) => {
      if (state.monitors.has(userId)) {
        this.log.debug(`[${guildId}] Already monitoring user ${userId}, skipping duplicate stream`);
        return;
      }

      this.log.debug(`[${guildId}] Setting up AudioMonitor for user ${userId}`);

      const monitor = new AudioMonitor(
        decodedStream as import("node:stream").Readable,
        MAX_AUDIO_BUFFER,
        {
          onStart: () => {
            this.log.debug(`[${guildId}] AudioMonitor: speech start for ${userId}`);
          },
          onData: (pcmBuffer: Buffer) => {
            this.handleSpeechBuffer(guildId, userId, pcmBuffer);
          },
        },
      );

      state.monitors.set(userId, monitor);
    });

    // ── Join channel ─────────────────────────────────────────────────────

    const targetChannel = channelId ?? this.voiceConfig.channelId;
    if (targetChannel) {
      try {
        await manager.joinChannel(targetChannel, guildId);
        state.channelId = targetChannel;
        this.log.info(`[${guildId}] Joined voice channel ${targetChannel}`);
      } catch (err) {
        this.log.error(
          `[${guildId}] Failed to join channel ${targetChannel}: ${err instanceof Error ? err.message : String(err)}`,
        );
        throw err;
      }
    } else {
      this.log.warn(`[${guildId}] No channel specified and no default configured`);
    }
  }

  /**
   * Tear down voice for a guild — leave channel, destroy monitors, cleanup manager.
   */
  stop(guildId: string): void {
    const state = this.guilds.get(guildId);
    if (!state) {
      this.log.debug(`No voice state to stop for guild ${guildId}`);
      return;
    }

    // Stop all audio monitors
    for (const [userId, monitor] of Array.from(state.monitors.entries())) {
      this.log.debug(`[${guildId}] Stopping monitor for user ${userId}`);
      monitor.stop();
    }
    state.monitors.clear();

    // Destroy the voice manager (leaves channel + cleans up connections)
    state.manager.destroy();

    this.guilds.delete(guildId);
    this.log.info(`[${guildId}] Voice orchestrator stopped`);
  }

  /**
   * Auto-join logic for startup. If `voice.autoJoin` is true and a
   * `voice.channelId` is configured, join that channel automatically.
   */
  async autoJoin(guildId: string): Promise<void> {
    if (!this.voiceConfig.enabled) {
      return;
    }
    if (!this.voiceConfig.autoJoin) {
      return;
    }

    const channelId = this.voiceConfig.channelId;
    if (!channelId) {
      this.log.warn(`[${guildId}] autoJoin is true but no channelId configured`);
      return;
    }

    this.log.info(`[${guildId}] Auto-joining voice channel ${channelId}`);
    await this.start(guildId, channelId);
  }

  // ── Pipeline Handlers ────────────────────────────────────────────────────

  /**
   * Handle a completed speech buffer from a user.
   *
   * This is where the audio buffer gets handed off to the transcription
   * pipeline, and eventually the transcription result gets injected as an
   * inbound message to the OpenClaw session.
   */
  private handleSpeechBuffer(guildId: string, userId: string, pcmBuffer: Buffer): void {
    if (pcmBuffer.length === 0) {
      this.log.debug(`[${guildId}] Empty speech buffer from ${userId}, skipping`);
      return;
    }

    const durationMs = Math.round((pcmBuffer.length / (48000 * 2)) * 1000); // 48kHz, 16-bit mono
    this.log.info(
      `[${guildId}] Speech buffer from ${userId}: ${pcmBuffer.length} bytes (~${durationMs}ms)`,
    );

    // TODO (WP4): Hand pcmBuffer to transcription pipeline
    // const wav = convertPcmToWav(pcmBuffer, 48000);
    // const transcription = await transcribe(wav, { model: this.voiceConfig.sttModel });
    // this.handleTranscription(guildId, userId, transcription);
  }

  /**
   * Handle a transcription result from a user's speech.
   *
   * Injects the transcribed text as an inbound message to the OpenClaw
   * session pipeline, as if the user had typed it.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  private handleTranscription(_guildId: string, _userId: string, _text: string): void {
    // TODO (WP4): Inject transcription as inbound message to session pipeline
    // - Resolve user identity (Discord userId → sender info)
    // - Build inbound context similar to how monitor.ts builds it for text messages
    // - Dispatch through the reply pipeline
    // - On agent response, call handleAgentResponse() to TTS + play back
    this.log.debug(`[${_guildId}] Transcription from ${_userId}: "${_text}"`);
  }

  /**
   * Handle an agent response that should be played back via TTS.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  private handleAgentResponse(_guildId: string, _text: string): void {
    // TODO (WP4): TTS playback through voice connection
    // const audioStream = await ttsGenerate(text, { model: this.voiceConfig.ttsModel });
    // const connection = state.manager.getConnection(guildId);
    // if (connection) playAudioStream(connection, audioStream);
    this.log.debug(`[${_guildId}] Agent response for TTS: "${_text}"`);
  }

  // ── Accessors ────────────────────────────────────────────────────────────

  /**
   * Get the VoiceManager for a specific guild (if active).
   */
  getManager(guildId: string): VoiceManager | undefined {
    return this.guilds.get(guildId)?.manager;
  }

  /**
   * Check if voice is active for a guild.
   */
  isActive(guildId: string): boolean {
    return this.guilds.has(guildId);
  }

  /**
   * Destroy all guild voice states. Call on shutdown.
   */
  destroy(): void {
    for (const guildId of Array.from(this.guilds.keys())) {
      this.stop(guildId);
    }
    this.log.info("VoiceOrchestrator destroyed");
  }
}
