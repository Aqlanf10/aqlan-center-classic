export type LabPieceLocation =
  | "clinic_prep"
  | "in_transit_to_lab"
  | "at_lab"
  | "in_transit_to_clinic"
  | "clinic_drawer"
  | "at_chair"
  | "delivered_to_patient"
  | "cancelled";

export type LabCustodyStageCode =
  | "clinic_dispatch"
  | "lab_receive"
  | "try_in_dispatch"
  | "try_in_receive"
  | "adjustment_dispatch"
  | "adjustment_receive"
  | "final_dispatch"
  | "final_receive"
  | "doctor_close";

export type LabHandoffProofKind =
  | "clinic_user_ack"
  | "courier_paper_signed"
  | "lab_portal_ack"
  | "doctor_clinical_signoff"
  | "not_applicable_mark";

export type LabResponsibilityRole = "custody_nurse" | "coordinator" | "closing_doctor";
export type LabAppointmentPurpose = "try_in" | "final_delivery" | "adjustment_check";
export type LabContactTargetKind = "patient" | "lab";
export type LabContactChannel = "phone_call" | "whatsapp_manual" | "in_person" | "sms_manual";
export type LabContactOutcome =
  | "answered_booked"
  | "answered_needs_followup"
  | "no_answer"
  | "busy_unreachable"
  | "patient_absent_reschedule"
  | "doctor_absent_reschedule"
  | "lab_confirmed_eta"
  | "lab_delayed";

export type LabExceptionCode =
  | "dispatched_unconfirmed_by_lab"
  | "overdue_at_lab"
  | "arrived_without_appointment"
  | "drawer_mismatch"
  | "piece_missing"
  | "patient_absent_needs_reschedule"
  | "doctor_absent_needs_reschedule"
  | "statement_variance"
  | "unassigned_owner";

export type LabAgreementRemakePolicy =
  | "free_if_lab_fault"
  | "shared_50_50"
  | "full_charge_clinic_fault"
  | "warranty_window";

export type LabAgreementCadence = "weekly" | "monthly";

export const LAB_CUSTODY_STAGES: readonly {
  readonly order: number;
  readonly code: LabCustodyStageCode;
  readonly labelAr: string;
  readonly optionalWhenNoTryIn?: boolean;
}[] = Object.freeze([
  { order: 1, code: "clinic_dispatch", labelAr: "1. إرسال العيادة" },
  { order: 2, code: "lab_receive", labelAr: "2. استلام المعمل" },
  { order: 3, code: "try_in_dispatch", labelAr: "3. إرسال التجربة من المعمل", optionalWhenNoTryIn: true },
  { order: 4, code: "try_in_receive", labelAr: "4. استلام التجربة في العيادة", optionalWhenNoTryIn: true },
  { order: 5, code: "adjustment_dispatch", labelAr: "5. إرسال التعديل للمعمل" },
  { order: 6, code: "adjustment_receive", labelAr: "6. استلام التعديل في المعمل" },
  { order: 7, code: "final_dispatch", labelAr: "7. إرسال النهائي من المعمل" },
  { order: 8, code: "final_receive", labelAr: "8. استلام النهائي في العيادة" },
  { order: 9, code: "doctor_close", labelAr: "9. توقيع الطبيب وإغلاق العمل" },
]);

export const LAB_PIECE_LOCATION_LABEL: Record<LabPieceLocation, string> = {
  clinic_prep: "قيد التجهيز في العيادة",
  in_transit_to_lab: "في النقل إلى المعمل",
  at_lab: "عند المعمل",
  in_transit_to_clinic: "في النقل إلى العيادة",
  clinic_drawer: "في درج العيادة",
  at_chair: "على الكرسي السريري",
  delivered_to_patient: "رُكّبت وسُلّمت للمريض",
  cancelled: "ملغى",
};

export const LAB_EXCEPTION_LABEL: Record<LabExceptionCode, string> = {
  dispatched_unconfirmed_by_lab: "خرجت ولم يؤكد المعمل استلامها",
  overdue_at_lab: "متأخر عند المعمل",
  arrived_without_appointment: "وصلت وما لها موعد",
  drawer_mismatch: "فرق في الدرج/الخانة عند المطابقة اليومية",
  piece_missing: "قطعة مفقودة في المطابقة اليومية",
  patient_absent_needs_reschedule: "غياب مريض — يحتاج إعادة جدولة",
  doctor_absent_needs_reschedule: "غياب طبيب — يحتاج إعادة جدولة",
  statement_variance: "فرق مطابقة كشف المعمل",
  unassigned_owner: "طلب مفتوح بلا مسؤول محدّد",
};

