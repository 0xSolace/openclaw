import { describe, it, expect, beforeEach } from "vitest";
import {
  createOneTimePairingToken,
  validateAndConsumeOneTimeToken,
  hasOneTimeToken,
  clearAllOneTimeTokens,
  getOneTimeTokenCount,
  ONE_TIME_TOKEN_MAX_STORED,
} from "./one-time-pairing-token.js";

describe("one-time-pairing-token", () => {
  beforeEach(() => {
    clearAllOneTimeTokens();
  });

  describe("createOneTimePairingToken", () => {
    it("creates a token with expiry", () => {
      const result = createOneTimePairingToken();
      expect(result.token).toBeDefined();
      expect(result.token.length).toBeGreaterThan(0);
      expect(result.expiresAtMs).toBeGreaterThan(Date.now());
    });

    it("creates unique tokens each time", () => {
      const t1 = createOneTimePairingToken();
      const t2 = createOneTimePairingToken();
      expect(t1.token).not.toBe(t2.token);
    });

    it("stores metadata when provided", () => {
      const result = createOneTimePairingToken({
        source: "dashboard",
        clientId: "client-123",
      });
      expect(result.token).toBeDefined();

      const validation = validateAndConsumeOneTimeToken(result.token);
      expect(validation.ok).toBe(true);
      if (validation.ok) {
        expect(validation.source).toBe("dashboard");
        expect(validation.clientId).toBe("client-123");
      }
    });
  });

  describe("validateAndConsumeOneTimeToken", () => {
    it("validates a valid token", () => {
      const { token } = createOneTimePairingToken();
      const result = validateAndConsumeOneTimeToken(token);
      expect(result.ok).toBe(true);
    });

    it("rejects invalid token", () => {
      const result = validateAndConsumeOneTimeToken("invalid-token-12345");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe("invalid");
      }
    });

    it("rejects empty token", () => {
      expect(validateAndConsumeOneTimeToken("")).toEqual({
        ok: false,
        reason: "invalid",
      });
      expect(validateAndConsumeOneTimeToken("   ")).toEqual({
        ok: false,
        reason: "invalid",
      });
    });

    it("consumes token on validation (single-use)", () => {
      const { token } = createOneTimePairingToken();

      // First validation succeeds
      const first = validateAndConsumeOneTimeToken(token);
      expect(first.ok).toBe(true);

      // Second validation fails (already used)
      const second = validateAndConsumeOneTimeToken(token);
      expect(second.ok).toBe(false);
      if (!second.ok) {
        expect(second.reason).toBe("invalid"); // Token no longer exists
      }
    });

    it("rejects expired token", () => {
      const { token } = createOneTimePairingToken({ ttlMs: 1 });

      // Wait for expiration
      return new Promise<void>((resolve) => {
        setTimeout(() => {
          const result = validateAndConsumeOneTimeToken(token, { ttlMs: 1 });
          expect(result.ok).toBe(false);
          if (!result.ok) {
            expect(result.reason).toBe("expired");
          }
          resolve();
        }, 10);
      });
    });

    it("handles whitespace in token", () => {
      const { token } = createOneTimePairingToken();
      const result = validateAndConsumeOneTimeToken(`  ${token}  `);
      expect(result.ok).toBe(true);
    });
  });

  describe("hasOneTimeToken", () => {
    it("returns true for existing token", () => {
      const { token } = createOneTimePairingToken();
      expect(hasOneTimeToken(token)).toBe(true);
    });

    it("returns false for non-existent token", () => {
      expect(hasOneTimeToken("non-existent-token")).toBe(false);
    });

    it("does not consume token", () => {
      const { token } = createOneTimePairingToken();
      expect(hasOneTimeToken(token)).toBe(true);
      expect(hasOneTimeToken(token)).toBe(true); // Still exists
      expect(validateAndConsumeOneTimeToken(token).ok).toBe(true);
    });
  });

  describe("getOneTimeTokenCount", () => {
    it("returns correct count", () => {
      expect(getOneTimeTokenCount()).toBe(0);
      createOneTimePairingToken();
      expect(getOneTimeTokenCount()).toBe(1);
      createOneTimePairingToken();
      expect(getOneTimeTokenCount()).toBe(2);
    });

    it("expired tokens are pruned on validation attempt", async () => {
      const { token } = createOneTimePairingToken({ ttlMs: 5 });
      expect(getOneTimeTokenCount()).toBe(1);

      await new Promise((resolve) => setTimeout(resolve, 50));

      // Attempting to validate with the same TTL prunes expired tokens
      const result = validateAndConsumeOneTimeToken(token, { ttlMs: 5 });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe("expired");
      }
      expect(getOneTimeTokenCount()).toBe(0);
    });
  });

  describe("memory protection", () => {
    it("limits maximum stored tokens", () => {
      // Create more than maximum allowed
      for (let i = 0; i < ONE_TIME_TOKEN_MAX_STORED + 50; i++) {
        createOneTimePairingToken();
      }

      // Should have pruned some
      expect(getOneTimeTokenCount()).toBeLessThanOrEqual(ONE_TIME_TOKEN_MAX_STORED);
    });
  });

  describe("clearAllOneTimeTokens", () => {
    it("clears all tokens", () => {
      createOneTimePairingToken();
      createOneTimePairingToken();
      expect(getOneTimeTokenCount()).toBe(2);

      clearAllOneTimeTokens();
      expect(getOneTimeTokenCount()).toBe(0);
    });
  });
});
