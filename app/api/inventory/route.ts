import { NextResponse } from "next/server";
import { canonicalInventoryGet, canonicalInventoryPost } from "@/lib/canonical-inventory-remaining";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import {
  createInventoryItem, inventoryAlerts, listInventoryItems,
} from "@/lib/db";
import { itemCategoryLabel } from "@/lib/inventory";
import { clinicDateString } from "@/lib/schedule";
import { hasLiveCapability } from "@/lib/staff-access-server";
import { requireSession } from "@/lib/session";
import { CLINIC_ZONE_FALLBACK } from "@/lib/clinicZone";

export const dynamic = "force-dynamic";

const denied = () =>
  NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });

/** قائمة المخزون مع التنبيهات — القراءة لكل من دخول البرنامج: المخزون ليس سرًّا. */
export async function GET() {
  const canonical = await canonicalInventoryGet();
  if (canonical) return canonical;
  const session = await requireSession();
  if (!session) return denied();
  if (!(await hasLiveCapability(session, "inventory.view"))) {
    return NextResponse.json({ message: "لا تملك صلاحية عرض المخزون." }, { status: 403 });
  }
  try {
    const [items, alerts] = await Promise.all([
      listInventoryItems(),
      inventoryAlerts(clinicDateString(new Date(), CLINIC_ZONE_FALLBACK)),
    ]);
    return NextResponse.json({ items, alerts });
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل المخزون." }, { status: 500 });
  }
}

/** بند جديد — للمدير والاستقبال. البداية بلا رصيد: أول حركة إدخال موثَّق. */
export async function POST(request: Request) {
  const canonical = await canonicalInventoryPost(request);
  if (canonical) return canonical;
  const session = await requireSession();
  if (!session) return denied();
  if (!(await hasLiveCapability(session, "inventory.manage"))) {
    return NextResponse.json(
      { message: "إضافة بنود المخزون تتطلب صلاحية إدارة المخزون." },
      { status: 403 },
    );
  }

  let body: unknown;
  try { body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }
  const source = (body ?? {}) as Record<string, unknown>;

  const name = typeof source.name === "string" ? source.name.trim().slice(0, 120) : "";
  if (!name) {
    return NextResponse.json({ message: "اكتب اسم البند." }, { status: 400 });
  }
  const category = typeof source.category === "string" && source.category.trim()
    ? source.category.trim().slice(0, 40) : "other";
  const unit = typeof source.unit === "string" && source.unit.trim()
    ? source.unit.trim().slice(0, 20) : "وحدة";
  const minLevel = Number(source.minLevel);
  const note = typeof source.note === "string" && source.note.trim()
    ? source.note.trim().slice(0, 300) : null;
  if (!Number.isFinite(minLevel) || minLevel < 0) {
    return NextResponse.json({ message: "حد الطلب رقمٌ لا يقل عن صفر." }, { status: 400 });
  }

  try {
    const item = await createInventoryItem({
      name, category, unit, minLevel, note, createdBy: session.username,
    });
    return NextResponse.json(
      { ...item, categoryLabel: itemCategoryLabel(item.category) },
      { status: 201 },
    );
  } catch {
    return NextResponse.json({ message: "تعذّر إنشاء البند. أعد المحاولة." }, { status: 500 });
  }
}
