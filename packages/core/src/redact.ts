import path from "node:path";

/** Names of files that are never read, in any capitals. "*" stands for anything. */
export const DENIED_GLOBS = [
  ...[".env*", "*.env", "*.pem", "*.key", "*.p12", "*.pfx", "*.p8", "*.ppk", "*.keystore", ".npmrc", ".netrc"],
  ...["id_rsa*", "id_ed25519*", "id_ecdsa*", "id_dsa*", "*credentials*"],
  // ctxfile's own: the key that signs approvals in the user's name, and the token for the Sync vault.
  ...["approval-key.json*", "vault.json*"],
] as const;
const DENIED = DENIED_GLOBS.map((glob) => new RegExp(`^${glob.replaceAll(".", "\\.").replaceAll("*", ".*")}$`, "is"));
/** The same for any capitals. Every program reads brackets in a pattern, and few can be told not to look at case. */
export const inAnyCase = (glob: string): string => glob.replace(/[a-z]/gi, (letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`);
/** Folders in the user's home that hold keys and sign-ins. */
export const DENIED_FOLDERS = [".ssh", ".aws", ".gnupg", ".kube", ".config/gh", ".ctxfile"] as const;

export function isDeniedPath(relPath: string): boolean {
  const base = path.basename(relPath);
  return DENIED.some((pattern) => pattern.test(base));
}

interface SecretPattern {
  kind: string;
  pattern: RegExp;
}

// Order matters: specific token formats first, then structural blocks,
// then the generic quoted-assignment catch-all.
const SECRET_PATTERNS: SecretPattern[] = [
  { kind: "private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  // An Ed25519 key without its PEM frame, as in ctxfile's approval-key.json.
  { kind: "private-key", pattern: /MC4CAQAwBQYDK2VwBCIEI[A-Za-z0-9+/]{43}/g },
  { kind: "aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: "aws-secret-key", pattern: /\baws_secret_access_key\s*[:=]\s*['"]?[A-Za-z0-9/+=]{40}['"]?/gi },
  { kind: "github-token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { kind: "ctxfile-token", pattern: /\bctx_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g },
  { kind: "api-key", pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { kind: "notion-token", pattern: /\b(?:ntn|secret)_[A-Za-z0-9]{20,}\b/g },
  { kind: "slack-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g },
  { kind: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  {
    kind: "assignment",
    pattern: /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|token)\s*[:=]\s*(['"])[^'"]{8,}\1/gi,
  },
];

export function redactContent(text: string): { text: string; redactions: number } {
  let redactions = 0;
  let output = text;
  for (const { kind, pattern } of SECRET_PATTERNS) {
    output = output.replace(pattern, () => {
      redactions += 1;
      return `[REDACTED:${kind}]`;
    });
  }
  return { text: output, redactions };
}
