import {
  MAX_RECALL_RESULTS,
  normalizeProjectSlug,
  type CaptureInput,
  type CaptureOutput,
  type ForgetOutput,
  type ListMemoriesQuery,
  type ListMemoriesResponse,
  type MemoryScope,
  type MemoryType,
  type PreloadQuery,
  type PreloadResponse,
  type ProjectMutation,
  type ProjectRecord,
  type RecalledMemory,
  type RecallInput,
  type RecallScopeFilter,
  type StoredMemory,
  type SupersedeInput,
  type SupersedeOutput,
} from "@/schemas/memory";
import { assertNoSecrets } from "@/storage/secrets";
import type { UserMemoryBackend } from "@/storage/user-memory-do";

const EMBEDDING_MODEL = "@cf/qwen/qwen3-embedding-0.6b";
const MILLISECONDS_PER_DAY = 86_400_000;
const SEMANTIC_DEDUPE_THRESHOLD = 0.98;
const TOKEN_OVERLAP_DEDUPE_THRESHOLD = 0.75;
const RRF_K = 60;

export interface ClassificationContext {
  text: string;
  knownProjects: readonly string[];
  providedType?: MemoryType;
  providedScope?: MemoryScope;
  providedProject?: string;
}

export interface ClassificationResult {
  type: MemoryType | null;
  scope: MemoryScope;
  project: string | null;
}

export type MemoryClassifier = (
  ctx: ClassificationContext,
) => Promise<ClassificationResult>;

export interface VectorIndexClient {
  upsert(
    vectors: VectorizeVector[],
  ): Promise<VectorizeAsyncMutation | VectorizeVectorMutation>;
  query(
    vector: number[],
    options: VectorizeQueryOptions,
  ): Promise<VectorizeMatches>;
  deleteByIds(
    ids: string[],
  ): Promise<VectorizeAsyncMutation | VectorizeVectorMutation>;
}

export interface HybridMemoryStoreOptions {
  getUserBackend(userId: string): UserMemoryBackend;
  vectorIndex: VectorIndexClient;
  createEmbedding(
    text: string,
    purpose: "document" | "query",
  ): Promise<number[]>;
  classifyMemory?: MemoryClassifier;
  now?: () => Date;
  createId?: () => string;
}

export interface MemoryService {
  capture(userId: string, input: CaptureInput): Promise<CaptureOutput>;
  recall(userId: string, input: RecallInput): Promise<RecalledMemory[]>;
  supersede(userId: string, input: SupersedeInput): Promise<SupersedeOutput>;
  forget(userId: string, id: string): Promise<ForgetOutput>;
  preload(userId: string, query: PreloadQuery): Promise<PreloadResponse>;
  listMemories(
    userId: string,
    query: ListMemoriesQuery,
  ): Promise<ListMemoriesResponse>;
  listProjects(userId: string): Promise<ProjectRecord[]>;
  mutateProject(
    userId: string,
    mutation: ProjectMutation,
  ): Promise<{ project?: ProjectRecord; deleted?: string }>;
}

export class HybridMemoryStore implements MemoryService {
  private readonly now: () => Date;
  private readonly createId: () => string;

  constructor(private readonly options: HybridMemoryStoreOptions) {
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? (() => crypto.randomUUID());
  }

