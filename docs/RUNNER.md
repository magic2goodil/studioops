# StudioOps Runner

The runner is the execution layer after the dispatcher.

It claims queued builder/reviewer runs and launches a Codex provider against the target project repository with the stored StudioOps prompt.

It can:

- claim systems-architect runs before builders and machine-check their durable architecture handoff
- claim one or more queued builder/reviewer runs
- mark runs `running`, `completed`, or `failed`
- stream Codex output to `data/run-outputs/`
- store Codex thread IDs on runs and tasks when the SDK provider returns them
- pass the task ID and run ID into the worker environment
- run continuously through a local LaunchAgent
- pin and record the selected model, reasoning effort, attempt number, and selection reason
- recover stale running records whose process died or exceeded its allowed runtime
- refuse new claims when the data volume is below the configured disk-space safety threshold
- verify that builders linked a branch/PR and reviewers recorded an outcome before accepting a successful process exit

It does not:

- merge PRs
- deploy production
- approve owner review
- send customer-facing messages
- override project safety rules

## Preview Work

```bash
npm run runner -- --plan
```

Limit to one project:

```bash
npm run runner -- --plan --project example-app
```

## Run Once

```bash
npm run runner
```

The installed default limit is three active Codex runs. Explicit lower positive
limits remain authoritative. Dispatcher lane/file-scope checks and transactional
runner claims still prevent incompatible work from starting together.

## Model And Retry Policy

Every dispatched run is explicitly pinned to `gpt-5.6-sol`. Ordinary work uses `high` reasoning; lead reviews and architecture, auth, privacy, data, security, migration, and deployment work use `xhigh`. Configure role overrides under `defaults.executionPolicy.roles`.

The watch process schedules a fresh durable-claim sweep on every configured interval even while earlier claimed jobs are still running. Transactional claims and the configured runner/concurrency limits bound work; a long builder or reviewer no longer prevents a newly queued independent architect or reviewer from using available capacity.

The default policy permits two attempts for an unchanged fault, using the current durable fault counter and a 30-second base backoff. A cancellation before claim does not consume an attempt. The durable failure ledger owns the current attempt count, including equivalent action/provider aliases and verified recovery generations. Historical run totals cannot make a recovered run start above its limit. The dispatcher rejects an exhausted stage before creating a run and records one actionable blocker. A larger configured stage allowance or a verified successor incident may recover an unchanged workflow; missing incident evidence cannot do so. A runner startup sweep also recovers dead-PID and overlong `running` records so one crashed process cannot consume concurrency forever.

When a task is explicitly blocked while a worker is active, StudioOps retains that handoff across scheduling and recovery instead of interpreting the worker's clean exit as a completed delivery. After the underlying issue is addressed and the active run has ended, use `resolve-worker-handoff TASK_ID --expected-state-version N --reason "..."` to record a version-bound local terminal confirmation. Unstarted queued runs for that task are cancelled with receipts; running work is not interrupted. The task remains blocked until a separate explicit status repair, and independent failure and budget holds still apply. Local terminal confirmation is an operational convention, not an identity boundary against programs running as the same OS user.

Before claiming work, the runner checks the data volume used for SQLite state and run output. The default safety floor is 5 GiB or 2% free, whichever is stricter. Existing builders are not killed by this check; new claims pause until capacity is restored, and the watchdog records the reason instead of entering a restart loop.

Before that claim gate, the runner performs the configured terminal-workspace
retention sweep when its interval is due, and immediately when either the data
or workspace volume is below its threshold. Retention eligibility, pressure
age, retained-byte accounting, the 25-item bound, and cleanup leases are owned
by the store contract; the runner only measures and removes filesystem
artifacts. Evidence includes both volume reports before and after cleanup,
whether they share a volume, selected/skipped reasons, logical bytes, the
actual available-byte delta, failures, and any remaining shortfall. Worktree
removal is serialized with the source repository Git lock and uses local
`git worktree remove --force`/`prune`; clone and local-clone workspaces use
guarded recursive removal. Path and symlink checks are repeated immediately
before each destructive operation.

## Run Continuously

