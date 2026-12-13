import "server-only";
import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { CanonicalHrRefusal, canonicalHrRoute } from "./canonical-hr-http";
import { runCanonicalReadSnapshot, type CanonicalSnapshotQuery } from "./canonical-read-snapshot";
import { CLINIC_TIME_ZONE, getPool, insertAuditRow, patientInDoctorScopeWith, type DbClient } from "./db";
import {
  TASK_CREATE_FINGERPRINT,
  TASK_LINK_KIND_LABEL,
  TASK_LINK_KINDS,
  TASK_PRIORITY_LABEL,
  TASK_STATUS_LABEL,
  describeLinkTarget,
  isTaskLinkKind,
  isTaskPriority,
  recordTaskEvent,
  staffIdForUser,
  taskToView,
  type ChecklistOperation,
  type HrTaskRow,
  type HrTaskView,
  type TaskLinkKind,
  type TaskListFilters,
  type TaskPriority,
  type TaskStatus,
  type UpdateTaskPatch,
} from "./hr";
import { parseTaskDeadline } from "./hr-task-time";
import type { StaffRecordConstraint } from "./staff-capabilities";
import {
  assertStaffOperation,
  staffOperationCapabilities,
  staffOperationIdentity,
  staffOperationPatientScope,
  withStaffOperation,
} from "./staff-operation-runtime";

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_PG_INT = 2_147_483_647;

const TASK_STATUS_EVENT: Record<TaskStatus, string> = {
  planned: "أعادتها إلى مخططة",
  in_progress: "بدأها",
  blocked: "أوقفها — متعطلة",
  completed: "أكملها",
  cancelled: "ألغاها",
};

function parsePositiveId(raw: unknown, message: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > MAX_PG_INT) {
    throw new CanonicalHrRefusal("invalid_id", 400, message);
  }
  return n;
}

function canSeeTaskCanonical(
  task: Pick<HrTaskRow, "is_private" | "owner_user_id" | "assignee_staff_id">,
  userId: number,
  viewerStaffId: number | null,
  oversight: boolean,
): boolean {
  if (task.is_private) return Number(task.owner_user_id) === userId;
  if (oversight) return true;
  if (Number(task.owner_user_id) === userId) return true;
  return viewerStaffId !== null && task.assignee_staff_id !== null && Number(task.assignee_staff_id) === viewerStaffId;
}

function canManageTaskCanonical(
  task: Pick<HrTaskRow, "is_private" | "owner_user_id">,
  userId: number,
  oversight: boolean,
): boolean {
  if (task.is_private) return Number(task.owner_user_id) === userId;
  return oversight || Number(task.owner_user_id) === userId;
}

function canWorkOnTaskCanonical(
  task: Pick<HrTaskRow, "is_private" | "owner_user_id" | "assignee_staff_id">,
  userId: number,
  viewerStaffId: number | null,
  oversight: boolean,
): boolean {
  if (task.is_private) return Number(task.owner_user_id) === userId;
  if (oversight || Number(task.owner_user_id) === userId) return true;
  return viewerStaffId !== null && task.assignee_staff_id !== null && Number(task.assignee_staff_id) === viewerStaffId;
}

async function patientInConstraint(
  q: CanonicalSnapshotQuery,
  patientScope: StaffRecordConstraint,
  patientId: number,
): Promise<boolean> {
  if (patientScope.kind === "none") return false;
  const { rows } = await q.query("SELECT 1 FROM patients WHERE id = $1", [patientId]);
  if (!rows.length) return false;
  if (patientScope.kind === "all") return true;
  return patientInDoctorScopeWith(q, patientScope.clinicianPartyId, patientId);
}

async function linkReadableForCanonical(
  q: CanonicalSnapshotQuery,
  patientScope: StaffRecordConstraint,
  grants: { canViewLab: boolean; canViewInventory: boolean },
  kind: TaskLinkKind,
  linkId: number,
): Promise<boolean> {
  if (kind === "patient") {
    return patientInConstraint(q, patientScope, linkId);
  }
  if (kind === "lab_order") {
    if (!grants.canViewLab || patientScope.kind === "none") return false;
    const { rows } = await q.query<{ patient_id: number | null }>("SELECT patient_id FROM lab_orders WHERE id = $1", [linkId]);
    if (!rows.length) return false;
    const patientId = rows[0].patient_id;
    if (patientId === null) return patientScope.kind === "all";
    return patientInConstraint(q, patientScope, Number(patientId));
  }
  if (!grants.canViewInventory) return false;
  const { rows } = await q.query("SELECT 1 FROM inventory_items WHERE id = $1", [linkId]);
  return rows.length > 0;
}

async function actorDisplayNameOn(q: CanonicalSnapshotQuery, userId: number, username: string): Promise<string> {
  const { rows } = await q.query("SELECT display_name FROM users WHERE id = $1", [userId]);
  return rows.length > 0 && rows[0].display_name ? String(rows[0].display_name) : username;
}

