import {
  architectureIsCompleteInState,
  capabilityRoutingForTask,
  evaluateTaskReadiness,
  candidateIdentityForTask,
  candidateIdentityIsComplete,
  cycleLimitLeadReviewApplies,
  cycleLimitOwnerReviewApplies,
  currentReviewCandidateCycle,
  earliestIncompleteRequiredReviewStage,
  latestCurrentReviewForStage,
  reviewPolicyForProject,
  reviewMatchesCurrentCandidate,
  reviewStagesForTask,
  projectUsesLocalWorkflow,
  taskHasExactReviewSubject,
  taskDependenciesAreProjectLocal,
  VALID_STATUSES,
} from "./store.js";
import {
  branchWebUrl,
  integrationBranchName,
  integrationBranchSafetyError,
  projectUsesTrustLeadQa,
  trustLeadApprovalsEnabled,
} from "./integration-policy.js";

const COMPLETE_STATUSES = new Set(["approved", "merged", "deployed", "done", "closed"]);
const BUILDABLE_STATUSES = new Set(["ready", "queued"]);
const REVIEW_COMPLETE_OUTCOMES = new Set(["approved", "skipped"]);

const PRIORITY_WEIGHT = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

function projectForTask(state, task) {
  return state.projects.find((project) => project.id === task.projectId) || null;
}

function taskUrl(baseUrl, task) {
  const trimmedBase = String(baseUrl || "http://127.0.0.1:4317").replace(/\/+$/, "");
  return `${trimmedBase}/tasks/${task.id}`;
}

function promptCommand(task, role) {
  return `node src/mission-control-cli.js prompt ${task.id} --role ${role}`;
}

function reviewCommand(task, stage) {
  const subject = task.reviewSubjectSha || "<full-head-sha>";
  const cycle = currentReviewCandidateCycle(task) || "<candidate-cycle>";
  return `node src/mission-control-cli.js review ${task.id} --stage ${stage.key} --subject-sha ${subject} --candidate-cycle ${cycle} --outcome approved --body "Reviewed ${stage.label || stage.key}."`;
}

function dependenciesForTask(state, task) {
  return (Array.isArray(task.dependsOnTaskIds) ? task.dependsOnTaskIds : [])
    .map((taskId) => state.tasks.find((candidate) => candidate.id === taskId))
    .filter((dependency) => dependency && dependency.projectId === task.projectId);
}

function incompleteDependencies(state, task) {
  return dependenciesForTask(state, task).filter((dependency) => !COMPLETE_STATUSES.has(dependency.status));
}

function currentReviewCycle(task) {
  return Number(task.reviewCycle || 0);
}

function isLeadReviewStage(stage) {
  const key = String(stage?.key || "").toLowerCase();
  const role = String(stage?.role || "").toLowerCase();
  return key === "lead" || role.includes("lead");
}

function leadReviewStageForProject(project, task) {
  const stages = reviewStagesForTask(project, task);
  return stages.find(isLeadReviewStage) || stages[stages.length - 1] || null;
}

function reviewCycleAtLimit(project, task) {
  return currentReviewCycle(task) >= reviewPolicyForProject(project).maxBuilderReviewCycles;
}

function changeRequestedReviewsForCycle(state, task) {
  return (state.reviews || [])
    .filter((review) => review.taskId === task.id)
    .filter((review) => reviewMatchesCurrentCandidate(task, review))
    .filter((review) => review.outcome === "changes_requested");
}

function leadReviewCompleteForCycle(state, task, project) {
  const leadStage = leadReviewStageForProject(project, task);
  if (!leadStage) return false;
  const latest = latestCurrentReviewForStage(state, task, leadStage);
  return latest && REVIEW_COMPLETE_OUTCOMES.has(latest.outcome);
}

function stageForStatus(project, task) {
  return reviewStagesForTask(project, task).find((stage) => stage.status === task.status) || null;
}

function nextOpenReviewStage(state, project, task) {
  if (
    reviewCycleAtLimit(project, task)
    && changeRequestedReviewsForCycle(state, task).length
  ) {
    if (leadReviewCompleteForCycle(state, task, project)) return null;
    return leadReviewStageForProject(project, task);
  }
  return reviewStagesForTask(project, task).find((stage) => {
    const latest = latestCurrentReviewForStage(state, task, stage);
    return !latest || !REVIEW_COMPLETE_OUTCOMES.has(latest.outcome);
  }) || null;
}

