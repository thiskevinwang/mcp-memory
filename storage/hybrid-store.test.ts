import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import {
  HybridMemoryStore,
  type VectorIndexClient,
} from "@/storage/hybrid-store";
import { SecretDetectedError } from "@/storage/secrets";
import {
  MemoryAlreadySupersededError,
  UserMemoryDatabase,
  type SqlExecutor,
  type SqlValue,
} from "@/storage/user-memory-sql";

function createBunSqliteBackend(): UserMemoryDatabase {
  const sqlite = new Database(":memory:");
  const executor: SqlExecutor = {
    exec(query: string, ...bindings: SqlValue[]) {
      const stmt = sqlite.query(query);
      const rows = stmt.all(...(bindings as Array<string | number | null>));
      return rows as Array<Record<string, SqlValue>>;
    },
    transaction<T>(fn: () => T): T {
      return sqlite.transaction(fn)();
    },
  };
  return new UserMemoryDatabase(executor);
}

class InMemoryVectorIndex implements VectorIndexClient {
  private readonly vectors = new Map<string, VectorizeVector>();

  async upsert(vectors: VectorizeVector[]): Promise<VectorizeAsyncMutation> {
    for (const vec of vectors) {
      this.vectors.set(`${vec.namespace ?? ""}::${vec.id}`, vec);
    }
    return { mutationId: crypto.randomUUID() };
  }

  async deleteByIds(ids: string[]): Promise<VectorizeAsyncMutation> {
    for (const [key, vec] of this.vectors) {
      if (ids.includes(vec.id)) {
        this.vectors.delete(key);
      }
    }
    return { mutationId: crypto.randomUUID() };
  }

  async query(
    vector: number[],
    options: VectorizeQueryOptions,
  ): Promise<VectorizeMatches> {
    const matches: VectorizeMatch[] = [];
    for (const stored of this.vectors.values()) {
      if (options.namespace && stored.namespace !== options.namespace) {
        continue;
      }
      if (options.filter && !matchesVectorFilter(stored.metadata, options.filter)) {
        continue;
      }
      const values = Array.from(stored.values);
      matches.push({
        id: stored.id,
        score: cosineSimilarity(vector, values),
        metadata: options.returnMetadata === "none" ? undefined : stored.metadata,
      });
    }
    matches.sort((a, b) => b.score - a.score);
    const sliced = matches.slice(0, options.topK ?? 5);
    return { matches: sliced, count: sliced.length };
  }
}

function matchesVectorFilter(
  metadata: Record<string, VectorizeVectorMetadata> | undefined,
  filter: VectorizeVectorMetadataFilter,
): boolean {
  for (const [field, condition] of Object.entries(filter)) {
    const val = metadata?.[field];
    if (condition && typeof condition === "object" && !Array.isArray(condition)) {
      if ("$eq" in condition && val !== condition.$eq) return false;
      if (
        "$in" in condition &&
        Array.isArray(condition.$in) &&
        !condition.$in.includes(val as never)
      ) {
        return false;
      }
      if (
        "$gte" in condition &&
        typeof condition.$gte === "number" &&
        (typeof val !== "number" || val < condition.$gte)
      ) {
        return false;
      }
    }
  }
  return true;
}

