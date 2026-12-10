import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireBearerAuth } from "@modelcontextprotocol/server";

import { createMemoryApp } from "../api/routes";
import { HybridMemoryStore } from "../storage/hybrid-store";
import {
  UserMemoryDatabase,
  type SqlExecutor,
  type SqlValue,
} from "../storage/user-memory-sql";
import { MemApiClient } from "./api-client";
import { MemOAuthProvider } from "./auth/oauth";
import {
  runAgentRemoveCommand,
  runAgentSetupCommand,
  runAgentStatusCommand,
} from "./commands/agent-commands";
import { createCommandRuntime } from "./commands/memory-commands";
import type { CliPaths } from "./config";
import { inspectAgentStatus, resolveMemInvocation } from "./installers/agents";
import { executeHookEvent, INSTALLABLE_AGENTS } from "./plumbing/hooks";
import { compileStandaloneBinary, installGlobalBinary } from "./scripts/compile";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTestEnvironment() {
  const root = makeTempDir("mem-agents-test-");
  const paths: CliPaths = {
    homeDir: join(root, "home"),
    configDir: join(root, "config"),
    cacheDir: join(root, "cache"),
  };
  const projectDir = join(root, "workspace");
  mkdirSync(paths.homeDir, { recursive: true });
  mkdirSync(join(projectDir, ".git"), { recursive: true });
  writeFileSync(
    join(projectDir, ".git", "config"),
    `[remote "origin"]\n\turl = https://github.com/thiskevinwang/mcp-memory.git\n`,
    "utf8",
  );

  const sqlite = new Database(":memory:");
  const executor: SqlExecutor = {
    exec(query: string, ...bindings: SqlValue[]) {
      return sqlite
        .query(query)
        .all(...(bindings as Array<string | number | null>)) as Array<
        Record<string, SqlValue>
      >;
    },
    transaction<T>(fn: () => T): T {
      return sqlite.transaction(fn)();
    },
  };
  const db = new UserMemoryDatabase(executor);

  const memoryService = new HybridMemoryStore({
    getUserBackend: () => db,
    vectorIndex: {
      async upsert() {
        return { mutationId: "1" };
      },
      async deleteByIds() {
        return { mutationId: "2" };
      },
      async query() {
        return { matches: [], count: 0 };
      },
    },
    async createEmbedding() {
      return [0.2, 0.4, 0.6, 0.8];
    },
  });

  const gate = requireBearerAuth({
    verifier: {
      async verifyAccessToken(token) {
        if (token !== "hook-token") throw new Error("unauthorized");
        return {
          token,
          clientId: "mem-cli",
          scopes: ["openid"],
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          extra: { userId: "user_hooks" },
        };
      },
    },
  });

  const app = createMemoryApp({
    memoryService,
    gate,
    resourceUrl: new URL("http://localhost:8787/mcp"),
    async getOAuthMetadata() {
      return {
        issuer: "https://issuer.example",
        authorization_endpoint: "https://issuer.example/authorize",
        token_endpoint: "https://issuer.example/token",
        response_types_supported: ["code"],
      };
    },
    allowedHosts: ["localhost"],
  });

  const serverUrl = new URL("http://localhost:8787/mcp");
  const provider = new MemOAuthProvider(serverUrl, { paths });
  provider.saveTokens({
    access_token: "hook-token",
    token_type: "Bearer",
    expires_in: 3600,
  });

  const apiClient = new MemApiClient({
    provider,
    paths,
    fetchFn: async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("host", "localhost:8787");
      return await app.request(input.toString(), { ...init, headers });
    },
  });

  const logs: string[] = [];
  const runtime = createCommandRuntime({
    cwd: projectDir,
    paths,
    provider,
    apiClient,
    writeOut: (line) => logs.push(line),
    writeErr: (line) => logs.push(line),
  });

  return { paths, projectDir, apiClient, runtime, logs };
}

