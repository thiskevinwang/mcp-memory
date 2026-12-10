import { DurableObject } from "cloudflare:workers";

import type {
  ListMemoriesQuery,
  ListMemoriesResponse,
  MemoryScope,
  PreloadResponse,
  ProjectMutation,
  ProjectRecord,
  StoredMemory,
} from "@/schemas/memory";
import {
  UserMemoryDatabase,
  type FtsSearchHit,
  type FtsSearchInput,
  type InsertMemoryRecord,
  type PreloadBundleInput,
  type SqlExecutor,
  type SqlValue,
  type SupersedeMemoryRecord,
} from "@/storage/user-memory-sql";

export interface UserMemoryBackend {
  resolveProjectSlug(raw: string): Promise<string> | string;
  listProjects(): Promise<ProjectRecord[]> | ProjectRecord[];
  mutateProject(
    mutation: ProjectMutation,
    nowIso: string,
  ):
    | Promise<{ project?: ProjectRecord; deleted?: string }>
    | { project?: ProjectRecord; deleted?: string };
  findExactDuplicate(input: {
    text: string;
    scope: MemoryScope;
    project: string | null;
  }): Promise<StoredMemory | null> | StoredMemory | null;
  insertMemory(
    record: InsertMemoryRecord,
  ):
    | Promise<{ memory: StoredMemory; deduplicated: boolean }>
    | { memory: StoredMemory; deduplicated: boolean };
  supersedeMemory(
    input: SupersedeMemoryRecord,
  ):
    | Promise<{ replacement: StoredMemory; supersededId: string }>
    | { replacement: StoredMemory; supersededId: string };
  forgetMemory(id: string, deletedAt: string): Promise<boolean> | boolean;
  getActiveMemoriesByIds(
    ids: readonly string[],
  ): Promise<StoredMemory[]> | StoredMemory[];
  searchKeywordFts(
    input: FtsSearchInput,
  ): Promise<FtsSearchHit[]> | FtsSearchHit[];
  listMemories(
    query: ListMemoriesQuery,
  ): Promise<ListMemoriesResponse> | ListMemoriesResponse;
  getPreloadBundle(
    input: PreloadBundleInput,
  ): Promise<PreloadResponse> | PreloadResponse;
}

export class UserMemoryDO
  extends DurableObject<Env>
  implements UserMemoryBackend
{
  private readonly db: UserMemoryDatabase;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const executor: SqlExecutor = {
      exec: (query: string, ...bindings: SqlValue[]) =>
        this.ctx.storage.sql
          .exec<Record<string, SqlStorageValue>>(query, ...bindings)
          .toArray(),
      transaction: <T>(fn: () => T) => this.ctx.storage.transactionSync(fn),
    };
    this.db = new UserMemoryDatabase(executor);
  }

  resolveProjectSlug(raw: string): string {
    return this.db.resolveProjectSlug(raw);
  }

  listProjects(): ProjectRecord[] {
    return this.db.listProjects();
  }

  mutateProject(
    mutation: ProjectMutation,
    nowIso: string,
  ): { project?: ProjectRecord; deleted?: string } {
    return this.db.mutateProject(mutation, nowIso);
  }

  findExactDuplicate(input: {
    text: string;
    scope: MemoryScope;
    project: string | null;
  }): StoredMemory | null {
    return this.db.findExactDuplicate(input);
  }

  insertMemory(record: InsertMemoryRecord): {
    memory: StoredMemory;
    deduplicated: boolean;
  } {
    return this.db.insertMemory(record);
  }

  supersedeMemory(input: SupersedeMemoryRecord): {
    replacement: StoredMemory;
    supersededId: string;
  } {
    return this.db.supersedeMemory(input);
  }

  forgetMemory(id: string, deletedAt: string): boolean {
    return this.db.forgetMemory(id, deletedAt);
  }

  getActiveMemoriesByIds(ids: readonly string[]): StoredMemory[] {
    return this.db.getActiveMemoriesByIds(ids);
  }

  searchKeywordFts(input: FtsSearchInput): FtsSearchHit[] {
    return this.db.searchKeywordFts(input);
  }

  listMemories(query: ListMemoriesQuery): ListMemoriesResponse {
    return this.db.listMemories(query);
  }

  getPreloadBundle(input: PreloadBundleInput): PreloadResponse {
    return this.db.getPreloadBundle(input);
  }
}
