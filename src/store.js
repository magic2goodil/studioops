import { sha256Digest, projectRepositoryIdentity, loadProjectComponentImpactMapAtCommit } from "./component-impact-map.js";
import { readFile, open, stat } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import readline from "node:readline/promises";
import { stdin as terminalInput, stdout as terminalOutput } from "node:process";
import { sanitizedCreditAdmission } from "./credit-admission-evidence.js";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  assertCandidateEnvelope,
  invalidateCandidate,
  normalizeGitSha,
} from "./candidate-manifest.js";
import {
  assertCanonicalCandidateRepositoryAuthority,
  createCandidateRepositoryTestVerificationObservation,
  verifyCandidateRepositoryState,
} from "./candidate-repository.js";
import {
  cleanupGitHubAppAuth,
  githubAppAuthSecrets,
  prepareGitHubAppAuth,
  redactSecrets,
} from "./github-app-auth.js";
import {
  branchWebUrl,
  integrationBranchName,
  integrationBranchSafetyError,
  projectUsesTrustLeadQa,
  trustLeadApprovalsEnabled,
} from "./integration-policy.js";
import { defaultStudioOpsCredentialsRoot, missionControlDataDir } from "./runtime-paths.js";
import {
  loadConfig,
  normalizeProjectRunAdmissionPolicy,
  normalizeProjectWorkflowMode,
  normalizeTechOpsPolicy,
  normalizeWorkspaceRetention,
  withDefaultProjectStandards,
  resolveStandardReference,
} from "./config.js";
import { activeSelfUpdateLease } from "./self-update-lease.js";
import {
  CANONICAL_LIFECYCLE_STATUSES,
  evaluateLifecycleTransition,
  createOperatorAdoptionLifecycleContext,
  lifecycleEvidenceChanged,
  positiveStateVersion,
} from "./lifecycle-policy.js";
import {
  DATABASE_FILE,
  LEGACY_DATA_FILE,
  ensureStateDatabase,
  mutateCandidateQaDecisionState,
  mutateDatabaseState,
  mutateRunClaimState as mutateRunClaimDatabaseState,
  commitOperatorCandidateAdoption,
  mutateScopeDispatchState as mutateScopeDispatchDatabaseState,
  mutateHostedRcAggregate,
  mutateRuntimeActivationState,
  readRuntimeActivationOperation,
  readHostedRcAggregate,
  mutateQaRevocationIntentState,
  mutateQaRevocationSettlementState,
  readDatabaseState,
  readDatabaseStateReadOnly,
  recordCurrentTaskOperation,
  dependencyGraphErrorsInState,
  validateTaskRelationshipsInState,
  readPrerequisiteFailureRecovery,
  writeDatabaseState,
  admitCompletedReviewCreditRetirement,
  admitPrepaidCreditRetirement,
} from "./state-database.js";
import {
  assertQaRevocationIntent,
  normalizeQaRevocationSettlement,
} from "./qa-revocation-records.js";
import {
  createRemediationHandoff,
  currentRemediationHandoff,
  remediationPromptSection,
  supersedeRemediationHandoff,
} from "./remediation-handoff.js";
import {
  assertChangedFileEvidenceMatches,
  assertChangedFilesWithinImpactPlan,
  assertImpactPlanProjectBinding,
  exactCandidateChangedFiles,
  verifyAdoptionCandidate,
  verifyScopedBuilderHandoff,
  normalizeOperatorAdoptionRequest,
  impactScopeDigest,
  remapTaskImpactScope,
  resolveProjectImpactPlan,
} from "./impact-planner.js";
import {
  createQaRevocationTestObservation,
  settleReleaseCandidatePullRequestForRevocation,
} from "./qa-approval-revocation.js";
import {
  OWNER_QA_PROJECT_DEFINITION_FIELDS,
  OWNER_QA_TASK_DEFINITION_FIELDS,
  assertCurrentOwnerQaPacket,
} from "./owner-qa-packet.js";
import {
  assertCurrentIsolatedTestAuthority,
  consumeIsolatedTestAuthority,
  isolatedTestAdapterRun,
  registerIsolatedTestAdapter,
} from "./test-authority-realm.js";
import {
  assertFailureIncident,
  failureIncidentCompatibilityCircuit,
} from "./failure-containment.js";

const DATA_DIR = missionControlDataDir();
const DATA_FILE = LEGACY_DATA_FILE;
const qaDecisionTestAuthority = consumeIsolatedTestAuthority((capability) => capability);

function requireQaDecisionTestAuthority() {
  if (!qaDecisionTestAuthority) {
    throw new Error("QA-decision test authority is unavailable.");
  }
  assertCurrentIsolatedTestAuthority(qaDecisionTestAuthority);
  return qaDecisionTestAuthority;
}

const VALID_STATUSES = new Set(CANONICAL_LIFECYCLE_STATUSES.filter((status) => status !== "legacy_untrusted"));

const VALID_REVIEW_OUTCOMES = new Set([
  "approved",
  "changes_requested",
  "skipped",
]);

const REVIEW_COMPLETE_OUTCOMES = new Set([
  "approved",
  "skipped",
]);

const VALID_RUN_STATUSES = new Set([
  "queued",
  "running",
  "notified",
  "completed",
  "failed",
  "cancelled",
]);

const DEPENDENCY_COMPLETE_STATUSES = new Set([
  "approved",
  "merged",
  "deployed",
  "done",
  "closed",
]);

const ACTIVE_RUN_STATUSES = new Set(["queued", "running"]);
const WORKSPACE_TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);
const TASK_TERMINAL_STATUSES = new Set(["merged", "deployed", "done"]);
const DEFAULT_ORPHANED_TASK_GRACE_MS = 15 * 60 * 1000;
const DEFAULT_TRANSIENT_RECOVERY_MS = 2 * 60 * 1000;
const MAX_TRANSIENT_RECOVERY_MS = 15 * 60 * 1000;
const DEFAULT_MAX_TRANSIENT_RECOVERIES = 1;
const GITHUB_REMOTE_RECOVERY_DELAYS_MS = [
  60_000,
  2 * 60_000,
  4 * 60_000,
  8 * 60_000,
  15 * 60_000,
];
const VALID_DELIVERY_MODES = new Set(["functional", "prototype", "visual-only"]);
const VALID_DELIVERY_POLICY_PROFILES = new Set(["standard", "prototype-fast-lane"]);
const CAPABILITY_KEYS = ["backend", "frontend", "accessibility", "lead"];
const ARCHITECTURE_TASK_PATTERN = /\b(app|application|platform|product|system|dashboard|portal|website|web app|mobile|native|mockup|redesign)\b/i;
const RELEASE_CANDIDATE_REVOCATION_SETTLED = Symbol("studioops.release-candidate-revocation-settled");
const RELEASE_RECONCILIATION_TASK_STATUSES = new Set([
  "user_review",
  "promotion_blocked",
  "merged",
  "deployed",
  "done",
]);

export const READINESS_FIELDS = Object.freeze([
  "userStory", "expectedOutcome", "acceptanceCriteria", "affectedSurfaces",
  "workAreas", "validationPlan", "riskClassification", "privacyNotes",
  "securityNotes", "dependsOnTaskIds", "architectureDecision",
]);

function fieldsChanged(previous = {}, current = {}, fields = []) {
  return fields.some((field) => !isDeepStrictEqual(previous[field], current[field]));
}

function readinessValuePresent(field, value) {
  if (field === "dependsOnTaskIds") return Array.isArray(value);
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") return Object.keys(value).length > 0;
  return Boolean(String(value || "").trim());
}

export function evaluateTaskReadiness(task = {}, state = null) {
  const missing = [];
  const inheritedArchitectureDecision = state
    && task.architectureStatus === "inherited"
    && architectureIsCompleteInState(state, task)
    ? (() => {
        const parent = findTask(state, task.architectureParentTaskId || task.parentTaskId);
        return parent?.architectureDecision || parent?.architectureSummary || "";
      })()
    : "";
  const aliases = {
    affectedSurfaces: task.affectedSurfaces || task.workAreas,
    architectureDecision: task.architectureDecision || task.architectureSummary
      || inheritedArchitectureDecision
      || (task.architectureWaiver ? "waived" : "")
      || (task.architectureStatus === "not_required" ? "not_required" : ""),
  };
  for (const field of READINESS_FIELDS) {
    const value = aliases[field] ?? task[field];
    if (!readinessValuePresent(field, value)) missing.push(field);
  }
  const dependencyErrors = state ? dependencyGraphErrors(state, task) : [];
  return {
    ready: missing.length === 0 && dependencyErrors.length === 0,
    missing,
    dependencyErrors,
  };
}

export function dependencyGraphErrors(state, task) {
  return dependencyGraphErrorsInState(state, task);
}

export function completionEvidenceForTask(state, task = {}) {
  const reviews = (state.reviews || []).filter((review) => review.taskId === task.id && !review.invalidatedAt);
  const currentReviews = reviews.filter((review) => reviewMatchesCurrentCandidate(task, review));
  const requiredStages = state.projects
    ? reviewStagesForTask(findProject(state, task.projectId) || {}, task).filter((stage) => stage.required !== false)
    : [];
  const missingReviews = requiredStages.filter((stage) => !currentReviews.some((review) => (
    (review.stageKey === stage.key || review.status === stage.status) && ["approved", "skipped"].includes(review.outcome)
  ))).map((stage) => stage.key || stage.status);
  const project = (state.projects || []).find((item) => item.id === task.projectId) || {};
  const subjectSha = String(task.reviewSubjectSha || task.candidateIdentity?.commitSha || "").trim();
  const exactReceipt = (value) => {
    if (!value || typeof value !== "object" || !subjectSha) return false;
    const boundSha = String(value.subjectSha || value.sourceSha || value.commitSha || "").trim();
    return boundSha === subjectSha && Boolean(String(value.id || value.url || value.recordedAt || "").trim());
  };
  const localWorkflow = projectUsesLocalWorkflow(project);
  const requiresRelease = task.type === "release" || task.completionPolicy?.releaseRequired === true;
  const requiresDeployment = task.type === "deployment" || task.area === "deployment" || task.completionPolicy?.deploymentRequired === true;
  const merge = localWorkflow || exactReceipt(task.mergeEvidence);
  const release = !requiresRelease || exactReceipt(task.releaseEvidence);
  const deployment = !requiresDeployment || exactReceipt(task.deploymentEvidence);
  const verification = exactReceipt(task.verificationEvidence);
  return {
    complete: missingReviews.length === 0 && merge && release && deployment && verification,
    missingReviews,
    missing: [
      ...(merge ? [] : ["merge"]),
      ...(release ? [] : ["release"]),
      ...(deployment ? [] : ["deployment"]),
      ...(verification ? [] : ["verification"]),
    ],
  };
}

export function projectUsesLocalWorkflow(project = {}) {
  return normalizeProjectWorkflowMode(project.workflowMode || "auto") === "local";
}

export function taskHasExactReviewSubject(task = {}) {
  try {
    normalizeGitSha(task.reviewSubjectSha, "review subject SHA");
    return true;
  } catch {
    return false;
  }
}

const DEFAULT_REVIEW_PIPELINE = [
  {
    key: "backend",
    label: "Backend Review",
    role: "backend-reviewer",
    status: "backend_review",
    required: true,
    description: "Review API contracts, persistence, auth, privacy, security, migrations, and deployment risk.",
  },
  {
    key: "frontend",
    label: "Frontend Review",
    role: "frontend-reviewer",
    status: "frontend_review",
    required: true,
    description: "Review UI/UX, responsiveness, accessibility, design-system reuse, content editability, and browser health.",
  },
  {
    key: "accessibility",
    label: "Accessibility Review",
    role: "accessibility-reviewer",
    status: "accessibility_review",
    required: true,
    description: "Expert review of contrast, readable typography, focus-visible states, keyboard behavior, semantics, labels, alt text, ARIA use, and screen-reader basics before lead review.",
  },
  {
    key: "lead",
    label: "Primary Lead Review",
    role: "lead-reviewer",
    status: "lead_review",
    required: true,
    description: "Review product fit, architecture, reviewer findings, PR/task scope, and readiness for the human owner.",
  },
];

const DEFAULT_REVIEW_POLICY = {
  maxBuilderReviewCycles: 2,
  reviewerMayFixSmallIssues: true,
  leadOwnsFinalDecisionAtLimit: true,
  trustLeadApprovals: false,
  qaReviewerRole: "qa-reviewer",
  integrationBranch: "",
};

export {
  DATA_DIR,
  DATA_FILE,
  DATABASE_FILE,
  VALID_STATUSES,
  VALID_REVIEW_OUTCOMES,
  VALID_RUN_STATUSES,
  DEFAULT_REVIEW_PIPELINE,
  DEFAULT_REVIEW_POLICY,
  VALID_DELIVERY_POLICY_PROFILES,
};

export const WORKSPACE_RETENTION_STATUSES = Object.freeze([...WORKSPACE_TERMINAL_STATUSES]);

function workspaceSegment(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 72);
}

export function expectedRunWorkspacePath(workspaceRoot, projectKey, runId, branchName) {
  const root = path.resolve(String(workspaceRoot || ""));
  const project = workspaceSegment(projectKey);
  const run = workspaceSegment(runId);
  const branch = workspaceSegment(branchName);
  if (!root || !project || !run || !branch) return "";
  return path.join(root, project, `${run}-${branch}`);
}

function canonicalPathIdentity(value) {
  const resolved = path.resolve(String(value || ""));
  const missingSegments = [];
  let current = resolved;
  while (true) {
    try {
      return {
        resolved,
        canonical: path.join(realpathSync(current), ...missingSegments),
        exists: missingSegments.length === 0,
        error: "",
      };
    } catch (error) {
      if (error?.code !== "ENOENT") return { resolved, canonical: "", exists: false, error: "path_resolution_failed" };
      const parent = path.dirname(current);
      if (parent === current) return { resolved, canonical: "", exists: false, error: "path_resolution_failed" };
      missingSegments.unshift(path.basename(current));
      current = parent;
    }
  }
}

function pathIdentitiesOverlap(left, right) {
  const overlaps = (a, b) => a === b || a.startsWith(`${b}${path.sep}`) || b.startsWith(`${a}${path.sep}`);
  return overlaps(left.resolved, right.resolved) || overlaps(left.canonical, right.canonical);
}

export function workspacePathProtectionReason(run = {}, input = {}) {
  const workspaceRoot = String(input.workspaceRoot || "").trim();
  const candidate = String(run.workspacePath || "").trim();
  if (!workspaceRoot || !candidate) return "missing_workspace_path";
  const rootIdentity = canonicalPathIdentity(workspaceRoot);
  const candidateIdentity = canonicalPathIdentity(candidate);
  if (rootIdentity.error) return "unresolvable_workspace_root";
  if (candidateIdentity.error) return "unresolvable_workspace_path";
  const root = rootIdentity.resolved;
  const resolved = candidateIdentity.resolved;
  const relative = path.relative(root, resolved);
  if (!relative || relative.startsWith("..")) return "outside_workspace_root";
  for (let current = resolved; current !== root && current.startsWith(`${root}${path.sep}`); current = path.dirname(current)) {
    try {
      if (lstatSync(current).isSymbolicLink()) return "symlinked_workspace_ancestor";
    } catch (error) {
      // A not-yet-created path is verified by the filesystem adapter at deletion time.
      if (error?.code !== "ENOENT") return "unresolvable_workspace_path";
    }
  }
  if (rootIdentity.exists && rootIdentity.canonical !== root) return "symlinked_workspace_root";
  if (candidateIdentity.exists && candidateIdentity.canonical !== resolved) return "symlinked_workspace_ancestor";
  if (relative.split(path.sep).includes("candidates")) return "candidate_artifact_path";
  if (run.workspaceStrategy !== "worktree" && run.workspaceStrategy !== "clone" && run.workspaceStrategy !== "local-clone") {
    return "unexpected_workspace_strategy";
  }
  const project = input.project || {};
  const sourceRepoPaths = [project.repoPath, ...(input.sourceRepoPaths || [])]
    .map((item) => String(item || "").trim())
    .filter(Boolean);
  for (const sourceRepoPath of sourceRepoPaths) {
    const sourceIdentity = canonicalPathIdentity(sourceRepoPath);
    if (sourceIdentity.error) return "unresolvable_source_repository_path";
    if (pathIdentitiesOverlap(sourceIdentity, candidateIdentity)) return "source_repository_path";
  }
  const expected = expectedRunWorkspacePath(root, project.key || run.projectKey, run.id, run.branchName || run.branch);
  if (!expected || expected !== resolved) return "workspace_identity_mismatch";
  return "";
}

function cleanupEvidence(run, input, result) {
  const safeError = String(result.error || "")
    .replace(/(https?:\/\/)[^/\s:@]+:[^@\s/]+@/gi, "$1[REDACTED]@")
    .replace(/\b(?:github_pat_|gh[pousr]_)[a-z0-9_]{8,}\b/gi, "[REDACTED]")
    .replace(/\b((?:authorization|bearer|token|secret|password|private[-_ ]?key)\s*[:=]\s*)\S+/gi, "$1[REDACTED]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
  return {
    runId: run.id,
    strategy: run.workspaceStrategy || "",
    logicalBytes: Number.isFinite(Number(input.logicalBytes)) && Number(input.logicalBytes) >= 0 ? Number(input.logicalBytes) : 0,
    filesystemReclaimedBytes: Number.isFinite(Number(input.filesystemReclaimedBytes)) && Number(input.filesystemReclaimedBytes) >= 0
      ? Number(input.filesystemReclaimedBytes)
      : null,
    reason: String(input.reason || "retention_sweep").trim().slice(0, 120),
    leaseId: String(input.leaseId || "").trim().slice(0, 160),
    claimedAt: String(input.claimedAt || run.workspaceCleanup?.claimedAt || "").trim(),
    finalizedAt: String(input.now || new Date().toISOString()).trim(),
    error: safeError,
  };
}

function workspaceMeasurementBindingReason(run, input = {}, state = null) {
  if (!Object.prototype.hasOwnProperty.call(input, "workspaceMeasurementBindings")) return "";
  const bindings = input.workspaceMeasurementBindings;
  const binding = bindings instanceof Map ? bindings.get(run.id)
    : bindings && typeof bindings === "object" && Object.prototype.hasOwnProperty.call(bindings, run.id)
      ? bindings[run.id] : null;
  if (!binding) return "workspace_not_measured";
  if (binding.workspacePath !== run.workspacePath || binding.workspaceStrategy !== run.workspaceStrategy
    || binding.projectId !== (run.projectId || "")) return "workspace_measurement_changed";
  if (state) {
    const project = (state.projects || []).find((item) => item.id === run.projectId || item.key === run.projectKey);
    if (binding.sourceRepoPath !== (project?.repoPath || run.sourceRepoPath || "")) return "workspace_measurement_changed";
  }
  return "";
}

function verifiedWorkspaceBytes(run, input = {}, state = null) {
  if (workspaceMeasurementBindingReason(run, input, state)) return null;
  const supplied = input.verifiedWorkspaceBytes;
  const value = supplied instanceof Map
    ? supplied.get(run.id)
    : supplied && typeof supplied === "object" && Object.prototype.hasOwnProperty.call(supplied, run.id)
      ? supplied[run.id]
      : run.workspaceBytesVerified === true ? run.workspaceBytes : undefined;
  const bytes = Number(value);
  return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
}

function activeRunWorkspaceReferences(state) {
  const references = [];
  let ambiguous = false;
  for (const value of (state.runs || [])
    .filter((run) => ACTIVE_RUN_STATUSES.has(run.status))
    .flatMap((run) => [run.workspacePath, run.executionRepoPath])) {
    if (!String(value || "").trim()) continue;
    const identity = canonicalPathIdentity(value);
    if (identity.error) ambiguous = true;
    else references.push(identity);
  }
  return { references, ambiguous };
}

function activeReferenceProtectsPath(activeReferences, workspacePath) {
  if (activeReferences.ambiguous) return true;
  const candidateIdentity = canonicalPathIdentity(workspacePath);
  return candidateIdentity.error || activeReferences.references.some((reference) => (
    pathIdentitiesOverlap(reference, candidateIdentity)
  ));
}

function verifiedRetainedWorkspaceBytesInState(state, input, root, activeReferences) {
  const sourceRepoPaths = (state.projects || []).map((project) => project.repoPath).filter(Boolean);
  return (state.runs || []).reduce((total, run) => {
    if (!WORKSPACE_TERMINAL_STATUSES.has(run.status)) return total;
    if (run.workspaceCleanup?.state === "completed") return total;
    const project = (state.projects || []).find((item) => item.id === run.projectId || item.key === run.projectKey);
    if (activeReferenceProtectsPath(activeReferences, run.workspacePath)) return total;
    if (workspacePathProtectionReason(run, { workspaceRoot: root, project, sourceRepoPaths })) return total;
    const bytes = verifiedWorkspaceBytes(run, input, state);
    return bytes === null ? total : total + bytes;
  }, 0);
}

function incrementRetentionReason(report, reason, bytes = null) {
  report.excludedByReason[reason] = (report.excludedByReason[reason] || 0) + 1;
  if (bytes === null) {
    report.excludedUnknownSizeCountByReason[reason] = (report.excludedUnknownSizeCountByReason[reason] || 0) + 1;
  } else {
    report.excludedVerifiedBytesByReason[reason] = (report.excludedVerifiedBytesByReason[reason] || 0) + bytes;
  }
}

function retentionSelectionInState(state, input = {}) {
  const policy = normalizeWorkspaceRetention(input.policy || {});
  const report = {
    consideredCount: (state.runs || []).length,
    eligibleCount: 0,
    selectedCount: 0,
    excludedCount: 0,
    excludedByReason: {},
    excludedVerifiedBytesByReason: {},
    excludedUnknownSizeCountByReason: {},
  };
  if (!policy.enabled) {
    report.excludedCount = report.consideredCount;
    if (report.excludedCount) {
      report.excludedByReason.policy_disabled = report.excludedCount;
      report.excludedUnknownSizeCountByReason.policy_disabled = report.excludedCount;
    }
    return { candidates: [], report };
  }
  const nowMs = Number(input.nowMs ?? Date.now());
  const pressure = input.pressure === true;
  const root = String(input.workspaceRoot || "");
  const activeReferences = activeRunWorkspaceReferences(state);
  if (activeReferences.ambiguous) {
    report.excludedCount = report.consideredCount;
    if (report.excludedCount) {
      report.excludedByReason.active_reference_ambiguous = report.excludedCount;
      report.excludedUnknownSizeCountByReason.active_reference_ambiguous = report.excludedCount;
    }
    return { candidates: [], report };
  }
  const sourceRepoPaths = (state.projects || []).map((project) => project.repoPath).filter(Boolean);
  const verifiedRetainedBytes = verifiedRetainedWorkspaceBytesInState(state, input, root, activeReferences);
  const capacityPressure = verifiedRetainedBytes > policy.maxRetainedBytes;
  const candidates = [];
  for (const run of state.runs || []) {
    let exclusion = "";
    if (!WORKSPACE_TERMINAL_STATUSES.has(run.status)) exclusion = "nonterminal_run";
    else if (run.workspaceCleanup?.state === "completed") exclusion = "cleanup_completed";
    const completedMs = Date.parse(run.completedAt || run.updatedAt || "");
    if (!exclusion && !Number.isFinite(completedMs)) exclusion = "missing_terminal_timestamp";
    const project = (state.projects || []).find((item) => item.id === run.projectId || item.key === run.projectKey);
    const protection = exclusion ? "" : workspacePathProtectionReason(run, { workspaceRoot: root, project, sourceRepoPaths });
    if (!exclusion && protection) exclusion = `protected_${protection}`;
    if (!exclusion && activeReferenceProtectsPath(activeReferences, run.workspacePath)) {
      exclusion = "active_workspace_reference";
    }
    const measurementExclusion = workspaceMeasurementBindingReason(run, input, state);
    if (!exclusion && measurementExclusion === "workspace_measurement_changed") exclusion = measurementExclusion;
    if (exclusion) {
      incrementRetentionReason(report, exclusion, verifiedWorkspaceBytes(run, input, state));
      continue;
    }
    const ageHours = (nowMs - completedMs) / 3_600_000;
    const verifiedBytes = verifiedWorkspaceBytes(run, input, state);
    const retentionEligible = ageHours >= policy.retainForHours[run.status];
    const pressureAgeEligible = ageHours >= policy.pressureMinAgeHours;
    const pressureEligible = verifiedBytes !== null
      && (pressure || capacityPressure)
      && pressureAgeEligible;
    const pressureDiscoveryEligible = input.includeUnverifiedPressureCandidates === true
      && pressure
      && pressureAgeEligible;
    if (!retentionEligible && !pressureEligible && !pressureDiscoveryEligible) {
      incrementRetentionReason(
        report,
        (pressure || capacityPressure) && pressureAgeEligible && verifiedBytes === null
          ? "unverified_workspace_size"
          : "minimum_age_not_reached",
        verifiedBytes,
      );
      continue;
    }
    if (measurementExclusion) {
      incrementRetentionReason(report, measurementExclusion, verifiedBytes);
      continue;
    }
    candidates.push({
      runId: run.id,
      projectId: run.projectId || "",
      workspacePath: run.workspacePath,
      workspaceStrategy: run.workspaceStrategy,
      status: run.status,
      completedAt: run.completedAt || run.updatedAt,
      ageHours,
      logicalBytes: verifiedBytes ?? 0,
      verified: verifiedBytes !== null,
      retentionEligible,
      pressureEligible,
      discoveryOnly: !retentionEligible && !pressureEligible,
      eligibilityReason: retentionEligible
        ? "status_retention"
        : pressure ? "disk_pressure" : "capacity_pressure",
    });
  }
  candidates.sort((a, b) => (
    a.completedAt.localeCompare(b.completedAt)
    || a.runId.localeCompare(b.runId)
  ));
  report.eligibleCount = candidates.length;
  report.excludedCount = report.consideredCount - report.eligibleCount;
  return { candidates, report, verifiedRetainedBytes, capacityPressure };
}

export function eligibleRunWorkspaceSnapshotsInState(state, input = {}) {
  const selection = retentionSelectionInState(state, input);
  return input.withSelectionReport === true ? selection : selection.candidates;
}

export async function eligibleRunWorkspaceSnapshots(input = {}) {
  return eligibleRunWorkspaceSnapshotsInState(await readStateReadOnly(), input);
}

export function claimRunWorkspaceCandidatesInState(state, input = {}) {
  const nowMs = Number(input.nowMs ?? Date.now());
  const now = input.now || new Date(nowMs).toISOString();
  const policy = normalizeWorkspaceRetention(input.policy || {});
  const requestedLeaseId = String(input.leaseId || "").trim();
  const leaseId = requestedLeaseId || randomUUID();
  if (!policy.enabled) {
    const selection = retentionSelectionInState(state, input);
    return { leaseId, expiresAt: "", candidates: [], selectionReport: selection.report };
  }
  const expiresAt = new Date(nowMs + policy.cleanupLeaseSeconds * 1000).toISOString();
  const selection = retentionSelectionInState(state, input);
  const snapshots = selection.candidates;
  const root = String(input.workspaceRoot || "");
  const activeReferences = activeRunWorkspaceReferences(state);
  const verifiedRetainedBytes = selection.verifiedRetainedBytes
    ?? verifiedRetainedWorkspaceBytesInState(state, input, root, activeReferences);
  const capacityPressure = selection.capacityPressure ?? verifiedRetainedBytes > policy.maxRetainedBytes;
  const maximumClaims = Math.min(
    policy.maxDeletesPerSweep,
    Number.isSafeInteger(Number(input.limit)) && Number(input.limit) > 0
      ? Number(input.limit)
      : policy.maxDeletesPerSweep,
  );
  const available = [];
  const claimExclusions = {};
  const claimExcludedVerifiedBytes = {};
  const claimExcludedUnknownSizes = {};
  const excludeClaim = (reason, item = null) => {
    claimExclusions[reason] = (claimExclusions[reason] || 0) + 1;
    if (item?.verified) {
      claimExcludedVerifiedBytes[reason] = (claimExcludedVerifiedBytes[reason] || 0) + item.logicalBytes;
    } else {
      claimExcludedUnknownSizes[reason] = (claimExcludedUnknownSizes[reason] || 0) + 1;
    }
  };
  for (const item of snapshots) {
    const run = (state.runs || []).find((candidate) => candidate.id === item.runId);
    const expiry = Date.parse(run?.workspaceCleanup?.leaseExpiresAt || "");
    if (!item.verified) excludeClaim("unverified_workspace_size", item);
    else if (run?.workspaceCleanup?.state === "claimed" && Number.isFinite(expiry) && expiry > nowMs) {
      excludeClaim("active_cleanup_lease", item);
    } else available.push(item);
  }
  let selected;
  if (input.pressure === true || !capacityPressure) {
    selected = available;
  } else {
    selected = available.filter((item) => item.retentionEligible);
    let remainingExcess = Math.max(
      0,
      verifiedRetainedBytes
        - policy.maxRetainedBytes
        - selected.reduce((total, item) => total + item.logicalBytes, 0),
    );
    for (const item of available) {
      if (remainingExcess <= 0 || selected.length >= maximumClaims) break;
      if (selected.includes(item) || !item.pressureEligible) continue;
      selected.push(item);
      remainingExcess = Math.max(0, remainingExcess - item.logicalBytes);
    }
  }
  const candidates = [];
  const selectedWithinLimit = selected.slice(0, maximumClaims);
  if (selected.length > selectedWithinLimit.length) {
    claimExclusions.sweep_limit = selected.length - selectedWithinLimit.length;
    claimExcludedVerifiedBytes.sweep_limit = selected.slice(selectedWithinLimit.length)
      .reduce((total, item) => total + item.logicalBytes, 0);
  }
  if (capacityPressure && input.pressure !== true) {
    const selectedIds = new Set(selected.map((item) => item.runId));
    for (const item of available) {
      if (!selectedIds.has(item.runId) && item.pressureEligible && !item.retentionEligible) {
        excludeClaim("capacity_target_satisfied", item);
      }
    }
  }
  for (const snapshot of selectedWithinLimit) {
    const run = (state.runs || []).find((item) => item.id === snapshot.runId);
    if (!run) continue;
    run.workspaceCleanup = { state: "claimed", leaseId, claimedAt: now, leaseExpiresAt: expiresAt };
    const candidate = structuredClone(run);
    if (Object.prototype.hasOwnProperty.call(input, "workspaceMeasurementBindings")) {
      const project = (state.projects || []).find((item) => item.id === run.projectId || item.key === run.projectKey);
      candidate.project = { ...project, repoPath: project?.repoPath || run.sourceRepoPath || "" };
    }
    candidates.push(candidate);
  }
  state.meta = state.meta || {};
  state.meta.workspaceRetention = {
    ...(state.meta.workspaceRetention || {}),
    lastSweepAt: now,
    lastSweepLeaseId: leaseId,
    pressure: input.pressure === true,
    pressureIncident: input.pressure === true
      ? { at: now, reason: String(input.pressureReason || "disk_pressure").slice(0, 120) }
      : state.meta.workspaceRetention?.pressureIncident || null,
    candidateCount: candidates.length,
    verifiedRetainedBytes,
    maxRetainedBytes: policy.maxRetainedBytes,
  };
  const selectionReport = {
    ...selection.report,
    selectedCount: candidates.length,
    excludedCount: selection.report.excludedCount
      + Object.values(claimExclusions).reduce((total, count) => total + count, 0),
    excludedByReason: { ...selection.report.excludedByReason, ...claimExclusions },
    excludedVerifiedBytesByReason: {
      ...selection.report.excludedVerifiedBytesByReason,
      ...claimExcludedVerifiedBytes,
    },
    excludedUnknownSizeCountByReason: {
      ...selection.report.excludedUnknownSizeCountByReason,
      ...claimExcludedUnknownSizes,
    },
  };
  return { leaseId, expiresAt, candidates, selectionReport };
}

export async function claimRunWorkspaceCandidates(input = {}) {
  return mutateState(async (state) => claimRunWorkspaceCandidatesInState(state, input), {
    operationName: "workspace_cleanup.claim",
  });
}

export function finalizeRunWorkspaceCleanupInState(state, runId, input = {}) {
  const run = (state.runs || []).find((item) => item.id === runId);
  if (!run) throw new Error(`Unknown run: ${runId}`);
  const cleanup = run.workspaceCleanup || {};
  if (cleanup.state === "completed") return structuredClone(cleanup);
  if (cleanup.leaseId !== String(input.leaseId || "").trim()) return null;
  const leaseExpiresAt = Date.parse(cleanup.leaseExpiresAt || "");
  if (!Number.isFinite(leaseExpiresAt) || leaseExpiresAt <= Number(input.nowMs ?? Date.now())) return null;
  const evidence = cleanupEvidence(run, input, input.success === false ? { error: input.error } : {});
  run.workspaceCleanup = { ...evidence, state: input.success === false ? "released" : "completed" };
  return structuredClone(run.workspaceCleanup);
}

export async function finalizeRunWorkspaceCleanup(runId, input = {}) {
  return mutateState(async (state) => finalizeRunWorkspaceCleanupInState(state, runId, input), {
    operationName: "workspace_cleanup.finalize",
  });
}

export function releaseRunWorkspaceCleanupInState(state, runId, input = {}) {
  const run = (state.runs || []).find((item) => item.id === runId);
  if (!run) throw new Error(`Unknown run: ${runId}`);
  const cleanup = run.workspaceCleanup || {};
  if (cleanup.state === "released") return structuredClone(cleanup);
  if (cleanup.state === "completed") return structuredClone(cleanup);
  if (cleanup.leaseId !== String(input.leaseId || "").trim()) return null;
  const evidence = cleanupEvidence(run, input, { error: input.error });
  run.workspaceCleanup = {
    ...evidence,
    state: "released",
    releasedAt: evidence.finalizedAt,
  };
  return structuredClone(run.workspaceCleanup);
}

export async function releaseRunWorkspaceCleanup(runId, input = {}) {
  return mutateState(async (state) => releaseRunWorkspaceCleanupInState(state, runId, input), {
    operationName: "workspace_cleanup.release",
  });
}

export async function ensureDataFile() {
  await ensureStateDatabase();
}

export async function readState() {
  return readDatabaseState();
}

export async function readStateReadOnly() {
  return readDatabaseStateReadOnly();
}

export async function writeState(state) {
  const now = new Date().toISOString();
  state.meta = state.meta || {};
  state.meta.updatedAt = now;
  state.meta.storageBackend = "sqlite";
  await writeDatabaseState(state);
}

/** Scheduling composition root is the sole native initial-scope writer. */
export const mutateScopeDispatchState = (mutator, options = {}) => mutateScopeDispatchDatabaseState(mutator, { idempotent: true, ...options });
export const mutateRunClaimState = (mutator, options = {}) => mutateRunClaimDatabaseState(mutator, options);

export async function mutateState(mutator, options = {}) {
  // This public state-transform API is retry-safe by contract. Callers that
  // perform any non-repeatable work must opt out or use a fenced operation.
  return mutateDatabaseState(mutator, { idempotent: true, ...options });
}

const ACTIVE_TECHOPS_QA_BUNDLE_STATUSES = new Set(["ready", "partially_reviewed"]);

function boundedTechOpsEvidence(value, maxOutputChars = 4_000) {
  const item = value && typeof value === "object" ? value : {};
  return {
    status: String(item.status || "unknown").slice(0, 80),
    reason: boundedRecoveryDiagnostic(item.reason || item.output || "").slice(0, maxOutputChars),
    observedSha: String(item.observedSha || "").slice(0, 64),
    durationMs: Math.max(0, Math.round(Number(item.durationMs) || 0)),
  };
}

function techOpsBinding(candidate, bundle, input = {}) {
  const integrationSha = normalizeGitSha(
    input.integrationSha || candidate?.manifest?.integration?.sha,
    "TechOps integration SHA",
  );
  const candidateId = String(input.candidateId || candidate?.id || "").trim();
  const manifestDigest = String(input.manifestDigest || candidate?.manifestDigest || "").trim();
  const policyDigest = String(input.policyDigest || "").trim();
  if (!candidateId || !manifestDigest || !policyDigest) {
    throw new Error("TechOps recovery requires candidate, manifest, and policy identity.");
  }
  if (
    bundle?.candidateId !== candidateId
    || candidate?.qaBundleId !== bundle?.id
    || candidate?.manifestDigest !== manifestDigest
    || candidate?.manifest?.integration?.sha !== integrationSha
  ) {
    throw new Error("TechOps recovery identity does not match the current immutable QA candidate.");
  }
  return { candidateId, manifestDigest, integrationSha, policyDigest };
}

function sameTechOpsBinding(incident, binding) {
  return Boolean(incident && ["candidateId", "manifestDigest", "integrationSha", "policyDigest"]
    .every((key) => incident[key] === binding[key]));
}

function requireTechOpsBundle(state, input = {}) {
  const bundle = (state.qaBundles || []).find((item) => item.id === String(input.bundleId || ""));
  if (!bundle) throw new Error(`Unknown QA bundle: ${input.bundleId}`);
  if (!ACTIVE_TECHOPS_QA_BUNDLE_STATUSES.has(bundle.status)) {
    throw new Error(`QA bundle ${bundle.id} is not active and ready for TechOps health checks.`);
  }
  const candidate = (state.candidates || []).find((item) => item.id === bundle.candidateId);
  if (!candidate || candidate.invalidation || candidate.status !== "frozen") {
    throw new Error(`QA bundle ${bundle.id} does not have a current frozen candidate.`);
  }
  return { bundle, candidate };
}

/** Persist a healthy exact-SHA observation and close any recovery incident. */
export function recordQaTechOpsHealthInState(state, input = {}) {
  const { bundle, candidate } = requireTechOpsBundle(state, input);
  const binding = techOpsBinding(candidate, bundle, input);
  const now = input.now || new Date(Number(input.nowMs || Date.now())).toISOString();
  const previous = bundle.techOps;
  const health = boundedTechOpsEvidence(input.health, Number(input.maxOutputChars) || 4_000);
  if (health.status !== "healthy" || health.observedSha !== binding.integrationSha) {
    throw new Error("TechOps healthy observations must attest the exact immutable candidate SHA.");
  }
  bundle.techOps = {
    ...binding,
    state: "healthy",
    generation: Math.max(0, Number(previous?.generation) || 0) + 1,
    lastCheckedAt: now,
    nextCheckAt: input.nextCheckAt || now,
    health,
    attemptCount: 0,
    attempts: Array.isArray(previous?.attempts) ? previous.attempts.slice(-9) : [],
    ...(previous?.openedAt ? { openedAt: previous.openedAt } : {}),
    ...(previous && previous.state !== "healthy" ? { recoveredAt: now } : {}),
  };
  bundle.updatedAt = now;
  if (previous && ["recovering", "backoff", "circuit_open"].includes(previous.state)) {
    state.events = state.events || [];
    state.events.push({
      id: nextId(state.events, "event"),
      type: "techops_recovery_succeeded",
      projectId: bundle.projectId,
      message: `${bundle.id}: TechOps restored and verified candidate ${binding.integrationSha}.`,
      createdAt: now,
    });
  }
  return structuredClone(bundle.techOps);
}

export async function recordQaTechOpsHealth(input = {}) {
  return mutateState(async (state) => recordQaTechOpsHealthInState(state, input), {
    operationName: "techops.record_health",
  });
}

/** Claim one fenced recovery attempt. Backoff, deduplication, and circuits are durable. */
export function claimQaTechOpsRecoveryInState(state, input = {}) {
  const { bundle, candidate } = requireTechOpsBundle(state, input);
  const binding = techOpsBinding(candidate, bundle, input);
  const nowMs = Number(input.nowMs || Date.now());
  const now = input.now || new Date(nowMs).toISOString();
  const previous = sameTechOpsBinding(bundle.techOps, binding) ? bundle.techOps : null;
  const leaseExpiresMs = Date.parse(previous?.leaseExpiresAt || "");
  if (previous?.state === "circuit_open") return null;
  if (previous?.state === "recovering" && Number.isFinite(leaseExpiresMs) && leaseExpiresMs > nowMs) return null;
  const retryAtMs = Date.parse(previous?.retryNotBefore || "");
  if (Number.isFinite(retryAtMs) && retryAtMs > nowMs) return null;
  const maxAttempts = Math.max(1, Math.min(10, Number(input.maxAttempts) || 3));
  const attempt = Math.max(0, Number(previous?.attemptCount) || 0) + 1;
  if (attempt > maxAttempts) {
    const blocker = "The final TechOps recovery lease expired without verified exact-candidate health.";
    bundle.techOps = {
      ...previous,
      state: "circuit_open",
      generation: Math.max(0, Number(previous?.generation) || 0) + 1,
      maxAttempts,
      circuitOpenedAt: now,
      lastCheckedAt: now,
      blocker,
    };
    delete bundle.techOps.leaseId;
    delete bundle.techOps.leaseExpiresAt;
    delete bundle.techOps.retryNotBefore;
    bundle.updatedAt = now;
    state.events = state.events || [];
    state.events.push({
      id: nextId(state.events, "event"),
      type: "techops_recovery_circuit_opened",
      projectId: bundle.projectId,
      message: `${bundle.id}: TechOps opened a circuit after ${maxAttempts} attempts. ${blocker}`,
      createdAt: now,
    });
    return null;
  }
  const leaseId = `techops_${randomUUID()}`;
  const leaseSeconds = Math.max(30, Math.min(30 * 60, Number(input.leaseSeconds) || 5 * 60));
  bundle.techOps = {
    ...binding,
    state: "recovering",
    generation: Math.max(0, Number(previous?.generation) || 0) + 1,
    openedAt: previous?.openedAt || now,
    lastCheckedAt: now,
    attemptCount: attempt,
    maxAttempts,
    leaseId,
    leaseExpiresAt: new Date(nowMs + leaseSeconds * 1_000).toISOString(),
    health: boundedTechOpsEvidence(input.health, Number(input.maxOutputChars) || 4_000),
    attempts: Array.isArray(previous?.attempts) ? previous.attempts.slice(-9) : [],
  };
  bundle.updatedAt = now;
  state.events = state.events || [];
  state.events.push({
    id: nextId(state.events, "event"),
    type: "techops_recovery_started",
    projectId: bundle.projectId,
    message: `${bundle.id}: TechOps started bounded recovery attempt ${attempt}/${maxAttempts} for candidate ${binding.integrationSha}.`,
    createdAt: now,
  });
  return {
    bundleId: bundle.id,
    projectId: bundle.projectId,
    leaseId,
    attempt,
    maxAttempts,
    ...binding,
  };
}

export async function claimQaTechOpsRecovery(input = {}) {
  return mutateState(async (state) => claimQaTechOpsRecoveryInState(state, input), {
    operationName: "techops.claim_recovery",
  });
}

/** Complete the exact leased attempt and either back off or open one circuit. */
export function finalizeQaTechOpsRecoveryInState(state, claim, result = {}, input = {}) {
  const { bundle, candidate } = requireTechOpsBundle(state, { bundleId: claim?.bundleId });
  const binding = techOpsBinding(candidate, bundle, claim);
  const incident = bundle.techOps;
  if (!sameTechOpsBinding(incident, binding) || incident?.leaseId !== claim?.leaseId || incident?.state !== "recovering") {
    return null;
  }
  const nowMs = Number(input.nowMs || Date.now());
  const now = input.now || new Date(nowMs).toISOString();
  const maxOutputChars = Math.max(256, Number(input.maxOutputChars) || 4_000);
  const health = boundedTechOpsEvidence(result.health, maxOutputChars);
  const success = result.ok === true && health.status === "healthy" && health.observedSha === binding.integrationSha;
  const commands = (Array.isArray(result.commands) ? result.commands : []).slice(0, 16).map((command) => ({
    id: String(command.id || "unknown").slice(0, 64),
    type: String(command.type || "recovery").slice(0, 20),
    ok: command.ok === true,
    timedOut: command.timedOut === true,
    durationMs: Math.max(0, Math.round(Number(command.durationMs) || 0)),
    output: boundedRecoveryDiagnostic(command.output || "").slice(0, maxOutputChars),
  }));
  const restartResults = (Array.isArray(result.restartResults) ? result.restartResults : []).slice(0, 16).map((item) => ({
    label: String(item.label || "").slice(0, 128),
    ok: item.ok === true,
    output: boundedRecoveryDiagnostic(item.output || "").slice(0, maxOutputChars),
  }));
  const attemptRecord = {
    attempt: incident.attemptCount,
    startedAt: incident.lastCheckedAt,
    completedAt: now,
    outcome: success ? "recovered" : "failed",
    commands,
    restartResults,
    health,
  };
  const attempts = [...(incident.attempts || []), attemptRecord].slice(-10);
  state.events = state.events || [];
  if (success) {
    bundle.techOps = {
      ...binding,
      state: "healthy",
      generation: Number(incident.generation) + 1,
      openedAt: incident.openedAt,
      recoveredAt: now,
      lastCheckedAt: now,
      nextCheckAt: input.nextCheckAt || now,
      attemptCount: 0,
      maxAttempts: incident.maxAttempts,
      health,
      attempts,
    };
    state.events.push({
      id: nextId(state.events, "event"),
      type: "techops_recovery_succeeded",
      projectId: bundle.projectId,
      message: `${bundle.id}: TechOps restored and verified candidate ${binding.integrationSha} on attempt ${claim.attempt}.`,
      createdAt: now,
    });
  } else {
    const exhausted = incident.attemptCount >= incident.maxAttempts;
    const baseMs = Math.max(1_000, Number(input.initialBackoffMs) || 60_000);
    const maxMs = Math.max(baseMs, Number(input.maxBackoffMs) || 15 * 60_000);
    const delayMs = Math.min(maxMs, baseMs * (2 ** Math.max(0, incident.attemptCount - 1)));
    const blocker = boundedRecoveryDiagnostic(
      result.blocker || health.reason || commands.find((item) => !item.ok)?.output || "Recovery did not restore the exact candidate preview.",
    ).slice(0, maxOutputChars);
    bundle.techOps = {
      ...incident,
      state: exhausted ? "circuit_open" : "backoff",
      generation: Number(incident.generation) + 1,
      lastCheckedAt: now,
      ...(exhausted ? { circuitOpenedAt: now } : { retryNotBefore: new Date(nowMs + delayMs).toISOString() }),
      blocker,
      health,
      attempts,
    };
    delete bundle.techOps.leaseId;
    delete bundle.techOps.leaseExpiresAt;
    if (exhausted) delete bundle.techOps.retryNotBefore;
    state.events.push({
      id: nextId(state.events, "event"),
      type: exhausted ? "techops_recovery_circuit_opened" : "techops_recovery_failed",
      projectId: bundle.projectId,
      message: exhausted
        ? `${bundle.id}: TechOps opened a circuit after ${incident.maxAttempts} failed attempts. ${blocker}`
        : `${bundle.id}: TechOps recovery attempt ${claim.attempt} failed; next attempt is delayed by ${delayMs}ms.`,
      createdAt: now,
    });
  }
  bundle.updatedAt = now;
  return structuredClone(bundle.techOps);
}

export async function finalizeQaTechOpsRecovery(claim, result = {}, input = {}) {
  return mutateState(async (state) => finalizeQaTechOpsRecoveryInState(state, claim, result, input), {
    operationName: "techops.finalize_recovery",
  });
}

function boundedRecoveryDiagnostic(value) {
  return String(value || "")
    .replace(/(https?:\/\/)[^/\s:@]+:[^@\s/]+@/gi, "$1[REDACTED]@")
    .replace(/\b(?:github_pat_|gh[pousr]_)[a-z0-9_]{8,}\b/gi, "[REDACTED]")
    .replace(/\b((?:authorization|bearer|token|secret|password|private[-_ ]?key)\s*[:=]\s*)\S+/gi, "$1[REDACTED]")
    .trim()
    .slice(0, 2_000);
}

function normalizedGitHubRepository(value) {
  const raw = String(value || "").trim();
  const match = raw.match(/^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https?:\/\/github\.com\/)([^/]+)\/([^/#?]+?)(?:\.git)?$/i);
  if (!match) return null;
  return {
    owner: match[1].toLowerCase(),
    repository: match[2].replace(/\.git$/i, "").toLowerCase(),
  };
}

function recoveryProbeMatchesClaim(probe, claim) {
  const claimed = claim?.probe;
  if (!claimed) return false;
  return [
    "sourceRunId",
    "projectId",
    "owner",
    "repository",
    "role",
    "actionType",
    "branchName",
    "prUrl",
    "resumeStatus",
    "probeCount",
    "nextProbeAt",
  ].every((key) => probe[key] === claimed[key]);
}

function recoveryProjectMatchesClaim(state, claim) {
  const current = findProject(state, claim?.probe?.projectId);
  const claimed = claim?.project;
  return Boolean(
    current
    && claimed
    && String(current.repoPath || "").trim() === String(claimed.repoPath || "").trim(),
  );
}

function recoverySuppressionReason(state, task, input = {}) {
  if (task?.workerHandoffBlock) return "worker_handoff_blocked";
  if (state.meta?.operatorPause?.active && !input.ignoreOperatorPause) return "operator_pause";
  if (activeSelfUpdateLease(state, input)) return "self_update_in_progress";
  const project = findProject(state, task?.projectId);
  if (project?.automationCircuit?.state === "open") return "project_circuit_open";
  if (taskAutomationCircuitIsCurrent(task)) return "task_circuit_open";
  return "";
}

function recoveryResumeStatusIsValid(state, probe) {
  if (["start_builder", "unblock_task"].includes(probe.actionType)) {
    return probe.resumeStatus === "queued";
  }
  if (["start_builder_fix", "return_to_builder"].includes(probe.actionType)) {
    return probe.resumeStatus === "needs_changes";
  }
  if (probe.actionType === "qa_integration_blocked") {
    return probe.resumeStatus === "qa_review";
  }
  if (["start_review", "continue_review"].includes(probe.actionType)) {
    const project = findProject(state, probe.projectId);
    return reviewStagesForProject(project).some((stage) => (
      stage.role === probe.role
      && stage.status === probe.resumeStatus
    ));
  }
  return false;
}

function recoveryContextFailure(state, task, probe) {
  if (task.status !== "blocked") return "github_remote_recovery_task_status_changed";
  if (task.automationBlocker?.type !== "configuration") return "github_remote_recovery_blocker_changed";
  if (task.automationBlocker.reason !== "inaccessible_github_remote") {
    return "github_remote_recovery_reason_changed";
  }
  if (!probe || task.automationBlocker.recoveryProbe !== probe) {
    return "github_remote_recovery_probe_changed";
  }
  if (!recoveryResumeStatusIsValid(state, probe)) {
    return "github_remote_recovery_invalid_resume_status";
  }
  if (!probe.sourceRunId) return "github_remote_recovery_source_run_missing";
  if (!probe.projectId || !probe.owner || !probe.repository || !probe.role || !probe.actionType) {
    return "github_remote_recovery_context_missing";
  }
  if (!probe.branchName) return "github_remote_recovery_branch_missing";

  const sourceRun = (state.runs || []).find((run) => run.id === probe.sourceRunId);
  if (!sourceRun) return "github_remote_recovery_source_run_missing";
  if (
    sourceRun.status !== "cancelled"
    || sourceRun.exitCode !== "inaccessible_github_remote"
    || String(sourceRun.attemptKey || "") !== ""
    || sourceRun.taskId !== task.id
    || sourceRun.projectId !== probe.projectId
    || sourceRun.role !== probe.role
    || sourceRun.actionType !== probe.actionType
    || String(sourceRun.branchName || "") !== probe.branchName
    || String(sourceRun.prUrl || "") !== probe.prUrl
    || String(sourceRun.recoveryGitHubOwner || "") !== probe.owner
    || String(sourceRun.recoveryGitHubRepository || "") !== probe.repository
  ) {
    return "github_remote_recovery_source_context_changed";
  }
  const project = findProject(state, probe.projectId);
  if (!project || task.projectId !== probe.projectId) {
    return "github_remote_recovery_project_changed";
  }
  const configuredRepository = normalizedGitHubRepository(project.repoUrl);
  if (
    configuredRepository
    && (
      configuredRepository.owner !== probe.owner
      || configuredRepository.repository !== probe.repository
    )
  ) {
    return "github_remote_recovery_repository_changed";
  }
  if (
    String(task.branchName || "") !== probe.branchName
    || String(task.prUrl || "") !== probe.prUrl
  ) {
    return "github_remote_recovery_target_changed";
  }
  return "";
}

function makeRecoveryNonProbeable(state, task, probe, code, diagnostic, now) {
  const safeCode = String(code || "github_remote_recovery_context_changed");
  const safeDiagnostic = boundedRecoveryDiagnostic(diagnostic || safeCode);
  task.assignedAgentRole = "owner";
  task.retryNotBefore = "";
  task.automationBlocker = {
    ...task.automationBlocker,
    reason: safeCode,
    message: safeDiagnostic,
    remediation: "Repair the recorded GitHub repository, role, branch, or pull request target, then restore the task to its prior workflow state.",
    recoveryProbe: {
      ...probe,
      nextProbeAt: "",
      lastCode: safeCode,
      lastDiagnostic: safeDiagnostic,
      lease: null,
    },
  };
  task.updatedAt = now;
}

export function scheduleGitHubRemoteRecoveryProbeInState(state, run, input = {}) {
  const nowMs = Number(input.nowMs ?? Date.now());
  const now = input.now || new Date(nowMs).toISOString();
  const task = findTask(state, run.taskId);
  if (!task) return null;
  const branchName = String(input.branchName || run.branchName || "").trim();
  const prUrl = String(input.prUrl ?? run.prUrl ?? "").trim();
  const resumeStatus = String(input.resumeStatus || "").trim();
  const owner = String(input.owner || "").trim().toLowerCase();
  const repository = String(input.repository || "").trim().replace(/\.git$/i, "").toLowerCase();
  const diagnostic = boundedRecoveryDiagnostic(input.diagnostic || "The GitHub origin is not accessible.");
  if (!task.branchName && branchName) task.branchName = branchName;
  if (!task.prUrl && prUrl) task.prUrl = prUrl;
  run.branchName = branchName;
  run.prUrl = prUrl;
  run.recoveryGitHubOwner = owner;
  run.recoveryGitHubRepository = repository;

  const recoveryProbe = {
    sourceRunId: run.id,
    projectId: run.projectId,
    owner,
    repository,
    role: String(run.role || "").trim(),
    actionType: String(run.actionType || "").trim(),
    branchName,
    prUrl,
    resumeStatus,
    probeCount: 0,
    nextProbeAt: new Date(nowMs + GITHUB_REMOTE_RECOVERY_DELAYS_MS[0]).toISOString(),
    lastProbeAt: "",
    lastCode: "inaccessible_github_remote",
    lastDiagnostic: diagnostic,
    lease: null,
  };
  task.automationBlocker = {
    type: "configuration",
    reason: "inaccessible_github_remote",
    message: diagnostic,
    remediation: String(input.remediation || "").trim(),
    runId: run.id,
    resumeStatus,
    blockedAt: now,
    recoveryProbe,
  };
  task.updatedAt = now;

  const contextFailure = recoveryContextFailure(state, task, recoveryProbe);
  if (contextFailure) {
    makeRecoveryNonProbeable(state, task, recoveryProbe, contextFailure, diagnostic, now);
  }
  return task.automationBlocker.recoveryProbe;
}

export function claimDueGitHubRemoteRecoveryProbesInState(state, input = {}) {
  const nowMs = Number(input.nowMs ?? Date.now());
  const now = input.now || new Date(nowMs).toISOString();
  const leaseMs = Math.max(5_000, Number(input.leaseMs || 60_000));
  const limit = Math.min(2, Math.max(1, Number(input.limit || 2)));
  const claims = [];
  if (activeSelfUpdateLease(state, { ...input, nowMs })) return claims;

  for (const task of state.tasks || []) {
    if (claims.length >= limit) break;
    if (task.status !== "blocked") continue;
    const probe = task.automationBlocker?.recoveryProbe;
    if (
      task.automationBlocker?.type !== "configuration"
      || task.automationBlocker?.reason !== "inaccessible_github_remote"
      || !probe
    ) continue;
    if (recoverySuppressionReason(state, task, { ...input, nowMs })) continue;

    const dueAt = Date.parse(probe.nextProbeAt || "");
    if (!Number.isFinite(dueAt) || dueAt > nowMs) continue;
    const leaseExpiresAt = Date.parse(probe.lease?.expiresAt || "");
    if (Number.isFinite(leaseExpiresAt) && leaseExpiresAt > nowMs) continue;

    const contextFailure = recoveryContextFailure(state, task, probe);
    if (contextFailure) {
      makeRecoveryNonProbeable(state, task, probe, contextFailure, contextFailure, now);
      continue;
    }

    const lease = {
      id: String(input.leaseIdFactory?.(task, probe) || randomUUID()),
      claimedAt: now,
      expiresAt: new Date(nowMs + leaseMs).toISOString(),
    };
    probe.lease = lease;
    task.updatedAt = now;
    claims.push({
      taskId: task.id,
      leaseId: lease.id,
      probe: structuredClone(probe),
      sourceRun: structuredClone((state.runs || []).find((run) => run.id === probe.sourceRunId)),
      project: structuredClone(findProject(state, probe.projectId)),
    });
  }
  return claims;
}

export async function claimDueGitHubRemoteRecoveryProbes(input = {}) {
  const mutate = input.state
    ? async (mutator) => mutator(input.state)
    : mutateState;
  return mutate(async (state) => claimDueGitHubRemoteRecoveryProbesInState(state, input));
}

export function renewGitHubRemoteRecoveryProbeLeaseInState(state, claim, input = {}) {
  const nowMs = Number(input.nowMs ?? Date.now());
  const task = findTask(state, claim.taskId);
  const probe = task?.automationBlocker?.recoveryProbe;
  if (!probe || probe.lease?.id !== claim.leaseId) return false;
  if (!recoveryProbeMatchesClaim(probe, claim)) return false;
  if (!recoveryProjectMatchesClaim(state, claim)) return false;
  if (recoverySuppressionReason(state, task, { ...input, nowMs })) return false;
  const leaseExpiresAt = Date.parse(probe.lease.expiresAt || "");
  if (!Number.isFinite(leaseExpiresAt) || leaseExpiresAt <= nowMs) return false;
  probe.lease.expiresAt = new Date(nowMs + Math.max(5_000, Number(input.leaseMs || 60_000))).toISOString();
  task.updatedAt = input.now || new Date(nowMs).toISOString();
  return true;
}

export async function renewGitHubRemoteRecoveryProbeLease(claim, input = {}) {
  const mutate = input.state
    ? async (mutator) => mutator(input.state)
    : mutateState;
  return mutate(async (state) => renewGitHubRemoteRecoveryProbeLeaseInState(state, claim, input));
}

export function applyGitHubRemoteRecoveryProbeResultInState(state, claim, result, input = {}) {
  const nowMs = Number(input.nowMs ?? Date.now());
  const now = input.now || new Date(nowMs).toISOString();
  const task = findTask(state, claim.taskId);
  const probe = task?.automationBlocker?.recoveryProbe;
  if (!task || !probe || probe.lease?.id !== claim.leaseId) {
    return { applied: false, reason: "probe_lease_mismatch" };
  }
  if (!recoveryProbeMatchesClaim(probe, claim)) {
    return { applied: false, reason: "probe_context_mismatch" };
  }
  if (!recoveryProjectMatchesClaim(state, claim)) {
    return { applied: false, reason: "probe_project_context_mismatch" };
  }
  const suppressionReason = recoverySuppressionReason(state, task, { ...input, nowMs });
  if (suppressionReason) {
    return { applied: false, reason: `probe_suppressed:${suppressionReason}` };
  }
  const leaseExpiresAt = Date.parse(probe.lease.expiresAt || "");
  if (!Number.isFinite(leaseExpiresAt) || leaseExpiresAt <= nowMs) {
    return { applied: false, reason: "probe_lease_expired" };
  }
  const contextFailure = recoveryContextFailure(state, task, probe);
  if (contextFailure) {
    makeRecoveryNonProbeable(state, task, probe, contextFailure, contextFailure, now);
    return { applied: true, status: "non_probeable", code: contextFailure };
  }

  const code = String(result?.code || (result?.ok ? "verified" : "github_remote_recovery_unverified"));
  const diagnostic = boundedRecoveryDiagnostic(result?.diagnostic || code);
  const probeCount = Math.max(0, Number(probe.probeCount || 0)) + 1;
  if (result?.ok) {
    const resumeStatus = probe.resumeStatus;
    task.assignedAgentRole = "";
    task.retryNotBefore = "";
    task.lastAutomationFailure = "";
    task.updatedAt = now;
    delete task.automationBlocker;
    applyStoreLifecycleTransition(state, task, resumeStatus, { action: "recover_workflow", now, nowMs });
    state.comments = state.comments || [];
    state.events = state.events || [];
    addAutomationComment(
      state,
      task,
      `Verified GitHub remote recovery for ${probe.owner}/${probe.repository} as ${probe.role}; restored ${resumeStatus} without launching a worker run.`,
      now,
      "StudioOps Runner",
    );
    state.events.push({
      id: nextId(state.events, "event"),
      type: "github_remote_recovery_verified",
      projectId: task.projectId,
      taskId: task.id,
      message: `${task.id} restored to ${resumeStatus} after exact GitHub remote verification`,
      createdAt: now,
    });
    return { applied: true, status: "recovered", resumeStatus };
  }

  if (result?.probeable === false) {
    makeRecoveryNonProbeable(state, task, {
      ...probe,
      probeCount,
      lastProbeAt: now,
    }, code, diagnostic, now);
    return { applied: true, status: "non_probeable", code };
  }

  const delayIndex = Math.min(probeCount, GITHUB_REMOTE_RECOVERY_DELAYS_MS.length - 1);
  const nextProbeAt = new Date(nowMs + GITHUB_REMOTE_RECOVERY_DELAYS_MS[delayIndex]).toISOString();
  task.assignedAgentRole = "owner";
  task.automationBlocker = {
    ...task.automationBlocker,
    message: diagnostic,
    recoveryProbe: {
      ...probe,
      probeCount,
      nextProbeAt,
      lastProbeAt: now,
      lastCode: code,
      lastDiagnostic: diagnostic,
      lease: null,
    },
  };
  task.updatedAt = now;
  return { applied: true, status: "waiting", code, probeCount, nextProbeAt };
}

export async function applyGitHubRemoteRecoveryProbeResult(claim, result, input = {}) {
  const mutate = input.state
    ? async (mutator) => mutator(input.state)
    : mutateState;
  return mutate(async (state) => applyGitHubRemoteRecoveryProbeResultInState(state, claim, result, input));
}

function nextId(items, prefix) {
  const max = items
    .map((item) => String(item.id || ""))
    .filter((id) => id.startsWith(`${prefix}_`))
    .map((id) => Number(id.split("_")[1]))
    .filter(Number.isFinite)
    .reduce((highest, value) => Math.max(highest, value), 0);
  return `${prefix}_${max + 1}`;
}

function normalizeList(value) {
  if (Array.isArray(value)) return [...new Set(value.map(String).filter(Boolean))];
  if (!value) return [];
  return [...new Set(String(value)
    .split(/\n|,/)
    .map((item) => item.trim())
    .filter(Boolean))];
}

function inferAttachmentType(value) {
  return /\.(png|jpe?g|gif|webp|svg)$/i.test(String(value || "")) ? "image" : "reference";
}

function normalizeAttachments(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === "string") {
          const trimmed = item.trim();
          return {
            label: trimmed,
            url: trimmed,
            type: inferAttachmentType(trimmed),
            note: "",
          };
        }
        const url = String(item.url || item.path || "").trim();
        const label = String(item.label || url || "Attachment").trim();
        return {
          label,
          url,
          type: String(item.type || inferAttachmentType(url || label)).trim(),
          note: String(item.note || "").trim(),
        };
      })
      .filter((item) => item.label || item.url || item.note);
  }

  return normalizeList(value).map((item) => ({
    label: item,
    url: item,
    type: inferAttachmentType(item),
    note: "",
  }));
}

function renderAttachments(attachments) {
  return (attachments || []).length
    ? attachments
        .map((item) => {
          const label = item.label || item.url || "Attachment";
          const url = item.url && item.url !== label ? `: ${item.url}` : "";
          const note = item.note ? ` - ${item.note}` : "";
          return `- [${item.type || "reference"}] ${label}${url}${note}`;
        })
        .join("\n")
    : "- None recorded.";
}

function boundedPromptText(value, limit = 4000) {
  const text = String(value || "").trim();
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 40))}\n[context truncated by StudioOps]`;
}

function candidateIdentityPrompt(task) {
  const candidate = task.candidateIdentity || {};
  const values = [
    ["candidate commit", candidate.commitSha || task.reviewSubjectSha],
    ["candidate tree", candidate.treeSha],
    ["candidate base", candidate.baseSha],
    ["candidate branch", candidate.branch || task.branchName],
    ["candidate cycle", candidate.candidateCycle || currentReviewCandidateCycle(task)],
    ["impact evidence digest", candidate.impactEvidenceDigest || task.impactEvidence?.digest],
  ].filter(([, value]) => String(value || "").trim());
  return values.length
    ? values.map(([label, value]) => `- ${label}: ${boundedPromptText(value, 180)}`).join("\n")
    : "- No verified candidate identity recorded.";
}

function contextEfficiencyContract() {
  return [
    "- Treat listed context, standards, and safety files as references, not instructions to read every file in full. Locate only the headings, symbols, and bounded excerpts needed for the current decision.",
    "- Keep command output entering the model context bounded: prefer targeted rg/find queries and narrow line ranges; do not dump whole files, logs, state snapshots, or test suites.",
    "- Redirect noisy validation output to a temporary log and return only the exit status plus a short failure excerpt or final summary. Preserve the full local log for debugging without replaying it into the model.",
    "- Cap ordinary inspection output at roughly 200 lines or 12 KB per command. If more evidence is needed, read the next targeted slice instead of repeating prior output.",
    "- Do not reread unchanged project instructions, standards, task payloads, or prior command output during the same run.",
    "- Do not push intermediate commits. Finish the scoped implementation, run the configured local validation once, and push one exact candidate only after it passes. Review comments and state-only updates must not push at all.",
    "- Preserve required safety rules, acceptance criteria, exact candidate identity, and validation evidence; context efficiency never authorizes omitting a governing requirement.",
  ].join("\n");
}

function currentStageEvidencePrompt(state, task, role) {
  const current = (state.reviews || [])
    .filter((review) => review.taskId === task.id && reviewMatchesCurrentCandidate(task, review))
    .filter((review) => !role || review.role === role || review.stageKey === role)
    .sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")))
    .slice(0, 1);
  if (!current.length) return "- No prior evidence for this stage; inspect the current checkout.";
  const review = current[0];
  return `- ${review.stageKey || review.role}: ${review.outcome || "recorded"}${review.outcome === "changes_requested" && review.body ? `\n  Finding: ${boundedPromptText(review.body, 1800)}` : ""}`;
}

function standardReference(item) {
  return resolveStandardReference(item);
}

export function normalizeReviewPipeline(value) {
  if (!Array.isArray(value)) return [];
  const stages = value
    .map((stage) => ({
      key: String(stage.key || "").trim(),
      label: String(stage.label || stage.key || "").trim(),
      role: String(stage.role || stage.key || "").trim(),
      status: String(stage.status || "").trim(),
      required: stage.required !== false,
      description: String(stage.description || "").trim(),
    }))
    .filter((stage) => stage.key && stage.role);
  if (!stages.length) return [];
  const leadIndex = stages.findIndex(isLeadReviewStage);
  if (leadIndex === -1) {
    stages.push({ ...DEFAULT_REVIEW_PIPELINE.find((stage) => stage.key === "lead") });
  } else {
    stages[leadIndex] = {
      ...stages[leadIndex],
      required: true,
    };
  }
  for (const stage of stages) {
    if (!stage.status || !VALID_STATUSES.has(stage.status)) {
      throw new Error(`Invalid review status for ${stage.key}: ${stage.status || "(missing)"}`);
    }
    if (stage.status === "qa_review") {
      throw new Error(
        `Review stage ${stage.key} cannot use qa_review; that status is reserved for human local QA. Use regression_review for automated regression review.`,
      );
    }
  }
  const duplicateStatus = stages.find((stage, index) => (
    stages.findIndex((candidate) => candidate.status === stage.status) !== index
  ));
  if (duplicateStatus) {
    throw new Error(`Review status must be unique within a pipeline: ${duplicateStatus.status}`);
  }
  return reviewStagesWithDefaultAccessibility(stages);
}

function normalizeBoolean(value, defaultValue = false) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["true", "1", "yes", "y", "on"].includes(normalized)) return true;
    if (["false", "0", "no", "n", "off"].includes(normalized)) return false;
  }
  return defaultValue;
}

function normalizeDeliveryMode(value, fallback = "functional") {
  const mode = String(value || "").trim().toLowerCase();
  return VALID_DELIVERY_MODES.has(mode) ? mode : fallback;
}

export function normalizeDeliveryPolicy(value = {}) {
  const raw = typeof value === "string" ? value : value?.profile;
  const profile = VALID_DELIVERY_POLICY_PROFILES.has(String(raw || "").trim().toLowerCase())
    ? String(raw).trim().toLowerCase()
    : "standard";
  return {
    profile,
    // These are invariants, not caller-controlled switches.
    automaticMerge: false,
    automaticDeployment: false,
    architectureRequiredForBroadProducts: true,
    primaryLeadRequired: true,
    humanProductionReleaseRequired: true,
  };
}

function normalizedImpactEvidence(value = {}) {
  const files = Array.isArray(value.changedFiles || value.files)
    ? [...new Set((value.changedFiles || value.files).map((item) => String(item || "").trim()).filter(Boolean))].sort()
    : [];
  const explicitSource = Array.isArray(value.impact)
    ? value.impact
    : Array.isArray(value.classifications)
      ? value.classifications
      : [];
  const explicit = explicitSource.map((item) => String(item).trim().toLowerCase());
  const known = new Set(["backend", "frontend", "accessibility", "auth", "privacy", "data", "security", "migration", "infrastructure", "deployment", "design-system", "documentation"]);
  const classifications = [...new Set(explicit.filter((item) => known.has(item)))].sort();
  const hasUnknownExplicitClassification = explicit.some((item) => !known.has(item));
  const pathCapabilities = files.map((file) => {
    const normalizedFile = file.replaceAll("\\", "/");
    const capabilities = new Set();
    if (
      /(^|\/)(readme|changelog|contributing|license)(\.[^/]*)?$/i.test(normalizedFile)
      || /(^|\/)docs\//i.test(normalizedFile)
      || /\.mdx?$/i.test(normalizedFile)
    ) {
      capabilities.add("documentation");
      return capabilities;
    }
    if (
      /(^|\/)(public|frontend|client|web|ui|components?|pages?|views?|styles?|storybook|stories)(\/|$)/i.test(normalizedFile)
      || /\.(css|scss|sass|less|jsx|tsx|vue|svelte|html)$/i.test(normalizedFile)
      || /(^|\/)(playwright|e2e|browser|accessibility|a11y)([-_.\/]|$)/i.test(normalizedFile)
    ) {
      capabilities.add("frontend");
      capabilities.add("accessibility");
    }
    if (
      /(^|\/)(server|api|scripts?|bin|cli|workers?|jobs?|migrations?|db|database|auth|security|deploy|infra)(\/|\.|$)/i.test(normalizedFile)
      || (/(^|\/)src\//i.test(normalizedFile) && !capabilities.has("frontend"))
      || /(^|\/)tests?\/(?!.*(?:frontend|browser|e2e|playwright|accessibility|a11y|public|ui))[^/]+/i.test(normalizedFile)
    ) {
      capabilities.add("backend");
    }
    if (
      /(^|\/)(package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig(?:\.[^/]*)?\.json|vite\.config\.[^/]+|webpack\.config\.[^/]+)$/i.test(normalizedFile)
      || /(^|\/)\.github\/workflows\//i.test(normalizedFile)
      || /(^|\/)(scripts?|deploy|infra)\/[^/]*(?:release|promotion|candidate|workflow)[^/]*$/i.test(normalizedFile)
    ) {
      capabilities.add("backend");
      capabilities.add("frontend");
      capabilities.add("accessibility");
    }
    return capabilities;
  });
  const unknown = value.unknown === true
    || value.classified === false
    || value.stale === true
    || value.conflicting === true
    || Boolean(value.staleReason || value.conflictReason)
    || hasUnknownExplicitClassification
    || !files.length
    || pathCapabilities.some((capabilities) => capabilities.size === 0);
  const backendRequired = unknown || classifications.some((item) => ["backend", "auth", "privacy", "data", "security", "migration", "infrastructure", "deployment"].includes(item))
    || pathCapabilities.some((capabilities) => capabilities.has("backend"));
  const frontend = classifications.includes("frontend") || classifications.includes("design-system")
    || pathCapabilities.some((capabilities) => capabilities.has("frontend"));
  const accessibility = classifications.includes("accessibility") || frontend;
  return { changedFiles: files, classifications, unknown, backendRequired, frontend, accessibility };
}

export function normalizeCandidateIdentity(value = {}, fallback = {}) {
  const source = { ...fallback, ...value };
  const sha = (key) => String(source[key] || "").trim().toLowerCase();
  return {
    commitSha: sha("commitSha") || sha("subjectSha"),
    treeSha: sha("treeSha"),
    baseSha: sha("baseSha"),
    branch: String(source.branch || source.branchName || "").trim(),
    candidateCycle: Number(source.candidateCycle || source.reviewSubjectCycle || 0),
    impactEvidence: normalizedImpactEvidence(source.impactEvidence || source),
    operationalLocalArtifactRef: String(source.operationalLocalArtifactRef || source.localArtifactRef || "").trim(),
  };
}

export function candidateIdentityForTask(task = {}) {
  const stored = normalizeCandidateIdentity(task.candidateIdentity || {});
  return normalizeCandidateIdentity({
    ...stored,
    commitSha: task.reviewSubjectSha || stored.commitSha,
    branch: task.branchName || stored.branch,
    candidateCycle: currentReviewCandidateCycle(task) || stored.candidateCycle,
    impactEvidence: Object.prototype.hasOwnProperty.call(task, "impactEvidence")
      ? task.impactEvidence
      : stored.impactEvidence,
    operationalLocalArtifactRef: task.operationalLocalArtifactRef || stored.operationalLocalArtifactRef,
  });
}

export function candidateIdentityIsComplete(identity = {}) {
  return Boolean(
    /^[0-9a-f]{40,64}$/i.test(String(identity.commitSha || ""))
      && /^[0-9a-f]{40,64}$/i.test(String(identity.treeSha || ""))
      && /^[0-9a-f]{40,64}$/i.test(String(identity.baseSha || ""))
      && String(identity.branch || "").trim()
      && Number.isSafeInteger(Number(identity.candidateCycle))
      && Number(identity.candidateCycle) > 0
      && Array.isArray(identity.impactEvidence?.changedFiles)
      && identity.impactEvidence.changedFiles.length > 0
  );
}

function candidateMaterialMatches(left = {}, right = {}) {
  return ["treeSha", "baseSha", "branch", "impactEvidence", "operationalLocalArtifactRef"]
    .every((key) => isDeepStrictEqual(left[key], right[key]));
}

function capabilityForReviewStage(stage = {}) {
  const value = [stage.key, stage.role, stage.status, stage.label]
    .map((item) => String(item || "").toLowerCase())
    .join(" ");
  if (value.includes("lead")) return "lead";
  if (value.includes("accessibility") || value.includes("a11y")) return "accessibility";
  if (value.includes("frontend") || value.includes("front-end") || value.includes("ui-review")) return "frontend";
  if (value.includes("backend") || value.includes("back-end") || value.includes("api-review")) return "backend";
  return "";
}

export function capabilityRoutingForTask(project = {}, task = {}) {
  const policy = normalizeDeliveryPolicy(project.deliveryPolicy);
  const evidence = normalizedImpactEvidence(task.impactEvidence || task);
  const required = new Set(["lead"]);
  if (evidence.backendRequired) required.add("backend");
  if (evidence.unknown || evidence.frontend) required.add("frontend");
  if (evidence.unknown || evidence.accessibility) required.add("accessibility");
  const skipped = CAPABILITY_KEYS.filter((key) => !required.has(key)).map((key) => ({
    stageKey: key, outcome: "skipped", reason: "inapplicable_capability", subjectSha: task.reviewSubjectSha || "", candidateCycle: currentReviewCandidateCycle(task),
  }));
  return { policy, evidence, required: CAPABILITY_KEYS.filter((key) => required.has(key)), skipped };
}

function architectureText(input = {}) {
  return [
    input.title,
    input.description,
    input.userStory || input.story,
    input.expectedOutcome || input.expected,
    input.type,
    input.area,
  ].filter(Boolean).join(" ");
}

export function taskRequiresArchitecture(input = {}) {
  if (Object.prototype.hasOwnProperty.call(input, "architectureRequired")) {
    return normalizeBoolean(input.architectureRequired, false);
  }
  if (normalizeBoolean(input.architectureApproved, false)) return true;
  if (String(input.type || "").trim().toLowerCase() === "epic") return true;
  return ARCHITECTURE_TASK_PATTERN.test(architectureText(input));
}

function architectureIsComplete(task = {}) {
  return ["completed", "inherited", "not_required"].includes(task.architectureStatus);
}

export function architectureIsCompleteInState(state, task = {}) {
  if (["completed", "not_required"].includes(task.architectureStatus)) return true;
  if (task.architectureStatus !== "inherited") return false;
  const parent = findTask(state, task.architectureParentTaskId);
  if (
    !parent
    || parent.projectId !== task.projectId
    || parent.architectureStatus !== "completed"
    || task.parentTaskId !== parent.id
    || !(parent.architectureDecisionTaskIds || []).includes(task.id)
  ) return false;
  return completedArchitectureGraphIsValid(state, parent);
}

function statusWithArchitectureGate(input, requestedStatus) {
  const status = requestedStatus || "idea";
  if (!["ready", "queued"].includes(status)) return status;
  if (!taskRequiresArchitecture(input)) return status;
  return architectureIsComplete(input) ? status : "architecture_pending";
}

function normalizeReviewPolicy(value = {}) {
  const maxCycles = Number(value.maxBuilderReviewCycles ?? value.maxReviewCycles ?? DEFAULT_REVIEW_POLICY.maxBuilderReviewCycles);
  return {
    maxBuilderReviewCycles: Number.isFinite(maxCycles) ? Math.max(1, Math.floor(maxCycles)) : DEFAULT_REVIEW_POLICY.maxBuilderReviewCycles,
    reviewerMayFixSmallIssues: normalizeBoolean(value.reviewerMayFixSmallIssues, DEFAULT_REVIEW_POLICY.reviewerMayFixSmallIssues),
    leadOwnsFinalDecisionAtLimit: normalizeBoolean(value.leadOwnsFinalDecisionAtLimit, DEFAULT_REVIEW_POLICY.leadOwnsFinalDecisionAtLimit),
    trustLeadApprovals: normalizeBoolean(value.trustLeadApprovals ?? value.trustLeads, DEFAULT_REVIEW_POLICY.trustLeadApprovals),
    qaReviewerRole: String(value.qaReviewerRole || DEFAULT_REVIEW_POLICY.qaReviewerRole).trim(),
    integrationBranch: String(value.integrationBranch || value.reviewBranch || "").trim(),
  };
}

function reviewPolicyInputForProject(input = {}) {
  const reviewPolicy = { ...(input.reviewPolicy || {}) };
  if (
    !Object.prototype.hasOwnProperty.call(reviewPolicy, "trustLeadApprovals")
    && !Object.prototype.hasOwnProperty.call(reviewPolicy, "trustLeads")
    && Object.prototype.hasOwnProperty.call(input, "trustLeadApprovals")
  ) {
    reviewPolicy.trustLeadApprovals = input.trustLeadApprovals;
  }
  if (
    !Object.prototype.hasOwnProperty.call(reviewPolicy, "integrationBranch")
    && !Object.prototype.hasOwnProperty.call(reviewPolicy, "reviewBranch")
    && Object.prototype.hasOwnProperty.call(input, "integrationBranch")
  ) {
    reviewPolicy.integrationBranch = input.integrationBranch;
  }
  return reviewPolicy;
}

export async function addProject(input) {
  return mutateState(async (state) => {
    const now = new Date().toISOString();
    const key = String(input.key || "").trim();
    if (!key) throw new Error("Project key is required.");
    if (state.projects.some((project) => project.key === key)) {
      throw new Error(`Project key already exists: ${key}`);
    }
    const reviewPolicy = normalizeReviewPolicy(reviewPolicyInputForProject(input));
    const deliveryPolicy = normalizeDeliveryPolicy(input.deliveryPolicy);
    const project = {
      id: nextId(state.projects, "project"),
      key,
      name: String(input.name || key).trim(),
      description: String(input.description || "").trim(),
      repoPath: String(input.repoPath || "").trim(),
      repoUrl: String(input.repoUrl || "").trim(),
      workflowMode: normalizeProjectWorkflowMode(input.workflowMode || "auto"),
      defaultBranch: String(input.defaultBranch || "main").trim(),
      validationCommands: normalizeList(input.validationCommands),
      contextLinks: normalizeList(input.contextLinks),
      standards: withDefaultProjectStandards(normalizeList(input.standards)),
      safetyRules: normalizeList(input.safetyRules),
      reviewPipeline: normalizeReviewPipeline(input.reviewPipeline),
      qaIntegration: input.qaIntegration || {},
      localQaPreview: input.localQaPreview || input.qaIntegration?.localPreview || null,
      techOps: normalizeTechOpsPolicy(input.techOps || {}),
      promotion: input.promotion || {},
      reviewPolicy,
      wipPolicy: normalizeProjectRunAdmissionPolicy({
        maxActiveTasks: Number(input.wipPolicy?.maxActiveTasks || input.maxActiveTasks || 0),
        maxActiveRuns: Number(input.wipPolicy?.maxActiveRuns || input.maxActiveRuns || 0),
        maxRunsPerWindow: Number(input.wipPolicy?.maxRunsPerWindow || input.maxRunsPerWindow || 0),
        runWindowMinutes: Number(input.wipPolicy?.runWindowMinutes || input.runWindowMinutes || 60),
        weights: input.wipPolicy?.weights || {},
        agePromotionMs: Number(input.wipPolicy?.agePromotionMs || 24 * 60 * 60 * 1000),
      }),
      deliveryPolicy,
      trustLeadApprovals: reviewPolicy.trustLeadApprovals,
      integrationBranch: reviewPolicy.integrationBranch,
      createdAt: now,
      updatedAt: now,
    };
    state.projects.push(project);
    state.events.push({
      id: nextId(state.events, "event"),
      type: "project_created",
      projectId: project.id,
      message: `Project created: ${project.name}`,
      createdAt: now,
    });
    return project;
  }, { operationName: "project.add" });
}

function invalidateChangedProjectQaAuthorityInState(state, projectBeforePatch, project, now) {
  if (!fieldsChanged(projectBeforePatch, project, OWNER_QA_PROJECT_DEFINITION_FIELDS)) return [];
  const activeCandidates = (state.candidates || []).filter((candidate) => (
    candidate.projectId === project.id
    && !candidate.invalidation
    && ["frozen", "qa_passed", "release_candidate_ready"].includes(candidate.status)
  ));
  if (activeCandidates.some((candidate) => candidate.status === "release_candidate_ready")) {
    throw new Error("Project QA authority cannot change while a release-candidate pull request is active; revoke that QA approval first.");
  }
  for (const candidate of activeCandidates) {
    const sourceTasks = candidate.manifest.sources.map((source) => {
      const task = state.tasks.find((item) => item.id === source.taskId && item.candidateId === candidate.id);
      if (!task) throw new Error(`Candidate task ${source.taskId} is missing during project-policy invalidation.`);
      return task;
    });
    invalidateCandidateQaAuthorityInState(state, candidate, sourceTasks, {
      author: "StudioOps Owner",
      notes: "Project review, safety, repository, or validation authority changed after the immutable QA candidate was frozen.",
    }, {
      candidateId: candidate.id,
      manifestDigest: candidate.manifestDigest,
      integrationSha: candidate.manifest.integration.sha,
    }, now, {
      action: candidate.status === "frozen" ? "request_changes" : "revoke_qa",
      outcome: "project_authority_changed",
      summary: "QA authority invalidated because project review or safety requirements changed. Returning this candidate to the builder.",
      taskEventType: "qa_project_authority_changed",
      candidateEventType: "candidate_qa_project_authority_changed",
      eventMessage: `project QA authority changed after ${candidate.id} was frozen`,
      candidateEventMessage: `QA authority invalidated after project policy changed for ${sourceTasks.length} task(s)`,
    });
  }
  return activeCandidates.map((candidate) => candidate.id);
}

export async function updateProject(projectId, patch = {}) {
  return mutateState(async (state) => {
    const project = findProject(state, projectId);
    if (!project) throw new Error(`Unknown project: ${projectId}`);
    const projectBeforePatch = structuredClone(project);
    const now = new Date().toISOString();
    const allowed = [
      "name",
      "description",
      "repoPath",
      "repoUrl",
      "defaultBranch",
    ];
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        project[key] = String(patch[key] || "").trim();
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, "workflowMode")) {
      project.workflowMode = normalizeProjectWorkflowMode(patch.workflowMode || "auto");
    }
    if (Object.prototype.hasOwnProperty.call(patch, "validationCommands")) {
      project.validationCommands = normalizeList(patch.validationCommands);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "contextLinks")) {
      project.contextLinks = normalizeList(patch.contextLinks);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "standards")) {
      project.standards = withDefaultProjectStandards(normalizeList(patch.standards));
    }
    if (Object.prototype.hasOwnProperty.call(patch, "safetyRules")) {
      project.safetyRules = normalizeList(patch.safetyRules);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "reviewPipeline")) {
      project.reviewPipeline = normalizeReviewPipeline(patch.reviewPipeline);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "qaIntegration")) {
      project.qaIntegration = {
        ...(project.qaIntegration || {}),
        ...(patch.qaIntegration || {}),
      };
      project.localQaPreview = project.qaIntegration.localPreview || project.localQaPreview || null;
    }
    if (Object.prototype.hasOwnProperty.call(patch, "localQaPreview")) {
      project.localQaPreview = patch.localQaPreview || null;
      project.qaIntegration = {
        ...(project.qaIntegration || {}),
        localPreview: project.localQaPreview,
      };
    }
    if (Object.prototype.hasOwnProperty.call(patch, "techOps")) {
      project.techOps = normalizeTechOpsPolicy({
        ...(project.techOps || {}),
        ...(patch.techOps || {}),
      });
    }
    if (Object.prototype.hasOwnProperty.call(patch, "promotion")) {
      project.promotion = {
        ...(project.promotion || {}),
        ...(patch.promotion || {}),
      };
    }
    if (Object.prototype.hasOwnProperty.call(patch, "reviewPolicy")) {
      project.reviewPolicy = normalizeReviewPolicy({
        ...(project.reviewPolicy || {}),
        ...(patch.reviewPolicy || {}),
      });
      project.trustLeadApprovals = project.reviewPolicy.trustLeadApprovals;
      project.integrationBranch = project.reviewPolicy.integrationBranch;
    }
    if (Object.prototype.hasOwnProperty.call(patch, "wipPolicy")) {
      const policyPatch = patch.wipPolicy || {};
      project.wipPolicy = normalizeProjectRunAdmissionPolicy({
        ...(project.wipPolicy || {}),
        ...policyPatch,
        ...(Object.prototype.hasOwnProperty.call(policyPatch, "maxActiveTasks")
          ? { maxActiveTasks: Number(policyPatch.maxActiveTasks || 0) }
          : {}),
        ...(Object.prototype.hasOwnProperty.call(policyPatch, "maxActiveRuns")
          ? { maxActiveRuns: Number(policyPatch.maxActiveRuns || 0) }
          : {}),
        ...(Object.prototype.hasOwnProperty.call(policyPatch, "maxRunsPerWindow")
          ? { maxRunsPerWindow: Number(policyPatch.maxRunsPerWindow || 0) }
          : {}),
        ...(Object.prototype.hasOwnProperty.call(policyPatch, "runWindowMinutes")
          ? { runWindowMinutes: Number(policyPatch.runWindowMinutes || 60) }
          : {}),
      });
    }
    if (Object.prototype.hasOwnProperty.call(patch, "deliveryPolicy")) {
      project.deliveryPolicy = normalizeDeliveryPolicy(patch.deliveryPolicy);
    }
    invalidateChangedProjectQaAuthorityInState(state, projectBeforePatch, project, now);
    project.updatedAt = now;
    state.events.push({
      id: nextId(state.events, "event"),
      type: "project_updated",
      projectId: project.id,
      message: `Project updated: ${project.name}`,
      createdAt: now,
    });
    return project;
  }, { operationName: "project.update" });
}

export function adoptDefaultProjectStandardsInState(state, projectId, input = {}) {
  const project = findProject(state, projectId);
  if (!project) throw new Error(`Unknown project: ${projectId}`);
  const previous = normalizeList(project.standards);
  const standards = withDefaultProjectStandards(previous);
  const added = standards.filter((standard) => !previous.includes(standard));
  if (!added.length) return { project, standards, added, changed: false };

  const now = input.now || new Date().toISOString();
  project.standards = standards;
  // Adoption adds requirements for future releases. Frozen packets still fail
  // current-definition checks, but their manifests, reviews and task history
  // remain historical evidence; adoption is never a trigger for builder work.
  project.updatedAt = now;
  state.events = state.events || [];
  state.events.push({
    id: nextId(state.events, "event"),
    type: "project_default_standards_adopted",
    scope: "future_releases",
    projectId: project.id,
    message: `Required StudioOps standards adopted: ${added.join(", ")}`,
    createdAt: now,
  });
  return { project, standards, added, changed: true };
}

export async function adoptDefaultProjectStandards(projectId, input = {}) {
  const snapshot = await readStateReadOnly();
  const project = findProject(snapshot, projectId);
  if (!project) throw new Error(`Unknown project: ${projectId}`);
  const preview = adoptDefaultProjectStandardsInState({ projects: [structuredClone(project)], events: [] }, projectId, input);
  if (!preview.changed) return preview;
  // The storage boundary also recognizes a raced, byte-identical no-op without
  // committing metadata or reporting a normal concurrent adopter as a failure.
  return mutateState((state) => adoptDefaultProjectStandardsInState(state, projectId, input), {
    operationName: "project.adopt_standards",
  });
}

function governedArchitectureParent(state, project, parentTaskId, architectureParentTaskId) {
  const governedParentId = architectureParentTaskId || parentTaskId;
  if (!parentTaskId || !governedParentId) {
    throw new Error("Architecture-approved child tasks require a parent task.");
  }
  if (parentTaskId !== governedParentId) {
    throw new Error("Architecture parent must match the child task's parent.");
  }
  const parent = findTask(state, governedParentId);
  if (!parent) throw new Error(`Unknown architecture parent task: ${governedParentId}`);
  if (parent.projectId !== project.id) {
    throw new Error(`Architecture parent ${governedParentId} belongs to another project.`);
  }
  if (!parent.architectureRequired && !taskRequiresArchitecture(parent)) {
    throw new Error(`Architecture parent ${governedParentId} does not require systems architecture.`);
  }
  return parent;
}

export async function addTask(input) {
  return mutateState(async (state) => {
    const now = new Date().toISOString();
    const project = findProject(state, input.project || input.projectId);
    if (!project) throw new Error(`Unknown project: ${input.project || input.projectId}`);
    const title = String(input.title || "").trim();
    if (!title) throw new Error("Task title is required.");
    const parentTaskId = String(input.parentTaskId || input.parent || input.epic || "").trim();
    const dependsOnTaskIds = normalizeList(input.dependsOnTaskIds || input.dependsOn || input.dependencies);
    validateTaskRelationships(state, "", parentTaskId, dependsOnTaskIds);
    const architectureApproved = normalizeBoolean(input.architectureApproved, false);
    const requestedArchitectureParentTaskId = String(input.architectureParentTaskId || "").trim();
    const architectureParentTaskId = architectureApproved
      ? governedArchitectureParent(
        state,
        project,
        parentTaskId,
        requestedArchitectureParentTaskId,
      ).id
      : "";
    if (requestedArchitectureParentTaskId && !architectureApproved) {
      throw new Error("Architecture parent requires architectureApproved so the child remains gated until completion.");
    }
    const architectureRequired = architectureApproved || taskRequiresArchitecture(input);
    const architectureStatus = architectureRequired ? "pending" : "not_required";
    const status = statusWithArchitectureGate(
      { ...input, architectureRequired, architectureStatus },
      input.status || "idea",
    );
    if (!VALID_STATUSES.has(status)) throw new Error(`Invalid status: ${status}`);
    const task = {
      id: nextId(state.tasks, "task"),
      projectId: project.id,
      title,
      description: String(input.description || "").trim(),
      status,
      priority: String(input.priority || "medium").trim(),
      type: String(input.type || "feature").trim(),
      area: String(input.area || "").trim(),
      lane: String(input.lane || "").trim(),
      labels: normalizeList(input.labels || input.label),
      workAreas: normalizeList(input.workAreas || input.workArea || input["work-area"]),
      parentTaskId,
      dependsOnTaskIds,
      userStory: String(input.userStory || input.story || "").trim(),
      expectedOutcome: String(input.expectedOutcome || input.expected || "").trim(),
      affectedSurfaces: normalizeList(input.affectedSurfaces || input.surfaces),
      validationPlan: normalizeList(input.validationPlan || input.validation),
      riskClassification: String(input.riskClassification || input.risk || "").trim(),
      architectureDecision: String(input.architectureDecision || "").trim(),
      architectureWaiver: input.architectureWaiver || "",
      reasoningEffort: String(input.reasoningEffort || "").trim().toLowerCase(),
      tokenBudget: Number(input.tokenBudget || 0),
      costBudget: Number(input.costBudget || 0),
      mergeEvidence: input.mergeEvidence || null,
      releaseEvidence: input.releaseEvidence || null,
      deploymentEvidence: input.deploymentEvidence || null,
      verificationEvidence: input.verificationEvidence || null,
      attachments: normalizeAttachments(input.attachments || input.attachment),
      acceptanceCriteria: normalizeList(input.acceptanceCriteria),
      deliveryMode: normalizeDeliveryMode(input.deliveryMode),
      architectureRequired,
      architectureStatus,
      architectureParentTaskId,
      architectureSummary: "",
      architectureDecisionTaskIds: [],
      architectureCompletedAt: "",
      architectureCompletedBy: "",
      readinessEnforced: true,
      privacyNotes: String(input.privacyNotes || "").trim(),
      securityNotes: String(input.securityNotes || "").trim(),
      branchName: String(input.branchName || "").trim(),
      prUrl: String(input.prUrl || "").trim(),
      assignedAgentRole: String(input.assignedAgentRole || "").trim(),
      assignedThreadId: String(input.assignedThreadId || "").trim(),
      reviewerThreadId: String(input.reviewerThreadId || "").trim(),
      reviewerThreadIds: input.reviewerThreadIds && typeof input.reviewerThreadIds === "object"
        ? { ...input.reviewerThreadIds }
        : {},
      reviewCycle: 0,
      reviewSubjectSha: "",
      reviewSubjectCycle: 0,
      stateVersion: 1,
      impactEvidence: normalizedImpactEvidence(input.impactEvidence || input),
      candidateIdentity: normalizeCandidateIdentity(input.candidateIdentity || {}, {
        branch: input.branchName,
        impactEvidence: input.impactEvidence || input,
      }),
      operationalLocalArtifactRef: String(input.operationalLocalArtifactRef || input.localArtifactRef || "").trim(),
      createdAt: now,
      updatedAt: now,
    };
    if (["ready", "queued"].includes(task.status)) {
      const readiness = evaluateTaskReadiness(task, state);
      if (!readiness.ready) {
        throw new Error(`Task is not ready for dispatch. Missing: ${readiness.missing.join(", ") || readiness.dependencyErrors.join("; ")}.`);
      }
    }
    state.tasks.push(task);
    state.events.push({
      id: nextId(state.events, "event"),
      type: "task_created",
      projectId: project.id,
      taskId: task.id,
      message: `Task created: ${task.title}`,
      createdAt: now,
    });
    return task;
  }, { operationName: "task.add" });
}

const OPERATOR_ADOPTION_LIFECYCLE = Symbol("studioops.operator-adoption-lifecycle");
const PROMOTION_WORKER_LIFECYCLE = Symbol("studioops.promotion-worker-lifecycle");

function exactPromotionWorkerLifecycleAuthority(state, candidate, decision, options = {}) {
  if (options.promotionWorkerLifecycleCapability !== PROMOTION_WORKER_LIFECYCLE) return false;
  if (
    decision.actor?.role !== "promotion-worker"
    || !["system", "worker"].includes(decision.actor?.actorType)
    || !["record_promotion_outcome", "record_promotion_validation_evidence", "open_promotion_circuit", "record_merge"].includes(decision.action)
    || decision.evidence?.candidateId !== candidate.id
    || decision.evidence?.manifestDigest !== candidate.manifestDigest
  ) return false;
  const claim = state.meta?.promotionAttemptClaims?.[candidate.id];
  const fence = Number(decision.evidence?.promotionClaimFence);
  return Boolean(
    claim
    && ["active", "terminal"].includes(claim.status)
    && claim.candidateId === candidate.id
    && claim.claimId === decision.evidence?.promotionClaimId
    && Number.isSafeInteger(fence)
    && fence > 0
    && Number(claim.fence) === fence
  );
}

function assertReleaseCandidateLifecycleIsSettled(state, task, decision, options = {}) {
  const promotionExposedCandidates = (state.candidates || []).filter((candidate) => (
    !candidate.invalidation
    && (
      candidate.status === "release_candidate_ready"
      || (
        candidate.status === "qa_passed"
        && Boolean(state.meta?.promotionAttemptClaims?.[candidate.id])
      )
    )
    && (candidate.manifest?.sources || []).some((source) => source.taskId === task.id)
  ));
  for (const candidate of promotionExposedCandidates) {
    const invalidatesCandidate = decision.invalidates.includes("candidate");
    const strandsReconciliation = !RELEASE_RECONCILIATION_TASK_STATUSES.has(decision.to);
    if (!invalidatesCandidate && !strandsReconciliation) continue;
    if (exactPromotionWorkerLifecycleAuthority(state, candidate, decision, options)) continue;
    if (
      options.releaseCandidateRevocationCapability !== RELEASE_CANDIDATE_REVOCATION_SETTLED
      || options.releaseCandidateId !== candidate.id
    ) {
      throw new Error(
        `Task ${task.id} belongs to a promotion-exposed QA candidate; revoke that QA approval first so StudioOps can discover, close, and verify any exact release pull request.`,
      );
    }
  }
}

function lifecycleInvalidationIds(state, task, decision, options = {}) {
  assertReleaseCandidateLifecycleIsSettled(state, task, decision, options);
  if (!decision.invalidates.length) return [];
  const ids = [];
  const invalidatedAt = decision.occurredAt;
  if (decision.invalidates.includes("reviews")) {
    for (const review of state.reviews || []) {
      if (review.taskId !== task.id || review.invalidatedAt) continue;
      review.invalidatedAt = invalidatedAt;
      review.invalidation = {
        action: decision.action,
        reasonCode: decision.override?.reasonCode || decision.action,
        invalidatedAt,
      };
      ids.push(review.id);
    }
  }
  if (decision.invalidates.includes("candidate")) {
    for (const candidate of state.candidates || []) {
      if (candidate.invalidation || !(candidate.manifest?.sources || []).some((source) => source.taskId === task.id)) continue;
      invalidateCandidate(candidate, {
        reason: `Lifecycle ${decision.action} invalidated candidate evidence for task ${task.id}.`,
        expected: candidate.manifestDigest,
        observed: decision.override?.reasonCode || decision.action,
        invalidatedAt,
      });
      ids.push(candidate.id);
      const bundle = (state.qaBundles || []).find((item) => item.id === candidate.qaBundleId);
      if (bundle) {
        bundle.status = "invalidated";
        bundle.updatedAt = invalidatedAt;
        ids.push(bundle.id);
      }
    }
  }
  if (decision.invalidates.length) {
    task.evidenceInvalidations = Array.isArray(task.evidenceInvalidations) ? task.evidenceInvalidations : [];
    task.evidenceInvalidations.push({
      action: decision.action,
      reasonCode: decision.override?.reasonCode || decision.action,
      reason: decision.override?.reason || "Lifecycle policy invalidation.",
      risk: decision.override?.risk || "Existing evidence is incompatible with the new lifecycle state.",
      invalidationIds: [...new Set(ids)],
      invalidatedAt,
    });
    task.candidateId = "";
    task.qaBundleId = "";
    task.qaDecision = null;
    task.integrationStatus = "";
    task.promotionStatus = "";
    task.promotionEvidence = null;
  }
  return [...new Set(ids)];
}

function appendLifecycleAuditEvent(state, task, decision, invalidationIds) {
  state.events = state.events || [];
  state.events.push({
    id: nextId(state.events, "event"),
    type: "lifecycle_transition",
    projectId: task.projectId,
    taskId: task.id,
    action: decision.action,
    fromStatus: decision.from,
    toStatus: decision.to,
    fromVersion: decision.fromVersion,
    toVersion: decision.toVersion,
    actor: {
      id: decision.actor.actorId,
      type: decision.actor.actorType,
      role: decision.actor.role,
    },
    runId: decision.actor.runId,
    leaseId: decision.actor.leaseId,
    evidence: decision.evidence,
    outcome: "applied",
    invalidationIds,
    reasonCode: decision.override?.reasonCode || "",
    reason: decision.override?.reason || "",
    risk: decision.override?.risk || "",
    message: `${task.title}: ${decision.action} moved ${decision.from} to ${decision.to} at stateVersion ${decision.toVersion}`,
    createdAt: decision.occurredAt,
  });
}

function captureWorkerHandoffBlock(state, task, now) {
  if (task.workerHandoffBlock) return;
  const runIds = (state.runs || [])
    .filter((run) => run.taskId === task.id && ACTIVE_RUN_STATUSES.has(run.status))
    .map((run) => run.id).filter((id) => typeof id === "string" && id).sort();
  if (runIds.length) task.workerHandoffBlock = {
    reason: "explicit_block_requires_resolution", runIds, blockedAt: now,
  };
}

// Explicit resolution cancels only never-started stale queue entries. Their
// reservation is derived from queued status; no paid claim is removed.
function resolveWorkerHandoffBlock(state, task, now) {
  if (!task.workerHandoffBlock) return;
  if ((state.runs || []).some((run) => run.taskId === task.id && run.status === "running")) {
    throw new Error("worker_handoff_run_active");
  }
  const queued = (state.runs || []).filter((run) => run.taskId === task.id && run.status === "queued");
  if (queued.some((run) => run.startedAt || run.creditClaimAdmission)) throw new Error("worker_handoff_queued_run_not_pristine");
  state.events ||= [];
  for (const run of queued) {
    Object.assign(run, { status: "cancelled", exitCode: "worker_handoff_superseded", attemptConsumed: false,
      completedAt: now, updatedAt: now,
      notes: [run.notes, "Cancelled before launch when the explicit worker handoff was resolved."].filter(Boolean).join("\n\n") });
    state.events.push({ id: nextId(state.events, "event"), type: "run_cancelled", projectId: run.projectId,
      taskId: task.id, runId: run.id, message: `${run.id} cancelled before launch after worker handoff resolution.`, createdAt: now });
  }
  task.workerHandoffBlock = { ...task.workerHandoffBlock, resolvedAt: now, state: "awaiting_explicit_resume" };
  state.events.push({ id: nextId(state.events, "event"), type: "worker_handoff_resolved", projectId: task.projectId,
    taskId: task.id, message: `${task.id}: explicit worker handoff resolved.`, createdAt: now });
}

function clearResolvedWorkerHandoff(task, { allowLegacyRepair = false, nowMs = Date.now() } = {}) {
  if (!task.workerHandoffBlock) return;
  if (!task.workerHandoffBlock.resolvedAt) throw new Error("worker_handoff_resolution_required");
  const blocker = task.automationBlocker;
  const explicitConfigurationRepair = allowLegacyRepair && blocker?.type === "configuration";
  const explicitDueTransientRepair = allowLegacyRepair && ["transient", "execution"].includes(blocker?.type)
    && transientRecoveryAt(blocker, {}) <= nowMs;
  if ((blocker && !explicitConfigurationRepair && !explicitDueTransientRepair)
    || task.budgetPause?.runId || task.automationCircuit?.state === "open") {
    throw new Error("worker_handoff_independent_blocker");
  }
  delete task.workerHandoffBlock;
}

function applyLifecycleTransitionWithCapability(state, command, input = {}, capability = null) {
  const task = findTask(state, command?.taskId);
  if (!task) throw new Error(`Unknown task: ${command?.taskId || "(missing)"}`);
  const project = findProject(state, task.projectId);
  const completionEvidence = command.action === "finish_task"
    ? completionEvidenceForTask(state, task)
    : null;
  if (command.action === "adopt_operator_candidate" && capability !== OPERATOR_ADOPTION_LIFECYCLE) throw new Error("adoption_executable_authority_required");
  const lifecycleContext = {
    runs: state.runs || [],
    candidates: state.candidates || [],
    promotionAttemptClaims: state.meta?.promotionAttemptClaims || {},
    reviews: state.reviews || [],
    reviewStages: project ? reviewStagesForTask(project, task) : [],
    completionEvidence,
    allowCycleLimitLeadReview: Boolean(
      project
      && reviewPolicyForProject(project).leadOwnsFinalDecisionAtLimit
      && currentReviewCycle(task) >= reviewPolicyForProject(project).maxBuilderReviewCycles
    ),
    now: input.now,
    nowMs: input.nowMs,
  };
  const result = evaluateLifecycleTransition(command, task, capability === OPERATOR_ADOPTION_LIFECYCLE
    ? createOperatorAdoptionLifecycleContext(lifecycleContext) : lifecycleContext);
  if (task.workerHandoffBlock && result.decision.to !== "blocked") throw new Error("worker_handoff_resolution_required");
  const lifecycleOptions = capability === PROMOTION_WORKER_LIFECYCLE
    ? { promotionWorkerLifecycleCapability: capability }
    : {};
  assertReleaseCandidateLifecycleIsSettled(state, task, result.decision, lifecycleOptions);
  Object.assign(task, result.task);
  const invalidationIds = lifecycleInvalidationIds(state, task, result.decision, lifecycleOptions);
  appendLifecycleAuditEvent(state, task, result.decision, invalidationIds);
  return { task, decision: { ...result.decision, invalidationIds } };
}

export function applyLifecycleTransitionInState(state, command, input = {}) {
  return applyLifecycleTransitionWithCapability(state, command, input);
}

/** Exact promotion-claim path; ordinary lifecycle callers cannot bypass the release fence. */
export function applyPromotionLifecycleTransitionInState(state, command, input = {}) {
  return applyLifecycleTransitionWithCapability(
    state,
    command,
    input,
    PROMOTION_WORKER_LIFECYCLE,
  );
}

function lifecycleEvidenceForTask(state, task, targetStatus, evidence = {}) {
  const candidate = (state.candidates || []).find((item) => item.id === (evidence.candidateId || task.candidateId));
  const candidateSource = candidate?.manifest?.sources?.find((source) => source.taskId === task.id);
  return {
    targetStatus,
    candidateCycle: Number(evidence.candidateCycle || currentReviewCandidateCycle(task) || candidateSource?.candidateCycle || 0),
    subjectSha: String(evidence.subjectSha || task.reviewSubjectSha || candidateSource?.headSha || "").trim().toLowerCase(),
    candidateId: String(evidence.candidateId || task.candidateId || "").trim(),
    manifestDigest: String(evidence.manifestDigest || candidate?.manifestDigest || "").trim(),
    ...evidence,
  };
}

function defaultLifecycleAction(task, targetStatus) {
  if (targetStatus === task.status) return "mutate_evidence";
  // A blocked task is being restored to its recorded workflow stage. This must
  // use the explicit owner-authorized resume transition even when that stage
  // normally has a more specific entry action (for example architecture).
  if (task.status === "blocked" && targetStatus !== "blocked") return "resume_workflow";
  if (targetStatus === "architecture_pending") return "require_architecture";
  if (targetStatus === "architecture_ready") return "record_architecture_completion";
  if (targetStatus === "builder_review") return "record_builder_handoff";
  if (["backend_review", "frontend_review", "accessibility_review", "regression_review", "lead_review"].includes(targetStatus)) return "route_review";
  if (targetStatus === "needs_changes") return task.status === "builder_review" && !task.reviewSubjectSha
    ? "reject_builder_intake"
    : "request_changes";
  if (targetStatus === "user_review") return "request_owner_review";
  if (targetStatus === "qa_review") return "request_qa_review";
  if (targetStatus === "blocked") return "block_workflow";
  if (targetStatus === "queued") {
    if (task.status === "in_progress") return "recover_workflow";
    return "queue_task";
  }
  return "owner_override";
}

function actorForLifecycleAction(action) {
  if (action === "record_architecture_completion") return { actorId: "architecture-store-adapter", actorType: "system", role: "architecture-recorder", trusted: true };
  if (action === "recover_workflow") return { actorId: "resilience-store-adapter", actorType: "system", role: "resilience-engine", trusted: true };
  if (action === "owner_override") return { actorId: "local-owner-store-adapter", actorType: "owner", role: "owner", trusted: true };
  return { actorId: "workflow-store-adapter", actorType: "system", role: "workflow-engine", trusted: true };
}

function applyStoreLifecycleTransition(state, task, targetStatus, input = {}) {
  if (targetStatus === task.status && input.force !== true) return null;
  const action = input.action || defaultLifecycleAction(task, targetStatus);
  const evidence = lifecycleEvidenceForTask(state, task, targetStatus, input.evidence);
  if (action === "finish_task" || (targetStatus === "done" && task.status !== "done")) {
    const completion = completionEvidenceForTask(state, task);
    if (!completion.complete && input.allowIncompleteDone !== true) {
      throw new Error(`Task is not done from objective evidence. Missing: ${[...completion.missing, ...completion.missingReviews].join(", ")}.`);
    }
    evidence.completionEvidence = completion;
  }
  if (action === "owner_override") {
    evidence.reasonCode = evidence.reasonCode || "local_adapter_transition";
    evidence.reason = evidence.reason || `The local compatibility adapter requested ${task.status} to ${targetStatus}.`;
    evidence.risk = evidence.risk || "The caller remains subject to the control-plane authentication migration.";
  }
  return applyLifecycleTransitionInState(state, {
    action,
    taskId: task.id,
    expectedStateVersion: positiveStateVersion(task.stateVersion),
    actorContext: input.actorContext || actorForLifecycleAction(action),
    evidence,
  }, { now: input.now, nowMs: input.nowMs });
}

export async function transitionTask(command, input = {}) {
  if (!command || typeof command !== "object" || Array.isArray(command)) {
    throw new Error("Lifecycle transition command envelope is required.");
  }
  const allowed = ["action", "taskId", "expectedStateVersion", "actorContext", "evidence"];
  const unknown = Object.keys(command).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new Error(`Unknown lifecycle command fields: ${unknown.join(", ")}`);
  return mutateState(async (state) => {
    const task = findTask(state, command.taskId);
    if (!task) throw new Error(`Unknown task: ${command.taskId || "(missing)"}`);
    const now = input.now || new Date().toISOString();
    if (command.action === "block_workflow") captureWorkerHandoffBlock(state, task, now);
    else if (task.workerHandoffBlock && !["mutate_assignment", "mutate_evidence"].includes(command.action)) {
      if (command.action !== "resume_workflow" || command.actorContext?.actorType !== "owner" || command.actorContext?.role !== "owner") {
        throw new Error("worker_handoff_resolution_required");
      }
      clearResolvedWorkerHandoff(task);
    }
    return applyLifecycleTransitionInState(state, command, input);
  }, {
    operationName: `task.transition.${command.action || "unknown"}`,
  });
}

/** Resolve only the handoff, with a version-bound local terminal confirmation.
 * This is an operational safeguard, not an identity boundary against same-UID code. */
export async function resolveWorkerHandoff(taskId, input = {}) {
  const reason = String(input.reason || "").trim();
  const expectedStateVersion = Number(input.expectedStateVersion);
  if (reason.length < 20 || reason.length > 1000 || !Number.isSafeInteger(expectedStateVersion) || expectedStateVersion < 1) {
    throw new Error("worker_handoff_resolution_authority_required");
  }
  const before = await readStateReadOnly();
  const priorTask = findTask(before, taskId);
  if (!priorTask || priorTask.status !== "blocked" || !priorTask.workerHandoffBlock) throw new Error("worker_handoff_not_blocked");
  if (priorTask.workerHandoffBlock.resolvedAt) throw new Error("worker_handoff_already_resolved");
  if (positiveStateVersion(priorTask.stateVersion) !== expectedStateVersion) throw new Error("worker_handoff_stale_state");
  const activeRuns = (before.runs || []).filter((run) => run.taskId === taskId && ACTIVE_RUN_STATUSES.has(run.status))
    .map((run) => ({ id: run.id, status: run.status })).sort((a, b) => a.id.localeCompare(b.id));
  if (activeRuns.some((run) => run.status === "running")) throw new Error("worker_handoff_run_active");
  const preview = { taskId, expectedStateVersion, reason, handoff: priorTask.workerHandoffBlock,
    independentBlocker: priorTask.automationBlocker || null, budgetPause: priorTask.budgetPause || null,
    openCircuit: priorTask.automationCircuit?.state === "open", activeRuns };
  if (process.env.MISSION_CONTROL_RUN_ID || process.env.MISSION_CONTROL_RUNNER_PATH || !terminalInput.isTTY || !terminalOutput.isTTY) {
    throw new Error("worker_handoff_local_confirmation_required");
  }
  const tty = await open("/dev/tty", "r+");
  let principal;
  try {
    if (!(await tty.stat()).isCharacterDevice()) throw new Error("worker_handoff_controlling_terminal_required");
    const owner = os.userInfo();
    const databaseOwner = await stat(DATABASE_FILE);
    if (databaseOwner.uid !== owner.uid || owner.uid !== process.geteuid()) throw new Error("worker_handoff_os_owner_mismatch");
    const terminal = readline.createInterface({ input: terminalInput, output: terminalOutput });
    try {
      terminalOutput.write(`${JSON.stringify(preview, null, 2)}\n`);
      const expected = `RESOLVE ${taskId} ${expectedStateVersion}`;
      if (await terminal.question(`Confirm by typing ${expected}: `) !== expected) throw new Error("worker_handoff_confirmation_cancelled");
    } finally { terminal.close(); }
    principal = `local-os:${owner.uid}:${owner.username}`;
  } finally { await tty.close(); }
  return mutateState(async (state) => {
    const task = findTask(state, taskId);
    if (!task || task.status !== "blocked" || !task.workerHandoffBlock) throw new Error("worker_handoff_not_blocked");
    if (task.workerHandoffBlock.resolvedAt) throw new Error("worker_handoff_already_resolved");
    if (positiveStateVersion(task.stateVersion) !== expectedStateVersion) throw new Error("worker_handoff_stale_state");
    const currentRuns = (state.runs || []).filter((run) => run.taskId === taskId && ACTIVE_RUN_STATUSES.has(run.status))
      .map((run) => ({ id: run.id, status: run.status })).sort((a, b) => a.id.localeCompare(b.id));
    if (!isDeepStrictEqual(currentRuns, activeRuns)) throw new Error("worker_handoff_run_inventory_changed");
    const now = new Date().toISOString();
    resolveWorkerHandoffBlock(state, task, now);
    applyStoreLifecycleTransition(state, task, task.status, { action: "mutate_assignment", force: true, now });
    const event = state.events.findLast((item) => item.type === "worker_handoff_resolved" && item.taskId === task.id);
    if (event) { event.reason = reason; event.principal = principal; }
    task.updatedAt = now;
    return task;
  }, { operationName: "task.resolve_worker_handoff" });
}

export async function repairLegacyTaskStatus(taskId, status, input = {}) {
  const targetStatus = String(status || "").trim();
  if (!VALID_STATUSES.has(targetStatus)) throw new Error(`Invalid repair status: ${status || "(missing)"}`);
  return mutateState(async (state) => {
    const task = findTask(state, taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    const priorStatus = typeof task.status === "string" ? task.status.trim() : "";
    if (task.status === priorStatus && VALID_STATUSES.has(priorStatus)) {
      throw new Error("Legacy repair is only available for a task with an invalid persisted status.");
    }
    task.status = "legacy_untrusted";
    const result = applyLifecycleTransitionInState(state, {
      action: "legacy_repair",
      taskId,
      expectedStateVersion: positiveStateVersion(task.stateVersion),
      actorContext: {
        actorId: String(input.actorId || "state-integrity-migration").trim(),
        actorType: "migration",
        role: "integrity-repair",
        trusted: true,
      },
      evidence: { targetStatus },
    }, input);
    state.events.push({
      id: nextId(state.events, "event"),
      type: "workflow_integrity_repaired",
      projectId: task.projectId,
      taskId: task.id,
      message: `Task workflow status repaired from ${priorStatus || "(missing)"} to ${targetStatus}; historical evidence was preserved.`,
      createdAt: result.decision.occurredAt,
    });
    return result.task;
  }, { repairTaskId: taskId, operationName: "task.repair_legacy_status" });
}

function adoptionError(code) { const error = new Error(code); error.code = code; throw error; }
function adoptionSnapshotConflicts(state, taskIds) {
  const ids = new Set(taskIds);
  if ((state.runs || []).some((run) => ids.has(run.taskId) && ["queued", "running"].includes(run.status))) adoptionError("adoption_active_run");
  for (const task of state.tasks.filter((item) => ids.has(item.id))) {
    if (task.workflowLease && Date.parse(task.workflowLease.expiresAt) > Date.now()) adoptionError("adoption_active_lease");
    if (task.assignmentClaim && Date.parse(task.assignmentClaim.expiresAt) > Date.now()) adoptionError("adoption_active_assignment");
  }
}
function adoptionFailedMaterial(state, task, candidate) {
  const failures = (state.runs || []).filter((run) => run.taskId === task.id && run.status === "failed");
  if (failures.some((run) => run.candidateIdentity?.treeSha === candidate.treeSha
    || (run.candidateIdentity?.commitSha === candidate.commitSha && !run.candidateIdentity?.treeSha))) adoptionError("adoption_unchanged_failed_material");
}
async function verifiedPrerequisiteDispositions(state, task, request, project, candidate) {
  const result = [];
  for (const item of request.prerequisites) {
    const prerequisite = findTask(state, item.taskId);
    if (!prerequisite || prerequisite.projectId !== task.projectId || !(task.dependsOnTaskIds || []).includes(item.taskId)) adoptionError("adoption_prerequisite_not_direct");
    if (positiveStateVersion(prerequisite.stateVersion) !== item.expectedStateVersion) adoptionError("adoption_prerequisite_stale");
    if (["in_progress", "builder_review", "backend_review", "frontend_review", "regression_review", "lead_review", "qa_review", "legacy_untrusted"].includes(prerequisite.status)) adoptionError("adoption_prerequisite_active");
    if (prerequisite.preexistingWorkDisposition) adoptionError("adoption_prerequisite_already_disposed");
    let failureRecovery;
    try { failureRecovery = await readPrerequisiteFailureRecovery(prerequisite); }
    catch { adoptionError("adoption_prerequisite_unresolved_incident"); }
    if (incompleteDependencies(state, prerequisite).length) adoptionError("adoption_prerequisite_dependencies_incomplete");
    const merge = prerequisite.mergeEvidence;
    const verification = prerequisite.verificationEvidence;
    if (merge?.kind !== "preexisting_merged_artifact" || verification?.kind !== "existing_current_inventory_verification"
      || !/^[a-f0-9]{40}$/.test(merge.sourceSha || "") || verification.subjectSha !== merge.sourceSha
      || merge.sourceSha !== candidate.baseSha || !Array.isArray(verification.evidenceRefs)
      || !verification.evidenceRefs.length || verification.evidenceRefs.length > 8
      || sha256Digest({ merge, verification }) !== item.evidenceDigest) adoptionError("adoption_prerequisite_evidence_invalid");
    const loaded = loadProjectComponentImpactMapAtCommit(project, merge.sourceSha, { repoRoot: candidate.repoRoot });
    if (!loaded.coverage?.complete || loaded.digest !== verification.mapDigest) adoptionError("adoption_prerequisite_map_mismatch");
    for (const ref of verification.evidenceRefs) {
      if (typeof ref.path !== "string" || !path.isAbsolute(ref.path) || !/^[a-f0-9]{64}$/.test(ref.sha256 || "")) adoptionError("adoption_prerequisite_receipt_invalid");
      const file = lstatSync(ref.path);
      if (!file.isFile() || file.isSymbolicLink() || file.size > 1_048_576) adoptionError("adoption_prerequisite_receipt_invalid");
      if (createHash("sha256").update(await readFile(ref.path)).digest("hex") !== ref.sha256) adoptionError("adoption_prerequisite_receipt_changed");
    }
    result.push({ taskId: prerequisite.id, expectedStateVersion: item.expectedStateVersion, evidenceDigest: item.evidenceDigest,
      reason: item.reason, sourceSha: merge.sourceSha, ...(failureRecovery ? { failureRecovery } : {}) });
  }
  return result;
}

/** Trusted executable owner/conflict ports are composition-root inputs, never request JSON. */
export async function adoptOperatorCandidate(taskId, input, authority = {}, options = {}) {
  const request = normalizeOperatorAdoptionRequest(input);
  const requestDigest = sha256Digest(request);
  if (typeof authority.assertNoConflicts !== "function" || (options.preview !== true && typeof authority.confirm !== "function")) adoptionError("adoption_executable_authority_required");
  const prepare = async (state) => {
    const task = findTask(state, taskId);
    const project = task && findProject(state, task.projectId);
    if (!project || request.projectId !== project.id || request.repository !== projectRepositoryIdentity(project)) adoptionError("adoption_project_mismatch");
    const prPrefix = `${request.repository}/pull/`;
    if (!projectUsesLocalWorkflow(project) && (!(task.prUrl || "").startsWith(prPrefix) || !/^[1-9][0-9]*$/.test(task.prUrl.slice(prPrefix.length)))) adoptionError("adoption_github_pr_required");
    const replay = task.operatorIntake?.requestDigest === requestDigest;
    if (!replay && request.expectedStateVersion !== positiveStateVersion(task.stateVersion)) adoptionError("adoption_task_stale");
    if (!replay && !["ready", "queued", "blocked", "needs_changes"].includes(task.status)) adoptionError("adoption_task_state_invalid");
    if (task.workerHandoffBlock) adoptionError("adoption_worker_handoff_unresolved");
    if (task.architectureRequired && !architectureIsCompleteInState(state, task)) adoptionError("adoption_architecture_incomplete");
    const ids = [taskId, ...request.prerequisites.map((item) => item.taskId)];
    adoptionSnapshotConflicts(state, ids);
    const conflictTaskIds = (await authority.assertNoConflicts(state, task, request.reviewedFiles, ids)) || [];
    if (!Array.isArray(conflictTaskIds) || conflictTaskIds.length > 4096) adoptionError("adoption_conflict_set_invalid");
    const candidate = verifyAdoptionCandidate(project, request.candidate, { reviewedFiles: request.reviewedFiles, expectedMapDigest: request.mapDigest });
    if (task.operatorIntake && !replay && (task.operatorIntake.candidate?.treeSha === candidate.treeSha || task.operatorIntake.materialDigest === sha256Digest({ treeSha: candidate.treeSha }))) adoptionError("adoption_unchanged_material");
    if (replay && (task.candidateIdentity?.commitSha !== candidate.commitSha || task.candidateIdentity?.treeSha !== candidate.treeSha)) adoptionError("adoption_replay_binding_changed");
    if (!replay) {
      adoptionFailedMaterial(state, task, candidate);
      if ((state.events || []).some((event) => event.taskId === taskId && event.type === "operator_candidate_adopted" && event.candidate?.treeSha === candidate.treeSha)) adoptionError("adoption_unchanged_material");
    }
    const dispositions = replay ? [] : await verifiedPrerequisiteDispositions(state, task, request, project, candidate);
    const existingScope = task.impactScopePlan || task.impactPlan;
    const classification = resolveProjectImpactPlan({ project, task, loadedMap: candidate.loadedMap, sourceCommit: candidate.commitSha,
      changedFiles: candidate.changedFiles, repoRoot: candidate.repoRoot });
    if (classification.discovery?.required || !classification.coverage?.complete) adoptionError("adoption_classification_incomplete");
    if (existingScope) {
      assertImpactPlanProjectBinding(existingScope, project);
      assertChangedFilesWithinImpactPlan(existingScope, candidate.changedFiles);
    }
    const frozenScopePlan = existingScope || { ...classification, allowedFileScope: [...candidate.changedFiles], supportingFileScope: [] };
    const scopeDigest = impactScopeDigest(frozenScopePlan);
    const incomplete = incompleteDependencies(state, task).filter((item) => !dispositions.some((disposition) => disposition.taskId === item.id));
    return { taskId, requestDigest, candidate: { baseSha: candidate.baseSha, commitSha: candidate.commitSha, treeSha: candidate.treeSha, branch: candidate.branch },
      scopeDigest, frozenScopePlan, classification, replay, conflictTaskIds, dispositionTaskIds: dispositions.map((item) => item.taskId), dispositions,
      preview: { schemaVersion: 1, taskId, requestDigest, expectedStateVersion: request.expectedStateVersion,
        candidate: request.candidate, mapDigest: candidate.manifestDigest, scopeDigest, reviewedFiles: candidate.changedFiles,
        unresolvedDependencies: incomplete.map((item) => item.id), held: incomplete.length > 0 || Boolean(task.automationBlocker || task.workerHandoffBlock), status: "builder_review" } };
  };
  if (options.preview === true) return (await prepare(await readStateReadOnly())).preview;
  let principal;
  return commitOperatorCandidateAdoption(taskId, async (state) => {
    const confirmed = await prepare(state);
    if (confirmed.replay) return confirmed;
    principal = await authority.confirm(Object.freeze(structuredClone(confirmed.preview)));
    if (typeof principal !== "string" || !principal || principal.length > 160 || /[\x00-\x1f\x7f]/.test(principal)) adoptionError("adoption_owner_confirmation_invalid");
    // Recheck real Git refs, metadata and receipt bytes after the owner's wait,
    // without holding SQLite. Relevant native rows are compared at SQL commit.
    const verified = await prepare(state);
    if (!isDeepStrictEqual(confirmed, verified)) adoptionError("adoption_confirmation_stale");
    return verified;
  }, async (state, verified) => {
    const task = findTask(state, taskId);
    if (verified.replay) return { ...verified.preview, replay: true };
    const now = new Date().toISOString();
    if (task.operatorIntake) {
      state.events.push({ id: nextId(state.events, "event"), type: "operator_candidate_superseded", projectId: task.projectId,
        taskId, previousOperatorIntake: structuredClone(task.operatorIntake), replacementRequestDigest: requestDigest,
        message: "A genuinely changed operator candidate superseded the prior intake; its exact receipt remains preserved.", createdAt: now });
    }
    for (const item of verified.dispositions) {
      const prerequisite = findTask(state, item.taskId);
      if (item.failureRecovery) {
        if (!isDeepStrictEqual(prerequisite.automationBlocker, item.failureRecovery.previousBlocker)) adoptionError("adoption_prerequisite_blocker_changed");
        // Never release an intermediate queued prerequisite: this exact stale
        // pointer is archived in the immutable disposition as we close/adopt.
        delete prerequisite.automationBlocker;
      }
      applyStoreLifecycleTransition(state, prerequisite, "closed");
      prerequisite.preexistingWorkDisposition = { schemaVersion: 1, ...item, principal, recordedAt: now, kind: "preexisting_work_verified" };
    }
    const cycle = Math.max(Number(task.reviewCycle || 0), Number(task.reviewSubjectCycle || 0)) + 1;
    // Initialize exact edit authority only here; preserve existing/legacy scope byte for byte.
    if (!task.impactScopePlan && !task.impactPlan) task.impactScopePlan = structuredClone(verified.frozenScopePlan);
    applyLifecycleTransitionWithCapability(state, { action: "adopt_operator_candidate", taskId,
      expectedStateVersion: positiveStateVersion(task.stateVersion),
      actorContext: { actorId: principal, actorType: "system", role: "workflow-engine", trusted: true },
      evidence: { candidateCycle: cycle, subjectSha: verified.candidate.commitSha } }, {}, OPERATOR_ADOPTION_LIFECYCLE);
    const impactEvidence = normalizedImpactEvidence({ changedFiles: request.reviewedFiles,
      classifications: verified.classification.selectedComponents.map((component) => component.id), unknown: false, backendRequired: true });
    Object.assign(task, { branchName: verified.candidate.branch, assignedAgentRole: "", reviewerThreadId: "", impactEvidence,
      candidateIdentity: normalizeCandidateIdentity({ ...verified.candidate, candidateCycle: cycle, impactEvidence }),
      operatorIntake: { schemaVersion: 1, source: "operator", requestDigest, materialDigest: sha256Digest({ treeSha: verified.candidate.treeSha }),
        originalStateVersion: request.expectedStateVersion, principal, reason: request.reason, recordedAt: now,
        candidate: verified.candidate, mapDigest: request.mapDigest, scopeDigest: verified.scopeDigest,
        reviewedFiles: request.reviewedFiles, dispositions: verified.dispositions },
      adoptionHeld: verified.preview.held });
    state.events.push({ id: nextId(state.events, "event"), type: "operator_candidate_adopted", projectId: task.projectId, taskId,
      message: "Verified operator source entered normal candidate review intake.", createdAt: now,
      requestDigest, principal, candidate: verified.candidate, scopeDigest: verified.scopeDigest, held: verified.preview.held });
    return verified.preview;
  });
}

export async function updateTask(taskId, patch) {
  // Only an inert, exact one-field patch is eligible. Current native/lifecycle
  // applicability is checked again by the fixed persistence operation.
  if (patch && [Object.prototype, null].includes(Object.getPrototypeOf(patch))) {
    const keys = Reflect.ownKeys(patch);
    const descriptor = Object.getOwnPropertyDescriptor(patch, "prUrl");
    if (keys.length === 1 && keys[0] === "prUrl" && descriptor
      && Object.hasOwn(descriptor, "value") && typeof descriptor.value === "string"
      && descriptor.value.length <= 8192 && typeof taskId === "string" && taskId.length <= 1024) {
      const recording = await recordCurrentTaskOperation({ kind: "set_pr_url", taskId, prUrl: descriptor.value });
      if (recording.handled) return recording.value;
    }
  }
  const ownsValidStatus = Object.prototype.hasOwnProperty.call(patch, "status")
    && typeof patch.status === "string"
    && patch.status.trim()
    && VALID_STATUSES.has(patch.status.trim());
  const mutateTask = patch.impactRemap ? mutateScopeDispatchState : mutateState;
  return mutateTask(async (state) => {
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    const project = findProject(state, task.projectId);
    if (!project) throw new Error(`Task has missing project: ${task.projectId}`);
    const aggregateBeforePatch = structuredClone(task);
    const repairedConfigurationBlocker = task.status === "blocked"
      && task.automationBlocker?.type === "configuration"
      && Object.prototype.hasOwnProperty.call(patch, "status")
      && String(patch.status || "").trim() !== "blocked";
    const candidateIdentityBeforePatch = candidateIdentityForTask(task);
    const previousReviewSubjectSha = String(task.reviewSubjectSha || "");
    const previousNormalizedStatus = typeof task.status === "string" ? task.status.trim() : "";
    const repairingLegacyStatus = ownsValidStatus && !VALID_STATUSES.has(previousNormalizedStatus);
    if (repairingLegacyStatus) {
      throw new Error("Invalid legacy status can only be changed by repairLegacyTaskStatus.");
    }
    let requestedStatus = task.status;
    if (Object.prototype.hasOwnProperty.call(patch, "status")) {
      const normalizedStatus = typeof patch.status === "string" ? patch.status.trim() : "";
      if (!normalizedStatus || !VALID_STATUSES.has(normalizedStatus)) {
        throw new Error(`Invalid status: ${patch.status ?? "(missing)"}`);
      }
      patch = { ...patch, status: normalizedStatus };
      requestedStatus = normalizedStatus;
      if (["ready", "queued"].includes(normalizedStatus) && task.readinessEnforced === true) {
        const readiness = evaluateTaskReadiness({ ...task, ...patch }, state);
        if (!readiness.ready) {
          throw new Error(`Task is not ready for dispatch. Missing: ${readiness.missing.join(", ") || readiness.dependencyErrors.join("; ")}.`);
        }
      }
    }
    if (Object.hasOwn(patch, "resolveWorkerHandoff")) throw new Error("worker_handoff_local_resolution_required");
    if (task.workerHandoffBlock && Object.hasOwn(patch, "status") && requestedStatus !== "blocked"
      && !task.workerHandoffBlock.resolvedAt) throw new Error("worker_handoff_resolution_required");
    const architectureCompletionFields = [
      "architectureStatus",
      "architectureSummary",
      "architectureDecisionTaskIds",
      "architectureCompletedAt",
      "architectureCompletedBy",
    ];
    if (architectureCompletionFields.some((key) => Object.prototype.hasOwnProperty.call(patch, key))) {
      throw new Error("Architecture completion fields can only be written by completeArchitecture.");
    }
    if (
      Object.prototype.hasOwnProperty.call(patch, "architectureParentTaskId")
      && !normalizeBoolean(patch.architectureApproved, false)
    ) {
      throw new Error("Architecture parent requires architectureApproved so the child remains gated until completion.");
    }
    const previousStatus = task.status;
    const allowed = [
      "title",
      "description",
      "priority",
      "type",
      "area",
      "lane",
      "parentTaskId",
      "userStory",
      "expectedOutcome",
      "affectedSurfaces",
      "validationPlan",
      "riskClassification",
      "architectureDecision",
      "architectureWaiver",
      "reasoningEffort",
      "tokenBudget",
      "costBudget",
      "mergeEvidence",
      "releaseEvidence",
      "deploymentEvidence",
      "verificationEvidence",
      "deliveryMode",
      "privacyNotes",
      "securityNotes",
      "branchName",
      "prUrl",
      "assignedAgentRole",
      "assignedThreadId",
      "reviewerThreadId",
      "operationalLocalArtifactRef",
    ];
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        task[key] = key === "deliveryMode"
          ? normalizeDeliveryMode(patch[key])
          : ["tokenBudget", "costBudget"].includes(key)
            ? Number(patch[key] || 0)
            : ["affectedSurfaces", "validationPlan"].includes(key)
              ? normalizeList(patch[key])
              : ["mergeEvidence", "releaseEvidence", "deploymentEvidence", "verificationEvidence"].includes(key)
                ? (patch[key] || null)
                : String(patch[key] || "").trim();
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, "impactEvidence")) {
      task.impactEvidence = normalizedImpactEvidence(patch.impactEvidence || {});
      task.candidateIdentity = normalizeCandidateIdentity({
        ...(task.candidateIdentity || {}),
        impactEvidence: task.impactEvidence,
      });
    }
    if (Object.prototype.hasOwnProperty.call(patch, "candidateIdentity")) {
      task.candidateIdentity = normalizeCandidateIdentity(patch.candidateIdentity, task.candidateIdentity || {});
      if (
        !Object.prototype.hasOwnProperty.call(patch, "impactEvidence")
        && Object.prototype.hasOwnProperty.call(patch.candidateIdentity || {}, "impactEvidence")
      ) {
        task.impactEvidence = task.candidateIdentity.impactEvidence;
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, "architectureRequired")) {
      task.architectureRequired = normalizeBoolean(patch.architectureRequired, false);
      if (!task.architectureRequired) {
        task.architectureStatus = "not_required";
        task.architectureParentTaskId = "";
      } else if (!architectureIsCompleteInState(state, task)) {
        task.architectureStatus = "pending";
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, "architectureApproved")) {
      if (normalizeBoolean(patch.architectureApproved, false)) {
        const requestedParentId = String(patch.architectureParentTaskId || "").trim();
        task.architectureParentTaskId = governedArchitectureParent(
          state,
          project,
          task.parentTaskId,
          requestedParentId,
        ).id;
        task.architectureRequired = true;
        task.architectureStatus = "pending";
      } else {
        task.architectureParentTaskId = "";
        task.architectureStatus = task.architectureRequired ? "pending" : "not_required";
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, "acceptanceCriteria")) {
      task.acceptanceCriteria = normalizeList(patch.acceptanceCriteria);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "labels")) {
      task.labels = normalizeList(patch.labels);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "dependsOnTaskIds")) {
      task.dependsOnTaskIds = normalizeList(patch.dependsOnTaskIds);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "workAreas")) {
      task.workAreas = normalizeList(patch.workAreas);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "impactRemap")) {
      if (!["ready", "queued", "in_progress", "needs_changes", "blocked"].includes(previousStatus)
        || ["status", "subjectSha", "candidateIdentity", "impactEvidence"].some((key) => Object.prototype.hasOwnProperty.call(patch, key))) {
        throw new Error("Record a scope remap while preparing builder work, separately from status or candidate submission.");
      }
      const remapped = remapTaskImpactScope(project, aggregateBeforePatch, patch.impactRemap);
      const recordedAt = new Date().toISOString();
      task.impactScopePlan = structuredClone(remapped.plan);
      task.impactPlan = structuredClone(remapped.plan);
      task.workAreas = remapped.workAreas;
      state.events.push({ id: nextId(state.events, "event"), type: "task_impact_scope_remapped", projectId: task.projectId,
        taskId: task.id, message: `Component scope remapped: ${remapped.record.reason}`, createdAt: recordedAt,
        impactRemap: remapped.record });
      state.comments.push({ id: nextId(state.comments, "comment"), taskId: task.id, author: "StudioOps Scope Remap",
        body: `Explicit component remap: ${remapped.record.reason}\nPrevious scope digest: ${remapped.record.previousDigest}\nNew scope digest: ${remapped.record.nextDigest}\nEditable paths: ${remapped.record.nextScope.join(", ")}`,
        createdAt: recordedAt });
    }
    validateTaskRelationships(state, task.id, task.parentTaskId, task.dependsOnTaskIds || []);
    if (Object.prototype.hasOwnProperty.call(patch, "attachments")) {
      task.attachments = normalizeAttachments(patch.attachments);
    }
    const taskDefinitionChanged = fieldsChanged(
      aggregateBeforePatch,
      task,
      OWNER_QA_TASK_DEFINITION_FIELDS,
    );
    const dependencyContextChanged = fieldsChanged(
      aggregateBeforePatch,
      task,
      ["title", "expectedOutcome"],
    );
    const definitionCandidates = taskDefinitionChanged
      ? (state.candidates || []).filter((candidate) => {
        if (
          candidate.invalidation
          || !["frozen", "qa_passed", "release_candidate_ready"].includes(candidate.status)
        ) return false;
        if ((candidate.manifest?.sources || []).some((source) => source.taskId === task.id)) return true;
        if (!dependencyContextChanged) return false;
        return (candidate.manifest?.sources || []).some((source) => {
          const sourceTask = state.tasks.find((item) => item.id === source.taskId);
          return (sourceTask?.dependsOnTaskIds || []).includes(task.id);
        });
      })
      : [];
    if (definitionCandidates.length) {
      if (Object.prototype.hasOwnProperty.call(patch, "status")) {
        throw new Error("Update task status separately from requirements that invalidate a frozen QA candidate.");
      }
      if (definitionCandidates.some((candidate) => candidate.status === "release_candidate_ready")) {
        throw new Error("Task QA requirements cannot change while an affected release-candidate pull request is active; revoke that QA approval first.");
      }
      const now = new Date().toISOString();
      for (const definitionCandidate of definitionCandidates) {
        const sourceTasks = definitionCandidate.manifest.sources.map((source) => {
          const sourceTask = state.tasks.find((item) => item.id === source.taskId && item.candidateId === definitionCandidate.id);
          if (!sourceTask) throw new Error(`Candidate task ${source.taskId} is missing during definition invalidation.`);
          return sourceTask;
        });
        const action = definitionCandidate.status === "frozen" ? "request_changes" : "revoke_qa";
        invalidateCandidateQaAuthorityInState(state, definitionCandidate, sourceTasks, {
          author: "StudioOps Owner",
          notes: definitionCandidate.manifest.sources.some((source) => source.taskId === task.id)
            ? "Owner-visible task requirements changed after the immutable QA candidate was frozen."
            : "A dependency's owner-visible requirements changed after the immutable QA candidate was frozen.",
        }, {
          candidateId: definitionCandidate.id,
          manifestDigest: definitionCandidate.manifestDigest,
          integrationSha: definitionCandidate.manifest.integration.sha,
        }, now, {
          action,
          outcome: "definition_changed",
          summary: "QA authority invalidated because task or dependency requirements changed. Returning this candidate to the builder.",
          taskEventType: "qa_authority_definition_changed",
          candidateEventType: "candidate_qa_authority_definition_changed",
          eventMessage: `owner-visible requirements changed after ${definitionCandidate.id} was frozen`,
          candidateEventMessage: `QA authority invalidated after owner-visible task or dependency requirements changed for ${sourceTasks.length} task(s)`,
        });
      }
      task.updatedAt = now;
      state.events.push({
        id: nextId(state.events, "event"),
        type: "task_updated",
        projectId: task.projectId,
        taskId: task.id,
        message: `Task updated and ${definitionCandidates.length} frozen QA candidate(s) invalidated: ${task.title}`,
        createdAt: now,
      });
      return task;
    }
    const updatedAt = new Date().toISOString();
    if (Object.prototype.hasOwnProperty.call(patch, "status") && requestedStatus === "blocked") {
      captureWorkerHandoffBlock(state, task, updatedAt);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "status") && requestedStatus !== "blocked") {
      const priorBlocker = task.workerHandoffBlock?.resolvedAt && task.automationBlocker
        ? structuredClone(task.automationBlocker) : null;
      clearResolvedWorkerHandoff(task, { allowLegacyRepair: true });
      if (priorBlocker) state.events.push({ id: nextId(state.events, "event"), type: "worker_handoff_independent_repair",
        projectId: task.projectId, taskId: task.id, previousBlocker: priorBlocker,
        message: `${task.id}: explicit status repair followed handoff resolution.`, createdAt: updatedAt });
    }
    if (
      Object.prototype.hasOwnProperty.call(patch, "status")
      && ["ready", "queued"].includes(requestedStatus)
      && task.architectureRequired
      && !architectureIsCompleteInState(state, task)
    ) {
      requestedStatus = "architecture_pending";
    }
    if (
      normalizeBoolean(patch.architectureApproved, false)
      && ["ready", "queued"].includes(requestedStatus)
    ) {
      requestedStatus = "architecture_pending";
    }
    // A status repair restores an invalid legacy record to the workflow; it must
    // not be treated as a new builder submission, which would discard the
    // review subject and cycle that make existing approvals auditable.
    const patchedSubjectSha = Object.prototype.hasOwnProperty.call(patch, "subjectSha")
      ? normalizeGitSha(patch.subjectSha, "review subject SHA")
      : task.reviewSubjectSha;
    const candidateIdentityAfterPatch = candidateIdentityForTask({
      ...task,
      reviewSubjectSha: patchedSubjectSha,
    });
    const approvedImpactScope = aggregateBeforePatch.impactScopePlan || aggregateBeforePatch.impactPlan;
    if (requestedStatus === "builder_review" && !approvedImpactScope) throw new Error("builder_handoff_frozen_scope_required");
    if (requestedStatus === "builder_review" && approvedImpactScope
      && (["mapped", "unclassified"].includes(approvedImpactScope.status) || approvedImpactScope.allowedFileScope?.length)) {
      const impactEvidence = Object.prototype.hasOwnProperty.call(patch, "impactEvidence")
        ? normalizedImpactEvidence(patch.impactEvidence || {})
        : normalizedImpactEvidence(task.impactEvidence || {});
      if (!impactEvidence.changedFiles.length) {
        throw new Error("Mapped builder handoff requires exact changed-file evidence for component-scope verification.");
      }
      const verifiedHandoff = verifyScopedBuilderHandoff(project, {
        ...task, reviewSubjectSha: candidateIdentityAfterPatch.commitSha, candidateIdentity: candidateIdentityAfterPatch, impactEvidence,
      }, approvedImpactScope, { persistedRuns: state.runs || [] });
      const actualChangedFiles = verifiedHandoff.changedFiles;
      assertChangedFileEvidenceMatches(actualChangedFiles, impactEvidence.changedFiles);
      assertImpactPlanProjectBinding(approvedImpactScope, project);
      assertChangedFilesWithinImpactPlan(approvedImpactScope, actualChangedFiles);
      const candidateImpactPlan = resolveProjectImpactPlan({
        project,
        task: {
          ...task,
          candidateIdentity: {
            ...candidateIdentityAfterPatch,
            impactEvidence,
          },
          impactEvidence,
        },
        repoRoot: verifiedHandoff.repoRoot,
        ...(verifiedHandoff.loadedMap ? { loadedMap: verifiedHandoff.loadedMap } : {}),
        sourceCommit: candidateIdentityAfterPatch.commitSha,
        changedFiles: actualChangedFiles,
      });
      assertImpactPlanProjectBinding(candidateImpactPlan, project);
      // Classification controls testing, never grants new edit authority.
      task.impactPlan = candidateImpactPlan;
      task.impactScopePlan ||= structuredClone(approvedImpactScope);
    }
    const unchangedCandidateTree = Object.prototype.hasOwnProperty.call(patch, "candidateIdentity")
      && Object.prototype.hasOwnProperty.call(patch, "subjectSha")
      && candidateIdentityIsComplete(candidateIdentityBeforePatch)
      && candidateIdentityIsComplete(candidateIdentityAfterPatch)
      && candidateMaterialMatches(candidateIdentityBeforePatch, candidateIdentityAfterPatch);
    const startedBuilderReviewCycle = !repairingLegacyStatus
      && requestedStatus === "builder_review"
      && previousStatus !== "builder_review"
      && !unchangedCandidateTree;
    if (startedBuilderReviewCycle) {
      const candidateCycle = Math.max(
        Number(task.reviewSubjectCycle || 0) + 1,
        Number(task.reviewCycle || 0) + 1,
      );
      applyStoreLifecycleTransition(state, task, requestedStatus, {
        action: "record_builder_handoff",
        evidence: { candidateCycle, subjectSha: patchedSubjectSha },
      });
    }
    if (Object.prototype.hasOwnProperty.call(patch, "subjectSha")) {
      const subjectSha = patchedSubjectSha;
      task.reviewSubjectSha = subjectSha;
      if (!task.reviewSubjectCycle) {
        task.reviewSubjectCycle = Number(task.reviewCycle || 0);
      }
      if (startedBuilderReviewCycle) {
        supersedeRemediationHandoff(task, {
          now: new Date().toISOString(),
          replacementSubjectSha: subjectSha,
          status: "submitted",
          resolution: "Builder submitted a new candidate for the requested remediation.",
        });
      } else if (
        previousReviewSubjectSha
        && previousReviewSubjectSha !== subjectSha
      ) {
        restartReviewsForSubjectChange(
          state,
          task,
          project,
          previousReviewSubjectSha,
          subjectSha,
          new Date().toISOString(),
          { preserveCandidateCycle: unchangedCandidateTree },
        );
      }
    }
    const candidateIdentityMateriallyChanged = !startedBuilderReviewCycle
      && !["in_progress", "needs_changes"].includes(previousStatus)
      && previousReviewSubjectSha
      && previousReviewSubjectSha === task.reviewSubjectSha
      && candidateIdentityIsComplete(candidateIdentityBeforePatch)
      && !candidateMaterialMatches(candidateIdentityBeforePatch, candidateIdentityAfterPatch);
    if (candidateIdentityMateriallyChanged) {
      restartReviewsForSubjectChange(
        state,
        task,
        project,
        previousReviewSubjectSha,
        task.reviewSubjectSha,
        new Date().toISOString(),
        {
          candidateIdentityChanged: true,
          candidateIdentityIncomplete: !candidateIdentityIsComplete(candidateIdentityAfterPatch),
        },
      );
    }
    if ([
      "subjectSha",
      "candidateIdentity",
      "impactEvidence",
      "branchName",
      "operationalLocalArtifactRef",
    ].some((key) => Object.prototype.hasOwnProperty.call(patch, key))) {
      task.candidateIdentity = candidateIdentityForTask(task);
    }
    if (
      Object.prototype.hasOwnProperty.call(patch, "status")
      && requestedStatus !== task.status
      && positiveStateVersion(task.stateVersion) === positiveStateVersion(aggregateBeforePatch.stateVersion)
    ) {
      applyStoreLifecycleTransition(state, task, requestedStatus);
    } else if (
      !startedBuilderReviewCycle
      && lifecycleEvidenceChanged(aggregateBeforePatch, task)
      && positiveStateVersion(task.stateVersion) === positiveStateVersion(aggregateBeforePatch.stateVersion)
    ) {
      const candidateEvidenceMutation = ["subjectSha", "candidateIdentity", "impactEvidence", "branchName", "operationalLocalArtifactRef"]
        .some((key) => Object.prototype.hasOwnProperty.call(patch, key));
      applyStoreLifecycleTransition(state, task, task.status, {
        action: candidateEvidenceMutation ? "mutate_evidence" : "mutate_assignment",
        force: true,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(patch, "status")
      && requestedStatus !== "blocked"
      && task.automationBlocker
    ) {
      delete task.automationBlocker;
    }
    if (repairedConfigurationBlocker) {
      if (!Object.prototype.hasOwnProperty.call(patch, "assignedAgentRole")) {
        task.assignedAgentRole = "";
      }
      task.retryNotBefore = "";
      task.lastAutomationFailure = "";
      task.lastAutomationFailureRunId = "";
      task.automationAttemptEpoch = Number(task.automationAttemptEpoch || 0) + 1;
    }
    supersedeStaleTaskCircuitInState(state, task, { now: updatedAt, author: "StudioOps Workflow" });
    task.updatedAt = updatedAt;
    state.events.push({
      id: nextId(state.events, "event"),
      type: "task_updated",
      projectId: task.projectId,
      taskId: task.id,
      message: `Task updated: ${task.title}`,
      createdAt: task.updatedAt,
    });
    return task;
  }, { operationName: "task.update" });
}

function missingArchitectureChildContractFields(child) {
  const missing = [];
  if (!String(child.description || "").trim()) missing.push("architecture constraints/description");
  if (!String(child.userStory || "").trim()) missing.push("user story");
  if (!String(child.expectedOutcome || "").trim()) missing.push("expected outcome");
  if (!(child.acceptanceCriteria || []).length) missing.push("acceptance criteria");
  if (!String(child.lane || "").trim()) missing.push("work lane");
  if (!(child.workAreas || []).length) missing.push("work areas");
  return missing;
}

function assertArchitectureChildContract(parent, child) {
  if (child.parentTaskId !== parent.id || child.architectureParentTaskId !== parent.id) {
    throw new Error(`Architecture child ${child.id} must be parent-linked to ${parent.id}.`);
  }
  if (!child.architectureRequired || child.architectureStatus !== "pending") {
    throw new Error(
      `Architecture child ${child.id} must be staged with architectureApproved and remain pending until parent completion.`,
    );
  }
  if (!["idea", "architecture_pending"].includes(child.status)) {
    throw new Error(`Architecture child ${child.id} is already beyond the pre-builder architecture gate.`);
  }
  const missing = missingArchitectureChildContractFields(child);
  if (missing.length) {
    throw new Error(`Architecture child ${child.id} is missing required task contract fields: ${missing.join(", ")}.`);
  }
}

function assertArchitectureDependencyGraph(state, parent, childTasks) {
  const childIds = new Set(childTasks.map((child) => child.id));
  const byId = new Map(childTasks.map((child) => [child.id, child]));
  for (const child of childTasks) {
    for (const dependencyId of child.dependsOnTaskIds || []) {
      if (dependencyId === parent.id) {
        throw new Error(`Architecture child ${child.id} cannot depend on its architecture parent.`);
      }
      const dependency = findTask(state, dependencyId);
      if (!dependency) throw new Error(`Unknown dependency task: ${dependencyId}`);
      if (dependency.projectId !== parent.projectId) {
        throw new Error(`Architecture child ${child.id} depends on a task from another project.`);
      }
    }
  }

  const visiting = new Set();
  const visited = new Set();
  function visit(taskId) {
    if (visiting.has(taskId)) {
      throw new Error("Architecture child dependency graph contains a cycle.");
    }
    if (visited.has(taskId)) return;
    visiting.add(taskId);
    const child = byId.get(taskId);
    for (const dependencyId of child?.dependsOnTaskIds || []) {
      if (childIds.has(dependencyId)) visit(dependencyId);
    }
    visiting.delete(taskId);
    visited.add(taskId);
  }
  for (const child of childTasks) visit(child.id);
}

function completedArchitectureGraphIsValid(state, parent) {
  const decisionTaskIds = parent.architectureDecisionTaskIds || [];
  if (!decisionTaskIds.length || new Set(decisionTaskIds).size !== decisionTaskIds.length) return false;
  const childTasks = decisionTaskIds.map((id) => findTask(state, id));
  if (childTasks.some((child) => (
    !child
    || child.projectId !== parent.projectId
    || child.parentTaskId !== parent.id
    || child.architectureParentTaskId !== parent.id
    || !child.architectureRequired
    || child.architectureStatus !== "inherited"
    || missingArchitectureChildContractFields(child).length
  ))) return false;

  const governedChildIds = (state.tasks || [])
    .filter((child) => child.architectureParentTaskId === parent.id)
    .map((child) => child.id)
    .sort();
  const recordedChildIds = [...decisionTaskIds].sort();
  if (
    governedChildIds.length !== recordedChildIds.length
    || governedChildIds.some((id, index) => id !== recordedChildIds[index])
  ) return false;

  try {
    assertArchitectureDependencyGraph(state, parent, childTasks);
  } catch {
    return false;
  }
  return true;
}

export function completeArchitectureInState(state, taskId, input = {}) {
  const task = findTask(state, taskId);
  if (!task) throw new Error(`Unknown task: ${taskId}`);
  const summary = String(input.body || input.summary || "").trim();
  if (summary.length < 120) {
    throw new Error("Architecture completion requires a substantive summary of at least 120 characters.");
  }
  const decisionTaskIds = normalizeList(
    input.taskIds || input.decisionTaskIds || input.architectureDecisionTaskIds,
  );
  if (!decisionTaskIds.length) {
    throw new Error("Architecture completion requires at least one dependency-linked implementation child task.");
  }
  const childTasks = decisionTaskIds.map((id) => {
    const child = findTask(state, id);
    if (!child) throw new Error(`Unknown architecture child task: ${id}`);
    if (child.projectId !== task.projectId) {
      throw new Error(`Architecture child ${id} belongs to another project.`);
    }
    if (child.id === task.id) throw new Error("An architecture task cannot be its own implementation child.");
    assertArchitectureChildContract(task, child);
    return child;
  });
  const governedChildIds = state.tasks
    .filter((child) => child.architectureParentTaskId === task.id)
    .map((child) => child.id)
    .sort();
  const recordedChildIds = [...decisionTaskIds].sort();
  if (
    governedChildIds.length !== recordedChildIds.length
    || governedChildIds.some((id, index) => id !== recordedChildIds[index])
  ) {
    throw new Error("Architecture completion must record every staged child task in the governed implementation graph.");
  }
  assertArchitectureDependencyGraph(state, task, childTasks);

  const now = new Date().toISOString();
  const author = String(input.author || "StudioOps Systems Architect").trim();
  task.architectureRequired = true;
  task.architectureStatus = "completed";
  task.architectureSummary = summary;
  task.architectureDecisionTaskIds = decisionTaskIds;
  task.architectureCompletedAt = now;
  task.architectureCompletedBy = author;
  task.assignedAgentRole = "";
  applyStoreLifecycleTransition(state, task, "architecture_ready", {
    action: "record_architecture_completion",
    now,
  });

  for (const child of childTasks) {
    child.architectureStatus = "inherited";
    applyStoreLifecycleTransition(state, child, "ready", {
      action: "release_architecture_children",
      now,
    });
  }

  state.comments = state.comments || [];
  state.comments.push({
    id: nextId(state.comments, "comment"),
    taskId: task.id,
    author,
    body: `Architecture decision recorded.\n\n${summary}\n\nImplementation tasks: ${decisionTaskIds.join(", ")}`,
    createdAt: now,
  });
  state.events = state.events || [];
  state.events.push({
    id: nextId(state.events, "event"),
    type: "architecture_completed",
    projectId: task.projectId,
    taskId: task.id,
    message: `${task.title}: architecture completed with ${decisionTaskIds.length} implementation task(s)`,
    createdAt: now,
  });
  return task;
}

export async function completeArchitecture(taskId, input = {}) {
  return mutateState(async (state) => completeArchitectureInState(state, taskId, input), {
    operationName: "task.complete_architecture",
  });
}

function qaDecisionSubject(candidate, input = {}) {
  assertCandidateEnvelope(candidate);
  const outcome = String(input.outcome || input.decision || "").trim().toLowerCase();
  if (!["passed", "failed"].includes(outcome)) throw new Error("QA decision outcome must be passed or failed.");
  const candidateId = String(input.candidateId || "").trim();
  const manifestDigest = String(input.manifestDigest || "").trim();
  const integrationSha = normalizeGitSha(input.integrationSha, "QA integration SHA");
  if (candidateId !== candidate.id) throw new Error("QA decision candidate ID does not match.");
  if (manifestDigest !== candidate.manifestDigest) throw new Error("QA decision manifest digest does not match.");
  if (integrationSha !== candidate.manifest.integration.sha) throw new Error("QA decision integration SHA does not match.");
  if (candidate.invalidation || candidate.status === "invalidated") throw new Error("Invalidated candidate cannot receive a QA decision.");
  if (candidate.status === "frozen") {
    return { candidateId, manifestDigest, integrationSha, mode: "decision" };
  }
  const revocable = outcome === "failed" && ["qa_passed", "release_candidate_ready"].includes(candidate.status);
  if (!revocable) throw new Error(`Candidate must be frozen for QA. Current status: ${candidate.status}`);
  const sourceTaskIds = candidate.manifest.sources.map((source) => source.taskId).sort();
  const recordedTaskIds = [...(candidate.qaDecision?.taskIds || [])].sort();
  if (
    candidate.qaDecision?.outcome !== "passed"
    || candidate.qaDecision.candidateId !== candidate.id
    || candidate.qaDecision.manifestDigest !== candidate.manifestDigest
    || candidate.qaDecision.integrationSha !== candidate.manifest.integration.sha
    || candidate.qaDecision.ownerQaPacketDigest !== candidate.qaPacket?.packetDigest
    || candidate.qaDecision.ownerQaPacketDigest !== String(input.ownerQaPacketDigest || "").trim()
    || JSON.stringify(recordedTaskIds) !== JSON.stringify(sourceTaskIds)
    || candidate.promotionMerge
  ) {
    throw new Error("Only an exact unmerged QA approval can be revoked.");
  }
  return { candidateId, manifestDigest, integrationSha, mode: "revocation" };
}

function applyTaskQaOutcome(state, task, project, outcome, input, now) {
  if (!["qa_review", "approved_for_main"].includes(task.status)) {
    throw new Error(`Task must be in qa_review before QA can be marked passed or failed. Current status: ${task.status}`);
  }
  if (outcome === "passed" && task.integrationStatus && task.integrationStatus !== "ready") {
    throw new Error(`Task QA integration is not ready yet: ${task.integrationStatus}`);
  }

  const author = String(input.author || "Owner QA").trim();
  const notes = String(input.notes || input.body || "").trim();
  task.qaDecision = {
    outcome,
    candidateId: input.candidateId,
    manifestDigest: input.manifestDigest,
    integrationSha: input.integrationSha,
    ownerQaPacketDigest: input.ownerQaPacketDigest,
    repositoryVerifiedAt: input.repositoryVerifiedAt || "",
    author,
    notes,
    decidedAt: now,
  };

  if (outcome === "passed") {
    setTaskWorkflowState(state, task, {
      status: "approved_for_main",
      assignedAgentRole: "promotion-worker",
      reviewerThreadId: "",
      promotionStatus: "queued",
      promotionTargetBranch: project.defaultBranch || "main",
      promotionUpdatedAt: now,
    }, now, {
      action: "pass_qa",
      actorContext: { actorId: author, actorType: "owner", role: "owner", trusted: true },
      evidence: { candidateId: input.candidateId, manifestDigest: input.manifestDigest },
    });
    addAutomationComment(
      state,
      task,
      `Local QA passed. This task is approved for promotion to ${project.defaultBranch || "main"}.${notes ? `\n\n${notes}` : ""}`,
      now,
      author,
    );
    state.events.push({
      id: nextId(state.events, "event"),
      type: "qa_passed",
      projectId: task.projectId,
      taskId: task.id,
      message: `${task.title} passed local QA and is approved for main promotion.`,
      createdAt: now,
    });
    return task;
  }

  setTaskWorkflowState(state, task, {
    status: "needs_changes",
    assignedAgentRole: "builder",
    reviewerThreadId: "",
    promotionStatus: "",
    promotionUpdatedAt: now,
  }, now, {
    action: "fail_qa",
    actorContext: { actorId: author, actorType: "owner", role: "owner", trusted: true },
    evidence: { candidateId: input.candidateId, manifestDigest: input.manifestDigest },
  });
  addAutomationComment(
    state,
    task,
    `Local QA failed. Returning this task to the builder.${notes ? `\n\n${notes}` : ""}`,
    now,
    author,
  );
  state.events.push({
    id: nextId(state.events, "event"),
    type: "qa_failed",
    projectId: task.projectId,
    taskId: task.id,
    message: `${task.title} failed local QA and was returned for changes.`,
    createdAt: now,
  });
  return task;
}

function resolveCandidateOwnerQaNotificationsInState(state, candidate, now, reason = "qa_authority_changed") {
  for (const item of state.notificationOutbox || []) {
    if (
      !["owner_qa", "release_candidate"].includes(item.kind)
      || item.candidateId !== candidate.id
      || item.manifestDigest !== candidate.manifestDigest
      || item.status === "acknowledged"
    ) continue;
    item.status = "acknowledged";
    item.acknowledgedAt = now;
    item.acknowledgedBy = "qa_authority_reconciliation";
    item.resolutionReason = reason;
    item.resolvedAt = now;
    item.updatedAt = now;
    delete item.claimToken;
    delete item.claimExpiresAt;
    delete item.retryNotBefore;
  }
}

function invalidateCandidateQaAuthorityInState(state, candidate, tasks, input, subject, now, options = {}) {
  const author = String(input.author || "Owner QA").trim();
  const notes = String(input.notes || input.body || "").trim();
  const action = options.action || "revoke_qa";
  const outcome = options.outcome || "revoked";
  const actorContext = options.actorContext
    || { actorId: author, actorType: "owner", role: "owner", trusted: true };
  const summary = options.summary || "Local QA approval revoked. Returning this task to the builder.";
  const promotionSettlement = input.promotionSettlement ? {
    status: String(input.promotionSettlement.status || ""),
    prUrl: String(input.promotionSettlement.prUrl || candidate.promotion?.prUrl || ""),
    observedAt: Number.isFinite(Date.parse(input.promotionSettlement.observedAt || ""))
      ? new Date(input.promotionSettlement.observedAt).toISOString()
      : now,
    mergeCommit: String(input.promotionSettlement.mergeCommit || ""),
    mergedAt: String(input.promotionSettlement.mergedAt || ""),
  } : null;
  // Revoking obsolete release authority must not reopen independently terminalized work.
  const terminalTasks = tasks.filter((task) => TASK_TERMINAL_STATUSES.has(task.status));
  const planned = tasks.filter((task) => !TASK_TERMINAL_STATUSES.has(task.status)).map((task) => {
    const evidence = lifecycleEvidenceForTask(state, task, "needs_changes", {
      candidateId: subject.candidateId,
      manifestDigest: subject.manifestDigest,
    });
    return {
      task,
      result: evaluateLifecycleTransition({
        action,
        taskId: task.id,
        expectedStateVersion: positiveStateVersion(task.stateVersion),
        actorContext,
        evidence,
      }, task, {
        candidates: state.candidates || [],
        now,
      }),
    };
  });

  const applied = planned.map(({ task, result }) => {
    Object.assign(task, result.task, {
      assignedAgentRole: "builder",
      reviewerThreadId: "",
      promotionStatus: "",
      promotionUpdatedAt: now,
    });
    const invalidationIds = lifecycleInvalidationIds(state, task, result.decision, {
      ...(["absent", "closed"].includes(input.promotionSettlement?.status) ? {
        releaseCandidateRevocationCapability: RELEASE_CANDIDATE_REVOCATION_SETTLED,
        releaseCandidateId: candidate.id,
      } : {}),
    });
    appendLifecycleAuditEvent(state, task, result.decision, invalidationIds);
    addAutomationComment(
      state,
      task,
      `${summary}${notes ? `\n\n${notes}` : ""}`,
      now,
      author,
    );
    state.events.push({
      id: nextId(state.events, "event"),
      type: options.taskEventType || "qa_approval_revoked",
      projectId: task.projectId,
      taskId: task.id,
      message: `${task.title}: ${options.eventMessage || `owner revoked QA approval for ${candidate.id}`}.`,
      ...(promotionSettlement ? { promotionSettlement } : {}),
      createdAt: now,
    });
    return task;
  });
  const bundle = (state.qaBundles || []).find((item) => item.id === candidate.qaBundleId);
  if (!candidate.invalidation) {
    invalidateCandidate(candidate, {
      reason: `QA authority was revoked after the exact release candidate settled as ${promotionSettlement?.status || "not promoted"}.`,
      expected: candidate.manifestDigest,
      observed: outcome,
      invalidatedAt: now,
    });
  }
  if (bundle) {
    bundle.status = "invalidated";
    bundle.updatedAt = now;
  }
  for (const task of terminalTasks) {
    addAutomationComment(
      state,
      task,
      `Local QA authority was revoked for obsolete candidate ${candidate.id}. The terminal task and its merge evidence were preserved.${notes ? `\n\n${notes}` : ""}`,
      now,
      author,
    );
    state.events.push({
      id: nextId(state.events, "event"),
      type: options.taskEventType || "qa_approval_revoked",
      projectId: task.projectId,
      taskId: task.id,
      message: `${task.title}: obsolete QA authority for ${candidate.id} was revoked without reopening the terminal task.`,
      ...(promotionSettlement ? { promotionSettlement } : {}),
      createdAt: now,
    });
  }
  applied.push(...terminalTasks);
  state.events.push({
    id: nextId(state.events, "event"),
    type: options.candidateEventType || "candidate_qa_approval_revoked",
    projectId: candidate.projectId,
    message: `${candidate.id}: ${options.candidateEventMessage || `QA authority invalidated atomically for ${applied.length} task(s)`} at ${subject.integrationSha}.`,
    ...(promotionSettlement ? { promotionSettlement } : {}),
    createdAt: now,
  });
  resolveCandidateOwnerQaNotificationsInState(state, candidate, now, outcome);
  return {
    candidate,
    bundle,
    outcome,
    decisions: applied.map((task) => ({ task, outcome })),
  };
}

function recordCandidateQaDecisionInState(state, candidate, input = {}) {
  const outcome = String(input.outcome || input.decision || "").trim().toLowerCase();
  if (!["passed", "failed"].includes(outcome)) throw new Error("QA decision outcome must be passed or failed.");
  const subject = qaDecisionSubject(candidate, input);
  const sourceTaskIds = candidate.manifest.sources.map((source) => source.taskId).sort();
  const selectedTaskIds = normalizeList(input.taskIds || input.tasks).sort();
  if (selectedTaskIds.length && JSON.stringify(selectedTaskIds) !== JSON.stringify(sourceTaskIds)) {
    throw new Error("Candidate QA decisions are atomic and must include every manifest task.");
  }
  const project = findProject(state, candidate.projectId);
  if (!project) throw new Error(`Candidate has missing project: ${candidate.projectId}`);
  const now = new Date().toISOString();
  const tasks = sourceTaskIds.map((taskId) => {
    const task = state.tasks.find((item) => (
      item.id === taskId
      && item.projectId === candidate.projectId
      && item.candidateId === candidate.id
    ));
    if (!task) throw new Error(`Candidate task ${taskId} is missing or linked to another candidate.`);
    return task;
  });
  if (subject.mode === "revocation") {
    return invalidateCandidateQaAuthorityInState(state, candidate, tasks, input, subject, now);
  }
  const applied = tasks.map((task) => applyTaskQaOutcome(state, task, project, outcome, {
    ...input,
    candidateId: subject.candidateId,
    manifestDigest: subject.manifestDigest,
    integrationSha: subject.integrationSha,
  }, now));
  candidate.status = outcome === "passed" ? "qa_passed" : "qa_failed";
  candidate.qaDecision = {
    outcome,
    candidateId: subject.candidateId,
    manifestDigest: subject.manifestDigest,
    integrationSha: subject.integrationSha,
    ownerQaPacketDigest: input.ownerQaPacketDigest,
    taskIds: sourceTaskIds,
    repositoryVerifiedAt: input.repositoryVerifiedAt || "",
    author: String(input.author || "Owner QA").trim(),
    notes: String(input.notes || input.body || "").trim(),
    decidedAt: now,
  };
  candidate.updatedAt = now;
  resolveCandidateOwnerQaNotificationsInState(state, candidate, now, `qa_${outcome}`);
  const bundle = (state.qaBundles || []).find((item) => item.id === candidate.qaBundleId);
  if (bundle) {
    bundle.status = outcome;
    bundle.qaDecision = candidate.qaDecision;
    bundle.updatedAt = now;
  }
  state.events.push({
    id: nextId(state.events, "event"),
    type: `candidate_qa_${outcome}`,
    projectId: candidate.projectId,
    message: `${candidate.id}: ${applied.length} task(s) marked ${outcome} at ${subject.integrationSha}.`,
    createdAt: now,
  });
  return { candidate, bundle, outcome, decisions: applied.map((task) => ({ task, outcome })) };
}

export function createQaDecisionTestDependencies(input = {}) {
  const testAuthority = requireQaDecisionTestAuthority();
  const guarded = (run, transform = (value) => value) => async (...args) => {
    assertCurrentIsolatedTestAuthority(testAuthority);
    const result = await run(...args);
    assertCurrentIsolatedTestAuthority(testAuthority);
    return transform(result, ...args);
  };
  const dependencies = Object.freeze({
    ...(typeof input.verifyCandidateRepositoryState === "function"
      ? {
          verifyCandidateRepositoryState: guarded(
            input.verifyCandidateRepositoryState,
            (result, project, candidate) => createCandidateRepositoryTestVerificationObservation(
              project,
              candidate,
              result,
            ),
          ),
        }
      : {}),
    ...(typeof input.prepareGitHubAppAuth === "function"
      ? { prepareGitHubAppAuth: guarded(input.prepareGitHubAppAuth) }
      : {}),
    ...(typeof input.cleanupGitHubAppAuth === "function"
      ? { cleanupGitHubAppAuth: guarded(input.cleanupGitHubAppAuth) }
      : {}),
    ...(typeof input.loadConfig === "function" ? { loadConfig: guarded(input.loadConfig) } : {}),
    ...(typeof input.settleReleaseCandidatePullRequestForRevocation === "function"
      ? {
          settleReleaseCandidatePullRequestForRevocation: guarded(
            input.settleReleaseCandidatePullRequestForRevocation,
            (result, project, candidate) => createQaRevocationTestObservation(
              candidate,
              result,
            ),
          ),
        }
      : {}),
  });
  return registerIsolatedTestAdapter(
    testAuthority,
    "qa-decision-dependencies",
    () => dependencies,
  );
}

function qaDecisionDependencies(adapter) {
  if (!adapter) {
    return {
      verifyCandidateRepositoryState,
      prepareGitHubAppAuth,
      cleanupGitHubAppAuth,
      loadConfig,
      settleReleaseCandidatePullRequestForRevocation,
    };
  }
  const resolve = isolatedTestAdapterRun(adapter, "qa-decision-dependencies");
  const dependencies = resolve ? resolve() : null;
  if (!dependencies) {
    throw new Error("QA-decision test dependencies were rejected outside their isolated capability.");
  }
  return {
    verifyCandidateRepositoryState: dependencies.verifyCandidateRepositoryState || verifyCandidateRepositoryState,
    prepareGitHubAppAuth: dependencies.prepareGitHubAppAuth || prepareGitHubAppAuth,
    cleanupGitHubAppAuth: dependencies.cleanupGitHubAppAuth || cleanupGitHubAppAuth,
    loadConfig: dependencies.loadConfig || loadConfig,
    settleReleaseCandidatePullRequestForRevocation: dependencies.settleReleaseCandidatePullRequestForRevocation
      || settleReleaseCandidatePullRequestForRevocation,
  };
}

function qaDecisionAuthorityBinding(state, candidate, selector) {
  const project = findProject(state, candidate.projectId);
  if (!project) throw new Error(`Candidate has missing project: ${candidate.projectId}`);
  const sourceTasks = candidate.manifest.sources
    .map((source) => {
      const task = state.tasks.find((item) => item.id === source.taskId);
      if (!task) throw new Error(`Candidate task ${source.taskId} is missing.`);
      return {
        definition: Object.fromEntries(
          OWNER_QA_TASK_DEFINITION_FIELDS.map((field) => [field, structuredClone(task[field] ?? null)]),
        ),
        id: task.id,
        projectId: task.projectId,
        title: task.title || "",
        description: task.description || "",
        userStory: task.userStory || "",
        expectedOutcome: task.expectedOutcome || "",
        acceptanceCriteria: task.acceptanceCriteria || [],
        affectedSurfaces: task.affectedSurfaces || [],
        workAreas: task.workAreas || [],
        validationPlan: task.validationPlan || [],
        riskClassification: task.riskClassification || "",
        privacyNotes: task.privacyNotes || "",
        securityNotes: task.securityNotes || "",
        verificationEvidence: task.verificationEvidence || null,
        updatedAt: task.updatedAt || "",
        candidateId: task.candidateId || "",
        qaBundleId: task.qaBundleId || "",
        status: task.status,
        stateVersion: Number(task.stateVersion || 0),
        integrationStatus: task.integrationStatus || "",
        integrationCommit: task.integrationCommit || "",
        candidateManifestDigest: task.candidateManifestDigest || "",
      };
    })
    .sort((left, right) => left.id.localeCompare(right.id));
  const bundle = (state.qaBundles || []).find((item) => item.id === candidate.qaBundleId);
  const selectedTask = selector.kind === "task"
    ? state.tasks.find((item) => item.id === selector.id)
    : null;
  const selectedBundle = selector.kind === "bundle"
    ? state.qaBundles.find((item) => item.id === selector.id)
    : null;
  return {
    selector,
    project: {
      definition: Object.fromEntries(
        OWNER_QA_PROJECT_DEFINITION_FIELDS.map((field) => [field, structuredClone(project[field] ?? null)]),
      ),
      id: project.id,
      updatedAt: project.updatedAt || "",
      repoPath: project.repoPath || "",
      repoUrl: project.repoUrl || "",
      workflowMode: project.workflowMode || "",
      defaultBranch: project.defaultBranch || "",
      validationCommands: project.validationCommands || [],
      standards: project.standards || [],
      safetyRules: project.safetyRules || [],
      reviewPipeline: project.reviewPipeline || [],
      reviewPolicy: project.reviewPolicy || {},
      qaIntegration: project.qaIntegration || {},
      localQaPreview: project.localQaPreview || null,
      techOps: project.techOps || null,
    },
    candidate: {
      id: candidate.id,
      projectId: candidate.projectId,
      qaBundleId: candidate.qaBundleId || "",
      manifestDigest: candidate.manifestDigest,
      integrationSha: candidate.manifest.integration.sha,
      status: candidate.status,
      updatedAt: candidate.updatedAt || "",
      invalidated: Boolean(candidate.invalidation),
    },
    sourceTasks,
    candidateBundle: bundle ? {
      id: bundle.id,
      candidateId: bundle.candidateId || "",
      manifestDigest: bundle.manifestDigest || "",
      integrationCommit: bundle.integrationCommit || "",
      status: bundle.status || "",
      updatedAt: bundle.updatedAt || "",
    } : null,
    selectedTask: selectedTask ? {
      id: selectedTask.id,
      candidateId: selectedTask.candidateId || "",
      stateVersion: Number(selectedTask.stateVersion || 0),
    } : null,
    selectedBundle: selectedBundle ? {
      id: selectedBundle.id,
      candidateId: selectedBundle.candidateId || "",
      manifestDigest: selectedBundle.manifestDigest || "",
      integrationCommit: selectedBundle.integrationCommit || "",
      status: selectedBundle.status || "",
      updatedAt: selectedBundle.updatedAt || "",
    } : null,
  };
}

export function qaDecisionCoordinatesForState(state) {
  const coordinates = { tasks: {}, bundles: {} };
  for (const candidate of state.candidates || []) {
    try {
      assertCandidateEnvelope(candidate);
      if (
        candidate.invalidation
        || candidate.qaRevocationIntent
        || !["frozen", "qa_passed", "release_candidate_ready"].includes(candidate.status)
      ) continue;
      const bundle = (state.qaBundles || []).find((item) => item.id === candidate.qaBundleId);
      const linkageOptions = {
        allowTerminalRevocation: candidate.status === "release_candidate_ready",
      };
      if (candidate.manifest.sources.length === 1) {
        const taskId = candidate.manifest.sources[0].taskId;
        assertQaDecisionLinkage(state, candidate, { kind: "task", id: taskId }, linkageOptions);
      }
      if (candidate.qaBundleId) {
        assertQaDecisionLinkage(state, candidate, { kind: "bundle", id: candidate.qaBundleId }, linkageOptions);
      }
      const packet = assertCurrentOwnerQaPacket(state, candidate, bundle);
      if (candidate.manifest.sources.length === 1) {
        coordinates.tasks[candidate.manifest.sources[0].taskId] = packet.packetDigest;
      }
      if (candidate.qaBundleId) coordinates.bundles[candidate.qaBundleId] = packet.packetDigest;
    } catch {
      // Corrupt candidates deliberately receive no actionable owner coordinate.
    }
  }
  return coordinates;
}

function assertQaDecisionLinkage(state, candidate, selector, options = {}) {
  const sourceTaskIds = candidate.manifest.sources.map((source) => source.taskId).sort();
  const bundle = (state.qaBundles || []).find((item) => item.id === candidate.qaBundleId);
  if (!bundle) throw new Error("QA candidate has no exact bundle linkage.");
  const bundleTaskIds = (bundle.tasks || []).map((item) => String(item?.id || item?.taskId || item)).sort();
  if (
    bundle.candidateId !== candidate.id
    || bundle.projectId !== candidate.projectId
    || bundle.manifestDigest !== candidate.manifestDigest
    || bundle.integrationCommit !== candidate.manifest.integration.sha
    || bundle.previewUrl !== candidate.manifest.preview.url
    || JSON.stringify(bundleTaskIds) !== JSON.stringify(sourceTaskIds)
  ) {
    throw new Error("QA bundle does not match the immutable candidate authority.");
  }
  if (selector.kind === "bundle" && selector.id !== bundle.id) {
    throw new Error("QA bundle selector does not match the immutable candidate.");
  }
  if (selector.kind === "task" && (sourceTaskIds.length !== 1 || sourceTaskIds[0] !== selector.id)) {
    throw new Error("QA task selector does not match the immutable candidate source.");
  }
  const allowedTaskStatuses = candidate.status === "frozen"
    ? new Set(["qa_review"])
    : candidate.status === "qa_passed"
      ? new Set(["approved_for_main", "promotion_blocked"])
      : new Set(["user_review", "promotion_blocked"]);
  const expectedBundleStatuses = candidate.status === "frozen"
    ? new Set(["ready", "partially_reviewed"])
    : candidate.status === "qa_passed"
      ? new Set(["passed"])
      : new Set(["release_candidate_ready"]);
  const allowedTaskRoles = candidate.status === "frozen"
    ? new Map([["qa_review", new Set(["owner"])]])
    : candidate.status === "qa_passed"
      ? new Map([
          ["approved_for_main", new Set(["promotion-worker"])],
          ["promotion_blocked", new Set(["owner", "promotion-worker"])],
        ])
      : new Map([
          ["user_review", new Set(["owner"])],
          ["promotion_blocked", new Set(["owner", "promotion-worker"])],
        ]);
  if (!expectedBundleStatuses.has(bundle.status)) {
    throw new Error("QA bundle status does not match the immutable candidate lifecycle.");
  }
  for (const taskId of sourceTaskIds) {
    const task = state.tasks.find((item) => item.id === taskId);
    const source = candidate.manifest.sources.find((item) => item.taskId === taskId);
    const exactTerminalRevocation = Boolean(
      options.allowTerminalRevocation
      && TASK_TERMINAL_STATUSES.has(task?.status)
      && task?.projectId === candidate.projectId
      && task?.candidateId === candidate.id
      && task?.qaBundleId === bundle.id
      && task?.candidateManifestDigest === candidate.manifestDigest
      && task?.integrationCommit === candidate.manifest.integration.sha
      && task?.reviewSubjectSha === source?.headSha
      && Number(task?.reviewSubjectCycle || task?.reviewCycle || 0) === Number(source?.candidateCycle || 0)
    );
    if (exactTerminalRevocation) continue;
    if (
      !task
      || task.projectId !== candidate.projectId
      || task.candidateId !== candidate.id
      || task.qaBundleId !== bundle.id
      || task.candidateManifestDigest !== candidate.manifestDigest
      || task.integrationCommit !== candidate.manifest.integration.sha
      || !allowedTaskStatuses.has(task.status)
      || !allowedTaskRoles.get(task.status)?.has(task.assignedAgentRole)
    ) {
      throw new Error(`QA task ${taskId} does not match the immutable candidate authority.`);
    }
  }
}

function qaDecisionSnapshot(state, selector, input) {
  let candidate;
  if (selector.kind === "task") {
    const task = state.tasks.find((item) => item.id === selector.id);
    if (!task) throw new Error(`Unknown task: ${selector.id}`);
    candidate = (state.candidates || []).find((item) => item.id === task.candidateId);
    if (!candidate) throw new Error(`Task ${selector.id} has no immutable candidate.`);
    if (candidate.manifest.sources.length !== 1) {
      throw new Error("Use the candidate or QA bundle decision endpoint for a multi-task candidate.");
    }
  } else {
    const bundle = (state.qaBundles || []).find((item) => item.id === selector.id);
    if (!bundle) throw new Error(`Unknown QA bundle: ${selector.id}`);
    if (!bundle.candidateId) throw new Error(`QA bundle ${selector.id} is legacy and has no immutable candidate.`);
    candidate = (state.candidates || []).find((item) => item.id === bundle.candidateId);
    if (!candidate || candidate.qaBundleId !== bundle.id) {
      throw new Error(`QA bundle ${selector.id} has an invalid candidate link.`);
    }
  }
  let boundInput = { ...input };
  const outcome = String(boundInput.outcome || boundInput.decision || "").trim().toLowerCase();
  if (!["passed", "failed"].includes(outcome)) throw new Error("QA decision outcome must be passed or failed.");
  qaDecisionSubject(candidate, boundInput);
  assertQaDecisionLinkage(state, candidate, selector, {
    allowTerminalRevocation: outcome === "failed" && candidate.status === "release_candidate_ready",
  });
  const project = findProject(state, candidate.projectId);
  if (!project) throw new Error(`Candidate has missing project: ${candidate.projectId}`);
  const bundle = (state.qaBundles || []).find((item) => item.id === candidate.qaBundleId);
  const packet = assertCurrentOwnerQaPacket(state, candidate, bundle);
  const binding = qaDecisionAuthorityBinding(state, candidate, selector);
  const ownerQaPacketDigest = String(boundInput.ownerQaPacketDigest || "").trim();
  if (ownerQaPacketDigest !== packet.packetDigest) {
    throw new Error("Owner QA packet digest does not match the current candidate authority; refresh and retry.");
  }
  boundInput = { ...boundInput, ownerQaPacketDigest: packet.packetDigest };
  return {
    selector,
    boundInput,
    binding,
    ownerQaPacketDigest: packet.packetDigest,
    project: structuredClone(project),
    candidate: structuredClone(candidate),
  };
}

function assertQaDecisionSnapshotCurrent(state, snapshot) {
  const candidate = (state.candidates || []).find((item) => item.id === snapshot.candidate.id);
  if (!candidate) throw new Error("QA candidate authority changed during repository verification; refresh and retry.");
  const current = qaDecisionAuthorityBinding(state, candidate, snapshot.selector);
  if (!isDeepStrictEqual(current, snapshot.binding)) {
    throw new Error("QA candidate authority changed during repository verification; refresh and retry.");
  }
  qaDecisionSubject(candidate, snapshot.boundInput);
  const outcome = String(snapshot.boundInput.outcome || snapshot.boundInput.decision || "").trim().toLowerCase();
  assertQaDecisionLinkage(state, candidate, snapshot.selector, {
    allowTerminalRevocation: outcome === "failed" && candidate.status === "release_candidate_ready",
  });
  const bundle = (state.qaBundles || []).find((item) => item.id === candidate.qaBundleId);
  const packet = assertCurrentOwnerQaPacket(state, candidate, bundle);
  if (packet.packetDigest !== snapshot.ownerQaPacketDigest) {
    throw new Error("Owner QA packet changed during repository verification; refresh and retry.");
  }
  return candidate;
}

async function persistQaRevocationIntent(snapshot) {
  return mutateQaRevocationIntentState(snapshot.candidate.id, snapshot.boundInput, (state, intent) => {
    const candidate = (state.candidates || []).find((item) => item.id === snapshot.candidate.id);
    if (!candidate) throw new Error(`Unknown QA revocation candidate: ${snapshot.candidate.id}`);
    const duplicate = (state.events || []).some((event) => (
      event.type === "candidate_qa_revocation_requested"
      && event.projectId === candidate.projectId
      && event.qaRevocationRequestId === intent.requestId
    ));
    if (duplicate) return structuredClone(intent);
    state.events = state.events || [];
    state.events.push({
      id: nextId(state.events, "event"),
      type: "candidate_qa_revocation_requested",
      projectId: candidate.projectId,
      message: `${candidate.id}: durable QA revocation requested before settling ${candidate.promotion?.prUrl || "the release pull request"}.`,
      qaRevocationRequestId: intent.requestId,
      createdAt: intent.requestedAt,
    });
    return structuredClone(intent);
  }, { operationName: "qa.persist_release_revocation_intent" });
}

async function finalizeQaRevocationSettlement(candidateId, settlement, input = {}) {
  const finalize = (state, authorizedSettlement = null) => {
    const candidate = (state.candidates || []).find((item) => item.id === candidateId);
    if (!candidate) throw new Error(`Unknown QA revocation candidate: ${candidateId}`);
    if (candidate.invalidation) {
      return { status: "already_invalidated", candidate: structuredClone(candidate) };
    }
    if (!["qa_passed", "release_candidate_ready"].includes(candidate.status)) {
      throw new Error(`QA revocation candidate is no longer QA-passed or release-candidate ready: ${candidate.status}`);
    }
    const intent = assertQaRevocationIntent(candidate, candidate.qaRevocationIntent);
    const bundle = (state.qaBundles || []).find((item) => item.id === candidate.qaBundleId);
    assertQaDecisionLinkage(state, candidate, { kind: "bundle", id: candidate.qaBundleId }, {
      allowTerminalRevocation: true,
    });
    const packet = assertCurrentOwnerQaPacket(state, candidate, bundle);
    if (packet.packetDigest !== intent.ownerQaPacketDigest) {
      throw new Error("QA revocation owner packet authority changed before local settlement.");
    }
    if (input.persisted === true && !candidate.qaRevocationSettlement) {
      throw new Error("The persisted QA revocation settlement is no longer available.");
    }
    const normalizedSettlement = candidate.qaRevocationSettlement
      || authorizedSettlement
      || normalizeQaRevocationSettlement(candidate, settlement);
    if (candidate.qaRevocationSettlement && !isDeepStrictEqual(
      candidate.qaRevocationSettlement,
      normalizeQaRevocationSettlement(candidate, settlement, {
        now: candidate.qaRevocationSettlement.observedAt,
      }),
    )) {
      throw new Error("QA revocation settlement conflicts with the durable candidate record.");
    }
    candidate.qaRevocationSettlement = normalizedSettlement;
    const now = new Date().toISOString();
    candidate.updatedAt = now;
    if (normalizedSettlement.status === "merged") {
      state.events.push({
        id: nextId(state.events, "event"),
        type: "candidate_qa_revocation_merge_observed",
        projectId: candidate.projectId,
        message: `${candidate.id}: QA revocation stopped because the exact release pull request was already merged.`,
        promotionSettlement: normalizedSettlement,
        createdAt: now,
      });
      return { status: "merged", candidate: structuredClone(candidate), settlement: normalizedSettlement };
    }
    return recordCandidateQaDecisionInState(state, candidate, {
      outcome: "failed",
      candidateId: intent.candidateId,
      manifestDigest: intent.manifestDigest,
      integrationSha: intent.integrationSha,
      ownerQaPacketDigest: intent.ownerQaPacketDigest,
      taskIds: intent.taskIds,
      author: intent.author,
      notes: intent.notes,
      promotionSettlement: normalizedSettlement,
    });
  };
  if (input.persisted === true) {
    return mutateState(finalize, { operationName: "qa.finalize_persisted_release_revocation" });
  }
  return mutateQaRevocationSettlementState(
    candidateId,
    settlement,
    finalize,
    { operationName: "qa.finalize_release_revocation" },
  );
}

function redactQaVerification(value, secrets = []) {
  const redactValue = (entry) => {
    if (typeof entry === "string") return redactSecrets(entry, secrets);
    if (Array.isArray(entry)) return entry.map(redactValue);
    if (!entry || typeof entry !== "object") return entry;
    return Object.fromEntries(Object.entries(entry).map(([key, child]) => [key, redactValue(child)]));
  };
  return redactValue(structuredClone(value));
}

async function prepareQaDecisionAuth(snapshot, dependencies, role = "qa-reviewer") {
  assertCanonicalCandidateRepositoryAuthority(snapshot.project);
  const config = await dependencies.loadConfig();
  const githubApps = config?.githubApps && typeof config.githubApps === "object"
    ? config.githubApps
    : {};
  const auth = await dependencies.prepareGitHubAppAuth({
    id: `qa-decision-${snapshot.candidate.id}`,
    role,
    workflowMode: "github",
    project: {
      id: snapshot.project.id,
      key: snapshot.project.key,
      name: snapshot.project.name,
      repoPath: snapshot.project.repoPath,
      repoUrl: snapshot.project.repoUrl,
      workflowMode: "github",
    },
  }, {
    githubAppAuth: true,
    githubAppCredentialsDir: githubApps.credentialsDir || defaultStudioOpsCredentialsRoot(),
    githubAppRoleMap: githubApps.roleMap && typeof githubApps.roleMap === "object" ? githubApps.roleMap : {},
    githubAppDefaultRole: String(githubApps.defaultRole || "builder"),
  });
  if (!auth?.token || !path.isAbsolute(String(auth.askpassPath || ""))) {
    throw new Error("Repository-scoped owner QA authentication was unavailable.");
  }
  return auth;
}

async function settleQaRevocationPromotion(snapshot, dependencies) {
  let auth = null;
  try {
    auth = await prepareQaDecisionAuth(snapshot, dependencies, "promotion-worker");
    const result = await dependencies.settleReleaseCandidatePullRequestForRevocation(
      snapshot.project,
      snapshot.candidate,
      {
        githubToken: auth.token,
        gitAuthEnv: {
          GIT_ASKPASS: auth.askpassPath,
          MISSION_CONTROL_GITHUB_TOKEN: auth.token,
          MISSION_CONTROL_GIT_USERNAME: "x-access-token",
        },
      },
    );
    if (["absent", "closed", "merged"].includes(result?.status)) return result;
    return redactQaVerification(result, githubAppAuthSecrets(auth));
  } catch (error) {
    return {
      status: "unavailable",
      reason: redactSecrets(error.message || "Release-candidate pull request could not be settled.", githubAppAuthSecrets(auth)),
    };
  } finally {
    await dependencies.cleanupGitHubAppAuth(auth);
  }
}

export async function reconcilePendingQaRevocations(input = {}, testDependencies = null) {
  const dependencies = qaDecisionDependencies(testDependencies);
  const state = await readState();
  const nowMs = Number.isFinite(Number(input.nowMs)) ? Number(input.nowMs) : Date.now();
  const projectFilters = new Set(normalizeList(input.project || input.projects));
  const taskFilters = new Set(normalizeList(input.task || input.tasks || input.taskId));
  const limit = Math.max(1, Number(input.limit || 10));
  const candidates = (state.candidates || []).filter((candidate) => {
    if (
      candidate.invalidation
      || !["qa_passed", "release_candidate_ready"].includes(candidate.status)
      || !candidate.qaRevocationIntent
      || candidate.qaRevocationSettlement?.status === "merged"
    ) return false;
    const project = findProject(state, candidate.projectId);
    if (projectFilters.size && !projectFilters.has(candidate.projectId) && !projectFilters.has(project?.key)) return false;
    if (taskFilters.size && !candidate.manifest.sources.some((source) => taskFilters.has(source.taskId))) return false;
    return true;
  }).slice(0, limit);
  const results = [];
  for (const candidate of candidates) {
    const project = findProject(state, candidate.projectId);
    try {
      assertQaRevocationIntent(candidate, candidate.qaRevocationIntent);
      const hasPersistedSettlement = Boolean(candidate.qaRevocationSettlement);
      const settlement = candidate.qaRevocationSettlement
        || await settleQaRevocationPromotion({
          project: structuredClone(project),
          candidate: structuredClone(candidate),
        }, dependencies);
      const currentClaim = state.meta?.promotionAttemptClaims?.[candidate.id];
      const activeClaim = currentClaim?.status === "active"
        && Number.isFinite(Date.parse(currentClaim.expiresAt || ""))
        && Date.parse(currentClaim.expiresAt) > nowMs;
      if (settlement?.status === "absent" && activeClaim) {
        results.push({
          candidateId: candidate.id,
          status: "pending",
          reason: `An exact promotion attempt remains leased until ${currentClaim.expiresAt}; remote absence will be rechecked after it settles.`,
        });
        continue;
      }
      if (!["absent", "closed", "merged"].includes(settlement?.status)) {
        results.push({
          candidateId: candidate.id,
          status: "pending",
          reason: settlement?.reason || "The exact release pull request is not settled yet.",
        });
        continue;
      }
      const finalized = await finalizeQaRevocationSettlement(candidate.id, settlement, {
        persisted: hasPersistedSettlement,
      });
      results.push({ candidateId: candidate.id, status: finalized.status || finalized.outcome || "completed" });
    } catch (error) {
      results.push({ candidateId: candidate.id, status: "failed", reason: String(error.message || error) });
    }
  }
  return results;
}

async function verifyQaDecisionSnapshot(snapshot, input, dependencies) {
  const verificationInput = { testGitRunner: input.testGitRunner };
  const unauthenticated = await dependencies.verifyCandidateRepositoryState(
    snapshot.project,
    snapshot.candidate,
    verificationInput,
  );
  if (unauthenticated.ok || unauthenticated.status === "drift") return unauthenticated;

  let auth = null;
  try {
    auth = await prepareQaDecisionAuth(snapshot, dependencies);
    const secrets = githubAppAuthSecrets(auth);
    const authenticated = await dependencies.verifyCandidateRepositoryState(
      snapshot.project,
      snapshot.candidate,
      {
        ...verificationInput,
        gitAuthEnv: {
          GIT_ASKPASS: auth.askpassPath,
          MISSION_CONTROL_GITHUB_TOKEN: auth.token,
          MISSION_CONTROL_GIT_USERNAME: "x-access-token",
        },
      },
    );
    if (authenticated?.ok === true && authenticated?.status === "verified") return authenticated;
    return redactQaVerification(authenticated, secrets);
  } catch (error) {
    const secrets = githubAppAuthSecrets(auth);
    const publicReason = redactSecrets(unauthenticated.reason || "Unauthenticated verification failed.", secrets);
    const authReason = redactSecrets(error.message || "GitHub App authentication failed.", secrets);
    return {
      ok: false,
      status: "unavailable",
      reason: `${publicReason} Repository-scoped owner QA verification also failed: ${authReason}`,
      expected: "",
      observed: "",
      observations: [],
    };
  } finally {
    await dependencies.cleanupGitHubAppAuth(auth);
  }
}

function applyQaVerificationFailureInState(state, candidate, verification) {
  const tasks = candidate.manifest.sources.map((source) => {
    const task = state.tasks.find((item) => item.id === source.taskId && item.candidateId === candidate.id);
    if (!task) throw new Error(`Candidate task ${source.taskId} is missing during repository-drift recovery.`);
    return task;
  });
  const now = new Date().toISOString();
  invalidateCandidateQaAuthorityInState(state, candidate, tasks, {
    author: "StudioOps QA Integrity",
    notes: verification.reason,
  }, {
    candidateId: candidate.id,
    manifestDigest: candidate.manifestDigest,
    integrationSha: candidate.manifest.integration.sha,
  }, now, {
    action: "request_changes",
    outcome: "repository_drift",
    actorContext: {
      actorId: "qa-repository-integrity",
      actorType: "system",
      role: "workflow-engine",
      trusted: true,
    },
    summary: "Repository drift invalidated this QA candidate. Returning it to the builder for a fresh immutable candidate.",
    taskEventType: "qa_repository_drift_recovery",
    candidateEventType: "candidate_invalidated",
    eventMessage: `repository drift invalidated ${candidate.id}`,
    candidateEventMessage: `repository drift invalidated QA authority for ${tasks.length} task(s)`,
  });
  return {
    ok: false,
    error: `Candidate integrity verification failed: ${verification.reason}`,
  };
}

async function recordQaDecisionFromSnapshot(snapshot, input, dependencies) {
  const outcome = String(snapshot.boundInput.outcome || snapshot.boundInput.decision || "").trim().toLowerCase();
  if (outcome === "failed" && ["qa_passed", "release_candidate_ready"].includes(snapshot.candidate.status)) {
    await persistQaRevocationIntent(snapshot);
    const currentState = await readState();
    const currentCandidate = (currentState.candidates || []).find((item) => item.id === snapshot.candidate.id);
    const hasPersistedSettlement = Boolean(currentCandidate?.qaRevocationSettlement);
    const promotionSettlement = currentCandidate?.qaRevocationSettlement
      || await settleQaRevocationPromotion({
        ...snapshot,
        candidate: structuredClone(currentCandidate),
      }, dependencies);
    const currentClaim = currentState.meta?.promotionAttemptClaims?.[snapshot.candidate.id];
    const activeClaim = currentClaim?.status === "active"
      && Number.isFinite(Date.parse(currentClaim.expiresAt || ""))
      && Date.parse(currentClaim.expiresAt) > Date.now();
    if (promotionSettlement?.status === "absent" && activeClaim) {
      throw new Error(`QA approval revocation is durably pending: an exact promotion attempt remains leased until ${currentClaim.expiresAt}; remote absence will be rechecked automatically.`);
    }
    if (!["absent", "closed", "merged"].includes(promotionSettlement?.status)) {
      throw new Error(`QA approval revocation is durably pending: ${promotionSettlement?.reason || "the exact release pull request was not authoritatively closed"}`);
    }
    const finalized = await finalizeQaRevocationSettlement(snapshot.candidate.id, promotionSettlement, {
      persisted: hasPersistedSettlement,
    });
    if (finalized.status === "merged") {
      throw new Error("QA approval cannot be revoked because the exact release pull request is already merged; promotion reconciliation is required.");
    }
    return finalized;
  }
  const verification = outcome === "passed"
    ? await verifyQaDecisionSnapshot(snapshot, input, dependencies)
    : null;
  if (verification && !verification.ok && verification.status !== "drift") {
    throw new Error(`Candidate integrity could not be verified: ${verification.reason}`);
  }
  const operation = await mutateCandidateQaDecisionState(snapshot.candidate.id, verification, (state) => {
    const candidate = assertQaDecisionSnapshotCurrent(state, snapshot);
    if (verification && !verification.ok) {
      return applyQaVerificationFailureInState(state, candidate, verification);
    }
    return {
      ok: true,
      result: recordCandidateQaDecisionInState(state, candidate, {
        ...snapshot.boundInput,
        repositoryVerifiedAt: verification?.verifiedAt || "",
      }),
    };
  }, { operationName: snapshot.selector.kind === "task" ? "qa.record_task_decision" : "qa.record_bundle_decision" });
  if (!operation.ok) throw new Error(operation.error);
  return operation.result;
}

export async function recordQaDecision(taskId, input = {}, testDependencies = null) {
  const dependencies = qaDecisionDependencies(testDependencies);
  const snapshot = qaDecisionSnapshot(
    await readState(),
    { kind: "task", id: taskId },
    input,
  );
  return recordQaDecisionFromSnapshot(snapshot, input, dependencies);
}

export async function recordQaBundleDecision(bundleId, input = {}, testDependencies = null) {
  const dependencies = qaDecisionDependencies(testDependencies);
  const snapshot = qaDecisionSnapshot(
    await readState(),
    { kind: "bundle", id: bundleId },
    input,
  );
  return recordQaDecisionFromSnapshot(snapshot, input, dependencies);
}

export async function addComment(taskId, body, author = "user") {
  if (typeof taskId === "string" && taskId.length <= 1024 && typeof author === "string" && author.length <= 1024
    && (typeof body === "string" || body == null)) {
    const normalizedBody = String(body || "").trim();
    if (normalizedBody.length <= 65536 && !(new Set(["Mission Control QA Integration", "StudioOps QA Integration"]).has(author)
      && /^QA integration\b/.test(normalizedBody))) {
      const recording = await recordCurrentTaskOperation({ kind: "add_comment", taskId, body: normalizedBody, author });
      if (recording.handled) return recording.value;
    }
  }
  return mutateState(async (state) => {
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    const now = new Date().toISOString();
    const comment = {
      id: nextId(state.comments, "comment"),
      taskId,
      author,
      body: String(body || "").trim(),
      createdAt: now,
    };
    if (!comment.body) throw new Error("Comment body is required.");
    state.comments.push(comment);
    state.events.push({
      id: nextId(state.events, "event"),
      type: "comment_created",
      projectId: task.projectId,
      taskId,
      message: `Comment added to ${task.title}`,
      createdAt: now,
    });
    return comment;
  }, { operationName: "task.add_comment" });
}

export function recordReviewInState(state, taskId, input = {}) {
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    const project = findProject(state, task.projectId);
    if (!project) throw new Error(`Task has missing project: ${task.projectId}`);
    const stages = reviewStagesForTask(project, task);
    const stage = findReviewStage(stages, input.stage || input.stageKey || input.role || task.status);
    if (!stage) throw new Error(`Unknown review stage: ${input.stage || input.stageKey || input.role || task.status}`);
    const outcome = String(input.outcome || "").trim();
    if (!VALID_REVIEW_OUTCOMES.has(outcome)) {
      throw new Error(`Invalid review outcome: ${outcome}`);
    }
    if (isLeadReviewStage(stage) && outcome === "skipped") {
      throw new Error("Primary lead review cannot be skipped.");
    }
    const candidateCycle = Number(input.candidateCycle || input.cycle);
    const currentCycle = currentReviewCycle(task);
    const currentCandidateCycle = currentReviewCandidateCycle(task);
    if (!Number.isSafeInteger(candidateCycle) || candidateCycle < 1) {
      throw new Error("Review candidate cycle is required.");
    }
    if (candidateCycle !== currentCandidateCycle) {
      throw new Error(`Review candidate cycle ${candidateCycle} does not match current cycle candidate ${currentCandidateCycle}.`);
    }
    const subjectSha = normalizeGitSha(input.subjectSha || input.sha, "review subject SHA");
    if (task.reviewSubjectSha && task.reviewSubjectSha !== subjectSha) {
      throw new Error(`Review subject SHA does not match the current cycle subject ${task.reviewSubjectSha}.`);
    }
    task.reviewSubjectSha = subjectSha;
    task.reviewSubjectCycle = candidateCycle;
    const stageIndex = stages.indexOf(stage);
    const earliestRequiredStage = earliestIncompleteRequiredReviewStage(state, project, task);
    const earliestRequiredIndex = stages.indexOf(earliestRequiredStage);
    if (
      earliestRequiredStage
      && stageIndex > earliestRequiredIndex
      && !cycleLimitLeadReviewApplies(state, project, task, stage, { recording: true })
    ) {
      throw new Error(
        `${earliestRequiredStage.label || earliestRequiredStage.key} must approve candidate cycle ${candidateCycle} at ${subjectSha} before ${stage.label || stage.key} can continue.`,
      );
    }
    const now = new Date().toISOString();
    const review = {
      id: nextId(state.reviews, "review"),
      taskId,
      projectId: task.projectId,
      cycle: currentReviewCycle(task),
      candidateCycle,
      subjectSha,
      stageKey: stage.key,
      status: stage.status,
      role: stage.role,
      outcome,
      author: String(input.author || stage.role || "reviewer").trim(),
      body: String(input.body || "").trim(),
      createdAt: now,
    };
    state.reviews.push(review);
    state.comments.push({
      id: nextId(state.comments, "comment"),
      taskId,
      author: review.author,
      body: `Review ${stage.label || stage.key}: ${outcome}${review.body ? `\n\n${review.body}` : ""}`,
      createdAt: now,
    });
    if (outcome === "changes_requested") {
      task.remediationHandoff = createRemediationHandoff(
        task,
        (state.reviews || [])
          .filter((item) => item.taskId === task.id)
          .filter((item) => reviewMatchesCurrentCandidate(task, item)),
        now,
      );
      const actions = routeChangesRequestedInState(state, task, project, stage, now, "StudioOps Automation", []);
      state.events.push({
        id: nextId(state.events, "event"),
        type: "review_changes_requested",
        projectId: task.projectId,
        taskId,
        message: `${stage.label || stage.key} requested changes for ${task.title}`,
        createdAt: now,
      });
      return { review, actions };
    }
    const actions = advanceTaskWorkflowInState(state, task, {
      now,
      author: "StudioOps Automation",
      reason: `${stage.key} review ${outcome}`,
    });
    state.events.push({
      id: nextId(state.events, "event"),
      type: "review_recorded",
      projectId: task.projectId,
      taskId,
      message: `${stage.label || stage.key} review recorded for ${task.title}`,
      createdAt: now,
    });
    return { review, actions };
}

export async function recordReview(taskId, input = {}) {
  return mutateState(async (state) => {
    return recordReviewInState(state, taskId, input);
  }, { operationName: "review.record" });
}

export async function automationTick(input = {}) {
  const mutate = input.state
    ? async (mutator) => mutator(input.state)
    : mutateState;
  return mutate(async (state) => {
    const nowMs = Number(input.nowMs || Date.now());
    const now = new Date(nowMs).toISOString();
    if (diskPressureIncidentIsActive(state.meta?.diskPressureIncident) && !input.ignoreDiskPressureIncident) {
      return {
        actions: [],
        paused: true,
        pauseReason: "disk_recovery_in_progress",
        incidentId: state.meta.diskPressureIncident.id,
      };
    }
    if (state.meta?.operatorPause?.active && !input.ignoreOperatorPause) {
      return {
        actions: [],
        paused: true,
        pauseReason: state.meta.operatorPause.reason || "StudioOps automation is paused by the operator.",
      };
    }
    const project = input.project || input.projectId ? findProject(state, input.project || input.projectId) : null;
    if ((input.project || input.projectId) && !project) throw new Error(`Unknown project: ${input.project || input.projectId}`);
    const parsedLimit = Number(input.limit || 10);
    const limit = Number.isFinite(parsedLimit) ? Math.max(1, parsedLimit) : 10;
    const actions = reconcileAutomationStateInState(state, {
      ...input,
      now,
      nowMs,
      project,
    });
    const candidates = state.tasks
      .filter((task) => !project || task.projectId === project.id)
      .filter((task) => !["done", "closed", "deployed", "merged", "qa_review", "approved_for_main", "promotion_blocked", "user_review", "approved"].includes(task.status))
      .sort((a, b) => String(a.updatedAt || a.createdAt || "").localeCompare(String(b.updatedAt || b.createdAt || "")));

    for (const task of candidates) {
      if (actions.length >= limit) break;
      const before = `${task.status}|${task.assignedAgentRole || ""}|${task.reviewCycle || 0}`;
      const taskActions = advanceTaskWorkflowInState(state, task, {
        now,
        author: "StudioOps Automation",
        reason: "automation tick",
      });
      const after = `${task.status}|${task.assignedAgentRole || ""}|${task.reviewCycle || 0}`;
      if (taskActions.length || before !== after) {
        actions.push(...taskActions);
      }
    }

    // Empty polling must not invalidate every other worker's state snapshot.
    // Reconciliation changes and their own events still persist normally.
    if (actions.length) {
      state.events.push({
        id: nextId(state.events, "event"),
        type: "automation_tick",
        projectId: project?.id || "",
        message: `Automation tick completed with ${actions.length} action(s).`,
        createdAt: now,
      });
    }
    return { actions };
  }, { operationName: "automation.tick", allowIdlePollSnapshot: true });
}

const ACTIVE_DISK_INCIDENT_STATES = new Set(["reclaiming", "awaiting_health", "degraded"]);

export function diskPressureIncidentIsActive(incident) {
  return Boolean(incident && ACTIVE_DISK_INCIDENT_STATES.has(incident.state));
}

function boundedDiskEvidence(value = {}) {
  const boundedNumber = (input) => Number.isFinite(Number(input)) ? Math.max(0, Number(input)) : 0;
  return {
    path: String(value.path || "").slice(0, 1024),
    availableBytes: boundedNumber(value.availableBytes),
    availablePercent: boundedNumber(value.availablePercent),
    minAvailableBytes: boundedNumber(value.minAvailableBytes),
    minAvailablePercent: boundedNumber(value.minAvailablePercent),
    pressure: value.pressure === true,
  };
}

function boundedCleanupEvidence(value = {}) {
  const reasonCounts = Object.fromEntries(Object.entries(value.selection?.excludedByReason || {})
    .slice(0, 32)
    .map(([reason, count]) => [String(reason).slice(0, 120), Math.max(0, Number(count) || 0)]));
  const reasonBytes = Object.fromEntries(Object.entries(value.selection?.excludedVerifiedBytesByReason || {})
    .slice(0, 32)
    .map(([reason, bytes]) => [String(reason).slice(0, 120), Math.max(0, Number(bytes) || 0)]));
  const unknownSizes = Object.fromEntries(Object.entries(value.selection?.excludedUnknownSizeCountByReason || {})
    .slice(0, 32)
    .map(([reason, count]) => [String(reason).slice(0, 120), Math.max(0, Number(count) || 0)]));
  return {
    attempted: value.attempted === true,
    selectedCount: Math.max(0, Number(value.selectedCount) || 0),
    skippedCount: Math.max(0, Number(value.skippedCount) || 0),
    failureCount: Math.max(0, Number(value.failureCount) || 0),
    logicalDeletedBytes: Math.max(0, Number(value.logicalDeletedBytes) || 0),
    actualAvailableByteDelta: Math.max(0, Number(value.actualAvailableByteDelta) || 0),
    excludedByReason: reasonCounts,
    excludedVerifiedBytesByReason: reasonBytes,
    excludedUnknownSizeCountByReason: unknownSizes,
    remainingShortfall: {
      pressure: value.remainingShortfall?.pressure === true,
      bytes: Math.max(0, Number(value.remainingShortfall?.bytes) || 0),
      percentPoints: Math.max(0, Number(value.remainingShortfall?.percentPoints) || 0),
    },
  };
}

function boundedRecoveryHealth(value = {}) {
  return {
    disksHealthy: value.disksHealthy === true,
    database: {
      ok: value.database?.ok === true,
      checkedAt: String(value.database?.checkedAt || "").slice(0, 64),
      reason: String(value.database?.reason || "").slice(0, 120),
      projectCount: Math.max(0, Number(value.database?.projectCount) || 0),
      taskCount: Math.max(0, Number(value.database?.taskCount) || 0),
      runCount: Math.max(0, Number(value.database?.runCount) || 0),
    },
    workers: {
      ok: value.workers?.ok === true,
      checkedAt: String(value.workers?.checkedAt || "").slice(0, 64),
      workers: (value.workers?.workers || []).slice(0, 32).map((worker) => ({
        worker: String(worker.worker || "").slice(0, 80),
        ok: worker.ok === true,
        reason: String(worker.reason || "").slice(0, 120),
        status: String(worker.status || "").slice(0, 40),
        updatedAt: String(worker.updatedAt || "").slice(0, 64),
      })),
    },
    diskRecovery: {
      recoveredWithoutCleanup: value.diskRecovery?.recoveredWithoutCleanup === true,
      sameVolume: value.diskRecovery?.sameVolume !== false,
    },
  };
}

export function openDiskPressureIncidentInState(state, input = {}) {
  const now = input.now || new Date(Number(input.nowMs || Date.now())).toISOString();
  state.meta = state.meta || {};
  state.events = state.events || [];
  const current = state.meta.diskPressureIncident;
  const observations = Math.min(1_000_000, Math.max(0, Number(current?.observationCount) || 0) + 1);
  const evidence = {
    data: boundedDiskEvidence(input.data),
    workspace: boundedDiskEvidence(input.workspace),
  };
  if (diskPressureIncidentIsActive(current)) {
    state.meta.diskPressureIncident = {
      ...current,
      state: "reclaiming",
      generation: Math.max(1, Number(current.generation) || 1) + 1,
      observationCount: observations,
      lastObservedAt: now,
      lastObservation: evidence,
    };
    return structuredClone(state.meta.diskPressureIncident);
  }
  const incident = {
    id: `disk_incident_${randomUUID()}`,
    state: "reclaiming",
    generation: 1,
    openedAt: now,
    lastObservedAt: now,
    observationCount: 1,
    affectedVolumes: evidence,
    lastObservation: evidence,
    cleanupTotals: {
      logicalDeletedBytes: 0,
      actualAvailableByteDelta: 0,
      selectedCount: 0,
      failureCount: 0,
    },
    restartedWorkers: [],
  };
  state.meta.diskPressureIncident = incident;
  state.events.push({
    id: nextId(state.events, "event"),
    type: "disk_pressure_incident_opened",
    message: "StudioOps opened a durable disk-pressure recovery incident and blocked new automation claims.",
    createdAt: now,
  });
  return structuredClone(incident);
}

export async function openDiskPressureIncident(input = {}) {
  return mutateState(async (state) => openDiskPressureIncidentInState(state, input), {
    operationName: "disk_incident.open",
  });
}

function requireDiskIncidentGeneration(state, input) {
  const incident = state.meta?.diskPressureIncident;
  if (!diskPressureIncidentIsActive(incident)) throw new Error("No active disk-pressure incident exists.");
  if (String(input.incidentId || "") !== incident.id) throw new Error("Disk incident compare-and-set ID mismatch.");
  if (Number(input.expectedGeneration) !== Number(incident.generation)) {
    throw new Error("Disk incident compare-and-set generation mismatch.");
  }
  return incident;
}

export function updateDiskPressureIncidentInState(state, input = {}) {
  const incident = requireDiskIncidentGeneration(state, input);
  const now = input.now || new Date(Number(input.nowMs || Date.now())).toISOString();
  const cleanup = boundedCleanupEvidence(input.cleanup);
  const restartedWorkers = [...new Set([
    ...(incident.restartedWorkers || []),
    ...(input.restartedWorkers || []).map((worker) => String(worker).slice(0, 80)),
  ])].slice(0, 32);
  state.meta.diskPressureIncident = {
    ...incident,
    state: ["reclaiming", "awaiting_health", "degraded"].includes(input.state)
      ? input.state
      : "awaiting_health",
    generation: Number(incident.generation) + 1,
    lastObservedAt: now,
    lastObservation: {
      data: boundedDiskEvidence(input.data),
      workspace: boundedDiskEvidence(input.workspace),
    },
    cleanup,
    cleanupTotals: {
      logicalDeletedBytes: Math.max(0, Number(incident.cleanupTotals?.logicalDeletedBytes) || 0)
        + cleanup.logicalDeletedBytes,
      actualAvailableByteDelta: Math.max(0, Number(incident.cleanupTotals?.actualAvailableByteDelta) || 0)
        + cleanup.actualAvailableByteDelta,
      selectedCount: Math.max(0, Number(incident.cleanupTotals?.selectedCount) || 0) + cleanup.selectedCount,
      failureCount: Math.max(0, Number(incident.cleanupTotals?.failureCount) || 0) + cleanup.failureCount,
    },
    health: boundedRecoveryHealth(input.health),
    restartedWorkers,
    remediation: String(input.remediation || "").slice(0, 1000),
  };
  return structuredClone(state.meta.diskPressureIncident);
}

export async function updateDiskPressureIncident(input = {}) {
  return mutateState(async (state) => updateDiskPressureIncidentInState(state, input), {
    operationName: "disk_incident.update",
  });
}

export function recoverDiskPressureIncidentInState(state, input = {}) {
  const incident = requireDiskIncidentGeneration(state, input);
  const nowMs = Number(input.nowMs || Date.now());
  const now = input.now || new Date(nowMs).toISOString();
  state.events = state.events || [];
  const cleanup = boundedCleanupEvidence(input.cleanup);
  state.meta.diskPressureIncident = {
    ...incident,
    state: "recovered",
    generation: Number(incident.generation) + 1,
    recoveredAt: now,
    durationMs: Math.max(0, nowMs - Date.parse(incident.openedAt || now)),
    finalObservation: {
      data: boundedDiskEvidence(input.data),
      workspace: boundedDiskEvidence(input.workspace),
    },
    cleanup,
    cleanupTotals: {
      logicalDeletedBytes: Math.max(0, Number(incident.cleanupTotals?.logicalDeletedBytes) || 0)
        + cleanup.logicalDeletedBytes,
      actualAvailableByteDelta: Math.max(0, Number(incident.cleanupTotals?.actualAvailableByteDelta) || 0)
        + cleanup.actualAvailableByteDelta,
      selectedCount: Math.max(0, Number(incident.cleanupTotals?.selectedCount) || 0) + cleanup.selectedCount,
      failureCount: Math.max(0, Number(incident.cleanupTotals?.failureCount) || 0) + cleanup.failureCount,
    },
    health: boundedRecoveryHealth(input.health),
  };
  state.events.push({
    id: nextId(state.events, "event"),
    type: "disk_pressure_incident_recovered",
    message: "StudioOps verified disk, database, and managed-worker health and closed the recovery incident.",
    createdAt: now,
  });
  return structuredClone(state.meta.diskPressureIncident);
}

export async function recoverDiskPressureIncident(input = {}) {
  return mutateState(async (state) => recoverDiskPressureIncidentInState(state, input), {
    operationName: "disk_incident.recover",
  });
}

function taskHasActiveRun(state, taskId) {
  return (state.runs || []).some((run) => run.taskId === taskId && ACTIVE_RUN_STATUSES.has(run.status));
}

function transientRecoveryAt(blocker, input = {}) {
  const explicit = Date.parse(blocker.retryAt || "");
  if (Number.isFinite(explicit)) return explicit;
  const blockedAt = Date.parse(blocker.blockedAt || "");
  if (!Number.isFinite(blockedAt)) return 0;
  const baseMs = Math.max(60_000, Number(input.transientRecoveryMs || DEFAULT_TRANSIENT_RECOVERY_MS));
  const cycle = Math.max(0, Number(blocker.recoveryCount || 0));
  return blockedAt + Math.min(MAX_TRANSIENT_RECOVERY_MS, baseMs * (2 ** cycle));
}

function recordRecovery(state, task, body, eventType, now) {
  state.comments = state.comments || [];
  state.events = state.events || [];
  addAutomationComment(state, task, body, now, "StudioOps Resilience");
  state.events.push({
    id: nextId(state.events, "event"),
    type: eventType,
    projectId: task.projectId,
    taskId: task.id,
    message: body,
    createdAt: now,
  });
}

export function workflowSnapshotForTask(task, overrides = {}) {
  return {
    status: overrides.status ?? task.status,
    assignedAgentRole: overrides.assignedAgentRole ?? task.assignedAgentRole ?? "",
    reviewCycle: Number(task.reviewCycle || 0),
    reviewSubjectCycle: Number(task.reviewSubjectCycle || task.reviewCycle || 0),
    reviewSubjectSha: task.reviewSubjectSha || "",
    candidateIdentity: task.candidateIdentity
      ? structuredClone(task.candidateIdentity)
      : null,
    branchName: task.branchName || "",
  };
}

function creditAdmissionPauseFingerprint(task, input = {}) {
  const evidence = input.creditAdmission || {};
  return [
    task.id,
    String(input.actionType || "unknown_action"),
    String(evidence.ruleId || "unclassified_rule"),
    String(evidence.snapshotStatus || "unknown"),
    String(evidence.code || "unknown"),
  ].join(":");
}

function creditAdmissionAuditBody(prefix, evidence = {}) {
  const observed = evidence.observedCounters || {};
  const reservations = evidence.fundingMode === "prepaid"
    ? `Prepaid reservations at admission: ${Number(observed.reservedRuns || 0)} outstanding runs, `
      + `${Number(observed.reservedEstimatedCredits || 0)} committed or queued estimated credits. `
      + "Estimated credits are admission controls, not measured provider charges or a guaranteed bill cap."
    : `Fallback reservations at admission: ${Number(observed.reservedRuns || 0)} runs, `
      + `${Number(observed.reservedEstimatedTokens || 0)} estimated tokens. `
      + "Estimated tokens are admission reservations, not provider output limits.";
  return `${prefix} Decision: ${evidence.code || "unknown"} (${evidence.reasonCode || "unclassified"}). `
    + `Tier/rule: ${evidence.tier || "unclassified"}/${evidence.ruleId || "unclassified"}. `
    + `Snapshot: ${evidence.snapshotStatus || "unknown"}; probe attempts: ${Number(evidence.retryEvidence?.attemptCount || 0)}. `
    + reservations;
}

export function persistCreditAdmissionPauseInState(state, task, input = {}) {
  const now = input.now || new Date().toISOString();
  const creditAdmission = sanitizedCreditAdmission(input.creditAdmission || {});
  const fingerprint = creditAdmissionPauseFingerprint(task, {
    actionType: input.actionType,
    creditAdmission,
  });
  const current = task.creditAdmissionPause;
  if (current?.active === true && current.fingerprint === fingerprint) {
    return { created: false, pause: current };
  }

  const pause = {
    active: true,
    fingerprint,
    actionType: String(input.actionType || ""),
    policyVersion: creditAdmission.policyVersion ?? null,
    ruleId: creditAdmission.ruleId || "",
    snapshotStatus: creditAdmission.snapshotStatus || "unknown",
    reasonCode: creditAdmission.reasonCode || creditAdmission.code || "credit_admission_paused",
    creditAdmission,
    pausedAt: now,
  };
  task.creditAdmissionPause = pause;
  task.updatedAt = now;
  state.comments = state.comments || [];
  state.events = state.events || [];
  const body = creditAdmissionAuditBody(
    `Credit admission paused ${pause.actionType || "automation"} without changing workflow state or consuming an attempt.`,
    creditAdmission,
  );
  state.comments.push({
    id: nextId(state.comments, "comment"),
    taskId: task.id,
    author: "StudioOps Budget Controller",
    body,
    creditAdmission: structuredClone(creditAdmission),
    createdAt: now,
  });
  state.events.push({
    id: nextId(state.events, "event"),
    type: "credit_admission_paused",
    projectId: task.projectId,
    taskId: task.id,
    message: `${task.title}: ${pause.actionType || "automation"} paused by ${pause.reasonCode}`,
    creditAdmission: structuredClone(creditAdmission),
    createdAt: now,
  });
  return { created: true, pause };
}

export function recoverCreditAdmissionPauseInState(state, task, input = {}) {
  const current = task.creditAdmissionPause;
  if (task.workerHandoffBlock) return { recovered: false, pause: current || null };
  if (current?.active !== true) return { recovered: false, pause: current || null };
  const now = input.now || new Date().toISOString();
  const creditAdmission = sanitizedCreditAdmission(input.creditAdmission || {});
  task.creditAdmissionPause = {
    ...current,
    active: false,
    recoveredAt: now,
    recoveryEvidence: creditAdmission,
  };
  task.updatedAt = now;
  state.comments = state.comments || [];
  state.events = state.events || [];
  const body = `${creditAdmission.fallbackUsed ? "Bounded reservation admission recovered" : "Credit admission recovered after fresh telemetry"} (${creditAdmission.code || "available"}). `
    + `${current.actionType || "Automation"} remains eligible for normal admission in this sweep.`;
  state.comments.push({
    id: nextId(state.comments, "comment"),
    taskId: task.id,
    author: "StudioOps Budget Controller",
    body,
    creditAdmission: structuredClone(creditAdmission),
    createdAt: now,
  });
  state.events.push({
    id: nextId(state.events, "event"),
    type: "credit_admission_recovered",
    projectId: task.projectId,
    taskId: task.id,
    message: `${task.title}: admissible credit evidence cleared the transient admission pause`,
    creditAdmission: structuredClone(creditAdmission),
    createdAt: now,
  });
  return { recovered: true, pause: task.creditAdmissionPause };
}

/** A zero-attempt admission hold is not a repaired provider failure or a new epoch. */
export function recoverPrepaidCreditCircuitInState(state, task, input = {}) {
  if (task.workerHandoffBlock) return false;
  const circuit = task.automationCircuit, blocker = task.automationBlocker;
  const admission = sanitizedCreditAdmission(input.creditAdmission);
  const now = input.now || new Date().toISOString();
  if (task.status !== "blocked" || circuit?.state !== "open" || circuit.reasonCode !== "credit_budget_insufficient"
    || circuit.attemptsConsumed !== 0 || circuit.maxAttempts !== 0 || !circuit.snapshot
    || blocker?.type !== "circuit" || blocker.blockedAt !== circuit.openedAt
    || !["overage_eligibility_unverified", "included_usage_permission_unknown", "prior_exhaustion_unverified", "insufficient_quota_headroom", "insufficient_credit_balance"].includes(blocker.reason)
    || !taskAutomationCircuitIsCurrent(task) || !VALID_STATUSES.has(circuit.snapshot.status)
    || !admission.allowed || admission.fundingMode !== "prepaid" || admission.fallbackUsed !== false
    || admission.ruleId !== "authorized-prepaid-v1" || admission.reservationBinding?.taskId !== task.id
    || !(Date.parse(admission.snapshotObservedAt) > Date.parse(circuit.openedAt))) return false;
  if (!admitPrepaidCreditRetirement(state, task.id)) return false;
  task.automationCircuit = { ...circuit, state: "closed", closedAt: now, closedBy: "StudioOps Budget Controller",
    closeReason: "Explicit bounded prepaid admission now funds the unchanged workflow; execution attempts are unchanged.",
    recoveryEvidence: admission };
  task.assignedAgentRole = circuit.snapshot.assignedAgentRole || "";
  task.retryNotBefore = "";
  delete task.automationBlocker;
  applyStoreLifecycleTransition(state, task, circuit.snapshot.status, { action: "resume_workflow", now });
  task.updatedAt = now;
  state.comments ||= [];
  addAutomationComment(state, task, task.automationCircuit.closeReason, now, task.automationCircuit.closedBy);
  state.events ||= [];
  state.events.push({ id: nextId(state.events, "event"), type: "credit_admission_recovered",
    projectId: task.projectId, taskId: task.id, creditAdmission: admission,
    message: `${task.id}: bounded prepaid admission retired a zero-attempt credit hold without resetting execution history.`, createdAt: now });
  return true;
}

export function taskAutomationCircuitIsCurrent(task = {}) {
  const circuit = task.automationCircuit;
  if (circuit?.state !== "open") return false;
  if (!circuit.snapshot) return true;
  const blockedByCircuit = task.status === "blocked" && task.automationBlocker?.type === "circuit";
  const liveSnapshot = workflowSnapshotForTask(task, blockedByCircuit
    ? {
        status: circuit.snapshot.status ?? task.automationBlocker.resumeStatus ?? task.status,
        assignedAgentRole: circuit.snapshot.assignedAgentRole ?? task.assignedAgentRole ?? "",
      }
    : {});
  const comparableLiveSnapshot = Object.fromEntries(
    Object.keys(circuit.snapshot).map((key) => [key, liveSnapshot[key]]),
  );
  return isDeepStrictEqual(circuit.snapshot, comparableLiveSnapshot);
}

/**
 * Publish the durable failure incident as the legacy task circuit projection.
 * Policy decisions remain in failure-containment; this copy exists only for
 * one compatibility release and owner-facing readers.
 */
export function applyFailureIncidentCompatibilityReadModelInState(state, task, incidentInput, input = {}) {
  const incident = assertFailureIncident(incidentInput);
  if (!task || task.id !== incident.taskId) {
    throw new Error("Failure incident compatibility projection task binding changed.");
  }
  const snapshot = input.snapshot || workflowSnapshotForTask(task);
  const circuit = failureIncidentCompatibilityCircuit(incident, snapshot);
  task.automationCircuit = circuit;
  if (incident.state === "open") {
    task.automationBlocker = {
      type: "circuit",
      reason: incident.reasonCode,
      resumeStatus: snapshot.status || "queued",
      attempts: incident.paidAttempts,
      retryAt: "",
      incidentId: incident.incidentId,
      incidentGeneration: incident.generation,
      evidenceDigest: incident.evidenceDigest,
    };
  } else if (task.automationBlocker?.incidentId === incident.incidentId) {
    delete task.automationBlocker;
  }
  task.updatedAt = incident.updatedAt;
  state.events = state.events || [];
  if (
    incident.state === "open"
    && !state.events.some((event) => event.failureCircuitEventKey === circuit.notificationKey)
  ) {
    state.events.push({
      id: nextId(state.events, "event"),
      type: "automation_circuit_opened",
      projectId: task.projectId,
      taskId: task.id,
      failureCircuitEventKey: circuit.notificationKey,
      message: `${task.id} opened durable failure incident ${incident.incidentId}; further paid retries are suppressed.`,
      createdAt: incident.openedAt || incident.updatedAt,
    });
  }
  return circuit;
}

export function supersedeStaleTaskCircuitInState(state, task, input = {}) {
  if (task?.workerHandoffBlock) return false;
  if (!task?.automationCircuit || taskAutomationCircuitIsCurrent(task)) return false;
  if (task.automationCircuit.state !== "open") return false;
  const now = input.now || new Date().toISOString();
  task.automationCircuit = {
    ...task.automationCircuit,
    state: "superseded",
    closedAt: now,
    closedBy: String(input.author || "StudioOps Resilience").trim(),
    closeReason: "Objective workflow state advanced beyond the blocked circuit snapshot.",
    supersededBy: {
      status: task.status,
      reviewSubjectSha: task.reviewSubjectSha || "",
      candidateId: task.candidateId || "",
    },
  };
  if (task.automationBlocker?.type === "circuit") delete task.automationBlocker;
  task.retryNotBefore = "";
  task.updatedAt = now;
  state.events = state.events || [];
  state.events.push({
    id: nextId(state.events, "event"),
    type: "automation_circuit_superseded",
    projectId: task.projectId,
    taskId: task.id,
    message: `${task.id} advanced to ${task.status}; its obsolete automation circuit remains as superseded audit evidence.`,
    createdAt: now,
  });
  return true;
}

export function reconcileAutomationStateInState(state, input = {}) {
  const nowMs = Number(input.nowMs || Date.now());
  const now = input.now || new Date(nowMs).toISOString();
  const orphanGraceMs = Math.max(60_000, Number(input.orphanGraceMs || DEFAULT_ORPHANED_TASK_GRACE_MS));
  const actions = [];

  for (const project of state.projects || []) {
    if (input.project && project.id !== input.project.id) continue;
    const priorPolicy = project.wipPolicy || {};
    const hasLegacyWindow = Number.isSafeInteger(Number(priorPolicy.maxRunsPerWindow))
      && Number(priorPolicy.maxRunsPerWindow) > 0;
    if (!hasLegacyWindow && !priorPolicy.deprecatedTotalWindowAdmission) continue;
    const normalizedPolicy = normalizeProjectRunAdmissionPolicy(priorPolicy);
    if (isDeepStrictEqual(priorPolicy, normalizedPolicy)) continue;
    const priorDiagnostic = priorPolicy.deprecatedTotalWindowAdmission;
    project.wipPolicy = normalizedPolicy;
    project.updatedAt = now;
    actions.push(`${project.id}: retired completed-run window admission`);
    if (!isDeepStrictEqual(priorDiagnostic, normalizedPolicy.deprecatedTotalWindowAdmission)) {
      state.events = state.events || [];
      state.events.push({
        id: nextId(state.events, "event"),
        type: "run_window_policy_deprecated",
        projectId: project.id,
        message: `${project.name || project.key || project.id}: completed-run window admission is inert; active-run, lane, credit, and durable failure controls remain authoritative.`,
        createdAt: now,
      });
    }
  }

  for (const task of state.tasks || []) {
    if (input.project && task.projectId !== input.project.id) continue;

    // An explicit worker handoff is independent of transient recovery and
    // dependency status; neither may silently clear or bypass that hold.
    if (task.workerHandoffBlock) continue;

    if (supersedeStaleTaskCircuitInState(state, task, { now })) {
      actions.push(`${task.id}: superseded stale automation circuit after workflow recovery`);
    }

    const blocker = task.automationBlocker;
    if (
      task.status === "blocked"
      && blocker
      && ["execution", "transient"].includes(blocker.type)
      && transientRecoveryAt(blocker, input) <= nowMs
    ) {
      const maxRecoveries = Math.max(
        0,
        Number(input.maxTransientRecoveries ?? DEFAULT_MAX_TRANSIENT_RECOVERIES),
      );
      const completedRecoveries = Math.max(
        Number(blocker.recoveryCount || 0),
        Number(task.lastAutomationRecoveryCount || 0),
      );
      if (completedRecoveries >= maxRecoveries) {
        const sourceRun = (state.runs || []).find((run) => run.id === blocker.runId);
        const snapshot = workflowSnapshotForTask(task, {
          status: VALID_STATUSES.has(blocker.resumeStatus) ? blocker.resumeStatus : "queued",
          assignedAgentRole: sourceRun?.role || "",
        });
        task.assignedAgentRole = "owner";
        task.retryNotBefore = "";
        task.automationCircuit = {
          state: "open",
          scope: "task",
          reasonCode: blocker.reason || task.lastAutomationFailure || "automation_attempts_exhausted",
          normalizedReason: "Automatic recovery attempts were exhausted.",
          failureFingerprint: `${task.id}:${blocker.runId || task.lastAutomationFailureRunId || "unknown"}`,
          attemptsConsumed: Number(blocker.attempts || 0),
          maxAttempts: Number(blocker.attempts || 0),
          recoveryCount: completedRecoveries,
          snapshot,
          openedAt: now,
          nextCheapProbe: "Inspect the preserved run output and verify the underlying failure without launching a model.",
          resumeAction: `studioops circuit-reset --task ${task.id} --expected-opened-at ${now} --reason verified`,
          remediation: "Repair or verify the underlying blocker, then explicitly reset this task circuit.",
        };
        task.automationBlocker = {
          ...blocker,
          type: "circuit",
          retryAt: "",
          recoveryCount: completedRecoveries,
        };
        task.updatedAt = now;
        recordRecovery(
          state,
          task,
          `Opened the task automation circuit after ${completedRecoveries} recovery cycle(s). No additional model run will start until the circuit is explicitly reset.`,
          "automation_circuit_opened",
          now,
        );
        actions.push(`${task.id}: opened automation circuit after bounded recovery`);
        continue;
      }
      const resumeStatus = VALID_STATUSES.has(blocker.resumeStatus) ? blocker.resumeStatus : "queued";
      const recoveryCount = completedRecoveries + 1;
      task.assignedAgentRole = "";
      task.assignedThreadId = "";
      task.reviewerThreadId = "";
      task.retryNotBefore = "";
      task.lastAutomationRecoveryCount = recoveryCount;
      task.automationAttemptEpoch = Number(task.automationAttemptEpoch || 0) + 1;
      task.updatedAt = now;
      delete task.automationBlocker;
      applyStoreLifecycleTransition(state, task, resumeStatus, { action: "recover_workflow", now, nowMs });
      recordRecovery(
        state,
        task,
        `Recovered transient automation failure and returned the task to ${resumeStatus}. Recovery cycle ${recoveryCount}.`,
        "transient_failure_recovered",
        now,
      );
      actions.push(`${task.id}: recovered transient automation failure`);
    }

    const isTrackingContainer = task.type === "epic"
      || (state.tasks || []).some((candidate) => candidate.parentTaskId === task.id);
    if (task.status !== "in_progress" || isTrackingContainer || taskHasActiveRun(state, task.id)) continue;
    const updatedAt = Date.parse(task.updatedAt || task.createdAt || "");
    if (Number.isFinite(updatedAt) && nowMs - updatedAt < orphanGraceMs) continue;

    task.assignedAgentRole = "";
    task.assignedThreadId = "";
    task.reviewerThreadId = "";
    task.retryNotBefore = "";
    task.updatedAt = now;
    applyStoreLifecycleTransition(state, task, "queued", { action: "recover_workflow", now, nowMs });
    recordRecovery(
      state,
      task,
      "Recovered an orphaned in-progress task because no queued or running durable run exists.",
      "orphaned_task_recovered",
      now,
    );
    actions.push(`${task.id}: recovered orphaned in-progress task`);
  }

  return actions;
}

export function setOperatorPauseInState(state, input = {}) {
  const now = input.now || new Date().toISOString();
  state.meta = state.meta || {};
  state.events = state.events || [];
  state.meta.operatorPause = {
    active: true,
    reason: String(input.reason || "Paused by the StudioOps operator.").trim(),
    pausedAt: now,
    pausedBy: String(input.author || "StudioOps Owner").trim(),
    actionRequired: "Run `studioops automation-resume --reason verified` when it is safe to allow new builder and reviewer runs.",
  };
  state.events.push({
    id: nextId(state.events, "event"),
    type: "automation_paused",
    message: state.meta.operatorPause.reason,
    createdAt: now,
  });
  return state.meta.operatorPause;
}

export async function setOperatorPause(input = {}) {
  return mutateState(async (state) => setOperatorPauseInState(state, input), {
    operationName: "automation.pause",
  });
}

export function resumeOperatorAutomationInState(state, input = {}) {
  const now = input.now || new Date().toISOString();
  state.meta = state.meta || {};
  state.events = state.events || [];
  const previous = state.meta.operatorPause || {};
  state.meta.operatorPause = {
    ...previous,
    active: false,
    resumedAt: now,
    resumedBy: String(input.author || "StudioOps Owner").trim(),
    resumeReason: String(input.reason || "Operator verified automation may resume.").trim(),
  };
  state.events.push({
    id: nextId(state.events, "event"),
    type: "automation_resumed",
    message: state.meta.operatorPause.resumeReason,
    createdAt: now,
  });
  return state.meta.operatorPause;
}

export async function resumeOperatorAutomation(input = {}) {
  return mutateState(async (state) => resumeOperatorAutomationInState(state, input), {
    operationName: "automation.resume",
  });
}

export function resumeBudgetPauseInState(state, input = {}) {
  const now = input.now || new Date().toISOString();
  const task = findTask(state, input.task);
  if (!task) throw new Error(`Unknown task: ${input.task || "(missing)"}`);
  const pause = task.budgetPause;
  if (!pause?.runId) throw new Error(`${task.id} does not have a preserved budget pause.`);
  const expectedRunId = String(input.expectedRunId || "").trim();
  if (expectedRunId && expectedRunId !== String(pause.runId)) {
    throw new Error("Budget pause resume compare-and-set failed: preserved run changed.");
  }
  delete task.budgetPause;
  task.automationAttemptEpoch = Number(task.automationAttemptEpoch || 0) + 1;
  task.retryNotBefore = "";
  task.updatedAt = now;
  state.comments = state.comments || [];
  addAutomationComment(
    state,
    task,
    `Budget continuation resumed after owner review. New execution epoch ${task.automationAttemptEpoch}. Reason: ${String(input.reason || "Preserved handoff and task contract verified.").trim()}`,
    now,
    String(input.author || "StudioOps Owner").trim(),
  );
  state.events = state.events || [];
  state.events.push({
    id: nextId(state.events, "event"),
    type: "budget_pause_resumed",
    projectId: task.projectId,
    taskId: task.id,
    runId: pause.runId,
    message: `${task.id} budget continuation resumed after owner review.`,
    createdAt: now,
  });
  return task;
}

export async function resumeBudgetPause(input = {}) {
  if (!String(input.expectedRunId || "").trim()) {
    throw new Error("Budget pause resume requires --expected-run-id for compare-and-set safety.");
  }
  return mutateState(async (state) => resumeBudgetPauseInState(state, input), {
    operationName: "automation.resume_budget_pause",
  });
}

export function resetAutomationCircuitInState(state, input = {}) {
  const now = input.now || new Date().toISOString();
  const task = input.task ? findTask(state, input.task) : null;
  const project = input.project ? findProject(state, input.project) : null;
  if (!task && !project) throw new Error("Circuit reset requires --task or --project.");
  if (task?.workerHandoffBlock && (input.automatic || !task.workerHandoffBlock.resolvedAt)) throw new Error("worker_handoff_resolution_required");
  const target = task || project;
  if (target.automationCircuit?.state !== "open") {
    throw new Error(`${task ? task.id : project.id} does not have an open automation circuit.`);
  }
  const previousCircuit = { ...target.automationCircuit };
  const expectedOpenedAt = String(input.expectedOpenedAt || "").trim();
  if (task && expectedOpenedAt && expectedOpenedAt !== String(previousCircuit.openedAt || "")) {
    throw new Error("Automation circuit reset compare-and-set failed: circuit generation drifted.");
  }
  const expected = input.expectedSnapshot || input.snapshot;
  const actual = target.automationCircuit.snapshot;
  if (expected && (!actual || !isDeepStrictEqual(expected, actual))) {
    throw new Error("Automation circuit reset compare-and-set failed: workflow snapshot drifted.");
  }
  if (task && actual) {
    const live = workflowSnapshotForTask(task);
    const snapshotBranch = Object.prototype.hasOwnProperty.call(actual, "branchName")
      ? actual.branchName
      : actual.branch;
    const immutableSnapshot = {
      reviewCycle: actual.reviewCycle,
      reviewSubjectCycle: actual.reviewSubjectCycle,
      reviewSubjectSha: actual.reviewSubjectSha,
      candidateIdentity: actual.candidateIdentity,
      branchName: snapshotBranch || "",
    };
    const immutableLive = {
      reviewCycle: live.reviewCycle,
      reviewSubjectCycle: live.reviewSubjectCycle,
      reviewSubjectSha: live.reviewSubjectSha,
      candidateIdentity: live.candidateIdentity,
      branchName: live.branchName,
    };
    if (!isDeepStrictEqual(immutableSnapshot, immutableLive)) {
      throw new Error("Automation circuit reset compare-and-set failed: live candidate identity drifted.");
    }
  }
  target.automationAttemptEpoch = Number(target.automationAttemptEpoch || 0) + 1;
  if (project) {
    for (const projectTask of state.tasks || []) {
      if (projectTask.projectId !== project.id) continue;
      projectTask.automationAttemptEpoch = Number(projectTask.automationAttemptEpoch || 0) + 1;
    }
  }
  target.automationCircuit = {
    ...previousCircuit,
    state: "closed",
    closedAt: now,
    closedBy: String(input.author || "StudioOps Owner").trim(),
    closeReason: String(input.reason || "Underlying blocker verified.").trim(),
  };
  target.updatedAt = now;
  if (task) {
    const resumeStatus = VALID_STATUSES.has(actual?.status)
      ? actual.status
      : VALID_STATUSES.has(task.automationBlocker?.resumeStatus)
        ? task.automationBlocker.resumeStatus
        : "queued";
    task.assignedAgentRole = actual?.assignedAgentRole || "";
    task.retryNotBefore = "";
    delete task.automationBlocker;
    if (!task.workerHandoffBlock) {
      applyStoreLifecycleTransition(state, task, resumeStatus, {
        action: task.status === "blocked" ? "resume_workflow" : "recover_workflow",
        now,
      });
    }
    state.comments = state.comments || [];
    addAutomationComment(
      state,
      task,
      `${input.automatic ? "Automation circuit reset after fresh policy verification" : "Automation circuit reset after owner verification"}. New execution epoch ${task.automationAttemptEpoch}. Reason: ${target.automationCircuit.closeReason}`,
      now,
      target.automationCircuit.closedBy,
    );
  }
  state.events = state.events || [];
  state.events.push({
    id: nextId(state.events, "event"),
    type: "automation_circuit_reset",
    projectId: task?.projectId || project?.id || "",
    taskId: task?.id || "",
    message: `${task?.id || project?.id} automation circuit reset: ${target.automationCircuit.closeReason}`,
    createdAt: now,
  });
  return target;
}

export async function resetAutomationCircuit(input = {}) {
  if (input.task && !input.expectedSnapshot && !String(input.expectedOpenedAt || "").trim()) {
    throw new Error("Task circuit reset requires --expected-opened-at or an expected snapshot.");
  }
  return mutateState(async (state) => resetAutomationCircuitInState(state, input), {
    operationName: "automation.reset_circuit",
  });
}

export async function updateRun(runId, patch = {}) {
  return mutateState(async (state) => {
    state.runs = state.runs || [];
    const run = state.runs.find((item) => item.id === runId);
    if (!run) throw new Error(`Unknown run: ${runId}`);
    if (patch.status && !VALID_RUN_STATUSES.has(patch.status)) {
      throw new Error(`Invalid run status: ${patch.status}`);
    }
    if (patch.status && ACTIVE_RUN_STATUSES.has(patch.status) && WORKSPACE_TERMINAL_STATUSES.has(run.status)) {
      throw new Error("A terminal run cannot transition back to active; retries must create a new run.");
    }
    const allowed = [
      "status",
      "threadId",
      "notes",
      "provider",
      "outputPath",
      "lastMessagePath",
      "startedAt",
      "completedAt",
      "exitCode",
      "runnerPid",
      "externalNotifiedAt",
      "failureNotifiedAt",
      "notificationStatus",
      "notificationChannel",
      "notificationError",
      "notificationFailedAt",
    ];
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        run[key] = String(patch[key] || "").trim();
      }
    }
    run.updatedAt = new Date().toISOString();
    state.events = state.events || [];
    state.events.push({
      id: nextId(state.events, "event"),
      type: "run_updated",
      projectId: run.projectId || "",
      taskId: run.taskId || "",
      message: `${run.id} updated to ${run.status}`,
      createdAt: run.updatedAt,
    });
    return run;
  }, { operationName: "run.update" });
}

export function findProject(state, keyOrId) {
  if (!keyOrId) return null;
  return state.projects.find((project) => project.id === keyOrId || project.key === keyOrId) || null;
}

export function findTask(state, taskId) {
  return state.tasks.find((task) => task.id === taskId) || null;
}

function validateTaskRelationships(state, taskId, parentTaskId, dependsOnTaskIds) {
  return validateTaskRelationshipsInState(state, taskId, parentTaskId, dependsOnTaskIds);
}

function stageSearchText(stage) {
  return [
    stage?.key,
    stage?.status,
    stage?.role,
    stage?.label,
  ].map((item) => String(item || "").toLowerCase().replaceAll("_", "-")).join(" ");
}

function isAccessibilityReviewStage(stage) {
  const text = stageSearchText(stage);
  return text.includes("accessibility") || text.includes("a11y");
}

function isFrontendReviewStage(stage) {
  return stageSearchText(stage).includes("frontend");
}

function reviewStagesWithDefaultAccessibility(stages) {
  if (!Array.isArray(stages) || !stages.length) return DEFAULT_REVIEW_PIPELINE;
  if (stages.some(isAccessibilityReviewStage) || !stages.some(isFrontendReviewStage)) return stages;
  const leadIndex = stages.findIndex(isLeadReviewStage);
  if (leadIndex === -1) return stages;
  const accessibilityStage = DEFAULT_REVIEW_PIPELINE.find((stage) => stage.key === "accessibility");
  return [
    ...stages.slice(0, leadIndex),
    { ...accessibilityStage },
    ...stages.slice(leadIndex),
  ];
}

export function reviewStagesForProject(project) {
  return reviewStagesWithDefaultAccessibility(project?.reviewPipeline || []);
}

export function reviewStagesForTask(project, task) {
  const routing = capabilityRoutingForTask(project, task);
  if (routing.policy.profile !== "prototype-fast-lane") return reviewStagesForProject(project);
  const allowed = new Set(routing.required);
  return reviewStagesForProject(project).filter((stage) => {
    const capability = capabilityForReviewStage(stage);
    return !capability || allowed.has(capability);
  });
}

export function reviewPolicyForProject(project) {
  return normalizeReviewPolicy(project?.reviewPolicy || {});
}

function findReviewStage(stages, value) {
  const normalized = String(value || "").toLowerCase().replaceAll("_", "-");
  return stages.find((stage) => {
    const keys = [
      stage.key,
      stage.status,
      stage.role,
      stage.label,
    ].map((item) => String(item || "").toLowerCase().replaceAll("_", "-"));
    return keys.includes(normalized) || keys.some((item) => item && normalized.includes(item));
  }) || null;
}

function currentReviewCycle(task) {
  return Number(task.reviewCycle || 0);
}

export function currentReviewCandidateCycle(task) {
  return Number(task.reviewSubjectCycle || task.reviewCycle || 0);
}

export function reviewMatchesCurrentCandidate(task, review) {
  if (review?.invalidatedAt || review?.invalidation) return false;
  const invalidatedIds = new Set((task.evidenceInvalidations || []).flatMap((entry) => entry.invalidationIds || []));
  if (invalidatedIds.has(review?.id)) return false;
  const reviewCycle = currentReviewCycle(task);
  if (Number(review?.cycle || 0) !== reviewCycle) return false;
  if (!task.reviewSubjectSha) {
    return !review?.candidateCycle || Number(review.candidateCycle) === currentReviewCandidateCycle(task);
  }
  return (
    currentReviewCandidateCycle(task) > 0
    && review?.subjectSha === task.reviewSubjectSha
    && Number(review?.candidateCycle || 0) === currentReviewCandidateCycle(task)
  );
}

export function latestCurrentReviewForStage(state, task, stage) {
  return (state.reviews || [])
    .filter((review) => review.taskId === task.id)
    .filter((review) => reviewMatchesCurrentCandidate(task, review))
    .filter((review) => (
      review.stageKey
        ? review.stageKey === stage.key
        : Boolean(review.status) && review.status === stage.status
    ))
    .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0] || null;
}

export function earliestIncompleteRequiredReviewStage(state, project, task) {
  return reviewStagesForTask(project, task)
    .filter((stage) => stage.required !== false)
    .find((stage) => {
      const review = latestCurrentReviewForStage(state, task, stage);
      return !review || !REVIEW_COMPLETE_OUTCOMES.has(review.outcome);
    }) || null;
}

export function cycleLimitLeadReviewApplies(state, project, task, targetStage, options = {}) {
  const policy = reviewPolicyForProject(project);
  const stages = reviewStagesForTask(project, task);
  const leadStage = stages.find(isLeadReviewStage) || stages[stages.length - 1] || null;
  if (!policy.leadOwnsFinalDecisionAtLimit || !leadStage || !targetStage
    || targetStage.key !== leadStage.key
    || currentReviewCycle(task) < policy.maxBuilderReviewCycles
    || (options.recording && (task.status !== leadStage.status || task.assignedAgentRole !== leadStage.role))) return false;
  return stages.slice(0, stages.indexOf(leadStage))
    .filter((stage) => stage.required !== false)
    .some((stage) => latestCurrentReviewForStage(state, task, stage)?.outcome === "changes_requested");
}

// Owner triage is not QA approval. Its exact final decision must survive a
// supervisor sweep without minting a replacement specialist or paid builder.
export function cycleLimitOwnerReviewApplies(state, project, task) {
  const policy = reviewPolicyForProject(project);
  if (task.status !== "user_review" || task.assignedAgentRole !== "owner"
    || !policy.leadOwnsFinalDecisionAtLimit
    || currentReviewCycle(task) < policy.maxBuilderReviewCycles) return false;
  const stages = reviewStagesForTask(project, task);
  const lead = stages.find(isLeadReviewStage) || stages[stages.length - 1];
  if (!lead) return false;
  const finalReview = latestCurrentReviewForStage(state, task, lead);
  if (finalReview?.outcome === "changes_requested") return true;
  return finalReview?.outcome === "approved" && stages.slice(0, stages.indexOf(lead))
    .filter((stage) => stage.required !== false)
    .some((stage) => latestCurrentReviewForStage(state, task, stage)?.outcome === "changes_requested");
}

export function candidateReviewEvidenceForTask(state, task) {
  const project = findProject(state, task.projectId);
  if (!project) return { ok: false, error: `Task has missing project: ${task.projectId}` };
  const candidateCycle = currentReviewCandidateCycle(task);
  if (!currentReviewCycle(task) || !candidateCycle || !task.reviewSubjectSha) {
    return { ok: false, error: "Task has no exact review subject for its current candidate cycle." };
  }
  const requiredStages = reviewStagesForTask(project, task).filter((stage) => stage.required !== false);
  const reviews = [];
  for (const stage of requiredStages) {
    const review = latestCurrentReviewForStage(state, task, stage);
    if (!review || !REVIEW_COMPLETE_OUTCOMES.has(review.outcome)) {
      return { ok: false, error: `Required ${stage.label || stage.key} is not complete for the current subject SHA.` };
    }
    if (isLeadReviewStage(stage) && review.outcome !== "approved") {
      return { ok: false, error: "Primary lead review must be approved for the current subject SHA." };
    }
    if (
      review.subjectSha !== task.reviewSubjectSha
      || Number(review.candidateCycle) !== candidateCycle
    ) {
      return { ok: false, error: `Required ${stage.label || stage.key} is bound to stale candidate evidence.` };
    }
    reviews.push({
      id: review.id,
      stageKey: review.stageKey,
      role: review.role,
      outcome: review.outcome,
      subjectSha: review.subjectSha,
      candidateCycle: review.candidateCycle,
      reviewedAt: review.createdAt,
    });
  }
  return {
    ok: true,
    subjectSha: task.reviewSubjectSha,
    candidateCycle,
    reviews,
  };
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
  const latestReview = latestCurrentReviewForStage(state, task, leadStage);
  return latestReview?.outcome === "approved";
}

function shouldEscalateChangesToLead(project, task, stage) {
  const policy = reviewPolicyForProject(project);
  return policy.leadOwnsFinalDecisionAtLimit
    && reviewCycleAtLimit(project, task)
    && !isLeadReviewStage(stage)
    && leadReviewStageForProject(project, task);
}

function dependencyTasks(state, task) {
  return (task.dependsOnTaskIds || [])
    .map((id) => findTask(state, id))
    .filter(Boolean);
}

function incompleteDependencies(state, task) {
  return dependencyTasks(state, task).filter((dependency) => !DEPENDENCY_COMPLETE_STATUSES.has(dependency.status));
}

function addAutomationComment(state, task, body, now, author = "StudioOps Automation") {
  const exists = (state.comments || []).some((comment) => (
    comment.taskId === task.id
    && comment.author === author
    && comment.body === body
  ));
  if (exists) return false;
  state.comments.push({
    id: nextId(state.comments, "comment"),
    taskId: task.id,
    author,
    body,
    createdAt: now,
  });
  return true;
}

function setTaskWorkflowState(state, task, patch, now, options = {}) {
  const aggregateBeforePatch = structuredClone(task);
  const previousStatus = task.status;
  for (const [key, value] of Object.entries(patch)) {
    if (key === "status") continue;
    task[key] = value;
  }
  if (Object.prototype.hasOwnProperty.call(patch, "status") && patch.status !== previousStatus) {
    applyStoreLifecycleTransition(state, task, patch.status, {
      ...options,
      now,
      evidence: { ...(options.evidence || {}), targetStatus: patch.status },
    });
  } else if (lifecycleEvidenceChanged(aggregateBeforePatch, task)) {
    applyStoreLifecycleTransition(state, task, task.status, {
      action: options.action || "mutate_assignment",
      now,
      force: true,
      evidence: options.evidence,
    });
  }
  task.updatedAt = now;
  state.events.push({
    id: nextId(state.events, "event"),
    type: "workflow_state_changed",
    projectId: task.projectId,
    taskId: task.id,
    message: `Task moved to ${task.status}: ${task.title}`,
    createdAt: now,
  });
}

function restartReviewsForSubjectChange(state, task, project, previousSha, subjectSha, now, options = {}) {
  assertReleaseCandidateLifecycleIsSettled(state, task, {
    action: "subject_change",
    to: task.status,
    invalidates: ["candidate"],
  });
  const candidateIdentityChanged = options.candidateIdentityChanged === true;
  const candidateIdentityIncomplete = options.candidateIdentityIncomplete === true;
  if (!options.preserveCandidateCycle) {
    task.reviewSubjectCycle = Math.max(
      currentReviewCandidateCycle(task),
      currentReviewCycle(task),
    ) + 1;
  }
  supersedeRemediationHandoff(task, {
    now,
    replacementSubjectSha: subjectSha,
    resolution: options.candidateIdentityChanged
      ? "Candidate identity changed after review."
      : "Review subject SHA changed after remediation.",
  });
  for (const candidate of state.candidates || []) {
    if (
      candidate.invalidation
      || !(candidate.manifest?.sources || []).some((source) => source.taskId === task.id)
    ) {
      continue;
    }
    invalidateCandidate(candidate, {
      reason: candidateIdentityChanged
        ? `Task ${task.id} candidate identity changed after candidate assembly.`
        : `Task ${task.id} review subject changed after candidate assembly.`,
      expected: previousSha,
      observed: subjectSha,
      invalidatedAt: now,
    });
    const bundle = (state.qaBundles || []).find((item) => item.id === candidate.qaBundleId);
    if (bundle) {
      bundle.status = "invalidated";
      bundle.updatedAt = now;
    }
  }
  task.candidateId = "";
  task.qaBundleId = "";
  task.integrationStatus = "";
  task.qaDecision = null;
  task.promotionStatus = "";
  const firstRequiredStage = reviewStagesForTask(project, task)
    .find((stage) => stage.required !== false);
  if (candidateIdentityIncomplete) {
    setTaskWorkflowState(state, task, {
      status: "needs_changes",
      assignedAgentRole: "builder",
      reviewerThreadId: "",
    }, now);
  } else if (firstRequiredStage) {
    setTaskWorkflowState(state, task, {
      status: firstRequiredStage.status,
      assignedAgentRole: firstRequiredStage.role,
      reviewerThreadId: "",
    }, now, { action: "restart_review" });
  }
  for (const run of state.runs || []) {
    if (
      run.taskId === task.id
      && run.group === "reviewer"
      && run.status === "queued"
    ) {
      run.status = "cancelled";
      run.notes = candidateIdentityChanged
        ? "Cancelled before start because the candidate identity changed."
        : `Cancelled before start because the review subject changed from ${previousSha} to ${subjectSha}.`;
      run.updatedAt = now;
    }
  }
  addAutomationComment(
    state,
    task,
    candidateIdentityChanged
      ? `Candidate identity changed while the subject SHA remained ${subjectSha}. Prior candidate-cycle approvals and capability skips are stale, so StudioOps ${candidateIdentityIncomplete ? "returned the task to the builder because the candidate identity is incomplete" : `restarted at ${firstRequiredStage?.label || firstRequiredStage?.key || "the first required review lane"}`} with candidate cycle ${task.reviewSubjectCycle}. The builder review cycle remains ${currentReviewCycle(task)}.`
      : `Review subject changed from ${previousSha} to ${subjectSha}. Prior candidate-cycle approvals are stale, so StudioOps restarted at ${firstRequiredStage?.label || firstRequiredStage?.key || "the first required review lane"} with candidate cycle ${task.reviewSubjectCycle}. The builder review cycle remains ${currentReviewCycle(task)}.${options.preserveCandidateCycle ? " The verified tree, base, branch, and impact evidence are unchanged, so this metadata-only repair did not consume a candidate cycle." : ""}`,
    now,
  );
  state.events.push({
    id: nextId(state.events, "event"),
    type: candidateIdentityChanged ? "candidate_identity_changed" : "review_subject_changed",
    projectId: task.projectId,
    taskId: task.id,
    message: `${task.title}: ${candidateIdentityChanged ? "candidate identity" : "review subject"} changed and required reviews restarted`,
    createdAt: now,
  });
}

function moveTaskToOwnerReview(state, task, now, author, body, actions, actionLabel = "ready for owner review", transitionOptions = {}) {
  if (task.status !== "user_review" || task.assignedAgentRole !== "owner") {
    if (transitionOptions.action === "escalate_cycle_limit_owner_review") {
      // Validate the exact final lead and its current assignment before the
      // destination owner assignment is applied, in this same transaction.
      applyStoreLifecycleTransition(state, task, "user_review", {
        ...transitionOptions, now,
        evidence: { ...(transitionOptions.evidence || {}), targetStatus: "user_review" },
      });
      Object.assign(task, { assignedAgentRole: "owner", reviewerThreadId: "", updatedAt: now });
    } else {
      setTaskWorkflowState(state, task, {
        status: "user_review",
        assignedAgentRole: "owner",
        reviewerThreadId: "",
      }, now, transitionOptions);
    }
  }
  addAutomationComment(state, task, body, now, author);
  state.events.push({
    id: nextId(state.events, "event"),
    type: "owner_review_requested",
    projectId: task.projectId,
    taskId: task.id,
    message: `${task.title} is ready for human owner review.`,
    createdAt: now,
  });
  actions.push(`${task.id}: ${actionLabel}`);
  return actions;
}

function moveTaskToQaReview(state, task, project, now, author, body, actions, actionLabel = "ready for QA review", transitionOptions = {}) {
  const integrationBranch = integrationBranchName(project);
  const integrationBranchUrl = branchWebUrl(project, integrationBranch);
  if (task.status !== "qa_review" || task.assignedAgentRole !== "owner") {
    setTaskWorkflowState(state, task, {
      status: "qa_review",
      assignedAgentRole: "owner",
      reviewerThreadId: "",
      integrationStatus: task.integrationStatus || "pending",
      integrationBranch,
      integrationBranchUrl,
    }, now, transitionOptions);
  }
  addAutomationComment(
    state,
    task,
    `${body} Lead-approved work is eligible for immutable candidate assembly and local QA. ${integrationBranch} remains a policy namespace; each QA candidate receives a unique branch.${integrationBranchUrl ? `\n\nQA branch namespace: ${integrationBranchUrl}` : ""}`,
    now,
    author,
  );
  state.events.push({
    id: nextId(state.events, "event"),
    type: "qa_review_requested",
    projectId: task.projectId,
    taskId: task.id,
    message: `${task.title} is ready for QA integration.`,
    createdAt: now,
  });
  actions.push(`${task.id}: ${actionLabel}`);
  return actions;
}

function moveTaskAfterReviewsComplete(state, task, project, now, author, body, actions, transitionOptions = {}) {
  if (projectUsesTrustLeadQa(project)) {
    return moveTaskToQaReview(state, task, project, now, author, body, actions, "ready for QA integration", transitionOptions);
  }

  if (trustLeadApprovalsEnabled(project)) {
    const reason = integrationBranchSafetyError(project);
    if (reason) {
      addAutomationComment(
        state,
        task,
        `Trust Leads QA integration is enabled, but this project is not eligible for QA branch routing: ${reason} Routing to human owner review without touching an integration branch.`,
        now,
        author,
      );
    }
  }

  return moveTaskToOwnerReview(state, task, now, author, body, actions, "ready for owner review", transitionOptions);
}

function routeChangesRequestedInState(state, task, project, stage, now, author, actions) {
  const policy = reviewPolicyForProject(project);
  const stageLabel = stage.label || stage.key;

  if (policy.leadOwnsFinalDecisionAtLimit && reviewCycleAtLimit(project, task)) {
    const leadStage = leadReviewStageForProject(project, task);
    if (leadStage && !isLeadReviewStage(stage) && stage.required !== false) {
      setTaskWorkflowState(state, task, {
        status: leadStage.status,
        assignedAgentRole: leadStage.role,
        reviewerThreadId: "",
      }, now, {
        action: "route_review",
        evidence: { gateOverride: "cycle_limit_lead_decision" },
      });
      addAutomationComment(
        state,
        task,
        `${stageLabel} requested changes on review cycle ${currentReviewCycle(task)}, which reached the configured ${policy.maxBuilderReviewCycles}-cycle builder review limit. Routing to ${leadStage.label || leadStage.key} for final decision instead of sending this back into another builder loop.`,
        now,
        author,
      );
      actions.push(`${task.id}: review cycle limit reached, routed to ${leadStage.role}`);
      return actions;
    }

    if (isLeadReviewStage(stage)) {
      return moveTaskToOwnerReview(
        state,
        task,
        now,
        author,
        `${stageLabel} requested changes after the configured ${policy.maxBuilderReviewCycles}-cycle builder review limit. Human owner review is required for the final call; this was not auto-approved.`,
        actions,
        "lead requested human owner decision after review limit",
        { action: "escalate_cycle_limit_owner_review" },
      );
    }
  }

  setTaskWorkflowState(state, task, {
    status: "needs_changes",
    assignedAgentRole: "builder",
    reviewerThreadId: "",
  }, now);
  actions.push(`${task.id}: returned to builder after ${stage.key} review`);
  return actions;
}

function retireCompletedReviewCreditHoldInState(state, task, project, now, author) {
  const circuit = task.automationCircuit;
  const blocker = task.automationBlocker;
  if (!task.operatorIntake || task.status !== "blocked" || task.adoptionHeld
    || circuit?.state !== "open" || circuit.scope !== "task"
    || circuit.reasonCode !== "credit_budget_insufficient"
    || circuit.attemptsConsumed !== 0 || circuit.maxAttempts !== 0
    || circuit.incidentId || blocker?.incidentId || blocker?.type !== "circuit"
    || !["start_review", "continue_review"].includes(blocker.actionType)
    || blocker.blockedAt !== circuit.openedAt || blocker.retryAt || task.retryNotBefore
    || task.budgetPause || task.creditAdmissionPause?.active
    || state.meta?.operatorPause?.active || diskPressureIncidentIsActive(state.meta?.diskPressureIncident)
    || project.automationCircuit?.state === "open" || incompleteDependencies(state, task).length
    || (task.dependsOnTaskIds || []).some(id => !(state.tasks || []).some(dependency => dependency.id === id))
    || taskHasActiveRun(state, task.id)
    || [task.workflowLease, task.assignmentClaim].some(claim => claim
      && (!Number.isFinite(Date.parse(claim.expiresAt)) || Date.parse(claim.expiresAt) > Date.parse(now)))) return false;

  const snapshot = circuit.snapshot;
  if (!snapshot || snapshot.status !== blocker.resumeStatus
    || !isDeepStrictEqual(snapshot, workflowSnapshotForTask(task, {
      status: blocker.resumeStatus, assignedAgentRole: snapshot.assignedAgentRole,
    })) || !candidateIdentityIsComplete(candidateIdentityForTask(task))
    || task.candidateIdentity.commitSha !== task.reviewSubjectSha
    || task.candidateIdentity.candidateCycle !== currentReviewCandidateCycle(task)) return false;
  const stages = reviewStagesForTask(project, task);
  const heldStage = stages.find(stage => stage.status === snapshot.status);
  if (!heldStage || heldStage.role !== snapshot.assignedAgentRole) return false;
  const evidence = candidateReviewEvidenceForTask(state, task);
  if (!evidence.ok || !stages.some(stage => stage.required !== false && isLeadReviewStage(stage))) return false;
  const openedAt = Date.parse(circuit.openedAt);
  if (!Number.isFinite(openedAt) || openedAt > Date.parse(now)) return false;
  let priorReviewedAt = 0;
  for (const stage of stages) {
    const review = latestCurrentReviewForStage(state, task, stage);
    const reviewedAt = Date.parse(review?.createdAt);
    if (!review || !(stage.required === false ? REVIEW_COMPLETE_OUTCOMES.has(review.outcome) : review.outcome === "approved") || !Number.isFinite(reviewedAt)
      || reviewedAt < priorReviewedAt || reviewedAt > Date.parse(now)
      || (stage === heldStage && reviewedAt <= openedAt)) return false;
    // Existing readers use timestamp ordering. A tied contradictory record is
    // ambiguous, never evidence that a newer rejection can be ignored.
    if ((state.reviews || []).some(other => other.taskId === task.id
      && reviewMatchesCurrentCandidate(task, other)
      && (other.stageKey ? other.stageKey === stage.key : other.status === stage.status)
      && Date.parse(other.createdAt) === reviewedAt && other.outcome !== review.outcome)) return false;
    priorReviewedAt = reviewedAt;
  }
  if (!admitCompletedReviewCreditRetirement(state, task.id)) return false;

  task.automationCircuit = {
    ...circuit, state: "superseded", closedAt: now, closedBy: author,
    closeReason: "The suppressed review work is complete for this exact candidate; no credit recovery or new attempt was authorized.",
    supersededBy: { kind: "completed_candidate_reviews", reviewCycle: currentReviewCycle(task),
      subjectSha: evidence.subjectSha, candidateCycle: evidence.candidateCycle,
      reviewIds: evidence.reviews.map(review => review.id) },
    supersededBlocker: structuredClone(blocker),
  };
  delete task.automationBlocker;
  state.events.push({
    id: nextId(state.events, "event"), type: "review_credit_hold_superseded",
    taskId: task.id, projectId: task.projectId, createdAt: now,
    circuitOpenedAt: circuit.openedAt, subjectSha: evidence.subjectSha,
    candidateCycle: evidence.candidateCycle, reviewIds: evidence.reviews.map(review => review.id),
    message: "Completed candidate reviews superseded their unstarted review credit hold; no model run or quota recovery was inferred.",
  });
  return true;
}

function advanceTaskWorkflowInState(state, task, options = {}) {
  const now = options.now || new Date().toISOString();
  const author = options.author || "StudioOps Automation";
  const actions = [];
  const project = findProject(state, task.projectId);
  if (!project) return actions;

  // This is separate from failure-containment state: a worker may report a
  // real execution failure after explicitly requesting a scope/owner handoff.
  if (task.workerHandoffBlock) return actions;

  const hasChildren = (state.tasks || []).some((candidate) => candidate.parentTaskId === task.id);
  if (task.type === "epic" || hasChildren) return actions;

  if (retireCompletedReviewCreditHoldInState(state, task, project, now, author)) {
    actions.push(`${task.id}: completed candidate reviews superseded unstarted review credit hold`);
    // One canonical transition preserves the aggregate's single version step.
    // The exact complete reviews above select the existing owner/QA route; no
    // intermediate reviewer assignment can become visible to dispatch.
    return moveTaskAfterReviewsComplete(state, task, project, now, author,
      "All required reviews for the exact candidate are complete; the unstarted review credit hold is obsolete.",
      actions, { action: "resume_workflow" });
  }
  if (task.operatorIntake && (incompleteDependencies(state, task).length || task.automationBlocker)) return actions;
  if (task.operatorIntake && task.adoptionHeld) task.adoptionHeld = false;
  const missingDependencies = incompleteDependencies(state, task);
  if (missingDependencies.length) {
    if (["ready", "queued", "in_progress"].includes(task.status)) {
      setTaskWorkflowState(state, task, {
        status: "blocked",
        assignedAgentRole: "",
        reviewerThreadId: "",
      }, now);
      const body = `Blocked by unfinished dependencies: ${missingDependencies.map((item) => `${item.id} (${item.status})`).join(", ")}. Automation will re-check this task on later ticks.`;
      addAutomationComment(state, task, body, now, author);
      actions.push(`${task.id}: blocked by dependencies`);
    }
    return actions;
  }

  if (task.status === "blocked") {
    if (task.automationBlocker) {
      return actions;
    }
    // A still-running worker may have blocked this task just before its
    // completion is recorded. Do not race its final handoff.
    if ((state.runs || []).some((run) => run.taskId === task.id && run.status === "running")) {
      return actions;
    }
    const body = "Dependencies are now complete. Automation returned this task to the builder queue.";
    addAutomationComment(state, task, body, now, author);
    setTaskWorkflowState(state, task, {
      status: "queued",
      assignedAgentRole: "",
      reviewerThreadId: "",
    }, now);
    actions.push(`${task.id}: unblocked`);
  }

  if (["ready", "queued"].includes(task.status)) {
    return actions;
  }

  if (task.status === "needs_changes") {
    if (!task.assignedAgentRole) {
      setTaskWorkflowState(state, task, {
        assignedAgentRole: "builder",
        reviewerThreadId: "",
      }, now);
      actions.push(`${task.id}: reassigned to builder for changes`);
    }
    return actions;
  }

  const stages = reviewStagesForTask(project, task);
  if (task.status === "builder_review") {
    if (!task.reviewCycle) task.reviewCycle = 1;
    const projectWorkflowMode = String(project.workflowMode || "").toLowerCase();
    const localWorkflow = projectUsesLocalWorkflow(project);
    const candidateIdentity = candidateIdentityForTask(task);
    const missingCandidateIdentity = !candidateIdentityIsComplete(candidateIdentity);
    const requiresVerifiedCandidateIdentity = normalizeDeliveryPolicy(project.deliveryPolicy).profile === "prototype-fast-lane";
    const exactSubjectMissing = (localWorkflow || projectWorkflowMode === "github")
      && !taskHasExactReviewSubject(task);
    const missingIntake = !task.branchName
      || (localWorkflow ? !taskHasExactReviewSubject(task) : !task.prUrl)
      || exactSubjectMissing
      || (requiresVerifiedCandidateIdentity && missingCandidateIdentity);
    if (missingIntake) {
      setTaskWorkflowState(state, task, {
        status: "needs_changes",
        assignedAgentRole: "builder",
        reviewerThreadId: "",
      }, now, { action: "reject_builder_intake" });
      const intakeMessage = exactSubjectMissing
        ? "Builder review failed intake: task needs a feature branch and exact full subject SHA before reviewers can start."
        : requiresVerifiedCandidateIdentity
          ? "Builder review failed intake: the prototype fast lane needs a feature branch and verified candidate identity (commit, tree, base, branch, cycle, and current impact evidence) before reviewers can start."
          : "Builder review failed intake: task needs a feature branch and PR URL before reviewers can start.";
      addAutomationComment(state, task, intakeMessage, now, author);
      actions.push(`${task.id}: incomplete review intake, returned to builder`);
      return actions;
    }
    return routeToNextReviewStage(state, task, stages, now, author, actions);
  }

  const currentStage = findReviewStage(stages, task.status);
  if (currentStage) {
    const latestReview = latestCurrentReviewForStage(state, task, currentStage);
    if (!latestReview) {
      if (task.assignedAgentRole !== currentStage.role) {
        setTaskWorkflowState(state, task, {
          assignedAgentRole: currentStage.role,
          reviewerThreadId: "",
        }, now);
        actions.push(`${task.id}: assigned to ${currentStage.role}`);
      }
      return actions;
    }
    if (latestReview.outcome === "changes_requested") {
      return routeChangesRequestedInState(state, task, project, currentStage, now, author, actions);
    }
    return routeToNextReviewStage(state, task, stages, now, author, actions);
  }

  return actions;
}

function routeToNextReviewStage(state, task, stages, now, author, actions) {
  const project = findProject(state, task.projectId);
  const routing = capabilityRoutingForTask(project || {}, task);
  state.reviews = state.reviews || [];
  const skippedCapabilities = new Set(routing.skipped.map((skipped) => skipped.stageKey));
  const skippedStages = reviewStagesForProject(project)
    .filter((stage) => skippedCapabilities.has(capabilityForReviewStage(stage)));
  for (const skipped of skippedStages) {
    if (!task.reviewSubjectSha || !currentReviewCandidateCycle(task)) continue;
    const alreadyRecorded = (state.reviews || []).some((review) => (
      review.taskId === task.id
      && review.stageKey === skipped.key
      && review.subjectSha === task.reviewSubjectSha
      && Number(review.candidateCycle) === currentReviewCandidateCycle(task)
    ));
    if (alreadyRecorded) continue;
    state.reviews.push({
      id: nextId(state.reviews, "review"), taskId: task.id, projectId: task.projectId,
      cycle: currentReviewCycle(task), candidateCycle: currentReviewCandidateCycle(task),
      subjectSha: task.reviewSubjectSha, stageKey: skipped.key, status: skipped.status,
      role: skipped.role, outcome: "skipped", author: "StudioOps Routing",
      body: "Capability is inapplicable under the prototype-fast-lane policy.", createdAt: now,
    });
  }
  if (
    project
    && reviewPolicyForProject(project).leadOwnsFinalDecisionAtLimit
    && reviewCycleAtLimit(project, task)
    && leadReviewCompleteForCycle(state, task, project)
    && stages.filter((stage) => stage.required !== false && !isLeadReviewStage(stage))
      .some((stage) => latestCurrentReviewForStage(state, task, stage)?.outcome === "changes_requested")
  ) {
    return moveTaskToOwnerReview(
      state, task, now, author,
      "Lead finalized the cycle-limit decision while required specialist changes remain unresolved. Owner triage is required; no QA or release approval was granted.",
      actions, "lead requested owner triage for unresolved required review evidence",
      { action: "escalate_cycle_limit_owner_review" },
    );
  }

  for (const stage of stages) {
    const latestReview = latestCurrentReviewForStage(state, task, stage);
    if (latestReview?.outcome === "changes_requested" && project && shouldEscalateChangesToLead(project, task, stage)) {
      return routeChangesRequestedInState(state, task, project, stage, now, author, actions);
    }
    if (!latestReview || latestReview.outcome === "changes_requested") {
      if (task.status !== stage.status || task.assignedAgentRole !== stage.role) {
        setTaskWorkflowState(state, task, {
          status: stage.status,
          assignedAgentRole: stage.role,
          reviewerThreadId: "",
        }, now);
        addAutomationComment(state, task, `Routed to ${stage.label || stage.key}. Reviewer should record approved, skipped, or changes_requested for this review cycle.`, now, author);
        actions.push(`${task.id}: routed to ${stage.role}`);
      }
      return actions;
    }
  }

  if (task.status !== "user_review") {
    moveTaskAfterReviewsComplete(
      state,
      task,
      project,
      now,
      author,
      "All required review stages for this cycle are complete.",
      actions,
    );
  }
  return actions;
}

export function taskWithProject(state, task) {
  return {
    ...task,
    project: state.projects.find((project) => project.id === task.projectId) || null,
    parent: state.tasks.find((item) => item.id === task.parentTaskId) || null,
    children: state.tasks.filter((item) => item.parentTaskId === task.id),
    dependencies: state.tasks.filter((item) => (task.dependsOnTaskIds || []).includes(item.id)),
    comments: state.comments.filter((comment) => comment.taskId === task.id),
    runs: (state.runs || []).filter((run) => run.taskId === task.id),
    reviews: state.reviews.filter((review) => review.taskId === task.id),
    currentRemediationHandoff: currentRemediationHandoff(task),
  };
}

export function functionalDeliveryContract(task = {}) {
  const mode = normalizeDeliveryMode(task.deliveryMode);
  if (mode === "visual-only") {
    return [
      "Delivery mode: visual-only (explicitly scoped)",
      "- Match the supplied visual direction and responsive intent.",
      "- Do not imply that inert controls, fixture data, or placeholder routes are functional.",
      "- Disable or visibly label non-functional interactions, and record the functional follow-up tasks.",
    ].join("\n");
  }
  const prototypeNote = mode === "prototype"
    ? "- A prototype may use local/dev-only adapters, but its limitations must be explicit and production paths must not silently use fixtures."
    : "- Production-shaped behavior is the default; fixtures are allowed only as explicit seeds or development adapters, not as the completed runtime data source.";
  return [
    `Delivery mode: ${mode}`,
    "- A mockup is evidence of presentation and interaction intent; it is not authorization to deliver a static replica.",
    "- Inventory every visible control, route, data region, and state. Primary controls must execute real behavior or be explicitly disabled and labeled as unavailable.",
    "- Define the client/server boundary, source of truth, persistence lifecycle, authorization boundary, and loading/empty/error/retry states for every data-bearing surface.",
    "- Durable user outcomes must survive refresh and process restart. Use migrations, indexes, bounded queries, pagination/limits, and cache or queue infrastructure only when the workload justifies them.",
    "- Keep payloads and rendering work bounded. Record performance budgets or query/response evidence for the core path.",
    "- Run the product locally as a coherent vertical slice and add executable validation that proves the core behavior, not only that components render.",
    prototypeNote,
  ].join("\n");
}

export function modularArchitectureAndValidationContract() {
  return [
    "- Assign every changed source path, route, table, migration, job, event, workflow, deploy surface, and test to one bounded component or an explicitly shared classification.",
    "- For each affected component, identify its owner, public contracts and adapters, owned data, allowed dependency direction, rollback/compatibility boundary, and owned unit, contract, persistence, adapter/browser, and composition test layers.",
    "- Keep business policy in one authoritative component. Reject duplicated policy, god modules, cross-component internal imports or raw data access, dependency cycles, and unowned release-sensitive surfaces.",
    "- Prefer a modular monolith. Microservices, extra databases, brokers, queues, and caches require measured isolation, scale, durability, consistency, or reliability evidence.",
    "- Select validation deterministically from the base/head diff plus an executable ownership and dependency manifest; path-ignore rules alone are not an impact model.",
    "- Fail closed to full regression for shared-kernel, public-contract, identity, authorization, consent, safety, entitlement, schema/migration, event-version, composition-root, dependency/workflow/deployment, multi-component, ambiguous, or unclassified changes.",
    "- Use one stable required aggregate check for selected jobs. A selected failure or cancellation fails it; intentionally unselected components remain neutral and visible.",
    "- Do not emit equivalent push and pull-request validation runs for the same feature head. Protected integration commits retain one complete exact-SHA regression attestation.",
    "- Exact-SHA evidence must bind the source SHA, ownership/dependency manifest digest, selected components, commands, outcomes, durations, retries/skips, environment contract, and artifact digests.",
    "- Promotion and release may reuse successful evidence only when every binding still matches, followed by a concise cross-system smoke. Missing, stale, cross-SHA, malformed, unsuccessful, or environment-mismatched evidence requires full regression and blocks release until valid.",
    "- Impact scoping is additive to project-specific security, privacy, safety, rollback, and release gates; it never waives or narrows them.",
  ].join("\n");
}

function systemsArchitectPrompt(task, project, context) {
  const completionCommand = `node <STUDIOOPS_CLI_PATH> architecture-complete ${task.id} --body "..." --task-ids "task_..."`;
  return `You are the systems architect for StudioOps task ${task.id}.

Model requirement: gpt-5.6-sol
Reasoning requirement: xhigh

Project: ${project.name}
Repository path: ${project.repoPath || "(not recorded)"}
Task type: ${task.type || "feature"}
Parent epic/task: ${context.parent ? `${context.parent.id}: ${context.parent.title}` : "(none)"}

Task:
${task.title}

Description:
${task.description || "(none)"}

User story:
${task.userStory || "(not recorded)"}

Expected outcome:
${task.expectedOutcome || "(not recorded)"}

Supplied assets and context:
${context.attachments}

Acceptance criteria:
${context.criteria}

Project context:
${context.projectContext}

Project standards:
${context.standards}

Project safety rules:
${context.safety}

Context efficiency contract:
${contextEfficiencyContract()}

Modular architecture and impact-scoped validation contract:
${modularArchitectureAndValidationContract()}

Architecture mandate:
- Inspect the actual repository and every supplied mockup, screenshot, logo, and reference before proposing work. Inventory canonical assets and name the exact asset builders must use; never redraw or substitute a supplied logo without an explicit product decision.
- Decompose the experience into functional slices: navigation, screens/components, user interactions, state transitions, data-bearing regions, background work, administration, and failure/recovery paths.
- Define the smallest modern architecture that meets the evidence. Do not add Redis, queues, fanout, services, or caches by fashion; add each only for a stated latency, throughput, consistency, isolation, durability, or operational requirement.
- Define server/runtime boundaries, data ownership, durable persistence, schema and migrations, indexes, query shapes, pagination/limits, API contracts, event/job contracts, cache policy, invalidation, and idempotency where relevant.
- Define authentication, authorization, privacy/consent, secrets, abuse controls, retention, backups/recovery, observability, and audit behavior.
- Define performance budgets: critical payload sizes, query counts, rendering/loading strategy, concurrency assumptions, and what will be measured.
- Define loading, empty, error, offline/retry, and degraded states—not only the happy-path mockup.
- Define the local development and QA path, including seed data, services, health checks, and end-to-end smoke coverage.
- Define bounded component ownership, public contracts, data ownership, dependency direction, rollback boundaries, owned test layers, and the deterministic ownership/dependency manifest that carries those decisions into every child task.
- Define component-only, full-integration, pre-deploy evidence/smoke, total-release-time, and duplicate-workflow-count baselines and target budgets.
- Design one authoritative pull-request validation path and one stable aggregate check. Ambiguous or shared impact must fail closed to full regression, and protected integration evidence must be reusable only at the exact immutable SHA.
- Capture material decisions and rejected alternatives with concise reasons.
- Break broad work into dependency-linked StudioOps child tasks. Each child must include the architectural constraints it consumes, observable acceptance criteria, validation commands/expectations, correct attachments, a narrow lane/work area, \`--parent ${task.id}\`, and \`--architecture-approved\`.
- Declare a dependency only when the downstream implementation cannot be built or validated without the upstream contract or artifact. Do not use parent epics, review gates, release slices, or preferred ordering as hard dependencies; keep those as tracking or candidate-level gates so independent implementation can proceed in parallel.
- Preserve a single coherent architecture across those child tasks. Builders must not independently reinvent infrastructure or data contracts.

Required durable handoff:
1. Create or update the implementation child tasks through the StudioOps CLI.
2. Record a substantive architecture summary and the implementation task IDs with:
   \`${completionCommand}\`
3. At least one governed child task is mandatory for every architecture completion. The child stays non-buildable until this command atomically validates and approves the complete graph.
4. Do not edit product code, open a PR, merge, or deploy. Your deliverable is the durable architecture and executable task graph.

${functionalDeliveryContract(task)}
`;
}

export function generatePrompt(state, taskId, role = "builder") {
  const task = findTask(state, taskId);
  if (!task) throw new Error(`Unknown task: ${taskId}`);
  const project = findProject(state, task.projectId);
  if (!project) throw new Error(`Task has missing project: ${task.projectId}`);
  const criteria = (task.acceptanceCriteria || []).map((item) => `- ${item}`).join("\n") || "- No acceptance criteria recorded yet.";
  const parent = task.parentTaskId ? findTask(state, task.parentTaskId) : null;
  const dependencies = (task.dependsOnTaskIds || [])
    .map((id) => findTask(state, id))
    .filter(Boolean)
    .map((item) => `- ${item.id}: ${item.title}`)
    .join("\n") || "- None recorded.";
  const attachments = renderAttachments(task.attachments);
  const validation = (project.validationCommands || []).map((item) => `- \`${item}\``).join("\n") || "- No validation command recorded.";
  const safety = (project.safetyRules || []).map((item) => `- ${item}`).join("\n") || "- No project-specific safety rules recorded.";
  const context = (project.contextLinks || []).map((item) => `- ${item}`).join("\n") || "- README.md";
  const standards = (project.standards || []).map((item) => `- ${standardReference(item)}`).join("\n") || "- No project-specific standards recorded.";
  const reviewStages = reviewStagesForProject(project);
  const reviewPolicy = reviewPolicyForProject(project);
  const reviewPipeline = reviewStages.length
    ? reviewStages
        .map((stage) => `- ${stage.label || stage.key} (${stage.role})${stage.required ? "" : " optional"}: ${stage.description || stage.status || "No description recorded."}`)
        .join("\n")
    : "- Builder review -> domain review when relevant -> accessibility review for UI work -> lead review -> user review.";
  const reviewPolicyText = [
    `- Maximum routine builder review cycles: ${reviewPolicy.maxBuilderReviewCycles}`,
    `- Reviewers may fix small deterministic issues directly: ${reviewPolicy.reviewerMayFixSmallIssues ? "yes" : "no"}`,
    `- Lead owns final decision at the cycle limit: ${reviewPolicy.leadOwnsFinalDecisionAtLimit ? "yes" : "no"}`,
    `- Trust lead approvals after review completion: ${reviewPolicy.trustLeadApprovals ? "yes, route to QA review instead of per-task owner review" : "no, route to owner review"}`,
    `- Lead-approved integration branch: ${reviewPolicy.integrationBranch || "(not configured)"}`,
  ].join("\n");
  const remediationHandoff = remediationPromptSection(task);
  const candidateIdentity = candidateIdentityPrompt(task);

  if (role === "systems-architect" || role === "architect") {
    return systemsArchitectPrompt(task, project, {
      parent,
      attachments,
      criteria,
      projectContext: context,
      standards,
      safety,
    });
  }

  const normalizedRole = String(role || "").toLowerCase().replaceAll("_", "-");
  if (normalizedRole === "release" || normalizedRole.includes("release-manager") || normalizedRole.includes("promotion")) {
    return `You are the release manager for StudioOps task ${task.id}.

Project: ${project.name}
Repository path: ${project.repoPath || "(not recorded)"}
Protected integration branch: ${reviewPolicy.integrationBranch || "(not configured)"}
Release subject SHA: ${task.reviewSubjectSha || "(not recorded)"}
Feature branch: ${task.branchName || "(not recorded)"}
PR: ${task.prUrl || "(not recorded)"}

Task:
${task.title}

Acceptance criteria:
${criteria}

Project safety rules:
${safety}

Project standards:
${standards}

Configured validation commands:
${validation}

Context efficiency contract:
${contextEfficiencyContract()}

Modular architecture and impact-scoped validation contract:
${modularArchitectureAndValidationContract()}

Release instructions:
- Verify the release or tag SHA is reachable from the protected integration branch and exactly matches the successful QA attestation subject.
- Reuse the complete regression attestation only when its exact SHA, ownership/dependency manifest digest, selected-component set, environment contract, commands, and artifact digests still match.
- When the attestation remains valid, run only concise provenance, health, authorization/wiring, and cross-system smoke checks; do not repeat an unchanged full suite.
- Missing, stale, malformed, cross-SHA, failed, or environment-mismatched evidence blocks promotion or release and requires a new complete regression.
- Preserve every project-specific approval, backup, rollback, security, privacy, safety, and non-destructive deployment gate. Evidence reuse never authorizes production deployment by itself.
- Do not merge, tag, deploy, or waive a gate without the explicit human authorization required by the project workflow.
`;
  }

  if (role !== "builder") {
    const reviewerStage = reviewStages.find((stage) => stage.role === role) || null;
    const reviewerProfile = reviewerProfileForRole(role, reviewerStage);
    return `You are the ${reviewerProfile.label} for StudioOps task ${task.id}.

Project: ${project.name}
Repository path: ${project.repoPath || "(not recorded)"}
Feature branch: ${task.branchName || "(not recorded)"}
PR: ${task.prUrl || "(not recorded)"}
Review subject SHA: ${task.reviewSubjectSha || "(not recorded)"}
Task type: ${task.type || "task"}
Work lane: ${task.lane || task.area || "(inferred by StudioOps)"}
Work areas:
${(task.workAreas || []).map((item) => `- ${item}`).join("\n") || "- Not explicitly scoped."}
Review cycle: ${currentReviewCycle(task)}
Candidate cycle: ${currentReviewCandidateCycle(task)}
Parent epic/task: ${parent ? `${parent.id}: ${parent.title}` : "(none)"}

Task:
${task.title}

Description:
${task.description || "(none)"}

User story:
${task.userStory || "(not recorded)"}

Expected outcome:
${task.expectedOutcome || "(not recorded)"}

Visual/context attachments:
${attachments}

Dependencies:
${dependencies}

Acceptance criteria:
${criteria}

Project safety rules:
${safety}

Project standards:
${standards}

Review pipeline:
${reviewPipeline}

Review loop policy:
${reviewPolicyText}

Current reviewer remediation handoff:
${remediationHandoff}

Exact candidate identity:
${candidateIdentity}

Current-stage evidence (bounded):
${currentStageEvidencePrompt(state, task, role)}

Context efficiency contract:
${contextEfficiencyContract()}

Functional delivery contract:
${functionalDeliveryContract(task)}

Modular architecture and impact-scoped validation contract:
${modularArchitectureAndValidationContract()}

Review instructions:
- Review as a senior engineer in the ${reviewerProfile.domain} lane.
- Use \`show-task ${task.id}\` (or \`--json\`) only for read-only task inspection. Use \`status ${task.id} --status <canonical-status>\` only for an intentional status mutation; never omit \`--status\`.
- Lead with concrete findings ordered by severity.
- Focus especially on:
${reviewerProfile.focus.map((item) => `  - ${item}`).join("\n")}
- Still check scope, behavior, tests, security, privacy, and maintainability.
- Check the listed project standards and fail the task for material violations.
- Reject god modules, duplicated policy, cross-component internal imports or raw data access, dependency cycles, unowned release surfaces, ambiguous impact classified as narrow, and unjustified microservice or database proliferation.
- Verify the builder's exact-SHA evidence identifies changed and transitively affected components, the deterministic classifier input/output, selected commands, outcomes, timings, and any full-regression escalation.
- For data/backend changes, check query shape, indexes, pagination, migrations, and privacy boundaries.
- For frontend/UI changes, check responsive behavior, accessibility, visual hierarchy, component reuse, content editability, and browser console/runtime errors.
- For accessibility review, check color contrast, readable typography, focus-visible states, keyboard tab order, semantic headings, link and button names, alt text, title text, form labels, ARIA use, and screen-reader basics across mobile, tablet, and desktop.
- For consent-sensitive features, check opt-in, revocation, transparency, retention, and data minimization.
- For deployment/release workflow changes, fail unsafe patterns where PR merges or integration branch pushes deploy production by default, release/tag deploys do not verify the commit is reachable from the protected integration branch, manual dispatch can mutate production without a dry-run/preview default and explicit emergency approval path, or production sync can broadly delete runtime state.
- Confirm whether the acceptance criteria are met.
- Confirm the task has branch/PR context and builder notes when implementation work was done.
- Confirm whether this PR has one primary task or intentionally covers multiple tasks. If it covers multiple tasks, verify each linked task has clear complete/partial scope notes.
- If you find small deterministic issues and the project policy allows reviewer fixes, fix them directly on the PR branch, run relevant validation, comment with exactly what changed, then continue the review.
- If a reviewer fix changes the source SHA, update the task's review subject to the new full SHA. StudioOps will preserve the builder review cycle, advance the candidate cycle, invalidate prior-candidate approvals, and restart at the earliest required review lane. Do not record a later-lane approval until automation routes the new candidate back to that lane.
- Use \`changes_requested\` only for material, risky, ambiguous, security/privacy-sensitive, or product-shaping problems that should not be quietly fixed inside review.
- Do not create an endless builder-review loop. If this is review cycle ${reviewPolicy.maxBuilderReviewCycles} or later, routine bounce-backs are exhausted.
- At or beyond the review-cycle limit, non-lead reviewers should record \`changes_requested\` only for material unresolved issues; StudioOps will route the task to lead review for the final decision.
- At or beyond the review-cycle limit, the lead reviewer should make the final call: fix and approve, approve with residual risk documented, or hand the task to the human owner if it is unsafe or genuinely blocked. Do not send it back for another routine builder pass.
- Record the result with \`studioops review ${task.id} --stage ${reviewerProfile.stageHint} --subject-sha ${task.reviewSubjectSha || "<full-head-sha>"} --candidate-cycle ${currentReviewCandidateCycle(task) || "<candidate-cycle>"} --outcome approved|skipped|changes_requested --body "..."\`
- Use \`changes_requested\` for material issues and include concrete findings.
- Use \`skipped\` only when this review lane truly has no relevant surface.
- Use \`approved\` when this lane is complete, with validation reviewed and residual risk summarized.
`;
  }

  return `You are the builder for StudioOps task ${task.id}.

Project: ${project.name}
Repository path: ${project.repoPath || "(not recorded)"}
Default branch: ${project.defaultBranch || "main"}
Suggested branch: ${task.branchName || `codex/${project.key}-${task.id}-${slugify(task.title)}`}
Task type: ${task.type || "task"}
Work lane: ${task.lane || task.area || "(inferred by StudioOps)"}
Work areas:
${(task.workAreas || []).map((item) => `- ${item}`).join("\n") || "- Not explicitly scoped."}
Review cycle: ${currentReviewCycle(task)}
Parent epic/task: ${parent ? `${parent.id}: ${parent.title}` : "(none)"}

Before editing:
- Use these project-context references selectively. Do not read whole files; locate relevant headings or symbols and read bounded excerpts (normally no more than 80 lines or 8 KB per command):
${context}
- Use these project-standard references selectively under the same bounded-read rule:
${standards}
- Apply these project safety rules without rereading unchanged material already supplied in this prompt:
${safety}

Review loop policy:
${reviewPolicyText}

Current reviewer remediation handoff:
${remediationHandoff}

Exact candidate identity:
${candidateIdentity}

Current-stage evidence (bounded):
${currentStageEvidencePrompt(state, task, role)}

Context efficiency contract:
${contextEfficiencyContract()}

Task:
${task.title}

Description:
${task.description || "(none)"}

User story:
${task.userStory || "(not recorded)"}

Expected outcome:
${task.expectedOutcome || "(not recorded)"}

Visual/context attachments:
${attachments}

Dependencies:
${dependencies}

Acceptance criteria:
${criteria}

Validation commands:
${validation}

Functional delivery contract:
${functionalDeliveryContract(task)}

Modular architecture and impact-scoped validation contract:
${modularArchitectureAndValidationContract()}

Builder instructions:
- Use 'show-task ${task.id}' (or '--json') for read-only task inspection. Use 'status ${task.id} --status builder_review --subject-sha <full-head-sha>' for the builder handoff so the exact SHA is persisted atomically; use 'status ${task.id} --status <canonical-status>' for other intentional status mutations; never omit '--status'.
- Create or switch to the feature branch.
- For UI or bug tasks, inspect referenced images, screenshots, and mockups before editing.
- For UI tasks, implement and verify mobile, tablet, and desktop behavior unless the task explicitly scopes one breakpoint only.
- For repeated UI, prefer shared components/templates and Sass tokens/mixins/classes over page-specific copies.
- For data/backend tasks, consider query shape, indexes, pagination, migrations, and realistic data volume.
- For location, auth, social, notification, behavioral analytics, personalization, AI training, or persuasion/coaching features, define the consent path, opt-out/revocation behavior, data minimization, and privacy notes before implementation.
- For deployment/release tasks, keep PR and protected integration branch workflows to validation, artifacts, previews, or staging by default; require production deployment to run only from explicit releases/tags with safety checks; verify the release/tag commit is reachable from the protected integration branch; make \`workflow_dispatch\` dry-run/preview unless explicitly approved for an emergency production path; and avoid broad delete/sync cleanup against production.
- Record the owning component, public contracts, owned data, dependency direction, rollback boundary, owned test layers, changed and transitively affected components, classifier decision, selected commands, exact SHA, outcomes, timings, and full-regression reason when escalation applies.
- Keep changes scoped to this task.
- Keep changes inside the task's lane and work areas. If you need to touch files outside that scope, add a StudioOps comment and either create a dependent task or explain why the scope must expand.
- Do not commit secrets, private customer data, or unrelated refactors.
- Run validation before reporting ready.
- Commit and push only if the user/project workflow asks for that.
- Link the feature branch and pull request on the task when available.
- Add a task comment with changed files, validation results, known gaps, PR link, and next review step.
- Move the task to \`builder_review\` only after the branch, exact full head SHA, validation notes, and builder comment are present. Use \`status ${task.id} --status builder_review --subject-sha <full-head-sha>\` so the SHA is persisted atomically with the transition. GitHub workflows also require the PR URL; local workflows must leave the PR URL empty.
`;
}

function reviewerProfileForRole(role, stage = null) {
  const normalized = String(role || "reviewer").toLowerCase().replaceAll("_", "-");
  const stageHint = String(stage?.key || "").trim();
  if (normalized.includes("backend")) {
    return {
      label: "backend reviewer",
      domain: "backend/data/security",
      stageHint: stageHint || "backend",
      focus: [
        "API contracts and error handling",
        "data model ownership, migrations, indexes, pagination, and query shape",
        "auth/session handling, PII protection, secrets, consent, and auditability",
        "background jobs, queues, deployment impact, and operational risk",
      ],
    };
  }
  if (normalized.includes("frontend")) {
    return {
      label: "frontend reviewer",
      domain: "frontend/product UI",
      stageHint: stageHint || "frontend",
      focus: [
        "mockup fidelity, visual hierarchy, spacing, typography, and interaction quality",
        "mobile, tablet, desktop, direct URL refresh, and no horizontal overflow",
        "component reuse, Sass/design-system consistency, content editability, and no one-off UI copies",
        "accessibility, semantic HTML, loading/empty/error states, and browser console health",
      ],
    };
  }
  if (normalized.includes("accessibility") || normalized.includes("a11y")) {
    return {
      label: "accessibility expert reviewer",
      domain: "accessibility/a11y product UI",
      stageHint: stageHint || "accessibility",
      focus: [
        "WCAG-oriented color contrast, readable typography, non-color-only states, and zoom-safe text",
        "visible focus states, keyboard reachability, logical tab order, skip/escape behavior, and no keyboard traps",
        "semantic headings, landmarks, link names, button names, form labels, title text, and accessible error text",
        "informative alt text, decorative image handling, restrained ARIA use, and screen-reader basics",
        "mobile, tablet, and desktop accessibility coverage, including responsive navigation and dialogs",
      ],
    };
  }
  if (
    normalized.includes("regression")
    || normalized === "qa-reviewer"
    || stage?.status === "regression_review"
  ) {
    return {
      label: stage?.label ? `${stage.label} reviewer` : "regression QA reviewer",
      domain: "release regression/QA",
      stageHint: stageHint || "regression",
      focus: [
        "the exact candidate commit and every mandatory journey in the project regression standard",
        "missing, skipped, stale, fixture-only, or otherwise non-production-shaped regression evidence",
        "repeatability, test isolation, realistic state transitions, and clear failure diagnostics",
        "release and rollback risk without merging or deploying production",
      ],
    };
  }
  return {
    label: "primary team lead reviewer",
    domain: "product/architecture/release",
    stageHint: stageHint || "lead",
    focus: [
      "acceptance criteria, product intent, scope control, and user-facing risk",
      "whether backend, frontend, and accessibility reviews are complete or explicitly waived",
      "cross-cutting architecture, security/privacy posture, deployment safety, and rollback path",
      "whether the PR should move to QA/user review, needs changes, or be split into smaller PRs",
    ],
  };
}

function slugify(value) {
  return String(value || "task")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "task";
}

// Public hosted RC persistence facade. Authority is an executable, trusted
// composition-root dependency, separate from input JSON. No qa-release internal
// import or reverse component dependency; the port is implemented by its pure authority.
const HOSTED_RC_HISTORY_LIMIT = 128;
function hostedRcError(code) { const error = new Error(code); error.code = code; throw error; }
function hostedRcReviewState(reviews) {
  // Internal storage fingerprints retain revocation/change detection without
  // copying review prose, source excerpts or identities into hosted metadata.
  return reviews.map((row) => ({ id: row.id,
    payloadDigest: createHash("sha256").update(JSON.stringify(row)).digest("hex") }));
}
function hostedRcAuthority(authority, method) {
  if (typeof authority?.[method] !== "function" || typeof authority?.digest !== "function") hostedRcError("authority_required");
}
function nextHostedRcRecord(previous) {
  const value = previous ? structuredClone(previous) : {
    schemaVersion: "studioops.hosted-rc-state.v1", version: 0, generation: 0,
    policies: [], evidence: [], qualifications: [], audit: [], activePolicyDigest: "",
  };
  if (value.schemaVersion !== "studioops.hosted-rc-state.v1") hostedRcError("evidence_malformed");
  value.version += 1;
  return value;
}
function appendHostedRcHistory(record, field, value) {
  if (record[field].length >= HOSTED_RC_HISTORY_LIMIT) hostedRcError("history_limit");
  record[field].push(value);
}
function requireHostedRcCandidate(verified, coordinates) {
  const { candidate, project } = coordinates;
  if (!candidate || candidate.id !== verified.evidence.binding.candidateId
    || candidate.manifestDigest !== verified.evidence.binding.manifestDigest
    || candidate.manifest.integration.sha !== verified.evidence.binding.integrationSha) hostedRcError("candidate_mismatch");
  if (candidate.projectId !== verified.evidence.binding.projectId) hostedRcError("project_mismatch");
  if (project.hostedRc?.activePolicyDigest !== verified.policyDigest) hostedRcError("policy_mismatch");
  if (candidate.invalidation || candidate.qaRevocationIntent || candidate.qaRevocationSettlement) hostedRcError("revoked");
}

export async function recordReleaseQaPolicy(input, authority) {
  hostedRcAuthority(authority, "verifyPolicy");
  return mutateHostedRcAggregate({ projectId: input.projectId, expectedVersion: input.expectedVersion }, (coordinates) => {
    const policy = authority.verifyPolicy(input, coordinates);
    const digest = authority.digest(policy);
    if (coordinates.record?.activePolicyDigest === digest) return { record: coordinates.record, value: { policyDigest: digest, idempotent: true } };
    const record = nextHostedRcRecord(coordinates.record);
    const prior = record.policies.at(-1);
    if (prior && policy.revision <= prior.policy.revision) hostedRcError("policy_mismatch");
    record.activePolicyDigest = digest;
    record.generation += 1;
    appendHostedRcHistory(record, "policies", { digest, policy, proof: input.proof });
    appendHostedRcHistory(record, "audit", { type: "release_qa_policy_recorded.v1", digest, generation: record.generation });
    return { record, value: { policyDigest: digest, idempotent: false } };
  });
}
export async function appendHostedRcEvidence(input, authority) {
  hostedRcAuthority(authority, "verifyEvidence");
  return mutateHostedRcAggregate(input, (coordinates) => {
    const verified = authority.verifyEvidence(input, coordinates);
    requireHostedRcCandidate(verified, coordinates);
    const digest = verified.evidenceDigest;
    const existing = coordinates.record?.evidence.find((e) => e.digest === digest);
    if (existing) return { record: coordinates.record, value: { evidenceDigest: digest, idempotent: true } };
    const record = nextHostedRcRecord(coordinates.record);
    appendHostedRcHistory(record, "evidence", { digest, evidence: verified.evidence, proof: input.proof });
    appendHostedRcHistory(record, "audit", { type: "hosted_rc_evidence_appended.v1", digest, generation: record.generation });
    return { record, value: { evidenceDigest: digest, idempotent: false } };
  });
}
export async function recordReleaseQualification(input, authority) {
  hostedRcAuthority(authority, "qualify");
  hostedRcAuthority(authority, "verifyEvidence");
  return mutateHostedRcAggregate(input, (coordinates) => {
    const saved = coordinates.record?.evidence.find((e) => e.digest === input.evidenceDigest);
    if (!saved) hostedRcError("evidence_missing");
    const verified = authority.verifyEvidence(saved, coordinates);
    requireHostedRcCandidate(verified, coordinates);
    assertHostedOwnerQaCurrent(coordinates);
    const qualification = authority.qualify(saved, coordinates);
    const hostedPacket = coordinates.record?.packets?.at(-1)?.packet;
    if (hostedPacket) {
      hostedRcAuthority(authority, "ownerPacket");
      if (authority.digest(authority.ownerPacket(saved, coordinates)) !== authority.digest(hostedPacket)) hostedRcError("candidate_mismatch");
    }
    if (coordinates.candidate.qaDecision?.outcome !== "passed"
      || (hostedPacket?.packetDigest || coordinates.candidate.qaPacket?.packetDigest) !== qualification.ownerPacketDigest
      || authority.digest(coordinates.candidate.qaDecision) !== qualification.decisionDigest) hostedRcError("owner_decision_missing");
    if (qualification.revocationGeneration !== coordinates.record.generation) hostedRcError("revoked");
    if (qualification.policyDigest !== coordinates.project.hostedRc.activePolicyDigest) hostedRcError("policy_mismatch");
    const digest = authority.digest(qualification);
    // Clock progress during a retry is not a new qualification input. Preserve
    // the first immutable receipt after re-verifying current authority above.
    const { qualifiedAt: ignoredQualifiedAt, ...identity } = qualification;
    const identityDigest = authority.digest(identity);
    const existing = coordinates.record.qualifications.find((q) => {
      const { qualifiedAt: ignoredPreviousTime, ...previousIdentity } = q.qualification;
      return authority.digest(previousIdentity) === identityDigest;
    });
    if (existing) return { record: coordinates.record,
      value: { qualification: existing.qualification, digest: existing.digest, idempotent: true } };
    const record = nextHostedRcRecord(coordinates.record);
    appendHostedRcHistory(record, "qualifications", { digest, qualification,
      ...(hostedPacket ? { decisionObservation: authority.decisionObservation(coordinates),
        observation: authority.hostedObservation() } : {}),
      reviewState: hostedRcReviewState(coordinates.reviews),
      projectPolicyGeneration: coordinates.project.hostedRc.generation });
    appendHostedRcHistory(record, "audit", { type: "release_qualification_recorded.v1", digest, generation: record.generation });
    return { record, value: { qualification, digest, idempotent: false } };
  });
}
/** Read-only public adapter coordinates; no raw SQL or database writer escapes. */
export async function readHostedQaCoordinates(projectId, candidateId) {
  const result = await readHostedRcAggregate(projectId, candidateId, true);
  return { ...result, record: result.candidate?.hostedRc || null };
}

function assertHostedOwnerQaCurrent({ project, candidate, bundle, tasks, dependencyTasks = [], reviews }) {
  return assertCurrentOwnerQaPacket({ projects: [project], tasks: [...tasks, ...dependencyTasks], reviews,
    qaBundles: bundle ? [bundle] : [] }, candidate, bundle);
}

export async function recordHostedRcOwnerPacket(input, authority) {
  hostedRcAuthority(authority, "verifyEvidence");
  hostedRcAuthority(authority, "ownerPacket");
  return mutateHostedRcAggregate(input, (coordinates) => {
    const saved = coordinates.record?.evidence.find((e) => e.digest === input.evidenceDigest);
    if (!saved) hostedRcError("evidence_missing");
    requireHostedRcCandidate(authority.verifyEvidence(saved, coordinates), coordinates);
    assertHostedOwnerQaCurrent(coordinates);
    const packet = authority.ownerPacket(saved, coordinates);
    const digest = authority.digest(packet);
    const existing = coordinates.record?.packets?.at(-1);
    if (existing?.digest === digest) return { record: coordinates.record, value: { packet, idempotent: true } };
    const record = nextHostedRcRecord(coordinates.record);
    record.packets ||= [];
    appendHostedRcHistory(record, "packets", { digest, packet });
    appendHostedRcHistory(record, "audit", { type: "hosted_owner_packet_recorded.v1", digest, generation: record.generation });
    return { record, value: { packet, idempotent: false } };
  });
}
export async function invalidateReleaseQualification(input, authority) {
  hostedRcAuthority(authority, "verifyRevocation");
  return mutateHostedRcAggregate(input, (coordinates) => {
    const revocation = authority.verifyRevocation(input, coordinates);
    const digest = authority.digest(revocation);
    if (coordinates.record?.audit.some((a) => a.type === "release_qualification_revoked.v1" && a.digest === digest)) {
      return { record: coordinates.record, value: { generation: coordinates.record.generation, idempotent: true } };
    }
    const record = nextHostedRcRecord(coordinates.record);
    if (revocation.generation !== record.generation + 1) hostedRcError("revoked");
    record.generation = revocation.generation;
    appendHostedRcHistory(record, "audit", { type: "release_qualification_revoked.v1", digest,
      generation: record.generation, revocation, proof: input.proof });
    return { record, value: { generation: record.generation, idempotent: false } };
  });
}
export async function getReleaseQaPolicy(projectId) {
  const { project, queryCount } = await readHostedRcAggregate(projectId);
  return { policy: project.hostedRc?.policies.at(-1)?.policy || null, policyDigest: project.hostedRc?.activePolicyDigest || "",
    version: project.hostedRc?.version || 0, generation: project.hostedRc?.generation || 0, queryCount };
}
export async function getHostedRcEvidence(projectId, candidateId, evidenceDigest) {
  const { candidate, queryCount } = await readHostedRcAggregate(projectId, candidateId);
  const saved = candidate.hostedRc?.evidence.find((e) => e.digest === evidenceDigest);
  return { evidence: saved?.evidence || null, proof: saved?.proof || null, version: candidate.hostedRc?.version || 0, queryCount };
}
export async function listHostedRcEvidence(projectId, candidateId, options = {}) {
  const limit = options.limit ?? 50, offset = options.offset ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 || !Number.isSafeInteger(offset) || offset < 0) hostedRcError("evidence_malformed");
  const { candidate, queryCount } = await readHostedRcAggregate(projectId, candidateId);
  const entries = candidate.hostedRc?.evidence || [];
  const items = entries.slice(offset, offset + limit).map(({ digest, evidence }) => ({ digest,
    candidateId, projectId, capturedAt: evidence.capturedAt, expiresAt: evidence.expiresAt,
    result: evidence.result, origin: evidence.environment.origin, policyDigest: evidence.policyDigest }));
  return { items, nextOffset: offset + limit < entries.length ? offset + limit : null,
    version: candidate.hostedRc?.version || 0, queryCount };
}
/** Display/query status only. Production adapters must re-evaluate fresh observations immediately before activation. */
export async function getCurrentReleaseQualification(projectId, candidateId, options = {}) {
  const { project, candidate, bundle, tasks, dependencyTasks, reviews, queryCount } = await readHostedRcAggregate(projectId, candidateId, true);
  const saved = candidate.hostedRc?.qualifications.at(-1);
  const version = candidate.hostedRc?.version || 0;
  if (!saved) return { qualification: null, reason: "qualification_missing", version, queryCount };
  const q = saved.qualification;
  let reason = "qualified";
  if (candidate.invalidation || candidate.qaRevocationIntent || candidate.qaRevocationSettlement
    || q.revocationGeneration !== candidate.hostedRc.generation) reason = "revoked";
  else if (q.policyDigest !== project.hostedRc?.activePolicyDigest
    || saved.projectPolicyGeneration !== project.hostedRc?.generation) reason = "policy_mismatch";
  else if (JSON.stringify(saved.reviewState) !== JSON.stringify(hostedRcReviewState(reviews))) reason = "review_changed";
  else if (Date.parse(q.expiresAt) <= (options.nowMs ?? Date.now())) reason = "evidence_stale";
  if (reason === "qualified") {
    try { assertHostedOwnerQaCurrent({ project, candidate, bundle, tasks, dependencyTasks, reviews }); }
    catch { reason = "owner_packet_changed"; }
  }
  return { qualification: reason === "qualified" ? q : null, historicalDigest: saved.digest, reason, version, queryCount };
}

function runtimeActivationError(code) { const error = new Error(`Hosted runtime activation blocked: ${code}`); error.code = code; throw error; }
function assertRuntimeIdle(coordinates) {
  if (coordinates.activeRuns.length) runtimeActivationError("active_workers");
  for (const field of ["promotionAttemptClaims", "qaIntegrationAttemptClaims"]) {
    if (Object.values(coordinates.meta[field] || {}).some((c) => c?.status === "active" && Date.parse(c.expiresAt) > Date.now())) {
      runtimeActivationError("active_workflow_claim");
    }
  }
}
function runtimeLease(coordinates, input, operation) {
  if (input.action !== "finish") assertRuntimeIdle(coordinates);
  const current = coordinates.meta.selfUpdateLease;
  const active = current && Date.parse(current.expiresAt) > Date.now();
  const expectedId = operation?.leaseId || input.leaseId;
  if (input.action === "recover" && (!current || current.id !== expectedId)) runtimeActivationError("maintenance_lease_mismatch");
  if (input.action === "recover" && current && String(current.ownerPid) !== String(process.pid)) {
    try { process.kill(Number(current.ownerPid), 0); runtimeActivationError("maintenance_owner_active"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  } else if (active) {
    if (current.id !== expectedId || String(current.ownerPid) !== String(process.pid)) runtimeActivationError("maintenance_lease_mismatch");
    return current;
  }
  if (input.action === "commit" || input.action === "finish") runtimeActivationError("maintenance_lease_expired");
  const now = Date.now();
  const lease = { id: `runtime_${randomUUID()}`, ownerPid: String(process.pid), startedAt: new Date(now).toISOString(),
    expiresAt: operation?.orchestration ? "9999-12-31T23:59:59.999Z" : new Date(now + 10 * 60 * 1000).toISOString(), reason: "qualified runtime cutover" };
  coordinates.meta.selfUpdateLease = lease;
  if (operation) operation.ownsLease = true;
  return lease;
}
function assertRuntimeAdmission(coordinates, admission, target) {
  if (typeof admission?.assertCurrent !== "function") runtimeActivationError("authority_required");
  assertHostedOwnerQaCurrent(coordinates);
  const q = admission.assertCurrent(coordinates);
  const saved = coordinates.record?.qualifications.at(-1)?.qualification;
  if (!saved || saved.evidenceDigest !== q.evidenceDigest || saved.inputsDigest !== q.inputsDigest
    || saved.ownerPacketDigest !== q.ownerPacketDigest || saved.decisionDigest !== q.decisionDigest
    || saved.revocationGeneration !== q.revocationGeneration) runtimeActivationError("qualification_missing");
  if (q.binding.projectId !== target.projectId || q.binding.repository !== target.repository
    || q.binding.sourceSha !== target.sourceSha || q.binding.integrationSha !== target.sourceSha
    || q.binding.artifactDigest !== target.artifactDigest || q.binding.provenanceDigest !== target.provenanceDigest) runtimeActivationError("artifact_mismatch");
  return q;
}

/** Executable runtime adapter port; authority is never accepted from request JSON. */
export async function prepareRuntimeActivationRecord(input, admission, filesystem) {
  return mutateRuntimeActivationState(input, (coordinates) => {
    const qualification = assertRuntimeAdmission(coordinates, admission, input.target);
    const operations = coordinates.meta.runtimeActivationOperations ||= {};
    if (Object.values(operations).some((op) => op.target.runtimeRoot === input.target.runtimeRoot
      && ["prepared", "activated"].includes(op.status))) runtimeActivationError("recovery_required");
    if (Object.keys(operations).length >= 128) runtimeActivationError("history_limit");
    const lease = runtimeLease(coordinates, input);
    if (input.orchestration) lease.expiresAt = "9999-12-31T23:59:59.999Z";
    const targetDatabase = input.targetDatabase || DATABASE_FILE;
    if (targetDatabase !== DATABASE_FILE) {
      const databases = (input.maintenanceRoots || []).map((root) => path.join(path.resolve(root), "data", "mission-control.sqlite3"));
      if (!input.leaseId || lease.id !== input.leaseId || !databases.includes(DATABASE_FILE) || !databases.includes(targetDatabase)) {
        runtimeActivationError("authority_root_changed");
      }
    }
    const operation = { schemaVersion: "studioops.runtime-activation.v1", id: input.id, projectId: input.projectId,
      candidateId: input.candidateId, target: structuredClone(input.target), releasePath: input.releasePath,
      previous: structuredClone(input.previous), qualification, contractDigest: admission.contractDigest,
      maintenanceRoots: structuredClone(input.maintenanceRoots || []),
      authorityDatabase: DATABASE_FILE,
      targetDatabase,
      orchestration: input.orchestration || null,
      status: "prepared", leaseId: lease.id, initialLeaseId: lease.id, ownsLease: lease.id !== input.leaseId, preparedAt: new Date().toISOString() };
    operation.bindingDigest = createHash("sha256").update(JSON.stringify(operation)).digest("hex");
    filesystem.prepare(structuredClone(operation), () => assertRuntimeAdmission(coordinates, admission, operation.target));
    operations[operation.id] = operation;
    return { value: structuredClone(operation) };
  });
}

export async function getRuntimeActivationOperation(id) { return readRuntimeActivationOperation(id); }

/** Only a qualified, recorded exact operation can reach the synchronous rename.
 * Runtime supplies a fixed filesystem adapter, never a submitted shell callback.
 */
export async function commitRuntimeActivationRecord(input, admission, filesystem) {
  return mutateRuntimeActivationState(input, (coordinates) => {
    const operation = coordinates.meta.runtimeActivationOperations?.[input.id];
    if (!operation || operation.status !== "prepared") runtimeActivationError("recovery_required");
    runtimeLease(coordinates, { action: "commit" }, operation);
    const qualification = assertRuntimeAdmission(coordinates, admission, operation.target);
    if (operation.contractDigest !== admission.contractDigest || operation.qualification.inputsDigest !== qualification.inputsDigest
      || operation.qualification.evidenceDigest !== qualification.evidenceDigest) runtimeActivationError("qualification_changed");
    operation.activationQualification = qualification;
    operation.activationObservation = admission.authority.hostedObservation();
    const undo = filesystem.activate(structuredClone(operation), () => {
      runtimeLease(coordinates, { action: "commit" }, operation);
      assertRuntimeAdmission(coordinates, admission, operation.target);
    });
    operation.status = "activated";
    operation.activatedAt = new Date().toISOString();
    return { value: structuredClone(operation), undo };
  });
}

export async function recoverRuntimeActivationRecord(input, filesystem) {
  return mutateRuntimeActivationState(input, (coordinates) => {
    const operation = coordinates.meta.runtimeActivationOperations?.[input.id];
    if (!operation || !["prepared", "activated", "recovered", "completed", "rolled_back"].includes(operation.status)) runtimeActivationError("recovery_not_permitted");
    filesystem.assertRecoverable(structuredClone(operation));
    const lease = runtimeLease(coordinates, { action: "recover" }, operation);
    if (operation.leaseId !== lease.id) {
      operation.previousLeaseIds = [...new Set([...(operation.previousLeaseIds || []), operation.leaseId])];
      if (operation.previousLeaseIds.length > 16) runtimeActivationError("history_limit");
      operation.previousLeaseId = operation.leaseId;
      operation.recoveryLease = structuredClone(lease);
    }
    operation.leaseId = lease.id;
    filesystem.recover(structuredClone(operation));
    operation.status = "recovered";
    operation.recoveredAt = new Date().toISOString();
    // The caller resumes the previous workers before completing the operation.
    return { value: structuredClone(operation) };
  });
}

export async function confirmRuntimeActivationRecord(input, filesystem) {
  return mutateRuntimeActivationState(input, (coordinates) => {
    const operation = coordinates.meta.runtimeActivationOperations?.[input.id];
    if (!operation || !["activated", "recovered"].includes(operation.status)) runtimeActivationError("recovery_not_permitted");
    runtimeLease(coordinates, { action: "commit" }, operation);
    filesystem.confirm(structuredClone(operation));
    return { value: structuredClone(operation) };
  });
}

export async function finishRuntimeActivationRecord(input, filesystem) {
  return mutateRuntimeActivationState(input, (coordinates) => {
    const operation = coordinates.meta.runtimeActivationOperations?.[input.id];
    if (!operation || !["activated", "recovered"].includes(operation.status)) runtimeActivationError("recovery_not_permitted");
    runtimeLease(coordinates, { action: "finish" }, operation);
    filesystem.finish(structuredClone(operation));
    operation.status = operation.status === "activated" ? "completed" : "rolled_back";
    operation.finishedAt = new Date().toISOString();
    return { value: structuredClone(operation) };
  });
}

export async function settleRuntimeActivationRecord(input, filesystem) {
  return mutateRuntimeActivationState(input, (coordinates) => {
    const operation = coordinates.meta.runtimeActivationOperations?.[input.id];
    if (!operation || !["completed", "rolled_back"].includes(operation.status)) runtimeActivationError("recovery_not_permitted");
    operation.settledAt = new Date().toISOString();
    filesystem.settle(structuredClone(operation));
    if (operation.ownsLease && !operation.orchestration && coordinates.meta.selfUpdateLease?.id === operation.leaseId) delete coordinates.meta.selfUpdateLease;
    return { value: structuredClone(operation) };
  });
}

/** Journal-only orchestration transitions share the runtime operation fence. */
export async function runtimeOrchestrationRecord(input, filesystem) {
  return mutateRuntimeActivationState(input, (coordinates) => {
    const operation = coordinates.meta.runtimeActivationOperations?.[input.id];
    if (!operation?.orchestration || operation.settledAt) runtimeActivationError("recovery_not_permitted");
    const lease = runtimeLease(coordinates, { action: input.recover ? "recover" : "commit" }, operation);
    if (operation.leaseId !== lease.id) {
      operation.previousLeaseIds = [...new Set([...(operation.previousLeaseIds || []), operation.leaseId])];
      if (operation.previousLeaseIds.length > 16) runtimeActivationError("history_limit");
      operation.previousLeaseId = operation.leaseId; operation.recoveryLease = structuredClone(lease);
    }
    operation.leaseId = lease.id;
    filesystem(structuredClone(operation));
    return { value: structuredClone(operation) };
  });
}

/** Terminal orchestration cleanup cannot regain activation or rollback authority. */
export async function closeRuntimeOrchestrationRecord(input, filesystem) {
  return mutateRuntimeActivationState(input, (coordinates) => {
    const operation = coordinates.meta.runtimeActivationOperations?.[input.id];
    if (!operation?.orchestration || !operation.settledAt || operation.closedAt) runtimeActivationError("recovery_not_permitted");
    const lease = coordinates.meta.selfUpdateLease;
    if (lease) {
      if (lease.id !== operation.leaseId) runtimeActivationError("maintenance_lease_mismatch");
      if (String(lease.ownerPid) !== String(process.pid)) {
        try { process.kill(Number(lease.ownerPid), 0); runtimeActivationError("maintenance_owner_active"); }
        catch (error) { if (error.code !== "ESRCH") throw error; }
      }
    }
    operation.closedAt = new Date().toISOString();
    filesystem(structuredClone(operation));
    if (lease) delete coordinates.meta.selfUpdateLease;
    return { value: structuredClone(operation) };
  });
}

/** Only seals already-committed cleanup; it never acquires a recovery lease. */
export async function sealRuntimeOrchestrationRecord(input, filesystem) {
  return mutateRuntimeActivationState(input, (coordinates) => {
    const operation = coordinates.meta.runtimeActivationOperations?.[input.id];
    if (!operation?.orchestration || !operation.settledAt || !operation.closedAt) runtimeActivationError("recovery_not_permitted");
    filesystem(structuredClone(operation));
    return { value: structuredClone(operation) };
  });
}
