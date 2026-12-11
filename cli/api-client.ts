import type { FetchLike } from "@modelcontextprotocol/client";
import { createHash } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";

import {
  captureOutputSchema,
  forgetOutputSchema,
  listMemoriesResponseSchema,
  preloadResponseSchema,
  projectRecordSchema,
  recallOutputSchema,
  supersedeOutputSchema,
  type CaptureInput,
  type CaptureOutput,
  type ForgetOutput,
  type ListMemoriesResponse,
  type MemoryScope,
  type MemoryType,
  type PreloadResponse,
  type ProjectMutation,
  type ProjectRecord,
  type RecallInput,
  type RecallOutput,
  type SupersedeInput,
  type SupersedeOutput,
} from "../schemas/memory";
import { ensureAccessToken, type MemOAuthProvider } from "./auth/oauth";
import {
  deriveApiBaseUrl,
  resolveCliPaths,
  writePrivateJson,
  type CliPaths,
} from "./config";

const DEFAULT_PRELOAD_CACHE_TTL_MS = 5 * 60 * 1000;

interface CachedPreloadEntry {
  cachedAtMs: number;
  response: PreloadResponse;
}

export interface WhoamiResponse {
  subject: string;
  scopes: string[] | null;
  authenticated: boolean;
}

export interface MemApiClientOptions {
  provider: MemOAuthProvider;
  paths?: CliPaths;
  fetchFn?: FetchLike;
  preloadCacheTtlMs?: number;
}

export class MemApiClient {
  private readonly apiBaseUrl: URL;
  private readonly paths: CliPaths;
  private readonly fetchFn: FetchLike;
  private readonly preloadCacheTtlMs: number;

  constructor(private readonly options: MemApiClientOptions) {
    this.apiBaseUrl = deriveApiBaseUrl(options.provider.serverUrl);
    this.paths = options.paths ?? resolveCliPaths();
    this.fetchFn = options.fetchFn ?? fetch;
    this.preloadCacheTtlMs =
      options.preloadCacheTtlMs ?? DEFAULT_PRELOAD_CACHE_TTL_MS;
  }

  async whoami(): Promise<WhoamiResponse> {
    return (await this.requestJson("api/whoami", {
      method: "GET",
    })) as WhoamiResponse;
  }

  async capture(input: CaptureInput): Promise<CaptureOutput> {
    const raw = await this.requestJson("api/memories", {
      method: "POST",
      body: JSON.stringify(input),
    });
    this.invalidatePreloadCache();
    return captureOutputSchema.parse(raw);
  }

