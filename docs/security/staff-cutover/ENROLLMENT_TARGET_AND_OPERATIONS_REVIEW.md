# Experimental enrollment: target and operations review

Review date: 2026-12-10. No deployment, activation, live SQL, variable changes,
proxy creation or service interruption was performed for this review.

## Latest candidate: injected private CLI boundary (supersedes earlier transport notes)

The parent independently verified the exact web service's `AQLAN_TRIAL_DATABASE_NAME`
as `aqlan_center_trial_reset`, matching authenticated Owner Setup, and its Architecture
edge to PostgreSQL `aee07f68-84ac-4939-8301-1a2fe4da635f`. DATABASE_URL remained masked.
These are immutable candidate allowlist anchors, not SQL connection proof, OID/cluster
proof or permission to commit. The private resolver now pins both service IDs and the
reset name; it rejects the old trial name, another web service and restore-rehearsal DB.

`runEnrollmentCli(argv, adapter)` now owns target resolution, private connection,
prepare/status/commit dispatch and complete cleanup. Only trusted runner code can
inject fresh authenticated control-plane evidence and a transport driver. The old
public connection resolver is no longer reachable from the CLI. No JSON endpoint,
environment module path, public fallback or real SSH implementation was added.
The default executable refuses before reading input or making any external call:
`ENROLLMENT_REVIEWED_PRIVATE_ADAPTER_REQUIRED`. It prints no success before teardown.
An output plan can exist if teardown fails; it remains non-authorizing and must be
reconciled with status. Existing plan files are never overwritten.

Unlock requirements (not performed): a pinned, reviewed Railway CLI version and
actual supported transport protocol, authenticated operator identity, exact service
instance binding, verified private DNS and trusted upstream CA, fresh authenticated
app/database credential binding, and independently reviewed live SQL name/OID/cluster.
Then implement the trusted driver with bounded open/close and interruption cleanup,
and test it in an authorized disposable environment before any target operation.
Existing registered authentication is required; no new bootstrap secret or guessed
SSH command is proposed. Parent review of owner proof, mapping, final-SHA CI and
recovery/drain/resume remains mandatory. The UI dependency edge alone cannot unlock it.

Local test matrix (Node 22; isolated PostgreSQL 18.6, synthetic CA/accounts only):

| Scope | Evidence |
| --- | --- |
| Private TLS/transport + CLI integration | 22 tests: real encrypted SQL; DNS SAN and CA rejection; forged handle; nonloopback/mismatched endpoint; partial open, operation, connection loss and close failures; exact target anchors; prepare/status with fresh authentication doubles; output 0600/exclusive; legacy links unchanged; failed mapping/write cleanup; source/auth/binding denial before transport; default executable endpoint-injection denial; expired status and operator mismatch; cleanup failure reconciliation |
| Existing atomic transition | 3 tests: readonly preparation, incarnation drift refusal, rollback and once-only retry/recovery |
| Approval, checkout, target, tracing | 80 tests passed |
| Static checks | TypeScript and focused ESLint passed |

CLI tests use authenticated-response test doubles and a synthetic clean-source
response; they do not prove actual Railway authentication or source checkout.
Existing checkout shell tests separately exercise real clean/wrong/dirty Git trees.
No live enrollment, built-app login rerun or real CLI transport was attempted for
this incremental wiring change. Earlier built-app acceptance remains historical.

## Evidence and limits

- Authorized project: `69ad4134-ac96-4c4d-9cb1-17cfef5bb012`.
- Authorized environment: `5e1af89a-8957-43bb-b452-25475ea32692`.
- Web service: `9c707851-4f2a-4cd9-9af9-b34f7564f582`.
- Read-only Railway `describe-service` returned the web service live, with no
  staged changes, source SHA `7994e6ef55be76cf0c7885887809530e941be6b9` and successful
  deployment `e5591b6f-7681-4e74-8b2b-2459c72d483c`. It has one replica.
- Project inventory also contains PostgreSQL service
  `aee07f68-84ac-4939-8301-1a2fe4da635f` and a separate restore-rehearsal database
  service `4de8618e-0877-4146-aae6-122aa352d822`. Inventory alone does not establish
  which service the web application actually uses.
- The PostgreSQL service has **no public TCP proxy**, and no DATABASE_PUBLIC_URL
  among its configured variable names. Do not create one for enrollment.
- OAuth list-variables explicitly returns `valuesRedacted: true`. Variable names
  establish that AQLAN_TRIAL_DATABASE_NAME, DATABASE_URL and the CA are configured;
  they do not establish their values or the actual database binding.
- The parent independently observed `aqlan_center_trial_reset` on the intended
  Owner Setup screen. This is trusted review evidence, not a direct observation
  from this subthread. Browser fallback here failed at the control layer, and no
  authenticated Railway CLI is installed here.

