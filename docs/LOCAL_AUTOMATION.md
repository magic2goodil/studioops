# Local Automation

StudioOps can run manually from the CLI or continuously through macOS user LaunchAgents.

The always-on stack includes:

- `web`: serves the task board and API
- `steward`: advances workflow state and review routing every 10 seconds by default
- `supervisor`: reports next actions across projects
- `dispatcher`: creates durable builder, reviewer, and owner-handoff runs
- `runner`: launches queued builder/reviewer runs with a Codex provider
- `qa-integration`: merges `qa_review` PR heads into opted-in non-production integration branches after validation
- `promotion`: assembles owner-QA-passed work into a validated release-candidate PR
- `notifier`: sends local owner-review and failure notifications
- `self-update`: fetches `origin/main`, fast-forwards StudioOps itself when safe, and restarts worker LaunchAgents
- `watchdog`: reconciles stranded task state, watches worker heartbeats, and restarts stale workers

## Install

```bash
npm install
npm run setup
npm run install-agents
```

The installer publishes a stable runtime under `~/.codex/studioops/runtime`, creates a clean `main` checkout under `~/.codex/studioops/source` for self-updates, and stores persistent config, SQLite state, and logs under `~/.codex/studioops/control-plane`. Run, QA, and promotion workspaces also live under `~/.codex/studioops`. This keeps operational writes out of `Documents`, Desktop, iCloud Drive, and other synchronized folders. Re-running the installer requires current hosted qualification before it stops workers or migrates state, and rechecks it immediately before the runtime swap. The installer selects a supported Node.js runtime; invoke the installer with that exact executable so its measured runtime matches the worker runtime. `STUDIOOPS_NODE_PATH` and the legacy `MISSION_CONTROL_NODE_PATH` remain explicit selectors, never qualification overrides.

Existing installations from the project rename are migrated from the retired `codex-mission-control` source remote to `studioops` only when the checkout is clean, on `main`, and fast-forwardable. The installer refuses dirty, divergent, detached, or unrelated source checkouts instead of rewriting them.

Repeated equivalent QA outcomes are fingerprinted so an unchanged failure or ready state does not append another task comment on every worker pass. Failed QA integration attempts use a bounded retry window instead of immediately repeating expensive repository and preview work; an explicit forced run bypasses that window. Before the state-integrity migration changes the database, StudioOps writes an owner-only SQLite backup under `data/backups/`. Excess legacy QA comments and QA events then move to the local SQLite `operational_archive` table; recent active history remains on each task, and human comments and reviews are never compacted.

## Self-Healing Invariants

Long-running workers write atomic heartbeats under `data/heartbeats/` every 30 seconds, including while a Codex run is active. The watchdog runs independently every two minutes and:

- restarts a worker whose heartbeat is missing or stale
- wakes the runner when queued durable runs have waited too long
- wakes the dispatcher when dispatchable tasks have waited too long
- records the worker data root and disk availability with every heartbeat
- opens one durable disk-pressure incident and blocks new claims while either the database or run-workspace volume is below its byte or percentage threshold
- calls the runner's public retention adapter once per pass; it never duplicates path eligibility or deletes an unverified workspace itself
- requires two healthy post-cleanup disk observations, a complete SQLite read plus atomic incident transition, and fresh root-matching `idle` or `busy` heartbeats before recovery
- attempts at most one root-verified restart per unhealthy managed worker during an incident, and never restarts workers while disk pressure remains
- records bounded cleanup totals, exclusion reasons, database and worker evidence, recovery duration, and operator remediation without appending duplicate events on every pass
- refuses to restart a LaunchAgent whose installed working root does not match the watchdog's current StudioOps root
- returns a non-epic `in_progress` task to the queue when it has no queued or running durable run
- automatically releases transient SDK, process, timeout, and orphan-run blockers after a bounded recovery delay

Configuration blockers such as missing or invalid GitHub App credentials remain owner-gated. Tracking epics are exempt from the active-run invariant because their status represents child-task progress rather than direct builder execution.

Builder and reviewer attempts are bounded. When the configured attempt budget and one bounded transient recovery are exhausted, StudioOps opens a task circuit and stops dispatching model runs for it. Inspect the preserved output, repair or verify the underlying blocker, then reset that one circuit:

```bash
studioops circuit-reset --task task_123 --expected-opened-at <circuit-opened-at> --reason "Verified credentials and repository access"
```

Incident-wide pauses are explicit and auditable:

```bash
studioops automation-pause --reason "Database recovery"
studioops automation-resume --reason "Backup, integrity, and worker health verified"
```

An operator pause suppresses new builder and reviewer claims while still allowing owner-review notifications to reach the persistent inbox.
Disk recovery never clears an operator pause, task or project circuit, configuration blocker, review gate, or owner approval. If no workspace is safely eligible, inspect the incident's bounded exclusion reasons and free local disk space; do not delete source checkouts, active workspaces, or candidate artifacts manually. A `degraded` or `awaiting_health` incident remains fail-closed until a later watchdog pass proves every recovery condition.

## Tiered model routing

StudioOps can route ordinary implementation, specialist review, high-risk work,
and explicitly mechanical tasks to different Codex models. Model selection is
recorded on each run so the cost and quality decision remains auditable.

```json
{
  "defaults": {
    "executionPolicy": {
      "model": "gpt-5.6-luna",
      "reasoningEffort": "medium",
      "mechanicalLabels": ["spark-ok"],
      "escalationLabels": ["ultra-review"],
      "modelTiers": {
        "mechanical": {
          "model": "gpt-5.3-codex-spark",
          "reasoningEffort": "high"
        },
        "economy": {
          "model": "gpt-5.6-luna",
          "reasoningEffort": "medium"
        },
        "balanced": {
          "model": "gpt-5.6-terra",
          "reasoningEffort": "high"
        },
        "critical": {
          "model": "gpt-5.6-sol",
          "reasoningEffort": "high"
        },
        "frontier": {
          "model": "gpt-5.6-sol",
          "reasoningEffort": "ultra"
        }
      },
      "tierRouting": {
        "defaultTier": "economy",
        "mechanicalTier": "mechanical",
        "architectTier": "critical",
        "leadTier": "critical",
        "complexTier": "critical",
        "routineReviewTier": "balanced",
        "escalationTier": "frontier"
      },
      "roles": {
        "backend-reviewer": {
          "tier": "balanced"
        },
        "frontend-reviewer": {
          "tier": "balanced"
        },
        "accessibility-reviewer": {
          "tier": "balanced"
        }
      }
    }
  }
}
```

Tier names are stable policy concepts; model IDs and reasoning effort are
replaceable local configuration. Architecture, lead, and complex work take
precedence over cheaper routes.
Lead review of an exact, classified documentation-only or routine formatting
configuration diff uses the configurable `routineReviewTier` (balanced by
default). Security, privacy, authentication, migration, deployment, release,
production, infrastructure, and data-loss semantics remain critical regardless
of file type.
Complex work includes security, privacy, consent, authentication, database,
migration, deployment, release, production, infrastructure, and data-loss
terms. Spark is never selected implicitly: a low-risk builder task must carry
one of the configured `mechanicalLabels`. An explicit `escalationLabels` match
selects the configured frontier tier, including `ultra` effort when supported.

## Credit-aware admission

StudioOps can check the authenticated Codex account before creating a model
run. The controller calls the local Codex App Server
`account/rateLimits/read` method, caches the sanitized result, and retains only
quota headroom, reset timing, limit state, and available credit balance fields.
It does not store account identity or authentication tokens.

