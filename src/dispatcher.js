import {
  architectureIsCompleteInState,
  cycleLimitLeadReviewApplies,
  cycleLimitOwnerReviewApplies,
  currentReviewCandidateCycle,
  diskPressureIncidentIsActive,
  earliestIncompleteRequiredReviewStage,
  findProject,
  findTask,
  generatePrompt,
  mutateState,
  mutateScopeDispatchState,
  readState,
  readStateReadOnly,
  resetAutomationCircuitInState,
  reviewHandoffCandidateKey,
  reviewStagesForTask,
  taskAutomationCircuitIsCurrent,
  taskDependenciesAreProjectLocal,
  workflowSnapshotForTask,
  persistCreditAdmissionPauseInState,
  recoverCreditAdmissionPauseInState,
  recoverPrepaidCreditCircuitInState,
} from "./store.js";
import { laneProfile, laneProfilesConflict, repositoryConflictIdentity } from "./work-lanes.js";
import { compactPromptPacket, executionAttemptKey, resolveExecutionPolicy } from "./execution-policy.js";
import { assessCreditAdmission, requestCodexCreditSnapshot } from "./credit-policy.js";
import { runConsumesExecutionCapacity } from "./runner.js";
import {
  INSTALLED_AUTOMATION_CAPACITY,
  normalizeGlobalRunAdmission,
  normalizeProjectRunAdmissionPolicy,
} from "./config.js";
import { impactScopeDigest, resolveProjectImpactPlan } from "./impact-planner.js";
import {
  failureActionIdentity,
  failureFingerprint,
  normalizeFailureProvider,
  selectFailureIncident,
} from "./failure-containment.js";
import { readFailureIncidents } from "./state-database.js";
import { createCreditReservationPlan, creditFallbackAttemptKey, assessCreditReservation,
  reserveCreditSelection, sanitizedCreditAdmission, updateCreditExhaustionState } from "./credit-reservations.js";

const DISPATCHABLE_ACTIONS = new Set([
  "start_architecture",
  "start_builder",
  "start_builder_fix",
  "return_to_builder",
  "start_review",
  "continue_review",
  "qa_integration_blocked",
  "notify_qa_review",
  "notify_owner",
  "unblock_task",
]);

const ACTIVE_RUN_STATUSES = new Set(["queued", "running"]);
const FINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled"]);
const ARCHITECTURE_GATED_ACTIONS = new Set([
  "start_builder",
  "start_builder_fix",
  "return_to_builder",
  "unblock_task",
]);
const REVIEW_ACTIONS = new Set(["start_review", "continue_review"]);
const REVIEW_HANDOFF_ACTIONS = new Set(["notify_owner", "notify_qa_review", "qa_bundle_ready"]);

const DEFAULTS = {
  provider: "prompt-outbox",
  maxDispatchesPerSweep: 6,
  builderConcurrency: INSTALLED_AUTOMATION_CAPACITY.builderConcurrency,
  architectConcurrency: 1,
  reviewerConcurrency: INSTALLED_AUTOMATION_CAPACITY.reviewerConcurrency,
  ownerConcurrency: 10,
};

export function resolveDispatcherProvider(input = {}) {
  const candidates = [
    input.requestedProvider,
    input.dispatcherProvider,
    input.runnerProvider,
    "prompt-outbox",
  ];
  return candidates
    .map((value) => String(value || "").trim())
    .find(Boolean);
}

function nextId(items, prefix) {
  const max = (items || [])
    .map((item) => String(item.id || ""))
    .filter((id) => id.startsWith(`${prefix}_`))
    .map((id) => Number(id.split("_")[1]))
    .filter(Number.isFinite)
    .reduce((highest, value) => Math.max(highest, value), 0);
  return `${prefix}_${max + 1}`;
}

