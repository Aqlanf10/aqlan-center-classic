import { postgresDateOnly } from "./postgres-date-only";
import { MAX_ATTENDANCE_GRACE_MINS, normalizeHrPolicy } from "./hr-settings-policy";
/**
 * (HR-3 / HR-4) العقود، جداول العمل، الحضور والانصراف، والإجازات — **طبقة الخادم وقاعدة البيانات**.
 *
 * كل دالة هنا تلمس PostgreSQL (مباشرة أو عبر معاملة) وتُنفَّذ على الخادم حصرًا.
 * تضمن:
 * ١) كتابة التدقيق ذرّيًا داخل المعاملة نفسها (insertAuditRow(client, ...)) لتفادي الفقد أو الجمود.
 * ٢) التحقق الخادمي الصارم من هوية المستخدم وصلاحية جلسته ومنع الموافقة الذاتية.
 * ٣) الحفاظ على السجل الأصلي للحضور (raw punch log) ومنع الاستبدال الصامت بالتصحيحات المعتمدة.
 * ٤) منع التداخل والموافقة الذاتية غير المسموح بها في الإجازات مع سلامة الأرصدة عند التكرار أو الإلغاء.
 */

import { getPool, insertAuditRow, type DbClient } from "./db";
import { clinicDateString } from "./schedule";
import { withTransaction } from "./transactions";
import type { SessionPayload } from "./auth";
import type { AuditAction } from "./audit";
import { CLINIC_TIME_ZONE } from "./db";
import { governingContractToday, hasSalary } from "./hr-pay-terms";
import { revalidateSessionInTransaction } from "./session";
import { lockPersonIdentityForOperation } from "./hr-person-identity-schema-state";
import { assertDocumentedStaffForOperation, assertPersonMayApprove, captureRequestIdentity } from "./hr-person-identity-approval";
import type { HrDepartment } from "./hr-shared";
import { loadDoctorEffectiveCommissionPoliciesWith } from "./doctor-commission-policy-view";
import { sqlExcludeTrashedHrContract, sqlExcludeTrashedHrStaff } from "./owner-hr-trash-sql";
import {
  type HrContractTemplateKind,
  type HrContractStatus,
  type HrContractTermsPayload,
  type HrContractView,
  type HrWorkScheduleView,
  type HrAttendanceRecordView,
  type HrAttendanceCorrectionView,
  type HrLeaveBalanceView,
  type HrLeaveRequestView,
  type HrScheduleType,
  type HrAttendanceStatus,
  type HrLeaveTypeCode,
  type HrLeaveRequestStatus,
  calculateShiftAttendance,
  hrContractEditable,hrContractHasApproval,hrContractNextStatuses,HR_CANONICAL_CONTRACT_KINDS,hrContractPayMissing,
} from "./hr-contracts-attendance-shared";

export * from "./hr-contracts-attendance-shared";

export class HrContractMutationError extends Error {
  constructor(message:string,readonly status:400|401|403|404|409){super(message);}
}
export class HrWorkforceMutationError extends Error {
  constructor(message: string, readonly status: 401 | 403) { super(message); }
}
function assertWorkforceSessionCurrent(session: SessionPayload): void {
  if (session.expiresAt < Date.now()) throw new HrWorkforceMutationError("انتهت الجلسة أثناء العملية؛ لم تُحفظ التغييرات.", 401);
}
async function authorizeWorkforceMutation(client: DbClient, session: SessionPayload): Promise<void> {
  if (!(await revalidateSessionInTransaction(session, client))) {
    throw new HrWorkforceMutationError("انتهت الجلسة أو تغيّرت صلاحياتها؛ سجّل الدخول من جديد.", 401);
  }
}
/** The admitted server session is rechecked under the existing user SHARE lock.
 * Keep the route's role rules; time expiry after a domain-lock wait rolls back
 * every change and its audit together, including an idempotent decision replay. */
async function withWorkforceTransaction<T>(
  session: SessionPayload,
  allowedRoles: readonly string[],
  work: (client: DbClient) => Promise<T>,
): Promise<T> {
  if (!allowedRoles.includes(session.role)) throw new HrWorkforceMutationError("إدارة هذه العملية للمدير أو الدور المصرح به فقط.", 403);
  return withTransaction(getPool(), async client => {
    await lockPersonIdentityForOperation(client);
    await authorizeWorkforceMutation(client, session);
    const result = await work(client);
    assertWorkforceSessionCurrent(session);
    return result;
  });
}
async function authorizeContractMutation(client:DbClient,session:SessionPayload):Promise<SessionPayload>{
  const current=await revalidateSessionInTransaction(session,client);
  if(!current)throw new HrContractMutationError("انتهت الجلسة أو تغيرت صلاحياتها.",401);
  if(current.role!=="admin")throw new HrContractMutationError("إدارة العقود للمدير وحده.",403);
  return current;
}
function assertContractSessionCurrent(session:SessionPayload):void{
  if(session.expiresAt<Date.now())throw new HrContractMutationError("انتهت الجلسة أثناء العملية.",401);
}
function contractIdOf(value:number|string):number{
  const id=Number(value);if(!Number.isSafeInteger(id)||id<1)throw new HrContractMutationError("رقم العقد أو الموظف غير صالح.",400);return id;
}
const lifecycleOf=(row:Record<string,any>)=>({status:row.status as HrContractStatus,approvedBy:row.approved_by,approvedAt:row.approved_at});
async function lockContractStaff(client:DbClient,contractId:number){
  const discovered=(await client.query<{staff_id:number}>("SELECT staff_id FROM hr_contracts WHERE id=$1",[contractId])).rows[0];
  if(!discovered)throw new HrContractMutationError("العقد غير موجود.",404);
  const staff=await client.query("SELECT id FROM hr_staff WHERE id=$1 FOR UPDATE",[discovered.staff_id]);
  if(!staff.rows[0])throw new HrContractMutationError("الموظف غير موجود.",404);
  const trashCheck=(await client.query<{contract_trashed:boolean;staff_trashed:boolean}>(
    `SELECT NOT (${sqlExcludeTrashedHrContract("$1::bigint")}) AS contract_trashed,
            NOT (${sqlExcludeTrashedHrStaff("$2::bigint")}) AS staff_trashed`,
    [contractId,discovered.staff_id],
  )).rows[0];
  if(trashCheck?.contract_trashed)throw new HrContractMutationError("العقد موجود حاليًا في سلة محذوفات المالك؛ تجب استعادته أولًا قبل التعديل أو الاعتماد.",409);
  if(trashCheck?.staff_trashed)throw new HrContractMutationError("ملف الموظف موجود حاليًا في سلة محذوفات المالك؛ تجب استعادته أولًا.",409);
  return discovered.staff_id;
}
function verifyContractStaff(row:Record<string,any>|undefined,staffId:number){
  if(!row)throw new HrContractMutationError("العقد غير موجود.",404);
  if(row.staff_id!==staffId)throw new HrContractMutationError("تغير ارتباط العقد؛ أعد تحميله.",409);
}

/** Keep the profile a current projection of the governing contract, with an atomic change history. */
async function synchronizeContractPayTerms(client: DbClient, staffId: number, session: SessionPayload) {
  const staff = await client.query(`SELECT * FROM hr_staff WHERE id=$1 FOR UPDATE`, [staffId]);
  const governing = await governingContractToday(client,staffId,CLINIC_TIME_ZONE);
  if (!governing || !staff.rows[0]) return;
  const salary = hasSalary(governing.kind);
  if (salary && (governing.salaryMinor === null || !governing.currency || !governing.salaryPeriod)) {
    throw new Error("العقد يحتاج شروط أجر مكتملة قبل الاعتماد.");
  }
  const before = staff.rows[0];
  const values = [governing.kind,salary ? governing.salaryMinor : null,salary ? governing.currency : null,
    salary ? governing.salaryPeriod : null,salary ? governing.startDate : null];
  const changed = before.contract_kind !== values[0] || Number(before.salary_amount_minor) !== Number(values[1])
    || before.salary_currency !== values[2] || before.salary_period !== values[3]
    || (before.salary_effective_on == null ? null : postgresDateOnly(before.salary_effective_on)) !== values[4];
  if (!changed) return;
  await client.query(`UPDATE hr_staff SET contract_kind=$2,salary_amount_minor=$3,salary_currency=$4,
    salary_period=$5,salary_effective_on=$6,updated_at=NOW() WHERE id=$1`, [staffId,...values]);
  await client.query(`INSERT INTO hr_staff_changes (staff_id,actor,actor_role,action,field,old_value,new_value,reason)
    VALUES ($1,$2,$3,'pay_terms','pay_terms',$4,$5,$6)`, [staffId,session.username,session.role,
    JSON.stringify({kind:before.contract_kind,amountMinor:before.salary_amount_minor,currency:before.salary_currency,period:before.salary_period}),
    JSON.stringify({contractId:governing.id,kind:governing.kind,amountMinor:values[1],currency:values[2],period:values[3],effectiveOn:values[4]}),
    `مزامنة شروط العقد الحاكم ${governing.contractNumber}`]);
}

/* ── مساعدة التدقيق الذري مع المعاملة ─────────────────────────────────────── */

async function auditWithClient(
  client: DbClient,
  action: AuditAction,
  session: SessionPayload,
  entity: string,
  entityId: string | number,
  entityLabel: string,
  details?: Record<string, unknown>,
): Promise<void> {
  await insertAuditRow(client, {
    action,
    entity,
    entityId: String(entityId),
    entityLabel,
    details: details ?? null,
    actor: session.username,
    actorRole: session.role,
  });
}

/* ── ١. إدارة العقود ─────────────────────────────────────────────────────── */

export interface CreateContractInput {
  staffId: number | string;
  templateKind: HrContractTemplateKind;
  title: string;
  startDate: string;
  endDate?: string | null;
  probationEndDate?: string | null;
  noticePeriodDays?: number;
  termsPayload?: Record<string, unknown>;
  compensationKind: "commission" | "salary" | "salary_commission";
  baseSalaryMinor?: number | null;
  salaryCurrency?: string | null;
  salaryPeriod?: string | null;
  commissionRatePercent?: number | null;
  doctorPartyId?: number | null;
  notes?: string | null;
}

export interface UpdateContractInput {
  expectedUpdatedAt?: string;
  title?: string;
  startDate?: string;
  endDate?: string | null;
  probationEndDate?: string | null;
  noticePeriodDays?: number;
  termsPayload?: Record<string, unknown>;
  baseSalaryMinor?: number | null;
  salaryCurrency?: string | null;
  salaryPeriod?: string | null;
  commissionRatePercent?: number | null;
  doctorPartyId?: number | null;
  notes?: string | null;
  signedByStaff?: boolean;
  signedByCenter?: boolean;
}

export interface CreateAddendumInput {
  addendumReason: string;
  title: string;
  startDate: string;
  endDate?: string | null;
  termsPayload?: Record<string, unknown>;
  baseSalaryMinor?: number | null;
  salaryCurrency?: string | null;
  commissionRatePercent?: number | null;
  notes?: string | null;
  salaryPeriod?: string | null;
}

