import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { afterAll, expect, it } from 'vitest';
import { createNativeSshDriver } from '../scripts/staff-enrollment/native-ssh-driver.mjs';
import { ENROLLMENT_TARGET } from '../scripts/staff-enrollment/approval.mjs';
import { PRIVATE_ENROLLMENT_POLICY } from '../scripts/staff-enrollment/private-transport.mjs';
const directory=mkdtempSync(join(tmpdir(),'synthetic-ssh-driver-'));
const identityFile=join(directory,'synthetic-key'),knownHostsFile=join(directory,'synthetic-hosts');
// Text-only fixtures, not usable keys or live host trust; no key generation.
writeFileSync(identityFile,'synthetic existing key',{mode:0o600});
writeFileSync(knownHostsFile,'synthetic pinned host',{mode:0o600});
const digest=s=>createHash('sha256').update(s).digest('hex');
const operatorDigest='a'.repeat(64),upstream={hostname:'synthetic-db.railway.internal',port:5432};
afterAll(()=>rmSync(directory,{recursive:true,force:true}));
function fixture(change=()=>{},behavior={}) {
 const evidence={projectId:ENROLLMENT_TARGET.projectId,environmentId:ENROLLMENT_TARGET.environmentId,
  serviceId:PRIVATE_ENROLLMENT_POLICY.databaseServiceId,instanceId:'00000000-0000-4000-8000-000000000001',
  operatorDigest,observedAt:Date.now(),...upstream,identityFile,knownHostsFile,
  identitySha256:digest('synthetic existing key'),knownHostsSha256:digest('synthetic pinned host')};
 change(evidence);let invocation;const signalHost=new EventEmitter(),terminated=[]; const child=new EventEmitter();const signals=[];
 child.kill=signal=>{signals.push(signal);if(!behavior.stuck && (!behavior.ignoreTerm||signal==='SIGKILL'))queueMicrotask(()=>child.emit('exit',0));};
 const driver=createNativeSshDriver({operatorDigest,resolveAttestation:async()=>evidence,
  signals:signalHost,terminate:signal=>terminated.push(signal),
  spawnProcess:(...args)=>{invocation=args;if(behavior.error)queueMicrotask(()=>child.emit('error',new Error('secret diagnostic')));return child;},
  allocatePort:async()=>43210,probe:async()=>!behavior.unready,startupMs:30,lifetimeMs:1000,closeMs:10});
 return {driver,child,signals,signalHost,terminated,get invocation(){return invocation;}};
}
it('rejects absent authenticated resolver; no default live adapter',()=>expect(()=>createNativeSshDriver()).toThrow('ATTESTATION_REQUIRED'));
it('owns a single exact-bound noninteractive loopback forward, strips ambient environment and closes once',async()=>{
 const f=fixture();expect(await f.driver.open(upstream)).toEqual({host:'127.0.0.1',port:43210,upstreamHost:upstream.hostname,upstreamPort:5432});
 const [binary,args,options]=f.invocation;expect(binary).toBe('/usr/bin/ssh');
 expect(args).toContain(`127.0.0.1:43210:${upstream.hostname}:5432`);
 for(const flag of ['StrictHostKeyChecking=yes','IdentityAgent=none','ControlPath=none','BatchMode=yes'])expect(args).toContain(flag);
 expect(options).toEqual({stdio:'ignore',env:{PATH:'/usr/bin:/bin',LANG:'C'}});
 // Real OpenSSH parser, -G only: no authentication, network or key inspection.
 const parsed=execFileSync(binary,['-G',...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']});
 expect(parsed).toContain('stricthostkeychecking true');expect(parsed).toContain('hostname ssh.railway.com');
 expect(parsed).toContain('batchmode yes');expect(parsed).toContain('identityagent none');
 await f.driver.close();await f.driver.close();expect(f.signals).toEqual(['SIGTERM']);
 await expect(f.driver.open(upstream)).rejects.toThrow('ATTESTATION_REQUIRED');
});
for(const [label,mutate] of [
 ['wrong service',a=>a.serviceId='00000000-0000-4000-8000-000000000002'],
 ['wrong environment',a=>a.environmentId='other'],['unverified instance',a=>a.instanceId='service-name'],
 ['wrong operator',a=>a.operatorDigest='b'.repeat(64)],['stale',a=>a.observedAt-=31000],
 ['future',a=>a.observedAt+=10000],['alternative destination',a=>a.hostname='public.example'],
 ['changed key',a=>a.identitySha256='c'.repeat(64)],['changed pinned trust',a=>a.knownHostsSha256='d'.repeat(64)],
])it(`refuses ${label} without spawning`,async()=>{const f=fixture(mutate);await expect(f.driver.open(upstream)).rejects.toThrow('OPEN_FAILED');expect(f.invocation).toBeUndefined();});
it('rejects requested upstream mismatch',async()=>{const f=fixture();await expect(f.driver.open({...upstream,port:22})).rejects.toThrow('OPEN_FAILED');expect(f.invocation).toBeUndefined();});
it('rejects readable private-key permissions',async()=>{chmodSync(identityFile,0o644);try{const f=fixture();await expect(f.driver.open(upstream)).rejects.toThrow('OPEN_FAILED');expect(f.invocation).toBeUndefined();}finally{chmodSync(identityFile,0o600);}});
for(const behavior of [{unready:true},{error:true}])it(`bounds startup and hides diagnostics ${JSON.stringify(behavior)}`,async()=>{const f=fixture(()=>{},behavior);await expect(f.driver.open(upstream)).rejects.toThrow('ENROLLMENT_SSH_OPEN_FAILED');await f.driver.close();});
it('escalates only owned child then waits for exit',async()=>{const f=fixture(()=>{},{ignoreTerm:true});await f.driver.open(upstream);await f.driver.close();expect(f.signals).toEqual(['SIGTERM','SIGKILL']);});
it('reports failed cleanup rather than success',async()=>{const f=fixture(()=>{},{stuck:true});await f.driver.open(upstream);await expect(f.driver.close()).rejects.toThrow('CLOSE_FAILED');});

it('bounds a resolver that never returns before spawning anything',async()=>{
 const driver=createNativeSshDriver({operatorDigest,resolveAttestation:()=>new Promise(()=>{}),startupMs:10});
 await expect(driver.open(upstream)).rejects.toThrow('OPEN_FAILED');await driver.close();
});
it('automatically tears down a real owned local child at the lifetime bound without opening SSH',async()=>{
 const f=fixture();
 // Capture validated evidence via a separate fixture-equivalent resolver.
 let child;
 const driver=createNativeSshDriver({operatorDigest,lifetimeMs:100,startupMs:30,closeMs:100,
 resolveAttestation:async()=>({projectId:ENROLLMENT_TARGET.projectId,environmentId:ENROLLMENT_TARGET.environmentId,
 serviceId:PRIVATE_ENROLLMENT_POLICY.databaseServiceId,instanceId:'00000000-0000-4000-8000-000000000001',
 operatorDigest,observedAt:Date.now(),...upstream,identityFile,knownHostsFile,
 identitySha256:digest('synthetic existing key'),knownHostsSha256:digest('synthetic pinned host')}),
 allocatePort:async()=>43211,probe:async()=>true,
 spawnProcess:()=>{child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});return child;}});
 await driver.open(upstream);
 await new Promise(resolve=>child.once('exit',resolve));
 expect(child.signalCode).toBe('SIGTERM');await driver.close();
 expect(f.invocation).toBeUndefined();
});

it('interrupt closes owned child before handing termination back to runner and removes handlers',async()=>{
 const f=fixture();await f.driver.open(upstream);f.signalHost.emit('SIGINT');
 await new Promise(resolve=>setTimeout(resolve,20));
 expect(f.signals).toEqual(['SIGTERM']);expect(f.terminated).toEqual(['SIGINT']);
 expect(f.signalHost.eventNames()).toEqual([]);
});
