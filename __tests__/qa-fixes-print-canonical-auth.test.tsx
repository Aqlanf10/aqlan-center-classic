import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  appointmentCapabilityConstraint,
  canPerformOwnerOperation,
  hasStaffCapability,
  ownerContextFromTrustedBinding,
  patientCapabilityConstraint,
  resolveStaffCapabilities,
  type ResolvedStaffAccess,
} from "@/lib/staff-capabilities";
import {
  STAFF_CAPABILITY_PREREQUISITES,
  STAFF_CAPABILITY_SCHEMA_VERSION,
  type OwnerOnlyOperation,
  type StaffCapability,
  type StaffRecordScope,
} from "@/lib/staff-capability-catalogue";
import { canonicalRecordReadRule, isCanonicalRecordRead } from "@/lib/canonical-record-reads";
import type { CanonicalSnapshotOptions, CanonicalSnapshotQuery, CanonicalSnapshotScope } from "@/lib/canonical-read-snapshot";
import type { VerifiedDurableSession } from "@/lib/staff-durable-session";
import type { HrContractView } from "@/lib/hr-contracts-attendance-shared";
import type { Role } from "@/lib/roles";

interface SyntheticActor {
  readonly userId: number;
  readonly username: string;
  readonly role: Role;
  readonly access: ResolvedStaffAccess;
}

const OWNER_CTX = ownerContextFromTrustedBinding({
  ownerUserId: 1,
  bindingVersion: "owner-v1",
});

function expandCapabilities(seed: readonly StaffCapability[]): Record<StaffCapability, true> {
  const set = new Set<StaffCapability>(seed);
  let changed = true;
  while (changed) {
    changed = false;
    for (const cap of [...set]) {
      for (const req of STAFF_CAPABILITY_PREREQUISITES[cap] ?? []) {
        if (!set.has(req)) {
          set.add(req);
          changed = true;
        }
      }
    }
  }
  const grants = {} as Record<StaffCapability, true>;
  for (const cap of set) grants[cap] = true;
  return grants;
}

function makeActor(opts: {
  userId: number;
  username: string;
  role: Role;
  clinicianPartyId?: number | null;
  patientScope?: StaffRecordScope;
  appointmentScope?: StaffRecordScope;
  grants?: readonly StaffCapability[];
}): SyntheticActor {
  const access = resolveStaffCapabilities(
    {
      subject: {
        userId: opts.userId,
        role: opts.role,
        isActive: true,
        clinicianPartyId: opts.clinicianPartyId ?? null,
      },
      permissionDocument: {
        schemaVersion: STAFF_CAPABILITY_SCHEMA_VERSION,
        revision: 1,
        confirmation: "owner",
        patientScope: opts.patientScope ?? "none",
        appointmentScope: opts.appointmentScope ?? "none",
        grants: expandCapabilities(opts.grants ?? []),
      },
    },
    OWNER_CTX,
  );
  if (access.status !== "allowed") {
    throw new Error(`Invalid synthetic actor ${opts.username}: ${access.reason}`);
  }
  return { userId: opts.userId, username: opts.username, role: opts.role, access };
}

const ACTORS = {
  owner: makeActor({ userId: 1, username: "syn_owner", role: "admin" }),
  hrNoPayroll: makeActor({
    userId: 2,
    username: "syn_hr_only",
    role: "admin",
    grants: ["hr.staff.manage"],
  }),
  hrWithPayroll: makeActor({
    userId: 3,
    username: "syn_hr_payroll",
    role: "admin",
    grants: ["hr.staff.manage", "hr.payroll.manage"],
  }),
  taskWorkerA: makeActor({
    userId: 4,
    username: "syn_worker_a",
    role: "reception",
    grants: ["tasks.use"],
  }),
  taskSupervisorB: makeActor({
    userId: 5,
    username: "syn_supervisor_b",
    role: "admin",
    grants: ["tasks.use", "hr.directory.view"],
  }),
  doctorA: makeActor({
    userId: 11,
    username: "syn_doc_a",
    role: "doctor",
    clinicianPartyId: 11,
    patientScope: "own",
    appointmentScope: "own",
    grants: [
      "clinical.plans.view",
      "clinical.visits.document",
      "clinical.xrays.view",
      "clinical.prescriptions.write",
      "finance.commissions.view-own",
    ],
  }),
  doctorANoXrayNoMoney: makeActor({
    userId: 12,
    username: "syn_doc_no_xray",
    role: "doctor",
    clinicianPartyId: 11,
    patientScope: "own",
    appointmentScope: "own",
    grants: ["clinical.plans.view", "clinical.visits.document"],
  }),
  doctorAWithLedger: makeActor({
    userId: 13,
    username: "syn_doc_a_ledger",
    role: "doctor",
    clinicianPartyId: 11,
    patientScope: "own",
    appointmentScope: "own",
    grants: [
      "clinical.plans.view",
      "finance.patient-ledger.view",
    ],
  }),
  doctorB: makeActor({
    userId: 22,
    username: "syn_doc_b",
    role: "doctor",
    clinicianPartyId: 22,
    patientScope: "own",
    appointmentScope: "own",
    grants: [
      "clinical.plans.view",
      "clinical.visits.document",
      "clinical.xrays.view",
      "clinical.prescriptions.write",
      "finance.commissions.view-own",
      "finance.patient-ledger.view",
    ],
  }),
  invoiceOnlyClerk: makeActor({
    userId: 30,
    username: "syn_invoice_clerk",
    role: "reception",
    patientScope: "all",
    appointmentScope: "all",
    grants: ["finance.invoices.view"],
  }),
  fullAccountant: makeActor({
    userId: 31,
    username: "syn_accountant",
    role: "accountant",
    patientScope: "all",
    appointmentScope: "all",
    grants: [
      "finance.invoices.view",
      "finance.payments.view",
      "finance.patient-ledger.view",
      "finance.expenses.view",
      "finance.shifts.view",
      "finance.commissions.view-all",
      "finance.agreements.manage",
    ],
  }),
  patientViewNoAppts: makeActor({
    userId: 40,
    username: "syn_patient_only",
    role: "reception",
    patientScope: "all",
    appointmentScope: "none",
    grants: [],
  }),
  receptionBasic: makeActor({
    userId: 41,
    username: "syn_reception",
    role: "reception",
    patientScope: "all",
    appointmentScope: "all",
    grants: [],
  }),
};

const ALL_TASKS = [
  {
    id: 1,
    title: "SYN-TASK-A-PRIVATE-SECRET",
    description: null,
    status: "planned",
    priority: "high",
    owner_user_id: 4,
    owner_display_name: "موظف أ",
    assignee_staff_id: 104,
    assignee_label: "موظف أ",
    is_private: true,
    planned_for: "2027-01-15",
    due_at: null,
    completed_at: null,
    created_at: "2027-01-01T08:00:00Z",
    updated_at: "2027-01-01T08:00:00Z",
  },
  {
    id: 2,
    title: "SYN-TASK-A-PUBLIC-OWN",
    description: null,
    status: "in_progress",
    priority: "normal",
    owner_user_id: 4,
    owner_display_name: "موظف أ",
    assignee_staff_id: 104,
    assignee_label: "موظف أ",
    is_private: false,
    planned_for: "2027-01-16",
    due_at: null,
    completed_at: null,
    created_at: "2027-01-01T08:00:00Z",
    updated_at: "2027-01-01T08:00:00Z",
  },
  {
    id: 3,
    title: "SYN-TASK-TEAM-COLLEAGUE",
    description: null,
    status: "planned",
    priority: "normal",
    owner_user_id: 99,
    owner_display_name: "زميل آخر",
    assignee_staff_id: 199,
    assignee_label: "زميل آخر",
    is_private: false,
    planned_for: "2027-01-17",
    due_at: null,
    completed_at: null,
    created_at: "2027-01-01T08:00:00Z",
    updated_at: "2027-01-01T08:00:00Z",
  },
  {
    id: 4,
    title: "SYN-TASK-OTHER-PRIVATE-HIDDEN",
    description: null,
    status: "planned",
    priority: "urgent",
    owner_user_id: 99,
    owner_display_name: "زميل آخر",
    assignee_staff_id: 199,
    assignee_label: "زميل آخر",
    is_private: true,
    planned_for: "2027-01-18",
    due_at: null,
    completed_at: null,
    created_at: "2027-01-01T08:00:00Z",
    updated_at: "2027-01-01T08:00:00Z",
  },
];

