import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { MEMORY_SKILL_MARKDOWN } from "../assets/skill-template";
import {
  INSTALLABLE_AGENTS,
  type HookEventKind,
  type InstallableAgent,
} from "../plumbing/hooks";
import {
  hasTomlMcpServer,
  removeTomlMcpServer,
  upsertTomlMcpServer,
  type StdioMcpCommandSpec,
} from "./toml-merge";

export const MCP_SERVER_NAME = "mcp-memory";
const HOOK_KEY_NAME = "mcp-memory";

export interface AgentTargetPaths {
  agent: InstallableAgent;
  label: string;
  mcpConfigPath: string;
  mcpFormat: "json" | "toml";
  skillPath: string;
  hooksPath: string;
  hooksFormat:
    | "claude-grouped"
    | "antigravity-named"
    | "grok-dropin"
    | "pi-extension";
}

export interface AgentSetupStatus {
  agent: InstallableAgent;
  label: string;
  detectedOnMachine: boolean;
  mcpConfigured: boolean;
  skillInstalled: boolean;
  hooksInstalled: boolean;
  paths: AgentTargetPaths;
}

export interface MemExecutableInvocation {
  command: string;
  prefixArgs: string[];
  shellPrefix: string;
}

export function resolveMemInvocation(options?: {
  whichFn?: (bin: string) => string | null;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  moduleUrl?: string;
  homeDir?: string;
}): MemExecutableInvocation {
  const whichFn = options?.whichFn ?? ((bin) => Bun.which(bin));
  const envOverride = options?.env?.MEM_BIN_COMMAND?.trim();
  if (envOverride) {
    return {
      command: envOverride,
      prefixArgs: [],
      shellPrefix: quoteShellToken(envOverride),
    };
  }

  // Prefer an installed `mem` binary on PATH, recording its resolved path so GUI
  // agent hosts without ~/.local/bin in launchd PATH still invoke it directly without bun.
  const globalMem = whichFn("mem");
  if (globalMem) {
    return {
      command: globalMem,
      prefixArgs: [],
      shellPrefix: quoteShellToken(globalMem),
    };
  }

  if (options?.homeDir) {
    const binName = process.platform === "win32" ? "mem.exe" : "mem";
    const localBinCandidate = join(options.homeDir, ".local", "bin", binName);
    if (existsSync(localBinCandidate)) {
      return {
        command: localBinCandidate,
        prefixArgs: [],
        shellPrefix: quoteShellToken(localBinCandidate),
      };
    }
  }

  // If currently executing inside a `bun build --compile` standalone binary,
  // process.execPath is already the native `mem` binary itself.
  const currentExecPath = options?.execPath ?? process.execPath;
  const currentModuleUrl = options?.moduleUrl ?? import.meta.url;
  if (isStandaloneCompiledBinary(currentExecPath, currentModuleUrl)) {
    return {
      command: currentExecPath,
      prefixArgs: [],
      shellPrefix: quoteShellToken(currentExecPath),
    };
  }

  const entryScript = resolve(
    fileURLToPath(new URL("../bin/mem.ts", currentModuleUrl)),
  );
  const bunBin = whichFn("bun") ?? currentExecPath;
  return {
    command: bunBin,
    prefixArgs: [entryScript],
    shellPrefix: `${quoteShellToken(bunBin)} ${quoteShellToken(entryScript)}`,
  };
}

function isStandaloneCompiledBinary(execPath: string, moduleUrl: string): boolean {
  if (moduleUrl.includes("/$bunfs/")) return true;
  const base = execPath.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  return base !== "bun" && base !== "bun.exe" && base !== "node" && base !== "node.exe";
}