  async recall(input: RecallInput): Promise<RecallOutput> {
    const raw = await this.requestJson("api/memories/recall", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return recallOutputSchema.parse(raw);
  }

  async supersede(input: SupersedeInput): Promise<SupersedeOutput> {
    const raw = await this.requestJson("api/memories/supersede", {
      method: "POST",
      body: JSON.stringify(input),
    });
    this.invalidatePreloadCache();
    return supersedeOutputSchema.parse(raw);
  }

  async forget(id: string): Promise<ForgetOutput> {
    const raw = await this.requestJson(
      `api/memories/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
    this.invalidatePreloadCache();
    return forgetOutputSchema.parse(raw);
  }

  async listMemories(query?: {
    project?: string;
    scope?: MemoryScope;
    type?: MemoryType;
    includeHistory?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<ListMemoriesResponse> {
    const params = new URLSearchParams();
    if (query?.project) params.set("project", query.project);
    if (query?.scope) params.set("scope", query.scope);
    if (query?.type) params.set("type", query.type);
    if (query?.includeHistory) params.set("includeHistory", "true");
    if (query?.limit !== undefined) params.set("limit", String(query.limit));
    if (query?.offset !== undefined) params.set("offset", String(query.offset));

    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    const raw = await this.requestJson(`api/memories${suffix}`, {
      method: "GET",
    });
    return listMemoriesResponseSchema.parse(raw);
  }

  async listProjects(): Promise<ProjectRecord[]> {
    const raw = (await this.requestJson("api/projects", {
      method: "GET",
    })) as { projects?: unknown[] };
    return (raw.projects ?? []).map((item) => projectRecordSchema.parse(item));
  }

  async mutateProject(
    mutation: ProjectMutation,
  ): Promise<{ project?: ProjectRecord; deleted?: string }> {
    const raw = (await this.requestJson("api/projects", {
      method: "POST",
      body: JSON.stringify(mutation),
    })) as { project?: unknown; deleted?: string };
    this.invalidatePreloadCache();
    return {
      project: raw.project ? projectRecordSchema.parse(raw.project) : undefined,
      deleted: raw.deleted,
    };
  }

  async preload(options?: {
    project?: string;
    maxChars?: number;
    timeoutMs?: number;
    bypassCache?: boolean;
  }): Promise<PreloadResponse> {
    const cacheFile = this.preloadCacheFile(options?.project, options?.maxChars);
    const cached = !options?.bypassCache
      ? this.readPreloadCache(cacheFile)
      : null;

    if (
      cached &&
      Date.now() - cached.cachedAtMs <= this.preloadCacheTtlMs
    ) {
      return cached.response;
    }

    try {
      const params = new URLSearchParams();
      if (options?.project) params.set("project", options.project);
      if (options?.maxChars !== undefined) {
        params.set("maxChars", String(options.maxChars));
      }
      const suffix = params.size > 0 ? `?${params.toString()}` : "";
      const raw = await this.requestJson(`api/preload${suffix}`, {
        method: "GET",
        timeoutMs: options?.timeoutMs ?? 1_500,
      });
      const parsed = preloadResponseSchema.parse(raw);
      this.writePreloadCache(cacheFile, parsed);
      return parsed;
    } catch (error) {
      if (cached) {
        return cached.response;
      }
      throw error;
    }
  }

  invalidatePreloadCache(): void {
    if (!existsSync(this.paths.cacheDir)) return;
    try {
      for (const entry of readdirSync(this.paths.cacheDir)) {
        if (entry.startsWith("preload-") && entry.endsWith(".json")) {
          rmSync(join(this.paths.cacheDir, entry), { force: true });
        }
      }
    } catch {
      // Cache cleanup is best-effort
    }
  }

  private preloadCacheFile(project?: string, maxChars?: number): string {
    const key = createHash("sha256")
      .update(
        JSON.stringify({
          server: this.apiBaseUrl.href,
          project: project ?? null,
          maxChars: maxChars ?? null,
        }),
      )
      .digest("hex")
      .slice(0, 20);
    return join(this.paths.cacheDir, `preload-${key}.json`);
  }

  private readPreloadCache(filePath: string): CachedPreloadEntry | null {
    if (!existsSync(filePath)) return null;
    try {
      const raw = JSON.parse(
        readFileSync(filePath, "utf8"),
      ) as CachedPreloadEntry;
      const parsed = preloadResponseSchema.safeParse(raw.response);
      if (!parsed.success || typeof raw.cachedAtMs !== "number") return null;
      return { cachedAtMs: raw.cachedAtMs, response: parsed.data };
    } catch {
      return null;
    }
  }

  private writePreloadCache(
    filePath: string,
    response: PreloadResponse,
  ): void {
    try {
      writePrivateJson(this.paths.cacheDir, filePath, {
        cachedAtMs: Date.now(),
        response,
      } satisfies CachedPreloadEntry);
    } catch {
      // Cache persistence is non-fatal
    }
  }

  private async requestJson(
    relativePath: string,
    init: { method: string; body?: string; timeoutMs?: number },
  ): Promise<unknown> {
    const url = new URL(relativePath, this.apiBaseUrl);

    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await ensureAccessToken(this.options.provider, {
        fetchFn: this.fetchFn,
        forceRefresh: attempt > 0,
        allowInteractive: false,
      });

      const headers = new Headers();
      headers.set("authorization", `Bearer ${token}`);
      if (init.body !== undefined) {
        headers.set("content-type", "application/json");
      }

      const res = await this.fetchFn(url, {
        method: init.method,
        headers,
        body: init.body,
        signal: AbortSignal.timeout(init.timeoutMs ?? 15_000),
      });

      if (res.status === 401 && attempt === 0) {
        continue;
      }

      if (!res.ok) {
        let detail = `HTTP ${res.status}`;
        try {
          const errJson = (await res.json()) as {
            error_description?: string;
            error?: string;
          };
          detail =
            errJson.error_description || errJson.error || `HTTP ${res.status}`;
        } catch {
          // Ignore non-JSON error body
        }
        throw new Error(detail);
      }

      return await res.json();
    }

    throw new Error("Authentication refresh failed.");
  }
}