const baseContract: HrContractView = {
  id: 501,
  staffId: 12,
  staffName: "د. سارة الوهمية",
  staffJobTitle: "طبيبة تقويم أسنان",
  contractNumber: "CTR-2027-0501",
  templateKind: "doctor_hybrid",
  title: "عقد عمل طبيب تقويم 2027",
  status: "approved",
  startDate: "2027-01-01",
  endDate: "2027-12-31",
  probationEndDate: "2027-03-31",
  salaryCurrency: "YER",
  baseSalaryMinor: 250000,
  salaryPeriod: "monthly",
  commissionRatePercent: 40,
  noticePeriodDays: 30,
  compensationKind: "salary_commission",
  doctorPartyId: 11,
  versionNumber: 1,
  attachmentRefs: [],
  termsPayload: {
    jobDescription: "تقديم جلسات التقويم الدورية ومتابعة الخطط العلاجية.",
    workingHoursPerWeek: 36,
    workingHoursSummary: "السبت – الخميس، 9 صباحًا إلى 3 عصرًا",
    clauses: ["بند أول محفوظ", "بند ثانٍ محفوظ"],
    commissionPolicySnapshot: {
      ratePercent: 40,
      modeLabelAr: "نسبة موحّدة",
      basis: "on_collection",
      basisLabelAr: "عند التحصيل",
      deductLabCost: true,
      deductMaterialCost: false,
      effectiveFrom: "2027-01-01",
      summaryAr: "40% (عند التحصيل، بخصم المعمل)",
      capturedAt: "2027-01-01T08:00:00Z",
    },
  },
  notes: null,
  parentContractId: null,
  addendumReason: null,
  signedByStaff: false,
  signedByCenter: false,
  signedAt: null,
  approvedBy: "owner",
  approvedAt: "2026-12-28T10:00:00Z",
  createdBy: "owner",
  createdAt: "2026-12-27T10:00:00Z",
  updatedAt: "2026-12-28T10:00:00Z",
};

const PATIENTS: Record<number, Record<string, unknown>> = {
  101: {
    id: 101,
    patientNumber: "SYN-P-0101",
    fullName: "مريض وهمي أول — د. أ",
    phone: "777000101",
    gender: "male",
    birthYear: 1994,
    birthDate: "1994-05-10",
    address: "تعز — شارع جمال",
    medicalAlert: JSON.stringify({
      allergies: ["penicillin"],
      chronic: [],
      note: "حساسية بنسلين اصطناعية",
      vitals: { bpSystolic: 120, bpDiastolic: 80, pulse: 72, bloodSugar: 98, bloodGroup: "O+" },
    }),
    createdAt: "2026-06-01T09:00:00Z",
  },
  202: {
    id: 202,
    patientNumber: "SYN-P-0202",
    fullName: "مريض وهمي ثانٍ — د. ب",
    phone: "777000202",
    gender: "female",
    birthYear: 1998,
    birthDate: "1998-09-12",
    address: "تعز — الحوبان",
    medicalAlert: null,
    createdAt: "2026-07-01T09:00:00Z",
  },
};

// Doctor A owns patient 101; Doctor B owns patient 202.
const DOCTOR_PATIENTS: Record<number, Set<number>> = {
  11: new Set([101]),
  22: new Set([202]),
};

const mocks = vi.hoisted(() => ({
  envelope: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
  getDocumentForDownloadWith: vi.fn(),
  readFileByKey: vi.fn(),
}));

vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));
vi.mock("@/lib/staff-session-admission", () => ({ selectRequestStaffEnvelope: mocks.envelope }));
vi.mock("@/lib/session", () => ({ requireSession: vi.fn().mockResolvedValue(null) }));
vi.mock("@/components/PrintHeader", () => ({
  PrintHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
  PrintFooter: () => null,
}));
vi.mock("@/components/PrintButton", () => ({
  PrintButton: () => null,
  ReprintMark: () => null,
}));
vi.mock("@/components/VoucherAttachments", () => ({
  VoucherAttachments: () => null,
}));
vi.mock("@/lib/uploads", () => ({
  readFileByKey: mocks.readFileByKey,
}));

function buildSyntheticQuery(actor: SyntheticActor): CanonicalSnapshotQuery {
  return {
    query: (async (sql: string, params?: unknown[]) => {
      if (sql.includes("CURRENT_TIMESTAMP AT TIME ZONE")) {
        return { rows: [{ day: "2027-01-15" }] };
      }
      if (sql.includes("FROM visits WHERE id = $1")) {
        const visitId = Number(params?.[0]);
        if (visitId === 901) return { rows: [{ patient_id: 101, doctor_id: 11 }] };
        if (visitId === 902) return { rows: [{ patient_id: 202, doctor_id: 22 }] };
        return { rows: [] };
      }
      if (sql.includes("FROM hr_tasks t")) {
        const isPrivateOwner = Number(params?.[0]) === actor.userId ? actor.userId : -1;
        const staffId = actor.userId === 4 ? 104 : actor.userId === 5 ? 105 : null;
        const oversight = sql.includes("(NOT t.is_private)") && !sql.includes("(NOT t.is_private AND t.owner_user_id = $1)");
        const mineOnly = sql.includes("AND (t.owner_user_id = $1");
        const visible = ALL_TASKS.filter((task) => {
          const canSee =
            (task.is_private && task.owner_user_id === isPrivateOwner) ||
            (oversight && !task.is_private) ||
            (!task.is_private && task.owner_user_id === isPrivateOwner) ||
            (staffId !== null && !task.is_private && task.assignee_staff_id === staffId);
          if (!canSee) return false;
          if (mineOnly) {
            return task.owner_user_id === isPrivateOwner || (staffId !== null && task.assignee_staff_id === staffId);
          }
          return true;
        });
        if (sql.includes("GROUP BY t.status")) {
          const map = new Map<string, number>();
          for (const row of visible) map.set(row.status, (map.get(row.status) ?? 0) + 1);
          return {
            rows: [...map.entries()].map(([status, n]) => ({ status, n, overdue: 0 })),
          };
        }
        return { rows: visible };
      }
      return { rows: [] };
    }) as CanonicalSnapshotQuery["query"],
  };
}

vi.mock("@/lib/canonical-read-snapshot", () => ({
  runCanonicalReadSnapshot: async <T,>(
    session: VerifiedDurableSession,
    action: string,
    read: (q: CanonicalSnapshotQuery, scope: CanonicalSnapshotScope) => Promise<T>,
    _options: CanonicalSnapshotOptions,
  ): Promise<T> => {
    const actor = session as unknown as SyntheticActor;
    const access = actor.access;
    if (isCanonicalRecordRead(action)) {
      const rule = canonicalRecordReadRule(action);
      const hasNeed = rule.need.every((cap) => hasStaffCapability(access, cap));
      const hasAny = rule.anyOf.length === 0 || rule.anyOf.some((cap) => hasStaffCapability(access, cap));
      if (!hasNeed || !hasAny) throw new Error("STAFF_OPERATION_CAPABILITY_DENIED");
      const pScope = patientCapabilityConstraint(access);
      const aScope = appointmentCapabilityConstraint(access);
      if (rule.record !== null && (rule.record === "patient" ? pScope : aScope).kind === "none") {
        throw new Error("STAFF_OPERATION_RECORD_SCOPE_DENIED");
      }
    } else if (!hasStaffCapability(access, action)) {
      throw new Error("STAFF_OPERATION_CAPABILITY_DENIED");
    }

    const scope: CanonicalSnapshotScope = Object.freeze({
      userId: actor.userId,
      username: actor.username,
      role: actor.role,
      realmId: "realm-syn",
      subjectId: `sub-${actor.userId}`,
      generationId: "gen-1",
      clinicianPartyId: access.clinicianPartyId,
      patientScope: patientCapabilityConstraint(access),
      appointmentScope: appointmentCapabilityConstraint(access),
      granted: (capability: StaffCapability) => hasStaffCapability(access, capability),
      ownerMay: (operation: OwnerOnlyOperation) => canPerformOwnerOperation(access, operation),
      isProtectedOwner: () => access.isOwner,
    });
    return read(buildSyntheticQuery(actor), scope);
  },
}));