export async function canonicalTasksGet(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    async (handle) => {
      const url = new URL(request.url);
      const status = url.searchParams.get("status");
      const priority = url.searchParams.get("priority");
      const filters: TaskListFilters = {
        status: status && ["planned", "in_progress", "blocked", "completed", "cancelled"].includes(status)
          ? (status as TaskListFilters["status"])
          : null,
        priority: priority && ["low", "normal", "high", "urgent"].includes(priority)
          ? (priority as TaskListFilters["priority"])
          : null,
        search: url.searchParams.get("q")?.slice(0, 120) ?? null,
        overdueOnly: url.searchParams.get("overdue") === "1",
        assigneeStaffId: (() => {
          const raw = url.searchParams.get("assigneeStaffId");
          const parsed = Number(raw);
          return raw && Number.isInteger(parsed) && parsed > 0 && parsed <= MAX_PG_INT ? parsed : null;
        })(),
        scope: url.searchParams.get("scope") === "team" ? "team" : "mine",
      };

      return runCanonicalReadSnapshot(
        handle,
        "tasks.use",
        async (q, scope) => {
          const viewerStaffId = await staffIdForUser(scope.userId, q);
          const oversight = scope.granted("hr.directory.view");
          const params: unknown[] = [scope.userId];
          const visibility: string[] = [`(t.is_private AND t.owner_user_id = $1)`];
          if (oversight) {
            visibility.push(`(NOT t.is_private)`);
          } else {
            visibility.push(`(NOT t.is_private AND t.owner_user_id = $1)`);
          }
          if (viewerStaffId !== null) {
            params.push(viewerStaffId);
            visibility.push(`(NOT t.is_private AND t.assignee_staff_id = $${params.length})`);
          }
          let mineOnly: string | null = null;
          if (filters.scope === "mine") {
            const mine = [`t.owner_user_id = $1`];
            if (viewerStaffId !== null) mine.push(`t.assignee_staff_id = $${params.length}`);
            mineOnly = `(${mine.join(" OR ")})`;
          }
          const conditions: string[] = [`(${visibility.join(" OR ")})`];
          if (mineOnly) conditions.push(mineOnly);
          if (filters.status) { params.push(filters.status); conditions.push(`t.status = $${params.length}`); }
          if (filters.priority) { params.push(filters.priority); conditions.push(`t.priority = $${params.length}`); }
          if (filters.assigneeStaffId) { params.push(filters.assigneeStaffId); conditions.push(`t.assignee_staff_id = $${params.length}`); }
          if (filters.overdueOnly) conditions.push(`t.due_at IS NOT NULL AND t.due_at < NOW() AND t.status IN ('planned','in_progress','blocked')`);
          if (filters.search && filters.search.trim()) {
            params.push(`%${filters.search.trim()}%`);
            conditions.push(`(t.title ILIKE $${params.length} OR t.description ILIKE $${params.length})`);
          }
          const where = `WHERE ${conditions.join(" AND ")}`;
          const rows = await q.query(`SELECT t.* FROM hr_tasks t ${where} ORDER BY t.updated_at DESC LIMIT 300`, params);
          const countResult = await q.query(
            `SELECT t.status, COUNT(*)::int AS n,
               COUNT(*) FILTER (WHERE t.due_at IS NOT NULL AND t.due_at < NOW()
                 AND t.status IN ('planned','in_progress','blocked'))::int AS overdue
             FROM hr_tasks t ${where} GROUP BY t.status`,
            params,
          );
          const counts: Record<TaskStatus, number> = { planned: 0, in_progress: 0, blocked: 0, completed: 0, cancelled: 0 };
          let overdueCount = 0;
          for (const row of countResult.rows) {
            const st = String(row.status) as TaskStatus;
            if (st in counts) counts[st] = Number(row.n);
            overdueCount += Number(row.overdue);
          }
          const nowMs = Date.now();
          return {
            tasks: rows.rows.map((r) => taskToView(r as unknown as HrTaskRow, nowMs)),
            counts,
            overdueCount,
            timeZone: CLINIC_TIME_ZONE,
          };
        },
        { errorPrefix: "CANONICAL_TASKS_LIST", maxBytes: MAX_BYTES },
      );
    },
    "تعذّر تحميل المهام.",
  );
}

