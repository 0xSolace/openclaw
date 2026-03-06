import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  clearAllOneTimeTokens,
  getOneTimeTokenCount,
  ONE_TIME_TOKEN_TTL_MS,
} from "../../infra/one-time-pairing-token.js";
import { pairingTokenHandlers } from "./pairing-token.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

// Create a minimal mock context
function createMockContext(): GatewayRequestHandlerOptions["context"] {
  return {
    logGateway: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    // Other context properties not needed for these tests
  } as unknown as GatewayRequestHandlerOptions["context"];
}

function createMockOptions(params: Record<string, unknown> = {}): GatewayRequestHandlerOptions {
  const respond = vi.fn();
  return {
    req: { method: "test", id: "1", params },
    params,
    client: null,
    isWebchatConnect: () => false,
    respond,
    context: createMockContext(),
  };
}

describe("pairingTokenHandlers", () => {
  beforeEach(() => {
    clearAllOneTimeTokens();
  });

  describe("pairing.token.create", () => {
    it("creates a token with default params", async () => {
      const opts = createMockOptions({});
      await pairingTokenHandlers["pairing.token.create"](opts);

      expect(opts.respond).toHaveBeenCalledTimes(1);
      const [ok, payload] = (opts.respond as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(ok).toBe(true);
      expect(payload).toBeDefined();
      expect(payload.token).toBeDefined();
      expect(typeof payload.token).toBe("string");
      expect(payload.token.length).toBeGreaterThan(0);
      expect(payload.expiresAtMs).toBeGreaterThan(Date.now());
      expect(payload.ttlMs).toBe(ONE_TIME_TOKEN_TTL_MS);
    });

    it("creates a token with source and clientId", async () => {
      const opts = createMockOptions({
        source: "dashboard",
        clientId: "browser-123",
      });
      await pairingTokenHandlers["pairing.token.create"](opts);

      expect(opts.respond).toHaveBeenCalledTimes(1);
      const [ok, payload] = (opts.respond as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(ok).toBe(true);
      expect(payload.token).toBeDefined();

      // Log should have been called with source/clientId
      expect(opts.context.logGateway.info).toHaveBeenCalled();
    });

    it("rejects invalid source type", async () => {
      const opts = createMockOptions({ source: 123 });
      await pairingTokenHandlers["pairing.token.create"](opts);

      expect(opts.respond).toHaveBeenCalledTimes(1);
      const [ok, , error] = (opts.respond as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(ok).toBe(false);
      expect(error).toBeDefined();
      expect(error.message).toContain("source must be a string");
    });

    it("rejects invalid clientId type", async () => {
      const opts = createMockOptions({ clientId: { nested: true } });
      await pairingTokenHandlers["pairing.token.create"](opts);

      expect(opts.respond).toHaveBeenCalledTimes(1);
      const [ok, , error] = (opts.respond as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(ok).toBe(false);
      expect(error).toBeDefined();
      expect(error.message).toContain("clientId must be a string");
    });

    it("increases token count after creation", async () => {
      expect(getOneTimeTokenCount()).toBe(0);

      const opts = createMockOptions({});
      await pairingTokenHandlers["pairing.token.create"](opts);

      expect(getOneTimeTokenCount()).toBe(1);
    });
  });

  describe("pairing.token.status", () => {
    it("returns status with no active tokens", async () => {
      const opts = createMockOptions({});
      await pairingTokenHandlers["pairing.token.status"](opts);

      expect(opts.respond).toHaveBeenCalledTimes(1);
      const [ok, payload] = (opts.respond as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(ok).toBe(true);
      expect(payload.activeTokenCount).toBe(0);
      expect(payload.ttlMs).toBe(ONE_TIME_TOKEN_TTL_MS);
    });

    it("returns correct count after creating tokens", async () => {
      // Create some tokens
      const createOpts1 = createMockOptions({});
      await pairingTokenHandlers["pairing.token.create"](createOpts1);

      const createOpts2 = createMockOptions({});
      await pairingTokenHandlers["pairing.token.create"](createOpts2);

      // Check status
      const statusOpts = createMockOptions({});
      await pairingTokenHandlers["pairing.token.status"](statusOpts);

      const [ok, payload] = (statusOpts.respond as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(ok).toBe(true);
      expect(payload.activeTokenCount).toBe(2);
    });
  });
});
