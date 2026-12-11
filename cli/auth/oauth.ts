import {
  auth,
  StreamableHTTPClientTransport,
  type FetchLike,
  type OAuthClientInformationContext,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

import {
  resolveCliPaths,
  writePrivateJson,
  type CliPaths,
} from "../config";

const EXPIRY_BUFFER_MS = 60_000;

export class NotAuthenticatedError extends Error {
  constructor(
    message = "Not signed in to mcp-memory. Run 'mem login' or 'mem agent setup' in your terminal.",
  ) {
    super(message);
    this.name = "NotAuthenticatedError";
  }
}

interface SavedOAuthState {
  clients: Record<string, StoredOAuthClientInformation>;
  tokens?: StoredOAuthTokens;
  expiresAt?: number;
  discovery?: OAuthDiscoveryState;
}

export interface MemOAuthProviderOptions {
  paths?: CliPaths;
  allowBrowserRedirect?: boolean;
  redirectPort?: number;
  onAuthUrl?: (url: URL) => void;
  launchBrowser?: (url: URL) => Promise<void>;
}

export class MemOAuthProvider implements OAuthClientProvider {
  private saved: SavedOAuthState = { clients: {} };
  private verifier?: string;
  private lastState?: string;
  readonly path: string;
  readonly directory: string;
  readonly redirectUrl: string;
  readonly clientMetadata: OAuthClientMetadata;
  allowBrowserRedirect: boolean;
  finishAuth?: (params: URLSearchParams) => Promise<void>;
  private readonly onAuthUrl?: (url: URL) => void;
  private readonly launchBrowser: (url: URL) => Promise<void>;

  constructor(
    readonly serverUrl: URL,
    options: MemOAuthProviderOptions = {},
  ) {
    const paths = options.paths ?? resolveCliPaths();
    this.directory = paths.configDir;
    const key = createHash("sha256").update(serverUrl.href).digest("hex");
    this.path = join(this.directory, `oauth-${key}.json`);
    const port = options.redirectPort ?? 8090;
    this.redirectUrl = `http://localhost:${port}/callback`;
    this.clientMetadata = {
      client_name: "mem CLI",
      redirect_uris: [this.redirectUrl],
      application_type: "native",
    };
    this.allowBrowserRedirect = options.allowBrowserRedirect ?? false;
    this.onAuthUrl = options.onAuthUrl;
    this.launchBrowser = options.launchBrowser ?? defaultOpenBrowser;

    this.reloadFromDisk();
  }

  private reloadFromDisk(): void {
    if (!existsSync(this.path)) {
      this.saved = { clients: {} };
      return;
    }
    try {
      const parsed = JSON.parse(
        readFileSync(this.path, "utf8"),
      ) as SavedOAuthState;
      if (parsed && typeof parsed.clients === "object" && parsed.clients) {
        this.saved = parsed;
      }
    } catch {
      // Ignore unreadable or malformed token store until auth is required
    }
  }

  private persist(): void {
    writePrivateJson(this.directory, this.path, this.saved);
  }

  hasValidAccessToken(nowMs = Date.now()): boolean {
    this.reloadFromDisk();
    const tokens = this.saved.tokens;
    if (!tokens?.access_token) return false;
    if (
      this.saved.expiresAt !== undefined &&
      this.saved.expiresAt <= nowMs + EXPIRY_BUFFER_MS
    ) {
      return false;
    }
    return true;
  }

  hasStoredSession(): boolean {
    this.reloadFromDisk();
    return Boolean(
      this.saved.tokens?.access_token || this.saved.tokens?.refresh_token,
    );
  }

  expiresAt(): number | undefined {
    this.reloadFromDisk();
    return this.saved.expiresAt;
  }

  clientInformation(ctx?: OAuthClientInformationContext) {
    this.reloadFromDisk();
    return ctx ? this.saved.clients[ctx.issuer] : undefined;
  }

  saveClientInformation(
    info: StoredOAuthClientInformation,
    ctx?: OAuthClientInformationContext,
  ): void {
    this.reloadFromDisk();
    const issuer = ctx?.issuer ?? info.issuer;
    if (!issuer) throw new Error("Client credentials require an issuer.");
    this.saved.clients[issuer] = { ...info, issuer };
    this.persist();
  }

  tokens(ctx?: OAuthClientInformationContext) {
    this.reloadFromDisk();
    const tokens = this.saved.tokens;
    if (!tokens) return undefined;
    if (ctx && tokens.issuer && tokens.issuer !== ctx.issuer) {
      return undefined;
    }
    return tokens;
  }

  saveTokens(
    tokens: StoredOAuthTokens,
    ctx?: OAuthClientInformationContext,
  ): void {
    this.saved.tokens = {
      ...tokens,
      issuer: ctx?.issuer ?? tokens.issuer,
    };
    this.saved.expiresAt =
      tokens.expires_in === undefined
        ? undefined
        : Date.now() + tokens.expires_in * 1000;
    this.persist();
  }

  state(): string {
    this.lastState = crypto.randomUUID();
    return this.lastState;
  }

  saveDiscoveryState(discovery: OAuthDiscoveryState): void {
    this.saved.discovery = discovery;
    this.persist();
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    this.reloadFromDisk();
    return this.saved.discovery;
  }

  async redirectToAuthorization(url: URL): Promise<void> {
    if (!this.allowBrowserRedirect) {
      throw new NotAuthenticatedError();
    }
    if (!this.finishAuth || !this.lastState) {
      throw new Error("OAuth callback handler is not initialized.");
    }
    this.onAuthUrl?.(url);
    await receiveBrowserCallback({
      redirectUrl: this.redirectUrl,
      authorizationUrl: url,
      expectedState: this.lastState,
      finishAuth: this.finishAuth,
      launchBrowser: this.launchBrowser,
    });
  }

  saveCodeVerifier(value: string): void {
    this.verifier = value;
  }

  codeVerifier(): string {
    if (!this.verifier) throw new Error("Missing PKCE code verifier.");
    return this.verifier;
  }

  invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ): void {
    if (scope === "all") {
      this.saved = { clients: {} };
      this.verifier = undefined;
      if (existsSync(this.path)) {
        rmSync(this.path, { force: true });
      }
      return;
    }
    if (scope === "client") this.saved.clients = {};
    if (scope === "tokens") {
      delete this.saved.tokens;
      delete this.saved.expiresAt;
    }
    if (scope === "verifier") this.verifier = undefined;
    if (scope === "discovery") delete this.saved.discovery;
    this.persist();
  }
}

