import { doctorOwnsPatient, findUserByUsername, patientHasVisitToday, type DbClient } from "./db";
import type { SessionPayload } from "./auth";
import type { DoctorPermissions } from "./doctor-permissions";
import { resolveLiveStaffAccess, type LiveStaffAccessSnapshot } from "./staff-access-server";
import type { StaffModuleCapability } from "./studio-staff-modules";

const LEGACY_PERMISSION_TO_CAPABILITY: Partial<Record<keyof DoctorPermissions, StaffModuleCapability>> = {
  canAddPatient: "patients.create",
  canEditPatient: "patients.edit",
  canDeletePatient: "patients.archive",
  canViewPlans: "clinical.plans.view",
  canEditPlans: "clinical.plans.edit",
  canViewXrays: "patients.documents.view",
  canUploadXrays: "patients.documents.upload",
  canOverrideCapacity: "appointments.override_capacity",
  canViewPatientPayments: "finance.patient_balance.view",
  canViewExpenses: "finance.expenses.view",
  canViewOwnCommissions: "finance.commissions.view_own",
  canViewClinicRevenue: "finance.clinic_totals.view",
  canViewClinicFinance: "finance.clinic_totals.view",
  canViewAdminReports: "reports.financial.view",
  canViewClinicProfits: "reports.financial.view",
  canViewOtherDoctorsAccounts: "finance.commissions.view_all",
};

/** حارس مشترك للبيانات الطبية والطباعة؛ فشل القراءة أو غياب الربط لا يفتح ملفًا. */
export async function canAccessPatient(
  session: SessionPayload,
  patientId: number,
  permission?: keyof DoctorPermissions,
  client?: DbClient,
  ownershipLockMode?: "nowait",
): Promise<boolean> {
  if (client && session.expiresAt < Date.now()) return false;

  // Live DB enforcement (with isolated unit-test fallback only when pool is unconfigured/unmocked).
  let liveResolved = false;
  let liveAccess: LiveStaffAccessSnapshot | null = null;
  try {
    liveAccess = await resolveLiveStaffAccess(session, client);
    liveResolved = true;
  } catch {
    if (!process.env.VITEST) return false;
    liveResolved = false;
  }

  if (liveResolved) {
    if (!liveAccess || !liveAccess.isActive) return false;
    if (liveAccess.isOwner) return true;
    const mappedCap = permission ? LEGACY_PERMISSION_TO_CAPABILITY[permission] : undefined;
    if (mappedCap && !liveAccess.effective[mappedCap]) return false;
    if (liveAccess.patientScope === "none") return false;
    if (liveAccess.patientScope === "all") return true;
    // patientScope === "own"
    if (liveAccess.role === "assistant") {
      if (permission && !mappedCap) return false;
      const allowed = await (client ? patientHasVisitToday(patientId, client) : patientHasVisitToday(patientId)).catch(() => false);
      return allowed && (!client || session.expiresAt >= Date.now());
    }
    const targetDoctorPartyId =
      liveAccess.clinicianPartyId ??
      (client && !liveAccess.hasCustomOverrides && liveAccess.clinicianLinkState === "inactive-doctor-party"
        ? liveAccess.partyId
        : null);
    if (!targetDoctorPartyId) return false;
    try {
      const allowed = await (client
        ? (ownershipLockMode
            ? doctorOwnsPatient(targetDoctorPartyId, patientId, client, ownershipLockMode)
            : doctorOwnsPatient(targetDoctorPartyId, patientId, client))
        : doctorOwnsPatient(targetDoctorPartyId, patientId));
      return allowed && (!client || session.expiresAt >= Date.now());
    } catch (error) {
      if (ownershipLockMode === "nowait" && (error as { code?: string }).code === "55P03") throw error;
      return false;
    }
  }

  if (session.role === "admin") return true;
  if (session.role === "reception") return permission !== "canViewXrays" && permission !== "canUploadXrays";
  /* (P0-F) المساعد السريري: مرضى زيارات اليوم وحدهم — وبلا صلاحيات طبيبٍ إضافية (مدفوعات، أشعة…). */
  if (session.role === "assistant") {
    if (permission) return false;
    const allowed = await (client ? patientHasVisitToday(patientId, client) : patientHasVisitToday(patientId)).catch(() => false);
    return allowed && (!client || session.expiresAt >= Date.now());
  }
  if (session.role !== "doctor") return false;
  try {
    const user = client ? await findUserByUsername(session.username, client) : await findUserByUsername(session.username);
    if (!user || !user.isActive || (client && session.expiresAt < Date.now())) return false;
    if (permission && user.permissions?.[permission] !== true) return false;
    if (user.permissions?.canViewAllPatients) return true;
    if (!user.partyId) return false;
    const allowed = await (client ? (ownershipLockMode ? doctorOwnsPatient(user.partyId, patientId, client, ownershipLockMode) : doctorOwnsPatient(user.partyId, patientId, client)) : doctorOwnsPatient(user.partyId, patientId));
    return allowed && (!client || session.expiresAt >= Date.now());
  } catch (error) {
    // A composed writer may already hold another planned row. Its ownership
    // witnesses must fail closed without waiting in the opposite row order.
    if (ownershipLockMode === "nowait" && (error as { code?: string }).code === "55P03") throw error;
    return false;
  }
}

/**
 * (PAT-4) من يرى مال مريضٍ بعينه — القاعدة نفسها التي يحرس بها `/api/patients/[id]/ledger` كشف
 * الحساب: من يقرأ المال (المدير والاستقبال والكاشير والمحاسب)، والطبيب بصلاحية «مدفوعات مرضاي»
 * وحدها ومع عزله (مرضاه فقط).
 */
export async function canViewPatientMoney(session: SessionPayload, patientId: number): Promise<boolean> {
  try {
    const liveAccess = await resolveLiveStaffAccess(session);
    if (!liveAccess || !liveAccess.effective["finance.patient_balance.view"]) return false;
    if (liveAccess.patientScope === "own") return canAccessPatient(session, patientId, "canViewPatientPayments");
    return liveAccess.patientScope === "all";
  } catch {
    return false;
  }
}