export async function canonicalTasksPost(request: Request): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, source) => {
      const title = typeof source.title === "string" ? source.title.trim() : "";
      if (!title || title.length > 200) {
        throw new CanonicalHrRefusal("invalid_title", 400, "اكتب عنوان المهمة (إلى 200 حرف).");
      }
      const description = typeof source.description === "string" ? source.description.trim().slice(0, 4000) : "";
      const isPrivate = source.isPrivate === true;
      const priorityInput = source.priority ?? "normal";
      if (!isTaskPriority(priorityInput)) {
        throw new CanonicalHrRefusal("invalid_priority", 400, "الأولوية: منخفضة أو عادية أو عالية أو عاجلة.");
      }
      let dueAt: string | null = null;
      if (source.dueAt !== undefined && source.dueAt !== null && source.dueAt !== "") {
        try {
          dueAt = parseTaskDeadline(source.dueAt, CLINIC_TIME_ZONE);
        } catch {
          throw new CanonicalHrRefusal("invalid_due_at", 400, "موعد الاستحقاق بتوقيت العيادة أو بإزاحة زمنية صريحة.");
        }
      }
      let plannedFor: string | null = null;
      if (source.plannedFor !== undefined && source.plannedFor !== null && source.plannedFor !== "") {
        const raw = String(source.plannedFor);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
          throw new CanonicalHrRefusal("invalid_planned_for", 400, "تاريخ التخطيط بصيغة YYYY-MM-DD.");
        }
        plannedFor = raw;
      }
      const clientRequestId = source.clientRequestId === undefined || source.clientRequestId === null
        ? null
        : typeof source.clientRequestId === "string" ? source.clientRequestId.trim() : "";
      if (clientRequestId !== null && (clientRequestId.length < 8 || clientRequestId.length > 100)) {
        throw new CanonicalHrRefusal("invalid_request_key", 400, "مفتاح طلب الإنشاء غير صالح.");
      }
      const rawAssignee = Number(source.assigneeStaffId);
      const assigneeStaffId = source.assigneeStaffId !== undefined && source.assigneeStaffId !== null
        && Number.isInteger(rawAssignee) && rawAssignee > 0 && rawAssignee <= MAX_PG_INT ? rawAssignee : null;
      if (isPrivate && assigneeStaffId !== null) {
        throw new CanonicalHrRefusal("private_task_assignee", 400, "المهمة الخاصة لك وحدك — أزل الإسناد أو اجعلها مشتركة.");
      }

      const canonicalIntent = {
        title,
        description,
        isPrivate,
        priority: priorityInput,
        dueAt: dueAt ? new Date(dueAt).toISOString() : null,
        plannedFor,
        assigneeStaffId,
      };
      const fingerprint = TASK_CREATE_FINGERPRINT + createHash("sha256").update(JSON.stringify(canonicalIntent)).digest("hex");

      return withStaffOperation(getPool(), handle, "tasks.use", async (client, opHandle) => {
        const identity = await staffOperationIdentity(client, opHandle, "tasks.use");
        const refusalExtra = (status: 400 | 403 | 404) =>
          [400, 403, 404].includes(status)
            ? { creationRefusal: { clientRequestId, username: identity.username, role: identity.role, noWrite: true } }
            : undefined;

        if (source.expectedOwner !== undefined) {
          const expected = source.expectedOwner as { username?: unknown; role?: unknown } | null;
          if (!expected || expected.username !== identity.username || (expected.role !== undefined && expected.role !== identity.role)) {
            throw new CanonicalHrRefusal("owner_changed", 403, "تغيّر صاحب الجلسة؛ لم يُنفّذ طلب الإنشاء المحفوظ.", refusalExtra(403));
          }
        }

        const caps = await staffOperationCapabilities(client, opHandle, "tasks.use", ["hr.directory.view"]);
        const oversight = caps.has("hr.directory.view");
        if (!isPrivate && assigneeStaffId !== null && !oversight) {
          throw new CanonicalHrRefusal(
            "task_assign_forbidden",
            403,
            "إسناد المهام للإدارة المخولة — أنشئ المهمة بلا مسؤولٍ وستتابعها الإدارة.",
            refusalExtra(403),
          );
        }

        if (clientRequestId !== null) {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`hr-task-create:${clientRequestId}`]);
        }
        const existing = clientRequestId === null
          ? null
          : await client.query("SELECT * FROM hr_tasks WHERE client_request_id = $1 FOR UPDATE", [clientRequestId]);
        await assertStaffOperation(client, opHandle, "tasks.use");

        if (existing && existing.rows[0]) {
          const row = existing.rows[0] as unknown as HrTaskRow;
          const viewerStaffId = await staffIdForUser(identity.userId, client);
          if (Number(row.owner_user_id) !== identity.userId || !canSeeTaskCanonical(row, identity.userId, viewerStaffId, oversight)) {
            throw new CanonicalHrRefusal("request_key_conflict", 409, "تعذّر تأكيد طلب الإنشاء بهذا المفتاح. راجع مهامك قبل إنشاء طلب آخر.");
          }
          const evidence = await client.query(
            "SELECT old_value FROM hr_task_events WHERE task_id = $1 AND action = 'create' AND actor_user_id = $2 ORDER BY id LIMIT 1",
            [row.id, identity.userId],
          );
          if (evidence.rows[0]?.old_value !== fingerprint) {
            throw new CanonicalHrRefusal("request_key_conflict", 409, "تعذّر تأكيد طلب الإنشاء بهذا المفتاح. راجع مهامك قبل إنشاء طلب آخر.");
          }
          return {
            ...taskToView(row),
            creationReceipt: { clientRequestId, username: identity.username, role: identity.role },
          };
        }

        let resolvedStaffId: number | null = null;
        let resolvedUserId: number | null = null;
        let assigneeLabel = "";
        if (!isPrivate && assigneeStaffId !== null) {
          const { readOperationalEmployment } = await import("./hr-operational-employment");
          const staff = await client.query("SELECT id, full_name, user_id, work_status FROM hr_staff WHERE id = $1 FOR SHARE", [assigneeStaffId]);
          await assertStaffOperation(client, opHandle, "tasks.use");
          if (!staff.rows[0]) {
            throw new CanonicalHrRefusal("staff_not_found", 404, "ملف الموظف المسند إليه غير موجود.", refusalExtra(404));
          }
          const emp = await readOperationalEmployment(client, [Number(staff.rows[0].id)]);
          if (emp.forStaff({ id: Number(staff.rows[0].id), work_status: staff.rows[0].work_status }).status !== "active") {
            throw new CanonicalHrRefusal(
              "inactive_assignee",
              400,
              "لا تُسند مهمة لموظف غير نشط أو حالته المؤرخة غير معروفة؛ راجع تاريخ العمل.",
              refusalExtra(400),
            );
          }
          resolvedStaffId = Number(staff.rows[0].id);
          resolvedUserId = staff.rows[0].user_id === null ? null : Number(staff.rows[0].user_id);
          assigneeLabel = String(staff.rows[0].full_name);
        }

        const displayName = await actorDisplayNameOn(client, identity.userId, identity.username);
        const inserted = await client.query(
          `INSERT INTO hr_tasks
             (title, description, is_private, status, priority, due_at, planned_for, owner_user_id, owner_display_name,
              assignee_staff_id, assignee_user_id, assignee_label, created_by, client_request_id)
           VALUES ($1, $2, $3, 'planned', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           ON CONFLICT (client_request_id) WHERE client_request_id IS NOT NULL DO NOTHING
           RETURNING *`,
          [
            canonicalIntent.title, canonicalIntent.description, canonicalIntent.isPrivate,
            canonicalIntent.priority, canonicalIntent.dueAt, canonicalIntent.plannedFor,
            identity.userId, displayName, resolvedStaffId, resolvedUserId, assigneeLabel, identity.username, clientRequestId,
          ],
        );
        if (!inserted.rows[0]) {
          throw new CanonicalHrRefusal("request_key_conflict", 409, "تعذّر تأكيد طلب الإنشاء بهذا المفتاح. راجع مهامك قبل إنشاء طلب آخر.");
        }
        const row = inserted.rows[0] as unknown as HrTaskRow;
        await recordTaskEvent(client, {
          taskId: row.id,
          actorUserId: identity.userId,
          actorDisplayName: displayName,
          action: "create",
          field: canonicalIntent.isPrivate ? "is_private" : null,
          oldValue: clientRequestId === null ? null : fingerprint,
          newValue: canonicalIntent.isPrivate ? "خاصة" : assigneeLabel || null,
        });
        await insertAuditRow(client, {
          action: "task.create",
          entity: "hr_task",
          entityId: String(row.id),
          entityLabel: canonicalIntent.isPrivate ? "إنشاء مهمة خاصة" : `إنشاء مهمة مسندة إلى ${assigneeLabel || "لا أحد"}`,
          details: { private: canonicalIntent.isPrivate },
          actor: identity.username,
          actorRole: identity.role,
        });
        return {
          ...taskToView(row),
          creationReceipt: { clientRequestId, username: identity.username, role: identity.role },
        };
      });
    },
    "تعذّر إنشاء المهمة.",
    201,
  );
}

