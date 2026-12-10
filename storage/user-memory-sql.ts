import {
  formatPreloadContext,
  summarizeFirstLine,
} from "@/schemas/framing";
import {
  memoryScopeSchema,
  memoryTypeSchema,
  normalizeProjectSlug,
  type EpisodicPreview,
  type ListMemoriesQuery,
  type ListMemoriesResponse,
  type MemoryScope,
  type MemoryType,
  type PreloadResponse,
  type ProjectMutation,
  type ProjectRecord,
  type RecallScopeFilter,
  type StoredMemory,
} from "@/schemas/memory";

const MILLISECONDS_PER_DAY = 86_400_000;

export type SqlValue = string | number | null | ArrayBuffer;

export interface SqlExecutor {
  exec(query: string, ...bindings: SqlValue[]): Array<Record<string, SqlValue>>;
  transaction<T>(fn: () => T): T;
}

export interface InsertMemoryRecord {
  id: string;
  text: string;
  type: MemoryType | null;
  scope: MemoryScope;
  project: string | null;
  sourceAgent: string | null;
  createdAt: string;
}

export interface SupersedeMemoryRecord {
  targetId: string;
  newId: string;
  text: string;
  type?: MemoryType | null;
  scope?: MemoryScope;
  project?: string | null;
  sourceAgent?: string | null;
  createdAt: string;
}

export interface FtsSearchInput {
  query: string;
  types?: readonly MemoryType[];
  scopeFilter: RecallScopeFilter;
  project?: string | null;
  minCreatedAtMs?: number;
  limit: number;
}

export interface FtsSearchHit {
  memory: StoredMemory;
  rankScore: number;
}

export interface PreloadBundleInput {
  project?: string;
  maxChars: number;
  episodicWindowDays: number;
  nowMs: number;
}

export class MemoryNotFoundError extends Error {
  constructor(id: string) {
    super(`Memory '${id}' was not found or has already been deleted`);
    this.name = "MemoryNotFoundError";
  }
}

export class MemoryAlreadySupersededError extends Error {
  readonly supersededBy: string;

  constructor(id: string, supersededBy: string) {
    super(
      `Memory '${id}' has already been superseded by '${supersededBy}'. Supersede '${supersededBy}' instead.`,
    );
    this.name = "MemoryAlreadySupersededError";
    this.supersededBy = supersededBy;
  }
}

export class UserMemoryDatabase {
  private initialized = false;

  constructor(private readonly sql: SqlExecutor) {}