  async capture(userId: string, input: CaptureInput): Promise<CaptureOutput> {
    assertNoSecrets(input.text);
    const backend = this.options.getUserBackend(userId);

    const resolvedClassification = await this.resolveClassification(
      backend,
      input,
    );
    const canonicalProject =
      resolvedClassification.scope === "project" &&
      resolvedClassification.project
        ? await backend.resolveProjectSlug(resolvedClassification.project)
        : null;
    const effectiveScope: MemoryScope =
      canonicalProject !== null ? "project" : "global";

    // Fast SQLite exact duplicate check before invoking embedding model
    const exactDuplicate = await backend.findExactDuplicate({
      text: input.text,
      scope: effectiveScope,
      project: canonicalProject,
    });
    if (exactDuplicate) {
      return {
        id: exactDuplicate.id,
        createdAt: exactDuplicate.createdAt,
        type: exactDuplicate.type,
        scope: exactDuplicate.scope,
        project: exactDuplicate.project,
        deduplicated: true,
      };
    }

    const [embedding, namespace] = await Promise.all([
      this.options.createEmbedding(input.text, "document"),
      createUserNamespace(userId),
    ]);

    // Check near-duplicate vectors within the same user namespace and scope/project
    const nearMatches = await this.options.vectorIndex.query(embedding, {
      topK: 4,
      namespace,
      returnValues: false,
      returnMetadata: "none",
    });
    const highSimilarityIds = nearMatches.matches
      .filter((match) => match.score >= SEMANTIC_DEDUPE_THRESHOLD)
      .map((match) => match.id);

    if (highSimilarityIds.length > 0) {
      const activeCandidates =
        await backend.getActiveMemoriesByIds(highSimilarityIds);
      const semanticDuplicate = activeCandidates.find(
        (candidate) =>
          candidate.scope === effectiveScope &&
          candidate.project === canonicalProject &&
          candidate.type === resolvedClassification.type &&
          tokenJaccardSimilarity(candidate.text, input.text) >=
            TOKEN_OVERLAP_DEDUPE_THRESHOLD,
      );
      if (semanticDuplicate) {
        return {
          id: semanticDuplicate.id,
          createdAt: semanticDuplicate.createdAt,
          type: semanticDuplicate.type,
          scope: semanticDuplicate.scope,
          project: semanticDuplicate.project,
          deduplicated: true,
        };
      }
    }

    const createdAtDate = this.now();
    const createdAt = createdAtDate.toISOString();
    const id = this.createId();

    const { memory, deduplicated } = await backend.insertMemory({
      id,
      text: input.text,
      type: resolvedClassification.type,
      scope: effectiveScope,
      project: canonicalProject,
      sourceAgent: input.sourceAgent ?? null,
      createdAt,
    });

    if (!deduplicated) {
      await this.upsertVector(namespace, memory, embedding, createdAtDate);
    }

    return {
      id: memory.id,
      createdAt: memory.createdAt,
      type: memory.type,
      scope: memory.scope,
      project: memory.project,
      deduplicated,
    };
  }