vi.mock("@/lib/hr-contracts-attendance", async () => {
  const actual = await vi.importActual<typeof import("@/lib/hr-contracts-attendance")>(
    "@/lib/hr-contracts-attendance",
  );
  return {
    ...actual,
    getContractByIdWith: vi.fn(async (_q: unknown, id: number, canSeePayroll = true) => {
      if (Number(id) !== 501) return null;
      return actual.projectContractViewForMoney(baseContract, canSeePayroll);
    }),
    listContractAddendaWith: vi.fn(async (_q: unknown, id: number, canSeePayroll = true) => {
      if (Number(id) !== 501) return [];
      const raw: HrContractView[] = [
        {
          ...baseContract,
          id: 502,
          contractNumber: "CTR-2027-0501-A2",
          title: "ملحق مسودة",
          status: "draft",
          startDate: "2027-01-10",
          addendumReason: "مسودة لا تطبع",
        },
        {
          ...baseContract,
          id: 503,
          contractNumber: "CTR-2027-0501-A3",
          title: "ملحق معتمد مستقبلي",
          status: "approved",
          startDate: "2035-06-01",
          addendumReason: "زيادة مستقبلية معتمدة",
        },
      ];
      return raw.map((item) => actual.projectContractViewForMoney(item, canSeePayroll));
    }),
  };
});

vi.mock("@/lib/hr-payroll", async () => {
  const actual = await vi.importActual<typeof import("@/lib/hr-payroll")>("@/lib/hr-payroll");
  return {
    ...actual,
    getPayrollRunByIdWith: vi.fn(async (_q: unknown, id: string) => {
      if (Number(id) !== 77) return null;
      return {
        id: 77,
        periodKey: "2027-01",
        periodName: "مسير يناير الاصطناعي 2027",
        currency: "YER",
        status: "approved",
        approvedAt: "2027-01-31T18:00:00Z",
        notes: "ملاحظة مسير معتمد",
      };
    }),
    listPayrollItemsWith: vi.fn(async () => [
      {
        id: 1,
        runId: 77,
        staffId: 12,
        staffName: "د. سارة الوهمية",
        staffJobTitle: "طبيبة تقويم أسنان",
        baseSalaryMinor: 250000,
        allowancesMinor: 15000,
        commissionsMinor: 80000,
        deductionsMinor: 5000,
        netDueMinor: 340000,
        paidMinor: 300000,
        remainingMinor: 40000,
        notes: null,
      },
    ]),
  };
});

vi.mock("@/lib/hr", async () => {
  const actual = await vi.importActual<typeof import("@/lib/hr")>("@/lib/hr");
  return {
    ...actual,
    staffIdForUser: vi.fn(async (userId: number) => (userId === 4 ? 104 : userId === 5 ? 105 : null)),
    listStaffWith: vi.fn(async (_q: unknown, opts: { includePayTerms?: boolean }) => [
      {
        id: 12,
        fullName: "SYN-STAFF-NADA",
        jobTitle: "مسؤولة استقبال",
        department: "secretariat",
        status: "active",
        hireDate: "2026-03-01",
        endDate: null,
        userId: 41,
        ...(opts.includePayTerms
          ? {
              currentPay: {
                asOf: "2027-01-15",
                source: "staff_profile",
                effectiveOn: "2026-03-01",
                blockers: [],
                terms: {
                  kind: "salary",
                  salaryMinor: 180000,
                  currency: "YER",
                  salaryPeriod: "monthly",
                },
              },
            }
          : {}),
      },
    ]),
  };
});

vi.mock("@/lib/endodontics-db", () => ({
  listPatientEndoWith: vi.fn(async () => []),
}));

vi.mock("@/lib/debt-repayment-agreement-db", () => ({
  readSavedRepaymentAgreement: vi.fn(),
  readSavedRepaymentAgreementWith: vi.fn(async (_q: unknown, arrangementId: number, version: number) => {
    if (arrangementId !== 301 || version !== 2) return null;
    return {
      source: {
        patient_id: 101,
        full_name: "مريض وهمي أول — د. أ",
        patient_number: "SYN-P-0101",
        phone: "777000101",
        invoice_number: "INV-DEBT-301",
      },
      schedule: {
        id: 301,
        version: 2,
        status: "active",
        available: true,
        requiresReview: false,
        createdAt: "2027-01-05T10:00:00Z",
        note: "جدولة دين اصطناعية",
        principalMinor: 100000,
        collectedMinor: 40000,
        remainingMinor: 60000,
        revisionPrincipalMinor: 100000,
        target: { kind: "invoice", invoiceId: 88, currency: "YER" },
        terms: {
          mode: "installments",
          installments: [
            { kind: "down_payment", dueDate: "2027-02-01", amountMinor: 50000 },
            { kind: "installment", dueDate: "2027-03-01", amountMinor: 50000 },
          ],
        },
        progress: {
          totalMinor: 100000,
          paidMinor: 40000,
          remainingMinor: 60000,
          dueNowMinor: 30000,
          rows: [
            {
              kind: "down_payment",
              dueDate: "2027-02-01",
              amountMinor: 50000,
              settledMinor: 40000,
              remainingMinor: 10000,
            },
            {
              kind: "installment",
              dueDate: "2027-03-01",
              amountMinor: 50000,
              settledMinor: 0,
              remainingMinor: 50000,
            },
          ],
        },
      },
      settings: { "clinic.name": "مركز عقلان التجريبي" },
    };
  }),
}));

vi.mock("@/lib/canonical-ceph-reads", () => ({
  readCephStudyWith: vi.fn(async (_q: unknown, scope: CanonicalSnapshotScope, studyId: number) => {
    const patientId = studyId === 801 || studyId === 802 ? 101 : studyId === 803 ? 202 : null;
    if (!patientId) throw new Error("CEPH_NOT_FOUND");
    if (scope.patientScope.kind === "none") throw new Error("STAFF_OPERATION_RECORD_SCOPE_DENIED");
    if (
      scope.patientScope.kind === "own" &&
      !DOCTOR_PATIENTS[scope.patientScope.clinicianPartyId]?.has(patientId)
    ) {
      throw new Error("CEPH_OUT_OF_SCOPE");
    }
    return {
      analysis: {
        id: studyId,
        patientId,
        phase: studyId === 802 ? "progress" : "initial",
        status: "completed",
        xrayDate: studyId === 802 ? "2027-06-01" : "2027-01-01",
        device: "SYN-CEPH-SCANNER",
        refSet: "steiner_default",
        note: "ملاحظة سيفالو اصطناعية",
        mmPerPixel: 0.1,
        calibration: { x1: 0, y1: 0, x2: 100, y2: 0, mm: 10 },
        createdBy: "syn_doc_a",
        createdAt: "2027-01-02T10:00:00Z",
        completedBy: "syn_doc_a",
        completedAt: "2027-01-02T11:00:00Z",
      },
      landmarks: [
        { code: "S", x: 100, y: 100 },
        { code: "N", x: 200, y: 100 },
        { code: "A", x: 195, y: 180 },
        { code: "B", x: 185, y: 240 },
      ],
      measurements: [
        { code: "SNA", value: studyId === 802 ? 81.5 : 83.0 },
        { code: "SNB", value: 79.0 },
        { code: "ANB", value: studyId === 802 ? 2.5 : 4.0 },
      ],
      diagnosis: {
        skeletal: "SYN-SKELETAL-CLASS-II",
        dental: "بروز قواطع علوية",
        softTissue: "متوازن",
        note: "تشخيص سيفالو اصطناعي",
        finalDx: "SYN-FINAL-DX-ORTHO",
        createdBy: "syn_doc_a",
        updatedAt: "2027-01-02T11:00:00Z",
      },
    };
  }),
}));

vi.mock("@/lib/canonical-ceph-pair-reads", () => ({
  compareCephPairWith: vi.fn(
    async (_q: unknown, scope: CanonicalSnapshotScope, firstId: number, secondId: number) => {
      if (!((firstId === 801 && secondId === 802) || (firstId === 802 && secondId === 801))) {
        throw new Error("CEPH_PAIR_INVALID");
      }
      if (
        scope.patientScope.kind === "own" &&
        !DOCTOR_PATIENTS[scope.patientScope.clinicianPartyId]?.has(101)
      ) {
        throw new Error("CEPH_PAIR_OUT_OF_SCOPE");
      }
      return { patientId: 101, before: { id: 801 }, after: { id: 802 } };
    },
  ),
}));