function earliestIncompleteForTask(state, project, task) {
  return reviewStagesForTask(project, task).find((stage) => {
    const review = latestCurrentReviewForStage(state, task, stage);
    return !review || !REVIEW_COMPLETE_OUTCOMES.has(review.outcome);
  }) || null;
}

function statusCounts(tasks) {
  return tasks.reduce((counts, task) => {
    counts[task.status] = (counts[task.status] || 0) + 1;
    return counts;
  }, {});
}

function projectSummary(state, project) {
  const tasks = state.tasks.filter((task) => task.projectId === project.id);
  return {
    id: project.id,
    key: project.key,
    name: project.name,
    taskCount: tasks.length,
    statuses: statusCounts(tasks),
  };
}

export function workflowIntegrityFaults(state) {
  return (state.tasks || [])
    .filter((task) => {
      const status = typeof task.status === "string" ? task.status.trim() : "";
      return task.status !== status || !status || !VALID_STATUSES.has(status);
    })
    .map((task) => ({
      taskId: task.id,
      taskTitle: task.title || "Untitled task",
      observedStatus: task.status ?? null,
      fault: "invalid_task_status",
      reason: `Task has no canonical workflow status. Repair with: status ${task.id} --status <canonical-status>. Existing review evidence and subject SHA are preserved by an explicit status repair.`,
    }));
}

function actionBase(state, task, type, role, reason, options = {}) {
  const project = projectForTask(state, task);
  const integrationBranch = task.integrationBranch || options.integrationBranch || integrationBranchName(project);
  const agePromotionMs = Math.max(1, Number(project?.wipPolicy?.agePromotionMs || 24 * 60 * 60 * 1000));
  const nowMs = Number(options.nowMs || Date.now());
  const projectWeight = Math.max(1, Number(project?.wipPolicy?.weight || project?.wipPolicy?.weights?.dispatch || 1));
  return {
    id: `${task.id}:${type}`,
    type,
    role,
    projectId: project?.id || task.projectId,
    projectKey: project?.key || task.projectId,
    projectName: project?.name || task.projectId,
    taskId: task.id,
    taskTitle: task.title,
    taskStatus: task.status,
    priority: task.priority || "medium",
    createdAt: task.createdAt || "",
    agePromotion: Number.isFinite(Date.parse(task.createdAt || ""))
      && nowMs - Date.parse(task.createdAt) >= agePromotionMs,
    agePromotionMs,
    projectWeight,
    reason,
    taskUrl: taskUrl(options.baseUrl, task),
    branchName: task.branchName || "",
    prUrl: task.prUrl || "",
    integrationBranch,
    integrationBranchUrl: task.integrationBranchUrl || branchWebUrl(project, integrationBranch),
    integrationStatus: task.integrationStatus || "",
    integrationCandidateBranch: task.integrationCandidateBranch || "",
    integrationCandidateCommit: task.integrationCandidateCommit || "",
    integrationPrUrl: task.integrationPrUrl || "",
    integrationCheckState: task.integrationCheckState || null,
    integrationBlocker: task.integrationBlocker || "",
    reviewSubjectSha: task.reviewSubjectSha || "",
    candidateCycle: currentReviewCandidateCycle(task),
    candidateIdentity: task.candidateIdentity || null,
    skippedReviewLanes: capabilityRoutingForTask(project || {}, task).skipped,
    reviewerIdentity: role && role.includes("review")
      ? `${role}:${task.id}:candidate-${currentReviewCandidateCycle(task) || 0}`
      : "",
    promptCommand: role && role !== "owner" && !String(role).includes("integration-worker") ? promptCommand(task, role) : "",
    reviewCommand: options.stage ? reviewCommand(task, options.stage) : "",
    integrationCommand: options.integrationCommand || "",
    nextStatus: options.nextStatus || "",
    dependencies: dependenciesForTask(state, task).map((dependency) => ({
      id: dependency.id,
      status: dependency.status,
      title: dependency.title,
    })),
    readiness: task.readinessEnforced === true && taskDependenciesAreProjectLocal(state, task)
      ? evaluateTaskReadiness(task, state) : null,
  };
}

