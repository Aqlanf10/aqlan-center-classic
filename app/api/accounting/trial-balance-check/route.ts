import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { runCanonicalReadSnapshot } from "@/lib/canonical-read-snapshot";
import { canonicalErrorResponse } from "@/lib/canonical-route";
import { hasLiveCapability } from "@/lib/staff-access-server";
import { NextResponse } from "next/server";
import { isAdmin } from "@/lib/roles";
import { requireSession } from "@/lib/session";
import {
  readTrialBalanceMonitorStatus,
  runTrialBalanceVerification,
} from "@/lib/trial-balance-monitor";

export const dynamic = "force-dynamic";

const noStore = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });

const denied = () =>
  noStore({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, 401);

const forbidden = () =>
  noStore({ message: "فحص توازن الميزانية متاح للإدارة والمحاسبة فقط." }, 403);

/** The dashboard reads one snapshot. Only an explicit command can record a check or send alerts. */
export async function GET(_request?: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return denied();
  if (selected.kind === "canonical") {
    try {
      const result = await runCanonicalReadSnapshot(selected.handle, "read:reports.unified", async (query, scope) => {
        if (!(scope.isProtectedOwner() || scope.role !== "reception" && scope.granted("reports.financial.view"))) {
          throw new Error("STAFF_OPERATION_CAPABILITY_DENIED");
        }
        return readTrialBalanceMonitorStatus(query);
      }, { errorPrefix: "STAFF_READ", maxBytes: 4 * 1024 * 1024 });
      return noStore(result);
    } catch (error) { return canonicalErrorResponse(error); }
  }
  const session = await requireSession();
  if (!session) return denied();
  if (!await hasLiveCapability(session, "reports.financial.view")) return forbidden();
  try { return noStore(await readTrialBalanceMonitorStatus()); }
  catch { return noStore({ message: "تعذّرت قراءة ميزان المراجعة." }, 500); }
}

/**
 * تشغيل فحص فوري يدوي لتوازن الميزانية والقيود المحاسبية بطلب المدير وتسجيله في التدقيق.
 */
export async function POST() {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return denied();
  if (selected.kind === "canonical") return forbidden();
  const session = await requireSession();
  if (!session) return denied();
  if (!isAdmin(session.role)) {
    return noStore({ message: "تشغيل فحص توازن الميزانية الفوري للمدير وحده." }, 403);
  }

  try {
    const outcome = await runTrialBalanceVerification({
      trigger: "manual",
      actor: session.username,
      actorRole: session.role,
    });
    if (outcome.busy) {
      return noStore({ message: "فحص توازن آخر يعمل الآن. أعد المحاولة بعد لحظات." }, 409);
    }
    return noStore(outcome.result, 200);
  } catch {
    return noStore({ message: "تعذّر إتمام فحص توازن الميزانية." }, 500);
  }
}
