/**
 * HTTP endpoint handler for one-time token pairing.
 *
 * POST /api/pairing/token
 * Body: { token: string }
 *
 * On success, returns a gateway session token for web UI authentication.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { validateAndConsumeOneTimeToken } from "../infra/one-time-pairing-token.js";
import { generatePairingToken } from "../infra/pairing-token.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import { readJsonBody } from "./hooks.js";
import { sendJson, sendMethodNotAllowed } from "./http-common.js";

const PAIRING_API_PATH = "/api/pairing/token";
const MAX_BODY_BYTES = 4096;

export type PairingHttpOptions = {
  /** Resolved gateway auth configuration */
  auth: ResolvedGatewayAuth;
  /** Called when a session is successfully created */
  onSessionCreated?: (params: { sessionToken: string; clientId?: string; source?: string }) => void;
};

export type PairingSuccessResponse = {
  ok: true;
  /** Session token for gateway authentication */
  sessionToken: string;
  /** Token expiry hint (tokens don't expire but this is for client UI) */
  expiresIn?: number;
};

export type PairingErrorResponse = {
  ok: false;
  error: {
    message: string;
    type: "invalid_token" | "expired_token" | "already_used" | "invalid_request";
  };
};

/**
 * Handle pairing HTTP requests.
 * Returns true if the request was handled, false otherwise.
 */
export async function handlePairingHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: PairingHttpOptions,
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (url.pathname !== PAIRING_API_PATH) {
    return false;
  }

  // Only accept POST
  if (req.method !== "POST") {
    sendMethodNotAllowed(res, "POST");
    return true;
  }

  // Parse request body
  const body = await readJsonBody(req, MAX_BODY_BYTES);
  if (!body.ok) {
    if (body.error === "payload too large") {
      sendJson(res, 413, {
        ok: false,
        error: { message: "Payload too large", type: "invalid_request" },
      } satisfies PairingErrorResponse);
      return true;
    }
    if (body.error === "request body timeout") {
      sendJson(res, 408, {
        ok: false,
        error: { message: "Request body timeout", type: "invalid_request" },
      } satisfies PairingErrorResponse);
      return true;
    }
    sendJson(res, 400, {
      ok: false,
      error: { message: body.error, type: "invalid_request" },
    } satisfies PairingErrorResponse);
    return true;
  }

  // Validate body structure
  const payload = body.value;
  if (typeof payload !== "object" || payload === null) {
    sendJson(res, 400, {
      ok: false,
      error: { message: "Invalid request body", type: "invalid_request" },
    } satisfies PairingErrorResponse);
    return true;
  }

  const tokenValue = (payload as Record<string, unknown>).token;
  if (typeof tokenValue !== "string" || tokenValue.trim().length === 0) {
    sendJson(res, 400, {
      ok: false,
      error: { message: "Missing or invalid token field", type: "invalid_request" },
    } satisfies PairingErrorResponse);
    return true;
  }

  // Validate and consume the one-time token
  const result = validateAndConsumeOneTimeToken(tokenValue.trim());

  if (!result.ok) {
    const errorMap: Record<typeof result.reason, { message: string; status: number }> = {
      invalid: { message: "Invalid token", status: 401 },
      expired: { message: "Token has expired", status: 401 },
      already_used: { message: "Token has already been used", status: 401 },
    };
    const errorInfo = errorMap[result.reason];
    sendJson(res, errorInfo.status, {
      ok: false,
      error: {
        message: errorInfo.message,
        type:
          result.reason === "invalid"
            ? "invalid_token"
            : result.reason === "expired"
              ? "expired_token"
              : "already_used",
      },
    } satisfies PairingErrorResponse);
    return true;
  }

  // Generate a session token for the web UI
  // This is a long-lived token that can be used for gateway authentication
  const sessionToken = generateSessionToken(opts.auth);

  // Notify callback if provided
  opts.onSessionCreated?.({
    sessionToken,
    clientId: result.clientId,
    source: result.source,
  });

  // Return success with session token
  sendJson(res, 200, {
    ok: true,
    sessionToken,
  } satisfies PairingSuccessResponse);

  return true;
}

/**
 * Generate a session token for gateway authentication.
 *
 * If the gateway has a configured auth token, we return it.
 * Otherwise, we generate a new secure token.
 */
function generateSessionToken(auth: ResolvedGatewayAuth): string {
  // If gateway has a configured token, the session token IS the gateway token
  // (the client needs this to authenticate subsequent requests)
  if (auth.mode === "token" && auth.token) {
    return auth.token;
  }

  // For password auth or no auth, generate a pairing-style token
  // In password mode, the client will need to use the password instead
  return generatePairingToken();
}

/**
 * Check if the pairing endpoint should be enabled.
 */
export function isPairingEndpointEnabled(): boolean {
  // Pairing endpoint is always enabled - it's protected by one-time token validation
  return true;
}