export function getAgentTargetPaths(
  agent: InstallableAgent,
  options: {
    scope: "global" | "project";
    homeDir: string;
    projectDir: string;
  },
): AgentTargetPaths {
  const isGlobal = options.scope === "global";
  const base = isGlobal ? options.homeDir : resolve(options.projectDir);

  switch (agent) {
    case "codex": {
      const root = join(base, ".codex");
      return {
        agent,
        label: "Codex",
        mcpConfigPath: join(root, "config.toml"),
        mcpFormat: "toml",
        skillPath: join(root, "skills", "memory", "SKILL.md"),
        hooksPath: join(root, "hooks.json"),
        hooksFormat: "claude-grouped",
      };
    }

    case "claude": {
      const root = join(base, ".claude");
      return {
        agent,
        label: "Claude Code",
        mcpConfigPath: isGlobal
          ? join(base, ".claude.json")
          : join(base, ".mcp.json"),
        mcpFormat: "json",
        skillPath: join(root, "skills", "memory", "SKILL.md"),
        hooksPath: join(root, "settings.json"),
        hooksFormat: "claude-grouped",
      };
    }

    case "grok": {
      const root = join(base, ".grok");
      return {
        agent,
        label: "Grok",
        mcpConfigPath: join(root, "config.toml"),
        mcpFormat: "toml",
        skillPath: join(root, "skills", "memory", "SKILL.md"),
        hooksPath: join(root, "hooks", "mcp-memory.json"),
        hooksFormat: "grok-dropin",
      };
    }

    case "antigravity": {
      const root = isGlobal
        ? join(base, ".gemini", "config")
        : join(base, ".agents");
      return {
        agent,
        label: "Antigravity",
        mcpConfigPath: join(root, "mcp_config.json"),
        mcpFormat: "json",
        skillPath: join(root, "skills", "memory", "SKILL.md"),
        hooksPath: join(root, "hooks.json"),
        hooksFormat: "antigravity-named",
      };
    }

    case "pi": {
      const root = isGlobal
        ? join(base, ".pi", "agent")
        : join(base, ".pi");
      return {
        agent,
        label: "Pi",
        mcpConfigPath: join(root, "mcp.json"),
        mcpFormat: "json",
        skillPath: join(root, "skills", "memory", "SKILL.md"),
        hooksPath: join(root, "extensions", "mcp-memory.ts"),
        hooksFormat: "pi-extension",
      };
    }

    default: {
      const _exhaustive: never = agent;
      return _exhaustive;
    }
  }
}

export function detectInstalledAgents(options: {
  homeDir: string;
  whichFn?: (bin: string) => string | null;
}): Set<InstallableAgent> {
  const whichFn = options.whichFn ?? ((bin) => Bun.which(bin));
  const detected = new Set<InstallableAgent>();

  if (whichFn("codex") || existsSync(join(options.homeDir, ".codex"))) {
    detected.add("codex");
  }
  if (
    whichFn("claude") ||
    existsSync(join(options.homeDir, ".claude")) ||
    existsSync(join(options.homeDir, ".claude.json"))
  ) {
    detected.add("claude");
  }
  if (whichFn("grok") || existsSync(join(options.homeDir, ".grok"))) {
    detected.add("grok");
  }
  if (
    whichFn("agy") ||
    whichFn("antigravity") ||
    existsSync(join(options.homeDir, ".gemini"))
  ) {
    detected.add("antigravity");
  }
  if (whichFn("pi") || existsSync(join(options.homeDir, ".pi"))) {
    detected.add("pi");
  }

  return detected;
}

export function inspectAgentStatus(
  agent: InstallableAgent,
  options: {
    scope: "global" | "project";
    homeDir: string;
    projectDir: string;
    detectedSet?: ReadonlySet<InstallableAgent>;
  },
): AgentSetupStatus {
  const paths = getAgentTargetPaths(agent, options);
  const detected =
    options.detectedSet?.has(agent) ??
    detectInstalledAgents({ homeDir: options.homeDir }).has(agent);

  const mcpConfigured = checkMcpConfigured(paths);
  const skillInstalled = existsSync(paths.skillPath);
  const hooksInstalled = checkHooksConfigured(paths);

  return {
    agent,
    label: paths.label,
    detectedOnMachine: detected,
    mcpConfigured,
    skillInstalled,
    hooksInstalled,
    paths,
  };
}