## Why the candidate does not yet match

The application uses `databaseUrlForProject`: it validates the project and
replaces the raw DATABASE_URL pathname with AQLAN_TRIAL_DATABASE_NAME. Therefore
raw connection pathname alone is not the application's effective database.
The operator adapter instead requires `aqlan_center_trial` and overwrites the
public URL pathname with that constant. This constant came from the application's
**default** trial name, not verified target provenance. There is no evidence that
this candidate was approved for a second isolated database. Do not reinterpret
its constant as authority to enroll a different database or change the web's
configured database. The existing mismatch correctly blocks enrollment.

Before proposing a target adapter correction, establish all of the following
through existing authenticated control-plane access, keeping credentials private:

1. Confirm the web's configured trial project and database name and its effective
   database name using the application resolution rule.
2. Confirm DATABASE_URL's service reference, or compare the resolved host/port and
   credentials in memory against the designated database service. Report only
   service IDs and equality results, never connection strings or credentials.
3. Through the same authenticated private route, read database identity (name,
   OID, system identifier, server major) and compare it with the application's
   target. Do not inspect clinical records or use a receipt to establish identity.
4. Independently approve that exact tuple and then test a narrow correction that
   binds it explicitly. Do not make arbitrary input database names authoritative.

No target code was relaxed during this review. A correction remains blocked on
this provenance, independently of local synthetic tests.

## Private execution proposal — not implemented or approved

The current adapter requires a public connection and is not operationally usable
on the observed private-only database. The preferred candidate is an isolated
operator workstation/runner with a clean reviewed source checkout, existing
GitHub and Railway operator authentication, and an existing registered Railway
SSH identity. Keep operator credentials off the web service and database image.

Railway documents local SSH forwarding into the container/private network:
https://docs.railway.com/cli/ssh#forward-a-port-with-ssh--l
An explicitly target-bound tunnel through the verified database service instance
could let the operator run locally without adding a public PostgreSQL proxy or
new persistent runner service. It must survive stopping the web service; do not
anchor the tunnel to the web container. An existing independently authenticated
private-network runner is an alternative, if one is actually available.

Neither route is verified here. Before implementation, prove the existing SSH
identity and service-instance binding, forwarding availability, and certificate
hostname validation. A tunnel adapter must bind only loopback locally, derive the
remote host/port from authenticated target metadata, preserve the original DB
TLS server name with the trusted CA, verify the DB identity, and own/close its
transport. Never accept an arbitrary caller-supplied tunnel URL or disable TLS.
No new bootstrap secret, key registration, runner provisioning, or persistent
application toggle is part of the current change.

## Drain and resume proposal — not executed

After independent target/owner/mapping/CI/recovery review and an approved downtime
window, use Railway's existing web deployment control. The documented deployment
menu **Remove** stops a running deployment; **Redeploy** uses the selected
release's source. These are operational mutations and need the parent's release
authorization; they are not actions taken by this runbook review.
https://docs.railway.com/deployments/reference

Record the exact web deployment and compatible source SHA, replica count,
retention availability and restoration route before stopping anything. Stop all
web instances and any other clients of the same logical database, keep the DB
and its volume running, wait for terminal stopped state and zero other client
backends. The enrollment transaction itself rejects any other client backend;
do not terminate unknown sessions or weaken that check. In a synthetic rehearsal,
prove that no process automatically reconnects during the transition.

Normal deployment overlap/draining is not a maintenance barrier: it starts the
replacement before draining the old instance. Do not use an ordinary rolling
redeploy to achieve the no-client precondition.
https://docs.railway.com/deployments/deployment-teardown

Prepare/review the final mapping after drain; complete the approved operation
within the plan lifetime. On an uncertain COMMIT, use read-only status before
resuming anything. After confirmed commit, resume only the independently approved
compatible SHA and verify deployment SUCCESS and normal owner/doctor/reception
login, links and permission boundaries. On confirmed non-commit, resume the
recorded compatible release. Retain volumes and backups unchanged. Prove these
stop/resume steps on an isolated service before scheduling real enrollment.

## Actual GitHub metadata and local validation

The read-only API evidence from completed CI run `48625377290`, attempt **2**,
for SHA `7994e6ef55be76cf0c7885887809530e941be6b9` contains all seven successful
jobs. The revised validator accepted these actual records. An allowlisted fixture
is retained at `__tests__/fixtures/staff-enrollment-ci-github.json` and exercises
run ID, attempt, event, workflow path, check suite, SHA and job/check-run URL joins.
The PR association embedded in that old run already pointed to the newer PR head;
therefore it must not substitute for the immutable run/job SHA. Current PR head
is checked separately when authenticating approval. This old run does **not**
authorize a newer candidate.

