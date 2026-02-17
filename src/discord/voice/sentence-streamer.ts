/**
 * SentenceStreamer incrementally segments streaming text into sentence-sized chunks.
 *
 * Emits sentences once terminal punctuation (. ! ?) is observed and followed by
 * whitespace. Keeps short fragments buffered until they reach the minimum length.
 */

const DEFAULT_MIN_SENTENCE_LENGTH = 20;

const COMMON_ABBREVIATIONS = new Set([
  "mr",
  "mrs",
  "ms",
  "dr",
  "prof",
  "sr",
  "jr",
  "st",
  "vs",
  "etc",
  "e.g",
  "i.e",
  "u.s",
  "u.k",
]);

const QUOTE_CHARS = new Set(['"', "'", "”", "’", ")", "]"]);

export type SentenceCallback = (sentence: string) => void;

export class SentenceStreamer {
  private buffer = "";
  private readonly onSentence: SentenceCallback;
  private readonly minSentenceLength: number;

  constructor(onSentence: SentenceCallback, minSentenceLength = DEFAULT_MIN_SENTENCE_LENGTH) {
    this.onSentence = onSentence;
    this.minSentenceLength = minSentenceLength;
  }

  push(text: string): void {
    if (!text) {
      return;
    }

    this.buffer += text;
    this.emitAvailableSentences();
  }

  flush(): void {
    const remaining = this.buffer.trim();
    this.buffer = "";

    if (remaining.length > 0) {
      this.onSentence(remaining);
    }
  }

  private emitAvailableSentences(): void {
    while (true) {
      const boundary = this.findBoundary();
      if (!boundary) {
        return;
      }

      const sentence = this.buffer.slice(0, boundary.sentenceEnd).trim();
      if (sentence.length < this.minSentenceLength) {
        return;
      }

      this.buffer = this.buffer.slice(boundary.consumeEnd);
      this.onSentence(sentence);
    }
  }

  private findBoundary(): { sentenceEnd: number; consumeEnd: number } | null {
    for (let i = 0; i < this.buffer.length; i += 1) {
      const ch = this.buffer[i];
      if (!this.isTerminator(ch)) {
        continue;
      }

      if (ch === "." && this.isEllipsisAt(i)) {
        i = this.advancePastEllipsis(i);
        continue;
      }

      if (ch === "." && this.isAbbreviationAt(i)) {
        continue;
      }

      let end = i + 1;
      while (end < this.buffer.length && QUOTE_CHARS.has(this.buffer[end])) {
        end += 1;
      }

      if (end >= this.buffer.length) {
        return null;
      }

      if (!this.isWhitespace(this.buffer[end])) {
        continue;
      }

      let consumeEnd = end;
      while (consumeEnd < this.buffer.length && this.isWhitespace(this.buffer[consumeEnd])) {
        consumeEnd += 1;
      }

      return { sentenceEnd: end, consumeEnd };
    }

    return null;
  }

  private isTerminator(ch: string): boolean {
    return ch === "." || ch === "!" || ch === "?";
  }

  private isWhitespace(ch: string): boolean {
    return ch === " " || ch === "\n" || ch === "\t" || ch === "\r";
  }

  private isEllipsisAt(index: number): boolean {
    return this.buffer[index - 1] === "." || this.buffer[index + 1] === ".";
  }

  private advancePastEllipsis(index: number): number {
    let cursor = index;
    while (cursor + 1 < this.buffer.length && this.buffer[cursor + 1] === ".") {
      cursor += 1;
    }
    return cursor;
  }

  private isAbbreviationAt(index: number): boolean {
    const token = this.getTokenBefore(index);
    if (!token) {
      return false;
    }

    const normalized = token.toLowerCase();
    if (COMMON_ABBREVIATIONS.has(normalized)) {
      return true;
    }

    const recent = this.buffer.slice(Math.max(0, index - 10), index + 1);
    return /(?:[A-Za-z]\.){2,}$/.test(recent);
  }

  private getTokenBefore(index: number): string {
    let start = index - 1;
    while (start >= 0 && /[A-Za-z]/.test(this.buffer[start])) {
      start -= 1;
    }

    return this.buffer.slice(start + 1, index);
  }
}