```json
{
  "defaults": {
    "creditPolicy": {
      "enabled": true,
      "refreshIntervalMs": 300000,
      "snapshotMaxAgeMs": 900000,
      "probeTimeoutMs": 20000,
      "reserveCredits": 5,
      "tierBudgets": {
        "mechanical": {
          "estimatedCredits": 2,
          "minRemainingPercent": 2
        },
        "economy": {
          "estimatedCredits": 8,
          "minRemainingPercent": 5
        },
        "balanced": {
          "estimatedCredits": 15,
          "minRemainingPercent": 5
        },
        "critical": {
          "estimatedCredits": 30,
          "minRemainingPercent": 5
        },
        "frontier": {
          "estimatedCredits": 40,
          "minRemainingPercent": 35
        }
      },
      "degradedTelemetryFallback": {
        "policyVersion": 1,
        "explicitFailClosedLabels": ["credit-fail-closed"],
        "rules": {
          "mechanical": {
            "ruleId": "mechanical-bounded-v1",
            "mode": "bounded",
            "maxConcurrentRuns": 2,
            "maxAttempts": 1,
            "estimatedTokensPerRun": 40000,
            "maxInFlightEstimatedTokens": 80000
          },
          "economy": {
            "ruleId": "economy-bounded-v1",
            "mode": "bounded",
            "maxConcurrentRuns": 2,
            "maxAttempts": 1,
            "estimatedTokensPerRun": 80000,
            "maxInFlightEstimatedTokens": 160000
          },
          "balanced": {
            "ruleId": "balanced-bounded-v1",
            "mode": "bounded",
            "maxConcurrentRuns": 1,
            "maxAttempts": 1,
            "estimatedTokensPerRun": 100000,
            "maxInFlightEstimatedTokens": 100000
          },
          "critical": {
            "ruleId": "critical-bounded-v1",
            "mode": "bounded",
            "maxConcurrentRuns": 1,
            "maxAttempts": 1,
            "estimatedTokensPerRun": 120000,
            "maxInFlightEstimatedTokens": 120000
          },
          "frontier": {
            "ruleId": "frontier-fail-closed-v1",
            "mode": "fail_closed"
          }
        }
      }
    }
  }
}
```

The credit estimates and token reservations are admission envelopes, not
promises of exact spend or provider-side token truncation. Actual
credit use depends on model, context, cached input, output, reasoning, and
tools. When Codex exposes a purchased-credit balance, StudioOps requires the
tier estimate plus the configured reserve. When the account is operating on
included quota, StudioOps uses remaining quota percentage instead.

The controller never lowers a task below its quality-required tier. A failed
critical or frontier admission opens one owner-visible task circuit before any
model launch. A credit-only circuit is automatically closed when a later fresh
snapshot admits the same required tier and the captured workflow and candidate
identity are unchanged; the restored task becomes eligible on the following
dispatcher sweep. Cost-budget circuits and any circuit whose identity drifted
still require explicit operator review. If the account
snapshot is unavailable or stale, the versioned
`degradedTelemetryFallback.rules` contract is keyed only by stable execution
risk tier. Frontier work fails closed by default. Ordinary critical work uses
one concurrent run, one attempt, a 120,000 estimated-token reservation per
run, and a 120,000 aggregate in-flight reservation. A match in
`explicitFailClosedLabels` also fails closed regardless of tier. Missing,
unclassified, malformed, zero, non-finite, or unsupported rules fail closed;
the policy never switches on a model ID.

For one compatibility release, existing `failClosedTiers` and `tierBudgets`
configuration remains readable and is normalized into the version 1 contract.
New configuration should use `degradedTelemetryFallback`; `tierBudgets`
continues to carry the quota and purchased-credit estimates used when a fresh
snapshot is available. Removing the additive fallback configuration and
admission evidence fields rolls this slice back. Existing SQLite JSON payloads
remain readable, and no schema or index change is required.

Admission evaluation records only a sanitized, deterministic evidence DTO:
evaluation time; policy version and rule ID; risk tier; explicit-label match;
snapshot status, allowlisted source, observation time, age, and generic reason; decision
code and mode; and all four bounded limits. Account identity, authentication
tokens, raw provider payloads, and secrets are not part of this contract.

Live dispatch gives a fail-closed critical or frontier run one bounded recovery
only when its first sanitized snapshot is unknown. Before opening the SQLite
mutation transaction, the dispatcher performs one direct uncached
`account/rateLimits/read` probe using `probeTimeoutMs`, then reassesses the same
required quality tier. A usable result proceeds normally; a second unknown opens
one owner-visible circuit. A real quota, rate-limit, purchased-credit balance,
or reserve failure from either snapshot is never retried, never launches a model,
and never downgrades quality. Plan mode performs no recovery probe. Credit logs
and test fixtures contain only sanitized limit fields, never tokens, account
identity, raw account payloads, or secrets.

By default, the web UI is only available on the local machine:

```text
http://127.0.0.1:4317
```

For phone or local-network testing:

```bash
MISSION_CONTROL_HOST=0.0.0.0 MISSION_CONTROL_PORT=4317 npm run install-agents
```

Only use `0.0.0.0` on a trusted local network.

Run maintenance commands from the same working root used during `npm run install-agents`. A watchdog started from another checkout will report the root mismatch and leave the installed workers untouched. `STUDIOOPS_WORKING_ROOT`, `STUDIOOPS_DATA_DIR`, and the legacy `MISSION_CONTROL_*` aliases can select the intended persistent instance explicitly.

### Migrating a legacy or cloud-synchronized installation

Do not relocate an active database by copying its live SQLite files. The installer reads the existing web LaunchAgent to find its installed working root and refuses to stop any agents while a builder or reviewer run is active. Once idle, it stops all StudioOps writers together and uses SQLite's backup API to create:

- `~/.codex/studioops/control-plane/data/backups/pre-local-root-migration-*.sqlite3`, mode `0600`
- `~/.codex/studioops/control-plane/data/mission-control.sqlite3`, mode `0600`

It also copies configuration and attachments under `~/.codex/studioops/control-plane`, migrates GitHub App credentials to `~/.codex/studioops/credentials/github-apps`, applies owner-only directory permissions, and then installs the new agent definitions. If migration or installation fails, the previous LaunchAgent files are restored and restarted. The destination working root must not exist; the installer will not merge into it or overwrite an existing database. Select the active source authority with `STUDIOOPS_ROOT` and `STUDIOOPS_CONFIG_ROOT` before a migration. The private hosted trust file is preserved, and a durable runtime journal retires the old database root after a successful move.

If an unused destination root already exists, first verify no LaunchAgent or process references it, inspect its contents, and rename it to a timestamped sibling backup such as `control-plane.pre-migration-YYYYMMDD-HHMMSS`. Do not delete it during the cutover. Run the installer only after `~/.codex/studioops/control-plane` is absent, and retain the renamed copy until post-migration verification is complete.

For an installation without an existing web LaunchAgent, select the legacy working root explicitly:

```bash
STUDIOOPS_MIGRATE_FROM=/absolute/path/to/legacy-control-plane npm run install-agents
```

After installation, verify `npm run status-agents`, `http://127.0.0.1:4317/api/health`, project/task counts, migrated attachments, GitHub App access, and queued-run recovery before retiring the old root. The old source remains unchanged as a rollback copy.

## Status

