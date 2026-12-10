import * as p from "@clack/prompts";

import {
  memoryScopeSchema,
  memoryTypeSchema,
  normalizeProjectSlug,
  type MemoryScope,
  type MemoryType,
} from "../../schemas/memory";
import { MemApiClient } from "../api-client";
import { loginInteractive, MemOAuthProvider } from "../auth/oauth";
import {
  resolveCliPaths,
  resolveMcpServerUrl,
  resolveWorkspaceProject,
  saveCliConfig,
  writeWorkspaceProjectPin,
  type CliPaths,
} from "../config";

export interface CommandRuntime {
  cwd: string;
  paths: CliPaths;
  serverUrl: URL;
  provider: MemOAuthProvider;
  apiClient: MemApiClient;
  writeOut: (line: string) => void;
  writeErr: (line: string) => void;
}

export function createCommandRuntime(options?: {
  cwd?: string;
  explicitUrl?: string;
  paths?: CliPaths;
  provider?: MemOAuthProvider;
  apiClient?: MemApiClient;
  writeOut?: (line: string) => void;
  writeErr?: (line: string) => void;
}): CommandRuntime {
  const cwd = options?.cwd ?? process.cwd();
  const paths = options?.paths ?? resolveCliPaths();
  const serverUrl = resolveMcpServerUrl({
    explicitUrl: options?.explicitUrl,
    paths,
  });
  const provider =
    options?.provider ??
    new MemOAuthProvider(serverUrl, {
      paths,
      onAuthUrl(url) {
        p.log.info(`Complete sign-in in your browser:\n${url.href}`);
      },
    });
  const apiClient =
    options?.apiClient ?? new MemApiClient({ provider, paths });

  return {
    cwd,
    paths,
    serverUrl,
    provider,
    apiClient,
    writeOut: options?.writeOut ?? ((line) => console.log(line)),
    writeErr: options?.writeErr ?? ((line) => console.error(line)),
  };
}

export async function runLoginCommand(
  runtime: CommandRuntime,
  options?: { persistUrl?: boolean },
): Promise<void> {
  if (options?.persistUrl) {
    saveCliConfig({ serverUrl: runtime.serverUrl.href }, runtime.paths);
  }
  await loginInteractive(runtime.provider, { forceReauthorization: true });
  runtime.apiClient.invalidatePreloadCache();
  const identity = await runtime.apiClient.whoami();
  runtime.writeOut(
    `Signed in to ${runtime.serverUrl.href} as ${identity.subject}`,
  );
}

export function runLogoutCommand(runtime: CommandRuntime): void {
  runtime.provider.invalidateCredentials("all");
  runtime.apiClient.invalidatePreloadCache();
  runtime.writeOut(`Cleared stored credentials for ${runtime.serverUrl.href}`);
}

export async function runWhoamiCommand(
  runtime: CommandRuntime,
  json = false,
): Promise<void> {
  const identity = await runtime.apiClient.whoami();
  if (json) {
    runtime.writeOut(JSON.stringify(identity, null, 2));
    return;
  }
  runtime.writeOut(`Subject: ${identity.subject}`);
  runtime.writeOut(`Server:  ${runtime.serverUrl.href}`);
  runtime.writeOut(
    `Scopes:  ${identity.scopes?.length ? identity.scopes.join(", ") : "none"}`,
  );
}

