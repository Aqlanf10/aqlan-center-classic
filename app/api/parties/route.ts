import { NextResponse } from "next/server";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { createParty, ensureSchema, getPool, listParties, recordAudit } from "@/lib/db";
import { PARTY_AUDIT_FIELDS, auditSnapshot } from "@/lib/audit-diff";
import { isPartyKind } from "@/lib/expenses";
import { isAdmin } from "@/lib/roles";
import { requireSession } from "@/lib/session";
import { canonicalFinanceRoute } from "@/lib/canonical-finance-http";
import {
  commandCanonicalExternalPartyCreate,
  readCanonicalParties,
} from "@/lib/canonical-finance-operations";
import {
  loadDoctorEffectiveCommissionPoliciesWith,
  type DoctorEffectiveCommissionPolicyView,
} from "@/lib/doctor-commission-policy-view";

export const dynamic = "force-dynamic";

const denied = () =>
  NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });

export async function GET(request: Request) {
  const canonical = await canonicalFinanceRoute(
    null,
    (handle) => readCanonicalParties(handle, new URL(request.url).searchParams),
    "تعذّر تحميل الجهات.",
  );
  if (canonical) return canonical;
  const session = await requireSession();
  if (!session) return denied();
  const kind = new URL(request.url).searchParams.get("kind");
  try {
    await ensureSchema();
    const validKind = isPartyKind(kind) ? kind : undefined;
    const parties = await listParties(validKind);
    if (session.role === "reception") {
      return NextResponse.json(
        parties.map(({ id, name, kind: partyKind, isActive }) => ({
          id,
          name,
          kind: partyKind,
          isActive,
        })),
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }
    const policies =
      validKind && validKind !== "doctor"
        ? new Map<number, DoctorEffectiveCommissionPolicyView>()
        : await loadDoctorEffectiveCommissionPoliciesWith(getPool());

    if (!isAdmin(session.role)) {
      return NextResponse.json(
        parties.map((p) => {
          if (p.kind === "doctor" && p.id !== session.partyId) {
            return { ...p, commissionPercent: 0 };
          }
          if (p.kind === "doctor") {
            return { ...p, effectiveCommissionPolicy: policies.get(p.id) ?? null };
          }
          return p;
        }),
      );
    }
    return NextResponse.json(
      parties.map((p) =>
        p.kind === "doctor"
          ? { ...p, effectiveCommissionPolicy: policies.get(p.id) ?? null }
          : p,
      ),
    );
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل الجهات." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const canonical = await canonicalFinanceRoute(
    request,
    (handle, body) => commandCanonicalExternalPartyCreate(handle, body),
    "تعذّر حفظ الجهة.",
    201,
  );
  if (canonical) return canonical;
  const session = await requireSession();
  if (!session) return denied();
  // نسبة العمولة تحكم ما يُصرف للأطباء شهريًا، فإنشاء الجهات وتعديلها للمدير وحده.
  if (!isAdmin(session.role)) {
    return NextResponse.json({ message: "إدارة الجهات للمدير وحده." }, { status: 403 });
  }

  let body: unknown;
  try {
    body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }
  const source = (body ?? {}) as Record<string, unknown>;

  const name = typeof source.name === "string" ? source.name.trim() : "";
  if (!name || name.length > 120) {
    return NextResponse.json({ message: "اكتب اسم الجهة." }, { status: 400 });
  }
  if (!isPartyKind(source.kind)) {
    return NextResponse.json({ message: "اختر نوع الجهة." }, { status: 400 });
  }
  if (source.kind === "doctor" || source.kind === "employee") {
    return NextResponse.json(
      {
        code: "internal_party_requires_hr_onboarding",
        message:
          "إضافة طبيب أو موظف داخلي تتم عبر المسار الموحّد في الموارد البشرية (/hr?tab=staff&onboarding=1) لمنع تكرار الجهات وفقدان الربط.",
        redirectHref: "/hr?tab=staff&onboarding=1",
      },
      { status: 409 },
    );
  }

  const percentRaw = Number(
    String(source.commissionPercent ?? 0).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)),
  );
  if (!Number.isFinite(percentRaw) || percentRaw < 0 || percentRaw > 100) {
    return NextResponse.json({ message: "النسبة بين 0 و100." }, { status: 400 });
  }

  const phone =
    typeof source.phone === "string" && source.phone.trim()
      ? source.phone.trim().slice(0, 40)
      : null;
  const note =
    typeof source.note === "string" && source.note.trim()
      ? source.note.trim().slice(0, 300)
      : null;

  try {
    const party = await createParty(
      { name, kind: source.kind, phone, commissionPercent: percentRaw, note },
      { actor: session.username, actorRole: session.role, reason: "إنشاء جهة" },
    );
    await recordAudit({
      action: "party.create",
      entity: "party",
      entityId: party.id,
      entityLabel: party.name,
      details: auditSnapshot(party as unknown as Record<string, unknown>, PARTY_AUDIT_FIELDS),
      actor: session.username,
      actorRole: session.role,
    });
    return NextResponse.json(party, { status: 201 });
  } catch {
    return NextResponse.json({ message: "تعذّر حفظ الجهة." }, { status: 500 });
  }
}