function reviewCompleteAction(state, task, project, reason, options = {}) {
  if (projectUsesTrustLeadQa(project)) {
    return actionBase(state, task, "run_qa_integration", "qa-integration-worker", reason, {
      ...options,
      nextStatus: "qa_review",
      integrationCommand: `npm run qa-integrate -- --project ${project.key}`,
    });
  }

  if (trustLeadApprovalsEnabled(project)) {
    const safetyReason = integrationBranchSafetyError(project);
    if (safetyReason) {
      return actionBase(state, task, "notify_owner", "owner", `${reason} Trust Leads QA integration is not eligible: ${safetyReason}`, {
        ...options,
        nextStatus: "user_review",
      });
    }
  }

  return actionBase(state, task, "notify_owner", "owner", reason, {
    ...options,
    nextStatus: "user_review",
  });
}

function taskActions(state, task, options = {}) {
  const project = projectForTask(state, task);
  if (!project) {
    return [actionBase(state, task, "repair_task_project", "owner", "Task is attached to a missing project.", options)];
  }

  if (!taskDependenciesAreProjectLocal(state, task)) {
    return [actionBase(state, task, "waiting_on_dependency", "",
      "Task is held: every dependency must resolve within this project. Repair the relationship before dispatch.", options)];
  }

  const hasChildren = (state.tasks || []).some((candidate) => candidate.parentTaskId === task.id);

  const missingDependencies = incompleteDependencies(state, task);
  if (task.workerHandoffBlock) {
    return [actionBase(
      state,
      task,
      task.workerHandoffBlock.resolvedAt ? "resume_worker_handoff" : "resolve_worker_handoff",
      "owner",
      task.workerHandoffBlock.resolvedAt
        ? "The handoff was resolved. Address any independent failure or budget hold, then explicitly resume the task."
        : "The worker explicitly blocked this task. Review its latest handoff and any recorded failure before resuming.",
      options,
    )];
  }
  if (task.operatorIntake && (missingDependencies.length || task.automationBlocker)) {
    return [actionBase(state, task, "waiting_operator_candidate", "", "Verified operator candidate is held for its existing dependencies or incident remediation.", options)];
  }
  const retryNotBefore = Date.parse(task.retryNotBefore || "");
  if (Number.isFinite(retryNotBefore) && retryNotBefore > Date.now()) {
    return [actionBase(
      state,
      task,
      "waiting_for_retry",
      "",
      `Automatic retry is paused until ${task.retryNotBefore} after ${task.lastAutomationFailure || "a worker failure"}.`,
      options,
    )];
  }

  const architectureComplete = architectureIsCompleteInState(state, task);
  if (
    task.architectureRequired
    && !architectureComplete
    && task.architectureParentTaskId
  ) {
    const architectureParent = state.tasks.find((candidate) => (
      candidate.id === task.architectureParentTaskId
      && candidate.projectId === task.projectId
    ));
    return [actionBase(
      state,
      task,
      "waiting_on_architecture",
      "",
      architectureParent
        ? architectureParent.architectureStatus === "completed"
          ? `Parent ${architectureParent.id}'s approved architecture graph is no longer valid. Repair the governed child contract or record a new architecture decision before dispatch.`
          : `Waiting for parent ${architectureParent.id} to record the durable architecture decision and governed task graph.`
        : `Waiting for missing architecture parent ${task.architectureParentTaskId} to be repaired.`,
      options,
    )];
  }
  if (
    ["architecture_pending", "architecture_in_progress"].includes(task.status)
    || (BUILDABLE_STATUSES.has(task.status) && task.architectureRequired && !architectureComplete)
  ) {
    return [actionBase(
      state,
      task,
      "start_architecture",
      "systems-architect",
      "This product/app task requires a durable systems architecture and implementation task graph before builders can start.",
      {
        ...options,
        nextStatus: "architecture_in_progress",
      },
    )];
  }

  if (task.type === "epic" || hasChildren) return [];

  const stages = reviewStagesForTask(project, task);
  const currentStage = stageForStatus(project, task);
  const earliestRequiredStage = earliestIncompleteForTask(state, project, task);
  const currentStageIndex = stages.indexOf(currentStage);
  const earliestRequiredIndex = stages.indexOf(earliestRequiredStage);
  const cycleLimitLeadReview = cycleLimitLeadReviewApplies(
    state,
    project,
    task,
    currentStage,
  );
  const laterReviewStatuses = new Set([
    "qa_review",
    "user_review",
    "approved_for_main",
    "promotion_blocked",
    "approved",
  ]);
  if (
    task.reviewSubjectSha
    && earliestRequiredStage
    && !cycleLimitLeadReview
    && !cycleLimitOwnerReviewApplies(state, project, task)
    && (
      (currentStage && currentStageIndex > earliestRequiredIndex)
      || (!currentStage && laterReviewStatuses.has(task.status))
    )
  ) {
    return [actionBase(
      state,
      task,
      "start_review",
      earliestRequiredStage.role,
      `${earliestRequiredStage.label || earliestRequiredStage.key} lacks approval for candidate cycle ${currentReviewCandidateCycle(task)} at ${task.reviewSubjectSha}; later review and owner/QA handoff are blocked.`,
      {
        ...options,
        stage: earliestRequiredStage,
        nextStatus: earliestRequiredStage.status,
      },
    )];
  }

  if (BUILDABLE_STATUSES.has(task.status)) {
    if (missingDependencies.length) {
      return [actionBase(
        state,
        task,
        "waiting_on_dependency",
        "",
        `Waiting on unfinished dependencies: ${missingDependencies.map((dependency) => `${dependency.id} (${dependency.status})`).join(", ")}.`,
        options,
      )];
    }
    return [actionBase(state, task, "start_builder", "builder", "Task is queued and dependencies are complete.", {
      ...options,
      nextStatus: "in_progress",
    })];
  }

  if (task.status === "blocked") {
    if (task.automationBlocker) {
      const blocker = task.automationBlocker;
      const recoveryProbe = blocker.recoveryProbe;
      if (
        blocker.type === "configuration"
        && blocker.reason === "inaccessible_github_remote"
        && recoveryProbe?.nextProbeAt
      ) {
        const target = recoveryProbe.prUrl || recoveryProbe.branchName || "(missing target)";
        return [actionBase(
          state,
          task,
          "waiting_for_github_remote_recovery",
          "",
          `Automatic GitHub recovery probe ${Number(recoveryProbe.probeCount || 0) + 1} is due at ${recoveryProbe.nextProbeAt}. Role: ${recoveryProbe.role}; repository: ${recoveryProbe.owner}/${recoveryProbe.repository}; target: ${target}; latest diagnostic: ${recoveryProbe.lastDiagnostic || blocker.message || "GitHub remote unavailable"}.`,
          {
            ...options,
            nextStatus: recoveryProbe.resumeStatus || blocker.resumeStatus || "queued",
          },
        )];
      }
      if (["execution", "transient"].includes(blocker.type)) {
        return [actionBase(
          state,
          task,
          "waiting_for_transient_recovery",
          "",
          `StudioOps will automatically retry this transient failure${blocker.retryAt ? ` after ${blocker.retryAt}` : " after its recovery delay"}: ${blocker.reason || "worker error"}.`,
          {
            ...options,
            nextStatus: blocker.resumeStatus || "queued",
          },
        )];
      }
      return [actionBase(
        state,
        task,
        "repair_automation_config",
        "owner",
        `Automation is paused after ${blocker.runId || "a runner failure"}: ${blocker.reason || "worker error"}. Repair the blocker or add owner guidance, then restore the task to ${blocker.resumeStatus || "its prior workflow state"}.`,
        {
          ...options,
          nextStatus: blocker.resumeStatus || "queued",
        },
      )];
    }
    if (missingDependencies.length) {
      return [actionBase(
        state,
        task,
        "blocked",
        "",
        `Still blocked by: ${missingDependencies.map((dependency) => `${dependency.id} (${dependency.status})`).join(", ")}.`,
        options,
      )];
    }
    if ((state.runs || []).some((run) => run.taskId === task.id && run.status === "running")) {
      return [actionBase(state, task, "waiting_for_worker_handoff", "", "The active worker has not finished its blocked handoff.", options)];
    }
    return [actionBase(state, task, "unblock_task", "builder", "Dependencies are complete; task can return to the builder queue.", {
      ...options,
      nextStatus: "queued",
    })];
  }

  if (task.status === "needs_changes") {
    return [actionBase(state, task, "start_builder_fix", "builder", "Review requested changes; builder should update the existing branch/PR or split work if requested.", {
      ...options,
      nextStatus: "in_progress",
    })];
  }

  if (task.status === "builder_review") {
    const localMode = projectUsesLocalWorkflow(project);
    const githubMode = String(project.workflowMode || "").toLowerCase() === "github";
    const candidateIdentity = candidateIdentityForTask(task);
    const identityMissing = !candidateIdentityIsComplete(candidateIdentity);
    const requiresVerifiedCandidateIdentity = capabilityRoutingForTask(project, task).policy.profile === "prototype-fast-lane";
    const exactSubjectMissing = (localMode || githubMode) && !taskHasExactReviewSubject(task);
    const intakeMissing = !task.branchName
      || (localMode ? !taskHasExactReviewSubject(task) : !task.prUrl)
      || exactSubjectMissing
      || (requiresVerifiedCandidateIdentity && identityMissing);
    if (intakeMissing) {
      const reason = exactSubjectMissing
        ? "Builder review intake is incomplete: this workflow requires a branch and exact full subject SHA before reviewer routing."
        : requiresVerifiedCandidateIdentity
          ? "Builder review intake is incomplete: the prototype fast lane requires a branch and verified full candidate identity (commit, tree, base, branch, cycle, and current impact evidence)."
          : "Builder review intake is incomplete: GitHub mode requires a branch and PR URL before reviewer routing.";
      return [actionBase(state, task, "return_to_builder", "builder", reason, {
        ...options,
        nextStatus: "needs_changes",
      })];
    }
    const nextStage = nextOpenReviewStage(state, project, task);
    if (!nextStage) {
      return [reviewCompleteAction(state, task, project, "All review stages are complete.", options)];
    }
    return [actionBase(state, task, "start_review", nextStage.role, `Ready for ${nextStage.label || nextStage.key}.`, {
      ...options,
      stage: nextStage,
      nextStatus: nextStage.status,
    })];
  }

  if (currentStage) {
    const latest = latestCurrentReviewForStage(state, task, currentStage);
    if (!latest) {
      return [actionBase(state, task, "continue_review", currentStage.role, `${currentStage.label || currentStage.key} has not recorded an outcome yet.`, {
        ...options,
        stage: currentStage,
      })];
    }
    if (latest.outcome === "changes_requested") {
      const policy = reviewPolicyForProject(project);
      if (policy.leadOwnsFinalDecisionAtLimit && reviewCycleAtLimit(project, task)) {
        const leadStage = leadReviewStageForProject(project, task);
        if (leadStage && !isLeadReviewStage(currentStage)) {
          return [actionBase(state, task, "start_review", leadStage.role, `${currentStage.label || currentStage.key} requested changes at the ${policy.maxBuilderReviewCycles}-cycle review limit; route to lead for final decision.`, {
            ...options,
            stage: leadStage,
            nextStatus: leadStage.status,
          })];
        }
        if (isLeadReviewStage(currentStage)) {
          return [actionBase(state, task, "notify_owner", "owner", `${currentStage.label || currentStage.key} requested changes after the ${policy.maxBuilderReviewCycles}-cycle review limit; human owner decision is required.`, {
            ...options,
            nextStatus: "user_review",
          })];
        }
      }
      return [actionBase(state, task, "return_to_builder", "builder", `${currentStage.label || currentStage.key} requested changes.`, {
        ...options,
        nextStatus: "needs_changes",
      })];
    }
    const nextStage = nextOpenReviewStage(state, project, task);
    if (nextStage) {
      return [actionBase(state, task, "start_review", nextStage.role, `${currentStage.label || currentStage.key} is complete; ready for ${nextStage.label || nextStage.key}.`, {
        ...options,
        stage: nextStage,
        nextStatus: nextStage.status,
      })];
    }
    return [reviewCompleteAction(state, task, project, "All review stages are complete.", options)];
  }

  if (task.status === "qa_review") {
    if (!projectUsesTrustLeadQa(project)) {
      return [actionBase(state, task, "qa_integration_config_error", "owner", `QA review is waiting, but the project integration branch is not eligible: ${integrationBranchSafetyError(project) || "Trust Leads QA integration is disabled."}`, options)];
    }
    const activeProjectHandoff = (state.tasks || []).find((candidate) => (
      candidate.id !== task.id
      && candidate.projectId === task.projectId
      && candidate.status === "qa_review"
      && candidate.integrationStatus !== "ready"
      && candidate.integrationCandidateBranch
      && candidate.integrationCandidateCommit
      && candidate.integrationPrUrl
    ));
    if (
      activeProjectHandoff
      && !task.integrationCandidateBranch
      && !task.integrationCandidateCommit
      && !task.integrationPrUrl
    ) {
      return [actionBase(
        state,
        task,
        "waiting_on_qa_integration_handoff",
        "",
        `Waiting for ${activeProjectHandoff.id} integration PR ${activeProjectHandoff.integrationPrUrl} to resolve before assembling another project QA candidate.`,
        options,
      )];
    }
    if (task.integrationStatus === "ready") {
      return [actionBase(state, task, "qa_bundle_ready", "owner", "QA integration branch is validated and ready for local owner testing.", options)];
    }
    if (task.integrationStatus === "preview_blocked") {
      return [actionBase(state, task, "repair_qa_preview", "owner", "The QA branch is validated, but the configured local preview did not restart or pass its health check. Repair the preview service without rebuilding the feature PR.", options)];
    }
    if (["pr_waiting", "pr_merged"].includes(task.integrationStatus)) {
      const reviewRequired = String(task.integrationPrReviewDecision || "").toUpperCase() === "REVIEW_REQUIRED";
      return [actionBase(
        state,
        task,
        "track_qa_integration_pr",
        reviewRequired ? "owner" : "qa-integration-worker",
        task.integrationBlocker || "The protected QA branch integration PR is waiting for repository policy to complete.",
        {
          ...options,
          integrationCommand: `npm run qa-integrate -- --project ${project.key}`,
        },
      )];
    }
    if (task.integrationStatus === "pr_closed") {
      return [actionBase(state, task, "qa_integration_pr_closed", "owner", task.integrationBlocker || "The protected QA branch integration PR was closed without merging.", options)];
    }
    if ([
      "conflict",
      "validation_failed",
      "push_failed",
      "checks_failed",
      "changes_requested",
      "candidate_drift",
      "candidate_publish_failed",
      "candidate_supersession_failed",
      "blocked",
    ].includes(task.integrationStatus)) {
      return [actionBase(state, task, "qa_integration_blocked", "builder", `QA integration is blocked with status ${task.integrationStatus}. Review task comments and update the PR branch before rerunning integration.`, options)];
    }
    return [actionBase(state, task, "run_qa_integration", "qa-integration-worker", "Task is lead-approved and waiting for the QA integration branch worker.", {
      ...options,
      integrationCommand: `npm run qa-integrate -- --project ${project.key}`,
    })];
  }

  if (task.status === "user_review") {
    if (task.qaBundleId && task.promotionPrUrl) {
      return [actionBase(state, task, "release_candidate_ready", "", "A validated release-candidate PR is ready for owner review.", options)];
    }
    return [actionBase(state, task, "notify_owner", "owner", "Task is ready for final human review.", options)];
  }

  return [];
}

