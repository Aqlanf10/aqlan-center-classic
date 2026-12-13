import { NextResponse } from "next/server";
import { SETTINGS_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { listDisplayAnnouncements, recordAudit, reorderDisplayAnnouncements } from "@/lib/db";
import { isAdmin } from "@/lib/roles";
import { requireSession } from "@/lib/session";
import { parseAnnouncementReorder } from "@/lib/waiting-room";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { NO_STORE } from "@/lib/canonical-patient-http";
import { canonicalDisplayAnnouncementsReorderPatch } from "@/lib/canonical-settings-users";

export const dynamic = "force-dynamic";

const denied = () =>
  NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });

/**
 * إعادة ترتيب الإعلانات — القائمة كاملة بترتيبها الجديد.
 *
 * السحب والإفلات في الواجهة يبني القائمة كلها بالترتيب الجديد ويرسلها
 * دفعةً واحدة: أرقام الترتيب تُعاد كتابتها متتالية فلا تتشابك أبدًا. والقائمة
 * الناقصة عن الجدول (أضاف زميلٌ إعلانًا في نافذة أخرى) تُرفض فتُعاد الواجهة
 * إلى الحقيقة — لا يُدفن إعلانٌ جديدٌ في ترتيبٍ لم يُسأل عنه.
 */
export async function PATCH(request: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind === "canonical") {
    return canonicalDisplayAnnouncementsReorderPatch(request, selected.handle);
  }
  const session = await requireSession();
  if (!session) return denied();
  if (!isAdmin(session.role)) {
    return NextResponse.json({ message: "إدارة إعلانات الشاشة للمدير وحده." }, { status: 403 });
  }

  let body: unknown;
  try {
    body = await readJsonBody(request, SETTINGS_BODY_LIMIT_BYTES);
  } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }
  const source = (body ?? {}) as { ids?: unknown };
  const ids = parseAnnouncementReorder(source.ids);
  if (ids === null) {
    return NextResponse.json(
      { message: "قائمة الترتيب غير صالحة — أرقام الإعلانات كاملةً بلا تكرار." },
      { status: 400 },
    );
  }

  try {
    await reorderDisplayAnnouncements(ids);
    const announcements = await listDisplayAnnouncements();
    await recordAudit({
      action: "display.announcement.reorder",
      entity: "display_announcement",
      details: { العدد: ids.length },
      actor: session.username,
      actorRole: session.role,
    });
    return NextResponse.json({ announcements });
  } catch (error) {
    if (error instanceof Error && error.message === "ANNOUNCEMENTS_REORDER_INCOMPLETE") {
      return NextResponse.json(
        { message: "قائمة الترتيب لم تعد مطابقة — أعد تحميل الصفحة وأعد المحاولة." },
        { status: 409 },
      );
    }
    return NextResponse.json({ message: "تعذّر حفظ الترتيب. أعد المحاولة." }, { status: 500 });
  }
}