```bash
npm run status-agents
node src/mission-control-cli.js runs
npm run runner -- --plan
npm run dispatcher -- --plan
npm run qa-integrate -- --plan
node src/mission-control-techops.js --plan
npm run promotion -- --plan
npm run self-update -- --plan
```

The runner defaults to `codex-cli`. To test SDK-backed Codex threads:

```bash
npm run runner -- --provider codex-sdk --limit 1
```

To make LaunchAgent runs use the SDK provider, set `defaults.runner.provider` to `codex-sdk` in `studioops.config.md`, then restart the local agents.

For an ad hoc shell or service override, set:

```bash
MISSION_CONTROL_RUNNER_PROVIDER=codex-sdk
```

Runner workspace preparation is serialized per source repository with a local
Git lock under `~/.codex/studioops/locks/git` by default. This prevents
parallel runner processes from fetching, pruning, or creating worktrees against
the same checkout at the same time, which can otherwise surface as Git
pack/object errors such as `Resource deadlock avoided`. Tune the lock with:

- `MISSION_CONTROL_GIT_LOCK_ROOT`
- `MISSION_CONTROL_GIT_LOCK_TIMEOUT_MS`
- `MISSION_CONTROL_GIT_LOCK_STALE_MS`
- `MISSION_CONTROL_GIT_LOCK_POLL_MS`

## QA Integration

Trust Leads QA integration is opt-in per project:

```json
{
  "trustLeadApprovals": true,
  "integrationBranch": "qa/integration",
  "validationCommands": ["npm run check"]
}
```

When review automation moves a lead-approved task to `qa_review`, run:

```bash
npm run qa-integrate -- --plan
npm run qa-integrate -- --project myapp
```

Tasks already marked with `integrationStatus: ready` are skipped on later sweeps. Use `--force` only when a branch has changed and deliberate revalidation is required.

The worker refuses `main`, `master`, `production`, and the configured default branch as integration targets. It prepares each QA bundle in an isolated workspace under `~/.codex/studioops/qa-workspaces/` by default, so the registered project checkout can stay on the owner's active branch with local changes. Override the workspace root with `STUDIOOPS_QA_WORKSPACE_ROOT` or its legacy `MISSION_CONTROL_QA_WORKSPACE_ROOT` alias when needed, but keep it outside the registered project checkout.

QA integration requires the registered project checkout to have an `origin` remote. It aborts merge conflicts, records comments on affected tasks, and prepares a full disposable clone at the exact integration SHA before running validation. Project validation runs with a synthetic environment inside the macOS Seatbelt sandbox: network access, arbitrary process inspection, reads outside the disposable clone and approved tool roots, and execution outside the clone and approved tool roots are denied. Only a bounded set of non-process operating-system and hardware metadata needed by normal runtimes is readable. A pre-validation byte, executable-mode, and symlink manifest verifies the original worktree afterward without trusting candidate-controlled Git indexes, replace refs, filters, or local configuration. If that data-and-egress boundary is unavailable, QA fails closed before running project code or pushing the non-production integration branch. Reports and task comments include the workspace and sandbox strategies used for the run. QA integration does not merge PRs, deploy, force-push, or checkout the registered project `repoPath`.

Validation commands must remain owner-authorized. The post-command manifest proves that tracked checkout bytes, executable modes, and symlinks match their pre-command state; it cannot prove that a command never modified and restored them while it ran. Seatbelt restrictions follow forked and executed descendants, and StudioOps kills the leader's ordinary process group after success, failure, timeout, or output overflow, then closes inherited output pipes after a bounded drain. macOS does not provide StudioOps an unprivileged atomic way to kill a descendant that deliberately creates a new session or process group. Such a descendant remains unable to read disallowed host paths, write outside the disposable root, inspect other processes, or use the network, but it can consume host resources until separately terminated. Use a VM- or cgroup-backed validation provider when hostile-code availability or immutable-execution containment is required.

Projects can also opt into keeping their QA branch and local preview checkout current:

```json
{
  "qaIntegration": {
    "syncDefaultBranchIntoIntegration": true,
    "localPreview": {
      "enabled": true,
      "checkoutPath": "~/.codex/studioops/qa-workspaces/myapp/myapp-clean",
      "branch": "qa/integration",
      "stashDirty": true,
      "postUpdateCommands": ["npm run check"],
      "restartLaunchAgents": ["com.example.myapp.local"],
      "launchAgentPlists": {
        "com.example.myapp.local": "~/Library/LaunchAgents/com.example.myapp.local.plist"
      },
      "previewUrl": "http://127.0.0.1:4174/",
      "healthCheckUrl": "http://127.0.0.1:4174/health",
      "identityHeader": "x-studioops-commit",
      "identityJsonField": "commitSha"
    }
  }
}
```

The same local preview can be configured without hand-editing the data file:

```bash
studioops update-project myapp \
  --local-qa-preview \
  --local-qa-preview-checkout ~/.codex/studioops/qa-workspaces/myapp/myapp-clean \
  --local-qa-preview-branch qa/integration \
  --local-qa-preview-create \
  --local-qa-preview-stash-dirty
```

`syncDefaultBranchIntoIntegration` merges the latest configured default branch into the non-production QA branch before task PR heads are integrated. This is useful after the owner merges a PR to `main`: the QA branch catches up on the next sweep instead of leaving the local preview stale.

`localPreview` fast-forwards a stable local checkout to the exact candidate
branch after successful integration. The configured static branch remains the
maintenance/default-sync branch and cannot override a candidate branch. It
never force-pulls. If `stashDirty` is false, uncommitted preview checkout
changes block the sync and are reported. If `stashDirty` is true, StudioOps
preserves them in a Git stash before fast-forwarding. Missing preview
LaunchAgents are bootstrapped from the configured plist (or the standard
`~/Library/LaunchAgents/<label>.plist` path) and restarted.

The health endpoint must attest the commit actually served by the running
preview. Return the full Git SHA in the configured `identityHeader` (default
`X-StudioOps-Commit`) or JSON `identityJsonField` (default `commitSha`). A plain
HTTP 200 is insufficient and blocks candidate freeze. After restarting a
configured preview LaunchAgent, StudioOps polls that exact identity for up to
90 bounded attempts (capped at 120) so a large local state migration or cold
Node startup does not create a false identity failure.

## Local TechOps recovery

The optional TechOps worker rechecks the loopback health endpoint for active
`ready` and `partially_reviewed` QA bundles after they have been frozen. It
checks both availability and the full immutable candidate SHA, so a previously
healthy preview that stops or begins serving a stale checkout becomes a
dedicated `techops_check_qa_preview` action rather than another feature build.

Configure the policy per project (or under `defaults.techOps`):

```json
{
  "techOps": {
    "enabled": true,
    "healthCheckIntervalSeconds": 60,
    "healthTimeoutMs": 5000,
    "commandTimeoutMs": 60000,
    "maxAttempts": 3,
    "initialBackoffSeconds": 60,
    "maxBackoffSeconds": 900,
    "leaseSeconds": 300,
    "maxConcurrentRecoveries": 1,
    "maxCommandsPerAttempt": 8,
    "maxOutputChars": 4000,
    "verificationAttempts": 5,
    "verificationDelayMs": 1000,
    "diagnosticCommands": [
      {
        "id": "postgres-status",
        "operation": "docker_compose_ps",
        "services": ["postgres"]
      }
    ],
    "recoveryCommands": [
      {
        "id": "postgres-start",
        "operation": "docker_compose_up",
        "services": ["postgres"]
      }
    ],
    "restartLaunchAgents": ["com.example.myapp.local"]
  }
}
```

