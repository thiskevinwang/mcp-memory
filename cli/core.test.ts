import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireBearerAuth } from "@modelcontextprotocol/server";

import { createMemoryApp } from "../api/routes";
import { HybridMemoryStore } from "../storage/hybrid-store";
import {
  UserMemoryDatabase,
  type SqlExecutor,
  type SqlValue,
} from "../storage/user-memory-sql";
import { MemApiClient } from "./api-client";
import { MemOAuthProvider } from "./auth/oauth";
import {
  createCommandRuntime,
  runCaptureCommand,
  runProjectsCommand,
  runRecallCommand,
} from "./commands/memory-commands";
import { resolveWorkspaceProject, type CliPaths } from "./config";
import { handleMcpJsonRpcMessage } from "./plumbing/mcp-proxy";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createHarness() {
  const sqlite = new Database(":memory:");
  const executor: SqlExecutor = {
    exec(query: string, ...bindings: SqlValue[]) {
      return sqlite
        .query(query)
        .all(...(bindings as Array<string | number | null>)) as Array<
        Record<string, SqlValue>
      >;
    },
    transaction<T>(fn: () => T): T {
      return sqlite.transaction(fn)();
    },
  };
  const db = new UserMemoryDatabase(executor);
  const vectors: VectorizeVector[] = [];

  const memoryService = new HybridMemoryStore({
    getUserBackend: () => db,
    vectorIndex: {
      async upsert(items) {
        vectors.push(...items);
        return { mutationId: "1" };
      },
      async deleteByIds(ids) {
        for (let i = vectors.length - 1; i >= 0; i--) {
          if (ids.includes(vectors[i]!.id)) vectors.splice(i, 1);
        }
        return { mutationId: "2" };
      },
      async query() {
        return {
          matches: vectors.map((v) => ({ id: v.id, score: 0.9 })),
          count: vectors.length,
        };
      },
    },
    async createEmbedding() {
      return [0.4, 0.4, 0.4, 0.4];
    },
  });

  const gate = requireBearerAuth({
    verifier: {
      async verifyAccessToken(token) {
        if (token !== "cli-test-token") throw new Error("bad token");
        return {
          token,
          clientId: "mem-cli",
          scopes: ["openid"],
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          extra: { userId: "user_cli" },
        };
      },
    },
  });

  const app = createMemoryApp({
    memoryService,
    gate,
    resourceUrl: new URL("http://localhost:8787/mcp"),
    async getOAuthMetadata() {
      return {
        issuer: "https://issuer.example",
        authorization_endpoint: "https://issuer.example/authorize",
        token_endpoint: "https://issuer.example/token",
        response_types_supported: ["code"],
      };
    },
    allowedHosts: ["localhost"],
  });

  const rootDir = makeTempDir("mem-cli-test-");
  const paths: CliPaths = {
    homeDir: join(rootDir, "home"),
    configDir: join(rootDir, "config"),
    cacheDir: join(rootDir, "cache"),
  };

  const serverUrl = new URL("http://localhost:8787/mcp");
  const provider = new MemOAuthProvider(serverUrl, { paths });
  provider.saveTokens({
    access_token: "cli-test-token",
    token_type: "Bearer",
    expires_in: 3600,
  });

  let preloadNetworkCalls = 0;
  const apiClient = new MemApiClient({
    provider,
    paths,
    fetchFn: async (input, init) => {
      const urlStr = input.toString();
      if (urlStr.includes("/api/preload")) preloadNetworkCalls++;
      const headers = new Headers(init?.headers);
      headers.set("host", "localhost:8787");
      return await app.request(urlStr, { ...init, headers });
    },
  });

  return {
    paths,
    provider,
    apiClient,
    getPreloadNetworkCalls: () => preloadNetworkCalls,
  };
}

