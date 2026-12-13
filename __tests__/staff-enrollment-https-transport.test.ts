import {it,expect,vi,afterEach,beforeEach} from 'vitest';
import {createRailwayHttpsTransport,RAILWAY_GRAPHQL_ENDPOINT} from '../scripts/staff-enrollment/railway-https-transport.mts';
import {INSTANCE_QUERIES} from '../scripts/staff-enrollment/railway-instance-resolver.mts';
const request=()=>({operation:'UserMeta' as const,query:INSTANCE_QUERIES.UserMeta,variables:{},signal:new AbortController().signal});
const credential=()=>({accessToken:'synthetic-not-a-real-credential',expiresAt:Date.now()+60000});
function response(body='{"data":{"me":{"id":"synthetic"}}}',status=200,url=RAILWAY_GRAPHQL_ENDPOINT){
 const r=new Response(body,{status,headers:{'content-type':'application/json'}});Object.defineProperty(r,'url',{value:url});return r;
}
function fixture(){const acquire=vi.fn(async()=>credential());const fetcher=vi.fn<typeof fetch>(async()=>response());return {acquire,fetcher,transport:createRailwayHttpsTransport({acquire},fetcher)};}
// Mock-fetch tests only: isolate ambient environment; no actual network is used.
beforeEach(()=>{for(const key of Object.keys(process.env))if(/^(NODE_TLS_REJECT_UNAUTHORIZED|NODE_EXTRA_CA_CERTS|NODE_USE_ENV_PROXY|HTTPS?_PROXY|ALL_PROXY|RAILWAY_.*(TOKEN|URL)|RAILWAY_ENV)$/i.test(key))vi.stubEnv(key,undefined);});
afterEach(()=>vi.unstubAllEnvs());
it('pins endpoint, request and redirect refusal; no credentials in output',async()=>{
 const f=fixture();const result=await f.transport.read(request());expect(result).toEqual({data:{me:{id:'synthetic'}},observedAt:expect.any(Number)});
 expect(f.fetcher).toHaveBeenCalledOnce();const [url,options]=f.fetcher.mock.calls[0];expect(url).toBe(RAILWAY_GRAPHQL_ENDPOINT);
 expect(options).toMatchObject({method:'POST',redirect:'error',credentials:'omit',cache:'no-store'});
 expect(JSON.parse(String(options?.body))).toEqual({operationName:'UserMeta',query:INSTANCE_QUERIES.UserMeta,variables:{}});
 expect(JSON.stringify(result)).not.toContain(credential().accessToken);
});
for(const change of [{query:'mutation { change }'},{variables:{id:'wrong'}},{operation:'constructor'},{query:INSTANCE_QUERIES.UserMeta+' '}])
 it('refuses altered document or variables before credential acquisition',async()=>{
 const f=fixture();await expect(f.transport.read({...request(),...change} as ReturnType<typeof request>)).rejects.toThrow(/^ENROLLMENT_HTTPS_TRANSPORT_REQUIRED$/);expect(f.acquire).not.toHaveBeenCalled();expect(f.fetcher).not.toHaveBeenCalled();
 });
for(const key of ['RAILWAY_API_TOKEN','RAILWAY_BACKBOARD_URL','RAILWAY_ENV','HTTPS_PROXY','NODE_TLS_REJECT_UNAUTHORIZED'])
 it(`refuses ambient ${key} before credentials`,async()=>{vi.stubEnv(key,'synthetic');const f=fixture();await expect(f.transport.read(request())).rejects.toThrow();expect(f.acquire).not.toHaveBeenCalled();});
for(const r of [()=>response('{}',302),()=>response('{}',401),()=>response('{}',200,'https://synthetic.invalid'),()=>response('{"data":{},"errors":[{"message":"synthetic secret"}]}'),()=>response('not json')])
 it('refuses redirect/status/GraphQL/malformed responses with bounded error and no retry',async()=>{
 const f=fixture();f.fetcher.mockImplementation(async()=>r());await expect(f.transport.read(request())).rejects.toThrow(/^ENROLLMENT_HTTPS_TRANSPORT_REQUIRED$/);expect(f.fetcher).toHaveBeenCalledOnce();
 });
it('bounds streamed body without trusting content-length',async()=>{
 const f=fixture();const t=createRailwayHttpsTransport({acquire:f.acquire},f.fetcher,100,4);await expect(t.read(request())).rejects.toThrow();
});
it('refuses expired credential without refresh or fetch',async()=>{
 const f=fixture();f.acquire.mockResolvedValue({...credential(),expiresAt:Date.now()-1});await expect(f.transport.read(request())).rejects.toThrow();expect(f.fetcher).not.toHaveBeenCalled();expect(f.acquire).toHaveBeenCalledOnce();
});
it('sanitizes provider failure',async()=>{const f=fixture();f.acquire.mockRejectedValue(new Error('synthetic secret'));await expect(f.transport.read(request())).rejects.toThrow(/^ENROLLMENT_HTTPS_TRANSPORT_REQUIRED$/);expect(f.fetcher).not.toHaveBeenCalled();});
it('bounds hung provider and aborts its signal',async()=>{
 let signal:AbortSignal|undefined;const acquire=vi.fn((s:AbortSignal)=>{signal=s;return new Promise<ReturnType<typeof credential>>(()=>{});});const fetcher=vi.fn<typeof fetch>();
 await expect(createRailwayHttpsTransport({acquire},fetcher,10).read(request())).rejects.toThrow();expect(signal?.aborted).toBe(true);expect(fetcher).not.toHaveBeenCalled();
});
it('cancels pending fetch on caller abort',async()=>{
 const f=fixture();const controller=new AbortController();f.fetcher.mockImplementation(async()=>new Promise<Response>(()=>{}));
 const pending=f.transport.read({...request(),signal:controller.signal});await Promise.resolve();controller.abort();await expect(pending).rejects.toThrow();expect(f.fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
});
it('refuses missing dependencies and invalid bounds',()=>{expect(()=>createRailwayHttpsTransport(undefined as never,undefined as never)).toThrow();expect(()=>createRailwayHttpsTransport({acquire:async()=>credential()},fetch,5001)).toThrow();});