```bash
npm run runner -- --watch --interval 10 --limit 3
```

The LaunchAgent example lives at:

```text
deploy/local/com.codex.mission-control.runner.plist.example
```

## Providers

The runner supports two execution providers:

- `codex-cli`: default, shells out to the local Codex CLI with `codex exec`
- `codex-sdk`: uses `@openai/codex-sdk`, streams structured events, and opens a fresh Codex thread for each admitted run

Use the SDK provider for one sweep:

```bash
npm run runner -- --provider codex-sdk
```

Or with an environment variable, which is useful for LaunchAgents and shells:

```bash
MISSION_CONTROL_RUNNER_PROVIDER=codex-sdk npm run runner
```

Or make it the default in `studioops.config.md`:

```json
{
  "defaults": {
    "runner": {
      "provider": "codex-sdk"
    }
  }
}
```

The SDK wraps the Codex CLI's structured JSON mode. StudioOps records the returned thread ID on the run. A chat link inherited from the task is kept in `previousThreadId` for reference. The runner carries forward the task's recorded handoff, repository scope, and exact review candidate in the new chat. A linked chat never serves as the SDK write target. SDK continuations with a prior chat use an isolated workspace for implementation and review, and architecture runs retain their read-only source workflow. Opening a new chat changes neither the run's admission nor its failure-attempt budget.

## Codex CLI

The CLI and SDK providers both default to:

```text
/Applications/Codex.app/Contents/Resources/codex
```

Override it when needed:

```bash
npm run runner -- --codex-bin /path/to/codex
```

Each run executes:

```bash
codex exec --cd <project-repo> --dangerously-bypass-approvals-and-sandbox --output-last-message <file> -
```

The prompt still forbids merging, production deploys, external messages, secrets, and unrelated changes. The sandbox is disabled so Codex can work across the registered project repo paths on the same machine.

The runner supplies a developer-oriented `PATH` to child Codex sessions so LaunchAgent jobs can find tools installed by Homebrew, including `node`, `npm`, `gh`, and similar project tooling.

