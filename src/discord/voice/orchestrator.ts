/**
 * VoiceOrchestrator — wires VoiceManager events to the transcription/playback pipeline.
 *
 * Coordinates the full voice flow:
 *   speakingStart → AudioMonitor recording
 *   speakingEnd   → buffer → transcription
 *   transcription  → filler phrase (immediate) + inbound message to session pipeline
 *   agent response → sentence-level streaming TTS playback (with text cleanup)
 */

import type { MsgContext } from "../../auto-reply/templating.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import type { OpenClawConfig } from "../../config/config.js";
import type { DiscordVoiceConfig } from "../../config/types.discord.js";
import type { SubsystemLogger } from "../../logging/subsystem.js";
import type { RuntimeEnv } from "../../runtime.js";
import { dispatchInboundMessage } from "../../auto-reply/dispatch.js";
import { formatInboundEnvelope, resolveEnvelopeFormatOptions } from "../../auto-reply/envelope.js";
import { finalizeInboundContext } from "../../auto-reply/reply/inbound-context.js";
import { createReplyDispatcher } from "../../auto-reply/reply/reply-dispatcher.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { buildAgentSessionKey } from "../../routing/resolve-route.js";
import { AudioMonitor } from "./audio.js";
import { FillerManager } from "./fillers.js";
import { VoiceManager, type VoiceManagerOptions } from "./manager.js";
import { VoicePlayback } from "./playback.js";
import { SentenceStreamer } from "./sentence-streamer.js";
import { cleanForVoice } from "./text-cleanup.js";
import { VoiceTranscriber, type TranscriptionEvent } from "./transcribe.js";

// ── Constants ────────────────────────────────────────────────────────────────

/** Maximum audio buffer size per user (10 MB). */
const MAX_AUDIO_BUFFER = 10 * 1024 * 1024;

/** Default agent ID when not configured. */
const DEFAULT_AGENT_ID = "main";

/** Voice-specific system prompt injected into BodyForAgent. */
const VOICE_SYSTEM_HINT =
  "[Voice channel — respond conversationally in 1-3 sentences. No emojis, no markdown, no code blocks, no URLs. Speak naturally.]";

// ── Types ────────────────────────────────────────────────────────────────────

export interface VoiceOrchestratorOptions {
  /** The voice config from the discord channel config. */
  voiceConfig: DiscordVoiceConfig;
  /** Options forwarded to VoiceManager construction. */
  managerOptions: VoiceManagerOptions;
  /** OpenClaw config for dispatch pipeline. */
  cfg: OpenClawConfig;
  /** Runtime environment. */
  runtime: RuntimeEnv;
  /** Discord account ID. */
  accountId: string;
  /** Bot user ID. */
  botUserId?: string;
  /** Agent ID for session routing. */
  agentId?: string;
}

interface GuildVoiceState {
  /** The VoiceManager instance for this guild. */
  manager: VoiceManager;
  /** The VoiceTranscriber instance. */
  transcriber: VoiceTranscriber;
  /** The VoicePlayback instance. */
  playback: VoicePlayback;
  /** The FillerManager instance. */
  fillers: FillerManager;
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
  private readonly cfg: OpenClawConfig;
  private readonly runtime: RuntimeEnv;
  private readonly accountId: string;
  private readonly botUserId: string | undefined;
  private readonly agentId: string;

  /** Per-guild voice state. */
  private readonly guilds = new Map<string, GuildVoiceState>();

