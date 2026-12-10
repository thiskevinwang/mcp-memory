import { createClerkClient, type ClerkClient } from "@clerk/backend";

import {
  OAuthError,
  OAuthErrorCode,
  type AuthInfo,
  type OAuthTokenVerifier,
  type OAuthMetadata,
} from "@modelcontextprotocol/server";

interface Options {
  secretKey: string;
  publishableKey: string;
  audience: string;
}

export class ClerkAuth implements OAuthTokenVerifier {
  private readonly clerk: ClerkClient;
  private readonly pk: string;
  private readonly audience: string;

  constructor(options: Options) {
    if (!options.publishableKey)
      throw new Error("ClerkAuth: publishableKey is required");
    if (!options.secretKey) throw new Error("ClerkAuth: secretKey is required");

    this.pk = options.publishableKey;
    this.audience = options.audience;
    this.clerk = createClerkClient({
      publishableKey: options.publishableKey,
      secretKey: options.secretKey,
      audience: this.audience,
    });
  }

  get fapiURL() {
    const encodedDomain = this.pk.split("_").at(-1);
    if (!encodedDomain)
      throw new Error("ClerkAuth.fapiURL: invalid publisahbleKey");
    const domain = atob(encodedDomain);
    if (!domain.endsWith("$"))
      throw new Error(
        "ClerkAuth.fapiURL: publisahbleKey decoded to invalid value",
      );
    return new URL(`https://${domain.slice(0, -1)}`);
  }

  metadata?: OAuthMetadata;
  async getOAuthMetadata(): Promise<OAuthMetadata> {
    if (!this.metadata) {
      const url = new URL(".well-known/oauth-authorization-server", this.fapiURL);
      this.metadata = (await fetch(url).then((res) => res.json())) as OAuthMetadata;
    }
    return this.metadata;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    // TODO: Which API is ideal?
    // 1. await this.clerk.idPOAuthAccessToken.verify(token);
    // 2  await this.clerk.authenticateRequest(req, { acceptsToken: "oauth_token", audience: [this.audience] });

    try {
      const req = new Request(this.audience);
      req.headers.set("authorization", `Bearer ${token}`);

      const state = await this.clerk.authenticateRequest(req, {
        acceptsToken: "oauth_token",
        audience: [
          // e.g. This MCP server expects tokens w/ aud = "http://localhost:8787/mcp"
          this.audience,
        ],
      });

      if (!state.isAuthenticated) throw new Error(state.message);
      // clerk doesn't return expiresAt epoch(sec), so decode the token , IF it's a JWT

      /** epoch seconds */
      let expiresAt: number | undefined;
      if (state.token?.startsWith("eyJ")) {
        const parts = state.token.split(".");
        if (parts.length === 3) {
          const payload = JSON.parse(atob(parts[1]));
          expiresAt = payload.exp;
        }
      }
      const auth = state.toAuth();

      return {
        token,
        clientId: auth.clientId,
        scopes: auth.scopes,
        expiresAt: expiresAt,
        extra: {
          userId: auth.userId,
        },
      };
    } catch (err) {
      console.error("verifyAccessToken:", err);
      throw new OAuthError(OAuthErrorCode.InvalidToken, "Invalid access token");
    }
  }
}