export async function canonicalTaskGet(rawId: string): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    async (handle) => {
      const taskId = parsePositiveId(rawId, "رقم المهمة غير صالح.");
      return runCanonicalReadSnapshot(
        handle,
        "tasks.use",
        async (q, scope) => {
          const result = await q.query("SELECT * FROM hr_tasks WHERE id = $1", [taskId]);
          if (!result.rows.length) {
            throw new CanonicalHrRefusal("task_not_found", 404, "المهمة غير موجودة أو غير مرئية لك.");
          }
          const row = result.rows[0] as unknown as HrTaskRow;
          const viewerStaffId = await staffIdForUser(scope.userId, q);
          const oversight = scope.granted("hr.directory.view");
          if (!canSeeTaskCanonical(row, scope.userId, viewerStaffId, oversight)) {
            throw new CanonicalHrRefusal("task_not_found", 404, "المهمة غير موجودة أو غير مرئية لك.");
          }
          const grants = {
            canViewLab: scope.granted("clinical.lab.view"),
            canViewInventory: scope.granted("inventory.references.view"),
          };
          const checklistResult = await q.query(
            "SELECT id, label, done, done_by, done_at FROM hr_task_checklist WHERE task_id = $1 ORDER BY position, id",
            [taskId],
          );
          const commentsResult = await q.query(
            "SELECT id, author_user_id, author_display_name, body, created_at FROM hr_task_comments WHERE task_id = $1 ORDER BY id",
            [taskId],
          );
          const eventsResult = await q.query(
            `SELECT id, actor_user_id, actor_display_name, action, field, old_value, new_value, link_id, created_at
             FROM hr_task_events WHERE task_id = $1 ORDER BY id DESC LIMIT 200`,
            [taskId],
          );
          const linksResult = await q.query(
            "SELECT id, link_kind, link_id, link_label FROM hr_task_links WHERE task_id = $1 ORDER BY id",
            [taskId],
          );
          const links: { id: number; kind: TaskLinkKind; linkId: number; label: string; readable: boolean }[] = [];
          for (const link of linksResult.rows) {
            const kind = String(link.link_kind) as TaskLinkKind;
            const linkId = Number(link.link_id);
            const readable = await linkReadableForCanonical(q, scope.patientScope, grants, kind, linkId);
            links.push({ id: Number(link.id), kind, linkId, label: readable ? String(link.link_label) : "", readable });
          }
          const events = [];
          for (const event of eventsResult.rows) {
            const action = String(event.action);
            const field = event.field ? String(event.field) : null;
            let oldValue = event.old_value ? String(event.old_value) : null;
            let newValue = event.new_value ? String(event.new_value) : null;
            if (action === "create" && oldValue?.startsWith(TASK_CREATE_FINGERPRINT)) oldValue = null;
            if ((action === "link" || action === "unlink") && field !== null) {
              const kind = field as TaskLinkKind;
              const linkId = event.link_id === null || event.link_id === undefined ? null : Number(event.link_id);
              const readable = linkId !== null
                && (TASK_LINK_KINDS as readonly string[]).includes(kind)
                && await linkReadableForCanonical(q, scope.patientScope, grants, kind, linkId);
              if (!readable) {
                oldValue = null;
                newValue = null;
              }
            }
            events.push({
              id: Number(event.id),
              actorUserId: Number(event.actor_user_id),
              actorDisplayName: String(event.actor_display_name),
              action,
              field,
              oldValue,
              newValue,
              createdAt: new Date(event.created_at).toISOString(),
            });
          }
          return {
            task: taskToView(row),
            checklist: checklistResult.rows.map((item) => ({
              id: Number(item.id),
              label: String(item.label),
              done: Boolean(item.done),
              doneBy: item.done_by ? String(item.done_by) : null,
              doneAt: item.done_at ? new Date(item.done_at).toISOString() : null,
            })),
            comments: commentsResult.rows.map((comment) => ({
              id: Number(comment.id),
              authorUserId: Number(comment.author_user_id),
              authorDisplayName: String(comment.author_display_name),
              body: String(comment.body),
              createdAt: new Date(comment.created_at).toISOString(),
            })),
            events,
            links,
            permissions: {
              canManage: canManageTaskCanonical(row, scope.userId, oversight),
              canWork: canWorkOnTaskCanonical(row, scope.userId, viewerStaffId, oversight),
            },
          };
        },
        { errorPrefix: "CANONICAL_TASK_DETAIL", maxBytes: MAX_BYTES },
      );
    },
    "تعذّر تحميل المهمة.",
  );
}

