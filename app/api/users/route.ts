import { legacySessionEvidence } from "@/lib/auth";
import { NextResponse } from "next/server";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { createStaffUser, ensureSchema, findUserByUsername, getPool, listUsers, recordAudit } from "@/lib/db";
import { loadDoctorEffectiveCommissionPoliciesWith } from "@/lib/doctor-commission-policy-view";
import { loadOpenUserAccessSuspensionsWith } from "@/lib/staff-lifecycle";
import { hashPassword } from "@/lib/auth";
import { isAdmin, isRole } from "@/lib/roles";
import { requireSession } from "@/lib/session";
import {
  authorizeUserAccountMutation,
  listAllStaffAccessSnapshots,
  resolveLiveStaffAccess,
} from "@/lib/staff-access-server";
import type { DoctorPermissions, DoctorCommissionConfig } from "@/lib/doctor-permissions";
import { validateDoctorCommissionConfigInput } from "@/lib/doctor-permissions";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { NO_STORE } from "@/lib/canonical-patient-http";
import { canonicalUsersGet, canonicalUsersPost } from "@/lib/canonical-settings-users";

export const dynamic = "force-dynamic";

const denied = () =>
  NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
const forbidden = () =>
  NextResponse.json({ message: "إدارة المستخدمين للمدير وحده." }, { status: 403 });