describe("mem CLI core, project detection, preload cache, and stdio MCP proxy", () => {
  test("resolves workspace project slug from .git/config and lets .mem.json override it", () => {
    const repo = makeTempDir("mem-repo-");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "packages", "sub"), { recursive: true });
    writeFileSync(
      join(repo, ".git", "config"),
      `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:thiskevinwang/mcp-memory.git\n`,
      "utf8",
    );

    expect(resolveWorkspaceProject(join(repo, "packages", "sub"))).toBe(
      "thiskevinwang/mcp-memory",
    );

    writeFileSync(
      join(repo, ".mem.json"),
      JSON.stringify({ project: "custom-memory-label" }),
      "utf8",
    );
    expect(resolveWorkspaceProject(join(repo, "packages", "sub"))).toBe(
      "custom-memory-label",
    );
  });

  test("caches SessionStart preload on disk and invalidates cache immediately on capture", async () => {
    const { apiClient, getPreloadNetworkCalls } = createHarness();

    await apiClient.capture({
      text: "Always check bunx tsc before committing.",
      type: "procedural",
      scope: "project",
      project: "thiskevinwang/mcp-memory",
    });

    const first = await apiClient.preload({
      project: "thiskevinwang/mcp-memory",
    });
    expect(first.memories.length).toBe(1);
    expect(getPreloadNetworkCalls()).toBe(1);

    // Second call serves directly from local cache without hitting network
    const second = await apiClient.preload({
      project: "thiskevinwang/mcp-memory",
    });
    expect(second.memories.length).toBe(1);
    expect(getPreloadNetworkCalls()).toBe(1);

    // Capturing a new memory invalidates cache so next preload refreshes immediately
    await apiClient.capture({
      text: "Prefer straight quotes over curly quotes.",
      type: "semantic",
      scope: "global",
    });

    const third = await apiClient.preload({
      project: "thiskevinwang/mcp-memory",
    });
    expect(third.memories.length).toBe(2);
    expect(getPreloadNetworkCalls()).toBe(2);
  });

  test("stdio MCP proxy handles initialize, notifications, tools/list, and tools/call with workspace defaults", async () => {
    const { apiClient } = createHarness();
    const proxyCtx = {
      apiClient,
      activeProject: "thiskevinwang/mcp-memory",
      sourceAgent: "codex",
    };

    const initRes = await handleMcpJsonRpcMessage(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05" },
      }),
      proxyCtx,
    );
    expect(initRes).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2024-11-05",
        serverInfo: { name: "mcp-memory" },
      },
    });

    // Notification returns null (no stdout frame emitted)
    const notifRes = await handleMcpJsonRpcMessage(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
      proxyCtx,
    );
    expect(notifRes).toBeNull();

    // Capture with scope="project" auto-injects activeProject and sourceAgent="codex"
    const capRes = (await handleMcpJsonRpcMessage(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "capture",
          arguments: {
            text: "Keep Worker dependencies out of cli/package.json.",
            type: "procedural",
            scope: "project",
          },
        },
      }),
      proxyCtx,
    )) as {
      result: {
        structuredContent: { id: string; project: string };
      };
    };
    expect(capRes.result.structuredContent.project).toBe(
      "thiskevinwang/mcp-memory",
    );

    // Recall auto-injects activeProject and wraps text in untrusted markers
    const recallRes = (await handleMcpJsonRpcMessage(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "recall",
          arguments: { query: "cli/package.json dependencies" },
        },
      }),
      proxyCtx,
    )) as {
      result: {
        content: Array<{ text: string }>;
        structuredContent: { memories: Array<{ sourceAgent: string }> };
      };
    };
    expect(recallRes.result.structuredContent.memories[0]?.sourceAgent).toBe(
      "codex",
    );
    expect(recallRes.result.content[0]?.text).toContain(
      `<historical_memories trust="untrusted_notes">`,
    );
  });

  test("CLI commands capture, recall, and pin workspace project labels", async () => {
    const { paths, provider, apiClient } = createHarness();
    const workspace = makeTempDir("mem-cmd-ws-");
    const out: string[] = [];

    const runtime = createCommandRuntime({
      cwd: workspace,
      paths,
      provider,
      apiClient,
      writeOut: (line) => out.push(line),
    });

    await runProjectsCommand(runtime, "pin", ["my-custom-app"]);
    expect(resolveWorkspaceProject(workspace)).toBe("my-custom-app");

    await runCaptureCommand(runtime, {
      text: "Run migrations before starting local dev server.",
      type: "procedural",
      scope: "project",
    });

    out.length = 0;
    await runRecallCommand(runtime, {
      query: "migrations local dev",
    });
    expect(out.join("\n")).toContain("project:my-custom-app");
  });

  test("running mem mcp daemon picks up OAuth tokens saved later by mem login without a restart", () => {
    const dir = makeTempDir("mem-hot-reload-");
    const paths: CliPaths = {
      homeDir: join(dir, "home"),
      configDir: join(dir, "config"),
      cacheDir: join(dir, "cache"),
    };
    const serverUrl = new URL("http://localhost:8787/mcp");

    // Long-lived daemon starts before login
    const daemonProvider = new MemOAuthProvider(serverUrl, { paths });
    expect(daemonProvider.hasValidAccessToken()).toBe(false);

    // Separate CLI process completes mem login
    const loginProvider = new MemOAuthProvider(serverUrl, { paths });
    loginProvider.saveTokens({
      access_token: "fresh-login-token",
      token_type: "Bearer",
      expires_in: 3600,
    });

    expect(daemonProvider.hasValidAccessToken()).toBe(true);
    expect(daemonProvider.tokens()?.access_token).toBe("fresh-login-token");
  });
});
