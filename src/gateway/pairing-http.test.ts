import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  createOneTimePairingToken,
  clearAllOneTimeTokens,
} from "../infra/one-time-pairing-token.js";
import { handlePairingHttpRequest, type PairingHttpOptions } from "./pairing-http.js";

// Mock request/response helpers
function createMockRequest(
  method: string,
  url: string,
  body?: Record<string, unknown>,
): IncomingMessage {
  const bodyStr = body ? JSON.stringify(body) : "";
  const req = {
    method,
    url,
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(bodyStr)),
    },
    on: vi.fn((event: string, handler: (data?: unknown) => void) => {
      if (event === "data" && bodyStr) {
        process.nextTick(() => handler(Buffer.from(bodyStr)));
      }
      if (event === "end") {
        process.nextTick(() => handler());
      }
      return req;
    }),
    removeListener: vi.fn(() => req),
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;
  return req;
}

function createMockResponse(): ServerResponse & {
  _statusCode: number;
  _body: string;
  _headers: Record<string, string>;
} {
  const res = {
    _statusCode: 200,
    _body: "",
    _headers: {} as Record<string, string>,
    statusCode: 200,
    setHeader(name: string, value: string) {
      this._headers[name.toLowerCase()] = value;
    },
    end(body?: string) {
      this._body = body ?? "";
      this._statusCode = this.statusCode;
    },
    write: vi.fn(),
    getHeader: vi.fn(),
    removeHeader: vi.fn(),
    writeHead: vi.fn(),
  } as unknown as ServerResponse & {
    _statusCode: number;
    _body: string;
    _headers: Record<string, string>;
  };
  return res;
}

describe("handlePairingHttpRequest", () => {
  const defaultOpts: PairingHttpOptions = {
    auth: {
      mode: "token",
      token: "gateway-secret-token",
      allowTailscale: false,
    },
  };

  beforeEach(() => {
    clearAllOneTimeTokens();
  });

  it("ignores non-pairing paths", async () => {
    const req = createMockRequest("POST", "/api/other");
    const res = createMockResponse();

    const handled = await handlePairingHttpRequest(req, res, defaultOpts);
    expect(handled).toBe(false);
  });

  it("rejects non-POST methods", async () => {
    const req = createMockRequest("GET", "/api/pairing/token");
    const res = createMockResponse();

    const handled = await handlePairingHttpRequest(req, res, defaultOpts);
    expect(handled).toBe(true);
    expect(res._statusCode).toBe(405);
  });

  it("rejects missing token field", async () => {
    const req = createMockRequest("POST", "/api/pairing/token", {});
    const res = createMockResponse();

    const handled = await handlePairingHttpRequest(req, res, defaultOpts);
    expect(handled).toBe(true);
    expect(res._statusCode).toBe(400);

    const body = JSON.parse(res._body);
    expect(body.ok).toBe(false);
    expect(body.error.type).toBe("invalid_request");
  });

  it("rejects empty token", async () => {
    const req = createMockRequest("POST", "/api/pairing/token", { token: "" });
    const res = createMockResponse();

    const handled = await handlePairingHttpRequest(req, res, defaultOpts);
    expect(handled).toBe(true);
    expect(res._statusCode).toBe(400);

    const body = JSON.parse(res._body);
    expect(body.ok).toBe(false);
    expect(body.error.type).toBe("invalid_request");
  });

  it("rejects invalid token", async () => {
    const req = createMockRequest("POST", "/api/pairing/token", {
      token: "invalid-token-xyz",
    });
    const res = createMockResponse();

    const handled = await handlePairingHttpRequest(req, res, defaultOpts);
    expect(handled).toBe(true);
    expect(res._statusCode).toBe(401);

    const body = JSON.parse(res._body);
    expect(body.ok).toBe(false);
    expect(body.error.type).toBe("invalid_token");
  });

  it("accepts valid token and returns session token", async () => {
    const { token } = createOneTimePairingToken();
    const req = createMockRequest("POST", "/api/pairing/token", { token });
    const res = createMockResponse();

    const handled = await handlePairingHttpRequest(req, res, defaultOpts);
    expect(handled).toBe(true);
    expect(res._statusCode).toBe(200);

    const body = JSON.parse(res._body);
    expect(body.ok).toBe(true);
    expect(body.sessionToken).toBeDefined();
    expect(body.sessionToken).toBe("gateway-secret-token"); // Returns configured token
  });

  it("rejects already-used token", async () => {
    const { token } = createOneTimePairingToken();

    // First request succeeds
    const req1 = createMockRequest("POST", "/api/pairing/token", { token });
    const res1 = createMockResponse();
    await handlePairingHttpRequest(req1, res1, defaultOpts);
    expect(res1._statusCode).toBe(200);

    // Second request fails (token consumed)
    const req2 = createMockRequest("POST", "/api/pairing/token", { token });
    const res2 = createMockResponse();
    await handlePairingHttpRequest(req2, res2, defaultOpts);
    expect(res2._statusCode).toBe(401);

    const body = JSON.parse(res2._body);
    expect(body.ok).toBe(false);
    expect(body.error.type).toBe("invalid_token");
  });

  it("calls onSessionCreated callback", async () => {
    const { token } = createOneTimePairingToken({
      source: "test-dashboard",
      clientId: "test-client",
    });
    const onSessionCreated = vi.fn();
    const opts: PairingHttpOptions = {
      ...defaultOpts,
      onSessionCreated,
    };

    const req = createMockRequest("POST", "/api/pairing/token", { token });
    const res = createMockResponse();

    await handlePairingHttpRequest(req, res, opts);

    expect(onSessionCreated).toHaveBeenCalledTimes(1);
    expect(onSessionCreated).toHaveBeenCalledWith({
      sessionToken: "gateway-secret-token",
      clientId: "test-client",
      source: "test-dashboard",
    });
  });

  it("generates token when gateway has no configured token", async () => {
    const { token } = createOneTimePairingToken();
    const opts: PairingHttpOptions = {
      auth: {
        mode: "none",
        allowTailscale: false,
      },
    };

    const req = createMockRequest("POST", "/api/pairing/token", { token });
    const res = createMockResponse();

    await handlePairingHttpRequest(req, res, opts);
    expect(res._statusCode).toBe(200);

    const body = JSON.parse(res._body);
    expect(body.ok).toBe(true);
    expect(body.sessionToken).toBeDefined();
    expect(body.sessionToken.length).toBeGreaterThan(0);
  });

  it("rejects invalid JSON body", async () => {
    const req = {
      method: "POST",
      url: "/api/pairing/token",
      headers: {
        "content-type": "application/json",
        "content-length": "10",
      },
      on: vi.fn((event: string, handler: (data?: unknown) => void) => {
        if (event === "data") {
          process.nextTick(() => handler(Buffer.from("not-json")));
        }
        if (event === "end") {
          process.nextTick(() => handler());
        }
        return req;
      }),
      removeListener: vi.fn(() => req),
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as IncomingMessage;
    const res = createMockResponse();

    const handled = await handlePairingHttpRequest(req, res, defaultOpts);
    expect(handled).toBe(true);
    expect(res._statusCode).toBe(400);
  });
});
