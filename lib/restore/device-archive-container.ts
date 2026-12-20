/** Wire format shared by the trusted exporter and browser. Do not import Node APIs here. */
export const DEVICE_ARCHIVE_CONTAINER_MAGIC = "AQLANRESTORE1\n";
export const DEVICE_ARCHIVE_CONTAINER_PREFIX_BYTES = DEVICE_ARCHIVE_CONTAINER_MAGIC.length + 4;
export const MAX_SIGNED_RESTORE_PROOF_BYTES = 1536;

export function signedArchiveHeader(proofBytes: Uint8Array): Uint8Array {
  if (proofBytes.byteLength === 0 || proofBytes.byteLength > MAX_SIGNED_RESTORE_PROOF_BYTES) {
    throw new Error("Invalid signed backup header size.");
  }
  const prefix = new Uint8Array(DEVICE_ARCHIVE_CONTAINER_PREFIX_BYTES);
  prefix.set(new TextEncoder().encode(DEVICE_ARCHIVE_CONTAINER_MAGIC));
  new DataView(prefix.buffer).setUint32(DEVICE_ARCHIVE_CONTAINER_MAGIC.length, proofBytes.byteLength);
  return prefix;
}

export async function splitDeviceArchive(file: Blob & { name: string }) {
  if (/\.tar\.gz$/i.test(file.name)) return { archive: file };
  if (!/\.aqlanrestore$/i.test(file.name) || file.size <= DEVICE_ARCHIVE_CONTAINER_PREFIX_BYTES) {
    throw new Error("اختر ملف النسخة الموقّعة بصيغة aqlanrestore، أو نسخة tar.gz قديمة معتمدة.");
  }
  const prefix = new Uint8Array(await file.slice(0, DEVICE_ARCHIVE_CONTAINER_PREFIX_BYTES).arrayBuffer());
  if (new TextDecoder().decode(prefix.slice(0, DEVICE_ARCHIVE_CONTAINER_MAGIC.length)) !== DEVICE_ARCHIVE_CONTAINER_MAGIC) {
    throw new Error("ملف النسخة الموقّعة غير صالح.");
  }
  const proofSize = new DataView(prefix.buffer).getUint32(DEVICE_ARCHIVE_CONTAINER_MAGIC.length);
  const end = DEVICE_ARCHIVE_CONTAINER_PREFIX_BYTES + proofSize;
  if (proofSize === 0 || proofSize > MAX_SIGNED_RESTORE_PROOF_BYTES || end >= file.size) {
    throw new Error("ملف اعتماد النسخة غير مكتمل.");
  }
  const proof = await file.slice(DEVICE_ARCHIVE_CONTAINER_PREFIX_BYTES, end).text();
  return { archive: file.slice(end), proof };
}

/** End offset in the gzip payload, not the outer signed file. */
export function deviceArchiveChunkEnd(archive: Blob, offset: number, chunkBytes: number): number {
  return Math.min(archive.size, offset + chunkBytes);
}
