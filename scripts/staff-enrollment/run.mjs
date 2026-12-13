/** Run with node --import tsx scripts/staff-enrollment/run.mjs. No HTTP route. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { authenticateEnrollmentApproval, enrollmentDigest } from './approval.mjs';
import { prepareEnrollment, commitEnrollment, inspectEnrollmentOutcome } from './transition.mjs';
import { resolvePrivateEnrollmentTarget, withPrivateEnrollmentClient } from './private-transport.mjs';

const execute = promisify(execFile);
/** Production adapter intentionally absent: authenticating a CLI identity alone
 * does not verify a Railway SSH protocol, service instance, or DB provenance.
 * Dependencies are trusted code supplied by the owning runner, never CLI flags,
 * JSON fields, environment module paths, or caller-selected endpoints.
 */
export async function runEnrollmentCli(argv, adapter) {
  const [command, file, argument] = argv;
  if (!['prepare', 'commit', 'status'].includes(command) || !file
    || (command === 'status' ? argv.length !== 2 : !argument || argv.length !== 3))
    throw new Error('ENROLLMENT_USAGE');
  if (typeof adapter?.authenticatedTarget !== 'function' || typeof adapter?.createDriver !== 'function')
    throw new Error('ENROLLMENT_REVIEWED_PRIVATE_ADAPTER_REQUIRED');
  const input = JSON.parse(readFileSync(file, 'utf8'));
  if (command !== 'status') {
    const root = new URL('../../', import.meta.url);
    const options = { cwd: root, timeout: 10_000, maxBuffer: 1024 * 1024 };
    const executeSource = adapter.executeSource ?? execute;
    const head = await executeSource('git', ['rev-parse', 'HEAD'], options);
    const status = await executeSource('git', ['status', '--porcelain'], options);
    if (head.stdout.trim() !== input.commitSha || status.stdout.trim()) throw new Error('ENROLLMENT_CLEAN_EXACT_SHA_REQUIRED');
  }
  const { actor, app, db } = await adapter.authenticatedTarget(input);
  const handle = resolvePrivateEnrollmentTarget(input, actor, app, db);
  // Driver creation is local-only. open/close own all external resources.
  const driver = adapter.createDriver();
  return await withPrivateEnrollmentClient(handle, driver, async (client, { operatorDigest }) => {
    if (command === 'prepare') {
      const plan = await prepareEnrollment(client, { ...input, railwayOperatorDigest:operatorDigest });
      writeFileSync(argument, `${JSON.stringify(plan, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      return { status: 'prepared-not-authorizing', digest: enrollmentDigest(plan), operationId: plan.operationId, expiresAt: plan.expiresAt };
    } else if (command === 'commit') {
      const approval = await authenticateEnrollmentApproval(input, Number(argument));
      const result = await commitEnrollment(client, input, approval);
      return { status: 'committed', ...result };
    } else {
      return await inspectEnrollmentOutcome(client, input);
    }
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  runEnrollmentCli(process.argv.slice(2)).then(result => console.log(JSON.stringify(result))).catch(error => {
  // Driver/CLI errors can contain credentials or private row data. Emit only
  // our bounded reason codes, never raw nested process/database exceptions.
  const reason = error instanceof Error && /^ENROLLMENT_[A-Z_]+$/.test(error.message)
    ? error.message : 'ENROLLMENT_FAILED_OUTCOME_REQUIRES_INSPECTION';
  console.error(reason); process.exitCode = 1;
});