export async function canonicalTaskPatch(request: Request, rawId: string): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, source) => {
      const taskId = parsePositiveId(rawId, "رقم المهمة غير صالح.");
      const patch: UpdateTaskPatch = {};
      if (source.title !== undefined) {
        const title = typeof source.title === "string" ? source.title.trim() : "";
        if (!title || title.length > 200) throw new CanonicalHrRefusal("invalid_title", 400, "العنوان نصٌّ من 1 إلى 200 حرف.");
        patch.title = title;
      }
      if (source.description !== undefined) {
        if (typeof source.description !== "string" || source.description.length > 4000) {
          throw new CanonicalHrRefusal("invalid_description", 400, "الوصف نصٌّ حتى 4000 حرف.");
        }
        patch.description = source.description.trim();
      }
      if (source.priority !== undefined) {
        if (!isTaskPriority(source.priority)) throw new CanonicalHrRefusal("invalid_priority", 400, "الأولوية: منخفضة أو عادية أو عالية أو عاجلة.");
        patch.priority = source.priority as TaskPriority;
      }
      if (source.dueAt !== undefined) {
        if (source.dueAt === null || source.dueAt === "") patch.dueAt = null;
        else {
          try { patch.dueAt = parseTaskDeadline(source.dueAt, CLINIC_TIME_ZONE); }
          catch { throw new CanonicalHrRefusal("invalid_due_at", 400, "موعد الاستحقاق بتوقيت العيادة أو بإزاحة زمنية صريحة."); }
        }
      }
      if (source.plannedFor !== undefined) {
        if (source.plannedFor === null || source.plannedFor === "") patch.plannedFor = null;
        else if (typeof source.plannedFor === "string" && /^\d{4}-\d{2}-\d{2}$/.test(source.plannedFor)) patch.plannedFor = source.plannedFor;
        else throw new CanonicalHrRefusal("invalid_planned_for", 400, "تاريخ التخطيط بصيغة YYYY-MM-DD.");
      }
      if (source.status !== undefined) {
        if (typeof source.status !== "string" || !["planned", "in_progress", "blocked", "completed", "cancelled"].includes(source.status)) {
          throw new CanonicalHrRefusal("invalid_status", 400, "الحالة: مخططة أو جارية أو متعطلة أو مكتملة أو ملغاة.");
        }
        patch.status = source.status as TaskStatus;
      }
      if (source.assigneeStaffId !== undefined) {
        if (source.assigneeStaffId === null) patch.assigneeStaffId = null;
        else patch.assigneeStaffId = parsePositiveId(source.assigneeStaffId, "المسؤول موظفٌ من ملفات الطاقم.");
      }
      if (source.convertToShared === true) patch.convertToShared = true;
      if (typeof source.expectedUpdatedAt === "string" && source.expectedUpdatedAt) {
        patch.expectedUpdatedAt = source.expectedUpdatedAt;
      }

      const managementChangeRequested =
        patch.title !== undefined
        || patch.description !== undefined
        || patch.priority !== undefined
        || patch.dueAt !== undefined
        || patch.plannedFor !== undefined
        || patch.assigneeStaffId !== undefined
        || patch.convertToShared === true;

      return withStaffOperation(getPool(), handle, "tasks.use", async (client, opHandle): Promise<HrTaskView> => {
        const current = await client.query("SELECT * FROM hr_tasks WHERE id = $1 FOR UPDATE", [taskId]);
        const identity = await staffOperationIdentity(client, opHandle, "tasks.use");
        const caps = await staffOperationCapabilities(client, opHandle, "tasks.use", ["hr.directory.view"]);
        const oversight = caps.has("hr.directory.view");
        if (!current.rows[0]) throw new CanonicalHrRefusal("task_not_found", 404, "المهمة غير موجودة أو غير مرئية لك.");
        const row = current.rows[0] as unknown as HrTaskRow;
        const viewerStaffId = await staffIdForUser(identity.userId, client);
        if (!canSeeTaskCanonical(row, identity.userId, viewerStaffId, oversight)) {
          throw new CanonicalHrRefusal("task_not_found", 404, "المهمة غير موجودة أو غير مرئية لك.");
        }
        if (managementChangeRequested && !canManageTaskCanonical(row, identity.userId, oversight)) {
          throw new CanonicalHrRefusal(
            "task_manage_forbidden",
            403,
            "تعديل عنوان المهمة أو وصفها أو أولويتها أو موعديها أو مسؤولها أو مشاركتها يتطلب صلاحية إدارة المهمة — المكلّف يغيّر الحالة ويعلّق ويعمل في القائمة.",
          );
        }
        if (patch.assigneeStaffId !== undefined && patch.assigneeStaffId !== null && !oversight) {
          throw new CanonicalHrRefusal("task_assign_forbidden", 403, "إسناد المهام للإدارة المخولة بدليل الموظفين.");
        }
        if (patch.expectedUpdatedAt !== undefined) {
          const expected = new Date(patch.expectedUpdatedAt).getTime();
          if (!Number.isFinite(expected) || expected !== new Date(row.updated_at).getTime()) {
            throw new CanonicalHrRefusal("task_stale", 409, "غُيِّرت المهمة من جلسة أخرى بعد فتحك لها — أعد التحميل ثم أعد المحاولة.");
          }
        }

        const sets: string[] = [];
        const params: unknown[] = [];
        const events: { action: "update" | "status" | "assign" | "visibility"; field: string; oldValue: string | null; newValue: string | null }[] = [];

        if (patch.convertToShared === true && row.is_private) {
          sets.push(`is_private = FALSE`);
          events.push({ action: "visibility", field: "is_private", oldValue: "خاصة", newValue: "مشتركة" });
        }
        if (patch.title !== undefined && patch.title !== row.title) {
          params.push(patch.title); sets.push(`title = $${params.length}`); events.push({ action: "update", field: "title", oldValue: row.title, newValue: patch.title });
        }
        if (patch.description !== undefined && patch.description !== row.description) {
          params.push(patch.description); sets.push(`description = $${params.length}`); events.push({ action: "update", field: "description", oldValue: null, newValue: null });
        }
        if (patch.priority !== undefined && patch.priority !== row.priority) {
          params.push(patch.priority); sets.push(`priority = $${params.length}`); events.push({ action: "update", field: "priority", oldValue: TASK_PRIORITY_LABEL[row.priority], newValue: TASK_PRIORITY_LABEL[patch.priority] });
        }
        if (patch.dueAt !== undefined && (patch.dueAt ?? null) !== (row.due_at ? new Date(row.due_at).toISOString() : null)) {
          params.push(patch.dueAt); sets.push(`due_at = $${params.length}`); events.push({ action: "update", field: "due_at", oldValue: row.due_at ? new Date(row.due_at).toISOString() : null, newValue: patch.dueAt });
        }
        if (patch.plannedFor !== undefined && (patch.plannedFor ?? null) !== (row.planned_for ? String(row.planned_for).slice(0, 10) : null)) {
          params.push(patch.plannedFor); sets.push(`planned_for = $${params.length}`); events.push({ action: "update", field: "planned_for", oldValue: row.planned_for ? String(row.planned_for).slice(0, 10) : null, newValue: patch.plannedFor });
        }
        if (patch.assigneeStaffId !== undefined && patch.assigneeStaffId !== row.assignee_staff_id) {
          if (row.is_private && patch.convertToShared !== true) {
            throw new CanonicalHrRefusal("private_task_assignee", 400, "المهمة الخاصة لا تقبل إسنادًا.");
          }
          if (patch.assigneeStaffId === null) {
            sets.push(`assignee_staff_id = NULL, assignee_user_id = NULL, assignee_label = ''`);
            events.push({ action: "assign", field: "assignee", oldValue: row.assignee_label || null, newValue: null });
          } else {
            const { readOperationalEmployment } = await import("./hr-operational-employment");
            const staff = await client.query("SELECT id, full_name, user_id, work_status FROM hr_staff WHERE id = $1 FOR SHARE", [patch.assigneeStaffId]);
            await assertStaffOperation(client, opHandle, "tasks.use");
            if (!staff.rowCount) throw new CanonicalHrRefusal("staff_not_found", 404, "ملف الموظف المسند إليه غير موجود.");
            const emp = await readOperationalEmployment(client, [Number(staff.rows[0].id)]);
            if (emp.forStaff({ id: Number(staff.rows[0].id), work_status: staff.rows[0].work_status }).status !== "active") {
              throw new CanonicalHrRefusal("inactive_assignee", 400, "لا تُسند مهمة لموظف غير نشط أو حالته المؤرخة غير معروفة؛ راجع تاريخ العمل.");
            }
            params.push(Number(staff.rows[0].id), staff.rows[0].user_id === null ? null : Number(staff.rows[0].user_id), String(staff.rows[0].full_name));
            sets.push(`assignee_staff_id = $${params.length - 2}, assignee_user_id = $${params.length - 1}, assignee_label = $${params.length}`);
            events.push({ action: "assign", field: "assignee", oldValue: row.assignee_label || null, newValue: String(staff.rows[0].full_name) });
          }
        }
        if (patch.status !== undefined && patch.status !== row.status) {
          if (!canWorkOnTaskCanonical(row, identity.userId, viewerStaffId, oversight)) {
            throw new CanonicalHrRefusal("task_work_forbidden", 403, "لا تعمل في هذه المهمة.");
          }
          params.push(patch.status);
          sets.push(`status = $${params.length}`);
          if (patch.status === "completed") sets.push(`completed_at = NOW()`);
          else if (row.status === "completed") sets.push(`completed_at = NULL`);
          events.push({ action: "status", field: "status", oldValue: TASK_STATUS_LABEL[row.status], newValue: TASK_STATUS_LABEL[patch.status] });
        }

        if (sets.length === 0) return taskToView(row);

        const displayName = await actorDisplayNameOn(client, identity.userId, identity.username);
        params.push(taskId);
        sets.push(`updated_at = NOW()`);
        const updated = await client.query(`UPDATE hr_tasks SET ${sets.join(", ")} WHERE id = $${params.length} RETURNING *`, params);
        const updatedRow = updated.rows[0] as unknown as HrTaskRow;
        for (const event of events) {
          await recordTaskEvent(client, {
            taskId,
            actorUserId: identity.userId,
            actorDisplayName: displayName,
            action: event.action,
            field: event.field,
            oldValue: event.oldValue,
            newValue: event.newValue,
          });
        }
        const primary = events[0];
        if (primary) {
          await insertAuditRow(client, {
            action: primary.action === "status" ? "task.status"
              : primary.action === "assign" ? "task.assign"
              : primary.action === "visibility" ? "task.visibility" : "task.update",
            entity: "hr_task",
            entityId: String(taskId),
            entityLabel: row.is_private
              ? `إجراء على مهمة خاصة (#${taskId})`
              : primary.action === "visibility" ? "تحويل مهمة خاصة إلى مشتركة"
              : primary.action === "status" ? `${TASK_STATUS_EVENT[patch.status ?? "planned"]} (#${taskId})`
              : `تعديل مهمة (#${taskId})`,
            details: { fields: events.map((e) => e.field), private: row.is_private },
            actor: identity.username,
            actorRole: identity.role,
          });
        }
        return taskToView(updatedRow);
      });
    },
    "تعذّر تحديث المهمة.",
  );
}

