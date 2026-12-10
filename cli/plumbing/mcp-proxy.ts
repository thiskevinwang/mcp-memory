import readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import * as z from "zod/v4";

import { formatRecalledMemoriesUntrusted } from "../../schemas/framing";
import {
  captureInputSchema,
  captureOutputSchema,
  forgetInputSchema,
  forgetOutputSchema,
  recallInputSchema,
  recallOutputSchema,
  supersedeInputSchema,
  supersedeOutputSchema,
} from "../../schemas/memory";
import type { MemApiClient } from "../api-client";
import { NotAuthenticatedError } from "../auth/oauth";
import { resolveWorkspaceProject } from "../config";

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpStdioProxyOptions {
  apiClient: MemApiClient;
  cwd?: string;
  sourceAgent?: string;
  stdin?: Readable;
  stdout?: Writable;
}

const whoamiInputSchema = z.object({
  requireAuth: z.boolean().optional(),
});

const whoamiOutputSchema = z.object({
  subject: z.string(),
  scopes: z.array(z.string()).nullable(),
  authenticated: z.boolean(),
});

export function buildMcpToolDefinitions(activeProject: string | null) {
  const projectHint = activeProject
    ? ` Active workspace project default: '${activeProject}'.`
    : "";

  return [
    {
      name: "whoami",
      description: "Return details about the current authenticated user session.",
      inputSchema: toCleanJsonSchema(whoamiInputSchema),
      outputSchema: toCleanJsonSchema(whoamiOutputSchema),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: "capture",
      description: `Persist one atomic memory statement for the authenticated user. Supply type (episodic, semantic, procedural) and scope (global or project) when known; omitted fields are classified automatically when confident.${projectHint}`,
      inputSchema: toCleanJsonSchema(captureInputSchema),
      outputSchema: toCleanJsonSchema(captureOutputSchema),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: "recall",
      description: `Search active memories using hybrid keyword and semantic ranking. Searches the workspace project plus global memories by default.${projectHint}`,
      inputSchema: toCleanJsonSchema(recallInputSchema),
      outputSchema: toCleanJsonSchema(recallOutputSchema),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: "supersede",
      description:
        "Replace an outdated or reversed memory ID with an updated statement while preserving audit lineage.",
      inputSchema: toCleanJsonSchema(supersedeInputSchema),
      outputSchema: toCleanJsonSchema(supersedeOutputSchema),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    {
      name: "forget",
      description:
        "Delete an erroneous or unwanted memory by ID so it no longer appears in recall or session preloads.",
      inputSchema: toCleanJsonSchema(forgetInputSchema),
      outputSchema: toCleanJsonSchema(forgetOutputSchema),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
  ];
}

export async function handleMcpJsonRpcMessage(
  rawLine: string,
  options: {
    apiClient: MemApiClient;
    activeProject: string | null;
    sourceAgent: string;
  },
): Promise<Record<string, unknown> | null> {
  let msg: JsonRpcRequest;
  try {
    msg = JSON.parse(rawLine) as JsonRpcRequest;
  } catch {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    };
  }

  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
    return {
      jsonrpc: "2.0",
      id: msg && typeof msg === "object" && "id" in msg ? (msg.id ?? null) : null,
      error: { code: -32600, message: "Invalid Request" },
    };
  }

  // Notifications carry no `id` property and must never receive a response
  if (!("id" in msg) || msg.id === undefined) {
    return null;
  }

  const id = msg.id;

  switch (msg.method) {
    case "initialize": {
      const requestedVersion =
        typeof msg.params?.protocolVersion === "string"
          ? msg.params.protocolVersion
          : undefined;
      const negotiated =
        requestedVersion &&
        (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(
          requestedVersion,
        )
          ? requestedVersion
          : "2025-03-26";

      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiated,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: "mcp-memory",
            version: "2.0.0",
          },
        },
      };
    }

    case "server/discover": {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersions: ["2026-03-01", ...SUPPORTED_PROTOCOL_VERSIONS],
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: "mcp-memory",
            version: "2.0.0",
          },
        },
      };
    }

    case "ping": {
      return { jsonrpc: "2.0", id, result: {} };
    }

    case "tools/list": {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: buildMcpToolDefinitions(options.activeProject),
        },
      };
    }

    case "tools/call": {
      const toolName =
        typeof msg.params?.name === "string" ? msg.params.name : "";
      const rawArgs =
        msg.params?.arguments &&
        typeof msg.params.arguments === "object" &&
        !Array.isArray(msg.params.arguments)
          ? (msg.params.arguments as Record<string, unknown>)
          : {};

      const toolResult = await executeProxiedToolCall(
        toolName,
        rawArgs,
        options,
      );
      return {
        jsonrpc: "2.0",
        id,
        result: toolResult,
      };
    }

    default: {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32601,
          message: `Method not found: ${msg.method}`,
        },
      };
    }
  }
}

