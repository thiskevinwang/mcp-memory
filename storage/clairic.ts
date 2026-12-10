import * as z from "zod/v4";

import {
  MEMORY_SCOPES,
  MEMORY_TYPES,
  memoryScopeSchema,
  memoryTypeSchema,
  normalizeProjectSlug,
  type MemoryScope,
  type MemoryType,
} from "@/schemas/memory";
import type {
  ClassificationContext,
  ClassificationResult,
  MemoryClassifier,
} from "@/storage/hybrid-store";

export const CLAIRIC_MODEL = "@cf/cloudflare/clairic-flash";

const DEFAULT_MAX_P_NULL = 0.35;
const DEFAULT_MIN_CONFIDENCE = 0.55;
const NEW_PROJECT_MAX_P_NULL = 0.25;
const NEW_PROJECT_MIN_CONFIDENCE = 0.65;

const clairicAnswerSchema = z.object({
  value: z.unknown(),
  valid: z.boolean().optional(),
  confidence: z.number().min(0).max(1).optional(),
  p_null: z.number().min(0).max(1).optional(),
});
type ClairicAnswer = z.infer<typeof clairicAnswerSchema>;

const clairicResponseSchema = z.object({
  answers: z.record(z.string(), clairicAnswerSchema),
});

export type ClairicFieldDef =
  | {
      type: "enum";
      options: readonly string[];
      instructions: string;
    }
  | {
      type: "text";
      instructions: string;
    };

export interface ClairicRequest {
  model: "clairic-flash";
  state: string;
  fields: Record<string, ClairicFieldDef>;
}

export type ClairicRunner = (request: ClairicRequest) => Promise<unknown>;

export interface ClairicClassifierOptions {
  runClairic: ClairicRunner;
  maxPNull?: number;
  minConfidence?: number;
  onError?: (error: unknown) => void;
}

export function createClairicClassifier(
  options: ClairicClassifierOptions,
): MemoryClassifier {
  const maxPNull = options.maxPNull ?? DEFAULT_MAX_P_NULL;
  const minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE;

  return async (ctx: ClassificationContext): Promise<ClassificationResult> => {
    const fields: Record<string, ClairicFieldDef> = {};

    if (ctx.providedType === undefined) {
      fields.memory_type = {
        type: "enum",
        options: MEMORY_TYPES,
        instructions:
          "Classify what this memory statement preserves. Use 'episodic' for a particular past event, incident, or account of actions taken. Use 'procedural' for a reusable instruction, check, or workflow step telling how to perform a task in the future. Use 'semantic' for a durable fact, user preference, relationship, or active architectural decision. Return null if the text is too ambiguous to classify.",
      };
    }

    if (ctx.providedScope === undefined) {
      fields.memory_scope = {
        type: "enum",
        options: MEMORY_SCOPES,
        instructions:
          "Use 'global' if this statement expresses a user-wide preference, personal identity, or general rule across all repositories. Use 'project' only if the statement clearly refers to a specific codebase, repository, service, or named project.",
      };
    }

    const uniqueKnownProjects = [...new Set(ctx.knownProjects)].slice(0, 64);
    const needsProjectExtraction =
      ctx.providedProject === undefined && ctx.providedScope !== "global";

    if (needsProjectExtraction) {
      if (uniqueKnownProjects.length > 0) {
        fields.existing_project = {
          type: "enum",
          options: uniqueKnownProjects,
          instructions:
            "If the statement clearly refers to one of the user's existing project labels listed in options, select that exact project label. Otherwise return null.",
        };
      }
      fields.new_project_label = {
        type: "text",
        instructions:
          "If the statement explicitly names a repository, package, or project slug not covered by existing_project, extract its short lowercase slug such as 'mcp-memory' or 'owner/repo'. Return null if no explicit project name appears in the text.",
      };
    }

    if (Object.keys(fields).length === 0) {
      const resolvedScope: MemoryScope =
        ctx.providedScope ?? (ctx.providedProject ? "project" : "global");
      return {
        type: ctx.providedType ?? null,
        scope: resolvedScope,
        project:
          resolvedScope === "project" ? (ctx.providedProject ?? null) : null,
      };
    }

    try {
      const rawResponse = await options.runClairic({
        model: "clairic-flash",
        state: ctx.text,
        fields,
      });

      const parsed = clairicResponseSchema.safeParse(rawResponse);
      if (!parsed.success) {
        options.onError?.(
          new Error(`Unexpected Clairic response shape: ${parsed.error.message}`),
        );
        return fallbackClassification(ctx);
      }

      const answers = parsed.data.answers;

      const resolvedType: MemoryType | null =
        ctx.providedType ??
        readGatedEnum(
          answers.memory_type,
          memoryTypeSchema,
          maxPNull,
          minConfidence,
        );

      const extractedExistingProject = readGatedString(
        answers.existing_project,
        maxPNull,
        minConfidence,
      );
      const extractedNewProjectRaw = readGatedString(
        answers.new_project_label,
        NEW_PROJECT_MAX_P_NULL,
        NEW_PROJECT_MIN_CONFIDENCE,
      );

      const resolvedProject =
        ctx.providedProject ??
        extractedExistingProject ??
        (extractedNewProjectRaw
          ? normalizeProjectSlug(extractedNewProjectRaw)
          : null);

      const extractedScope = readGatedEnum(
        answers.memory_scope,
        memoryScopeSchema,
        maxPNull,
        minConfidence,
      );

      const resolvedScope: MemoryScope =
        ctx.providedScope === "global"
          ? "global"
          : ctx.providedScope === "project"
            ? resolvedProject
              ? "project"
              : "global"
            : resolvedProject && (extractedScope === "project" || extractedExistingProject !== null)
              ? "project"
              : "global";

      return {
        type: resolvedType,
        scope: resolvedScope,
        project: resolvedScope === "project" ? resolvedProject : null,
      };
    } catch (error) {
      options.onError?.(error);
      return fallbackClassification(ctx);
    }
  };
}

