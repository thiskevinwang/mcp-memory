#!/usr/bin/env bun
import { parseArgs } from "node:util";

import {
  runAgentRemoveCommand,
  runAgentSetupCommand,
  runAgentStatusCommand,
} from "../commands/agent-commands";
import {
  createCommandRuntime,
  runCaptureCommand,
  runForgetCommand,
  runLoginCommand,
  runLogoutCommand,
  runLsCommand,
  runProjectsCommand,
  runRecallCommand,
  runWhoamiCommand,
} from "../commands/memory-commands";
import {
  executeHookEvent,
  INSTALLABLE_AGENTS,
  type HookEventKind,
  type InstallableAgent,
} from "../plumbing/hooks";
import { runMcpStdioProxy } from "../plumbing/mcp-proxy";

const HELP_TEXT = `mem - cross-agent memory CLI for mcp-memory

Usage:
  mem agent setup [--agents codex,claude,grok,antigravity,pi] [--project] [--url <url>] [--yes]
  mem agent status [--project] [--json]
  mem agent remove [--agents codex,claude,grok,antigravity,pi] [--project]

  mem login [--url <url>]
  mem logout
  mem whoami [--json]

  mem capture <text> [--type episodic|semantic|procedural] [--scope global|project] [--project <slug>] [--json]
  mem recall <query> [--type <type>] [--scope global|project|all] [--project <slug>] [--limit <n>] [--max-age-days <n>] [--json]
  mem ls [--project <slug>] [--scope global|project] [--type <type>] [--include-history] [--limit <n>] [--json]
  mem forget <id> [--json]

  mem projects [ls] [--json]
  mem projects pin <slug>
  mem projects rename <old-slug> <new-slug> [--json]
  mem projects alias <canonical-slug> <alias> [--json]
`;

const HOOK_EVENTS: readonly HookEventKind[] = [
  "session-start",
  "pre-compact",
  "pre-invocation",
];