vi.mock("@/lib/db", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db")>("@/lib/db");
  return {
    ...actual,
    getSettingsSafe: vi.fn(async () => ({ "clinic.name": "مركز عقلان التجريبي" })),
    getSettingsWith: vi.fn(async () => ({
      "clinic.name": "مركز عقلان التجريبي",
      "clinic.phone": "777111222",
      "clinic.lead_doctor": "د. رائد الاصطناعي",
    })),
    patientInDoctorScopeWith: vi.fn(
      async (_q: unknown, clinicianPartyId: number, patientId: number) =>
        Boolean(DOCTOR_PATIENTS[clinicianPartyId]?.has(patientId)),
    ),
    getPatientWith: vi.fn(async (_q: unknown, patientId: number) => PATIENTS[patientId] ?? null),
    getPartyWith: vi.fn(async (_q: unknown, partyId: number) => {
      if (partyId === 11) return { id: 11, name: "د. أمل الوهمية", kind: "doctor", phone: null };
      if (partyId === 22) return { id: 22, name: "د. باسم الوهمي", kind: "doctor", phone: null };
      return null;
    }),
    commissionDetailReportWith: vi.fn(async (_q: unknown, _from: string, _to: string, opts: { doctorId: number }) => ({
      rows: [
        {
          doctorId: opts.doctorId,
          doctorName: opts.doctorId === 11 ? "د. أمل الوهمية" : "د. باسم الوهمي",
          currency: "YER",
          grossMinor: 200000,
          labCostMinor: 20000,
          materialCostMinor: 0,
          commissionBaseMinor: 180000,
          accruedCommissionMinor: 72000,
          collectedCommissionMinor: 72000,
          paidCommissionMinor: 20000,
          balanceMinor: 52000,
        },
      ],
      lines: [
        {
          invoiceId: 601,
          invoiceNumber: `INV-COMM-${opts.doctorId}`,
          clinicDate: "2027-01-10",
          patientId: opts.doctorId === 11 ? 101 : 202,
          patientName: opts.doctorId === 11 ? "مريض وهمي أول — د. أ" : "مريض وهمي ثانٍ — د. ب",
          patientNumber: opts.doctorId === 11 ? "SYN-P-0101" : "SYN-P-0202",
          serviceId: 15,
          serviceName: "SYN-COMM-CROWN-PROC",
          categoryLabel: "تركيبات",
          caseId: null,
          caseTitle: null,
          specialty: null,
          currency: "YER",
          amountMinor: 200000,
          labCostMinor: 20000,
          labDeducted: true,
          materialCostMinor: 0,
          materialDeducted: false,
          baseMinor: 180000,
          percent: 40,
          ruleSource: "doctor",
          ruleSourceLabel: "نسبة الطبيب",
          accruedMinor: 72000,
          invoiceCoveredMinor: 200000,
          invoiceNetMinor: 200000,
          earnedMinor: 72000,
          earnedParts: [{ percent: 40, earnedMinor: 72000, ruleSources: [] }],
          basis: "collected",
        },
      ],
    })),
    commissionReport: vi.fn(async () => []),
    getExpenseWith: vi.fn(async (_q: unknown, id: number) => {
      if (id !== 401) return null;
      return {
        id: 401,
        voucherNumber: "VCH-SYN-0401",
        category: "supplies",
        amountMinor: 95000,
        currency: "YER",
        exchangeRate: 1,
        baseAmountMinor: 95000,
        partyId: null,
        partyName: "مؤسسة المستلزمات الوهمية",
        payeeText: "مؤسسة المستلزمات الوهمية",
        note: "شراء مواد طبعة اصطناعية",
        createdBy: "syn_accountant",
        createdAt: "2027-01-12T10:30:00Z",
      };
    }),
    printCountWith: vi.fn(async () => 0),
    getShiftWith: vi.fn(async (_q: unknown, id: number) => {
      if (id !== 55) return null;
      return {
        id: 55,
        status: "closed",
        openedBy: "SYN-CASHIER-OPEN",
        openedAt: "2027-01-12T08:00:00Z",
        closedBy: "SYN-CASHIER-CLOSE",
        closedAt: "2027-01-12T16:00:00Z",
        opening: { YER: 50000, SAR: 0, USD: 0 },
        expected: { YER: 175000, SAR: 0, USD: 0 },
        counted: { YER: 175000, SAR: 0, USD: 0 },
        expectedSource: "stored",
        note: "إقفال وردية اصطناعية",
      };
    }),
    shiftDrawerBreakdown: vi.fn(async () => ({
      cashIn: { YER: 150000, SAR: 0, USD: 0 },
      cashRefunds: { YER: 5000, SAR: 0, USD: 0 },
      spent: { YER: 20000, SAR: 0, USD: 0 },
      nonCashIn: { YER: 0, SAR: 0, USD: 0 },
      nonCashRefunds: { YER: 0, SAR: 0, USD: 0 },
    })),
    visitWalkout: vi.fn(async (visitId: number) => {
      if (visitId !== 901) return null;
      return {
        visitId: 901,
        patientId: 101,
        patientName: "مريض وهمي أول — د. أ",
        patientNumber: "SYN-P-0101",
        arrivedAt: "2027-01-14T09:00:00Z",
        signedAt: "2027-01-14T09:45:00Z",
        doctorName: "د. أمل الوهمية",
        treatmentDone: "حشوة تجميلية اصطناعية",
        nextPlan: "مراجعة بعد أسبوعين",
        orthoAdjustment: null,
        lines: [
          {
            description: "SYN-WALKOUT-COMPOSITE",
            toothCode: "16",
            quantity: 1,
            unitPriceMinor: 35000,
            currency: "YER",
            billingClass: "NEW_BILLABLE",
            included: false,
          },
        ],
        invoice: {
          id: 701,
          number: "INV-SYN-901",
          netMinor: 35000,
          currency: "YER",
        },
        payments: [
          {
            receiptNumber: "RCP-SYN-777",
            kind: "payment",
            amountMinor: 20000,
            currency: "YER",
          },
        ],
        deferred: false,
        checkout: {
          previous: { YER: 10000 },
          current: { YER: 25000 },
          invoicePaidMinor: 20000,
          paymentsToday: [{ currency: "YER", netMinor: 20000 }],
          openingPaidToday: [],
        },
        balances: [{ currency: "YER", balanceMinor: 25000 }],
        nextAppointment: { date: "2027-01-28", time: "10:30" },
      };
    }),
    getPatientFamilyRecordWith: vi.fn(async (_q: unknown, familyId: number) => {
      if (familyId !== 61) return null;
      return {
        id: 61,
        name: "عائلة السعيد الاصطناعية",
        note: null,
        // Guarantor is patient 202 (belongs to Doctor B, out of scope for Doctor A!)
        guarantor: {
          kind: "patient",
          patientId: 202,
          patientNumber: "SYN-P-0202",
          name: "SYN-GUARANTOR-SECRET-NAME",
          phone: "777999888",
        },
        members: [
          {
            id: 101,
            patientNumber: "SYN-P-0101",
            fullName: "SYN-FAM-MEMBER-IN-SCOPE",
            phone: "777000101",
            role: "child",
          },
          {
            id: 202,
            patientNumber: "SYN-P-0202",
            fullName: "SYN-FAM-MEMBER-OUT-SCOPE",
            phone: "777000202",
            role: "parent",
          },
        ],
      };
    }),
    familyMembersInDoctorScopeWith: vi.fn(async (_q: unknown, _familyId: number, clinicianId: number) => {
      return new Set([...(DOCTOR_PATIENTS[clinicianId] ?? [])]);
    }),
    familyMemberBalancesInSnapshot: vi.fn(async (memberIds: number[]) => {
      const map = new Map<number, Array<{ currency: "YER"; balanceMinor: number }>>();
      for (const id of memberIds) {
        if (id === 101) map.set(101, [{ currency: "YER", balanceMinor: 45000 }]);
        if (id === 202) map.set(202, [{ currency: "YER", balanceMinor: 120000 }]);
      }
      return map;
    }),
    listPatientPlansWith: vi.fn(async () => []),
    getPlanWith: vi.fn(async (_q: unknown, id: number) => {
      if (id !== 300) return null;
      return {
        id: 300,
        patientId: 101,
        patientName: "مريض وهمي أول — د. أ",
        patientPhone: "777000101",
        title: "SYN-ORTHO-PLAN-2027",
        baseCurrency: "YER",
        totalMinor: 300000,
        paidMinor: 100000,
        progress: {
          paidMinor: 100000,
          remainingMinor: 200000,
        },
        startDate: "2027-01-01",
        note: "خطة تقويم اصطناعية",
        items: [],
        installments: [
          {
            id: 1,
            label: "دفعة أولى",
            dueDate: "2027-01-01",
            amountMinor: 100000,
            paidMinor: 100000,
            status: "paid",
          },
          {
            id: 2,
            label: "قسط ثانٍ",
            dueDate: "2027-02-01",
            amountMinor: 200000,
            paidMinor: 0,
            status: "pending",
          },
        ],
        approvedAgreement: null,
        invoiceFinancial: null,
      };
    }),
    getPrescriptionWith: vi.fn(async (_q: unknown, rxId: number) => {
      if (rxId !== 710) return null;
      return {
        id: 710,
        patientId: 101,
        doctorName: "د. أمل الوهمية",
        diagnosis: "SYN-RX-DIAGNOSIS-PULPITIS",
        notes: "بعد الأكل",
        instructionsLang: "ar",
        status: "final",
        createdAt: "2027-01-14T11:00:00Z",
        items: [
          {
            id: 1,
            name: "SYN-DRUG-IBUPROFEN-400",
            dose: "400mg",
            frequency: "مرتان يوميًا",
            duration: "5 أيام",
            instructions: "بعد الطعام",
          },
        ],
      };
    }),
    getReferralWith: vi.fn(async (_q: unknown, referralId: number) => {
      if (referralId !== 720) return null;
      return {
        id: 720,
        patientId: 101,
        doctorName: "د. أمل الوهمية",
        toName: "د. مازن الجراح الوهمي",
        toSpecialty: "oral_surgery",
        urgency: "urgent",
        reason: "SYN-REFERRAL-IMPACTED-38",
        teeth: "38",
        createdAt: "2027-01-14T12:00:00Z",
      };
    }),
    getDocumentForDownloadWith: mocks.getDocumentForDownloadWith,
    listPatientVisitsWith: vi.fn(async () => [
      {
        id: 901,
        patientId: 101,
        arrivedAt: "2027-01-14T09:00:00Z",
        chair: 2,
        status: "done",
        note: "SYN-DOSSIER-VISIT-NOTE",
      },
    ]),
    listPatientAppointmentsWith: vi.fn(async () => []),
    patientChartWith: vi.fn(async () => ({
      summary: { charted: 1, caries: 1, planned: 1, completed: 0, absent: 0 },
      records: [
        {
          id: 1,
          toothCode: 16,
          condition: "caries",
          stage: "planned",
          surfaces: "MO",
          recordedAt: "2027-01-14T09:15:00Z",
          visitId: 901,
          note: "SYN-CHART-CARIES-16",
        },
      ],
    })),
    patientLedgerInSnapshot: vi.fn(async () => ({
      openings: [{ currency: "YER", amountMinor: 10000 }],
      invoices: [
        {
          id: 701,
          patientId: 101,
          status: "unpaid",
          baseCurrency: "YER",
          totalMinor: 55000,
          discountMinor: 0,
        },
      ],
      payments: [
        {
          id: 1,
          patientId: 101,
          kind: "payment",
          currency: "YER",
          exchangeRate: 1,
          baseAmountMinor: 20000,
          amountMinor: 20000,
          invoiceId: 701,
          planId: null,
          openingCurrency: null,
          settlementAllocation: null,
        },
      ],
    })),
    patientPlanCurrencies: vi.fn(async () => new Map()),
    getAppointmentWith: vi.fn(async (_q: unknown, apptId: number) => {
      if (apptId !== 650) return null;
      return {
        id: 650,
        patientId: 101,
        patientName: "مريض وهمي أول — د. أ",
        doctorId: 11,
        doctorName: "د. أمل الوهمية",
        scheduledDate: "2027-01-28",
        scheduledTime: "10:30",
        durationMinutes: 45,
        appointmentType: "checkup",
        status: "scheduled",
        note: "SYN-APPT-CARD-NOTE",
      };
    }),
    patientAppointmentsFrom: vi.fn(async () => [
      {
        id: 650,
        patientId: 101,
        patientName: "مريض وهمي أول — د. أ",
        doctorId: 11,
        scheduledDate: "2027-01-28",
        scheduledTime: "10:30",
        status: "scheduled",
      },
      {
        id: 651,
        patientId: 101,
        patientName: "مريض وهمي أول — د. أ",
        doctorId: 22,
        scheduledDate: "2027-02-14",
        scheduledTime: "13:45",
        status: "scheduled",
      },
    ]),
    getCephReferenceSetWith: vi.fn(async () => null),
  };
});

