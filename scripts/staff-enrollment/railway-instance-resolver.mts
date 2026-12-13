/** Read-only official Railway GraphQL selections. No HTTP/token/config loader.
 * A separately authenticated operator runtime implements RailwayReadTransport.
 * Never construct it or ReviewedOperator from application input or a receipt.
 */
import { ENROLLMENT_TARGET, enrollmentDigest } from './approval.mjs';
import { PRIVATE_ENROLLMENT_POLICY } from './private-transport.mjs';
export const INSTANCE_QUERIES = Object.freeze({
  UserMeta: 'query UserMeta { me { id email } }',
  UserProjects: 'query UserProjects { me { workspaces { id projects(first: 500) { edges { node { id deletedAt } } } } } externalWorkspaces { id } }',
  Project: 'query Project($id: String!) { project(id: $id) { id workspaceId deletedAt environments { edges { node { id canAccess deletedAt } } } services { edges { node { id } } } } }',
  EnvironmentInstances: 'query EnvironmentInstances($environmentId: String!, $projectId: String!, $serviceInstancesFirst: Int) { environment(id: $environmentId, projectId: $projectId) { id serviceInstances(first: $serviceInstancesFirst) { edges { node { id serviceId environmentId } } pageInfo { hasNextPage } } } }',
  ServiceInstance: 'query ServiceInstance($environmentId: String!, $serviceId: String!) { serviceInstance(environmentId: $environmentId, serviceId: $serviceId) { id } }',
});
export type InstanceOperation = keyof typeof INSTANCE_QUERIES;
export interface RailwayReadTransport {
  /** Authenticated existing user session only; fixed official origin, no redirects,
   * no caches, no logging of headers/bodies. observedAt is local receive time set
   * by runtime, never a timestamp restored from a receipt. Honor AbortSignal.
   * No URL, token or credentials are accepted through this resolver interface. */
  read(request: Readonly<{ operation: InstanceOperation; query: string;
    variables: Readonly<Record<string,string|number>>; signal: AbortSignal }>):
    Promise<{data: unknown; errors?: unknown; observedAt: number}>;
}
export interface ReviewedOperator {
  userId: string; workspaceId: string; operatorDigest: string;
}
type RecordValue = Record<string, unknown>;
const fail = (): never => { throw new Error('ENROLLMENT_RAILWAY_INSTANCE_PROOF_REQUIRED'); };
const object = (v: unknown): RecordValue => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as RecordValue : fail();
const array = (v: unknown): unknown[] => Array.isArray(v) ? v : fail();
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
function nodes(connection: unknown) { return array(object(connection).edges).map(e=>object(object(e).node)); }
function unique(rows: RecordValue[], key = 'id') {
  const seen = new Set();
  for (const row of rows) { if (!uuid(row[key]) || seen.has(row[key])) fail(); seen.add(row[key]); }
  return rows;
}
function one(rows: RecordValue[], id: string) { const found=rows.filter(r=>r.id===id); return found.length===1 ? found[0] : fail(); }

/** Produces a fresh narrow binding, not owner authorization, SSH trust or a DB
 * receipt. All transport errors are sanitized, including malformed partial data.
 * Personal user principal is mandatory; project/workspace token-only principals
 * are deliberately unsupported. No real transport is installed by default. */
