import { describe, expect, test } from "bun:test";

import {
  createClairicClassifier,
  type ClairicRequest,
} from "@/storage/clairic";

describe("Clairic typed memory classifier", () => {
  test("prefers matching an existing project label enum over minting a new slug", async () => {
    let capturedRequest: ClairicRequest | undefined;
    const classify = createClairicClassifier({
      async runClairic(req) {
        capturedRequest = req;
        return {
          model: "clairic-flash",
          answers: {
            memory_type: {
              value: "procedural",
              valid: true,
              confidence: 0.91,
              p_null: 0.04,
            },
            memory_scope: {
              value: "project",
              valid: true,
              confidence: 0.88,
              p_null: 0.08,
            },
            existing_project: {
              value: "thiskevinwang/mcp-memory",
              valid: true,
              confidence: 0.84,
              p_null: 0.11,
            },
            new_project_label: {
              value: "mcp-memory-worker",
              valid: true,
              confidence: 0.72,
              p_null: 0.19,
            },
          },
        };
      },
    });

    const result = await classify({
      text: "In mcp-memory, always run wrangler types before tsc.",
      knownProjects: ["thiskevinwang/mcp-memory", "other-repo"],
    });

    expect(capturedRequest?.fields.existing_project).toEqual({
      type: "enum",
      options: ["thiskevinwang/mcp-memory", "other-repo"],
      instructions: expect.any(String),
    });
    expect(result).toEqual({
      type: "procedural",
      scope: "project",
      project: "thiskevinwang/mcp-memory",
    });
  });

  test("leaves uncertain fields unset when p_null exceeds threshold", async () => {
    const classify = createClairicClassifier({
      async runClairic() {
        return {
          model: "clairic-flash",
          answers: {
            memory_type: {
              value: "semantic",
              valid: true,
              confidence: 0.42,
              p_null: 0.61,
            },
            memory_scope: {
              value: "project",
              valid: true,
              confidence: 0.5,
              p_null: 0.55,
            },
            new_project_label: {
              value: "guessed-project",
              valid: true,
              confidence: 0.48,
              p_null: 0.52,
            },
          },
        };
      },
    });

    const result = await classify({
      text: "Fix deployment.",
      knownProjects: [],
    });

    expect(result).toEqual({
      type: null,
      scope: "global",
      project: null,
    });
  });

  test("mints a normalized new project slug when confidence is high and no existing project matches", async () => {
    const classify = createClairicClassifier({
      async runClairic() {
        return {
          model: "clairic-flash",
          answers: {
            memory_type: {
              value: "semantic",
              valid: true,
              confidence: 0.94,
              p_null: 0.03,
            },
            memory_scope: {
              value: "project",
              valid: true,
              confidence: 0.9,
              p_null: 0.06,
            },
            existing_project: {
              value: null,
              valid: false,
              confidence: 0.1,
              p_null: 0.9,
            },
            new_project_label: {
              value: "Payments Gateway V2",
              valid: true,
              confidence: 0.88,
              p_null: 0.09,
            },
          },
        };
      },
    });

    const result = await classify({
      text: "Payments Gateway V2 stores idempotency keys in Redis for 24 hours.",
      knownProjects: ["thiskevinwang/mcp-memory"],
    });

    expect(result).toEqual({
      type: "semantic",
      scope: "project",
      project: "payments-gateway-v2",
    });
  });

  test("skips already-supplied fields and fails open cleanly if Workers AI errors", async () => {
    const errors: unknown[] = [];
    const classify = createClairicClassifier({
      async runClairic() {
        throw new Error("Workers AI timeout");
      },
      onError(err) {
        errors.push(err);
      },
    });

    const result = await classify({
      text: "During yesterday's deploy, Vectorize took 4 seconds to index.",
      knownProjects: [],
      providedType: "episodic",
      providedScope: "project",
      providedProject: "mcp-memory",
    });

    // No fields were missing, so Clairic wasn't even called!
    expect(errors.length).toBe(0);
    expect(result).toEqual({
      type: "episodic",
      scope: "project",
      project: "mcp-memory",
    });

    // Now omit type so Clairic runs and fails open without throwing
    const fallback = await classify({
      text: "User prefers dark mode.",
      knownProjects: [],
    });
    expect(errors.length).toBe(1);
    expect(fallback).toEqual({
      type: null,
      scope: "global",
      project: null,
    });
  });
});