export const LAB_NEXT_ACTION_LABEL: Record<string, string> = {
  prepare_dispatch: "استكمال الإرسالية وإرسالها للمعمل",
  confirm_lab_receipt: "تأكيد استلام المعمل أو المندوب",
  await_try_in_or_final: "متابعة التصنيع عند المعمل",
  receive_try_in: "استلام التجربة ووضعها في الدرج",
  book_try_in_appointment: "حجز موعد تجربة مع توفر الطبيب",
  await_try_in_visit: "تنفيذ موعد التجربة وتوثيق قرار الطبيب",
  confirm_adjustment_receipt: "تأكيد استلام التعديل عند المعمل",
  await_final_dispatch: "متابعة شحن النهائي من المعمل",
  receive_final_piece: "استلام النهائي وتحديد الدرج/الخانة",
  book_final_delivery_appointment: "حجز موعد تركيب نهائي مع توفر الطبيب",
  doctor_signoff_close: "توقيع الطبيب التاسع لإغلاق العمل",
  reschedule_appointment: "إعادة جدولة الموعد بعد توثيق الغياب",
  closed: "مغلق بتوقيع الطبيب",
  cancelled: "أمر ملغى",
};

export interface LabOrderCustodyDetail {
  readonly orderId: number;
  readonly reference: string;
  readonly patientId: number;
  readonly patientName: string;
  readonly patientNumber: string | null;
  readonly workType: string;
  readonly labName: string;
  readonly partyId: number | null;
  readonly status: string;
  readonly priority: string;
  readonly sentDate: string;
  readonly dueDate: string;
  readonly requiresTryIn: boolean | null;
  readonly pieceLocation: LabPieceLocation | null;
  readonly pieceLocationLabel: string;
  readonly storageDrawer: string | null;
  readonly storageSlot: string | null;
  readonly currentCycleNo: number;
  readonly tryInReadyAt: string | null;
  readonly finalReadyAt: string | null;
  readonly currentFinalReceived?: boolean;
  readonly currentTryInReceived?: boolean;
  readonly doctorClosedAt: string | null;
  readonly doctorClosedByName: string | null;
  readonly doctorClosingNotes: string | null;
  readonly nextActionCode: string | null;
  readonly nextActionLabel: string | null;
  readonly nextActionDueAt: string | null;
  readonly nextActionOwnerUserId: number | null;
  readonly nextActionOwnerName: string | null;
  readonly lastHandedBy: string | null;
  readonly lastReceivedBy: string | null;
  readonly responsibilities: {
    readonly custodyNurse: { userId: number | null; name: string | null; effectiveUserId: number | null; effectiveName: string | null; substituteReason: string | null };
    readonly coordinator: { userId: number | null; name: string | null; effectiveUserId: number | null; effectiveName: string | null; substituteReason: string | null };
    readonly closingDoctor: { userId: number | null; name: string | null; effectiveUserId: number | null; effectiveName: string | null; substituteReason: string | null };
  };
  readonly handoffs: Array<{
    readonly id: number;
    readonly cycleNo: number;
    readonly stageCode: LabCustodyStageCode;
    readonly stageLabelAr: string;
    readonly applicability: "recorded" | "not_applicable";
    readonly locationAfter: LabPieceLocation;
    readonly storageDrawer: string | null;
    readonly storageSlot: string | null;
    readonly handedByUserId: number | null;
    readonly handedByLabel: string | null;
    readonly receivedByUserId: number | null;
    readonly receivedByLabel: string | null;
    readonly recordedByUserId: number;
    readonly recordedByName: string;
    readonly proofKind: LabHandoffProofKind;
    readonly paperReceiptRef: string | null;
    readonly courierName: string | null;
    readonly notes: string | null;
    readonly occurredAt: string;
  }>;
  readonly linkedAppointments: Array<{
    readonly id: number;
    readonly scheduledDate: string;
    readonly scheduledTime: string;
    readonly durationMinutes: number;
    readonly purpose: LabAppointmentPurpose;
    readonly needsCustodyReview?: boolean;
    readonly status: string;
    readonly doctorId: number | null;
    readonly doctorName: string | null;
  }>;
  readonly contactAttempts: Array<{
    readonly id: number;
    readonly targetKind: LabContactTargetKind;
    readonly channel: LabContactChannel;
    readonly outcome: LabContactOutcome;
    readonly nextAttemptAt: string | null;
    readonly notes: string | null;
    readonly recordedByName: string;
    readonly createdAt: string;
  }>;
  readonly exceptions: Array<{
    readonly id: number;
    readonly code: LabExceptionCode;
    readonly labelAr: string;
    readonly severity: "info" | "warning" | "critical";
    readonly status: "open" | "acknowledged" | "resolved";
    readonly escalatedToOwner: boolean;
    readonly assignedUserId: number | null;
    readonly assignedUserName: string | null;
    readonly summary: string;
    readonly detectedAt: string;
    readonly resolvedAt: string | null;
    readonly resolutionNote: string | null;
  }>;
  readonly agreementSnapshot: Record<string, unknown> | null;
}