function normalizeList(value) {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (!value) return [];
  return String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function runGroupFor(action) {
  const role = String(action.role || "").toLowerCase();
  if (action.type === "start_architecture" || role.includes("architect")) return "architect";
  if (
    action.type === "notify_owner"
    || action.type === "notify_qa_review"
    || action.type === "qa_bundle_ready"
    || role === "owner"
  ) return "owner";
  if (role.includes("review")) return "reviewer";
  return "builder";
}

function concurrencyLimitFor(group, options) {
  if (group === "architect") return Number(options.architectConcurrency || DEFAULTS.architectConcurrency);
  if (group === "reviewer") return Number(options.reviewerConcurrency || DEFAULTS.reviewerConcurrency);
  if (group === "owner") return Number(options.ownerConcurrency || DEFAULTS.ownerConcurrency);
  return Number(options.builderConcurrency || DEFAULTS.builderConcurrency);
}

function dispatchStatusFor(action) {
  if (["notify_owner", "notify_qa_review", "qa_bundle_ready"].includes(action.type)) return "notified";
  if (action.type === "unblock_task") return "queued";
  return "queued";
}

function taskStatusFor(action) {
  if (["notify_owner", "notify_qa_review", "qa_bundle_ready", "qa_integration_blocked"].includes(action.type)) return "";
  if (action.type === "unblock_task") return "queued";
  if (action.type === "start_architecture") return "architecture_pending";
  if (action.type === "start_builder" || action.type === "start_builder_fix" || action.type === "return_to_builder") {
    return "queued";
  }
  return action.nextStatus || "";
}

function dispatchKeyFor(task, action) {
  const cycle = Number(task.reviewCycle || 0);
  const candidateCycle = currentReviewCandidateCycle(task);
  const subjectSha = task.reviewSubjectSha || "no-subject";
  const status = ["notify_owner", "notify_qa_review", "qa_bundle_ready", "qa_integration_blocked"].includes(action.type)
    ? action.type
    : String(action.nextStatus || task.status || "");
  return `${task.id}:${cycle}:${candidateCycle}:${subjectSha}:${action.type}:${action.role || "system"}:${status}`;
}

function activeRunMatches(run, action, task) {
  if (run.taskId !== task.id) return false;
  if (["notify_owner", "notify_qa_review", "qa_bundle_ready"].includes(action.type)) {
    if (run.actionType !== action.type || FINAL_RUN_STATUSES.has(run.status)) return false;
    if (run.projectId && run.projectId !== task.projectId) return false;
    const candidate = reviewHandoffCandidateKey(task.reviewSubjectSha, currentReviewCandidateCycle(task));
    const previous = reviewHandoffCandidateKey(run.reviewSubjectSha, run.candidateCycle);
    // History without an exact identity is ambiguous: don't replay a legacy handoff.
    // Otherwise only that same candidate's notice can suppress a new handoff.
    return !candidate || !previous || candidate === previous;
  }
  if (!ACTIVE_RUN_STATUSES.has(run.status)) return false;
  if (run.role !== action.role) return false;
  if (
    run.group === "reviewer"
    && task.reviewSubjectSha
    && (
      run.reviewSubjectSha !== task.reviewSubjectSha
      || Number(run.candidateCycle || 0) !== currentReviewCandidateCycle(task)
    )
  ) {
    return false;
  }
  return run.group === runGroupFor(action);
}

export function executionAttemptWasConsumed(run = {}) {
  if (run.attemptConsumed === false) return false;
  if (run.status === "cancelled") return Boolean(run.startedAt);
  return ["running", "completed", "failed"].includes(run.status);
}

function currentStageIncidents(task, action, options) {
  // The durable ledger, including verified recovery generations and equivalent
  // SDK/CLI/action identities, owns attempts. Historical/cancelled run totals
  // cannot resurrect a repaired incident or manufacture attempt N > max.
  return [...new Set((options.failureIncidents || [])
    .filter(incident => incident.taskId === task.id).map(incident => incident.reasonCode))]
    .map(reasonCode => selectFailureIncident(options.failureIncidents, {
      taskId: task.id, action: failureActionIdentity(action),
      candidateIdentity: failureCandidateIdentity(task),
      provider: failureProviderFor(task, options), reasonCode,
    }))
    .filter(Boolean);
}

function currentStagePaidAttempts(task, action, options) {
  // One recovered launch may preclaim an earlier fault and then record its new
  // failure reason. Those are not two launches. Use the dominant current fault
  // counter; each fault's durable aggregate remains independently authoritative.
  return Math.max(0, ...currentStageIncidents(task, action, options)
    .map(match => match.paidAttempts));
}

function stageAttemptAdmission(state, task, action, options) {
  if (runGroupFor(action) === "owner") return null;
  const policy = resolveExecutionPolicy(task, action, options);
  const attemptKey = executionAttemptKey(task, action);
  const consumed = currentStagePaidAttempts(task, action, options);
  return consumed >= policy.maxAttempts
    ? { attemptKey, consumed, maxAttempts: policy.maxAttempts }
    : null;
}

function hasExistingDispatch(state, action, task) {
  const key = dispatchKeyFor(task, action);
  return (state.runs || []).some((run) => (
    (run.dispatchKey === key && !FINAL_RUN_STATUSES.has(run.status))
    || activeRunMatches(run, action, task)
  ));
}

function activeCounts(state) {
  return (state.runs || []).reduce((counts, run) => {
    if (!runConsumesExecutionCapacity(state, run)) return counts;
    const group = run.group || "builder";
    counts[group] = (counts[group] || 0) + 1;
    return counts;
  }, {});
}

function projectWipLimit(project) {
  const configured = Number(project?.wipPolicy?.maxActiveTasks || project?.maxActiveTasks || 0);
  return Number.isInteger(configured) && configured > 0 ? configured : 0;
}

function projectRunBudget(project) {
  const policy = normalizeProjectRunAdmissionPolicy(project?.wipPolicy || {});
  const maxActiveRuns = Number(policy.maxActiveRuns || 0);
  const runWindowMinutes = Number(policy.runWindowMinutes || 60);
  return {
    maxActiveRuns: Number.isInteger(maxActiveRuns) && maxActiveRuns > 0 ? maxActiveRuns : 0,
    maxRunsPerWindow: 0,
    runWindowMinutes: Number.isFinite(runWindowMinutes) && runWindowMinutes > 0 ? runWindowMinutes : 60,
    deprecatedTotalWindowAdmission: policy.deprecatedTotalWindowAdmission || null,
  };
}

function isWorkerRun(run) {
  return ACTIVE_RUN_STATUSES.has(run.status) || FINAL_RUN_STATUSES.has(run.status);
}

function projectRunCounts(state, projectId) {
  const projectRuns = (state.runs || []).filter((run) => (
    run.projectId === projectId
    && run.group !== "owner"
    && isWorkerRun(run)
  ));
  const active = projectRuns.filter((run) => runConsumesExecutionCapacity(state, run)).length;
  return { active };
}

function projectRunBudgetReason(state, project, action, selectedProjectRuns) {
  if (runGroupFor(action) === "owner") return "";
  if (!project) return "";
  const budget = projectRunBudget(project);
  if (!budget.maxActiveRuns) return "";
  const existing = projectRunCounts(state, project.id);
  const selected = Number(selectedProjectRuns.get(project.id) || 0);
  if (budget.maxActiveRuns && existing.active + selected >= budget.maxActiveRuns) {
    return "project_active_run_limit";
  }
  return "";
}

function globalRunBudgetReason(state, action, selectedWorkerRuns, options) {
  if (runGroupFor(action) === "owner") return "";
  if (!options.globalRunAdmission) return "";
  const budget = normalizeGlobalRunAdmission(options.globalRunAdmission);
  const workerRuns = (state.runs || []).filter((run) => run.group !== "owner");
  const active = workerRuns.filter((run) => runConsumesExecutionCapacity(state, run)).length;
  if (active + selectedWorkerRuns >= budget.maxActiveMeteredRuns) {
    return "global_active_run_limit";
  }
  return "";
}

function failureProviderFor(task, options) {
  const raw = options.failureProvider || task.preferredRunnerProvider || options.provider || "codex";
  if (raw === "prompt-outbox") return "codex";
  try {
    return normalizeFailureProvider(raw);
  } catch {
    return /codex|openai|sdk|cli/i.test(String(raw)) ? "codex" : "local";
  }
}

function failureCandidateIdentity(task = {}) {
  const candidate = task.candidateIdentity || {};
  return {
    candidateId: task.candidateId || "",
    commitSha: candidate.commitSha || task.reviewSubjectSha || "",
    treeSha: candidate.treeSha || "",
    baseSha: candidate.baseSha || "",
    manifestDigest: task.candidateManifestDigest || "",
    candidateCycle: candidate.candidateCycle || task.reviewSubjectCycle || 0,
  };
}

function durableFailureAdmissionReason(task, action, options, nowMs) {
  if (runGroupFor(action) === "owner") return null;
  const actionIdentity = failureActionIdentity(action);
  const provider = failureProviderFor(task, options);
  const candidateIdentity = failureCandidateIdentity(task);
  const matches = [...new Set((options.failureIncidents || []).filter((incident) => incident.taskId === task.id).map((incident) => incident.reasonCode))]
    .map((reasonCode) => selectFailureIncident(options.failureIncidents, {
      taskId: task.id, action: actionIdentity, candidateIdentity, provider, reasonCode,
    })).filter(Boolean);
  const blocking = matches.find(({ incident, paidAttempts }) => incident.state === "open" || paidAttempts >= 2)
    || matches.find(({ incident }) => incident.state === "backoff" && Date.parse(incident.backoffUntil || "") > nowMs);
  if (!blocking) return null;
  const matching = blocking.incident;
  if (matching.state === "open" || blocking.paidAttempts >= 2) {
    return { reason: "failure_circuit_open", incident: matching, actionIdentity, provider };
  }
  if (matching.state === "backoff" && Date.parse(matching.backoffUntil || "") > nowMs) {
    return { reason: "failure_backoff", incident: matching, actionIdentity, provider };
  }
  return null;
}

function totalWindowDeprecationDiagnostics(state, options) {
  const diagnostics = [];
  if (options.globalRunAdmission) {
    const globalPolicy = normalizeGlobalRunAdmission(options.globalRunAdmission);
    if (globalPolicy.deprecatedTotalWindowAdmission) {
      diagnostics.push({
        scope: "installation",
        code: "total_run_window_deprecated",
        status: "inert",
        ...globalPolicy.deprecatedTotalWindowAdmission,
      });
    }
  }
  for (const project of (state.projects || []).slice(0, 50)) {
    const policy = normalizeProjectRunAdmissionPolicy(project.wipPolicy || {});
    if (!policy.deprecatedTotalWindowAdmission) continue;
    diagnostics.push({
      scope: "project",
      projectId: project.id,
      projectKey: project.key || "",
      code: "total_run_window_deprecated",
      status: "inert",
      ...policy.deprecatedTotalWindowAdmission,
    });
  }
  return diagnostics;
}

function recentDuplicateCandidateStageReason(state, task, action, nowMs, options) {
  if (runGroupFor(action) === "owner") return "";
  if (!options.globalRunAdmission) return "";
  const key = dispatchKeyFor(task, action);
  const windowMinutes = normalizeGlobalRunAdmission(options.globalRunAdmission).runWindowMinutes;
  const windowStart = nowMs - windowMinutes * 60 * 1000;
  const duplicate = (state.runs || []).reduce((latest, run) => {
    if (run.dispatchKey !== key || !FINAL_RUN_STATUSES.has(run.status)) return latest;
    const finished = Date.parse(run.completedAt || run.updatedAt || run.createdAt || "");
    if (!Number.isFinite(finished) || finished < windowStart || finished > nowMs) return latest;
    if (!latest || finished >= latest.finished) return { run, finished };
    return latest;
  }, null)?.run;
  if (!duplicate) return "";
  if (
    duplicate.status === "failed"
    && duplicate.exitCode
    && duplicate.exitCode === task.lastAutomationFailure
  ) {
    const retryAt = Date.parse(task.retryNotBefore || "");
    return Number.isFinite(retryAt) && retryAt > nowMs ? "retry_backoff" : "";
  }
  return duplicate.status === "completed" ? "duplicate_candidate_stage" : "";
}

function activeProjectTaskCount(state, projectId) {
  return new Set((state.tasks || [])
    .filter((task) => task.projectId === projectId)
    .filter((task) => ["queued", "in_progress", "builder_review", "backend_review", "frontend_review", "accessibility_review", "regression_review", "lead_review", "needs_changes"].includes(task.status))
    .map((task) => task.id)).size;
}

function effectiveGroupCapacity(options, initialCounts, finalCounts) {
  return Object.fromEntries(["architect", "builder", "reviewer", "owner"].map((group) => {
    const limit = concurrencyLimitFor(group, options);
    const active = Number(initialCounts[group] || 0);
    const selected = Math.max(0, Number(finalCounts[group] || 0) - active);
    return [group, {
      configuredLimit: limit,
      active,
      selected,
      available: Math.max(0, limit - active - selected),
    }];
  }));
}

function skippedConstraint(reason) {
  if (String(reason || "").endsWith("_concurrency_limit")) return "concurrency_limit";
  if (String(reason || "").startsWith("lane_conflict:")) return "lane_or_file_scope_conflict";
  return "policy_or_state";
}

function activeLaneProfiles(state, selected = []) {
  const activeRuns = (state.runs || [])
    .filter((run) => runConsumesExecutionCapacity(state, run))
    .map((run) => {
      const task = findTask(state, run.taskId);
      if (!task) return null;
      const profile = laneProfile(task, run);
      return {
        id: run.id,
        taskId: run.taskId,
        projectId: run.projectId || task.projectId,
        ...repositoryConflictIdentity(findProject(state, run.projectId || task.projectId)),
        lane: profile.lane,
        conflictGroup: profile.conflictGroup,
        fileScope: profile.fileScope,
        fileScopeExplicit: profile.fileScopeExplicit,
      };
    })
    .filter(Boolean);

  const selectedRuns = selected.map((item) => ({
    id: item.action.id,
    taskId: item.task.id,
    projectId: item.task.projectId,
    ...repositoryConflictIdentity(findProject(state, item.task.projectId)),
    lane: item.profile.lane,
    conflictGroup: item.profile.conflictGroup,
    fileScope: item.profile.fileScope,
    fileScopeExplicit: item.profile.fileScopeExplicit,
  }));

  return [...activeRuns, ...selectedRuns];
}

function findLaneConflict(state, selected, action, task) {
  const profile = laneProfile(task, action);
  const current = {
    id: action.id,
    taskId: task.id,
    projectId: task.projectId,
    ...repositoryConflictIdentity(findProject(state, task.projectId)),
    lane: profile.lane,
    conflictGroup: profile.conflictGroup,
    fileScope: profile.fileScope,
    fileScopeExplicit: profile.fileScopeExplicit,
  };
  const conflict = activeLaneProfiles(state, selected).find((item) => laneProfilesConflict(current, item));
  return conflict ? { conflict, profile } : { conflict: null, profile };
}

function needsUnknownCreditSnapshotRetry(state, actions, options) {
  if (options.dryRun) return false;
  return (actions || []).some((action) => {
    if (!DISPATCHABLE_ACTIONS.has(action.type) || runGroupFor(action) === "owner") return false;
    if (!projectAllowed(action, options)) return false;
    const task = findTask(state, action.taskId);
    if (!task || task.automationCircuit?.state === "open") return false;
    if (hasExistingDispatch(state, action, task)) return false;
    if (action.taskStatus && task.status !== action.taskStatus) return false;
    if (reviewDispatchSafetyReason(state, task, action)) return false;
    if (preCreditDispatchSafetyReason(state, task, action, options)) return false;
    const executionPolicy = resolveExecutionPolicy(task, action, options);
    const admission = assessCreditAdmission(
      options.creditSnapshot,
      executionPolicy,
      options.creditPolicy,
      { knownExhaustion: state.meta?.creditObservedExhaustion },
    );
    return admission.fallbackUsed && ["unknown", "stale"].includes(admission.snapshotStatus);
  });
}

async function claimCreditTelemetryProbe(input, policy) {
  const mutate = input.state ? async mutator => mutator(input.state) : mutateState;
  const nowMs = Number(input.nowMs || Date.now());
  const interval = Math.max(30_000, Number(policy?.refreshIntervalMs || 300_000));
  return mutate(state => {
    state.meta ||= {};
    const prior = state.meta.creditTelemetryProbe;
    if (Date.parse(prior?.nextAllowedAt || "") > nowMs) return false;
    state.meta.creditTelemetryProbe = {
      schemaVersion: 1, claimedAt: new Date(nowMs).toISOString(),
      nextAllowedAt: new Date(nowMs + interval).toISOString(),
    };
    return true;
  }, { operationName: "credit.claim_telemetry_probe" });
}

function preCreditDispatchSafetyReason(state, task, action, options) {
  if (!taskDependenciesAreProjectLocal(state, task)) return "dependency_project_scope_invalid";
  if (task.operatorIntake) {
    if (task.automationBlocker || (task.dependsOnTaskIds || []).some((id) => !state.tasks.some((item) => item.id === id && ["done", "closed", "merged", "deployed", "approved"].includes(item.status)))) return "operator_candidate_waiting";
    if (action.type === "start_builder" && task.status !== "needs_changes") return "operator_candidate_stale_builder";
    if (action.type.startsWith("start_") && action.taskStatus && action.taskStatus !== task.status) return "operator_candidate_stale_action";
  }
  const group = runGroupFor(action);
  if (group === "owner") return "";
  if (task.workerHandoffBlock) return "worker_handoff_blocked";
  if (
    ARCHITECTURE_GATED_ACTIONS.has(action.type)
    && task.architectureRequired
    && !architectureIsCompleteInState(state, task)
  ) return "architecture_handoff_invalid";
  if (state.meta?.operatorPause?.active && !options.ignoreOperatorPause) {
    return "operator_pause";
  }
  if (diskPressureIncidentIsActive(state.meta?.diskPressureIncident) && !options.ignoreDiskPressureIncident) {
    return "disk_recovery_in_progress";
  }
  const project = findProject(state, task.projectId);
  if (project?.automationCircuit?.state === "open") return "project_circuit_open";
  if (task.automationCircuit?.state === "open") return "task_circuit_open";
  if (stageAttemptAdmission(state, task, action, options)) return "attempt_budget_exhausted";
  return "";
}

function openExhaustedStageCircuits(state, actions, skipped, options, now) {
  const opened = [];
  for (const item of skipped) {
    if (item.reason !== "attempt_budget_exhausted" || opened.includes(item.taskId)) continue;
    const task = findTask(state, item.taskId);
    const action = skippedAction(actions, item);
    if (!task || !action || task.automationCircuit?.state === "open") continue;
    const admission = stageAttemptAdmission(state, task, action, options);
    if (!admission) continue;
    const snapshot = workflowSnapshotForTask(task);
    task.automationCircuit = {
      state: "open", scope: "task", reasonCode: "attempt_budget_exhausted",
      normalizedReason: "The workflow stage exhausted its worker-launch budget.",
      failureFingerprint: admission.attemptKey,
      attemptsConsumed: admission.consumed, maxAttempts: admission.maxAttempts,
      admissionAction: { type: action.type, role: action.role },
      openedAt: now, snapshot,
      nextCheapProbe: "Inspect the preserved stage run and verify a concrete repair before recovery; no model was launched.",
      resumeAction: `studioops circuit-reset --task ${task.id} --expected-opened-at ${now} --reason verified`,
    };
    task.automationBlocker = {
      type: "circuit", reason: "attempt_budget_exhausted", blockedAt: now,
      attempts: admission.consumed, resumeStatus: task.status,
    };
    task.status = "blocked";
    task.updatedAt = now;
    state.comments.push({
      id: nextId(state.comments, "comment"), taskId: task.id,
      author: "StudioOps Dispatcher", createdAt: now,
      body: `Stage launch budget exhausted (${admission.consumed}/${admission.maxAttempts}). No new run was created. Inspect the preserved failure and record a verified repair before recovery.`,
    });
    state.events.push({
      id: nextId(state.events, "event"), type: "stage_attempt_budget_exhausted",
      taskId: task.id, projectId: task.projectId, createdAt: now,
      attemptKey: admission.attemptKey, attemptsConsumed: admission.consumed,
      maxAttempts: admission.maxAttempts,
    });
    opened.push(task.id);
  }
  return opened;
}

function recoverStageAttemptCircuitsInState(state, actions, options, now) {
  const recovered = [];
  const requested = new Set(actions.filter(action => projectAllowed(action, options)).map(action => action.taskId));
  const loaded = new Set(options.failureIncidentTaskIds || []);
  for (const task of state.tasks || []) {
    const circuit = task.automationCircuit;
    if (task.workerHandoffBlock || circuit?.state !== "open" || circuit.reasonCode !== "attempt_budget_exhausted"
      || !circuit.admissionAction || !taskAutomationCircuitIsCurrent(task)
      || !requested.has(task.id) || !loaded.has(task.id)) continue;
    const action = circuit.admissionAction;
    const policy = resolveExecutionPolicy(task, action, options);
    const paidAttempts = currentStagePaidAttempts(task, action, options);
    const verifiedRecovery = currentStageIncidents(task, action, options).some(({ incident }) => (
      incident.history.some(event => event.type === "evidence_verified")
    ));
    const materialChange = policy.maxAttempts > circuit.maxAttempts
      || (verifiedRecovery && paidAttempts < circuit.attemptsConsumed);
    if (!materialChange || paidAttempts >= policy.maxAttempts
      || durableFailureAdmissionReason(task, action, options, Date.parse(now))) continue;
    resetAutomationCircuitInState(state, {
      task: task.id, expectedOpenedAt: circuit.openedAt, expectedSnapshot: circuit.snapshot,
      reason: "Changed stage policy or verified durable recovery now admits this unchanged workflow.",
      author: "StudioOps Dispatcher", automatic: true, now,
    });
    recovered.push(task.id);
  }
  return recovered;
}

function dispatchSafetyAssessment(state, task, action, options, planning) {
  const preCreditReason = preCreditDispatchSafetyReason(state, task, action, options);
  if (preCreditReason) return { reason: preCreditReason };
  if (runGroupFor(action) === "owner") return { reason: "" };
  const executionPolicy = resolveExecutionPolicy(task, action, options);
  let creditAdmission = assessCreditAdmission(
    options.creditSnapshot,
    { ...executionPolicy, labels: task.labels },
    options.creditPolicy,
    { knownExhaustion: state.meta?.creditObservedExhaustion },
  );
  if (creditAdmission.fallbackUsed || creditAdmission.fundingMode === "prepaid") creditAdmission = assessCreditReservation({ ...creditAdmission,
    maxAttempts: Math.min(executionPolicy.maxAttempts, creditAdmission.maxAttempts || executionPolicy.maxAttempts),
  }, planning, {
    taskId: task.id, attemptKey: creditFallbackAttemptKey(task, action, planning.incidentsByTask.get(task.id) || []),
    retryEvidence: options.creditSnapshotRetryEvidence,
  });
  if (
    executionPolicy.costBudget > 0
    && Number(creditAdmission.estimatedCredits || 0) > executionPolicy.costBudget
  ) return { reason: "task_budget:estimated_cost_exceeds_budget", creditAdmission };
  if (!creditAdmission.allowed) return { reason: `credit_gate:${creditAdmission.code}`, creditAdmission };
  return { reason: "", creditAdmission };
}

function openCreditAdmissionCircuits(state, actions, skipped, options, now) {
  const openedTaskIds = new Set();
  for (const item of skipped || []) {
    const creditGate = String(item.reason || "").startsWith("credit_gate:");
    const taskBudgetGate = String(item.reason || "").startsWith("task_budget:");
    if ((!creditGate && !taskBudgetGate) || openedTaskIds.has(item.taskId)) continue;
    if (creditGate && (item.creditAdmission?.fallbackUsed || item.creditAdmission?.fundingMode === "prepaid")) continue;
    const task = findTask(state, item.taskId);
    const action = skippedAction(actions, item);
    if (!task || !action || task.automationCircuit?.state === "open") continue;
    const executionPolicy = resolveExecutionPolicy(task, action, options);
    const admission = item.creditAdmission || assessCreditAdmission(
      options.creditSnapshot,
      executionPolicy,
      options.creditPolicy,
      { knownExhaustion: state.meta?.creditObservedExhaustion },
    );
    const resumeStatus = task.status;
    const snapshot = workflowSnapshotForTask(task);
    task.status = "blocked";
    task.assignedAgentRole = "owner";
    task.retryNotBefore = "";
    const blockerCode = taskBudgetGate ? String(item.reason).split(":")[1] : admission.code;
    task.lastAutomationFailure = blockerCode;
    task.automationBlocker = {
      type: "circuit",
      reason: blockerCode,
      actionType: action.type,
      modelTier: admission.tier,
      estimatedCredits: admission.estimatedCredits,
      minRemainingPercent: admission.minRemainingPercent,
      resumeStatus,
      blockedAt: now,
      retryAt: "",
    };
    task.automationCircuit = {
      state: "open",
      scope: "task",
      reasonCode: taskBudgetGate ? "task_cost_budget_insufficient" : "credit_budget_insufficient",
      normalizedReason: taskBudgetGate
        ? `StudioOps did not start ${action.type} because its estimated ${admission.estimatedCredits}-credit cost exceeds the task budget ${executionPolicy.costBudget}.`
        : `StudioOps did not start ${action.type} because the ${admission.tier} quality tier failed credit admission (${admission.code}).`,
      failureFingerprint: `${task.id}:${action.type}:${admission.tier}:${blockerCode}`,
      attemptsConsumed: 0,
      maxAttempts: 0,
      snapshot,
      openedAt: now,
      nextCheapProbe: taskBudgetGate
        ? "Review the task cost budget without launching a model run."
        : "Check current Codex usage limits without launching a model run.",
      resumeAction: `studioops circuit-reset --task ${task.id} --expected-opened-at ${now} --reason ${taskBudgetGate ? "budget_updated" : "credits_verified"}`,
      remediation: taskBudgetGate
        ? "Increase the task cost budget or reduce the approved execution tier after owner review, then reset this task circuit."
        : "Wait for quota reset, add credits, or update the configured budget after review; then reset this task circuit.",
    };
    task.updatedAt = now;
    const remaining = Number.isFinite(admission.remainingPercent)
      ? `${admission.remainingPercent}%`
      : "unknown";
    state.comments.push({
      id: nextId(state.comments, "comment"),
      taskId: task.id,
      author: "StudioOps Budget Controller",
      body: taskBudgetGate
        ? `Run suppressed before model launch. Estimated run budget: ${admission.estimatedCredits} credits. Task cost budget: ${executionPolicy.costBudget}. StudioOps did not silently exceed the task budget. Update the approved budget, then run \`${task.automationCircuit.resumeAction}\`.`
        : `Run suppressed before model launch. Required tier: ${admission.tier}. Admission result: ${admission.code}. Estimated run budget: ${admission.estimatedCredits} credits. Remaining quota headroom: ${remaining}. StudioOps did not downgrade the task. Verify credits or quota, then run \`${task.automationCircuit.resumeAction}\`.`,
      createdAt: now,
    });
    state.events.push({
      id: nextId(state.events, "event"),
      type: taskBudgetGate ? "task_budget_blocked" : "credit_admission_blocked",
      projectId: task.projectId,
      taskId: task.id,
      message: taskBudgetGate
        ? `${task.title}: estimated cost exceeds task budget`
        : `${task.title}: ${admission.tier} tier blocked by ${admission.code}`,
      createdAt: now,
    });
    openedTaskIds.add(task.id);
  }
  return openedTaskIds;
}

export function recoverAffordableCreditCircuitsInState(state, options = {}, input = {}) {
  const snapshot = options.creditSnapshot;
  if (!options.creditPolicy?.enabled) return [];
  const now = input.now || new Date().toISOString();
  const recovered = [];

  for (const task of state.tasks || []) {
    const circuit = task.automationCircuit;
    const blocker = task.automationBlocker;
    if (
      task.workerHandoffBlock
      || circuit?.state !== "open"
      || circuit.reasonCode !== "credit_budget_insufficient"
      || blocker?.type !== "circuit"
      || !taskAutomationCircuitIsCurrent(task)
    ) continue;

    const admission = assessCreditAdmission(
      snapshot,
      { modelTier: blocker.modelTier },
      options.creditPolicy,
      { knownExhaustion: state.meta?.creditObservedExhaustion, evaluatedAt: now },
    );
    if (!admission.allowed || admission.fallbackUsed || !["available", "recovered"].includes(admission.snapshotStatus)) continue;

    if (admission.fundingMode === "prepaid") {
      const action = { type: blocker.actionType, role: circuit.snapshot?.assignedAgentRole || "builder" };
      if (!(options.failureIncidentTaskIds || []).includes(task.id)
        || currentStagePaidAttempts(task, action, options) > 0
        || durableFailureAdmissionReason(task, action, options, Date.parse(now))) continue;
      const reservation = assessCreditReservation(admission, createCreditReservationPlan(state,
        run => runConsumesExecutionCapacity(state, run, options), options.failureIncidents,
        run => runConsumesExecutionCapacity(state, run, { ...options, project: undefined, projects: undefined })), { taskId: task.id });
      if (!reservation.allowed || !recoverPrepaidCreditCircuitInState(state, task, { creditAdmission: reservation, now })) continue;
      recovered.push(task.id);
      continue;
    }
    resetAutomationCircuitInState(state, {
      task: task.id,
      expectedOpenedAt: circuit.openedAt,
      reason: `Fresh credit telemetry admitted the unchanged ${admission.tier} workflow at ${admission.remainingPercent}% remaining quota.`,
      author: "StudioOps Budget Controller",
      automatic: true,
      now,
    });
    task.automationCircuit.recoveryEvidence = {
      snapshotStatus: admission.snapshotStatus,
      snapshotSource: admission.snapshotSource,
      snapshotObservedAt: admission.snapshotObservedAt,
      tier: admission.tier,
      remainingPercent: Number.isFinite(admission.remainingPercent)
        ? admission.remainingPercent
        : null,
      decision: admission.code,
    };
    state.events.push({
      id: nextId(state.events, "event"),
      type: "credit_admission_recovered",
      projectId: task.projectId,
      taskId: task.id,
      message: `${task.title}: fresh credit telemetry restored ${task.status}; dispatch remains eligible for the next sweep.`,
      createdAt: now,
    });
    recovered.push(task.id);
  }
  return recovered;
}

function resolveReviewTargetStage(stages, task, action) {
  const targetStatus = String(
    action.nextStatus
    || action.taskStatus
    || task.status
    || "",
  );
  if (targetStatus) {
    const statusStage = stages.find((stage) => stage.status === targetStatus) || null;
    if (statusStage) {
      if (action.role && statusStage.role !== action.role) {
        return { stage: null, reason: "review_stage_role_mismatch" };
      }
      return { stage: statusStage, reason: "" };
    }
    if (action.nextStatus) {
      return { stage: null, reason: "review_stage_unknown" };
    }
  }

  const roleStages = stages.filter((stage) => stage.role === action.role);
  if (roleStages.length > 1) {
    return { stage: null, reason: "review_stage_ambiguous" };
  }
  return {
    stage: roleStages[0] || null,
    reason: roleStages.length ? "" : "review_stage_unknown",
  };
}

function reviewDispatchSafetyReason(state, task, action) {
  if (!task.reviewSubjectSha && !REVIEW_ACTIONS.has(action.type)) return "";
  if (action.reviewSubjectSha && action.reviewSubjectSha !== task.reviewSubjectSha) {
    return "review_subject_changed";
  }
  if (
    action.candidateCycle
    && Number(action.candidateCycle) !== currentReviewCandidateCycle(task)
  ) {
    return "review_candidate_cycle_changed";
  }
  const project = findProject(state, task.projectId);
  if (!project) return "missing_project";
  const earliestRequiredStage = earliestIncompleteRequiredReviewStage(state, project, task);
  if (REVIEW_HANDOFF_ACTIONS.has(action.type)) {
    if (action.type === "notify_owner" && cycleLimitOwnerReviewApplies(state, project, task)) return "";
    return earliestRequiredStage
      ? `earlier_review_incomplete:${earliestRequiredStage.key}`
      : "";
  }
  if (!REVIEW_ACTIONS.has(action.type)) return "";
  const stages = reviewStagesForTask(project, task);
  const target = resolveReviewTargetStage(stages, task, action);
  if (target.reason) return target.reason;
  const targetStage = target.stage;
  const cycleLimitLeadReview = cycleLimitLeadReviewApplies(
    state,
    project,
    task,
    targetStage,
  );
  if (
    earliestRequiredStage
    && stages.indexOf(targetStage) > stages.indexOf(earliestRequiredStage)
    && !cycleLimitLeadReview
  ) {
    return `earlier_review_incomplete:${earliestRequiredStage.key}`;
  }
  return "";
}

function skippedAction(actions, skipped) {
  return (actions || []).find((action) => (
    (skipped.actionId && action.id === skipped.actionId)
    || (
      action.taskId === skipped.taskId
      && action.type === skipped.actionType
    )
  )) || null;
}

function ownerPrompt(action) {
  if (action.type === "notify_qa_review" || action.type === "qa_bundle_ready") {
    return `StudioOps local QA review requested.

Project: ${action.projectName}
Task: ${action.taskId} - ${action.taskTitle}
Task URL: ${action.taskUrl}
Feature branch: ${action.branchName || "(not recorded)"}
Pull request: ${action.prUrl || "(not recorded)"}
Integration branch: ${action.integrationBranch || "(not configured)"}

Reason:
${action.reason}

Local QA decision needed:
- Pull or build the non-production review/integration branch for this project.
- Visually test the task against its acceptance criteria and attached mockups.
- Review all tasks in the QA Review list for this project before approving production.
- If it fails local QA, move the task to needs_changes with concrete notes.
- If it passes local QA, record that result against the immutable candidate manifest; this handoff does not merge, tag, release, or deploy.
- Before production, make one separate explicit human release decision naming the full commit SHA, target host, candidate-manifest or artifact SHA-256 digest, successful exact-commit health-check time, and tested rollback commit or procedure.
- Automation must not merge or deploy on the owner's behalf.
`;
  }

  return `StudioOps owner handoff requested.

Project: ${action.projectName}
Task: ${action.taskId} - ${action.taskTitle}
Task URL: ${action.taskUrl}
Branch: ${action.branchName || "(not recorded)"}
PR: ${action.prUrl || "(not recorded)"}

Reason:
${action.reason}

Human owner decision needed:
- Review the task and PR.
- Approve, request changes, or perform the protected merge according to project rules.
- Treat the immutable candidate manifest as release authority; task status and prose are not release approval.
- Before production, make one separate explicit human release decision naming the full commit SHA, target host, candidate-manifest or artifact SHA-256 digest, successful exact-commit health-check time, and tested rollback commit or procedure.
- Do not let automation merge, tag, release, or deploy on your behalf.
`;
}

function qaIntegrationBlockedPrompt(action) {
  return `StudioOps QA integration remediation requested.

Project: ${action.projectName}
Task: ${action.taskId} - ${action.taskTitle}
Task URL: ${action.taskUrl}
Feature branch: ${action.branchName || "(not recorded)"}
Pull request: ${action.prUrl || "(not recorded)"}
Integration branch: ${action.integrationBranch || "(not configured)"}
Integration status: ${action.integrationStatus || "(not recorded)"}

Reason:
${action.reason}

Remediation expectations:
- Inspect the task comments and QA integration logs for the exact blocker.
- Fix the blocker in the safest narrow way available.
- For dirty worktrees, preserve unrelated local/user files; move them aside or use an isolated clean checkout rather than deleting them.
- For merge conflicts, update the feature branch or integration source branch without squashing unrelated merged work.
- For validation failures, fix the actual failing code or test configuration.
- Rerun the relevant validation and QA integration command when safe:
  ${action.integrationCommand || "npm run qa-integrate"}
- Leave a StudioOps comment explaining the change, validation result, and next state.
- Do not merge PRs, deploy production, or remove unrelated production files.
`;
}

function dispatchComment(run, action) {
  if (action.type === "notify_qa_review" || action.type === "qa_bundle_ready") {
    return `Local QA review notification queued as dispatch ${run.id}. Trust Leads accepted the lead review decision; this task is ready for non-production visual QA. StudioOps did not merge or deploy it; production still requires the immutable candidate release packet and an explicit human decision.${action.integrationBranch ? `\n\nIntegration branch: ${action.integrationBranch}` : ""}${action.prUrl ? `\n\nPR: ${action.prUrl}` : ""}`;
  }
  if (action.type === "qa_integration_blocked") {
    return `QA integration remediation queued as dispatch ${run.id}. StudioOps found a blocker before owner QA and routed it back to a builder.${action.integrationStatus ? `\n\nIntegration status: ${action.integrationStatus}` : ""}${action.integrationBranch ? `\n\nIntegration branch: ${action.integrationBranch}` : ""}${action.prUrl ? `\n\nPR: ${action.prUrl}` : ""}`;
  }
  if (action.type === "notify_owner") {
    return `Owner review notification queued as dispatch ${run.id}. Task is ready for final human review. StudioOps did not merge or deploy it; production requires a separate explicit human release decision bound to the immutable candidate packet.${action.prUrl ? `\n\nPR: ${action.prUrl}` : ""}`;
  }
  return `Dispatched ${action.role || "worker"} work as ${run.id} using provider ${run.provider}. The prompt snapshot is stored on the run record.${action.promptCommand ? `\n\nPrompt command: \`${action.promptCommand}\`` : ""}`;
}

function projectAllowed(action, options) {
  const onlyProjects = normalizeList(options.project || options.projects);
  if (!onlyProjects.length) return true;
  return onlyProjects.includes(action.projectKey) || onlyProjects.includes(action.projectId);
}

function makeRun(state, task, action, options, now, assessment = {}) {
  const group = runGroupFor(action);
  const role = action.role || (group === "owner" ? "owner" : "builder");
  const prompt = action.type === "qa_integration_blocked"
    ? qaIntegrationBlockedPrompt(action)
    : role === "owner" ? ownerPrompt(action) : generatePrompt(state, task.id, role);
  const roleThreadId = group === "reviewer" ? task.reviewerThreadIds?.[role] : "";
  const requestedThreadId = action.threadId || roleThreadId || (group === "reviewer" ? "" : task.assignedThreadId) || "";
  const reservedReviewerThreads = new Set(Object.entries(task.reviewerThreadIds || {})
    .filter(([reviewerRole]) => reviewerRole !== role)
    .map(([, thread]) => String(thread || ""))
    .filter(Boolean));
  const threadId = group === "reviewer"
    && (requestedThreadId === task.assignedThreadId || reservedReviewerThreads.has(requestedThreadId))
    ? ""
    : requestedThreadId;
  const profile = laneProfile(task, action);
  const project = findProject(state, task.projectId) || {};
  const reviewStage = group === "reviewer"
    ? resolveReviewTargetStage(reviewStagesForTask(project, task), task, action).stage
    : null;
  if (group === "reviewer" && !reviewStage) throw new Error("Reviewer dispatch requires an exact configured stage.");
  const impactPlan = resolveProjectImpactPlan({
    project,
    task,
    action,
    repoRoot: project.sourceRepoPath || project.repoPath,
    sourceCommit: task.candidateIdentity?.baseSha || task.reviewSubjectSha || "",
  });
  if (task.impactScopePlan) {
    impactPlan.allowedFileScope = [...task.impactScopePlan.allowedFileScope];
    impactPlan.editScopeDigest = impactScopeDigest(task.impactScopePlan);
  }
  const scopedFileScope = impactPlan.allowedFileScope.length
    ? impactPlan.allowedFileScope
    : profile.fileScope;
  const executionPolicy = resolveExecutionPolicy(task, action, options);
  const promptPacket = compactPromptPacket(prompt, executionPolicy.maxPromptChars);
  const creditAdmission = assessment.creditAdmission || assessCreditAdmission(
    options.creditSnapshot,
    executionPolicy,
    options.creditPolicy,
  );
  const attemptKey = executionAttemptKey(task, action);
  const attempt = currentStagePaidAttempts(task, action, options) + 1;
  return {
    id: nextId(state.runs, "run"),
    taskId: task.id,
    projectId: task.projectId,
    dispatchKey: dispatchKeyFor(task, action),
    actionId: action.id,
    actionType: action.type,
    group,
    role,
    lane: profile.lane,
    conflictGroup: profile.conflictGroup,
    fileScope: scopedFileScope,
    fileScopeExplicit: scopedFileScope.length > 0 || profile.fileScopeExplicit,
    impactPlan,
    provider: task.preferredRunnerProvider || options.provider || DEFAULTS.provider,
    model: executionPolicy.model,
    modelTier: executionPolicy.modelTier,
    modelReasoningEffort: executionPolicy.reasoningEffort,
    modelSelectionReason: executionPolicy.selectionReason,
    tokenBudget: executionPolicy.tokenBudget,
    rawContextTokenBudget: executionPolicy.rawContextTokenBudget,
    maxPromptChars: executionPolicy.maxPromptChars,
    promptChars: promptPacket.prompt.length,
    promptOriginalChars: promptPacket.originalChars,
    promptCompacted: promptPacket.compacted,
    costBudget: executionPolicy.costBudget,
    costTelemetry: {
      estimatedCredits: creditAdmission.estimatedCredits,
      tokenBudget: executionPolicy.tokenBudget,
      effectiveTokenBudget: executionPolicy.tokenBudget,
      rawContextTokenBudget: executionPolicy.rawContextTokenBudget,
      rawInputTokens: null,
      cachedInputTokens: null,
      uncachedInputTokens: null,
      outputTokens: null,
      reasoningOutputTokens: null,
      rawTotalTokens: null,
      effectiveBudgetTokens: null,
      actualCredits: null,
      actualTokens: null,
      authoritativeCreditStatus: "unavailable",
      creditTelemetryStatus: "unavailable",
      recordedAt: now,
    },
    reviewerIdentity: action.reviewerIdentity || "",
    ...(reviewStage ? {
      reviewStageKey: reviewStage.key,
      reviewStageStatus: reviewStage.status,
    } : {}),
    creditAdmission: creditAdmission.fallbackUsed || creditAdmission.fundingMode === "prepaid" ? sanitizedCreditAdmission(creditAdmission) : {
      code: creditAdmission.code,
      tier: creditAdmission.tier,
      estimatedCredits: creditAdmission.estimatedCredits,
      minRemainingPercent: creditAdmission.minRemainingPercent,
      remainingPercent: Number.isFinite(creditAdmission.remainingPercent)
        ? creditAdmission.remainingPercent
        : null,
      snapshotStatus: creditAdmission.snapshotStatus,
    },
    failureContainmentAdmission: {
      consulted: true,
      decision: "admitted",
      authority: "dispatcher_read_only",
      claimBoundary: "runner_pre_provider_launch",
      actionIdentity: failureActionIdentity(action),
      provider: failureProviderFor(task, options),
    },
    attemptKey,
    attempt,
    attemptAccounting: "current_durable_fault_counter",
    maxAttempts: executionPolicy.maxAttempts,
    ...(creditAdmission.fallbackUsed ? {
      maxFallbackAttempts: creditAdmission.maxAttempts,
      fallbackAttempt: Number(creditAdmission.observedCounters?.attemptsConsumed || 0) + 1,
    } : {}),
    retryBackoffMs: executionPolicy.retryBackoffMs,
    staleRunMs: executionPolicy.staleRunMs,
    status: dispatchStatusFor(action),
    prompt: promptPacket.prompt,
    promptCommand: action.promptCommand || "",
    reviewCommand: action.reviewCommand || "",
    taskUrl: action.taskUrl || "",
    branchName: action.branchName || "",
    prUrl: action.prUrl || "",
    integrationBranch: action.integrationBranch || "",
    integrationBranchUrl: action.integrationBranchUrl || "",
    integrationStatus: action.integrationStatus || "",
    reviewSubjectSha: task.reviewSubjectSha || "",
    candidateCycle: currentReviewCandidateCycle(task),
    threadId,
    notes: "",
    createdAt: now,
    updatedAt: now,
  };
}

export function planDispatches(state, actions, input = {}) {
  const options = { ...DEFAULTS, ...input };
  const nowMs = Number(options.nowMs || Date.now());
  const counts = activeCounts(state);
  const initialCounts = { ...counts };
  const maxDispatches = Math.max(1, Number(options.maxDispatchesPerSweep || DEFAULTS.maxDispatchesPerSweep));
  const selected = [];
  const skipped = [];
  const selectedProjectRuns = new Map();
  let selectedWorkerRuns = 0;
  const creditPlanning = createCreditReservationPlan(state, run => runConsumesExecutionCapacity(state, run, options), options.failureIncidents,
    run => runConsumesExecutionCapacity(state, run, { ...options, project: undefined, projects: undefined }));

  for (const action of actions || []) {
    if (selected.length >= maxDispatches) {
      skipped.push({ action, reason: "max_dispatches_reached" });
      continue;
    }
    if (!DISPATCHABLE_ACTIONS.has(action.type)) {
      skipped.push({ action, reason: "not_dispatchable" });
      continue;
    }
    if (!projectAllowed(action, options)) {
      skipped.push({ action, reason: "project_filter" });
      continue;
    }
    const task = findTask(state, action.taskId);
    if (!task) {
      skipped.push({ action, reason: "missing_task" });
      continue;
    }
    if (task.budgetPause?.runId && runGroupFor(action) !== "owner") {
      skipped.push({ action, reason: "budget_pause" });
      continue;
    }
    if (hasExistingDispatch(state, action, task)) {
      skipped.push({ action, reason: "already_dispatched" });
      continue;
    }
    const duplicateReason = recentDuplicateCandidateStageReason(state, task, action, nowMs, options);
    if (duplicateReason) {
      skipped.push({ action, reason: duplicateReason });
      continue;
    }
    if (action.taskStatus && task.status !== action.taskStatus) {
      skipped.push({ action, reason: `task_status_changed:${action.taskStatus}->${task.status}` });
      continue;
    }
    const failureAdmission = durableFailureAdmissionReason(task, action, options, nowMs);
    if (failureAdmission) {
      skipped.push({
        action,
        reason: failureAdmission.reason,
        incidentId: failureAdmission.incident.incidentId,
        generation: failureAdmission.incident.generation,
        fingerprintDigest: failureAdmission.incident.fingerprintDigest,
        backoffUntil: failureAdmission.incident.backoffUntil || "",
        actionIdentity: failureAdmission.actionIdentity,
        provider: failureAdmission.provider,
      });
      continue;
    }
    const project = state.projects?.find((item) => item.id === task.projectId);
    const globalBudgetReason = globalRunBudgetReason(state, action, selectedWorkerRuns, options);
    if (globalBudgetReason) {
      skipped.push({ action, reason: globalBudgetReason });
      continue;
    }
    const runBudgetReason = projectRunBudgetReason(state, project, action, selectedProjectRuns);
    if (runBudgetReason) {
      skipped.push({ action, reason: runBudgetReason, projectId: task.projectId });
      continue;
    }
    const wipLimit = projectWipLimit(project);
    if (wipLimit && ["builder", "architect"].includes(runGroupFor(action))) {
      const active = activeProjectTaskCount(state, task.projectId);
      const alreadyActive = ["queued", "in_progress", "builder_review", "backend_review", "frontend_review", "accessibility_review", "regression_review", "lead_review", "needs_changes"].includes(task.status);
      if (active >= wipLimit && !alreadyActive) {
        skipped.push({ action, reason: "project_wip_limit", projectId: task.projectId, wipLimit, active });
        continue;
      }
    }
    const reviewSafetyReason = reviewDispatchSafetyReason(state, task, action);
    if (reviewSafetyReason) {
      skipped.push({ action, reason: reviewSafetyReason });
      continue;
    }
    const safety = dispatchSafetyAssessment(state, task, action, options, creditPlanning);
    if (safety.reason) {
      skipped.push({ action, reason: safety.reason, creditAdmission: safety.creditAdmission });
      continue;
    }
    const group = runGroupFor(action);
    const limit = concurrencyLimitFor(group, options);
    if ((counts[group] || 0) >= limit) {
      skipped.push({ action, reason: `${group}_concurrency_limit` });
      continue;
    }
    const { conflict, profile } = findLaneConflict(state, selected, action, task);
    if (conflict) {
      skipped.push({
        action,
        reason: `lane_conflict:${profile.conflictGroup}:${conflict.taskId || conflict.id}`,
        lane: profile.lane,
        conflictGroup: profile.conflictGroup,
        fileScope: profile.fileScope,
        conflictTaskId: conflict.taskId || "",
      });
      continue;
    }
    reserveCreditSelection(creditPlanning, safety.creditAdmission);
    selected.push({ action, task, group, profile, creditAdmission: safety.creditAdmission });
    counts[group] = (counts[group] || 0) + 1;
    if (group !== "owner") {
      selectedWorkerRuns += 1;
      selectedProjectRuns.set(task.projectId, Number(selectedProjectRuns.get(task.projectId) || 0) + 1);
    }
  }

  return {
    effectiveCapacity: {
      maxDispatchesPerSweep: maxDispatches,
      globalRunAdmission: options.globalRunAdmission
        ? normalizeGlobalRunAdmission(options.globalRunAdmission)
        : null,
      deprecationDiagnostics: totalWindowDeprecationDiagnostics(state, options),
      groups: effectiveGroupCapacity(options, initialCounts, counts),
    },
    selected: selected.map(({ action, task, group, profile, creditAdmission }) => ({
      action,
      taskId: task.id,
      taskTitle: task.title,
      group,
      lane: profile.lane,
      conflictGroup: profile.conflictGroup,
      fileScope: profile.fileScope,
      fileScopeExplicit: profile.fileScopeExplicit,
      creditAdmission,
    })),
    skipped: skipped.map(({ action, reason, ...details }) => ({
      actionId: action?.id || "",
      actionType: action?.type || "",
      taskId: action?.taskId || "",
      reason,
      constraint: skippedConstraint(reason),
      ...details,
    })),
  };
}

export async function dispatchSupervisorActions(actions, input = {}) {
  const { state: inputState, ...initialDispatchInput } = input;
  const dispatchInput = { ...initialDispatchInput };
  if (
    !Object.prototype.hasOwnProperty.call(dispatchInput, "failureIncidents")
    && (!inputState || dispatchInput.loadFailureIncidents)
  ) {
    const taskIds = [...new Set((actions || [])
      .map((action) => String(action.taskId || ""))
      .filter(Boolean))];
    const incidentGroups = await Promise.all(taskIds.flatMap((taskId) => (
      // Keep open-fault authority complete, plus bounded historical verifier
      // lineage so closing a repaired incident cannot reset fallback attempts.
      ["active", "backoff", "open", ""].map((state) => readFailureIncidents({ taskId, ...(state ? { state } : {}), limit: 500 }))
    )));
    dispatchInput.failureIncidents = [...new Map(incidentGroups
      .flat()
      .map((incident) => [incident.incidentId, incident])).values()];
    dispatchInput.failureIncidentTaskIds = taskIds;
  } else if (!Array.isArray(dispatchInput.failureIncidents)) {
    dispatchInput.failureIncidents = [];
    dispatchInput.failureIncidentTaskIds = [];
  } else {
    dispatchInput.failureIncidentTaskIds = [...new Set((actions || []).map(action => action.taskId).filter(Boolean))];
  }
  const preflightOptions = { ...DEFAULTS, ...dispatchInput };
  if (preflightOptions.dryRun) {
    const state = structuredClone(inputState || await readStateReadOnly());
    const now = new Date().toISOString();
    updateCreditExhaustionState(state, preflightOptions.creditSnapshot, { policy: preflightOptions.creditPolicy, now });
    const plan = planDispatches(state, actions, preflightOptions);
    return { generatedAt: now, dryRun: true, runs: [], ...plan, recoveredCreditCircuitTaskIds: [] };
  }
  if (!preflightOptions.dryRun && preflightOptions.creditPolicy?.enabled) {
    const preflightState = inputState || await readState();
    if (needsUnknownCreditSnapshotRetry(preflightState, actions, preflightOptions)
      && await claimCreditTelemetryProbe(input, preflightOptions.creditPolicy)) {
      const initial = assessCreditAdmission(preflightOptions.creditSnapshot, { modelTier: "balanced" }, preflightOptions.creditPolicy);
      const probe = input.creditSnapshotProbe || requestCodexCreditSnapshot;
      try { dispatchInput.creditSnapshot = await probe(preflightOptions.creditPolicy); }
      catch { dispatchInput.creditSnapshot = preflightOptions.creditSnapshot; }
      const result = assessCreditAdmission(dispatchInput.creditSnapshot, { modelTier: "balanced" }, preflightOptions.creditPolicy);
      dispatchInput.creditSnapshotRetryEvidence = { attempted: true, attemptCount: 1,
        initialSnapshotStatus: initial.snapshotStatus, initialSnapshotSource: initial.snapshotSource,
        initialSnapshotObservedAt: initial.snapshotObservedAt, resultSnapshotStatus: result.snapshotStatus,
        resultSnapshotSource: result.snapshotSource, resultSnapshotObservedAt: result.snapshotObservedAt };
    }
  }
  const mutate = input.state
    ? async (mutator) => mutator(input.state)
    : mutateScopeDispatchState;
  return mutate(async (state) => {
    state.runs = state.runs || [];
    state.comments = state.comments || [];
    state.events = state.events || [];

    const now = new Date().toISOString();
    const options = { ...DEFAULTS, ...dispatchInput };
    updateCreditExhaustionState(state, options.creditSnapshot, { policy: options.creditPolicy, now });
    const recoveredCreditCircuitTaskIds = options.dryRun
      ? []
      : recoverAffordableCreditCircuitsInState(state, options, { now });
    if (!options.dryRun) recoverStageAttemptCircuitsInState(state, actions || [], options, now);
    if (!options.dryRun) {
      const visited = new Set();
      const queuedByTask = new Map();
      for (const run of state.runs) {
        if (run.status === "queued" && !queuedByTask.has(run.taskId)) queuedByTask.set(run.taskId, run);
      }
      for (const action of actions || []) {
        if (!projectAllowed(action, options) || visited.has(action.taskId)) continue;
        visited.add(action.taskId);
        const task = findTask(state, action.taskId);
        if (!task?.creditAdmissionPause?.active) continue;
        const execution = resolveExecutionPolicy(task, action, options);
        const admission = assessCreditAdmission(options.creditSnapshot,
          { ...execution, modelTier: queuedByTask.get(task.id)?.modelTier || execution.modelTier,
            labels: task.labels }, options.creditPolicy,
          { knownExhaustion: state.meta?.creditObservedExhaustion, evaluatedAt: now });
        if (admission.allowed && !admission.fallbackUsed && admission.fundingMode !== "prepaid" && ["available", "recovered"].includes(admission.snapshotStatus)) {
          recoverCreditAdmissionPauseInState(state, task, { creditAdmission: admission, now });
        }
      }
    }
    const plan = planDispatches(state, actions, options);
    const runs = [];

    if (options.dryRun) {
      return {
        generatedAt: now,
        dryRun: true,
        runs,
        effectiveCapacity: plan.effectiveCapacity,
        selected: plan.selected,
        skipped: plan.skipped,
        recoveredCreditCircuitTaskIds,
      };
    }

    for (const item of plan.skipped) {
      if (!item.creditAdmission?.fallbackUsed && item.creditAdmission?.fundingMode !== "prepaid") continue;
      const task = findTask(state, item.taskId);
      if (task) persistCreditAdmissionPauseInState(state, task, {
        actionType: item.actionType, creditAdmission: item.creditAdmission, now,
      });
    }

    const openedTaskIds = new Set(openExhaustedStageCircuits(state, actions, plan.skipped, options, now));
    const creditBlockedTaskIds = openCreditAdmissionCircuits(
      state,
      actions,
      plan.skipped,
      options,
      now,
    );
    for (const taskId of creditBlockedTaskIds) openedTaskIds.add(taskId);
    const selected = plan.selected.filter((item) => (
      !openedTaskIds.has(item.taskId) || item.group === "owner"
    ));
    const skipped = [
      ...plan.skipped,
      ...plan.selected
        .filter((item) => openedTaskIds.has(item.taskId) && item.group !== "owner")
        .map((item) => ({
          actionId: item.action?.id || "",
          actionType: item.action?.type || "",
          taskId: item.taskId,
          reason: "task_circuit_open",
        })),
    ];

    for (const item of selected) {
      const task = findTask(state, item.taskId);
      if (!task) continue;
      const run = makeRun(state, task, item.action, options, now, item);
      if (run.creditAdmission?.fallbackUsed || run.creditAdmission?.fundingMode === "prepaid") {
        run.creditAdmission = sanitizedCreditAdmission({ ...run.creditAdmission,
          reservationBinding: { ...run.creditAdmission.reservationBinding, runId: run.id } });
      }
      if (task.creditAdmissionPause?.active && run.creditAdmission?.allowed) {
        recoverCreditAdmissionPauseInState(state, task, { creditAdmission: run.creditAdmission, now });
      }
      state.runs.push(run);
      runs.push(run);

      const nextStatus = taskStatusFor(item.action);
      if (nextStatus) task.status = nextStatus;
      task.assignedAgentRole = run.role;
      task.impactPlan = structuredClone(run.impactPlan);
      if (run.group === "builder") task.impactScopePlan ||= structuredClone(run.impactPlan);
      task.retryNotBefore = "";
      task.updatedAt = now;

      state.comments.push({
        id: nextId(state.comments, "comment"),
        taskId: task.id,
        author: "StudioOps Dispatcher",
        body: dispatchComment(run, item.action),
        ...(run.creditAdmission.fallbackUsed || run.creditAdmission.fundingMode === "prepaid" ? { creditAdmission: structuredClone(run.creditAdmission) } : {}),
        createdAt: now,
      });

      state.events.push({
        id: nextId(state.events, "event"),
        type: "dispatch_created",
        projectId: task.projectId,
        taskId: task.id,
        message: `${task.title} dispatched to ${run.role} as ${run.id} (${run.model}, ${run.modelReasoningEffort})`,
        createdAt: now,
      });
      if (run.creditAdmission.fallbackUsed || run.creditAdmission.fundingMode === "prepaid") state.events.push({
        id: nextId(state.events, "event"), type: run.creditAdmission.fundingMode === "prepaid" ? "credit_prepaid_dispatched" : "credit_fallback_dispatched",
        projectId: task.projectId, taskId: task.id, runId: run.id,
        creditAdmission: structuredClone(run.creditAdmission), createdAt: now,
        message: `${task.title}: bounded credit reservation admitted ${run.id}; usage counts are estimates for admission only.`,
      });
    }

    return {
      generatedAt: now,
      dryRun: false,
      runs,
      effectiveCapacity: plan.effectiveCapacity,
      selected,
      skipped,
      recoveredCreditCircuitTaskIds,
    };
  });
}

export function formatDispatchReport(report) {
  const lines = [
    `StudioOps dispatcher sweep (${report.generatedAt})`,
    `Created runs: ${report.runs.length}  Selected: ${report.selected.length}  Skipped: ${report.skipped.length}${report.dryRun ? "  DRY RUN" : ""}`,
  ];

  const groups = report.effectiveCapacity?.groups || {};
  const capacityText = ["architect", "builder", "reviewer", "owner"]
    .filter((group) => groups[group])
    .map((group) => {
      const capacity = groups[group];
      return `${group} ${capacity.active}+${capacity.selected}/${capacity.configuredLimit} (${capacity.available} available)`;
    })
    .join("; ");
  if (capacityText) {
    lines.push(
      `Effective capacity: ${capacityText}; sweep limit ${report.effectiveCapacity.maxDispatchesPerSweep}`,
    );
  }
  const admissionDiagnostics = report.effectiveCapacity?.deprecationDiagnostics || [];
  if (admissionDiagnostics.length) {
    lines.push(
      `Admission diagnostics: ${admissionDiagnostics.length} completed-run window setting(s) are deprecated and inert.`,
    );
  }
  lines.push("");

  if (!report.runs.length && !report.selected.length) {
    lines.push("No dispatchable work selected.");
  }

  for (const run of report.runs) {
    lines.push(`[${run.id}] ${run.actionType} -> ${run.role} (${run.status})`);
    lines.push(`  Task: ${run.taskId}`);
    lines.push(`  Model: ${run.model} (${run.modelReasoningEffort})  Attempt: ${run.attempt}/${run.maxAttempts}`);
    if (run.lane) lines.push(`  Lane: ${run.lane}${run.conflictGroup ? ` (${run.conflictGroup})` : ""}`);
    if (run.prUrl) lines.push(`  PR: ${run.prUrl}`);
    lines.push("");
  }

  if (report.dryRun) {
    for (const item of report.selected) {
      lines.push(`[dry-run] ${item.action.type} -> ${item.action.role || "system"}`);
      lines.push(`  Task: ${item.taskId} ${item.taskTitle}`);
      if (item.lane) lines.push(`  Lane: ${item.lane}${item.conflictGroup ? ` (${item.conflictGroup})` : ""}`);
      lines.push("");
    }
  }

  const skippedSummary = report.skipped.reduce((counts, item) => {
    counts[item.reason] = (counts[item.reason] || 0) + 1;
    return counts;
  }, {});
  const skippedText = Object.entries(skippedSummary)
    .map(([reason, count]) => `${reason}: ${count}`)
    .join(", ");
  if (skippedText) lines.push(`Skipped: ${skippedText}`);

  const constraintSummary = report.skipped.reduce((counts, item) => {
    const constraint = item.constraint || skippedConstraint(item.reason);
    counts[constraint] = (counts[constraint] || 0) + 1;
    return counts;
  }, {});
  const concurrencySkips = constraintSummary.concurrency_limit || 0;
  const conflictSkips = constraintSummary.lane_or_file_scope_conflict || 0;
  if (concurrencySkips || conflictSkips) {
    lines.push(`Capacity constraints: concurrency limits ${concurrencySkips}; lane/file-scope conflicts ${conflictSkips}.`);
  }

  return lines.join("\n").trimEnd();
}
