import { expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { validateWindowsSshEvidence, inspectWindowsSshFiles, WINDOWS_SSH, WINDOWS_POWERSHELL, WINDOWS_TRUST_SCRIPT } from '../scripts/staff-enrollment/windows-ssh-security.mjs';
import { createNativeSshDriver } from '../scripts/staff-enrollment/native-ssh-driver.mjs';
import { ENROLLMENT_TARGET } from '../scripts/staff-enrollment/approval.mjs';
import { PRIVATE_ENROLLMENT_POLICY } from '../scripts/staff-enrollment/private-transport.mjs';
const user='S-1-5-21-111-222-333-1001',system='S-1-5-18',ti='S-1-5-80-111-222-333-444-555';
function fixture() {
 const a={identityFile:'C:\\Users\\Synthetic Owner\\.ssh\\existing_key',knownHostsFile:'C:\\Users\\Synthetic Owner\\.ssh\\known_hosts',
  identitySha256:'a'.repeat(64),knownHostsSha256:'b'.repeat(64),sshSha256:'c'.repeat(64)};
 const file=(path,sha256,owner=user)=>({path,sha256,owner,file:true,reparse:false,canonical:true,protected:true,size:123,
  rules:[{sid:owner,allow:true,rights:2032127}]});
 const e={userSid:user,trustedInstallerSid:ti,signatureStatus:'Valid',signerSubject:'CN=Microsoft Windows, O=Microsoft Corporation, C=US',
  identity:file(a.identityFile,a.identitySha256),knownHosts:file(a.knownHostsFile,a.knownHostsSha256),binary:file(WINDOWS_SSH,a.sshSha256,ti)};
 return {a,e};
}
it('accepts pinned current-owner protected ACL files and signed fixed Windows OpenSSH',()=>{
 const {a,e}=fixture();e.binary.rules.push({sid:'S-1-5-32-545',allow:true,rights:131241});
 expect(validateWindowsSshEvidence(a,e)).toEqual({binary:WINDOWS_SSH});
});
for(const [label,change] of [
 ['wrong key owner',f=>f.e.identity.owner=system],['inherited key ACL',f=>f.e.identity.protected=false],
 ['broad key read',f=>f.e.identity.rules.push({sid:'S-1-1-0',allow:true,rights:1})],
 ['broad trust read',f=>f.e.knownHosts.rules.push({sid:'S-1-1-0',allow:true,rights:1})],
 ['writable executable',f=>f.e.binary.rules.push({sid:user,allow:true,rights:2})],
 ['wrong executable owner',f=>f.e.binary.owner=user],['unsigned executable',f=>f.e.signatureStatus='NotSigned'],
 ['wrong publisher',f=>f.e.signerSubject='O=Untrusted'],['reparse ancestor',f=>f.e.identity.reparse=true],
 ['changed key digest',f=>f.e.identity.sha256='d'.repeat(64)],['changed trust digest',f=>f.e.knownHosts.sha256='d'.repeat(64)],
 ['changed binary digest',f=>f.e.binary.sha256='d'.repeat(64)],['unreviewed binary path',f=>f.e.binary.path='C:\\Temp\\ssh.exe'],
 ['UNC key',f=>f.a.identityFile='\\\\host\\share\\key'],['ADS path',f=>f.a.identityFile+=':alternate'],
 ['parent traversal',f=>f.a.knownHostsFile='C:\\Users\\..\\key'],['option injection',f=>f.a.knownHostsFile+='" -o StrictHostKeyChecking=no'],
 ['unknown ACL',f=>delete f.e.knownHosts.rules],['noncanonical ACL',f=>f.e.identity.canonical=false],
])it(`rejects ${label}`,()=>{const f=fixture();change(f);expect(()=>validateWindowsSshEvidence(f.a,f.e)).toThrow('WINDOWS_SSH_TRUST_REQUIRED');});
it('uses fixed PowerShell script, paths as scoped environment only, bounded output and no policy bypass',async()=>{
 const {a,e}=fixture();let seen;
 expect(await inspectWindowsSshFiles(a,async(...args)=>{seen=args;return {stdout:JSON.stringify(e)};})).toEqual({binary:WINDOWS_SSH});
 const [binary,args,options]=seen;expect(binary).toBe(WINDOWS_POWERSHELL);
 expect(Buffer.from(args.at(-1),'base64').toString('utf16le')).toBe(WINDOWS_TRUST_SCRIPT);
 expect(args).toContain('-NoProfile');expect(args).not.toContain('-ExecutionPolicy');
 expect(options.env).toEqual({SystemRoot:'C:\\Windows',AQLAN_SSH_IDENTITY_FILE:a.identityFile,AQLAN_SSH_HOSTS_FILE:a.knownHostsFile});
 expect(options.timeout).toBe(5000);expect(options.maxBuffer).toBe(65536);
 expect(WINDOWS_TRUST_SCRIPT).not.toMatch(/Set-Acl|ssh-keygen|Get-Content|Set-ExecutionPolicy/);
});
it('sanitizes inspection errors and malformed evidence',async()=>{
 const {a}=fixture();for(const run of [async()=>{throw new Error('private fixture diagnostics');},async()=>({stdout:'secret not JSON'})])
 await expect(inspectWindowsSshFiles(a,run)).rejects.toThrow(/^ENROLLMENT_WINDOWS_SSH_TRUST_REQUIRED$/);
});
it('never spawns PowerShell for an arbitrary input path',async()=>{
 const {a}=fixture();a.identityFile='\\\\remote\\key';let ran=false;
 await expect(inspectWindowsSshFiles(a,async()=>{ran=true;})).rejects.toThrow('TRUST_REQUIRED');expect(ran).toBe(false);
});
function driverFixture(deny=false,failExit=false) {
 const {a,e}=fixture();if(deny)e.identity.protected=false;
 const signals=new EventEmitter(),child=new EventEmitter();let invocation;const kills=[];
 child.kill=signal=>{kills.push(signal);if(!failExit)queueMicrotask(()=>child.emit('exit',0));};
 const attestation={...a,projectId:ENROLLMENT_TARGET.projectId,environmentId:ENROLLMENT_TARGET.environmentId,
  serviceId:PRIVATE_ENROLLMENT_POLICY.databaseServiceId,instanceId:'00000000-0000-4000-8000-000000000001',
  hostname:'synthetic-db.railway.internal',port:5432,operatorDigest:'e'.repeat(64),observedAt:Date.now()};
 const driver=createNativeSshDriver({platform:'win32',resolveAttestation:async()=>attestation,operatorDigest:attestation.operatorDigest,
  inspectWindows:async value=>validateWindowsSshEvidence(value,e),allocatePort:async()=>43213,probe:async()=>true,
  spawnProcess:(...args)=>{invocation=args;return child;},signals,terminate:()=>{},closeMs:10});
 return {driver,kills,signals,get invocation(){return invocation;}};
}
it('Windows driver pins executable/local bind/trust, quotes spaces, disables shell and cleans up its own process',async()=>{
 const f=driverFixture();expect(await f.driver.open({hostname:'synthetic-db.railway.internal',port:5432})).toMatchObject({host:'127.0.0.1',port:43213});
 const [binary,args,options]=f.invocation;expect(binary).toBe(WINDOWS_SSH);
 expect(args.slice(0,2)).toEqual(['-F','none']);expect(args).toContain('StrictHostKeyChecking=yes');
 expect(args).toContain('UserKnownHostsFile="C:/Users/Synthetic Owner/.ssh/known_hosts"');
 expect(args).toContain('GlobalKnownHostsFile=NUL');expect(args).toContain('127.0.0.1:43213:synthetic-db.railway.internal:5432');
 expect(options).toEqual({stdio:'ignore',windowsHide:true,shell:false,detached:false,env:{SystemRoot:'C:\\Windows',LANG:'C'}});
 await f.driver.close();expect(f.kills).toEqual(['SIGTERM']);expect(f.signals.eventNames()).toEqual([]);
});
it('ACL refusal prevents SSH spawning',async()=>{const f=driverFixture(true);await expect(f.driver.open({hostname:'synthetic-db.railway.internal',port:5432})).rejects.toThrow('SSH_OPEN_FAILED');expect(f.invocation).toBeUndefined();});
it('Windows child non-exit refuses successful cleanup',async()=>{const f=driverFixture(false,true);await f.driver.open({hostname:'synthetic-db.railway.internal',port:5432});await expect(f.driver.close()).rejects.toThrow('CLOSE_FAILED');expect(f.kills).toEqual(['SIGTERM','SIGKILL']);});
it('Windows interruption closes child before propagating termination',async()=>{const f=driverFixture();await f.driver.open({hostname:'synthetic-db.railway.internal',port:5432});f.signals.emit('SIGINT');await new Promise(r=>setTimeout(r,20));expect(f.kills).toEqual(['SIGTERM']);expect(f.signals.eventNames()).toEqual([]);});

it('a kill error is not proof the Windows process exited',async()=>{
 const {a,e}=fixture();const child=new EventEmitter();child.pid=43210;
 child.kill=()=>{queueMicrotask(()=>child.emit('error',new Error('synthetic denied kill')));return false;};
 const proof={...a,projectId:ENROLLMENT_TARGET.projectId,environmentId:ENROLLMENT_TARGET.environmentId,
 serviceId:PRIVATE_ENROLLMENT_POLICY.databaseServiceId,instanceId:'00000000-0000-4000-8000-000000000001',hostname:'synthetic-db.railway.internal',port:5432,operatorDigest:'e'.repeat(64),observedAt:Date.now()};
 const driver=createNativeSshDriver({platform:'win32',operatorDigest:proof.operatorDigest,resolveAttestation:async()=>proof,
 inspectWindows:async()=>validateWindowsSshEvidence(a,e),spawnProcess:()=>child,allocatePort:async()=>43210,probe:async()=>true,closeMs:10});
 await driver.open({hostname:proof.hostname,port:5432});await expect(driver.close()).rejects.toThrow('CLOSE_FAILED');
});
