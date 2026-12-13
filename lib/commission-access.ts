import { findUserByUsername } from "@/lib/db";
import { canDoctorViewClinicRevenue } from "@/lib/doctor-permissions";
import { canViewFinancialReports } from "@/lib/roles";
import type { SessionPayload } from "@/lib/auth";
import { resolveLiveStaffAccess, type LiveStaffAccessSnapshot } from "@/lib/staff-access-server";

/**
 * (COMM-DETAIL-1) من يرى العمولات وتفصيلها — يقرأ الصلاحيات الحية من قاعدة البيانات:
 * - finance.commissions.view_all -> يرى عمولات جميع الأطباء.
 * - finance.commissions.view_own -> يرى عمولاته الشخصية فقط عند ارتباط الحساب بجهة طبيب نشطة (clinicianPartyId).
 * - غيرهم -> ممنوع (403).
 */
export type CommissionViewer =
  | { kind: "all" }
  | { kind: "own"; partyId: number | null }
  | { kind: "denied"; status: 403; message: string };

export async function resolveCommissionViewer(session: SessionPayload): Promise<CommissionViewer> {
  let liveResolved = false;
  let liveAccess: LiveStaffAccessSnapshot | null = null;
  try {
    liveAccess = await resolveLiveStaffAccess(session);
    liveResolved = true;
  } catch {
    liveResolved = false;
  }

  if (liveResolved) {
    if (!liveAccess || !liveAccess.isActive) {
      return { kind: "denied", status: 403, message: "غير مصرح لك بالاطلاع على العمولات والمستحقات." };
    }
    if (liveAccess.isOwner || liveAccess.effective["finance.commissions.view_all"]) {
      return { kind: "all" };
    }
    if (liveAccess.effective["finance.commissions.view_own"]) {
      if (liveAccess.clinicianPartyId === null) {
        return { kind: "denied", status: 403, message: "عرض عمولاتك الشخصية يتطلب ربط حسابك بجهة طبيب نشطة." };
      }
      return { kind: "own", partyId: liveAccess.clinicianPartyId };
    }
    return { kind: "denied", status: 403, message: "غير مصرح لك بالاطلاع على العمولات والمستحقات." };
  }

  if (canViewFinancialReports(session.role)) return { kind: "all" };
  if (session.role !== "doctor") {
    return { kind: "denied", status: 403, message: "تقرير العمولات للمدير أو الطبيب المصرح له." };
  }
  const user = await findUserByUsername(session.username).catch(() => null);
  if (!user?.permissions?.canViewOwnCommissions) {
    return { kind: "denied", status: 403, message: "غير مصرح لك بالاطلاع على العمولات والمستحقات." };
  }
  if (canDoctorViewClinicRevenue(user.permissions, session.role) || Boolean(user.permissions?.canViewOtherDoctorsAccounts)) {
    return { kind: "all" };
  }
  const partyId = user.partyId ?? (typeof session.partyId === "number" ? session.partyId : null);
  return { kind: "own", partyId };
}
