import * as p from "@clack/prompts";

import { loginInteractive } from "../auth/oauth";
import { DEFAULT_MCP_SERVER_URL, saveCliConfig } from "../config";
import {
  detectInstalledAgents,
  inspectAgentStatus,
  installAgentIntegration,
  parseAgentsListFlag,
  removeAgentIntegration,
  resolveMemInvocation,
  type MemExecutableInvocation,
} from "../installers/agents";
import {
  INSTALLABLE_AGENTS,
  type InstallableAgent,
} from "../plumbing/hooks";
import type { CommandRuntime } from "./memory-commands";

export interface AgentSetupOptions {
  agentsFlag?: string;
  projectScope?: boolean;
  yes?: boolean;
  skipAuth?: boolean;
  explicitUrl?: string;
  interactiveTty?: boolean;
  invocation?: MemExecutableInvocation;
  whichFn?: (bin: string) => string | null;
}

export async function runAgentSetupCommand(
  runtime: CommandRuntime,
  options: AgentSetupOptions = {},
): Promise<InstallableAgent[]> {
  const scope: "global" | "project" = options.projectScope
    ? "project"
    : "global";
  const isInteractive =
    options.interactiveTty ??
    Boolean(process.stdin.isTTY && process.stdout.isTTY);

  if (options.explicitUrl) {
    saveCliConfig({ serverUrl: runtime.serverUrl.href }, runtime.paths);
  }

  const detected = detectInstalledAgents({
    homeDir: runtime.paths.homeDir,
    whichFn: options.whichFn,
  });

  let selectedAgents: InstallableAgent[];
  if (options.agentsFlag) {
    selectedAgents = parseAgentsListFlag(options.agentsFlag);
  } else if (options.yes || !isInteractive) {
    selectedAgents =
      detected.size > 0 ? [...detected] : [...INSTALLABLE_AGENTS];
  } else {
    p.intro("mem agent setup");
    const initialValues: InstallableAgent[] =
      detected.size > 0 ? [...detected] : [...INSTALLABLE_AGENTS];

    const picked = await p.multiselect<InstallableAgent>({
      message: `Select agents to configure (${scope} scope)`,
      initialValues,
      required: true,
      options: INSTALLABLE_AGENTS.map((agent) => {
        const status = inspectAgentStatus(agent, {
          scope,
          homeDir: runtime.paths.homeDir,
          projectDir: runtime.cwd,
          detectedSet: detected,
        });
        const hints: string[] = [];
        if (status.detectedOnMachine) hints.push("detected");
        if (status.mcpConfigured && status.skillInstalled && status.hooksInstalled) {
          hints.push("already configured");
        }
        return {
          value: agent,
          label: status.label,
          hint: hints.length > 0 ? hints.join(", ") : undefined,
        };
      }),
    });

    if (p.isCancel(picked)) {
      p.cancel("Setup cancelled.");
      return [];
    }
    selectedAgents = picked;
  }

  // Ensure OAuth session is ready unless --skip-auth was requested
  if (!options.skipAuth && !runtime.provider.hasValidAccessToken()) {
    if (!isInteractive && !runtime.provider.hasStoredSession()) {
      runtime.writeErr(
        "Notice: No active OAuth session found. Run 'mem login' interactively to complete browser sign-in.",
      );
    } else {
      try {
        await loginInteractive(runtime.provider, {
          forceReauthorization: !runtime.provider.hasStoredSession(),
        });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : String(error);
        runtime.writeErr(
          `Sign-in did not complete (${message}). Agent files will still be installed; run 'mem login' when ready.`,
        );
      }
    }
  }

  const invocation =
    options.invocation ??
    resolveMemInvocation({
      whichFn: options.whichFn,
      homeDir: runtime.paths.homeDir,
    });

  for (const agent of selectedAgents) {
    try {
      const installed = installAgentIntegration(agent, {
        scope,
        homeDir: runtime.paths.homeDir,
        projectDir: runtime.cwd,
        invocation,
        serverUrl: runtime.serverUrl.href,
        defaultServerUrl: DEFAULT_MCP_SERVER_URL,
      });
      runtime.writeOut(
        `Configured ${installed.label} (${scope}):\n  MCP:   ${installed.mcpConfigPath}\n  Skill: ${installed.skillPath}\n  Hooks: ${installed.hooksPath}`,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed configuring ${agent}: ${detail}`);
    }
  }

  if (isInteractive && !options.agentsFlag && !options.yes) {
    p.outro(
      `Installed mcp-memory across ${selectedAgents.length} agent${selectedAgents.length === 1 ? "" : "s"}.`,
    );
  }

  return selectedAgents;
}

export function runAgentStatusCommand(
  runtime: CommandRuntime,
  options?: {
    projectScope?: boolean;
    json?: boolean;
    whichFn?: (bin: string) => string | null;
  },
): void {
  const scope: "global" | "project" = options?.projectScope
    ? "project"
    : "global";
  const detected = detectInstalledAgents({
    homeDir: runtime.paths.homeDir,
    whichFn: options?.whichFn,
  });

  const statuses = INSTALLABLE_AGENTS.map((agent) =>
    inspectAgentStatus(agent, {
      scope,
      homeDir: runtime.paths.homeDir,
      projectDir: runtime.cwd,
      detectedSet: detected,
    }),
  );

  const authReady = runtime.provider.hasStoredSession();

  if (options?.json) {
    runtime.writeOut(
      JSON.stringify(
        {
          scope,
          serverUrl: runtime.serverUrl.href,
          authenticatedSessionStored: authReady,
          agents: statuses,
        },
        null,
        2,
      ),
    );
    return;
  }

  runtime.writeOut(`Server: ${runtime.serverUrl.href}`);
  runtime.writeOut(
    `Auth:   ${authReady ? "session stored" : "not signed in (run 'mem login')"}`,
  );
  runtime.writeOut(`Scope:  ${scope}`);
  for (const st of statuses) {
    const complete =
      st.mcpConfigured && st.skillInstalled && st.hooksInstalled;
    const state = complete
      ? "configured"
      : st.mcpConfigured || st.skillInstalled || st.hooksInstalled
        ? "partial"
        : "not configured";
    const det = st.detectedOnMachine ? "detected" : "not detected";
    runtime.writeOut(
      `- ${st.label.padEnd(12)} ${state.padEnd(15)} (${det}; mcp=${yesNo(st.mcpConfigured)}, skill=${yesNo(st.skillInstalled)}, hooks=${yesNo(st.hooksInstalled)})`,
    );
  }
}

export function runAgentRemoveCommand(
  runtime: CommandRuntime,
  options?: {
    agentsFlag?: string;
    projectScope?: boolean;
  },
): void {
  const scope: "global" | "project" = options?.projectScope
    ? "project"
    : "global";
  const targets = parseAgentsListFlag(options?.agentsFlag);

  for (const agent of targets) {
    const removed = removeAgentIntegration(agent, {
      scope,
      homeDir: runtime.paths.homeDir,
      projectDir: runtime.cwd,
    });
    runtime.writeOut(`Removed mcp-memory from ${removed.label} (${scope})`);
  }
}

function yesNo(flag: boolean): string {
  return flag ? "yes" : "no";
}
