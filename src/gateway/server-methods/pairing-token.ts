/**
 * Gateway method handlers for one-time pairing tokens.
 *
 * These methods allow dashboard/UI to:
 * - Create one-time tokens for device pairing
 * - Check token status (for diagnostics)
 */
import {
  createOneTimePairingToken,
  getOneTimeTokenCount,
  ONE_TIME_TOKEN_TTL_MS,
} from "../../infra/one-time-pairing-token.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

// Validate createToken params
function validateCreateTokenParams(
  params: Record<string, unknown>,
): { ok: true; source?: string; clientId?: string } | { ok: false; error: string } {
  if (params.source !== undefined && typeof params.source !== "string") {
    return { ok: false, error: "source must be a string" };
  }
  if (params.clientId !== undefined && typeof params.clientId !== "string") {
    return { ok: false, error: "clientId must be a string" };
  }
  return {
    ok: true,
    source: typeof params.source === "string" ? params.source : undefined,
    clientId: typeof params.clientId === "string" ? params.clientId : undefined,
  };
}

export const pairingTokenHandlers: GatewayRequestHandlers = {
  /**
   * Create a one-time pairing token.
   *
   * Request params:
   * - source?: string - Optional source identifier (e.g., "dashboard")
   * - clientId?: string - Optional client identifier
   *
   * Response:
   * - token: string - The one-time token to be exchanged
   * - expiresAtMs: number - Token expiry timestamp
   * - ttlMs: number - Token TTL in milliseconds
   */
  "pairing.token.create": async ({ params, respond, context }) => {
    const validation = validateCreateTokenParams(params);
    if (!validation.ok) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `invalid params: ${validation.error}`),
      );
      return;
    }

    const { token, expiresAtMs } = createOneTimePairingToken({
      source: validation.source,
      clientId: validation.clientId,
    });

    context.logGateway.info(
      `pairing token created source=${validation.source ?? "unknown"} clientId=${validation.clientId ?? "unknown"}`,
    );

    respond(true, {
      token,
      expiresAtMs,
      ttlMs: ONE_TIME_TOKEN_TTL_MS,
    });
  },

  /**
   * Get pairing token status (for diagnostics).
   *
   * Response:
   * - activeTokenCount: number - Number of active (non-expired) tokens
   * - ttlMs: number - Default token TTL
   */
  "pairing.token.status": async ({ respond }) => {
    respond(true, {
      activeTokenCount: getOneTimeTokenCount(),
      ttlMs: ONE_TIME_TOKEN_TTL_MS,
    });
  },
};
