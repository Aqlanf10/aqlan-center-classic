import type { LiveStaffAccessSnapshot } from "./staff-access-server";

export type AppointmentDoctorFilter = "all" | "none" | number;

/** A live Studio appointment scope is independent of access to the patient's clinical file. */
export function studioAppointmentDoctorFilter(access: LiveStaffAccessSnapshot): AppointmentDoctorFilter {
  if (!access.isActive) return "none";
  if (access.isOwner) return "all";
  if (!access.effective["appointments.view"] || access.appointmentScope === "none") return "none";
  if (access.appointmentScope === "all") return "all";
  return access.clinicianPartyId ?? "none";
}