export function createWorkersAiClairicClassifier(ai: Ai): MemoryClassifier {
  return createClairicClassifier({
    async runClairic(request) {
      // Workers AI generated types lag newly released models like clairic-flash
      const runModel = ai.run.bind(ai) as (
        model: string,
        inputs: ClairicRequest,
      ) => Promise<unknown>;
      return await runModel(CLAIRIC_MODEL, request);
    },
    onError(error) {
      console.warn(
        JSON.stringify({
          event: "clairic_classification_fallback",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    },
  });
}

function fallbackClassification(
  ctx: ClassificationContext,
): ClassificationResult {
  const scope: MemoryScope =
    ctx.providedScope === "project" && ctx.providedProject
      ? "project"
      : "global";
  return {
    type: ctx.providedType ?? null,
    scope,
    project: scope === "project" ? (ctx.providedProject ?? null) : null,
  };
}

function isAnswerConfident(
  answer: ClairicAnswer | undefined,
  maxPNull: number,
  minConfidence: number,
): answer is ClairicAnswer {
  if (!answer || answer.value === null || answer.value === undefined) {
    return false;
  }
  if (answer.valid === false) return false;
  if (answer.p_null !== undefined && answer.p_null > maxPNull) return false;
  if (answer.confidence !== undefined && answer.confidence < minConfidence) {
    return false;
  }
  return true;
}

function readGatedEnum<T extends string>(
  answer: ClairicAnswer | undefined,
  schema: z.ZodType<T>,
  maxPNull: number,
  minConfidence: number,
): T | null {
  if (!isAnswerConfident(answer, maxPNull, minConfidence)) return null;
  const parsed = schema.safeParse(answer.value);
  return parsed.success ? parsed.data : null;
}

function readGatedString(
  answer: ClairicAnswer | undefined,
  maxPNull: number,
  minConfidence: number,
): string | null {
  if (!isAnswerConfident(answer, maxPNull, minConfidence)) return null;
  if (typeof answer.value !== "string" || !answer.value.trim()) return null;
  return answer.value.trim();
}