  constructor(opts: VoiceOrchestratorOptions) {
    this.log = createSubsystemLogger("discord:voice:orchestrator");
    this.voiceConfig = opts.voiceConfig;
    this.managerOptions = opts.managerOptions;
    this.cfg = opts.cfg;
    this.runtime = opts.runtime;
    this.accountId = opts.accountId;
    this.botUserId = opts.botUserId;
    this.agentId = opts.agentId ?? DEFAULT_AGENT_ID;
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  /**
   * Initialize voice for a guild.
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

    const transcriber = new VoiceTranscriber({
      apiKey: process.env.OPENAI_API_KEY,
      language: this.voiceConfig.language,
    });

    const playback = new VoicePlayback({
      voice: this.voiceConfig.ttsVoice,
    });

    const fillers = new FillerManager({
      voice: this.voiceConfig.ttsVoice,
    });

    const state: GuildVoiceState = {
      manager,
      transcriber,
      playback,
      fillers,
      monitors: new Map(),
      channelId: channelId ?? this.voiceConfig.channelId,
    };

    this.guilds.set(guildId, state);

    // Pre-generate filler clips (fire and forget — don't block channel join)
    void fillers.warmup().catch((err) => {
      this.log.warn(
        `[${guildId}] Filler warmup failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });

    // ── Wire transcription events → session pipeline ─────────────────────

    transcriber.on("transcription", (event: TranscriptionEvent) => {
      this.handleTranscription(guildId, event.userId, event.text).catch((err) => {
        this.log.error(
          `Transcription dispatch failed for ${event.userId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    });

    // ── Wire speaking events ─────────────────────────────────────────────

    manager.on("speakingStart", (userId: string) => {
      this.log.debug(`[${guildId}] Speaking started: ${userId}`);
      state.playback.handleSpeakingStart(userId);
      transcriber.handleSpeakingStart(userId);
    });

    manager.on("speakingEnd", (userId: string) => {
      this.log.debug(`[${guildId}] Speaking ended: ${userId}`);
      transcriber.handleSpeakingEnd(userId);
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
            transcriber.handleSpeakingStart(userId);
          },
          onData: (pcmBuffer: Buffer) => {
            transcriber.handleAudioData(userId, pcmBuffer);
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
   * Tear down voice for a guild.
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

    // Destroy transcriber and playback
    state.transcriber.destroy();
    state.playback.stop();

    // Destroy the voice manager (leaves channel + cleans up connections)
    state.manager.destroy();

    this.guilds.delete(guildId);
    this.log.info(`[${guildId}] Voice orchestrator stopped`);
  }

  /**
   * Auto-join logic for startup.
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

  // ── Pipeline ─────────────────────────────────────────────────────────────

  /**
   * Handle a transcription result — play filler immediately, inject into
   * OpenClaw session pipeline, then stream the agent's response sentence-by-
   * sentence via TTS.
   */
  private async handleTranscription(guildId: string, userId: string, text: string): Promise<void> {
    const state = this.guilds.get(guildId);
    if (!state) {
      return;
    }

    this.log.info(`[${guildId}] Transcription from ${userId}: "${text}"`);

    // Skip bot's own audio or empty transcriptions
    if (userId === this.botUserId) {
      return;
    }
    if (!text.trim()) {
      return;
    }

    const connection = state.manager.getConnection(guildId);
    if (!connection) {
      this.log.warn(`[${guildId}] No voice connection for response`);
      return;
    }

    // ── IMMEDIATE: Play filler phrase while LLM runs ─────────────────────

    const fillerClip = state.fillers.selectFiller(text);
    if (fillerClip) {
      this.log.debug(`[${guildId}] Playing filler clip`);
      void state.playback.playBuffer(fillerClip, connection).catch((err) => {
        this.log.debug(
          `[${guildId}] Filler playback ended: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }

    // ── Build inbound context ────────────────────────────────────────────

    const channelId = state.channelId ?? "unknown";
    const fromLabel = `Discord Voice #${channelId}`;
    const envelopeOptions = resolveEnvelopeFormatOptions(this.cfg);

    const combinedBody = formatInboundEnvelope({
      channel: "Discord Voice",
      from: fromLabel,
      body: text,
      timestamp: Date.now(),
      chatType: "channel",
      senderLabel: userId,
      envelope: envelopeOptions,
    });

    const sessionKey = buildAgentSessionKey({
      agentId: this.agentId,
      channel: "discord",
      accountId: this.accountId,
      peer: { kind: "channel", id: channelId },
    });

    const ctx: MsgContext = {
      Body: combinedBody,
      BodyForAgent: `${VOICE_SYSTEM_HINT}\n\nUser said: ${text}`,
      RawBody: text,
      CommandBody: text,
      From: `discord:voice:${userId}`,
      To: `channel:${channelId}`,
      SessionKey: sessionKey,
      AccountId: this.accountId,
      ChatType: "channel",
      ConversationLabel: fromLabel,
      SenderName: userId,
      SenderId: userId,
      Provider: "discord",
      Surface: "discord-voice",
      WasMentioned: true, // Voice is always directed at the bot
      Timestamp: Date.now(),
      OriginatingChannel: "discord",
      OriginatingTo: `channel:${channelId}`,
    };

    const finalized = finalizeInboundContext(ctx);

    // ── Sentence-level streaming: TTS each sentence as it arrives ────────

    let enqueueChain = Promise.resolve();
    const streamingTasks: Promise<void>[] = [];
    let firstSentence = true;

    const streamer = new SentenceStreamer((sentence) => {
      // Clean the sentence for voice before TTS
      const cleaned = cleanForVoice(sentence);
      if (!cleaned) {
        return;
      }

      const ttsTask: Promise<void> = state.playback
        .generateTtsBuffer(cleaned)
        .then((audioBuffer) => {
          if (!audioBuffer) {
            return;
          }

          // Stop filler playback before the first real sentence
          if (firstSentence) {
            firstSentence = false;
            state.playback.clearQueue();
          }

          enqueueChain = enqueueChain
            .then(() => state.playback.queueBuffer(audioBuffer, connection))
            .catch((err) => {
              this.log.error(
                `[${guildId}] Failed to queue sentence audio: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            });
          return enqueueChain;
        })
        .catch((err) => {
          this.log.error(
            `[${guildId}] Sentence TTS generation failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });

      streamingTasks.push(ttsTask);
    });

    const dispatcher = createReplyDispatcher({
      deliver: async (payload: ReplyPayload) => {
        if (payload.text?.trim()) {
          streamer.push(payload.text);
        }
      },
      onError: (err, info) => {
        this.log.error(`Voice reply dispatch error (${info.kind}): ${String(err)}`);
      },
    });

    try {
      await dispatchInboundMessage({
        ctx: finalized,
        cfg: this.cfg,
        dispatcher,
      });
    } catch (err) {
      state.playback.stop();
      this.log.error(
        `Failed to dispatch voice message: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    // Flush any remaining buffered text as the final sentence
    streamer.flush();

    // Wait for all TTS generation + queued playback to finish
    await Promise.allSettled(streamingTasks);
    await enqueueChain.catch(() => undefined);
  }

  // ── Accessors ────────────────────────────────────────────────────────────

  getManager(guildId: string): VoiceManager | undefined {
    return this.guilds.get(guildId)?.manager;
  }

  isActive(guildId: string): boolean {
    return this.guilds.has(guildId);
  }

  destroy(): void {
    for (const guildId of Array.from(this.guilds.keys())) {
      this.stop(guildId);
    }
    this.log.info("VoiceOrchestrator destroyed");
  }
}
