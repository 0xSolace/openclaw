/**
 * Configuration for the VoiceManager.
 */
export interface VoiceManagerConfig {
  /** Whether to automatically join a voice channel on startup. */
  autoJoin: boolean;
  /** Specific channel ID to join (if autoJoin is true). */
  channelId?: string;
  /** Whether a wake word is required before processing speech. */
  wakeWordRequired?: boolean;
}

/**
 * Raw gateway voice state update event data.
 * Matches the Discord gateway VOICE_STATE_UPDATE dispatch.
 */
export interface VoiceStateUpdateEvent {
  guild_id: string;
  channel_id: string | null;
  user_id: string;
  session_id: string;
  self_deaf: boolean;
  self_mute: boolean;
}
