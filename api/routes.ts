import { createMcpHonoApp } from "@modelcontextprotocol/hono";
import {
  buildOAuthProtectedResourceMetadata,
  createMcpHandler,
  isJSONRPCRequest,
  McpServer,
  type AuthInfo,
  type ClientRequest,
  type OAuthMetadata,
} from "@modelcontextprotocol/server";
import type { Context } from "hono";
import * as z from "zod/v4";

import { acl, isPublicRequest } from "@/acl";
import {
  captureInputSchema,
  forgetInputSchema,
  listMemoriesQuerySchema,
  preloadQuerySchema,
  projectMutationSchema,
  recallInputSchema,
  supersedeInputSchema,
} from "@/schemas/memory";
import type { MemoryService } from "@/storage/hybrid-store";
import { SecretDetectedError } from "@/storage/secrets";
import {
  MemoryAlreadySupersededError,
  MemoryNotFoundError,
} from "@/storage/user-memory-sql";
import { registerAuthTools } from "@/tools/auth.tool";
import { registerMemoryTools, requireClerkUserId } from "@/tools/memory.tool";

export type BearerAuthGate = (
  request: Request,
) => Promise<AuthInfo | Response>;

export interface CreateMemoryAppOptions {
  memoryService: MemoryService;
  gate: BearerAuthGate;
  resourceUrl: URL;
  getOAuthMetadata: () => Promise<OAuthMetadata>;
  allowedHosts?: string[];
}