export async function resolveRailwayServiceInstance(transport: RailwayReadTransport,
  approved: Readonly<ReviewedOperator>, timeoutMs = 5000) {
  if (!transport || typeof transport.read !== 'function' || !uuid(approved?.userId)
    || !uuid(approved.workspaceId) || !/^[a-f0-9]{64}$/.test(approved.operatorDigest)
    || !Number.isInteger(timeoutMs) || timeoutMs<1 || timeoutMs>10000) fail();
  const operator=Object.freeze({...approved});
  const controller=new AbortController(), started=Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work=async()=>{
    async function read(operation: InstanceOperation, variables: Record<string,string|number> = {}) {
      if (controller.signal.aborted) fail();
      const requested=Date.now();
      const reply=await transport.read(Object.freeze({operation,query:INSTANCE_QUERIES[operation],
        variables:Object.freeze({...variables}),signal:controller.signal}));
      if (controller.signal.aborted || !reply || (reply.errors !== undefined && (!Array.isArray(reply.errors) || reply.errors.length))
        || !Number.isSafeInteger(reply.observedAt) || reply.observedAt<requested || reply.observedAt>Date.now()
        || Date.now()-started>timeoutMs) fail();
      return object(reply.data);
    }
    const actor=object((await read('UserMeta')).me);
    if (actor.id!==operator.userId || typeof actor.email!=='string' || !actor.email.includes('@')) fail();
    const memberships=await read('UserProjects');
    const members=unique(array(object(memberships.me).workspaces).map(object));
    const external=unique(array(memberships.externalWorkspaces).map(object));
    const all=unique([...members,...external]);
    const digest=enrollmentDigest({email:actor.email,workspaces:all.map(w=>w.id).sort()});
    if (digest!==operator.operatorDigest) fail();
    const workspace=one(members,operator.workspaceId);
    const ownedProject=one(unique(nodes(workspace.projects)),ENROLLMENT_TARGET.projectId);
    if (ownedProject.deletedAt!==null) fail();
    const project=object((await read('Project',{id:ENROLLMENT_TARGET.projectId})).project);
    if (project.id!==ENROLLMENT_TARGET.projectId || project.workspaceId!==operator.workspaceId || project.deletedAt!==null) fail();
    const env=one(unique(nodes(project.environments)),ENROLLMENT_TARGET.environmentId);
    if (env.canAccess!==true || env.deletedAt!==null) fail();
    const services=unique(nodes(project.services));
    one(services,PRIVATE_ENROLLMENT_POLICY.serviceId);one(services,PRIVATE_ENROLLMENT_POLICY.databaseServiceId);
    const variables={projectId:ENROLLMENT_TARGET.projectId,environmentId:ENROLLMENT_TARGET.environmentId,serviceInstancesFirst:100};
    const environment=object((await read('EnvironmentInstances',variables)).environment);
    const connection=object(environment.serviceInstances);
    if (environment.id!==ENROLLMENT_TARGET.environmentId || object(connection.pageInfo).hasNextPage!==false) fail();
    const instances=unique(unique(nodes(connection),'serviceId'));
    if (instances.length>100 || instances.some(i=>i.environmentId!==ENROLLMENT_TARGET.environmentId)) fail();
    const app=instances.filter(i=>i.serviceId===PRIVATE_ENROLLMENT_POLICY.serviceId);
    const db=instances.filter(i=>i.serviceId===PRIVATE_ENROLLMENT_POLICY.databaseServiceId);
    if (app.length!==1 || db.length!==1) fail();
    const instanceId=db[0].id;
    const instanceVars={environmentId:ENROLLMENT_TARGET.environmentId,serviceId:PRIVATE_ENROLLMENT_POLICY.databaseServiceId};
    const checkInstance=async()=>{if(object((await read('ServiceInstance',instanceVars)).serviceInstance).id!==instanceId)fail();};
    await checkInstance();
    // Detect authenticated-session changes and instance recreation during reads.
    const actorAgain=object((await read('UserMeta')).me);
    if (actorAgain.id!==actor.id || actorAgain.email!==actor.email) fail();
    await checkInstance();
    if (enrollmentDigest(await read('UserProjects'))!==enrollmentDigest(memberships)
      || enrollmentDigest(object((await read('Project',{id:ENROLLMENT_TARGET.projectId})).project))!==enrollmentDigest(project)
      || enrollmentDigest(object((await read('EnvironmentInstances',variables)).environment))!==enrollmentDigest(environment)) fail();
    return Object.freeze({projectId:ENROLLMENT_TARGET.projectId,environmentId:ENROLLMENT_TARGET.environmentId,
      serviceId:PRIVATE_ENROLLMENT_POLICY.databaseServiceId,instanceId:instanceId as string,
      operatorDigest:digest,observedAt:started});
  };
  try {
    return await Promise.race([work(),new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>{controller.abort();reject(new Error('timeout'));},timeoutMs);
    })]);
  } catch { fail(); } finally { clearTimeout(timer);controller.abort(); }
}
