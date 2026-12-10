import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { MemApiClient } from "../api-client";
import {
  resolveWorkspaceProject,
  writePrivateJson,
  type CliPaths,
} from "../config";

export const INSTALLABLE_AGENTS = [
  "codex",
  "claude",
  "grok",
  "antigravity",
  "pi",
] as const;
export type InstallableAgent = (typeof INSTALLABLE_AGENTS)[number];

export type HookEventKind =
  | "session-start"
  | "pre-compact"
  | "pre-invocation";

const PRE_COMPACT_REMINDER =
  "Context compaction is about to run. If the user confirmed any durable decisions, preferences, or reusable procedures in this session that have not been saved yet, call mcp-memory capture or supersede.";

const LONG_SESSION_REMINDER =
  "Long session checkpoint: if the user confirmed any durable decisions, preferences, or reusable procedures in recent turns that are not yet saved, call mcp-memory capture or supersede when appropriate.";

const ANTIGRAVITY_STEP_BUCKET_SIZE = 40;

interface HookStdinPayload {
  cwd?: string;
  workspacePaths?: string[];
  conversationId?: string;
  session_id?: string;
  sessionId?: string;
  artifactDirectoryPath?: string;
  invocationNum?: number;
  initialNumSteps?: number;
}

export interface RunHookOptions {
  agent: InstallableAgent;
  event: HookEventKind;
  rawStdin: string;
  apiClient: MemApiClient;
  paths: CliPaths;
  fallbackCwd?: string;
}

export async function executeHookEvent(
  options: RunHookOptions,
): Promise<string> {
  const payload = parseStdinPayload(options.rawStdin);
  const cwd =
    (typeof payload.cwd === "string" && payload.cwd) ||
    (Array.isArray(payload.workspacePaths) &&
    typeof payload.workspacePaths[0] === "string"
      ? payload.workspacePaths[0]
      : undefined) ||
    options.fallbackCwd ||
    process.cwd();

  switch (options.event) {
    case "session-start":
      return await handleSessionStart(options, payload, cwd);
    case "pre-compact":
      return handlePreCompact(options.agent);
    case "pre-invocation":
      return handleAntigravityPreInvocation(options, payload);
    default: {
      const _exhaustive: never = options.event;
      return _exhaustive;
    }
  }
}

async function handleSessionStart(
  options: RunHookOptions,
  payload: HookStdinPayload,
  cwd: string,
): Promise<string> {
  const emptyOutput = options.agent === "antigravity" ? "{}" : "";
  const sessionId =
    payload.conversationId ?? payload.session_id ?? payload.sessionId;

  if (sessionId && wasSessionAlreadyInjected(options.paths, sessionId)) {
    return emptyOutput;
  }

  try {
    const project = resolveWorkspaceProject(cwd) ?? undefined;
    const preload = await options.apiClient.preload({
      project,
      timeoutMs: 1_500,
    });

    if (!preload.formattedContext.trim()) {
      return emptyOutput;
    }

    if (sessionId) {
      recordInjectedSession(options.paths, sessionId);
    }

    if (options.agent === "antigravity") {
      return JSON.stringify({
        injectSteps: [
          {
            systemMessage: {
              systemMessage: preload.formattedContext,
            },
          },
        ],
      });
    }

    return preload.formattedContext;
  } catch {
    // Always fail open so an offline or unauthenticated client never blocks agent startup
    return emptyOutput;
  }
}

function handlePreCompact(agent: InstallableAgent): string {
  if (agent === "antigravity") {
    return JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: PRE_COMPACT_REMINDER,
          },
        },
      ],
      terminationBehavior: "",
    });
  }
  return PRE_COMPACT_REMINDER;
}

function handleAntigravityPreInvocation(
  options: RunHookOptions,
  payload: HookStdinPayload,
): string {
  if (options.agent !== "antigravity") return "";
  if (payload.invocationNum !== 0) return "{}";
  if (
    typeof payload.initialNumSteps !== "number" ||
    payload.initialNumSteps < ANTIGRAVITY_STEP_BUCKET_SIZE
  ) {
    return "{}";
  }

  const conversationId = payload.conversationId;
  if (!conversationId) return "{}";

  const bucket = Math.floor(
    payload.initialNumSteps / ANTIGRAVITY_STEP_BUCKET_SIZE,
  );
  const statePath =
    typeof payload.artifactDirectoryPath === "string" &&
    payload.artifactDirectoryPath
      ? join(payload.artifactDirectoryPath, "scratch", ".mem_hook_state.json")
      : join(options.paths.cacheDir, "antigravity-hook-state.json");

  if (!shouldFireStepBucket(statePath, conversationId, bucket)) {
    return "{}";
  }

  return JSON.stringify({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: LONG_SESSION_REMINDER,
        },
      },
    ],
    terminationBehavior: "",
  });
}

function parseStdinPayload(rawStdin: string): HookStdinPayload {
  const trimmed = rawStdin.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as HookStdinPayload)
      : {};
  } catch {
    return {};
  }
}

function wasSessionAlreadyInjected(
  paths: CliPaths,
  sessionId: string,
): boolean {
  const filePath = join(paths.cacheDir, "injected-sessions.json");
  if (!existsSync(filePath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
      ids?: unknown;
    };
    return Array.isArray(parsed.ids) && parsed.ids.includes(sessionId);
  } catch {
    return false;
  }
}

function recordInjectedSession(paths: CliPaths, sessionId: string): void {
  const filePath = join(paths.cacheDir, "injected-sessions.json");
  let ids: string[] = [];
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
        ids?: unknown;
      };
      if (Array.isArray(parsed.ids)) {
        ids = parsed.ids.filter((item): item is string => typeof item === "string");
      }
    } catch {
      ids = [];
    }
  }
  const updated = [...ids.filter((id) => id !== sessionId), sessionId].slice(
    -100,
  );
  try {
    writePrivateJson(paths.cacheDir, filePath, { ids: updated });
  } catch {
    // Non-fatal
  }
}

function shouldFireStepBucket(
  statePath: string,
  conversationId: string,
  bucket: number,
): boolean {
  let records: Record<string, number> = {};
  if (existsSync(statePath)) {
    try {
      const raw = JSON.parse(readFileSync(statePath, "utf8")) as unknown;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        records = raw as Record<string, number>;
      }
    } catch {
      records = {};
    }
  }

  const lastBucket = records[conversationId] ?? 0;
  if (lastBucket >= bucket) return false;

  records[conversationId] = bucket;
  try {
    const dir = dirname(statePath);
    mkdirSync(dir, { recursive: true });
    writePrivateJson(dir, statePath, records);
  } catch {
    // Non-fatal
  }
  return true;
}
