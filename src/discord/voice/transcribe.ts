/**
 * Voice transcription — converts PCM audio from AudioMonitor to text via OpenAI Whisper.
 *
 * Collects audio buffers per-user, debounces on silence (1.5s), converts to WAV,
 * and sends to Whisper API for speech-to-text.
 */

import { EventEmitter } from "node:events";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { convertPcmToWav } from "./audio.js";

const log = createSubsystemLogger("discord:voice:transcribe");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TranscriptionEvent {
  userId: string;
  text: string;
  timestamp: number;
}

export interface VoiceTranscriberOptions {
  /** OpenAI API key. Defaults to process.env.OPENAI_API_KEY. */
  apiKey?: string;
  /** Silence duration in ms before triggering transcription. Default 1500. */
  silenceThresholdMs?: number;
  /** Sample rate of incoming PCM audio. Default 48000 (Discord standard). */
  sampleRate?: number;
  /** Minimum audio duration in ms to bother transcribing. Default 500. */
  minAudioDurationMs?: number;
  /** Whisper language hint (ISO 639-1). Optional. */
  language?: string;
}

// ---------------------------------------------------------------------------
// Per-user audio accumulator
// ---------------------------------------------------------------------------

interface UserAudioState {
  /** Accumulated PCM chunks since last speaking start. */
  buffers: Buffer[];
  /** Total byte length of accumulated buffers. */
  totalBytes: number;
  /** Timer handle for silence debounce. */
  silenceTimer: ReturnType<typeof setTimeout> | null;
  /** Whether the user is currently speaking. */
  speaking: boolean;
}

// ---------------------------------------------------------------------------
// VoiceTranscriber
// ---------------------------------------------------------------------------

export interface VoiceTranscriberEvents {
  transcription: [event: TranscriptionEvent];
}

export class VoiceTranscriber extends EventEmitter {
  private readonly apiKey: string;
  private readonly silenceThresholdMs: number;
  private readonly sampleRate: number;
  private readonly minAudioDurationMs: number;
  private readonly language: string | undefined;
  private readonly users = new Map<string, UserAudioState>();
  private destroyed = false;

  constructor(options: VoiceTranscriberOptions = {}) {
    super();

    const key = options.apiKey ?? process.env.OPENAI_API_KEY;
    if (!key) {
      throw new Error(
        "VoiceTranscriber requires an OpenAI API key (pass apiKey or set OPENAI_API_KEY)",
      );
    }

    this.apiKey = key;
    this.silenceThresholdMs = options.silenceThresholdMs ?? 1500;
    this.sampleRate = options.sampleRate ?? 48_000;
    this.minAudioDurationMs = options.minAudioDurationMs ?? 500;
    this.language = options.language;
  }

  // ── Public API ───────────────────────────────────────────────────────────

  /**
   * Notify the transcriber that a user started speaking.
   * Resets the user's audio buffer to begin a fresh utterance.
   */
  handleSpeakingStart(userId: string): void {
    if (this.destroyed) {
      return;
    }

    let state = this.users.get(userId);
    if (!state) {
      state = {
        buffers: [],
        totalBytes: 0,
        silenceTimer: null,
        speaking: false,
      };
      this.users.set(userId, state);
    }

    // Clear any pending silence timer
    if (state.silenceTimer) {
      clearTimeout(state.silenceTimer);
      state.silenceTimer = null;
    }

    // Reset buffers for the new utterance
    state.buffers = [];
    state.totalBytes = 0;
    state.speaking = true;

    log.debug(`Speaking start for user ${userId}`);
  }