export async function canonicalTaskChecklistPost(request: Request, rawId: string): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, source) => {
      const taskId = parsePositiveId(rawId, "رقم المهمة غير صالح.");
      const clientRequestId = typeof source.clientRequestId === "string" && source.clientRequestId.trim().length >= 8
        ? source.clientRequestId.trim().slice(0, 100)
        : null;
      let operation: ChecklistOperation;
      if (source.op === "add") {
        const label = typeof source.label === "string" ? source.label.trim() : "";
        if (!label || label.length > 300) throw new CanonicalHrRefusal("invalid_label", 400, "بند التحقق نصٌّ من 1 إلى 300 حرف.");
        operation = { op: "add", label, clientRequestId };
      } else if (source.op === "toggle") {
        const itemId = parsePositiveId(source.itemId, "بند التحقق غير صالح.");
        operation = { op: "toggle", itemId, done: source.done === true };
      } else if (source.op === "remove") {
        const itemId = parsePositiveId(source.itemId, "بند التحقق غير صالح.");
        operation = { op: "remove", itemId };
      } else {
        throw new CanonicalHrRefusal("invalid_op", 400, "عملية قائمة التحقق: إضافة أو تحويل أو إزالة.");
      }

      return withStaffOperation(getPool(), handle, "tasks.use", async (client, opHandle) => {
        const current = await client.query("SELECT * FROM hr_tasks WHERE id = $1 FOR UPDATE", [taskId]);
        const identity = await staffOperationIdentity(client, opHandle, "tasks.use");
        const caps = await staffOperationCapabilities(client, opHandle, "tasks.use", ["hr.directory.view"]);
        const oversight = caps.has("hr.directory.view");
        if (!current.rows[0]) throw new CanonicalHrRefusal("task_not_found", 404, "المهمة غير موجودة أو غير مرئية لك.");
        const row = current.rows[0] as unknown as HrTaskRow;
        const viewerStaffId = await staffIdForUser(identity.userId, client);
        if (!canSeeTaskCanonical(row, identity.userId, viewerStaffId, oversight)) {
          throw new CanonicalHrRefusal("task_not_found", 404, "المهمة غير موجودة أو غير مرئية لك.");
        }
        if (!canWorkOnTaskCanonical(row, identity.userId, viewerStaffId, oversight)) {
          throw new CanonicalHrRefusal("task_work_forbidden", 403, "لا تعمل في هذه المهمة.");
        }
        const displayName = await actorDisplayNameOn(client, identity.userId, identity.username);
        let auditSummary: string | null = null;
        if (operation.op === "add") {
          const insertResult = operation.clientRequestId
            ? await client.query(
                `INSERT INTO hr_task_checklist (task_id, label, position, client_request_id)
                 SELECT $1, $2, COALESCE(MAX(position), 0) + 1, $3 FROM hr_task_checklist WHERE task_id = $1
                 ON CONFLICT (task_id, client_request_id) WHERE client_request_id IS NOT NULL DO NOTHING RETURNING id`,
                [taskId, operation.label, operation.clientRequestId],
              )
            : await client.query(
                `INSERT INTO hr_task_checklist (task_id, label, position)
                 SELECT $1, $2, COALESCE(MAX(position), 0) + 1 FROM hr_task_checklist WHERE task_id = $1 RETURNING id`,
                [taskId, operation.label],
              );
          if (insertResult.rows.length === 0) return { ok: true };
          await recordTaskEvent(client, { taskId, actorUserId: identity.userId, actorDisplayName: displayName, action: "checklist", field: "add", newValue: operation.label });
          auditSummary = `إضافة بند تحقق (#${taskId})`;
        } else if (operation.op === "toggle") {
          const item = await client.query("SELECT id, label FROM hr_task_checklist WHERE id = $1 AND task_id = $2 FOR UPDATE", [operation.itemId, taskId]);
          await assertStaffOperation(client, opHandle, "tasks.use");
          if (!item.rowCount) throw new CanonicalHrRefusal("item_not_found", 404, "بند التحقق غير موجود.");
          await client.query("UPDATE hr_task_checklist SET done = $1, done_by = $2, done_at = $3 WHERE id = $4", [operation.done, operation.done ? displayName : null, operation.done ? new Date() : null, operation.itemId]);
          await recordTaskEvent(client, { taskId, actorUserId: identity.userId, actorDisplayName: displayName, action: "checklist", field: operation.done ? "done" : "undone", newValue: String(item.rows[0].label) });
          auditSummary = `تحديث بند تحقق (#${taskId})`;
        } else {
          const item = await client.query("SELECT id, label FROM hr_task_checklist WHERE id = $1 AND task_id = $2 FOR UPDATE", [operation.itemId, taskId]);
          await assertStaffOperation(client, opHandle, "tasks.use");
          if (!item.rowCount) throw new CanonicalHrRefusal("item_not_found", 404, "بند التحقق غير موجود.");
          await client.query("DELETE FROM hr_task_checklist WHERE id = $1", [operation.itemId]);
          await recordTaskEvent(client, { taskId, actorUserId: identity.userId, actorDisplayName: displayName, action: "checklist", field: "remove", oldValue: String(item.rows[0].label) });
          auditSummary = `حذف بند تحقق (#${taskId})`;
        }
        await client.query("UPDATE hr_tasks SET updated_at = NOW() WHERE id = $1", [taskId]);
        await insertAuditRow(client, {
          action: "task.checklist",
          entity: "hr_task",
          entityId: String(taskId),
          entityLabel: row.is_private ? `إجراء على مهمة خاصة (#${taskId})` : auditSummary,
          details: { private: row.is_private },
          actor: identity.username,
          actorRole: identity.role,
        });
        return { ok: true };
      });
    },
    "تعذّر تحديث قائمة التحقق.",
  );
}