  async recall(userId: string, input: RecallInput): Promise<RecalledMemory[]> {
    const backend = this.options.getUserBackend(userId);
    const canonicalProject = input.project
      ? await backend.resolveProjectSlug(input.project)
      : null;

    const scopeFilter: RecallScopeFilter =
      input.scope ??
      (canonicalProject !== null ? "all" : "all");

    const minCreatedAtMs =
      input.maxAgeDays !== undefined
        ? this.now().getTime() - input.maxAgeDays * MILLISECONDS_PER_DAY
        : undefined;

    const candidateLimit = Math.min(MAX_RECALL_RESULTS, Math.max(input.limit * 3, 10));

    const vectorFilter = buildVectorizeFilter({
      types: input.types,
      scopeFilter,
      minCreatedAtMs,
    });

    const [queryEmbedding, namespace, ftsHits] = await Promise.all([
      this.options.createEmbedding(input.query, "query"),
      createUserNamespace(userId),
      Promise.resolve(
        backend.searchKeywordFts({
          query: input.query,
          types: input.types,
          scopeFilter,
          project: canonicalProject,
          minCreatedAtMs,
          limit: candidateLimit,
        }),
      ),
    ]);

    const vectorMatches = await this.options.vectorIndex.query(queryEmbedding, {
      topK: candidateLimit,
      namespace,
      returnValues: false,
      returnMetadata: "none",
      ...(vectorFilter && { filter: vectorFilter }),
    });

    const vectorIds = vectorMatches.matches.map((match) => match.id);
    const activeFromVectors =
      vectorIds.length > 0
        ? await backend.getActiveMemoriesByIds(vectorIds)
        : [];
    const activeById = new Map<string, StoredMemory>();
    for (const memory of activeFromVectors) {
      if (
        matchesRecallFilters(memory, {
          types: input.types,
          scopeFilter,
          canonicalProject,
          minCreatedAtMs,
        })
      ) {
        activeById.set(memory.id, memory);
      }
    }

    // Filter ordered vector matches down to authoritative active SQLite records
    const validVectorOrdered: Array<{ memory: StoredMemory; rawScore: number }> =
      [];
    for (const match of vectorMatches.matches) {
      const memory = activeById.get(match.id);
      if (memory) {
        validVectorOrdered.push({ memory, rawScore: match.score });
      }
    }

    // Merge via Reciprocal Rank Fusion
    const fused = new Map<
      string,
      {
        memory: StoredMemory;
        rrfScore: number;
        vectorScore?: number;
        inBoth: boolean;
      }
    >();

    validVectorOrdered.forEach(({ memory, rawScore }, rankIdx) => {
      const rrf = 1 / (RRF_K + rankIdx + 1);
      fused.set(memory.id, {
        memory,
        rrfScore: rrf,
        vectorScore: rawScore,
        inBoth: false,
      });
    });

    ftsHits.forEach(({ memory }, rankIdx) => {
      const rrf = 1 / (RRF_K + rankIdx + 1);
      const existing = fused.get(memory.id);
      if (existing) {
        existing.rrfScore += rrf;
        existing.inBoth = true;
      } else {
        fused.set(memory.id, {
          memory,
          rrfScore: rrf,
          inBoth: false,
        });
      }
    });

    // Normalize RRF scores onto a clean [0, 1] scale while preserving semantic fidelity
    const maxPossibleRrf = 2 / (RRF_K + 1);
    const ranked = [...fused.values()]
      .sort((a, b) => {
        if (b.rrfScore !== a.rrfScore) return b.rrfScore - a.rrfScore;
        return (b.vectorScore ?? 0) - (a.vectorScore ?? 0);
      })
      .slice(0, input.limit);

    return ranked.map(({ memory, rrfScore, vectorScore, inBoth }) => {
      const normalizedRrf = Math.min(1, rrfScore / maxPossibleRrf);
      const displayScore =
        !inBoth && vectorScore !== undefined
          ? Number(vectorScore.toFixed(4))
          : Number(
              Math.max(vectorScore ?? 0, normalizedRrf).toFixed(4),
            );
      return {
        id: memory.id,
        text: memory.text,
        type: memory.type,
        scope: memory.scope,
        project: memory.project,
        sourceAgent: memory.sourceAgent,
        createdAt: memory.createdAt,
        score: displayScore,
      };
    });
  }

  async supersede(
    userId: string,
    input: SupersedeInput,
  ): Promise<SupersedeOutput> {
    assertNoSecrets(input.text);
    const backend = this.options.getUserBackend(userId);
    const createdAtDate = this.now();
    const createdAt = createdAtDate.toISOString();
    const newId = this.createId();

    const { replacement, supersededId } = await backend.supersedeMemory({
      targetId: input.targetId,
      newId,
      text: input.text,
      type: input.type,
      scope: input.scope,
      project: input.project,
      sourceAgent: input.sourceAgent,
      createdAt,
    });

    const [embedding, namespace] = await Promise.all([
      this.options.createEmbedding(replacement.text, "document"),
      createUserNamespace(userId),
    ]);

    await Promise.all([
      this.upsertVector(namespace, replacement, embedding, createdAtDate),
      this.options.vectorIndex.deleteByIds([supersededId]),
    ]);

    return {
      id: replacement.id,
      supersededId,
      createdAt: replacement.createdAt,
      type: replacement.type,
      scope: replacement.scope,
      project: replacement.project,
    };
  }

