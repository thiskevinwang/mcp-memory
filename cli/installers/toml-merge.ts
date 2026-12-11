export interface StdioMcpCommandSpec {
  command: string;
  args: readonly string[];
  env?: Readonly<Record<string, string>>;
}

interface ScannedLine {
  raw: string;
  headerKind: "table" | "array-table" | null;
  headerPath: string[] | null;
}

export function upsertTomlMcpServer(
  existingToml: string,
  serverName: string,
  spec: StdioMcpCommandSpec,
): string {
  const stripped = stripTomlMcpServerBlocks(existingToml, serverName);
  const blockLines = [
    `[mcp_servers.${formatTomlKey(serverName)}]`,
    `command = ${JSON.stringify(spec.command)}`,
    `args = [${spec.args.map((arg) => JSON.stringify(arg)).join(", ")}]`,
  ];

  if (spec.env && Object.keys(spec.env).length > 0) {
    const entries = Object.entries(spec.env).map(
      ([k, v]) => `${formatTomlKey(k)} = ${JSON.stringify(v)}`,
    );
    blockLines.push(`env = { ${entries.join(", ")} }`);
  }

  const block = blockLines.join("\n");
  // Validate our generated TOML block in isolation. Do not run Bun.TOML.parse
  // on existingToml because Bun's internal bunfig parser rejects valid TOML 1.0
  // RFC 3339 timestamps that Codex and Grok write into config.toml.
  Bun.TOML.parse(block);

  const trimmedExisting = stripped.trimEnd();
  return trimmedExisting ? `${trimmedExisting}\n\n${block}\n` : `${block}\n`;
}

export function removeTomlMcpServer(
  existingToml: string,
  serverName: string,
): string {
  if (!existingToml.trim()) return existingToml;
  const stripped = stripTomlMcpServerBlocks(existingToml, serverName);
  const cleaned = stripped.replace(/\n{3,}/g, "\n\n").trimEnd();
  return cleaned ? `${cleaned}\n` : "";
}

export function hasTomlMcpServer(
  existingToml: string,
  serverName: string,
): boolean {
  if (!existingToml.trim()) return false;
  const scanned = scanTomlLines(existingToml);
  let inMcpServersParent = false;

  for (const line of scanned) {
    if (line.headerPath) {
      if (isTargetMcpPath(line.headerPath, serverName)) {
        return true;
      }
      inMcpServersParent =
        line.headerKind === "table" &&
        line.headerPath.length === 1 &&
        line.headerPath[0] === "mcp_servers";
      continue;
    }

    if (inMcpServersParent && matchesDottedServerAssignment(line.raw, serverName)) {
      return true;
    }
    if (
      !inMcpServersParent &&
      matchesTopLevelMcpServerAssignment(line.raw, serverName)
    ) {
      return true;
    }
  }

  return false;
}

function stripTomlMcpServerBlocks(
  content: string,
  serverName: string,
): string {
  const scanned = scanTomlLines(content);
  const kept: string[] = [];
  let skippingSection = false;
  let inMcpServersParent = false;

  for (const line of scanned) {
    if (line.headerPath) {
      skippingSection = isTargetMcpPath(line.headerPath, serverName);
      inMcpServersParent =
        !skippingSection &&
        line.headerKind === "table" &&
        line.headerPath.length === 1 &&
        line.headerPath[0] === "mcp_servers";
    }

    if (skippingSection) {
      continue;
    }
    if (inMcpServersParent && matchesDottedServerAssignment(line.raw, serverName)) {
      continue;
    }
    if (
      !inMcpServersParent &&
      matchesTopLevelMcpServerAssignment(line.raw, serverName)
    ) {
      continue;
    }

    kept.push(line.raw);
  }

  return kept.join("\n");
}

function isTargetMcpPath(pathSegments: readonly string[], serverName: string): boolean {
  return (
    pathSegments.length >= 2 &&
    pathSegments[0] === "mcp_servers" &&
    pathSegments[1] === serverName
  );
}

function matchesDottedServerAssignment(rawLine: string, serverName: string): boolean {
  const trimmed = stripLineCommentOutsideQuotes(rawLine).trim();
  if (!trimmed || !trimmed.includes("=")) return false;
  const eqIdx = trimmed.indexOf("=");
  const keyPart = trimmed.slice(0, eqIdx).trim();
  const segments = parseTomlKeyPath(keyPart);
  return segments !== null && segments[0] === serverName;
}