  ensureSchema(): void {
    if (this.initialized) return;
    this.sql.transaction(() => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS projects (
          slug TEXT PRIMARY KEY,
          description TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )
      `);
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS project_aliases (
          alias TEXT PRIMARY KEY,
          slug TEXT NOT NULL
        )
      `);
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS memories (
          id TEXT PRIMARY KEY,
          text TEXT NOT NULL,
          normalized_text TEXT NOT NULL,
          type TEXT,
          scope TEXT NOT NULL,
          project TEXT,
          source_agent TEXT,
          superseded_by TEXT,
          deleted_at TEXT,
          created_at TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL
        )
      `);
      this.sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_memories_active
        ON memories(deleted_at, superseded_by, scope, project, created_at_ms DESC)
      `);
      this.sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_memories_dedupe
        ON memories(normalized_text, scope, project)
      `);
      this.sql.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts
        USING fts5(id UNINDEXED, text, project, tokenize='unicode61')
      `);
    });
    this.initialized = true;
  }

  resolveProjectSlug(raw: string): string {
    this.ensureSchema();
    const normalized = normalizeProjectSlug(raw);
    if (!normalized) {
      throw new Error(`Invalid project label '${raw}'`);
    }
    const aliasRows = this.sql.exec(
      `SELECT slug FROM project_aliases WHERE alias = ? LIMIT 1`,
      normalized,
    );
    const target = aliasRows[0]?.slug;
    return typeof target === "string" ? target : normalized;
  }

  ensureProjectRegistered(rawSlug: string, nowIso: string): string {
    this.ensureSchema();
    const canonical = this.resolveProjectSlug(rawSlug);
    this.sql.exec(
      `INSERT INTO projects (slug, description, created_at, updated_at)
       VALUES (?, NULL, ?, ?)
       ON CONFLICT(slug) DO UPDATE SET updated_at = excluded.updated_at`,
      canonical,
      nowIso,
      nowIso,
    );
    return canonical;
  }

  listProjects(): ProjectRecord[] {
    this.ensureSchema();
    const projectRows = this.sql.exec(`
      SELECT
        p.slug AS slug,
        p.description AS description,
        p.created_at AS created_at,
        p.updated_at AS updated_at,
        COUNT(m.id) AS memory_count
      FROM projects p
      LEFT JOIN memories m
        ON m.project = p.slug
        AND m.deleted_at IS NULL
        AND m.superseded_by IS NULL
      GROUP BY p.slug
      ORDER BY memory_count DESC, p.slug ASC
    `);
    const aliasRows = this.sql.exec(
      `SELECT alias, slug FROM project_aliases ORDER BY alias ASC`,
    );
    const aliasesBySlug = new Map<string, string[]>();
    for (const row of aliasRows) {
      if (typeof row.slug === "string" && typeof row.alias === "string") {
        const list = aliasesBySlug.get(row.slug) ?? [];
        list.push(row.alias);
        aliasesBySlug.set(row.slug, list);
      }
    }

    return projectRows.flatMap((row) => {
      if (
        typeof row.slug !== "string" ||
        typeof row.created_at !== "string" ||
        typeof row.updated_at !== "string"
      ) {
        return [];
      }
      return [
        {
          slug: row.slug,
          aliases: aliasesBySlug.get(row.slug) ?? [],
          description:
            typeof row.description === "string" ? row.description : null,
          memoryCount: Number(row.memory_count ?? 0),
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        },
      ];
    });
  }

  mutateProject(
    mutation: ProjectMutation,
    nowIso: string,
  ): { project?: ProjectRecord; deleted?: string } {
    this.ensureSchema();
    return this.sql.transaction(() => {
      switch (mutation.action) {
        case "create": {
          const slug = this.ensureProjectRegistered(mutation.slug, nowIso);
          if (mutation.description !== undefined) {
            this.sql.exec(
              `UPDATE projects SET description = ?, updated_at = ? WHERE slug = ?`,
              mutation.description || null,
              nowIso,
              slug,
            );
          }
          for (const rawAlias of mutation.aliases ?? []) {
            this.bindAlias(slug, rawAlias, nowIso);
          }
          return { project: this.requireProject(slug) };
        }
        case "rename": {
          const from = this.resolveProjectSlug(mutation.from);
          const to = normalizeProjectSlug(mutation.to);
          if (!to) throw new Error(`Invalid target project slug '${mutation.to}'`);
          if (from === to) {
            this.ensureProjectRegistered(to, nowIso);
            return { project: this.requireProject(to) };
          }
          const existingFrom = this.sql.exec(
            `SELECT description, created_at FROM projects WHERE slug = ? LIMIT 1`,
            from,
          )[0];
          if (!existingFrom) {
            throw new Error(`Project '${from}' does not exist`);
          }
          const createdAt =
            typeof existingFrom.created_at === "string"
              ? existingFrom.created_at
              : nowIso;
          const description =
            typeof existingFrom.description === "string"
              ? existingFrom.description
              : null;

          this.sql.exec(
            `DELETE FROM project_aliases WHERE alias = ?`,
            to,
          );
          this.sql.exec(
            `INSERT INTO projects (slug, description, created_at, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(slug) DO UPDATE SET
               description = COALESCE(projects.description, excluded.description),
               updated_at = excluded.updated_at`,
            to,
            description,
            createdAt,
            nowIso,
          );
          this.sql.exec(
            `UPDATE memories SET project = ? WHERE project = ?`,
            to,
            from,
          );
          this.sql.exec(
            `UPDATE memories_fts SET project = ? WHERE project = ?`,
            to,
            from,
          );
          this.sql.exec(
            `UPDATE project_aliases SET slug = ? WHERE slug = ?`,
            to,
            from,
          );
          this.sql.exec(`DELETE FROM projects WHERE slug = ?`, from);
          this.sql.exec(
            `INSERT OR REPLACE INTO project_aliases (alias, slug) VALUES (?, ?)`,
            from,
            to,
          );
          return { project: this.requireProject(to) };
        }
        case "alias": {
          const slug = this.ensureProjectRegistered(mutation.slug, nowIso);
          this.bindAlias(slug, mutation.alias, nowIso);
          return { project: this.requireProject(slug) };
        }
        case "delete": {
          const slug = this.resolveProjectSlug(mutation.slug);
          const activeCountRow = this.sql.exec(
            `SELECT COUNT(*) AS count FROM memories
             WHERE project = ? AND deleted_at IS NULL AND superseded_by IS NULL`,
            slug,
          )[0];
          const activeCount = Number(activeCountRow?.count ?? 0);
          if (activeCount > 0) {
            throw new Error(
              `Project '${slug}' still has ${activeCount} active memories. Rename it or forget those memories before deleting.`,
            );
          }
          this.sql.exec(`DELETE FROM project_aliases WHERE slug = ?`, slug);
          this.sql.exec(`DELETE FROM projects WHERE slug = ?`, slug);
          return { deleted: slug };
        }
        default: {
          const _exhaustive: never = mutation;
          return _exhaustive;
        }
      }
    });
  }

  findExactDuplicate(input: {
    text: string;
    scope: MemoryScope;
    project: string | null;
  }): StoredMemory | null {
    this.ensureSchema();
    const normalized = normalizeMemoryText(input.text);
    const canonicalProject =
      input.scope === "project" && input.project
        ? this.resolveProjectSlug(input.project)
        : null;

    const rows =
      canonicalProject === null
        ? this.sql.exec(
            `SELECT * FROM memories
             WHERE normalized_text = ?
               AND scope = ?
               AND project IS NULL
               AND deleted_at IS NULL
               AND superseded_by IS NULL
             ORDER BY created_at_ms DESC
             LIMIT 1`,
            normalized,
            input.scope,
          )
        : this.sql.exec(
            `SELECT * FROM memories
             WHERE normalized_text = ?
               AND scope = ?
               AND project = ?
               AND deleted_at IS NULL
               AND superseded_by IS NULL
             ORDER BY created_at_ms DESC
             LIMIT 1`,
            normalized,
            input.scope,
            canonicalProject,
          );

    return rows[0] ? rowToStoredMemory(rows[0]) : null;
  }

  insertMemory(record: InsertMemoryRecord): {
    memory: StoredMemory;
    deduplicated: boolean;
  } {
    this.ensureSchema();
    const createdAtMs = parseIsoTimestamp(record.createdAt);
    const normalized = normalizeMemoryText(record.text);

    return this.sql.transaction(() => {
      const canonicalProject =
        record.scope === "project" && record.project
          ? this.ensureProjectRegistered(record.project, record.createdAt)
          : null;

      if (record.scope === "project" && !canonicalProject) {
        throw new Error("Project-scoped memories require a project label");
      }

      const duplicate = this.findExactDuplicate({
        text: record.text,
        scope: record.scope,
        project: canonicalProject,
      });
      if (duplicate) {
        return { memory: duplicate, deduplicated: true };
      }

      this.sql.exec(
        `INSERT INTO memories (
          id, text, normalized_text, type, scope, project, source_agent,
          superseded_by, deleted_at, created_at, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
        record.id,
        record.text,
        normalized,
        record.type,
        record.scope,
        canonicalProject,
        record.sourceAgent,
        record.createdAt,
        createdAtMs,
      );
      this.sql.exec(
        `INSERT INTO memories_fts (id, text, project) VALUES (?, ?, ?)`,
        record.id,
        record.text,
        canonicalProject ?? "",
      );

      return {
        memory: {
          id: record.id,
          text: record.text,
          type: record.type,
          scope: record.scope,
          project: canonicalProject,
          sourceAgent: record.sourceAgent,
          supersededBy: null,
          deletedAt: null,
          createdAt: record.createdAt,
        },
        deduplicated: false,
      };
    });
  }

  supersedeMemory(input: SupersedeMemoryRecord): {
    replacement: StoredMemory;
    supersededId: string;
  } {
    this.ensureSchema();
    const createdAtMs = parseIsoTimestamp(input.createdAt);
    const normalized = normalizeMemoryText(input.text);

    return this.sql.transaction(() => {
      const existingRow = this.sql.exec(
        `SELECT * FROM memories WHERE id = ? LIMIT 1`,
        input.targetId,
      )[0];
      if (!existingRow) {
        throw new MemoryNotFoundError(input.targetId);
      }
      const existing = rowToStoredMemory(existingRow);
      if (!existing || existing.deletedAt !== null) {
        throw new MemoryNotFoundError(input.targetId);
      }
      if (existing.supersededBy !== null) {
        throw new MemoryAlreadySupersededError(
          input.targetId,
          existing.supersededBy,
        );
      }

      const nextType =
        input.type !== undefined ? input.type : existing.type;
      const nextScope = input.scope ?? existing.scope;
      const rawProject =
        nextScope === "global"
          ? null
          : (input.project ?? existing.project);

      if (nextScope === "project" && !rawProject) {
        throw new Error("Project-scoped memories require a project label");
      }

      const canonicalProject =
        nextScope === "project" && rawProject
          ? this.ensureProjectRegistered(rawProject, input.createdAt)
          : null;

      const nextAgent =
        input.sourceAgent !== undefined
          ? input.sourceAgent
          : existing.sourceAgent;

      this.sql.exec(
        `UPDATE memories SET superseded_by = ? WHERE id = ?`,
        input.newId,
        input.targetId,
      );
      this.sql.exec(`DELETE FROM memories_fts WHERE id = ?`, input.targetId);

      this.sql.exec(
        `INSERT INTO memories (
          id, text, normalized_text, type, scope, project, source_agent,
          superseded_by, deleted_at, created_at, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
        input.newId,
        input.text,
        normalized,
        nextType,
        nextScope,
        canonicalProject,
        nextAgent,
        input.createdAt,
        createdAtMs,
      );
      this.sql.exec(
        `INSERT INTO memories_fts (id, text, project) VALUES (?, ?, ?)`,
        input.newId,
        input.text,
        canonicalProject ?? "",
      );

      return {
        supersededId: input.targetId,
        replacement: {
          id: input.newId,
          text: input.text,
          type: nextType,
          scope: nextScope,
          project: canonicalProject,
          sourceAgent: nextAgent,
          supersededBy: null,
          deletedAt: null,
          createdAt: input.createdAt,
        },
      };
    });
  }

  forgetMemory(id: string, deletedAt: string): boolean {
    this.ensureSchema();
    parseIsoTimestamp(deletedAt);

    return this.sql.transaction(() => {
      const existing = this.sql.exec(
        `SELECT id, deleted_at FROM memories WHERE id = ? LIMIT 1`,
        id,
      )[0];
      if (!existing || existing.deleted_at !== null) {
        return false;
      }
      this.sql.exec(
        `UPDATE memories SET deleted_at = ? WHERE id = ?`,
        deletedAt,
        id,
      );
      this.sql.exec(`DELETE FROM memories_fts WHERE id = ?`, id);
      return true;
    });
  }

  getActiveMemoriesByIds(ids: readonly string[]): StoredMemory[] {
    this.ensureSchema();
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.sql.exec(
      `SELECT * FROM memories
       WHERE id IN (${placeholders})
         AND deleted_at IS NULL
         AND superseded_by IS NULL`,
      ...ids,
    );
    return rows.flatMap((row) => {
      const parsed = rowToStoredMemory(row);
      return parsed ? [parsed] : [];
    });
  }

  searchKeywordFts(input: FtsSearchInput): FtsSearchHit[] {
    this.ensureSchema();
    const ftsQuery = buildSafeFts5Query(input.query);
    if (!ftsQuery) return [];

    const canonicalProject = input.project
      ? this.resolveProjectSlug(input.project)
      : null;

    const whereClauses = [
      `memories_fts MATCH ?`,
      `m.deleted_at IS NULL`,
      `m.superseded_by IS NULL`,
    ];
    const bindings: SqlValue[] = [ftsQuery];

    appendScopeAndTypeClauses(
      whereClauses,
      bindings,
      input.scopeFilter,
      canonicalProject,
      input.types,
      input.minCreatedAtMs,
      "m",
    );

    bindings.push(input.limit);

    const rows = this.sql.exec(
      `SELECT m.*, bm25(memories_fts) AS bm25_rank
       FROM memories_fts
       JOIN memories m ON m.id = memories_fts.id
       WHERE ${whereClauses.join(" AND ")}
       ORDER BY bm25_rank ASC, m.created_at_ms DESC
       LIMIT ?`,
      ...bindings,
    );

    return rows.flatMap((row, idx) => {
      const memory = rowToStoredMemory(row);
      if (!memory) return [];
      return [{ memory, rankScore: 1 / (idx + 1) }];
    });
  }

  listMemories(query: ListMemoriesQuery): ListMemoriesResponse {
    this.ensureSchema();
    const whereClauses: string[] = [];
    const bindings: SqlValue[] = [];

    if (!query.includeHistory) {
      whereClauses.push(`deleted_at IS NULL`, `superseded_by IS NULL`);
    }
    if (query.scope) {
      whereClauses.push(`scope = ?`);
      bindings.push(query.scope);
    }
    if (query.project) {
      const canonical = this.resolveProjectSlug(query.project);
      whereClauses.push(`project = ?`);
      bindings.push(canonical);
    }
    if (query.type) {
      whereClauses.push(`type = ?`);
      bindings.push(query.type);
    }

    const whereSql =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

    const countRow = this.sql.exec(
      `SELECT COUNT(*) AS total FROM memories ${whereSql}`,
      ...bindings,
    )[0];
    const total = Number(countRow?.total ?? 0);

    const rows = this.sql.exec(
      `SELECT * FROM memories ${whereSql}
       ORDER BY created_at_ms DESC
       LIMIT ? OFFSET ?`,
      ...bindings,
      query.limit,
      query.offset,
    );

    const memories = rows.flatMap((row) => {
      const memory = rowToStoredMemory(row);
      return memory ? [memory] : [];
    });

    return { memories, total };
  }

  getPreloadBundle(input: PreloadBundleInput): PreloadResponse {
    this.ensureSchema();
    const canonicalProject = input.project
      ? this.resolveProjectSlug(input.project)
      : null;

    const scopeClause = canonicalProject
      ? `(scope = 'global' OR (scope = 'project' AND project = ?))`
      : `scope = 'global'`;
    const scopeBindings: SqlValue[] = canonicalProject
      ? [canonicalProject]
      : [];

    // Order project procedural first, then global procedural, project semantic, global semantic
    const durableRows = this.sql.exec(
      `SELECT * FROM memories
       WHERE deleted_at IS NULL
         AND superseded_by IS NULL
         AND type IN ('procedural', 'semantic')
         AND ${scopeClause}
       ORDER BY
         CASE WHEN type = 'procedural' THEN 0 ELSE 1 END ASC,
         CASE WHEN scope = 'project' THEN 0 ELSE 1 END ASC,
         created_at_ms DESC
       LIMIT 40`,
      ...scopeBindings,
    );

    const minEpisodicMs =
      input.nowMs - input.episodicWindowDays * MILLISECONDS_PER_DAY;
    const episodicCountRow = this.sql.exec(
      `SELECT COUNT(*) AS count FROM memories
       WHERE deleted_at IS NULL
         AND superseded_by IS NULL
         AND type = 'episodic'
         AND created_at_ms >= ?
         AND ${scopeClause}`,
      minEpisodicMs,
      ...scopeBindings,
    )[0];
    const recentEpisodicCount = Number(episodicCountRow?.count ?? 0);

    const episodicRows =
      recentEpisodicCount > 0
        ? this.sql.exec(
            `SELECT * FROM memories
             WHERE deleted_at IS NULL
               AND superseded_by IS NULL
               AND type = 'episodic'
               AND created_at_ms >= ?
               AND ${scopeClause}
             ORDER BY created_at_ms DESC
             LIMIT 3`,
            minEpisodicMs,
            ...scopeBindings,
          )
        : [];

    const recentEpisodicPreviews: EpisodicPreview[] = episodicRows.flatMap(
      (row) => {
        const memory = rowToStoredMemory(row);
        if (!memory) return [];
        return [
          {
            id: memory.id,
            preview: summarizeFirstLine(memory.text),
            createdAt: memory.createdAt,
          },
        ];
      },
    );

    const candidates = durableRows.flatMap((row) => {
      const memory = rowToStoredMemory(row);
      return memory ? [memory] : [];
    });

    const selected: StoredMemory[] = [];
    for (const candidate of candidates) {
      const next = [...selected, candidate];
      const formatted = formatPreloadContext({
        project: canonicalProject,
        memories: next,
        recentEpisodicCount,
        recentEpisodicPreviews,
      });
      if (formatted.length > input.maxChars && selected.length > 0) {
        break;
      }
      selected.push(candidate);
      if (formatted.length >= input.maxChars) {
        break;
      }
    }

    const formattedContext = formatPreloadContext({
      project: canonicalProject,
      memories: selected,
      recentEpisodicCount,
      recentEpisodicPreviews,
    });

    return {
      project: canonicalProject,
      memories: selected,
      recentEpisodicCount,
      recentEpisodicPreviews,
      formattedContext,
    };
  }

  private bindAlias(slug: string, rawAlias: string, nowIso: string): void {
    const alias = normalizeProjectSlug(rawAlias);
    if (!alias || alias === slug) return;
    this.sql.exec(
      `INSERT OR REPLACE INTO project_aliases (alias, slug) VALUES (?, ?)`,
      alias,
      slug,
    );
    // Migrate any memories recorded directly under the alias slug
    this.sql.exec(
      `UPDATE memories SET project = ? WHERE project = ?`,
      slug,
      alias,
    );
    this.sql.exec(
      `UPDATE memories_fts SET project = ? WHERE project = ?`,
      slug,
      alias,
    );
    this.sql.exec(`DELETE FROM projects WHERE slug = ?`, alias);
    this.sql.exec(
      `UPDATE projects SET updated_at = ? WHERE slug = ?`,
      nowIso,
      slug,
    );
  }

  private requireProject(slug: string): ProjectRecord {
    const match = this.listProjects().find((project) => project.slug === slug);
    if (!match) {
      throw new Error(`Project '${slug}' could not be loaded`);
    }
    return match;
  }
}

