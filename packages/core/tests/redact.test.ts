import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { APPROVAL_KEY_FILE, loadOrCreateApprovalKey } from "../src/approval-keys.js";
import { isDeniedPath, redactContent } from "../src/redact.js";

describe("isDeniedPath", () => {
  it.each([
    ".env",
    ".env.local",
    ".envrc",
    ".env-production",
    "deploy/prod.env",
    "config/.env.production",
    "certs/server.pem",
    "secrets/signing.key",
    ".ssh/id_rsa",
    ".ssh/id_rsa.pub",
    ".ssh/id_ecdsa",
    ".ssh/id_dsa",
    "keys/id_rsa_work",
    "keys/ID_ED25519-old",
    "AuthKey_ABC123.p8",
    "server.ppk",
    "keystore.p12",
    "cert.pfx",
    ".npmrc",
    ".netrc",
    "aws/credentials.json",
    "android/release.keystore",
    "store/approval-key.json",
    "approval-key.json.bak",
    ".ctxfile/vault.json",
  ])("denies %s", (p) => {
    expect(isDeniedPath(p)).toBe(true);
  });

  it.each(["src/index.ts", "README.md", "package.json", "src/environment.ts", "src/env.ts", "src/process.env.d.ts", "docs/keys-to-success.md"])(
    "allows %s",
    (p) => {
      expect(isDeniedPath(p)).toBe(false);
    }
  );
});

