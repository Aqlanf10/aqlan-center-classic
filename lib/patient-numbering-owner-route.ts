import { NextResponse } from "next/server";
import { sessionCredentialVersion, type SessionPayload } from "./auth";
import { NO_STORE } from "./canonical-patient-http";
import { ensureSchema, getPool } from "./db";
import { bodyErrorResponse, readJsonBody } from "./http-body";
import { readStaffEntryMode, staffLifecycleLockKey } from "./legacy-staff-schema.mjs";
import { verifySovereignOwnerOnClient } from "./patient-numbering-authority";
import {
  changeNumberingFloorOn,
  numberingDatabaseError,
  numberingLocks,
  PatientNumberingError,
  previewNumberingOn,
} from "./patient-numbering-db";
import { patientNumberingErrorResponse } from "./patient-numbering-response";
import { JSON_BODY_LIMIT_BYTES } from "./security-limits";
import {
  handoffStudioNumbering,
  inspectStudioNumberingHandoffOn,
} from "./studio-numbering-handoff";
import { withTransaction } from "./transactions";

function ownerForbidden() {
  return NextResponse.json(
    { code: "forbidden", message: "إعداد الترقيم محصور بالمالك المحمي." },
    { status: 403, headers: NO_STORE },
  );
}

function hasVerifiedSessionShape(session: SessionPayload | null | undefined): session is SessionPayload {
  return Boolean(
    session
    && session.role === "admin"
    && Number.isSafeInteger(session.userId)
    && session.userId > 0
    && typeof session.username === "string"
    && session.username.trim().length > 0
    && typeof session.credentialVersion === "string"
    && session.credentialVersion.length > 0
    && typeof session.expiresAt === "number"
    && session.expiresAt > Date.now(),
  );
}

async function withVerifiedStudioOwnerNumbering<T>(
  session: SessionPayload,
  work: (
    client: Parameters<typeof previewNumberingOn>[0],
    actor: { username: string; role: string },
    recheckOwner: () => Promise<void>,
  ) => Promise<T>,
): Promise<T> {
  await ensureSchema();
  return withTransaction(getPool(), async (client) => {
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [
      staffLifecycleLockKey(),
    ]);
    if ((await readStaffEntryMode(client)) !== "legacy") {
      throw new PatientNumberingError("forbidden", "إعداد الترقيم محصور بالمالك المحمي.");
    }

    const assertOwner = async () => {
      if (session.expiresAt <= Date.now()) {
        throw new PatientNumberingError("forbidden", "انتهت الجلسة. سجّل الدخول من جديد.");
      }
      const { rows } = await client.query<{
        id: number;
        username: string;
        role: string;
        is_active: boolean;
        password_hash: string;
      }>(
        "SELECT id, username, role, is_active, password_hash FROM users WHERE id = $1 LIMIT 1 FOR SHARE",
        [session.userId],
      );
      const user = rows[0];
      if (
        !user
        || !user.is_active
        || user.role !== "admin"
        || user.username.toLowerCase() !== session.username.toLowerCase()
        || session.credentialVersion !== sessionCredentialVersion(user.password_hash)
      ) {
        throw new PatientNumberingError("forbidden", "إعداد الترقيم محصور بالمالك المحمي.");
      }
      const verifiedOwner = await verifySovereignOwnerOnClient(client, {
        userId: user.id,
        username: user.username,
        role: user.role,
      });
      if (!verifiedOwner) {
        throw new PatientNumberingError("forbidden", "إعداد الترقيم محصور بالمالك المحمي.");
      }
      return { username: user.username, role: user.role };
    };

    await assertOwner();
    await numberingLocks(client);
    const actor = await assertOwner();
    return work(client, actor, async () => {
      await assertOwner();
    });
  });
}