  async forget(userId: string, id: string): Promise<ForgetOutput> {
    const backend = this.options.getUserBackend(userId);
    const deletedAt = this.now().toISOString();
    const forgotten = await backend.forgetMemory(id, deletedAt);
    if (forgotten) {
      await this.options.vectorIndex.deleteByIds([id]);
    }
    return { id, forgotten };
  }

  async preload(userId: string, query: PreloadQuery): Promise<PreloadResponse> {
    const backend = this.options.getUserBackend(userId);
    return await backend.getPreloadBundle({
      project: query.project,
      maxChars: query.maxChars,
      episodicWindowDays: query.episodicWindowDays,
      nowMs: this.now().getTime(),
    });
  }

  async listMemories(
    userId: string,
    query: ListMemoriesQuery,
  ): Promise<ListMemoriesResponse> {
    const backend = this.options.getUserBackend(userId);
    return await backend.listMemories(query);
  }

  async listProjects(userId: string): Promise<ProjectRecord[]> {
    const backend = this.options.getUserBackend(userId);
    return await backend.listProjects();
  }

  async mutateProject(
    userId: string,
    mutation: ProjectMutation,
  ): Promise<{ project?: ProjectRecord; deleted?: string }> {
    const backend = this.options.getUserBackend(userId);
    return await backend.mutateProject(mutation, this.now().toISOString());
  }

  private async resolveClassification(
    backend: UserMemoryBackend,
    input: CaptureInput,
  ): Promise<ClassificationResult> {
    const explicitProject = input.project
      ? normalizeProjectSlug(input.project) ?? undefined
      : undefined;
    const inferredScopeFromProject: MemoryScope | undefined =
      input.scope ?? (explicitProject ? "project" : undefined);

    const hasAllFields =
      input.type !== undefined &&
      inferredScopeFromProject !== undefined &&
      (inferredScopeFromProject === "global" || explicitProject !== undefined);

    if (hasAllFields || !this.options.classifyMemory) {
      const finalScope: MemoryScope =
        inferredScopeFromProject === "project" && explicitProject
          ? "project"
          : "global";
      return {
        type: input.type ?? null,
        scope: finalScope,
        project: finalScope === "project" ? (explicitProject ?? null) : null,
      };
    }

    const projects = await backend.listProjects();
    const knownProjects = projects.flatMap((proj) => [
      proj.slug,
      ...proj.aliases,
    ]);

    const classified = await this.options.classifyMemory({
      text: input.text,
      knownProjects,
      providedType: input.type,
      providedScope: inferredScopeFromProject,
      providedProject: explicitProject,
    });

    const finalType = input.type ?? classified.type;
    const candidateProject = explicitProject ?? classified.project;
    const normalizedCandidate = candidateProject
      ? normalizeProjectSlug(candidateProject)
      : null;

    const finalScope: MemoryScope =
      inferredScopeFromProject === "global"
        ? "global"
        : inferredScopeFromProject === "project"
          ? normalizedCandidate
            ? "project"
            : "global"
          : classified.scope === "project" && normalizedCandidate
            ? "project"
            : "global";

    return {
      type: finalType,
      scope: finalScope,
      project: finalScope === "project" ? normalizedCandidate : null,
    };
  }

  private async upsertVector(
    namespace: string,
    memory: StoredMemory,
    values: number[],
    createdAtDate: Date,
  ): Promise<void> {
    const metadata: Record<string, VectorizeVectorMetadata> = {
      createdAt: memory.createdAt,
      createdAtDay: toEpochDay(createdAtDate),
      scope: memory.scope,
    };
    if (memory.type !== null) {
      metadata.type = memory.type;
    }
    if (memory.project !== null) {
      metadata.project = memory.project;
    }

    await this.options.vectorIndex.upsert([
      {
        id: memory.id,
        values,
        namespace,
        metadata,
      },
    ]);
  }
}