export async function runCaptureCommand(
  runtime: CommandRuntime,
  args: {
    text: string;
    type?: string;
    scope?: string;
    project?: string;
    json?: boolean;
  },
): Promise<void> {
  const parsedType: MemoryType | undefined = args.type
    ? memoryTypeSchema.parse(args.type)
    : undefined;
  const parsedScope: MemoryScope | undefined = args.scope
    ? memoryScopeSchema.parse(args.scope)
    : undefined;
  const explicitProject = args.project
    ? normalizeProjectSlug(args.project) ?? undefined
    : undefined;
  const fallbackProject =
    parsedScope === "project" && !explicitProject
      ? (resolveWorkspaceProject(runtime.cwd) ?? undefined)
      : explicitProject;

  const created = await runtime.apiClient.capture({
    text: args.text,
    type: parsedType,
    scope: parsedScope,
    project: fallbackProject,
    sourceAgent: "cli",
  });

  if (args.json) {
    runtime.writeOut(JSON.stringify(created, null, 2));
    return;
  }

  const label = [
    created.type ?? "unclassified",
    created.scope === "project" && created.project
      ? `project:${created.project}`
      : "global",
  ].join(", ");
  const prefix = created.deduplicated ? "Already saved" : "Saved";
  runtime.writeOut(`${prefix} [${created.id}] (${label})`);
}

export async function runRecallCommand(
  runtime: CommandRuntime,
  args: {
    query: string;
    types?: string[];
    scope?: "global" | "project" | "all";
    project?: string;
    limit?: number;
    maxAgeDays?: number;
    json?: boolean;
  },
): Promise<void> {
  const parsedTypes = args.types?.length
    ? args.types.map((t) => memoryTypeSchema.parse(t))
    : undefined;
  const project =
    args.project !== undefined
      ? (normalizeProjectSlug(args.project) ?? undefined)
      : args.scope !== "global"
        ? (resolveWorkspaceProject(runtime.cwd) ?? undefined)
        : undefined;

  const { memories } = await runtime.apiClient.recall({
    query: args.query,
    types: parsedTypes,
    scope: args.scope,
    project,
    limit: args.limit ?? 5,
    maxAgeDays: args.maxAgeDays,
  });

  if (args.json) {
    runtime.writeOut(JSON.stringify({ memories }, null, 2));
    return;
  }

  if (memories.length === 0) {
    runtime.writeOut("No matching memories.");
    return;
  }

  for (const item of memories) {
    const scopeTag =
      item.scope === "project" && item.project
        ? `project:${item.project}`
        : "global";
    const typeTag = item.type ?? "unclassified";
    runtime.writeOut(
      `[${item.id}] (${typeTag}, ${scopeTag}, score=${item.score.toFixed(3)}, ${item.createdAt.slice(0, 10)})\n  ${item.text}`,
    );
  }
}

export async function runLsCommand(
  runtime: CommandRuntime,
  args: {
    project?: string;
    scope?: string;
    type?: string;
    includeHistory?: boolean;
    limit?: number;
    json?: boolean;
  },
): Promise<void> {
  const parsedScope = args.scope ? memoryScopeSchema.parse(args.scope) : undefined;
  const parsedType = args.type ? memoryTypeSchema.parse(args.type) : undefined;
  const project = args.project
    ? (normalizeProjectSlug(args.project) ?? undefined)
    : undefined;

  const result = await runtime.apiClient.listMemories({
    project,
    scope: parsedScope,
    type: parsedType,
    includeHistory: args.includeHistory,
    limit: args.limit ?? 30,
  });

  if (args.json) {
    runtime.writeOut(JSON.stringify(result, null, 2));
    return;
  }

  if (result.memories.length === 0) {
    runtime.writeOut("No memories stored.");
    return;
  }

  runtime.writeOut(
    `Showing ${result.memories.length} of ${result.total} memories:`,
  );
  for (const item of result.memories) {
    const scopeTag =
      item.scope === "project" && item.project
        ? `project:${item.project}`
        : "global";
    const typeTag = item.type ?? "unclassified";
    const statusTag = item.deletedAt
      ? " [forgotten]"
      : item.supersededBy
        ? ` [superseded by ${item.supersededBy}]`
        : "";
    runtime.writeOut(
      `- [${item.id}] (${typeTag}, ${scopeTag}, ${item.createdAt.slice(0, 10)})${statusTag} ${item.text}`,
    );
  }
}