export async function studioSettingsPatientNumberingGet(session: SessionPayload | null): Promise<NextResponse> {
  if (!session) {
    return NextResponse.json({ message: "سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!hasVerifiedSessionShape(session)) {
    return ownerForbidden();
  }
  try {
    const preview = await withVerifiedStudioOwnerNumbering(session, (client) => previewNumberingOn(client));
    return NextResponse.json(preview, { headers: NO_STORE });
  } catch (error) {
    const mapped = numberingDatabaseError(error);
    if (mapped instanceof PatientNumberingError) {
      return patientNumberingErrorResponse(mapped);
    }
    return NextResponse.json(
      { message: "تعذّر إتمام عملية الترقيم. حدّث المعاينة قبل المحاولة مجددًا." },
      { status: 500, headers: NO_STORE },
    );
  }
}

export async function studioSettingsPatientNumberingPatch(
  request: Request,
  session: SessionPayload | null,
): Promise<NextResponse> {
  if (!session) {
    return NextResponse.json({ message: "سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!hasVerifiedSessionShape(session)) {
    return ownerForbidden();
  }

  let input: Record<string, unknown>;
  try {
    const body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ message: "الطلب غير صالح." }, { status: 400, headers: NO_STORE });
    }
    input = body as Record<string, unknown>;
  } catch (error) {
    return bodyErrorResponse(error) ?? NextResponse.json({ message: "الطلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    const updated = await withVerifiedStudioOwnerNumbering(session, (client, actor, recheckOwner) =>
      changeNumberingFloorOn(
        client,
        {
          prefix: input.prefix,
          minimumNext: input.minimumNext,
          expectedVersion: input.expectedVersion,
          expectedNextNumber: input.expectedNextNumber,
          reason: input.reason,
        },
        actor,
        recheckOwner,
      ),
    );
    return NextResponse.json(updated, { headers: NO_STORE });
  } catch (error) {
    const mapped = numberingDatabaseError(error);
    if (mapped instanceof PatientNumberingError) {
      return patientNumberingErrorResponse(mapped);
    }
    return NextResponse.json(
      { message: "تعذّر إتمام عملية الترقيم. حدّث المعاينة قبل المحاولة مجددًا." },
      { status: 500, headers: NO_STORE },
    );
  }
}

export interface ParsedStudioHandoffBody {
  readonly lineage: string;
  readonly generation: string;
  readonly sha256: string;
  readonly reason: string;
  readonly expectedEnvironmentFingerprint: string | null;
}

export function parseStudioHandoffBody(body: unknown): ParsedStudioHandoffBody | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const source = body as Record<string, unknown>;
  const lineage = typeof source.lineage === "string" ? source.lineage.trim() : "";
  const generation = typeof source.generation === "string" ? source.generation.trim() : "";
  const sha256 = typeof source.sha256 === "string" ? source.sha256.trim().toLowerCase() : "";
  const reason = typeof source.reason === "string" ? source.reason.trim() : "";
  const expectedEnvironmentFingerprint =
    typeof source.expectedEnvironmentFingerprint === "string"
    && source.expectedEnvironmentFingerprint.trim().length > 0
      ? source.expectedEnvironmentFingerprint.trim()
      : null;

  if (
    !/^[A-Za-z0-9._-]{3,128}$/.test(lineage)
    || !/^[A-Za-z0-9._-]{3,128}$/.test(generation)
    || !/^[0-9a-f]{64}$/.test(sha256)
    || reason.length < 3
    || reason.length > 300
  ) {
    return null;
  }
  return {
    lineage,
    generation,
    sha256,
    reason,
    expectedEnvironmentFingerprint,
  };
}

export function studioHandoffErrorResponse(error: unknown): NextResponse {
  const mapped = numberingDatabaseError(error);
  if (mapped instanceof PatientNumberingError) {
    return patientNumberingErrorResponse(mapped);
  }
  const code = error instanceof Error ? error.message : "";
  switch (code) {
    case "STUDIO_NUMBERING_WITNESS_INVALID":
      return NextResponse.json(
        {
          code: "invalid_witness",
          message: "شاهد تسليم الترقيم غير صالح. تحقق من البصمة والسلسلة والجيل.",
        },
        { status: 400, headers: NO_STORE },
      );
    case "STUDIO_NUMBERING_SOURCE_MISSING":
      return NextResponse.json(
        {
          code: "STUDIO_NUMBERING_SOURCE_MISSING",
          message:
            "ملف سلطة الترقيم الخارجي لنسخة Studio (patient-numbering-state.json) غير متاح للسلسلة الحالية؛ بقيت حماية وقف الإصدار مفعّلة.",
        },
        { status: 409, headers: NO_STORE },
      );
    case "STUDIO_NUMBERING_ALREADY_TRANSFERRED":
      return NextResponse.json(
        {
          code: "STUDIO_NUMBERING_ALREADY_TRANSFERRED",
          message: "سجل ترقيم Studio هذا مختوم سلفًا لكاتب أرقام مختلف ولا يمكن إعادة تمريره.",
        },
        { status: 409, headers: NO_STORE },
      );
    case "STUDIO_NUMBERING_SOURCE_MISMATCH":
      return NextResponse.json(
        {
          code: "STUDIO_NUMBERING_SOURCE_MISMATCH",
          message: "بصمة شاهد Studio أو الجيل لا تطابق ملف السلطة الفعلي؛ أعد المعاينة وتحقق من سلامة الملف.",
        },
        { status: 409, headers: NO_STORE },
      );
    case "STUDIO_NUMBERING_POLICY_INVALID":
    case "STUDIO_NUMBERING_SERIES_INVALID":
    case "STUDIO_NUMBERING_WATERMARK_INVALID":
      return NextResponse.json(
        {
          code,
          message: "بيانات ملف سلطة الترقيم الخارجي غير صالحة؛ بقيت حماية وقف الإصدار مفعّلة.",
        },
        { status: 409, headers: NO_STORE },
      );
    case "STUDIO_NUMBERING_POLICY_MISMATCH":
      return NextResponse.json(
        {
          code: "STUDIO_NUMBERING_POLICY_MISMATCH",
          message: "سياسة ملف سلطة الترقيم الخارجي لا تطابق سياسة القاعدة المحفوظة؛ بقيت الحماية مفعّلة.",
        },
        { status: 409, headers: NO_STORE },
      );
    case "STUDIO_NUMBERING_ENVIRONMENT_MISMATCH":
      return NextResponse.json(
        {
          code: "STUDIO_NUMBERING_ENVIRONMENT_MISMATCH",
          message: "بصمة البيئة لا تطابق القاعدة المتصلة حاليًا؛ أعد المعاينة قبل الاعتماد.",
        },
        { status: 409, headers: NO_STORE },
      );
    case "STUDIO_NUMBERING_WRITER_MISMATCH":
    case "STUDIO_NUMBERING_WRITER_MISSING":
      return NextResponse.json(
        {
          code: "STUDIO_NUMBERING_WRITER_MISMATCH",
          message:
            "حالة كاتب الأرقام في هذه القاعدة لا تقبل تسليم Studio (ليست قاعدة مصدر Studio بوقف تسليم ذاتي أو جرى تغيير حالتها).",
        },
        { status: 409, headers: NO_STORE },
      );
    default:
      if (code.startsWith("تم إيقاف الاتصال بقاعدة البيانات:")) {
        return NextResponse.json(
          { code: "database_scope_blocked", message: code },
          { status: 403, headers: NO_STORE },
        );
      }
      return NextResponse.json(
        { message: "تعذّر إتمام عملية تسليم الترقيم. حدّث المعاينة قبل المحاولة مجددًا." },
        { status: 500, headers: NO_STORE },
      );
  }
}

export async function studioSettingsPatientNumberingHandoffGet(
  session: SessionPayload | null,
): Promise<NextResponse> {
  if (!session) {
    return NextResponse.json({ message: "سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!hasVerifiedSessionShape(session)) {
    return ownerForbidden();
  }
  try {
    const preview = await withVerifiedStudioOwnerNumbering(session, (client) =>
      inspectStudioNumberingHandoffOn(client),
    );
    return NextResponse.json(preview, { headers: NO_STORE });
  } catch (error) {
    return studioHandoffErrorResponse(error);
  }
}

export async function studioSettingsPatientNumberingHandoffPost(
  request: Request,
  session: SessionPayload | null,
): Promise<NextResponse> {
  if (!session) {
    return NextResponse.json({ message: "سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (!hasVerifiedSessionShape(session)) {
    return ownerForbidden();
  }

  let parsed: ParsedStudioHandoffBody | null;
  try {
    const body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    parsed = parseStudioHandoffBody(body);
  } catch (error) {
    return (
      bodyErrorResponse(error)
      ?? NextResponse.json({ message: "الطلب غير صالح." }, { status: 400, headers: NO_STORE })
    );
  }
  if (!parsed) {
    return NextResponse.json(
      {
        code: "invalid_witness",
        message: "أدخل شاهد تسليم الترقيم الكامل (lineage / generation / sha256) وسبب الاعتماد.",
      },
      { status: 400, headers: NO_STORE },
    );
  }

  try {
    const actor = await withVerifiedStudioOwnerNumbering(session, async (_client, verifiedActor) => verifiedActor);
    const result = await handoffStudioNumbering(
      getPool(),
      {
        lineage: parsed.lineage,
        generation: parsed.generation,
        sha256: parsed.sha256,
      },
      {
        actor,
        reason: parsed.reason,
        expectedEnvironmentFingerprint: parsed.expectedEnvironmentFingerprint,
      },
    );
    return NextResponse.json({ ok: true, ...result }, { headers: NO_STORE });
  } catch (error) {
    return studioHandoffErrorResponse(error);
  }
}
