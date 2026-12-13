/** Trusted-runner boundary only. No real control-plane attestation resolver is
 * installed. Never import from HTTP or select a resolver through user input. */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { createServer, connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { ENROLLMENT_TARGET } from './approval.mjs';
import { inspectWindowsSshFiles, WINDOWS_SSH } from './windows-ssh-security.mjs';
import { PRIVATE_ENROLLMENT_POLICY } from './private-transport.mjs';
const fail = () => { throw new Error('ENROLLMENT_SSH_ATTESTATION_REQUIRED'); };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function pinnedFile(path, digest, secret) {
  if (!/^[A-Za-z0-9_./-]+$/.test(path ?? '') || !isAbsolute(path ?? '') || !/^[a-f0-9]{64}$/.test(digest ?? '')) fail();
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid()
    || (stat.mode & (secret ? 0o077 : 0o022)) || stat.size === 0 || stat.size > 65536) fail();
  if (createHash('sha256').update(readFileSync(path)).digest('hex') !== digest) fail();
}
async function reservePort() {
  const server = createServer();
  await new Promise((resolve,reject) => { server.once('error',reject); server.listen(0,'127.0.0.1',resolve); });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function ready(port) {
  return await new Promise(resolve => {
    const socket = connect({host:'127.0.0.1',port});
    const finish = value => { socket.destroy(); resolve(value); };
    socket.setTimeout(100); socket.once('connect',()=>finish(true));
    socket.once('error',()=>finish(false)); socket.once('timeout',()=>finish(false));
  });
}

/** resolveAttestation is separately reviewed/authenticated runner CODE, not a
 * supplied receipt. It must freshly bind service->instance, operator, upstream,
 * existing key and independently trusted relay-host file. Synthetic tests inject
 * it; no production implementation exists. All other hooks are trusted test code.
 * @param {{ resolveAttestation?: () => Promise<Record<string, unknown>>,
 * operatorDigest?: string, spawnProcess?: typeof spawn, allocatePort?: () => Promise<number>,
 * probe?: (port: number) => Promise<boolean>, signals?: import('node:events').EventEmitter,
 * terminate?: (signal: NodeJS.Signals) => void, startupMs?: number,
 * lifetimeMs?: number, closeMs?: number, platform?: string,
 * inspectWindows?: typeof inspectWindowsSshFiles }} [options]
 */
export function createNativeSshDriver({ resolveAttestation, operatorDigest,
  spawnProcess = spawn, allocatePort = reservePort, probe = ready,
  signals = process, terminate = signal => process.kill(process.pid,signal),
  startupMs = 5000, lifetimeMs = 30000, closeMs = 1000,
  platform = process.platform, inspectWindows = inspectWindowsSshFiles } = {}) {
  if (typeof resolveAttestation !== 'function' || !/^[a-f0-9]{64}$/.test(operatorDigest ?? '')
    || ![startupMs,lifetimeMs,closeMs].every(n=>Number.isInteger(n)&&n>0&&n<=30000)) fail();
  let child, exited = false, processFailed = false, timer, used = false, closing;
  const handlers = new Map();
  const removeHandlers = () => { for (const [signal,handler] of handlers) signals.removeListener(signal,handler); handlers.clear(); };
  let resolveExit;
  const exit = new Promise(resolve => { resolveExit = resolve; });
  async function close() {
    if (closing) return closing;
    closing = (async()=>{
      clearTimeout(timer);
      removeHandlers();
      if (!child || exited) return;
      child.kill('SIGTERM');
      await Promise.race([exit,delay(closeMs)]);
      if (!exited) { child.kill('SIGKILL'); await Promise.race([exit,delay(closeMs)]); }
      if (!exited) throw new Error('ENROLLMENT_SSH_CLOSE_FAILED');
    })();
    return closing;
  }
  return Object.freeze({
    async open(upstream) {
      if (used) fail(); used = true;
      try {
        if (!['linux','win32'].includes(platform)) fail();
        let evidenceTimer;
        const a = await Promise.race([Promise.resolve().then(resolveAttestation),
          new Promise((_,reject)=>{evidenceTimer=setTimeout(()=>reject(new Error('timeout')),startupMs);})
        ]).finally(()=>clearTimeout(evidenceTimer));
        if (a?.projectId !== ENROLLMENT_TARGET.projectId || a.environmentId !== ENROLLMENT_TARGET.environmentId
          || a.serviceId !== PRIVATE_ENROLLMENT_POLICY.databaseServiceId || !uuid.test(a.instanceId)
          || a.operatorDigest !== operatorDigest || !Number.isSafeInteger(a.observedAt)
          || Date.now()-a.observedAt < 0 || Date.now()-a.observedAt > 30000
          || !/^[-a-z0-9]+\.railway\.internal$/.test(a.hostname)
          || !Number.isInteger(a.port) || a.port < 1 || a.port > 65535
          || upstream?.hostname !== a.hostname || upstream.port !== a.port) fail();
        if (platform==='win32') {
          const verified=await inspectWindows(a);
          if (verified?.binary!==WINDOWS_SSH) fail();
        } else {
          pinnedFile(a.identityFile,a.identitySha256,true);
          pinnedFile(a.knownHostsFile,a.knownHostsSha256,false);
        }
        if (Date.now()-a.observedAt>30000) fail();
        const windows=platform==='win32';
        const port = await allocatePort();
        if (!Number.isInteger(port) || port < 1 || port > 65535) fail();
        const args = ['-F',windows?'none':'/dev/null','-N','-T','-p','22','-i',a.identityFile,
          '-o','BatchMode=yes','-o','IdentitiesOnly=yes','-o','IdentityAgent=none',
          '-o','StrictHostKeyChecking=yes','-o',`UserKnownHostsFile=${windows ? '"'+a.knownHostsFile.replaceAll('\\','/')+'"' : a.knownHostsFile}`,
          '-o',windows?'GlobalKnownHostsFile=NUL':'GlobalKnownHostsFile=/dev/null','-o','UpdateHostKeys=no',
          '-o','ControlMaster=no','-o','ControlPath=none','-o','ProxyCommand=none',
          '-o','ForwardAgent=no','-o','ForwardX11=no','-o','PermitLocalCommand=no',
          '-o','ExitOnForwardFailure=yes','-o','ConnectTimeout=5',
          '-o','ServerAliveInterval=5','-o','ServerAliveCountMax=1',
          '-L',`127.0.0.1:${port}:${a.hostname}:${a.port}`,`${a.instanceId}@ssh.railway.com`];
        child = spawnProcess(windows?WINDOWS_SSH:'/usr/bin/ssh',args,windows
          ? {stdio:'ignore',windowsHide:true,shell:false,detached:false,env:{SystemRoot:'C:\\Windows',LANG:'C'}}
          : {stdio:'ignore',env:{PATH:'/usr/bin:/bin',LANG:'C'}});
        const done = () => { exited=true; clearTimeout(timer); removeHandlers(); resolveExit(); };
        child.on('error',()=>{ processFailed=true; if (!child.pid) done(); }); child.once('exit',done);
        for (const signal of ['SIGINT','SIGTERM']) {
          const handler=()=>{ close().catch(()=>{}).finally(()=>terminate(signal)); };
          handlers.set(signal,handler); signals.once(signal,handler);
        }
        const onExit=()=>{ if (!exited) child.kill('SIGKILL'); };
        handlers.set('exit',onExit); signals.once('exit',onExit);
        timer = setTimeout(()=>{ close().catch(()=>{}); },lifetimeMs);
        const deadline=Date.now()+startupMs;
        while (Date.now()<deadline && !exited && !processFailed) {
          if (await probe(port)) {
            if (exited || processFailed) break;
            return {host:'127.0.0.1',port,upstreamHost:a.hostname,upstreamPort:a.port};
          }
          await delay(20);
        }
        throw new Error('ENROLLMENT_SSH_OPEN_FAILED');
      } catch {
        await close();
        throw new Error('ENROLLMENT_SSH_OPEN_FAILED');
      }
    }, close,
  });
}