export function createMemoryApp(options: CreateMemoryAppOptions) {
  const mcpHttpHandler = createMcpHandler(() => {
    const server = new McpServer({ name: "mcp-memory", version: "2.0.0" });
    registerAuthTools(server);
    registerMemoryTools(server, options.memoryService);
    return server;
  });

  const app = createMcpHonoApp(
    options.allowedHosts
      ? { allowedHosts: options.allowedHosts }
      : { host: "0.0.0.0" },
  );

  app.get("/", (c) => {
    return c.text("You're probably looking for /mcp");
  });

  app.get("/.well-known/oauth-protected-resource/mcp", async (c) => {
    return c.json(
      buildOAuthProtectedResourceMetadata({
        resourceServerUrl: options.resourceUrl,
        oauthMetadata: await options.getOAuthMetadata(),
      }),
    );
  });

  app.all("/mcp", async (c) => {
    const parsedBody = readParsedBody(c) as ClientRequest | undefined;
    if (!parsedBody || !isJSONRPCRequest(parsedBody)) {
      return c.json(
        {
          error: "invalid_client_request",
          error_description: "Invalid client request",
        },
        422,
      );
    }

    const authInfo = await options.gate(c.req.raw);
    if (authInfo instanceof Response) {
      if (isPublicRequest(parsedBody, acl)) {
        return mcpHttpHandler.fetch(c.req.raw, { parsedBody });
      }
      return authInfo;
    }

    return mcpHttpHandler.fetch(c.req.raw, {
      parsedBody,
      authInfo,
    });
  });

  app.get("/api/whoami", async (c) => {
    const authInfo = await options.gate(c.req.raw);
    if (authInfo instanceof Response) return authInfo;
    const userId = requireClerkUserId(authInfo);
    return c.json({
      subject: userId,
      scopes: authInfo.scopes ?? null,
      authenticated: true,
    });
  });

  app.get("/api/preload", async (c) => {
    const authInfo = await options.gate(c.req.raw);
    if (authInfo instanceof Response) return authInfo;
    try {
      const query = preloadQuerySchema.parse(c.req.query());
      const result = await options.memoryService.preload(
        requireClerkUserId(authInfo),
        query,
      );
      return c.json(result);
    } catch (error) {
      return handleApiError(c, error);
    }
  });

  app.get("/api/memories", async (c) => {
    const authInfo = await options.gate(c.req.raw);
    if (authInfo instanceof Response) return authInfo;
    try {
      const query = listMemoriesQuerySchema.parse(c.req.query());
      const result = await options.memoryService.listMemories(
        requireClerkUserId(authInfo),
        query,
      );
      return c.json(result);
    } catch (error) {
      return handleApiError(c, error);
    }
  });

  app.post("/api/memories", async (c) => {
    const authInfo = await options.gate(c.req.raw);
    if (authInfo instanceof Response) return authInfo;
    try {
      const input = captureInputSchema.parse(await readJsonBody(c));
      const result = await options.memoryService.capture(
        requireClerkUserId(authInfo),
        input,
      );
      return c.json(result, result.deduplicated ? 200 : 201);
    } catch (error) {
      return handleApiError(c, error);
    }
  });

  app.post("/api/memories/recall", async (c) => {
    const authInfo = await options.gate(c.req.raw);
    if (authInfo instanceof Response) return authInfo;
    try {
      const input = recallInputSchema.parse(await readJsonBody(c));
      const memories = await options.memoryService.recall(
        requireClerkUserId(authInfo),
        input,
      );
      return c.json({ memories });
    } catch (error) {
      return handleApiError(c, error);
    }
  });

  app.post("/api/memories/supersede", async (c) => {
    const authInfo = await options.gate(c.req.raw);
    if (authInfo instanceof Response) return authInfo;
    try {
      const input = supersedeInputSchema.parse(await readJsonBody(c));
      const result = await options.memoryService.supersede(
        requireClerkUserId(authInfo),
        input,
      );
      return c.json(result, 201);
    } catch (error) {
      return handleApiError(c, error);
    }
  });

  app.delete("/api/memories/:id", async (c) => {
    const authInfo = await options.gate(c.req.raw);
    if (authInfo instanceof Response) return authInfo;
    try {
      const { id } = forgetInputSchema.parse({ id: c.req.param("id") });
      const result = await options.memoryService.forget(
        requireClerkUserId(authInfo),
        id,
      );
      return c.json(result);
    } catch (error) {
      return handleApiError(c, error);
    }
  });

  app.get("/api/projects", async (c) => {
    const authInfo = await options.gate(c.req.raw);
    if (authInfo instanceof Response) return authInfo;
    try {
      const projects = await options.memoryService.listProjects(
        requireClerkUserId(authInfo),
      );
      return c.json({ projects });
    } catch (error) {
      return handleApiError(c, error);
    }
  });

  app.post("/api/projects", async (c) => {
    const authInfo = await options.gate(c.req.raw);
    if (authInfo instanceof Response) return authInfo;
    try {
      const mutation = projectMutationSchema.parse(await readJsonBody(c));
      const result = await options.memoryService.mutateProject(
        requireClerkUserId(authInfo),
        mutation,
      );
      return c.json(result);
    } catch (error) {
      return handleApiError(c, error);
    }
  });

  app.onError((err, c) => {
    console.error(err);
    return c.json(
      {
        error: "unexpected_error",
        error_description: "Unexpected error",
      },
      500,
    );
  });

  return app;
}

function readParsedBody(c: Context): unknown {
  return c.get("parsedBody" as never);
}

async function readJsonBody(c: Context): Promise<unknown> {
  const existing = readParsedBody(c);
  if (existing !== undefined) return existing;
  return await c.req.json();
}

function handleApiError(c: Context, error: unknown) {
  if (error instanceof z.ZodError) {
    return c.json(
      {
        error: "validation_error",
        error_description: error.issues
          .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
          .join("; "),
      },
      400,
    );
  }
  if (error instanceof SecretDetectedError) {
    return c.json(
      {
        error: "secret_detected",
        error_description: error.message,
      },
      400,
    );
  }
  if (error instanceof MemoryNotFoundError) {
    return c.json(
      {
        error: "not_found",
        error_description: error.message,
      },
      404,
    );
  }
  if (error instanceof MemoryAlreadySupersededError) {
    return c.json(
      {
        error: "conflict",
        error_description: error.message,
        supersededBy: error.supersededBy,
      },
      409,
    );
  }
  if (error instanceof Error) {
    return c.json(
      {
        error: "bad_request",
        error_description: error.message,
      },
      400,
    );
  }
  throw error;
}
