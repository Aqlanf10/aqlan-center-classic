import { MAX_SIGNED_RESTORE_PROOF_BYTES } from "@/lib/restore/device-archive-trust";
import { NextResponse } from "next/server";
import { requireBackupAdminReadOnly } from "@/lib/backupReadOnly";
import { getPool } from "@/lib/db";
import { verifySovereignOwnerOnClient } from "@/lib/patient-numbering-authority";
import { BodyTooLargeError, readBoundedBody, readJsonBody } from "@/lib/http-body";
import { DEVICE_RESTORE_CHUNK_BYTES, DEVICE_RESTORE_MAX_BYTES, deviceRestoreConfig } from "@/lib/restore/device-policy";
import {
  cancelDeviceRestoreUpload, DeviceRestoreError, deviceRestoreStatus,
  runDeviceRestore, sendDeviceRestoreChunk, startDeviceRestore,
} from "@/lib/restore/device";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const respond = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

async function ownerId() {
  const auth = await requireBackupAdminReadOnly();
  if (!auth.ok) throw new DeviceRestoreError(auth.reason === "users-unreadable" ? 503 : 401, "لا يمكن التحقق من جلسة المالك.");
  if (!(await verifySovereignOwnerOnClient(getPool(), auth.session))) {
    throw new DeviceRestoreError(403, "استعادة ملف من الجهاز متاحة للمالك فقط.");
  }
  return auth.session.userId;
}

function failure(error: unknown) {
  if (error instanceof DeviceRestoreError) return respond({ message: error.message }, error.status);
  if (error instanceof BodyTooLargeError) return respond({ message: "جزء الرفع يتجاوز الحجم المسموح." }, 413);
  if (error instanceof SyntaxError) return respond({ message: "طلب غير صالح." }, 400);
  return respond({ message: "خدمة الاستعادة غير متاحة الآن." }, 503);
}

export async function GET() {
  try {
    const actorId = await ownerId();
    const config = deviceRestoreConfig();
    if (!config) return respond({ available: false });
    const status = await deviceRestoreStatus(config, actorId).catch(() => null);
    return status ? respond({ available: true, legacyBytes: config.bytes || undefined, acceptsSignedProof: config.trustedKeys.size > 0, maxBytes: DEVICE_RESTORE_MAX_BYTES, proofMaxBytes: MAX_SIGNED_RESTORE_PROOF_BYTES, chunkBytes: DEVICE_RESTORE_CHUNK_BYTES, ...status })
      : respond({ available: false });
  } catch (error) { return failure(error); }
}

export async function POST(request: Request) {
  try {
    // The same-origin middleware also applies. Explicit same-origin Fetch
    // Metadata keeps this sensitive route browser-only; no cross-site forms.
    if (request.headers.get("sec-fetch-site") !== "same-origin" || !request.headers.get("origin")) {
      return respond({ message: "افتح صفحة الاستعادة من نفس موقع البرنامج." }, 403);
    }
    const actorId = await ownerId();
    const config = deviceRestoreConfig();
    if (!config) return respond({ message: "وجهة استعادة معزولة أو نسخة معتمدة غير مهيأة." }, 503);
    const action = request.headers.get("x-aqlan-restore-action");
    const contentType = request.headers.get("content-type")?.split(";")[0]?.toLowerCase();
    if (action === "chunk" && contentType === "application/octet-stream") {
      const offset = request.headers.get("x-aqlan-restore-offset") ?? "";
      if (!/^(0|[1-9]\d{0,9})$/.test(offset)) return respond({ message: "موضع الجزء غير صالح." }, 400);
      const id = request.headers.get("x-aqlan-restore-id") ?? "";
      return respond(await sendDeviceRestoreChunk(config, actorId, id, Number(offset),
        await readBoundedBody(request, DEVICE_RESTORE_CHUNK_BYTES)));
    }
    if (contentType !== "application/json") return respond({ message: "نوع الطلب غير صالح." }, 415);
    const body = await readJsonBody<Record<string, unknown>>(request, MAX_SIGNED_RESTORE_PROOF_BYTES * 2 + 256).catch((error) => {
      if (error instanceof BodyTooLargeError) throw error;
      throw new DeviceRestoreError(400, "طلب غير صالح.");
    });
    if (!body || typeof body !== "object") return respond({ message: "طلب غير صالح." }, 400);
    if (action === "start" && typeof body.bytes === "number") {
      return respond(await startDeviceRestore(config, actorId, body.bytes, body.proof));
    }
    if (typeof body.id === "string" && action === "cancel") {
      return respond(await cancelDeviceRestoreUpload(config, actorId, body.id));
    }
    if (typeof body.id === "string" && action === "apply" && body.confirm === "isolated-restore") {
      return respond(await runDeviceRestore(config, actorId, body.id, async () => {
        if (await ownerId() !== actorId) throw new DeviceRestoreError(403, "لا يمكن التحقق من جلسة المالك.");
      }));
    }
    return respond({ message: "إجراء الاستعادة غير صالح أو يحتاج تأكيدًا." }, 400);
  } catch (error) { return failure(error); }
}