export async function loginInteractive(
  provider: MemOAuthProvider,
  options?: { fetchFn?: FetchLike; forceReauthorization?: boolean },
): Promise<void> {
  const prev = provider.allowBrowserRedirect;
  provider.allowBrowserRedirect = true;
  const transport = new StreamableHTTPClientTransport(provider.serverUrl, {
    authProvider: provider,
    fetch: options?.fetchFn,
  });
  provider.finishAuth = (params) => transport.finishAuth(params);
  try {
    await auth(provider, {
      serverUrl: provider.serverUrl,
      fetchFn: options?.fetchFn,
      forceReauthorization: options?.forceReauthorization ?? true,
    });
  } finally {
    provider.allowBrowserRedirect = prev;
    await transport.close();
  }
}

export async function ensureAccessToken(
  provider: MemOAuthProvider,
  options?: {
    fetchFn?: FetchLike;
    forceRefresh?: boolean;
    allowInteractive?: boolean;
  },
): Promise<string> {
  if (!options?.forceRefresh && provider.hasValidAccessToken()) {
    const current = provider.tokens()?.access_token;
    if (current) return current;
  }

  if (!provider.hasStoredSession() && !options?.allowInteractive) {
    throw new NotAuthenticatedError();
  }

  const prev = provider.allowBrowserRedirect;
  provider.allowBrowserRedirect = options?.allowInteractive ?? false;
  const transport = new StreamableHTTPClientTransport(provider.serverUrl, {
    authProvider: provider,
    fetch: options?.fetchFn,
  });
  provider.finishAuth = (params) => transport.finishAuth(params);

  try {
    await auth(provider, {
      serverUrl: provider.serverUrl,
      fetchFn: options?.fetchFn,
    });
  } finally {
    provider.allowBrowserRedirect = prev;
    await transport.close();
  }

  const refreshed = provider.tokens()?.access_token;
  if (!refreshed) {
    throw new NotAuthenticatedError();
  }
  return refreshed;
}

export async function receiveBrowserCallback(options: {
  redirectUrl: string;
  authorizationUrl: URL;
  expectedState: string;
  finishAuth: (params: URLSearchParams) => Promise<void>;
  launchBrowser?: (url: URL) => Promise<void>;
  timeoutMs?: number;
}): Promise<void> {
  const redirect = new URL(options.redirectUrl);
  const launch = options.launchBrowser ?? defaultOpenBrowser;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onInterrupt = () => {};
  const server = createServer();

  try {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      let handled = false;
      onInterrupt = () => rejectPromise(new Error("Sign-in cancelled."));
      process.once("SIGINT", onInterrupt);
      timer = setTimeout(
        () => rejectPromise(new Error("Browser sign-in timed out.")),
        options.timeoutMs ?? 300_000,
      );
      server.once("error", rejectPromise);
      server.on("request", async (req, res) => {
        const incoming = new URL(req.url ?? "/", redirect);
        if (req.method !== "GET" || incoming.pathname !== redirect.pathname) {
          res.writeHead(404).end();
          return;
        }
        if (
          !options.expectedState ||
          incoming.searchParams.get("state") !== options.expectedState
        ) {
          res.writeHead(400).end("Invalid OAuth state.");
          rejectPromise(new Error("OAuth state mismatch."));
          return;
        }
        if (handled) {
          res.writeHead(409).end();
          return;
        }
        handled = true;
        try {
          await options.finishAuth(incoming.searchParams);
          res
            .writeHead(200, { "content-type": "text/plain; charset=utf-8" })
            .end("mem sign-in complete. You can close this tab.");
          resolvePromise();
        } catch (error) {
          res.writeHead(400).end("Sign-in failed.");
          rejectPromise(error);
        }
      });
      server.listen(Number(redirect.port), "127.0.0.1", () => {
        launch(options.authorizationUrl).catch(rejectPromise);
      });
    });
  } finally {
    if (timer) clearTimeout(timer);
    process.off("SIGINT", onInterrupt);
    server.close();
    server.closeIdleConnections();
  }
}

function defaultOpenBrowser(url: URL): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const opener =
      process.platform === "darwin"
        ? "open"
        : process.platform === "win32"
          ? "cmd"
          : "xdg-open";
    const args =
      process.platform === "win32" ? ["/c", "start", "", url.href] : [url.href];
    const child = spawn(opener, args, { stdio: "ignore" });
    child.once("error", rejectPromise);
    child.once("exit", (code) => {
      if (code === 0) resolvePromise();
      else {
        rejectPromise(
          new Error(`Could not open browser automatically. Open: ${url.href}`),
        );
      }
    });
  });
}