export function installAgentIntegration(
  agent: InstallableAgent,
  options: {
    scope: "global" | "project";
    homeDir: string;
    projectDir: string;
    invocation: MemExecutableInvocation;
    serverUrl?: string;
    defaultServerUrl: string;
  },
): AgentTargetPaths {
  const target = getAgentTargetPaths(agent, options);

  const envMap: Record<string, string> | undefined =
    options.serverUrl && options.serverUrl !== options.defaultServerUrl
      ? { MEM_SERVER_URL: options.serverUrl }
      : undefined;

  const mcpSpec: StdioMcpCommandSpec = {
    command: options.invocation.command,
    args: [...options.invocation.prefixArgs, "mcp", "--agent", agent],
    ...(envMap && { env: envMap }),
  };

  // 1. Write or merge MCP configuration
  if (target.mcpFormat === "toml") {
    const existing = existsSync(target.mcpConfigPath)
      ? readFileSync(target.mcpConfigPath, "utf8")
      : "";
    const updated = upsertTomlMcpServer(existing, MCP_SERVER_NAME, mcpSpec);
    writeTextFile(target.mcpConfigPath, updated);
  } else {
    const root = readJsonObject(target.mcpConfigPath);
    const mcpServers = ensureNestedObject(root, "mcpServers");
    const entry: Record<string, unknown> = {
      ...(agent === "claude" ? { type: "stdio" } : {}),
      command: mcpSpec.command,
      args: [...mcpSpec.args],
      ...(agent === "pi"
        ? {
            exposure: "direct",
            description:
              "Recall and persist durable user and project memories",
          }
        : {}),
      ...(mcpSpec.env ? { env: mcpSpec.env } : {}),
    };
    mcpServers[MCP_SERVER_NAME] = entry;
    writeJsonObject(target.mcpConfigPath, root);
  }

  // 2. Write canonical SKILL.md
  writeTextFile(target.skillPath, MEMORY_SKILL_MARKDOWN);

  // 3. Write or merge lifecycle hooks
  installHooksForTarget(target, options.invocation, envMap);

  return target;
}

export function removeAgentIntegration(
  agent: InstallableAgent,
  options: {
    scope: "global" | "project";
    homeDir: string;
    projectDir: string;
  },
): AgentTargetPaths {
  const target = getAgentTargetPaths(agent, options);

  // 1. Remove MCP configuration entry
  if (existsSync(target.mcpConfigPath)) {
    if (target.mcpFormat === "toml") {
      const existing = readFileSync(target.mcpConfigPath, "utf8");
      const updated = removeTomlMcpServer(existing, MCP_SERVER_NAME);
      writeTextFile(target.mcpConfigPath, updated);
    } else {
      const root = readJsonObject(target.mcpConfigPath);
      if (isPlainObject(root.mcpServers)) {
        delete root.mcpServers[MCP_SERVER_NAME];
      }
      writeJsonObject(target.mcpConfigPath, root);
    }
  }

  // 2. Remove SKILL.md and clean empty skill directory
  if (existsSync(target.skillPath)) {
    rmSync(target.skillPath, { force: true });
    tryRemoveEmptyDir(dirname(target.skillPath));
  }

  // 3. Remove lifecycle hooks
  removeHooksForTarget(target);

  return target;
}

export function parseAgentsListFlag(raw: string | undefined): InstallableAgent[] {
  if (!raw || raw.trim() === "all") {
    return [...INSTALLABLE_AGENTS];
  }
  const items = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (items.length === 0) {
    throw new Error(
      `--agents requires a comma-separated list from: ${INSTALLABLE_AGENTS.join(", ")}`,
    );
  }

  const selected: InstallableAgent[] = [];
  for (const item of items) {
    if (!(INSTALLABLE_AGENTS as readonly string[]).includes(item)) {
      throw new Error(
        `Unknown agent '${item}'. Supported agents: ${INSTALLABLE_AGENTS.join(", ")}`,
      );
    }
    const typed = item as InstallableAgent;
    if (!selected.includes(typed)) {
      selected.push(typed);
    }
  }
  return selected;
}

