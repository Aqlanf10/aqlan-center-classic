import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { Pool } from "pg";

const run = promisify(execFile);
export async function withImageServer(pool: Pool, check: (base: string, restart: () => Promise<void>) => Promise<void>) {
  const image = process.env.REHEARSAL_IMAGE_ID;
  assert.match(image ?? "", /^sha256:[0-9a-f]{64}$/, "The deployment image ID is required");
  const url = new URL(pool.options.connectionString!);
  assert.equal(url.hostname,"127.0.0.1");
  assert.match(url.pathname,/^\/aqlan_backup_precision_[a-f0-9]{32}$/);
  const reservation = createServer().listen(0,"127.0.0.1");
  await once(reservation,"listening");
  const address = reservation.address();
  assert.ok(address && typeof address === "object");
  await new Promise<void>((resolve,reject) => reservation.close(err => err ? reject(err) : resolve()));
  const base = "http://127.0.0.1:"+address.port;
  const name = "aqlan-login-"+randomUUID();
  // The application receives only the test fixture’s validated loopback database URL.
  // Container creation arguments never contain the database credential or signing secret.
  const env = {...process.env,DATABASE_URL:url.href,SESSION_SECRET:randomBytes(48).toString("hex"),
    PORT:String(address.port),APP_ORIGIN:base};
  const {stdout} = await run("docker",["create","--name",name,"--network","host",
    "--mount","type=volume,destination=/data","-e","HOSTNAME=127.0.0.1","-e","PORT","-e","APP_ORIGIN",
    "-e","DATABASE_URL","-e","SESSION_SECRET","-e","SKIP_SEED=true","-e","USE_LOCAL_DB=false",
    "-e","CLINIC_TIME_ZONE=Asia/Aden","-e","DOCUMENTS_DIR=/data/documents","-e","DURABLE_STORAGE_ROOT=/data",image!],{env});
  const id = stdout.trim();
  assert.match(id,/^[a-f0-9]{64}$/);
  const ready = async () => {
    const deadline=Date.now()+90_000;
    for (;;) {
      const response=await fetch(base+"/api/health",{signal:AbortSignal.timeout(3000)}).catch(()=>null);
      if(response?.status===200) break;
      const state=await run("docker",["inspect","--format","{{.State.Running}}",id]);
      assert.equal(state.stdout.trim(),"true","deployment entrypoint exited");
      assert.ok(Date.now()<deadline,"image health timed out");
      await delay(250);
    }
    assert.equal((await fetch(base+"/login")).status,200);
  };
  try {
    await run("docker",["start",id]);
    await ready();
    assert.equal((await run("docker",["inspect","--format","{{.Image}}",id])).stdout.trim(),image);
    await run("docker",["exec",id,"node","-e",`const fs=require('node:fs');
      if(!/^Uid:\\s+1001\\s+1001/m.test(fs.readFileSync('/proc/1/status','utf8')) || fs.existsSync('/app/__tests__'))
        throw Error('Unexpected deployed user or test fixture in runtime image');`]);
    await check(base,async()=>{await run("docker",["restart",id]);await ready();});
  } finally {await run("docker",["rm","-fv",id]);}
}
