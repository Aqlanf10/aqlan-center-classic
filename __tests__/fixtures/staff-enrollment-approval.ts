/** Synthetic GitHub transport fixture only. No live approval or credentials. */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENROLLMENT_TARGET, enrollmentDigest, authenticateEnrollmentApproval } from '../../scripts/staff-enrollment/approval.mjs';

import { syntheticEnrollmentCi } from './staff-enrollment-ci.mjs';

export async function syntheticEnrollmentApproval(plan: { commitSha: string; expiresAt: string }, options: { newerRun?: boolean; restartedAttempt?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'synthetic-enrollment-approval-'));
  const previous = process.env.PATH;
  const actor = { id: 134778085, login: 'synthetic-independent-operator', type: 'User' };
  const timestamp = new Date().toISOString();
  const repository = ENROLLMENT_TARGET.repository;
  const ci = syntheticEnrollmentCi(plan.commitSha);
  const evidence = {
    [`repos/${repository}`]: { full_name: repository, owner: actor, permissions: { admin: true } },
    user: actor,
    [`repos/${repository}/commits/${plan.commitSha}/check-runs?filter=latest&per_page=100`]: ci,
    [`repos/${repository}/actions/workflows/ci.yml/runs?head_sha=${plan.commitSha}&event=pull_request&per_page=100`]: { total_count: options.newerRun ? 2 : 1, workflow_runs: options.newerRun ? [ci.run, { ...ci.run, id: 124 }] : [ci.run] },
    [`repos/${repository}/actions/runs/123`]: options.restartedAttempt ? [ci.run, { ...ci.run, run_attempt: 2, status: 'in_progress', conclusion: null }] : ci.run,
    [`repos/${repository}/actions/runs/124`]: { ...ci.run, id: 124, status: 'in_progress', conclusion: null },
    [`repos/${repository}/actions/runs/124/attempts/1/jobs?per_page=100`]: ci.jobs,
    [`repos/${repository}/actions/runs/123/attempts/1/jobs?per_page=100`]: ci.jobs,
    [`repos/${repository}/pulls/57`]: { number: 57, state: 'open', merged: false,
      head: { sha: plan.commitSha, ref: ENROLLMENT_TARGET.branch, repo: { full_name: repository } } },
    [`repos/${repository}/issues/comments/42`]: { id: 42, user: actor, created_at: timestamp, updated_at: timestamp,
      issue_url: `https://api.github.com/repos/${repository}/issues/57`,
      html_url: `https://github.com/${repository}/pull/57#issuecomment-42`,
      body: `AQLAN EXPERIMENTAL ENROLLMENT v1\nplan-sha256: ${enrollmentDigest(plan)}\nI independently verified the existing owner account incarnation and reviewed every permission, practitioner and HR mapping in this plan. I authorize this exact target and plan until ${plan.expiresAt}.` },
  };
  writeFileSync(join(dir, 'evidence.json'), JSON.stringify(evidence), { mode: 0o600 });
  writeFileSync(join(dir, 'gh'), `#!${process.execPath}\nconst fs=require('node:fs');const path=require('node:path');const e=JSON.parse(fs.readFileSync(path.join(__dirname,'evidence.json'),'utf8'));const args=process.argv.slice(2);if(args[0]!=='api'||args[1]!=='--hostname'||args[2]!=='github.com'||!e[args[3]])process.exit(1);let value=e[args[3]];if(Array.isArray(value)){value=value.shift();fs.writeFileSync(path.join(__dirname,'evidence.json'),JSON.stringify(e));}process.stdout.write(JSON.stringify(value));\n`, { mode: 0o700 });
  process.env.PATH = `${dir}:${previous}`;
  try { return await authenticateEnrollmentApproval(plan, 42); }
  finally { process.env.PATH = previous; rmSync(dir, { recursive: true }); }
}
