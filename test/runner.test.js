import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";
import { projectFromConfig } from "../src/config.js";
import {
  activeRunStaleReason,
  applyFailedRunToTask,
  branchReuseSafetyReason,
  boundedRunOutputEvent,
  captureRunOutputEvent,
  claimCurrentFailureAttempt,
  classifyRunFailureReason,
  claimRuns,
  cloneFallbackSource,
  completeRun,
  completeRunAfterExecution,
  failureEvidenceForRun,
  linkFreshRunThreadInState,
  observeRunOutput,
  automationPauseReason,
  performGitHubRemoteRecoveryProbe,
  planRunnableRuns,
  prePushValidationScript,
  readPrePushValidationAttestation,
  remediateStaleLinkedPrInState,
  preflightRun,
  prepareRunWorkspace,
  withExecutionImpactPlan,
  resolveProjectWorkflowMode,
  runGitHubRemoteRecoveryProbes,
  runWorkspaceCleanup,
  runQueuedRuns,
  runnerPrompt,
  sdkClientOptions,
  successfulHandoffFailure,
  stopHeldRunBeforeProviderStart,
} from "../src/runner.js";
import {
  claimPaidFailureAttempt,
  createFailureIncident,
  failureFingerprint,
} from "../src/failure-containment.js";
import { materializeLocalCandidate } from "../src/workspace.js";
import { claimRunWorkspaceCandidatesInState, eligibleRunWorkspaceSnapshotsInState, resumeBudgetPauseInState } from "../src/store.js";
import { createHermeticTestEnvironment } from "../scripts/test-environment.js";

const execFileAsync = promisify(execFile);

test("worker prompt starts with the code index and the SDK applies a native model output cap", () => {
  const project = { name: "Fixture project", repoPath: "/fixture/repo" };
  const run = {
    id: "fixture_run",
    taskId: "fixture_task",
    role: "builder",
    repositoryContextPacket: "ADVISORY REPOSITORY CONTEXT\nFixture symbol at src/app.js:42",
  };
  const prompt = runnerPrompt(run, project);
  assert.ok(prompt.startsWith(run.repositoryContextPacket));
  assert.ok(prompt.indexOf("SCOPED CONTEXT PACKET") > run.repositoryContextPacket.length);
  assert.match(prompt, /one bounded search for that specific gap/);
  assert.match(prompt, /maximum|at most/);
  assert.deepEqual(sdkClientOptions({ codexBin: "/fixture/bin/codex" }).config, {
    tool_output_token_limit: 2_000,
  });
});

test("the default cumulative output guard allows 250,000 characters and stops at the next one", () => {
  const command = (output) => ({ type: "item.completed", item: { type: "command_execution", aggregated_output: output } });
  const state = {};
  assert.equal(observeRunOutput(command("x".repeat(250_000)), state).violation, null);
  assert.equal(observeRunOutput(command("a"), state).violation.code, "cumulative_command_output_budget_exceeded");
});

test("worker output guard warns once without ending the worker and retains the hard cumulative limit", () => {
  const event = (size) => ({
    type: "item.completed",
    item: { type: "command_execution", aggregated_output: "x".repeat(size) },
  });
  const oversized = observeRunOutput(event(12), { cumulativeCommandOutputChars: 0 }, {
    maxCommandOutputChars: 10,
    maxCumulativeCommandOutputChars: 30,
  });
  assert.equal(oversized.violation, null);
  assert.equal(oversized.warning.code, "command_output_budget_warning");
  assert.match(oversized.warning.message, /same worker continues/);
  const bounded = boundedRunOutputEvent(event(30), 20);
  assert.ok(bounded.item.aggregated_output.length <= 20);
  assert.match(bounded.item.aggregated_output, /StudioOps bounded/);

  const cumulative = { cumulativeCommandOutputChars: 0 };
  assert.equal(observeRunOutput(event(8), cumulative, {
    maxCommandOutputChars: 10,
    maxCumulativeCommandOutputChars: 15,
  }).violation, null);
  assert.equal(observeRunOutput(event(8), cumulative, {
    maxCommandOutputChars: 10,
    maxCumulativeCommandOutputChars: 15,
  }).violation.code, "cumulative_command_output_budget_exceeded");
});

test("worker output guard permits changed validation output but stops identical oversized rereads", () => {
  const state = {};
  const policy = { maxCommandOutputChars: 10, maxCumulativeCommandOutputChars: 100 };
  const event = (command, output) => ({ type: "item.completed", item: { type: "command_execution", command, aggregated_output: output } });
  assert.equal(observeRunOutput(event("validate private-file", "first-large-output"), state, policy).violation, null);
  const changedValidation = observeRunOutput(event("validate private-file", "changed-large-output"), state, policy);
  assert.equal(changedValidation.violation, null);
  assert.equal(changedValidation.warning.code, "command_output_budget_warning");
  assert.equal(state.cumulativeCommandOutputChars, "first-large-outputchanged-large-output".length);
  assert.doesNotMatch(JSON.stringify(state.oversizedReadIdentities), /private-file|large-output/);

  const otherState = {};
  observeRunOutput(event("cat a", "identical-large-output"), otherState, policy);
  assert.equal(observeRunOutput(event("sed b", "identical-large-output"), otherState, policy).violation.code,
    "repeated_command_output_budget_exceeded");
  assert.equal(observeRunOutput(event("sed c", "a-different-large-output"), otherState, policy).violation, null);
});

test("oversized output preserves redacted digest-bound evidence and bounds only the persisted event", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "studioops-output-evidence-"));
  try {
    const secret = "synthetic-private-token";
    const output = `${secret}\n${"x".repeat(100)}`;
    const event = { type: "item.completed", item: { type: "command_execution", command: "synthetic read", aggregated_output: output } };
    const result = await captureRunOutputEvent(event, {
      state: {},
      policy: { maxCommandOutputChars: 40, maxCumulativeCommandOutputChars: 200 },
      artifactRoot: root,
      projectKey: "synthetic",
      runId: "run_test",
      secrets: [secret],
    });
    assert.equal(result.violation, null);
    assert.equal(result.warning.code, "command_output_budget_warning");
    assert.ok(result.loggedEvent.item.aggregated_output.length <= 40);
    // SDK tool output is already delivered; this helper never mutates it or
    // claims that bounded persisted logs truncate the worker's model context.
    assert.equal(event.item.aggregated_output, output);
    const preserved = await readFile(result.discoveryArtifact.path, "utf8");
    assert.doesNotMatch(preserved, new RegExp(secret));
    assert.ok(preserved.includes("x".repeat(100)));
    assert.equal(result.discoveryArtifact.truncated, false);
    assert.match(result.discoveryArtifact.digest, /^sha256:[a-f0-9]{64}$/);
    assert.equal(result.discoveryArtifact.digest, `sha256:${createHash("sha256").update(preserved).digest("hex")}`);
    assert.equal((await lstat(result.discoveryArtifact.path)).mode & 0o777, 0o600);
    const repeated = await captureRunOutputEvent(event, {
      state: result.state,
      policy: { maxCommandOutputChars: 40, maxCumulativeCommandOutputChars: 1000 },
      artifactRoot: root,
      projectKey: "synthetic",
      runId: "run_test",
      secrets: [secret],
    });
    assert.equal(repeated.violation.code, "repeated_command_output_budget_exceeded");
    assert.equal(await readFile(repeated.discoveryArtifact.path, "utf8"), preserved);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("failure recovery evidence includes output retry executable and read policy without raw configuration", () => {
  const run = { ...builderRun(), provider: "codex-sdk", taskId: "task_subject", maxAttempts: 1, retryBackoffMs: 1000 };
  const state = { tasks: [{ id: run.taskId, dependsOnTaskIds: ["task_dep", "task_dep"] },
    { id: "task_dep", stateVersion: 1, status: "done", reviewSubjectSha: "a".repeat(40) }] };
  const options = { codexBin: "/private/synthetic/codex", outputGuard: { maxCommandOutputChars: 25_000, maxCumulativeCommandOutputChars: 160_000 } };
  const baseline = failureEvidenceForRun(run, state, options);
  assert.deepEqual(baseline.dependencies, [{ taskId: "task_dep", stateVersion: 0, status: "done" }]);
  assert.doesNotMatch(JSON.stringify(baseline), /private\/synthetic/);
  assert.deepEqual(failureEvidenceForRun({ ...run, provider: "codex-cli" }, state, options), baseline,
    "transport failover cannot establish changed executable or policy evidence");
  for (const changed of [
    { ...options, codexBin: "/private/synthetic/new-codex" },
    { ...options, outputGuard: { ...options.outputGuard, maxCommandOutputChars: 30_000 } },
    { ...options, maxAttempts: 2 },
    { ...options, retryBackoffMs: 2000 },
  ]) assert.notEqual(failureEvidenceForRun(run, state, changed).configurationDigest, baseline.configurationDigest);
  state.tasks[1].stateVersion = 999;
  assert.deepEqual(failureEvidenceForRun(run, state, options), baseline);
  Object.assign(state.tasks[1], {
    candidateId: "replacement_candidate",
    candidateCycle: 999,
    candidateManifestDigest: `sha256:${"c".repeat(64)}`,
    candidateIdentity: { candidateCycle: 999 },
  });
  assert.deepEqual(failureEvidenceForRun(run, state, options), baseline,
    "candidate bookkeeping cannot establish changed dependency source evidence");
  state.tasks[1].candidateIdentity.treeSha = "c".repeat(40);
  assert.notEqual(failureEvidenceForRun(run, state, options).policyDigest, baseline.policyDigest);
  delete state.tasks[1].candidateIdentity.treeSha;
  state.tasks[1].candidateIdentity.baseSha = "d".repeat(40);
  assert.notEqual(failureEvidenceForRun(run, state, options).policyDigest, baseline.policyDigest);
  delete state.tasks[1].candidateIdentity.baseSha;
  state.tasks[1].reviewSubjectSha = "b".repeat(40);
  assert.notEqual(failureEvidenceForRun(run, state, options).policyDigest, baseline.policyDigest);
  state.tasks[1].status = "blocked";
  assert.notDeepEqual(failureEvidenceForRun(run, state, options).dependencies, baseline.dependencies);
});

test("output guard failures remain recoverable and do not become owner configuration blocks", () => {
  assert.equal(automationPauseReason(
    "command_output_budget_exceeded",
    "A worker command exceeded the bounded output limit.",
  ), "");
  assert.equal(automationPauseReason(
    "sdk_error",
    "github_app_not_installed_on_repository",
  ), "github_app_not_installed_on_repository");
});

test("runner normalizes provider failures to bounded reason codes", () => {
  assert.equal(classifyRunFailureReason({}, "sdk_error", "network unavailable"), "provider_unavailable");
  assert.equal(classifyRunFailureReason({}, "validation_evidence_missing", ""), "validation_failed");
  assert.equal(classifyRunFailureReason({}, "unexpected", ""), "execution_failed");
  assert.notEqual(classifyRunFailureReason({}, "sdk_error", ""), "sdk_error");
});

test("runner atomically claims the shared failure generation immediately before provider launch", async () => {
  const run = builderRun({ provider: "codex-sdk", status: "running" });
  const incident = createFailureIncident({
    fingerprint: failureFingerprint({
      taskId: run.taskId,
      action: run.actionType,
      provider: "codex",
      reasonCode: "provider_unavailable",
    }),
    now: "2026-07-18T00:00:00.000Z",
  });
  let persisted = null;
  const claim = await claimCurrentFailureAttempt(run, {
    state: { tasks: [{ id: run.taskId }], projects: [], runs: [run] },
    failureIncidents: [incident],
    claimFailureAttempt: async (authority) => claimPaidFailureAttempt(incident, {
      ...authority,
      evidence: incident.evidence,
      now: "2026-07-18T00:01:00.000Z",
    }),
    persistFailureClaim: async (_run, result) => { persisted = result; },
  });
  assert.equal(claim.admitted, true);
  assert.equal(claim.incident.paidAttempts, 1);
  assert.equal(persisted.incident.provider, "codex");
});

test("runner denies a third SDK or CLI launch from the same failure generation", async () => {
  const run = builderRun({ provider: "codex-cli", status: "running" });
  const base = createFailureIncident({
    fingerprint: failureFingerprint({
      taskId: run.taskId,
      action: run.actionType,
      provider: "codex",
      reasonCode: "provider_unavailable",
    }),
    now: "2026-07-18T00:00:00.000Z",
  });
  const first = claimPaidFailureAttempt(base, { evidence: base.evidence, now: "2026-07-18T00:01:00.000Z" }).incident;
  const second = claimPaidFailureAttempt(first, { evidence: first.evidence, now: "2026-07-18T00:02:00.000Z" }).incident;
  let denied = null;
  const claim = await claimCurrentFailureAttempt(run, {
    state: { tasks: [{ id: run.taskId }], projects: [], runs: [run] },
    failureIncidents: [second],
    claimFailureAttempt: async (authority) => claimPaidFailureAttempt(second, {
      ...authority,
      evidence: second.evidence,
      now: "2026-07-18T00:03:00.000Z",
    }),
    denyPaidFailureAttempt: async (_run, result) => { denied = result; },
  });
  assert.equal(claim.admitted, false);
  assert.equal(claim.reason, "attempt_budget_exhausted");
  assert.equal(claim.incident.state, "open");
  assert.equal(denied.incident.paidAttempts, 2);
});

test("pre-push validation is local, bounded, and cached by exact SHA plus run context", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "studioops-prepush-"));
  const repo = path.join(root, "repo");
  const hook = path.join(root, "pre-push");
  const counter = path.join(root, "counter.txt");
  await mkdir(repo);
  await execFileAsync("git", ["init"], { cwd: repo });
  await execFileAsync("git", ["config", "user.email", "studioops@example.invalid"], { cwd: repo });
  await execFileAsync("git", ["config", "user.name", "StudioOps Test"], { cwd: repo });
  await writeFile(path.join(repo, "file.txt"), "ok\n");
  await execFileAsync("git", ["add", "file.txt"], { cwd: repo });
  await execFileAsync("git", ["commit", "-m", "fixture"], { cwd: repo });
  const passingRun = {
    id: "run_hook",
    projectId: "project_hook",
    project: {
      key: "hook",
      validationCommands: [`printf run >> ${JSON.stringify(counter)}`],
    },
  };
  await writeFile(hook, prePushValidationScript(passingRun, root));
  await chmod(hook, 0o700);
  await execFileAsync(hook, [], { cwd: repo });
  await execFileAsync(hook, [], { cwd: repo });
  assert.equal(await readFile(counter, "utf8"), "run");
  const attestation = await readPrePushValidationAttestation(passingRun, repo, root);
  assert.equal(attestation.outcome, "passed");
  assert.match(attestation.digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal((await lstat(attestation.path)).mode & 0o777, 0o600);
  assert.equal(attestation.commandArtifacts.length, 1);
  assert.equal((await lstat(attestation.commandArtifacts[0].path)).mode & 0o777, 0o600);

  const changedContextRun = {
    ...passingRun,
    id: "run_hook_changed_context",
    impactPlan: {
      manifest: { digest: "sha256:changed-manifest" },
      selectedComponents: [{ id: "worker-execution" }],
      aggregateCommand: "npm run check",
    },
  };
  await writeFile(hook, prePushValidationScript(changedContextRun, root));
  await execFileAsync(hook, [], { cwd: repo });
  assert.equal(await readFile(counter, "utf8"), "runrun");
  const changedContextAttestation = await readPrePushValidationAttestation(changedContextRun, repo, root);
  assert.notEqual(changedContextAttestation.path, attestation.path);
  assert.equal(changedContextAttestation.manifestDigest, "sha256:changed-manifest");

  await writeFile(hook, prePushValidationScript({
    id: "run_hook_fail",
    projectId: "project_hook_fail",
    project: { key: "hook-fail", validationCommands: ["printf failure-line; exit 7"] },
  }, root));
  await assert.rejects(
    execFileAsync(hook, [], { cwd: repo }),
    (error) => error.code === 1 && /failure-line/.test(error.stderr),
  );
  await rm(root, { recursive: true, force: true });
});

