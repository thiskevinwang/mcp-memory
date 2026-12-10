import * as z from "zod/v4";

export const MAX_MEMORY_TEXT_LENGTH = 2_000;
export const MAX_RECALL_RESULTS = 20;
export const DEFAULT_RECALL_LIMIT = 5;
export const DEFAULT_PRELOAD_MAX_CHARS = 2_000;

export const MEMORY_TYPES = ["episodic", "semantic", "procedural"] as const;
export const memoryTypeSchema = z.enum(MEMORY_TYPES);
export type MemoryType = z.infer<typeof memoryTypeSchema>;

export const MEMORY_SCOPES = ["global", "project"] as const;
export const memoryScopeSchema = z.enum(MEMORY_SCOPES);
export type MemoryScope = z.infer<typeof memoryScopeSchema>;

export const KNOWN_AGENTS = [
  "codex",
  "claude",
  "grok",
  "antigravity",
  "pi",
  "cli",
  "mcp",
] as const;
export type KnownAgent = (typeof KNOWN_AGENTS)[number];

export const sourceAgentSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9._-]+$/, "Source agent must contain only alphanumeric, dot, underscore, or hyphen characters");

export const projectSlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(
    /^[a-z0-9][a-z0-9._/-]*$/,
    "Project label must be a lowercase slug containing letters, digits, dots, underscores, slashes, or hyphens",
  )
  .refine((slug) => !slug.includes("..") && !slug.endsWith("/"), {
    message: "Project label must not contain '..' or end with '/'",
  });

export function normalizeProjectSlug(raw: string): string | null {
  let trimmed = raw.trim();
  if (!trimmed) return null;

  // Handle SCP-style git URLs like git@github.com:owner/repo.git
  const scpMatch = trimmed.match(/^[^@\s]+@([^:\s]+):(.+)$/);
  if (scpMatch) {
    trimmed = scpMatch[2] ?? trimmed;
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      trimmed = parsed.pathname;
    } catch {
      return null;
    }
  }

  const cleaned = trimmed
    .toLowerCase()
    .replace(/^\/+/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .replace(/[^a-z0-9._/-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/^-+|-+$/g, "");

  if (!cleaned) return null;
  const truncated = cleaned.slice(0, 80).replace(/[/-]+$/, "");
  const parsed = projectSlugSchema.safeParse(truncated);
  return parsed.success ? parsed.data : null;
}

export const memoryTextSchema = z
  .string()
  .min(1)
  .max(MAX_MEMORY_TEXT_LENGTH)
  .refine((text) => text.trim().length > 0, {
    message: "Memory text must not be empty or whitespace only",
  });

export const captureInputSchema = z
  .object({
    text: memoryTextSchema.describe("Single atomic memory statement to persist"),
    type: memoryTypeSchema
      .optional()
      .describe("Content classification: episodic, semantic, or procedural"),
    scope: memoryScopeSchema
      .optional()
      .describe("Visibility tier: global for user-wide facts, or project for project-bound context"),
    project: projectSlugSchema
      .optional()
      .describe("Project label slug when scope is project"),
    sourceAgent: sourceAgentSchema
      .optional()
      .describe("Identifier of the agent or client capturing the memory"),
  })
  .refine(
    (input) => !(input.scope === "global" && input.project !== undefined),
    {
      message: "Global memories cannot specify a project label",
      path: ["project"],
    },
  );
export type CaptureInput = z.infer<typeof captureInputSchema>;

export const captureOutputSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  type: memoryTypeSchema.nullable(),
  scope: memoryScopeSchema,
  project: z.string().nullable(),
  deduplicated: z.boolean(),
});
export type CaptureOutput = z.infer<typeof captureOutputSchema>;

export const distinctTypesListSchema = z
  .array(memoryTypeSchema)
  .min(1)
  .max(MEMORY_TYPES.length)
  .refine((types) => new Set(types).size === types.length, {
    message: "types must not contain duplicate values",
  });

export const recallScopeFilterSchema = z.enum(["global", "project", "all"]);
export type RecallScopeFilter = z.infer<typeof recallScopeFilterSchema>;

export const recallInputSchema = z.object({
  query: memoryTextSchema.describe("Natural-language and keyword recall query"),
  types: distinctTypesListSchema
    .optional()
    .describe("Filter to one or more memory types; excludes unclassified records when set"),
  scope: recallScopeFilterSchema
    .optional()
    .describe("Scope filter: project, global, or all. Defaults to current project plus global"),
  project: projectSlugSchema
    .optional()
    .describe("Project label slug to match for project-scoped memories"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_RECALL_RESULTS)
    .default(DEFAULT_RECALL_LIMIT),
  maxAgeDays: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Only return memories saved within this many recent days"),
});
export type RecallInput = z.infer<typeof recallInputSchema>;