export async function listContracts(options?: {
  staffId?: number | string;
  status?: HrContractStatus;
  templateKind?: HrContractTemplateKind;
}): Promise<HrContractView[]> {
  const pool = getPool();
  const conditions: string[] = [
    sqlExcludeTrashedHrContract("c.id"),
    sqlExcludeTrashedHrStaff("s.id"),
  ];
  const params: unknown[] = [];

  if (options?.staffId) {
    params.push(Number(options.staffId));
    conditions.push(`c.staff_id = $${params.length}`);
  }
  if (options?.status) {
    params.push(options.status);
    conditions.push(`c.status = $${params.length}`);
  }
  if (options?.templateKind) {
    params.push(options.templateKind);
    conditions.push(`c.template_kind = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const query = `
    SELECT c.*, s.full_name as staff_name, s.job_title as staff_job_title, s.department as staff_department
    FROM hr_contracts c
    JOIN hr_staff s ON s.id = c.staff_id
    ${whereClause}
    ORDER BY c.created_at DESC
  `;

  const { rows } = await pool.query(query, params);
  return rows.map(mapContractRow);
}

export async function getContract(id: number | string): Promise<HrContractView | null> {
  const contractId = Number(id);
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT c.*, s.full_name as staff_name, s.job_title as staff_job_title, s.department as staff_department
     FROM hr_contracts c
     JOIN hr_staff s ON s.id = c.staff_id
     WHERE c.id = $1
       AND ${sqlExcludeTrashedHrContract("c.id")}
       AND ${sqlExcludeTrashedHrStaff("s.id")}`,
    [contractId],
  );
  if (!rows[0]) return null;
  return mapContractRow(rows[0]);
}

export const getContractById = getContract;

export async function createContract(
  input: CreateContractInput,
  session: SessionPayload,
): Promise<HrContractView> {
  const staffId = contractIdOf(input.staffId);
  return withTransaction(getPool(), async (client) => {
    session=await authorizeContractMutation(client,session);
    if(!HR_CANONICAL_CONTRACT_KINDS.some(kind=>kind===input.templateKind))throw new HrContractMutationError("نوع قالب العقد غير صالح.",400);
    const staff=await client.query("SELECT id FROM hr_staff WHERE id=$1 FOR UPDATE",[staffId]);
    if(!staff.rows[0])throw new HrContractMutationError("الموظف غير موجود.",404);
    assertContractSessionCurrent(session);
    // Existing SERIAL is a concurrency-safe allocator, including after deletion.
    // Allocation gaps after rollback are intentional; approved numbers are never renumbered.
    const allocated=(await client.query<{id:number}>("SELECT nextval(pg_get_serial_sequence('hr_contracts','id'))::int AS id")).rows[0].id;
    const nextSeq = allocated.toString().padStart(4, "0");
    const datePrefix = new Date().toISOString().slice(0, 7).replace("-", "");
    const contractNumber = `CTR-${datePrefix}-${nextSeq}`;

    const enrichedTerms = await attachCommissionPolicySnapshotIfApplicable(
      client,
      input.termsPayload ?? {},
      input.compensationKind,
      input.doctorPartyId ?? null,
    );
    const { rows } = await client.query(
      `INSERT INTO hr_contracts (
        id, staff_id, contract_number, template_kind, title, status, start_date, end_date,
        probation_end_date, notice_period_days, terms_payload, compensation_kind,
        base_salary_minor, salary_currency, salary_period, commission_rate_percent,
        doctor_party_id, notes, created_by
      ) VALUES ($18, $1, $2, $3, $4, 'draft', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
      RETURNING *`,
      [
        staffId,
        contractNumber,
        input.templateKind,
        input.title.trim(),
        input.startDate,
        input.endDate ?? null,
        input.probationEndDate ?? null,
        input.noticePeriodDays ?? 30,
        JSON.stringify(enrichedTerms),
        input.compensationKind,
        input.baseSalaryMinor ?? null,
        input.salaryCurrency ?? null,
        input.salaryPeriod ?? null,
        input.commissionRatePercent ?? null,
        input.doctorPartyId ?? null,
        input.notes ?? null,
        session.username,
        allocated,
      ],
    );

    const contract = mapContractRow(rows[0]);
    await auditWithClient(
      client,
      "hr.contract.create",
      session,
      "hr_contract",
      contract.id,
      `${contract.contractNumber} (${contract.title})`,
      { staffId, templateKind: input.templateKind },
    );

    assertContractSessionCurrent(session);
    return contract;
  });
}

export async function updateContract(
  id: number | string,
  input: UpdateContractInput,
  session: SessionPayload,
): Promise<HrContractView> {
  const contractId = contractIdOf(id);
  return withTransaction(getPool(), async (client) => {
    session=await authorizeContractMutation(client,session);
    const staffId=await lockContractStaff(client,contractId);
    const { rows: currentRows } = await client.query(
      `SELECT * FROM hr_contracts WHERE id = $1 FOR UPDATE`,
      [contractId],
    );
    if (!currentRows[0]) throw new Error("العقد غير موجود.");
    const current = currentRows[0];
    verifyContractStaff(current,staffId);assertContractSessionCurrent(session);
    if (!hrContractEditable(lifecycleOf(current))) {
      throw new Error("لا يمكن تعديل بنود عقد معتمد أو نشط مباشرة؛ استخدم إنشاء ملحق عقد.");
    }

    if(input.expectedUpdatedAt!==undefined && input.expectedUpdatedAt!==new Date(current.updated_at).toISOString())throw new HrContractMutationError("تغيّرت المسودة منذ فتحها. أعد فتحها لمراجعة القيم الحالية قبل الحفظ.",409);

    const { rows } = await client.query(
      `UPDATE hr_contracts
       SET title = COALESCE($1, title),
           start_date = COALESCE($2, start_date),
           end_date = CASE WHEN $16::boolean THEN $3 ELSE end_date END,
           probation_end_date = CASE WHEN $17::boolean THEN $4 ELSE probation_end_date END,
           notice_period_days = COALESCE($5, notice_period_days),
           terms_payload = CASE WHEN $6::jsonb IS NOT NULL THEN $6::jsonb ELSE terms_payload END,
           base_salary_minor = CASE WHEN $18::boolean THEN $7 ELSE base_salary_minor END,
           salary_currency = CASE WHEN $19::boolean THEN $8 ELSE salary_currency END,
           salary_period = CASE WHEN $20::boolean THEN $9 ELSE salary_period END,
           commission_rate_percent = CASE WHEN $21::boolean THEN $10 ELSE commission_rate_percent END,
           doctor_party_id = CASE WHEN $22::boolean THEN $11 ELSE doctor_party_id END,
           notes = CASE WHEN $23::boolean THEN $12 ELSE notes END,
           signed_by_staff = COALESCE($13, signed_by_staff),
           signed_by_center = COALESCE($14, signed_by_center),
           updated_at = NOW()
       WHERE id = $15
       RETURNING *`,
      [
        input.title?.trim() ?? null,
        input.startDate ?? null,
        input.endDate ?? null,
        input.probationEndDate ?? null,
        input.noticePeriodDays ?? null,
        input.termsPayload ? JSON.stringify(input.termsPayload) : null,
        input.baseSalaryMinor ?? null,
        input.salaryCurrency ?? null,
        input.salaryPeriod ?? null,
        input.commissionRatePercent ?? null,
        input.doctorPartyId ?? null,
        input.notes ?? null,
        input.signedByStaff ?? null,
        input.signedByCenter ?? null,
        contractId,
        Object.prototype.hasOwnProperty.call(input,"endDate"),
        Object.prototype.hasOwnProperty.call(input,"probationEndDate"),
        Object.prototype.hasOwnProperty.call(input,"baseSalaryMinor"),
        Object.prototype.hasOwnProperty.call(input,"salaryCurrency"),
        Object.prototype.hasOwnProperty.call(input,"salaryPeriod"),
        Object.prototype.hasOwnProperty.call(input,"commissionRatePercent"),
        Object.prototype.hasOwnProperty.call(input,"doctorPartyId"),
        Object.prototype.hasOwnProperty.call(input,"notes"),
      ],
    );

    const contract = mapContractRow(rows[0]);
    await auditWithClient(
      client,
      "hr.contract.update",
      session,
      "hr_contract",
      contract.id,
      `${contract.contractNumber} (${contract.title})`,
      { contractId },
    );

    assertContractSessionCurrent(session);
    return contract;
  });
}

function assertContractPayComplete(current:Record<string,any>):void{
    const missing=hrContractPayMissing({compensationKind:current.compensation_kind,baseSalaryMinor:current.base_salary_minor===null?null:Number(current.base_salary_minor),salaryCurrency:current.salary_currency,salaryPeriod:current.salary_period,commissionRatePercent:current.commission_rate_percent===null?null:Number(current.commission_rate_percent),doctorPartyId:current.doctor_party_id===null?null:Number(current.doctor_party_id)});
    if(missing.length)throw new HrContractMutationError(`شروط الأجر غير مكتملة: ${missing.join("، ")}. أكمل المسودة قبل الاعتماد.`,409);
}

export async function approveContract(
  contractId: number | string,
  session: SessionPayload,
): Promise<HrContractView> {
  const cId = contractIdOf(contractId);
  return withTransaction(getPool(), async (client) => {
    session=await authorizeContractMutation(client,session);
    const staffId=await lockContractStaff(client,cId);
    const { rows: currentRows } = await client.query(
      `SELECT * FROM hr_contracts WHERE id = $1 FOR UPDATE`,
      [cId],
    );
    if (!currentRows[0]) throw new Error("العقد غير موجود.");
    const current = currentRows[0];
    verifyContractStaff(current,staffId);assertContractSessionCurrent(session);
    if (current.status === "approved") {
      return mapContractRow(current);
    }
    if(!hrContractNextStatuses(lifecycleOf(current)).includes("approved"))throw new HrContractMutationError("لا يمكن اعتماد العقد من حالته الحالية؛ العقد المعتمد يُعدّل بملحق.",409);

    assertContractPayComplete(current);

    const { rows } = await client.query(
      `UPDATE hr_contracts
       SET status = 'approved', approved_by = $1, approved_at = NOW(), updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [session.username, cId],
    );

    await synchronizeContractPayTerms(client,Number(rows[0].staff_id),session);
    const contract = mapContractRow(rows[0]);
    await auditWithClient(
      client,
      "hr.contract.approve",
      session,
      "hr_contract",
      contract.id,
      contract.contractNumber,
    );
    assertContractSessionCurrent(session);
    return contract;
  });
}

export async function transitionContractStatus(
  id: number | string,
  newStatus: HrContractStatus,
  reason: string,
  session: SessionPayload,
): Promise<HrContractView> {
  const cId = contractIdOf(id);
  if (newStatus === "approved") {
    return approveContract(cId, session);
  }

  return withTransaction(getPool(), async (client) => {
    session=await authorizeContractMutation(client,session);
    const staffId=await lockContractStaff(client,cId);
    const { rows: currentRows } = await client.query(
      `SELECT * FROM hr_contracts WHERE id = $1 FOR UPDATE`,
      [cId],
    );
    if (!currentRows[0]) throw new Error("العقد غير موجود.");
    verifyContractStaff(currentRows[0],staffId);assertContractSessionCurrent(session);
    if(currentRows[0].status===newStatus)return mapContractRow(currentRows[0]);
    if(!hrContractNextStatuses(lifecycleOf(currentRows[0])).includes(newStatus))throw new HrContractMutationError("انتقال الحالة غير مسموح. لا يُعاد العقد المعتمد إلى مسودة؛ استخدم ملحقًا لتعديل بنوده.",409);
    if(newStatus==="active")assertContractPayComplete(currentRows[0]);

    const { rows } = await client.query(
      `UPDATE hr_contracts
       SET status = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [newStatus, cId],
    );

    if (newStatus === "active") await synchronizeContractPayTerms(client,Number(rows[0].staff_id),session);
    const contract = mapContractRow(rows[0]);
    const action = newStatus === "active" ? "hr.contract.approve" : newStatus === "terminated" ? "hr.contract.terminate" : "hr.contract.update";
    await auditWithClient(
      client,
      action,
      session,
      "hr_contract",
      contract.id,
      `${contract.contractNumber} -> ${newStatus}`,
      { oldStatus: currentRows[0].status, newStatus, reason: reason.trim() },
    );
    assertContractSessionCurrent(session);
    return contract;
  });
}

export async function createContractAddendum(
  parentContractId: number | string,
  input: CreateAddendumInput,
  session: SessionPayload,
): Promise<HrContractView> {
  const pId = contractIdOf(parentContractId);
  return withTransaction(getPool(), async (client) => {
    session=await authorizeContractMutation(client,session);
    const staffId=await lockContractStaff(client,pId);
    const { rows: parentRows } = await client.query(
      `SELECT * FROM hr_contracts WHERE id = $1 FOR UPDATE`,
      [pId],
    );
    if (!parentRows[0]) throw new Error("العقد الأصلي غير موجود.");
    const parent = parentRows[0];
    verifyContractStaff(parent,staffId);assertContractSessionCurrent(session);
    if(!hrContractHasApproval(lifecycleOf(parent)))throw new HrContractMutationError("الملحق يرتبط بعقد معتمد؛ يمكن تعديل المسودة مباشرة.",409);
    if(typeof input.addendumReason!=="string"||!input.addendumReason.trim())throw new HrContractMutationError("اكتب سبب الملحق.",400);
    // Staff then parent lock is shared by every contract writer. Existing sibling
    // addenda contribute to allocation; no second child reuses parent.version+1.
    const latest=(await client.query<{version:number}>("SELECT MAX(version_number)::int AS version FROM hr_contracts WHERE id=$1 OR parent_contract_id=$1",[pId])).rows[0].version;
    const newVersion = latest + 1;
    if(!Number.isSafeInteger(newVersion)||newVersion<2||newVersion>2147483647)throw new HrContractMutationError("تجاوز تسلسل الملحقات الحد المسموح.",409);
    const addendumNumber = `${parent.contract_number}-A${newVersion}`;

    const { rows } = await client.query(
      `INSERT INTO hr_contracts (
        staff_id, contract_number, template_kind, title, status, start_date, end_date,
        probation_end_date, notice_period_days, terms_payload, compensation_kind,
        base_salary_minor, salary_currency, salary_period, commission_rate_percent,
        doctor_party_id, parent_contract_id, version_number, addendum_reason, notes, created_by
      ) VALUES ($1, $2, $3, $4, 'draft', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
      RETURNING *`,
      [
        parent.staff_id,
        addendumNumber,
        parent.template_kind,
        input.title.trim(),
        input.startDate,
        input.endDate ?? parent.end_date,
        parent.probation_end_date,
        parent.notice_period_days,
        JSON.stringify(input.termsPayload ?? parent.terms_payload),
        parent.compensation_kind,
        input.baseSalaryMinor !== undefined ? input.baseSalaryMinor : parent.base_salary_minor,
        input.salaryCurrency ?? parent.salary_currency,
        input.salaryPeriod ?? parent.salary_period,
        input.commissionRatePercent !== undefined ? input.commissionRatePercent : parent.commission_rate_percent,
        parent.doctor_party_id,
        pId,
        newVersion,
        input.addendumReason.trim(),
        input.notes ?? null,
        session.username,
      ],
    );

    const contract = mapContractRow(rows[0]);
    await auditWithClient(
      client,
      "hr.contract.addendum",
      session,
      "hr_contract",
      contract.id,
      `${contract.contractNumber} (ملحق للإصدار ${parent.version_number})`,
      { parentContractId: pId, reason: input.addendumReason },
    );
    assertContractSessionCurrent(session);
    return contract;
  });
}

export async function listContractAddenda(
  parentContractId: number | string,
): Promise<HrContractView[]> {
  const pId = Number(parentContractId);
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT c.*, s.full_name as staff_name, s.job_title as staff_job_title, s.department as staff_department
     FROM hr_contracts c
     JOIN hr_staff s ON s.id = c.staff_id
     WHERE c.parent_contract_id = $1
       AND ${sqlExcludeTrashedHrContract("c.id")}
       AND ${sqlExcludeTrashedHrStaff("s.id")}
     ORDER BY c.version_number ASC`,
    [pId],
  );
  return rows.map(mapContractRow);
}

async function attachCommissionPolicySnapshotIfApplicable(
  client: DbClient,
  termsPayload: Record<string, unknown>,
  compensationKind: string,
  doctorPartyId: number | null,
): Promise<Record<string, unknown>> {
  if (compensationKind === "salary" || !doctorPartyId || termsPayload.commissionPolicySnapshot) {
    return termsPayload;
  }
  try {
    const policies = await loadDoctorEffectiveCommissionPoliciesWith(client);
    const policy = policies.get(doctorPartyId);
    if (!policy || policy.status === "conflict") return termsPayload;
    return {
      ...termsPayload,
      commissionPolicySnapshot: {
        ratePercent: policy.generalPercent,
        modeLabelAr: policy.modeLabelAr,
        basis: policy.basis,
        basisLabelAr: policy.basisLabelAr,
        deductLabCost: policy.deductLabCost,
        deductMaterialCost: policy.deductMaterialCost,
        effectiveFrom: policy.effectiveFrom,
        customServiceCount: policy.customServiceCount,
        categoryRateCount: policy.categoryRateCount,
        summaryAr: policy.summaryAr,
        capturedAt: new Date().toISOString(),
      },
    };
  } catch {
    return termsPayload;
  }
}

function mapContractRow(row: Record<string, unknown>): HrContractView {
  return {
    id: Number(row.id),
    staffId: Number(row.staff_id),
    staffName: (row.staff_name as string) ?? undefined,
    staffJobTitle: row.staff_job_title ? String(row.staff_job_title) : null,
    staffDepartment: (row.staff_department as HrDepartment | null) ?? undefined,
    contractNumber: String(row.contract_number),
    templateKind: row.template_kind as HrContractTemplateKind,
    title: String(row.title),
    status: row.status as HrContractStatus,
    startDate: postgresDateOnly(row.start_date),
    endDate: row.end_date ? postgresDateOnly(row.end_date) : null,
    probationEndDate: row.probation_end_date ? postgresDateOnly(row.probation_end_date) : null,
    noticePeriodDays: Number(row.notice_period_days ?? 30),
    termsPayload: (typeof row.terms_payload === "object" && row.terms_payload !== null
      ? row.terms_payload
      : JSON.parse(String(row.terms_payload ?? "{}"))) as HrContractTermsPayload,
    compensationKind: row.compensation_kind as HrContractView["compensationKind"],
    baseSalaryMinor: row.base_salary_minor !== null ? Number(row.base_salary_minor) : null,
    salaryCurrency: row.salary_currency ? String(row.salary_currency) : null,
    salaryPeriod: row.salary_period ? String(row.salary_period) : null,
    commissionRatePercent: row.commission_rate_percent !== null ? Number(row.commission_rate_percent) : null,
    doctorPartyId: row.doctor_party_id ? Number(row.doctor_party_id) : null,
    parentContractId: row.parent_contract_id ? Number(row.parent_contract_id) : null,
    versionNumber: Number(row.version_number ?? 1),
    addendumReason: row.addendum_reason ? String(row.addendum_reason) : null,
    approvedBy: row.approved_by ? String(row.approved_by) : null,
    approvedAt: row.approved_at ? new Date(row.approved_at as string).toISOString() : null,
    signedAt: row.signed_at ? new Date(row.signed_at as string).toISOString() : null,
    signedByStaff: Boolean(row.signed_by_staff),
    signedByCenter: Boolean(row.signed_by_center),
    attachmentRefs: (Array.isArray(row.attachment_refs)
      ? row.attachment_refs
      : JSON.parse(String(row.attachment_refs ?? "[]"))) as HrContractView["attachmentRefs"],
    notes: row.notes ? String(row.notes) : null,
    createdBy: String(row.created_by),
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}

/* ── ٢. جداول الدوام والورديات ───────────────────────────────────────────── */

export interface CreateScheduleInput {
  staffId?: number | string | null;
  department?: string | null;
  name: string;
  scheduleType: HrScheduleType;
  effectiveFrom: string;
  effectiveTo?: string | null;
  workingDays: number[];
  shiftStartTime: string;
  shiftEndTime: string;
  secondShiftStart?: string | null;
  secondShiftEnd?: string | null;
  gracePeriodMins?: number;
  expectedDailyHours?: number;
  crossesMidnight?: boolean;
}

export type UpdateScheduleInput = Partial<CreateScheduleInput> & { isActive?: boolean };

function validateSchedule(input: CreateScheduleInput): void {
  const minute = (value: unknown): number => {
    if (typeof value !== "string" || !/^\d{2}:\d{2}(?::00)?$/.test(value)) throw new Error("وقت الوردية غير صالح.");
    const [h,m] = value.split(":").map(Number);
    if (h > 23 || m > 59) throw new Error("وقت الوردية غير صالح.");
    return h*60+m;
  };
  if (!Array.isArray(input.workingDays) || !input.workingDays.length || input.workingDays.some(day=>!Number.isInteger(day)||day<0||day>6)) throw new Error("حدد أيام عمل صالحة.");
  const start=minute(input.shiftStartTime), end=minute(input.shiftEndTime);
  if (start===end || (end<start && !input.crossesMidnight)) throw new Error("حدد عبور منتصف الليل للوردية الليلية.");
  if (input.gracePeriodMins !== undefined && (!Number.isInteger(input.gracePeriodMins)||input.gracePeriodMins<0||input.gracePeriodMins>MAX_ATTENDANCE_GRACE_MINS)) throw new Error("سماح الحضور غير صالح.");
  if (input.expectedDailyHours !== undefined && (!Number.isFinite(input.expectedDailyHours)||input.expectedDailyHours<=0||input.expectedDailyHours>24)) throw new Error("ساعات العمل اليومية غير صالحة.");
  if (input.scheduleType === "split" || input.secondShiftStart || input.secondShiftEnd) {
    const secondStart=minute(input.secondShiftStart),secondEnd=minute(input.secondShiftEnd);
    if (input.crossesMidnight || end<=start || secondStart<end || secondEnd<=secondStart) throw new Error("حدد فترتين مرتبتين بلا تداخل في اليوم نفسه؛ تقسيم الوردية الليلية يحتاج سياسة مستقلة.");
  }
}

export async function listSchedules(options?: {
  staffId?: number | string;
  department?: string;
  isActive?: boolean;
  isDefault?: boolean;
}): Promise<HrWorkScheduleView[]> {
  const pool = getPool();
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (options?.staffId) {
    params.push(Number(options.staffId));
    conditions.push(`ws.staff_id = $${params.length}`);
  }
  if (options?.department) {
    params.push(options.department);
    conditions.push(`ws.department = $${params.length}`);
  }
  if (options?.isActive !== undefined) {
    params.push(options.isActive);
    conditions.push(`ws.is_active = $${params.length}`);
  }
  if (options?.isDefault === true) {
    conditions.push(`ws.staff_id IS NULL`);
  } else if (options?.isDefault === false) {
    conditions.push(`ws.staff_id IS NOT NULL`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const query = `
    SELECT ws.*, s.full_name as staff_name
    FROM hr_work_schedules ws
    LEFT JOIN hr_staff s ON s.id = ws.staff_id
    ${whereClause}
    ORDER BY ws.is_active DESC, ws.effective_from DESC
  `;

  const { rows } = await pool.query(query, params);
  return rows.map(mapScheduleRow);
}

export const listWorkSchedules = listSchedules;

export async function getWorkScheduleById(id: number | string): Promise<HrWorkScheduleView | null> {
  const schedId = Number(id);
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT ws.*, s.full_name as staff_name
     FROM hr_work_schedules ws
     LEFT JOIN hr_staff s ON s.id = ws.staff_id
     WHERE ws.id = $1`,
    [schedId],
  );
  if (!rows[0]) return null;
  return mapScheduleRow(rows[0]);
}

export async function createSchedule(
  input: CreateScheduleInput,
  session: SessionPayload,
): Promise<HrWorkScheduleView> {
  const staffId = input.staffId !== undefined && input.staffId !== null ? Number(input.staffId) : null;
  return withWorkforceTransaction(session, ["admin"], async (client) => {
    if (staffId !== null) await assertDocumentedStaffForOperation(client, staffId);
    const policy = await client.query("SELECT value FROM hr_settings WHERE key='attendance_policy' FOR SHARE");
    const grace = input.gracePeriodMins ?? (policy.rows[0] ? normalizeHrPolicy("attendance_policy", policy.rows[0].value).lateGraceMins as number : 0);
    validateSchedule({...input, gracePeriodMins: grace});
    const { rows } = await client.query(
      `INSERT INTO hr_work_schedules (
        staff_id, department, name, schedule_type, effective_from, effective_to,
        working_days, shift_start_time, shift_end_time, second_shift_start, second_shift_end,
        grace_period_mins, expected_daily_hours, crosses_midnight, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
      RETURNING *`,
      [
        staffId,
        input.department ?? null,
        input.name.trim(),
        input.scheduleType,
        input.effectiveFrom,
        input.effectiveTo ?? null,
        JSON.stringify(input.workingDays),
        input.shiftStartTime,
        input.shiftEndTime,
        input.secondShiftStart ?? null,
        input.secondShiftEnd ?? null,
        grace,
        input.expectedDailyHours ?? 8.00,
        input.crossesMidnight ?? false,
        session.username,
      ],
    );

    const schedule = mapScheduleRow(rows[0]);
    await auditWithClient(
      client,
      "hr.schedule.create",
      session,
      "hr_work_schedule",
      schedule.id,
      schedule.name,
      { scheduleType: input.scheduleType, staffId },
    );
    return schedule;
  });
}

export async function createWorkSchedule(
  input: CreateScheduleInput,
  session: SessionPayload,
): Promise<HrWorkScheduleView> {
  return createSchedule(input, session);
}