test("authoritative provider usage blocks automatic retry when a run exceeds its token budget", async () => {
  const state = {
    projects: [{ id: "project_budget", key: "budget", workflowMode: "local" }],
    tasks: [{
      id: "task_budget",
      projectId: "project_budget",
      title: "Bounded run",
      status: "in_progress",
      assignedAgentRole: "builder",
    }],
    runs: [{
      id: "run_budget",
      taskId: "task_budget",
      projectId: "project_budget",
      group: "builder",
      role: "builder",
      actionType: "start_builder",
      status: "running",
      tokenBudget: 100,
      costBudget: 2,
      costTelemetry: { estimatedCredits: 1, tokenBudget: 100 },
    }],
    reviews: [], comments: [], events: [],
  };
  const run = await completeRun("run_budget", {
    state,
    status: "completed",
    usage: {
      input_tokens: 80,
      cached_input_tokens: 0,
      output_tokens: 30,
      reasoning_output_tokens: 10,
      actual_credits: 1.25,
    },
  });
  assert.equal(run.status, "failed");
  assert.equal(run.exitCode, "effective_token_budget_exceeded");
  assert.equal(run.costTelemetry.actualTokens, 110);
  assert.equal(run.costTelemetry.actualCredits, 1.25);
  assert.equal(state.tasks[0].status, "blocked");
  assert.equal(state.tasks[0].automationBlocker.type, "budget");
  assert.equal(state.tasks[0].retryNotBefore, "");
});

test("over-budget GitHub builder completion preserves the exact review handoff and pauses continuation", async () => {
  const subjectSha = "a".repeat(40);
  const state = {
    projects: [{ id: "project_budget_builder", workflowMode: "github" }],
    tasks: [{ id: "task_budget_builder", projectId: "project_budget_builder", status: "in_progress", branchName: "codex/task-budget-builder", prUrl: "https://github.com/example/repo/pull/1", reviewSubjectSha: subjectSha, reviewSubjectCycle: 1 }],
    runs: [{ id: "run_budget_builder", taskId: "task_budget_builder", projectId: "project_budget_builder", group: "builder", role: "builder", actionType: "start_builder", status: "running", workflowMode: "github", tokenBudget: 100 }],
    reviews: [], comments: [], events: [],
  };

  const run = await completeRun("run_budget_builder", {
    state, status: "completed",
    usage: { input_tokens: 90, cached_input_tokens: 0, output_tokens: 30, actual_credits: 2 },
  });

  assert.equal(run.status, "completed");
  assert.equal(run.completionDisposition, "completed_over_budget");
  assert.equal(run.exitCode, "effective_token_budget_exceeded");
  assert.equal(state.tasks[0].status, "builder_review");
  assert.equal(state.tasks[0].reviewSubjectSha, subjectSha);
  assert.equal(state.tasks[0].budgetTelemetry.disposition, "handoff_preserved");
  assert.equal(state.tasks[0].budgetPause.resumeStatus, "builder_review");
});

test("over-budget completed architecture handoff preserves the governed graph", async () => {
  const state = {
    projects: [{ id: "project_budget_arch", workflowMode: "local" }],
    tasks: [{ id: "task_budget_arch", projectId: "project_budget_arch", status: "architecture_ready", architectureRequired: true, architectureStatus: "completed", architectureDecisionTaskIds: ["task_budget_child"] }, {
      id: "task_budget_child", projectId: "project_budget_arch", parentTaskId: "task_budget_arch", architectureParentTaskId: "task_budget_arch", architectureRequired: true, architectureStatus: "inherited", description: "Implement the governed architecture slice.", userStory: "As an owner, I need the architecture slice implemented.", expectedOutcome: "The governed implementation is ready for builder work.", acceptanceCriteria: ["The implementation is validated."], lane: "backend", workAreas: ["src/runner.js"], dependsOnTaskIds: [],
    }],
    runs: [{ id: "run_budget_arch", taskId: "task_budget_arch", projectId: "project_budget_arch", group: "architect", role: "systems-architect", actionType: "start_architecture", status: "running", tokenBudget: 100 }],
    reviews: [], comments: [], events: [],
  };

  const run = await completeRun("run_budget_arch", {
    state, status: "completed", usage: { input_tokens: 101, output_tokens: 1 },
  });

  assert.equal(run.status, "completed");
  assert.equal(run.completionDisposition, "completed_over_budget");
  assert.equal(state.tasks[0].architectureStatus, "completed");
  assert.deepEqual(state.tasks[0].architectureDecisionTaskIds, ["task_budget_child"]);
  assert.equal(state.tasks[0].budgetTelemetry.continuationStopped, true);
  assert.equal(state.tasks[1].budgetPause.runId, "run_budget_arch");
});

test("runner does not launch queued work for a task paused after preserving an over-budget handoff", () => {
  const state = {
    projects: [{ id: "project_budget_pause" }],
    tasks: [{ id: "task_budget_pause", projectId: "project_budget_pause", status: "builder_review", budgetPause: { runId: "run_old" } }],
    runs: [{ id: "run_next", taskId: "task_budget_pause", projectId: "project_budget_pause", group: "reviewer", status: "queued" }],
  };
  const report = planRunnableRuns(state, { limit: 1 });
  assert.deepEqual(report.runnable, []);
  assert.equal(report.skipped[0].reason, "budget_pause");
});

test("runner rechecks budget pause after preflight before claiming a queued run", async () => {
  const state = {
    projects: [{ id: "project_budget_pause", workflowMode: "local" }],
    tasks: [{
      id: "task_budget_pause",
      projectId: "project_budget_pause",
      status: "queued",
      assignedAgentRole: "builder",
    }],
    runs: [{
      id: "run_next",
      taskId: "task_budget_pause",
      projectId: "project_budget_pause",
      group: "builder",
      role: "builder",
      actionType: "start_builder",
      status: "queued",
    }],
    comments: [],
    events: [],
  };

  const claimed = await claimRuns({
    state,
    limit: 1,
    preflightRun: async () => {
      state.tasks[0].budgetPause = { runId: "run_preserved", resumeStatus: "queued" };
      return { ok: true, workflowMode: "local", baseRef: "HEAD", baseCommit: "test-commit" };
    },
  });

  assert.deepEqual(claimed, []);
  assert.equal(state.runs[0].status, "queued");
  assert.equal(planRunnableRuns(state, { limit: 1 }).skipped[0].reason, "budget_pause");
});

test("owner can resume a preserved budget handoff with compare-and-set evidence", () => {
  const state = {
    projects: [{ id: "project_budget_pause" }],
    tasks: [{
      id: "task_budget_pause",
      projectId: "project_budget_pause",
      title: "Preserved task",
      status: "queued",
      stateVersion: 1,
      budgetPause: { runId: "run_old", resumeStatus: "queued" },
    }],
    runs: [{ id: "run_next", taskId: "task_budget_pause", projectId: "project_budget_pause", group: "builder", status: "queued" }],
    comments: [], reviews: [], events: [], candidates: [], qaBundles: [],
  };
  assert.throws(
    () => resumeBudgetPauseInState(state, { task: "task_budget_pause", expectedRunId: "run_wrong" }),
    /preserved run changed/,
  );
  const task = resumeBudgetPauseInState(state, {
    task: "task_budget_pause",
    expectedRunId: "run_old",
    reason: "Owner verified the preserved handoff.",
    now: "2026-09-03T13:00:00.000Z",
  });
  assert.equal(task.budgetPause, undefined);
  assert.equal(task.automationAttemptEpoch, 1);
  assert.equal(task.stateVersion, 1);
  assert.equal(state.events.at(-1).type, "budget_pause_resumed");
  assert.equal(planRunnableRuns(state, { limit: 1 }).runnable[0].id, "run_next");
});

async function git(repoPath, args) {
  const result = await execFileAsync("git", args, { cwd: repoPath });
  return String(result.stdout || "").trim();
}

async function createRepository(root, options = {}) {
  const repoPath = path.join(root, options.name || "repo");
  await mkdir(repoPath, { recursive: true });
  await git(repoPath, ["init"]);
  await git(repoPath, ["checkout", "-b", options.defaultBranch || "main"]);
  await git(repoPath, ["config", "user.name", "StudioOps Test"]);
  await git(repoPath, ["config", "user.email", "studioops@example.invalid"]);
  if (options.commit !== false) {
    await writeFile(path.join(repoPath, "README.md"), "test\n", "utf8");
    await git(repoPath, ["add", "README.md"]);
    await git(repoPath, ["commit", "-m", "Initial commit"]);
  }
  return repoPath;
}

test("GitHub execution context binds the prepared checkout even when preflight has no base SHA", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "studioops-execution-binding-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  const repoPath = await createRepository(root);
  const sha = await git(repoPath, ["rev-parse", "HEAD"]);
  const run = {group:"builder",workflowMode:"github",preflightBaseCommit:"",project:{key:"demo",repoPath},task:{title:"Read the code map"},fileScope:["README.md"]};
  const result = await withExecutionImpactPlan(run);
  assert.equal(result.executionCommitSha, sha);
  assert.equal(result.impactPlan.sourceCommit, sha);
  assert.equal(result.preflightBaseCommit, "", "advisory snapshot does not invent preflight authority");
  await assert.rejects(withExecutionImpactPlan({...run, group:"reviewer",reviewSubjectSha:"f".repeat(40)}), /does not match the review candidate/);
});

test("run completion retains sanitized repository context and excludes source packets", async () => {
  const state = fixtureState();
  const run = state.runs[0];
  run.status = "running";
  const executionRun = {...run, executionCommitSha:"a".repeat(40),repositoryContext:{status:"partial",commitSha:"a".repeat(40),cacheHit:true,resultCount:12,bytes:8000,packet:"PRIVATE_SOURCE",reason:"PRIVATE_REASON"}};
  const completed = await completeRunAfterExecution(run, {state,status:"failed",exitCode:"test_failure"}, executionRun);
  assert.equal(completed.repositoryContext.status,"partial");
  assert.equal(completed.repositoryContext.cacheHit,true);
  assert.equal(completed.executionCommitSha,"a".repeat(40));
  assert.doesNotMatch(JSON.stringify(completed.repositoryContext), /PRIVATE/);
});

function fixtureState(taskPatch = {}, runPatch = {}) {
  return {
    projects: [
      {
        id: "project_1",
        key: "demo",
        name: "Demo",
        repoPath: "/tmp/demo",
      },
    ],
    tasks: [
      {
        id: "task_1",
        projectId: "project_1",
        title: "QA integration task",
        status: "qa_review",
        integrationStatus: "ready",
        assignedAgentRole: "owner",
        ...taskPatch,
      },
    ],
    runs: [
      {
        id: "run_1",
        taskId: "task_1",
        projectId: "project_1",
        actionType: "qa_integration_blocked",
        group: "builder",
        role: "builder",
        status: "queued",
        integrationStatus: "conflict",
        ...runPatch,
      },
    ],
    comments: [],
    events: [],
  };
}

function builderRun(patch = {}) {
  return {
    id: "run_1",
    taskId: "task_1",
    projectId: "project_1",
    actionType: "start_builder",
    group: "builder",
    role: "builder",
    branchName: "codex/demo-task",
    prUrl: "https://github.com/example/repo/pull/12",
    ...patch,
  };
}

