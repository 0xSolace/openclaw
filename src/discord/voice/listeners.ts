/**
 * Voice gateway event listeners for Carbon.
 *
 * These listeners intercept VOICE_STATE_UPDATE and VOICE_SERVER_UPDATE
 * gateway events and forward them to the VoicePlugin's adapter methods,
 * which @discordjs/voice needs to complete the voice handshake.
 *
 * Without these, the voice connection stays stuck in "signalling" state
 * because @discordjs/voice never receives the voice server endpoint
 * and session ID from Discord's gateway.
 */

import type { Client } from "@buape/carbon";
import type { VoicePlugin } from "@buape/carbon/voice";
import type {
  GatewayVoiceStateUpdateDispatchData,
  GatewayVoiceServerUpdateDispatchData,
} from "discord-api-types/v10";
import { VoiceStateUpdateListener, VoiceServerUpdateListener } from "@buape/carbon";

/**
 * Forwards VOICE_STATE_UPDATE gateway events to @discordjs/voice
 * via the VoicePlugin adapter.
 */
export class VoiceStateUpdateForwarder extends VoiceStateUpdateListener {
  async handle(
    data: Parameters<VoiceStateUpdateListener["handle"]>[0],
    client: Client,
  ): Promise<void> {
    const voice = client.getPlugin<VoicePlugin>("voice");
    if (!voice) {
      return;
    }

    const guildId = data.guild_id;
    if (!guildId) {
      return;
    }

    const adapter = voice.adapters.get(guildId);
    if (!adapter) {
      return;
    }

    // Forward the raw voice state data to @discordjs/voice adapter.
    // Carbon's listener may enrich the data, but we pass the full payload
    // which includes all APIVoiceState fields that @discordjs/voice expects.
    adapter.onVoiceStateUpdate(data as unknown as GatewayVoiceStateUpdateDispatchData);
  }
}

/**
 * Forwards VOICE_SERVER_UPDATE gateway events to @discordjs/voice
 * via the VoicePlugin adapter.
 */
export class VoiceServerUpdateForwarder extends VoiceServerUpdateListener {
  async handle(
    data: Parameters<VoiceServerUpdateListener["handle"]>[0],
    client: Client,
  ): Promise<void> {
    const voice = client.getPlugin<VoicePlugin>("voice");
    if (!voice) {
      return;
    }

    const guildId = data.guild_id;
    if (!guildId) {
      return;
    }

    const adapter = voice.adapters.get(guildId);
    if (!adapter) {
      return;
    }

    // Forward the raw voice server data to @discordjs/voice adapter
    adapter.onVoiceServerUpdate(data as unknown as GatewayVoiceServerUpdateDispatchData);
  }
}
