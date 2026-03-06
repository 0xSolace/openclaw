/**
 * One-time pairing tokens for dashboard-to-gateway authentication.
 *
 * These tokens are:
 * - Generated on the dashboard side
 * - Single-use (consumed on first successful validation)
 * - Short-lived (60 second expiry by default)
 * - Stored in-memory on the gateway (no persistence needed)
 */
import { randomBytes } from "node:crypto";
import { safeEqualSecret } from "../security/secret-equal.js";

export const ONE_TIME_TOKEN_BYTES = 32;
export const ONE_TIME_TOKEN_TTL_MS = 60_000; // 60 seconds
export const ONE_TIME_TOKEN_MAX_STORED = 100; // Maximum tokens to store (prevent memory exhaustion)

export type OneTimePairingToken = {
  token: string;
  createdAtMs: number;
  /** Optional metadata about the token source */
  source?: string;
  /** Optional device/client identifier */
  clientId?: string;
};

type TokenStore = Map<string, OneTimePairingToken>;

// In-memory token store (no persistence - tokens are ephemeral)
const tokenStore: TokenStore = new Map();

/**
 * Generate a cryptographically secure one-time token.
 */
export function generateOneTimeToken(): string {
  return randomBytes(ONE_TIME_TOKEN_BYTES).toString("base64url");
}

/**
 * Create and store a one-time pairing token.
 * Returns the token value that should be sent to the client.
 */
export function createOneTimePairingToken(opts?: {
  source?: string;
  clientId?: string;
  ttlMs?: number;
}): { token: string; expiresAtMs: number } {
  pruneExpiredTokens();

  // Prevent memory exhaustion from token flooding
  if (tokenStore.size >= ONE_TIME_TOKEN_MAX_STORED) {
    // Remove oldest tokens to make room
    const entries = [...tokenStore.entries()].toSorted(
      ([, a], [, b]) => a.createdAtMs - b.createdAtMs,
    );
    const toRemove = Math.ceil(ONE_TIME_TOKEN_MAX_STORED / 4);
    for (let i = 0; i < toRemove && i < entries.length; i++) {
      tokenStore.delete(entries[i][0]);
    }
  }

  const token = generateOneTimeToken();
  const createdAtMs = Date.now();
  const ttlMs = opts?.ttlMs ?? ONE_TIME_TOKEN_TTL_MS;

  tokenStore.set(token, {
    token,
    createdAtMs,
    source: opts?.source,
    clientId: opts?.clientId,
  });

  return {
    token,
    expiresAtMs: createdAtMs + ttlMs,
  };
}

export type ValidateResult =
  | { ok: true; clientId?: string; source?: string }
  | { ok: false; reason: "invalid" | "expired" | "already_used" };

/**
 * Validate and consume a one-time pairing token.
 * The token is removed on successful validation (single-use).
 *
 * @returns Validation result with metadata if successful
 */
export function validateAndConsumeOneTimeToken(
  providedToken: string,
  opts?: { ttlMs?: number },
): ValidateResult {
  if (!providedToken || typeof providedToken !== "string") {
    return { ok: false, reason: "invalid" };
  }

  const trimmed = providedToken.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "invalid" };
  }

  pruneExpiredTokens();

  // Find the token using constant-time comparison
  let foundKey: string | null = null;
  let foundEntry: OneTimePairingToken | null = null;

  for (const [key, entry] of tokenStore) {
    if (safeEqualSecret(trimmed, entry.token)) {
      foundKey = key;
      foundEntry = entry;
      break;
    }
  }

  if (!foundKey || !foundEntry) {
    return { ok: false, reason: "invalid" };
  }

  const ttlMs = opts?.ttlMs ?? ONE_TIME_TOKEN_TTL_MS;
  const nowMs = Date.now();

  if (nowMs - foundEntry.createdAtMs > ttlMs) {
    // Token expired - remove it
    tokenStore.delete(foundKey);
    return { ok: false, reason: "expired" };
  }

  // Token is valid - consume it (remove from store)
  tokenStore.delete(foundKey);

  return {
    ok: true,
    clientId: foundEntry.clientId,
    source: foundEntry.source,
  };
}

/**
 * Check if a token exists without consuming it.
 * Useful for validation without side effects.
 */
export function hasOneTimeToken(providedToken: string): boolean {
  if (!providedToken || typeof providedToken !== "string") {
    return false;
  }

  const trimmed = providedToken.trim();
  if (trimmed.length === 0) {
    return false;
  }

  for (const entry of tokenStore.values()) {
    if (safeEqualSecret(trimmed, entry.token)) {
      return true;
    }
  }

  return false;
}

/**
 * Remove expired tokens from the store.
 */
function pruneExpiredTokens(ttlMs = ONE_TIME_TOKEN_TTL_MS): void {
  const nowMs = Date.now();
  for (const [key, entry] of tokenStore) {
    if (nowMs - entry.createdAtMs > ttlMs) {
      tokenStore.delete(key);
    }
  }
}

/**
 * Clear all stored tokens (for testing).
 */
export function clearAllOneTimeTokens(): void {
  tokenStore.clear();
}

/**
 * Get the count of stored tokens (for diagnostics).
 */
export function getOneTimeTokenCount(): number {
  pruneExpiredTokens();
  return tokenStore.size;
}