Commands must use the typed operation records above; arbitrary executables,
argument arrays, shell strings, SQL, interpreter/eval commands, filesystem
utilities, and raw Docker subcommands are rejected before execution. Supported
diagnostic operations are `docker_compose_ps`; supported recovery operations
are `docker_compose_up`, `docker_compose_start`, and
`docker_compose_restart`. Every operation requires one or more validated Compose
service names. StudioOps generates the Docker argv internally, pins the local
`default` Docker context, supplies the already verified project-local Compose
project directory without accepting file or project-name overrides, and never
exposes delete, remove, down, prune, or volume flags. Compose therefore resolves
only the configuration and existing project identity rooted at that directory.
The `docker_compose_up` operation always includes
`--no-recreate`, so it can start or create a missing service but cannot replace
an existing database container. A malformed command makes the entire recovery
policy fail closed; it cannot be skipped while other commands or LaunchAgent
restarts continue.

Command working directories must resolve inside the registered project or its
local QA preview checkout. LaunchAgents are restarted by the worker only when
their labels also appear in
`localPreview.restartLaunchAgents`. Keep secrets out of command arguments and
output; stored output is bounded and common credential forms are redacted, and
the durable audit records command identifiers and typed result codes rather
than generated argv values.

Run a read-only plan or one sweep manually:

```bash
node src/mission-control-techops.js --plan
node src/mission-control-techops.js --json
```

The installed `com.codex.mission-control.techops` LaunchAgent runs one sweep per
minute. A fenced lease deduplicates overlapping sweeps. Failures use durable
exponential backoff; after `maxAttempts`, the QA bundle records one
`circuit_open` incident with the final actionable blocker and no further
recovery is claimed. A successful recovery must again attest the exact
candidate SHA before the incident is cleared. Changing candidate or recovery
policy identity starts a new bounded series. TechOps never merges, pushes,
deploys, deletes databases, resets volumes, or runs a command rooted in another
project.

## Main Promotion

After the owner reviews the local QA preview, mark the task from the UI or CLI:

```bash
studioops qa-list --json

studioops qa-pass task_123 \
  --candidate candidate_opaque \
  --manifest-digest sha256:full-digest \
  --integration-sha full-git-sha \
  --owner-qa-packet-digest sha256:owner-packet-digest \
  --body "Checked locally."

studioops qa-fail task_123 \
  --candidate candidate_opaque \
  --manifest-digest sha256:full-digest \
  --integration-sha full-git-sha \
  --owner-qa-packet-digest sha256:owner-packet-digest \
  --body "Hero image still covers the full page."

studioops qa-pass --bundle qa_bundle_opaque \
  --candidate candidate_opaque \
  --manifest-digest sha256:full-digest \
  --integration-sha full-git-sha \
  --owner-qa-packet-digest sha256:owner-packet-digest \
  --body "Checked the complete bundle locally."
```

Copy all four immutable decision coordinates from the same actionable task or
bundle returned by `qa-list`; do not mix coordinates from separate rows. Use
the positional task ID for a task selector and `--bundle BUNDLE_ID` for a
bundle selector. Multi-task candidates must use the bundle selector so the
decision applies atomically to every task in the immutable candidate.
`qa-pass` moves the task to `approved_for_main` and queues it for the promotion
worker. `qa-fail` moves it back to `needs_changes` with the owner notes
preserved as a task comment.

Promotion is configured per project and defaults to the project's `defaultBranch`:

```json
{
  "promotion": {
    "enabled": true,
    "targetBranch": "main",
    "validationCommands": ["npm run check"]
  }
}
```

Run or preview promotion manually:

```bash
npm run promotion -- --plan
npm run promotion -- --project myapp
```

The promotion worker uses an isolated clone under `~/.codex/studioops/promotion-workspaces/`, verifies the immutable QA candidate, and runs validation in a second full disposable clone under the same no-network macOS sandbox used by QA integration. Missing sandbox support fails closed before project code, push, or PR creation. After successful validation it performs a non-force push to a deterministic release-candidate branch, then authoritatively re-observes exactly one GitHub PR whose repository, base, head branch, head SHA, state, and immutable-candidate marker all match. Ambiguous PR identity is a failure, never release-ready. It never pushes directly to the protected target branch.

Merged-PR reconciliation never reruns project validation or resolves project validation executables. It re-observes the exact GitHub merge and independently fetches the protected branch into a fresh private bare repository using the canonical HTTPS URL with repository-local rewrites and non-HTTPS transports disabled. The final SQLite write accepts only fresh, in-process observations bound to the current fenced claim. Historical recovery is deliberately narrower still: it requires exact persisted handoff and event chronology, and retains any post-handoff validation failure as an owner-visible warning instead of converting it into passing evidence.

Operational authentication, evidence, push, and PR failures retry with durable exponential delays. Three failures for the same candidate and live project policy open an owner-visible circuit; changing `repoPath`, `repoUrl`, promotion enablement, target branch, validation policy, or an explicit circuit reset starts a newly bound attempt series.

Promotion does not deploy production. It prepares the target branch for owner release-candidate review. Production deploys should remain behind explicit release or tag workflows.

## Self Update

StudioOps can update its own local checkout after a control-plane PR is merged to `origin/main`:

```bash
npm run self-update -- --plan
npm run self-update
```

The self-updater compares both the configured source branch (`main` by default) and the active immutable runtime provenance. It can repair a stale runtime from an already staged, exactly qualified artifact even when the source checkout was already fast-forwarded by a person or another process. Source divergence and runtime drift are reported separately.

It refuses to update or republish the runtime when:

- the working tree has uncommitted or untracked files
- local `main` cannot fast-forward to `origin/main`
- the checkout is on another branch
- builder or reviewer Codex runs are actively running
- an unexpired QA-integration or promotion claim is active
- the exact staged release lacks current authenticated hosted qualification, independent reviews, owner decision, backup or rollback readiness

An absent runtime, a runtime commit that differs from the verified source commit, or invalid runtime provenance is actionable drift. Runtime publication still uses the immutable release staging and atomic `current` symlink swap, so a repair does not execute files directly from the writable source checkout.

The planner reports stale builder/reviewer rows separately. The final activation fence requires no running rows; reconcile stale run records before cutover. QA-integration and promotion claims use their durable expiry time: active unexpired claims defer self-update, while terminal, expired, or malformed claims do not. The planner exposes only claim kind, repository-local resource IDs, project ID, fence, timestamps, and expiry; claim IDs and authority digests remain private. After a successful update, the updater restarts these LaunchAgents:

- `com.codex.mission-control.web`
- `com.codex.mission-control.steward`
- `com.codex.mission-control.supervisor`
- `com.codex.mission-control.dispatcher`
- `com.codex.mission-control.runner`
- `com.codex.mission-control.notifier`
- `com.codex.mission-control.qa-integration`
- `com.codex.mission-control.promotion`
- `com.codex.mission-control.watchdog`

During an applied update, StudioOps records a short-lived self-update lease in local state. Claim admission and worker execution check that maintenance boundary, while self-update atomically rechecks active runs and workflow claims before acquiring it. Queued builder/reviewer work and new QA or promotion attempts therefore wait until the fast-forward and LaunchAgent restart window is over instead of being started and interrupted.

