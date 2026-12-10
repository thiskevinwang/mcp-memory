import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as z from "zod/v4";

import { normalizeProjectSlug, projectSlugSchema } from "../schemas/memory";

export const DEFAULT_MCP_SERVER_URL =
  "https://mcp-memory.thekevinwang.workers.dev/mcp";

const cliConfigSchema = z.object({
  serverUrl: z.string().url().optional(),
});
export type CliConfig = z.infer<typeof cliConfigSchema>;

const workspacePinSchema = z.object({
  project: projectSlugSchema,
});

export interface CliPaths {
  configDir: string;
  cacheDir: string;
  homeDir: string;
}

export function resolveCliPaths(env: NodeJS.ProcessEnv = process.env): CliPaths {
  const home = env.MEM_HOME_DIR || homedir();
  const configDir = env.MEM_CONFIG_DIR || join(home, ".config", "mem");
  const cacheDir = env.MEM_CACHE_DIR || join(home, ".cache", "mem");
  return {
    configDir,
    cacheDir,
    homeDir: home,
  };
}

export function writePrivateJson(
  directory: string,
  filePath: string,
  value: unknown,
): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    chmodSync(directory, 0o700);
  } catch {
    // Ignore chmod failures on filesystems without POSIX permission bits
  }
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  renameSync(tempPath, filePath);
}

export function readCliConfig(paths: CliPaths = resolveCliPaths()): CliConfig {
  const configPath = join(paths.configDir, "config.json");
  if (!existsSync(configPath)) return {};
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
    const parsed = cliConfigSchema.safeParse(raw);
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

export function saveCliConfig(
  config: CliConfig,
  paths: CliPaths = resolveCliPaths(),
): void {
  const existing = readCliConfig(paths);
  const merged: CliConfig = { ...existing, ...config };
  writePrivateJson(
    paths.configDir,
    join(paths.configDir, "config.json"),
    merged,
  );
}

export function resolveMcpServerUrl(options?: {
  explicitUrl?: string;
  env?: NodeJS.ProcessEnv;
  paths?: CliPaths;
}): URL {
  const env = options?.env ?? process.env;
  const paths = options?.paths ?? resolveCliPaths(env);
  const candidate =
    options?.explicitUrl?.trim() ||
    env.MEM_SERVER_URL?.trim() ||
    readCliConfig(paths).serverUrl ||
    DEFAULT_MCP_SERVER_URL;

  const parsed = new URL(candidate);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`MCP server URL must use http or https: ${candidate}`);
  }
  return parsed;
}

export function deriveApiBaseUrl(mcpServerUrl: URL): URL {
  const base = new URL(mcpServerUrl.href);
  base.search = "";
  base.hash = "";
  base.pathname = base.pathname.replace(/\/mcp\/?$/, "") || "/";
  if (!base.pathname.endsWith("/")) {
    base.pathname = `${base.pathname}/`;
  }
  return base;
}

export function resolveWorkspaceProject(startDir: string): string | null {
  let current = resolve(startDir);
  let gitFallback: string | null = null;

  while (true) {
    const pinPath = join(current, ".mem.json");
    if (existsSync(pinPath)) {
      try {
        const parsed = workspacePinSchema.safeParse(
          JSON.parse(readFileSync(pinPath, "utf8")),
        );
        if (parsed.success) {
          return parsed.data.project;
        }
      } catch {
        // Ignore malformed .mem.json and continue walking up
      }
    }

    if (gitFallback === null) {
      const gitPath = join(current, ".git");
      if (existsSync(gitPath)) {
        gitFallback = readGitRemoteProjectSlug(current, gitPath);
      }
    }

    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return gitFallback;
}

export function writeWorkspaceProjectPin(cwd: string, rawSlug: string): {
  filePath: string;
  project: string;
} {
  const normalized = normalizeProjectSlug(rawSlug);
  if (!normalized) {
    throw new Error(`Invalid project label '${rawSlug}'`);
  }
  const filePath = join(resolve(cwd), ".mem.json");
  writeFileSync(
    filePath,
    `${JSON.stringify({ project: normalized }, null, 2)}\n`,
    "utf8",
  );
  return { filePath, project: normalized };
}

function readGitRemoteProjectSlug(
  repoDir: string,
  gitEntryPath: string,
): string | null {
  try {
    let gitDir = gitEntryPath;
    const stats = statSync(gitEntryPath);
    if (stats.isFile()) {
      // Git worktrees store "gitdir: /path/to/.git/worktrees/branch"
      const pointer = readFileSync(gitEntryPath, "utf8").trim();
      const match = pointer.match(/^gitdir:\s*(.+)$/i);
      if (!match?.[1]) return null;
      gitDir = resolve(repoDir, match[1].trim());
      const commonDirFile = join(gitDir, "commondir");
      if (existsSync(commonDirFile)) {
        const commonRel = readFileSync(commonDirFile, "utf8").trim();
        gitDir = resolve(gitDir, commonRel);
      }
    }

    const configPath = join(gitDir, "config");
    if (!existsSync(configPath)) return null;
    const content = readFileSync(configPath, "utf8");
    const remoteUrl = extractGitRemoteUrl(content);
    if (!remoteUrl) return null;
    return normalizeProjectSlug(remoteUrl);
  } catch {
    return null;
  }
}

export function extractGitRemoteUrl(gitConfigContent: string): string | null {
  let currentSection = "";
  let originUrl: string | null = null;
  let firstRemoteUrl: string | null = null;

  for (const rawLine of gitConfigContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;

    const sectionMatch = line.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      currentSection = sectionMatch[1]?.trim() ?? "";
      continue;
    }

    if (/^remote\s+"[^"]+"$/i.test(currentSection)) {
      const kvMatch = line.match(/^url\s*=\s*(.+)$/i);
      if (kvMatch?.[1]) {
        const url = kvMatch[1].trim().replace(/^"|"$/g, "");
        if (/^remote\s+"origin"$/i.test(currentSection)) {
          originUrl = url;
          break;
        }
        firstRemoteUrl ??= url;
      }
    }
  }

  return originUrl ?? firstRemoteUrl;
}
