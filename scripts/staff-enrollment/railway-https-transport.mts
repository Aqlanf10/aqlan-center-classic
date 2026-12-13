/** Local trusted-runtime boundary only. No default provider/fetch, credential discovery,
 * refresh, config access, retries, logging or public endpoint. */
import { INSTANCE_QUERIES, type InstanceOperation, type RailwayReadTransport } from './railway-instance-resolver.mts';
import { ENROLLMENT_TARGET } from './approval.mjs';
import { PRIVATE_ENROLLMENT_POLICY } from './private-transport.mjs';
export const RAILWAY_GRAPHQL_ENDPOINT='https://backboard.railway.com/graphql/v2';
/** Provider is trusted operator CODE, never CLI/env/JSON. Future personal OAuth consent
 * is independent authorization, not inferred from an earlier browser/CLI login.
 * No refresh is permitted. Expiry is supplied by the authorized credential issuer. */
export interface OperatorCredentialProvider {
 acquire(signal:AbortSignal):Promise<Readonly<{accessToken:string;expiresAt:number}>>;
}
const fail=():never=>{throw new Error('ENROLLMENT_HTTPS_TRANSPORT_REQUIRED');};
const vars:Record<InstanceOperation,Readonly<Record<string,string|number>>>={
 UserMeta:{},UserProjects:{},Project:{id:ENROLLMENT_TARGET.projectId},
 EnvironmentInstances:{environmentId:ENROLLMENT_TARGET.environmentId,projectId:ENROLLMENT_TARGET.projectId,serviceInstancesFirst:100},
 ServiceInstance:{environmentId:ENROLLMENT_TARGET.environmentId,serviceId:PRIVATE_ENROLLMENT_POLICY.databaseServiceId},
};
/** fetchImpl must be the reviewed host's TLS-verifying fetch with no custom insecure
 * dispatcher/proxy. Requiring injection keeps this candidate inert by default.
 * Synthetic tests supply a mock; no test receipt is production authentication. */
export function createRailwayHttpsTransport(provider:OperatorCredentialProvider,fetchImpl:typeof fetch,
 timeoutMs=4000,maxBytes=262144):RailwayReadTransport {
 if(typeof provider?.acquire!=='function'||typeof fetchImpl!=='function'||!Number.isInteger(timeoutMs)
  ||timeoutMs<1||timeoutMs>5000||!Number.isInteger(maxBytes)||maxBytes<1||maxBytes>262144)fail();
 return Object.freeze({async read(request:Parameters<RailwayReadTransport['read']>[0]) {
  let timer:ReturnType<typeof setTimeout>|undefined;
  let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
  const controller=new AbortController();
  const abort=()=>controller.abort();
  try {
   if(!request || !Object.hasOwn(INSTANCE_QUERIES,request.operation)||request.query!==INSTANCE_QUERIES[request.operation]
    ||!request.variables||!request.signal||request.signal.aborted)fail();
   const operation=request.operation;
   const fixed=Object.freeze({...vars[operation]});
   if(Object.keys(request.variables).length!==Object.keys(fixed).length
    ||Object.entries(fixed).some(([key,value])=>!Object.hasOwn(request.variables,key)||request.variables[key]!==value))fail();
   // Refuse ambient TLS/proxy/auth injection before acquiring any credential.
   if(Object.keys(process.env).some(key=>/^(NODE_TLS_REJECT_UNAUTHORIZED|NODE_EXTRA_CA_CERTS|NODE_USE_ENV_PROXY|HTTPS?_PROXY|ALL_PROXY|RAILWAY_.*(TOKEN|URL)|RAILWAY_ENV)$/i.test(key)))fail();
   request.signal.addEventListener('abort',abort,{once:true});
   if(request.signal.aborted)fail();
   const work=async()=>{
    const credential=await provider.acquire(controller.signal);
    if(controller.signal.aborted||!credential||!Number.isSafeInteger(credential.expiresAt)
     ||credential.expiresAt<=Date.now()+timeoutMs||credential.expiresAt>Date.now()+3600000
     ||typeof credential.accessToken!=='string'||! /^[A-Za-z0-9._~+/-]{1,8192}={0,2}$/.test(credential.accessToken))fail();
    const response=await fetchImpl(RAILWAY_GRAPHQL_ENDPOINT,{method:'POST',redirect:'error',cache:'no-store',credentials:'omit',
     headers:{'Content-Type':'application/json','Accept':'application/json',Authorization:`Bearer ${credential.accessToken}`},
     body:JSON.stringify({operationName:operation,query:INSTANCE_QUERIES[operation],variables:fixed}),signal:controller.signal});
    if(controller.signal.aborted||response.redirected||response.url!==RAILWAY_GRAPHQL_ENDPOINT||response.status!==200
     ||!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type')??'')||!response.body)fail();
    const length=response.headers.get('content-length');
    if(length!==null&&(!/^\d+$/.test(length)||Number(length)>maxBytes))fail();
    const body=response.body; if(!body)return fail();
    reader=body.getReader();
    const chunks:Uint8Array[]=[];let size=0;
    for(;;){const next=await reader.read();if(controller.signal.aborted)fail();if(next.done)break;
     size+=next.value.byteLength;if(size>maxBytes)fail();chunks.push(next.value);}
    const buffer=new Uint8Array(size);let offset=0;for(const chunk of chunks){buffer.set(chunk,offset);offset+=chunk.length;}
    const payload=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer));
    if(!payload||typeof payload!=='object'||Array.isArray(payload)||!payload.data||typeof payload.data!=='object'||Array.isArray(payload.data)
     ||(payload.errors!==undefined&&(!Array.isArray(payload.errors)||payload.errors.length)))fail();
    return {data:payload.data,observedAt:Date.now()};
   };
   return await Promise.race([work(),new Promise<never>((_,reject)=>{
    const refused=()=>reject(new Error('ENROLLMENT_HTTPS_TRANSPORT_REQUIRED'));
    controller.signal.addEventListener('abort',refused,{once:true});
    timer=setTimeout(()=>{controller.abort();},timeoutMs);
    if(controller.signal.aborted)refused();
   })]);
  }catch{return fail();}finally{
   clearTimeout(timer);request?.signal?.removeEventListener('abort',abort);controller.abort();
   // Abort owns fetch cancellation; do not let an uncooperative injected stream
   // block completion or expose its raw cleanup exception.
   if(reader)void reader.cancel().catch(()=>{});
  }
 }});
}
