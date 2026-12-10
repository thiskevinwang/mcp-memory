import { env } from "cloudflare:workers";

import {
  getOAuthProtectedResourceMetadataUrl,
  requireBearerAuth,
  resourceUrlFromServerUrl,
} from "@modelcontextprotocol/server";

import { createMemoryApp } from "@/api/routes";
import { ClerkAuth } from "@/clerk-auth";
import { createWorkersAiClairicClassifier } from "@/storage/clairic";
import { createCloudflareHybridMemoryStore } from "@/storage/hybrid-store";
import { UserMemoryDO } from "@/storage/user-memory-do";

export { UserMemoryDO };

const resourceUrl = resourceUrlFromServerUrl(env.MCP_RESOURCE_URL);
const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl);

const clerkAuth = new ClerkAuth({
  publishableKey: env.CLERK_PUBLISHABLE_KEY,
  secretKey: env.CLERK_SECRET_KEY,
  audience: resourceUrl.href,
});

const gate = requireBearerAuth({
  verifier: clerkAuth,
  resourceMetadataUrl,
});

const memoryService = createCloudflareHybridMemoryStore({
  ai: env.AI,
  vectorIndex: env.MEMORIES,
  userMemoryNamespace: env.USER_MEMORY,
  classifyMemory: createWorkersAiClairicClassifier(env.AI),
});

const app = createMemoryApp({
  memoryService,
  gate,
  resourceUrl,
  getOAuthMetadata: () => clerkAuth.getOAuthMetadata(),
  allowedHosts: env.ALLOWED_HOSTS,
});

export default {
  fetch(req, workerEnv, ctx) {
    return app.fetch(req, workerEnv, ctx);
  },
} satisfies ExportedHandler<Env>;
