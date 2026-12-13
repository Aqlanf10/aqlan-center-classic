import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ENROLLMENT_TARGET, enrollmentDigest, validateEnrollmentCiEvidence, validateEnrollmentApprovalEvidence, readEnrollmentApproval } from '../scripts/staff-enrollment/approval.mjs';

import { syntheticEnrollmentApproval } from './fixtures/staff-enrollment-approval';
import { syntheticEnrollmentCi } from './fixtures/staff-enrollment-ci.mjs';

function evidence() {
  const now = Date.now();
  const plan = { ...ENROLLMENT_TARGET, commitSha: 'a'.repeat(40), createdAt: new Date(now-1000).toISOString(), expiresAt: new Date(now+60000).toISOString() };
  const digest = enrollmentDigest(plan);
  const actor = { id: 134778085, login: 'Aqlanf10', type: 'User' };
  const time = new Date(now).toISOString();
  return { plan, digest, repo: { full_name: ENROLLMENT_TARGET.repository, owner: actor, permissions: { admin: true } }, actor,
    pr: { number: 57, state: 'open', merged: false, head: { sha: plan.commitSha, ref: ENROLLMENT_TARGET.branch, repo: { full_name: ENROLLMENT_TARGET.repository } } },
    comment: { id: 42, user: actor, created_at: time, updated_at: time,
      issue_url: `https://api.github.com/repos/${ENROLLMENT_TARGET.repository}/issues/57`,
      html_url: `https://github.com/${ENROLLMENT_TARGET.repository}/pull/57#issuecomment-42`,
      body: `AQLAN EXPERIMENTAL ENROLLMENT v1\nplan-sha256: ${digest}\nI independently verified the existing owner account incarnation and reviewed every permission, practitioner and HR mapping in this plan. I authorize this exact target and plan until ${plan.expiresAt}.` } };
}
describe('independent enrollment approval', () => {
  it('requires all seven exact-SHA successful GitHub Actions checks', () => {
    const sha = 'a'.repeat(40);
    const ci = syntheticEnrollmentCi(sha);
    expect(() => validateEnrollmentCiEvidence(ci,sha)).not.toThrow();
    for (const conclusion of ['skipped','failure','neutral',null]) {
      expect(() => validateEnrollmentCiEvidence({...ci,check_runs:ci.check_runs.map((c,i)=>i===0?{...c,conclusion}:c)},sha)).toThrow();
    }
    expect(() => validateEnrollmentCiEvidence(ci,'b'.repeat(40))).toThrow();
    expect(() => validateEnrollmentCiEvidence({...ci,check_runs:ci.check_runs.slice(1)},sha)).toThrow();
  });
  for (const [label, mutate] of [
    ['another run', c => { c.jobs.jobs[0].run_id++; }],
    ['mixed attempts', c => { c.jobs.jobs[0].run_attempt++; }],
    ['another suite', c => { c.check_runs[0].check_suite.id++; }],
    ['another workflow', c => { c.run.path = '.github/workflows/other.yml'; }],
    ['dispatch event', c => { c.run.event = 'workflow_dispatch'; }],
    ['merge SHA', c => { c.jobs.jobs[0].head_sha = 'b'.repeat(40); }],
    ['wrong check URL', c => { c.jobs.jobs[0].check_run_url += '9'; }],
    ['wrong run URL', c => { c.check_runs[0].details_url += '9'; }],
    ['another PR', c => { c.run.pull_requests[0].number = 58; }],
    ['incomplete run', c => { c.run.status = 'in_progress'; }],
    ['missing attempt job', c => { c.jobs.jobs.pop(); }],
    ['duplicate job', c => { c.jobs.jobs[0] = c.jobs.jobs[1]; }],
  ]) it(`rejects CI evidence from ${label}`, () => {
    const sha = 'a'.repeat(40), ci = syntheticEnrollmentCi(sha); mutate(ci);
    expect(() => validateEnrollmentCiEvidence(ci, sha)).toThrow('EXACT_SHA_CI_REQUIRED');
  });
  it('uses immutable run/job SHA, not the mutable PR association head', () => {
    const sha = 'a'.repeat(40), ci = syntheticEnrollmentCi(sha);
    ci.run.pull_requests[0].head.sha = 'b'.repeat(40);
    expect(() => validateEnrollmentCiEvidence(ci, sha)).not.toThrow();
  });
  it('accepts a complete later attempt with matching check provenance', () => {
    const sha = 'a'.repeat(40), ci = syntheticEnrollmentCi(sha);
    ci.run.run_attempt = 2; ci.jobs.jobs.forEach(j => { j.run_attempt = 2; });
    expect(validateEnrollmentCiEvidence(ci, sha)).toEqual({ runId:123, runAttempt:2, checkSuiteId:456, event:'pull_request', checkoutSha:sha, checkoutPolicy:'verified-head-v1' });
  });
  it('rejects real successful PR merge-checkout metadata without a head attestation', () => {
    const ci = JSON.parse(readFileSync(new URL('./fixtures/staff-enrollment-ci-github.json', import.meta.url), 'utf8'));
    expect(ci.provenance.observedCheckoutCommit).not.toBe(ci.run.head_sha);
    expect(() => validateEnrollmentCiEvidence(ci, ci.run.head_sha)).toThrow('VERIFIED_HEAD_CHECKOUT_REQUIRED');
  });
  for (const conclusion of ['skipped', 'failure', null]) it(`rejects ${conclusion} head-checkout attestation`, () => {
    const sha = 'a'.repeat(40), ci = syntheticEnrollmentCi(sha);
    ci.jobs.jobs[0].steps[0].conclusion = conclusion;
    expect(() => validateEnrollmentCiEvidence(ci, sha)).toThrow('VERIFIED_HEAD_CHECKOUT_REQUIRED');
  });
  it('rejects a source attestation for a different SHA', () => {
    const sha = 'a'.repeat(40), ci = syntheticEnrollmentCi(sha);
    ci.jobs.jobs[0].steps[0].name = `Verify exact checkout ${'b'.repeat(40)}`;
    expect(() => validateEnrollmentCiEvidence(ci, sha)).toThrow('VERIFIED_HEAD_CHECKOUT_REQUIRED');
  });
  it('records same-run CI in the authenticated private handle', async () => {
    const { plan } = evidence();
    const handle = await syntheticEnrollmentApproval(plan);
    expect(readEnrollmentApproval(handle, plan).ci).toEqual({ runId:123, runAttempt:1, checkSuiteId:456, event:'pull_request', checkoutSha:plan.commitSha, checkoutPolicy:'verified-head-v1' });
  });
  it('does not fall back to an older successful run', async () => {
    await expect(syntheticEnrollmentApproval(evidence().plan, { newerRun:true })).rejects.toThrow('EXACT_SHA_CI_REQUIRED');
  });
  it('rejects an attempt restarted during authenticated reads', async () => {
    await expect(syntheticEnrollmentApproval(evidence().plan, { restartedAttempt:true })).rejects.toThrow('EXACT_SHA_CI_REQUIRED');
  });
  it('accepts exact independently authenticated attestation only', () => expect(() => validateEnrollmentApprovalEvidence(evidence())).not.toThrow());
  it('does not turn a validated JSON record into execution authority', () => expect(() => readEnrollmentApproval(evidence(), {})).toThrow('APPROVAL_REQUIRED'));
  it('digests all nested fields in stable key order', () => {
    expect(enrollmentDigest({ b: { y: 2, x: 1 }, a: 3 })).toBe(enrollmentDigest({ a: 3, b: { x: 1, y: 2 } }));
    expect(enrollmentDigest({ a: 1 })).not.toBe(enrollmentDigest({ a: 2 }));
    expect(() => enrollmentDigest({ a: undefined })).toThrow();
  });
  for (const [label, mutate] of [
    ['another target', e => { e.plan.environmentId = 'other'; }],
    ['expired approval', e => { e.plan.expiresAt = new Date(0).toISOString(); }],
    ['an application role presented as identity', e => { e.actor.id = 7; }],
    ['operator without admin permission', e => { e.repo.permissions.admin = false; }],
    ['changed head', e => { e.pr.head.sha = 'b'.repeat(40); }],
    ['another repository', e => { e.pr.head.repo.full_name = 'elsewhere/repo'; }],
    ['another PR', e => { e.comment.issue_url = e.comment.issue_url.replace('/57', '/58'); }],
    ['edited approval', e => { e.comment.updated_at = new Date(Date.now()+1).toISOString(); }],
    ['receipt or generic approval', e => { e.comment.body = 'approved owner receipt'; }],
    ['invalid timestamp', e => { e.comment.created_at = e.comment.updated_at = 'invalid'; }],
  ]) it(`rejects ${label}`, () => { const e = evidence(); mutate(e); expect(() => validateEnrollmentApprovalEvidence(e)).toThrow(); });
});
