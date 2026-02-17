/**
 * Text cleanup helpers for voice output.
 *
 * Converts rich/markdown/chat syntax into plain conversational text suitable
 * for TTS playback.
 */

/** Broad emoji matcher including modern pictographs, flags, keycaps, and ZWJ sequences. */
const EMOJI_REGEX =
  /(?:[\u{1F1E6}-\u{1F1FF}]{2}|[#*0-9]\uFE0F?\u20E3|[\u{1F3FB}-\u{1F3FF}]|[\u{1F600}-\u{1F64F}]|[\u{1F300}-\u{1F5FF}]|[\u{1F680}-\u{1F6FF}]|[\u{1F700}-\u{1F77F}]|[\u{1F780}-\u{1F7FF}]|[\u{1F800}-\u{1F8FF}]|[\u{1F900}-\u{1F9FF}]|[\u{1FA00}-\u{1FAFF}]|[\u{2600}-\u{26FF}]|[\u{2700}-\u{27BF}]|\p{Extended_Pictographic})(?:\uFE0F|\uFE0E)?(?:\u200D(?:[\u{1F1E6}-\u{1F1FF}]{2}|[#*0-9]\uFE0F?\u20E3|[\u{1F3FB}-\u{1F3FF}]|[\u{1F600}-\u{1F64F}]|[\u{1F300}-\u{1F5FF}]|[\u{1F680}-\u{1F6FF}]|[\u{1F700}-\u{1F77F}]|[\u{1F780}-\u{1F7FF}]|[\u{1F800}-\u{1F8FF}]|[\u{1F900}-\u{1F9FF}]|[\u{1FA00}-\u{1FAFF}]|[\u{2600}-\u{26FF}]|[\u{2700}-\u{27BF}]|\p{Extended_Pictographic})(?:\uFE0F|\uFE0E)?)*|[\u{E0020}-\u{E007F}]/gu;

/**
 * Clean rich text so speech synthesis sounds natural.
 *
 * @param text Raw model output or user-provided message text.
 * @returns Plain text optimized for conversational TTS.
 */
export function cleanForVoice(text: string): string {
  let cleaned = text;

  // Remove fenced code blocks fully (including optional language tag).
  cleaned = cleaned.replace(/```[\s\S]*?```/g, " ");

  // Remove markdown images entirely.
  cleaned = cleaned.replace(/!\[[^\]]*]\([^)\n]*\)/g, " ");

  // Preserve markdown link text while dropping URL target.
  cleaned = cleaned.replace(/\[([^\]]+)]\(([^)\n]+)\)/g, "$1");

  // Remove raw URLs.
  cleaned = cleaned.replace(/\bhttps?:\/\/[^\s<>()]+/gi, " ");

  // Keep inline code content, drop backticks.
  cleaned = cleaned.replace(/`([^`\n]+)`/g, "$1");
  cleaned = cleaned.replace(/`+/g, "");

  // Remove Discord-specific syntax.
  cleaned = cleaned.replace(/<@!?\d+>|<#\d+>|<@&\d+>/g, " ");
  cleaned = cleaned.replace(/<a?:[A-Za-z0-9_~]+:\d+>/g, " ");

  // Strip markdown structure markers.
  cleaned = cleaned.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  cleaned = cleaned.replace(/^\s*>\s?/gm, "");
  cleaned = cleaned.replace(/^\s*[-*•]\s+/gm, "");
  cleaned = cleaned.replace(/^\s*\d+\.\s+/gm, "");

  // Strip emphasis markers while preserving content.
  cleaned = cleaned.replace(/\*\*([^*\n]+)\*\*/g, "$1");
  cleaned = cleaned.replace(/__([^_\n]+)__/g, "$1");
  cleaned = cleaned.replace(/~~([^~\n]+)~~/g, "$1");
  cleaned = cleaned.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, "$1$2");

  // Remove emoji glyphs and sequences.
  cleaned = cleaned.replace(EMOJI_REGEX, " ");

  cleaned = cleaned.replace(/\r\n?/g, "\n");
  cleaned = cleaned.replace(/\n{2,}/g, ". ");
  cleaned = cleaned.replace(/\n+/g, " ");
  cleaned = cleaned.replace(/\s{2,}/g, " ");

  return cleaned.trim();
}
