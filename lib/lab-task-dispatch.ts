import "server-only";
import { getPool, getLabOrderWith, getSettingsWith, insertAuditRow } from "./db";
import { CanonicalHrRefusal } from "./canonical-hr-http";
import { readOperationalEmployment } from "./hr-operational-employment";
import { toLabDispatchExternal } from "./lab";
import type { VerifiedDurableSession } from "./staff-durable-session";
import { staffOperationIdentity, staffOperationIsProtectedOwner, withStaffOperation } from "./staff-operation-runtime";

function unavailable(): never { throw new CanonicalHrRefusal("not_found",404,"الإرسالية غير متاحة لهذه المهمة."); }
const assigned = `JOIN hr_tasks t ON t.id=g.task_id AND t.assignee_user_id=g.user_id
  JOIN hr_staff s ON s.id=t.assignee_staff_id AND s.user_id=g.user_id AND s.work_status='active'
  WHERE NOT t.is_private AND t.status NOT IN ('completed','cancelled')
    AND g.task_id=$1 AND g.user_id=$2 AND g.realm_id=$3 AND g.generation_id=$4 AND g.subject_id=$5`;

export async function listTaskDispatches(session: VerifiedDurableSession, taskId: number) {
  return withStaffOperation(getPool(),session,"tasks.use",async (client, op) => {
    const actor = await staffOperationIdentity(client,op,"tasks.use");
    const { rows } = await client.query<{order_id:number;staff_id:number}>(`SELECT g.order_id,s.id AS staff_id FROM lab_dispatch_task_grants g ${assigned} ORDER BY g.order_id`,
      [taskId,actor.userId,actor.realmId,actor.generationId,actor.subjectId]);
    if (!rows.length) return [];
    const employment=await readOperationalEmployment(client,[rows[0].staff_id]);
    if (employment.forStaff({id:rows[0].staff_id,work_status:"active"}).status!=="active") return [];
    return rows.map(row=>row.order_id);
  });
}

export async function changeTaskDispatch(session: VerifiedDurableSession, taskId: number, orderId: number, staffId: number, enabled: boolean) {
  return withStaffOperation(getPool(),session,"settings.operational.edit",async (client,op) => {
    if (!await staffOperationIsProtectedOwner(client,op,"settings.operational.edit")) unavailable();
    const owner = await staffOperationIdentity(client,op,"settings.operational.edit");
    const { rows: [assignee] } = await client.query<{user_id:number; subject_id:string}>(`SELECT t.assignee_user_id AS user_id,b.subject_id
      FROM hr_tasks t JOIN hr_staff s ON t.assignee_staff_id=s.id AND t.assignee_user_id=s.user_id
      JOIN users u ON u.id=s.user_id AND u.is_active
      JOIN staff_identity_current b ON b.user_id=u.id
      WHERE t.id=$1 AND s.id=$2 AND NOT t.is_private AND s.work_status='active' AND t.status NOT IN ('completed','cancelled')
      FOR UPDATE OF t FOR SHARE OF s,u,b`,[taskId,staffId]);
    if (!assignee || !(await client.query("SELECT 1 FROM lab_orders WHERE id=$1 FOR SHARE",[orderId])).rows.length) unavailable();
    const employment=await readOperationalEmployment(client,[staffId]);
    if (enabled && employment.forStaff({id:staffId,work_status:"active"}).status!=="active") unavailable();
    const values = [taskId,orderId,assignee.user_id,owner.realmId,owner.generationId,assignee.subject_id];
    const changed = enabled
      ? await client.query(`INSERT INTO lab_dispatch_task_grants(task_id,order_id,user_id,realm_id,generation_id,subject_id)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(task_id,order_id,user_id) DO UPDATE
        SET realm_id=excluded.realm_id,generation_id=excluded.generation_id,subject_id=excluded.subject_id
        WHERE (lab_dispatch_task_grants.realm_id,lab_dispatch_task_grants.generation_id,lab_dispatch_task_grants.subject_id)
          IS DISTINCT FROM (excluded.realm_id,excluded.generation_id,excluded.subject_id) RETURNING order_id`,values)
      : await client.query("DELETE FROM lab_dispatch_task_grants WHERE task_id=$1 AND order_id=$2 AND user_id=$3 RETURNING order_id",values.slice(0,3));
    if (changed.rows.length) await insertAuditRow(client,{ action:enabled?"lab.dispatch.grant":"lab.dispatch.revoke",entity:"hr_task",entityId:String(taskId),
      actor:owner.username,actorRole:owner.role,details:{orderId,staffId,subjectId:assignee.subject_id,generationId:owner.generationId} });
    return {enabled};
  });
}

export async function readTaskDispatch(session: VerifiedDurableSession, taskId: number, orderId: number) {
  return withStaffOperation(getPool(),session,"tasks.use",async (client,op) => {
    const actor = await staffOperationIdentity(client,op,"tasks.use");
    const { rows } = await client.query(`SELECT g.order_id,s.id AS staff_id FROM lab_dispatch_task_grants g ${assigned} AND g.order_id=$6 FOR SHARE OF g,t,s`,
      [taskId,actor.userId,actor.realmId,actor.generationId,actor.subjectId,orderId]);
    if (!rows.length) unavailable();
    const employment=await readOperationalEmployment(client,[rows[0].staff_id]);
    if (employment.forStaff({id:rows[0].staff_id,work_status:"active"}).status!=="active") unavailable();
    const internal = await getLabOrderWith(client,orderId);
    if (!internal) unavailable();
    const settings = await getSettingsWith(client);
    // A delegated courier receives reference-only identity regardless of the clinical print preference.
    const order = {...toLabDispatchExternal(internal,settings),patientName:null};
    return {order,settings};
  });
}
