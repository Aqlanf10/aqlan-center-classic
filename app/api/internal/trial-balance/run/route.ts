import { NextResponse } from "next/server";
import { createHash, timingSafeEqual } from "node:crypto";
import { runTrialBalanceVerification } from "@/lib/trial-balance-monitor";

export const dynamic = "force-dynamic";

/**
 * نقطة الفحص اليومي المجدول لتوازن الميزانية — يضربها المجدول الخارجي يوميًا
 * بترويسة `Authorization: Bearer <INTERNAL_TRIAL_BALANCE_RUN_TOKEN>`.
 *
 * - المقارنة بزمنٍ ثابت عبر بصمتي SHA-256 + `timingSafeEqual`.
 * - غياب الرمز البيئي فشلٌ مغلق (503).
 * - عند رصد أي عدم توازن في القيود أو ميزان المراجعة يُسجَّل الخلل في `audit_log`
 *   وتُنشأ مهمة عاجلة خاصة لكل مدير نشط فورًا.
 */

const TOKEN_ENV = "INTERNAL_TRIAL_BALANCE_RUN_TOKEN";

const noStore = (body: unknown, status: number) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

function secretMatches(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

export async function POST(request: Request) {
  const expected = process.env[TOKEN_ENV]?.trim() ?? "";
  if (!expected) {
    return noStore({ ok: false, message: "نقطة فحص توازن الميزانية المجدول غير مهيَّأة." }, 503);
  }

  const authorization = request.headers.get("authorization") ?? "";
  const provided = authorization.toLowerCase().startsWith("bearer ")
    ? authorization.slice(7).trim()
    : "";
  if (!provided || !secretMatches(provided, expected)) {
    return noStore({ ok: false, message: "رمز التشغيل غير صحيح." }, 401);
  }

  try {
    const outcome = await runTrialBalanceVerification({
      trigger: "cron",
      actor: "system",
      actorRole: "system",
    });
    if (outcome.busy) {
      return noStore({ ok: false, reason: "busy", message: "جولة فحص توازن أخرى تعمل الآن." }, 409);
    }

    const { result } = outcome;
    return noStore(
      {
        ok: true,
        clinicDay: result.clinicDay,
        checkedAt: result.checkedAt,
        balanced: result.balanced,
        entryCount: result.entryCount,
        anomalyCount: result.anomalies.length,
        adminAlerted: result.adminAlerted,
        alertedAdminCount: result.alertedAdminCount,
      },
      200,
    );
  } catch (error) {
    if (error instanceof Error && error.message === "TRIAL_BALANCE_LEGACY_SCHEDULER_UNAVAILABLE") {
      return noStore({ ok: false, reason: "scheduler_unavailable", message: "الفحص المجدول غير مهيّأ لمستلمي التنبيهات في وضع الهوية الموحّدة." }, 503);
    }
    return noStore({ ok: false, message: "تعذّرت جولة فحص توازن الميزانية اليومي." }, 500);
  }
}