export async function GET() {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind === "canonical") {
    return canonicalUsersGet(selected.handle);
  }
  const session = await requireSession();
  if (!session) return denied();
  const actor = await resolveLiveStaffAccess(session);
  if (!actor || (!actor.isOwner && !isAdmin(session.role) && !actor.effective["staff.view"])) {
    return forbidden();
  }
  if (!actor.isOwner && !actor.effective["staff.view"]) return forbidden();
  try {
    await ensureSchema();
    const pool = getPool();
    const [users, accessList, policies, suspensions, staffLinksRes] = await Promise.all([
      listUsers(),
      listAllStaffAccessSnapshots(),
      loadDoctorEffectiveCommissionPoliciesWith(pool),
      loadOpenUserAccessSuspensionsWith(pool),
      pool.query<{ user_id: number; staff_id: number }>(
        `SELECT user_id, id AS staff_id FROM hr_staff WHERE user_id IS NOT NULL
         UNION
         SELECT user_id, staff_id FROM hr_staff_account_links WHERE closed_at IS NULL`,
      ),
    ]);
    const accessById = new Map(accessList.map((entry) => [entry.userId, entry]));
    const staffByUserId = new Map<number, number>();
    for (const r of staffLinksRes.rows) {
      staffByUserId.set(Number(r.user_id), Number(r.staff_id));
    }
    return NextResponse.json(
      users.map((user) => {
        const access = accessById.get(user.id);
        return {
          ...user,
          isOwner: access?.isOwner ?? false,
          permissionVersion: access?.version ?? 1,
          hasCustomOverrides: access?.hasCustomOverrides ?? false,
          hrStaffId: staffByUserId.get(user.id) ?? null,
          accessSuspension: suspensions.get(user.id) ?? null,
          effectiveCommissionPolicy:
            user.partyId !== null && user.partyId !== undefined
              ? policies.get(user.partyId) ?? null
              : null,
        };
      }),
    );
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل المستخدمين." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind === "canonical") {
    return canonicalUsersPost(request, selected.handle);
  }
  const session = await requireSession();
  if (!session) return denied();

  let body: unknown;
  try { body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }
  const source = (body ?? {}) as Record<string, unknown>;

  const authCheck = await authorizeUserAccountMutation({
    actorSession: session,
    isCreatingAccount: true,
    nextRole: typeof source.role === "string" ? source.role : undefined,
  });
  if (!authCheck.ok) {
    return NextResponse.json({ message: authCheck.message }, { status: authCheck.status });
  }

  const username = typeof source.username === "string" ? source.username.trim() : "";
  // اسم الدخول بلا مسافات ولا حروف عربية: يُكتب على لوحة مفاتيح قد تكون بالإنجليزية،
  // ومسافةٌ في آخره خطأٌ لا يراه أحد ويمنع الدخول إلى الأبد.
  if (!/^[A-Za-z0-9._-]{3,32}$/.test(username)) {
    return NextResponse.json(
      { message: "اسم الدخول بالإنجليزية والأرقام فقط، من 3 إلى 32 حرفًا." },
      { status: 400 },
    );
  }
  const displayName = typeof source.displayName === "string" ? source.displayName.trim() : "";
  if (!displayName || displayName.length > 80) {
    return NextResponse.json({ message: "اكتب الاسم الظاهر." }, { status: 400 });
  }
  const password = typeof source.password === "string" ? source.password : "";
  if (password.length < 8) {
    return NextResponse.json({ message: "كلمة المرور يجب ألا تقل عن 8 أحرف." }, { status: 400 });
  }
  if (!isRole(source.role)) {
    return NextResponse.json({ message: "اختر الدور." }, { status: 400 });
  }

  /* التخصص والفرع والصلاحيات والعمولة (صلاحيات الوكيل المساعد) — اختيارية.
     الصلاحيات المرسلة تُخزّن كما جاءت من المدير؛ والخادم يدمجها بالقيم
     الافتراضية الآمنة عند القراءة، فحقلٌ ناقص لا يفتح ما أُغلق. */
  const specialty = typeof source.specialty === "string" ? source.specialty.trim() : undefined;
  const branch = typeof source.branch === "string" ? source.branch.trim() : undefined;
  const permissions = (source.permissions && typeof source.permissions === "object")
    ? (source.permissions as DoctorPermissions)
    : undefined;
  /* (P0-1) إعداد العمولة يُتحقَّق منه قبل الحفظ: نسبةٌ خارج المدى تُرفض برسالة،
     لا تُستبدل بالافتراضي بصمت. */
  let commissionConfig: DoctorCommissionConfig | undefined;
  if (source.commissionConfig !== undefined && source.commissionConfig !== null) {
    const checked = validateDoctorCommissionConfigInput(source.commissionConfig);
    if (!checked.ok) return NextResponse.json({ message: checked.message }, { status: 400 });
    commissionConfig = checked.value;
  }

  try {
    if (await findUserByUsername(username)) {
      return NextResponse.json({ message: "اسم الدخول مستخدم بالفعل." }, { status: 409 });
    }
    const evidence = legacySessionEvidence(session);
    if (!evidence) return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
    const explicitPartyId =
      typeof source.partyId === "number" && Number.isSafeInteger(source.partyId) && source.partyId > 0
        ? source.partyId
        : null;
    const created = await createStaffUser({
      username, displayName, role: source.role,
      passwordHash: await hashPassword(password),
      partyId: explicitPartyId,
      createNewParty: source.createNewParty === false ? false : undefined,
      specialty, branch, permissions, commissionConfig,
    }, { actor: session.username, actorRole: session.role, reason: "إنشاء مستخدم" }, { evidence, studio: true });
    await recordAudit({
      action: "user.create", entity: "user", entityId: created.id,
      entityLabel: created.username,
      details: {
        الدور: created.role, الاسم: created.displayName,
        ...(specialty ? { التخصص: specialty } : {}),
        ...(permissions ? { الصلاحيات: "مخصّصة" } : {}),
        ...(commissionConfig ? { العمولة: "مخصّصة" } : {}),
      },
      actor: session.username, actorRole: session.role,
    });
    return NextResponse.json({
      id: created.id, username: created.username,
      displayName: created.displayName, role: created.role, isActive: created.isActive,
    }, { status: 201 });
  } catch {
    return NextResponse.json({ message: "تعذّر إنشاء المستخدم." }, { status: 500 });
  }
}