Use `studioops.config.md` `defaults.selfUpdate` or CLI flags such as `--branch`, `--remote`, `--stale-run-ms`, `--task`, `--notify`, and `--no-restart` to tune local behavior. `--task` records a StudioOps comment on that task; all material non-dry-run outcomes are recorded as StudioOps events.

### Hosted qualification and recovery

Set `hostedRuntimeRelease.projectId` and `hostedRuntimeRelease.candidateId` in the persistent `studioops.config.md`, or pass `--project` and `--candidate` to self-update. These are selectors only. The owner-only `hosted-qa-trust.json` in the configured control-plane config root supplies machine trust and the signed deployment contract. Caller JSON, an old receipt, local checks, standing authorization, `--force`, and `--no-restart` cannot replace that authority.

`deployRuntime({ activate: false })` packages an immutable release without changing the active runtime. Host and qualify those exact bytes before activation. The runtime measurement includes installed dependencies, file modes, contained npm links, provenance, the actual Node executable, platform/architecture and configuration schema. Self-update consumes this staged artifact; it does not rebuild a different artifact while cutting over. CLI `--plan` reports bounded hosted blockers without fetching or deploying.

Preparation verifies the actual prior runtime against the independently signed rollback contract and records the exact candidate, receipt, target, lease and predecessor. Activation re-observes hosted identity outside the SQLite write fence, then rechecks current persisted policy, reviews, owner decision, revocation, lease, active claims and artifact bytes at the synchronous rename. A failed or stale check preserves the old runtime. Installer failure restores protected state before resuming prior workers.

The final SQLite fence rereads the current source tasks and all bounded same-source/SHA/cycle reviews, including replacement, revoked and skipped rows. Current workflow routing and signed v2 applicability must still agree; the pre-observation snapshot and manifest review IDs alone cannot authorize activation.

Before stopping services or replacing plists, the installer and self-updater durably record the exact prior loaded/disabled service set, plist bytes and permissions, source branch/SHAs, migration destination, authority/config roots and orchestration phase in the private operation journal. The operation ID is printed before effects begin. Unfinished orchestration blocks workflow writes regardless of a stale expiry value. Its lease remains unexpired until explicit closure so previous runtime versions also honor maintenance; expiry is never proof that recovery is safe.

Use the reviewed candidate's CLI to reconcile after process death:

```bash
node /path/to/reviewed-studioops/src/mission-control-cli.js runtime-recover <operation-id>
# Equivalent entrypoints:
node scripts/install-launchagents.js recover <operation-id>
node src/mission-control-self-update.js recover <operation-id>
```

These commands accept only the recorded operation ID. They locate its journal using the existing runtime-root configuration, select the recorded authority database/config root in a fresh process when necessary, and reject root-switched direct imports, active recovery owners, changed bindings and settled/replayed operations. Retain the old authority root and reviewed candidate checkout until the operation is settled. Recovery stops the recorded services, quarantines the exact uncertain migration destination, restores only the recorded prior runtime/source/plists, resumes the prior loaded/disabled service set, and verifies it before settling and releasing maintenance. A failed verification retains maintenance. An interruption after durable settlement can only finish already-verified bookkeeping and lease release. A fenced `closedAt` marker records completed cleanup across the source and target roots, followed by an external create-only closure seal. A crash between those writes permits only sealing the committed closure. The external seal rejects replay even from stale database copies; neither path regains rollback authority.

Private owner-only, bounded, atomic/fsynced journals and create-only closure/consumed/authority-root checkpoints live outside both SQLite copies. Interrupted create-only writes can reconcile only their exact same-inode private temporary link under the source fence. `restoreRuntimeCurrent` cannot take an arbitrary previous target, and low-level runtime-only recovery functions reject orchestrated operations. Missing initial distribution authority fails closed with `bootstrap_qualification_missing`; this installation path has no bootstrap or local-test exemption.

## Uninstall

```bash
npm run uninstall-agents
```

## Logs

LaunchAgent logs are written to:

```text
data/launch-agents/
```

Runner output is written to:

```text
data/run-outputs/
```

## Safety

The always-on stack may create branches, run validation, commit, push, and open or update pull requests. It may assemble owner-QA-passed task heads on a release-candidate branch, but it does not merge that branch into the protected target.

### Project run budgets

#### Completed runs over budget

Provider usage is recorded on both the run and its task. The telemetry fields
are deliberately separate: `rawInputTokens`, `cachedInputTokens`,
`uncachedInputTokens`, `outputTokens`, `reasoningOutputTokens`,
`rawTotalTokens`, `effectiveBudgetTokens`, and authoritative provider credit
status (`actualCredits`, `authoritativeCreditStatus`). `rawTotalTokens` is the
provider's complete input-plus-output volume, including cached input and any
replayed context. `effectiveBudgetTokens` is uncached input plus output, so
cached input is not charged at face value but is also not treated as free.
The effective token budget and `rawContextTokenBudget` are independent: the
latter catches pathological transcript or board-history replay. Missing credit
telemetry remains `unavailable`; StudioOps never infers credits from tokens.

Before launch, each worker receives a bounded packet containing only the
current task contract, exact candidate identity, applicable standards, current
stage evidence, and a small remediation/failure slice. Full board snapshots,
unrelated tasks, completed review history, raw transcripts, and prior model
prose are excluded. `promptChars`, `promptOriginalChars`, and
`promptCompacted` record the deterministic packet-size decision; an oversized
packet is compacted before a paid provider run can start.

If a completed builder or architecture run has already atomically recorded a
valid handoff, exceeding its effective-work, raw-context, or credit budget preserves the completed
run, exact candidate/PR or architecture graph, and reviewable task status. The
task records `budgetTelemetry` and a `budgetPause`; automatic reviewer, QA,
retry, and continuation work remains paused until an owner-authorized next
action. A completion without valid handoff evidence still fails closed and
becomes owner-blocked. Budget telemetry is audit evidence, not permission to
continue spending.

Projects that use GitHub Actions can opt into a project-level worker budget in
`wipPolicy`:

```json
{
  "wipPolicy": {
    "maxActiveRuns": 1,
    "maxRunsPerWindow": 0,
    "runWindowMinutes": 60
  }
}
```

`maxActiveRuns` applies to queued and running builder/reviewer/QA-worker runs;
owner handoffs are intentionally exempt. It prevents a single project from
fanning out several Actions-triggering branches at once. Completed healthy
runs do not consume a rolling launch quota, so distinct productive work can
continue as soon as the active slot clears. Lane and exact file-scope conflicts,
credit admission, duplicate exact candidate-stage suppression, and durable
failure incidents continue to contain unsafe or redundant work.

Configure them with `studioops update-project PROJECT --max-active-runs 1
--max-runs-per-window 0 --run-window-minutes 60`. For one compatibility release,
legacy positive `maxRunsPerWindow` values remain readable but normalize to zero
and emit one bounded `total_run_window_deprecated` diagnostic. The preserved
`runWindowMinutes` value is used only for duplicate exact-stage detection and
deprecation evidence. Target repositories should still keep expensive
validation on pull requests and their canonical QA branch rather than on every
feature-branch push.

StudioOps also applies an installation-wide active-work brake. The default
admits two metered workers across the installation at a time; per-project limits
still prevent overlapping project work, and owner handoffs remain visible and
unmetered. Configure it under `defaults.globalRunAdmission` with
`maxActiveMeteredRuns`. `maxMeteredRunsPerWindow` is now the same inert
compatibility field and defaults to zero. Deferred active work remains queued
with `global_active_run_limit` evidence; completed healthy work never causes a
`global_run_window_limit` skip.

