import { legacySessionEvidence } from "@/lib/auth";
import { NextResponse } from "next/server";
import { JSON_BODY_LIMIT_BYTES } from "@/lib/security-limits";
import { bodyErrorResponse, readJsonBody } from "@/lib/http-body";
import { countActiveAdmins, linkUserDoctor, listUsers, recordAudit, updateUser } from "@/lib/db";
import { hashPassword } from "@/lib/auth";
import { isAdmin, isRole } from "@/lib/roles";
import { requireSession } from "@/lib/session";
import { authorizeUserAccountMutation } from "@/lib/staff-access-server";
import type { DoctorPermissions, DoctorCommissionConfig } from "@/lib/doctor-permissions";
import { validateDoctorCommissionConfigInput } from "@/lib/doctor-permissions";
import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { NO_STORE } from "@/lib/canonical-patient-http";
import { canonicalUsersIdPatch } from "@/lib/canonical-settings-users";

export const dynamic = "force-dynamic";

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind === "canonical") {
    return canonicalUsersIdPatch(request, (await context.params).id, selected.handle);
  }
  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
  }

  const { id: rawId } = await context.params;
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ message: "رقم المستخدم غير صالح." }, { status: 400 });
  }

  let body: unknown;
  try { body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES); } catch (error) { const bounded = bodyErrorResponse(error); if (bounded) return bounded;
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400 });
  }
  const source = (body ?? {}) as Record<string, unknown>;

  /*
   * ربط حساب الطبيب بجهته (§٣٥/٣٧): به يعرف الخادم مرضى هذا الحساب فيحجب ما ليس
   * لهم. والفكّ (null) يعيده إلى السلوك القديم — يرى الكل — حتى يُربط من جديد.
   */
  if (source.action === "link_doctor") {
    const linkAuth = await authorizeUserAccountMutation({
      actorSession: session,
      targetUserId: id,
      isChangingClinicianLink: true,
    });
    if (!linkAuth.ok) {
      return NextResponse.json({ message: linkAuth.message }, { status: linkAuth.status });
    }
    const rawParty = Number(source.partyId);
    const partyId = Number.isInteger(rawParty) && rawParty > 0 ? rawParty : null;
    const evidence = legacySessionEvidence(session);
    if (!evidence) return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
    const updated = await linkUserDoctor(id, partyId, {
      actor: session.username, actorRole: session.role, reason: "ربط حساب الطبيب بجهته",
    }, { evidence, studio: true });
    if (!updated) {
      return NextResponse.json(
        { message: "الجهة ليست طبيبًا فاعلًا، أو المستخدم غير موجود." },
        { status: 404 },
      );
    }
    await recordAudit({
      action: "user.update", entity: "user", entityId: id,
      entityLabel: updated.username,
      details: { الربط: partyId ? `طبيب رقم ${partyId}` : "فكّ الربط" },
      actor: session.username, actorRole: session.role,
    });
    return NextResponse.json(updated);
  }

  const mutationAuth = await authorizeUserAccountMutation({
    actorSession: session,
    targetUserId: id,
    nextRole: typeof source.role === "string" ? source.role : undefined,
    isDeactivating: typeof source.isActive === "boolean" && source.isActive === false,
    isResettingPassword: typeof source.password === "string" && source.password.length > 0,
  });
  if (!mutationAuth.ok) {
    return NextResponse.json({ message: mutationAuth.message }, { status: mutationAuth.status });
  }
  if (!mutationAuth.actor.isOwner && !isAdmin(session.role) && !mutationAuth.actor.effective["staff.profile.edit"] && !mutationAuth.actor.effective["staff.accounts.disable"]) {
    return NextResponse.json({ message: "إدارة المستخدمين للمدير وحده." }, { status: 403 });
  }

  const patch: {
    displayName?: string; role?: string; isActive?: boolean; passwordHash?: string;
    specialty?: string; branch?: string;
    permissions?: DoctorPermissions; commissionConfig?: DoctorCommissionConfig;
    clearCommissionConfig?: boolean;
  } = {};

  if (typeof source.displayName === "string") {
    const displayName = source.displayName.trim();
    if (!displayName || displayName.length > 80) {
      return NextResponse.json({ message: "اكتب الاسم الظاهر." }, { status: 400 });
    }
    patch.displayName = displayName;
  }
  if (source.role !== undefined) {
    if (!isRole(source.role)) return NextResponse.json({ message: "دور غير معروف." }, { status: 400 });
    patch.role = source.role;
  }
  if (typeof source.isActive === "boolean") patch.isActive = source.isActive;
  if (typeof source.password === "string" && source.password) {
    if (source.password.length < 8) {
      return NextResponse.json({ message: "كلمة المرور يجب ألا تقل عن 8 أحرف." }, { status: 400 });
    }
    patch.passwordHash = await hashPassword(source.password);
  }

  /* التخصص والفرع والصلاحيات والعمولة (صلاحيات الوكيل المساعد). */
  if (typeof source.specialty === "string") patch.specialty = source.specialty.trim();
  if (typeof source.branch === "string") patch.branch = source.branch.trim();
  if (source.permissions && typeof source.permissions === "object") {
    patch.permissions = source.permissions as DoctorPermissions;
  }
  /* (P0-1) الإعداد المتقدّم يُتحقَّق منه صارمًا؛ و`null` يزيله فيعود الطبيب إلى
     نسبة جهته — والحالتان مستقبليتان من لحظة الحفظ ومدقَّقتان قبل/بعد. */
  if (source.commissionConfig === null) {
    patch.clearCommissionConfig = true;
  } else if (source.commissionConfig !== undefined) {
    const checked = validateDoctorCommissionConfigInput(source.commissionConfig);
    if (!checked.ok) return NextResponse.json({ message: checked.message }, { status: 400 });
    patch.commissionConfig = checked.value;
  }
  const commissionReason = typeof source.reason === "string" && source.reason.trim()
    ? source.reason.trim().slice(0, 300) : null;

  if (Object.keys(patch).length === 0) {
    return NextResponse.json({ message: "لا يوجد ما يُحدَّث." }, { status: 400 });
  }

  try {
    // آخر مدير فاعل لا يُوقَف ولا يُنزَّل دوره: عيادة بلا مدير لا يستطيع أحد فيها
    // فتح الإعدادات ولا إعادة تعيين مدير — لأن ذلك نفسه يحتاج مديرًا.
    const droppingAdmin = patch.isActive === false || (patch.role !== undefined && patch.role !== "admin");
    if (droppingAdmin) {
      const users = await listUsers();
      const target = users.find((user) => user.id === id);
      if (target?.role === "admin" && target.isActive && (await countActiveAdmins()) <= 1) {
        return NextResponse.json(
          { message: "لا يمكن إيقاف آخر مدير أو تغيير دوره. عيّن مديرًا آخر أولًا." },
          { status: 409 },
        );
      }
    }

    const previous = patch.commissionConfig || patch.clearCommissionConfig
      ? (await listUsers()).find((user) => user.id === id) ?? null
      : null;
    const evidence = legacySessionEvidence(session);
    if (!evidence) return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
    const updated = await updateUser(id, patch, {
      actor: session.username, actorRole: session.role, reason: commissionReason,
    }, { evidence, studio: true });
    if (!updated) return NextResponse.json({ message: "المستخدم غير موجود." }, { status: 404 });

    /* تعديل الصلاحيات أو العمولة يُدوَّن بتدقيقٍ خاص به (صلاحيات الوكيل المساعد):
       من فتح المالية المخفية لطبيبٍ أو غيّر نسبته يترك أثرًا باسمه وتاريخه. */
    if (patch.permissions) {
      await recordAudit({
        action: updated.role === "cashier" || updated.role === "accountant"
          ? "user.finance-permissions.update" : "doctor.permissions.update", entity: "user", entityId: id,
        entityLabel: updated.username,
        details: updated.role === "cashier" || updated.role === "accountant"
          ? { المستخدم: updated.displayName, الصلاحيات: "تعديل تفصيلي" }
          : { الطبيب: updated.displayName, الصلاحيات: "تعديل تفصيلي" },
        actor: session.username, actorRole: session.role,
      }).catch(() => {});
    }
    /* (P0-1) حسابٌ مربوط بجهة طبيب: التغيير المالي دُوِّن داخل updateUser على
       الجهة (قبل/بعد/السريان). حسابٌ بلا جهة لا أثر مالي له بعد — يُدوَّن هنا على
       المستخدم بقيمته قبل وبعد، فيُعرف ما سيسري إن رُبط. */
    if ((patch.commissionConfig || patch.clearCommissionConfig) && !updated.partyId) {
      await recordAudit({
        action: "doctor.commission.update", entity: "user", entityId: id,
        entityLabel: updated.username,
        details: {
          الطبيب: updated.displayName,
          قبل_القيمة: previous?.commissionConfig ?? null,
          بعد_القيمة: patch.clearCommissionConfig ? null : patch.commissionConfig,
          ملاحظة: "حسابٌ بلا جهة طبيب — لا أثر على العمولات حتى يُربط، ويسري من لحظة الربط",
          السبب: commissionReason,
        },
        actor: session.username, actorRole: session.role,
      }).catch(() => {});
    }
    return NextResponse.json(updated);
  } catch {
    return NextResponse.json({ message: "تعذّر حفظ التعديل." }, { status: 500 });
  }
}
