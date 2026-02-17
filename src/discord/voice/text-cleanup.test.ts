import { describe, expect, it } from "vitest";
import { cleanForVoice } from "./text-cleanup.js";

describe("cleanForVoice", () => {
  it("removes urls, emojis, code blocks, and discord-only syntax", () => {
    const input = [
      "# Heading",
      "Hello 🎉 **world** and *friends*.",
      "```ts",
      "const x = 1;",
      "```",
      "Inline `code` stays.",
      "Visit https://example.com/test?q=1",
      "[OpenClaw](https://docs.openclaw.ai) docs",
      "![alt](https://cdn.example.com/image.png)",
      "<@123> <#456> <:party:789>",
      "",
      "- item one",
      "2. item two",
      "> quote",
    ].join("\n");

    expect(cleanForVoice(input)).toBe(
      "Heading Hello world and friends. Inline code stays. OpenClaw docs. item one item two quote",
    );
  });

  it("converts multiple newlines into sentence pauses and trims spacing", () => {
    expect(cleanForVoice("First line\n\n\nSecond line   \nThird line")).toBe(
      "First line. Second line Third line",
    );
  });
});
