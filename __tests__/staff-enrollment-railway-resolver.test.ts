import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createNativeSshDriver } from '../scripts/staff-enrollment/native-ssh-driver.mjs';
import { expect, it } from 'vitest';
import { resolveRailwayServiceInstance, INSTANCE_QUERIES, type RailwayReadTransport } from '../scripts/staff-enrollment/railway-instance-resolver.mts';
import { ENROLLMENT_TARGET, enrollmentDigest } from '../scripts/staff-enrollment/approval.mjs';
import { PRIVATE_ENROLLMENT_POLICY } from '../scripts/staff-enrollment/private-transport.mjs';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const user=id(1),workspace=id(2),dbInstance=id(3),appInstance=id(4);
const edge=<T>(...rows:T[])=>({edges:rows.map(node=>({node}))});
function fixture(change: (operation:string, data:unknown, count:number)=>void = ()=>{}) {
 const approved={userId:user,workspaceId:workspace,operatorDigest:enrollmentDigest({email:'synthetic@example.invalid',workspaces:[workspace]})};
 const project={id:String(ENROLLMENT_TARGET.projectId),workspaceId:workspace,deletedAt:null,
  environments:edge({id:String(ENROLLMENT_TARGET.environmentId),canAccess:true,deletedAt:null}),
  services:edge({id:PRIVATE_ENROLLMENT_POLICY.serviceId},{id:PRIVATE_ENROLLMENT_POLICY.databaseServiceId})};
 const graph={UserMeta:{me:{id:user,email:'synthetic@example.invalid'}},
  UserProjects:{me:{workspaces:[{id:workspace,projects:edge({id:String(ENROLLMENT_TARGET.projectId),deletedAt:null})}]},externalWorkspaces:[]},
  Project:{project},EnvironmentInstances:{environment:{id:String(ENROLLMENT_TARGET.environmentId),
   serviceInstances:{...edge({id:dbInstance,serviceId:PRIVATE_ENROLLMENT_POLICY.databaseServiceId,environmentId:String(ENROLLMENT_TARGET.environmentId)},
    {id:appInstance,serviceId:PRIVATE_ENROLLMENT_POLICY.serviceId,environmentId:String(ENROLLMENT_TARGET.environmentId)}),pageInfo:{hasNextPage:false}}}},
  ServiceInstance:{serviceInstance:{id:dbInstance}}};
 const calls:Parameters<RailwayReadTransport['read']>[0][]=[];
 const transport:RailwayReadTransport={async read(request){
  calls.push(request);const data=structuredClone(graph[request.operation]);change(request.operation,data,calls.filter(r=>r.operation===request.operation).length);
  return {data,observedAt:Date.now()};
 }};
 return {approved,transport,calls,graph};
}
it('validates the complete exact graph and freshly rechecks user, memberships, project and instance',async()=>{
 const f=fixture();const proof=await resolveRailwayServiceInstance(f.transport,f.approved);
 expect(proof).toMatchObject({projectId:ENROLLMENT_TARGET.projectId,environmentId:String(ENROLLMENT_TARGET.environmentId),
 serviceId:PRIVATE_ENROLLMENT_POLICY.databaseServiceId,instanceId:dbInstance,operatorDigest:f.approved.operatorDigest});
 expect(Object.isFrozen(proof)).toBe(true);expect(f.calls).toHaveLength(10);
 for(const c of f.calls){expect(c.query).toBe(INSTANCE_QUERIES[c.operation]);expect(c.query.startsWith('query ')).toBe(true);expect(c.signal.aborted).toBe(true);}
 expect(JSON.stringify(proof)).not.toMatch(/email|workspaces|password|token|synthetic@example/);
 expect(f.calls.find(c=>c.operation==='ServiceInstance')?.variables).toEqual({environmentId:String(ENROLLMENT_TARGET.environmentId),serviceId:PRIVATE_ENROLLMENT_POLICY.databaseServiceId});
});
const failures:[string,(f:ReturnType<typeof fixture>)=>void][]=[
 ['wrong user',f=>{f.graph.UserMeta.me.id=id(9);}],
 ['wrong workspace',f=>{f.graph.Project.project.workspaceId=id(9);}],
 ['wrong project',f=>{f.graph.Project.project.id=id(9);}],
 ['deleted project',f=>{Object.assign(f.graph.Project.project,{deletedAt:'yesterday'});}],
 ['inaccessible environment',f=>{f.graph.Project.project.environments.edges[0].node.canAccess=false;}],
 ['wrong environment',f=>{f.graph.EnvironmentInstances.environment.id=id(9);}],
 ['cross-environment instance',f=>{f.graph.EnvironmentInstances.environment.serviceInstances.edges[0].node.environmentId=id(9);}],
 ['wrong exact instance',f=>{f.graph.ServiceInstance.serviceInstance.id=id(9);}],
 ['missing DB service',f=>{f.graph.Project.project.services.edges.pop();}],
 ['missing web instance',f=>{f.graph.EnvironmentInstances.environment.serviceInstances.edges.pop();}],
 ['duplicate service',f=>{f.graph.Project.project.services.edges.push(f.graph.Project.project.services.edges[0]);}],
 ['duplicate instance',f=>{const e=f.graph.EnvironmentInstances.environment.serviceInstances.edges;e.push(e[0]);}],
 ['ambiguous workspace',f=>{const w=f.graph.UserProjects.me.workspaces;w.push(w[0]);}],
 ['missing membership',f=>{f.graph.UserProjects.me.workspaces=[];}],
 ['wrong operator digest',f=>{f.approved.operatorDigest='0'.repeat(64);}],
 ['incomplete paginated instance inventory',f=>{f.graph.EnvironmentInstances.environment.serviceInstances.pageInfo.hasNextPage=true;}],
];
for(const [label,change] of failures)it(`fails closed for ${label}`,async()=>{const f=fixture();change(f);await expect(resolveRailwayServiceInstance(f.transport,f.approved)).rejects.toThrow('ENROLLMENT_RAILWAY_INSTANCE_PROOF_REQUIRED');});
for(const operation of ['UserMeta','UserProjects','Project','ServiceInstance','EnvironmentInstances'])it(`refuses changing ${operation} evidence during reread`,async()=>{
 const f=fixture((op,data,count)=>{if(op===operation&&count>1)Object.assign(data as object,{unexpectedDrift:true});
  if(op==='UserMeta'&&operation===op&&count>1)(data as {me:{id:string}}).me.id=id(9);
  if(op==='Project'&&operation===op&&count>1)(data as {project:{workspaceId:string}}).project.workspaceId=id(9);
  if(op==='EnvironmentInstances'&&operation===op&&count>1)(data as {environment:{id:string}}).environment.id=id(9);
  if(op==='ServiceInstance'&&operation===op&&count>1)(data as {serviceInstance:{id:string}}).serviceInstance.id=id(9);
 });await expect(resolveRailwayServiceInstance(f.transport,f.approved)).rejects.toThrow('PROOF_REQUIRED');
});
for(const kind of ['stale','future','partial','malformed','transport'])it(`rejects ${kind} response without exposing diagnostics`,async()=>{
 const f=fixture(),original=f.transport.read;
 f.transport.read=async request=>{
  if(kind==='transport')throw new Error('synthetic-secret-credential');
  const r=await original(request);
  if(kind==='stale')r.observedAt=0;
  if(kind==='future')r.observedAt=Date.now()+60000;
  if(kind==='partial')r.errors=['synthetic-secret-credential'];
  if(kind==='malformed')r.data=null;
  return r;
 };await expect(resolveRailwayServiceInstance(f.transport,f.approved)).rejects.toThrow(/^ENROLLMENT_RAILWAY_INSTANCE_PROOF_REQUIRED$/);
});
it('bounds unresponsive transport and aborts outstanding read',async()=>{
 const f=fixture();let signal:AbortSignal|undefined;
 f.transport.read=async r=>{signal=r.signal;return new Promise(()=>{});};
 await expect(resolveRailwayServiceInstance(f.transport,f.approved,10)).rejects.toThrow('PROOF_REQUIRED');expect(signal?.aborted).toBe(true);
});
it('requires an installed authenticated transport and reviewed identity, not a URL or token',async()=>{
 const f=fixture();await expect(resolveRailwayServiceInstance({url:'ignored',token:'ignored'} as unknown as RailwayReadTransport,f.approved)).rejects.toThrow('PROOF_REQUIRED');
});