export interface LabOperationsQueueRow {
  readonly orderId: number;
  readonly reference: string;
  readonly patientId: number;
  readonly patientName: string;
  readonly patientNumber: string | null;
  readonly workType: string;
  readonly labName: string;
  readonly status: string;
  readonly priority: string;
  readonly dueDate: string;
  readonly pieceLocation: LabPieceLocation | null;
  readonly pieceLocationLabel: string;
  readonly storageDrawer: string | null;
  readonly storageSlot: string | null;
  readonly nextActionCode: string | null;
  readonly nextActionLabel: string | null;
  readonly nextActionOwnerUserId: number | null;
  readonly nextActionOwnerName: string | null;
  readonly tryInReadyAt: string | null;
  readonly finalReadyAt: string | null;
  readonly canBookTryIn: boolean;
  readonly canBookFinal: boolean;
  readonly doctorId: number | null;
  readonly openExceptionCount: number;
}

export interface LabOperationsDashboardSnapshot {
  readonly today: string;
  readonly queues: {
    readonly overdueAtLab: LabOperationsQueueRow[];
    readonly arrivedWithoutAppointment: LabOperationsQueueRow[];
    readonly urgentToday: LabOperationsQueueRow[];
  };
  readonly exceptions: Array<{
    readonly id: number;
    readonly labOrderId: number;
    readonly reference: string;
    readonly patientName: string;
    readonly exceptionCode: LabExceptionCode;
    readonly labelAr: string;
    readonly severity: "info" | "warning" | "critical";
    readonly status: "open" | "acknowledged";
    readonly escalatedToOwner: boolean;
    readonly assignedUserId: number | null;
    readonly assignedUserName: string | null;
    readonly summary: string;
    readonly detectedAt: string;
  }>;
  readonly shiftSummary: {
    readonly openOrdersTotal: number;
    readonly atLabCount: number;
    readonly inTransitCount: number;
    readonly inDrawerCount: number;
    readonly unbookedArrivedCount: number;
    readonly openExceptionCount: number;
    readonly ownerEscalatedCount: number;
    readonly doctorFollowUps: LabOperationsQueueRow[];
    readonly coordinatorFollowUps: LabOperationsQueueRow[];
    readonly latestDailyAudit: {
      readonly id: number;
      readonly auditDate: string;
      readonly conductedByName: string;
      readonly expectedCount: number;
      readonly matchedCount: number;
      readonly discrepancyCount: number;
      readonly createdAt: string;
    } | null;
  };
  readonly drawerPieces: Array<{
    readonly orderId: number;
    readonly reference: string;
    readonly patientName: string;
    readonly workType: string;
    readonly storageDrawer: string | null;
    readonly storageSlot: string | null;
    readonly stageLabel: string;
  }>;
  readonly handovers: Array<{
    readonly id: number;
    readonly roleKind: LabResponsibilityRole;
    readonly labOrderId: number | null;
    readonly primaryUserId: number;
    readonly primaryUserName: string;
    readonly substituteUserId: number;
    readonly substituteUserName: string;
    readonly effectiveFrom: string;
    readonly effectiveTo: string | null;
    readonly reason: string;
  }>;
  readonly staffDirectory: Array<{
    readonly id: number;
    readonly displayName: string;
    readonly role: string;
    readonly partyId: number | null;
  }>;
}

export interface LabAgreementRecord {
  readonly partyId: number;
  readonly workTurnaroundDays: number;
  readonly tryInTurnaroundDays: number;
  readonly adjustmentTurnaroundDays: number;
  readonly glazeTurnaroundDays: number;
  readonly remakePolicy: LabAgreementRemakePolicy;
  readonly remakeWarrantyDays: number;
  readonly statementCadence: LabAgreementCadence;
  readonly statementDay: number;
  readonly currency?: string;
  readonly notes: string | null;
  readonly updatedBy: string | null;
  readonly updatedAt: string | null;
  readonly isDefault: boolean;
}
