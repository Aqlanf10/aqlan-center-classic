import { createPublicKey, sign, verify, type KeyObject } from "node:crypto";

const PRODUCT = "aqlan-full-backup";
const DOMAIN = "aqlan-device-restore-authorization-v1";
const SCOPE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const HEX_DIGEST = /^[a-f0-9]{64}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
export { MAX_SIGNED_RESTORE_PROOF_BYTES } from "./device-archive-container";

type Identity = { source: string; keyId: string };
type Claim = Identity & { version: 1; product: typeof PRODUCT; bytes: number; sha256: string };
export type DeviceArchiveProof = Claim & { signature: string };
export type TrustedDeviceArchiveKeys = ReadonlyMap<string, KeyObject>;
type Archive = { bytes: number; digest: string };

function entry(input: unknown, expected: string[]): Record<string, unknown> | null {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).length !== expected.length ||
      !expected.every((key) => Object.hasOwn(input, key))) return null;
  return input as Record<string, unknown>;
}
function matching(value: unknown, regex: RegExp): value is string {
  return typeof value === "string" && regex.test(value);
}
function claimFor(input: Record<string, unknown>, maxBytes: number): Claim | null {
  const { version, product, source, keyId, bytes, sha256 } = input;
  if (version !== 1 || product !== PRODUCT || !matching(source, SCOPE) || !matching(keyId, SCOPE) ||
      typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > maxBytes ||
      !matching(sha256, HEX_DIGEST)) return null;
  return { version, product, source, keyId, bytes, sha256 };
}
function identity(issuer: Identity) { return `${issuer.source}/${issuer.keyId}`; }
function canonical(c: Claim) {
  return Buffer.from(JSON.stringify([DOMAIN, c.version, c.product, c.source, c.keyId, c.bytes, c.sha256]), "utf8");
}

export function readTrustedDeviceArchiveKeys(raw: string | undefined): TrustedDeviceArchiveKeys | null {
  if (!raw) return new Map();
  if (Buffer.byteLength(raw, "utf8") > 8192) return null;
  try {
    const decoded: unknown = JSON.parse(raw);
    if (!Array.isArray(decoded) || decoded.length === 0 || decoded.length > 16) return null;
    const result = new Map<string, KeyObject>();
    for (const item of decoded) {
      const c = entry(item, ["source", "keyId", "publicKey"]);
      if (!c || !matching(c.source, SCOPE) || !matching(c.keyId, SCOPE) ||
          !matching(c.publicKey, B64URL)) return null;
      const issuer = identity({ source: c.source, keyId: c.keyId });
      const spki = Buffer.from(c.publicKey, "base64url");
      if (spki.length !== 44 || spki.toString("base64url") !== c.publicKey || result.has(issuer)) return null;
      const key = createPublicKey({ format: "der", type: "spki", key: spki });
      if (key.asymmetricKeyType !== "ed25519" ||
          !spki.equals(key.export({ format: "der", type: "spki" }))) return null;
      result.set(issuer, key);
    }
    return result;
  } catch { return null; }
}

export function verifyDeviceArchiveProof(input: unknown, keys: TrustedDeviceArchiveKeys, maxBytes: number):
    (Archive & { proof: DeviceArchiveProof }) | null {
  const row = entry(input, ["version", "product", "source", "keyId", "bytes", "sha256", "signature"]);
  if (!row || !matching(row.signature, B64URL) || row.signature.length !== 86) return null;
  const c = claimFor(row, maxBytes);
  const signature = Buffer.from(row.signature, "base64url");
  if (!c || signature.length !== 64 || signature.toString("base64url") !== row.signature) return null;
  const key = keys.get(identity(c));
  if (!key || !verify(null, canonical(c), key, signature)) return null;
  return { bytes: c.bytes, digest: c.sha256, proof: { ...c, signature: row.signature } };
}

/**
 * Exporter/control-plane only: call after a trusted export has finished. The
 * signer and private key must never be reachable from Classic's upload route.
 */
export function signDeviceArchiveProof(archive: Archive, issuer: Identity, privateKey: KeyObject): DeviceArchiveProof {
  const c = claimFor({ version: 1, product: PRODUCT, source: issuer.source, keyId: issuer.keyId,
    bytes: archive.bytes, sha256: archive.digest }, Number.MAX_SAFE_INTEGER);
  if (!c || privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Invalid backup signing inputs.");
  }
  return { ...c, signature: sign(null, canonical(c), privateKey).toString("base64url") };
}
