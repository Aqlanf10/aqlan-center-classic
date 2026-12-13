/** Synthetic control-plane metadata; never a source of real approval. */
import { ENROLLMENT_TARGET, REQUIRED_ENROLLMENT_CHECKS } from '../../scripts/staff-enrollment/approval.mjs';
export function syntheticEnrollmentCi(sha) {
  const repository = ENROLLMENT_TARGET.repository;
  const run = { id: 123, run_attempt: 1, check_suite_id: 456, path: '.github/workflows/ci.yml',
    event: 'pull_request', head_sha: sha, head_branch: ENROLLMENT_TARGET.branch,
    repository: { full_name: repository }, head_repository: { full_name: repository },
    pull_requests: [{ number: 57, head: { sha } }], status: 'completed', conclusion: 'success' };
  return { run, total_count: 7,
    check_runs: REQUIRED_ENROLLMENT_CHECKS.map((name, i) => ({ id: 1000 + i, name,
      app: { slug: 'github-actions' }, check_suite: { id: run.check_suite_id }, head_sha: sha,
      status: 'completed', conclusion: 'success',
      details_url: `https://github.com/${repository}/actions/runs/${run.id}/job/${1000 + i}` })),
    jobs: { total_count: 7, jobs: REQUIRED_ENROLLMENT_CHECKS.map((name, i) => ({ id: 1000 + i, name,
      steps: [{ name: `Verify exact checkout ${sha}`, status: 'completed', conclusion: 'success' }],
      run_id: run.id, run_attempt: run.run_attempt, head_sha: sha, status: 'completed', conclusion: 'success',
      check_run_url: `https://api.github.com/repos/${repository}/check-runs/${1000 + i}` })) } };
}
