/**
 * Voice playback — queue-based audio playback through Discord voice connections.
 *
 * Supports sentence-level streaming by accepting audio buffers that are queued
 * for sequential playback with automatic transitions on Idle.
 */

import {
  AudioPlayerStatus,
  createAudioPlayer,
  createAudioResource,
  type AudioPlayer,
  type VoiceConnection,
} from "@discordjs/voice";
import { EdgeTTS } from "node-edge-tts";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("discord:voice:playback");

export interface VoicePlaybackOptions {
  /** Edge TTS voice name. Default: "en-US-JennyNeural". */
  voice?: string;
  /** Speech rate adjustment (e.g. "+10%", "-5%"). Default: "+0%". */
  rate?: string;
  /** Speech pitch adjustment (e.g. "+5Hz", "-2Hz"). Default: "+0Hz". */
  pitch?: string;
  /** Volume adjustment (e.g. "+10%"). Default: "+0%". */
  volume?: string;
}

interface QueueItem {
  buffer: Buffer;
  connection: VoiceConnection;
  resolve: () => void;
  reject: (error: Error) => void;
}

export class VoicePlayback {
  private readonly voice: string;
  private readonly rate: string;
  private readonly pitch: string;
  private readonly volume: string;

  private player: AudioPlayer | null = null;
  private currentConnection: VoiceConnection | null = null;
  private playing = false;
  private destroyed = false;

  private readonly queue: QueueItem[] = [];
  private queueRunner: Promise<void> | null = null;
  private stopRequested = false;

  constructor(options: VoicePlaybackOptions = {}) {
    this.voice = options.voice ?? "en-US-JennyNeural";
    this.rate = options.rate ?? "+0%";
    this.pitch = options.pitch ?? "+0Hz";
    this.volume = options.volume ?? "+0%";
  }

  // ── Public API ───────────────────────────────────────────────────────────

  /**
   * Convert text to speech and play it through the voice connection.
   * Clears any existing queue first.
   */
  async play(text: string, connection: VoiceConnection): Promise<void> {
    if (!text || text.trim().length === 0 || this.destroyed) {
      return;
    }

    this.clearQueue();

    const buffer = await this.generateTtsBuffer(text);
    if (!buffer) {
      return;
    }

    await this.queueBuffer(buffer, connection);
  }

  /**
   * Play a pre-generated audio buffer immediately (e.g. filler clips).
   * Clears any existing queue first.
   */
  async playBuffer(buffer: Buffer, connection: VoiceConnection): Promise<void> {
    if (this.destroyed || buffer.length === 0) {
      return;
    }

    this.clearQueue();
    await this.queueBuffer(buffer, connection);
  }

  /**
   * Queue an audio buffer for sequential playback (used by sentence streaming).
   * Does NOT clear the queue — buffers play in order.
   */
  async queueBuffer(buffer: Buffer, connection: VoiceConnection): Promise<void> {
    if (this.destroyed || buffer.length === 0) {
      return;
    }

    const queued = new Promise<void>((resolve, reject) => {
      this.queue.push({ buffer, connection, resolve, reject });
    });

    this.ensureQueueRunner();

    await queued;
  }

  /**
   * Interrupt current playback and clear all queued buffers.
   */
  clearQueue(): void {
    const clearError = new Error("Playback queue cleared");

    for (const item of this.queue.splice(0)) {
      item.reject(clearError);
    }

    if (this.player && this.playing) {
      this.stopRequested = true;
      this.player.stop(true);
    }

    this.playing = false;
    this.currentConnection = null;
  }

  /**
   * Stop current playback immediately (interrupt).
   */
  stop(): void {
    this.clearQueue();
    log.debug("Playback stopped (interrupted)");
  }

  /**
   * Handle a user starting to speak — interrupts playback if active.
   */
  handleSpeakingStart(_userId: string): void {
    if (this.playing || this.queue.length > 0) {
      log.info("User started speaking, interrupting playback");
      this.clearQueue();
    }
  }

  /**
   * Whether the bot is currently playing audio.
   */
  isPlaying(): boolean {
    return this.playing;
  }

  /**
   * Clean up all resources. Call on shutdown.
   */
  destroy(): void {
    this.destroyed = true;
    this.clearQueue();

    if (this.player) {
      this.player.stop(true);
      this.player = null;
    }

    log.info("VoicePlayback destroyed");
  }

  // ── Internal ─────────────────────────────────────────────────────────────

  private async runQueue(): Promise<void> {
    while (!this.destroyed && this.queue.length > 0) {
      const item = this.queue.shift();
      if (!item) {
        continue;
      }

      try {
        await this.playAudioBuffer(item.buffer, item.connection);
        item.resolve();
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        item.reject(err);
      }
    }
  }

  private ensureQueueRunner(): void {
    if (this.queueRunner) {
      return;
    }

    this.queueRunner = this.runQueue().finally(() => {
      this.queueRunner = null;
      if (this.queue.length > 0 && !this.destroyed) {
        this.ensureQueueRunner();
      }
    });
  }

  private async playAudioBuffer(buffer: Buffer, connection: VoiceConnection): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      try {
        const player = this.getOrCreatePlayer();
        const stream = Readable.from(buffer);
        const resource = createAudioResource(stream, { inlineVolume: false });

        const subscription = connection.subscribe(player);
        this.currentConnection = connection;
        this.playing = true;

        const onStateChange = (
          _oldState: { status: AudioPlayerStatus },
          newState: { status: AudioPlayerStatus },
        ) => {
          if (newState.status !== AudioPlayerStatus.Idle) {
            return;
          }

          cleanup();

          if (this.stopRequested) {
            this.stopRequested = false;
            reject(new Error("Playback interrupted"));
            return;
          }

          resolve();
        };

        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };

        const cleanup = () => {
          this.playing = false;
          this.currentConnection = null;
          player.removeListener("stateChange", onStateChange);
          player.removeListener("error", onError);

          if (subscription) {
            subscription.unsubscribe();
          }

          stream.destroy();
        };

        player.on("stateChange", onStateChange);
        player.on("error", onError);
        player.play(resource);
      } catch (error) {
        this.playing = false;
        this.currentConnection = null;
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private getOrCreatePlayer(): AudioPlayer {
    if (this.player) {
      return this.player;
    }

    this.player = createAudioPlayer();
    this.player.on("error", (error) => {
      log.error(`AudioPlayer error: ${error.message}`);
      this.playing = false;
      this.currentConnection = null;
    });

    return this.player;
  }

  /**
   * Generate Edge TTS audio and return as an in-memory buffer.
   */
  async generateTtsBuffer(text: string): Promise<Buffer | null> {
    const tempDir = await mkdtemp(join(tmpdir(), "openclaw-tts-"));
    const audioPath = join(tempDir, "tts-output.mp3");

    try {
      const tts = new EdgeTTS({
        voice: this.voice,
        rate: this.rate,
        pitch: this.pitch,
        volume: this.volume,
      });

      await tts.ttsPromise(text, audioPath);
      return await readFile(audioPath);
    } catch (error) {
      log.error(
        `Edge TTS generation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {
        // Best effort temp cleanup.
      });
    }
  }
}