async function executeProxiedToolCall(
  toolName: string,
  rawArgs: Record<string, unknown>,
  options: {
    apiClient: MemApiClient;
    activeProject: string | null;
    sourceAgent: string;
  },
): Promise<{
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}> {
  try {
    switch (toolName) {
      case "whoami": {
        const parsed = whoamiInputSchema.parse(rawArgs);
        try {
          const result = await options.apiClient.whoami();
          return {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
          };
        } catch (error) {
          if (error instanceof NotAuthenticatedError && !parsed.requireAuth) {
            const unauth = { subject: "", scopes: null, authenticated: false };
            return {
              content: [{ type: "text", text: JSON.stringify(unauth) }],
              structuredContent: unauth,
            };
          }
          throw error;
        }
      }

      case "capture": {
        const enriched = {
          ...rawArgs,
          sourceAgent:
            typeof rawArgs.sourceAgent === "string"
              ? rawArgs.sourceAgent
              : options.sourceAgent,
          ...(rawArgs.scope === "project" &&
            rawArgs.project === undefined &&
            options.activeProject && { project: options.activeProject }),
        };
        const input = captureInputSchema.parse(enriched);
        const result = await options.apiClient.capture(input);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      }

      case "recall": {
        const enriched = {
          ...rawArgs,
          ...(rawArgs.project === undefined &&
            rawArgs.scope !== "global" &&
            options.activeProject && { project: options.activeProject }),
        };
        const input = recallInputSchema.parse(enriched);
        const result = await options.apiClient.recall(input);
        return {
          content: [
            {
              type: "text",
              text: formatRecalledMemoriesUntrusted(result.memories),
            },
          ],
          structuredContent: result,
        };
      }

      case "supersede": {
        const enriched = {
          ...rawArgs,
          sourceAgent:
            typeof rawArgs.sourceAgent === "string"
              ? rawArgs.sourceAgent
              : options.sourceAgent,
        };
        const input = supersedeInputSchema.parse(enriched);
        const result = await options.apiClient.supersede(input);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      }

      case "forget": {
        const input = forgetInputSchema.parse(rawArgs);
        const result = await options.apiClient.forget(input.id);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      }

      default:
        return {
          isError: true,
          content: [
            { type: "text", text: `Unknown tool '${toolName}'` },
          ],
        };
    }
  } catch (error) {
    const message =
      error instanceof z.ZodError
        ? error.issues
            .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
            .join("; ")
        : error instanceof Error
          ? error.message
          : String(error);
    return {
      isError: true,
      content: [{ type: "text", text: message }],
    };
  }
}

export async function runMcpStdioProxy(
  options: McpStdioProxyOptions,
): Promise<void> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const cwd = options.cwd ?? process.cwd();
  const activeProject = resolveWorkspaceProject(cwd);
  const sourceAgent = options.sourceAgent ?? "mcp";

  const rl = readline.createInterface({
    input: stdin,
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const response = await handleMcpJsonRpcMessage(trimmed, {
      apiClient: options.apiClient,
      activeProject,
      sourceAgent,
    });
    if (response !== null) {
      stdout.write(`${JSON.stringify(response)}\n`);
    }
  }
}

function toCleanJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const generated = z.toJSONSchema(schema) as Record<string, unknown>;
  const { $schema: _ignored, ...rest } = generated;
  return rest;
}
