export type SecretScanResult =
  | { matched: false }
  | { matched: true; kind: string };

interface SecretPattern {
  kind: string;
  regex: RegExp;
}

const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    kind: "PEM private key",
    regex: /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/,
  },
  {
    kind: "Secret API key",
    regex:
      /\b(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{24,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|xai-[A-Za-z0-9_-]{24,})\b/,
  },
  {
    kind: "GitHub access token",
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{36,})\b/,
  },
  {
    kind: "Slack token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/,
  },
  {
    kind: "AWS access key ID",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    kind: "Google API key",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    kind: "JSON Web Token",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
  {
    kind: "Bearer token header",
    regex: /\bAuthorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/=-]{20,}/i,
  },
  {
    kind: "Credentialed connection URL",
    regex:
      /\b(?:postgres|postgresql|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/[^/\s:@]+:[^/\s@]{4,}@[^/\s]+/i,
  },
];

export function detectSecret(text: string): SecretScanResult {
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.regex.test(text)) {
      return { matched: true, kind: pattern.kind };
    }
  }
  return { matched: false };
}

export class SecretDetectedError extends Error {
  readonly kind: string;

  constructor(kind: string) {
    super(
      `Refusing to persist memory containing a ${kind}. Remove credentials and reference the secret variable name instead.`,
    );
    this.name = "SecretDetectedError";
    this.kind = kind;
  }
}

export function assertNoSecrets(text: string): void {
  const result = detectSecret(text);
  if (result.matched) {
    throw new SecretDetectedError(result.kind);
  }
}