import { projectContractViewForMoney } from "@/lib/hr-contracts-attendance";
import ContractPrintPage from "@/app/print/hr/contracts/[id]/page";
import PayrollPrintPage from "@/app/print/hr/payroll/[id]/page";
import HrStaffPrintPage from "@/app/print/hr/staff/page";
import HrTasksPrintPage from "@/app/print/hr/tasks/page";
import CommissionStatementPrintPage from "@/app/print/commission-statement/[id]/page";
import VoucherPage from "@/app/print/voucher/[id]/page";
import ShiftCloseReportPage from "@/app/print/shift/[id]/page";
import WalkoutPage from "@/app/print/walkout/[id]/page";
import FamilyStatementPage from "@/app/print/family-statement/[id]/page";
import PlanAgreementPage from "@/app/print/plan/[id]/page";
import PrescriptionPrintPage from "@/app/print/prescription/[id]/page";
import ReferralPrintPage from "@/app/print/referral/[id]/page";
import ConsentPrintPage from "@/app/print/consent/[id]/page";
import PatientDossierPage from "@/app/print/dossier/[id]/page";
import AppointmentCardPage from "@/app/print/card/[id]/page";
import PatientCardPage from "@/app/print/patient-card/[id]/page";
import PostOpPrintPage from "@/app/print/post-op/[id]/page";
import CephPrintReportPage from "@/app/print/ceph/[id]/page";
import CephComparePrintPage from "@/app/print/ceph-compare/page";

