import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { canonicalJson as jcs } from "ctxfile";

/**
 * Org identity: every hub carries an org_id and an
 * Ed25519 keypair. Federation grants are signed by the issuing org and
 * redeemed only by orgs whose public keys this hub explicitly trusts —
 * invite-only federation, by exchanged identity, no discovery.
 */

export interface OrgIdentity {
  orgId: string;
  publicKeyPem: string;
  privateKey: KeyObject;
}

export function loadOrCreateOrgIdentity(dataDir: string, orgId: string): OrgIdentity {
  const filePath = path.join(dataDir, "org-identity.json");
  if (existsSync(filePath)) {
    const stored = JSON.parse(readFileSync(filePath, "utf8")) as {
      orgId: string;
      publicKeyPem: string;
      privateKeyPem: string;
    };
    return {
      orgId: stored.orgId,
      publicKeyPem: stored.publicKeyPem,
      privateKey: createPrivateKey(stored.privateKeyPem),
    };
  }
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  writeFileSync(filePath, `${JSON.stringify({ orgId, publicKeyPem, privateKeyPem }, null, 2)}\n`, "utf8");
  chmodSync(filePath, 0o600);
  console.error(`ctxfile-relay: generated org identity "${orgId}" at ${filePath} (mode 600)`);
  return { orgId, publicKeyPem, privateKey };
}

/** A federation grant document; signed canonically (sorted keys) so both
    hubs compute identical bytes. */
export interface FederationGrantDoc {
  gid: string;
  issuer_org: string;
  issuer_url: string;
  audience_org: string;
  vault_id: string;
  thread_title: string;
  permission: "read" | "read+ingest";
  exp: number;
}

/** RFC 8785-style canonical JSON (core's canonicalizer). The old flat-only
    form silently dropped nested keys; for the flat grant documents signed so
    far both produce identical bytes, so existing signatures still verify. */
export function canonicalJson(value: Record<string, unknown>): string {
  return jcs(value);
}

export function signGrantDoc(identity: OrgIdentity, doc: FederationGrantDoc): string {
  return sign(null, Buffer.from(canonicalJson({ ...doc })), identity.privateKey).toString("base64");
}

export function verifyGrantSig(publicKeyPem: string, doc: FederationGrantDoc, sigB64: string): boolean {
  try {
    return verify(null, Buffer.from(canonicalJson({ ...doc })), createPublicKey(publicKeyPem), Buffer.from(sigB64, "base64"));
  } catch {
    return false;
  }
}

/** What a requesting hub signs to prove that it holds the audience org's key.
    It covers the whole grant, address and issuer included: over the grant's id
    alone, a hub could make up a grant with somebody else's id and use the
    signature it gets for that on the real one. */
const redemptionOf = (grantB64: string): Buffer => Buffer.from(`redeem-grant:${createHash("sha256").update(grantB64).digest("hex")}`);

export function signRedemption(identity: OrgIdentity, grantB64: string): string {
  return sign(null, redemptionOf(grantB64), identity.privateKey).toString("base64");
}

export function verifyRedemption(publicKeyPem: string, grantB64: string, sigB64: string): boolean {
  try {
    return verify(null, redemptionOf(grantB64), createPublicKey(publicKeyPem), Buffer.from(sigB64, "base64"));
  } catch {
    return false;
  }
}