Before selecting paid work, the dispatcher reads indexed durable failure
incidents and suppresses only an exact task, action, provider, and immutable
candidate match whose circuit is open or whose backoff has not elapsed. An
unrelated task or changed candidate remains eligible. The dispatcher is a
read-only admission boundary; it records that the atomic paid-attempt claim
belongs immediately before provider launch in the runner, so a queued run that
never launches cannot spend a failure-generation attempt.

After credential-free local Git observation and, when available, a bounded
GitHub metadata probe, a builder never reuses a linked pull request that is
closed or merged. StudioOps atomically clears only that exact task's stale
PR, branch, candidate, QA, and reviewer-thread bindings; invalidates their
historical evidence; allocates a collision-safe branch generation from the
protected base; and writes a remediation handoff. This deterministic repair
finishes before the runner's paid-attempt claim and therefore costs no model
attempt. Repository and component-map bindings remain unchanged, so a repair
cannot move work into another project.

The runner then atomically claims from the canonical failure incident directly
before SDK or CLI launch. Both transports normalize to the same `codex`
provider identity and share a maximum of two paid launches for an unchanged
task, action, candidate, reason, and evidence generation. Watchdog stale-run
reconciliation uses the same completion path. Infrastructure failures receive
one bounded, model-free probe; configured TechOps recovery remains restricted
to typed allowlisted commands and records probe and repair activity on the
same incident. Failed probes back off only the bound task/resource. Time alone
cannot reset a circuit, and raw transport values such as `sdk_error` are never
used as reason-code authority.

Exact candidate-stage duplicates and unchanged failed retries inside their
retry window are suppressed as `duplicate_candidate_stage` and `retry_backoff`.
Before a GitHub push, the
runner installs a local pre-push hook that executes the project's deterministic
`validationCommands`, keeps up to 25 MiB of the complete redacted stream in a
private `0600` local artifact, emits at most a 4 KiB passing summary or 8 KiB
failure excerpt, and caches success by exact Git tree and validation-policy
digest. Each attestation records the command outcome, duration, SHA-256, byte
count, environment contract, and exact source/tree/base/manifest/component and
candidate-cycle bindings. These command artifacts do not relax the independent
per-command or cumulative model-output guards. Review comments and other
state-only work never push. Worker turns retain the 30-minute default timeout.

Finally, `defaults.runner.outputGuard` records guidance and bounds the stored event
when one command exceeds 24,000 characters. The first broad read does not discard
an otherwise useful run. Cumulative command output above 160,000 characters remains
a hard circuit breaker, preventing repeated broad searches or test dumps from
expanding into a multi-million-token transcript. A cumulative violation blocks the
task with explicit output-budget evidence until the work is resumed with targeted
reads or local log files.

It must not:

- press GitHub's pull-request merge button or bypass the configured owner-QA gate
- deploy production
- send customer-facing messages
- commit secrets or private data
- bypass the human owner review or Trust Leads QA gate

The runner defaults to isolated workspaces and a limit of three active Codex runs. Installed configurations normalize a missing runner limit to three while preserving an explicit lower positive limit. It can run multiple projects, or compatible lanes within the same project, at the same time.

StudioOps treats backend and frontend work as compatible by default. Design conflicts with frontend, and devops/project-wide work conflicts with other lanes in the same project. That keeps parallel agents from editing the same UI/CSS/deployment surface while still allowing a real team-style flow.

Automation ends at the owner handoff. It cannot merge, tag, release, deploy
production, or send an external notification. The immutable candidate manifest
remains the sole release authority. One human production release decision must
name the full commit SHA, target host, candidate-manifest or artifact SHA-256
digest, time of a successful health check that attested that exact commit, and a
tested rollback commit or procedure. No task status, delivery mode, policy
profile, comment, or prose substitutes for that packet.

## Progress and containment observability

The local owner board reads `GET /api/automation/progress`. The endpoint is
loopback-only, defaults to `24h`, and accepts only `1h`, `24h`, or `7d`. An
optional `project` value must resolve to one configured project ID or key. That
binding filters tasks, runs, events, and durable failure incidents before any
metric or waiting reason is assembled; records from another repository are not
eligible for the response. Incident pages are ordered by durable update time,
use an opaque cursor, contain at most 100 rows, and keep the complete response
below 128 KiB.

The summary distinguishes completed healthy runs and meaningful lifecycle or
candidate advances from paid attempts. It separately reports contained failure
generations, model-free probes and repairs, and model attempts avoided by an
unchanged circuit. Every nonterminal task has one stable allowlisted waiting
reason and one next action. A retry time is shown only for an active future
backoff. Raw logs, provider payloads, credentials, private paths, local artifact
URLs, and unbounded failure messages never enter this read model.

The notifier uses the durable failure circuit's `notificationKey`, which binds
the failure fingerprint and evidence generation. It creates at most one local
notification for that unchanged generation, even when backoff time changes.
Only verified evidence progression can replace it with a new generation; a
resolved or superseded circuit terminalizes the older notification.

Migration is additive: existing failure rows and compatibility task circuits
remain authoritative, and no historical payload rewrite is required. Verify a
deployment by checking `/api/health`, requesting every allowlisted progress
window for one project, confirming the response stays below 128 KiB, restarting
the server, and confirming the same durable counts and circuit generation. If
the read model is degraded, the UI remains fail-closed and labels the missing
detail; recover the SQLite service or restore the last verified local database
backup before resuming workers.

Rollback hides the progress panels and restores the prior server/notifier
release while retaining all failure incident and notification audit rows. Do
not delete incident rows, clear circuits because time passed, or bypass the
repository-bound project filter during recovery. Pause worker admission before
database repair and resume only after the loopback API, exact project boundary,
notification deduplication, and durable restart checks pass.

## Parallel delivery profile

For an owner who wants independent projects and explicitly disjoint work to run
in parallel, configure global metered-run capacity and role/runner limits to 10,
with each project's `wipPolicy.maxActiveRuns` at 10. Leave
`wipPolicy.maxActiveTasks` at 0 when queued task count should not stop execution.
Repository overlap checks still serialize conflicting edits, including duplicate
project registrations and filesystem symlinks. This profile changes capacity;
architecture, review, QA and release authority continue to govern delivery.

Use the normal execution policy of two attempts for an unchanged fault with a
30-second base backoff. Durable failure containment separately bounds attempts for an unchanged
fault; a verified repair is required for a new recovery generation. Attempt
admission is checked before creating another run.

A 25,000-character SDK command threshold provides discovery guidance while the
160,000-character cumulative command-output ceiling and repeated identical
oversized-output protection remain hard bounds. Effective-token budgets and the
30-minute worker timeout are separate controls. See [Runner](RUNNER.md) for the
SDK limitation and private evidence behavior.

The normal quota policy reserves 2% for mechanical work, 5% for economy,
balanced and critical work, and 35% for an explicitly selected frontier tier.
Keep unknown or stale telemetry fail closed until dispatch reservation enforcement
for the configured fallback concurrency, attempts and aggregate tokens has been
qualified. A bounded decision from the credit assessor alone is not reservation
enforcement. Observed provider rate limits and exhausted quota remain stop conditions.
Review these settings against the owner's intended workload; they are not a
measurement of billed credits or a promise of provider capacity. Paused project
schedules and production permissions require their own authorization.


## Bounded telemetry reservation contract

