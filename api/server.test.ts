import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { requireBearerAuth } from "@modelcontextprotocol/server";

import { createMemoryApp } from "@/api/routes";
import {
  HybridMemoryStore,
  type VectorIndexClient,
} from "@/storage/hybrid-store";
import {
  UserMemoryDatabase,
  type SqlExecutor,
  type SqlValue,
} from "@/storage/user-memory-sql";

function createInProcessTestApp() {
  const dbs = new Map<string, UserMemoryDatabase>();
  const vectors: VectorizeVector[] = [];

  const vectorIndex: VectorIndexClient = {
    async upsert(items) {
      for (const item of items) {
        const idx = vectors.findIndex((v) => v.id === item.id);
        if (idx >= 0) vectors[idx] = item;
        else vectors.push(item);
      }
      return { mutationId: "m-1" };
    },
    async deleteByIds(ids) {
      for (let i = vectors.length - 1; i >= 0; i--) {
        if (ids.includes(vectors[i]!.id)) vectors.splice(i, 1);
      }
      return { mutationId: "m-2" };
    },
    async query(_vec, options) {
      const filtered = vectors
        .filter((v) => !options.namespace || v.namespace === options.namespace)
        .slice(0, options.topK ?? 5)
        .map((v) => ({ id: v.id, score: 0.88 }));
      return { matches: filtered, count: filtered.length };
    },
  };

  const memoryService = new HybridMemoryStore({
    getUserBackend(userId) {
      let db = dbs.get(userId);
      if (!db) {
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
        db = new UserMemoryDatabase(executor);
        dbs.set(userId, db);
      }
      return db;
    },
    vectorIndex,
    async createEmbedding() {
      return [0.5, 0.5, 0.5, 0.5];
    },
    async classifyMemory(ctx) {
      return {
        type: ctx.providedType ?? "semantic",
        scope: ctx.providedProject ? "project" : (ctx.providedScope ?? "global"),
        project: ctx.providedProject ?? null,
      };
    },
  });

  const gate = requireBearerAuth({
    verifier: {
      async verifyAccessToken(token) {
        if (token !== "valid-token") {
          throw new Error("Invalid token");
        }
        return {
          token,
          clientId: "cli-client",
          scopes: ["openid"],
          expiresAt: Math.floor(Date.now() / 1000) + 600,
          extra: { userId: "user_abc" },
        };
      },
    },
  });

  return createMemoryApp({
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
}

describe("Worker HTTP /mcp and /api/* routes", () => {
  test("allows public tools/list without auth while challenging unauthenticated capture and /api/* calls", async () => {
    const app = createInProcessTestApp();

    const spoofedRes = await app.request("http://localhost:8787/mcp", {
      method: "POST",
      headers: {
        host: "evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(spoofedRes.status).toBe(403);

    const publicClient = new Client(
      { name: "test-public", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    const publicTransport = new StreamableHTTPClientTransport(
      new URL("http://localhost:8787/mcp"),
      {
        fetch: async (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set("host", "localhost:8787");
          return await app.request(input.toString(), { ...init, headers });
        },
      },
    );
    await publicClient.connect(publicTransport);
    const { tools } = await publicClient.listTools();
    await publicClient.close();

    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "capture",
      "forget",
      "recall",
      "supersede",
      "whoami",
    ]);

    const unauthPreload = await app.request("http://localhost:8787/api/preload", {
      headers: { host: "localhost:8787" },
    });
    expect(unauthPreload.status).toBe(401);
  });

  test("executes MCP capture, recall with untrusted markers, supersede, forget, and /api/preload + /api/projects", async () => {
    const app = createInProcessTestApp();
    const authHeaders = {
      host: "localhost:8787",
      "content-type": "application/json",
      authorization: "Bearer valid-token",
    };
    const getAuthHeaders = {
      host: "localhost:8787",
      authorization: "Bearer valid-token",
    };

    const mcpClient = new Client(
      { name: "test-authed", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(
      new URL("http://localhost:8787/mcp"),
      {
        fetch: async (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set("host", "localhost:8787");
          headers.set("authorization", "Bearer valid-token");
          return await app.request(input.toString(), { ...init, headers });
        },
      },
    );
    await mcpClient.connect(transport);

    const capResult = await mcpClient.callTool({
      name: "capture",
      arguments: {
        text: "Run wrangler types before tsc when bindings change.",
        type: "procedural",
        scope: "project",
        project: "thiskevinwang/mcp-memory",
        sourceAgent: "antigravity",
      },
    });
    const capStructured = capResult.structuredContent as {
      id: string;
      type: string;
    };
    const firstId = capStructured.id;
    expect(capStructured.type).toBe("procedural");

    const recallResult = await mcpClient.callTool({
      name: "recall",
      arguments: {
        query: "wrangler types tsc",
        project: "thiskevinwang/mcp-memory",
      },
    });
    await mcpClient.close();

    const recallStructured = recallResult.structuredContent as {
      memories: Array<{ id: string }>;
    };
    const recallContent = recallResult.content as Array<{ text: string }>;
    expect(recallStructured.memories[0]?.id).toBe(firstId);
    expect(recallContent[0]?.text).toContain(
      `<historical_memories trust="untrusted_notes">`,
    );

    // Preload via /api/preload
    const preloadRes = await app.request(
      "http://localhost:8787/api/preload?project=thiskevinwang%2Fmcp-memory",
      { headers: getAuthHeaders },
    );
    expect(preloadRes.status).toBe(200);
    const preloadJson = (await preloadRes.json()) as {
      formattedContext: string;
      memories: Array<{ id: string }>;
    };
    expect(preloadJson.memories[0]?.id).toBe(firstId);
    expect(preloadJson.formattedContext).toContain("wrangler types");

    // Projects API list + alias
    const aliasRes = await app.request("http://localhost:8787/api/projects", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        action: "alias",
        slug: "thiskevinwang/mcp-memory",
        alias: "mcp-memory",
      }),
    });
    expect(aliasRes.status).toBe(200);

    const projectsRes = await app.request("http://localhost:8787/api/projects", {
      headers: getAuthHeaders,
    });
    const projectsJson = (await projectsRes.json()) as {
      projects: Array<{ slug: string; aliases: string[] }>;
    };
    expect(projectsJson.projects[0]?.aliases).toContain("mcp-memory");

    // Supersede via /api/memories/supersede and delete via /api/memories/:id
    const supRes = await app.request(
      "http://localhost:8787/api/memories/supersede",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          targetId: firstId,
          text: "Run bun run typecheck to execute wrangler types and tsc together.",
        }),
      },
    );
    expect(supRes.status).toBe(201);
    const supJson = (await supRes.json()) as { id: string };

    const delRes = await app.request(
      `http://localhost:8787/api/memories/${supJson.id}`,
      {
        method: "DELETE",
        headers: getAuthHeaders,
      },
    );
    expect(delRes.status).toBe(200);
    const delJson: unknown = await delRes.json();
    expect(delJson).toEqual({ id: supJson.id, forgotten: true });
  });
});