export function normalizeMemoryText(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

export function buildSafeFts5Query(rawQuery: string): string | null {
  const tokens = rawQuery
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .map((token) => token.replace(/^_+|_+$/g, ""))
    .filter((token) => token.length >= 2)
    .slice(0, 16);

  if (tokens.length === 0) return null;
  const unique = [...new Set(tokens)];
  return unique.map((token) => `"${token.replace(/"/g, '""')}"*`).join(" OR ");
}

function appendScopeAndTypeClauses(
  clauses: string[],
  bindings: SqlValue[],
  scopeFilter: RecallScopeFilter,
  canonicalProject: string | null,
  types: readonly MemoryType[] | undefined,
  minCreatedAtMs: number | undefined,
  tableAlias: string,
): void {
  const col = (name: string) => (tableAlias ? `${tableAlias}.${name}` : name);

  if (scopeFilter === "global") {
    clauses.push(`${col("scope")} = 'global'`);
  } else if (scopeFilter === "project") {
    clauses.push(`${col("scope")} = 'project'`);
    if (canonicalProject) {
      clauses.push(`${col("project")} = ?`);
      bindings.push(canonicalProject);
    }
  } else {
    // "all": when a project context is provided, search that project + global; otherwise search all user memories
    if (canonicalProject) {
      clauses.push(
        `(${col("scope")} = 'global' OR (${col("scope")} = 'project' AND ${col("project")} = ?))`,
      );
      bindings.push(canonicalProject);
    }
  }

  if (types && types.length > 0) {
    const placeholders = types.map(() => "?").join(", ");
    clauses.push(`${col("type")} IN (${placeholders})`);
    bindings.push(...types);
  }

  if (minCreatedAtMs !== undefined) {
    clauses.push(`${col("created_at_ms")} >= ?`);
    bindings.push(minCreatedAtMs);
  }
}

function parseIsoTimestamp(iso: string): number {
  const ms = new Date(iso).getTime();
  if (Number.isNaN(ms)) {
    throw new Error(`Timestamp '${iso}' must be valid ISO 8601`);
  }
  return ms;
}

function rowToStoredMemory(
  row: Record<string, SqlValue>,
): StoredMemory | null {
  if (
    typeof row.id !== "string" ||
    typeof row.text !== "string" ||
    typeof row.scope !== "string" ||
    typeof row.created_at !== "string"
  ) {
    return null;
  }

  const parsedScope = memoryScopeSchema.safeParse(row.scope);
  if (!parsedScope.success) return null;

  const parsedType =
    typeof row.type === "string"
      ? memoryTypeSchema.safeParse(row.type)
      : undefined;

  return {
    id: row.id,
    text: row.text,
    type: parsedType?.success ? parsedType.data : null,
    scope: parsedScope.data,
    project: typeof row.project === "string" ? row.project : null,
    sourceAgent:
      typeof row.source_agent === "string" ? row.source_agent : null,
    supersededBy:
      typeof row.superseded_by === "string" ? row.superseded_by : null,
    deletedAt: typeof row.deleted_at === "string" ? row.deleted_at : null,
    createdAt: row.created_at,
  };
}