Quota classification remains in `src/credit-policy.js`. The shared
`src/credit-reservations.js` adapter applies its configured degraded-telemetry
concurrency, claimed-launch and estimated-token bounds at dispatch and again
inside the runner claim transaction. These bounds add to global capacity,
repository/file conflicts, workflow readiness and durable failure containment.
No counter is a measurement of billed credits or provider token usage.

- A first unknown/stale live sweep may claim one read-only telemetry probe.
  Its persisted lease uses the configured refresh interval (at least 30 seconds,
  five minutes by default), so unchanged ticks and concurrent dispatchers do not
  repeat app-server probes. Plan mode never probes or persists a pause.
- A denied degraded rule or occupied reservation writes one additive
  `creditAdmissionPause`, without changing workflow status, assignment or failure
  circuits. A changed reason can update the audit; unchanged pauses do not add
  comments. Fresh telemetry clears the transient pause and normal admission is
  evaluated in that same sweep. Available bounded capacity can also clear a
  capacity-only pause, with distinct recovery wording.
- Running fallback ownership remains reserved even when its task is paused.
  Only eligible queued ownership reserves capacity; terminal, stale and
  budget-paused queues release it. A runner waiting on credit remains queued
  and consumes neither a model launch nor general execution capacity. At claim,
  the candidate does not double-count its own reservation; earlier eligible
  queued ownership and running ownership retain precedence.
- Fallback launch limits use a digest bound to task, source, semantic action,
  reviewer role and verified repair lineage. Provider/action aliases, rule
  renaming and candidate bookkeeping cannot reset the allowance. The run's
  `fallbackAttempt`/`maxFallbackAttempts` are distinct from its durable fault
  `attempt`/`maxAttempts`; combining these different counters would recreate an
  invalid attempt-two/max-one cancellation.
- Initial `creditAdmission` evidence stays immutable. A current-policy
  `creditClaimAdmission` records the actual claim decision and binding. Evidence
  is allowlisted; raw account/provider/configuration payloads are never copied.
- Observed exhaustion is a hard stop even if telemetry later becomes unknown or
  stale. A small dated `creditObservedExhaustion` marker contains its reason and
  observation time, never a balance. Only newer measured healthy capacity that
  is fresh under the current configured policy can clear it. An available or
  recovered status without quota, balance, or explicit unlimited evidence is
  unknown telemetry; it cannot clear exhaustion or authorize normal admission.
  Dry-run dispatch uses a private snapshot and never writes this memory.

These fields are additive JSON on existing operational records; no database
migration is required. Legacy payloads still load. Missing or corrupt active
fallback evidence fails closed. Keep an installation's fallback disabled until
this exact candidate has completed its required QA/review. Rollback first drains
running fallback work, restores fail-closed telemetry policy, then restores the
prior runtime without replacing production data.

## Authenticated hosted QA and promotion

Local suites, previews and `qa-pass` retain their diagnostic meaning. Promotion
also requires a separately authenticated hosted owner decision. Issued manifests
and diagnostic owner packets are immutable; collection appends a hosted input
packet to the existing protected candidate aggregate. The packet binds the
original packet digest, exact candidate/review cycles, source, immutable artifact,
policy, deployment, environment readiness, snapshot and physical/simulated device
results. The final owner receipt contains that packet digest; the packet never
contains the final receipt, avoiding a hash cycle.

The operator installs `hosted-qa-trust.json` in the configured StudioOps config
root, mode 0600, owned by the current operator, with no symlink/hard-link. The
bounded file (64 KiB) uses `studioops.hosted-qa-trust.v1` and a `projects` map keyed
by project ID. Each entry contains `policyKeys`, `producerKeys`, `observerKeys`,
`actorKeys` (Ed25519 public PEMs keyed by key ID), `approvedProducerIds`,
`approvedObserverIds`, `approvedOwnerIds`, `productionOrigins`, `reviewActors`
(persisted review actor/author to authenticated opaque actor ID), and `deployments`
keyed by candidate ID. A deployment pins `binding` (HostedRcBinding v1), `origin`,
`deploymentId`, `environmentId`, `snapshotFingerprint`, `snapshotAuthorizationId`,
`migrationPlanDigest`, `nativeBuildDigest` and `readiness`. Optional
`certificateAuthorityPem` supports a controlled private CA. No private signing
keys, copied records, secret values or caller-supplied callbacks belong here.

`readiness` is normalized by `normalizeHostedDeploymentReadiness`:

- `schemaVersion`: `studioops.hosted-deployment-readiness.v1`.
- `target`: `projectId`, `repository`, `sourceSha`, `artifactDigest`,
  `provenanceDigest`, `runtimeDigest`, canonical absolute `runtimeRoot`.
- `backup`: opaque `id`, `artifactDigest`, `evidenceDigest`, `verifiedAt`, `expiresAt`.
- `rollback`: `sourceSha`, `artifactDigest`, `provenanceDigest`, `runtimeDigest`,
  `evidenceDigest`, `verifiedAt`, `expiresAt`.
- `dataTransferMode`: `none`.

The signed policy's `environmentContractDigest` is the canonical digest of this
readiness contract, also bound by the producer evidence and current independent
observation. Both source and integration SHA equal the tested release revision.
Readiness must identify independently verified backup and rollback artifacts,
with fresh verification and future expiry. Runtime activation additionally
compares the measured target and actual predecessor to this contract. Merely
writing metadata does not create a valid policy, producer, or observer signature.

The controlled HTTPS origin serves
`/.well-known/studioops/hosted-rc?nonce=<challenge>` as bounded JSON
`{nonce,payload,proof,transportProof}`. `payload` is HostedRcObservation v1;
`proof` signs `hostedRcSigningBytes('observation', payload)` with an approved
independent observer key. The same observer signs
`hostedRcSigningBytes('observation-response', {nonce,payload,proof})` for
`transportProof`. The observer must independently verify the actual served
source/artifact/runtime/deployment, snapshot authorization and isolation,
migration, normal-auth/device scenarios, native distribution/backend, and backup
and rollback evidence before signing. It must never echo producer assertions.
Producer and observer keys/IDs must differ. Static signed JSON cannot answer a
new challenge. HTTPS certificates are verified, DNS is pinned after address
classification, redirects are rejected, and each observation has a five-second
DNS-plus-request budget. Loopback, link-local and metadata targets are forbidden;
RFC1918/ULA destinations require explicit policy authorization.

An authorized real deployment supplies evidence through these local commands:

```sh
studioops hosted-qa policy --project PROJECT --candidate CANDIDATE --file signed-policy.json
studioops hosted-qa collect --project PROJECT --candidate CANDIDATE --file signed-evidence.json
studioops hosted-qa status --project PROJECT --candidate CANDIDATE
studioops hosted-qa decide --project PROJECT --candidate CANDIDATE --file signed-owner-decision.json
studioops hosted-qa verify --project PROJECT --candidate CANDIDATE
studioops hosted-qa revoke --project PROJECT --candidate CANDIDATE --file signed-revocation.json
```

Input files use the same private-file constraints as trust configuration. Policy
and evidence files hold the public API payload plus `proof`. The final decision
file holds `payload` (ReleaseDecisionObservation v1) and `proof`; it binds the
hosted packet's `inputsDigest`/`packetDigest`, exact live review rows, revocation
generation and the digest of the persisted diagnostic QA decision. The owner
must approve these concrete coordinates through the configured signing channel.
`qa-fail` retains its existing failure/revocation behavior. Signed hosted
revocation remains available when the origin is offline and survives restart.
Collection retries preserve identical evidence and packets; stale versions fail
at the existing SQLite fence. Status/list output is diagnostic (`display_only`),
with setup_missing, collecting, failed, stale, revoked and qualified states.