test("an SDK continuation launches once without reopening the inherited chat", async () => {
  const isolated = await createHermeticTestEnvironment();
  try {
    const repoPath = await createRepository(isolated.testRoot);
    const baseCommit = await git(repoPath, ["rev-parse", "HEAD"]);
    const origin = path.join(isolated.testRoot, "origin.git");
    await git(repoPath, ["clone", "--bare", repoPath, origin]);
    await git(repoPath, ["remote", "add", "origin", origin]);
    const stub = fileURLToPath(new URL("./fixtures/codex-fresh-thread", import.meta.url));
    const state = fixtureState({ status: "in_progress", assignedAgentRole: "builder", assignedThreadId: "older-chat", integrationStatus: "" });
    Object.assign(state.projects[0], { repoPath, workflowMode: "github" });
    state.runs = [builderRun({
      status: "queued", provider: "codex-sdk", workflowMode: "github", prUrl: "",
      threadId: "older-chat", prompt: "Continue from the saved task evidence.",
    })];
    const result = await execFileAsync(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { readFile } from "node:fs/promises";
      import { mutateState, readState } from ${JSON.stringify(new URL("../src/store.js", import.meta.url).href)};
      import { claimRuns, failureEvidenceForRun, runClaimedRun } from ${JSON.stringify(new URL("../src/runner.js", import.meta.url).href)};
      import { claimFailureContainmentPaidAttempt, readFailureIncidents } from ${JSON.stringify(new URL("../src/state-database.js", import.meta.url).href)};
      const fixture = ${JSON.stringify(state)};
      await mutateState(state => Object.assign(state, fixture));
      // Use the production claim and runner with an already verified local Git fixture.
      const admission = { creditPolicy: { enabled: false }, preflightRun: async () => ({
        ok: true, workflowMode: "github", gitAuthStrategy: "inherited-ssh", originUrl: ${JSON.stringify(origin)},
        baseRef: "origin/main", baseCommit: ${JSON.stringify(baseCommit)},
      }) };
      const [claimed] = await claimRuns(admission);
      assert.equal(claimed.previousThreadId, "older-chat");
      assert.equal(claimed.threadId, "");
      const execution = {
        codexBin: ${JSON.stringify(stub)}, workspaces: false,
        workspaceRoot: ${JSON.stringify(path.join(isolated.testRoot, "runner-workspaces"))},
        networkAccessEnabled: false,
      };
      const run = await runClaimedRun(claimed, execution);
      assert.equal(run.status, "failed");
      assert.match(run.notes, /fixture turn ended after linking/);
      const after = await readState();
      assert.equal(after.runs[0].threadId, "new-fixture-chat");
      assert.equal(after.runs[0].previousThreadId, "older-chat");
      assert.equal(after.tasks[0].assignedThreadId, "older-chat");
      assert.equal(after.runs[0].workspaceStrategy, "worktree");
      assert.notEqual(after.runs[0].workspacePath, fixture.projects[0].repoPath);
      assert.equal(after.events.filter(event => event.type === "run_thread_linked").length, 1);
      const argvPath = process.env.STUDIOOPS_DATA_DIR + "/sdk-exec-argv";
      const firstLaunch = await readFile(argvPath, "utf8");
      const args = firstLaunch.split("\\n");
      assert.equal(args.filter(arg => arg === "exec").length, 1);
      assert.ok(!args.includes("resume") && !args.includes("older-chat"));

      // A legacy queued record is still bound by the earlier exhausted incident.
      // Switching chats or discovering the new executable must not replenish it.
      const blockedTask = { ...fixture.tasks[0], id: "task_2", title: "Exhausted continuation" };
      const blocked = { ...fixture.runs[0], id: "run_2", taskId: blockedTask.id, branchName: "codex/exhausted-continuation" };
      await mutateState(state => { state.tasks.push(blockedTask); state.runs.push(blocked); });
      const exhausted = {
        taskId: blocked.taskId, action: "continue_review", provider: "codex-sdk", reasonCode: "provider_unavailable",
        evidence: failureEvidenceForRun(blocked, await readState(), { codexBin: "/synthetic/previous/codex" }),
      };
      assert.equal((await claimFailureContainmentPaidAttempt(exhausted)).admitted, true);
      assert.equal((await claimFailureContainmentPaidAttempt(exhausted)).admitted, true);
      const historical = await readFailureIncidents({ taskId: blocked.taskId });
      const [blockedClaim] = await claimRuns(admission);
      assert.equal(blockedClaim.previousThreadId, "older-chat");
      const denied = await runClaimedRun(blockedClaim, execution);
      assert.equal(denied.status, "cancelled");
      assert.equal(denied.failureAttemptDenial.reason, "attempt_budget_exhausted");
      const retained = await readFailureIncidents({ taskId: blocked.taskId });
      assert.equal(retained.length, historical.length);
      assert.equal(retained[0].incidentId, historical[0].incidentId);
      assert.equal(retained[0].generation, historical[0].generation);
      assert.equal(retained[0].paidAttempts, 2);
      assert.equal(await readFile(argvPath, "utf8"), firstLaunch);
      console.log("fresh SDK execution verified");
    `], { env: isolated.env, timeout: 45000 });
    assert.match(result.stdout, /fresh SDK execution verified/);
    assert.equal(await git(repoPath, ["status", "--porcelain"]), "");
    assert.equal(await git(repoPath, ["rev-parse", "HEAD"]), baseCommit);
  } finally {
    await isolated.cleanup();
  }
});

test("a stale thread event cannot overwrite a newer run or an independently changed review link", () => {
  const sha = "a".repeat(40);
  const state = fixtureState({ reviewSubjectSha: sha, reviewSubjectCycle: 2, reviewCycle: 1,
    reviewerThreadId: "operator-later-chat", reviewerThreadIds: { "lead-reviewer": "operator-later-chat" } }, {
    startedAt: "2026-12-04T13:00:00.000Z", status: "running", group: "reviewer", role: "lead-reviewer",
    reviewSubjectSha: sha, candidateCycle: 2, threadId: "", previousThreadId: "old-role-chat",
  });
  const claimed = { ...state.runs[0] };
  assert.throws(() => linkFreshRunThreadInState(state, claimed, "old-role-chat"), /independent chat/);
  linkFreshRunThreadInState(state, claimed, "fresh-role-chat");
  assert.equal(state.runs[0].threadId, "fresh-role-chat");
  assert.equal(state.tasks[0].reviewerThreadId, "operator-later-chat");
  assert.equal(state.tasks[0].reviewerThreadIds[claimed.role], "operator-later-chat");
  assert.throws(() => linkFreshRunThreadInState(state, claimed, "unexpected-chat"), /different chat binding/);
  state.tasks[0].reviewSubjectSha = "b".repeat(40);
  assert.throws(() => linkFreshRunThreadInState(state, claimed, "fresh-role-chat"), /running task or review candidate changed/);
  state.tasks[0].reviewSubjectSha = sha;
  state.runs[0].status = "completed";
  assert.throws(() => linkFreshRunThreadInState(state, claimed, "fresh-role-chat"), /running task or review candidate changed/);
  assert.equal(state.events.filter(event => event.type === "run_thread_linked").length, 1);
});

test("stale QA remediation runs are skipped before runner launch", () => {
  const report = planRunnableRuns(fixtureState(), { limit: 1 });

  assert.equal(report.runnable.length, 0);
  assert.equal(report.skipped.length, 1);
  assert.equal(report.skipped[0].reason, "stale_run:qa_integration_status_changed:ready");
});

test("current QA remediation runs remain runnable", () => {
  const report = planRunnableRuns(fixtureState({
    integrationStatus: "conflict",
    assignedAgentRole: "builder",
  }), { limit: 1 });

  assert.equal(report.runnable.length, 1);
  assert.equal(report.runnable[0].id, "run_1");
  assert.equal(report.skipped.length, 0);
});

test("active builder runs created by dispatch remain runnable after task status moves to in progress", () => {
  const report = planRunnableRuns(fixtureState(
    {
      status: "in_progress",
      integrationStatus: "",
      assignedAgentRole: "builder",
    },
    {
      actionType: "start_builder",
      integrationStatus: "",
    },
  ), { limit: 1 });

  assert.equal(report.runnable.length, 1);
  assert.equal(report.runnable[0].id, "run_1");
  assert.equal(report.skipped.length, 0);
});

test("runner starts queued same-project builders with explicit disjoint scopes", () => {
  const state = fixtureState(
    {
      id: "task_a",
      status: "queued",
      integrationStatus: "",
      assignedAgentRole: "builder",
      lane: "backend",
      workAreas: ["src/lifecycle/**"],
    },
    {
      id: "run_a",
      taskId: "task_a",
      actionType: "start_builder",
      status: "queued",
      integrationStatus: "",
      lane: "backend",
      fileScope: ["src/lifecycle/**"],
      fileScopeExplicit: true,
    },
  );
  state.tasks.push({
    id: "task_b",
    projectId: "project_1",
    title: "Retention",
    status: "queued",
    assignedAgentRole: "builder",
    lane: "backend",
    workAreas: ["src/retention/**"],
  });
  state.runs.push({
    ...state.runs[0],
    id: "run_b",
    taskId: "task_b",
    fileScope: ["src/retention/**"],
  });

  const report = planRunnableRuns(state, { limit: 2 });

  assert.deepEqual(report.runnable.map((run) => run.id), ["run_a", "run_b"]);
  assert.equal(report.skipped.length, 0);
});

test("runner serializes queued builders whose explicit scopes overlap", () => {
  const state = fixtureState(
    {
      id: "task_a",
      status: "queued",
      integrationStatus: "",
      assignedAgentRole: "builder",
      lane: "backend",
      workAreas: ["src/shared/**"],
    },
    {
      id: "run_a",
      taskId: "task_a",
      actionType: "start_builder",
      status: "queued",
      integrationStatus: "",
      lane: "backend",
      fileScope: ["src/shared/**"],
      fileScopeExplicit: true,
    },
  );
  state.tasks.push({
    id: "task_b",
    projectId: "project_1",
    title: "Shared child",
    status: "queued",
    assignedAgentRole: "builder",
    lane: "backend",
    workAreas: ["src/shared/child.js"],
  });
  state.runs.push({
    ...state.runs[0],
    id: "run_b",
    taskId: "task_b",
    fileScope: ["src/shared/child.js"],
  });

  const report = planRunnableRuns(state, { limit: 2 });

  assert.deepEqual(report.runnable.map((run) => run.id), ["run_a"]);
  assert.equal(report.skipped[0].reason, "lane_conflict:task_a");
});

test("runner uses authoritative repository identity across project aliases for active and queued conflicts", () => {
  const state = fixtureState({
    id: "task_a", status: "in_progress", integrationStatus: "", assignedAgentRole: "builder", lane: "backend", workAreas: ["src/shared/**"],
  }, {
    id: "run_a", taskId: "task_a", actionType: "start_builder", status: "running", integrationStatus: "",
    lane: "backend", fileScope: ["src/shared/**"], fileScopeExplicit: true,
  });
  state.projects[0].repoUrl = "git@github.com:example/shared.git";
  state.projects.push({ id: "project_alias", key: "alias", repoPath: "/tmp/separate-checkout", repoUrl: "https://github.com/example/shared" });
  state.tasks.push({ id: "task_b", projectId: "project_alias", status: "queued", assignedAgentRole: "builder", lane: "backend", workAreas: ["src/shared/child.js"] });
  state.runs.push({ ...state.runs[0], id: "run_b", taskId: "task_b", projectId: "project_alias", status: "queued", fileScope: ["src/shared/child.js"],
    // Run snapshots cannot substitute an unrelated identity for the project.
    repositoryUrl: "https://github.com/example/unrelated" });
  assert.deepEqual(planRunnableRuns(state, { limit: 2 }).runnable, []);
  state.runs[0].status = "queued";
  state.tasks[0].status = "queued";
  assert.deepEqual(planRunnableRuns(state, { limit: 2 }).runnable.map((run) => run.id), ["run_a"]);
  state.runs[1].fileScope = ["src/independent/**"];
  state.tasks[1].workAreas = ["src/independent/**"];
  assert.deepEqual(planRunnableRuns(state, { limit: 2 }).runnable.map((run) => run.id), ["run_a", "run_b"]);
  state.runs[1].fileScope = ["src/shared/child.js"];
  state.tasks[1].workAreas = ["src/shared/child.js"];
  state.projects[1].repoUrl = "https://github.com/example/another";
  assert.deepEqual(planRunnableRuns(state, { limit: 2 }).runnable.map((run) => run.id), ["run_a", "run_b"]);
});

test("runner claim is the transition from queued to in progress", async () => {
  const state = fixtureState(
    {
      status: "queued",
      integrationStatus: "",
      assignedAgentRole: "builder",
    },
    {
      actionType: "start_builder",
      integrationStatus: "",
    },
  );

  const claimed = await claimRuns({
    state,
    limit: 1,
    preflightRun: async () => ({
      ok: true,
      workflowMode: "local",
      originUrl: "",
      baseRef: "HEAD",
      baseCommit: "test-commit",
    }),
  });

  assert.equal(claimed.length, 1);
  assert.equal(state.runs[0].status, "running");
  assert.equal(state.tasks[0].status, "in_progress");
});

test("an SDK infrastructure error fails over to codex-cli without waiting for owner repair", () => {
  const task = {
    id: "task_1",
    status: "in_progress",
    assignedAgentRole: "builder",
    automationAttemptEpoch: 0,
  };
  const run = {
    id: "run_1",
    actionType: "start_builder",
    group: "builder",
    role: "builder",
    provider: "codex-sdk",
    attempt: 1,
    maxAttempts: 2,
  };
  const now = "2026-07-21T12:00:00.000Z";

  const result = applyFailedRunToTask(task, run, "sdk_error", now);

  assert.equal(result.failedOver, true);
  assert.equal(task.preferredRunnerProvider, "codex-cli");
  assert.equal(task.status, "queued");
  assert.equal(task.automationAttemptEpoch, 1);
  assert.equal(task.automationFailover.from, "codex-sdk");
  assert.equal(task.automationFailover.to, "codex-cli");
  assert.ok(Date.parse(task.retryNotBefore) > Date.parse(now));
});

test("runner does not plan or claim runs while self-update lease is active", async () => {
  const state = fixtureState(
    {
      status: "in_progress",
      integrationStatus: "",
      assignedAgentRole: "builder",
    },
    {
      actionType: "start_builder",
      integrationStatus: "",
    },
  );
  state.meta = {
    selfUpdateLease: {
      id: "lease_1",
      startedAt: "2026-07-17T21:00:00.000Z",
      expiresAt: "2026-07-17T21:10:00.000Z",
      repoPath: "/tmp/mission-control",
      branch: "main",
      remoteRef: "origin/main",
    },
  };

  const report = planRunnableRuns(state, { limit: 1, nowMs: Date.parse("2026-07-17T21:01:00.000Z") });

  assert.equal(report.runnable.length, 0);
  assert.equal(report.skipped.length, 1);
  assert.equal(report.skipped[0].reason, "self_update_in_progress:lease_1");

  const claimed = await claimRuns({ state, limit: 1, nowMs: Date.parse("2026-07-17T21:01:00.000Z") });

  assert.deepEqual(claimed, []);
  assert.equal(state.runs[0].status, "queued");
});

test("runner does not plan or claim runs while the operator pause is active", async () => {
  const state = fixtureState(
    {
      status: "in_progress",
      integrationStatus: "",
      assignedAgentRole: "builder",
    },
    {
      actionType: "start_builder",
      integrationStatus: "",
    },
  );
  state.meta = {
    operatorPause: {
      active: true,
      reason: "Incident recovery",
    },
  };

  const report = planRunnableRuns(state, { limit: 1 });
  const claimed = await claimRuns({ state, limit: 1 });

  assert.equal(report.runnable.length, 0);
  assert.equal(report.skipped[0].reason, "operator_pause");
  assert.deepEqual(claimed, []);
  assert.equal(state.runs[0].status, "queued");
});

test("runner cancels queued work whose task circuit is open", async () => {
  const state = fixtureState(
    {
      status: "blocked",
      integrationStatus: "",
      automationCircuit: { state: "open" },
    },
    {
      actionType: "start_builder",
      integrationStatus: "",
    },
  );

  const claimed = await claimRuns({ state, limit: 1 });

  assert.deepEqual(claimed, []);
  assert.equal(state.runs[0].status, "cancelled");
  assert.equal(state.runs[0].exitCode, "task_circuit_open");
});

test("builder runs may continue writing to open linked PR branches", () => {
  assert.equal(branchReuseSafetyReason(builderRun(), {
    state: "OPEN",
    headRefName: "codex/demo-task",
    url: "https://github.com/example/repo/pull/12",
  }), "");
});

test("builder runs refuse to reuse merged linked PR branches", () => {
  const reason = branchReuseSafetyReason(builderRun(), {
    state: "MERGED",
    mergedAt: "2026-07-17T15:00:00Z",
    headRefName: "codex/demo-task",
    url: "https://github.com/example/repo/pull/12",
  });

  assert.ok(reason.includes("Refusing to reuse codex/demo-task"));
  assert.match(reason, /merged at 2026-07-17T15:00:00Z/);
});

test("builder runs refuse to reuse closed linked PR branches", () => {
  const reason = branchReuseSafetyReason(builderRun(), {
    state: "CLOSED",
    headRefName: "codex/demo-task",
    url: "https://github.com/example/repo/pull/12",
  });

  assert.match(reason, /closed/);
});

test("stale linked PR remediation atomically clears exact candidate and reviewer bindings", () => {
  const run = builderRun({
    status: "running",
    reviewSubjectSha: "a".repeat(40),
    candidateCycle: 2,
  });
  const state = {
    tasks: [{
      id: run.taskId,
      projectId: run.projectId,
      status: "needs_changes",
      branchName: run.branchName,
      prUrl: run.prUrl,
      reviewCycle: 2,
      reviewSubjectCycle: 2,
      reviewSubjectSha: "a".repeat(40),
      candidateId: "",
      qaBundleId: "",
      reviewerThreadId: "thread_old",
      reviewerThreadIds: { backend: "thread_backend" },
      candidateIdentity: { commitSha: "a".repeat(40), branch: run.branchName, candidateCycle: 2 },
    }],
    runs: [run],
    reviews: [{ id: "review_old", taskId: run.taskId, subjectSha: "a".repeat(40), outcome: "changes_requested" }],
    candidates: [],
    events: [],
  };

  remediateStaleLinkedPrInState(state, run, {
    expectedPrUrl: run.prUrl,
    expectedBranch: run.branchName,
    newBranch: "codex/demo-task-r1",
    branchGeneration: 1,
    defaultBranch: "main",
    baseSha: "b".repeat(40),
    prState: "merged",
    observationSource: "github_metadata",
    now: "2026-07-18T00:00:00.000Z",
  });

  assert.equal(state.tasks[0].branchName, "codex/demo-task-r1");
  assert.equal(state.tasks[0].prUrl, "");
  assert.equal(state.tasks[0].candidateId, "");
  assert.equal(state.tasks[0].qaBundleId, "");
  assert.equal(state.tasks[0].reviewerThreadId, "");
  assert.deepEqual(state.tasks[0].reviewerThreadIds, {});
  assert.equal(state.tasks[0].remediationHandoff.status, "open");
  assert.equal(state.runs[0].preflightBaseCommit, "b".repeat(40));
  assert.equal(state.reviews[0].invalidation.reasonCode, "stale_pull_request");
  assert.equal(state.events[0].type, "stale_pull_request_remediated");
});

test("stale linked PR remediation fails closed when the task binding changed", () => {
  const run = builderRun({ status: "running" });
  const state = {
    tasks: [{ id: run.taskId, branchName: run.branchName, prUrl: "https://github.com/example/repo/pull/99" }],
    runs: [run], reviews: [], candidates: [], events: [],
  };
  assert.throws(() => remediateStaleLinkedPrInState(state, run, {
    expectedPrUrl: run.prUrl,
    expectedBranch: run.branchName,
    newBranch: "codex/demo-task-r1",
    defaultBranch: "main",
    baseSha: "b".repeat(40),
  }), /compare-and-set binding/);
});

test("reviewer runs are not blocked by closed PR branch reuse checks", () => {
  assert.equal(branchReuseSafetyReason(builderRun({
    actionType: "continue_review",
    group: "reviewer",
    role: "backend-reviewer",
  }), {
    state: "CLOSED",
    headRefName: "codex/demo-task",
    url: "https://github.com/example/repo/pull/12",
  }), "");
});

test("clone fallback prefers the repository origin over a local worktree source", () => {
  assert.equal(
    cloneFallbackSource("/tmp/local-worktree", "git@github.com:example/repo.git"),
    "git@github.com:example/repo.git",
  );
  assert.equal(cloneFallbackSource("/tmp/local-worktree", ""), "/tmp/local-worktree");
});

test("project workflow mode defaults to auto and only selects github for GitHub remotes", () => {
  assert.equal(projectFromConfig({ key: "demo", name: "Demo" }).workflowMode, "auto");
  assert.equal(resolveProjectWorkflowMode({ workflowMode: "auto" }, ""), "local");
  assert.equal(resolveProjectWorkflowMode({ workflowMode: "auto", repoUrl: "https://github.com/example/demo.git" }, ""), "github");
  assert.equal(resolveProjectWorkflowMode({ workflowMode: "auto" }, "git@github.com:example/demo.git"), "github");
  assert.equal(resolveProjectWorkflowMode({ workflowMode: "auto", repoUrl: "https://gitlab.com/example/demo.git" }, ""), "local");
  assert.equal(resolveProjectWorkflowMode({ workflowMode: "local", repoUrl: "https://github.com/example/demo.git" }, "git@github.com:example/demo.git"), "local");
});

test("local preflight never prepares GitHub auth and creates an isolated no-origin workspace", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "studioops-local-runner-"));
  try {
    const repoPath = await createRepository(root);
    let authCalls = 0;
    const run = {
      ...builderRun({ branchName: "codex/demo-local" }),
      project: { key: "demo", repoPath, repoUrl: "", workflowMode: "auto", defaultBranch: "main" },
    };
    const preflight = await preflightRun(run, {
      prepareGitHubAppAuth: async () => {
        authCalls += 1;
        throw new Error("Local preflight must not prepare GitHub credentials.");
      },
    });

    assert.equal(preflight.ok, true);
    assert.equal(preflight.workflowMode, "local");
    assert.equal(preflight.baseRef, "refs/heads/main");
    assert.equal(authCalls, 0);

    const workspaceRoot = path.join(root, "workspaces");
    const workspace = await prepareRunWorkspace({
      ...run,
      workflowMode: preflight.workflowMode,
      preflightBaseRef: preflight.baseRef,
      preflightBaseCommit: preflight.baseCommit,
    }, {
      workspaceRoot,
      persistRunWorkspace: async () => {},
    }, { write() {} });

    assert.equal(workspace.strategy, "local-clone");
    assert.equal(path.relative(workspaceRoot, workspace.workspacePath).startsWith(".."), false);
    assert.equal(await git(workspace.workspacePath, ["symbolic-ref", "--short", "HEAD"]), "codex/demo-local");
    assert.equal(await git(workspace.workspacePath, ["remote"]), "");
    assert.equal(await readFile(path.join(workspace.workspacePath, "README.md"), "utf8"), "test\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prepared GitHub workspaces enforce exact-SHA validation with or without the Git wrapper", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "studioops-git-hook-workspace-"));
  try {
    const repoPath = await createRepository(root);
    const remotePath = path.join(root, "remote.git");
    await mkdir(remotePath);
    await git(remotePath, ["init", "--bare"]);
    await git(repoPath, ["remote", "add", "origin", remotePath]);
    await git(repoPath, ["push", "--set-upstream", "origin", "main"]);

    const marker = path.join(root, "validation-ran.txt");
    const rejectValidation = path.join(root, "fail-validation");
    const run = {
      ...builderRun({
        id: "run_git_hook_workspace",
        branchName: "codex/demo-hook-workspace",
        prUrl: "",
      }),
      workflowMode: "github",
      project: {
        id: "project_1",
        key: "demo",
        repoPath,
        repoUrl: remotePath,
        workflowMode: "github",
        defaultBranch: "main",
        validationCommands: [`test ! -e ${JSON.stringify(rejectValidation)} && printf validated > ${JSON.stringify(marker)}`],
      },
    };
    const workspace = await prepareRunWorkspace(run, {
      workspaceRoot: path.join(root, "workspaces"),
      validationHookRoot: path.join(root, "runner's runtime"),
      persistRunWorkspace: async () => {},
    }, { write() {} });
    await writeFile(path.join(workspace.workspacePath, "candidate.txt"), "candidate\n", "utf8");
    await git(workspace.workspacePath, ["add", "candidate.txt"]);
    await git(workspace.workspacePath, ["commit", "-m", "Candidate"]);

    const childEnv = sdkClientOptions({
      workflowMode: "github",
      gitHooksPath: workspace.gitHooksPath,
      path: process.env.PATH,
    }).env;
    await execFileAsync("git", ["push", "--set-upstream", "origin", "HEAD"], {
      cwd: workspace.workspacePath,
      env: childEnv,
    });

    assert.equal(await readFile(marker, "utf8"), "validated");
    assert.equal(
      await git(repoPath, ["config", "--get", "core.hooksPath"]).catch(() => ""),
      "",
    );
    const attestation = await readPrePushValidationAttestation(
      run,
      workspace.workspacePath,
      path.join(root, "runner's runtime"),
    );
    assert.equal(attestation.outcome, "passed");

    await rm(marker);
    await writeFile(path.join(workspace.workspacePath, "candidate.txt"), "next candidate\n", "utf8");
    await git(workspace.workspacePath, ["add", "candidate.txt"]);
    await git(workspace.workspacePath, ["commit", "-m", "Next candidate"]);

    // Emulate a login shell that restores PATH and a Git that ignores
    // GIT_CONFIG_COUNT, while keeping command-scoped Git parameters intact.
    const fallbackEnv = sdkClientOptions({
      workflowMode: "github",
      gitHooksPath: workspace.gitHooksPath,
      path: process.env.PATH,
    }, {
      token: "fixture-only",
      role: "builder",
      app: { slug: "test-app" },
      repo: { owner: "fixture", name: "demo" },
      askpassPath: path.join(root, "unused-askpass"),
    }).env;
    fallbackEnv.PATH = process.env.PATH;
    delete fallbackEnv.GIT_CONFIG_COUNT;
    const gitOptions = {
      cwd: workspace.workspacePath,
      env: fallbackEnv,
    };
    const { stdout: credentialScope } = await execFileAsync("git", ["config", "--get", "credential.useHttpPath"], gitOptions);
    assert.equal(credentialScope.trim(), "true");

    const remoteRef = `refs/heads/${run.branchName}`;
    const originalRemote = await git(remotePath, ["rev-parse", remoteRef]);
    await writeFile(rejectValidation, "reject\n");
    await assert.rejects(
      execFileAsync("git", ["push", "origin", "HEAD"], gitOptions),
      (error) => error.stderr.includes("StudioOps blocked this push"),
    );
    assert.equal(await git(remotePath, ["rev-parse", remoteRef]), originalRemote);

    await rm(rejectValidation);
    await execFileAsync("git", ["push", "origin", "HEAD"], gitOptions);
    assert.equal(await git(remotePath, ["rev-parse", remoteRef]), await git(workspace.workspacePath, ["rev-parse", "HEAD"]));
    assert.equal(await readFile(marker, "utf8"), "validated");
    const nextAttestation = await readPrePushValidationAttestation(
      run,
      workspace.workspacePath,
      path.join(root, "runner's runtime"),
    );
    assert.equal(nextAttestation.outcome, "passed");
    assert.notEqual(attestation.path, nextAttestation.path);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("systems architect preflight validates the source checkout without GitHub credentials", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "studioops-architect-preflight-"));
  try {
    const repoPath = await createRepository(root);
    await git(repoPath, ["remote", "add", "origin", "https://github.com/example/demo.git"]);
    let authCalls = 0;
    const result = await preflightRun({
      id: "run_architect",
      group: "architect",
      role: "systems-architect",
      actionType: "start_architecture",
      project: {
        key: "demo",
        repoPath,
        repoUrl: "https://github.com/example/demo.git",
        workflowMode: "github",
        defaultBranch: "main",
      },
    }, {
      prepareGitHubAppAuth: async () => {
        authCalls += 1;
        throw new Error("Architect preflight must not prepare GitHub credentials.");
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.workflowMode, "local");
    assert.equal(result.originUrl, "https://github.com/example/demo.git");
    assert.equal(authCalls, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local reviewer preflight binds the artifact to the run SHA and candidate cycle", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "studioops-local-review-identity-"));
  try {
    const repoPath = await createRepository(root);
    await writeFile(path.join(repoPath, "candidate.txt"), "candidate\n", "utf8");
    await git(repoPath, ["add", "candidate.txt"]);
    await git(repoPath, ["commit", "-m", "Candidate"]);
    const identity = await materializeLocalCandidate({
      workspacePath: repoPath,
      root,
      branch: "codex/demo-task_1",
      taskId: "task_1",
      identity: { candidateCycle: 3 },
    });
    const run = {
      id: "run_review",
      taskId: "task_1",
      group: "reviewer",
      role: "backend-reviewer",
      actionType: "start_review",
      branchName: identity.branch,
      reviewSubjectSha: identity.commitSha,
      candidateCycle: identity.candidateCycle,
      candidateIdentity: identity,
      project: { key: "demo", repoPath, repoUrl: "", workflowMode: "local", defaultBranch: "main" },
    };

    assert.equal((await preflightRun(run, { workspaceRoot: root })).ok, true);
    const wrongSha = await preflightRun({ ...run, reviewSubjectSha: "f".repeat(40) }, { workspaceRoot: root });
    assert.equal(wrongSha.code, "local_candidate_identity_mismatch");
    const wrongCycle = await preflightRun({ ...run, candidateCycle: 4 }, { workspaceRoot: root });
    assert.equal(wrongCycle.code, "local_candidate_identity_mismatch");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("successful local builder completion materializes under the configured workspace root", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "studioops-local-builder-completion-"));
  try {
    const repoPath = await createRepository(root);
    await git(repoPath, ["checkout", "-b", "codex/demo-task_1"]);
    await writeFile(path.join(repoPath, "candidate.txt"), "candidate\n", "utf8");
    await git(repoPath, ["add", "candidate.txt"]);
    await git(repoPath, ["commit", "-m", "Candidate"]);
    const workspaceRoot = path.join(root, "configured-workspaces");
    const run = {
      id: "run_local_builder",
      taskId: "task_1",
      projectId: "project_1",
      group: "builder",
      role: "builder",
      actionType: "start_builder",
      status: "running",
      workflowMode: "local",
      branchName: "codex/demo-task_1",
      candidateCycle: 1,
      project: { id: "project_1", key: "demo", repoPath },
    };
    const state = {
      projects: [run.project],
      tasks: [{ id: "task_1", projectId: "project_1", status: "in_progress", branchName: run.branchName }],
      runs: [run],
      comments: [],
      events: [],
    };

    const completed = await completeRunAfterExecution(run, {
      status: "completed",
      exitCode: 0,
      state,
      workspaceRoot,
    }, run);

    assert.equal(completed.status, "completed");
    assert.equal(state.tasks[0].status, "builder_review");
    assert.equal(state.tasks[0].candidateIdentity.commitSha, await git(repoPath, ["rev-parse", "HEAD"]));
    assert.match(state.tasks[0].candidateIdentity.operationalLocalArtifactRef, /^candidates\/task_1\/1-/);
    assert.equal(
      await git(path.join(workspaceRoot, state.tasks[0].candidateIdentity.operationalLocalArtifactRef), ["rev-parse", `${state.tasks[0].candidateIdentity.commitSha}^{tree}`]),
      state.tasks[0].candidateIdentity.treeSha,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unchanged local builder-fix trees preserve candidate and builder-review cycles", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "studioops-local-builder-metadata-repair-"));
  try {
    const repoPath = await createRepository(root);
    await git(repoPath, ["checkout", "-b", "codex/demo-task_1"]);
    await writeFile(path.join(repoPath, "candidate.txt"), "candidate\n", "utf8");
    await git(repoPath, ["add", "candidate.txt"]);
    await git(repoPath, ["commit", "-m", "Candidate"]);
    const workspaceRoot = path.join(root, "configured-workspaces");
    const candidateIdentity = await materializeLocalCandidate({
      workspacePath: repoPath,
      root: workspaceRoot,
      branch: "codex/demo-task_1",
      taskId: "task_1",
      identity: { candidateCycle: 2 },
    });
    const run = {
      id: "run_local_builder_fix",
      taskId: "task_1",
      projectId: "project_1",
      group: "builder",
      role: "builder",
      actionType: "start_builder_fix",
      status: "running",
      workflowMode: "local",
      branchName: candidateIdentity.branch,
      candidateCycle: 2,
      reviewSubjectSha: candidateIdentity.commitSha,
      candidateIdentity,
      project: { id: "project_1", key: "demo", repoPath },
    };
    const state = {
      projects: [run.project],
      tasks: [{
        id: "task_1",
        projectId: "project_1",
        status: "in_progress",
        branchName: run.branchName,
        reviewCycle: 2,
        reviewSubjectCycle: 2,
        reviewSubjectSha: candidateIdentity.commitSha,
        candidateIdentity,
      }],
      runs: [run],
      comments: [],
      events: [],
    };

    const completed = await completeRunAfterExecution(run, {
      status: "completed",
      exitCode: 0,
      state,
      workspaceRoot,
    }, run);

    assert.equal(completed.status, "completed");
    assert.equal(state.tasks[0].status, "builder_review");
    assert.equal(state.tasks[0].reviewCycle, 2);
    assert.equal(state.tasks[0].reviewSubjectCycle, 2);
    assert.equal(state.tasks[0].candidateIdentity.candidateCycle, 2);
    assert.equal(state.tasks[0].candidateIdentity.commitSha, candidateIdentity.commitSha);
    assert.equal(state.tasks[0].candidateIdentity.operationalLocalArtifactRef, candidateIdentity.operationalLocalArtifactRef);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("github preflight validates credentials and remote access without using a real network", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "studioops-github-runner-"));
  try {
    const repoPath = await createRepository(root);
    await git(repoPath, ["remote", "add", "origin", "https://github.com/example/demo.git"]);
    let authCalls = 0;
    let remoteCalls = 0;
    let cleanupCalls = 0;
    const result = await preflightRun({
      ...builderRun(),
      project: { key: "demo", repoPath, repoUrl: "", workflowMode: "auto", defaultBranch: "main" },
    }, {
      prepareGitHubAppAuth: async () => {
        authCalls += 1;
        return { token: "fake", askpassPath: "" };
      },
      checkGitHubRemote: async () => { remoteCalls += 1; },
      cleanupGitHubAppAuth: async () => { cleanupCalls += 1; },
    });

    assert.equal(result.ok, true);
    assert.equal(result.workflowMode, "github");
    assert.equal(authCalls, 1);
    assert.equal(remoteCalls, 1);
    assert.equal(cleanupCalls, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("github preflight prefers verified inherited SSH and gh credentials over GitHub App auth", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "studioops-github-ssh-first-"));
  try {
    const repoPath = await createRepository(root);
    await git(repoPath, ["remote", "add", "origin", "git@github.com:example/demo.git"]);
    let inheritedCalls = 0;
    let appCalls = 0;
    const result = await preflightRun({
      ...builderRun(),
      project: { key: "demo", repoPath, workflowMode: "auto", defaultBranch: "main" },
    }, {
      checkInheritedGitHubCredentials: async () => { inheritedCalls += 1; },
      prepareGitHubAppAuth: async () => {
        appCalls += 1;
        throw new Error("GitHub App auth must not run after inherited SSH succeeds.");
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.workflowMode, "github");
    assert.equal(result.gitAuthStrategy, "inherited-ssh");
    assert.equal(inheritedCalls, 1);
    assert.equal(appCalls, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("github preflight falls back to GitHub App auth when inherited SSH or gh access fails", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "studioops-github-app-fallback-"));
  try {
    const repoPath = await createRepository(root);
    await git(repoPath, ["remote", "add", "origin", "git@github.com:example/demo.git"]);
    let inheritedCalls = 0;
    let appCalls = 0;
    let remoteCalls = 0;
    const result = await preflightRun({
      ...builderRun(),
      project: { key: "demo", repoPath, workflowMode: "auto", defaultBranch: "main" },
    }, {
      checkInheritedGitHubCredentials: async () => {
        inheritedCalls += 1;
        throw new Error("No inherited access");
      },
      prepareGitHubAppAuth: async () => {
        appCalls += 1;
        return { token: "fake", askpassPath: "" };
      },
      checkGitHubRemote: async () => { remoteCalls += 1; },
      cleanupGitHubAppAuth: async () => {},
    });

    assert.equal(result.ok, true);
    assert.equal(result.workflowMode, "github");
    assert.equal(result.gitAuthStrategy, "github-app");
    assert.equal(inheritedCalls, 1);
    assert.equal(appCalls, 1);
    assert.equal(remoteCalls, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("github preflight reports the inherited SSH or gh failure when App fallback also fails", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "studioops-github-dual-auth-failure-"));
  try {
    const repoPath = await createRepository(root);
    await git(repoPath, ["remote", "add", "origin", "git@github.com:example/demo.git"]);
    const result = await preflightRun({
      ...builderRun(),
      project: { key: "demo", repoPath, workflowMode: "auto", defaultBranch: "main" },
    }, {
      checkInheritedGitHubCredentials: async () => {
        const error = new Error("spawn gh ENOENT");
        error.code = "ENOENT";
        throw error;
      },
      prepareGitHubAppAuth: async () => {
        throw new Error("GitHub App is not installed");
      },
    });

    assert.equal(result.ok, false);
    assert.match(result.message, /Inherited SSH\/gh preflight failed first: spawn gh ENOENT/);
    assert.match(result.remediation, /installed worker PATH or inherited SSH\/gh authentication/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preflight reports actionable repository, local ref, origin, remote, and credential codes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "studioops-preflight-codes-"));
  try {
    const missing = await preflightRun({ project: {} });
    assert.equal(missing.code, "missing_repo_path");
    assert.ok(missing.remediation);

    const nonexistent = await preflightRun({ project: { repoPath: path.join(root, "missing") } });
    assert.equal(nonexistent.code, "repo_path_not_found");

    const plainPath = path.join(root, "plain");
    await mkdir(plainPath);
    const nonGit = await preflightRun({ project: { repoPath: plainPath } });
    assert.equal(nonGit.code, "not_git_repository");

    const emptyRepo = await createRepository(root, { name: "empty", commit: false });
    const noBase = await preflightRun({
      branchName: "codex/empty",
      project: { repoPath: emptyRepo, workflowMode: "local", defaultBranch: "main" },
    });
    assert.equal(noBase.code, "missing_local_base_ref");

    const githubRepo = await createRepository(root, { name: "github" });
    const noOrigin = await preflightRun({ project: { repoPath: githubRepo, workflowMode: "github" } });
    assert.equal(noOrigin.code, "missing_github_origin");

    await git(githubRepo, ["remote", "add", "origin", "https://github.com/example/demo.git"]);
    const inaccessible = await preflightRun({ project: { repoPath: githubRepo, workflowMode: "github" } }, {
      prepareGitHubAppAuth: async () => null,
      checkGitHubRemote: async () => { throw new Error("permission denied"); },
      cleanupGitHubAppAuth: async () => {},
    });
    assert.equal(inaccessible.code, "inaccessible_github_remote");

    const credentials = await preflightRun({ project: { repoPath: githubRepo, workflowMode: "github" } }, {
      prepareGitHubAppAuth: async () => { throw new Error("GitHub App credentials for builder were not found"); },
    });
    assert.equal(credentials.code, "missing_github_app_credentials");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("claim preflight blocks configuration failures once without starting or retrying the run", async () => {
  const state = fixtureState({
    status: "in_progress",
    integrationStatus: "",
    assignedAgentRole: "builder",
  }, {
    actionType: "start_builder",
    integrationStatus: "",
    attempt: 1,
  });
  state.projects[0].repoPath = "/path/that/does/not/exist";

  assert.deepEqual(await claimRuns({ state, limit: 1 }), []);
  assert.equal(state.runs[0].status, "cancelled");
  assert.equal(state.runs[0].exitCode, "repo_path_not_found");
  assert.equal(state.runs[0].startedAt, undefined);
  assert.equal(state.runs[0].attempt, 1);
  assert.equal(state.runs[0].attemptKey, "");
  assert.equal(state.tasks[0].status, "blocked");
  assert.equal(state.tasks[0].automationBlocker.type, "configuration");
  assert.equal(state.comments.length, 1);

  assert.deepEqual(await claimRuns({ state, limit: 1 }), []);
  assert.equal(state.comments.length, 1);
});

test("an inaccessible GitHub preflight is retried once after an injectable delay", async () => {
  const state = fixtureState({
    status: "in_progress",
    integrationStatus: "",
    assignedAgentRole: "builder",
    branchName: "codex/demo-task",
  }, {
    actionType: "start_builder",
    integrationStatus: "",
    branchName: "codex/demo-task",
  });
  let checks = 0;
  const delays = [];

  const claimed = await claimRuns({
    state,
    limit: 1,
    preflightRetryDelayMs: 17,
    delay: async (ms) => { delays.push(ms); },
    preflightRun: async () => {
      checks += 1;
      if (checks === 1) {
        return {
          ok: false,
          code: "inaccessible_github_remote",
          message: "temporary network failure",
          remediation: "retry",
          owner: "example",
          repository: "demo",
          originUrl: "https://github.com/example/demo.git",
        };
      }
      return {
        ok: true,
        workflowMode: "github",
        originUrl: "https://github.com/example/demo.git",
      };
    },
  });

  assert.equal(checks, 2);
  assert.deepEqual(delays, [17]);
  assert.equal(claimed.length, 1);
  assert.equal(state.runs[0].status, "running");
  assert.equal(state.tasks[0].automationBlocker, undefined);
});

test("a claimed run blocked before provider start does not consume a provider attempt", async () => {
  const state = fixtureState({ status: "in_progress", integrationStatus: "", assignedAgentRole: "builder", branchName: "codex/demo-task" },
    { actionType: "start_builder", integrationStatus: "", branchName: "codex/demo-task" });
  const claimed = await claimRuns({ state, limit: 1, preflightRun: async () => ({ ok: true, workflowMode: "github", originUrl: "https://github.com/example/demo.git" }) });
  assert.equal(claimed.length, 1);
  assert.ok(state.runs[0].creditClaimAdmission);
  state.tasks[0].workerHandoffBlock = { reason: "explicit_block_requires_resolution", runIds: ["run_1"], blockedAt: new Date().toISOString() };
  const stopped = await stopHeldRunBeforeProviderStart("run_1", { state });
  assert.equal(stopped.status, "cancelled");
  assert.equal(stopped.attemptConsumed, false);
  assert.deepEqual(stopped.creditClaimAdmission, state.runs[0].creditClaimAdmission);
});

test("two inaccessible GitHub preflights cancel before launch and schedule exact recovery", async () => {
  const state = fixtureState({
    status: "in_progress",
    integrationStatus: "",
    assignedAgentRole: "builder",
    branchName: "codex/demo-task",
    automationAttemptEpoch: 4,
  }, {
    actionType: "start_builder",
    integrationStatus: "",
    branchName: "codex/demo-task",
    attempt: 1,
    attemptKey: "task_1:builder:4",
  });
  state.projects[0].repoUrl = "https://github.com/Example/Demo.git";
  const failure = {
    ok: false,
    code: "inaccessible_github_remote",
    message: "The GitHub origin is not accessible: timed out",
    remediation: "Verify access.",
    owner: "Example",
    repository: "Demo",
    originUrl: state.projects[0].repoUrl,
  };

  assert.deepEqual(await claimRuns({
    state,
    limit: 1,
    preflightRetryDelayMs: 0,
    preflightRun: async () => failure,
  }), []);

  const probe = state.tasks[0].automationBlocker.recoveryProbe;
  assert.equal(state.runs[0].status, "cancelled");
  assert.equal(state.runs[0].attemptKey, "");
  assert.equal(state.runs[0].startedAt, undefined);
  assert.equal(state.tasks[0].automationAttemptEpoch, 4);
  assert.deepEqual({
    sourceRunId: probe.sourceRunId,
    projectId: probe.projectId,
    owner: probe.owner,
    repository: probe.repository,
    role: probe.role,
    actionType: probe.actionType,
    branchName: probe.branchName,
    prUrl: probe.prUrl,
    resumeStatus: probe.resumeStatus,
    probeCount: probe.probeCount,
  }, {
    sourceRunId: "run_1",
    projectId: "project_1",
    owner: "example",
    repository: "demo",
    role: "builder",
    actionType: "start_builder",
    branchName: "codex/demo-task",
    prUrl: "",
    resumeStatus: "queued",
    probeCount: 0,
  });
  assert.equal(Date.parse(probe.nextProbeAt) - Date.parse(probe.lastProbeAt || state.tasks[0].automationBlocker.blockedAt), 60_000);
  assert.equal(probe.lastCode, "inaccessible_github_remote");
  assert.equal(probe.lease, null);
});

test("periodic GitHub recovery failure then success restores state without a run or attempt mutation", async () => {
  const initialNow = Date.parse("2026-07-21T12:00:00.000Z");
  const state = fixtureState({
    status: "in_progress",
    integrationStatus: "",
    assignedAgentRole: "builder",
    branchName: "codex/demo-task",
    automationAttemptEpoch: 7,
  }, {
    actionType: "start_builder",
    integrationStatus: "",
    branchName: "codex/demo-task",
    attempt: 1,
  });
  state.projects[0].repoUrl = "https://github.com/example/demo.git";
  const failure = {
    ok: false,
    code: "inaccessible_github_remote",
    message: "temporary",
    remediation: "retry",
    owner: "example",
    repository: "demo",
    originUrl: state.projects[0].repoUrl,
  };
  await claimRuns({
    state,
    limit: 1,
    preflightRetryDelayMs: 0,
    preflightRun: async () => failure,
  });
  state.tasks[0].automationBlocker.blockedAt = new Date(initialNow).toISOString();
  state.tasks[0].automationBlocker.recoveryProbe.nextProbeAt = new Date(initialNow + 60_000).toISOString();
  const runCount = state.runs.length;
  const attempt = state.runs[0].attempt;

  const failed = await runGitHubRemoteRecoveryProbes({
    state,
    nowMs: initialNow + 60_000,
    performRecoveryProbe: async () => ({
      ok: false,
      probeable: true,
      code: "inaccessible_github_remote",
      diagnostic: "still unavailable",
    }),
  });
  assert.equal(failed[0].status, "waiting");
  assert.equal(state.tasks[0].automationBlocker.recoveryProbe.probeCount, 1);
  assert.equal(
    Date.parse(state.tasks[0].automationBlocker.recoveryProbe.nextProbeAt),
    initialNow + 3 * 60_000,
  );

  const recovered = await runGitHubRemoteRecoveryProbes({
    state,
    nowMs: initialNow + 3 * 60_000,
    performRecoveryProbe: async () => ({
      ok: true,
      code: "github_remote_recovery_verified",
      diagnostic: "verified",
    }),
  });
  assert.equal(recovered[0].status, "recovered");
  assert.equal(state.tasks[0].status, "queued");
  assert.equal(state.tasks[0].automationBlocker, undefined);
  assert.equal(state.tasks[0].automationAttemptEpoch, 7);
  assert.equal(state.runs.length, runCount);
  assert.equal(state.runs[0].attempt, attempt);
  assert.equal(state.comments.filter((comment) => /restored queued/.test(comment.body)).length, 1);
  assert.equal(state.events.filter((event) => event.type === "github_remote_recovery_verified").length, 1);
});

test("recovery probes do not delay ordinary claimed worker launch", async () => {
  const order = [];
  let finishProbe;
  const reportPromise = runQueuedRuns({
    state: { meta: {} },
    disk: { pressure: false },
    reconcileStaleRuns: async () => [],
    claimRuns: async () => [{ id: "run_ready", taskId: "task_1" }],
    runClaimedRun: async (run) => {
      order.push(`run:${run.id}`);
      return { ...run, status: "completed", exitCode: "" };
    },
    runGitHubRemoteRecoveryProbes: async () => {
      order.push("probe");
      return new Promise((resolve) => { finishProbe = resolve; });
    },
  });

  for (let attempt = 0; attempt < 100 && order.length < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.deepEqual(order, ["run:run_ready", "probe"]);
  finishProbe([{ taskId: "task_blocked", status: "waiting", code: "unavailable" }]);
  const report = await reportPromise;
  assert.deepEqual(report.claimed, ["run_ready"]);
  assert.equal(report.results[0].status, "completed");
  assert.equal(report.recoveryProbes[0].status, "waiting");
});

test("a completed recovery probe applies without waiting for a slower sibling", async () => {
  const claims = [
    { taskId: "task_fast", leaseId: "lease_fast" },
    { taskId: "task_slow", leaseId: "lease_slow" },
  ];
  let releaseSlowProbe;
  let fastApplied = false;
  const reportPromise = runGitHubRemoteRecoveryProbes({
    claimRecoveryProbes: async () => claims,
    performRecoveryProbe: async (claim) => {
      if (claim.taskId === "task_fast") {
        return { ok: true, code: "github_remote_recovery_verified" };
      }
      return new Promise((resolve) => { releaseSlowProbe = resolve; });
    },
    applyRecoveryProbeResult: async (claim) => {
      if (claim.taskId === "task_fast") fastApplied = true;
      return { applied: true, status: "recovered" };
    },
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fastApplied, true);
  releaseSlowProbe({ ok: false, probeable: true, code: "inaccessible_github_remote" });
  const results = await reportPromise;
  assert.deepEqual(results.map((result) => result.taskId), ["task_fast", "task_slow"]);
});

test("periodic recovery verifies exact repository branch and pull request head", async () => {
  const claim = {
    probe: {
      owner: "example",
      repository: "demo",
      role: "backend-reviewer",
      actionType: "start_review",
      branchName: "codex/demo-task",
      prUrl: "https://github.com/example/demo/pull/12",
    },
    sourceRun: {
      id: "run_1",
      group: "reviewer",
      role: "backend-reviewer",
      actionType: "start_review",
    },
    project: {
      repoPath: "/tmp/demo",
      workflowMode: "github",
    },
  };
  let preparedRole = "";
  const result = await performGitHubRemoteRecoveryProbe(claim, {
    prepareGitHubAppAuth: async (run) => {
      preparedRole = run.role;
      return { token: "secret-token" };
    },
    cleanupGitHubAppAuth: async () => {},
    preflightRun: async (run, input) => {
      await input.prepareGitHubAppAuth(run);
      return {
        ok: true,
        workflowMode: "github",
        originUrl: "git@github.com:example/demo.git",
      };
    },
    verifyRecoveryBranch: async () => ({ exists: true }),
    verifyRecoveryPr: async () => ({
      ok: true,
      pr: { state: "OPEN", headRefName: "codex/demo-task" },
    }),
  });

  assert.equal(preparedRole, "backend-reviewer");
  assert.equal(result.ok, true);

  const missingBranch = await performGitHubRemoteRecoveryProbe(claim, {
    preflightRun: async () => ({
      ok: true,
      workflowMode: "github",
      originUrl: "https://github.com/example/demo.git",
    }),
    cleanupGitHubAppAuth: async () => {},
    verifyRecoveryBranch: async () => ({ exists: false }),
  });
  assert.equal(missingBranch.probeable, false);
  assert.equal(missingBranch.code, "github_remote_recovery_branch_missing");

  const closedPr = await performGitHubRemoteRecoveryProbe(claim, {
    preflightRun: async () => ({
      ok: true,
      workflowMode: "github",
      originUrl: "https://github.com/example/demo.git",
    }),
    cleanupGitHubAppAuth: async () => {},
    verifyRecoveryBranch: async () => ({ exists: true }),
    verifyRecoveryPr: async () => ({
      ok: true,
      pr: { state: "CLOSED", headRefName: "codex/demo-task" },
    }),
  });
  assert.equal(closedPr.probeable, false);
  assert.equal(closedPr.code, "github_remote_recovery_pr_closed");

  const changedInaccessibleOrigin = await performGitHubRemoteRecoveryProbe(claim, {
    preflightRun: async () => ({
      ok: false,
      code: "inaccessible_github_remote",
      message: "The changed origin is inaccessible.",
      originUrl: "https://github.com/example/different-repository.git",
      owner: "example",
      repository: "different-repository",
    }),
    cleanupGitHubAppAuth: async () => {},
  });
  assert.equal(changedInaccessibleOrigin.probeable, false);
  assert.equal(
    changedInaccessibleOrigin.code,
    "github_remote_recovery_repository_changed",
  );
});

test("dead or overlong running jobs are identified for automatic recovery", () => {
  const nowMs = Date.parse("2026-07-20T12:00:00.000Z");
  assert.match(activeRunStaleReason({
    status: "running",
    startedAt: "2026-07-20T11:00:00.000Z",
    runnerPid: 999_999_999,
  }, { nowMs, pidGraceMs: 1_000 }), /runner_pid_not_alive/);

  assert.match(activeRunStaleReason({
    status: "running",
    startedAt: "2026-07-20T08:00:00.000Z",
    staleRunMs: 60 * 60 * 1000,
  }, { nowMs }), /run_exceeded/);
});

test("legacy queued security work is upgraded to the current xhigh execution policy when claimed", async () => {
  const state = fixtureState(
    {
      title: "Harden OAuth PII storage",
      status: "in_progress",
      integrationStatus: "",
      assignedAgentRole: "builder",
    },
    {
      actionType: "start_builder",
      integrationStatus: "",
      model: "",
      modelReasoningEffort: "",
    },
  );

  const [run] = await claimRuns({
    state,
    limit: 1,
    modelReasoningEffort: "high",
    preflightRun: async () => ({ ok: true, workflowMode: "github", originUrl: "https://github.com/example/demo.git" }),
  });

  assert.equal(run.model, "gpt-5.6-sol");
  assert.equal(run.modelReasoningEffort, "xhigh");
  assert.equal(run.modelSelectionReason, "complex_task");
});

function cleanupDiskReader(reports) {
  let index = 0;
  return async ({ path: target }) => ({
    path: target,
    availableBytes: reports[Math.min(index, reports.length - 1)].availableBytes,
    totalBytes: 1_000_000,
    availablePercent: reports[Math.min(index++, reports.length - 1)].availablePercent,
    minAvailableBytes: 1,
    minAvailablePercent: 1,
    pressure: reports[Math.min(index - 1, reports.length - 1)].pressure,
  });
}

test("runner cleanup removes worktree, clone, and local-clone fixtures without touching the source", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "studioops-runner-cleanup-"));
  const root = await realpath(temporaryRoot);
  try {
    const sourceRepo = await createRepository(root, { name: "source" });
    const workspaceRoot = path.join(root, "workspaces");
    const projectRoot = path.join(workspaceRoot, "demo");
    const worktreePath = path.join(projectRoot, "run_worktree-cleanup-worktree");
    const clonePath = path.join(projectRoot, "run_clone-clone");
    const localClonePath = path.join(projectRoot, "run_local-local-clone");
    await mkdir(clonePath, { recursive: true });
    await mkdir(localClonePath, { recursive: true });
    await writeFile(path.join(clonePath, "payload"), "clone\n");
    await writeFile(path.join(localClonePath, "payload"), "local\n");
    await git(sourceRepo, ["worktree", "add", "-b", "cleanup-worktree", worktreePath, "main"]);
    const state = {
      meta: {},
      projects: [{ id: "project_1", key: "demo", repoPath: sourceRepo }],
      runs: [
        { id: "run_worktree", projectId: "project_1", projectKey: "demo", status: "failed", completedAt: "2026-08-01T00:00:00.000Z", branchName: "cleanup-worktree", workspaceStrategy: "worktree", workspacePath: worktreePath },
        { id: "run_clone", projectId: "project_1", projectKey: "demo", status: "failed", completedAt: "2026-08-01T00:00:00.000Z", branchName: "clone", workspaceStrategy: "clone", workspacePath: clonePath },
        { id: "run_local", projectId: "project_1", projectKey: "demo", status: "failed", completedAt: "2026-08-01T00:00:00.000Z", branchName: "local-clone", workspaceStrategy: "local-clone", workspacePath: localClonePath },
      ],
    };
    assert.equal(eligibleRunWorkspaceSnapshotsInState(state, {
      workspaceRoot,
      policy: { retainForHours: { failed: 1 } },
      nowMs: Date.parse("2026-08-17T00:00:00.000Z"),
    }).length, 3);
    const report = await runWorkspaceCleanup({
      state,
      workspaceRoot,
      dataPath: path.join(root, "data"),
      workspaceRetention: { retainForHours: { failed: 1 } },
      eligibleRunWorkspaceSnapshots: async (input) => eligibleRunWorkspaceSnapshotsInState(state, input),
      readDiskAvailability: cleanupDiskReader([
        { availableBytes: 100_000, availablePercent: 10, pressure: false },
      ]),
      nowMs: Date.parse("2026-08-17T00:00:00.000Z"),
    });
    assert.equal(report.selectedCount, 3, JSON.stringify(report));
    assert.equal(report.failures.length, 0);
    for (const target of [worktreePath, clonePath, localClonePath]) {
      await assert.rejects(() => lstat(target), { code: "ENOENT" });
    }
    assert.equal(await git(sourceRepo, ["rev-parse", "--is-inside-work-tree"]), "true");
    assert.equal((await git(sourceRepo, ["worktree", "list", "--porcelain"])).split("worktree ").length - 1, 1);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("runner cleanup uses a capable absolute Git when PATH selects legacy Git", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "studioops-cleanup-legacy-git-"));
  const root = await realpath(temporaryRoot);
  try {
    const sourceRepo = await createRepository(root, { name: "source" });
    const workspaceRoot = path.join(root, "workspaces");
    const target = path.join(workspaceRoot, "demo", "run_legacy-cleanup-legacy");
    await git(sourceRepo, ["worktree", "add", "-b", "cleanup-legacy", target, "main"]);
    const legacyBin = path.join(root, "legacy-bin");
    const calls = path.join(root, "legacy-calls");
    await mkdir(legacyBin);
    await writeFile(path.join(legacyBin, "git"), `#!/bin/sh
printf '%s\\n' "$*" >> '${calls.replaceAll("'", "'\\''")}'
printf '%s\\n' 'usage: git worktree add [options]' '   or: git worktree list [options]' >&2
exit 129
`);
    await chmod(path.join(legacyBin, "git"), 0o700);
    const state = {
      meta: {}, projects: [{ id: "project_1", key: "demo", repoPath: sourceRepo }],
      runs: [{ id: "run_legacy", projectId: "project_1", projectKey: "demo", status: "failed", completedAt: "2026-08-01T00:00:00.000Z", branchName: "cleanup-legacy", workspaceStrategy: "worktree", workspacePath: target }],
    };
    const report = await runWorkspaceCleanup({
      state, workspaceRoot, dataPath: path.join(root, "data"), path: legacyBin,
      workspaceRetention: { retainForHours: { failed: 1 } },
      readDiskAvailability: cleanupDiskReader([{ availableBytes: 100_000, availablePercent: 10, pressure: false }]),
      nowMs: Date.parse("2026-08-17T00:00:00.000Z"),
    });
    assert.equal(report.selectedCount, 1, JSON.stringify(report));
    assert.equal(report.failures.length, 0);
    assert.deepEqual((await readFile(calls, "utf8")).trim().split("\n"), ["worktree -h"]);
    await assert.rejects(() => lstat(target), { code: "ENOENT" });
    assert.equal(await readFile(path.join(sourceRepo, "README.md"), "utf8"), "test\n");
    assert.equal(await git(sourceRepo, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("runner cleanup rejects unsupported Git once before claiming a cleanup batch", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "studioops-cleanup-git-unavailable-"));
  try {
    const workspaceRoot = path.join(root, "workspaces");
    const runs = Array.from({ length: 25 }, (_, index) => ({
      id: `run_${index}`, projectId: "project_1", projectKey: "demo", status: "failed",
      completedAt: "2026-08-01T00:00:00.000Z", branchName: `branch-${index}`,
      workspaceStrategy: "worktree", workspacePath: path.join(workspaceRoot, "demo", `run_${index}-branch-${index}`),
    }));
    await mkdir(runs[0].workspacePath, { recursive: true });
    const evidence = path.join(runs[0].workspacePath, "keep.txt");
    await writeFile(evidence, "unchanged evidence\n");
    const state = { meta: {}, projects: [{ id: "project_1", key: "demo", repoPath: path.join(root, "source") }], runs };
    const original = structuredClone(state);
    const calls = [];
    let claims = 0;
    const report = await runWorkspaceCleanup({
      state, workspaceRoot, dataPath: path.join(root, "data"),
      eligibleRunWorkspaceSnapshots: async () => runs.map((run) => ({ runId: run.id, workspacePath: run.workspacePath, workspaceStrategy: run.workspaceStrategy })),
      claimRunWorkspaceCandidates: async () => { claims += 1; throw new Error("must not claim"); },
      readDiskAvailability: cleanupDiskReader([{ availableBytes: 100, availablePercent: 0.1, pressure: true }]),
      git: async (args) => {
        calls.push(args);
        const error = new Error("legacy Git usage");
        error.code = 129;
        error.stderr = "usage: git worktree add [options]\n   or: git worktree list [options]\n";
        throw error;
      },
    });
    assert.equal(report.failureCount, 1);
    assert.equal(report.failures[0].code, "WORKSPACE_CLEANUP_GIT_UNSUPPORTED");
    assert.equal(report.selectedCount, 0);
    assert.deepEqual(calls, [["worktree", "-h"]]);
    assert.equal(claims, 0);
    assert.deepEqual(state, original);
    assert.equal(await readFile(evidence, "utf8"), "unchanged evidence\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unsupported cleanup Git leaves healthy runner admission available and preserves the disk gate", async () => {
  const state = {
    meta: {}, projects: [{ id: "project_1", key: "demo" }],
    runs: [{ id: "run_cleanup_unsupported", projectId: "project_1", workspaceStrategy: "worktree", workspacePath: "/unused-fixture/run_cleanup_unsupported" }],
  };
  let cleanupClaims = 0;
  let runClaims = 0;
  const options = {
    state, workspaceRoot: "/unused-fixture", dataPath: "/unused-fixture-data",
    eligibleRunWorkspaceSnapshots: async () => [{ runId: state.runs[0].id, workspacePath: state.runs[0].workspacePath, workspaceStrategy: "worktree" }],
    claimRunWorkspaceCandidates: async () => { cleanupClaims += 1; throw new Error("must not claim cleanup"); },
    git: async () => ({ stdout: "usage: git worktree add [options]\n", stderr: "" }),
    reconcileStaleRuns: async () => [],
    claimRuns: async () => { runClaims += 1; return []; },
    runGitHubRemoteRecoveryProbes: async () => [],
  };
  const healthy = await runQueuedRuns({
    ...options,
    readDiskAvailability: cleanupDiskReader([{ availableBytes: 100_000, availablePercent: 10, pressure: false }]),
  });
  assert.equal(healthy.paused, undefined);
  assert.equal(healthy.cleanup.failureCount, 1);
  assert.equal(runClaims, 1);
  assert.equal(cleanupClaims, 0);
  const lowDisk = await runQueuedRuns({
    ...options,
    readDiskAvailability: cleanupDiskReader([{ availableBytes: 1, availablePercent: 0.1, pressure: true }]),
  });
  assert.equal(lowDisk.paused, true);
  assert.equal(lowDisk.pauseReason, "disk_space_below_safety_threshold");
  assert.equal(runClaims, 1);
  assert.equal(cleanupClaims, 0);
});

test("cleanup claim excludes measured path, strategy or source-repository drift and unmeasured workspaces", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "studioops-cleanup-measurement-race-"));
  const root = await realpath(temporaryRoot);
  try {
    for (const drift of ["path", "strategy", "repository", "unmeasured"]) {
      const sourceRepo = await createRepository(root, { name: `source-${drift}` });
      const workspaceRoot = path.join(root, `workspaces-${drift}`);
      const target = path.join(workspaceRoot, "demo", "run_race-race");
      const replacement = path.join(workspaceRoot, "demo", "run_race-replacement");
      if (["strategy", "repository"].includes(drift)) await git(sourceRepo, ["worktree", "add", "-b", "race", target, "main"]);
      else await mkdir(target, { recursive: true });
      await mkdir(replacement, { recursive: true });
      await writeFile(path.join(target, "keep.txt"), "original unique evidence\n");
      await writeFile(path.join(replacement, "keep.txt"), "replacement unique evidence\n");
      const run = {
        id: "run_race", projectId: "project_1", projectKey: "demo", status: "failed",
        completedAt: "2026-08-01T00:00:00.000Z", branchName: "race",
        workspaceStrategy: drift === "repository" ? "worktree" : "clone", workspacePath: target, workspaceBytesVerified: true, workspaceBytes: 1,
      };
      const state = { meta: {}, projects: [{ id: "project_1", key: "demo", repoPath: sourceRepo }], runs: drift === "unmeasured" ? [] : [run] };
      const originalState = structuredClone(state);
      const replacementRepo = drift === "repository" ? await createRepository(root, { name: "replacement-source" }) : "";
      const calls = [];
      const expectedCalls = drift === "repository" ? [["worktree", "-h"]] : [];
      let currentState;
      const report = await runWorkspaceCleanup({
        state, workspaceRoot, dataPath: path.join(root, "data"),
        workspaceRetention: { retainForHours: { failed: 1 } },
        readDiskAvailability: cleanupDiskReader([{ availableBytes: 100_000, availablePercent: 10, pressure: false }]),
        git: async (args, options) => { calls.push(args); return execFileAsync("/usr/bin/git", args, options); },
        claimRunWorkspaceCandidates: async (input) => {
          assert.deepEqual(calls, expectedCalls, "capability must precede a claim of measured worktrees");
          currentState = structuredClone(state);
          if (drift === "unmeasured") currentState.runs.push(structuredClone(run));
          if (drift === "path") {
            currentState.runs[0].workspacePath = replacement;
            currentState.runs[0].branchName = "replacement";
          }
          if (drift === "strategy") currentState.runs[0].workspaceStrategy = "worktree";
          if (drift === "repository") currentState.projects[0].repoPath = replacementRepo;
          return claimRunWorkspaceCandidatesInState(currentState, input);
        },
        nowMs: Date.parse("2026-08-17T00:00:00.000Z"),
      });
      assert.equal(report.selectedCount, 0, `${drift}: ${JSON.stringify(report)}`);
      assert.equal(report.failureCount, 0);
      assert.equal(report.selection.excludedByReason[drift === "unmeasured" ? "workspace_not_measured" : "workspace_measurement_changed"], 1);
      assert.deepEqual(calls, expectedCalls, "no remove or prune after identity drift");
      assert.equal(currentState.runs[0].workspaceCleanup, undefined);
      assert.deepEqual(state, originalState);
      assert.equal(await readFile(path.join(target, "keep.txt"), "utf8"), "original unique evidence\n");
      assert.equal(await readFile(path.join(replacement, "keep.txt"), "utf8"), "replacement unique evidence\n");
    }
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("repository drift cannot inflate measured capacity pressure for younger workspaces", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "studioops-cleanup-capacity-binding-"));
  const root = await realpath(temporaryRoot);
  try {
    const workspaceRoot = path.join(root, "workspaces");
    const projects = [
      { id: "project_1", key: "large", repoPath: path.join(root, "original-source") },
      { id: "project_2", key: "young", repoPath: path.join(root, "young-source") },
    ];
    const runs = projects.map((project, index) => ({
      id: `run_${index}`, projectId: project.id, projectKey: project.key,
      status: "failed", completedAt: "2026-08-15T00:00:00.000Z",
      branchName: "fixture", workspaceStrategy: "worktree",
      workspacePath: path.join(workspaceRoot, project.key, `run_${index}-fixture`),
    }));
    for (const run of runs) await mkdir(run.workspacePath, { recursive: true });
    const input = {
      workspaceRoot, nowMs: Date.parse("2026-08-17T00:00:00.000Z"), withSelectionReport: true,
      policy: { retainForHours: { failed: 1000 }, pressureMinAgeHours: 24, maxRetainedBytes: 100 },
      verifiedWorkspaceBytes: { run_0: 1000, run_1: 10 },
      workspaceMeasurementBindings: Object.fromEntries(runs.map((run, index) => [run.id, {
        workspacePath: run.workspacePath, workspaceStrategy: run.workspaceStrategy,
        projectId: run.projectId, sourceRepoPath: projects[index].repoPath,
      }])),
    };
    const state = { meta: {}, projects, runs };
    const original = eligibleRunWorkspaceSnapshotsInState(state, input);
    assert.equal(original.capacityPressure, true);
    assert.equal(original.verifiedRetainedBytes, 1010);
    assert.equal(original.candidates.some((item) => item.runId === "run_1"), true);
    const current = structuredClone(state);
    current.projects[0].repoPath = path.join(root, "replacement-source");
    const changed = eligibleRunWorkspaceSnapshotsInState(current, input);
    assert.equal(changed.verifiedRetainedBytes, 10);
    assert.equal(changed.capacityPressure, false);
    assert.deepEqual(changed.candidates, []);
    assert.equal(changed.report.excludedByReason.workspace_measurement_changed, 1);
    assert.equal(changed.report.excludedUnknownSizeCountByReason.workspace_measurement_changed, 1);
    assert.equal(changed.report.excludedVerifiedBytesByReason.workspace_measurement_changed, undefined);
    assert.equal(changed.report.excludedByReason.minimum_age_not_reached, 1);
    const claimed = claimRunWorkspaceCandidatesInState(current, input);
    assert.deepEqual(claimed.candidates, []);
    assert.equal(current.runs.every((run) => !run.workspaceCleanup), true);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("clone-only cleanup does not require Git worktree capability", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "studioops-clone-cleanup-no-git-"));
  try {
    const workspaceRoot = path.join(root, "workspaces");
    const target = path.join(workspaceRoot, "demo", "run_clone-clone");
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, "payload"), "test-owned clone\n");
    const state = { meta: {}, projects: [{ id: "project_1", key: "demo" }], runs: [{
      id: "run_clone", projectId: "project_1", projectKey: "demo", status: "failed",
      completedAt: "2026-08-01T00:00:00.000Z", branchName: "clone", workspaceStrategy: "clone", workspacePath: target,
    }] };
    const report = await runWorkspaceCleanup({
      state, workspaceRoot, dataPath: path.join(root, "data"),
      workspaceRetention: { retainForHours: { failed: 1 } },
      readDiskAvailability: cleanupDiskReader([{ availableBytes: 100_000, availablePercent: 10, pressure: false }]),
      git: async () => { throw new Error("Git is not needed for a clone-only claim"); },
      nowMs: Date.parse("2026-08-17T00:00:00.000Z"),
    });
    assert.equal(report.selectedCount, 1, JSON.stringify(report));
    assert.equal(report.failureCount, 0);
    await assert.rejects(() => lstat(target), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner cleanup preserves unsafe, unrecorded, candidate, and symlinked workspaces", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "studioops-runner-safety-"));
  const root = await realpath(temporaryRoot);
  try {
    const sourceRepo = await createRepository(root, { name: "source" });
    const workspaceRoot = path.join(root, "workspaces");
    const safePath = path.join(workspaceRoot, "demo", "run_safe-safe");
    const siblingPath = path.join(workspaceRoot, "demo", "unrecorded");
    const candidatePath = path.join(workspaceRoot, "candidates", "artifact");
    const outsidePath = path.join(root, "outside");
    const linkedPath = path.join(workspaceRoot, "demo", "run_linked-linked");
    await mkdir(safePath, { recursive: true });
    await mkdir(siblingPath, { recursive: true });
    await mkdir(candidatePath, { recursive: true });
    await mkdir(outsidePath, { recursive: true });
    await writeFile(path.join(outsidePath, "keep"), "keep\n");
    await symlink(outsidePath, linkedPath);
    const state = {
      meta: {},
      projects: [{ id: "project_1", key: "demo", repoPath: sourceRepo }],
      runs: [
        { id: "run_safe", projectId: "project_1", projectKey: "demo", status: "failed", completedAt: "2026-08-01T00:00:00.000Z", branchName: "safe", workspaceStrategy: "clone", workspacePath: safePath },
        { id: "run_linked", projectId: "project_1", projectKey: "demo", status: "failed", completedAt: "2026-08-01T00:00:00.000Z", branchName: "linked", workspaceStrategy: "clone", workspacePath: linkedPath },
      ],
    };
    const report = await runWorkspaceCleanup({
      state,
      workspaceRoot,
      dataPath: path.join(root, "data"),
      workspaceRetention: { retainForHours: { failed: 1 } },
      eligibleRunWorkspaceSnapshots: async (input) => eligibleRunWorkspaceSnapshotsInState(state, input),
      readDiskAvailability: cleanupDiskReader([{ availableBytes: 100_000, availablePercent: 10, pressure: false }]),
      nowMs: Date.parse("2026-08-17T00:00:00.000Z"),
    });
    assert.equal(report.selectedCount, 1, JSON.stringify(report));
    await assert.rejects(() => lstat(safePath), { code: "ENOENT" });
    await lstat(siblingPath);
    await lstat(candidatePath);
    await lstat(linkedPath);
    await lstat(path.join(outsidePath, "keep"));
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("runner cleanup fails closed on a post-claim symlink swap, releases the lease, and is idempotent for missing targets", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "studioops-runner-race-"));
  const root = await realpath(temporaryRoot);
  try {
    const workspaceRoot = path.join(root, "workspaces");
    const target = path.join(workspaceRoot, "demo", "run_race-race");
    const outside = path.join(root, "outside");
    await mkdir(target, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "keep"), "keep\n");
    const run = { id: "run_race", projectId: "project_1", projectKey: "demo", status: "failed", completedAt: "2026-08-01T00:00:00.000Z", branchName: "race", workspaceStrategy: "clone", workspacePath: target };
    const state = { meta: {}, projects: [{ id: "project_1", key: "demo", repoPath: path.join(root, "source") }], runs: [run] };
    let released = null;
    const report = await runWorkspaceCleanup({
      state,
      workspaceRoot,
      dataPath: path.join(root, "data"),
      workspaceRetention: { retainForHours: { failed: 1 } },
      readDiskAvailability: cleanupDiskReader([{ availableBytes: 100_000, availablePercent: 10, pressure: false }]),
      eligibleRunWorkspaceSnapshots: async () => [{ runId: run.id, workspacePath: target }],
      claimRunWorkspaceCandidates: async () => {
        await rm(target, { recursive: true, force: true });
        await symlink(outside, target);
        return { leaseId: "lease_race", candidates: [{ ...run, workspaceCleanup: { state: "claimed", leaseId: "lease_race" } }] };
      },
      releaseRunWorkspaceCleanup: async (runId, input) => {
        released = { runId, ...input };
        return { state: "released" };
      },
    });
    assert.equal(report.selectedCount, 0);
    assert.equal(report.failures.length, 1);
    assert.equal(released.runId, run.id);
    assert.match(released.error, /symlink/);
    await lstat(path.join(outside, "keep"));
    await lstat(target);

    const missingRun = { ...run, id: "run_missing", workspacePath: path.join(workspaceRoot, "demo", "run_missing-missing") };
    const missing = await runWorkspaceCleanup({
      state,
      workspaceRoot,
      dataPath: path.join(root, "data"),
      workspaceRetention: { retainForHours: { failed: 1 } },
      readDiskAvailability: cleanupDiskReader([{ availableBytes: 100_000, availablePercent: 10, pressure: false }]),
      eligibleRunWorkspaceSnapshots: async () => [{ runId: missingRun.id, workspacePath: missingRun.workspacePath }],
      claimRunWorkspaceCandidates: async () => ({ leaseId: "lease_missing", candidates: [missingRun] }),
      finalizeRunWorkspaceCleanup: async () => ({ state: "completed" }),
    });
    assert.equal(missing.selectedCount, 1);
    assert.equal(missing.logicalDeletedBytes, 0);
    assert.equal(missing.failures.length, 0);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("runner cleanup reports percent pressure, thresholds, and bounded policy exclusions", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "studioops-runner-pressure-report-"));
  const root = await realpath(temporaryRoot);
  try {
    const workspaceRoot = path.join(root, "workspaces");
    const dataPath = path.join(root, "data");
    const oldPath = path.join(workspaceRoot, "demo", "run_old-old");
    await mkdir(oldPath, { recursive: true });
    await writeFile(path.join(oldPath, "payload"), "measured before cleanup\n");
    const nowMs = Date.parse("2026-08-17T00:00:00.000Z");
    const state = {
      meta: {},
      projects: [{ id: "project_1", key: "demo", repoPath: path.join(root, "source") }],
      runs: [
        { id: "run_old", projectId: "project_1", projectKey: "demo", status: "failed", branchName: "old", workspaceStrategy: "clone", workspacePath: oldPath, completedAt: new Date(nowMs - 48 * 3_600_000).toISOString() },
        { id: "run_young", projectId: "project_1", projectKey: "demo", status: "failed", branchName: "young", workspaceStrategy: "clone", workspacePath: path.join(workspaceRoot, "demo", "run_young-young"), completedAt: new Date(nowMs - 1 * 3_600_000).toISOString() },
        { id: "run_active", projectId: "project_1", projectKey: "demo", status: "running", branchName: "active", workspaceStrategy: "clone", workspacePath: path.join(workspaceRoot, "demo", "run_active-active"), updatedAt: new Date(nowMs - 48 * 3_600_000).toISOString() },
        { id: "run_artifact", projectId: "project_1", projectKey: "demo", status: "failed", branchName: "artifact", workspaceStrategy: "clone", workspacePath: path.join(workspaceRoot, "candidates", "run_artifact-artifact"), completedAt: new Date(nowMs - 48 * 3_600_000).toISOString() },
      ],
    };
    const percentPressure = async ({ path: target }) => ({
      path: target,
      availableBytes: 900_000,
      totalBytes: 1_000_000,
      availablePercent: 1,
      minAvailableBytes: 100,
      minAvailablePercent: 5,
      pressure: true,
    });

    const report = await runWorkspaceCleanup({
      state,
      workspaceRoot,
      dataPath,
      sameVolume: true,
      workspaceRetention: {
        retainForHours: { failed: 336 },
        pressureMinAgeHours: 24,
      },
      readDiskAvailability: percentPressure,
      nowMs,
    });

    assert.equal(report.selectedCount, 1, JSON.stringify(report));
    assert.equal(report.remainingShortfall.pressure, true);
    assert.equal(report.remainingShortfall.bytes, 0);
    assert.equal(report.remainingShortfall.percentPoints, 4);
    assert.equal(report.policy.thresholds.data.minAvailablePercent, 5);
    assert.equal(report.selection.selectedCount, 1);
    assert.equal(report.selection.excludedByReason.minimum_age_not_reached, 1);
    assert.equal(report.selection.excludedByReason.nonterminal_run, 1);
    assert.equal(report.selection.excludedByReason.protected_candidate_artifact_path, 1);
    assert.equal(report.skippedCount, 3);
    await assert.rejects(() => lstat(oldPath), { code: "ENOENT" });
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("runner claims after recoverable pressure cleanup but pauses for persistent pressure or disk recovery", async () => {
  const state = { meta: {}, projects: [], runs: [] };
  const resolvedReports = [
    { availableBytes: 1, availablePercent: 0.1, pressure: true },
    { availableBytes: 1, availablePercent: 0.1, pressure: true },
    { availableBytes: 100, availablePercent: 10, pressure: false },
    { availableBytes: 100, availablePercent: 10, pressure: false },
  ];
  let claims = 0;
  const resolved = await runQueuedRuns({
    state,
    workspaceRoot: "/tmp/workspaces",
    dataPath: "/tmp/data",
    workspaceRetention: { enabled: true },
    readDiskAvailability: cleanupDiskReader(resolvedReports),
    reconcileStaleRuns: async () => [],
    claimRuns: async () => { claims += 1; return []; },
    runGitHubRemoteRecoveryProbes: async () => [],
  });
  assert.equal(resolved.paused, undefined);
  assert.equal(claims, 1);

  const persistent = await runQueuedRuns({
    state,
    workspaceRoot: "/tmp/workspaces",
    dataPath: "/tmp/data",
    workspaceRetention: { enabled: true },
    disk: { availableBytes: 1, availablePercent: 0.1, minAvailableBytes: 100, minAvailablePercent: 2, pressure: true },
    reconcileStaleRuns: async () => [],
    claimRuns: async () => { throw new Error("claim must not run"); },
    runGitHubRemoteRecoveryProbes: async () => [],
  });
  assert.equal(persistent.paused, true);
  assert.equal(persistent.pauseReason, "disk_space_below_safety_threshold");

  const recoveryState = { ...state, meta: { diskRecovery: { state: "awaiting_watchdog_health" }, operatorPause: { active: true } } };
  const recovery = await runQueuedRuns({
    state: recoveryState,
    workspaceRoot: "/tmp/workspaces",
    dataPath: "/tmp/data",
    workspaceRetention: { enabled: true },
    disk: { availableBytes: 100, availablePercent: 10, minAvailableBytes: 1, minAvailablePercent: 1, pressure: false },
    reconcileStaleRuns: async () => [],
    claimRuns: async () => { throw new Error("claim must not run"); },
    runGitHubRemoteRecoveryProbes: async () => [],
  });
  assert.equal(recovery.pauseReason, "disk_recovery_awaiting_watchdog_health");
  assert.equal(recoveryState.meta.operatorPause.active, true);

  const incidentState = { ...state, meta: { diskPressureIncident: { id: "disk_incident_1", state: "awaiting_health", generation: 2 } } };
  const incident = await runQueuedRuns({
    state: incidentState,
    workspaceRoot: "/tmp/workspaces",
    dataPath: "/tmp/data",
    workspaceRetention: { enabled: true },
    disk: { availableBytes: 100, availablePercent: 10, minAvailableBytes: 1, minAvailablePercent: 1, pressure: false },
    reconcileStaleRuns: async () => [],
    claimRuns: async () => { throw new Error("claim must not run"); },
    runGitHubRemoteRecoveryProbes: async () => [],
  });
  assert.equal(incident.paused, true);
  assert.equal(incident.pauseReason, "disk_recovery_in_progress");
});


test("review handoff requires the admitted stage, cycle and SHA even after the task advances", () => {
  const run = { id: "run_review_identity", taskId: "task_review_identity", group: "reviewer", role: "qa-reviewer",
    reviewStageKey: "backend", reviewStageStatus: "backend_review", candidateCycle: 2,
    reviewSubjectSha: "a".repeat(40), startedAt: "2026-11-06T10:00:00.000Z" };
  const task = { id: run.taskId, status: "frontend_review", reviewCycle: 2, reviewSubjectCycle: 2, reviewSubjectSha: run.reviewSubjectSha };
  const review = { id: "review_admitted", taskId: run.taskId, role: run.role, stageKey: "backend", status: "backend_review", cycle: 2,
    candidateCycle: 2, subjectSha: run.reviewSubjectSha, outcome: "approved", createdAt: "2026-11-06T10:00:01.000Z" };
  assert.equal(successfulHandoffFailure({ reviews: [review] }, run, task), "");
  for (const patch of [
    { subjectSha: "b".repeat(40) }, { candidateCycle: 1 },
    { stageKey: "frontend", status: "frontend_review" }, { status: "regression_review" },
    { role: "other-reviewer" }, { outcome: "pending" }, { createdAt: "2026-11-06T09:59:00.000Z" },
    { invalidatedAt: "2026-11-06T10:00:02.000Z" }, { invalidation: { action: "request_changes" } }, { cycle: 1 },
  ]) assert.equal(successfulHandoffFailure({ reviews: [{ ...review, ...patch }] }, run, task), "review_outcome_missing");
  for (const patch of [{ reviewSubjectSha: "b".repeat(40) }, { reviewSubjectCycle: 1 }, { reviewCycle: 1 },
    { evidenceInvalidations: [{ invalidationIds: [review.id] }] }]) {
    assert.equal(successfulHandoffFailure({ reviews: [review] }, run, { ...task, ...patch }), "review_outcome_missing");
  }
  for (const patch of [{ candidateCycle: 0 }, { reviewSubjectSha: "" }, { reviewStageKey: "" }, { reviewStageStatus: "" }, { startedAt: "" }]) {
    assert.equal(successfulHandoffFailure({ reviews: [review] }, { ...run, ...patch }, task), "review_outcome_missing");
  }
});

test("stale PR recovery preserves unsettled candidate authority without mutation", () => {
  for (const binding of [ { candidateId: "candidate_old" }, { qaBundleId: "bundle_old" }, { qaDecision: { outcome: "approved" } }, {} ]) {
    const run = builderRun({ status: "running" });
    const state = { tasks: [{ id: run.taskId, branchName: run.branchName, prUrl: run.prUrl, ...binding }],
      runs: [run], reviews: [], events: [], candidates: Object.keys(binding).length ? [] : [
        { id: "candidate_old", status: "qa_passed", manifest: { sources: [{ taskId: run.taskId }] } }
      ] };
    const before = structuredClone(state);
    assert.throws(() => remediateStaleLinkedPrInState(state, run, {
      expectedPrUrl: run.prUrl, expectedBranch: run.branchName, newBranch: "codex/demo-r1", baseSha: "b".repeat(40), defaultBranch: "main",
    }), /candidate authority reconciliation/);
    assert.deepEqual(state, before);
  }
});

test("local stale PR authority failures are not classified as provider outages", () => {
  assert.equal(classifyRunFailureReason({}, "sdk_error", "Review review_1 history is immutable."), "execution_failed");
  assert.equal(classifyRunFailureReason({}, "sdk_error", "Stale-PR remediation requires candidate authority reconciliation before branch recovery."), "execution_failed");
  assert.equal(classifyRunFailureReason({}, "sdk_error", "Connection temporarily unavailable"), "provider_unavailable");
});
