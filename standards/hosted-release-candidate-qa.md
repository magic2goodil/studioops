# Hosted release candidate QA

Every production release of an applicable web, service or native project,
including StudioOps, requires a real hosted release candidate. Unknown
applicability blocks release. A non-deployable project needs an explicit reviewed
applicability decision through the release policy authority.

## One authority and exact candidate

Use the shared ReleaseQaPolicy v1/v2, HostedRcEvidence v1 and ReleaseQualification
v1/v2 contracts. Version 2 carries complete current review-stage applicability;
mixed policy/decision versions and stale v1 qualifications cannot authorize v2. Record a signed, project-specific policy through the authenticated
policy channel. Do not invent origins, runtime fingerprints, snapshot approvals,
device results or a generic approved policy to satisfy required fields.

Bind the full immutable source and integration SHA, candidate/manifest, artifact,
build provenance, ownership, dependencies, runtime and configuration schema.
Deploy that artifact to a controlled HTTPS origin with independently observed
deployed identity. Record material differences from production. Localhost,
dry-run sync, screenshots, old staging, a valid JSON digest or an actor label
cannot establish hosted qualification or producer trust.

Recommended initial project policy: evidence and snapshot age at most 24 hours,
origin observation at most five minutes, and an immediate identity/authority
recheck before activation. The shared policy validator and evaluator define
the actual bounds. A reviewed project policy may specify different supported
snapshot timings before evidence is generated; a force flag cannot waive them.

## Isolated and authorized data

Restore a transactionally consistent, authorized production-data snapshot into
isolated storage under the approved production-copy or masked-copy policy.
Keep the pristine snapshot and verify its identity, consistency point, restore
time, record preservation and retention/cleanup ownership. If real data access
is unavailable, report it; representative data requires its own approved policy
and cannot be presented as an authorized production copy.

Before boot, replace secrets, revoke copied sessions and isolate databases,
queues, caches, jobs and writable content/media. Verify process, filesystem,
network and credential separation when sharing a host. Disable production
outbound effects and quarantine copied pending work. Notifications, payments,
devices and providers must be disabled or verified sandbox-only. Keep snapshots,
customer rows, credentials and private media out of Git and evidence envelopes.
Use opaque authorization references and private digest-addressed artifacts.
Project-specific identity and sender separation rules remain additive.

## Regression, migration and device acceptance

Rehearse migrations on the isolated snapshot. Record migration-plan digest,
pre/post schema, result and verified restore/rollback outcome. Run the required
hosted regression, integration scenarios and normal authenticated application
flows against the same artifact and environment generation.

Complete required physical device and browser acceptance; identify simulated
coverage honestly. Native releases use a controlled distribution/build identity
and the matching hosted RC backend where applicable. Record both identities
and required native scenarios. A simulator alone cannot satisfy physical-device
acceptance. Supply the usable hosted URL/distribution before owner acceptance.

Obtain independent required domain and lead reviews, current owner decision and
revocation coordinates. The shared evaluator rejects missing, stale, mismatched,
failed or untrusted evidence. Reuse unchanged successful regression only while
all exact bindings remain valid; refresh short-lived hosted observations.

## Promotion and rollback

Promote the same tested revision and artifact through the governed release path.
Rebuilt artifacts and different merge SHAs need applicable new evidence. Before
production cutover, verify a current production backup, rollback readiness and
fresh hosted identity/qualification under the current policy and lease. Do not
stop workers, migrate active state or activate a runtime before its gate passes.

The dataTransferMode is none: never promote the staging database, test actions or
test history into production. Verify production identity and health after the
authorized cutover. Rollback must restore the exact prior verified runtime and
protected state under the governed recovery operation.

## Defaults and preserving adoption

New projects receive this standard. Existing projects can preview a bounded
adoption inventory before applying it per project. Adopting standards creates no
environment, snapshot, candidate, review, approval or release authority. Missing
staging is an actual prerequisite. Preserve custom standards and project policy;
do not overwrite user-owned files or replace signed hosted RC policy.

Historical/frozen manifests, reviews, approvals, completed task statuses and
audit history remain intact. A historic QA approval cannot satisfy a new release
under current policy. Adoption must not reopen, requeue or rebuild that work;
new feature work needs a separate trigger. Repeating unchanged adoption must
produce no mutation or duplicate event.

Standing production authorization and explicit greenlights remain separate from
qualification and do not waive this standard. Policy packaging, adoption,
hosted evidence collection and runtime activation are distinct responsibilities.

## Existing installations and project boundaries

Installation and config loading preserve existing project settings and policies.
Only new project creation or an explicitly authorized standards-adoption command
adds the hosted default. No installation may auto-release other projects, alter
their approvals or services, or replay their completed work.



## Permission and isolation requirements

A standing deployment authorization or an explicit production greenlight does
not waive hosted RC QA. A local preview, dry-run sync, old staging revision,
synthetic screenshot or a prose approval is not hosted candidate evidence.
Missing, failed, stale or mismatched mandatory evidence holds promotion. Do not
infer an emergency exception from urgency, silence or a general greenlight.
Any separately authorized incident exception must name its exact omitted checks,
accepted risks, rollback and follow-up; do not solicit one as the routine path.

## Isolation and production data

An RC may share a production host only with reviewed process, filesystem,
network, credential and resource boundaries. Its database, writable media,
sessions, caches, queues and operational records must be separate. The staging
application must not be able to connect to or write production data/services.
Access controls must protect the real-data copy at least as strongly as its
sensitivity requires, including pre-login routes where they can mutate data.

Keep snapshots and user media out of Git, CI uploads and public artifacts. Use
aggregate verification evidence without exposing member data or secrets. Apply
project identity and content-preservation rules unchanged.

Quarantine copied provider credentials, push subscriptions and pending outbound
work before boot. Staging must not notify live customers, take payments, publish,
control live devices or spend API credits. Explicitly consented test integrations
must use scoped staging credentials/endpoints and remain identifiable in evidence.
Document isolated/sandboxed provider differences; never fake a successful flow.

## Refresh and applicability

Refresh from a new consistent snapshot into a new generation. Revoke old RC
sessions/test grants, serialize migration/deployment, preserve previous verified
state and change only RC-owned resources. Rebind QA after artifact, environment,
data generation, policy or required test coverage changes; reuse unchanged valid
evidence only where its exact bindings remain valid.

All applicable new projects must plan hosted RC access during setup. Existing
projects without it are explicitly not release-ready until provisioned. Native
projects use a controlled candidate distribution and the matching hosted RC
backend where applicable. Projects with no production deployment document that
fact rather than inventing a staging URL. Adopting this policy does not authorize
unrelated deployments or automatic rebuilding of historical completed work.