  /**
   * Feed PCM audio data for a user. Called from AudioMonitor's onData callback.
   *
   * This should be called with complete utterance buffers (after speaking stops)
   * OR incrementally during speech — the silence debounce handles both patterns.
   */
  handleAudioData(userId: string, pcmBuffer: Buffer): void {
    if (this.destroyed) {
      return;
    }
    if (pcmBuffer.length === 0) {
      return;
    }

    let state = this.users.get(userId);
    if (!state) {
      state = {
        buffers: [],
        totalBytes: 0,
        silenceTimer: null,
        speaking: false,
      };
      this.users.set(userId, state);
    }

    state.buffers.push(pcmBuffer);
    state.totalBytes += pcmBuffer.length;

    // Reset the silence debounce timer
    if (state.silenceTimer) {
      clearTimeout(state.silenceTimer);
    }

    state.silenceTimer = setTimeout(() => {
      state.speaking = false;
      this.processUtterance(userId).catch((err) => {
        log.error(
          `Failed to process utterance for user ${userId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, this.silenceThresholdMs);
  }

  /**
   * Notify the transcriber that a user stopped speaking.
   * Starts the silence debounce timer; if no new audio arrives within
   * `silenceThresholdMs`, the accumulated audio is transcribed.
   */
  handleSpeakingEnd(userId: string): void {
    if (this.destroyed) {
      return;
    }

    const state = this.users.get(userId);
    if (!state) {
      return;
    }

    state.speaking = false;

    // If we already have audio buffered, start the silence timer
    if (state.totalBytes > 0 && !state.silenceTimer) {
      state.silenceTimer = setTimeout(() => {
        this.processUtterance(userId).catch((err) => {
          log.error(
            `Failed to process utterance for user ${userId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }, this.silenceThresholdMs);
    }
  }

  /**
   * Clean up a specific user's state.
   */
  removeUser(userId: string): void {
    const state = this.users.get(userId);
    if (state?.silenceTimer) {
      clearTimeout(state.silenceTimer);
    }
    this.users.delete(userId);
  }

  /**
   * Destroy the transcriber, cleaning up all state.
   */
  destroy(): void {
    this.destroyed = true;
    for (const [_userId, state] of Array.from(this.users.entries())) {
      if (state.silenceTimer) {
        clearTimeout(state.silenceTimer);
      }
    }
    this.users.clear();
    this.removeAllListeners();
    log.info("VoiceTranscriber destroyed");
  }

  // ── Internal ─────────────────────────────────────────────────────────────

  /**
   * Process accumulated audio for a user — convert to WAV and send to Whisper.
   */
  private async processUtterance(userId: string): Promise<void> {
    const state = this.users.get(userId);
    if (!state || state.totalBytes === 0) {
      return;
    }

    // Grab and reset buffers
    const pcmChunks = state.buffers;
    const totalBytes = state.totalBytes;
    state.buffers = [];
    state.totalBytes = 0;
    state.silenceTimer = null;

    // Check minimum duration (16-bit mono = 2 bytes per sample)
    const durationMs = (totalBytes / (this.sampleRate * 2)) * 1000;
    if (durationMs < this.minAudioDurationMs) {
      log.debug(`Skipping short utterance from user ${userId}: ${Math.round(durationMs)}ms`);
      return;
    }

    log.debug(
      `Processing ${Math.round(durationMs)}ms utterance from user ${userId} (${totalBytes} bytes)`,
    );

    // Concatenate PCM and convert to WAV
    const pcmBuffer = Buffer.concat(pcmChunks);
    const wavBuffer = convertPcmToWav(pcmBuffer, this.sampleRate);

    // Send to Whisper
    const text = await this.transcribeWav(wavBuffer);
    if (!text || text.trim().length === 0) {
      log.debug(`Empty transcription from user ${userId}, skipping`);
      return;
    }

    const event: TranscriptionEvent = {
      userId,
      text: text.trim(),
      timestamp: Date.now(),
    };

    log.info(`Transcription [${userId}]: "${event.text}"`);
    this.emit("transcription", event);
  }

  /**
   * Send a WAV buffer to the OpenAI Whisper API for transcription.
   */
  private async transcribeWav(wavBuffer: Buffer): Promise<string | null> {
    try {
      // Build multipart/form-data manually using Blob/FormData (Node 18+)
      const formData = new FormData();

      // Node Buffer → Blob requires cast due to TS ArrayBufferLike variance
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const blob = new Blob([wavBuffer as any], { type: "audio/wav" });
      formData.append("file", blob, "audio.wav");
      formData.append("model", "whisper-1");
      formData.append("response_format", "text");

      if (this.language) {
        formData.append("language", this.language);
      }

      const response = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: formData,
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => "unknown error");
        log.error(`Whisper API error (${response.status}): ${errorText}`);
        return null;
      }

      // response_format=text returns plain text
      const text = await response.text();
      return text;
    } catch (error) {
      log.error(
        `Whisper API request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }
}
