/**
 * Audio processing pipeline for Discord voice support.
 *
 * Provides WAV header generation, Opus decoding, audio monitoring,
 * PCM-to-WAV conversion, and volume-based speech detection.
 */

import type { Readable } from "node:stream";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("discord:voice:audio");

// ---------------------------------------------------------------------------
// WAV header
// ---------------------------------------------------------------------------

/**
 * Generates a 44-byte WAV (RIFF) file header.
 *
 * @param audioLength  Length of the raw PCM data in bytes.
 * @param sampleRate   Sample rate in Hz (e.g. 16000, 48000).
 * @param channelCount Number of audio channels (default 1 – mono).
 * @param bitsPerSample Bit depth per sample (default 16).
 * @returns A 44-byte Buffer containing the WAV header.
 */
export function getWavHeader(
  audioLength: number,
  sampleRate: number,
  channelCount = 1,
  bitsPerSample = 16,
): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + audioLength, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // PCM format data length
  header.writeUInt16LE(1, 20); // PCM format tag
  header.writeUInt16LE(channelCount, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE((sampleRate * bitsPerSample * channelCount) / 8, 28); // byte rate
  header.writeUInt16LE((bitsPerSample * channelCount) / 8, 32); // block align
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(audioLength, 40);
  return header;
}

// ---------------------------------------------------------------------------
// Opus decoder factory
// ---------------------------------------------------------------------------

export interface OpusDecoderOptions {
  channels?: number;
  rate?: number;
  frameSize?: number;
}

/**
 * Creates a prism-media Opus decoder with diagnostic error handling.
 *
 * @param options Decoder parameters (all optional, sensible defaults).
 * @returns A prism-media `opus.Decoder` instance.
 */
export function createOpusDecoder(options: OpusDecoderOptions = {}) {
  const { channels = 1, rate = 16000, frameSize = 1024 } = options;

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const prism = require("prism-media");
    return new prism.opus.Decoder({ channels, rate, frameSize });
  } catch (error) {
    log.warn(
      `Failed to create opus decoder: ${error instanceof Error ? error.message : String(error)}`,
    );

    // Try to generate a dependency report for debugging
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { generateDependencyReport } = require("@discordjs/voice");
      const report = generateDependencyReport();
      log.debug(`Voice dependency report: ${report}`);
    } catch {
      // ignore – report generation is best-effort
    }

    throw error;
  }
}

// ---------------------------------------------------------------------------
// AudioMonitor
// ---------------------------------------------------------------------------

export interface AudioMonitorCallbacks {
  onStart: () => void;
  onData: (buffer: Buffer) => void;
}

/**
 * Monitors a Readable audio stream for speech activity.
 *
 * Buffers incoming audio chunks up to `maxSize` bytes (dropping oldest when
 * exceeded) and invokes callbacks on speaking start / stop / end.
 */
export class AudioMonitor {
  private readable: Readable;
  private buffers: Buffer[] = [];
  private maxSize: number;
  private lastFlagged = -1;
  private ended = false;

  constructor(readable: Readable, maxSize: number, callbacks: AudioMonitorCallbacks) {
    this.readable = readable;
    this.maxSize = maxSize;

    this.readable.on("data", (chunk: Buffer) => {
      if (this.lastFlagged < 0) {
        this.lastFlagged = this.buffers.length;
      }
      this.buffers.push(chunk);

      let currentSize = this.buffers.reduce((acc, cur) => acc + cur.length, 0);
      while (currentSize > this.maxSize && this.buffers.length > 0) {
        const removed = this.buffers.shift()!;
        currentSize -= removed.length;
        this.lastFlagged--;
      }
    });

    this.readable.on("end", () => {
      log.debug("AudioMonitor stream ended");
      this.ended = true;
      if (this.lastFlagged < 0) {
        return;
      }
      callbacks.onData(this.getBufferFromStart());
      this.lastFlagged = -1;
    });

    this.readable.on("speakingStopped", () => {
      if (this.ended) {
        return;
      }
      log.debug("Speaking stopped");
      if (this.lastFlagged < 0) {
        return;
      }
      callbacks.onData(this.getBufferFromStart());
    });

    this.readable.on("speakingStarted", () => {
      if (this.ended) {
        return;
      }
      callbacks.onStart();
      log.debug("Speaking started");
      this.reset();
    });
  }

  /** Remove all listeners from the underlying stream. */
  stop(): void {
    this.readable.removeAllListeners("data");
    this.readable.removeAllListeners("end");
    this.readable.removeAllListeners("speakingStopped");
    this.readable.removeAllListeners("speakingStarted");
  }

  /** Whether any audio data has been flagged (received since last reset). */
  isFlagged(): boolean {
    return this.lastFlagged >= 0;
  }

  /** Return buffered audio from the flag point onward, or null. */
  getBufferFromFlag(): Buffer | null {
    if (this.lastFlagged < 0) {
      return null;
    }
    return Buffer.concat(this.buffers.slice(this.lastFlagged));
  }

  /** Return all buffered audio concatenated. */
  getBufferFromStart(): Buffer {
    return Buffer.concat(this.buffers);
  }

  /** Clear all buffers and reset flag state. */
  reset(): void {
    this.buffers = [];
    this.lastFlagged = -1;
  }

  /** Whether the underlying stream has ended. */
  isEnded(): boolean {
    return this.ended;
  }
}

// ---------------------------------------------------------------------------
// PCM → WAV conversion
// ---------------------------------------------------------------------------

/**
 * Wraps raw PCM data in a WAV container (mono, 16-bit).
 *
 * @param pcmBuffer Raw PCM audio bytes.
 * @param sampleRate Sample rate (default 16000).
 * @returns A Buffer containing a valid WAV file.
 */
export function convertPcmToWav(pcmBuffer: Buffer, sampleRate = 16000): Buffer {
  const header = getWavHeader(pcmBuffer.length, sampleRate);
  return Buffer.concat([header, pcmBuffer]);
}

// ---------------------------------------------------------------------------
// VolumeDetector
// ---------------------------------------------------------------------------

/**
 * Sliding-window volume detector for 16-bit PCM audio.
 *
 * Maintains a rolling window of peak-amplitude samples and reports whether
 * the average exceeds a configurable threshold.
 */
export class VolumeDetector {
  private window: number[] = [];
  private readonly windowSize: number;
  private readonly threshold: number;

  constructor(windowSize = 30, threshold = 0.05) {
    this.windowSize = windowSize;
    this.threshold = threshold;
  }

  /**
   * Feed a chunk of 16-bit PCM data and check if speech is detected.
   *
   * @param pcmData Buffer of signed 16-bit little-endian PCM samples.
   * @returns `true` if the rolling average volume exceeds the threshold.
   */
  push(pcmData: Buffer): boolean {
    const samples = new Int16Array(pcmData.buffer, pcmData.byteOffset, pcmData.length / 2);

    let maxAmplitude = 0;
    for (let i = 0; i < samples.length; i++) {
      const abs = Math.abs(samples[i]);
      if (abs > maxAmplitude) {
        maxAmplitude = abs;
      }
    }

    const normalised = maxAmplitude / 32768;
    this.window.push(normalised);

    if (this.window.length > this.windowSize) {
      this.window.shift();
    }

    const avg = this.window.reduce((sum, v) => sum + v, 0) / this.windowSize;
    return avg > this.threshold;
  }

  /** Clear the sliding window. */
  reset(): void {
    this.window = [];
  }
}