`gh` must be installed on the runner host. The runner supplies authentication for each App-authenticated run, so unattended builders should verify the installation token with `gh api /installation/repositories --jq .total_count` but must not run `gh auth login` or rely on a personal keychain session. See [GitHub App Bots](GITHUB_APP_BOTS.md#pull-request-publish-flow) for the copyable push, draft-PR, task-link, and builder-comment procedure.

Runs have a default two-hour timeout. Override it with:

```bash
npm run runner -- --timeout-ms 7200000
```

## GitHub App Bot Auth

Builder and reviewer runs use GitHub App installation tokens by default for GitHub operations. The runner fails before launch when app credentials are missing, invalid, or not installed on the target repository.

Credentials live outside git under:

```text
~/.codex/studioops/credentials/github-apps/
```

The runner maps roles to app identities using `studioops.config.md` `githubApps.roleMap`, or these default directories:

- `default`
- `builder`
- `backend-reviewer`
- `frontend-reviewer`
- `accessibility-reviewer`
- `lead-reviewer`

For each claimed run, StudioOps mints a short-lived repository-scoped installation token, configures `GH_TOKEN`/`GITHUB_TOKEN` for GitHub CLI calls, configures `GIT_ASKPASS` for HTTPS pushes, and rewrites GitHub SSH remotes to HTTPS only inside the runner child process. Tokens are not written into git remotes or command arguments, and runner logs redact them if a child process prints one.

Use a custom app directory:

```bash
npm run runner -- --github-apps-dir /absolute/path/to/github-apps
```

Disable app auth only for local experiments that will not push or create bot-authored GitHub activity:

```bash
npm run runner -- --no-github-app-auth
```

See [GitHub App Bots](GITHUB_APP_BOTS.md) for setup and rotation.

## Output

For SDK workers, the per-command output threshold is guidance: the first large
result is saved as a private redacted, digest-bound artifact, its persisted event
is bounded, and the same worker continues. An identical oversized result repeated
in that worker or the hard cumulative output ceiling stops the attempt. A
validation command with changed output may continue within the cumulative bound.
StudioOps sets Codex's native `tool_output_token_limit` to 2,000 tokens on SDK
and CLI workers. Codex applies this per-result limit to model context. The
runner separately preserves bounded, redacted command evidence and applies
the configured 250,000-character cumulative stop. Use the commit-bound code
index first, then inspect the specific symbol, source range or uncovered gap.
Save full validation output privately and return its status and a short excerpt.

Recovery evidence includes the output/read policy, retry settings, executable
selection and meaningful dependency source/status. SDK/CLI transport changes and
candidate bookkeeping alone do not establish a repair. Existing verified-recovery
requirements and durable attempt caps still apply.

Runner logs are written to:

```text
data/run-outputs/<run_id>.log
data/run-outputs/<run_id>.last-message.md
```

Before claiming work, the runner performs a bounded retention sweep when the
configured interval is due or either the state database volume or workspace
volume is below its byte or percentage safety threshold. Cleanup reports keep
the configured thresholds, byte and percentage-point shortfalls, logical and
filesystem recovery evidence, and bounded exclusion reason counts. Under disk
pressure, safe old terminal workspaces are measured before the store issues a
size-verified deletion lease. Source repositories, active workspaces, candidate
artifacts, unknown workspace layouts, and paths outside the configured local
workspace root remain protected.

List runs:

```bash
node src/mission-control-cli.js runs
```

Read a run prompt:

```bash
node src/mission-control-cli.js run-prompt run_1
```

## Human Gate

The runner can create branches, validate work, commit, push, and open/update PRs when the task asks for that. It must not merge or deploy.

Systems-architect runs are read-only against product code. They inspect the repository and supplied assets, create/update StudioOps task records, and complete the durable architecture handoff described in [ARCHITECT.md](ARCHITECT.md).

Once reviewers and lead review pass, the task moves to `user_review`, or to `qa_review` when Trust Leads is enabled. The notifier then tells the human owner. Automation stops there: it does not merge or deploy. Production requires one explicit human release decision bound to the immutable candidate manifest, full commit SHA, target host, candidate or artifact SHA-256 digest, successful exact-commit health-check time, and tested rollback commit or procedure.

## Isolated Workspaces

By default, runner jobs execute in isolated per-run workspaces under:

```text
~/.codex/studioops/run-workspaces/
```

The runner prefers `git worktree` for a project branch. If the target branch is already checked out somewhere else, it falls back to an isolated local clone and points that clone's `origin` remote back to the real GitHub remote.

This lets multiple builders and reviewers run at the same time without sharing one mutable checkout.

Disable isolated workspaces only for debugging:

```bash
npm run runner -- --no-workspace
```

Use a custom workspace root:

```bash
npm run runner -- --workspace-root /path/to/mission-control-workspaces
```

The runner passes these environment variables to Codex:

- `MISSION_CONTROL_WORKSPACE_PATH`
- `MISSION_CONTROL_SOURCE_REPO_PATH`
- `MISSION_CONTROL_WORK_LANE`
- `MISSION_CONTROL_ROOT`
- `MISSION_CONTROL_CONFIG_ROOT`
- `MISSION_CONTROL_DATA_DIR`

The explicit state paths are important: a worker can execute inside any project workspace while still updating the one authoritative StudioOps database.

## Work Lanes

StudioOps assigns each run a lane:

- `backend`
- `frontend`
- `design`
- `devops`
- `product`
- `project-wide`

Tasks can set this explicitly:

```bash
node src/mission-control-cli.js update-task task_1 --lane frontend --work-area "public/**,src/styles/**"
```

If no lane is set, StudioOps infers one from task type, area, title, story, expected outcome, and reviewer role.

Dispatch and runner claim both enforce lane conflicts:

- backend and frontend can run at the same time for one project
- frontend and design conflict by default because they often share UI/CSS/assets
- devops and lead/project-wide work conflict with all lanes for the same project
- different repositories can run independently; project aliases targeting the
  same repository share overlap checks using the authoritative project remote
  and source path

Use explicit `--work-area` values to permit disjoint work in the same repository.
Overlapping or unknown scopes through repository aliases remain serialized.