export async function updateWorkSchedule(
  id: number | string,
  input: UpdateScheduleInput,
  session: SessionPayload,
): Promise<HrWorkScheduleView> {
  const schedId = Number(id);
  return withWorkforceTransaction(session, ["admin"], async (client) => {
    const { rows: currentRows } = await client.query(
      `SELECT * FROM hr_work_schedules WHERE id = $1 FOR UPDATE`,
      [schedId],
    );
    if (!currentRows[0]) throw new Error("جدول الدوام غير موجود.");
    if ((await client.query("SELECT id FROM hr_attendance_records WHERE schedule_id=$1 LIMIT 1", [schedId])).rows.length) throw new Error("الجدول مستخدم في سجل حضور؛ أنشئ جدولًا جديدًا بتاريخ سريان بدل تعديل التاريخ.");
    const current = mapScheduleRow(currentRows[0]);
    // Resolve omitted endpoints from the locked row; explicit null clears them.
    // Validate and persist the same pair, rather than losing null in COALESCE.
    const secondShiftStart = input.secondShiftStart === undefined ? current.secondShiftStart : input.secondShiftStart;
    const secondShiftEnd = input.secondShiftEnd === undefined ? current.secondShiftEnd : input.secondShiftEnd;
    validateSchedule({...current, ...input, secondShiftStart, secondShiftEnd});

    const staffId = input.staffId !== undefined ? (input.staffId ? Number(input.staffId) : null) : undefined;

    const { rows } = await client.query(
      `UPDATE hr_work_schedules
       SET staff_id = COALESCE($1, staff_id),
           department = COALESCE($2, department),
           name = COALESCE($3, name),
           schedule_type = COALESCE($4, schedule_type),
           effective_from = COALESCE($5, effective_from),
           effective_to = COALESCE($6, effective_to),
           working_days = CASE WHEN $7::jsonb IS NOT NULL THEN $7::jsonb ELSE working_days END,
           shift_start_time = COALESCE($8, shift_start_time),
           shift_end_time = COALESCE($9, shift_end_time),
           second_shift_start = $10,
           second_shift_end = $11,
           grace_period_mins = COALESCE($12, grace_period_mins),
           expected_daily_hours = COALESCE($13, expected_daily_hours),
           crosses_midnight = COALESCE($14, crosses_midnight),
           is_active = COALESCE($15, is_active),
           updated_at = NOW()
       WHERE id = $16
       RETURNING *`,
      [
        staffId ?? null,
        input.department ?? null,
        input.name?.trim() ?? null,
        input.scheduleType ?? null,
        input.effectiveFrom ?? null,
        input.effectiveTo ?? null,
        input.workingDays ? JSON.stringify(input.workingDays) : null,
        input.shiftStartTime ?? null,
        input.shiftEndTime ?? null,
        secondShiftStart,
        secondShiftEnd,
        input.gracePeriodMins ?? null,
        input.expectedDailyHours ?? null,
        input.crossesMidnight ?? null,
        input.isActive ?? null,
        schedId,
      ],
    );

    const schedule = mapScheduleRow(rows[0]);
    await auditWithClient(
      client,
      "hr.schedule.update",
      session,
      "hr_work_schedule",
      schedule.id,
      schedule.name,
      { scheduleId: schedId },
    );
    return schedule;
  });
}

function mapScheduleRow(row: Record<string, unknown>): HrWorkScheduleView {
  return {
    id: Number(row.id),
    staffId: row.staff_id ? Number(row.staff_id) : null,
    staffName: (row.staff_name as string) ?? null,
    department: (row.department as HrDepartment | null) ?? null,
    name: String(row.name),
    scheduleType: row.schedule_type as HrScheduleType,
    effectiveFrom: String(row.effective_from),
    effectiveTo: row.effective_to ? String(row.effective_to) : null,
    workingDays: Array.isArray(row.working_days) ? row.working_days : JSON.parse(String(row.working_days ?? "[]")),
    shiftStartTime: String(row.shift_start_time),
    shiftEndTime: String(row.shift_end_time),
    secondShiftStart: row.second_shift_start ? String(row.second_shift_start) : null,
    secondShiftEnd: row.second_shift_end ? String(row.second_shift_end) : null,
    gracePeriodMins: Number(row.grace_period_mins ?? 15),
    expectedDailyHours: Number(row.expected_daily_hours ?? 8),
    crossesMidnight: Boolean(row.crosses_midnight),
    isActive: Boolean(row.is_active),
    createdBy: String(row.created_by),
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}

/* ── ٣. الحضور والانصراف والتصحيحات ──────────────────────────────────────── */

export interface AttendancePunchInput {
  staffId: number | string;
  punchType: "check_in" | "check_out";
  punchTime?: string;
  source?: string;
  note?: string | null;
  ipAddress?: string | null;
}

export interface RequestCorrectionInput {
  attendanceRecordId: number | string;
  fieldCorrected: "check_in" | "check_out" | "status" | "overtime" | "all";
  newCheckIn?: string | null;
  newCheckOut?: string | null;
  newStatus?: HrAttendanceStatus | string | null;
  reason: string;
}

export async function listAttendanceRecords(options: {
  date?: string;
  startDate?: string;
  endDate?: string;
  staffId?: number | string;
  department?: string;
  status?: HrAttendanceStatus;
}): Promise<HrAttendanceRecordView[]> {
  const pool = getPool();
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (options.date) {
    params.push(options.date);
    conditions.push(`ar.attendance_date = $${params.length}`);
  }
  if (options.startDate) {
    params.push(options.startDate);
    conditions.push(`ar.attendance_date >= $${params.length}`);
  }
  if (options.endDate) {
    params.push(options.endDate);
    conditions.push(`ar.attendance_date <= $${params.length}`);
  }
  if (options.staffId) {
    params.push(Number(options.staffId));
    conditions.push(`ar.staff_id = $${params.length}`);
  }
  if (options.department) {
    params.push(options.department);
    conditions.push(`s.department = $${params.length}`);
  }
  if (options.status) {
    params.push(options.status);
    conditions.push(`ar.status = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const query = `
    SELECT ar.*, s.full_name as staff_name, s.job_title as staff_job_title, s.department
    FROM hr_attendance_records ar
    JOIN hr_staff s ON s.id = ar.staff_id
    ${whereClause}
    ORDER BY ar.attendance_date DESC, s.full_name ASC
  `;

  const { rows } = await pool.query(query, params);
  return rows.map(mapAttendanceRow);
}

export async function recordAttendance(
  input: {
    staffId: number | string;
    attendanceDate: string;
    checkIn?: string | null;
    checkOut?: string | null;
    status?: HrAttendanceStatus;
    notes?: string | null;
  },
  session: SessionPayload,
): Promise<HrAttendanceRecordView> {
  return withWorkforceTransaction(session, ["admin", "reception"], client => recordAttendanceInTx(client, input, session));
}

async function recordAttendanceInTx(client: DbClient, input: {staffId: number | string; attendanceDate: string; checkIn?: string | null; checkOut?: string | null; status?: HrAttendanceStatus; notes?: string | null}, session: SessionPayload, rawPunch?: {type: "check_in" | "check_out"; time: string}): Promise<HrAttendanceRecordView> {
    const staffId = Number(input.staffId);
    await assertDocumentedStaffForOperation(client, staffId);
    const schedule = await attendanceSchedule(client, staffId, input.attendanceDate);
    if (schedule?.second_shift_start && !rawPunch) throw new Error("سجل بصمات كل فترة؛ زوج واحد لا يمثل يومًا بفترتين.");
    let workMins = 0;
    let lateMins = 0;
    let earlyExitMins = 0;
    let overtimeMins = 0;
    let calculatedStatus = input.status ?? "present";
    let isIncomplete = false;

    if (Boolean(input.checkIn) !== Boolean(input.checkOut)) {
      isIncomplete = true;
      calculatedStatus = "incomplete";
    } else if (input.checkIn && input.checkOut && schedule) {
      const calc = calculateShiftAttendance({
        checkIn: new Date(input.checkIn),
        checkOut: new Date(input.checkOut),
        scheduledStart: schedule.shift_start_time,
        scheduledEnd: schedule.shift_end_time,
        graceMins: schedule.grace_period_mins ?? 15,
        crossesMidnight: schedule.crosses_midnight ?? false,
        timeZone: CLINIC_TIME_ZONE,
      });
      workMins = calc.workMinutes;
      lateMins = calc.lateMinutes;
      earlyExitMins = calc.earlyExitMinutes;
      overtimeMins = calc.overtimeMinutes;
      if (!input.status) calculatedStatus = calc.status;
    }

    if (input.checkIn && input.checkOut && !schedule) workMins = Math.max(0,Math.round((Date.parse(input.checkOut)-Date.parse(input.checkIn))/60000));
    const { rows } = await client.query(
      `INSERT INTO hr_attendance_records (
        staff_id, schedule_id, attendance_date, status, check_in_raw, check_out_raw,
        check_in_actual, check_out_actual, work_minutes, late_minutes, early_exit_minutes,
        overtime_minutes, is_incomplete, source, notes, created_by
      ) VALUES ($1, $2, $3, $4, $14, $15, $5, $6, $7, $8, $9, $10, $11, 'manual', $12, $13)
      ON CONFLICT (staff_id, attendance_date) DO UPDATE
      SET schedule_id = COALESCE(hr_attendance_records.schedule_id, EXCLUDED.schedule_id),
          check_out_raw = COALESCE(hr_attendance_records.check_out_raw, EXCLUDED.check_out_raw),
          check_in_raw = COALESCE(hr_attendance_records.check_in_raw, EXCLUDED.check_in_raw),
          check_in_actual = COALESCE(EXCLUDED.check_in_actual, hr_attendance_records.check_in_actual),
          check_out_actual = COALESCE(EXCLUDED.check_out_actual, hr_attendance_records.check_out_actual),
          status = EXCLUDED.status,
          work_minutes = EXCLUDED.work_minutes,
          late_minutes = EXCLUDED.late_minutes,
          early_exit_minutes = EXCLUDED.early_exit_minutes,
          overtime_minutes = EXCLUDED.overtime_minutes,
          is_incomplete = EXCLUDED.is_incomplete,
          notes = COALESCE(EXCLUDED.notes, hr_attendance_records.notes),
          updated_at = NOW()
      RETURNING *`,
      [
        staffId,
        schedule?.id ?? null,
        input.attendanceDate,
        calculatedStatus,
        input.checkIn ? new Date(input.checkIn) : null,
        input.checkOut ? new Date(input.checkOut) : null,
        workMins,
        lateMins,
        earlyExitMins,
        overtimeMins,
        isIncomplete,
        input.notes ?? null,
        session.username,
        // Effective timestamps can contain approved corrections. Only the incoming
        // physical/manual punch supplies new evidence; the opposite raw side stays null.
        rawPunch ? (rawPunch.type === "check_in" ? new Date(rawPunch.time) : null) : (input.checkIn ? new Date(input.checkIn) : null),
        rawPunch ? (rawPunch.type === "check_out" ? new Date(rawPunch.time) : null) : (input.checkOut ? new Date(input.checkOut) : null),
      ],
    );

    const fullRes = await client.query(
      `SELECT ar.*, s.full_name as staff_name, s.job_title as staff_job_title, s.department
       FROM hr_attendance_records ar
       JOIN hr_staff s ON s.id = ar.staff_id
       WHERE ar.id = $1`,
      [rows[0].id],
    );

    const record = mapAttendanceRow(fullRes.rows[0]);
    await auditWithClient(
      client,
      "hr.attendance.record",
      session,
      "hr_attendance_record",
      record.id,
      `${record.staffName} (${record.attendanceDate})`,
      { status: record.status, workMinutes: record.workMinutes },
    );
    return record;
}

/** Existing attendance keeps its chosen schedule; a new day selects the effective assignment. */
async function attendanceSchedule(client: DbClient, staffId: number, date: string) {
  const {rows} = await client.query(`SELECT ws.* FROM hr_work_schedules ws JOIN hr_staff s ON s.id=$1
    LEFT JOIN hr_attendance_records ar ON ar.staff_id=s.id AND ar.attendance_date=$2::date
    WHERE (ar.schedule_id IS NOT NULL AND ws.id=ar.schedule_id) OR
      (ar.schedule_id IS NULL AND ws.is_active AND ws.effective_from<=$2::date AND (ws.effective_to IS NULL OR ws.effective_to>=$2::date)
       AND (ws.staff_id=$1 OR (ws.staff_id IS NULL AND ws.department=s.department)))
    ORDER BY ws.staff_id NULLS LAST,ws.effective_from DESC,ws.id DESC LIMIT 1 FOR SHARE OF ws`,[staffId,date]);
  return rows[0] ?? null;
}
async function attendanceView(client: DbClient, id: number) {
  const {rows} = await client.query(`SELECT ar.*,s.full_name AS staff_name,s.job_title AS staff_job_title,s.department
    FROM hr_attendance_records ar JOIN hr_staff s ON s.id=ar.staff_id WHERE ar.id=$1`,[id]);
  return mapAttendanceRow(rows[0]);
}
async function calculateSplitPunches(
  client: DbClient,
  record: HrAttendanceRecordView,
  schedule: {
    shift_start_time: string;
    shift_end_time: string;
    second_shift_start: string;
    second_shift_end: string;
    grace_period_mins?: number;
  },
  session: SessionPayload,
) {
  // At a shared boundary, close the first pair before opening the next one.
  // Both typed events must exist; ordering never supplies a missing punch.
  const {rows} = await client.query(`SELECT DISTINCT punch_type,punched_at FROM hr_attendance_punch_events
    WHERE attendance_id=$1 ORDER BY punched_at,punch_type DESC`,[record.id]);
  // The existing correction form has only one pair. Never overwrite an approved
  // correction with a raw aggregate, or pretend that it can correct a split day.
  // Migration 0050 marks historical applied corrections as approved. The decision
  // status is authoritative; approved_at also records rejection decisions.
  if ((await client.query("SELECT id FROM hr_attendance_corrections WHERE attendance_id=$1 AND status='approved' LIMIT 1",[record.id])).rows.length) return attendanceView(client,record.id);
  const pairs: {checkIn:Date;checkOut:Date}[]=[];
  let incoming:Date|null=null, ambiguous=false;
  for(const event of rows){
    if(event.punch_type==='check_in'){
      if(incoming) ambiguous=true;
      incoming=new Date(event.punched_at);
    }else if(incoming){pairs.push({checkIn:incoming,checkOut:new Date(event.punched_at)});incoming=null;}
    else ambiguous=true;
  }
  const clock=(date:Date)=>new Intl.DateTimeFormat('en-GB',{timeZone:CLINIC_TIME_ZONE,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(date);
  const secondStart=String(schedule.second_shift_start).slice(0,5);
  const firstEnd=String(schedule.shift_end_time).slice(0,5);
  const segments=pairs.map(pair=>clock(pair.checkIn)>=firstEnd?1:0);
  // An unpaired gap cannot become paid work merely because a later exit exists.
  if(new Set(segments).size!==segments.length || pairs.some((pair,i)=>segments[i]===0 && clock(pair.checkOut)>secondStart)) ambiguous=true;
  const incomplete=ambiguous || !!incoming || pairs.length!==2;
  let workMinutes=0,lateMinutes=0,earlyExitMinutes=0,overtimeMinutes=0;
  if(!ambiguous && pairs.length<=2){
    for(const [i,pair] of pairs.entries()){
      const calc=calculateShiftAttendance({...pair,scheduledStart:segments[i]===0?schedule.shift_start_time:schedule.second_shift_start,
        scheduledEnd:segments[i]===0?schedule.shift_end_time:schedule.second_shift_end,graceMins:schedule.grace_period_mins ?? 0,
        crossesMidnight:false,timeZone:CLINIC_TIME_ZONE});
      workMinutes+=calc.workMinutes;lateMinutes+=calc.lateMinutes;earlyExitMinutes+=calc.earlyExitMinutes;overtimeMinutes+=calc.overtimeMinutes;
    }
  }
  const firstIn=rows.find(row=>row.punch_type==='check_in')?.punched_at ?? null;
  const lastOut=[...rows].reverse().find(row=>row.punch_type==='check_out')?.punched_at ?? null;
  await client.query(`UPDATE hr_attendance_records SET check_in_actual=$2,check_out_actual=$3,work_minutes=$4,
    late_minutes=$5,early_exit_minutes=$6,overtime_minutes=$7,is_incomplete=$8,status=$9 WHERE id=$1`,
    [record.id,firstIn,lastOut,workMinutes,lateMinutes,earlyExitMinutes,overtimeMinutes,incomplete,
     incomplete?'incomplete':lateMinutes?'late':earlyExitMinutes?'early_exit':'present']);
  await auditWithClient(client,'hr.attendance.record', session,'hr_attendance_record',record.id,
    `${record.staffName} (${record.attendanceDate})`,{calculation:'split',workMinutes,isIncomplete:incomplete});
  return attendanceView(client,record.id);
}

export async function recordAttendancePunch(
  input: AttendancePunchInput,
  session: SessionPayload,
): Promise<HrAttendanceRecordView> {
  if (input.punchType !== "check_in" && input.punchType !== "check_out") throw new Error("نوع البصمة غير صالح.");
  const staffId = Number(input.staffId);
  const instant = new Date(input.punchTime || new Date().toISOString());
  if (!Number.isFinite(instant.getTime()) || !Number.isSafeInteger(staffId) || staffId<1) throw new Error("بصمة غير صالحة.");
  const punchIso = instant.toISOString();
  let dateStr = clinicDateString(instant, CLINIC_TIME_ZONE);
  return withWorkforceTransaction(session, ["admin", "reception"], async client => {
    const staff = await client.query("SELECT id FROM hr_staff WHERE id=$1 FOR UPDATE",[staffId]);
    if (!staff.rows[0]) throw new Error("الموظف غير موجود.");
    // Select the previous overnight window even when its first entry is missing.
    const previousDate=new Date(Date.parse(`${dateStr}T00:00:00Z`)-86400000).toISOString().slice(0,10);
    const previousSchedule=await attendanceSchedule(client,staffId,previousDate);
    const clock=new Intl.DateTimeFormat('en-GB',{timeZone:CLINIC_TIME_ZONE,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(instant);
    if(previousSchedule?.crosses_midnight && clock<=String(previousSchedule.shift_end_time).slice(0,5)
       && previousSchedule.working_days.includes(new Date(`${previousDate}T00:00:00Z`).getUTCDay())) dateStr=previousDate;
    // A checkout can complete a scheduled night shift from the prior clinic date.
    const prior = await client.query(`SELECT ar.* FROM hr_attendance_records ar LEFT JOIN hr_work_schedules ws ON ws.id=ar.schedule_id
      WHERE ar.staff_id=$1 AND (ar.attendance_date=$2::date OR
        EXISTS (SELECT 1 FROM hr_attendance_punch_events e WHERE e.attendance_id=ar.id AND e.punch_type=$3 AND e.punched_at=$4::timestamptz) OR
        ($3='check_out' AND ws.crosses_midnight AND ar.attendance_date=$2::date-1 AND ar.check_in_actual IS NOT NULL AND (ar.check_out_actual IS NULL OR ar.check_out_raw IS NULL OR ar.check_out_raw=$4::timestamptz)))
      ORDER BY (EXISTS (SELECT 1 FROM hr_attendance_punch_events e WHERE e.attendance_id=ar.id AND e.punch_type=$3 AND e.punched_at=$4::timestamptz)
          OR ($3='check_out' AND COALESCE(ar.check_out_raw=$4::timestamptz,false))) DESC,
        (ar.attendance_date=$2::date AND ar.check_in_actual IS NOT NULL AND ar.check_in_actual<=$4::timestamptz) DESC,
        ar.attendance_date ASC LIMIT 1 FOR UPDATE OF ar`,[staffId,dateStr,input.punchType,punchIso]);
    const row = prior.rows[0];
    if (row?.status === 'on_leave') throw new Error("يوجد طلب إجازة معتمد؛ راجعه قبل تسجيل حضور.");
    const attendanceDate = row?.attendance_date == null ? dateStr : postgresDateOnly(row.attendance_date);
    const checkIn = row?.check_in_actual ? new Date(row.check_in_actual).toISOString() : input.punchType==='check_in' ? punchIso : null;
    const checkOut = row?.check_out_actual ? new Date(row.check_out_actual).toISOString() : input.punchType==='check_out' ? punchIso : null;
    if (checkIn && checkOut && Date.parse(checkOut)<Date.parse(checkIn)) throw new Error("وقت الخروج يسبق الدخول.");
    const duplicate=row && (await client.query("SELECT id FROM hr_attendance_punch_events WHERE attendance_id=$1 AND punch_type=$2 AND punched_at=$3::timestamptz LIMIT 1",[row.id,input.punchType,punchIso])).rows.length;
    const schedule=await attendanceSchedule(client,staffId,attendanceDate);
    const correctedSplit=row && schedule?.second_shift_start && (await client.query("SELECT id FROM hr_attendance_corrections WHERE attendance_id=$1 AND status='approved' LIMIT 1",[row.id])).rows.length;
    if(correctedSplit) await client.query(`UPDATE hr_attendance_records SET check_in_raw=COALESCE(check_in_raw,$2),check_out_raw=COALESCE(check_out_raw,$3) WHERE id=$1`,[row.id,input.punchType==='check_in'?punchIso:null,input.punchType==='check_out'?punchIso:null]);
    const record = duplicate || correctedSplit ? await attendanceView(client,row.id) : await recordAttendanceInTx(client,{staffId,attendanceDate,checkIn,checkOut,notes:input.note},session,{type:input.punchType,time:punchIso});
    await client.query(`INSERT INTO hr_attendance_punch_events(attendance_id,staff_id,punch_type,punched_at,source,note,recorded_by)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,[record.id,staffId,input.punchType,punchIso,input.source || 'manual',input.note ?? null,session.username]);
    if(duplicate) return record;
    return schedule?.second_shift_start && schedule?.second_shift_end ? calculateSplitPunches(client,record,schedule,session) : record;
  });
}