export const recalledMemorySchema = z.object({
  id: z.string(),
  text: z.string(),
  type: memoryTypeSchema.nullable(),
  scope: memoryScopeSchema,
  project: z.string().nullable(),
  sourceAgent: z.string().nullable(),
  createdAt: z.string(),
  score: z.number(),
});
export type RecalledMemory = z.infer<typeof recalledMemorySchema>;

export const recallOutputSchema = z.object({
  memories: z.array(recalledMemorySchema),
});
export type RecallOutput = z.infer<typeof recallOutputSchema>;

export const supersedeInputSchema = z
  .object({
    targetId: z.string().min(1).describe("ID of the outdated memory to replace"),
    text: memoryTextSchema.describe("Updated memory statement replacing the outdated fact"),
    type: memoryTypeSchema
      .optional()
      .describe("Optional updated content type; inherits from replaced memory if omitted"),
    scope: memoryScopeSchema
      .optional()
      .describe("Optional updated scope; inherits from replaced memory if omitted"),
    project: projectSlugSchema
      .optional()
      .describe("Optional updated project label"),
    sourceAgent: sourceAgentSchema.optional(),
  })
  .refine(
    (input) => !(input.scope === "global" && input.project !== undefined),
    {
      message: "Global memories cannot specify a project label",
      path: ["project"],
    },
  );
export type SupersedeInput = z.infer<typeof supersedeInputSchema>;

export const supersedeOutputSchema = z.object({
  id: z.string(),
  supersededId: z.string(),
  createdAt: z.string(),
  type: memoryTypeSchema.nullable(),
  scope: memoryScopeSchema,
  project: z.string().nullable(),
});
export type SupersedeOutput = z.infer<typeof supersedeOutputSchema>;

export const forgetInputSchema = z.object({
  id: z.string().min(1).describe("ID of the memory to forget"),
});
export type ForgetInput = z.infer<typeof forgetInputSchema>;

export const forgetOutputSchema = z.object({
  id: z.string(),
  forgotten: z.boolean(),
});
export type ForgetOutput = z.infer<typeof forgetOutputSchema>;

export const storedMemorySchema = z.object({
  id: z.string(),
  text: z.string(),
  type: memoryTypeSchema.nullable(),
  scope: memoryScopeSchema,
  project: z.string().nullable(),
  sourceAgent: z.string().nullable(),
  supersededBy: z.string().nullable(),
  deletedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type StoredMemory = z.infer<typeof storedMemorySchema>;

export const episodicPreviewSchema = z.object({
  id: z.string(),
  preview: z.string(),
  createdAt: z.string(),
});
export type EpisodicPreview = z.infer<typeof episodicPreviewSchema>;

export const preloadQuerySchema = z.object({
  project: projectSlugSchema.optional(),
  maxChars: z.coerce
    .number()
    .int()
    .min(200)
    .max(10_000)
    .default(DEFAULT_PRELOAD_MAX_CHARS),
  episodicWindowDays: z.coerce.number().int().min(1).max(90).default(7),
});
export type PreloadQuery = z.infer<typeof preloadQuerySchema>;

export const preloadResponseSchema = z.object({
  project: z.string().nullable(),
  memories: z.array(storedMemorySchema),
  recentEpisodicCount: z.number().int().nonnegative(),
  recentEpisodicPreviews: z.array(episodicPreviewSchema),
  formattedContext: z.string(),
});
export type PreloadResponse = z.infer<typeof preloadResponseSchema>;

export const listMemoriesQuerySchema = z.object({
  project: projectSlugSchema.optional(),
  scope: memoryScopeSchema.optional(),
  type: memoryTypeSchema.optional(),
  includeHistory: z
    .enum(["true", "false"])
    .optional()
    .transform((val) => val === "true"),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  offset: z.coerce.number().int().min(0).default(0),
});
export type ListMemoriesQuery = z.infer<typeof listMemoriesQuerySchema>;

export const listMemoriesResponseSchema = z.object({
  memories: z.array(storedMemorySchema),
  total: z.number().int().nonnegative(),
});
export type ListMemoriesResponse = z.infer<typeof listMemoriesResponseSchema>;

export const projectRecordSchema = z.object({
  slug: projectSlugSchema,
  aliases: z.array(projectSlugSchema),
  description: z.string().nullable(),
  memoryCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectRecord = z.infer<typeof projectRecordSchema>;

export const projectMutationSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    slug: projectSlugSchema,
    description: z.string().trim().max(240).optional(),
    aliases: z.array(projectSlugSchema).max(20).optional(),
  }),
  z.object({
    action: z.literal("rename"),
    from: projectSlugSchema,
    to: projectSlugSchema,
  }),
  z.object({
    action: z.literal("alias"),
    slug: projectSlugSchema,
    alias: projectSlugSchema,
  }),
  z.object({
    action: z.literal("delete"),
    slug: projectSlugSchema,
  }),
]);
export type ProjectMutation = z.infer<typeof projectMutationSchema>;