export async function runForgetCommand(
  runtime: CommandRuntime,
  id: string,
  json = false,
): Promise<void> {
  const result = await runtime.apiClient.forget(id);
  if (json) {
    runtime.writeOut(JSON.stringify(result, null, 2));
    return;
  }
  runtime.writeOut(
    result.forgotten
      ? `Forgot memory ${result.id}`
      : `Memory ${result.id} was not found or already forgotten`,
  );
}

export async function runProjectsCommand(
  runtime: CommandRuntime,
  subcommand: string | undefined,
  positionals: string[],
  json = false,
): Promise<void> {
  const action = subcommand ?? "ls";

  switch (action) {
    case "ls":
    case "list": {
      const projects = await runtime.apiClient.listProjects();
      const activeLocal = resolveWorkspaceProject(runtime.cwd);
      if (json) {
        runtime.writeOut(
          JSON.stringify({ activeWorkspaceProject: activeLocal, projects }, null, 2),
        );
        return;
      }
      if (activeLocal) {
        runtime.writeOut(`Active workspace project: ${activeLocal}`);
      }
      if (projects.length === 0) {
        runtime.writeOut("No project labels registered yet.");
        return;
      }
      for (const proj of projects) {
        const aliases =
          proj.aliases.length > 0 ? ` (aliases: ${proj.aliases.join(", ")})` : "";
        runtime.writeOut(
          `- ${proj.slug}: ${proj.memoryCount} active memories${aliases}`,
        );
      }
      return;
    }

    case "pin": {
      const rawSlug = positionals[0];
      if (!rawSlug) {
        throw new Error("Usage: mem projects pin <slug>");
      }
      const { filePath, project } = writeWorkspaceProjectPin(
        runtime.cwd,
        rawSlug,
      );
      if (runtime.provider.hasStoredSession()) {
        await runtime.apiClient.mutateProject({
          action: "create",
          slug: project,
        });
      }
      runtime.writeOut(`Pinned workspace project '${project}' in ${filePath}`);
      return;
    }

    case "rename": {
      const [from, to] = positionals;
      if (!from || !to) {
        throw new Error("Usage: mem projects rename <old-slug> <new-slug>");
      }
      const normalizedFrom = normalizeProjectSlug(from);
      const normalizedTo = normalizeProjectSlug(to);
      if (!normalizedFrom || !normalizedTo) {
        throw new Error("Both old and new project labels must be valid slugs.");
      }
      const res = await runtime.apiClient.mutateProject({
        action: "rename",
        from: normalizedFrom,
        to: normalizedTo,
      });
      if (json) {
        runtime.writeOut(JSON.stringify(res, null, 2));
        return;
      }
      runtime.writeOut(
        `Renamed '${normalizedFrom}' to '${res.project?.slug ?? normalizedTo}' (kept '${normalizedFrom}' as an alias)`,
      );
      return;
    }

    case "alias": {
      const [slug, alias] = positionals;
      if (!slug || !alias) {
        throw new Error("Usage: mem projects alias <canonical-slug> <alias>");
      }
      const normalizedSlug = normalizeProjectSlug(slug);
      const normalizedAlias = normalizeProjectSlug(alias);
      if (!normalizedSlug || !normalizedAlias) {
        throw new Error("Both canonical slug and alias must be valid slugs.");
      }
      const res = await runtime.apiClient.mutateProject({
        action: "alias",
        slug: normalizedSlug,
        alias: normalizedAlias,
      });
      if (json) {
        runtime.writeOut(JSON.stringify(res, null, 2));
        return;
      }
      runtime.writeOut(
        `Bound alias '${normalizedAlias}' to project '${res.project?.slug ?? normalizedSlug}'`,
      );
      return;
    }

    default:
      throw new Error(
        `Unknown projects subcommand '${action}'. Expected: ls, pin, rename, or alias.`,
      );
  }
}
