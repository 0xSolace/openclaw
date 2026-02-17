/**
 * Voice playback — text-to-speech via Edge TTS, played through Discord voice connections.
 *
 * Uses node-edge-tts for speech synthesis and @discordjs/voice AudioPlayer for playback.
 * Supports interrupt detection — stops playback when a user starts speaking.
 */

import {
  AudioPlayerStatus,
  createAudioPlayer,
  createAudioResource,
  type AudioPlayer,
  type VoiceConnection,
} from "@discordjs/voice";
import { EdgeTTS } from "node-edge-tts";
import { createReadStream } from "node:fs";
import { unlink, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("discord:voice:playback");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// VoicePlayback
// ---------------------------------------------------------------------------

export class VoicePlayback {
  private readonly voice: string;
  private readonly rate: string;
  private readonly pitch: string;
  private readonly volume: string;

  private player: AudioPlayer | null = null;
  private currentConnection: VoiceConnection | null = null;
  private playing = false;
  private destroyed = false;

  /** Paths of temporary audio files to clean up. */
  private tempFiles: string[] = [];

  constructor(options: VoicePlaybackOptions = {}) {
    this.voice = options.voice ?? "en-US-JennyNeural";
    this.rate = options.rate ?? "+0%";
    this.pitch = options.pitch ?? "+0Hz";
    this.volume = options.volume ?? "+0%";
  }

  // ── Public API ───────────────────────────────────────────────────────────

  /**
   * Convert text to speech and play it through the voice connection.
   * Prefers streaming TTS to avoid file I/O; falls back to file-based on failure.
   *
   * @param text The text to speak.
   * @param connection The Discord voice connection to play audio through.
   * @returns Promise that resolves when playback finishes or is interrupted.
   */
  async play(text: string, connection: VoiceConnection): Promise<void> {
    if (this.destroyed) {
      return;
    }

    // Stop any current playback
    this.stop();

    if (!text || text.trim().length === 0) {
      log.debug("Empty text, skipping playback");
      return;
    }

    log.info(`Starting TTS playback: "${text.slice(0, 80)}${text.length > 80 ? "..." : ""}"`);

    try {
      // Prefer streaming TTS to avoid temp file I/O.
      await this.playStreaming(text, connection);
    } catch (error) {
      log.warn(
        `Streaming playback failed, falling back to file playback: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );

      let audioPath: string | null = null;
      try {
        audioPath = await this.generateTtsAudio(text);
        if (!audioPath) {
          log.warn("TTS generation failed, skipping playback");
          return;
        }
        await this.playAudioFile(audioPath, connection);
      } catch (fallbackError) {
        log.error(
          `Playback error: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`,
        );
      } finally {
        if (audioPath) {
          this.cleanupTempFile(audioPath);
        }
      }
    }
  }

  /**
   * Play a pre-generated audio buffer through the voice connection.
   *
   * @param buffer Audio bytes (mp3) to play.
   * @param connection The Discord voice connection to play audio through.
   * @returns Promise that resolves when playback finishes or is interrupted.
   */
  async playBuffer(buffer: Buffer, connection: VoiceConnection): Promise<void> {
    if (this.destroyed) {
      return;
    }

    // Stop any current playback
    this.stop();

    if (buffer.length === 0) {
      log.debug("Empty buffer, skipping playback");
      return;
    }

    try {
      const stream = Readable.from(buffer);
      await this.playAudioStream(stream, connection);
    } catch (error) {
      log.error(`Buffer playback error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Stream TTS audio directly into Discord playback without writing temp files.
   */
  async playStreaming(text: string, connection: VoiceConnection): Promise<void> {
    const tts = new EdgeTTS({
      voice: this.voice,
      rate: this.rate,
      pitch: this.pitch,
      volume: this.volume,
    });

    const maybeStreamingTts = tts as EdgeTTS & {
      toStream?: (input: string) => Promise<{ audio: Readable }>;
    };

    if (typeof maybeStreamingTts.toStream !== "function") {
      throw new Error("node-edge-tts streaming API (toStream) is not available");
    }

    const { audio } = await maybeStreamingTts.toStream(text);
    await this.playAudioStream(audio, connection);
  }

  /**
   * Stop current playback immediately (interrupt).
   */
  stop(): void {
    if (this.player) {
      this.player.stop(true);
      log.debug("Playback stopped (interrupted)");
    }
    this.playing = false;
    this.currentConnection = null;
  }

  /**
   * Handle a user starting to speak — interrupts playback if active.
   * Wire this to VoiceManager's "speakingStart" event.
   */
  handleSpeakingStart(_userId: string): void {
    if (this.playing) {
      log.info(`User started speaking, interrupting playback`);
      this.stop();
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
    this.stop();

    if (this.player) {
      this.player.stop(true);
      this.player = null;
    }

    // Clean up any remaining temp files
    for (const file of this.tempFiles) {
      this.cleanupTempFile(file);
    }
    this.tempFiles = [];

    log.info("VoicePlayback destroyed");
  }

  // ── Internal ─────────────────────────────────────────────────────────────

  /**
   * Generate TTS audio using Edge TTS and write to a temp file.
   *
   * @returns Path to the generated audio file, or null on failure.
   */
  private async generateTtsAudio(text: string): Promise<string | null> {
    try {
      const tts = new EdgeTTS({
        voice: this.voice,
        rate: this.rate,
        pitch: this.pitch,
        volume: this.volume,
      });

      // Create temp directory and file path
      const tempDir = await mkdtemp(join(tmpdir(), "openclaw-tts-"));
      const audioPath = join(tempDir, "tts-output.mp3");

      this.tempFiles.push(audioPath);

      await tts.ttsPromise(text, audioPath);

      log.debug(`TTS audio generated: ${audioPath}`);
      return audioPath;
    } catch (error) {
      log.error(
        `Edge TTS generation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /**
   * Play an audio file through the voice connection using @discordjs/voice.
   */
  private async playAudioFile(audioPath: string, connection: VoiceConnection): Promise<void> {
    const stream = createReadStream(audioPath);
    await this.playAudioStream(stream, connection, () => stream.destroy());
  }

  /**
   * Play an audio stream through the voice connection using @discordjs/voice.
   */
  private async playAudioStream(
    stream: Readable | NodeJS.ReadableStream,
    connection: VoiceConnection,
    onCleanup?: () => void,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      try {
        // Create or reuse audio player
        if (!this.player) {
          this.player = createAudioPlayer();

          this.player.on("error", (error) => {
            log.error(`AudioPlayer error: ${error.message}`);
            this.playing = false;
            this.currentConnection = null;
          });
        }

        // Create audio resource from the provided stream
        const resource = createAudioResource(stream, {
          inlineVolume: false,
        });

        // Subscribe the connection to the player
        const subscription = connection.subscribe(this.player);
        this.currentConnection = connection;
        this.playing = true;

        // Handle state changes
        const onStateChange = (
          _oldState: { status: AudioPlayerStatus },
          newState: { status: AudioPlayerStatus },
        ) => {
          if (newState.status === AudioPlayerStatus.Idle) {
            cleanup();
            resolve();
          }
        };

        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };

        const cleanup = () => {
          this.playing = false;
          this.currentConnection = null;
          this.player?.removeListener("stateChange", onStateChange);
          this.player?.removeListener("error", onError);

          // Unsubscribe after playback
          if (subscription) {
            subscription.unsubscribe();
          }

          if (onCleanup) {
            onCleanup();
          } else if ("destroy" in stream && typeof stream.destroy === "function") {
            stream.destroy();
          }
        };

        this.player.on("stateChange", onStateChange);
        this.player.on("error", onError);

        // Start playback
        this.player.play(resource);
        log.debug("AudioPlayer started playback");
      } catch (error) {
        this.playing = false;
        this.currentConnection = null;
        reject(error);
      }
    });
  }

  /**
   * Remove a temporary audio file (best-effort, non-blocking).
   */
  private cleanupTempFile(filePath: string): void {
    const idx = this.tempFiles.indexOf(filePath);
    if (idx >= 0) {
      this.tempFiles.splice(idx, 1);
    }

    unlink(filePath).catch((err) => {
      log.debug(
        `Failed to clean up temp file ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });

    // Also try to remove the parent temp directory
    const parentDir = filePath.substring(0, filePath.lastIndexOf("/"));
    if (parentDir.includes("openclaw-tts-")) {
      void import("node:fs/promises").then(({ rmdir }) =>
        rmdir(parentDir).catch(() => {
          // ignore — directory may not be empty yet
        }),
      );
    }
  }
}
