import { createHash, timingSafeEqual, type KeyObject } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, mkdtemp, rm, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { signedArchiveHeader } from "./device-archive-container";
import { signDeviceArchiveProof } from "./device-archive-trust";
import { DEVICE_RESTORE_MAX_BYTES } from "./device-policy";

/**
 * Trusted exporter/operator helper only. Supply an immutable, locally
 * generated, closed backup from the configured source; never an uploaded file.
 * The finished single-file export is exposed only after both passes agree.
 */
export async function wrapTrustedDeviceExport(
  archivePath: string, outputPath: string, issuer: { source: string; keyId: string }, privateKey: KeyObject,
) {
  if (!outputPath.endsWith(".aqlanrestore") || path.resolve(archivePath) === path.resolve(outputPath)) {
    throw new Error("Expected a distinct .aqlanrestore output.");
  }
  const input = await stat(archivePath);
  if (!input.isFile() || input.size < 1 || input.size > DEVICE_RESTORE_MAX_BYTES) {
    throw new Error("Trusted export has invalid size.");
  }
  async function* readBounded(hash: ReturnType<typeof createHash>) {
    let received = 0;
    for await (const chunk of createReadStream(archivePath)) {
      received += chunk.length;
      if (received > input.size) throw new Error("Trusted export changed while signing.");
      hash.update(chunk);
      yield chunk;
    }
    if (received !== input.size) throw new Error("Trusted export changed while signing.");
  }
  const first = createHash("sha256");
  for await (const chunk of readBounded(first)) { void chunk; }
  const digest = first.digest();
  const proof = signDeviceArchiveProof({ bytes: input.size, digest: digest.toString("hex") }, issuer, privateKey);
  const json = Buffer.from(JSON.stringify(proof));
  const temp = await mkdtemp(path.join(path.dirname(path.resolve(outputPath)), ".signed-export-"));
  const temporaryFile = path.join(temp, "output");
  try {
    const copied = createHash("sha256");
    await pipeline((async function* () {
      yield signedArchiveHeader(json);
      yield json;
      yield* readBounded(copied);
    })(), createWriteStream(temporaryFile, { flags: "wx", mode: 0o600 }));
    if (!timingSafeEqual(digest, copied.digest())) throw new Error("Trusted export changed while signing.");
    // Link rather than rename: never overwrite an existing signed export.
    await link(temporaryFile, outputPath);
    return proof;
  } finally { await rm(temp, { force: true, recursive: true }); }
}