`prepareHostedQaAdmission` re-observes HTTPS for every promotion/recovery admission
and returns process-local synchronous `assertCurrent` authority for the final
fence. It rechecks current policy/trust configuration, decision, exact reviews,
revocation generation, readiness and evidence age before mutation. GitHub
promotion prepares a branch/PR; it does not deploy production or transfer the QA
database, test history or writable media. Runtime activation belongs to its
separate fenced runtime adapter. Missing staging, offline observations or changed
bindings block admission; unchanged full regression evidence can be reused only
with a fresh matching origin observation. Restoring old code must preserve hosted
history and hold release until the authority gate is available.

The adapter tests use explicitly labeled, generated-key HTTPS fixtures and an
isolated database. Their results validate software behavior and do not constitute
real hosted release QA, device acceptance, backup readiness or production approval.

The opt-in validation network policy `attested_fixture_tcp` uses Darwin's
**local IPv4 address class on exactly 64 host-selected ports**. The `tcp4`
`localhost:port` kernel filter includes assigned local RFC1918 addresses; it is
not exact-IP or exclusively 127.0.0.1 enforcement. Nonlocal addresses, IPv6,
unlisted ports and Unix sockets remain denied. No wildcard host/port rule is
added. The host reserves a bounded port set and separately binds one assigned
RFC1918 fixture address into a digested environment DTO and private process
capability. It rechecks local assignment and unchanged environment before and
after each command and final attestation. Missing addresses, exhausted ports,
collisions without remaining capacity, or changed bindings fail closed. Tests
retry only port collisions within that set; they cannot request new targets.
Changing a child DTO cannot enlarge the kernel's local-address class/port set.

`deny_all` remains the default. The legacy `loopback_only` spelling and existing
permissions remain compatible; on Darwin its measured `localhost:*` filter is
the local-address class across TCP ports, not exclusively 127.0.0.1/::1. Its
attestation now describes that boundary accurately. The versioned disposable
clone policy records the chosen network contract and fixture digest. This
opt-in requires a reviewed validator installed through the normal immutable
harness process; changing a live project setting is not part of implementation.
The same complete aggregate, executable restrictions, capture limits, deadline,
filesystem checks and final source attestation still apply. Fixture capability
does not supply hosted qualification: production origin allowlisting, DNS
pinning, CA verification and independent signed nonce responses are unchanged.

Hosted authority independence is checked against canonical Ed25519 public-key
fingerprints (SPKI DER), not key IDs, actor labels or PEM wrapping. Every
configured producer key must differ from every observer key. Every final owner
key must differ from both sets; aliases, including unused aliases in a role
map, reject configuration and qualification. Each producer, observer, owner and policy key map is bounded to 32
keys. Policy/operator keys must also differ from producer and observer keys. Policy
signing may share the owner's operator channel; it never replaces
the independent producer, observer or final owner decision. Existing aliased
v1 evidence fails closed after this security correction. Replace the offending
trust configuration and obtain newly authenticated evidence and decisions;
never rewrite or re-sign stored historical receipts automatically. Config is
revalidated during collection and at every final admission fence.


Hosted review stages use an explicit version transition. Existing valid
`studioops.release-qa-policy.v1`, decision v1, qualification inputs v1 and
qualification v1 keep their canonical bytes and 32-review limit. They remain
eligible only when all current required stages are representable and complete.
Default accessibility, custom regression or explicit applicability dispositions
use policy/decision/inputs/qualification v2 and hosted owner packet v2. Evidence
and observation remain v1 envelopes binding the new policy digest; their signed
payload versions and normalizations are unchanged. Mixed policy/decision
versions, unsupported versions and stale v1 receipts cannot authorize v2.

Policy v2 replaces `requiredReviewRoles` with `reviewStages`:

```json
{
  "schemaVersion": "studioops.release-review-stages.v1",
  "tasks": [{
    "taskId": "task_1",
    "stages": [{
      "stageId": "backend",
      "workflowRequired": true,
      "disposition": "required",
      "dispositionDigest": null
    }, {
      "stageId": "lead",
      "workflowRequired": true,
      "disposition": "required",
      "dispositionDigest": null
    }]
  }]
}
```

The complete map includes every current required stage and every stage retained
in immutable source review evidence. IDs match the configured workflow keys
(lowercase ASCII letter followed by at most 63 lowercase letters, digits,
underscores or hyphens). Task and stage IDs are unique and ordered by ASCII
value. Limits are 32 tasks, 32 stages per task and 128 total stages/review rows;
64 KiB encoded transport/config/input limits still apply and can reject a
maximum-count payload with long fields. Overflow is never truncated.

An accepted workflow skip is represented as `not_applicable`, with
`dispositionDigest` equal to the exact current skipped review-row digest.
The policy signer and final owner explicitly sign those coordinates. It never
counts as an independent approval. Backend and lead remain workflow-required,
approved and independently reviewed. A routing-excluded source skip remains
visible with `workflowRequired: false` only while its configured stage is known
and excluded by current public workflow policy. Custom non-lead applicability
requires the same explicit signed disposition, not an inferred exemption.

`hosted-qa status` includes an unsigned, bounded current `reviewStages` proposal
(or null when current evidence is incomplete); it is diagnostic only. An
authorized operator can inspect it when preparing a new signed v2 policy. Then
collect newly authenticated evidence for that policy, issue a new hosted packet
and obtain a new exact signed owner decision. Never rewrite, automatically
re-sign or reinterpret historical manifests, packets or receipts during this
transition. List summaries omit the full proposal to keep page payloads bounded.

Every admission reads exact current task/project rows and up to 128 current
same-subject/candidate-cycle review rows, in addition to manifest references.
Public workflow selection establishes the latest accepted stage review. Missing,
wrong-project, stale, replaced or revoked rows and equal-time replacement
ambiguity fail closed; changing requirements or skip dispositions also requires
new authority. The fence adds two bounded reads through existing indexed task
and review access paths. A normal evidence write reports six logical reads and
a qualification lookup five, versus four and three before this change. The
runtime consumer must provide these same fresh task/current-review coordinates
inside its own final fence; copied manifest review IDs alone are insufficient.

## Hosted RC standards rollout

Use `studioops adopt-default-standards --all --plan --limit 50 --json` for a
read-only inventory. A returned `nextAfter` is the stable project ID cursor for
the next page (`--after PROJECT_ID`). No candidate or task scan is needed to
classify project setup. The inventory reports required policy version, missing
standard references and the next setup/evidence action; it never certifies a
running environment or release readiness.

Apply only reviewed, authorized adoption with
`studioops adopt-default-standards PROJECT`. `--all` applies at most the selected
page and can resume with the same cursor. Each project is adopted independently;
custom settings and signed policies survive, and unchanged adoption performs no
state write or duplicate audit event. The existing owner dispatch pause is not
changed. Completed/frozen work and approval history are not requeued or rebuilt.

Policy adoption does not provision hosting, copy production data, collect hosted
evidence, restart services or authorize outbound effects. Follow the bundled
Hosted Release Candidate QA standard for an authorized isolated snapshot,
migration rehearsal, physical/native acceptance, same-artifact promotion and
production backup/rollback. The shared hosted policy and qualification authority
must validate any new release, independently of historical QA or greenlights.