function installHooksForTarget(
  target: AgentTargetPaths,
  invocation: MemExecutableInvocation,
  envMap?: Record<string, string>,
): void {
  if (target.hooksFormat === "pi-extension") {
    writeTextFile(
      target.hooksPath,
      buildPiExtensionSource(invocation, envMap),
    );
    return;
  }

  const buildCmd = (event: HookEventKind) => {
    const envPrefix = envMap?.MEM_SERVER_URL
      ? `MEM_SERVER_URL=${quoteShellToken(envMap.MEM_SERVER_URL)} `
      : "";
    return `${envPrefix}${invocation.shellPrefix} hook ${target.agent} ${event}`;
  };

  if (target.hooksFormat === "grok-dropin") {
    const grokHooks = {
      hooks: {
        SessionStart: [
          {
            matcher: "*",
            hooks: [
              {
                type: "command",
                command: buildCmd("session-start"),
                timeout: 5,
              },
            ],
          },
        ],
      },
    };
    writeJsonObject(target.hooksPath, grokHooks);
    return;
  }

  if (target.hooksFormat === "antigravity-named") {
    const root = readJsonObject(target.hooksPath);
    root[HOOK_KEY_NAME] = {
      SessionStart: [
        {
          type: "command",
          command: buildCmd("session-start"),
          timeout: 5,
        },
      ],
      PreInvocation: [
        {
          type: "command",
          command: buildCmd("pre-invocation"),
          timeout: 5,
        },
      ],
    };
    writeJsonObject(target.hooksPath, root);
    return;
  }

  // Claude Code & Codex grouped hooks structure
  const root = readJsonObject(target.hooksPath);
  const hooksObj = ensureNestedObject(root, "hooks");

  upsertGroupedHookEvent(
    hooksObj,
    "SessionStart",
    target.agent,
    buildCmd("session-start"),
  );

  if (target.agent === "claude") {
    upsertGroupedHookEvent(
      hooksObj,
      "PreCompact",
      target.agent,
      buildCmd("pre-compact"),
    );
  }

  writeJsonObject(target.hooksPath, root);
}

function removeHooksForTarget(target: AgentTargetPaths): void {
  if (!existsSync(target.hooksPath)) return;

  if (
    target.hooksFormat === "grok-dropin" ||
    target.hooksFormat === "pi-extension"
  ) {
    rmSync(target.hooksPath, { force: true });
    tryRemoveEmptyDir(dirname(target.hooksPath));
    return;
  }

  const root = readJsonObject(target.hooksPath);

  if (target.hooksFormat === "antigravity-named") {
    delete root[HOOK_KEY_NAME];
    writeJsonObject(target.hooksPath, root);
    return;
  }

  if (isPlainObject(root.hooks)) {
    stripGroupedHookEvent(root.hooks, "SessionStart", target.agent);
    stripGroupedHookEvent(root.hooks, "PreCompact", target.agent);
    if (Object.keys(root.hooks).length === 0) {
      delete root.hooks;
    }
  }
  writeJsonObject(target.hooksPath, root);
}

function upsertGroupedHookEvent(
  hooksObj: Record<string, unknown>,
  eventName: string,
  agent: InstallableAgent,
  commandStr: string,
): void {
  stripGroupedHookEvent(hooksObj, eventName, agent);
  const current = Array.isArray(hooksObj[eventName])
    ? (hooksObj[eventName] as unknown[])
    : [];
  current.push({
    matcher: "*",
    hooks: [
      {
        type: "command",
        command: commandStr,
        timeout: 5,
      },
    ],
  });
  hooksObj[eventName] = current;
}

function stripGroupedHookEvent(
  hooksObj: Record<string, unknown>,
  eventName: string,
  agent: InstallableAgent,
): void {
  const existing = hooksObj[eventName];
  if (!Array.isArray(existing)) return;

  const marker = ` hook ${agent} `;
  const filtered = existing
    .map((group) => {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) return group;
      const remainingHandlers = group.hooks.filter((handler) => {
        if (!isPlainObject(handler) || typeof handler.command !== "string") {
          return true;
        }
        return !handler.command.includes(marker);
      });
      if (remainingHandlers.length === 0) return null;
      return { ...group, hooks: remainingHandlers };
    })
    .filter((group) => group !== null);

  if (filtered.length === 0) {
    delete hooksObj[eventName];
  } else {
    hooksObj[eventName] = filtered;
  }
}

function checkMcpConfigured(paths: AgentTargetPaths): boolean {
  if (!existsSync(paths.mcpConfigPath)) return false;
  try {
    const content = readFileSync(paths.mcpConfigPath, "utf8");
    if (paths.mcpFormat === "toml") {
      return hasTomlMcpServer(content, MCP_SERVER_NAME);
    }
    const parsed = JSON.parse(content) as unknown;
    return (
      isPlainObject(parsed) &&
      isPlainObject(parsed.mcpServers) &&
      MCP_SERVER_NAME in parsed.mcpServers
    );
  } catch {
    return false;
  }
}