export async function runCli(argv: string[]): Promise<number> {
  const isAgentSubcommand = argv[0] === "agent";
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: "boolean", short: "h" },
      json: { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      project: { type: isAgentSubcommand ? "boolean" : "string" },
      agents: { type: "string" },
      url: { type: "string" },
      type: { type: "string", multiple: true },
      scope: { type: "string" },
      limit: { type: "string" },
      "max-age-days": { type: "string" },
      "include-history": { type: "boolean" },
      "skip-auth": { type: "boolean" },
      agent: { type: "string" },
    },
  });

  if (values.help || positionals.length === 0) {
    console.log(HELP_TEXT.trim());
    return 0;
  }

  const explicitUrl =
    typeof values.url === "string" ? values.url : undefined;
  const runtime = createCommandRuntime({ explicitUrl });
  const jsonFlag = Boolean(values.json);
  const [command, subcommand, ...restPositionals] = positionals;

  switch (command) {
    case "agent": {
      const hasProjectFlag = Boolean(values.project);
      const action = subcommand ?? "setup";

      if (action === "setup") {
        await runAgentSetupCommand(runtime, {
          agentsFlag:
            typeof values.agents === "string" ? values.agents : undefined,
          projectScope: hasProjectFlag,
          yes: Boolean(values.yes),
          skipAuth: Boolean(values["skip-auth"]),
          explicitUrl,
        });
        return 0;
      }
      if (action === "status") {
        runAgentStatusCommand(runtime, {
          projectScope: hasProjectFlag,
          json: jsonFlag,
        });
        return 0;
      }
      if (action === "remove" || action === "uninstall") {
        runAgentRemoveCommand(runtime, {
          agentsFlag:
            typeof values.agents === "string" ? values.agents : undefined,
          projectScope: hasProjectFlag,
        });
        return 0;
      }
      throw new Error(
        `Unknown agent subcommand '${action}'. Expected: setup, status, or remove.`,
      );
    }

    case "login": {
      await runLoginCommand(runtime, { persistUrl: Boolean(explicitUrl) });
      return 0;
    }

    case "logout": {
      runLogoutCommand(runtime);
      return 0;
    }

    case "whoami": {
      await runWhoamiCommand(runtime, jsonFlag);
      return 0;
    }

    case "capture": {
      const text = [subcommand, ...restPositionals].filter(Boolean).join(" ").trim();
      if (!text) {
        throw new Error("Usage: mem capture <text> [--type ...] [--scope ...] [--project <slug>]");
      }
      const typesArr = readStringList(values.type);
      await runCaptureCommand(runtime, {
        text,
        type: typesArr[0],
        scope: typeof values.scope === "string" ? values.scope : undefined,
        project:
          typeof values.project === "string" ? values.project : undefined,
        json: jsonFlag,
      });
      return 0;
    }

    case "recall": {
      const query = [subcommand, ...restPositionals].filter(Boolean).join(" ").trim();
      if (!query) {
        throw new Error("Usage: mem recall <query> [--type ...] [--project <slug>] [--limit <n>]");
      }
      const rawScope =
        typeof values.scope === "string" ? values.scope : undefined;
      if (
        rawScope !== undefined &&
        rawScope !== "global" &&
        rawScope !== "project" &&
        rawScope !== "all"
      ) {
        throw new Error("--scope must be global, project, or all");
      }
      await runRecallCommand(runtime, {
        query,
        types: readStringList(values.type),
        scope: rawScope,
        project:
          typeof values.project === "string" ? values.project : undefined,
        limit: parseOptionalInt(values.limit, "--limit"),
        maxAgeDays: parseOptionalInt(values["max-age-days"], "--max-age-days"),
        json: jsonFlag,
      });
      return 0;
    }

    case "ls":
    case "list": {
      const typesArr = readStringList(values.type);
      await runLsCommand(runtime, {
        project:
          typeof values.project === "string" ? values.project : undefined,
        scope: typeof values.scope === "string" ? values.scope : undefined,
        type: typesArr[0],
        includeHistory: Boolean(values["include-history"]),
        limit: parseOptionalInt(values.limit, "--limit"),
        json: jsonFlag,
      });
      return 0;
    }

    case "forget":
    case "rm": {
      if (!subcommand) {
        throw new Error("Usage: mem forget <id>");
      }
      await runForgetCommand(runtime, subcommand, jsonFlag);
      return 0;
    }

    case "projects": {
      await runProjectsCommand(runtime, subcommand, restPositionals, jsonFlag);
      return 0;
    }

    case "mcp": {
      const sourceAgent =
        typeof values.agent === "string" ? values.agent : "mcp";
      await runMcpStdioProxy({
        apiClient: runtime.apiClient,
        cwd: runtime.cwd,
        sourceAgent,
      });
      return 0;
    }

    case "hook": {
      const agentArg = subcommand?.toLowerCase();
      const eventArg = restPositionals[0]?.toLowerCase();
      if (
        !agentArg ||
        !(INSTALLABLE_AGENTS as readonly string[]).includes(agentArg)
      ) {
        throw new Error(
          `Usage: mem hook <${INSTALLABLE_AGENTS.join("|")}> <${HOOK_EVENTS.join("|")}>`,
        );
      }
      if (
        !eventArg ||
        !(HOOK_EVENTS as readonly string[]).includes(eventArg)
      ) {
        throw new Error(
          `Unknown hook event '${eventArg ?? ""}'. Expected: ${HOOK_EVENTS.join(", ")}`,
        );
      }
      const rawStdin = await readStdinNonBlocking();
      const output = await executeHookEvent({
        agent: agentArg as InstallableAgent,
        event: eventArg as HookEventKind,
        rawStdin,
        apiClient: runtime.apiClient,
        paths: runtime.paths,
        fallbackCwd: runtime.cwd,
      });
      if (output) {
        process.stdout.write(
          output.endsWith("\n") ? output : `${output}\n`,
        );
      }
      return 0;
    }

    default:
      throw new Error(
        `Unknown command '${command}'. Run 'mem --help' for usage.`,
      );
  }
}

function readStringList(val: unknown): string[] {
  if (typeof val === "string") return [val];
  if (Array.isArray(val)) {
    return val.filter((item): item is string => typeof item === "string");
  }
  return [];
}

function parseOptionalInt(val: unknown, flagName: string): number | undefined {
  if (val === undefined || typeof val === "boolean") return undefined;
  if (typeof val !== "string") return undefined;
  const parsed = Number.parseInt(val, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${flagName} must be an integer`);
  }
  return parsed;
}

async function readStdinNonBlocking(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(
        error instanceof Error ? `Error: ${error.message}` : String(error),
      );
      process.exitCode = 1;
    });
}