function matchesTopLevelMcpServerAssignment(
  rawLine: string,
  serverName: string,
): boolean {
  const trimmed = stripLineCommentOutsideQuotes(rawLine).trim();
  if (!trimmed || !trimmed.includes("=")) return false;
  const eqIdx = trimmed.indexOf("=");
  const keyPart = trimmed.slice(0, eqIdx).trim();
  const segments = parseTomlKeyPath(keyPart);
  return (
    segments !== null &&
    segments.length >= 2 &&
    segments[0] === "mcp_servers" &&
    segments[1] === serverName
  );
}

function scanTomlLines(content: string): ScannedLine[] {
  const rawLines = content.split(/\r?\n/);
  const result: ScannedLine[] = [];
  let multilineDelimiter: '"""' | "'''" | null = null;

  for (const raw of rawLines) {
    if (multilineDelimiter !== null) {
      result.push({ raw, headerKind: null, headerPath: null });
      multilineDelimiter = advanceMultilineState(raw, multilineDelimiter);
      continue;
    }

    const header = parseHeaderLine(raw);
    if (header) {
      result.push({
        raw,
        headerKind: header.kind,
        headerPath: header.path,
      });
      continue;
    }

    result.push({ raw, headerKind: null, headerPath: null });
    multilineDelimiter = advanceMultilineState(raw, null);
  }

  return result;
}

function parseHeaderLine(
  rawLine: string,
): { kind: "table" | "array-table"; path: string[] } | null {
  const withoutComment = stripLineCommentOutsideQuotes(rawLine).trim();
  if (!withoutComment.startsWith("[")) return null;

  if (withoutComment.startsWith("[[") && withoutComment.endsWith("]]")) {
    const inner = withoutComment.slice(2, -2).trim();
    const path = parseTomlKeyPath(inner);
    return path ? { kind: "array-table", path } : null;
  }

  if (
    withoutComment.startsWith("[") &&
    !withoutComment.startsWith("[[") &&
    withoutComment.endsWith("]")
  ) {
    const inner = withoutComment.slice(1, -1).trim();
    const path = parseTomlKeyPath(inner);
    return path ? { kind: "table", path } : null;
  }

  return null;
}

function parseTomlKeyPath(input: string): string[] | null {
  const segments: string[] = [];
  let i = 0;
  const len = input.length;

  while (i < len) {
    while (i < len && /\s/.test(input[i]!)) i++;
    if (i >= len) break;

    const ch = input[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let value = "";
      let closed = false;
      while (i < len) {
        const c = input[i]!;
        if (quote === '"' && c === "\\" && i + 1 < len) {
          value += input[i + 1]!;
          i += 2;
          continue;
        }
        if (c === quote) {
          i++;
          closed = true;
          break;
        }
        value += c;
        i++;
      }
      if (!closed) return null;
      segments.push(value);
    } else {
      const start = i;
      while (i < len && /[A-Za-z0-9_-]/.test(input[i]!)) i++;
      if (i === start) return null;
      segments.push(input.slice(start, i));
    }

    while (i < len && /\s/.test(input[i]!)) i++;
    if (i < len) {
      if (input[i] !== ".") return null;
      i++;
    }
  }

  return segments.length > 0 ? segments : null;
}

function stripLineCommentOutsideQuotes(line: string): string {
  let inDouble = false;
  let inSingle = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inDouble) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === "#") {
      return line.slice(0, i);
    }
  }

  return line;
}

function advanceMultilineState(
  line: string,
  current: '"""' | "'''" | null,
): '"""' | "'''" | null {
  let state = current;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < line.length; i++) {
    if (state !== null) {
      if (state === '"""' && line[i] === "\\") {
        i++;
        continue;
      }
      if (line.startsWith(state, i)) {
        state = null;
        i += 2;
      }
      continue;
    }

    const ch = line[i]!;
    if (inDouble) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "#") {
      break;
    }
    if (line.startsWith('"""', i)) {
      state = '"""';
      i += 2;
      continue;
    }
    if (line.startsWith("'''", i)) {
      state = "'''";
      i += 2;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
  }

  return state;
}

function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}