async function assertSinglePairCorrection(client: DbClient, scheduleId: number | null) {
  if(!scheduleId) return;
  const {rows}=await client.query("SELECT second_shift_start FROM hr_work_schedules WHERE id=$1",[scheduleId]);
  if(rows[0]?.second_shift_start) throw new Error("تصحيح يوم بفترتين يحتاج تصحيح كل فترة؛ النموذج الحالي ذو زوج واحد لا يغيّر هذا السجل.");
}

export async function correctAttendanceRecord(
  attendanceId: number | string,
  input: {
    fieldCorrected: "check_in" | "check_out" | "status" | "overtime" | "all";
    newCheckIn?: string | null;
    newCheckOut?: string | null;
    newStatus?: HrAttendanceStatus | string;
    reason: string;
  },
  session: SessionPayload,
): Promise<HrAttendanceRecordView> {
  const attId = Number(attendanceId);
  return withWorkforceTransaction(session, ["admin"], async (client) => {
    const { rows: currRows } = await client.query(
      `SELECT ar.*, s.full_name as staff_name, s.job_title as staff_job_title, s.department, s.user_id as staff_user_id
       FROM hr_attendance_records ar
       JOIN hr_staff s ON s.id = ar.staff_id
       WHERE ar.id = $1 FOR UPDATE`,
      [attId],
    );
    if (!currRows[0]) throw new Error("سجل الحضور غير موجود.");
    const curr = currRows[0];
    await assertSinglePairCorrection(client,curr.schedule_id);

    await assertPersonMayApprove(client, { actorUserId: session.userId, subjectStaffId: curr.staff_id, hasRequest: false });
    // منع الموافقة الذاتية على تصحيح الحضور
    if (curr.staff_user_id === session.userId) {
      throw new Error("لا يجوز اعتماد تصحيح الحضور ذاتيًا.");
    }

    const newIn = input.newCheckIn !== undefined ? (input.newCheckIn ? new Date(input.newCheckIn) : null) : curr.check_in_actual;
    const newOut = input.newCheckOut !== undefined ? (input.newCheckOut ? new Date(input.newCheckOut) : null) : curr.check_out_actual;
    const newStatus = input.newStatus ?? curr.status;

    const identityEvidence = await captureRequestIdentity(client, curr.staff_id, session.userId);
    // تسجيل التصحيح في سجل التصحيحات append-only
    await client.query(
      `INSERT INTO hr_attendance_corrections (
        attendance_id, staff_id, field_corrected, old_check_in, new_check_in,
        old_check_out, new_check_out, old_status, new_status, reason,
        requested_by, approved_by, approved_at${identityEvidence ? ",requester_user_id,identity_evidence" : ""}
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW()${identityEvidence ? ",$13,$14::jsonb" : ""})`,
      [
        attId,
        curr.staff_id,
        input.fieldCorrected,
        curr.check_in_actual,
        newIn,
        curr.check_out_actual,
        newOut,
        curr.status,
        newStatus,
        input.reason.trim(),
        session.username,
        session.username,
        ...(identityEvidence ? [session.userId,JSON.stringify(identityEvidence)] : []),
      ],
    );

    // تطبيق التصحيح على السجل الفعلي مع بقاء raw دون تغيير
    const { rows: updatedRows } = await client.query(
      `UPDATE hr_attendance_records
       SET check_in_actual = $1, check_out_actual = $2, status = $3, is_incomplete = $4, updated_at = NOW()
       WHERE id = $5
       RETURNING *`,
      [newIn, newOut, newStatus, Boolean(newIn && !newOut), attId],
    );

    const updated = mapAttendanceRow({ ...curr, ...updatedRows[0] });
    await auditWithClient(
      client,
      "hr.attendance.correct",
      session,
      "hr_attendance_record",
      attId,
      `${updated.staffName} (${updated.attendanceDate})`,
      { reason: input.reason, field: input.fieldCorrected },
    );
    return updated;
  });
}

export async function requestAttendanceCorrection(
  input: RequestCorrectionInput,
  session: SessionPayload,
): Promise<HrAttendanceCorrectionView> {
  if (session.role !== "admin") throw new Error("طلب التصحيح للمدير وحده.");
  if (!input.reason?.trim() || input.reason.length>500 || !["check_in","check_out","all","status","overtime"].includes(input.fieldCorrected)) throw new Error("طلب تصحيح غير صالح.");
  const attId = Number(input.attendanceRecordId);
  return withWorkforceTransaction(session, ["admin"], async (client) => {
    const { rows: currRows } = await client.query(
      `SELECT ar.*, s.full_name as staff_name, s.user_id as staff_user_id
       FROM hr_attendance_records ar
       JOIN hr_staff s ON s.id = ar.staff_id
       WHERE ar.id = $1 FOR UPDATE`,
      [attId],
    );
    if (!currRows[0]) throw new Error("سجل الحضور غير موجود.");
    const curr = currRows[0];
    await assertSinglePairCorrection(client,curr.schedule_id);

    const newIn = input.newCheckIn ? new Date(input.newCheckIn) : null;
    const newOut = input.newCheckOut ? new Date(input.newCheckOut) : null;

    const identityEvidence = await captureRequestIdentity(client, curr.staff_id, session.userId);
    const { rows } = await client.query(
      `INSERT INTO hr_attendance_corrections (
        attendance_id, staff_id, field_corrected, old_check_in, new_check_in,
        old_check_out, new_check_out, old_status, new_status, reason,
        requested_by, approved_by, approved_at, status${identityEvidence ? ",requester_user_id,identity_evidence" : ""}
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL, NULL, 'pending'${identityEvidence ? " ,$12,$13::jsonb" : ""})
      RETURNING *`,
      [
        attId,
        curr.staff_id,
        input.fieldCorrected,
        curr.check_in_actual,
        newIn,
        curr.check_out_actual,
        newOut,
        curr.status,
        input.newStatus ?? curr.status,
        input.reason.trim(),
        session.username,
        ...(identityEvidence ? [session.userId,JSON.stringify(identityEvidence)] : []),
      ],
    );

    const corr = mapCorrectionRow({ ...rows[0], staff_name: curr.staff_name });
    await auditWithClient(
      client,
      "hr.attendance.correct",
      session,
      "hr_attendance_correction",
      corr.id,
      `${curr.staff_name} (${input.fieldCorrected})`,
      { attendanceId: attId, reason: input.reason },
    );
    return corr;
  });
}

export async function listAttendanceCorrections(options?: {
  staffId?: number | string;
  status?: string;
}): Promise<HrAttendanceCorrectionView[]> {
  const pool = getPool();
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (options?.staffId) {
    params.push(Number(options.staffId));
    conditions.push(`c.staff_id = $${params.length}`);
  }

  if (options?.status) { params.push(options.status); conditions.push(`c.status = $${params.length}`); }
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const { rows } = await pool.query(
    `SELECT c.*, s.full_name as staff_name
     FROM hr_attendance_corrections c
     JOIN hr_staff s ON s.id = c.staff_id
     ${whereClause}
     ORDER BY c.created_at DESC`,
    params,
  );
  return rows.map(mapCorrectionRow);
}

export async function decideAttendanceCorrection(
  id: number | string,
  decision: "approved" | "rejected",
  reason: string | null,
  session: SessionPayload,
): Promise<HrAttendanceCorrectionView> {
  if (session.role !== "admin") throw new Error("اعتماد التصحيح للمدير وحده.");
  if (decision !== "approved" && decision !== "rejected") throw new Error("قرار غير صالح.");
  const corrId = Number(id);
  return withWorkforceTransaction(session, ["admin"], async (client) => {
    const { rows: corrRows } = await client.query(
      `SELECT c.*, s.full_name as staff_name, s.user_id as staff_user_id
       FROM hr_attendance_corrections c
       JOIN hr_staff s ON s.id = c.staff_id
       WHERE c.id = $1 FOR UPDATE`,
      [corrId],
    );
    if (!corrRows[0]) throw new Error("طلب تصحيح الحضور غير موجود.");
    const corr = corrRows[0];

    if (decision === "approved") await assertPersonMayApprove(client, { actorUserId: session.userId, subjectStaffId: corr.staff_id, requesterUserId: corr.requester_user_id, evidence: corr.identity_evidence, hasRequest: true });
    // منع الموافقة الذاتية
    if (decision === "approved" && (corr.requested_by === session.username || corr.staff_user_id === session.userId)) {
      throw new Error("لا يجوز اعتماد تصحيح الحضور ذاتيًا.");
    }
    if (corr.status !== "pending") { if (corr.status === decision) return mapCorrectionRow(corr); throw new Error("حُسم طلب التصحيح سابقًا."); }

    if (decision === "approved") {
      const {rows:[attendance]} = await client.query("SELECT * FROM hr_attendance_records WHERE id=$1 FOR UPDATE",[corr.attendance_id]);
      await assertSinglePairCorrection(client,attendance.schedule_id);
      const iso = (value: unknown) => value ? new Date(value as string).toISOString() : null;
      if (iso(attendance.check_in_actual)!==iso(corr.old_check_in) || iso(attendance.check_out_actual)!==iso(corr.old_check_out) || attendance.status!==corr.old_status) throw new Error("تغيّر سجل الحضور؛ اطلب تصحيحًا جديدًا.");
      const checkIn = corr.new_check_in ?? attendance.check_in_actual, checkOut = corr.new_check_out ?? attendance.check_out_actual;
      if (checkIn && checkOut && new Date(checkOut).getTime()<new Date(checkIn).getTime()) throw new Error("وقت الخروج يسبق الدخول.");
      const {rows:[schedule]} = await client.query("SELECT * FROM hr_work_schedules WHERE id=$1",[attendance.schedule_id]);
      const calculated = calculateShiftAttendance({checkIn:checkIn?new Date(checkIn):null,checkOut:checkOut?new Date(checkOut):null,scheduledStart:schedule?.shift_start_time ?? "00:00",scheduledEnd:schedule?.shift_end_time ?? "23:59",graceMins:schedule?.grace_period_mins ?? 0,crossesMidnight:schedule?.crosses_midnight ?? false,timeZone:CLINIC_TIME_ZONE});
      await client.query(`UPDATE hr_attendance_records SET check_in_actual=$1,check_out_actual=$2,status=$3,
        work_minutes=$4,late_minutes=$5,early_exit_minutes=$6,overtime_minutes=$7,is_incomplete=$8,updated_at=NOW() WHERE id=$9`,
        [checkIn,checkOut,corr.new_status!==corr.old_status?corr.new_status:calculated.status,calculated.workMinutes,schedule?calculated.lateMinutes:0,schedule?calculated.earlyExitMinutes:0,schedule?calculated.overtimeMinutes:0,calculated.isIncomplete,corr.attendance_id]);
    }

    const { rows } = await client.query(
      `UPDATE hr_attendance_corrections
       SET approved_by = $1, approved_at = NOW(), status=$3, decision_reason=$4
       WHERE id = $2
       RETURNING *`,
      [session.username, corrId, decision, reason],
    );

    const result = mapCorrectionRow({ ...rows[0], staff_name: corr.staff_name });
    await auditWithClient(
      client,
      "hr.attendance.correct",
      session,
      "hr_attendance_correction",
      corrId,
      `${corr.staff_name} (${decision})`,
      { decision, reason },
    );
    return result;
  });
}

function mapCorrectionRow(row: Record<string, unknown>): HrAttendanceCorrectionView {
  return {
    id: Number(row.id),
    attendanceId: Number(row.attendance_id),
    staffId: Number(row.staff_id),
    staffName: (row.staff_name as string) ?? undefined,
    fieldCorrected: row.field_corrected as HrAttendanceCorrectionView["fieldCorrected"],
    oldCheckIn: row.old_check_in ? new Date(row.old_check_in as string).toISOString() : null,
    newCheckIn: row.new_check_in ? new Date(row.new_check_in as string).toISOString() : null,
    oldCheckOut: row.old_check_out ? new Date(row.old_check_out as string).toISOString() : null,
    newCheckOut: row.new_check_out ? new Date(row.new_check_out as string).toISOString() : null,
    oldStatus: row.old_status ? String(row.old_status) : null,
    newStatus: row.new_status ? String(row.new_status) : null,
    reason: String(row.reason),
    requestedBy: String(row.requested_by),
    approvedBy: row.approved_by ? String(row.approved_by) : null,
    approvedAt: row.approved_at ? new Date(row.approved_at as string).toISOString() : null,
    status: row.status as "pending" | "approved" | "rejected",
    decisionReason: row.decision_reason ? String(row.decision_reason) : null,
    createdAt: new Date(row.created_at as string).toISOString(),
  };
}