export function createCloudflareHybridMemoryStore(options: {
  ai: Ai;
  vectorIndex: Vectorize | VectorizeIndex;
  userMemoryNamespace: DurableObjectNamespace<
    import("@/storage/user-memory-do").UserMemoryDO
  >;
  classifyMemory?: MemoryClassifier;
}): HybridMemoryStore {
  return new HybridMemoryStore({
    getUserBackend(userId: string) {
      if (!userId) throw new Error("Authenticated Clerk user ID is required");
      return options.userMemoryNamespace.getByName(userId);
    },
    vectorIndex: options.vectorIndex,
    classifyMemory: options.classifyMemory,
    async createEmbedding(text, purpose) {
      const input =
        purpose === "query" ? { queries: [text] } : { documents: [text] };
      const result = await options.ai.run(EMBEDDING_MODEL, input);
      if (!("data" in result) || !Array.isArray(result.data?.[0])) {
        throw new Error("Workers AI did not return an embedding");
      }
      return result.data[0];
    },
  });
}

export async function createUserNamespace(userId: string): Promise<string> {
  if (!userId) {
    throw new Error("A Clerk user ID is required");
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(userId),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function toEpochDay(date: Date): number {
  return Math.floor(date.getTime() / MILLISECONDS_PER_DAY);
}

function tokenJaccardSimilarity(a: string, b: string): number {
  const tokenize = (value: string) =>
    new Set(
      value
        .toLowerCase()
        .split(/[^a-z0-9_]+/)
        .filter((tok) => tok.length >= 2),
    );
  const setA = tokenize(a);
  const setB = tokenize(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function buildVectorizeFilter(input: {
  types?: readonly MemoryType[];
  scopeFilter: RecallScopeFilter;
  minCreatedAtMs?: number;
}): VectorizeVectorMetadataFilter | undefined {
  // Note: project filtering is intentionally enforced against SQLite rather than Vectorize
  // so project renames and alias bindings take effect immediately without re-embedding vectors.
  const filter: VectorizeVectorMetadataFilter = {};
  let hasClause = false;

  if (input.types && input.types.length > 0) {
    filter.type = { $in: [...input.types] };
    hasClause = true;
  }
  if (input.scopeFilter === "global") {
    filter.scope = { $eq: "global" };
    hasClause = true;
  } else if (input.scopeFilter === "project") {
    filter.scope = { $eq: "project" };
    hasClause = true;
  }
  if (input.minCreatedAtMs !== undefined) {
    filter.createdAtDay = { $gte: toEpochDay(new Date(input.minCreatedAtMs)) };
    hasClause = true;
  }

  return hasClause ? filter : undefined;
}

function matchesRecallFilters(
  memory: StoredMemory,
  filters: {
    types?: readonly MemoryType[];
    scopeFilter: RecallScopeFilter;
    canonicalProject: string | null;
    minCreatedAtMs?: number;
  },
): boolean {
  if (filters.types && filters.types.length > 0) {
    if (memory.type === null || !filters.types.includes(memory.type)) {
      return false;
    }
  }

  if (filters.scopeFilter === "global") {
    if (memory.scope !== "global") return false;
  } else if (filters.scopeFilter === "project") {
    if (memory.scope !== "project") return false;
    if (
      filters.canonicalProject !== null &&
      memory.project !== filters.canonicalProject
    ) {
      return false;
    }
  } else if (filters.canonicalProject !== null) {
    const matchesGlobal = memory.scope === "global";
    const matchesProject =
      memory.scope === "project" && memory.project === filters.canonicalProject;
    if (!matchesGlobal && !matchesProject) return false;
  }

  if (filters.minCreatedAtMs !== undefined) {
    const createdMs = new Date(memory.createdAt).getTime();
    if (createdMs < filters.minCreatedAtMs) return false;
  }

  return true;
}