The follow-up validator also rejects a newer pending run instead of falling back
to an older success, and rejects a rerun that begins during evidence retrieval.
The audit stores the selected run/attempt/suite/event. Approval remains an opaque
in-process handle; real CI metadata alone never creates owner authorization.

Local follow-up checks: 43 unit cases, 3 PostgreSQL 18.6 transition cases,
2 built-application Chromium journeys, and TypeScript pass. Repository lint exits
0 with existing warnings (419 in this workspace); several .mjs paths are ignored
by that configuration, so the unit/transport tests provide their executable checks.
The browser's mobile-width assertion now polls for the unchanged no-overflow
condition after shell appearance; the immediate measurement was transiently false.
No UI or application startup code changed. Tests use isolated synthetic records.

Run `48657125333` for `3c7b0ee` failed its quality job: 15,471 unit tests
passed and three tracing-boundary assertions failed. The original enrollment
change excluded the operator tools from application packaging but had omitted
updating the explicit tracing test inventory. The follow-up adds only that
operator directory to the reviewed inventory, exercises its exclusion, and
retains the AST scan rejecting application imports of excluded tools. The three
focused suites now pass 75/75 cases (32 tracing and 43 enrollment).
The remaining original integration jobs were still running at this checkpoint;
the old candidate cannot satisfy the seven-success gate. New-head hosted CI must
run after the correction. Do not infer its result from the older completed run.
Also, existing PR checkout defaults to the merge ref; head SHA in GitHub metadata
is attribution, not proof of byte-identical head checkout. Before activation,
resolve this release-evidence gap explicitly; this patch does not change workflow
checkout semantics or add a workflow.

## Follow-up: verified head checkout and private adapter

The follow-up changes only the existing CI's source checkout for the named
experimental maintenance PR: each of the four source-job definitions (six jobs
with matrices) checks out the explicit PR head and immediately checks `git
rev-parse HEAD` and a clean worktree. The successful step name includes the SHA.
Other PRs keep their merge-ref behavior. No trigger, deployment or activation
workflow was added. The approval validator now requires this successful step in
all six source consumers of the same attempt and stores `checkoutSha` and
`checkoutPolicy`. The seventh dependency gate remains fail-closed.

Actual completed metadata in the retained older fixture is now deliberately
**rejected** because it lacks head-checkout evidence. Synthetic metadata covers
success, wrong SHA and failed/skipped checks; a test runs the actual workflow
shell against clean, wrong-commit and modified synthetic git trees. Positive
hosted metadata for this new policy is still required after its own CI completes.

`private-transport.mjs` is a dormant, independently tested transport adapter;
it is not imported by run.mjs and contains no live SSH driver. Its private handle
binds the existing project/environment checks, matching app/DB credentials,
private DNS hostname, operator digest, unchanged trial database restriction and
CA. The trusted driver receives only the verified upstream host/port. Returned
endpoints must be loopback and report that same upstream. PostgreSQL TLS keeps
the upstream hostname/SAN and trusted CA with certificate verification enabled;
it does not authenticate localhost as the database. Client and transport cleanup
run on success and on failed open/TLS/action, with bounded diagnostics on failures.

The test driver is a loopback TCP forwarder to an isolated PostgreSQL 18.6 Docker
container with newly generated synthetic certificates. Real TLS tests prove the
positive connection (pg_stat_ssl=true), wrong-CA and wrong-DNS rejection. Tests
also reject fabricated handles, arbitrary/nonmatching endpoints, redirected
URLs and the unverified reset target, and verify teardown on all error paths.
No actual target proof or production transport is inferred from this test.
The container, its disposable data and test keys are removed after the suite.

Local follow-up validation on Node 22.24.0: 80 focused unit/tracing/checkout
cases, 421 related CI regression cases, and 17 PostgreSQL cases (14 private
transport plus 3 transition) passed. The transport-loss test initially exposed
an unhandled pg error; the adapter now handles both query rejection and idle
client error events, fails the operation and tears down without an unhandled
error. TypeScript, focused lint, YAML structure validation and diff checks pass.
All synthetic TLS containers and keys are cleaned up. This is not live Railway
SSH acceptance; the production driver and exact target provenance remain blocked.

The actual successful quality job `149505316754` (run `48625377290`, attempt 2)
logged checkout of `refs/remotes/pull/57/merge` and HEAD
`88c84a2a55912694092bf592176e5709851802f9`, while its run/job metadata names
`7994e6ef55be76cf0c7885887809530e941be6b9`. These are different commit identities;
no claim is made here that their code trees differ. This directly demonstrates
why metadata attribution alone cannot prove head checkout. The allowlisted
fixture records the source job URL and those observed non-secret identifiers.