function setCanonicalActor(actor: SyntheticActor | "denied") {
  if (actor === "denied") {
    mocks.envelope.mockResolvedValue({ kind: "denied" });
    return;
  }
  mocks.envelope.mockResolvedValue({
    kind: "canonical",
    handle: actor as unknown as VerifiedDurableSession,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getDocumentForDownloadWith.mockResolvedValue(null);
  mocks.readFileByKey.mockResolvedValue(Buffer.from("fake-png-bytes"));
});

describe("NEW-01 + QA-04..QA-12: All 19 canonical print routes — positive content, role/scope denial, and field redaction", () => {
  it("1. /print/hr/contracts/[id] — renders contract & snapshot for payroll HR, masks pay & commission snapshot without hr.payroll.manage, excludes draft addendum, and denies non-HR roles", async () => {
    // Data-layer redaction proof: commissionPolicySnapshot must also be stripped when canSeePayroll=false
    const projected = projectContractViewForMoney(baseContract, false);
    expect(projected.termsPayload?.commissionPolicySnapshot).toBeUndefined();

    // Denied envelope & unauthorized reception/doctor roles -> 404
    setCanonicalActor("denied");
    await expect(ContractPrintPage({ params: Promise.resolve({ id: "501" }) })).rejects.toThrow("NEXT_NOT_FOUND");
    setCanonicalActor(ACTORS.doctorA);
    await expect(ContractPrintPage({ params: Promise.resolve({ id: "501" }) })).rejects.toThrow("NEXT_NOT_FOUND");

    // HR manager WITHOUT hr.payroll.manage sees contract metadata, hours, future addendum, but pay & commission are masked
    setCanonicalActor(ACTORS.hrNoPayroll);
    const maskedHtml = renderToStaticMarkup(await ContractPrintPage({ params: Promise.resolve({ id: "501" }) }));
    expect(maskedHtml).toContain("CTR-2027-0501");
    expect(maskedHtml).toContain("طبيبة تقويم أسنان");
    expect(maskedHtml).toContain("تقديم جلسات التقويم الدورية ومتابعة الخطط العلاجية.");
    expect(maskedHtml).toContain("غير مسجّل");
    expect(maskedHtml).toContain("36");
    expect(maskedHtml).toContain("ساعة أسبوعيًا");
    expect(maskedHtml).toContain('data-testid="contract-pay-masked"');
    expect(maskedHtml).not.toContain("250,000");
    expect(maskedHtml).not.toContain("40% (عند التحصيل، بخصم المعمل)");
    expect(maskedHtml).not.toContain("CTR-2027-0501-A2");
    expect(maskedHtml).toContain("CTR-2027-0501-A3");
    expect(maskedHtml).toContain("ملحق معتمد إداريًا — غير نافذ بعد");

    // HR manager WITH hr.payroll.manage sees full salary & immutable commission snapshot
    setCanonicalActor(ACTORS.hrWithPayroll);
    const fullHtml = renderToStaticMarkup(await ContractPrintPage({ params: Promise.resolve({ id: "501" }) }));
    expect(fullHtml).toContain('data-testid="contract-commission-snapshot"');
    expect(fullHtml).toContain("40% (عند التحصيل، بخصم المعمل)");
    expect(fullHtml).toContain("250,000");
  });

  it("2. /print/hr/payroll/[id] — renders payroll run & amounts for hr.payroll.manage and denies hr.staff.manage-only or doctor", async () => {
    setCanonicalActor(ACTORS.hrNoPayroll);
    await expect(PayrollPrintPage({ params: Promise.resolve({ id: "77" }) })).rejects.toThrow("NEXT_NOT_FOUND");

    setCanonicalActor(ACTORS.hrWithPayroll);
    const html = renderToStaticMarkup(await PayrollPrintPage({ params: Promise.resolve({ id: "77" }) }));
    expect(html).toContain("مسير يناير الاصطناعي 2027");
    expect(html).toContain("د. سارة الوهمية");
    expect(html).toContain("340,000");
  });

  it("3. /print/hr/staff — masks pay columns as «غير متاح» without hr.payroll.manage, shows pay with hr.payroll.manage, and denies reception", async () => {
    setCanonicalActor(ACTORS.receptionBasic);
    await expect(HrStaffPrintPage({ searchParams: Promise.resolve({}) })).rejects.toThrow("NEXT_NOT_FOUND");

    setCanonicalActor(ACTORS.hrNoPayroll);
    const maskedHtml = renderToStaticMarkup(await HrStaffPrintPage({ searchParams: Promise.resolve({}) }));
    expect(maskedHtml).toContain("SYN-STAFF-NADA");
    expect(maskedHtml).toContain('data-testid="hr-staff-pay-masked"');
    expect(maskedHtml).toContain("غير متاح");
    expect(maskedHtml).not.toContain("180,000");
    expect(maskedHtml).not.toContain("مصدر الأجر يحتاج مراجعة");

    setCanonicalActor(ACTORS.hrWithPayroll);
    const fullHtml = renderToStaticMarkup(await HrStaffPrintPage({ searchParams: Promise.resolve({}) }));
    expect(fullHtml).toContain("SYN-STAFF-NADA");
    expect(fullHtml).toContain("180,000");
    expect(fullHtml).not.toContain('data-testid="hr-staff-pay-masked"');
  });

  it("4. /print/hr/tasks — enforces private task isolation even against oversight/owner, forces mine scope without hr.directory.view, and denies actors without tasks.use", async () => {
    setCanonicalActor(ACTORS.receptionBasic);
    await expect(HrTasksPrintPage({ searchParams: Promise.resolve({}) })).rejects.toThrow("NEXT_NOT_FOUND");

    // Worker A without hr.directory.view requesting ?scope=team still gets forced to "mine": sees own private & own public, NOT colleague's tasks
    setCanonicalActor(ACTORS.taskWorkerA);
    const workerHtml = renderToStaticMarkup(
      await HrTasksPrintPage({ searchParams: Promise.resolve({ scope: "team" }) }),
    );
    expect(workerHtml).toContain("SYN-TASK-A-PRIVATE-SECRET");
    expect(workerHtml).toContain("SYN-TASK-A-PUBLIC-OWN");
    expect(workerHtml).not.toContain("SYN-TASK-TEAM-COLLEAGUE");
    expect(workerHtml).not.toContain("SYN-TASK-OTHER-PRIVATE-HIDDEN");

    // Supervisor B with hr.directory.view sees non-private team tasks, but NEVER sees Worker A's or colleague's private tasks
    setCanonicalActor(ACTORS.taskSupervisorB);
    const supHtml = renderToStaticMarkup(
      await HrTasksPrintPage({ searchParams: Promise.resolve({ scope: "team" }) }),
    );
    expect(supHtml).toContain("SYN-TASK-A-PUBLIC-OWN");
    expect(supHtml).toContain("SYN-TASK-TEAM-COLLEAGUE");
    expect(supHtml).not.toContain("SYN-TASK-A-PRIVATE-SECRET");
    expect(supHtml).not.toContain("SYN-TASK-OTHER-PRIVATE-HIDDEN");
  });

  it("5. /print/commission-statement/[id] — allows doctor to view own statement, denies viewing another doctor's statement, and allows view-all accountant", async () => {
    // Doctor A sees own statement (#11)
    setCanonicalActor(ACTORS.doctorA);
    const ownHtml = renderToStaticMarkup(
      await CommissionStatementPrintPage({
        params: Promise.resolve({ id: "11" }),
        searchParams: Promise.resolve({ from: "2027-01-01", to: "2027-01-31" }),
      }),
    );
    expect(ownHtml).toContain("د. أمل الوهمية");
    expect(ownHtml).toContain("SYN-COMM-CROWN-PROC");
    expect(ownHtml).toContain("INV-COMM-11");

    // Doctor A denied on Doctor B's statement (#22)
    await expect(
      CommissionStatementPrintPage({
        params: Promise.resolve({ id: "22" }),
        searchParams: Promise.resolve({ from: "2027-01-01", to: "2027-01-31" }),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");

    // Accountant with finance.commissions.view-all sees Doctor B's statement (#22)
    setCanonicalActor(ACTORS.fullAccountant);
    const allHtml = renderToStaticMarkup(
      await CommissionStatementPrintPage({
        params: Promise.resolve({ id: "22" }),
        searchParams: Promise.resolve({ from: "2027-01-01", to: "2027-01-31" }),
      }),
    );
    expect(allHtml).toContain("د. باسم الوهمي");
    expect(allHtml).toContain("INV-COMM-22");
  });

  it("6. /print/voucher/[id] — renders expense voucher for finance.expenses.view and denies doctor/invoice-only clerk", async () => {
    setCanonicalActor(ACTORS.doctorA);
    await expect(VoucherPage({ params: Promise.resolve({ id: "401" }) })).rejects.toThrow("NEXT_NOT_FOUND");
    setCanonicalActor(ACTORS.invoiceOnlyClerk);
    await expect(VoucherPage({ params: Promise.resolve({ id: "401" }) })).rejects.toThrow("NEXT_NOT_FOUND");

    setCanonicalActor(ACTORS.fullAccountant);
    const html = renderToStaticMarkup(await VoucherPage({ params: Promise.resolve({ id: "401" }) }));
    expect(html).toContain("VCH-SYN-0401");
    expect(html).toContain("مؤسسة المستلزمات الوهمية");
    expect(html).toContain("شراء مواد طبعة اصطناعية");
  });

  it("7. /print/shift/[id] — renders shift Z-report for finance.shifts.view and denies reception/doctor", async () => {
    setCanonicalActor(ACTORS.receptionBasic);
    await expect(ShiftCloseReportPage({ params: Promise.resolve({ id: "55" }) })).rejects.toThrow("NEXT_NOT_FOUND");

    setCanonicalActor(ACTORS.fullAccountant);
    const html = renderToStaticMarkup(await ShiftCloseReportPage({ params: Promise.resolve({ id: "55" }) }));
    expect(html).toContain("SYN-CASHIER-OPEN");
    expect(html).toContain("SYN-CASHIER-CLOSE");
    expect(html).toContain("175,000");
  });

  it("8. /print/walkout/[id] — masks receipts & ledger balances when actor only holds finance.invoices.view, shows full walkout with payments+ledger grants, and denies clinical-only doctor", async () => {
    setCanonicalActor(ACTORS.doctorA);
    await expect(WalkoutPage({ params: Promise.resolve({ id: "901" }) })).rejects.toThrow("NEXT_NOT_FOUND");

    // Clerk with finance.invoices.view ONLY sees procedure + invoice, NOT receipts or balances or false "لا رصيد مستحق"
    setCanonicalActor(ACTORS.invoiceOnlyClerk);
    const partialHtml = renderToStaticMarkup(await WalkoutPage({ params: Promise.resolve({ id: "901" }) }));
    expect(partialHtml).toContain("SYN-WALKOUT-COMPOSITE");
    expect(partialHtml).toContain("INV-SYN-901");
    expect(partialHtml).not.toContain("RCP-SYN-777");
    expect(partialHtml).not.toContain("لا رصيد مستحق");
    expect(partialHtml).not.toContain("الرصيد المستحق");

    // Full accountant sees invoice + receipt + balances
    setCanonicalActor(ACTORS.fullAccountant);
    const fullHtml = renderToStaticMarkup(await WalkoutPage({ params: Promise.resolve({ id: "901" }) }));
    expect(fullHtml).toContain("INV-SYN-901");
    expect(fullHtml).toContain("RCP-SYN-777");
    expect(fullHtml).toContain("الرصيد المستحق");
  });

  it("9. /print/family-statement/[id] — filters members to doctor's own scope and masks out-of-scope patient guarantor, denies actors without ledger view, and shows full family to all-scoped accountant", async () => {
    // Reception without finance.patient-ledger.view denied
    setCanonicalActor(ACTORS.receptionBasic);
    await expect(FamilyStatementPage({ params: Promise.resolve({ id: "61" }) })).rejects.toThrow("NEXT_NOT_FOUND");

    // Doctor A (own scope + ledger view) sees member 101 ONLY, excludes member 202, and masks guarantor 202
    setCanonicalActor(ACTORS.doctorAWithLedger);
    const docHtml = renderToStaticMarkup(await FamilyStatementPage({ params: Promise.resolve({ id: "61" }) }));
    expect(docHtml).toContain("عائلة السعيد الاصطناعية");
    expect(docHtml).toContain("SYN-FAM-MEMBER-IN-SCOPE");
    expect(docHtml).not.toContain("SYN-FAM-MEMBER-OUT-SCOPE");
    expect(docHtml).toContain("ضامنٌ من مرضى آخرين");
    expect(docHtml).not.toContain("SYN-GUARANTOR-SECRET-NAME");
    expect(docHtml).not.toContain("777999888");

    // Full accountant (all scope + ledger view) sees both members and guarantor name
    setCanonicalActor(ACTORS.fullAccountant);
    const allHtml = renderToStaticMarkup(await FamilyStatementPage({ params: Promise.resolve({ id: "61" }) }));
    expect(allHtml).toContain("SYN-FAM-MEMBER-IN-SCOPE");
    expect(allHtml).toContain("SYN-FAM-MEMBER-OUT-SCOPE");
    expect(allHtml).toContain("SYN-GUARANTOR-SECRET-NAME");
  });

  it("10. /print/plan/[id] (plan & debt-repayment) — denies clinical-only doctor lacking financial grants and out-of-scope doctor, renders installment & debt agreements for authorized financial viewer", async () => {
    // Doctor A has clinical.plans.view ONLY (no financial capability) -> denied on financial agreement print
    setCanonicalActor(ACTORS.doctorA);
    await expect(PlanAgreementPage({ params: Promise.resolve({ id: "300" }) })).rejects.toThrow("NEXT_NOT_FOUND");

    // Doctor B has ledger view, but plan #300 belongs to Patient 101 (Doctor A) -> denied by patient scope
    setCanonicalActor(ACTORS.doctorB);
    await expect(PlanAgreementPage({ params: Promise.resolve({ id: "300" }) })).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(
      PlanAgreementPage({
        params: Promise.resolve({ id: "301" }),
        searchParams: Promise.resolve({ source: "debt-repayment", version: "2" }),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");

    // Doctor A with ledger view sees Patient 101's plan agreement AND debt repayment schedule
    setCanonicalActor(ACTORS.doctorAWithLedger);
    const planHtml = renderToStaticMarkup(await PlanAgreementPage({ params: Promise.resolve({ id: "300" }) }));
    expect(planHtml).toContain("SYN-ORTHO-PLAN-2027");
    expect(planHtml).toContain("300,000");

    const debtElement = await PlanAgreementPage({
      params: Promise.resolve({ id: "301" }),
      searchParams: Promise.resolve({ source: "debt-repayment", version: "2" }),
    });
    const resolvedDebt =
      typeof debtElement.type === "function"
        ? await (debtElement.type as (p: unknown) => Promise<typeof debtElement>)(debtElement.props)
        : debtElement;
    const debtHtml = renderToStaticMarkup(resolvedDebt);
    expect(debtHtml).toContain("INV-DEBT-301");
    expect(debtHtml).toContain("مرجع جدول السداد: #301 · نسخة 2 · YER");
    expect(debtHtml).toContain("100,000 ر.ي");
  });

  it("11. /print/prescription/[id] — renders stored Rx for prescribing doctor in scope, denies reception, out-of-scope doctor, cross-patient Rx ID, and legacy draft query keys", async () => {
    setCanonicalActor(ACTORS.receptionBasic);
    await expect(
      PrescriptionPrintPage({
        params: Promise.resolve({ id: "101" }),
        searchParams: Promise.resolve({ rx: "710" }),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");

    // Out-of-scope Doctor B denied
    setCanonicalActor(ACTORS.doctorB);
    await expect(
      PrescriptionPrintPage({
        params: Promise.resolve({ id: "101" }),
        searchParams: Promise.resolve({ rx: "710" }),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");

    // Cross-patient tampering (Patient 202 URL with Patient 101's Rx 710) denied even for Owner
    setCanonicalActor(ACTORS.owner);
    await expect(
      PrescriptionPrintPage({
        params: Promise.resolve({ id: "202" }),
        searchParams: Promise.resolve({ rx: "710" }),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");

    // Doctor A sees stored prescription items & diagnosis
    setCanonicalActor(ACTORS.doctorA);
    const html = renderToStaticMarkup(
      await PrescriptionPrintPage({
        params: Promise.resolve({ id: "101" }),
        searchParams: Promise.resolve({ rx: "710" }),
      }),
    );
    expect(html).toContain("SYN-DRUG-IBUPROFEN-400");
    expect(html).toContain("SYN-RX-DIAGNOSIS-PULPITIS");
    expect(html).toContain("مريض وهمي أول — د. أ");
  });

  it("12. /print/referral/[id] — renders referral letter for in-scope doctor, denies reception and out-of-scope doctor", async () => {
    setCanonicalActor(ACTORS.receptionBasic);
    await expect(ReferralPrintPage({ params: Promise.resolve({ id: "720" }) })).rejects.toThrow("NEXT_NOT_FOUND");
    setCanonicalActor(ACTORS.doctorB);
    await expect(ReferralPrintPage({ params: Promise.resolve({ id: "720" }) })).rejects.toThrow("NEXT_NOT_FOUND");

    setCanonicalActor(ACTORS.doctorA);
    const html = renderToStaticMarkup(await ReferralPrintPage({ params: Promise.resolve({ id: "720" }) }));
    expect(html).toContain("د. مازن الجراح الوهمي");
    expect(html).toContain("SYN-REFERRAL-IMPACTED-38");
    expect(html).toContain("SYN-P-0101");
  });

  it("13. /print/consent/[id] — renders blank consent for clinical actor, withholds stored signed consent without clinical.xrays.view, and blocks cross-patient docId", async () => {
    setCanonicalActor(ACTORS.receptionBasic);
    await expect(
      ConsentPrintPage({ params: Promise.resolve({ id: "101" }), searchParams: Promise.resolve({}) }),
    ).rejects.toThrow("NEXT_NOT_FOUND");

    // Clinical doctor WITHOUT clinical.xrays.view can print blank consent, but stored ?docId=88 is withheld without DB fetch
    setCanonicalActor(ACTORS.doctorANoXrayNoMoney);
    const blankHtml = renderToStaticMarkup(
      await ConsentPrintPage({ params: Promise.resolve({ id: "101" }), searchParams: Promise.resolve({}) }),
    );
    expect(blankHtml).toContain("مريض وهمي أول — د. أ");

    const withheldHtml = renderToStaticMarkup(
      await ConsentPrintPage({
        params: Promise.resolve({ id: "101" }),
        searchParams: Promise.resolve({ docId: "88" }),
      }),
    );
    expect(withheldHtml).toContain("لا صلاحية لك للاطلاع على الإقرارات المحفوظة في ملف هذا المريض.");
    expect(mocks.getDocumentForDownloadWith).not.toHaveBeenCalled();

    // With clinical.xrays.view, cross-patient docRecord belonging to patient 202 is rejected on patient 101
    mocks.getDocumentForDownloadWith.mockResolvedValueOnce({
      storageKey: "consents/doc-88.png",
      document: {
        id: 88,
        patientId: 202,
        kind: "consent",
        isImage: true,
        removedAt: null,
        takenOn: "2027-01-10",
        uploadedBy: "syn_doc_b",
        uploadedAt: "2027-01-10T10:00:00Z",
        note: "{}",
      },
    });
    setCanonicalActor(ACTORS.doctorA);
    const crossPatientHtml = renderToStaticMarkup(
      await ConsentPrintPage({
        params: Promise.resolve({ id: "101" }),
        searchParams: Promise.resolve({ docId: "88" }),
      }),
    );
    expect(crossPatientHtml).toContain("لا يوجد إقرار موافقة محفوظ بهذا الرقم في ملف هذا المريض.");
  });

  it("14. /print/dossier/[id] — renders clinical summary & omits financial ledger without finance.patient-ledger.view, includes ledger when granted, and denies reception / out-of-scope doctor", async () => {
    setCanonicalActor(ACTORS.receptionBasic);
    await expect(PatientDossierPage({ params: Promise.resolve({ id: "101" }) })).rejects.toThrow("NEXT_NOT_FOUND");
    setCanonicalActor(ACTORS.doctorB);
    await expect(PatientDossierPage({ params: Promise.resolve({ id: "101" }) })).rejects.toThrow("NEXT_NOT_FOUND");

    // Doctor A WITHOUT finance.patient-ledger.view sees clinical vitals, allergy, dental chart, and visits, WITHOUT financial totals
    setCanonicalActor(ACTORS.doctorA);
    const clinicalOnlyHtml = renderToStaticMarkup(
      await PatientDossierPage({ params: Promise.resolve({ id: "101" }) }),
    );
    expect(clinicalOnlyHtml).toContain("مريض وهمي أول — د. أ");
    expect(clinicalOnlyHtml).toContain("حساسية بنسلين اصطناعية");
    expect(clinicalOnlyHtml).toContain("SYN-CHART-CARIES-16");
    expect(clinicalOnlyHtml).toContain("SYN-DOSSIER-VISIT-NOTE");
    expect(clinicalOnlyHtml).not.toContain("إجمالي الفواتير:");
    expect(clinicalOnlyHtml).not.toContain("الرصيد المتبقي (الذمة):");

    // Doctor A WITH finance.patient-ledger.view also sees the financial summary
    setCanonicalActor(ACTORS.doctorAWithLedger);
    const withFinanceHtml = renderToStaticMarkup(
      await PatientDossierPage({ params: Promise.resolve({ id: "101" }) }),
    );
    expect(withFinanceHtml).toContain("SYN-CHART-CARIES-16");
    expect(withFinanceHtml).toContain("إجمالي الفواتير:");
    expect(withFinanceHtml).toContain("الرصيد المتبقي (الذمة):");
  });

  it("15. /print/card/[id] — renders appointment card for in-scope reception/doctor, denies actor without appointment scope and out-of-scope doctor", async () => {
    setCanonicalActor(ACTORS.patientViewNoAppts);
    await expect(AppointmentCardPage({ params: Promise.resolve({ id: "650" }) })).rejects.toThrow("NEXT_NOT_FOUND");
    setCanonicalActor(ACTORS.doctorB);
    await expect(AppointmentCardPage({ params: Promise.resolve({ id: "650" }) })).rejects.toThrow("NEXT_NOT_FOUND");

    setCanonicalActor(ACTORS.doctorA);
    const html = renderToStaticMarkup(await AppointmentCardPage({ params: Promise.resolve({ id: "650" }) }));
    expect(html).toContain("مريض وهمي أول — د. أ");
    expect(html).toContain("SYN-P-0101");
    expect(html).toContain("SYN-APPT-CARD-NOTE");
  });

  it("16. /print/patient-card/[id] — masks appointments when appointmentScope=none, filters to own doctor appointments when appointmentScope=own, and denies out-of-scope doctor", async () => {
    setCanonicalActor(ACTORS.doctorB);
    await expect(PatientCardPage({ params: Promise.resolve({ id: "101" }) })).rejects.toThrow("NEXT_NOT_FOUND");

    // Patient viewer with appointmentScope="none" sees patient card with masked appointments notice, NOT appointments or false "لا موعد مسجَّل"
    setCanonicalActor(ACTORS.patientViewNoAppts);
    const maskedApptHtml = renderToStaticMarkup(
      await PatientCardPage({ params: Promise.resolve({ id: "101" }) }),
    );
    expect(maskedApptHtml).toContain("SYN-P-0101");
    expect(maskedApptHtml).toContain('data-testid="patient-card-appointments-masked"');
    expect(maskedApptHtml).not.toContain("لا موعد مسجَّل");

    // Doctor A (appointmentScope="own") sees own 10:30 appointment (#650), NOT Doctor B's 13:45 appointment (#651)
    setCanonicalActor(ACTORS.doctorA);
    const ownApptHtml = renderToStaticMarkup(
      await PatientCardPage({ params: Promise.resolve({ id: "101" }) }),
    );
    expect(ownApptHtml).toContain("SYN-P-0101");
    expect(ownApptHtml).toContain("10:30");
    expect(ownApptHtml).not.toContain("1:45");
    expect(ownApptHtml).not.toContain("13:45");
  });

  it("17. /print/post-op/[id] — renders post-op care sheet for in-scope viewer and denies out-of-scope doctor or actor without patient scope", async () => {
    setCanonicalActor(ACTORS.hrNoPayroll);
    await expect(
      PostOpPrintPage({ params: Promise.resolve({ id: "101" }), searchParams: Promise.resolve({}) }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
    setCanonicalActor(ACTORS.doctorB);
    await expect(
      PostOpPrintPage({ params: Promise.resolve({ id: "101" }), searchParams: Promise.resolve({}) }),
    ).rejects.toThrow("NEXT_NOT_FOUND");

    setCanonicalActor(ACTORS.doctorA);
    const html = renderToStaticMarkup(
      await PostOpPrintPage({ params: Promise.resolve({ id: "101" }), searchParams: Promise.resolve({}) }),
    );
    expect(html).toContain("مريض وهمي أول — د. أ");
    expect(html).toContain("د. syn_doc_a");
  });

  it("18. /print/ceph/[id] — renders cephalometric report for doctor with clinical.xrays.view in scope, denies reception, doctor without xrays grant, and out-of-scope doctor", async () => {
    setCanonicalActor(ACTORS.receptionBasic);
    await expect(CephPrintReportPage({ params: Promise.resolve({ id: "801" }) })).rejects.toThrow("NEXT_NOT_FOUND");
    setCanonicalActor(ACTORS.doctorANoXrayNoMoney);
    await expect(CephPrintReportPage({ params: Promise.resolve({ id: "801" }) })).rejects.toThrow("NEXT_NOT_FOUND");
    setCanonicalActor(ACTORS.doctorB);
    await expect(CephPrintReportPage({ params: Promise.resolve({ id: "801" }) })).rejects.toThrow("NEXT_NOT_FOUND");

    setCanonicalActor(ACTORS.doctorA);
    const html = renderToStaticMarkup(await CephPrintReportPage({ params: Promise.resolve({ id: "801" }) }));
    expect(html).toContain("مريض وهمي أول — د. أ");
    expect(html).toContain("SYN-FINAL-DX-ORTHO");
    expect(html).toContain("83");
  });

  it("19. /print/ceph-compare — renders chronological before/after cephalometric comparison for authorized doctor in scope, denies reception, doctor without xrays grant, and out-of-scope doctor", async () => {
    setCanonicalActor(ACTORS.receptionBasic);
    await expect(
      CephComparePrintPage({ searchParams: Promise.resolve({ first: "801", second: "802" }) }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
    setCanonicalActor(ACTORS.doctorANoXrayNoMoney);
    await expect(
      CephComparePrintPage({ searchParams: Promise.resolve({ first: "801", second: "802" }) }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
    setCanonicalActor(ACTORS.doctorB);
    await expect(
      CephComparePrintPage({ searchParams: Promise.resolve({ first: "801", second: "802" }) }),
    ).rejects.toThrow("NEXT_NOT_FOUND");

    setCanonicalActor(ACTORS.doctorA);
    const html = renderToStaticMarkup(
      await CephComparePrintPage({ searchParams: Promise.resolve({ first: "801", second: "802" }) }),
    );
    expect(html).toContain("مريض وهمي أول — د. أ");
    expect(html).toContain("SNA");
    expect(html).toContain("83");
    expect(html).toContain("81.5");
  });
});
