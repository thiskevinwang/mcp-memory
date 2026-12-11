import { createClerkClient, type ClerkClient } from "@clerk/backend";

import {
  OAuthError,
  OAuthErrorCode,
  type AuthInfo,
  type OAuthMetadata,
  type OAuthTokenVerifier,
} from "@modelcontextprotocol/server";

const JWT_FORMAT_REGEX = /^[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+$/;
const NON_EXPIRING_TOKEN_WINDOW_SECONDS = 3_600;

interface Options {
  secretKey: string;
  publishableKey: string;
  audience: string;
  clerkClient?: ClerkClient;
}

export class ClerkAuth implements OAuthTokenVerifier {
  private readonly clerk: ClerkClient;
  private readonly pk: string;
  private readonly audience: string;

  constructor(options: Options) {
    if (!options.publishableKey) {
      throw new Error("ClerkAuth: publishableKey is required");
    }
    if (!options.secretKey) {
      throw new Error("ClerkAuth: secretKey is required");
    }

    this.pk = options.publishableKey;
    this.audience = options.audience;
    this.clerk =
      options.clerkClient ??
      createClerkClient({
        publishableKey: options.publishableKey,
        secretKey: options.secretKey,
        audience: this.audience,
      });
  }

  get fapiURL() {
    const encodedDomain = this.pk.split("_").at(-1);
    if (!encodedDomain) {
      throw new Error("ClerkAuth.fapiURL: invalid publishableKey");
    }
    const domain = atob(encodedDomain);
    if (!domain.endsWith("$")) {
      throw new Error(
        "ClerkAuth.fapiURL: publishableKey decoded to invalid value",
      );
    }
    return new URL(`https://${domain.slice(0, -1)}`);
  }

  metadata?: OAuthMetadata;
  async getOAuthMetadata(): Promise<OAuthMetadata> {
    if (!this.metadata) {
      const url = new URL(".well-known/oauth-authorization-server", this.fapiURL);
      this.metadata = (await fetch(url).then((res) =>
        res.json(),
      )) as OAuthMetadata;
    }
    return this.metadata;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    try {
      if (JWT_FORMAT_REGEX.test(token)) {
        return await this.verifyJwtAccessToken(token);
      }
      return await this.verifyOpaqueAccessToken(token);
    } catch (err) {
      console.error("verifyAccessToken:", err);
      throw new OAuthError(OAuthErrorCode.InvalidToken, "Invalid access token");
    }
  }

  private async verifyJwtAccessToken(token: string): Promise<AuthInfo> {
    const req = new Request(this.audience);
    req.headers.set("authorization", `Bearer ${token}`);

    const state = await this.clerk.authenticateRequest(req, {
      acceptsToken: "oauth_token",
      audience: [this.audience],
    });

    if (!state.isAuthenticated) {
      throw new Error(state.message);
    }

    const payload = decodeBase64UrlJson(token.split(".")[1] ?? "");
    const exp =
      typeof payload.exp === "number" && Number.isFinite(payload.exp)
        ? normalizeEpochSeconds(payload.exp)
        : Math.floor(Date.now() / 1_000) + NON_EXPIRING_TOKEN_WINDOW_SECONDS;

    const auth = state.toAuth();
    return {
      token,
      clientId: auth.clientId ?? "",
      scopes: auth.scopes ?? [],
      expiresAt: exp,
      extra: {
        userId: auth.userId,
      },
    };
  }

  private async verifyOpaqueAccessToken(token: string): Promise<AuthInfo> {
    const verified = await this.clerk.idPOAuthAccessToken.verify(token, {
      audience: [this.audience],
    });

    if (verified.revoked || verified.expired) {
      throw new Error("OAuth access token is expired or revoked");
    }

    // Clerk returns resource timestamps in epoch milliseconds, and may return
    // null when an OAuth application issues non-expiring opaque access tokens.
    const expiresAt =
      typeof verified.expiration === "number" &&
      Number.isFinite(verified.expiration)
        ? normalizeEpochSeconds(verified.expiration)
        : Math.floor(Date.now() / 1_000) + NON_EXPIRING_TOKEN_WINDOW_SECONDS;

    return {
      token,
      clientId: verified.clientId,
      scopes: verified.scopes,
      expiresAt,
      extra: {
        userId: verified.subject,
      },
    };
  }
}

export function normalizeEpochSeconds(timestamp: number): number {
  return timestamp > 1e11 ? Math.floor(timestamp / 1_000) : Math.floor(timestamp);
}

export function decodeBase64UrlJson(segment: string): Record<string, unknown> {
  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  const paddingNeeded = (4 - (base64.length % 4)) % 4;
  const padded = `${base64}${"=".repeat(paddingNeeded)}`;
  const decoded = atob(padded);
  const parsed = JSON.parse(decoded) as unknown;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}