export async function canonicalTaskCommentsPost(request: Request, rawId: string): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, source) => {
      const taskId = parsePositiveId(rawId, "رقم المهمة غير صالح.");
      const commentBody = typeof source.body === "string" ? source.body.trim() : "";
      if (!commentBody || commentBody.length > 2000) {
        throw new CanonicalHrRefusal("invalid_body", 400, "اكتب التعليق (من 1 إلى 2000 حرف).");
      }
      const clientRequestId = typeof source.clientRequestId === "string" && source.clientRequestId.trim().length >= 8
        ? source.clientRequestId.trim().slice(0, 100)
        : null;

      return withStaffOperation(getPool(), handle, "tasks.use", async (client, opHandle) => {
        const current = await client.query("SELECT * FROM hr_tasks WHERE id = $1 FOR UPDATE", [taskId]);
        const identity = await staffOperationIdentity(client, opHandle, "tasks.use");
        const caps = await staffOperationCapabilities(client, opHandle, "tasks.use", ["hr.directory.view"]);
        const oversight = caps.has("hr.directory.view");
        if (!current.rows[0]) throw new CanonicalHrRefusal("task_not_found", 404, "المهمة غير موجودة أو غير مرئية لك.");
        const row = current.rows[0] as unknown as HrTaskRow;
        const viewerStaffId = await staffIdForUser(identity.userId, client);
        if (!canSeeTaskCanonical(row, identity.userId, viewerStaffId, oversight)) {
          throw new CanonicalHrRefusal("task_not_found", 404, "المهمة غير موجودة أو غير مرئية لك.");
        }
        if (!canWorkOnTaskCanonical(row, identity.userId, viewerStaffId, oversight)) {
          throw new CanonicalHrRefusal("task_work_forbidden", 403, "لا تعمل في هذه المهمة.");
        }
        const displayName = await actorDisplayNameOn(client, identity.userId, identity.username);
        const result = clientRequestId
          ? await client.query(
              `INSERT INTO hr_task_comments (task_id, author_user_id, author_display_name, body, client_request_id)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (task_id, client_request_id) WHERE client_request_id IS NOT NULL DO NOTHING
               RETURNING id, created_at`,
              [taskId, identity.userId, displayName, commentBody, clientRequestId],
            )
          : await client.query(
              `INSERT INTO hr_task_comments (task_id, author_user_id, author_display_name, body)
               VALUES ($1, $2, $3, $4) RETURNING id, created_at`,
              [taskId, identity.userId, displayName, commentBody],
            );
        if (result.rows.length === 0) {
          const existing = await client.query(
            "SELECT id, created_at FROM hr_task_comments WHERE task_id = $1 AND client_request_id = $2",
            [taskId, clientRequestId],
          );
          if (existing.rows.length > 0) {
            return { id: Number(existing.rows[0].id), createdAt: new Date(existing.rows[0].created_at).toISOString() };
          }
          throw new Error("comment_insert_failed");
        }
        await client.query("UPDATE hr_tasks SET updated_at = NOW() WHERE id = $1", [taskId]);
        await recordTaskEvent(client, { taskId, actorUserId: identity.userId, actorDisplayName: displayName, action: "comment" });
        await insertAuditRow(client, {
          action: "task.comment",
          entity: "hr_task",
          entityId: String(taskId),
          entityLabel: row.is_private ? `إجراء على مهمة خاصة (#${taskId})` : `تعليق على مهمة (#${taskId})`,
          details: { private: row.is_private },
          actor: identity.username,
          actorRole: identity.role,
        });
        return { id: Number(result.rows[0].id), createdAt: new Date(result.rows[0].created_at).toISOString() };
      });
    },
    "تعذّر إضافة التعليق.",
    201,
  );
}

