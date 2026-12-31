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
// then the generic quoted-assignment catch-all. Files come from anyone, so no
// pattern may look at the same text again and again: what can start often is
// limited in length, or stops where the next one starts.
const SECRET_PATTERNS: SecretPattern[] = [
  { kind: "private-key", pattern: /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:(?!-----BEGIN )[\s\S])*?(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|(?=-----BEGIN ))/g },
  // An Ed25519 key without its PEM frame, as in ctxfile's approval-key.json.
  { kind: "private-key", pattern: /MC4CAQAwBQYDK2VwBCIEI[A-Za-z0-9+/]{43}/g },
  { kind: "aws-access-key", pattern: /\bA[KS]IA[0-9A-Z]{16}\b/g },
  { kind: "aws-secret-key", pattern: /\baws_secret_access_key\s*[:=]\s*['"]?[A-Za-z0-9/+=]{40}['"]?/gi },
  { kind: "github-token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { kind: "ctxfile-token", pattern: /\bctx_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g },
  { kind: "api-key", pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { kind: "api-key", pattern: /\b(?:[sr]k_(?:live|test)|whsec)_[A-Za-z0-9]{16,}\b/g },
  { kind: "api-key", pattern: /\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g },
  { kind: "gitlab-token", pattern: /\bglpat-[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]+)*/g },
  { kind: "npm-token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: "notion-token", pattern: /\b(?:ntn|secret)_[A-Za-z0-9]{20,}\b/g },
  { kind: "slack-token", pattern: /\b(?:xox[abeprs]|xapp-\d)-[A-Za-z0-9-]{8,}\b/g },
  { kind: "jwt", pattern: /(?:(?<![\w-])eyJ[\w-]{8,}|(?<=-)eyJ[\w-]{8,2000})\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { kind: "password", pattern: /(?<=:\/\/[^\s:@/'"]{0,100}:)(?![$<{])[^\s@/'"]{1,200}(?=@)/g },
  {
    kind: "assignment",
    pattern: /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|token)\s*[:=]\s*(['"])[^'"]{8,}\1/gi,
  },
  {
    // The same under a longer name, or one in quotes as in JSON, also when that is itself in a string. A text with spaces
    // is what a form says about a password, "${NAME}" stands for one, and a constant can hold its own name.
    kind: "assignment",
    pattern:
      /(?<![\w.-])([\w.-]{0,60}(?:(?:api|access|secret|private)[_-]?key|token|secret|password|passwd|passphrase))\\?['"]?\s{0,8}(?::=|=>|[:=])\s{0,8}\\?(['"])(?!\1\\?\2|\$\{|\{\{|<|\[REDACTED:)[^'"\s]{8,}\2/gi,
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
