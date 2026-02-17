import { describe, expect, it } from "vitest";
import { SentenceStreamer } from "./sentence-streamer.js";

describe("SentenceStreamer", () => {
  it("emits sentences after punctuation + whitespace", () => {
    const sentences: string[] = [];
    const streamer = new SentenceStreamer((sentence) => {
      sentences.push(sentence);
    });

    streamer.push("This is the first sentence. And this is the second sentence! ");

    expect(sentences).toEqual(["This is the first sentence.", "And this is the second sentence!"]);
  });

  it("holds short fragments until enough text arrives", () => {
    const sentences: string[] = [];
    const streamer = new SentenceStreamer((sentence) => {
      sentences.push(sentence);
    });

    streamer.push("Sure. ");
    expect(sentences).toEqual([]);

    streamer.push("Here is more detail now that makes this long enough. ");
    expect(sentences).toEqual(["Sure. Here is more detail now that makes this long enough."]);
  });

  it("does not split on common abbreviations", () => {
    const sentences: string[] = [];
    const streamer = new SentenceStreamer((sentence) => {
      sentences.push(sentence);
    });

    streamer.push("I met Dr. Smith yesterday. He was helpful and very clear. ");

    expect(sentences).toEqual(["I met Dr. Smith yesterday.", "He was helpful and very clear."]);
  });

  it("keeps ellipsis and quoted endings intact", () => {
    const sentences: string[] = [];
    const streamer = new SentenceStreamer((sentence) => {
      sentences.push(sentence);
    });

    streamer.push('She paused... then said, "I know what to do." Next we moved on quickly. ');

    expect(sentences).toEqual([
      'She paused... then said, "I know what to do."',
      "Next we moved on quickly.",
    ]);
  });

  it("flushes trailing text", () => {
    const sentences: string[] = [];
    const streamer = new SentenceStreamer((sentence) => {
      sentences.push(sentence);
    });

    streamer.push("This has no ending punctuation yet");
    streamer.flush();

    expect(sentences).toEqual(["This has no ending punctuation yet"]);
  });
});
