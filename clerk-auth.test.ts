import { describe, expect, test } from "bun:test";
import type { ClerkClient } from "@clerk/backend";
import { requireBearerAuth } from "@modelcontextprotocol/server";

import { ClerkAuth } from "./clerk-auth";

const TEST_PK = "pk_live_Y2xlcmsudGhla2V2aW53YW5nLmNvbSQ";
const TEST_AUD = "https://mcp-memory.thekevinwang.workers.dev/mcp";

function toBase64Url(obj: unknown): string {
  return btoa(JSON.stringify(obj))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

describe("ClerkAuth OAuth token verification", () => {
  test("verifies opaque oat_ tokens with millisecond expiration and satisfies requireBearerAuth", async () => {
    const futureMs = Date.now() + 300_000;
    const fakeClerk = {
      idPOAuthAccessToken: {
        async verify(token: string, opts?: { audience?: string | string[] }) {
          expect(token).toBe("oat_opaque_token_123");
          expect(opts?.audience).toEqual([TEST_AUD]);
          return {
            id: "oat_id_1",
            clientId: "client_123",
            type: "oauth_token",
            subject: "user_opaque",
            scopes: ["openid", "profile"],
            revoked: false,
            revocationReason: null,
            expired: false,
            expiration: futureMs,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            aud: [TEST_AUD],
          };
        },
      },
    } as unknown as ClerkClient;

    const verifier = new ClerkAuth({
      publishableKey: TEST_PK,
      secretKey: "sk_stub",
      audience: TEST_AUD,
      clerkClient: fakeClerk,
    });
    const gate = requireBearerAuth({ verifier });

    const req = new Request(TEST_AUD, {
      headers: { authorization: "Bearer oat_opaque_token_123" },
    });
    const res = await gate(req);
    expect(res instanceof Response).toBe(false);
    if (!(res instanceof Response)) {
      expect(res.extra?.userId).toBe("user_opaque");
      expect(res.expiresAt).toBe(Math.floor(futureMs / 1_000));
    }
  });

  test("handles non-expiring opaque oat_ tokens where Clerk returns expiration: null", async () => {
    const fakeClerk = {
      idPOAuthAccessToken: {
        async verify() {
          return {
            id: "oat_id_2",
            clientId: "client_123",
            type: "oauth_token",
            subject: "user_non_expiring",
            scopes: ["openid"],
            revoked: false,
            revocationReason: null,
            expired: false,
            expiration: null,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            aud: [TEST_AUD],
          };
        },
      },
    } as unknown as ClerkClient;

    const verifier = new ClerkAuth({
      publishableKey: TEST_PK,
      secretKey: "sk_stub",
      audience: TEST_AUD,
      clerkClient: fakeClerk,
    });
    const gate = requireBearerAuth({ verifier });

    const req = new Request(TEST_AUD, {
      headers: { authorization: "Bearer oat_non_expiring_456" },
    });
    const res = await gate(req);
    expect(res instanceof Response).toBe(false);
    if (!(res instanceof Response)) {
      expect(res.extra?.userId).toBe("user_non_expiring");
      expect(typeof res.expiresAt).toBe("number");
    }
  });

  test("rejects revoked opaque tokens with 401 challenge", async () => {
    const fakeClerk = {
      idPOAuthAccessToken: {
        async verify() {
          return {
            id: "oat_id_3",
            clientId: "client_123",
            type: "oauth_token",
            subject: "user_revoked",
            scopes: [],
            revoked: true,
            revocationReason: "revoked_by_user",
            expired: false,
            expiration: null,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
        },
      },
    } as unknown as ClerkClient;

    const verifier = new ClerkAuth({
      publishableKey: TEST_PK,
      secretKey: "sk_stub",
      audience: TEST_AUD,
      clerkClient: fakeClerk,
    });
    const gate = requireBearerAuth({ verifier });

    const req = new Request(TEST_AUD, {
      headers: { authorization: "Bearer oat_revoked" },
    });
    const res = await gate(req);
    expect(res instanceof Response).toBe(true);
    if (res instanceof Response) {
      expect(res.status).toBe(401);
    }
  });

  test("decodes base64url JWT exp claims containing - and _ characters", async () => {
    const expSec = Math.floor(Date.now() / 1_000) + 600;
    const header = toBase64Url({ alg: "RS256", typ: "at+jwt" });
    const payload = toBase64Url({
      sub: "user_jwt_??>>",
      exp: expSec,
      aud: TEST_AUD,
    });
    const jwt = `${header}.${payload}.sig_part`;

    const fakeClerk = {
      async authenticateRequest() {
        return {
          isAuthenticated: true,
          token: jwt,
          toAuth() {
            return {
              userId: "user_jwt",
              clientId: "client_jwt",
              scopes: ["openid"],
            };
          },
        };
      },
    } as unknown as ClerkClient;

    const verifier = new ClerkAuth({
      publishableKey: TEST_PK,
      secretKey: "sk_stub",
      audience: TEST_AUD,
      clerkClient: fakeClerk,
    });
    const gate = requireBearerAuth({ verifier });

    const req = new Request(TEST_AUD, {
      headers: { authorization: `Bearer ${jwt}` },
    });
    const res = await gate(req);
    expect(res instanceof Response).toBe(false);
    if (!(res instanceof Response)) {
      expect(res.extra?.userId).toBe("user_jwt");
      expect(res.expiresAt).toBe(expSec);
    }
  });
});
