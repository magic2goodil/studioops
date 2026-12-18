# Workflow readiness

`GET /api/live` reports process liveness without opening or initializing storage.
`GET /api/ready` inspects an existing database and reports `ready` (HTTP 200) or
`blocked` (HTTP 503) for the workflow queue and coordination state. Its scope is
`workflow_queue`; its authority is `diagnostic_only`.

Readiness observes at most 501 queued runs and 129 active coordination leases.
Truncated observations, an old queue, expired leases, operator pause, maintenance,
missing storage or unavailable observations report blocked. The asynchronous
observation budget is 250 ms; synchronous SQLite work is also checked against
that budget. It cannot initialize or migrate storage, clear a pause, repair a
dependency, retry work, or authorize a release. `/api/health` keeps its existing
compatibility contract and worker-health reporting.

Product parents and dependencies must belong to the task's project. Introduced
or changed cross-project edges return structured diagnostics before mutation.
Unrelated metadata edits preserve historical edges and their diagnostics; invalid
graphs remain ineligible for execution. History is not rewritten or resumed.
Dispatch admission rechecks that every dependency resolves in the task's own
project, even when an older action was prepared before the relationship changed.
Invalid links stay held regardless of the referenced task's status. The supervisor
uses the same check and reports a generic hold without other projects' task data.

The board and owner-QA review list show whether a stored hosted receipt is
current, missing, expired, revoked, or stale after review/requirements changes.
Historical receipts remain available. Current canonical owner-QA coordinates
continue to govern decision buttons; displayed receipt status grants no release
authority and does not adopt new policy for an existing project.
