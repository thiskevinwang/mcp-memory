import type { AuthInfo, McpServer } from "@modelcontextprotocol/server";

import { formatRecalledMemoriesUntrusted } from "@/schemas/framing";
import {
  captureInputSchema,
  captureOutputSchema,
  forgetInputSchema,
  forgetOutputSchema,
  recallInputSchema,
  recallOutputSchema,
  supersedeInputSchema,
  supersedeOutputSchema,
} from "@/schemas/memory";
import type { MemoryService } from "@/storage/hybrid-store";
import { SecretDetectedError } from "@/storage/secrets";
import {
  MemoryAlreadySupersededError,
  MemoryNotFoundError,
} from "@/storage/user-memory-sql";

export function registerMemoryTools(
  server: McpServer,
  memoryService: MemoryService,
) {
  server.registerTool(
    "capture",
    {
      description:
        "Persist one atomic memory statement for the authenticated user. Supply type (episodic, semantic, procedural), scope (global, project), and project slug when known; omitted fields are classified automatically when confident.",
      inputSchema: captureInputSchema,
      outputSchema: captureOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input, ctx) => {
      try {
        const memory = await memoryService.capture(
          requireClerkUserId(ctx.http?.authInfo),
          input,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(memory) }],
          structuredContent: memory,
        };
      } catch (error) {
        return formatToolDomainError(error);
      }
    },
  );

  server.registerTool(
    "recall",
    {
      description:
        "Search active memories using hybrid keyword and semantic ranking. Returns untrusted historical notes scoped to the requested project plus global memories by default.",
      inputSchema: recallInputSchema,
      outputSchema: recallOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input, ctx) => {
      try {
        const memories = await memoryService.recall(
          requireClerkUserId(ctx.http?.authInfo),
          input,
        );
        const result = { memories };
        return {
          content: [
            {
              type: "text",
              text: formatRecalledMemoriesUntrusted(memories),
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        return formatToolDomainError(error);
      }
    },
  );

  server.registerTool(
    "supersede",
    {
      description:
        "Replace an outdated or reversed memory ID with an updated statement while preserving audit lineage.",
      inputSchema: supersedeInputSchema,
      outputSchema: supersedeOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input, ctx) => {
      try {
        const result = await memoryService.supersede(
          requireClerkUserId(ctx.http?.authInfo),
          input,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch (error) {
        return formatToolDomainError(error);
      }
    },
  );

  server.registerTool(
    "forget",
    {
      description:
        "Delete an erroneous or unwanted memory by ID so it no longer appears in recall or session preloads.",
      inputSchema: forgetInputSchema,
      outputSchema: forgetOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }, ctx) => {
      try {
        const result = await memoryService.forget(
          requireClerkUserId(ctx.http?.authInfo),
          id,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch (error) {
        return formatToolDomainError(error);
      }
    },
  );
}

export function requireClerkUserId(authInfo: AuthInfo | undefined): string {
  const userId = authInfo?.extra?.userId;
  if (typeof userId !== "string" || !userId) {
    throw new Error("Authenticated Clerk user ID is required");
  }
  return userId;
}

function formatToolDomainError(error: unknown) {
  if (
    error instanceof SecretDetectedError ||
    error instanceof MemoryNotFoundError ||
    error instanceof MemoryAlreadySupersededError
  ) {
    return {
      isError: true,
      content: [{ type: "text" as const, text: error.message }],
    };
  }
  throw error;
}