it('feeds the native driver only after graph proof, keeping SSH trust separate; bad graph never spawns',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'synthetic-resolver-driver-'));
 const identityFile=join(dir,'key'),knownHostsFile=join(dir,'hosts');
 const text='synthetic non-key fixture';const hash=createHash('sha256').update(text).digest('hex');
 for(const file of [identityFile,knownHostsFile])writeFileSync(file,text,{mode:0o600});
 try {
  for(const bad of [false,true]) {
   const f=fixture();if(bad)f.graph.ServiceInstance.serviceInstance.id=id(8);
   let spawns=0;const child=new EventEmitter() as EventEmitter & {kill:(signal:string)=>void};
   child.kill=()=>queueMicrotask(()=>child.emit('exit',0));
   const driver=createNativeSshDriver({operatorDigest:f.approved.operatorDigest,
    resolveAttestation:async()=>({hostname:'synthetic-db.railway.internal',port:5432,identityFile,knownHostsFile,
     identitySha256:hash,knownHostsSha256:hash,...await resolveRailwayServiceInstance(f.transport,f.approved)}),
    spawnProcess:(()=>{spawns++;return child;}) as unknown as typeof import('node:child_process').spawn,allocatePort:async()=>43212,probe:async()=>true});
   try {
    const result=driver.open({hostname:'synthetic-db.railway.internal',port:5432});
    if(bad){await expect(result).rejects.toThrow('SSH_OPEN_FAILED');expect(spawns).toBe(0);}
    else {expect(await result).toMatchObject({host:'127.0.0.1',port:43212});expect(spawns).toBe(1);}
   }finally{await driver.close();}
  }
 }finally{rmSync(dir,{recursive:true,force:true});}
});