function sortActions(state, actions, options = {}) {
  const nowMs = Number(options.nowMs || Date.now());
  const historyWindowMs = Math.max(60_000, Number(options.fairnessWindowMs || 24 * 60 * 60 * 1_000));
  const recentService = (state.runs || []).reduce((counts, run) => {
    const timestamp = Date.parse(run.createdAt || run.startedAt || "");
    if (Number.isFinite(timestamp) && nowMs - timestamp <= historyWindowMs) {
      counts[run.projectId] = Number(counts[run.projectId] || 0) + 1;
    }
    return counts;
  }, {});
  const queues = new Map();
  for (const action of actions) {
    if (!queues.has(action.projectId)) queues.set(action.projectId, []);
    queues.get(action.projectId).push(action);
  }
  const compareWithinProject = (a, b) => {
    const promoted = Number(Boolean(b.agePromotion)) - Number(Boolean(a.agePromotion));
    if (promoted !== 0) return promoted;
    const priority = (PRIORITY_WEIGHT[a.priority] ?? 2) - (PRIORITY_WEIGHT[b.priority] ?? 2);
    if (priority !== 0) return priority;
    return `${a.taskId}:${a.type}`.localeCompare(`${b.taskId}:${b.type}`);
  };
  for (const queue of queues.values()) queue.sort(compareWithinProject);

  const result = [];
  while ([...queues.values()].some((queue) => queue.length)) {
    const available = [...queues.entries()].filter(([, queue]) => queue.length);
    const promotedAvailable = available.filter(([, queue]) => queue[0].agePromotion);
    const candidates = promotedAvailable.length ? promotedAvailable : available;
    candidates.sort(([leftId, leftQueue], [rightId, rightQueue]) => {
      const leftWeight = Math.max(1, Number(leftQueue[0].projectWeight || 1));
      const rightWeight = Math.max(1, Number(rightQueue[0].projectWeight || 1));
      const service = Number(recentService[leftId] || 0) / leftWeight
        - Number(recentService[rightId] || 0) / rightWeight;
      if (service !== 0) return service;
      return compareWithinProject(leftQueue[0], rightQueue[0]) || leftId.localeCompare(rightId);
    });
    const [projectId, queue] = candidates[0];
    result.push(queue.shift());
    recentService[projectId] = Number(recentService[projectId] || 0) + 1;
  }
  return result;
}

