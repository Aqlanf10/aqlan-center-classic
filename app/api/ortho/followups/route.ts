import { NextResponse } from "next/server";
import {
  CLINIC_TIME_ZONE, doctorOwnedPatientIds, findUserByUsername, orthoFollowupBoard,
} from "@/lib/db";
import { classifyFollowups, groupByBucket, BUCKET_ORDER } from "@/lib/ortho-followup";
import { clinicDateString } from "@/lib/schedule";
import { requireSession } from "@/lib/session";
import { resolveSessionOrthoPermissions } from "@/lib/ortho-privacy-db";

import { selectRequestStaffEnvelope } from "@/lib/staff-session-admission";
import { canonicalPatientReadFailure, NO_STORE } from "@/lib/canonical-patient-http";
import { CanonicalPatientReadRefusal } from "@/lib/canonical-patient-reads";
import { CanonicalOrthoFollowupRefusal, readCanonicalOrthoFollowups } from "@/lib/canonical-ortho-followups";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401, headers: NO_STORE });
  if (selected.kind === "canonical") {
    try {
      if ([...new URL(request.url).searchParams.keys()].length) throw new CanonicalPatientReadRefusal("invalid_patient_query", "لا يدعم هذا العرض توسيع النطاق من الرابط.");
      return NextResponse.json(await readCanonicalOrthoFollowups(selected.handle), { headers: NO_STORE });
    } catch (error) {
      if (error instanceof CanonicalOrthoFollowupRefusal) return NextResponse.json({ code: error.code, message: error.message }, { status: 409, headers: NO_STORE });
      return canonicalPatientReadFailure(error, "تعذّر تحميل لوحة متابعة التقويم.");
    }
  }
  const session = await requireSession();
  if (!session) {
    return NextResponse.json({ message: "انتهت الجلسة. سجّل الدخول من جديد." }, { status: 401 });
  }
  if (session.role !== "reception") {
    const orthoPerms = await resolveSessionOrthoPermissions(session, { tab: "dashboard" });
    if (
      !orthoPerms.isOwner &&
      (!orthoPerms.permissions["ortho.module.access"] || !orthoPerms.permissions["ortho.tab.dashboard"])
    ) {
      return NextResponse.json({ message: "غير مصرّح بالوصول للوحة متابعة التقويم." }, { status: 403 });
    }
  }
  const today = clinicDateString(new Date(), CLINIC_TIME_ZONE);
  try {
    let board = await orthoFollowupBoard(today);

    if (session.role === "doctor" && typeof session.partyId === "number" && session.partyId) {
      const user = await findUserByUsername(session.username).catch(() => null);
      if (!user?.permissions?.canViewAllPatients) {
        const candidateIds = Array.from(new Set(board.map((row) => row.patientId)));
        const owned = await doctorOwnedPatientIds(session.partyId, candidateIds)
          .catch(() => new Set<number>());
        board = board.filter((row) => owned.has(row.patientId));
      }
    }

    const classified = classifyFollowups({ cases: board, today });
    const rows = session.role === "reception"
      ? classified.map((r) => ({ ...r, phase: "" as typeof r.phase, upperWire: null, lowerWire: null }))
      : classified;
    const groups = groupByBucket(rows);
    const buckets = BUCKET_ORDER.map((bucket) => ({
      bucket,
      count: groups.get(bucket)?.length ?? 0,
      rows: groups.get(bucket) ?? [],
    }));
    return NextResponse.json(
      { today, buckets },
      session.role === "reception" ? { headers: { "Cache-Control": "private, no-store" } } : undefined,
    );
  } catch {
    return NextResponse.json({ message: "تعذّر تحميل لوحة متابعة التقويم." }, { status: 500 });
  }
}