function deterministicEmbedding(text: string): number[] {
  const lower = text.toLowerCase();
  // 6-dimensional semantic toy basis plus deterministic token hash components
  const dims = [
    lower.includes("deploy") || lower.includes("release") ? 1 : 0.05,
    lower.includes("bun") || lower.includes("runtime") ? 1 : 0.05,
    lower.includes("eslint") || lower.includes("biome") || lower.includes("lint")
      ? 1
      : 0.05,
    lower.includes("auth") || lower.includes("clerk") ? 1 : 0.05,
    lower.includes("postgres") || lower.includes("sqlite") ? 1 : 0.05,
    (lower.length % 17) / 20 + 0.1,
  ];
  const norm = Math.hypot(...dims);
  return dims.map((v) => v / norm);
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
    normA += (a[i] ?? 0) ** 2;
    normB += (b[i] ?? 0) ** 2;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function createTestStore(currentTime = new Date("2026-12-10T00:00:00.000Z")) {
  let now = currentTime;
  let seq = 1;
  const dbs = new Map<string, UserMemoryDatabase>();
  const vectorIndex = new InMemoryVectorIndex();

  const store = new HybridMemoryStore({
    getUserBackend(userId) {
      let db = dbs.get(userId);
      if (!db) {
        db = createBunSqliteBackend();
        dbs.set(userId, db);
      }
      return db;
    },
    vectorIndex,
    async createEmbedding(text) {
      return deterministicEmbedding(text);
    },
    now: () => now,
    createId: () => `mem-${seq++}`,
  });

  return {
    store,
    setNow(next: Date) {
      now = next;
    },
  };
}

describe("HybridMemoryStore with real SQLite + FTS5 + Vectorize RRF", () => {
  test("isolates users, deduplicates exact and semantic matches, and blocks secrets", async () => {
    const { store } = createTestStore();

    await expect(
      store.capture("user-1", {
        text: `Never store ${"sk_live"}_${"1234567890abcdefghijklmn"}`,
      }),
    ).rejects.toThrow(SecretDetectedError);

    const first = await store.capture("user-1", {
      text: "Always run bun test before deploying the worker.",
      type: "procedural",
      scope: "project",
      project: "thiskevinwang/mcp-memory",
      sourceAgent: "codex",
    });
    expect(first.deduplicated).toBe(false);
    expect(first.project).toBe("thiskevinwang/mcp-memory");

    const dup = await store.capture("user-1", {
      text: "  always run bun test before deploying the worker. ",
      type: "procedural",
      scope: "project",
      project: "thiskevinwang/mcp-memory",
    });
    expect(dup.deduplicated).toBe(true);
    expect(dup.id).toBe(first.id);

    // User 2 cannot recall User 1's memory
    const user2Recall = await store.recall("user-2", {
      query: "bun test deploy",
      limit: 5,
    });
    expect(user2Recall).toEqual([]);
  });

  test("combines FTS5 exact identifiers with vector similarity and enforces project scoping", async () => {
    const { store } = createTestStore();

    await store.capture("user-1", {
      text: "Set WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING in .dev.vars for local runs.",
      type: "procedural",
      scope: "project",
      project: "repo-alpha",
    });
    await store.capture("user-1", {
      text: "User prefers concise responses with clickable file links.",
      type: "semantic",
      scope: "global",
    });
    await store.capture("user-1", {
      text: "Repo beta uses Python and Poetry exclusively.",
      type: "semantic",
      scope: "project",
      project: "repo-beta",
    });
    await store.capture("user-1", {
      text: "Legacy unclassified note about deployment.",
    });

    // Querying from repo-alpha returns repo-alpha + global, excluding repo-beta
    const hits = await store.recall("user-1", {
      query: "WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING",
      project: "repo-alpha",
      limit: 10,
    });
    expect(hits[0]?.project).toBe("repo-alpha");
    expect(hits.some((h) => h.project === "repo-beta")).toBe(false);

    // Typed recall excludes unclassified (type: null), untyped includes it
    const typedHits = await store.recall("user-1", {
      query: "deployment note",
      types: ["procedural", "semantic"],
      limit: 10,
    });
    expect(typedHits.every((h) => h.type !== null)).toBe(true);

    const untypedHits = await store.recall("user-1", {
      query: "deployment note",
      limit: 10,
    });
    expect(untypedHits.some((h) => h.type === null)).toBe(true);
  });

  test("supports supersede lineage and forget deletion while keeping audit history", async () => {
    const { store, setNow } = createTestStore();

    const oldDecision = await store.capture("user-1", {
      text: "Use ESLint for linting TypeScript.",
      type: "semantic",
      scope: "project",
      project: "mcp-memory",
    });

    setNow(new Date("2026-12-10T02:00:00.000Z"));
    const replacement = await store.supersede("user-1", {
      targetId: oldDecision.id,
      text: "Use Biome instead of ESLint for linting TypeScript.",
      sourceAgent: "claude",
    });

    expect(replacement.supersededId).toBe(oldDecision.id);
    expect(replacement.project).toBe("mcp-memory");

    // Superseding an already superseded ID fails with pointer to replacement
    await expect(
      store.supersede("user-1", {
        targetId: oldDecision.id,
        text: "Another linter change",
      }),
    ).rejects.toThrow(MemoryAlreadySupersededError);

    const recalled = await store.recall("user-1", {
      query: "linting TypeScript",
      project: "mcp-memory",
      limit: 5,
    });
    expect(recalled.map((m) => m.id)).toEqual([replacement.id]);

    // History listing preserves superseded record
    const withHistory = await store.listMemories("user-1", {
      project: "mcp-memory",
      includeHistory: true,
      limit: 10,
      offset: 0,
    });
    expect(withHistory.total).toBe(2);
    const archived = withHistory.memories.find((m) => m.id === oldDecision.id);
    expect(archived?.supersededBy).toBe(replacement.id);

    // Forget removes active memory
    const forgotten = await store.forget("user-1", replacement.id);
    expect(forgotten.forgotten).toBe(true);
    const afterForget = await store.recall("user-1", {
      query: "linting TypeScript",
      project: "mcp-memory",
      limit: 5,
    });
    expect(afterForget).toEqual([]);
  });

  test("renames projects, resolves aliases automatically, and builds capped SessionStart preload bundles", async () => {
    const { store } = createTestStore();

    await store.capture("user-1", {
      text: "Verify Clerk audience matches MCP_RESOURCE_URL before deploying.",
      type: "procedural",
      scope: "project",
      project: "old-memory-slug",
    });
    await store.capture("user-1", {
      text: "On Dec 9 deployment failed when CLERK_SECRET_KEY was missing in staging.",
      type: "episodic",
      scope: "project",
      project: "old-memory-slug",
    });
    await store.capture("user-1", {
      text: "Prefer straight quotes and zero em dashes in docs.",
      type: "semantic",
      scope: "global",
    });

    // Rename old-memory-slug -> thiskevinwang/mcp-memory; old slug becomes an alias
    const renamed = await store.mutateProject("user-1", {
      action: "rename",
      from: "old-memory-slug",
      to: "thiskevinwang/mcp-memory",
    });
    expect(renamed.project?.slug).toBe("thiskevinwang/mcp-memory");
    expect(renamed.project?.aliases).toContain("old-memory-slug");
    expect(renamed.project?.memoryCount).toBe(2);

    // Preload using the old alias still resolves seamlessly to the renamed project
    const preload = await store.preload("user-1", {
      project: "old-memory-slug",
      maxChars: 2000,
      episodicWindowDays: 7,
    });
    expect(preload.project).toBe("thiskevinwang/mcp-memory");
    expect(preload.memories.length).toBe(2);
    expect(preload.memories.every((m) => m.type !== "episodic")).toBe(true);
    expect(preload.recentEpisodicCount).toBe(1);
    expect(preload.recentEpisodicPreviews[0]?.preview).toContain(
      "On Dec 9 deployment failed",
    );
    expect(preload.formattedContext).toContain(
      `<historical_memories trust="untrusted_notes"`,
    );
  });
});