describe("redactContent", () => {
  it("leaves clean text untouched", () => {
    const input = "const x = 1;\nfunction add(a, b) { return a + b; }";
    const result = redactContent(input);
    expect(result.text).toBe(input);
    expect(result.redactions).toBe(0);
  });

  it("redacts AWS access key ids", () => {
    const result = redactContent("key = AKIAIOSFODNN7EXAMPLE");
    expect(result.text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(result.text).toContain("[REDACTED:");
    expect(result.redactions).toBe(1);
  });

  it("redacts ctxfile's own approval key, however it is written down", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "cb-redact-"));
    try {
      loadOrCreateApprovalKey(dir);
      const text = readFileSync(path.join(dir, APPROVAL_KEY_FILE), "utf8");
      const secret = (JSON.parse(text) as Record<string, string>)["private_key_pkcs8_b64"]!;
      for (const copy of [text, JSON.stringify(JSON.parse(text)), JSON.stringify(text), `private_key_pkcs8_b64: '${secret}'`]) {
        const result = redactContent(copy);
        expect(result.text).not.toContain(secret);
        expect(result.redactions).toBe(1);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts the token a device uses for the Sync vault", () => {
    const token = `ctx_${Buffer.alloc(32, 251).toString("base64url")}`;
    const result = redactContent(`{"token":"${token}"} ctx_size ctx_${"a".repeat(60)}`);
    expect(result.text).toBe(`{"token":"[REDACTED:ctxfile-token]"} ctx_size ctx_${"a".repeat(60)}`);
  });

  it("redacts GitHub tokens", () => {
    const result = redactContent("token: ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(result.text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(result.redactions).toBe(1);
  });

  it("redacts sk- style API keys", () => {
    const result = redactContent("ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrst");
    expect(result.text).not.toContain("sk-ant-api03");
    expect(result.redactions).toBeGreaterThanOrEqual(1);
  });

  it("redacts Notion tokens", () => {
    const result = redactContent("ntn_abcdefghijklmnopqrstuvwx and secret_ABCDEFGHIJKLMNOPQRSTUVWX");
    expect(result.text).not.toContain("ntn_abcdefghijklmnopqrstuvwx");
    expect(result.text).not.toContain("secret_ABCDEFGHIJKLMNOPQRSTUVWX");
    expect(result.redactions).toBe(2);
  });

  it("redacts Slack tokens", () => {
    const result = redactContent("slack: xoxb-123456789012-abcdefghij");
    expect(result.text).not.toContain("xoxb-");
    expect(result.redactions).toBe(1);
  });

  it("redacts private key blocks", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\nmore\n-----END RSA PRIVATE KEY-----";
    const result = redactContent(`prefix\n${pem}\nsuffix`);
    expect(result.text).not.toContain("MIIEpAIBAAKCAQEA");
    expect(result.text).toContain("prefix");
    expect(result.text).toContain("suffix");
    expect(result.redactions).toBe(1);
  });

  it("redacts a key whose end is missing up to the next one", () => {
    const { text } = redactContent("-----BEGIN PRIVATE KEY-----\nMIIEfirst\n-----BEGIN PRIVATE KEY-----\nMIIEsecond\n-----END PRIVATE KEY-----\nafter");
    expect(text).not.toMatch(/MIIE/);
    expect(text).toContain("after");
  });

  it("redacts JWTs with a long header, and behind a dash", () => {
    for (const jwt of [`eyJ${"a".repeat(9_000)}.${"b".repeat(20)}.${"c".repeat(20)}`, `x-eyJ${"a".repeat(40)}.${"b".repeat(20)}.${"c".repeat(20)}`]) expect(redactContent(jwt).redactions).toBe(1);
  });

  it("redacts JWTs", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const result = redactContent(`Bearer ${jwt}`);
    expect(result.text).not.toContain(jwt);
    expect(result.redactions).toBe(1);
  });

  it("redacts generic quoted assignments to key/token/password", () => {
    const result = redactContent(`const config = { apiKey: "supersecretvalue123", password = 'hunter2hunter2' };`);
    expect(result.text).not.toContain("supersecretvalue123");
    expect(result.text).not.toContain("hunter2hunter2");
    expect(result.redactions).toBe(2);
  });

  it("counts multiple redactions across kinds", () => {
    const result = redactContent("AKIAIOSFODNN7EXAMPLE then ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(result.redactions).toBe(2);
  });

  it.each([
    '{"password": "correct-horse-battery"}',
    '{"api_key":"abcdef1234567890"}',
    '{"aws_secret_access_key": "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"}',
    '{"SecretAccessKey": "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "a": 1}',
    JSON.stringify({ log: JSON.stringify({ db: { password: "correct-horse-battery" } }) }),
    'DB_PASSWORD="correct-horse-battery"',
    "STRIPE_API_KEY='abcdef1234567890'",
    'clientSecret: "correct-horse-battery"',
    'client_secret = "correct-horse-battery"',
    'password := "correct-horse-battery"',
    "'app.password' => 'correct-horse-battery',",
    'SECRET_KEY = "django-insecure-0a1b2c3d"',
    // In parts, or GitHub takes this made-up one for real.
    ["sk", "live", "51HabcdefGHIJKLMNOPqrstuv"].join("_"),
    "whsec_abcdefghijklmnopqrstuvwxyz012345",
    "ASIAIOSFODNN7EXAMPLE",
    "AIzaSyA1234567890abcdefghijklmnopqrstuv",
    "glpat-abcdefghij1234567890",
    "npm_abcdefghijklmnopqrstuvwxyz0123456789",
    "xapp-1-A111-222-abcdefabcdef",
    "postgres://admin:hunter2hunter2@db.example.com/prod",
    "-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBF\n-----END PGP PRIVATE KEY BLOCK-----",
  ])("redacts %s", (text) => {
    const result = redactContent(text);
    expect(result.redactions).toBe(1);
    expect(result.text).not.toMatch(/correct-horse|abcdef|wJalr|0a1b|ASIA|SyA|hunter2|lQOYBF/);
  });

  it.each([
    "interface Login { password: string; token?: string }",
    "const token = getToken();",
    'const password = form.get("password-field");',
    '{"tokens": "Tokens used", "password": "Enter your password", "forgotPassword": "Forgot your password?", "secretary": "Secretary"}',
    '{"password": "Password", "ACCESS_TOKEN": "access_token"}',
    'const REFRESH_TOKEN = "refresh_token";',
    '{"DB_PASSWORD": "${DB_PASSWORD}", "apiKey": "{{ .Values.apiKey }}", "clientSecret": "<your-secret>"}',
    'input[type="password"] { color: red }',
    '<input type="password" name="new-password">',
    'if (kind === "password") return tokenize(text, "identifier");',
    "https://example.com:8080/@scope/package and git@github.com:org/repo.git and http://localhost:3000",
    "postgres://${user}:${password}@localhost/db",
    "xapp-symbolic-icons sk-toggle npm_config_cache",
    "-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----",
  ])("leaves ordinary code alone: %s", (text) => {
    expect(redactContent(text)).toEqual({ text, redactions: 0 });
  });

  it("isn't held up by a file made to be slow to read", () => {
    const units = ["-----BEGIN PRIVATE KEY-----\n", "-----BEGIN A ", "eyJaaaaaaaaa-", "eyJaaaaaaaaa.aaaaaaaaa.", "sk-aaaa-", "://u:pppppp ", "password-", "a.password.", "token='", '"token": "aaaaaaaaaaaaaa ', "aws_secret_access_key "];
    const files: [string, (size: number) => string][] = [
      ...units.map((unit): [string, (size: number) => string] => [unit, (size) => unit.repeat(Math.ceil(size / unit.length))]),
      ...["-----BEGIN PRIVATE KEY-----", '"token": "'].map((start): [string, (size: number) => string] => [`${start} and one long word`, (size) => start + "a".repeat(size)]),
    ];
    // The best of three, since something else can get in between.
    const time = (text: string): number =>
      Math.min(
        ...[1, 2, 3].map(() => {
          const started = performance.now();
          redactContent(text);
          return performance.now() - started;
        })
      );
    // How long it takes depends on the computer, but four times as much may take about four times as long, and not sixteen.
    for (const [name, file] of files) expect(time(file(500_000)), name).toBeLessThan(9 * time(file(125_000)) + 100);
  });
});