describe("mem agent setup, status, remove, and lifecycle hooks", () => {
  test("idempotently installs and removes MCP, SKILL.md, and hooks across Codex, Claude, Grok, Antigravity, and Pi while preserving user configs", async () => {
    const { paths, projectDir, runtime } = createTestEnvironment();

    // Seed pre-existing user settings and comments across all 4 agents, including
    // TOML 1.0 RFC 3339 timestamps, array-of-tables, and multiline strings that
    // Bun's internal bunfig parser rejects.
    mkdirSync(join(paths.homeDir, ".codex"), { recursive: true });
    writeFileSync(
      join(paths.homeDir, ".codex", "config.toml"),
      [
        `# Keep my custom Codex comment`,
        `model = "gpt-5"`,
        `last_checked = 2026-12-09T22:34:13Z`,
        `updated_at = 2026-12-10T08:49:51-05:00`,
        `instructions = """`,
        `Do not mistake [mcp_servers.mcp-memory] inside a multiline string for a table header.`,
        `"""`,
        ``,
        `[projects."/Users/kevin/repos/mcp-memory"]`,
        `trust_level = "trusted"`,
        ``,
        `[[profiles]]`,
        `name = "default"`,
        ``,
        `[mcp_servers.other-tool]`,
        `command = "other"`,
        `args = ["--stdio"]`,
        ``,
      ].join("\n"),
      "utf8",
    );

    mkdirSync(join(paths.homeDir, ".claude"), { recursive: true });
    writeFileSync(
      join(paths.homeDir, ".claude.json"),
      JSON.stringify({ mcpServers: { github: { command: "gh-mcp" } } }, null, 2),
      "utf8",
    );
    writeFileSync(
      join(paths.homeDir, ".claude", "settings.json"),
      JSON.stringify(
        {
          hooks: {
            SessionStart: [
              {
                matcher: "*",
                hooks: [{ type: "command", command: "echo custom-claude-hook" }],
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    mkdirSync(join(paths.homeDir, ".gemini", "config"), { recursive: true });
    writeFileSync(
      join(paths.homeDir, ".gemini", "config", "hooks.json"),
      JSON.stringify(
        {
          "lint-checker": {
            PostToolUse: [
              {
                matcher: "run_command",
                hooks: [{ type: "command", command: "./lint.sh" }],
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    mkdirSync(join(paths.homeDir, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(paths.homeDir, ".pi", "agent", "mcp.json"),
      JSON.stringify(
        { mcpServers: { filesystem: { command: "fs-mcp" } } },
        null,
        2,
      ),
      "utf8",
    );

    const invocation = {
      command: "mem",
      prefixArgs: [],
      shellPrefix: "mem",
    };

    // Run setup twice to prove idempotency
    await runAgentSetupCommand(runtime, {
      agentsFlag: "codex,claude,grok,antigravity,pi",
      yes: true,
      skipAuth: true,
      invocation,
    });
    await runAgentSetupCommand(runtime, {
      agentsFlag: "codex,claude,grok,antigravity,pi",
      yes: true,
      skipAuth: true,
      invocation,
    });

    for (const agent of INSTALLABLE_AGENTS) {
      const st = inspectAgentStatus(agent, {
        scope: "global",
        homeDir: paths.homeDir,
        projectDir,
      });
      expect(st.mcpConfigured).toBe(true);
      expect(st.skillInstalled).toBe(true);
      expect(st.hooksInstalled).toBe(true);
    }

    // Verify Codex TOML preserved comment, timestamps, multiline string, and other-tool
    const codexToml = readFileSync(
      join(paths.homeDir, ".codex", "config.toml"),
      "utf8",
    );
    expect(codexToml).toContain("# Keep my custom Codex comment");
    expect(codexToml).toContain("last_checked = 2026-12-09T22:34:13Z");
    expect(codexToml).toContain(
      "Do not mistake [mcp_servers.mcp-memory] inside a multiline string",
    );
    expect(codexToml).toContain(`[mcp_servers.other-tool]`);
    expect(codexToml).toContain(
      `[mcp_servers.mcp-memory]\ncommand = "mem"\nargs = ["mcp", "--agent", "codex"]`,
    );
    expect(codexToml.match(/^\[mcp_servers\.mcp-memory\]$/gm)?.length).toBe(1);

    // Verify Claude settings.json has no duplicate mem hooks and kept user hook
    const claudeSettings = JSON.parse(
      readFileSync(join(paths.homeDir, ".claude", "settings.json"), "utf8"),
    ) as { hooks: { SessionStart: unknown[]; PreCompact: unknown[] } };
    expect(claudeSettings.hooks.SessionStart.length).toBe(2);
    expect(claudeSettings.hooks.PreCompact.length).toBe(1);

    // Verify Pi mcp.json sets exposure="direct" and preserves existing servers,
    // and generates ~/.pi/agent/extensions/mcp-memory.ts
    const piMcp = JSON.parse(
      readFileSync(join(paths.homeDir, ".pi", "agent", "mcp.json"), "utf8"),
    ) as {
      mcpServers: Record<
        string,
        { command: string; args: string[]; exposure?: string }
      >;
    };
    expect(piMcp.mcpServers.filesystem?.command).toBe("fs-mcp");
    expect(piMcp.mcpServers["mcp-memory"]).toMatchObject({
      command: "mem",
      args: ["mcp", "--agent", "pi"],
      exposure: "direct",
    });
    const piExtSource = readFileSync(
      join(paths.homeDir, ".pi", "agent", "extensions", "mcp-memory.ts"),
      "utf8",
    );
    expect(piExtSource).toContain(`pi.on("before_agent_start"`);

    // Status JSON works
    const statusOut: string[] = [];
    runAgentStatusCommand(
      { ...runtime, writeOut: (l) => statusOut.push(l) },
      { json: true },
    );
    const parsedStatus = JSON.parse(statusOut.join("\n")) as {
      agents: Array<{ mcpConfigured: boolean }>;
    };
    expect(parsedStatus.agents.length).toBe(5);
    expect(parsedStatus.agents.every((a) => a.mcpConfigured)).toBe(true);

    // Remove all 5 integrations and verify user configs remain intact
    runAgentRemoveCommand(runtime, {
      agentsFlag: "codex,claude,grok,antigravity,pi",
    });

    for (const agent of INSTALLABLE_AGENTS) {
      const st = inspectAgentStatus(agent, {
        scope: "global",
        homeDir: paths.homeDir,
        projectDir,
      });
      expect(st.mcpConfigured).toBe(false);
      expect(st.skillInstalled).toBe(false);
      expect(st.hooksInstalled).toBe(false);
    }

    const codexAfterRemove = readFileSync(
      join(paths.homeDir, ".codex", "config.toml"),
      "utf8",
    );
    expect(codexAfterRemove).toContain("# Keep my custom Codex comment");
    expect(codexAfterRemove).toContain("[mcp_servers.other-tool]");

    const agyHooksAfterRemove = JSON.parse(
      readFileSync(
        join(paths.homeDir, ".gemini", "config", "hooks.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(agyHooksAfterRemove["lint-checker"]).toBeDefined();
    expect(agyHooksAfterRemove["mcp-memory"]).toBeUndefined();

    const piMcpAfterRemove = JSON.parse(
      readFileSync(join(paths.homeDir, ".pi", "agent", "mcp.json"), "utf8"),
    ) as { mcpServers: Record<string, unknown> };
    expect(piMcpAfterRemove.mcpServers.filesystem).toBeDefined();
    expect(piMcpAfterRemove.mcpServers["mcp-memory"]).toBeUndefined();
    expect(
      existsSync(
        join(paths.homeDir, ".pi", "agent", "extensions", "mcp-memory.ts"),
      ),
    ).toBe(false);
  });

  test("executes SessionStart, PreCompact, and Antigravity PreInvocation hooks with session deduplication and strict protojson", async () => {
    const { paths, projectDir, apiClient } = createTestEnvironment();

    await apiClient.capture({
      text: "Run bun run typecheck before opening a pull request.",
      type: "procedural",
      scope: "project",
      project: "thiskevinwang/mcp-memory",
    });
    await apiClient.capture({
      text: "Fixed OAuth callback port collision during local tests.",
      type: "episodic",
      scope: "project",
      project: "thiskevinwang/mcp-memory",
    });

    // 1. Antigravity SessionStart returns strict protojson injectSteps
    const agyStart = await executeHookEvent({
      agent: "antigravity",
      event: "session-start",
      rawStdin: JSON.stringify({
        conversationId: "conv-agy-1",
        cwd: projectDir,
      }),
      apiClient,
      paths,
    });
    const parsedAgyStart = JSON.parse(agyStart) as {
      injectSteps: Array<{ systemMessage: { systemMessage: string } }>;
    };
    expect(Object.keys(parsedAgyStart)).toEqual(["injectSteps"]);
    const injectedMsg =
      parsedAgyStart.injectSteps[0]?.systemMessage.systemMessage ?? "";
    expect(injectedMsg).toContain("Run bun run typecheck");
    expect(injectedMsg).toContain("Recent episodic activity (1 event");

    // 2. Claude + Grok deduplication on shared session_id
    const claudeStart = await executeHookEvent({
      agent: "claude",
      event: "session-start",
      rawStdin: JSON.stringify({
        session_id: "shared-session-42",
        cwd: projectDir,
      }),
      apiClient,
      paths,
    });
    expect(claudeStart).toContain("<historical_memories");

    const grokDuplicate = await executeHookEvent({
      agent: "grok",
      event: "session-start",
      rawStdin: JSON.stringify({
        session_id: "shared-session-42",
        cwd: projectDir,
      }),
      apiClient,
      paths,
    });
    expect(grokDuplicate).toBe("");

    // 3. Antigravity PreInvocation debounces per 40-step bucket and only fires on invocationNum === 0
    const artifactDir = join(paths.cacheDir, "brain", "conv-agy-1");
    const nonZeroInvocation = await executeHookEvent({
      agent: "antigravity",
      event: "pre-invocation",
      rawStdin: JSON.stringify({
        conversationId: "conv-agy-1",
        artifactDirectoryPath: artifactDir,
        invocationNum: 2,
        initialNumSteps: 45,
      }),
      apiClient,
      paths,
    });
    expect(nonZeroInvocation).toBe("{}");

    const firstBucket = await executeHookEvent({
      agent: "antigravity",
      event: "pre-invocation",
      rawStdin: JSON.stringify({
        conversationId: "conv-agy-1",
        artifactDirectoryPath: artifactDir,
        invocationNum: 0,
        initialNumSteps: 45,
      }),
      apiClient,
      paths,
    });
    const parsedBucket = JSON.parse(firstBucket) as Record<string, unknown>;
    expect(Object.keys(parsedBucket).sort()).toEqual([
      "injectSteps",
      "terminationBehavior",
    ]);

    const duplicateBucket = await executeHookEvent({
      agent: "antigravity",
      event: "pre-invocation",
      rawStdin: JSON.stringify({
        conversationId: "conv-agy-1",
        artifactDirectoryPath: artifactDir,
        invocationNum: 0,
        initialNumSteps: 52,
      }),
      apiClient,
      paths,
    });
    expect(duplicateBucket).toBe("{}");

    // 4. Claude PreCompact reminder
    const preCompact = await executeHookEvent({
      agent: "claude",
      event: "pre-compact",
      rawStdin: "{}",
      apiClient,
      paths,
    });
    expect(preCompact).toContain("Context compaction");
  });

  test("compiles a standalone native mem executable that runs without bun in PATH and resolves direct binary invocation", async () => {
    const { paths } = createTestEnvironment();
    const binDir = makeTempDir("mem-global-bin-");
    const outBinary = join(binDir, "dist", "mem");

    const compiledPath = compileStandaloneBinary(outBinary);
    expect(existsSync(compiledPath)).toBe(true);

    const prevInstallDir = process.env.MEM_INSTALL_DIR;
    process.env.MEM_INSTALL_DIR = join(binDir, "installed");
    let installedBinary: string;
    try {
      installedBinary = installGlobalBinary(compiledPath);
    } finally {
      if (prevInstallDir === undefined) delete process.env.MEM_INSTALL_DIR;
      else process.env.MEM_INSTALL_DIR = prevInstallDir;
    }
    expect(existsSync(installedBinary)).toBe(true);

    // Run with PATH="" to prove the executable does not depend on bun at runtime
    const statusProc = Bun.spawnSync(
      [installedBinary, "agent", "status", "--json"],
      {
        env: {
          PATH: "",
          MEM_HOME_DIR: paths.homeDir,
          MEM_CONFIG_DIR: paths.configDir,
          MEM_CACHE_DIR: paths.cacheDir,
        },
        stderr: "pipe",
        stdout: "pipe",
      },
    );
    expect(statusProc.exitCode).toBe(0);
    const parsed = JSON.parse(statusProc.stdout.toString("utf8")) as {
      scope: string;
      agents: Array<{ agent: string }>;
    };
    expect(parsed.scope).toBe("global");
    expect(parsed.agents.length).toBe(5);

    // Verify resolveMemInvocation records the standalone executable directly without bun
    const resolvedFromWhich = resolveMemInvocation({
      whichFn: (bin) => (bin === "mem" ? "/Users/kevin/.local/bin/mem" : null),
    });
    expect(resolvedFromWhich).toEqual({
      command: "/Users/kevin/.local/bin/mem",
      prefixArgs: [],
      shellPrefix: "/Users/kevin/.local/bin/mem",
    });

    const resolvedFromSelf = resolveMemInvocation({
      whichFn: () => null,
      execPath: installedBinary,
      moduleUrl: "file:///$bunfs/root/mem",
    });
    expect(resolvedFromSelf).toEqual({
      command: installedBinary,
      prefixArgs: [],
      shellPrefix: expect.any(String),
    });
  });
});
