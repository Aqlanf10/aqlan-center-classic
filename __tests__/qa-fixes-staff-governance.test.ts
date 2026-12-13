import { describe, expect, it } from "vitest";
import {
  buildStaffConflictDiff,
  normalizeStaffDirectoryResponse,
  normalizeStaffTargetResponse,
} from "@/lib/staff-governance-helpers";
import type { StaffCapability } from "@/lib/staff-capability-catalogue";

describe("NEW-03: StaffGovernanceWorkspace safe legacy & canonical normalization", () => {
  it("normalizes legacy { actor, staff } response without crashing", () => {
    const result = normalizeStaffDirectoryResponse({
      actor: {
        userId: 1,
        isOwner: true,
        effective: { "staff.permissions.edit": true, "audit.view": true, "settings.view": true },
      },
      staff: [
        { userId: 1, username: "owner", displayName: "المالك", role: "admin", isActive: true, clinicianPartyId: null },
        { userId: 2, username: "doc_sara", displayName: "د. سارة", role: "doctor", isActive: true, clinicianPartyId: 11 },
      ],
    });
    expect(result.mode).toBe("legacy");
    expect(result.rows).toHaveLength(2);
    expect(result.rows[1]).toMatchObject({ id: 2, username: "doc_sara", displayName: "د. سارة", clinicianPartyId: 11 });
    expect(result.actorCanEdit).toBe(true);
    expect(result.actorIsOwner).toBe(true);
  });

  it("normalizes canonical { rows, nextAfterUserId } and degrades gracefully on malformed responses", () => {
    const canonical = normalizeStaffDirectoryResponse({
      rows: [{ id: 5, username: "cashier1", role: "cashier", isActive: true, clinicianPartyId: null }],
      nextAfterUserId: 10,
    });
    expect(canonical.mode).toBe("canonical");
    expect(canonical.rows).toHaveLength(1);
    expect(canonical.nextAfterUserId).toBe(10);

    const broken = normalizeStaffDirectoryResponse({ unexpected: true });
    expect(broken.rows).toEqual([]);
    expect(broken.nextAfterUserId).toBeNull();
  });

  it("normalizes legacy target response and legacy 409 { current } snapshot cleanly", () => {
    const view = normalizeStaffTargetResponse({
      actor: { userId: 1, isOwner: true, effective: { "staff.permissions.edit": true } },
      target: {
        userId: 3,
        username: "rec1",
        displayName: "استقبال تجريبي",
        role: "reception",
        isOwner: false,
        version: 4,
        clinicianPartyId: null,
        patientScope: "all",
        appointmentScope: "all",
        effective: { "appointments.create": true, "patients.create": true },
      },
    });
    expect(view).not.toBeNull();
    expect(view?.transportMode).toBe("legacy");
    expect(view?.revision).toBe(4);
    expect(view?.editable).toBe(true);
    expect(view?.grants).toContain("appointments.create");
  });
});

describe("QA-23: HTTP 409 conflict diff preserves unsaved local edits", () => {
  it("computes server-side changes since open AND preserved local edits relative to server latest", () => {
    const openedBase = {
      revision: 2,
      grants: ["appointments.create"] as StaffCapability[],
      patientScope: "none" as const,
      appointmentScope: "all" as const,
    };
    const serverLatest = {
      revision: 3,
      grants: ["appointments.create", "patients.create"] as StaffCapability[],
      patientScope: "all" as const,
      appointmentScope: "all" as const,
    };
    const localDraft = {
      grants: new Set<StaffCapability>(["appointments.create", "tasks.use"]),
      patientScope: "none" as const,
      appointmentScope: "own" as const,
    };

    const diff = buildStaffConflictDiff(openedBase, serverLatest, localDraft);
    expect(diff.baseRevision).toBe(2);
    expect(diff.serverRevision).toBe(3);
    expect(diff.serverAddedSinceOpen).toEqual(["patients.create"]);
    expect(diff.serverRemovedSinceOpen).toEqual([]);
    expect(diff.serverChangedPatientScope).toBe(true);
    expect(diff.localAddedVsServer).toEqual(["tasks.use"]);
    expect(diff.localRemovedVsServer).toEqual(["patients.create"]);
    expect(diff.localPatientScopeDiffers).toBe(true);
    expect(diff.localAppointmentScopeDiffers).toBe(true);
  });
});
