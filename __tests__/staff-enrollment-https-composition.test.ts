import {it,expect,beforeEach,afterEach,vi} from 'vitest';
import {createRailwayHttpsTransport} from '../scripts/staff-enrollment/railway-https-transport.mts';
import {resolveRailwayServiceInstance,type RailwayReadTransport} from '../scripts/staff-enrollment/railway-instance-resolver.mts';
import {ENROLLMENT_TARGET,enrollmentDigest} from '../scripts/staff-enrollment/approval.mjs';
import {PRIVATE_ENROLLMENT_POLICY} from '../scripts/staff-enrollment/private-transport.mjs';
// Isolate mock-only tests; never use this environment treatment with a live fetch.
beforeEach(()=>{for(const key of Object.keys(process.env))if(/^(NODE_TLS_REJECT_UNAUTHORIZED|NODE_EXTRA_CA_CERTS|NODE_USE_ENV_PROXY|HTTPS?_PROXY|ALL_PROXY|RAILWAY_.*(TOKEN|URL)|RAILWAY_ENV)$/i.test(key))vi.stubEnv(key,undefined);});
afterEach(()=>vi.unstubAllEnvs());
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
 const transport=createRailwayHttpsTransport({acquire:async()=>({accessToken:'synthetic-only',expiresAt:Date.now()+60000})},async(url,options)=>{
  const body=JSON.parse(String(options?.body));
  const request={...body,operation:body.operationName,signal:options!.signal!} as Parameters<RailwayReadTransport['read']>[0];
  calls.push(request); const data=structuredClone(graph[request.operation]);change(request.operation,data,calls.filter(r=>r.operation===request.operation).length);
  const response=new Response(JSON.stringify({data}),{headers:{'content-type':'application/json'}});
  Object.defineProperty(response,'url',{value:String(url)});return response;
 });
 return {approved,transport,calls,graph};
}
it('composes the real graph validator with all five allowlisted HTTP documents and ten fresh reads',async()=>{
 const f=fixture();const proof=await resolveRailwayServiceInstance(f.transport,f.approved);
 expect(proof?.instanceId).toBe(dbInstance);expect(f.calls).toHaveLength(10);expect(new Set(f.calls.map(c=>c.operation)).size).toBe(5);
 expect(JSON.stringify(proof)).not.toContain('synthetic-only');
});
it('still refuses a different authenticated operator',async()=>{const f=fixture();f.graph.UserMeta.me.id=id(99);await expect(resolveRailwayServiceInstance(f.transport,f.approved)).rejects.toThrow('ENROLLMENT_RAILWAY_INSTANCE_PROOF_REQUIRED');});
it('still refuses instance drift between authenticated responses',async()=>{const f=fixture((op,data,count)=>{if(op==='ServiceInstance'&&count===2)(data as {serviceInstance:{id:string}}).serviceInstance.id=id(99);});await expect(resolveRailwayServiceInstance(f.transport,f.approved)).rejects.toThrow('ENROLLMENT_RAILWAY_INSTANCE_PROOF_REQUIRED');});