function mapAttendanceRow(row: Record<string, unknown>): HrAttendanceRecordView {
  return {
    id: Number(row.id),
    staffId: Number(row.staff_id),
    staffName: String(row.staff_name ?? ""),
    staffJobTitle: String(row.staff_job_title ?? ""),
    department: row.department as HrDepartment,
    scheduleId: row.schedule_id ? Number(row.schedule_id) : null,
    attendanceDate: postgresDateOnly(row.attendance_date),
    status: row.status as HrAttendanceStatus,
    checkInRaw: row.check_in_raw ? new Date(row.check_in_raw as string).toISOString() : null,
    checkOutRaw: row.check_out_raw ? new Date(row.check_out_raw as string).toISOString() : null,
    checkInActual: row.check_in_actual ? new Date(row.check_in_actual as string).toISOString() : null,
    checkOutActual: row.check_out_actual ? new Date(row.check_out_actual as string).toISOString() : null,
    workMinutes: Number(row.work_minutes ?? 0),
    lateMinutes: Number(row.late_minutes ?? 0),
    earlyExitMinutes: Number(row.early_exit_minutes ?? 0),
    overtimeMinutes: Number(row.overtime_minutes ?? 0),
    overtimeApproved: Boolean(row.overtime_approved),
    overtimeApprovedBy: row.overtime_approved_by ? String(row.overtime_approved_by) : null,
    overtimeApprovedAt: row.overtime_approved_at ? new Date(row.overtime_approved_at as string).toISOString() : null,
    isIncomplete: Boolean(row.is_incomplete),
    source: row.source as HrAttendanceRecordView["source"],
    notes: row.notes ? String(row.notes) : null,
    createdBy: String(row.created_by),
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}

/* ── ٤. الإجازات والأرصدة والطلبات ────────────────────────────────────────── */

export async function listLeaveTypes(): Promise<Array<{
  id: number;
  code: HrLeaveTypeCode;
  nameAr: string;
  isPaid: boolean;
  defaultDaysPerYear: number | null;
  allowNegative: boolean;
  requiresAttachment: boolean;
}>> {
  const pool = getPool();
  const { rows } = await pool.query(`SELECT * FROM hr_leave_types ORDER BY id ASC`);
  return rows.map((r) => ({
    id: Number(r.id),
    code: r.code as HrLeaveTypeCode,
    nameAr: String(r.name_ar),
    isPaid: Boolean(r.is_paid),
    defaultDaysPerYear: r.default_days_per_year !== null ? Number(r.default_days_per_year) : null,
    allowNegative: Boolean(r.allow_negative),
    requiresAttachment: Boolean(r.requires_attachment),
  }));
}

export async function listLeaveBalances(
  optionsOrStaffId?: number | string | { staffId?: number | string; year?: number },
  maybeYear?: number,
  session?: SessionPayload,
): Promise<HrLeaveBalanceView[]> {
  const pool = getPool();
  const conditions: string[] = [];
  const params: unknown[] = [];

  let staffId: number | undefined;
  let year: number | undefined;

  if (typeof optionsOrStaffId === "object" && optionsOrStaffId !== null) {
    if (optionsOrStaffId.staffId !== undefined) staffId = Number(optionsOrStaffId.staffId);
    if (optionsOrStaffId.year !== undefined) year = Number(optionsOrStaffId.year);
  } else if (optionsOrStaffId !== undefined) {
    staffId = Number(optionsOrStaffId);
    if (maybeYear !== undefined) year = Number(maybeYear);
  }

  if (staffId !== undefined) {
    params.push(staffId);
    conditions.push(`lb.staff_id = $${params.length}`);
  }
  if (year !== undefined) {
    params.push(year);
    conditions.push(`lb.year = $${params.length}`);
  }

  if (session && session.role !== "admin") { params.push(session.userId); conditions.push(`s.user_id = $${params.length}`); }
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const query = `
    SELECT lb.*, s.full_name as staff_name, lt.name_ar as leave_type_name
    FROM hr_leave_balances lb
    JOIN hr_staff s ON s.id = lb.staff_id
    JOIN hr_leave_types lt ON lt.code = lb.leave_type_code
    ${whereClause}
    ORDER BY lb.year DESC, s.full_name ASC
  `;

  const { rows } = await pool.query(query, params);
  return rows.map(mapLeaveBalanceRow);
}

export async function adjustLeaveBalance(
  staffIdOrInput: number | string | {
    staffId: number | string;
    leaveTypeCode: string;
    year: number;
    allocatedDays: number;
    carriedOverDays?: number;
    effectiveFrom?: string;
    effectiveTo?: string;
  },
  leaveTypeCodeOrSession?: string | SessionPayload,
  year?: number,
  allocatedDays?: number,
  reason?: string,
  session?: SessionPayload,
): Promise<HrLeaveBalanceView> {
  let sId: number;
  let code: string;
  let yr: number;
  let days: number;
  let sess: SessionPayload;

  if (typeof staffIdOrInput === "object" && staffIdOrInput !== null) {
    sId = Number(staffIdOrInput.staffId);
    code = staffIdOrInput.leaveTypeCode;
    yr = Number(staffIdOrInput.year);
    days = Number(staffIdOrInput.allocatedDays);
    sess = leaveTypeCodeOrSession as SessionPayload;
  } else {
    sId = Number(staffIdOrInput);
    code = String(leaveTypeCodeOrSession);
    yr = Number(year);
    days = Number(allocatedDays);
    sess = session!;
  }

  if (sess.role!=="admin" || !Number.isSafeInteger(sId) || sId<1 || !Number.isInteger(yr) || yr<2000 || yr>9999 || !Number.isFinite(days) || days<0 || days>366) throw new Error("تخصيص رصيد غير صالح أو غير مصرح به.");
  return withWorkforceTransaction(sess, ["admin"], async (client) => {
    await client.query("SELECT id FROM hr_staff WHERE id=$1 FOR UPDATE",[sId]);
    await assertDocumentedStaffForOperation(client, sId);
    const existing = await client.query("SELECT * FROM hr_leave_balances WHERE staff_id=$1 AND leave_type_code=$2 AND year=$3 FOR UPDATE",[sId,code,yr]);
    const pending = Number((await client.query("SELECT COALESCE(SUM(days_count),0) AS days FROM hr_leave_requests WHERE staff_id=$1 AND leave_type_code=$2 AND EXTRACT(YEAR FROM start_date)=$3 AND status IN ('pending','under_review')",[sId,code,yr])).rows[0].days);
    if (days+Number(existing.rows[0]?.carried_over_days ?? 0)<Number(existing.rows[0]?.used_days ?? 0)+pending) throw new Error("الرصيد المخصص أقل من الأيام المستخدمة والمعلقة.");
    const effFrom = `${yr}-01-01`;
    const effTo = `${yr}-12-31`;

    const { rows } = await client.query(
      `INSERT INTO hr_leave_balances (
        staff_id, leave_type_code, year, allocated_days, effective_from, effective_to, pending_days
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (staff_id, leave_type_code, year) DO UPDATE
      SET allocated_days = EXCLUDED.allocated_days, pending_days = EXCLUDED.pending_days, updated_at = NOW()
      RETURNING *`,
      [sId, code, yr, days, effFrom, effTo, pending],
    );

    const balanceRes = await client.query(
      `SELECT lb.*, s.full_name as staff_name, lt.name_ar as leave_type_name
       FROM hr_leave_balances lb
       JOIN hr_staff s ON s.id = lb.staff_id
       JOIN hr_leave_types lt ON lt.code = lb.leave_type_code
       WHERE lb.id = $1`,
      [rows[0].id],
    );

    const balance = mapLeaveBalanceRow(balanceRes.rows[0]);
    await auditWithClient(
      client,
      "hr.leave.balance_adjust",
      sess,
      "hr_leave_balance",
      balance.id,
      `${balance.staffName} (${balance.leaveTypeName} ${yr}: ${days} يوم)`,
      { staffId: sId, leaveTypeCode: code, year: yr, allocatedDays: days, reason },
    );
    return balance;
  });
}

export async function listLeaveRequests(options?: {
  staffId?: number | string;
  status?: HrLeaveRequestStatus;
  startDate?: string;
  endDate?: string;
}, session?: SessionPayload): Promise<HrLeaveRequestView[]> {
  const pool = getPool();
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (options?.staffId) {
    params.push(Number(options.staffId));
    conditions.push(`lr.staff_id = $${params.length}`);
  }
  if (options?.status) {
    params.push(options.status);
    conditions.push(`lr.status = $${params.length}`);
  }
  if (options?.startDate) {
    params.push(options.startDate);
    conditions.push(`lr.end_date >= $${params.length}`);
  }
  if (options?.endDate) {
    params.push(options.endDate);
    conditions.push(`lr.start_date <= $${params.length}`);
  }

  if (session && session.role !== "admin") { params.push(session.userId); conditions.push(`s.user_id = $${params.length}`); }
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const query = `
    SELECT lr.*, s.full_name as staff_name, s.job_title as staff_job_title, s.department,
           lt.name_ar as leave_type_name
    FROM hr_leave_requests lr
    JOIN hr_staff s ON s.id = lr.staff_id
    JOIN hr_leave_types lt ON lt.code = lr.leave_type_code
    ${whereClause}
    ORDER BY lr.created_at DESC
  `;

  const { rows } = await pool.query(query, params);
  return rows.map(mapLeaveRequestRow);
}

export interface CreateLeaveRequestInput {
  staffId: number | string;
  leaveTypeCode: HrLeaveTypeCode;
  startDate: string;
  endDate: string;
  daysCount: number;
  isPartialDay?: boolean;
  partialHours?: number | null;
  reason: string;
  attachmentRefs?: Array<{ id: string; name: string; url?: string }>;
}

function validLeaveAttachmentRef(value: unknown): value is {id:string;name:string;url?:string} {
  if(!value || typeof value!=='object' || Array.isArray(value)) return false;
  const ref=value as Record<string,unknown>;
  return typeof ref.id==='string' && !!ref.id.trim() && ref.id.length<=200
    && typeof ref.name==='string' && !!ref.name.trim() && ref.name.length<=200
    && (ref.url===undefined || (typeof ref.url==='string' && ref.url.length<=2048));
}

export async function createLeaveRequest(
  input: CreateLeaveRequestInput,
  session: SessionPayload,
): Promise<HrLeaveRequestView> {
  const staffId = Number(input.staffId);
  if(input.attachmentRefs !== undefined && (!Array.isArray(input.attachmentRefs) || input.attachmentRefs.length>20 || !input.attachmentRefs.every(validLeaveAttachmentRef))) throw new Error("مرجع المرفق يحتاج معرفًا واسمًا صالحين.");
  const days = (Date.parse(input.endDate)-Date.parse(input.startDate))/86400000+1;
  if (!Number.isInteger(days) || days<1 || input.startDate.slice(0,4)!==input.endDate.slice(0,4) || !input.reason.trim() || input.isPartialDay || input.daysCount!==days) throw new Error("حدد أيام إجازة كاملة ضمن سنة واحدة؛ سياسة الإجازة الجزئية لم تُعتمد.");
  return withTransaction(getPool(), async (client) => {
    await lockPersonIdentityForOperation(client);
    const staff = await client.query("SELECT user_id FROM hr_staff WHERE id=$1 FOR UPDATE",[staffId]);
    if (!staff.rows[0] || (session.role!=="admin" && staff.rows[0].user_id!==session.userId)) throw new Error("الموظف غير موجود.");
    await authorizeWorkforceMutation(client, session);
    await assertDocumentedStaffForOperation(client, staffId);
    const identityEvidence = await captureRequestIdentity(client, staffId, session.userId);
    // ١) منع التداخل مع إجازات أخرى معتمدة أو قيد المراجعة
    const overlapRes = await client.query(
      `SELECT id FROM hr_leave_requests
       WHERE staff_id = $1
         AND status IN ('approved', 'pending', 'under_review')
         AND start_date <= $3 AND end_date >= $2`,
      [staffId, input.startDate, input.endDate],
    );
    if (overlapRes.rows.length > 0) {
      throw new Error("يوجد طلب إجازة آخر متداخل في نفس الفترة الزمنية.");
    }

    const { rows } = await client.query(
      `INSERT INTO hr_leave_requests (
        staff_id, leave_type_code, start_date, end_date, days_count,
        is_partial_day, partial_hours, reason, attachment_refs, created_by${identityEvidence ? ',requester_user_id,identity_evidence' : ''}
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10${identityEvidence ? ',$11,$12::jsonb' : ''})
      RETURNING *`,
      [
        staffId,
        input.leaveTypeCode,
        input.startDate,
        input.endDate,
        input.daysCount,
        input.isPartialDay ?? false,
        input.partialHours ?? null,
        input.reason.trim(),
        JSON.stringify(input.attachmentRefs ?? []),
        session.username,
        ...(identityEvidence ? [session.userId,JSON.stringify(identityEvidence)] : []),
      ],
    );

    // حجز الأيام في الرصيد المعلق (pending_days)
    const year = new Date(input.startDate).getFullYear();
    await client.query(
      `UPDATE hr_leave_balances
       SET pending_days = pending_days + $1, updated_at = NOW()
       WHERE staff_id = $2 AND leave_type_code = $3 AND year = $4`,
      [input.daysCount, staffId, input.leaveTypeCode, year],
    );

    const reqRes = await client.query(
      `SELECT lr.*, s.full_name as staff_name, s.job_title as staff_job_title, s.department,
              lt.name_ar as leave_type_name
       FROM hr_leave_requests lr
       JOIN hr_staff s ON s.id = lr.staff_id
       JOIN hr_leave_types lt ON lt.code = lr.leave_type_code
       WHERE lr.id = $1`,
      [rows[0].id],
    );

    const req = mapLeaveRequestRow(reqRes.rows[0]);
    await auditWithClient(
      client,
      "hr.leave.request",
      session,
      "hr_leave_request",
      req.id,
      `${req.staffName} (${req.leaveTypeName} ${req.daysCount} يوم)`,
    );
    assertWorkforceSessionCurrent(session);
    return req;
  });
}

export const requestLeave = createLeaveRequest;

export async function decideLeaveRequest(
  requestId: number | string,
  decision: "approved" | "rejected" | "cancelled",
  reason: string,
  session: SessionPayload,
): Promise<HrLeaveRequestView> {
  if (!["approved","rejected","cancelled"].includes(decision)) throw new Error("قرار إجازة غير صالح.");
  const reqId = Number(requestId);
  return withTransaction(getPool(), async (client) => {
    await lockPersonIdentityForOperation(client);
    const { rows: currRows } = await client.query(
      `SELECT lr.*, s.full_name as staff_name, s.user_id as staff_user_id
       FROM hr_leave_requests lr
       JOIN hr_staff s ON s.id = lr.staff_id
       WHERE lr.id = $1 AND ($2::boolean OR s.user_id=$3) FOR UPDATE`,
      [reqId,session.role==="admin",session.userId],
    );
    if (!currRows[0]) throw new Error(session.role==="admin"?"طلب الإجازة غير موجود.":"قرار الإجازة للمدير وحده.");
    const curr = currRows[0];

    // Serialize balance, overlap and decisions on the same staff row.
    await client.query("SELECT id FROM hr_staff WHERE id=$1 FOR UPDATE",[curr.staff_id]);
    if (decision === "approved") await assertPersonMayApprove(client, { actorUserId: session.userId, subjectStaffId: curr.staff_id, requesterUserId: curr.requester_user_id, evidence: curr.identity_evidence, hasRequest: true });
    // منع الموافقة الذاتية: لا يجوز لأي مستخدم (حتى المدير) اعتماد طلبه الخاص
    if (decision === "approved" && curr.staff_user_id === session.userId) {
      throw new Error("لا يجوز اعتماد طلب الإجازة ذاتيًا.");
    }

    if (session.role !== "admin") throw new Error("قرار الإجازة للمدير وحده.");
    await authorizeWorkforceMutation(client, session);
    // إن كانت الحالة هي نفسها تمامًا، فالعملية idempotent تعيد السجل فورًا دون تكرار أي أثر مالي أو زمني
    if (curr.status === decision) {
      return mapLeaveRequestRow(curr);
    }


    const year = Number(postgresDateOnly(curr.start_date).slice(0,4));

    if (decision === "approved") {
      const overlap = await client.query(`SELECT id FROM hr_leave_requests WHERE staff_id=$1 AND id<>$2
        AND status IN ('pending','under_review','approved') AND start_date<=$4 AND end_date>=$3`,[curr.staff_id,reqId,curr.start_date,curr.end_date]);
      if (overlap.rows.length) throw new Error("يوجد طلب إجازة متداخل؛ راجعه قبل الاعتماد.");
      const type = await client.query("SELECT is_paid, requires_attachment FROM hr_leave_types WHERE code=$1 FOR SHARE",[curr.leave_type_code]);
      if (type.rows[0]?.requires_attachment && (!Array.isArray(curr.attachment_refs) || !curr.attachment_refs.some(validLeaveAttachmentRef))) throw new Error("نوع الإجازة يتطلب مرفقًا قبل الاعتماد.");
      const balance = await client.query("SELECT * FROM hr_leave_balances WHERE staff_id=$1 AND leave_type_code=$2 AND year=$3 FOR UPDATE",[curr.staff_id,curr.leave_type_code,year]);
      const b = balance.rows[0];
      if (type.rows[0]?.is_paid && (!b || Number(b.allocated_days)+Number(b.carried_over_days)-Number(b.used_days)-Number(b.pending_days)+(["pending","under_review"].includes(curr.status)?Number(curr.days_count):0)<Number(curr.days_count))) throw new Error("رصيد الإجازة المدفوعة يحتاج تخصيصًا معتمدًا وكافيًا.");
      const attendance = await client.query("SELECT id FROM hr_attendance_records WHERE staff_id=$1 AND attendance_date BETWEEN $2 AND $3",[curr.staff_id,curr.start_date,curr.end_date]);
      if (attendance.rows.length) throw new Error("يوجد سجل حضور في فترة الإجازة؛ راجعه قبل الاعتماد.");
      // نقل الأيام من المعلقة إلى المستعملة
      if (curr.status === "pending" || curr.status === "under_review") {
        await client.query(
          `UPDATE hr_leave_balances
           SET pending_days = GREATEST(0, pending_days - $1),
               used_days = used_days + $1,
               updated_at = NOW()
           WHERE staff_id = $2 AND leave_type_code = $3 AND year = $4`,
          [curr.days_count, curr.staff_id, curr.leave_type_code, year],
        );
      } else {
        // إعادة اعتماد بعد إلغاء أو رفض
        await client.query(
          `UPDATE hr_leave_balances
           SET used_days = used_days + $1,
               updated_at = NOW()
           WHERE staff_id = $2 AND leave_type_code = $3 AND year = $4`,
          [curr.days_count, curr.staff_id, curr.leave_type_code, year],
        );
      }

      // ربط الحضور بالجدول: تثبيت حالة on_leave في سجل الحضور لكل يوم من فترة الإجازة
      const start = new Date(`${postgresDateOnly(curr.start_date)}T00:00:00.000Z`);
      const end = new Date(`${postgresDateOnly(curr.end_date)}T00:00:00.000Z`);
      const cur = new Date(start);
      while (cur <= end) {
        const dStr = cur.toISOString().slice(0, 10);
        await client.query(
          `INSERT INTO hr_attendance_records (
            staff_id, attendance_date, status, notes, created_by
          ) VALUES ($1, $2, 'on_leave', $3, $4)
          ON CONFLICT (staff_id, attendance_date) DO UPDATE
          SET status = 'on_leave', notes = EXCLUDED.notes, updated_at = NOW()`,
          [curr.staff_id, dStr, `إجازة معتمدة رقم #${reqId}`, session.username],
        );
        cur.setUTCDate(cur.getUTCDate() + 1);
      }
    } else {
      // قرار الرفض أو الإلغاء
      if (curr.status === "approved") {
        // كانت الإجازة معتمدة: استرجاع رصيد الأيام المستخدمة وعكس الحضور
        await client.query(
          `UPDATE hr_leave_balances
           SET used_days = GREATEST(0, used_days - $1),
               updated_at = NOW()
           WHERE staff_id = $2 AND leave_type_code = $3 AND year = $4`,
          [curr.days_count, curr.staff_id, curr.leave_type_code, year],
        );

        // حذف قيود on_leave المنشأة لهذا الطلب
        await client.query(
          `DELETE FROM hr_attendance_records
           WHERE staff_id = $1
             AND attendance_date BETWEEN $2 AND $3
             AND status = 'on_leave'
             AND notes = $4 AND check_in_raw IS NULL AND check_out_raw IS NULL
             AND NOT EXISTS(SELECT 1 FROM hr_attendance_punch_events e WHERE e.attendance_id=hr_attendance_records.id)
             AND NOT EXISTS(SELECT 1 FROM hr_attendance_corrections c WHERE c.attendance_id=hr_attendance_records.id)`,
          [curr.staff_id, curr.start_date, curr.end_date, `إجازة معتمدة رقم #${reqId}`],
        );
        // Retained rows carry evidence/history and must survive cancellation.
        // Their operational status must no longer inherit the cancelled leave.
        await client.query(`UPDATE hr_attendance_records
          SET status=CASE WHEN check_in_actual IS NOT NULL AND check_out_actual IS NOT NULL THEN 'present'
                          WHEN check_in_actual IS NOT NULL OR check_out_actual IS NOT NULL THEN 'incomplete'
                          ELSE 'absent' END,
              is_incomplete=(check_in_actual IS NULL) <> (check_out_actual IS NULL), updated_at=NOW()
          WHERE staff_id=$1 AND attendance_date BETWEEN $2 AND $3 AND status='on_leave'`,
          [curr.staff_id,curr.start_date,curr.end_date]);
      } else if (curr.status === "pending" || curr.status === "under_review") {
        // كانت قيد الانتظار: استرجاع الأيام المعلقة فقط
        await client.query(
          `UPDATE hr_leave_balances
           SET pending_days = GREATEST(0, pending_days - $1),
               updated_at = NOW()
           WHERE staff_id = $2 AND leave_type_code = $3 AND year = $4`,
          [curr.days_count, curr.staff_id, curr.leave_type_code, year],
        );
      }
    }

    await client.query(
      `UPDATE hr_leave_requests
       SET status = $1, decision_by = $2, decision_at = NOW(), decision_reason = $3, updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [decision, session.username, reason.trim(), reqId],
    );

    const reqRes = await client.query(
      `SELECT lr.*, s.full_name as staff_name, s.job_title as staff_job_title, s.department,
              lt.name_ar as leave_type_name
       FROM hr_leave_requests lr
       JOIN hr_staff s ON s.id = lr.staff_id
       JOIN hr_leave_types lt ON lt.code = lr.leave_type_code
       WHERE lr.id = $1`,
      [reqId],
    );

    const req = mapLeaveRequestRow(reqRes.rows[0]);
    await auditWithClient(
      client,
      "hr.leave.decision",
      session,
      "hr_leave_request",
      req.id,
      `${req.staffName} (${decision === "approved" ? "قبول" : "رفض"} ${req.leaveTypeName})`,
      { decision, reason },
    );
    assertWorkforceSessionCurrent(session);
    return req;
  });
}

function mapLeaveBalanceRow(row: Record<string, unknown>): HrLeaveBalanceView {
  const alloc = Number(row.allocated_days ?? 0);
  const carried = Number(row.carried_over_days ?? 0);
  const used = Number(row.used_days ?? 0);
  const pending = Number(row.pending_days ?? 0);
  return {
    id: Number(row.id),
    staffId: Number(row.staff_id),
    staffName: (row.staff_name as string) ?? undefined,
    leaveTypeCode: row.leave_type_code as HrLeaveTypeCode,
    leaveTypeName: (row.leave_type_name as string) ?? undefined,
    year: Number(row.year),
    allocatedDays: alloc,
    carriedOverDays: carried,
    usedDays: used,
    pendingDays: pending,
    availableDays: Math.max(0, alloc + carried - used - pending),
    effectiveFrom: String(row.effective_from),
    effectiveTo: String(row.effective_to),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}

function mapLeaveRequestRow(row: Record<string, unknown>): HrLeaveRequestView {
  return {
    id: Number(row.id),
    staffId: Number(row.staff_id),
    staffName: String(row.staff_name ?? ""),
    staffJobTitle: String(row.staff_job_title ?? ""),
    department: row.department as HrDepartment,
    leaveTypeCode: row.leave_type_code as HrLeaveTypeCode,
    leaveTypeName: (row.leave_type_name as string) ?? undefined,
    startDate: postgresDateOnly(row.start_date),
    endDate: postgresDateOnly(row.end_date),
    daysCount: Number(row.days_count),
    isPartialDay: Boolean(row.is_partial_day),
    partialHours: row.partial_hours !== null ? Number(row.partial_hours) : null,
    reason: String(row.reason),
    status: row.status as HrLeaveRequestStatus,
    decisionBy: row.decision_by ? String(row.decision_by) : null,
    decisionAt: row.decision_at ? new Date(row.decision_at as string).toISOString() : null,
    decisionReason: row.decision_reason ? String(row.decision_reason) : null,
    attachmentRefs: (Array.isArray(row.attachment_refs)
      ? row.attachment_refs
      : JSON.parse(String(row.attachment_refs ?? "[]"))) as HrLeaveRequestView["attachmentRefs"],
    createdBy: String(row.created_by),
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}

/** Leave pickers expose only identity fields of staff whose leave the session may read. */
export async function leaveStaffOptions(session: SessionPayload) {
 const {rows}=await getPool().query('SELECT id,full_name AS "fullName",job_title AS "jobTitle" FROM hr_staff WHERE ($1 OR user_id=$2) ORDER BY full_name',[session.role==="admin",session.userId]);
 return rows as Array<{id:number;fullName:string;jobTitle:string}>;
}

/* ── Canonical M2 Snapshot Readers & Admitted Transaction Writers ─────────── */

type CanonicalHrQuery = Pick<DbClient, "query">;
export interface CanonicalWorkforceActor {
  userId: number;
  username: string;
  role: string;
}

function actorAsSession(actor: CanonicalWorkforceActor): SessionPayload {
  return {
    userId: actor.userId,
    username: actor.username,
    role: actor.role as SessionPayload["role"],
    expiresAt: Number.MAX_SAFE_INTEGER,
  };
}

export function projectContractViewForMoney(
  view: HrContractView,
  canSeePayroll: boolean,
): HrContractView | Omit<HrContractView, "baseSalaryMinor" | "salaryCurrency" | "salaryPeriod" | "commissionRatePercent" | "compensationKind"> {
  if (canSeePayroll) return view;
  const {
    baseSalaryMinor: _base,
    salaryCurrency: _curr,
    salaryPeriod: _period,
    commissionRatePercent: _comm,
    compensationKind: _kind,
    termsPayload,
    ...rest
  } = view;
  let cleanedTerms: Record<string, unknown> = {};
  if (termsPayload && typeof termsPayload === "object" && !Array.isArray(termsPayload)) {
    cleanedTerms = { ...(termsPayload as Record<string, unknown>) };
    delete cleanedTerms.allowances;
    delete cleanedTerms.commissionNotes;
    delete cleanedTerms.commissionPolicySnapshot;
  }
  return { ...rest, termsPayload: cleanedTerms as HrContractView["termsPayload"] };
}

export async function listContractsWith(
  q: CanonicalHrQuery,
  options: {
    staffId?: number | string;
    status?: HrContractStatus;
    templateKind?: HrContractTemplateKind;
  } | undefined,
  canSeePayroll = true,
) {
  const conditions: string[] = [
    sqlExcludeTrashedHrContract("c.id"),
    sqlExcludeTrashedHrStaff("s.id"),
  ];
  const params: unknown[] = [];
  if (options?.staffId) {
    params.push(Number(options.staffId));
    conditions.push(`c.staff_id = $${params.length}`);
  }
  if (options?.status) {
    params.push(options.status);
    conditions.push(`c.status = $${params.length}`);
  }
  if (options?.templateKind) {
    params.push(options.templateKind);
    conditions.push(`c.template_kind = $${params.length}`);
  }
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const { rows } = await q.query(
    `SELECT c.*, s.full_name as staff_name, s.job_title as staff_job_title, s.department as staff_department
     FROM hr_contracts c
     JOIN hr_staff s ON s.id = c.staff_id
     ${whereClause}
     ORDER BY c.created_at DESC`,
    params,
  );
  return rows.map((r) => projectContractViewForMoney(mapContractRow(r), canSeePayroll));
}

export async function getContractByIdWith(
  q: CanonicalHrQuery,
  id: number | string,
  canSeePayroll = true,
) {
  const contractId = Number(id);
  const { rows } = await q.query(
    `SELECT c.*, s.full_name as staff_name, s.job_title as staff_job_title, s.department as staff_department
     FROM hr_contracts c
     JOIN hr_staff s ON s.id = c.staff_id
     WHERE c.id = $1
       AND ${sqlExcludeTrashedHrContract("c.id")}
       AND ${sqlExcludeTrashedHrStaff("s.id")}`,
    [contractId],
  );
  if (!rows[0]) return null;
  return projectContractViewForMoney(mapContractRow(rows[0]), canSeePayroll);
}

export async function listContractAddendaWith(
  q: CanonicalHrQuery,
  parentContractId: number | string,
  canSeePayroll = true,
) {
  const pId = Number(parentContractId);
  const { rows } = await q.query(
    `SELECT c.*, s.full_name as staff_name, s.job_title as staff_job_title, s.department as staff_department
     FROM hr_contracts c
     JOIN hr_staff s ON s.id = c.staff_id
     WHERE c.parent_contract_id = $1
       AND ${sqlExcludeTrashedHrContract("c.id")}
       AND ${sqlExcludeTrashedHrStaff("s.id")}
     ORDER BY c.version_number ASC`,
    [pId],
  );
  return rows.map((r) => projectContractViewForMoney(mapContractRow(r), canSeePayroll));
}

export async function createContractOn(
  client: DbClient,
  input: CreateContractInput,
  actor: CanonicalWorkforceActor,
  canSeePayroll = true,
  afterLock?: () => Promise<void>,
) {
  const staffId = contractIdOf(input.staffId);
  if (!HR_CANONICAL_CONTRACT_KINDS.some((kind) => kind === input.templateKind)) {
    throw new HrContractMutationError("نوع قالب العقد غير صالح.", 400);
  }
  const staff = await client.query("SELECT id FROM hr_staff WHERE id=$1 FOR UPDATE", [staffId]);
  if (afterLock) await afterLock();
  if (!staff.rows[0]) throw new HrContractMutationError("الموظف غير موجود.", 404);
  const allocated = (await client.query<{ id: number }>("SELECT nextval(pg_get_serial_sequence('hr_contracts','id'))::int AS id")).rows[0].id;
  const nextSeq = allocated.toString().padStart(4, "0");
  const datePrefix = new Date().toISOString().slice(0, 7).replace("-", "");
  const contractNumber = `CTR-${datePrefix}-${nextSeq}`;
  const enrichedTerms = await attachCommissionPolicySnapshotIfApplicable(
    client,
    input.termsPayload ?? {},
    input.compensationKind,
    input.doctorPartyId ?? null,
  );
  const { rows } = await client.query(
    `INSERT INTO hr_contracts (
      id, staff_id, contract_number, template_kind, title, status, start_date, end_date,
      probation_end_date, notice_period_days, terms_payload, compensation_kind,
      base_salary_minor, salary_currency, salary_period, commission_rate_percent,
      doctor_party_id, notes, created_by
    ) VALUES ($18, $1, $2, $3, $4, 'draft', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
    RETURNING *`,
    [
      staffId, contractNumber, input.templateKind, input.title.trim(), input.startDate,
      input.endDate ?? null, input.probationEndDate ?? null, input.noticePeriodDays ?? 30,
      JSON.stringify(enrichedTerms), input.compensationKind,
      input.baseSalaryMinor ?? null, input.salaryCurrency ?? null, input.salaryPeriod ?? null,
      input.commissionRatePercent ?? null, input.doctorPartyId ?? null, input.notes ?? null,
      actor.username, allocated,
    ],
  );
  const contract = mapContractRow(rows[0]);
  await auditWithClient(client, "hr.contract.create", actorAsSession(actor), "hr_contract", contract.id, `${contract.contractNumber} (${contract.title})`, { staffId, templateKind: input.templateKind });
  return projectContractViewForMoney(contract, canSeePayroll);
}

export async function updateContractOn(
  client: DbClient,
  id: number | string,
  input: UpdateContractInput,
  actor: CanonicalWorkforceActor,
  canSeePayroll = true,
  afterLock?: () => Promise<void>,
) {
  const contractId = contractIdOf(id);
  const staffId = await lockContractStaff(client, contractId);
  const { rows: currentRows } = await client.query(`SELECT * FROM hr_contracts WHERE id = $1 FOR UPDATE`, [contractId]);
  if (afterLock) await afterLock();
  if (!currentRows[0]) throw new Error("العقد غير موجود.");
  const current = currentRows[0];
  verifyContractStaff(current, staffId);
  if (!hrContractEditable(lifecycleOf(current))) {
    throw new Error("لا يمكن تعديل بنود عقد معتمد أو نشط مباشرة؛ استخدم إنشاء ملحق عقد.");
  }
  if (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== new Date(current.updated_at).toISOString()) {
    throw new HrContractMutationError("تغيّرت المسودة منذ فتحها. أعد فتحها لمراجعة القيم الحالية قبل الحفظ.", 409);
  }
  const { rows } = await client.query(
    `UPDATE hr_contracts
     SET title = COALESCE($1, title),
         start_date = COALESCE($2, start_date),
         end_date = CASE WHEN $16::boolean THEN $3 ELSE end_date END,
         probation_end_date = CASE WHEN $17::boolean THEN $4 ELSE probation_end_date END,
         notice_period_days = COALESCE($5, notice_period_days),
         terms_payload = CASE WHEN $6::jsonb IS NOT NULL THEN $6::jsonb ELSE terms_payload END,
         base_salary_minor = CASE WHEN $18::boolean THEN $7 ELSE base_salary_minor END,
         salary_currency = CASE WHEN $19::boolean THEN $8 ELSE salary_currency END,
         salary_period = CASE WHEN $20::boolean THEN $9 ELSE salary_period END,
         commission_rate_percent = CASE WHEN $21::boolean THEN $10 ELSE commission_rate_percent END,
         doctor_party_id = CASE WHEN $22::boolean THEN $11 ELSE doctor_party_id END,
         notes = CASE WHEN $23::boolean THEN $12 ELSE notes END,
         signed_by_staff = COALESCE($13, signed_by_staff),
         signed_by_center = COALESCE($14, signed_by_center),
         updated_at = NOW()
     WHERE id = $15
     RETURNING *`,
    [
      input.title?.trim() ?? null, input.startDate ?? null, input.endDate ?? null, input.probationEndDate ?? null,
      input.noticePeriodDays ?? null, input.termsPayload ? JSON.stringify(input.termsPayload) : null,
      input.baseSalaryMinor ?? null, input.salaryCurrency ?? null, input.salaryPeriod ?? null,
      input.commissionRatePercent ?? null, input.doctorPartyId ?? null, input.notes ?? null,
      input.signedByStaff ?? null, input.signedByCenter ?? null, contractId,
      Object.prototype.hasOwnProperty.call(input, "endDate"),
      Object.prototype.hasOwnProperty.call(input, "probationEndDate"),
      Object.prototype.hasOwnProperty.call(input, "baseSalaryMinor"),
      Object.prototype.hasOwnProperty.call(input, "salaryCurrency"),
      Object.prototype.hasOwnProperty.call(input, "salaryPeriod"),
      Object.prototype.hasOwnProperty.call(input, "commissionRatePercent"),
      Object.prototype.hasOwnProperty.call(input, "doctorPartyId"),
      Object.prototype.hasOwnProperty.call(input, "notes"),
    ],
  );
  const contract = mapContractRow(rows[0]);
  await auditWithClient(client, "hr.contract.update", actorAsSession(actor), "hr_contract", contract.id, `${contract.contractNumber} (${contract.title})`, { contractId });
  return projectContractViewForMoney(contract, canSeePayroll);
}

export async function approveContractOn(
  client: DbClient,
  contractId: number | string,
  actor: CanonicalWorkforceActor,
  canSeePayroll = true,
  afterLock?: () => Promise<void>,
) {
  const cId = contractIdOf(contractId);
  const staffId = await lockContractStaff(client, cId);
  const { rows: currentRows } = await client.query(`SELECT * FROM hr_contracts WHERE id = $1 FOR UPDATE`, [cId]);
  if (afterLock) await afterLock();
  if (!currentRows[0]) throw new Error("العقد غير موجود.");
  const current = currentRows[0];
  verifyContractStaff(current, staffId);
  if (current.status === "approved") return projectContractViewForMoney(mapContractRow(current), canSeePayroll);
  if (!hrContractNextStatuses(lifecycleOf(current)).includes("approved")) {
    throw new HrContractMutationError("لا يمكن اعتماد العقد من حالته الحالية؛ العقد المعتمد يُعدّل بملحق.", 409);
  }
  assertContractPayComplete(current);
  const { rows } = await client.query(
    `UPDATE hr_contracts SET status = 'approved', approved_by = $1, approved_at = NOW(), updated_at = NOW() WHERE id = $2 RETURNING *`,
    [actor.username, cId],
  );
  const sess = actorAsSession(actor);
  await synchronizeContractPayTerms(client, Number(rows[0].staff_id), sess);
  const contract = mapContractRow(rows[0]);
  await auditWithClient(client, "hr.contract.approve", sess, "hr_contract", contract.id, contract.contractNumber);
  return projectContractViewForMoney(contract, canSeePayroll);
}

export async function transitionContractStatusOn(
  client: DbClient,
  id: number | string,
  newStatus: HrContractStatus,
  reason: string,
  actor: CanonicalWorkforceActor,
  canSeePayroll = true,
  afterLock?: () => Promise<void>,
) {
  const cId = contractIdOf(id);
  if (newStatus === "approved") return approveContractOn(client, cId, actor, canSeePayroll, afterLock);
  const staffId = await lockContractStaff(client, cId);
  const { rows: currentRows } = await client.query(`SELECT * FROM hr_contracts WHERE id = $1 FOR UPDATE`, [cId]);
  if (afterLock) await afterLock();
  if (!currentRows[0]) throw new Error("العقد غير موجود.");
  verifyContractStaff(currentRows[0], staffId);
  if (currentRows[0].status === newStatus) return projectContractViewForMoney(mapContractRow(currentRows[0]), canSeePayroll);
  if (!hrContractNextStatuses(lifecycleOf(currentRows[0])).includes(newStatus)) {
    throw new HrContractMutationError("انتقال الحالة غير مسموح. لا يُعاد العقد المعتمد إلى مسودة؛ استخدم ملحقًا لتعديل بنوده.", 409);
  }
  if (newStatus === "active") assertContractPayComplete(currentRows[0]);
  const { rows } = await client.query(`UPDATE hr_contracts SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *`, [newStatus, cId]);
  const sess = actorAsSession(actor);
  if (newStatus === "active") await synchronizeContractPayTerms(client, Number(rows[0].staff_id), sess);
  const contract = mapContractRow(rows[0]);
  const action = newStatus === "active" ? "hr.contract.approve" : newStatus === "terminated" ? "hr.contract.terminate" : "hr.contract.update";
  await auditWithClient(client, action, sess, "hr_contract", contract.id, `${contract.contractNumber} -> ${newStatus}`, { oldStatus: currentRows[0].status, newStatus, reason: reason.trim() });
  return projectContractViewForMoney(contract, canSeePayroll);
}

export async function createContractAddendumOn(
  client: DbClient,
  parentContractId: number | string,
  input: CreateAddendumInput,
  actor: CanonicalWorkforceActor,
  canSeePayroll = true,
  afterLock?: () => Promise<void>,
) {
  const pId = contractIdOf(parentContractId);
  const staffId = await lockContractStaff(client, pId);
  const { rows: parentRows } = await client.query(`SELECT * FROM hr_contracts WHERE id = $1 FOR UPDATE`, [pId]);
  if (afterLock) await afterLock();
  if (!parentRows[0]) throw new Error("العقد الأصلي غير موجود.");
  const parent = parentRows[0];
  verifyContractStaff(parent, staffId);
  if (!hrContractHasApproval(lifecycleOf(parent))) throw new HrContractMutationError("الملحق يرتبط بعقد معتمد؛ يمكن تعديل المسودة مباشرة.", 409);
  if (typeof input.addendumReason !== "string" || !input.addendumReason.trim()) throw new HrContractMutationError("اكتب سبب الملحق.", 400);
  const latest = (await client.query<{ version: number }>("SELECT MAX(version_number)::int AS version FROM hr_contracts WHERE id=$1 OR parent_contract_id=$1", [pId])).rows[0].version;
  const newVersion = latest + 1;
  if (!Number.isSafeInteger(newVersion) || newVersion < 2 || newVersion > 2147483647) throw new HrContractMutationError("تجاوز تسلسل الملحقات الحد المسموح.", 409);
  const addendumNumber = `${parent.contract_number}-A${newVersion}`;
  const { rows } = await client.query(
    `INSERT INTO hr_contracts (
      staff_id, contract_number, template_kind, title, status, start_date, end_date,
      probation_end_date, notice_period_days, terms_payload, compensation_kind,
      base_salary_minor, salary_currency, salary_period, commission_rate_percent,
      doctor_party_id, parent_contract_id, version_number, addendum_reason, notes, created_by
    ) VALUES ($1, $2, $3, $4, 'draft', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
    RETURNING *`,
    [
      parent.staff_id, addendumNumber, parent.template_kind, input.title.trim(), input.startDate,
      input.endDate ?? parent.end_date, parent.probation_end_date, parent.notice_period_days,
      JSON.stringify(input.termsPayload ?? parent.terms_payload), parent.compensation_kind,
      input.baseSalaryMinor !== undefined ? input.baseSalaryMinor : parent.base_salary_minor,
      input.salaryCurrency ?? parent.salary_currency, input.salaryPeriod ?? parent.salary_period,
      input.commissionRatePercent !== undefined ? input.commissionRatePercent : parent.commission_rate_percent,
      parent.doctor_party_id, pId, newVersion, input.addendumReason.trim(), input.notes ?? null, actor.username,
    ],
  );
  const contract = mapContractRow(rows[0]);
  await auditWithClient(client, "hr.contract.addendum", actorAsSession(actor), "hr_contract", contract.id, `${contract.contractNumber} (ملحق للإصدار ${parent.version_number})`, { parentContractId: pId, reason: input.addendumReason });
  return projectContractViewForMoney(contract, canSeePayroll);
}

export async function listWorkSchedulesWith(
  q: CanonicalHrQuery,
  options?: {
    staffId?: number | string;
    department?: string;
    isActive?: boolean;
    isDefault?: boolean;
  },
): Promise<HrWorkScheduleView[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (options?.staffId) { params.push(Number(options.staffId)); conditions.push(`ws.staff_id = $${params.length}`); }
  if (options?.department) { params.push(options.department); conditions.push(`ws.department = $${params.length}`); }
  if (options?.isActive !== undefined) { params.push(options.isActive); conditions.push(`ws.is_active = $${params.length}`); }
  if (options?.isDefault === true) conditions.push(`ws.staff_id IS NULL`);
  else if (options?.isDefault === false) conditions.push(`ws.staff_id IS NOT NULL`);
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const { rows } = await q.query(
    `SELECT ws.*, s.full_name as staff_name FROM hr_work_schedules ws LEFT JOIN hr_staff s ON s.id = ws.staff_id
     ${whereClause} ORDER BY ws.is_active DESC, ws.effective_from DESC`,
    params,
  );
  return rows.map(mapScheduleRow);
}

export async function getWorkScheduleByIdWith(q: CanonicalHrQuery, id: number | string): Promise<HrWorkScheduleView | null> {
  const schedId = Number(id);
  const { rows } = await q.query(
    `SELECT ws.*, s.full_name as staff_name FROM hr_work_schedules ws LEFT JOIN hr_staff s ON s.id = ws.staff_id WHERE ws.id = $1`,
    [schedId],
  );
  return rows[0] ? mapScheduleRow(rows[0]) : null;
}

export async function createWorkScheduleOn(
  client: DbClient,
  input: CreateScheduleInput,
  actor: CanonicalWorkforceActor,
  afterLock?: () => Promise<void>,
): Promise<HrWorkScheduleView> {
  const staffId = input.staffId !== undefined && input.staffId !== null ? Number(input.staffId) : null;
  await lockPersonIdentityForOperation(client);
  if (staffId !== null) await assertDocumentedStaffForOperation(client, staffId);
  const policy = await client.query("SELECT value FROM hr_settings WHERE key='attendance_policy' FOR SHARE");
  if (afterLock) await afterLock();
  const grace = input.gracePeriodMins ?? (policy.rows[0] ? normalizeHrPolicy("attendance_policy", policy.rows[0].value).lateGraceMins as number : 0);
  validateSchedule({ ...input, gracePeriodMins: grace });
  const { rows } = await client.query(
    `INSERT INTO hr_work_schedules (
      staff_id, department, name, schedule_type, effective_from, effective_to,
      working_days, shift_start_time, shift_end_time, second_shift_start, second_shift_end,
      grace_period_mins, expected_daily_hours, crosses_midnight, created_by
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *`,
    [
      staffId, input.department ?? null, input.name.trim(), input.scheduleType, input.effectiveFrom,
      input.effectiveTo ?? null, JSON.stringify(input.workingDays), input.shiftStartTime, input.shiftEndTime,
      input.secondShiftStart ?? null, input.secondShiftEnd ?? null, grace, input.expectedDailyHours ?? 8.0,
      input.crossesMidnight ?? false, actor.username,
    ],
  );
  const schedule = mapScheduleRow(rows[0]);
  await auditWithClient(client, "hr.schedule.create", actorAsSession(actor), "hr_work_schedule", schedule.id, schedule.name, { scheduleType: input.scheduleType, staffId });
  return schedule;
}

export async function updateWorkScheduleOn(
  client: DbClient,
  id: number | string,
  input: UpdateScheduleInput,
  actor: CanonicalWorkforceActor,
  afterLock?: () => Promise<void>,
): Promise<HrWorkScheduleView> {
  const schedId = Number(id);
  await lockPersonIdentityForOperation(client);
  const { rows: currentRows } = await client.query(`SELECT * FROM hr_work_schedules WHERE id = $1 FOR UPDATE`, [schedId]);
  if (afterLock) await afterLock();
  if (!currentRows[0]) throw new Error("جدول الدوام غير موجود.");
  if ((await client.query("SELECT id FROM hr_attendance_records WHERE schedule_id=$1 LIMIT 1", [schedId])).rows.length) {
    throw new Error("الجدول مستخدم في سجل حضور؛ أنشئ جدولًا جديدًا بتاريخ سريان بدل تعديل التاريخ.");
  }
  const current = mapScheduleRow(currentRows[0]);
  const secondShiftStart = input.secondShiftStart === undefined ? current.secondShiftStart : input.secondShiftStart;
  const secondShiftEnd = input.secondShiftEnd === undefined ? current.secondShiftEnd : input.secondShiftEnd;
  validateSchedule({ ...current, ...input, secondShiftStart, secondShiftEnd });
  const staffId = input.staffId !== undefined ? (input.staffId ? Number(input.staffId) : null) : undefined;
  const { rows } = await client.query(
    `UPDATE hr_work_schedules
     SET staff_id = COALESCE($1, staff_id),
         department = COALESCE($2, department),
         name = COALESCE($3, name),
         schedule_type = COALESCE($4, schedule_type),
         effective_from = COALESCE($5, effective_from),
         effective_to = COALESCE($6, effective_to),
         working_days = CASE WHEN $7::jsonb IS NOT NULL THEN $7::jsonb ELSE working_days END,
         shift_start_time = COALESCE($8, shift_start_time),
         shift_end_time = COALESCE($9, shift_end_time),
         second_shift_start = $10,
         second_shift_end = $11,
         grace_period_mins = COALESCE($12, grace_period_mins),
         expected_daily_hours = COALESCE($13, expected_daily_hours),
         crosses_midnight = COALESCE($14, crosses_midnight),
         is_active = COALESCE($15, is_active),
         updated_at = NOW()
     WHERE id = $16 RETURNING *`,
    [
      staffId ?? null, input.department ?? null, input.name?.trim() ?? null, input.scheduleType ?? null,
      input.effectiveFrom ?? null, input.effectiveTo ?? null, input.workingDays ? JSON.stringify(input.workingDays) : null,
      input.shiftStartTime ?? null, input.shiftEndTime ?? null, secondShiftStart, secondShiftEnd,
      input.gracePeriodMins ?? null, input.expectedDailyHours ?? null, input.crossesMidnight ?? null,
      input.isActive ?? null, schedId,
    ],
  );
  const schedule = mapScheduleRow(rows[0]);
  await auditWithClient(client, "hr.schedule.update", actorAsSession(actor), "hr_work_schedule", schedule.id, schedule.name, { scheduleId: schedId });
  return schedule;
}

export async function listAttendanceRecordsWith(
  q: CanonicalHrQuery,
  options: {
    date?: string;
    startDate?: string;
    endDate?: string;
    staffId?: number | string;
    department?: string;
    status?: HrAttendanceStatus;
  },
): Promise<HrAttendanceRecordView[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (options.date) { params.push(options.date); conditions.push(`ar.attendance_date = $${params.length}`); }
  if (options.startDate) { params.push(options.startDate); conditions.push(`ar.attendance_date >= $${params.length}`); }
  if (options.endDate) { params.push(options.endDate); conditions.push(`ar.attendance_date <= $${params.length}`); }
  if (options.staffId) { params.push(Number(options.staffId)); conditions.push(`ar.staff_id = $${params.length}`); }
  if (options.department) { params.push(options.department); conditions.push(`s.department = $${params.length}`); }
  if (options.status) { params.push(options.status); conditions.push(`ar.status = $${params.length}`); }
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const { rows } = await q.query(
    `SELECT ar.*, s.full_name as staff_name, s.job_title as staff_job_title, s.department
     FROM hr_attendance_records ar JOIN hr_staff s ON s.id = ar.staff_id
     ${whereClause} ORDER BY ar.attendance_date DESC, s.full_name ASC`,
    params,
  );
  return rows.map(mapAttendanceRow);
}

export async function recordAttendancePunchOn(
  client: DbClient,
  input: AttendancePunchInput,
  actor: CanonicalWorkforceActor,
  afterLock?: () => Promise<void>,
): Promise<HrAttendanceRecordView> {
  if (input.punchType !== "check_in" && input.punchType !== "check_out") throw new Error("نوع البصمة غير صالح.");
  const staffId = Number(input.staffId);
  const instant = new Date(input.punchTime || new Date().toISOString());
  if (!Number.isFinite(instant.getTime()) || !Number.isSafeInteger(staffId) || staffId < 1) throw new Error("بصمة غير صالحة.");
  const punchIso = instant.toISOString();
  let dateStr = clinicDateString(instant, CLINIC_TIME_ZONE);
  const sess = actorAsSession(actor);
  await lockPersonIdentityForOperation(client);
  const staff = await client.query("SELECT id FROM hr_staff WHERE id=$1 FOR UPDATE", [staffId]);
  if (afterLock) await afterLock();
  if (!staff.rows[0]) throw new Error("الموظف غير موجود.");
  const previousDate = new Date(Date.parse(`${dateStr}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const previousSchedule = await attendanceSchedule(client, staffId, previousDate);
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone: CLINIC_TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(instant);
  if (
    previousSchedule?.crosses_midnight && clock <= String(previousSchedule.shift_end_time).slice(0, 5)
    && previousSchedule.working_days.includes(new Date(`${previousDate}T00:00:00Z`).getUTCDay())
  ) dateStr = previousDate;
  const prior = await client.query(
    `SELECT ar.* FROM hr_attendance_records ar LEFT JOIN hr_work_schedules ws ON ws.id=ar.schedule_id
     WHERE ar.staff_id=$1 AND (ar.attendance_date=$2::date OR
       EXISTS (SELECT 1 FROM hr_attendance_punch_events e WHERE e.attendance_id=ar.id AND e.punch_type=$3 AND e.punched_at=$4::timestamptz) OR
       ($3='check_out' AND ws.crosses_midnight AND ar.attendance_date=$2::date-1 AND ar.check_in_actual IS NOT NULL AND (ar.check_out_actual IS NULL OR ar.check_out_raw IS NULL OR ar.check_out_raw=$4::timestamptz)))
     ORDER BY (EXISTS (SELECT 1 FROM hr_attendance_punch_events e WHERE e.attendance_id=ar.id AND e.punch_type=$3 AND e.punched_at=$4::timestamptz)
         OR ($3='check_out' AND COALESCE(ar.check_out_raw=$4::timestamptz,false))) DESC,
       (ar.attendance_date=$2::date AND ar.check_in_actual IS NOT NULL AND ar.check_in_actual<=$4::timestamptz) DESC,
       ar.attendance_date ASC LIMIT 1 FOR UPDATE OF ar`,
    [staffId, dateStr, input.punchType, punchIso],
  );
  const row = prior.rows[0];
  if (row?.status === "on_leave") throw new Error("يوجد طلب إجازة معتمد؛ راجعه قبل تسجيل حضور.");
  const attendanceDate = row?.attendance_date == null ? dateStr : postgresDateOnly(row.attendance_date);
  const checkIn = row?.check_in_actual ? new Date(row.check_in_actual).toISOString() : input.punchType === "check_in" ? punchIso : null;
  const checkOut = row?.check_out_actual ? new Date(row.check_out_actual).toISOString() : input.punchType === "check_out" ? punchIso : null;
  if (checkIn && checkOut && Date.parse(checkOut) < Date.parse(checkIn)) throw new Error("وقت الخروج يسبق الدخول.");
  const duplicate = row && (await client.query("SELECT id FROM hr_attendance_punch_events WHERE attendance_id=$1 AND punch_type=$2 AND punched_at=$3::timestamptz LIMIT 1", [row.id, input.punchType, punchIso])).rows.length;
  const schedule = await attendanceSchedule(client, staffId, attendanceDate);
  const correctedSplit = row && schedule?.second_shift_start && (await client.query("SELECT id FROM hr_attendance_corrections WHERE attendance_id=$1 AND status='approved' LIMIT 1", [row.id])).rows.length;
  if (correctedSplit) {
    await client.query(`UPDATE hr_attendance_records SET check_in_raw=COALESCE(check_in_raw,$2),check_out_raw=COALESCE(check_out_raw,$3) WHERE id=$1`, [row.id, input.punchType === "check_in" ? punchIso : null, input.punchType === "check_out" ? punchIso : null]);
  }
  const record = duplicate || correctedSplit ? await attendanceView(client, row.id) : await recordAttendanceInTx(client, { staffId, attendanceDate, checkIn, checkOut, notes: input.note }, sess, { type: input.punchType, time: punchIso });
  await client.query(`INSERT INTO hr_attendance_punch_events(attendance_id,staff_id,punch_type,punched_at,source,note,recorded_by) VALUES($1,$2,$3,$4,$5,$6,$7)`, [record.id, staffId, input.punchType, punchIso, input.source || "manual", input.note ?? null, actor.username]);
  if (duplicate) return record;
  return schedule?.second_shift_start && schedule?.second_shift_end ? calculateSplitPunches(client, record, schedule, sess) : record;
}

export async function listAttendanceCorrectionsWith(
  q: CanonicalHrQuery,
  options?: { staffId?: number | string; status?: string },
): Promise<HrAttendanceCorrectionView[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (options?.staffId) { params.push(Number(options.staffId)); conditions.push(`c.staff_id = $${params.length}`); }
  if (options?.status) { params.push(options.status); conditions.push(`c.status = $${params.length}`); }
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const { rows } = await q.query(
    `SELECT c.*, s.full_name as staff_name FROM hr_attendance_corrections c JOIN hr_staff s ON s.id = c.staff_id ${whereClause} ORDER BY c.created_at DESC`,
    params,
  );
  return rows.map(mapCorrectionRow);
}

export async function requestAttendanceCorrectionOn(
  client: DbClient,
  input: RequestCorrectionInput,
  actor: CanonicalWorkforceActor,
  afterLock?: () => Promise<void>,
): Promise<HrAttendanceCorrectionView> {
  if (!input.reason?.trim() || input.reason.length > 500 || !["check_in", "check_out", "all", "status", "overtime"].includes(input.fieldCorrected)) {
    throw new Error("طلب تصحيح غير صالح.");
  }
  const attId = Number(input.attendanceRecordId);
  await lockPersonIdentityForOperation(client);
  const { rows: currRows } = await client.query(
    `SELECT ar.*, s.full_name as staff_name, s.user_id as staff_user_id FROM hr_attendance_records ar JOIN hr_staff s ON s.id = ar.staff_id WHERE ar.id = $1 FOR UPDATE`,
    [attId],
  );
  if (afterLock) await afterLock();
  if (!currRows[0]) throw new Error("سجل الحضور غير موجود.");
  const curr = currRows[0];
  await assertSinglePairCorrection(client, curr.schedule_id);
  const newIn = input.newCheckIn ? new Date(input.newCheckIn) : null;
  const newOut = input.newCheckOut ? new Date(input.newCheckOut) : null;
  const identityEvidence = await captureRequestIdentity(client, curr.staff_id, actor.userId);
  const { rows } = await client.query(
    `INSERT INTO hr_attendance_corrections (
      attendance_id, staff_id, field_corrected, old_check_in, new_check_in,
      old_check_out, new_check_out, old_status, new_status, reason,
      requested_by, approved_by, approved_at, status${identityEvidence ? ",requester_user_id,identity_evidence" : ""}
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL, NULL, 'pending'${identityEvidence ? " ,$12,$13::jsonb" : ""})
    RETURNING *`,
    [
      attId, curr.staff_id, input.fieldCorrected, curr.check_in_actual, newIn, curr.check_out_actual, newOut,
      curr.status, input.newStatus ?? curr.status, input.reason.trim(), actor.username,
      ...(identityEvidence ? [actor.userId, JSON.stringify(identityEvidence)] : []),
    ],
  );
  const corr = mapCorrectionRow({ ...rows[0], staff_name: curr.staff_name });
  await auditWithClient(client, "hr.attendance.correct", actorAsSession(actor), "hr_attendance_correction", corr.id, `${curr.staff_name} (${input.fieldCorrected})`, { attendanceId: attId, reason: input.reason });
  return corr;
}

export async function decideAttendanceCorrectionOn(
  client: DbClient,
  id: number | string,
  decision: "approved" | "rejected",
  reason: string | null,
  actor: CanonicalWorkforceActor,
  afterLock?: () => Promise<void>,
): Promise<HrAttendanceCorrectionView> {
  if (decision !== "approved" && decision !== "rejected") throw new Error("قرار غير صالح.");
  const corrId = Number(id);
  await lockPersonIdentityForOperation(client);
  const { rows: corrRows } = await client.query(
    `SELECT c.*, s.full_name as staff_name, s.user_id as staff_user_id FROM hr_attendance_corrections c JOIN hr_staff s ON s.id = c.staff_id WHERE c.id = $1 FOR UPDATE`,
    [corrId],
  );
  if (afterLock) await afterLock();
  if (!corrRows[0]) throw new Error("طلب تصحيح الحضور غير موجود.");
  const corr = corrRows[0];
  if (decision === "approved") {
    await assertPersonMayApprove(client, { actorUserId: actor.userId, subjectStaffId: corr.staff_id, requesterUserId: corr.requester_user_id, evidence: corr.identity_evidence, hasRequest: true });
  }
  if (decision === "approved" && (corr.requested_by === actor.username || corr.staff_user_id === actor.userId)) {
    throw new Error("لا يجوز اعتماد تصحيح الحضور ذاتيًا.");
  }
  if (corr.status !== "pending") {
    if (corr.status === decision) return mapCorrectionRow(corr);
    throw new Error("حُسم طلب التصحيح سابقًا.");
  }
  if (decision === "approved") {
    const { rows: [attendance] } = await client.query("SELECT * FROM hr_attendance_records WHERE id=$1 FOR UPDATE", [corr.attendance_id]);
    await assertSinglePairCorrection(client, attendance.schedule_id);
    const iso = (value: unknown) => value ? new Date(value as string).toISOString() : null;
    if (iso(attendance.check_in_actual) !== iso(corr.old_check_in) || iso(attendance.check_out_actual) !== iso(corr.old_check_out) || attendance.status !== corr.old_status) {
      throw new Error("تغيّر سجل الحضور؛ اطلب تصحيحًا جديدًا.");
    }
    const checkIn = corr.new_check_in ?? attendance.check_in_actual;
    const checkOut = corr.new_check_out ?? attendance.check_out_actual;
    if (checkIn && checkOut && new Date(checkOut).getTime() < new Date(checkIn).getTime()) throw new Error("وقت الخروج يسبق الدخول.");
    const { rows: [schedule] } = await client.query("SELECT * FROM hr_work_schedules WHERE id=$1", [attendance.schedule_id]);
    const calculated = calculateShiftAttendance({
      checkIn: checkIn ? new Date(checkIn) : null,
      checkOut: checkOut ? new Date(checkOut) : null,
      scheduledStart: schedule?.shift_start_time ?? "00:00",
      scheduledEnd: schedule?.shift_end_time ?? "23:59",
      graceMins: schedule?.grace_period_mins ?? 0,
      crossesMidnight: schedule?.crosses_midnight ?? false,
      timeZone: CLINIC_TIME_ZONE,
    });
    await client.query(
      `UPDATE hr_attendance_records SET check_in_actual=$1,check_out_actual=$2,status=$3,
       work_minutes=$4,late_minutes=$5,early_exit_minutes=$6,overtime_minutes=$7,is_incomplete=$8,updated_at=NOW() WHERE id=$9`,
      [checkIn, checkOut, corr.new_status !== corr.old_status ? corr.new_status : calculated.status, calculated.workMinutes, schedule ? calculated.lateMinutes : 0, schedule ? calculated.earlyExitMinutes : 0, schedule ? calculated.overtimeMinutes : 0, calculated.isIncomplete, corr.attendance_id],
    );
  }
  const { rows } = await client.query(
    `UPDATE hr_attendance_corrections SET approved_by = $1, approved_at = NOW(), status=$3, decision_reason=$4 WHERE id = $2 RETURNING *`,
    [actor.username, corrId, decision, reason],
  );
  const result = mapCorrectionRow({ ...rows[0], staff_name: corr.staff_name });
  await auditWithClient(client, "hr.attendance.correct", actorAsSession(actor), "hr_attendance_correction", corrId, `${corr.staff_name} (${decision})`, { decision, reason });
  return result;
}

export async function listLeaveTypesWith(q: CanonicalHrQuery) {
  const { rows } = await q.query(`SELECT * FROM hr_leave_types ORDER BY id ASC`);
  return rows.map((r) => ({
    id: Number(r.id),
    code: r.code as HrLeaveTypeCode,
    nameAr: String(r.name_ar),
    isPaid: Boolean(r.is_paid),
    defaultDaysPerYear: r.default_days_per_year !== null ? Number(r.default_days_per_year) : null,
    allowNegative: Boolean(r.allow_negative),
    requiresAttachment: Boolean(r.requires_attachment),
  }));
}

export async function listLeaveBalancesWith(
  q: CanonicalHrQuery,
  staffId: number | string,
  year: number,
  viewerScope: { allStaff: boolean; userId: number },
): Promise<HrLeaveBalanceView[]> {
  const params: unknown[] = [Number(staffId), Number(year)];
  const conditions = [`lb.staff_id = $1`, `lb.year = $2`];
  if (!viewerScope.allStaff) {
    params.push(viewerScope.userId);
    conditions.push(`s.user_id = $${params.length}`);
  }
  const { rows } = await q.query(
    `SELECT lb.*, s.full_name as staff_name, lt.name_ar as leave_type_name
     FROM hr_leave_balances lb JOIN hr_staff s ON s.id = lb.staff_id JOIN hr_leave_types lt ON lt.code = lb.leave_type_code
     WHERE ${conditions.join(" AND ")} ORDER BY lb.year DESC, s.full_name ASC`,
    params,
  );
  return rows.map(mapLeaveBalanceRow);
}

export async function listLeaveRequestsWith(
  q: CanonicalHrQuery,
  options: { staffId?: number | string; status?: HrLeaveRequestStatus; startDate?: string; endDate?: string },
  viewerScope: { allStaff: boolean; userId: number },
): Promise<HrLeaveRequestView[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (options.staffId) { params.push(Number(options.staffId)); conditions.push(`lr.staff_id = $${params.length}`); }
  if (options.status) { params.push(options.status); conditions.push(`lr.status = $${params.length}`); }
  if (options.startDate) { params.push(options.startDate); conditions.push(`lr.end_date >= $${params.length}`); }
  if (options.endDate) { params.push(options.endDate); conditions.push(`lr.start_date <= $${params.length}`); }
  if (!viewerScope.allStaff) { params.push(viewerScope.userId); conditions.push(`s.user_id = $${params.length}`); }
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const { rows } = await q.query(
    `SELECT lr.*, s.full_name as staff_name, s.job_title as staff_job_title, s.department, lt.name_ar as leave_type_name
     FROM hr_leave_requests lr JOIN hr_staff s ON s.id = lr.staff_id JOIN hr_leave_types lt ON lt.code = lr.leave_type_code
     ${whereClause} ORDER BY lr.created_at DESC`,
    params,
  );
  return rows.map(mapLeaveRequestRow);
}

export async function leaveStaffOptionsWith(
  q: CanonicalHrQuery,
  viewerScope: { allStaff: boolean; userId: number },
): Promise<Array<{ id: number; fullName: string; jobTitle: string }>> {
  const { rows } = await q.query(
    'SELECT id,full_name AS "fullName",job_title AS "jobTitle" FROM hr_staff WHERE ($1 OR user_id=$2) ORDER BY full_name',
    [viewerScope.allStaff, viewerScope.userId],
  );
  return rows as Array<{ id: number; fullName: string; jobTitle: string }>;
}

export async function adjustLeaveBalanceOn(
  client: DbClient,
  staffId: number | string,
  leaveTypeCode: string,
  year: number,
  allocatedDays: number,
  reason: string,
  actor: CanonicalWorkforceActor,
  options?: { allowSelf?: boolean },
  afterLock?: () => Promise<void>,
): Promise<HrLeaveBalanceView> {
  const sId = Number(staffId);
  const yr = Number(year);
  const days = Number(allocatedDays);
  if (!Number.isSafeInteger(sId) || sId < 1 || !Number.isInteger(yr) || yr < 2000 || yr > 9999 || !Number.isFinite(days) || days < 0 || days > 366) {
    throw new Error("تخصيص رصيد غير صالح أو غير مصرح به.");
  }
  await lockPersonIdentityForOperation(client);
  const staffRow = await client.query("SELECT id, user_id FROM hr_staff WHERE id=$1 FOR UPDATE", [sId]);
  if (afterLock) await afterLock();
  if (!staffRow.rows[0]) throw new Error("الموظف غير موجود.");
  if (options?.allowSelf === false && staffRow.rows[0].user_id === actor.userId) {
    throw new HrWorkforceMutationError("لا يجوز تعديل رصيد إجازاتك الشخصي ذاتيًا.", 403);
  }
  await assertDocumentedStaffForOperation(client, sId);
  const existing = await client.query("SELECT * FROM hr_leave_balances WHERE staff_id=$1 AND leave_type_code=$2 AND year=$3 FOR UPDATE", [sId, leaveTypeCode, yr]);
  const pending = Number((await client.query("SELECT COALESCE(SUM(days_count),0) AS days FROM hr_leave_requests WHERE staff_id=$1 AND leave_type_code=$2 AND EXTRACT(YEAR FROM start_date)=$3 AND status IN ('pending','under_review')", [sId, leaveTypeCode, yr])).rows[0].days);
  if (days + Number(existing.rows[0]?.carried_over_days ?? 0) < Number(existing.rows[0]?.used_days ?? 0) + pending) {
    throw new Error("الرصيد المخصص أقل من الأيام المستخدمة والمعلقة.");
  }
  const { rows } = await client.query(
    `INSERT INTO hr_leave_balances (staff_id, leave_type_code, year, allocated_days, effective_from, effective_to, pending_days)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (staff_id, leave_type_code, year) DO UPDATE
     SET allocated_days = EXCLUDED.allocated_days, pending_days = EXCLUDED.pending_days, updated_at = NOW() RETURNING *`,
    [sId, leaveTypeCode, yr, days, `${yr}-01-01`, `${yr}-12-31`, pending],
  );
  const balanceRes = await client.query(
    `SELECT lb.*, s.full_name as staff_name, lt.name_ar as leave_type_name
     FROM hr_leave_balances lb JOIN hr_staff s ON s.id = lb.staff_id JOIN hr_leave_types lt ON lt.code = lb.leave_type_code WHERE lb.id = $1`,
    [rows[0].id],
  );
  const balance = mapLeaveBalanceRow(balanceRes.rows[0]);
  await auditWithClient(client, "hr.leave.balance_adjust", actorAsSession(actor), "hr_leave_balance", balance.id, `${balance.staffName} (${balance.leaveTypeName} ${yr}: ${days} يوم)`, { staffId: sId, leaveTypeCode, year: yr, allocatedDays: days, reason });
  return balance;
}

export async function createLeaveRequestOn(
  client: DbClient,
  input: CreateLeaveRequestInput,
  actor: CanonicalWorkforceActor,
  options: { allowAnyStaff: boolean },
  afterLock?: () => Promise<void>,
): Promise<HrLeaveRequestView> {
  const staffId = Number(input.staffId);
  if (input.attachmentRefs !== undefined && (!Array.isArray(input.attachmentRefs) || input.attachmentRefs.length > 20 || !input.attachmentRefs.every(validLeaveAttachmentRef))) {
    throw new Error("مرجع المرفق يحتاج معرفًا واسمًا صالحين.");
  }
  const days = (Date.parse(input.endDate) - Date.parse(input.startDate)) / 86400000 + 1;
  if (!Number.isInteger(days) || days < 1 || input.startDate.slice(0, 4) !== input.endDate.slice(0, 4) || !input.reason.trim() || input.isPartialDay || input.daysCount !== days) {
    throw new Error("حدد أيام إجازة كاملة ضمن سنة واحدة؛ سياسة الإجازة الجزئية لم تُعتمد.");
  }
  await lockPersonIdentityForOperation(client);
  const staff = await client.query("SELECT user_id FROM hr_staff WHERE id=$1 FOR UPDATE", [staffId]);
  if (afterLock) await afterLock();
  if (!staff.rows[0] || (!options.allowAnyStaff && staff.rows[0].user_id !== actor.userId)) {
    throw new Error("الموظف غير موجود.");
  }
  await assertDocumentedStaffForOperation(client, staffId);
  const identityEvidence = await captureRequestIdentity(client, staffId, actor.userId);
  const overlapRes = await client.query(
    `SELECT id FROM hr_leave_requests WHERE staff_id = $1 AND status IN ('approved', 'pending', 'under_review') AND start_date <= $3 AND end_date >= $2`,
    [staffId, input.startDate, input.endDate],
  );
  if (overlapRes.rows.length > 0) throw new Error("يوجد طلب إجازة آخر متداخل في نفس الفترة الزمنية.");
  const { rows } = await client.query(
    `INSERT INTO hr_leave_requests (
      staff_id, leave_type_code, start_date, end_date, days_count,
      is_partial_day, partial_hours, reason, attachment_refs, created_by${identityEvidence ? ",requester_user_id,identity_evidence" : ""}
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10${identityEvidence ? ",$11,$12::jsonb" : ""}) RETURNING *`,
    [
      staffId, input.leaveTypeCode, input.startDate, input.endDate, input.daysCount,
      input.isPartialDay ?? false, input.partialHours ?? null, input.reason.trim(),
      JSON.stringify(input.attachmentRefs ?? []), actor.username,
      ...(identityEvidence ? [actor.userId, JSON.stringify(identityEvidence)] : []),
    ],
  );
  const year = new Date(input.startDate).getFullYear();
  await client.query(
    `UPDATE hr_leave_balances SET pending_days = pending_days + $1, updated_at = NOW() WHERE staff_id = $2 AND leave_type_code = $3 AND year = $4`,
    [input.daysCount, staffId, input.leaveTypeCode, year],
  );
  const reqRes = await client.query(
    `SELECT lr.*, s.full_name as staff_name, s.job_title as staff_job_title, s.department, lt.name_ar as leave_type_name
     FROM hr_leave_requests lr JOIN hr_staff s ON s.id = lr.staff_id JOIN hr_leave_types lt ON lt.code = lr.leave_type_code WHERE lr.id = $1`,
    [rows[0].id],
  );
  const req = mapLeaveRequestRow(reqRes.rows[0]);
  await auditWithClient(client, "hr.leave.request", actorAsSession(actor), "hr_leave_request", req.id, `${req.staffName} (${req.leaveTypeName} ${req.daysCount} يوم)`);
  return req;
}

export async function decideLeaveRequestOn(
  client: DbClient,
  requestId: number | string,
  decision: "approved" | "rejected" | "cancelled",
  reason: string,
  actor: CanonicalWorkforceActor,
  options?: { forbidRequesterApproval?: boolean },
  afterLock?: () => Promise<void>,
): Promise<HrLeaveRequestView> {
  if (!["approved", "rejected", "cancelled"].includes(decision)) throw new Error("قرار إجازة غير صالح.");
  const reqId = Number(requestId);
  await lockPersonIdentityForOperation(client);
  const { rows: currRows } = await client.query(
    `SELECT lr.*, s.full_name as staff_name, s.user_id as staff_user_id FROM hr_leave_requests lr JOIN hr_staff s ON s.id = lr.staff_id WHERE lr.id = $1 FOR UPDATE`,
    [reqId],
  );
  if (afterLock) await afterLock();
  if (!currRows[0]) throw new Error("طلب الإجازة غير موجود.");
  const curr = currRows[0];
  await client.query("SELECT id FROM hr_staff WHERE id=$1 FOR UPDATE", [curr.staff_id]);
  if (decision === "approved") {
    await assertPersonMayApprove(client, { actorUserId: actor.userId, subjectStaffId: curr.staff_id, requesterUserId: curr.requester_user_id, evidence: curr.identity_evidence, hasRequest: true });
    if (curr.staff_user_id === actor.userId || (options?.forbidRequesterApproval && curr.created_by === actor.username)) {
      throw new Error("لا يجوز اعتماد طلب الإجازة ذاتيًا.");
    }
  }
  if (curr.status === decision) return mapLeaveRequestRow(curr);
  const year = Number(postgresDateOnly(curr.start_date).slice(0, 4));
  if (decision === "approved") {
    const overlap = await client.query(`SELECT id FROM hr_leave_requests WHERE staff_id=$1 AND id<>$2 AND status IN ('pending','under_review','approved') AND start_date<=$4 AND end_date>=$3`, [curr.staff_id, reqId, curr.start_date, curr.end_date]);
    if (overlap.rows.length) throw new Error("يوجد طلب إجازة متداخل؛ راجعه قبل الاعتماد.");
    const type = await client.query("SELECT is_paid, requires_attachment FROM hr_leave_types WHERE code=$1 FOR SHARE", [curr.leave_type_code]);
    if (type.rows[0]?.requires_attachment && (!Array.isArray(curr.attachment_refs) || !curr.attachment_refs.some(validLeaveAttachmentRef))) {
      throw new Error("نوع الإجازة يتطلب مرفقًا قبل الاعتماد.");
    }
    const balance = await client.query("SELECT * FROM hr_leave_balances WHERE staff_id=$1 AND leave_type_code=$2 AND year=$3 FOR UPDATE", [curr.staff_id, curr.leave_type_code, year]);
    const b = balance.rows[0];
    if (type.rows[0]?.is_paid && (!b || Number(b.allocated_days) + Number(b.carried_over_days) - Number(b.used_days) - Number(b.pending_days) + (["pending", "under_review"].includes(curr.status) ? Number(curr.days_count) : 0) < Number(curr.days_count))) {
      throw new Error("رصيد الإجازة المدفوعة يحتاج تخصيصًا معتمدًا وكافيًا.");
    }
    const attendance = await client.query("SELECT id FROM hr_attendance_records WHERE staff_id=$1 AND attendance_date BETWEEN $2 AND $3", [curr.staff_id, curr.start_date, curr.end_date]);
    if (attendance.rows.length) throw new Error("يوجد سجل حضور في فترة الإجازة؛ راجعه قبل الاعتماد.");
    if (curr.status === "pending" || curr.status === "under_review") {
      await client.query(`UPDATE hr_leave_balances SET pending_days = GREATEST(0, pending_days - $1), used_days = used_days + $1, updated_at = NOW() WHERE staff_id = $2 AND leave_type_code = $3 AND year = $4`, [curr.days_count, curr.staff_id, curr.leave_type_code, year]);
    } else {
      await client.query(`UPDATE hr_leave_balances SET used_days = used_days + $1, updated_at = NOW() WHERE staff_id = $2 AND leave_type_code = $3 AND year = $4`, [curr.days_count, curr.staff_id, curr.leave_type_code, year]);
    }
    const start = new Date(`${postgresDateOnly(curr.start_date)}T00:00:00.000Z`);
    const end = new Date(`${postgresDateOnly(curr.end_date)}T00:00:00.000Z`);
    const cur = new Date(start);
    while (cur <= end) {
      const dStr = cur.toISOString().slice(0, 10);
      await client.query(
        `INSERT INTO hr_attendance_records (staff_id, attendance_date, status, notes, created_by)
         VALUES ($1, $2, 'on_leave', $3, $4) ON CONFLICT (staff_id, attendance_date) DO UPDATE SET status = 'on_leave', notes = EXCLUDED.notes, updated_at = NOW()`,
        [curr.staff_id, dStr, `إجازة معتمدة رقم #${reqId}`, actor.username],
      );
      cur.setUTCDate(cur.getUTCDate() + 1);
    }
  } else if (curr.status === "approved") {
    await client.query(`UPDATE hr_leave_balances SET used_days = GREATEST(0, used_days - $1), updated_at = NOW() WHERE staff_id = $2 AND leave_type_code = $3 AND year = $4`, [curr.days_count, curr.staff_id, curr.leave_type_code, year]);
    await client.query(
      `DELETE FROM hr_attendance_records WHERE staff_id = $1 AND attendance_date BETWEEN $2 AND $3 AND status = 'on_leave'
       AND notes = $4 AND check_in_raw IS NULL AND check_out_raw IS NULL
       AND NOT EXISTS(SELECT 1 FROM hr_attendance_punch_events e WHERE e.attendance_id=hr_attendance_records.id)
       AND NOT EXISTS(SELECT 1 FROM hr_attendance_corrections c WHERE c.attendance_id=hr_attendance_records.id)`,
      [curr.staff_id, curr.start_date, curr.end_date, `إجازة معتمدة رقم #${reqId}`],
    );
    await client.query(
      `UPDATE hr_attendance_records
       SET status=CASE WHEN check_in_actual IS NOT NULL AND check_out_actual IS NOT NULL THEN 'present'
                       WHEN check_in_actual IS NOT NULL OR check_out_actual IS NOT NULL THEN 'incomplete'
                       ELSE 'absent' END,
           is_incomplete=(check_in_actual IS NULL) <> (check_out_actual IS NULL), updated_at=NOW()
       WHERE staff_id=$1 AND attendance_date BETWEEN $2 AND $3 AND status='on_leave'`,
      [curr.staff_id, curr.start_date, curr.end_date],
    );
  } else if (curr.status === "pending" || curr.status === "under_review") {
    await client.query(`UPDATE hr_leave_balances SET pending_days = GREATEST(0, pending_days - $1), updated_at = NOW() WHERE staff_id = $2 AND leave_type_code = $3 AND year = $4`, [curr.days_count, curr.staff_id, curr.leave_type_code, year]);
  }
  await client.query(`UPDATE hr_leave_requests SET status = $1, decision_by = $2, decision_at = NOW(), decision_reason = $3, updated_at = NOW() WHERE id = $4 RETURNING *`, [decision, actor.username, reason.trim(), reqId]);
  const reqRes = await client.query(
    `SELECT lr.*, s.full_name as staff_name, s.job_title as staff_job_title, s.department, lt.name_ar as leave_type_name
     FROM hr_leave_requests lr JOIN hr_staff s ON s.id = lr.staff_id JOIN hr_leave_types lt ON lt.code = lr.leave_type_code WHERE lr.id = $1`,
    [reqId],
  );
  const req = mapLeaveRequestRow(reqRes.rows[0]);
  await auditWithClient(client, "hr.leave.decision", actorAsSession(actor), "hr_leave_request", req.id, `${req.staffName} (${decision === "approved" ? "قبول" : "رفض"} ${req.leaveTypeName})`, { decision, reason });
  return req;
}
