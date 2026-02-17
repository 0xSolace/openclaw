/**
 * Voice fillers — short cached phrases played while the LLM is generating.
 *
 * Pre-generates TTS clips at startup and selects a phrase category based on
 * the user's transcribed utterance.
 */

import { mkdtemp, readFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EdgeTTS } from "node-edge-tts";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("discord:voice:fillers");

type FillerCategory = "question" | "statement" | "greeting" | "generic";

const QUESTION_STARTERS = [
  "what",
  "when",
  "where",
  "why",
  "who",
  "which",
  "how",
  "can",
  "could",
  "would",
  "should",
  "is",
  "are",
  "do",
  "does",
  "did",
  "will",
  "am",
] as const;

const GREETING_STARTERS = ["hi", "hey", "hello", "yo", "sup"] as const;
const QUESTION_STARTER_SET = new Set<string>(QUESTION_STARTERS);

const FILLER_PHRASES: Record<FillerCategory, string[]> = {
  question: [
    "Good question, give me a second.",
    "Let me think that through.",
    "Checking that now.",
    "One moment while I work it out.",
    "Got it, pulling that together.",
  ],
  statement: [
    "Got it, one sec.",
    "Understood, working on it now.",
    "Okay, give me a moment.",
    "On it, processing that now.",
    "Copy that, one moment.",
  ],
  greeting: [
    "Hey, good to hear you.",
    "Hi there, one second.",
    "Hello, let me pull that up.",
    "Hey, give me a moment.",
    "Hi, working on that now.",
  ],
  generic: [
    "One second.",
    "Working on that now.",
    "Let me check.",
    "Hang on just a moment.",
    "Got it, just a sec.",
  ],
};

export interface FillerManagerOptions {
  /** Edge TTS voice name. Default: "en-US-JennyNeural". */
  voice?: string;
  /** Speech rate adjustment (e.g. "+10%", "-5%"). Default: "+0%". */
  rate?: string;
  /** Speech pitch adjustment (e.g. "+5Hz", "-2Hz"). Default: "+0Hz". */
  pitch?: string;
  /** Volume adjustment (e.g. "+10%"). Default: "+0%". */
  volume?: string;
}

export class FillerManager {
  private readonly voice: string;
  private readonly rate: string;
  private readonly pitch: string;
  private readonly volume: string;

  private readonly cache: Record<FillerCategory, Buffer[]> = {
    question: [],
    statement: [],
    greeting: [],
    generic: [],
  };

  constructor(options: FillerManagerOptions = {}) {
    this.voice = options.voice ?? "en-US-JennyNeural";
    this.rate = options.rate ?? "+0%";
    this.pitch = options.pitch ?? "+0Hz";
    this.volume = options.volume ?? "+0%";
  }

  /**
   * Generate all filler clips up-front so playback is instant at runtime.
   */
  async warmup(): Promise<void> {
    const tasks: Array<Promise<void>> = [];

    for (const [category, phrases] of Object.entries(FILLER_PHRASES) as Array<
      [FillerCategory, string[]]
    >) {
      for (const phrase of phrases) {
        tasks.push(this.generateClip(category, phrase));
      }
    }

    await Promise.all(tasks);

    const total = Object.values(this.cache).reduce((sum, clips) => sum + clips.length, 0);
    log.info(`Filler warmup complete (${total} clips cached)`);
  }

  /**
   * Select a random cached filler clip based on user utterance category.
   */
  selectFiller(text: string): Buffer | null {
    const category = this.classify(text);

    const preferred = this.cache[category];
    if (preferred.length > 0) {
      return preferred[Math.floor(Math.random() * preferred.length)] ?? null;
    }

    const fallback = this.cache.generic;
    if (fallback.length > 0) {
      return fallback[Math.floor(Math.random() * fallback.length)] ?? null;
    }

    return null;
  }

  private classify(text: string): FillerCategory {
    const normalized = text.trim().toLowerCase();
    if (!normalized) {
      return "generic";
    }

    const firstWord =
      normalized.split(/\s+/, 1)[0]?.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "") ?? "";

    if (GREETING_STARTERS.some((starter) => firstWord === starter)) {
      return "greeting";
    }

    if (normalized.endsWith("?") || QUESTION_STARTER_SET.has(firstWord)) {
      return "question";
    }

    return "statement";
  }

  private async generateClip(category: FillerCategory, phrase: string): Promise<void> {
    const tts = new EdgeTTS({
      voice: this.voice,
      rate: this.rate,
      pitch: this.pitch,
      volume: this.volume,
    });

    const tempDir = await mkdtemp(join(tmpdir(), "openclaw-filler-"));
    const audioPath = join(tempDir, "filler.mp3");

    try {
      await tts.ttsPromise(phrase, audioPath);
      const audio = await readFile(audioPath);
      this.cache[category].push(audio);
      log.debug(`Cached filler [${category}]: "${phrase}"`);
    } catch (error) {
      log.warn(
        `Failed to pre-generate filler [${category}] "${phrase}": ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      try {
        await unlink(audioPath);
      } catch {
        // Best-effort cleanup only.
      }
      try {
        await rm(tempDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup only.
      }
    }
  }
}