export async function canonicalTaskLinksPost(request: Request, rawId: string): Promise<NextResponse | null> {
  return canonicalHrRoute(
    request,
    async (handle, source) => {
      const taskId = parsePositiveId(rawId, "رقم المهمة غير صالح.");
      if (!isTaskLinkKind(source.linkKind)) {
        throw new CanonicalHrRefusal("invalid_link_kind", 400, "نوع الرابط: مريض أو أمر مختبر أو بند مخزون.");
      }
      const linkKind = source.linkKind;
      const linkId = parsePositiveId(source.linkId, "معرّف السجل المربوط غير صالح.");

      return withStaffOperation(getPool(), handle, "tasks.use", async (client: DbClient, opHandle) => {
        const current = await client.query("SELECT * FROM hr_tasks WHERE id = $1 FOR UPDATE", [taskId]);
        const identity = await staffOperationIdentity(client, opHandle, "tasks.use");
        const caps = await staffOperationCapabilities(client, opHandle, "tasks.use", ["hr.directory.view", "clinical.lab.view", "inventory.references.view"]);
        const patientScope = await staffOperationPatientScope(client, opHandle, "tasks.use");
        const oversight = caps.has("hr.directory.view");
        if (!current.rows[0]) throw new CanonicalHrRefusal("task_not_found", 404, "المهمة غير موجودة أو غير مرئية لك.");
        const row = current.rows[0] as unknown as HrTaskRow;
        const viewerStaffId = await staffIdForUser(identity.userId, client);
        if (!canSeeTaskCanonical(row, identity.userId, viewerStaffId, oversight)) {
          throw new CanonicalHrRefusal("task_not_found", 404, "المهمة غير موجودة أو غير مرئية لك.");
        }
        if (!canManageTaskCanonical(row, identity.userId, oversight)) {
          throw new CanonicalHrRefusal("task_manage_forbidden", 403, "لا تدير هذه المهمة.");
        }
        const readable = await linkReadableForCanonical(
          client,
          patientScope,
          { canViewLab: caps.has("clinical.lab.view"), canViewInventory: caps.has("inventory.references.view") },
          linkKind,
          linkId,
        );
        if (!readable) {
          throw new CanonicalHrRefusal("link_target_inaccessible", 404, "السجل المطلوب ربطه غير موجود أو خارج صلاحياتك — الربط لا يمنح وصولًا.");
        }
        const label = await describeLinkTarget({ userId: identity.userId, username: identity.username, role: identity.role as never, expiresAt: Number.MAX_SAFE_INTEGER }, linkKind, linkId, client);
        if (label === null) throw new CanonicalHrRefusal("link_target_missing", 404, "السجل المطلوب ربطه غير موجود.");
        const duplicate = await client.query("SELECT 1 FROM hr_task_links WHERE task_id = $1 AND link_kind = $2 AND link_id = $3", [taskId, linkKind, linkId]);
        if (duplicate.rowCount) throw new CanonicalHrRefusal("duplicate_link", 409, "السجل مرتبط بهذه المهمة مسبقًا.");
        const displayName = await actorDisplayNameOn(client, identity.userId, identity.username);
        await client.query("INSERT INTO hr_task_links (task_id, link_kind, link_id, link_label, linked_by) VALUES ($1, $2, $3, $4, $5)", [taskId, linkKind, linkId, label, identity.username]);
        await client.query("UPDATE hr_tasks SET updated_at = NOW() WHERE id = $1", [taskId]);
        await recordTaskEvent(client, { taskId, actorUserId: identity.userId, actorDisplayName: displayName, action: "link", field: linkKind, newValue: label, linkId });
        await insertAuditRow(client, {
          action: "task.link",
          entity: "hr_task",
          entityId: String(taskId),
          entityLabel: row.is_private ? `إجراء على مهمة خاصة (#${taskId})` : `ربط مهمة (#${taskId}) بـ${TASK_LINK_KIND_LABEL[linkKind]}`,
          details: { kind: linkKind, linkId, private: row.is_private },
          actor: identity.username,
          actorRole: identity.role,
        });
        return { label };
      });
    },
    "تعذّر إنشاء الرابط.",
    201,
  );
}

export async function canonicalTaskLinksDelete(request: Request, rawId: string): Promise<NextResponse | null> {
  return canonicalHrRoute(
    null,
    async (handle) => {
      const taskId = parsePositiveId(rawId, "رقم المهمة غير صالح.");
      const url = new URL(request.url);
      const linkRowId = parsePositiveId(url.searchParams.get("linkId"), "معرّف الرابط غير صالح.");

      return withStaffOperation(getPool(), handle, "tasks.use", async (client, opHandle) => {
        const current = await client.query("SELECT * FROM hr_tasks WHERE id = $1 FOR UPDATE", [taskId]);
        const identity = await staffOperationIdentity(client, opHandle, "tasks.use");
        const caps = await staffOperationCapabilities(client, opHandle, "tasks.use", ["hr.directory.view"]);
        const oversight = caps.has("hr.directory.view");
        if (!current.rows[0]) throw new CanonicalHrRefusal("task_not_found", 404, "المهمة غير موجودة أو غير مرئية لك.");
        const row = current.rows[0] as unknown as HrTaskRow;
        const viewerStaffId = await staffIdForUser(identity.userId, client);
        if (!canSeeTaskCanonical(row, identity.userId, viewerStaffId, oversight)) {
          throw new CanonicalHrRefusal("task_not_found", 404, "المهمة غير موجودة أو غير مرئية لك.");
        }
        if (!canManageTaskCanonical(row, identity.userId, oversight)) {
          throw new CanonicalHrRefusal("task_manage_forbidden", 403, "لا تدير هذه المهمة.");
        }
        const link = await client.query("SELECT id, link_kind, link_id, link_label FROM hr_task_links WHERE id = $1 AND task_id = $2 FOR UPDATE", [linkRowId, taskId]);
        await assertStaffOperation(client, opHandle, "tasks.use");
        if (!link.rowCount) throw new CanonicalHrRefusal("link_not_found", 404, "الرابط غير موجود.");
        const displayName = await actorDisplayNameOn(client, identity.userId, identity.username);
        await client.query("DELETE FROM hr_task_links WHERE id = $1", [linkRowId]);
        await client.query("UPDATE hr_tasks SET updated_at = NOW() WHERE id = $1", [taskId]);
        await recordTaskEvent(client, {
          taskId,
          actorUserId: identity.userId,
          actorDisplayName: displayName,
          action: "unlink",
          field: String(link.rows[0].link_kind),
          oldValue: String(link.rows[0].link_label),
          linkId: Number(link.rows[0].link_id),
        });
        await insertAuditRow(client, {
          action: "task.unlink",
          entity: "hr_task",
          entityId: String(taskId),
          entityLabel: row.is_private ? `إجراء على مهمة خاصة (#${taskId})` : `فكّ ربط مهمة (#${taskId}) عن ${String(link.rows[0].link_kind)}`,
          details: { private: row.is_private },
          actor: identity.username,
          actorRole: identity.role,
        });
        return { ok: true };
      });
    },
    "تعذّر فكّ الرابط.",
  );
}