export function createSupervisorReport(state, options = {}) {
  const integrityFaults = workflowIntegrityFaults(state);
  const allActions = sortActions(
    state,
    (state.tasks || []).flatMap((task) => taskActions(state, task, options)),
    options,
  );
  const passiveActionTypes = new Set([
    "waiting_on_architecture",
    "waiting_on_dependency",
    "waiting_for_retry",
    "waiting_on_qa_integration_handoff",
    "waiting_for_github_remote_recovery",
    "blocked",
    "release_candidate_ready",
  ]);
  const actions = options.includeWaiting || options.all
    ? allActions
    : allActions.filter((action) => !passiveActionTypes.has(action.type));
  return {
    generatedAt: new Date().toISOString(),
    intervalSeconds: Number(options.intervalSeconds || 15),
    mode: options.mode || "once",
    projects: (state.projects || []).map((project) => projectSummary(state, project)),
    totals: {
      projects: (state.projects || []).length,
      tasks: (state.tasks || []).length,
      actions: actions.length,
      waiting: allActions.filter((action) => passiveActionTypes.has(action.type)).length,
      actionsByType: actions.reduce((counts, action) => {
        counts[action.type] = (counts[action.type] || 0) + 1;
        return counts;
      }, {}),
      integrityFaults: integrityFaults.length,
    },
    integrityFaults,
    actions,
  };
}