function checkHooksConfigured(paths: AgentTargetPaths): boolean {
  if (!existsSync(paths.hooksPath)) return false;
  if (
    paths.hooksFormat === "grok-dropin" ||
    paths.hooksFormat === "pi-extension"
  ) {
    return true;
  }

  try {
    const parsed = JSON.parse(
      readFileSync(paths.hooksPath, "utf8"),
    ) as unknown;
    if (!isPlainObject(parsed)) return false;

    if (paths.hooksFormat === "antigravity-named") {
      return isPlainObject(parsed[HOOK_KEY_NAME]);
    }

    if (!isPlainObject(parsed.hooks)) return false;
    const sessionStart = parsed.hooks.SessionStart;
    if (!Array.isArray(sessionStart)) return false;
    const marker = ` hook ${paths.agent} `;
    return sessionStart.some(
      (group) =>
        isPlainObject(group) &&
        Array.isArray(group.hooks) &&
        group.hooks.some(
          (h) =>
            isPlainObject(h) &&
            typeof h.command === "string" &&
            h.command.includes(marker),
        ),
    );
  } catch {
    return false;
  }
}

function readJsonObject(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  const text = readFileSync(filePath, "utf8").trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!isPlainObject(parsed)) {
    throw new Error(`Expected a JSON object in ${filePath}`);
  }
  return parsed;
}

function writeJsonObject(
  filePath: string,
  value: Record<string, unknown>,
): void {
  writeTextFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function writeTextFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function ensureNestedObject(
  parent: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const existing = parent[key];
  if (isPlainObject(existing)) return existing;
  const fresh: Record<string, unknown> = {};
  parent[key] = fresh;
  return fresh;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === "object" && !Array.isArray(val));
}

function quoteShellToken(token: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(token)) return token;
  return `'${token.replace(/'/g, `'\\''`)}'`;
}

function tryRemoveEmptyDir(dirPath: string): void {
  try {
    rmdirSync(dirPath);
  } catch {
    // Directory is non-empty or already removed
  }
}

export function buildPiExtensionSource(
  invocation: MemExecutableInvocation,
  envMap?: Record<string, string>,
): string {
  const cmdLiteral = JSON.stringify(invocation.command);
  const baseArgsLiteral = JSON.stringify([
    ...invocation.prefixArgs,
    "hook",
    "pi",
  ]);
  const extraEnvLiteral = envMap ? JSON.stringify(envMap) : "undefined";

  return `// Auto-generated by mem agent setup for mcp-memory
import { spawnSync } from "node:child_process";

const MEM_COMMAND = ${cmdLiteral};
const MEM_BASE_ARGS: readonly string[] = ${baseArgsLiteral};
const MEM_EXTRA_ENV: Record<string, string> | undefined = ${extraEnvLiteral};
const CHECKPOINT_TURN_INTERVAL = 15;

interface PiExtensionApi {
  on(
    event: string,
    handler: (
      event: Record<string, unknown>,
      ctx: { cwd?: string },
    ) => unknown,
  ): void;
}

function invokeMemHook(eventName: string, payload: Record<string, unknown>): string {
  try {
    const result = spawnSync(MEM_COMMAND, [...MEM_BASE_ARGS, eventName], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: 2_000,
      env: MEM_EXTRA_ENV ? { ...process.env, ...MEM_EXTRA_ENV } : process.env,
    });
    return result.status === 0 && typeof result.stdout === "string"
      ? result.stdout.trim()
      : "";
  } catch {
    return "";
  }
}

export default function mcpMemoryExtension(pi: PiExtensionApi) {
  let preloadedContext: string | null = null;
  let loadedCwd: string | null = null;
  let turnCount = 0;

  pi.on("session_start", () => {
    preloadedContext = null;
    loadedCwd = null;
    turnCount = 0;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();
    turnCount += 1;

    if (loadedCwd !== cwd) {
      loadedCwd = cwd;
      preloadedContext = invokeMemHook("session-start", { cwd });
    }

    const additions: string[] = [];
    if (preloadedContext) {
      additions.push(preloadedContext);
    }
    if (turnCount > 0 && turnCount % CHECKPOINT_TURN_INTERVAL === 0) {
      const reminder = invokeMemHook("pre-compact", { cwd });
      if (reminder) additions.push(reminder);
    }

    if (additions.length === 0) return undefined;
    const basePrompt = typeof event.systemPrompt === "string" ? event.systemPrompt : "";
    return {
      systemPrompt: \`\${basePrompt}\\n\\n\${additions.join("\\n\\n")}\`,
    };
  });
}
`;
}