export function formatSupervisorReport(report) {
  const lines = [
    `StudioOps supervisor sweep (${report.generatedAt})`,
    `Projects: ${report.totals.projects}  Tasks: ${report.totals.tasks}  Actions: ${report.totals.actions}  Waiting: ${report.totals.waiting}  Integrity faults: ${report.totals.integrityFaults || 0}`,
    "",
  ];

  for (const fault of report.integrityFaults || []) {
    lines.push(`[integrity] ${fault.taskId} ${fault.fault}: ${fault.reason}`);
  }
  if ((report.integrityFaults || []).length) lines.push("");

  if (!report.actions.length) {
    lines.push("No actionable work found.");
    return lines.join("\n");
  }

  for (const action of report.actions) {
    const target = action.role ? ` -> ${action.role}` : "";
    lines.push(`[${action.projectKey}] ${action.taskId} ${action.type}${target}`);
    lines.push(`  ${action.taskTitle}`);
    lines.push(`  Reason: ${action.reason}`);
    lines.push(`  Task: ${action.taskUrl}`);
    if (action.prUrl) lines.push(`  PR: ${action.prUrl}`);
    if (action.branchName) lines.push(`  Branch: ${action.branchName}`);
    if (action.reviewSubjectSha) lines.push(`  Review subject SHA: ${action.reviewSubjectSha}`);
    if (action.integrationBranch) lines.push(`  QA branch: ${action.integrationBranch}${action.integrationBranchUrl ? ` (${action.integrationBranchUrl})` : ""}`);
    if (action.integrationStatus) lines.push(`  QA status: ${action.integrationStatus}`);
    if (action.integrationCandidateBranch) lines.push(`  QA candidate: ${action.integrationCandidateBranch}${action.integrationCandidateCommit ? ` at ${action.integrationCandidateCommit}` : ""}`);
    if (action.integrationPrUrl) lines.push(`  QA integration PR: ${action.integrationPrUrl}`);
    if (action.integrationCheckState?.state) lines.push(`  QA checks: ${action.integrationCheckState.state}`);
    if (action.integrationBlocker) lines.push(`  QA blocker: ${action.integrationBlocker}`);
    if (action.promptCommand) lines.push(`  Prompt: ${action.promptCommand}`);
    if (action.reviewCommand) lines.push(`  Review command: ${action.reviewCommand}`);
    if (action.integrationCommand) lines.push(`  Integration command: ${action.integrationCommand}`);
    if (action.nextStatus) lines.push(`  Next status: ${action.nextStatus}`);
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}
