import { mutateNativeWorkspaceState, withStateDatabaseRead } from "./state-database.js";
import { createWriteStream, existsSync } from "node:fs";
import { chmod, mkdir, readFile, readdir, rm, lstat, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
  cleanupGitHubAppAuth,
  createSecretRedactor,
  formatGitHubAppAuthForLog,
  formatGitHubAppAuthForPrompt,
  appendGitConfigParameters,
  githubAppAuthEnv,
  githubAppAuthSecrets,
  parseGitHubRepoUrl,
  prepareGitHubAppAuth,
  redactSecrets,
} from "./github-app-auth.js";
import { withGitRepositoryLock } from "./git-lock.js";
import { activeSelfUpdateLease } from "./self-update-lease.js";
import {
  applyGitHubRemoteRecoveryProbeResult,
  architectureIsCompleteInState,
  claimDueGitHubRemoteRecoveryProbes,
  currentReviewCandidateCycle,
  reviewMatchesCurrentCandidate,
  diskPressureIncidentIsActive,
  claimRunWorkspaceCandidates,
  claimRunWorkspaceCandidatesInState,
  eligibleRunWorkspaceSnapshots,
  eligibleRunWorkspaceSnapshotsInState,
  finalizeRunWorkspaceCleanup,
  finalizeRunWorkspaceCleanupInState,
  releaseRunWorkspaceCleanup,
  releaseRunWorkspaceCleanupInState,
  DATA_DIR,
  findProject,
  findTask,
  mutateState,
  mutateRunClaimState,
  readState,
  renewGitHubRemoteRecoveryProbeLease,
  scheduleGitHubRemoteRecoveryProbeInState,
  taskHasExactReviewSubject,
  persistCreditAdmissionPauseInState,
  recoverCreditAdmissionPauseInState,
} from "./store.js";
import {
  DEFAULT_RUN_OUTPUT_GUARD,
  loadConfig,
  canonicalCreditPolicyConfig,
  normalizeRunOutputGuard,
  normalizeWorkspaceRetention,
} from "./config.js";
import { assessCreditAdmission, getCodexCreditSnapshot } from "./credit-policy.js";
import { createCreditReservationPlan, creditFallbackAttemptKey, assessCreditReservation,
  releaseQueuedCreditReservation, recordCreditClaim, commitPrepaidCreditClaimInState, sanitizedCreditAdmission, updateCreditExhaustionState } from "./credit-reservations.js";
import { laneProfile, laneProfilesConflict, repositoryConflictIdentity } from "./work-lanes.js";
import { DEFAULT_EXECUTION_POLICY, normalizeExecutionUsage, resolveExecutionPolicy } from "./execution-policy.js";
import { readDiskAvailability } from "./worker-heartbeat.js";
import { defaultStudioOpsWorkspaceRoot, missionControlRoot } from "./runtime-paths.js";
import { normalizeProjectWorkflowMode } from "./config.js";
import {
  inspectLocalWorkspaceCandidate,
  localGitEnv,
  materializeLocalCandidate,
  prepareLocalWorkspace,
  sanitizeOriginUrl,
  verifyLocalCandidate,
} from "./workspace.js";
import {
  assertImpactPlanProjectBinding,
  formatImpactPlanForPrompt,
  impactScopeDigest,
  resolveProjectImpactPlan,
  writeBoundedDiscoveryArtifact,
} from "./impact-planner.js";
import { sha256Digest, loadProjectComponentImpactMapAtCommit } from "./component-impact-map.js";
import { withRepositoryContext, repositoryContextEvidence } from "./repository-context-service.js";
import { MAX_VALIDATION_ARTIFACT_BYTES } from "./run-output-evidence.js";
import { createRemediationHandoff } from "./remediation-handoff.js";
import {
  claimFailureContainmentPaidAttempt,
  openFailureContainmentCircuit,
  readFailureIncidents,
  recordFailureContainmentActivity,
  scheduleFailureContainmentBackoff,
} from "./state-database.js";
import {
  failureFingerprint,
  failureIncidentCompatibilityCircuit,
  normalizeFailureProvider,
  selectFailureIncident,
} from "./failure-containment.js";

const execFileAsync = promisify(execFile);
const DEFAULT_CODEX_BINS = [
  "/Applications/ChatGPT.app/Contents/Resources/codex",
  "/Applications/Codex.app/Contents/Resources/codex",
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
];
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const RUN_OUTPUT_DIR = path.join(DATA_DIR, "run-outputs");
const DEFAULT_WORKSPACE_ROOT = defaultStudioOpsWorkspaceRoot("run");
const RUNNABLE_GROUPS = new Set(["architect", "builder", "reviewer"]);
const RUNNABLE_STATUSES = new Set(["queued"]);
const ACTIVE_STATUSES = new Set(["running"]);
const SUPPORTED_PROVIDERS = new Set(["codex-cli", "codex-sdk"]);
const BLOCKED_QA_INTEGRATION_STATUSES = new Set(["conflict", "validation_failed", "push_failed", "preview_blocked", "blocked"]);
const BRANCH_WRITER_ACTIONS = new Set(["start_builder", "start_builder_fix", "return_to_builder", "qa_integration_blocked", "unblock_task"]);
const ARCHITECTURE_GATED_ACTIONS = new Set(["start_builder", "start_builder_fix", "return_to_builder", "unblock_task"]);
const DEFAULT_RUN_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_PREFLIGHT_RETRY_DELAY_MS = 250;
const DEFAULT_RUNNER_PATH = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin",
].join(":");

const WORKSPACE_CLEANUP_LIMIT = 25;
export const WORKER_OUTPUT_POLICY_VERSION = "index-first-native-tool-cap-v3";
const MODEL_TOOL_OUTPUT_TOKEN_LIMIT = 2_000;
const MAX_OVERSIZED_READ_IDENTITIES = 64;

function oversizedReadIdentity(event, output) {
  const command = String(event.item?.command || "").trim().replace(/\s+/g, " ");
  return {
    commandDigest: command ? sha256Digest(command) : "",
    outputDigest: sha256Digest(output),
  };
}

export function observeRunOutput(event, state = {}, policy = {}) {
  const guard = normalizeRunOutputGuard({
    ...DEFAULT_RUN_OUTPUT_GUARD,
    ...policy,
  });
  const nextState = state;
  if (event?.type !== "item.completed" || event.item?.type !== "command_execution") {
    return { state: nextState, violation: null };
  }
  const output = String(event.item.aggregated_output || "");
  const commandOutputChars = output.length;
  nextState.cumulativeCommandOutputChars = Math.max(
    0,
    Number(nextState.cumulativeCommandOutputChars || 0),
  ) + commandOutputChars;
  if (nextState.cumulativeCommandOutputChars > guard.maxCumulativeCommandOutputChars) {
    return {
      state: nextState,
      violation: {
        code: "cumulative_command_output_budget_exceeded",
        message: `Worker command output reached ${nextState.cumulativeCommandOutputChars.toLocaleString()} characters, exceeding the ${guard.maxCumulativeCommandOutputChars.toLocaleString()}-character run limit. Continue in a new run using targeted reads and local log files.`,
      },
      warning: null,
    };
  }
  if (commandOutputChars > guard.maxCommandOutputChars) {
    const identity = oversizedReadIdentity(event, output);
    const priorReads = Array.isArray(nextState.oversizedReadIdentities) ? nextState.oversizedReadIdentities : [];
    // A validation command can legitimately return different output after an
    // edit. Only identical oversized output establishes an equivalent reread.
    const repeated = priorReads.some((prior) => prior.outputDigest === identity.outputDigest);
    if (repeated || priorReads.length >= MAX_OVERSIZED_READ_IDENTITIES) {
      return {
        state: nextState,
        violation: {
          code: "repeated_command_output_budget_exceeded",
          message: "The worker repeated identical oversized output. StudioOps preserved the evidence and stopped this attempt to prevent repeated discovery churn; use the existing artifact and targeted excerpts.",
        },
        warning: null,
      };
    }
    nextState.oversizedReadIdentities = [...priorReads, identity];
    return {
      state: nextState,
      violation: null,
      warning: {
        code: "command_output_budget_warning",
        message: `A worker command returned ${commandOutputChars.toLocaleString()} characters, exceeding the ${guard.maxCommandOutputChars.toLocaleString()}-character per-command guidance. StudioOps preserved its redacted discovery artifact and bounded the stored event; the same worker continues under the hard cumulative limit. Use targeted excerpts and do not repeat this broad read.`,
      },
    };
  }
  return { state: nextState, violation: null, warning: null };
}

export function boundedRunOutputEvent(event, maxOutputChars) {
  if (event?.type !== "item.completed" || event.item?.type !== "command_execution") return event;
  const output = String(event.item.aggregated_output || "");
  const limit = Math.max(1, Number(maxOutputChars || DEFAULT_RUN_OUTPUT_GUARD.maxCommandOutputChars));
  if (output.length <= limit) return event;
  const fullMarker = `\n… StudioOps bounded ${output.length - limit} additional command-output characters …\n`;
  const marker = fullMarker.length <= limit ? fullMarker : fullMarker.slice(0, limit);
  const available = Math.max(0, limit - marker.length);
  const headChars = Math.ceil(available * 0.75);
  const tailChars = Math.max(0, available - headChars);
  return {
    ...event,
    item: {
      ...event.item,
      aggregated_output: `${output.slice(0, headChars)}${marker}${tailChars ? output.slice(-tailChars) : ""}`,
    },
  };
}

export async function captureRunOutputEvent(event, input = {}) {
  const observation = observeRunOutput(event, input.state, input.policy);
  let discoveryArtifact = null;
  if (observation.warning || observation.violation) {
    const output = String(event.item?.aggregated_output || "");
    if (output) {
      discoveryArtifact = await writeBoundedDiscoveryArtifact({
        artifactRoot: input.artifactRoot,
        projectKey: input.projectKey,
        runId: input.runId,
        reasonCode: observation.violation?.code || "oversized_command_output",
        output: redactSecrets(output, input.secrets || []),
        maxBytes: MAX_VALIDATION_ARTIFACT_BYTES,
      });
    }
  }
  return {
    ...observation,
    discoveryArtifact,
    // This bounds persisted orchestration evidence only. The SDK has already
    // delivered the tool result to its worker; it is not a model-context filter.
    loggedEvent: observation.warning || observation.violation
      ? boundedRunOutputEvent(event, input.policy?.maxCommandOutputChars)
      : event,
  };
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

function prePushValidationDescriptor(run = {}, root = missionControlRoot()) {
  const commands = (run.project?.validationCommands || [])
    .map((command) => String(command || "").trim())
    .filter(Boolean);
  const effectiveCommands = commands.length ? commands : ["git show --check --oneline --no-renames HEAD"];
  const projectKey = slugify(run.project?.key || run.projectId || "project");
  const policyDigest = createHash("sha256").update(effectiveCommands.join("\n")).digest("hex").slice(0, 16);
  const cacheRoot = path.join(root, "validation-cache", projectKey, policyDigest);
  const context = {
    baseSha: String(run.candidateIdentity?.baseSha || run.preflightBaseCommit || ""),
    manifestDigest: String(run.impactPlan?.manifest?.digest || ""),
    selectedComponentsDigest: sha256Digest((run.impactPlan?.selectedComponents || []).map((item) => item.id).sort()),
    commandsDigest: sha256Digest(effectiveCommands),
    environmentContractDigest: sha256Digest({
      projectKey,
      workflowMode: run.workflowMode || run.project?.workflowMode || "auto",
      aggregateCommand: run.impactPlan?.aggregateCommand || "",
    }),
    attempt: String(run.attempt || 1),
    skips: "none",
  };
  const contextDigest = sha256Digest(context).slice("sha256:".length);
  return { effectiveCommands, projectKey, policyDigest, cacheRoot, context, contextDigest };
}

export function prePushValidationScript(run = {}, root = missionControlRoot()) {
  const { effectiveCommands, projectKey, cacheRoot, context, contextDigest } = prePushValidationDescriptor(run, root);
  const commandLines = effectiveCommands.map((command, index) => {
    const label = `validation-${index + 1}`;
    const commandDigest = sha256Digest(command);
    const descriptor = Buffer.from(JSON.stringify({
      command,
      commandIndex: index + 1,
      label,
      commandDigest,
      artifactRoot: cacheRoot,
      artifactPath: path.join(cacheRoot, `__EVIDENCE_KEY__.${label}.log`),
      evidencePath: "__EVIDENCE_TMP__",
      environmentContractDigest: context.environmentContractDigest,
      baseSha: context.baseSha,
      manifestDigest: context.manifestDigest,
      selectedComponentsDigest: context.selectedComponentsDigest,
      candidateCycle: Number(run.candidateCycle || run.candidateIdentity?.candidateCycle || 0),
    })).toString("base64url");
    return `echo "StudioOps pre-push: ${label}"
descriptor=${shellQuote(descriptor)}
descriptor="$(${shellQuote(process.execPath)} -e ${shellQuote("const value=JSON.parse(Buffer.from(process.argv[1],'base64url'));value.artifactPath=value.artifactPath.replace('__EVIDENCE_KEY__',process.argv[2]);value.evidencePath=process.argv[3];value.sourceSha=process.argv[4];value.treeSha=process.argv[5];process.stdout.write(Buffer.from(JSON.stringify(value)).toString('base64url'));")} "$descriptor" "$evidence_key" "$evidence_tmp" "$head" "$tree")"
set +e
${shellQuote(process.execPath)} ${shellQuote(path.join(MODULE_DIR, "run-output-evidence.js"))} "$descriptor"
command_status="$?"
set -e
if [ "$command_status" -ne 0 ]; then
  printf '%s\n' 'outcome=failed' >> "$evidence_tmp"
  mv "$evidence_tmp" "$evidence"
  chmod 600 "$evidence"
  echo "StudioOps blocked this push because ${label} failed." >&2
  exit 1
fi`;
  }).join("\n");
  return `#!/bin/sh
set -eu
umask 077
head="$(git rev-parse HEAD)"
tree="$(git rev-parse 'HEAD^{tree}')"
cache_root=${shellQuote(cacheRoot)}
evidence_key="$head.$tree.${contextDigest}"
marker="$cache_root/$evidence_key.ok"
evidence="$cache_root/$evidence_key.evidence"
evidence_tmp="$evidence.tmp.$$"
if [ -f "$marker" ] && [ -f "$evidence" ]; then
  echo "StudioOps pre-push: cached exact-context validation passed for $head"
  exit 0
fi
mkdir -p "$cache_root"
chmod 700 "$cache_root"
{
  printf '%s\n' 'schema_version=1'
  printf 'project_key=%s\n' ${shellQuote(projectKey)}
  printf 'source_sha=%s\n' "$head"
  printf 'tree_sha=%s\n' "$tree"
  printf 'base_sha=%s\n' ${shellQuote(context.baseSha)}
  printf 'manifest_digest=%s\n' ${shellQuote(context.manifestDigest)}
  printf 'selected_components_digest=%s\n' ${shellQuote(context.selectedComponentsDigest)}
  printf 'commands_digest=%s\n' ${shellQuote(context.commandsDigest)}
  printf 'environment_contract_digest=%s\n' ${shellQuote(context.environmentContractDigest)}
  printf 'attempt=%s\n' ${shellQuote(context.attempt)}
  printf 'skips=%s\n' ${shellQuote(context.skips)}
} > "$evidence_tmp"
${commandLines}
printf '%s\n' 'outcome=passed' >> "$evidence_tmp"
mv "$evidence_tmp" "$evidence"
chmod 600 "$evidence"
: > "$marker"
chmod 600 "$marker"
echo "StudioOps pre-push: local validation passed for $tree"
`;
}

function parseLineEvidence(value) {
  return Object.fromEntries(String(value || "").split("\n").filter(Boolean).map((line) => {
    const split = line.indexOf("=");
    return split < 1 ? [line, ""] : [line.slice(0, split), line.slice(split + 1)];
  }));
}

export async function readPrePushValidationAttestation(run = {}, repoPath, root = missionControlRoot()) {
  const { effectiveCommands, projectKey, cacheRoot, context, contextDigest } = prePushValidationDescriptor(run, root);
  const head = (await gitOutput(["rev-parse", "HEAD"], { cwd: repoPath })).trim().toLowerCase();
  const tree = (await gitOutput(["rev-parse", "HEAD^{tree}"], { cwd: repoPath })).trim().toLowerCase();
  const evidencePath = path.join(cacheRoot, `${head}.${tree}.${contextDigest}.evidence`);
  if (!existsSync(evidencePath)) return null;
  const info = await lstat(evidencePath);
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 128 * 1024) {
    throw new Error("Pre-push validation attestation has unsafe permissions, type, or size.");
  }
  const content = await readFile(evidencePath, "utf8");
  const evidence = parseLineEvidence(content);
  const expected = {
    schema_version: "1",
    project_key: projectKey,
    source_sha: head,
    tree_sha: tree,
    base_sha: context.baseSha,
    manifest_digest: context.manifestDigest,
    selected_components_digest: context.selectedComponentsDigest,
    commands_digest: context.commandsDigest,
    environment_contract_digest: context.environmentContractDigest,
    attempt: context.attempt,
    skips: context.skips,
    outcome: "passed",
  };
  for (const [key, expectedValue] of Object.entries(expected)) {
    if (evidence[key] !== expectedValue) {
      throw new Error(`Pre-push validation attestation ${key} does not match the exact run context.`);
    }
  }
  for (let index = 0; index < effectiveCommands.length; index += 1) {
    const prefix = `command_${index + 1}`;
    if (evidence[`${prefix}_digest`] !== sha256Digest(effectiveCommands[index])) {
      throw new Error(`Pre-push validation attestation ${prefix}_digest does not match the validation command.`);
    }
    if (evidence[`${prefix}_outcome`] !== "passed") {
      throw new Error(`Pre-push validation attestation ${prefix}_outcome is not passed.`);
    }
    if (!/^sha256:[0-9a-f]{64}$/.test(evidence[`${prefix}_artifact_digest`] || "")) {
      throw new Error(`Pre-push validation attestation ${prefix}_artifact_digest is invalid.`);
    }
    const artifactPath = path.resolve(evidence[`${prefix}_artifact_path`] || "");
    const resolvedCacheRoot = path.resolve(cacheRoot);
    if (artifactPath !== resolvedCacheRoot && !artifactPath.startsWith(`${resolvedCacheRoot}${path.sep}`)) {
      throw new Error(`Pre-push validation attestation ${prefix}_artifact_path escaped the evidence root.`);
    }
    const artifact = await lstat(artifactPath);
    if (!artifact.isFile() || (artifact.mode & 0o077) !== 0 || artifact.size > MAX_VALIDATION_ARTIFACT_BYTES) {
      throw new Error(`Pre-push validation attestation ${prefix} artifact has unsafe permissions, type, or size.`);
    }
    const artifactContent = await readFile(artifactPath);
    if (sha256Digest(artifactContent) !== evidence[`${prefix}_artifact_digest`]) {
      throw new Error(`Pre-push validation attestation ${prefix} artifact digest does not match.`);
    }
    const exactBindings = {
      environment_contract_digest: context.environmentContractDigest,
      source_sha: head,
      tree_sha: tree,
      base_sha: context.baseSha,
      manifest_digest: context.manifestDigest,
      selected_components_digest: context.selectedComponentsDigest,
      candidate_cycle: String(Number(run.candidateCycle || run.candidateIdentity?.candidateCycle || 0)),
    };
    for (const [key, expectedValue] of Object.entries(exactBindings)) {
      if (evidence[`${prefix}_${key}`] !== expectedValue) {
        throw new Error(`Pre-push validation attestation ${prefix}_${key} does not match the exact run context.`);
      }
    }
  }
  const commandArtifacts = effectiveCommands.map((_, index) => {
    const prefix = `command_${index + 1}`;
    return {
      label: evidence[`${prefix}_label`],
      digest: evidence[`${prefix}_artifact_digest`],
      path: evidence[`${prefix}_artifact_path`],
      bytes: Number(evidence[`${prefix}_artifact_bytes`] || 0),
      durationMs: Number(evidence[`${prefix}_duration_ms`] || 0),
      truncated: evidence[`${prefix}_artifact_truncated`] === "true",
      outcome: evidence[`${prefix}_outcome`],
    };
  });
  return {
    path: evidencePath,
    digest: sha256Digest(content),
    sourceSha: head,
    treeSha: tree,
    baseSha: evidence.base_sha,
    manifestDigest: evidence.manifest_digest,
    selectedComponentsDigest: evidence.selected_components_digest,
    commandsDigest: evidence.commands_digest,
    environmentContractDigest: evidence.environment_contract_digest,
    attempt: Number(evidence.attempt || 0),
    skips: evidence.skips || "",
    outcome: evidence.outcome,
    commandArtifacts,
  };
}

function cleanupGitCapabilityError() {
  const error = new Error("Workspace cleanup requires Git with worktree remove support; no cleanup was claimed.");
  error.code = "WORKSPACE_CLEANUP_GIT_UNSUPPORTED";
  return error;
}

async function supportsWorktreeRemoval(git) {
  let output;
  try {
    const result = await git(["worktree", "-h"], {
      env: { ...process.env, LC_ALL: "C" }, timeout: 5000, maxBuffer: 64 * 1024,
    });
    output = `${result.stdout || ""}\n${result.stderr || ""}`;
  } catch (error) {
    // Git help normally exits 129; checking a version string alone would not
    // establish that this executable actually provides the required command.
    if (error.code !== 129) return false;
    output = `${error.stdout || ""}\n${error.stderr || ""}`;
  }
  return /\bgit worktree remove(?:\s|$)/.test(output);
}

async function resolveGitExecutable(searchPath = DEFAULT_RUNNER_PATH, { worktreeRemove = false } = {}) {
  let executable = "";
  try {
    const { stdout } = await execFileAsync("/bin/sh", ["-c", "command -v git"], {
      env: { ...process.env, PATH: searchPath },
    });
    executable = String(stdout || "").trim();
  } catch (error) {
    if (!worktreeRemove) throw error;
  }
  if (worktreeRemove) {
    for (const candidate of new Set([executable, "/usr/bin/git"].filter(path.isAbsolute))) {
      if (await supportsWorktreeRemoval((args, options) => execFileAsync(candidate, args, options))) return candidate;
    }
    throw cleanupGitCapabilityError();
  }
  if (!path.isAbsolute(executable)) {
    throw new Error("StudioOps could not resolve an absolute git executable for validation-hook enforcement.");
  }
  return executable;
}

async function installPrePushValidationHook(run, log, input = {}) {
  if ((run.workflowMode || resolveProjectWorkflowMode(run.project)) === "local") return "";
  const root = input.root || missionControlRoot();
  const hooksPath = path.join(root, "validation-hooks", slugify(run.id));
  await mkdir(hooksPath, { recursive: true });
  const hookPath = path.join(hooksPath, "pre-push");
  await writeFile(hookPath, prePushValidationScript(run, root), "utf8");
  await chmod(hookPath, 0o700);
  const wrapperDirectory = path.join(hooksPath, "bin");
  const wrapperPath = path.join(wrapperDirectory, "git");
  const gitExecutable = await resolveGitExecutable(input.path || DEFAULT_RUNNER_PATH);
  await mkdir(wrapperDirectory, { recursive: true });
  await writeFile(
    wrapperPath,
    `#!/bin/sh\nexec ${shellQuote(gitExecutable)} -c core.hooksPath=${shellQuote(hooksPath)} "$@"\n`,
    "utf8",
  );
  await chmod(wrapperPath, 0o700);
  log.write(`Pre-push validation hook: ${hookPath}\n`);
  log.write(`Validation-enforcing git wrapper: ${wrapperPath}\n`);
  return hooksPath;
}

export function withGitHooksEnv(env, hooksPath) {
  if (!hooksPath) return env;
  const wrapperDirectory = path.join(hooksPath, "bin");
  return {
    ...env,
    PATH: [wrapperDirectory, env.PATH || ""].filter(Boolean).join(path.delimiter),
    // Login shells can replace PATH. Older Git versions still honor this
    // configuration when they do not recognize GIT_CONFIG_COUNT.
    GIT_CONFIG_PARAMETERS: appendGitConfigParameters(env.GIT_CONFIG_PARAMETERS, [
      ["core.hooksPath", hooksPath],
    ]),
  };
}

function diskShortfall(report = {}) {
  const bytes = Math.max(0, Number(report.minAvailableBytes || 0) - Number(report.availableBytes || 0));
  const percentPoints = Math.max(
    0,
    Number(report.minAvailablePercent || 0) - Number(report.availablePercent || 0),
  );
  return {
    pressure: report.pressure === true,
    bytes,
    percentPoints: Number(percentPoints.toFixed(2)),
  };
}

function safeCleanupError(error) {
  return redactSecrets(error?.message || String(error), []).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 500);
}

async function diskReport(target, input) {
  return (input.readDiskAvailability || readDiskAvailability)({
    ...input,
    path: target,
  });
}

async function sameFilesystem(left, right) {
  try {
    const [leftStat, rightStat] = await Promise.all([stat(left), stat(right)]);
    return Number(leftStat.dev) === Number(rightStat.dev);
  } catch {
    return path.resolve(left) === path.resolve(right);
  }
}

async function logicalWorkspaceBytes(target) {
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if (error?.code === "ENOENT") return { bytes: 0, missing: true };
    throw error;
  }
  if (info.isSymbolicLink()) throw new Error("workspace_target_is_symlink");
  if (!info.isDirectory()) return { bytes: Number(info.size || 0), missing: false };
  let bytes = 0;
  for (const name of await readdir(target)) {
    const child = path.join(target, name);
    const childInfo = await lstat(child);
    if (childInfo.isSymbolicLink()) throw new Error(`workspace_contains_symlink:${name}`);
    const measured = await logicalWorkspaceBytes(child);
    bytes += measured.bytes;
  }
  return { bytes, missing: false };
}

async function verifyWorkspacePath(root, target) {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("workspace_path_escape");
  const ancestors = [];
  for (let current = resolvedTarget; current !== resolvedRoot; current = path.dirname(current)) ancestors.push(current);
  ancestors.push(resolvedRoot);
  for (const ancestor of ancestors.reverse()) {
    let info;
    try {
      info = await lstat(ancestor);
    } catch (error) {
      if (error?.code === "ENOENT" && ancestor !== resolvedTarget) throw new Error("workspace_ancestor_missing");
      if (error?.code === "ENOENT") return { missing: true, path: resolvedTarget };
      throw error;
    }
    if (info.isSymbolicLink()) throw new Error("workspace_path_symlink_race");
  }
  return { missing: false, path: resolvedTarget };
}

async function removeClaimedWorkspace(run, input, workspaceRoot) {
  const target = String(run.workspacePath || "");
  const project = run.project || input.state?.projects?.find((item) => item.id === run.projectId || item.key === run.projectKey) || {};
  const sourceRepo = project.repoPath || run.sourceRepoPath;
  const verify = () => verifyWorkspacePath(workspaceRoot, target);
  const git = input.git || ((args, options = {}) => execFileAsync("git", args, options));
  if (run.workspaceStrategy === "worktree") {
    return withGitRepositoryLock(sourceRepo, async () => {
      const checked = await verify();
      if (!checked.missing) {
        await git(["worktree", "remove", "--force", target], { cwd: sourceRepo });
      }
      await verify();
      await git(["worktree", "prune"], { cwd: sourceRepo });
    }, input.gitLock || {});
  }
  if (run.workspaceStrategy === "clone" || run.workspaceStrategy === "local-clone") {
    const checked = await verify();
    if (!checked.missing) await rm(target, { recursive: true, force: true });
    await verify();
    return;
  }
  throw new Error("unexpected_workspace_strategy");
}

async function finishWorkspaceCleanupReport(report, input, dataPath, workspaceRoot, sameVolume, startedMs) {
  report.after = {
    data: await diskReport(dataPath, input),
    workspace: await diskReport(workspaceRoot, input),
  };
  report.actualAvailableByteDelta = Math.max(0, report.after.data.availableBytes - report.initial.data.availableBytes)
    + (sameVolume ? 0 : Math.max(0, report.after.workspace.availableBytes - report.initial.workspace.availableBytes));
  const dataShortfall = diskShortfall(report.after.data);
  const workspaceShortfall = diskShortfall(report.after.workspace);
  report.remainingShortfall = {
    pressure: dataShortfall.pressure || workspaceShortfall.pressure,
    bytes: Math.max(dataShortfall.bytes, sameVolume ? 0 : workspaceShortfall.bytes),
    percentPoints: Math.max(dataShortfall.percentPoints, sameVolume ? 0 : workspaceShortfall.percentPoints),
    data: dataShortfall,
    workspace: workspaceShortfall,
  };
  report.selectedCount = report.selected.length;
  report.skippedCount = report.skipped.length + Number(report.selection.excludedCount || 0);
  report.failureCount = report.failures.length;
  report.durationMs = Date.now() - startedMs;
  return report;
}

export async function runWorkspaceCleanup(input = {}) {
  const startedMs = Date.now();
  const workspaceRoot = path.resolve(input.workspaceRoot || DEFAULT_WORKSPACE_ROOT);
  const dataPath = path.resolve(input.dataPath || DATA_DIR);
  const initial = {
    data: await diskReport(dataPath, input),
    workspace: await diskReport(workspaceRoot, input),
  };
  const sameVolume = input.sameVolume ?? await sameFilesystem(dataPath, workspaceRoot);
  const state = input.state || await readState();
  const policy = normalizeWorkspaceRetention(input.workspaceRetention || input.policy || {});
  const nowMs = Number(input.nowMs ?? Date.now());
  const lastSweepMs = Date.parse(state.meta?.workspaceRetention?.lastSweepAt || "");
  const due = !Number.isFinite(lastSweepMs) || nowMs - lastSweepMs >= policy.sweepIntervalSeconds * 1000;
  const pressure = initial.data.pressure || initial.workspace.pressure;
  const report = {
    attempted: Boolean(policy.enabled && (due || pressure)),
    pressure,
    sameVolume,
    initial: { data: initial.data, workspace: initial.workspace },
    after: null,
    policy: {
      enabled: policy.enabled,
      sweepIntervalSeconds: policy.sweepIntervalSeconds,
      maxDeletesPerSweep: policy.maxDeletesPerSweep,
      maxRetainedBytes: policy.maxRetainedBytes,
      pressureMinAgeHours: policy.pressureMinAgeHours,
      retainForHours: { ...policy.retainForHours },
      thresholds: {
        data: {
          minAvailableBytes: initial.data.minAvailableBytes,
          minAvailablePercent: initial.data.minAvailablePercent,
        },
        workspace: {
          minAvailableBytes: initial.workspace.minAvailableBytes,
          minAvailablePercent: initial.workspace.minAvailablePercent,
        },
      },
    },
    selection: {
      consideredCount: 0,
      eligibleCount: 0,
      selectedCount: 0,
      excludedCount: 0,
      excludedByReason: {},
      excludedVerifiedBytesByReason: {},
      excludedUnknownSizeCountByReason: {},
    },
    selected: [],
    skipped: [],
    logicalDeletedBytes: 0,
    actualAvailableByteDelta: 0,
    remainingShortfall: {
      pressure: false,
      bytes: 0,
      percentPoints: 0,
      data: { pressure: false, bytes: 0, percentPoints: 0 },
      workspace: { pressure: false, bytes: 0, percentPoints: 0 },
    },
    selectedCount: 0,
    skippedCount: 0,
    failureCount: 0,
    failures: [],
    durationMs: 0,
  };
  if (!report.attempted) {
    report.after = report.initial;
    report.durationMs = Date.now() - startedMs;
    return report;
  }

  const snapshotReader = input.eligibleRunWorkspaceSnapshots
    || (input.state
      ? (args) => eligibleRunWorkspaceSnapshotsInState(input.state, args)
      : eligibleRunWorkspaceSnapshots);
  const snapshots = await snapshotReader({
    ...input,
    state,
    workspaceRoot,
    policy,
    pressure,
    includeUnverifiedPressureCandidates: true,
    nowMs,
  });
  const discoveredSnapshots = Array.isArray(snapshots) ? snapshots : snapshots.candidates || [];
  let cleanupGit = input.git;
  const verifiedWorkspaceBytes = {};
  const workspaceMeasurementBindings = {};
  for (const snapshot of discoveredSnapshots) {
    const measuredRun = state.runs?.find((run) => run.id === snapshot.runId);
    const project = state.projects?.find((item) => item.id === measuredRun?.projectId || item.key === measuredRun?.projectKey);
    const binding = {
      workspacePath: snapshot.workspacePath,
      workspaceStrategy: snapshot.workspaceStrategy || measuredRun?.workspaceStrategy,
      projectId: measuredRun?.projectId || snapshot.projectId || "",
      sourceRepoPath: project?.repoPath || measuredRun?.sourceRepoPath || "",
    };
    try {
      const measured = await logicalWorkspaceBytes(snapshot.workspacePath);
      verifiedWorkspaceBytes[snapshot.runId] = measured.bytes;
      workspaceMeasurementBindings[snapshot.runId] = binding;
    } catch (error) {
      report.skipped.push({ runId: snapshot.runId, reason: safeCleanupError(error) });
    }
  }
  // The fresh claim is restricted to these measured identities. New or changed
  // worktrees cannot enter a clone-only batch after this capability decision.
  if (Object.values(workspaceMeasurementBindings).some((binding) => binding.workspaceStrategy === "worktree")) {
    try {
      if (cleanupGit) {
        if (!await supportsWorktreeRemoval(cleanupGit)) throw cleanupGitCapabilityError();
      } else {
        const executable = await resolveGitExecutable(input.path || DEFAULT_RUNNER_PATH, { worktreeRemove: true });
        cleanupGit = (args, options) => execFileAsync(executable, args, options);
      }
    } catch (error) {
      if (error.code !== "WORKSPACE_CLEANUP_GIT_UNSUPPORTED") throw error;
      report.failures.push({ runId: "", code: error.code, error: safeCleanupError(error) });
      return finishWorkspaceCleanupReport(report, input, dataPath, workspaceRoot, sameVolume, startedMs);
    }
  }
  const claim = await (input.claimRunWorkspaceCandidates
    || (input.state ? (args) => claimRunWorkspaceCandidatesInState(input.state, args) : claimRunWorkspaceCandidates))({
    ...input,
    state,
    workspaceRoot,
    policy,
    pressure,
    pressureReason: pressure ? "disk_pressure" : "scheduled_sweep",
    verifiedWorkspaceBytes,
    workspaceMeasurementBindings,
    limit: WORKSPACE_CLEANUP_LIMIT,
    nowMs,
  });
  report.selection = claim.selectionReport || report.selection;
  for (const run of claim.candidates || []) {
    const claimStartedBytes = verifiedWorkspaceBytes[run.id] ?? 0;
    try {
      await removeClaimedWorkspace(run, { ...input, state, git: cleanupGit }, workspaceRoot);
      await (input.finalizeRunWorkspaceCleanup
        || (input.state ? (runId, args) => finalizeRunWorkspaceCleanupInState(input.state, runId, args) : finalizeRunWorkspaceCleanup))(run.id, {
        ...input,
        leaseId: claim.leaseId,
        nowMs: Date.now(),
        logicalBytes: claimStartedBytes,
        filesystemReclaimedBytes: claimStartedBytes,
        success: true,
      });
      report.selected.push({ runId: run.id, logicalBytes: claimStartedBytes, reason: run.workspaceCleanup?.reason || "retention_sweep" });
      report.logicalDeletedBytes += claimStartedBytes;
    } catch (error) {
      const message = safeCleanupError(error);
      await Promise.resolve((input.releaseRunWorkspaceCleanup
        || (input.state ? (runId, args) => releaseRunWorkspaceCleanupInState(input.state, runId, args) : releaseRunWorkspaceCleanup))(run.id, {
        ...input,
        leaseId: claim.leaseId,
        nowMs: Date.now(),
        logicalBytes: claimStartedBytes,
        error: message,
      })).catch(() => {});
      report.failures.push({ runId: run.id, error: message });
    }
  }
  return finishWorkspaceCleanupReport(report, input, dataPath, workspaceRoot, sameVolume, startedMs);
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

function normalizeProvider(value) {
  const provider = String(value || "codex-cli").trim();
  if (!provider || provider === "prompt-outbox") return "codex-cli";
  return SUPPORTED_PROVIDERS.has(provider) ? provider : "codex-cli";
}

export function resolveCodexBin(input = {}) {
  const explicit = String(input.codexBin || process.env.MISSION_CONTROL_CODEX_BIN || "").trim();
  if (explicit) return explicit;
  return DEFAULT_CODEX_BINS.find((candidate) => existsSync(candidate)) || "codex";
}

function pidIsAlive(pid) {
  const parsed = Number(pid);
  if (!Number.isInteger(parsed) || parsed <= 0) return false;
  try {
    process.kill(parsed, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function activeRunStaleReason(run, input = {}) {
  if (run.completedAt) return "completed_at_recorded";
  const nowMs = Number(input.nowMs || Date.now());
  const startedMs = Date.parse(run.startedAt || "");
  const ageMs = Number.isFinite(startedMs) ? nowMs - startedMs : 0;
  const pidGraceMs = Math.max(1_000, Number(input.pidGraceMs || 30_000));
  if (ageMs >= pidGraceMs && run.runnerPid && !pidIsAlive(run.runnerPid)) {
    return `runner_pid_not_alive:${run.runnerPid}`;
  }
  const staleRunMs = Math.max(60_000, Number(run.staleRunMs || input.staleRunMs || DEFAULT_EXECUTION_POLICY.staleRunMs));
  if (ageMs > staleRunMs) return `run_exceeded_${staleRunMs}ms`;
  return "";
}

function projectAllowed(run, project, options) {
  const onlyProjects = normalizeList(options.project || options.projects);
  if (!onlyProjects.length) return true;
  return onlyProjects.includes(project?.key) || onlyProjects.includes(project?.id) || onlyProjects.includes(run.projectId);
}

function runLaneContext(state, run) {
  const task = findTask(state, run.taskId);
  if (!task) return null;
  const profile = laneProfile(task, run);
  return {
    ...repositoryConflictIdentity(findProject(state, task.projectId || run.projectId) || {}),
    id: run.id,
    taskId: run.taskId,
    projectId: run.projectId || task.projectId,
    lane: profile.lane,
    conflictGroup: profile.conflictGroup,
    fileScope: profile.fileScope,
    fileScopeExplicit: profile.fileScopeExplicit,
  };
}

function activeLaneContexts(state, extraRuns = []) {
  return [
    ...(state.runs || []).filter((run) => ACTIVE_STATUSES.has(run.status)),
    ...extraRuns,
  ].map((run) => runLaneContext(state, run)).filter(Boolean);
}

function findRunnableLaneConflict(state, run, extraRuns = []) {
  const current = runLaneContext(state, run);
  if (!current) return null;
  return activeLaneContexts(state, extraRuns).find((item) => laneProfilesConflict(current, item)) || null;
}

function staleRunReason(state, run) {
  const task = findTask(state, run.taskId);
  if (!task) return "task_missing";
  if (
    run.actionType !== "start_architecture"
    && (task.type === "epic" || (state.tasks || []).some((candidate) => candidate.parentTaskId === task.id))
  ) {
    return "tracking_container";
  }

  if (run.actionType === "qa_integration_blocked") {
    if (task.status !== "qa_review") return `task_status_changed:${task.status || "unknown"}`;
    if (!BLOCKED_QA_INTEGRATION_STATUSES.has(task.integrationStatus)) {
      return `qa_integration_status_changed:${task.integrationStatus || "unknown"}`;
    }
    if (run.integrationStatus && run.integrationStatus !== task.integrationStatus) {
      return `qa_integration_status_changed:${run.integrationStatus}->${task.integrationStatus}`;
    }
    return "";
  }

  if (run.actionType === "start_architecture") {
    if (!["architecture_pending", "architecture_in_progress"].includes(task.status)) {
      return `task_status_changed:${task.status || "unknown"}`;
    }
    if (task.assignedAgentRole && task.assignedAgentRole !== run.role) {
      return `assignee_changed:${task.assignedAgentRole}`;
    }
    return "";
  }

  if (
    ARCHITECTURE_GATED_ACTIONS.has(run.actionType)
    && task.architectureRequired
    && !architectureIsCompleteInState(state, task)
  ) return "architecture_handoff_invalid";

  if (["start_builder", "start_builder_fix", "return_to_builder"].includes(run.actionType)) {
    if (!["queued", "in_progress"].includes(task.status)) return `task_status_changed:${task.status || "unknown"}`;
    if (task.assignedAgentRole && task.assignedAgentRole !== run.role) {
      return `assignee_changed:${task.assignedAgentRole}`;
    }
    return "";
  }

  if (run.actionType === "unblock_task") {
    if (!["queued", "in_progress"].includes(task.status)) return `task_status_changed:${task.status || "unknown"}`;
    return "";
  }

  if (["start_review", "continue_review"].includes(run.actionType)) {
    if (!String(task.status || "").includes("review")) return `task_status_changed:${task.status || "unknown"}`;
    if (task.status === "qa_review" || task.status === "user_review") return `task_status_changed:${task.status}`;
    if (task.assignedAgentRole && task.assignedAgentRole !== run.role) {
      return `assignee_changed:${task.assignedAgentRole}`;
    }
    return "";
  }

  return "";
}

/**
 * Authoritative, state-based eligibility policy for a queued worker run.
 * Invocation-wide gates such as self-update, disk pressure, and lane capacity
 * remain with the caller because they do not describe the run itself.
 */
export function queuedRunExecutionBlocker(state, run, input = {}) {
  if (!RUNNABLE_STATUSES.has(run?.status)) return "not_queued";
  if (!RUNNABLE_GROUPS.has(run.group)) return "not_runner_group";
  const project = findProject(state, run.projectId);
  if (!projectAllowed(run, project, input)) return "project_filter";
  const task = findTask(state, run.taskId);
  if (task?.workerHandoffBlock) return "worker_handoff_blocked";
  if (task?.budgetPause?.runId) return "budget_pause";
  if (state.meta?.operatorPause?.active && !input.ignoreOperatorPause) return "operator_pause";
  if (project?.automationCircuit?.state === "open") return "project_circuit_open";
  if (task?.automationCircuit?.state === "open") return "task_circuit_open";
  if (Number(run.attempt || 1) > Number(run.maxAttempts || DEFAULT_EXECUTION_POLICY.maxAttempts)) {
    return "attempt_budget_exhausted";
  }
  const staleReason = staleRunReason(state, run);
  return staleReason ? `stale_run:${staleReason}` : "";
}

export function runConsumesExecutionCapacity(state, run, input = {}) {
  if (ACTIVE_STATUSES.has(run?.status)) return true;
  if (run?.creditClaimBlocker) return false;
  return RUNNABLE_STATUSES.has(run?.status) && !queuedRunExecutionBlocker(state, run, input);
}

function booleanOption(value, fallback = true) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  const normalized = String(value).trim().toLowerCase();
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  return fallback;
}

function slugify(value) {
  return String(value || "run")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72) || "run";
}

function branchNameForRun(run) {
  return String(run.branchName || `codex/${run.project?.key || run.projectId}-${run.taskId || run.id}`).trim();
}

export function resolveProjectWorkflowMode(project = {}, originUrl = "") {
  const configured = normalizeProjectWorkflowMode(project.workflowMode || "auto");
  if (configured !== "auto") return configured;
  return parseGitHubRepoUrl(project.repoUrl) || parseGitHubRepoUrl(originUrl) ? "github" : "local";
}

function candidateIdentityForRun(run) {
  const identity = run.candidateIdentity || {};
  const candidateIdentity = {
    ...identity,
    commitSha: String(identity.commitSha || run.reviewSubjectSha || "").trim().toLowerCase(),
    branch: String(identity.branch || run.branchName || "").trim(),
    candidateCycle: Number(identity.candidateCycle || run.candidateCycle || 0),
    taskId: run.taskId,
  };
  const reviewSubjectSha = String(run.reviewSubjectSha || "").trim().toLowerCase();
  const candidateCycle = Number(run.candidateCycle || 0);
  if (
    (reviewSubjectSha && candidateIdentity.commitSha !== reviewSubjectSha)
    || (candidateCycle > 0 && candidateIdentity.candidateCycle !== candidateCycle)
    || (run.branchName && candidateIdentity.branch !== run.branchName)
  ) {
    const error = new Error("The recorded local candidate identity does not match the run review SHA, branch, or candidate cycle.");
    error.code = "local_candidate_identity_mismatch";
    error.remediation = "Cancel the stale run and redispatch it from the task's current exact candidate; review and candidate cycles remain unchanged.";
    throw error;
  }
  return candidateIdentity;
}

function usesLocalCandidate(run) {
  return run.group === "reviewer" || ["start_builder_fix", "return_to_builder"].includes(run.actionType);
}

function preflightFailure(code, message, remediation, details = {}) {
  return { ok: false, code, message, remediation, ...details };
}

function workflowAuthEnv(workflowMode, authContext, baseEnv = process.env) {
  const env = githubAppAuthEnv(authContext, baseEnv);
  if (workflowMode !== "local") return env;
  for (const key of [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "MISSION_CONTROL_GITHUB_TOKEN",
    "MISSION_CONTROL_GITHUB_APP_AUTH",
    "MISSION_CONTROL_GITHUB_APP_ROLE",
    "MISSION_CONTROL_GITHUB_APP_SLUG",
    "MISSION_CONTROL_GITHUB_REPOSITORY",
    "MISSION_CONTROL_GIT_USERNAME",
    "GIT_ASKPASS",
    "GIT_CONFIG_PARAMETERS",
  ]) delete env[key];
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function isBranchWriterRun(run) {
  return run.group === "builder" && BRANCH_WRITER_ACTIONS.has(run.actionType);
}

export function branchReuseSafetyReason(run, pr) {
  if (!isBranchWriterRun(run) || !run.prUrl || !pr) return "";
  const state = String(pr.state || "").toUpperCase();
  if (!state || state === "OPEN") return "";

  const branch = branchNameForRun(run);
  if (pr.headRefName && pr.headRefName !== branch) return "";

  const status = pr.mergedAt ? `merged at ${pr.mergedAt}` : state.toLowerCase();
  return `Refusing to reuse ${branch}: linked PR ${pr.url || run.prUrl} is ${status}. Create a new feature branch and PR before launching another builder run.`;
}

function resolveWorkspaceRoot(value) {
  const raw = String(value || DEFAULT_WORKSPACE_ROOT);
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/")) return path.join(os.homedir(), raw.slice(2));
  return path.resolve(raw);
}

async function git(args, options = {}) {
  const result = await execFileAsync("git", args, {
    cwd: options.cwd,
    env: options.env || process.env,
    timeout: options.timeout || 120_000,
    maxBuffer: options.maxBuffer || 20 * 1024 * 1024,
  });
  return `${result.stdout || ""}${result.stderr || ""}`.trim();
}

async function gitOk(args, options = {}) {
  try {
    await git(args, options);
    return true;
  } catch {
    return false;
  }
}

async function gitOutput(args, options = {}) {
  try {
    return await git(args, options);
  } catch {
    return "";
  }
}

async function readLinkedPrState(run, env) {
  if (!run.prUrl || !isBranchWriterRun(run)) return null;
  const branch = branchNameForRun(run);
  const defaultBranch = run.project.defaultBranch || "main";
  const branchSha = (await gitOutput(["rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`], {
    cwd: run.project.repoPath,
  })).trim().toLowerCase();
  const baseSha = (await gitOutput(["rev-parse", "--verify", `refs/remotes/origin/${defaultBranch}^{commit}`], {
    cwd: run.project.repoPath,
  })).trim().toLowerCase();
  if (
    branchSha
    && baseSha
    && branchSha !== baseSha
    && await gitOk(["merge-base", "--is-ancestor", branchSha, baseSha], { cwd: run.project.repoPath })
  ) {
    return { state: "MERGED", mergedAt: "local-git-ancestry", headRefName: branch, url: run.prUrl, source: "local_git" };
  }
  try {
    const result = await execFileAsync("gh", ["pr", "view", run.prUrl, "--json", "state,mergedAt,headRefName,url"], {
      cwd: run.project.repoPath,
      env,
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    });
    return { ...JSON.parse(result.stdout || "{}"), source: "github_metadata" };
  } catch {
    return null;
  }
}

async function collisionSafeRemediationBranch(repoPath, branch, startGeneration = 1) {
  const stem = String(branch || "codex/remediation").replace(/-r[1-9][0-9]*$/, "");
  for (let generation = Math.max(1, Number(startGeneration || 1)); generation <= 100; generation += 1) {
    const candidate = `${stem}-r${generation}`;
    const exists = await gitOk(["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`], { cwd: repoPath })
      || await gitOk(["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`], { cwd: repoPath });
    if (!exists) return { branch: candidate, generation };
  }
  throw new Error("No collision-safe remediation branch was available within the bounded 100-generation search.");
}

export function remediateStaleLinkedPrInState(state, run, input = {}) {
  const task = findTask(state, run.taskId);
  if (!task) throw new Error(`Stale-PR remediation task is missing: ${run.taskId}`);
  if (task.prUrl !== input.expectedPrUrl || task.branchName !== input.expectedBranch) {
    throw new Error("Stale-PR remediation lost its compare-and-set binding; the task changed concurrently.");
  }
  // Candidate/QA authority must be settled through the existing fenced lifecycle,
  // never detached by the pre-provider branch-recovery shortcut.
  if (task.candidateId || task.qaBundleId || task.qaDecision || (state.candidates || []).some((candidate) =>
    !candidate.invalidation && (candidate.manifest?.sources || []).some((source) => source.taskId === task.id))) {
    const error = new Error("Stale-PR remediation requires candidate authority reconciliation before branch recovery.");
    error.code = "stale_pr_candidate_authority_unsettled";
    throw error;
  }
  const now = input.now || new Date().toISOString();
  const oldSubjectSha = String(task.reviewSubjectSha || task.candidateIdentity?.commitSha || "").trim().toLowerCase();
  for (const review of state.reviews || []) {
    if (
      review.taskId === task.id
      && !review.invalidatedAt
      && (!oldSubjectSha || String(review.subjectSha || "").toLowerCase() === oldSubjectSha)
    ) {
      review.invalidatedAt = now;
      review.invalidation = {
        action: "stale_pull_request_remediation",
        reasonCode: "stale_pull_request",
        invalidatedAt: now,
      };
    }
  }
  const nextCycle = Math.max(Number(task.reviewSubjectCycle || 0), Number(task.reviewCycle || 0)) + 1;
  Object.assign(task, {
    branchName: input.newBranch,
    prUrl: "",
    candidateId: "",
    qaBundleId: "",
    qaDecision: null,
    integrationStatus: "",
    integrationCommit: "",
    promotionStatus: "",
    promotionEvidence: null,
    reviewSubjectSha: "",
    reviewSubjectCycle: nextCycle,
    reviewerThreadId: "",
    reviewerThreadIds: {},
    assignedThreadId: "",
    status: "in_progress",
    assignedAgentRole: "builder",
    retryNotBefore: "",
    lastAutomationFailure: "",
    candidateIdentity: {
      branch: input.newBranch,
      baseSha: input.baseSha,
      candidateCycle: nextCycle,
    },
    updatedAt: now,
  });
  delete task.automationBlocker;
  task.remediationHandoff = createRemediationHandoff(task, [{
    id: `stale_pr_${run.id}`,
    outcome: "changes_requested",
    severity: "high",
    role: "techops-reliability",
    stageKey: "repository-recovery",
    author: "StudioOps deterministic remediation",
    createdAt: now,
    body: `Linked pull request ${input.expectedPrUrl} is ${String(input.prState || "closed").toLowerCase()}. Continue from protected base ${input.baseSha} on collision-safe branch ${input.newBranch}. Patch boundary: preserve this task's existing repository and component-map scope; do not reuse the stale PR or cross repository boundaries.`,
  }], now);
  const liveRun = (state.runs || []).find((item) => item.id === run.id);
  if (!liveRun || liveRun.prUrl !== input.expectedPrUrl || liveRun.branchName !== input.expectedBranch) {
    throw new Error("Stale-PR remediation run binding changed concurrently.");
  }
  Object.assign(liveRun, {
    branchName: input.newBranch,
    prUrl: "",
    candidateId: "",
    qaBundleId: "",
    reviewSubjectSha: "",
    candidateCycle: nextCycle,
    candidateIdentity: structuredClone(task.candidateIdentity),
    preflightBaseRef: `origin/${input.defaultBranch}`,
    preflightBaseCommit: input.baseSha,
    stalePrRemediation: {
      reasonCode: "stale_pull_request",
      priorPrUrl: input.expectedPrUrl,
      priorBranch: input.expectedBranch,
      branchGeneration: input.branchGeneration,
      baseSha: input.baseSha,
      observationSource: input.observationSource,
      remediatedAt: now,
    },
    updatedAt: now,
  });
  Object.assign(run, structuredClone(liveRun), { task: structuredClone(task) });
  state.events = state.events || [];
  state.events.push({
    id: nextId(state.events, "event"),
    type: "stale_pull_request_remediated",
    projectId: run.projectId,
    taskId: run.taskId,
    message: `${run.id} cleared stale PR binding and allocated ${input.newBranch} from protected base ${input.baseSha}`,
    createdAt: now,
  });
  return { task, run: liveRun };
}

async function ensureBranchReuseIsSafe(run, env, log) {
  const pr = await readLinkedPrState(run, env);
  if (!pr) return;
  const reason = branchReuseSafetyReason(run, pr);
  if (!reason) return;
  log.write(`${reason}\n`);
  const expectedBranch = branchNameForRun(run);
  const defaultBranch = run.project.defaultBranch || "main";
  const baseSha = (await git(["rev-parse", "--verify", `origin/${defaultBranch}^{commit}`], {
    cwd: run.project.repoPath,
  })).trim().toLowerCase();
  const allocation = await collisionSafeRemediationBranch(
    run.project.repoPath,
    expectedBranch,
    Math.max(1, Number(run.stalePrRemediation?.branchGeneration || 0) + 1),
  );
  await mutateState(async (state) => remediateStaleLinkedPrInState(state, run, {
    expectedPrUrl: run.prUrl,
    expectedBranch,
    newBranch: allocation.branch,
    branchGeneration: allocation.generation,
    defaultBranch,
    baseSha,
    prState: pr.mergedAt ? "merged" : pr.state,
    observationSource: pr.source || "github_metadata",
  }), { operationName: "runner.remediate_stale_pull_request" });
  await recordFailureContainmentActivity({
    taskId: run.taskId,
    action: run.actionType,
    provider: "github",
    reasonCode: "stale_pull_request",
    candidate: { baseSha, candidateCycle: Number(run.candidateCycle || 0) },
    evidence: {
      repository: { branch: allocation.branch, prUrl: "", commitSha: baseSha },
      dependencies: [],
      credentialClass: "available",
      configurationDigest: "",
      policyDigest: "",
      componentMapDigest: run.impactPlan?.manifest?.digest || "",
      serviceHealth: { github: "healthy" },
    },
    type: "repair",
    verifier: { id: "deterministic_repair" },
    outcome: "passed",
  });
  log.write(`StudioOps cleared the exact stale PR/candidate/reviewer binding and allocated ${allocation.branch} from ${baseSha}; no model attempt was charged.\n`);
}

async function remoteBranchExists(repoPath, branch) {
  return gitOk(["rev-parse", "--verify", `refs/remotes/origin/${branch}`], { cwd: repoPath });
}

async function resolveLocalBaseRef(repoPath, branch, defaultBranch) {
  const refs = [
    branch ? `refs/heads/${branch}` : "",
    defaultBranch ? `refs/heads/${defaultBranch}` : "",
    "HEAD",
  ].filter((value, index, items) => value && items.indexOf(value) === index);
  for (const ref of refs) {
    if (await gitOk(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: repoPath })) {
      return {
        ref,
        commit: await git(["rev-parse", "--verify", `${ref}^{commit}`], { cwd: repoPath }),
      };
    }
  }
  return null;
}

async function defaultGitHubRemoteCheck(run, authContext) {
  await git(["ls-remote", "origin"], {
    cwd: run.project.repoPath,
    env: githubAppAuthEnv(authContext, process.env),
    timeout: 60_000,
  });
}

function isGitHubSshOrigin(originUrl) {
  return /^git@github\.com:/i.test(String(originUrl || "").trim())
    || /^ssh:\/\/git@github\.com\//i.test(String(originUrl || "").trim());
}

function inheritedGitHubEnv(baseEnv = process.env) {
  return {
    ...baseEnv,
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: baseEnv.GIT_SSH_COMMAND || "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes",
  };
}

async function defaultInheritedGitHubCredentialCheck(run) {
  const repository = parseGitHubRepoUrl(run.preflightOriginUrl || run.project?.repoUrl);
  if (!repository) throw new Error("The GitHub repository identity could not be resolved.");
  const env = inheritedGitHubEnv(process.env);
  await git(["ls-remote", "--exit-code", "origin", "HEAD"], {
    cwd: run.project.repoPath,
    env,
    timeout: 60_000,
  });
  const result = await execFileAsync("gh", [
    "api",
    `repos/${repository.owner}/${repository.name}`,
    "--jq",
    ".permissions.push",
  ], {
    cwd: run.project.repoPath,
    env,
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
  if (String(result.stdout || "").trim() !== "true") {
    throw new Error(`The active gh identity does not have push permission for ${repository.owner}/${repository.name}.`);
  }
}

function githubCredentialFailure(error) {
  const notes = error?.message || String(error);
  return nonRetryableWorkspaceFailureReason(notes) || "github_credential_failure";
}

export async function preflightRun(run, input = {}) {
  const project = run.project || {};
  const repoPath = String(project.repoPath || "").trim();
  if (!repoPath) {
    return preflightFailure(
      "missing_repo_path",
      "The project does not have a local repository path.",
      "Set the project repoPath to the absolute path of an existing local Git repository.",
    );
  }

  let repositoryStat;
  try {
    repositoryStat = await stat(repoPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return preflightFailure(
        "repo_path_not_found",
        `The configured repository path does not exist: ${repoPath}`,
        "Update repoPath to an existing local checkout, then restore the task to its prior queue state.",
      );
    }
    return preflightFailure(
      "repo_path_inaccessible",
      `The configured repository path cannot be read: ${repoPath}`,
      "Fix the path permissions or update repoPath to a readable local checkout.",
    );
  }
  if (!repositoryStat.isDirectory()) {
    return preflightFailure(
      "repo_path_not_directory",
      `The configured repository path is not a directory: ${repoPath}`,
      "Set repoPath to the root directory of a local Git repository.",
    );
  }
  if (!await gitOk(["rev-parse", "--git-dir"], { cwd: repoPath })) {
    return preflightFailure(
      "not_git_repository",
      `The configured repository path is not a Git repository: ${repoPath}`,
      "Initialize Git in this directory or update repoPath to an existing Git checkout.",
    );
  }

  const repositoryOriginUrl = await gitOutput(["remote", "get-url", "origin"], { cwd: repoPath });
  const configuredOriginUrl = sanitizeOriginUrl(project.repoUrl || repositoryOriginUrl);
  if (run.group === "architect") {
    return {
      ok: true,
      workflowMode: "local",
      originUrl: configuredOriginUrl,
    };
  }
  const workflowMode = resolveProjectWorkflowMode(project, repositoryOriginUrl);
  if (workflowMode === "local") {
    if (usesLocalCandidate(run)) {
      try {
        const candidateIdentity = candidateIdentityForRun(run);
        await verifyLocalCandidate(
          input.workspaceRoot
            || process.env.STUDIOOPS_WORKSPACE_ROOT
            || process.env.MISSION_CONTROL_WORKSPACE_ROOT
            || DEFAULT_WORKSPACE_ROOT,
          candidateIdentity,
        );
        return { ok: true, workflowMode, originUrl: configuredOriginUrl, candidateIdentity };
      } catch (error) {
        return preflightFailure(
          error.code || "local_candidate_preflight_failed",
          error.message,
          error.remediation || "Repair the local candidate artifact and retry; review and candidate cycles remain unchanged.",
        );
      }
    }
    const base = await resolveLocalBaseRef(
      repoPath,
      branchNameForRun(run),
      String(project.defaultBranch || "main").trim(),
    );
    if (!base) {
      return preflightFailure(
        "missing_local_base_ref",
        "The local repository has no feature branch, configured default branch, or valid HEAD commit to build from.",
        "Create an initial commit, create the configured default branch, or point the task at an existing local feature branch.",
      );
    }
    return {
      ok: true,
      workflowMode,
      originUrl: configuredOriginUrl,
      baseRef: base.ref,
      baseCommit: base.commit,
    };
  }

  if (!parseGitHubRepoUrl(repositoryOriginUrl)) {
    return preflightFailure(
      "missing_github_origin",
      "GitHub workflow mode requires an origin remote hosted on github.com.",
      "Add the GitHub repository as the origin remote, or change the project workflowMode to local.",
    );
  }

  const githubRun = {
    ...run,
    workflowMode,
    preflightOriginUrl: repositoryOriginUrl,
    project: { ...project, workflowMode },
  };
  let inheritedCredentialFailure = null;
  if (isGitHubSshOrigin(repositoryOriginUrl)) {
    const checkInherited = input.checkInheritedGitHubCredentials || defaultInheritedGitHubCredentialCheck;
    try {
      await checkInherited(githubRun, input);
      return { ok: true, workflowMode, originUrl: repositoryOriginUrl, gitAuthStrategy: "inherited-ssh" };
    } catch (error) {
      inheritedCredentialFailure = error;
      // A role GitHub App remains the bounded fallback when the machine's SSH/gh identity is unavailable.
    }
  }

  const prepareAuth = input.prepareGitHubAppAuth || prepareGitHubAppAuth;
  const cleanupAuth = input.cleanupGitHubAppAuth || cleanupGitHubAppAuth;
  const checkRemote = input.checkGitHubRemote || defaultGitHubRemoteCheck;
  let authContext = null;
  try {
    authContext = await prepareAuth(githubRun, input);
  } catch (error) {
    const code = githubCredentialFailure(error);
    const inheritedDetail = inheritedCredentialFailure
      ? ` Inherited SSH/gh preflight failed first: ${redactSecrets(
          inheritedCredentialFailure?.message || String(inheritedCredentialFailure),
        )}`
      : "";
    return preflightFailure(
      code,
      `GitHub credentials could not be prepared: ${error?.message || String(error)}${inheritedDetail}`,
      inheritedCredentialFailure
        ? "Repair the installed worker PATH or inherited SSH/gh authentication; GitHub App installation remains only a fallback. Then restore the task to its prior queue state."
        : "Repair the configured GitHub App credentials and installation for this repository, then restore the task to its prior queue state.",
    );
  }
  try {
    await checkRemote(githubRun, authContext, input);
  } catch (error) {
    const repository = parseGitHubRepoUrl(repositoryOriginUrl);
    return preflightFailure(
      "inaccessible_github_remote",
      `The GitHub origin is not accessible: ${redactSecrets(error?.message || String(error), githubAppAuthSecrets(authContext))}`,
      "Verify the origin URL, repository access, network connection, and GitHub App installation permissions.",
      {
        originUrl: repositoryOriginUrl,
        owner: repository?.owner || "",
        repository: repository?.name || "",
      },
    );
  } finally {
    await cleanupAuth(authContext);
  }
  return { ok: true, workflowMode, originUrl: repositoryOriginUrl, gitAuthStrategy: "github-app" };
}

async function localBranchExists(repoPath, branch) {
  return gitOk(["rev-parse", "--verify", `refs/heads/${branch}`], { cwd: repoPath });
}

async function branchCheckedOut(repoPath, branch) {
  const output = await gitOutput(["worktree", "list", "--porcelain"], { cwd: repoPath });
  return output.split("\n").some((line) => line.trim() === `branch refs/heads/${branch}`);
}

async function safeRemoveWorkspace(workspacePath, workspaceRoot) {
  const relative = path.relative(workspaceRoot, workspacePath);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Refusing to remove unsafe workspace path: ${workspacePath}`);
  }
  await rm(workspacePath, { recursive: true, force: true });
}

export async function persistRunWorkspace(run, workspace) {
  run.executionRepoPath = workspace.executionRepoPath;
  run.workspacePath = workspace.workspacePath;
  run.workspaceStrategy = workspace.strategy;
  await mutateNativeWorkspaceState(run.id, async (state) => {
    const liveRun = (state.runs || []).find((item) => item.id === run.id);
    if (!liveRun) return;
    liveRun.executionRepoPath = workspace.executionRepoPath;
    liveRun.workspacePath = workspace.workspacePath;
    liveRun.workspaceStrategy = workspace.strategy;
    liveRun.workspaceProvenanceUntrusted = false;
    liveRun.updatedAt = new Date().toISOString();
  }, { operationName: "runner.persist_workspace" });
}

async function createWorktreeWorkspace(run, workspacePath, branch, startRef, log, gitEnv) {
  const repoPath = run.project.repoPath;
  const hasLocalBranch = await localBranchExists(repoPath, branch);
  const inUse = hasLocalBranch && await branchCheckedOut(repoPath, branch);
  if (inUse) {
    throw new Error(`Branch ${branch} is already checked out in another worktree.`);
  }

  if (hasLocalBranch) {
    await git(["worktree", "add", workspacePath, branch], { cwd: repoPath, env: gitEnv });
  } else {
    await git(["worktree", "add", "-b", branch, workspacePath, startRef], { cwd: repoPath, env: gitEnv });
  }
  log.write(`Workspace strategy: git worktree\n`);
}

async function createCloneWorkspace(run, workspacePath, branch, startRef, log, gitEnv) {
  const repoPath = run.project.repoPath;
  const originUrl = await gitOutput(["remote", "get-url", "origin"], { cwd: repoPath });
  const cloneSource = cloneFallbackSource(repoPath, originUrl);
  await git(["clone", "--no-tags", cloneSource, workspacePath], { cwd: process.cwd(), timeout: 300_000, env: gitEnv });
  await git(["fetch", "origin", "--prune"], { cwd: workspacePath, timeout: 300_000, env: gitEnv });
  await git(["checkout", "-B", branch, startRef], { cwd: workspacePath, env: gitEnv });
  log.write(`Workspace strategy: isolated clone fallback\n`);
  log.write(`Clone source: ${originUrl ? "origin remote" : "local repository"}\n`);
}

export function cloneFallbackSource(repoPath, originUrl) {
  return String(originUrl || "").trim() || repoPath;
}

export async function prepareRunWorkspace(run, input = {}, log, authContext = null) {
  if (run.group === "architect") {
    log.write("Workspace strategy: read-only source checkout for systems architecture\n");
    return {
      executionRepoPath: run.project.repoPath,
      workspacePath: "",
      strategy: "source-checkout",
    };
  }
  const workflowMode = run.workflowMode || resolveProjectWorkflowMode(run.project, run.preflightOriginUrl);
  const gitEnv = workflowMode === "local" ? localGitEnv() : workflowAuthEnv(workflowMode, authContext, process.env);
  const enabled = booleanOption(
    input.useWorkspaces
      ?? input.workspaces
      ?? process.env.STUDIOOPS_USE_WORKSPACES
      ?? process.env.MISSION_CONTROL_USE_WORKSPACES,
    true,
  );
  if (!enabled && workflowMode !== "local") {
    await withGitRepositoryLock(run.project.repoPath, async () => {
      await git(["fetch", "origin", "--prune"], { cwd: run.project.repoPath, timeout: 300_000, env: gitEnv });
      await ensureBranchReuseIsSafe(run, gitEnv, log);
    }, input.gitLock || {});
    return {
      executionRepoPath: run.project.repoPath,
      workspacePath: "",
      strategy: "source-checkout",
    };
  }

  const workspaceRoot = resolveWorkspaceRoot(
    input.workspaceRoot
      || process.env.STUDIOOPS_WORKSPACE_ROOT
      || process.env.MISSION_CONTROL_WORKSPACE_ROOT
      || DEFAULT_WORKSPACE_ROOT,
  );
  const defaultBranch = run.project.defaultBranch || "main";
  const projectKey = slugify(run.project.key || run.projectId || "project");
  const persistPreparedWorkspace = async (workspace) => {
    workspace.gitHooksPath = await installPrePushValidationHook(run, log, {
      root: input.validationHookRoot,
      path: input.path,
    });
    await (input.persistRunWorkspace || persistRunWorkspace)(run, workspace);
    return workspace;
  };

  await mkdir(path.join(workspaceRoot, projectKey), { recursive: true });
  return withGitRepositoryLock(run.project.repoPath, async () => {
    log.write(`Acquired source repository Git lock: ${run.project.repoPath}\n`);
    let startRef;
    let startCommit = "";
    if (workflowMode === "github") {
      await git(["fetch", "origin", "--prune"], { cwd: run.project.repoPath, timeout: 300_000, env: gitEnv });
      await ensureBranchReuseIsSafe(run, gitEnv, log);
    }
    const branch = branchNameForRun(run);
    const workspacePath = path.join(workspaceRoot, projectKey, `${slugify(run.id)}-${slugify(branch)}`);
    await safeRemoveWorkspace(workspacePath, workspaceRoot);
    if (workflowMode === "github") {
      startRef = await remoteBranchExists(run.project.repoPath, branch)
        ? `origin/${branch}`
        : `origin/${defaultBranch}`;
    } else if (!usesLocalCandidate(run)) {
      const base = run.preflightBaseRef && run.preflightBaseCommit
        ? { ref: run.preflightBaseRef, commit: run.preflightBaseCommit }
        : await resolveLocalBaseRef(run.project.repoPath, branch, defaultBranch);
      if (!base) throw new Error("Local workspace preparation could not resolve a valid local base ref.");
      startRef = base.ref;
      startCommit = base.commit;
    } else {
      startRef = `candidate:${run.candidateIdentity?.commitSha || run.reviewSubjectSha || "recorded"}`;
    }

    log.write(`Preparing isolated workspace for ${run.id}\n`);
    log.write(`Source repo: ${run.project.repoPath}\n`);
    log.write(`Workspace: ${workspacePath}\n`);
    log.write(`Branch: ${branch}\n`);
    log.write(`Start ref: ${startRef}\n`);

    if (workflowMode === "local") {
      await prepareLocalWorkspace({
        sourceRepoPath: run.project.repoPath,
        workspacePath,
        branch,
        originUrl: run.preflightOriginUrl || await gitOutput(["remote", "get-url", "origin"], { cwd: run.project.repoPath }),
        root: workspaceRoot,
        identity: run.candidateIdentity || run,
        useCandidate: usesLocalCandidate(run),
        log,
      });
      const workspace = { executionRepoPath: workspacePath, workspacePath, strategy: "local-clone" };
      return persistPreparedWorkspace(workspace);
    }

    try {
      await createWorktreeWorkspace(run, workspacePath, branch, startRef, log, gitEnv);
      const workspace = { executionRepoPath: workspacePath, workspacePath, strategy: "worktree" };
      return persistPreparedWorkspace(workspace);
    } catch (error) {
      log.write(`Worktree preparation fell back to clone: ${error.message}\n`);
      await safeRemoveWorkspace(workspacePath, workspaceRoot);
      await mkdir(path.dirname(workspacePath), { recursive: true });
      await createCloneWorkspace(run, workspacePath, branch, startRef, log, gitEnv);
      const workspace = { executionRepoPath: workspacePath, workspacePath, strategy: "clone" };
      return persistPreparedWorkspace(workspace);
    }
  }, input.gitLock || {});
}

function withExecutionWorkspace(run, workspace) {
  return {
    ...run,
    executionRepoPath: workspace.executionRepoPath,
    workspacePath: workspace.workspacePath,
    workspaceStrategy: workspace.strategy,
    gitHooksPath: workspace.gitHooksPath || "",
    project: {
      ...run.project,
      sourceRepoPath: run.project.repoPath,
      repoPath: workspace.executionRepoPath || run.project.repoPath,
    },
  };
}

export async function withExecutionImpactPlan(run) {
  const executionCommitSha = (await gitOutput(["rev-parse", "HEAD"], { cwd: run.project.repoPath })).trim();
  if (!/^[a-f0-9]{40}$/.test(executionCommitSha)) throw new Error("Prepared workspace commit is unavailable.");
  const sourceCommit = run.group === "reviewer"
    ? run.reviewSubjectSha || run.candidateIdentity?.commitSha || executionCommitSha : executionCommitSha;
  if (sourceCommit !== executionCommitSha) throw new Error("Prepared workspace does not match the review candidate.");
  const impactPlan = resolveProjectImpactPlan({
    project: run.project,
    task: run.task || {},
    repoRoot: run.project.repoPath,
    sourceCommit,
    loadedMap: loadProjectComponentImpactMapAtCommit(run.project, sourceCommit, { repoRoot: run.project.repoPath }),
  });
  assertImpactPlanProjectBinding(impactPlan, run.project);
  if (run.task?.impactScopePlan) {
    assertImpactPlanProjectBinding(run.task.impactScopePlan, run.project);
    impactPlan.allowedFileScope = [...run.task.impactScopePlan.allowedFileScope];
    impactPlan.editScopeDigest = impactScopeDigest(run.task.impactScopePlan);
  }
  return {
    ...run,
    executionCommitSha,
    impactPlan,
    fileScope: impactPlan.allowedFileScope.length ? impactPlan.allowedFileScope : run.fileScope,
    fileScopeExplicit: impactPlan.allowedFileScope.length > 0 || run.fileScopeExplicit,
  };
}

async function prepareRunAuth(run, input = {}) {
  if (run.workflowMode === "local" || run.gitAuthStrategy === "inherited-ssh") return null;
  const prepareAuth = input.prepareGitHubAppAuth || prepareGitHubAppAuth;
  return prepareAuth(run, input);
}

export function planRunnableRuns(state, input = {}) {
  const limit = Math.max(1, Number(input.limit || input.maxRuns || 1));
  const activeCount = (state.runs || []).filter((run) => (
    ACTIVE_STATUSES.has(run.status) && !activeRunStaleReason(run, input)
  )).length;
  const available = Math.max(0, limit - activeCount);
  const selfUpdateLease = activeSelfUpdateLease(state, input);
  const runnable = [];
  const skipped = [];
  const plannedRuns = [];
  const creditPlan = input.creditPolicy?.enabled || state.meta?.creditObservedExhaustion?.clearanceFundingMode === "prepaid"
    || (state.runs || []).some(run => run.status === "queued" && run.creditAdmission?.fundingMode === "prepaid") ? createCreditReservationPlan(state,
    run => runConsumesExecutionCapacity(state, run, input), input.failureIncidents,
    run => runConsumesExecutionCapacity(state, run, { ...input, project: undefined, projects: undefined })) : null;

  for (const [index, run] of (state.runs || []).entries()) {
    if (!RUNNABLE_STATUSES.has(run.status)) continue;
    if (selfUpdateLease) {
      skipped.push({ runId: run.id, taskId: run.taskId, reason: `self_update_in_progress:${selfUpdateLease.id}` });
      continue;
    }
    const project = findProject(state, run.projectId);
    const task = findTask(state, run.taskId);
    const executionBlocker = queuedRunExecutionBlocker(state, run, input);
    if (executionBlocker) {
      skipped.push({ runId: run.id, taskId: run.taskId, reason: executionBlocker });
      continue;
    }
    const creditAdmission = creditPlan ? creditClaimAssessment(state, run, creditPlan, input, index) : null;
    if (creditAdmission && !creditAdmission.allowed) {
      releaseQueuedCreditReservation(creditPlan, run.id);
      skipped.push({ runId: run.id, taskId: run.taskId, reason: `credit_gate:${creditAdmission.code}` });
      continue;
    }
    const laneConflict = findRunnableLaneConflict(state, run, plannedRuns);
    if (laneConflict) {
      skipped.push({ runId: run.id, taskId: run.taskId, reason: `lane_conflict:${laneConflict.taskId || laneConflict.id}` });
      continue;
    }
    if (runnable.length >= available) {
      skipped.push({ runId: run.id, taskId: run.taskId, reason: "runner_limit" });
      continue;
    }
    plannedRuns.push(run);
    // Provisional ownership belongs only to admitted candidates. This updates
    // the local plan, never the durable run or its actual-claim evidence.
    if (creditPlan) recordCreditClaim(creditPlan, run, creditAdmission);
    runnable.push({
      ...run,
      project,
      candidateIdentity: task?.candidateIdentity ? { ...task.candidateIdentity, taskId: task.id } : undefined,
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    limit,
    activeCount,
    available,
    runnable,
    skipped,
  };
}

function githubWorkflowAuthForLog(run, authContext) {
  if (run.gitAuthStrategy === "inherited-ssh") {
    return "GitHub auth: verified inherited SSH transport and gh CLI identity\n";
  }
  return formatGitHubAppAuthForLog(authContext);
}

function githubWorkflowAuthForPrompt(run, authContext) {
  if (run.gitAuthStrategy === "inherited-ssh") {
    return `Existing GitHub SSH and gh authentication:
- StudioOps verified the repository's SSH origin non-interactively before this run.
- StudioOps verified that the active gh identity has push permission for the exact repository.
- Use the configured SSH origin for git fetch/push and the existing gh session for pull-request operations.
- Do not run gh auth login, print credential values, alter the repository remote, or copy credentials into files.`;
  }
  return formatGitHubAppAuthForPrompt(authContext);
}

export function runnerPrompt(run, project, authContext = null) {
  const missionControlCli = path.join(MODULE_DIR, "mission-control-cli.js");
  const taskUrl = run.taskUrl || `http://127.0.0.1:4317/tasks/${run.taskId}`;
  const sourceRepoPath = project?.sourceRepoPath || project?.repoPath || "(not recorded)";
  const executionRepoPath = run.executionRepoPath || project?.repoPath || "(not recorded)";
  if (run.impactPlan) assertImpactPlanProjectBinding(run.impactPlan, project);
  const impactPacket = run.impactPlan
    ? formatImpactPlanForPrompt(run.impactPlan)
    : "SCOPED CONTEXT PACKET\n- No repository component map was available. Fail closed to the declared file scope and final aggregate validation.";
  return `${run.repositoryContextPacket ? `${run.repositoryContextPacket}\n\n` : ""}${impactPacket}

StudioOps automation run: ${run.id}

You are being launched automatically by StudioOps.

Run details:
- Run ID: ${run.id}
- Role: ${run.role}
- Action: ${run.actionType}
- Project: ${project?.name || run.projectId}
- Repository path: ${executionRepoPath}
- Source repository path: ${sourceRepoPath}
- Workspace strategy: ${run.workspaceStrategy || "source-checkout"}
- Workflow mode: ${run.workflowMode || project?.workflowMode || "auto"}
- Work lane: ${run.lane || "(not recorded)"}
- File scope: ${(run.fileScope || []).join(", ") || "(not recorded)"}
- Task: ${run.taskId}
- Task URL: ${taskUrl}
- Branch: ${run.branchName || "(not recorded)"}
- PR: ${run.prUrl || "(not recorded)"}
- Model: ${run.model || DEFAULT_EXECUTION_POLICY.model}
- Reasoning effort: ${run.modelReasoningEffort || DEFAULT_EXECUTION_POLICY.reasoningEffort}
- Attempt: ${run.attempt || 1}/${run.maxAttempts || DEFAULT_EXECUTION_POLICY.maxAttempts}

${run.workflowMode === "local"
    ? "Local project workflow:\n- GitHub App authentication is disabled for this run.\n- Do not fetch an external remote, push commits, or open/update a pull request.\n- Work only in the isolated local workspace and preserve the resulting local branch and commits."
    : githubWorkflowAuthForPrompt(run, authContext)}

StudioOps CLI:
\`node ${missionControlCli}\`

Automation rules:
- This run is ${run.group === "architect" ? "a systems-architecture pass: inspect the repository and supplied assets, create/update StudioOps tasks, and record the architecture decision; do not edit product code or create a feature branch/PR" : "an implementation or review pass governed by the task prompt"}.
- You may create local branches, edit code, run validation, commit, push, and open/update a PR when the task requires it.
- Do not merge PRs.
- Do not deploy production.
- Do not send emails, push notifications, Discord messages, SMS, payment actions, toy/device actions, or other external side effects unless the task explicitly authorizes that action.
- Do not commit secrets, tokens, .env files, private user data, or unrelated changes.
- If you discover necessary follow-up work, add it to StudioOps with \`node ${missionControlCli} add-task ...\`, including user story and acceptance criteria.
- Keep code edits inside the repository path for this run. If it differs from the source repository path, you are in an isolated workspace; do not edit the source checkout directly.
- Continue from the current task evidence and committed workspace. Avoid redoing work already recorded as complete.
- Keep edits inside the work lane and file scope unless the task comment explicitly authorizes expanding scope.
- When implementation/review work is ready, update the task and leave a clear StudioOps comment with changed files, validation, known gaps, branch/PR, and next review step.
- If blocked, add a StudioOps comment explaining the blocker and set the task to an appropriate blocked/needs_changes state.
- The runner will mark this run completed or failed based on your process exit code.
Bounded inspection rules:
- Start with the repository index above. For indexed locations, go directly to the named symbol and line range. Treat the scoped packet as the edit and validation boundary.
- If the index is partial or omits a needed symbol, use one bounded search for that specific gap. If retrieval is unavailable, start with the declared component or file scope and use the same bounded search. Read only the relevant sections of policies and guides.
- Codex caps tool results sent to the model. If a result is shortened, narrow the next read to the missing evidence. Save full test output privately and report the exit status and targeted failure excerpt.
- Inspect component maps by the required component or JSON keys. Batch independent targeted searches and file excerpts in one command when practical; keep each excerpt focused (normally at most 80 lines) and cap the command's combined output at 8,000 characters. Check every result; run dependent or adaptive steps sequentially.
- Do not concatenate full source, test, standard, README, state, task, or log files into one command. Redirect noisy validation output to a private local log and print only exit status plus a short relevant excerpt.
- The first oversized command is guidance and the same worker continues. Use the output already returned; do not repeat an equivalent broad command or output. Preserved discovery artifacts are digest-bound evidence for targeted excerpts, not an instruction to print the artifact again.
- The cumulative output limit is a hard stop; batch independent focused reads and proceed to the concrete handoff once the necessary evidence is available rather than repeating discovery.
${run.workflowMode === "local"
    ? "- Local mode forbids pushes and pull requests; leave the local branch, exact full subject SHA, validation evidence, and builder comment recorded on the task."
    : "- A successful process is not enough by itself: builders must leave the task linked to a branch and PR and move it to builder_review; reviewers must record an explicit review outcome. StudioOps verifies this handoff after the process exits."}

Original prompt:

${run.prompt || ""}
`;
}

function restoreTaskStatusForRun(run, task) {
  if (run.actionType === "start_architecture") return "architecture_pending";
  if (["start_builder_fix", "return_to_builder"].includes(run.actionType)) return "needs_changes";
  if (["start_builder", "unblock_task"].includes(run.actionType)) return "queued";
  if (run.actionType === "qa_integration_blocked") return "qa_review";
  if (["start_review", "continue_review"].includes(run.actionType)) return task.status || "builder_review";
  return task.status || "queued";
}

function reviewerRecordedOutcome(state, run, task) {
  const startedAt = Date.parse(run.startedAt || "");
  const candidateCycle = Number(run.candidateCycle);
  const subjectSha = run.reviewSubjectSha;
  if (!Number.isFinite(startedAt) || !Number.isSafeInteger(candidateCycle) || candidateCycle < 1
    || typeof subjectSha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(subjectSha)
    || typeof run.reviewStageKey !== "string" || !run.reviewStageKey
    || typeof run.reviewStageStatus !== "string" || !run.reviewStageStatus
    || task?.reviewSubjectSha !== subjectSha
    || currentReviewCandidateCycle(task) !== candidateCycle) return false;
  return (state.reviews || []).some((review) => {
    if (!reviewMatchesCurrentCandidate(task, review)
      || review.taskId !== run.taskId || review.role !== run.role
      || Number(review.candidateCycle) !== candidateCycle
      || review.subjectSha !== subjectSha
      || review.stageKey !== run.reviewStageKey
      || review.status !== run.reviewStageStatus
      || !["approved", "changes_requested", "skipped"].includes(review.outcome)) return false;
    const createdAt = Date.parse(review.createdAt || "");
    return !Number.isFinite(startedAt) || (Number.isFinite(createdAt) && createdAt >= startedAt - 1_000);
  });
}

export function reviewerRunSupersessionReason(run, task) {
  if (run.group !== "reviewer" || !task) return "";
  const runCandidateCycle = Number(run.candidateCycle || 0);
  const taskCandidateCycle = currentReviewCandidateCycle(task);
  if (
    runCandidateCycle <= 0
    || taskCandidateCycle <= runCandidateCycle
  ) {
    return "";
  }
  return "review_candidate_superseded";
}

export function successfulHandoffFailure(state, run, task) {
  if (!task) return "task_missing_after_run";
  if (run.group === "architect") {
    if (task.architectureStatus !== "completed") return "architecture_handoff_missing";
    const childTaskIds = task.architectureDecisionTaskIds || [];
    if (!childTaskIds.length) return "architecture_task_graph_missing";
    const childTasks = childTaskIds.map((taskId) => findTask(state, taskId));
    if (
      childTasks.some((child) => !child)
      || childTasks.some((child) => !architectureIsCompleteInState(state, child))
    ) return "architecture_task_graph_invalid";
    return "";
  }
  if (reviewerRunSupersessionReason(run, task)) return "";
  if (run.group === "builder") {
    if (task.status !== "in_progress" && task.status !== "qa_review") return "";
    const localReviewSubjectReady = run.workflowMode === "local"
      && task.branchName
      && taskHasExactReviewSubject(task);
    const reviewEvidenceReady = run.workflowMode === "local"
      ? localReviewSubjectReady
      : task.branchName && task.prUrl;
    if (reviewEvidenceReady && run.actionType !== "qa_integration_blocked") return "";
    if (run.actionType === "qa_integration_blocked" && !BLOCKED_QA_INTEGRATION_STATUSES.has(task.integrationStatus)) return "";
    return "builder_handoff_missing";
  }
  if (run.group === "reviewer" && !reviewerRecordedOutcome(state, run, task)) return "review_outcome_missing";
  return "";
}

function applySuccessfulHandoff(state, run, task, now, options = {}) {
  if (!task) return;
  task.retryNotBefore = "";
  task.lastAutomationFailure = "";
  delete task.automationBlocker;
  if (
    run.group === "builder"
    && task.status === "in_progress"
    && (run.workflowMode === "local"
      ? task.branchName && taskHasExactReviewSubject(task)
      : task.branchName && task.prUrl)
  ) {
    task.status = "builder_review";
    task.assignedAgentRole = "";
    task.reviewerThreadId = "";
    if (!options.preserveBuilderReviewCycle) {
      task.reviewCycle = Number(task.reviewCycle || 0) + 1;
    }
    task.updatedAt = now;
  }
}

function recordRunUsage(run, usage, now) {
  const normalized = normalizeExecutionUsage(usage || {});
  const tokenBudget = Math.max(0, Number(run.tokenBudget || run.costTelemetry?.tokenBudget || 0));
  const rawContextTokenBudget = Math.max(0, Number(run.rawContextTokenBudget || run.costTelemetry?.rawContextTokenBudget || DEFAULT_EXECUTION_POLICY.rawContextTokenBudget));
  const costBudget = Math.max(0, Number(run.costBudget || 0));
  const tokenExceeded = tokenBudget > 0 && normalized.effectiveBudgetTokens > tokenBudget;
  const rawContextExceeded = rawContextTokenBudget > 0 && normalized.rawTotalTokens > rawContextTokenBudget;
  const costExceeded = costBudget > 0
    && normalized.actualCredits !== null
    && normalized.actualCredits > costBudget;
  run.costTelemetry = {
    ...(run.costTelemetry || {}),
    ...normalized,
    tokenBudget,
    effectiveTokenBudget: tokenBudget,
    rawContextTokenBudget,
    costBudget,
    tokenExceeded,
    effectiveBudgetExceeded: tokenExceeded,
    rawContextExceeded,
    costExceeded,
    creditTelemetryStatus: normalized.creditTelemetryStatus,
    authoritativeCreditStatus: normalized.authoritativeCreditStatus,
    recordedAt: now,
  };
  return { tokenExceeded, rawContextExceeded, costExceeded };
}

function applyBudgetExceededToTask(task, run, now) {
  if (!task) return;
  const resumeStatus = restoreTaskStatusForRun(run, task);
  task.status = "blocked";
  task.assignedAgentRole = "owner";
  task.retryNotBefore = "";
  task.lastAutomationFailure = run.exitCode;
  task.lastAutomationFailureRunId = run.id;
  task.automationBlocker = {
    type: "budget",
    reason: run.exitCode,
    runId: run.id,
    resumeStatus,
    blockedAt: now,
    telemetry: run.costTelemetry,
  };
  task.updatedAt = now;
}

function preserveBudgetTelemetryOnTask(state, task, run, now, { workerBlocked = false } = {}) {
  if (!task) return;
  const pausedTasks = run.group === "architect" && !workerBlocked
    ? [task, ...(state.tasks || []).filter((candidate) => (
      (task.architectureDecisionTaskIds || []).includes(candidate.id)
    ))]
    : [task];
  for (const pausedTask of pausedTasks) {
    pausedTask.budgetTelemetry = {
      ...run.costTelemetry,
      runId: run.id,
      disposition: workerBlocked ? "worker_blocked" : "handoff_preserved",
      continuationStopped: true,
      recordedAt: now,
    };
    pausedTask.budgetPause = {
      runId: run.id,
      reason: run.exitCode,
      resumeStatus: pausedTask.status,
      pausedAt: now,
      message: workerBlocked ? "Automatic continuation is paused pending resolution of the worker's block and budget review."
        : "Automatic continuation is paused pending owner review of the preserved handoff.",
    };
    pausedTask.updatedAt = now;
  }
}

export function applyFailedRunToTask(task, run, reason, now) {
  if (!task || task.automationBlocker?.type === "configuration") return { blocked: true, retryAt: "" };
  const attempt = Math.max(1, Number(run.attempt || 1));
  const maxAttempts = Math.max(1, Number(run.maxAttempts || DEFAULT_EXECUTION_POLICY.maxAttempts));
  task.lastAutomationFailure = reason;
  task.lastAutomationFailureRunId = run.id;
  task.updatedAt = now;
  if (
    reason === "sdk_error"
    && run.provider === "codex-sdk"
    && task.preferredRunnerProvider !== "codex-cli"
  ) {
    task.preferredRunnerProvider = "codex-cli";
    task.automationAttemptEpoch = Number(task.automationAttemptEpoch || 0) + 1;
    task.automationFailover = {
      from: "codex-sdk",
      to: "codex-cli",
      reason,
      runId: run.id,
      failedOverAt: now,
    };
    task.status = restoreTaskStatusForRun(run, task);
    task.assignedAgentRole = run.group === "reviewer" ? run.role : run.group === "architect" ? "systems-architect" : "builder";
    task.retryNotBefore = new Date(Date.parse(now) + 15_000).toISOString();
    return { blocked: false, retryAt: task.retryNotBefore, failedOver: true };
  }
  if (attempt >= maxAttempts) {
    const resumeStatus = restoreTaskStatusForRun(run, task);
    task.status = "blocked";
    task.assignedAgentRole = "owner";
    task.retryNotBefore = "";
    const recoveryCount = Math.max(0, Number(task.lastAutomationRecoveryCount || 0));
    const recoveryDelayMs = Math.min(15 * 60 * 1000, 2 * 60 * 1000 * (2 ** recoveryCount));
    task.automationBlocker = {
      type: "transient",
      reason,
      runId: run.id,
      attempts: attempt,
      resumeStatus,
      blockedAt: now,
      retryAt: new Date(Date.parse(now) + recoveryDelayMs).toISOString(),
      recoveryCount,
    };
    return { blocked: true, retryAt: "" };
  }
  const backoffMs = Math.max(1_000, Number(run.retryBackoffMs || DEFAULT_EXECUTION_POLICY.retryBackoffMs)) * attempt;
  task.status = restoreTaskStatusForRun(run, task);
  task.assignedAgentRole = run.group === "reviewer" ? run.role : "builder";
  task.retryNotBefore = new Date(Date.parse(now) + backoffMs).toISOString();
  return { blocked: false, retryAt: task.retryNotBefore };
}

export function classifyRunFailureReason(run = {}, code = "", notes = "") {
  const value = `${code} ${notes}`.toLowerCase();
  if (/review .+ history is immutable|stale-pr remediation requires candidate authority reconciliation/.test(value)) return "execution_failed";
  if (/output.*budget|command_output|raw_context/.test(value)) return "output_guard_exceeded";
  if (/validation|test_failed|check_failed/.test(value)) return "validation_failed";
  if (/rate.?limit|quota|too many requests|\b429\b/.test(value)) return "provider_rate_limited";
  if (/unauthorized|forbidden|bad credentials|auth_failed|\b401\b|\b403\b/.test(value)) return "provider_auth_failed";
  if (/credential|private-key|github_app_not_installed|missing_github/.test(value)) return "credential_unavailable";
  if (/repository|remote|workspace|git ref|branch.*missing|not a git/.test(value)) return "repository_unavailable";
  if (/service.*unhealthy|health check/.test(value)) return "service_unhealthy";
  if (/dependency|module not found|command not found/.test(value)) return "dependency_unavailable";
  if (/spawn|timeout|aborted|provider|sdk_error|network|econn|temporar/.test(value)) return "provider_unavailable";
  return "execution_failed";
}

function fullGitSha(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return /^[a-f0-9]{40}$|^[a-f0-9]{64}$/.test(normalized) ? normalized : "";
}

function canonicalPrUrl(value) {
  const normalized = String(value || "").trim();
  return /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*$/.test(normalized)
    ? normalized
    : "";
}

function canonicalCandidateId(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_.:-]{0,179}$/.test(normalized) ? normalized : "";
}

function failureCandidateForRun(run = {}) {
  const identity = run.candidateIdentity || {};
  return {
    candidateId: canonicalCandidateId(run.candidateId),
    commitSha: fullGitSha(identity.commitSha || run.reviewSubjectSha || run.executionCommitSha),
    treeSha: fullGitSha(identity.treeSha),
    baseSha: fullGitSha(identity.baseSha || run.preflightBaseCommit),
    manifestDigest: /^sha256:[a-f0-9]{64}$/.test(String(run.candidateManifestDigest || ""))
      ? run.candidateManifestDigest
      : "",
    candidateCycle: Math.max(0, Number(identity.candidateCycle || run.candidateCycle || 0)),
  };
}

function failureExecutionConfiguration(run = {}, input = {}) {
  const recorded = run.failureEvidenceConfiguration || {};
  const executableIdentityDigest = input.codexBin || !recorded.executableIdentityDigest
    ? sha256Digest({ provider: normalizeFailureProvider(run.provider || input.provider || "codex"), executable: resolveCodexBin(input) })
    : recorded.executableIdentityDigest;
  return {
    outputGuard: normalizeRunOutputGuard(input.outputGuard || recorded.outputGuard),
    executableIdentityDigest,
    timeoutMs: Math.max(60_000, Number(input.timeoutMs || recorded.timeoutMs || run.timeoutMs
      || process.env.MISSION_CONTROL_RUN_TIMEOUT_MS || DEFAULT_RUN_TIMEOUT_MS)),
    maxAttempts: Math.max(1, Number(input.maxAttempts || recorded.maxAttempts || run.maxAttempts || DEFAULT_EXECUTION_POLICY.maxAttempts)),
    retryBackoffMs: Math.max(1_000, Number(input.retryBackoffMs || recorded.retryBackoffMs || run.retryBackoffMs || DEFAULT_EXECUTION_POLICY.retryBackoffMs)),
    readPolicyVersion: WORKER_OUTPUT_POLICY_VERSION,
  };
}

export function failureEvidenceForRun(run = {}, state = {}, input = {}) {
  const task = findTask(state, run.taskId) || run.task || {};
  const dependencyIds = [...new Set((task.dependsOnTaskIds || task.dependencies || task.dependsOn || [])
    .map((entry) => typeof entry === "string" ? entry : entry?.taskId || entry?.id)
    .filter(Boolean))].sort();
  const dependencyDelivery = dependencyIds
    .map((taskId) => {
      const dependency = findTask(state, taskId);
      const candidate = failureCandidateForRun(dependency || {});
      return {
        taskId,
        status: String(dependency?.status || "unknown").toLowerCase().replace(/[^a-z0-9_.:-]/g, "_") || "unknown",
        source: { commitSha: candidate.commitSha, treeSha: candidate.treeSha, baseSha: candidate.baseSha },
      };
    });
  // General stateVersion advances for comments and bookkeeping. Only delivered
  // status/candidate changes may establish new dependency recovery evidence.
  const dependencies = dependencyDelivery.map(({ taskId, status }) => ({ taskId, stateVersion: 0, status }));
  const configuration = failureExecutionConfiguration(run, input);
  const identity = failureCandidateForRun(run);
  const componentMapDigest = String(run.impactPlan?.manifest?.digest || task.impactEvidence?.componentMapDigest || "");
  return {
    repository: {
      branch: branchNameForRun(run),
      prUrl: canonicalPrUrl(run.prUrl || task.prUrl),
      commitSha: identity.commitSha || identity.baseSha,
    },
    dependencies,
    credentialClass: /missing|credential|auth/.test(String(run.exitCode || "").toLowerCase()) ? "missing" : "unknown",
    configurationDigest: sha256Digest({
      workflowMode: run.workflowMode || run.project?.workflowMode || "auto",
      ...configuration,
    }),
    policyDigest: sha256Digest({
      action: run.actionType,
      group: run.group,
      lane: run.lane || "",
      fileScope: run.fileScope || [],
      dependencyDelivery,
      readPolicyVersion: WORKER_OUTPUT_POLICY_VERSION,
    }),
    componentMapDigest: /^sha256:[a-f0-9]{64}$/.test(componentMapDigest) ? componentMapDigest : "",
    serviceHealth: { runner: "healthy" },
  };
}

function failureAuthorityForRun(run, reasonCode, state, evidenceOverride = null, input = {}) {
  return {
    taskId: run.taskId,
    action: run.actionType,
    provider: normalizeFailureProvider(run.provider || "codex"),
    reasonCode,
    candidate: failureCandidateForRun(run),
    evidence: evidenceOverride || failureEvidenceForRun(run, state, input),
  };
}

async function persistFailureClaim(run, claim) {
  run.failureContainmentClaim = {
    incidentId: claim.incident.incidentId,
    generation: claim.incident.generation,
    fingerprintDigest: claim.incident.fingerprintDigest,
    evidenceDigest: claim.incident.evidenceDigest,
    reasonCode: claim.incident.reasonCode,
    paidAttempt: claim.incident.paidAttempts,
    claimedAt: claim.incident.updatedAt,
  };
  await mutateState(async (state) => {
    const liveRun = (state.runs || []).find((item) => item.id === run.id);
    if (liveRun?.status !== "running") throw new Error("Failure-attempt claim lost the exact running-run binding.");
    liveRun.failureContainmentClaim = structuredClone(run.failureContainmentClaim);
    liveRun.updatedAt = claim.incident.updatedAt;
  }, { operationName: "runner.persist_failure_attempt_claim" });
}

export function denyPaidFailureAttemptInState(state, run, claim, now = new Date().toISOString()) {
    const liveRun = (state.runs || []).find((item) => item.id === run.id);
    const task = findTask(state, run.taskId);
    if (liveRun?.status !== "running") return false;
    {
      liveRun.status = "cancelled";
      liveRun.exitCode = claim.reason === "backoff" ? "failure_backoff" : "failure_circuit_open";
      liveRun.attemptConsumed = false;
      liveRun.completedAt = now;
      liveRun.updatedAt = now;
      liveRun.failureAttemptDenial = { reason: claim.reason, incidentId: claim.incident.incidentId,
        generation: claim.incident.generation, backoffUntil: claim.incident.backoffUntil || "" };
    }
    if (task) {
      const open = claim.incident.state === "open";
      const held = Boolean(task.workerHandoffBlock);
      task.status = open || held ? "blocked" : restoreTaskStatusForRun(run, task);
      task.assignedAgentRole = held ? "owner" : open ? "techops-reliability" : run.group === "reviewer" ? run.role : "builder";
      const priorBackoff = task.retryNotBefore || "";
      const claimBackoff = claim.incident.backoffUntil || "";
      task.retryNotBefore = held && priorBackoff && (!claimBackoff || !Number.isFinite(Date.parse(priorBackoff))
        || Date.parse(priorBackoff) >= Date.parse(claimBackoff)) ? priorBackoff : claimBackoff;
      // A held task can already have an unrelated blocker/circuit. The durable
      // incident and the run's denial receipt retain this denial independently.
      if (!held) task.automationCircuit = failureIncidentCompatibilityCircuit(claim.incident, { runId: run.id });
      if (open && !held) {
        task.automationBlocker = {
          type: "failure_containment",
          reason: claim.reason,
          incidentId: claim.incident.incidentId,
          resource: `${run.projectId}:${run.taskId}`,
          retryAt: "",
          blockedAt: now,
        };
      } else if (!open && !held) {
        delete task.automationBlocker;
      }
      task.updatedAt = now;
    }
    return true;
}

async function denyPaidFailureAttempt(run, claim) {
  await mutateState(async (state) => denyPaidFailureAttemptInState(state, run, claim),
    { operationName: "runner.deny_paid_failure_attempt" });
}

export async function claimCurrentFailureAttempt(run, input = {}) {
  const state = input.state || await (input.readState || readState)();
  const incidents = input.failureIncidents || await (input.readFailureIncidents || readFailureIncidents)({ taskId: run.taskId });
  const matches = [...new Set(incidents.map((incident) => incident.reasonCode))]
    .map((reasonCode) => selectFailureIncident(incidents, failureAuthorityForRun(run, reasonCode, state, null, input))).filter(Boolean);
  const selected = matches.find(({incident, paidAttempts}) => incident.state === "open" || paidAttempts >= 2)
    || matches.find(({incident}) => incident.state === "backoff" && Date.parse(incident.backoffUntil) > Date.now()) || matches[0];
  const match = selected?.incident;
  if (!match) return { admitted: true, reason: "no_active_failure_generation", incident: null };
  const authority = { ...match.fingerprint, evidence: match.evidence };
  const claim = await (input.claimFailureAttempt || claimFailureContainmentPaidAttempt)({
    ...authority,
    initiator: "runner",
    transport: String(run.provider || "codex").replaceAll("-", "_"),
  });
  if (claim.admitted) await (input.persistFailureClaim || persistFailureClaim)(run, claim);
  else await (input.denyPaidFailureAttempt || denyPaidFailureAttempt)(run, claim);
  return claim;
}

const INFRASTRUCTURE_FAILURE_REASONS = new Set([
  "credential_unavailable",
  "dependency_unavailable",
  "provider_auth_failed",
  "provider_rate_limited",
  "provider_unavailable",
  "repository_unavailable",
  "service_unhealthy",
]);

export async function runBoundedFailureProbe(run, reasonCode, input = {}) {
  if (!INFRASTRUCTURE_FAILURE_REASONS.has(reasonCode)) return { applicable: false, ok: true, code: "not_infrastructure" };
  if (typeof input.probe === "function") return { applicable: true, ...await input.probe(run, reasonCode) };
  if (reasonCode === "provider_rate_limited") {
    return { applicable: true, ok: false, code: "quota_probe_unavailable" };
  }
  try {
    if (reasonCode === "repository_unavailable") {
      await execFileAsync("git", ["rev-parse", "--git-dir"], {
        cwd: run.project?.repoPath,
        timeout: 15_000,
        maxBuffer: 64 * 1024,
      });
    } else if (["credential_unavailable", "provider_auth_failed"].includes(reasonCode)) {
      const inherited = String(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "");
      if (!inherited && run.gitAuthStrategy !== "inherited-ssh") throw new Error("credential_probe_failed");
    } else {
      await execFileAsync(resolveCodexBin(input), ["--version"], {
        timeout: 15_000,
        maxBuffer: 64 * 1024,
        env: { ...process.env, PATH: input.path || DEFAULT_RUNNER_PATH },
      });
    }
    return { applicable: true, ok: true, code: "bounded_probe_passed" };
  } catch {
    return { applicable: true, ok: false, code: "bounded_probe_failed" };
  }
}

async function recordFailureContainmentOutcome(run, reasonCode, input = {}) {
  const state = await (input.readState || readState)();
  const authorityRun = {
    ...run,
    project: run.project || findProject(state, run.projectId),
    task: run.task || findTask(state, run.taskId),
  };
  const authority = failureAuthorityForRun(authorityRun, reasonCode, state, null, input);
  let incident;
  if (run.failureContainmentClaim?.reasonCode === reasonCode) {
    const incidents = await (input.readFailureIncidents || readFailureIncidents)({
      taskId: run.taskId,
      fingerprintDigest: run.failureContainmentClaim.fingerprintDigest,
    });
    incident = incidents.find((item) => item.incidentId === run.failureContainmentClaim.incidentId) || null;
  }
  if (!incident) {
    const claim = await (input.claimFailureAttempt || claimFailureContainmentPaidAttempt)({
      ...authority,
      initiator: "runner",
      transport: String(run.provider || "codex").replaceAll("-", "_"),
    });
    incident = claim.incident;
    run.failureContainmentClaim = {
      incidentId: incident.incidentId,
      generation: incident.generation,
      fingerprintDigest: incident.fingerprintDigest,
      evidenceDigest: incident.evidenceDigest,
      reasonCode,
      paidAttempt: incident.paidAttempts,
      claimedAt: incident.updatedAt,
    };
  }
  const probe = await runBoundedFailureProbe(authorityRun, reasonCode, input);
  if (probe.applicable) {
    incident = await (input.recordFailureActivity || recordFailureContainmentActivity)({
      ...authority,
      evidence: incident.evidence,
      type: "cheap_probe",
      verifier: { id: reasonCode === "repository_unavailable" ? "repository_probe" : "service_health_probe" },
      outcome: probe.ok ? "passed" : "failed",
    });
  }
  const backoffMs = probe.applicable && !probe.ok
    ? Math.min(15 * 60 * 1000, Math.max(60_000, Number(run.retryBackoffMs || 60_000) * incident.paidAttempts))
    : Math.max(15_000, Number(run.retryBackoffMs || 15_000) * incident.paidAttempts);
  incident = incident.paidAttempts >= 2
    ? await (input.openFailureCircuit || openFailureContainmentCircuit)({ ...authority, evidence: incident.evidence })
    : await (input.scheduleFailureBackoff || scheduleFailureContainmentBackoff)({
      ...authority,
      evidence: incident.evidence,
      delayMs: backoffMs,
    });
  return { incident, probe, backoffMs };
}

function applyFailureContainmentToTask(task, run, result, now) {
  if (!task) return { blocked: true, retryAt: "" };
  const { incident, probe } = result;
  const open = incident.state === "open";
  task.lastAutomationFailure = incident.reasonCode;
  task.lastAutomationFailureRunId = run.id;
  task.automationCircuit = failureIncidentCompatibilityCircuit(incident, { runId: run.id, probe: probe.code });
  task.status = open ? "blocked" : restoreTaskStatusForRun(run, task);
  task.assignedAgentRole = open ? "techops-reliability" : run.group === "reviewer" ? run.role : "builder";
  task.retryNotBefore = incident.backoffUntil || "";
  task.automationBlocker = open ? {
    type: "failure_containment",
    reason: incident.reasonCode,
    incidentId: incident.incidentId,
    resource: `${run.projectId}:${run.taskId}`,
    retryAt: incident.backoffUntil || "",
    blockedAt: now,
  } : undefined;
  if (!task.automationBlocker) delete task.automationBlocker;
  if (run.provider === "codex-sdk" && incident.paidAttempts === 1 && incident.reasonCode === "provider_unavailable") {
    task.preferredRunnerProvider = "codex-cli";
    task.automationFailover = {
      from: "codex-sdk",
      to: "codex-cli",
      reason: incident.reasonCode,
      runId: run.id,
      failedOverAt: now,
      sharedIncidentId: incident.incidentId,
    };
  }
  task.updatedAt = now;
  return { blocked: task.status === "blocked", retryAt: task.retryNotBefore, incidentId: incident.incidentId };
}

function runFailureComment(run, reason, disposition) {
  if (disposition.failedOver) {
    return `${run.id} failed in the Codex SDK path: ${reason}. StudioOps switched this task to the approved codex-cli provider and will retry after ${disposition.retryAt}.`;
  }
  if (disposition.blocked) {
    return `${run.id} stopped after ${run.attempt || 1}/${run.maxAttempts || DEFAULT_EXECUTION_POLICY.maxAttempts} attempts: ${reason}. Rapid retries are paused; StudioOps will run one bounded automatic recovery cycle before opening the task circuit.`;
  }
  return `${run.id} failed: ${reason}. StudioOps will retry no earlier than ${disposition.retryAt}.`;
}

async function appendTaskComment(state, run, body, now, author = "StudioOps Runner") {
  state.comments = state.comments || [];
  state.comments.push({
    id: nextId(state.comments, "comment"),
    taskId: run.taskId,
    author,
    body,
    createdAt: now,
  });
}

async function recordUnsafeBranchReuse(run, reason) {
  const now = new Date().toISOString();
  await mutateState(async (state) => {
    state.events = state.events || [];
    const task = findTask(state, run.taskId);
    if (task) {
      task.status = "needs_changes";
      task.assignedAgentRole = "builder";
      task.updatedAt = now;
    }
    await appendTaskComment(
      state,
      run,
      `${run.id} blocked before launch: ${reason}`,
      now,
    );
    state.events.push({
      id: nextId(state.events, "event"),
      type: "branch_reuse_blocked",
      projectId: run.projectId,
      taskId: run.taskId,
      message: `${run.id} blocked stale branch reuse`,
      createdAt: now,
    });
  }, { operationName: "runner.block_branch_reuse" });
}

function nonRetryableWorkspaceFailureReason(notes) {
  const text = String(notes || "");
  if (/github_app_not_installed_on_repository/i.test(text)) return "github_app_not_installed_on_repository";
  if (/GitHub App credentials .* were not found/i.test(text)) return "missing_github_app_credentials";
  if (/GitHub App credentials .* invalid/i.test(text)) return "invalid_github_app_credentials";
  if (/could not read app\.json/i.test(text)) return "invalid_github_app_credentials";
  if (/private-key\.pem/i.test(text) && /not found|missing|could not read/i.test(text)) return "invalid_github_app_credentials";
  return "";
}

export function automationPauseReason(errorCode, notes) {
  return nonRetryableWorkspaceFailureReason(notes);
}

export async function pauseTaskForAutomationConfig(run, reason, notes, completed, input = {}) {
  if (!completed || completed.completionObservedExisting || completed.status !== "failed" || completed.exitCode !== reason) return false;
  const now = new Date().toISOString();
  const mutate = input.state ? async (fn) => fn(input.state) : mutateState;
  return mutate(async (state) => {
    state.events = state.events || [];
    const task = findTask(state, run.taskId);
    const liveRun = (state.runs || []).find((item) => item.id === run.id);
    if (!liveRun || liveRun.status !== "failed" || liveRun.exitCode !== reason
      || liveRun.completedAt !== completed.completedAt || (task?.automationBlocker && task.automationBlocker.runId !== run.id)) return false;
    if (task) {
      const resumeStatus = task.status;
      task.status = "blocked";
      task.assignedAgentRole = "owner";
      task.automationBlocker = {
        type: "configuration",
        reason,
        runId: run.id,
        resumeStatus,
        blockedAt: now,
      };
      task.updatedAt = now;
    }
    await appendTaskComment(
      state,
      run,
      `${run.id} paused automation for this task: ${reason}.\n\n${notes}\n\nFix the StudioOps runner configuration, then move the task back to the appropriate ready/review state to retry.`,
      now,
    );
    state.events.push({
      id: nextId(state.events, "event"),
      type: "automation_config_blocked",
      projectId: run.projectId,
      taskId: run.taskId,
      message: `${run.id} paused after non-retryable workspace preparation failure: ${reason}`,
      createdAt: now,
    });
    return true;
  }, { operationName: "runner.block_configuration" });
}

async function blockQueuedRunForPreflight(state, run, failure, now) {
  const task = findTask(state, run.taskId);
  const project = findProject(state, run.projectId);
  run.status = "cancelled";
  run.exitCode = failure.code;
  // Configuration preflight is outside the worker retry budget. Clearing the
  // attempt key keeps a repaired task's first actual worker launch at attempt 1.
  run.attemptKey = "";
  run.notes = `${failure.message}\n\nRemediation: ${failure.remediation}`;
  run.completedAt = now;
  run.updatedAt = now;
  if (task) {
    const resumeStatus = restoreTaskStatusForRun(run, task);
    task.status = "blocked";
    task.assignedAgentRole = "owner";
    task.retryNotBefore = "";
    task.lastAutomationFailure = failure.code;
    task.lastAutomationFailureRunId = run.id;
    if (failure.code === "inaccessible_github_remote") {
      const repository = parseGitHubRepoUrl(
        failure.originUrl || project?.repoUrl || run.preflightOriginUrl || "",
      );
      scheduleGitHubRemoteRecoveryProbeInState(state, run, {
        now,
        nowMs: Date.parse(now),
        owner: failure.owner || repository?.owner || "",
        repository: failure.repository || repository?.name || "",
        branchName: branchNameForRun(run),
        prUrl: run.prUrl || task.prUrl || "",
        resumeStatus,
        diagnostic: failure.message,
        remediation: failure.remediation,
      });
    } else {
      task.automationBlocker = {
        type: "configuration",
        reason: failure.code,
        message: failure.message,
        remediation: failure.remediation,
        runId: run.id,
        resumeStatus,
        blockedAt: now,
      };
    }
    task.updatedAt = now;
  }
  const body = `${run.id} was blocked by runner preflight before a worker was claimed: ${failure.code}.\n\n${failure.message}\n\nRemediation: ${failure.remediation}`;
  await appendTaskComment(state, run, body, now);
  state.events.push({
    id: nextId(state.events, "event"),
    type: "runner_preflight_blocked",
    projectId: run.projectId,
    taskId: run.taskId,
    message: `${run.id} blocked before claim: ${failure.code}`,
    createdAt: now,
  });
}

function creditClaimAssessment(state, run, plan, input, index) {
  const task = findTask(state, run.taskId);
  const policy = resolveExecutionPolicy(task || {}, run, input);
  const admission = assessCreditAdmission(input.creditSnapshot,
    { ...policy, modelTier: run.modelTier || policy.modelTier, labels: task?.labels }, input.creditPolicy,
    { knownExhaustion: state.meta?.creditObservedExhaustion });
  if (run.creditAdmission?.fundingMode === "prepaid" && (admission.code === "disabled" || admission.fallbackUsed)) {
    return sanitizedCreditAdmission({ ...admission, allowed: false,
      code: admission.fallbackUsed ? "prepaid_evidence_unverified" : "prepaid_authorization_revoked",
      reasonCode: admission.fallbackUsed ? "prepaid_evidence_unverified" : "prepaid_authorization_revoked" });
  }
  const binding = run.creditAdmission?.reservationBinding || {};
  if ((binding.taskId && binding.taskId !== run.taskId) || (binding.runId && binding.runId !== run.id)) {
    return sanitizedCreditAdmission({ ...admission, allowed: false,
      code: "fallback_reservation_binding_invalid", reasonCode: "fallback_reservation_binding_invalid" });
  }
  if (!admission.fallbackUsed && admission.fundingMode !== "prepaid") return admission;
  return assessCreditReservation({ ...admission,
    maxAttempts: Math.min(policy.maxAttempts, admission.maxAttempts || policy.maxAttempts),
  }, plan, {
    taskId: task?.id || run.taskId, claimRunId: run.id, claimIndex: index,
    attemptKey: creditFallbackAttemptKey(task || { id: run.taskId }, run, plan.incidentsByTask.get(run.taskId) || []),
  });
}

export async function claimRuns(input = {}) {
  input = { ...input };
  const limit = Math.max(1, Number(input.limit || input.maxRuns || 1));
  const preflightState = input.state || await readState();
  const eligibleQueue = (preflightState.runs || []).filter(run => RUNNABLE_STATUSES.has(run.status)
    && !queuedRunExecutionBlocker(preflightState, run, input));
  if (!input.state && input.creditPolicy === undefined) {
    const config = await loadConfig();
    input.creditPolicy = canonicalCreditPolicyConfig({ ...config?.defaults?.creditPolicy, ...config?.creditPolicy });
  }
  const activeCount = (preflightState.runs || []).filter(run => ACTIVE_STATUSES.has(run.status)
    && !activeRunStaleReason(run, input)).length;
  const canPlan = activeCount < limit && !activeSelfUpdateLease(preflightState, input);
  if (eligibleQueue.length && canPlan && input.creditPolicy?.enabled && input.creditSnapshot === undefined && !input.state) {
    input.creditSnapshot = await getCodexCreditSnapshot(input.creditPolicy);
  }
  if (!input.failureIncidents && eligibleQueue.length && canPlan && input.creditPolicy?.enabled) {
    const ids = [...new Set(eligibleQueue.map(run => run.taskId))];
    input.failureIncidents = (await Promise.all(ids.map(taskId => readFailureIncidents({ taskId })))).flat();
  }
  const candidates = planRunnableRuns(preflightState, { ...input, limit }).runnable;
  const preflightResults = new Map();
  for (const candidate of candidates) {
    try {
      const check = input.preflightRun || preflightRun;
      let result = await check(candidate, input);
      if (result?.code === "inaccessible_github_remote") {
        const retryDelayMs = Math.max(
          0,
          Number(input.preflightRetryDelayMs ?? DEFAULT_PREFLIGHT_RETRY_DELAY_MS),
        );
        const delay = input.delay || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
        await delay(retryDelayMs);
        result = await check(candidate, input);
      }
      preflightResults.set(candidate.id, result);
    } catch (error) {
      preflightResults.set(candidate.id, preflightFailure(
        "runner_preflight_failed",
        `Runner preflight could not complete: ${error?.message || String(error)}`,
        "Review the runner logs and project configuration, then restore the task to its prior queue state.",
      ));
    }
  }
  const mutate = input.state
    ? async (mutator) => mutator(input.state)
    : mutateRunClaimState;

  return mutate(async (state) => {
    state.runs = state.runs || [];
    state.events = state.events || [];
    state.comments = state.comments || [];
    const now = new Date().toISOString();
    updateCreditExhaustionState(state, input.creditSnapshot, { policy: input.creditPolicy, now });
    const activeCount = state.runs.filter((run) => (
      ACTIVE_STATUSES.has(run.status) && !activeRunStaleReason(run, input)
    )).length;
    const available = Math.max(0, limit - activeCount);
    if (available <= 0) return [];
    if (activeSelfUpdateLease(state, input)) return [];
    if (diskPressureIncidentIsActive(state.meta?.diskPressureIncident) && !input.ignoreDiskPressureIncident) return [];

    const claimed = [];
    const plannedRuns = [];
    const creditPlan = createCreditReservationPlan(state, run => runConsumesExecutionCapacity(state, run, input), input.failureIncidents,
      run => runConsumesExecutionCapacity(state, run, { ...input, project: undefined, projects: undefined }));
    for (const [runIndex, run] of state.runs.entries()) {
      if (claimed.length >= available) break;
      const project = findProject(state, run.projectId);
      if (!RUNNABLE_STATUSES.has(run.status)) continue;
      const task = findTask(state, run.taskId);
      const executionBlocker = queuedRunExecutionBlocker(state, run, input);
      if (["not_runner_group", "project_filter", "budget_pause", "operator_pause", "worker_handoff_blocked"].includes(executionBlocker)) {
        continue;
      }
      if (executionBlocker) {
        releaseQueuedCreditReservation(creditPlan, run.id);
        run.status = "cancelled";
        run.exitCode = executionBlocker.replace(/^stale_run:/, "");
        run.completedAt = now;
        run.updatedAt = now;
        const stale = executionBlocker.startsWith("stale_run:");
        const message = stale
          ? `${run.id} cancelled before launch because its queued action is stale: ${run.exitCode}.`
          : `${run.id} cancelled before launch: ${executionBlocker.replaceAll("_", " ")}.`;
        await appendTaskComment(state, run, message, now);
        state.events.push({
          id: nextId(state.events, "event"),
          type: "run_cancelled",
          projectId: run.projectId,
          taskId: run.taskId,
          message,
          createdAt: now,
        });
        continue;
      }
      const laneConflict = findRunnableLaneConflict(state, run, plannedRuns);
      if (laneConflict) continue;
      const creditAdmission = creditClaimAssessment(state, run, creditPlan, input, runIndex);
      if (!creditAdmission.allowed) {
        run.creditClaimBlocker = sanitizedCreditAdmission(creditAdmission);
        releaseQueuedCreditReservation(creditPlan, run.id);
        if (task) persistCreditAdmissionPauseInState(state, task, {
          actionType: run.actionType, creditAdmission, now,
        });
        continue;
      }
      const preflight = preflightResults.get(run.id);
      if (!preflight) continue;
      if (!preflight?.ok) {
        releaseQueuedCreditReservation(creditPlan, run.id);
        await blockQueuedRunForPreflight(state, run, preflight || preflightFailure(
          "runner_preflight_failed",
          "Runner preflight returned no result.",
          "Review the runner configuration and retry after correcting it.",
        ), now);
        continue;
      }

      delete run.creditClaimBlocker;
      run.creditClaimAdmission = sanitizedCreditAdmission(commitPrepaidCreditClaimInState(state, run, creditAdmission, now));
      if (creditAdmission.fallbackUsed) {
        run.maxFallbackAttempts = creditAdmission.maxAttempts;
        run.fallbackAttempt = Number(creditAdmission.observedCounters?.attemptsConsumed || 0) + 1;
      }
      if (task?.creditAdmissionPause?.active) recoverCreditAdmissionPauseInState(state, task, { creditAdmission, now });
      recordCreditClaim(creditPlan, run, creditAdmission);

      run.status = "running";
      run.workflowMode = preflight.workflowMode;
      run.gitAuthStrategy = preflight.gitAuthStrategy || (preflight.workflowMode === "local" ? "local" : "github-app");
      run.preflightOriginUrl = preflight.originUrl || "";
      run.preflightBaseRef = preflight.baseRef || "";
      run.preflightBaseCommit = preflight.baseCommit || "";
      if (preflight.candidateIdentity) run.candidateIdentity = { ...preflight.candidateIdentity };
      const profile = laneProfile(findTask(state, run.taskId) || {}, run);
      run.lane = run.lane || profile.lane;
      run.conflictGroup = run.conflictGroup || profile.conflictGroup;
      run.fileScope = Array.isArray(run.fileScope) && run.fileScope.length ? run.fileScope : profile.fileScope;
      run.fileScopeExplicit = run.fileScopeExplicit === true || profile.fileScopeExplicit;
      run.provider = normalizeProvider(input.provider || run.provider);
      if (run.provider === "codex-sdk" && run.threadId) {
        // Dispatch can carry a chat link for context. This run does not own it.
        run.previousThreadId = run.threadId;
        run.threadId = "";
      }
      const executionPolicy = resolveExecutionPolicy(findTask(state, run.taskId) || {}, run, input);
      run.model = run.model || executionPolicy.model || input.model;
      run.modelTier = run.modelTier || executionPolicy.modelTier || "";
      run.modelReasoningEffort = run.modelReasoningEffort || executionPolicy.reasoningEffort || input.modelReasoningEffort;
      run.modelSelectionReason = run.modelSelectionReason || executionPolicy.selectionReason;
      run.tokenBudget = Math.max(1, Number(run.tokenBudget || executionPolicy.tokenBudget));
      run.rawContextTokenBudget = Math.max(1, Number(run.rawContextTokenBudget || executionPolicy.rawContextTokenBudget));
      run.maxPromptChars = Math.max(1, Number(run.maxPromptChars || executionPolicy.maxPromptChars));
      run.attempt = Math.max(1, Number(run.attempt || 1));
      run.maxAttempts = Math.max(1, Number(run.maxAttempts || executionPolicy.maxAttempts));
      run.retryBackoffMs = Math.max(1_000, Number(run.retryBackoffMs || executionPolicy.retryBackoffMs));
      run.staleRunMs = Math.max(60_000, Number(run.staleRunMs || executionPolicy.staleRunMs));
      run.failureEvidenceConfiguration = failureExecutionConfiguration(run, input);
      run.startedAt = now;
      run.completedAt = "";
      run.exitCode = "";
      run.failureNotifiedAt = "";
      run.notificationFailedAt = "";
      run.notificationStatus = "";
      run.notificationChannel = "";
      run.notificationError = "";
      run.updatedAt = now;
      run.runnerPid = String(process.pid);
      run.outputPath = path.join(RUN_OUTPUT_DIR, `${run.id}.log`);
      run.lastMessagePath = path.join(RUN_OUTPUT_DIR, `${run.id}.last-message.md`);
      if (task && run.group === "architect") {
        task.status = "architecture_in_progress";
        task.assignedAgentRole = run.role;
        task.updatedAt = now;
      } else if (task && run.group === "builder" && run.actionType !== "qa_integration_blocked") {
        task.status = "in_progress";
        task.assignedAgentRole = run.role;
        task.updatedAt = now;
      }

      state.events.push({
        id: nextId(state.events, "event"),
        type: "run_claimed",
        projectId: run.projectId,
        taskId: run.taskId,
        ...(run.creditClaimAdmission.fundingMode === "prepaid" ? { creditAdmission: structuredClone(run.creditClaimAdmission) } : {}),
        message: `${run.id} claimed by StudioOps runner`,
        createdAt: now,
      });
      await appendTaskComment(state, run, `${run.id} started by StudioOps Runner in ${run.workflowMode} workflow mode using ${run.provider}, ${run.model}, ${run.modelReasoningEffort} reasoning (attempt ${run.attempt}/${run.maxAttempts}).`, now);
      claimed.push({
        ...run,
        project,
        task: task ? structuredClone(task) : null,
      });
      plannedRuns.push(run);
    }
    return claimed;
  });
}

export async function completeRun(runId, input = {}) {
  const mutate = input.state
    ? async (mutator) => mutator(input.state)
    : mutateState;
  const durableContainment = !input.state && input.failureContainment !== false;
  const completed = await mutate(async (state) => {
    state.runs = state.runs || [];
    state.events = state.events || [];
    state.comments = state.comments || [];
    const run = state.runs.find((item) => item.id === runId);
    if (!run) throw new Error(`Unknown run: ${runId}`);
    if (input.expectedStatus && run.status !== input.expectedStatus) {
      throw new Error(`Run ${runId} changed from expected ${input.expectedStatus} to ${run.status}; completion was not applied.`);
    }
    const task = findTask(state, run.taskId);
    const deferredHandoffFailure = task?.workerHandoffBlock
      && input.validationFailureWhileAttemptingHandoff === true && input.exitCode === "validation_evidence_missing"
      ? "validation_evidence_missing" : "";
    const now = new Date().toISOString();
    run.status = deferredHandoffFailure ? "completed" : input.status || "completed";
    run.exitCode = deferredHandoffFailure ? "" : String(input.exitCode ?? "");
    run.completedAt = now;
    run.updatedAt = now;
    run.outputPath = input.outputPath || run.outputPath || "";
    run.lastMessagePath = input.lastMessagePath || run.lastMessagePath || "";
    run.notes = String(input.notes || run.notes || "").trim();
    if (input.impactPlan) run.impactPlan = structuredClone(input.impactPlan);
    if (input.contextEvidence) run.contextEvidence = structuredClone(input.contextEvidence);
    if (deferredHandoffFailure) run.contextEvidence = { ...(run.contextEvidence || {}), deferredHandoffFailure };
    if (input.repositoryContext) run.repositoryContext = repositoryContextEvidence(input.repositoryContext);
    if (input.failureEvidenceConfiguration) run.failureEvidenceConfiguration = structuredClone(input.failureEvidenceConfiguration);
    if (/^[a-f0-9]{40}$/.test(input.executionCommitSha || "")) run.executionCommitSha = input.executionCommitSha;
    const budget = recordRunUsage(run, input.usage, now);
    let handoffFailure = "";
    let workerBlocked = false;
    if (run.status === "completed") {
      const supersessionReason = reviewerRunSupersessionReason(run, task);
      if (supersessionReason) {
        run.completionDisposition = "superseded";
        run.neutralCompletionReason = supersessionReason;
        run.attemptConsumed = false;
        const note = "Reviewer run ended after its candidate was superseded; no review outcome was required.";
        run.notes = run.notes ? `${run.notes}\n\n${note}` : note;
      } else if (task?.workerHandoffBlock) {
        workerBlocked = true;
        task.status = "blocked";
        run.completionDisposition = "worker_blocked";
        run.neutralCompletionReason = "explicit_block_requires_resolution";
        run.notes = [run.notes, "The worker left an explicit blocker; no delivery or architecture completion was inferred."].filter(Boolean).join("\n\n");
        task.assignedAgentRole = "owner";
        task.updatedAt = now;
      } else {
        handoffFailure = successfulHandoffFailure(state, run, task);
        if (handoffFailure) {
          run.status = "failed";
          run.exitCode = handoffFailure;
          run.notes = run.notes ? `${run.notes}\n\n${handoffFailure}` : handoffFailure;
        } else {
          applySuccessfulHandoff(state, run, task, now, input);
        }
      }
    }

    const budgetExceeded = budget.tokenExceeded || budget.rawContextExceeded || budget.costExceeded;
    if (budgetExceeded && run.status === "completed") {
      run.exitCode = budget.rawContextExceeded
        ? "raw_context_budget_exceeded"
        : budget.tokenExceeded ? "effective_token_budget_exceeded" : "cost_budget_exceeded";
      run.completionDisposition = workerBlocked ? "worker_blocked_over_budget" : "completed_over_budget";
      run.notes = [run.notes, workerBlocked
        ? `StudioOps stopped automatic continuation because ${run.exitCode}; the worker's explicit block remains unresolved.`
        : `StudioOps stopped automatic continuation because ${run.exitCode}; the valid handoff was preserved.`]
        .filter(Boolean)
        .join("\n\n");
      preserveBudgetTelemetryOnTask(state, task, run, now, { workerBlocked });
    }

    let failureDisposition = null;
    if (budgetExceeded && handoffFailure) {
      run.status = "failed";
      run.exitCode = budget.rawContextExceeded
        ? "raw_context_budget_exceeded"
        : budget.tokenExceeded ? "effective_token_budget_exceeded" : "cost_budget_exceeded";
      run.completionDisposition = "over_budget_incomplete_handoff";
      run.notes = [run.notes, handoffFailure, `StudioOps stopped automatic continuation because ${run.exitCode}.`]
        .filter(Boolean)
        .join("\n\n");
      applyBudgetExceededToTask(task, run, now);
    } else if (run.status === "failed" && ["token_budget_exceeded", "effective_token_budget_exceeded", "raw_context_budget_exceeded", "cost_budget_exceeded"].includes(run.exitCode)) {
      applyBudgetExceededToTask(task, run, now);
    } else if (run.status === "failed") {
      if (durableContainment) {
        run.rawFailureCode = run.exitCode || "runner_failed";
        run.exitCode = classifyRunFailureReason(run, run.rawFailureCode, run.notes);
        if (task) {
          task.status = "blocked";
          task.assignedAgentRole = "techops-reliability";
          task.retryNotBefore = "";
          task.automationBlocker = {
            type: "failure_containment_pending",
            reason: run.exitCode,
            runId: run.id,
            resource: `${run.projectId}:${run.taskId}`,
            blockedAt: now,
          };
          task.updatedAt = now;
        }
      } else {
        failureDisposition = applyFailedRunToTask(task, run, run.exitCode || run.notes || "runner_failed", now);
        if (task?.workerHandoffBlock?.runIds?.includes(run.id)) {
          task.status = "blocked";
          task.assignedAgentRole = "owner";
          failureDisposition.blocked = true;
        }
      }
    }

    const neutralCompletion = run.status === "completed" && run.completionDisposition === "superseded";
    const summary = workerBlocked
      ? `${run.id} finished with an explicit blocker requiring resolution. Output: ${run.outputPath || "(not recorded)"}`
      : neutralCompletion
      ? `${run.id} completed neutrally because its review candidate was superseded. Output: ${run.outputPath || "(not recorded)"}`
      : run.status === "completed"
        ? `${run.id} completed. Output: ${run.outputPath || "(not recorded)"}`
      : `${run.id} failed with exit code ${run.exitCode || "unknown"}. Output: ${run.outputPath || "(not recorded)"}`;
    await appendTaskComment(state, run, summary, now);
    if (failureDisposition) {
      await appendTaskComment(
        state,
        run,
        runFailureComment(run, run.exitCode || run.notes || "runner_failed", failureDisposition),
        now,
      );
    }

    state.events.push({
      id: nextId(state.events, "event"),
      type: neutralCompletion ? "run_superseded" : run.status === "completed" ? "run_completed" : "run_failed",
      projectId: run.projectId,
      taskId: run.taskId,
      message: summary,
      createdAt: now,
    });

    return run;
  });
  const budgetFailure = ["token_budget_exceeded", "effective_token_budget_exceeded", "raw_context_budget_exceeded", "cost_budget_exceeded"].includes(completed.exitCode);
  if (!durableContainment || completed.status !== "failed" || budgetFailure) return completed;
  try {
    const containment = await recordFailureContainmentOutcome(completed, completed.exitCode, input);
    return mutateState(async (state) => {
      const liveRun = (state.runs || []).find((item) => item.id === completed.id);
      const task = findTask(state, completed.taskId);
      if (!liveRun || liveRun.status !== "failed" || liveRun.exitCode !== completed.exitCode) {
        throw new Error("Failure containment lost the exact terminal-run binding.");
      }
      const now = new Date().toISOString();
      liveRun.failureContainmentClaim = structuredClone(completed.failureContainmentClaim || {
        incidentId: containment.incident.incidentId,
        generation: containment.incident.generation,
        fingerprintDigest: containment.incident.fingerprintDigest,
        evidenceDigest: containment.incident.evidenceDigest,
        reasonCode: containment.incident.reasonCode,
        paidAttempt: containment.incident.paidAttempts,
        claimedAt: containment.incident.updatedAt,
      });
      liveRun.failureContainmentProbe = structuredClone(containment.probe);
      liveRun.updatedAt = now;
      const disposition = applyFailureContainmentToTask(task, liveRun, containment, now);
      if (task?.workerHandoffBlock?.runIds?.includes(liveRun.id)) {
        task.status = "blocked";
        task.assignedAgentRole = "owner";
        disposition.blocked = true;
      }
      await appendTaskComment(
        state,
        liveRun,
        `${liveRun.id} entered durable failure containment incident ${containment.incident.incidentId} (${containment.incident.paidAttempts}/2 paid attempts; probe ${containment.probe.code}; ${disposition.blocked ? "blocked" : `retry no earlier than ${disposition.retryAt}`}).`,
        now,
      );
      state.events = state.events || [];
      state.events.push({
        id: nextId(state.events, "event"),
        type: containment.incident.state === "open" ? "failure_circuit_opened" : "failure_backoff_scheduled",
        projectId: liveRun.projectId,
        taskId: liveRun.taskId,
        message: `${containment.incident.incidentId}: ${liveRun.exitCode}`,
        createdAt: now,
      });
      return structuredClone(liveRun);
    }, { operationName: "runner.apply_failure_containment" });
  } catch (error) {
    await mutateState(async (state) => {
      const liveRun = (state.runs || []).find((item) => item.id === completed.id);
      const task = findTask(state, completed.taskId);
      const now = new Date().toISOString();
      if (liveRun) {
        liveRun.failureContainmentError = safeCleanupError(error);
        liveRun.updatedAt = now;
      }
      if (task) {
        task.status = "blocked";
        task.assignedAgentRole = "techops-reliability";
        task.retryNotBefore = "";
        task.automationBlocker = {
          type: "failure_containment_write_failed",
          reason: completed.exitCode,
          runId: completed.id,
          resource: `${completed.projectId}:${completed.taskId}`,
          blockedAt: now,
        };
        task.updatedAt = now;
      }
    }, { operationName: "runner.fail_closed_failure_containment" });
    return { ...completed, failureContainmentError: safeCleanupError(error) };
  }
}

async function readRunHandoff(runId, state) {
  if (state) {
    const run = (state.runs || []).find((item) => item.id === runId);
    return { run, task: run ? findTask(state, run.taskId) : null };
  }
  return withStateDatabaseRead((db) => {
    const row = db.prepare("SELECT r.payload AS run, t.payload AS task FROM runs r LEFT JOIN tasks t ON t.id = r.task_id WHERE r.id = ?").get(runId);
    return { run: row?.run ? JSON.parse(row.run) : null, task: row?.task ? JSON.parse(row.task) : null };
  });
}

export async function observedDeniedFailureRun(runId, input = {}) {
  const current = (await readRunHandoff(runId, input.state)).run;
  if (!current) throw new Error(`Unknown run: ${runId}`);
  return structuredClone(current);
}

export async function completeRunAfterExecution(run, input, executionRun = run) {
  input = {
    ...input,
    repositoryContext: executionRun.repositoryContext,
    executionCommitSha: executionRun.executionCommitSha,
    failureEvidenceConfiguration: input.failureEvidenceConfiguration || executionRun.failureEvidenceConfiguration,
  };
  const current = await readRunHandoff(run.id, input.state);
  const currentRun = current.run;
  if (!currentRun) throw new Error(`Unknown run: ${run.id}`);
  if (currentRun.status !== "running") return { ...structuredClone(currentRun), completionObservedExisting: true };
  const completeRunning = async (completion) => {
    try { return await completeRun(run.id, { ...completion, expectedStatus: "running" }); }
    catch (error) {
      const terminal = (await readRunHandoff(run.id, input.state)).run;
      if (terminal && ["completed", "failed", "cancelled"].includes(terminal.status)) {
        return { ...structuredClone(terminal), completionObservedExisting: true };
      }
      throw error;
    }
  };
  if (current.task?.workerHandoffBlock) return completeRunning(input);
  let preserveBuilderReviewCycle = false;
  if (input.status === "completed" && run.workflowMode === "local" && run.group === "builder") {
    try {
      const root = input.workspaceRoot
        || process.env.STUDIOOPS_WORKSPACE_ROOT
        || process.env.MISSION_CONTROL_WORKSPACE_ROOT
        || DEFAULT_WORKSPACE_ROOT;
      const previousIdentity = candidateIdentityForRun(run);
      const workspaceIdentity = await inspectLocalWorkspaceCandidate(executionRun.project?.repoPath || run.workspacePath);
      const sourceTreeChanged = !previousIdentity.treeSha || previousIdentity.treeSha !== workspaceIdentity.treeSha;
      const cycle = ["start_builder_fix", "return_to_builder"].includes(run.actionType) && sourceTreeChanged
        ? Math.max(1, Number(run.candidateCycle || 0) + 1)
        : Math.max(1, Number(run.candidateCycle || 0));
      const identity = await materializeLocalCandidate({
        workspacePath: executionRun.project?.repoPath || run.workspacePath,
        root,
        identity: { ...previousIdentity, candidateCycle: cycle },
        branch: run.branchName,
        taskId: run.taskId,
        log: input.log,
      });
      identity.candidateCycle = cycle;
      preserveBuilderReviewCycle = !sourceTreeChanged && Number(run.candidateCycle || 0) > 0;
      const mutate = input.state ? async (mutator) => mutator(input.state) : mutateState;
      await mutate(async (state) => {
        const task = findTask(state, run.taskId);
        const liveRun = (state.runs || []).find((item) => item.id === run.id);
        if (!task || liveRun?.status !== "running" || task.workerHandoffBlock) return;
        task.branchName = task.branchName || run.branchName || identity.branch;
        task.reviewSubjectSha = identity.commitSha;
        task.reviewSubjectCycle = cycle;
        task.candidateIdentity = {
          commitSha: identity.commitSha,
          treeSha: identity.treeSha,
          baseSha: identity.baseSha,
          branch: task.branchName,
          candidateCycle: cycle,
          operationalLocalArtifactRef: identity.operationalLocalArtifactRef,
          impactEvidence: task.impactEvidence,
        };
        task.updatedAt = new Date().toISOString();
      });
    } catch (error) {
      return completeRunning({
        ...input,
        status: "failed",
        exitCode: error.code || "local_candidate_materialization_failed",
        notes: `${input.notes || ""}\n\n${error.message}\n\nRemediation: ${error.remediation || "Repair the local candidate and retry."}`.trim(),
      });
    }
  }
  return completeRunning({ ...input, preserveBuilderReviewCycle });
}

/** Recheck after workspace setup, before consuming a failure claim or launching a provider. */
export async function stopHeldRunBeforeProviderStart(runId, input = {}) {
  const observed = await readRunHandoff(runId, input.state);
  if (!observed.run) throw new Error(`Unknown run: ${runId}`);
  if (observed.run.status !== "running") return structuredClone(observed.run);
  if (!observed.task?.workerHandoffBlock) return null;
  const mutate = input.state ? async (fn) => fn(input.state) : mutateState;
  return mutate(async (state) => {
    const run = (state.runs || []).find((item) => item.id === runId);
    if (!run) throw new Error(`Unknown run: ${runId}`);
    if (run.status !== "running") return structuredClone(run);
    const task = findTask(state, run.taskId);
    if (!task?.workerHandoffBlock) return null;
    const now = new Date().toISOString();
    run.status = "cancelled";
    run.exitCode = "worker_handoff_blocked_before_provider_start";
    run.completedAt = now;
    run.updatedAt = now;
    // Provider execution did not start. Previously committed failure/prepaid
    // claims remain attached and their cumulative ledgers remain unchanged.
    run.attemptConsumed = false;
    run.notes = [run.notes, "Provider launch was stopped after an explicit worker handoff block."].filter(Boolean).join("\n\n");
    state.events ||= [];
    state.events.push({ id: nextId(state.events, "event"), type: "run_cancelled", projectId: run.projectId,
      taskId: run.taskId, runId: run.id, message: `${run.id} stopped before provider launch due to an explicit handoff block.`, createdAt: now });
    return structuredClone(run);
  }, { operationName: "runner.stop_held_before_provider" });
}

export async function reconcileStaleRuns(input = {}) {
  const state = input.state || await readState();
  const stale = (state.runs || []).filter((run) => run.status === "running")
    .map((run) => ({ run, reason: activeRunStaleReason(run, input) }))
    .filter((item) => item.reason);
  const recovered = [];
  for (const item of stale) {
    try {
      const completed = await completeRun(item.run.id, {
        ...(input.state ? { state: input.state } : {}),
        status: "failed",
        exitCode: `orphaned_run:${item.reason}`,
        notes: `Watchdog observed stale running state: ${item.reason}.`,
        expectedStatus: "running",
      });
      recovered.push({
        runId: completed.id,
        taskId: completed.taskId,
        reason: item.reason,
        blocked: input.state
          ? findTask(input.state, completed.taskId)?.status === "blocked"
          : completed.exitCode === "failure_circuit_open",
      });
    } catch {
      // A concurrent completion won the compare-and-set race; do not overwrite it.
    }
  }
  return recovered;
}

export function linkFreshRunThreadInState(state, run, threadId, now = new Date().toISOString()) {
  const liveRun = (state.runs || []).find((item) => item.id === run.id);
  const task = findTask(state, run.taskId);
  const previousThreadId = run.previousThreadId || run.threadId || "";
  if (liveRun?.status !== "running" || !run.startedAt || liveRun.startedAt !== run.startedAt
    || liveRun.taskId !== run.taskId || liveRun.projectId !== run.projectId
    || liveRun.role !== run.role || liveRun.group !== run.group || !task || task.projectId !== run.projectId
    || task.workerHandoffBlock
    || liveRun.reviewSubjectSha !== run.reviewSubjectSha || liveRun.candidateCycle !== run.candidateCycle
    || (run.group === "reviewer" && (task.reviewSubjectSha !== run.reviewSubjectSha
      || currentReviewCandidateCycle(task) !== run.candidateCycle))) {
    throw new Error("The original running task or review candidate changed before its new chat could be linked.");
  }
  if (typeof threadId !== "string" || !/^[\w-]{1,128}$/.test(threadId) || threadId === previousThreadId
    || (state.runs || []).some((other) => other.id !== run.id && other.threadId === threadId)) {
    throw new Error("Codex did not return an independent chat for this run.");
  }
  if (liveRun.threadId === threadId && (liveRun.previousThreadId || "") === previousThreadId) return;
  if ((liveRun.threadId || "") !== (run.threadId || "")
    || (liveRun.previousThreadId || "") !== (run.previousThreadId || "")) {
    throw new Error("The running task already has a different chat binding.");
  }
  liveRun.threadId = threadId;
  if (previousThreadId) liveRun.previousThreadId = previousThreadId;
  liveRun.updatedAt = now;
  if (run.group === "reviewer") {
    const roleThreadId = task.reviewerThreadIds?.[run.role] || "";
    if (!roleThreadId || roleThreadId === previousThreadId) {
      task.reviewerThreadIds = { ...task.reviewerThreadIds, [run.role]: threadId };
      if (!task.reviewerThreadId || task.reviewerThreadId === previousThreadId) task.reviewerThreadId = threadId;
      task.updatedAt = now;
    }
  } else if (!task.assignedThreadId) {
    task.assignedThreadId = threadId;
    task.updatedAt = now;
  }
  state.events ||= [];
  state.events.push({
    id: nextId(state.events, "event"),
    type: "run_thread_linked",
    projectId: run.projectId,
    taskId: run.taskId,
    runId: run.id,
    message: `${run.id} linked to its own Codex thread ${threadId}`,
    createdAt: now,
  });
}

export function sdkThreadOptions(run, input = {}) {
  return {
    workingDirectory: run.project.repoPath,
    sandboxMode: input.sandboxMode || "danger-full-access",
    approvalPolicy: input.approvalPolicy || "never",
    networkAccessEnabled: input.networkAccessEnabled ?? true,
    ...((run.model || input.model) ? { model: run.model || input.model } : {}),
    ...((run.modelReasoningEffort || input.modelReasoningEffort)
      ? { modelReasoningEffort: run.modelReasoningEffort || input.modelReasoningEffort }
      : {}),
    ...(input.webSearchMode ? { webSearchMode: input.webSearchMode } : {}),
  };
}

export function sdkClientOptions(input = {}, authContext = null) {
  const codexPathOverride = resolveCodexBin(input);
  const childPath = input.path || process.env.MISSION_CONTROL_RUNNER_PATH || DEFAULT_RUNNER_PATH;
  const env = withGitHooksEnv(workflowAuthEnv(input.workflowMode, authContext, {
    ...process.env,
    PATH: childPath,
    STUDIOOPS_ROOT: process.env.STUDIOOPS_ROOT || missionControlRoot(),
    MISSION_CONTROL_ROOT: process.env.MISSION_CONTROL_ROOT || missionControlRoot(),
    STUDIOOPS_CONFIG_ROOT: process.env.STUDIOOPS_CONFIG_ROOT || missionControlRoot(),
    MISSION_CONTROL_CONFIG_ROOT: process.env.MISSION_CONTROL_CONFIG_ROOT || missionControlRoot(),
    MISSION_CONTROL_DATA_DIR: DATA_DIR,
  }), input.gitHooksPath);
  if (!booleanOption(input.allowApiKeyAuth, false)) {
    delete env.OPENAI_API_KEY;
    delete env.CODEX_API_KEY;
  }
  return {
    codexPathOverride,
    config: { tool_output_token_limit: MODEL_TOOL_OUTPUT_TOKEN_LIMIT },
    env,
  };
}

async function runClaimedRunWithSdk(run, input = {}) {
  await mkdir(RUN_OUTPUT_DIR, { recursive: true });
  const timeoutMs = Math.max(60_000, Number(input.timeoutMs || process.env.MISSION_CONTROL_RUN_TIMEOUT_MS || DEFAULT_RUN_TIMEOUT_MS));
  const outputPath = run.outputPath || path.join(RUN_OUTPUT_DIR, `${run.id}.log`);
  const lastMessagePath = run.lastMessagePath || path.join(RUN_OUTPUT_DIR, `${run.id}.last-message.md`);
  const log = createWriteStream(outputPath, { flags: "a" });
  const controller = new AbortController();
  let finalResponse = "";
  let exitCode = 0;
  let status = "completed";
  let notes = "";
  let pauseReason = "";
  let executionRun = run;
  let authContext = null;
  let usage = null;
  const discoveryArtifacts = [];
  let validationAttestation = null;
  let validationFailureWhileAttemptingHandoff = false;
  let linkedThreadId = "";
  const previousThreadId = run.previousThreadId || run.threadId || "";
  const linkThread = async (threadId) => {
    if (!threadId || threadId === linkedThreadId) return;
    if (linkedThreadId) throw new Error("Codex returned more than one chat for this run.");
    await mutateState((state) => linkFreshRunThreadInState(state, run, threadId), { operationName: "runner.persist_thread" });
    linkedThreadId = threadId;
  };
  const outputGuardState = { cumulativeCommandOutputChars: 0 };
  const outputGuard = normalizeRunOutputGuard(input.outputGuard);

  const timeout = setTimeout(() => {
    log.write(`\nRunner timeout after ${Math.round(timeoutMs / 1000)}s. Aborting Codex SDK turn.\n`);
    controller.abort();
  }, timeoutMs);
  timeout.unref();

  try {
    log.write(`StudioOps SDK Runner started ${run.id} at ${new Date().toISOString()}\n`);
    log.write(`Provider: codex-sdk\n`);
    log.write(`Model: ${run.model || input.model || DEFAULT_EXECUTION_POLICY.model}\n`);
    log.write(`Reasoning: ${run.modelReasoningEffort || input.modelReasoningEffort || DEFAULT_EXECUTION_POLICY.reasoningEffort}\n`);
    authContext = run.group === "architect" ? null : await prepareRunAuth(run, input);
    log.write(githubWorkflowAuthForLog(run, authContext));
    const workspace = await prepareRunWorkspace(run, previousThreadId ? { ...input, useWorkspaces: true } : input, log, authContext);
    executionRun = await withExecutionImpactPlan(withExecutionWorkspace(run, workspace));
    executionRun = await withRepositoryContext(executionRun, input.repositoryContext);
    executionRun.failureEvidenceConfiguration = failureExecutionConfiguration(executionRun, input);
    log.write(`Repository context: ${JSON.stringify(executionRun.repositoryContext)}\n`);
    const stoppedBeforeClaim = await stopHeldRunBeforeProviderStart(run.id, input);
    if (stoppedBeforeClaim) { status = stoppedBeforeClaim.status; return stoppedBeforeClaim; }
    const failureClaim = await claimCurrentFailureAttempt(executionRun, input);
    if (!failureClaim.admitted) {
      const stopped = await observedDeniedFailureRun(run.id, input);
      status = stopped.status;
      exitCode = stopped.exitCode || "";
      log.write(`StudioOps skipped provider launch because ${failureClaim.reason} is active for ${failureClaim.incident.incidentId}.\n`);
      return stopped;
    }
    const prompt = runnerPrompt(executionRun, executionRun.project, authContext);
    log.write(`Repo: ${executionRun.project.repoPath}\n`);
    log.write(`Prior chat reference: ${previousThreadId || "(none)"}; starting an independent thread\n`);
    log.write(`Timeout: ${Math.round(timeoutMs / 1000)}s\n\n`);

    const { Codex } = await import("@openai/codex-sdk");
    const codex = new Codex(sdkClientOptions({
      ...input,
      workflowMode: run.workflowMode,
      gitHooksPath: executionRun.gitHooksPath,
    }, authContext));
    const options = sdkThreadOptions(executionRun, input);
    const thread = codex.startThread(options);
    const stoppedBeforeLaunch = await stopHeldRunBeforeProviderStart(run.id, input);
    if (stoppedBeforeLaunch) { status = stoppedBeforeLaunch.status; return stoppedBeforeLaunch; }
    const { events } = await thread.runStreamed(prompt, { signal: controller.signal });

    for await (const event of events) {
      const observation = await captureRunOutputEvent(event, {
        state: outputGuardState,
        policy: outputGuard,
        artifactRoot: path.join(RUN_OUTPUT_DIR, "context-artifacts"),
        projectKey: executionRun.project?.key || run.projectId,
        runId: run.id,
        secrets: githubAppAuthSecrets(authContext),
      });
      if (observation.discoveryArtifact) {
        discoveryArtifacts.push(observation.discoveryArtifact);
        log.write(`StudioOps discovery artifact: ${observation.discoveryArtifact.path} (${observation.discoveryArtifact.digest})\n`);
      }
      if (observation.violation) {
        const error = new Error(observation.violation.message);
        error.code = observation.violation.code;
        log.write(`\nStudioOps output circuit breaker: ${observation.violation.message}\n`);
        controller.abort();
        throw error;
      }
      if (observation.warning) {
        log.write(`\nStudioOps output guidance: ${observation.warning.message}\n`);
      }
      log.write(`${redactSecrets(JSON.stringify(observation.loggedEvent), githubAppAuthSecrets(authContext))}\n`);
      if (event.type === "thread.started") {
        await linkThread(event.thread_id);
      } else if (event.type === "item.completed" && event.item?.type === "agent_message") {
        finalResponse = event.item.text || "";
      } else if (event.type === "turn.completed") {
        usage = event.usage || null;
      } else if (event.type === "turn.failed") {
        throw new Error(event.error?.message || "Codex SDK turn failed");
      } else if (event.type === "error") {
        throw new Error(event.message || "Codex SDK stream failed");
      }
    }

    await linkThread(thread.id);
    notes = redactSecrets(finalResponse.trim(), githubAppAuthSecrets(authContext));
    await writeFile(lastMessagePath, notes, "utf8");
  } catch (error) {
    controller.abort();
    status = "failed";
    notes = redactSecrets(error?.message || String(error), githubAppAuthSecrets(authContext));
    const outputGuardCode = [
      "command_output_budget_exceeded",
      "repeated_command_output_budget_exceeded",
      "cumulative_command_output_budget_exceeded",
    ].includes(error?.code) ? error.code : "";
    pauseReason = automationPauseReason(error?.code, notes);
    exitCode = outputGuardCode || pauseReason || (error?.name === "AbortError" ? "timeout" : "sdk_error");
    log.write(`\nCodex SDK runner error: ${notes}\n`);
    try {
      await writeFile(lastMessagePath, notes, "utf8");
    } catch {
      // Keep the run failure intact even if the summary file cannot be written.
    }
  } finally {
    clearTimeout(timeout);
    log.write(`\nStudioOps SDK Runner finished ${run.id} at ${new Date().toISOString()} with status ${status}\n`);
    log.end();
    await cleanupGitHubAppAuth(authContext);
  }

  if (status === "completed" && run.group === "builder" && run.workflowMode !== "local"
    && !(await readRunHandoff(run.id, input.state)).task?.workerHandoffBlock) {
    try {
      validationAttestation = await readPrePushValidationAttestation(
        executionRun,
        executionRun.project.repoPath,
      );
      if (!validationAttestation) throw new Error("No exact-SHA pre-push validation attestation was produced.");
    } catch (error) {
      status = "failed";
      exitCode = "validation_evidence_missing";
      validationFailureWhileAttemptingHandoff = true;
      notes = `${notes}\n\n${error.message}`.trim();
    }
  }

  const completed = await completeRunAfterExecution(run, {
    status,
    exitCode,
    outputPath,
    lastMessagePath,
    notes,
    usage,
    impactPlan: executionRun.impactPlan,
    contextEvidence: { discoveryArtifacts, validationAttestation },
    validationFailureWhileAttemptingHandoff,
    workspaceRoot: input.workspaceRoot,
  }, executionRun);
  if (pauseReason) await pauseTaskForAutomationConfig(run, pauseReason, notes, completed);
  return completed;
}

async function runClaimedRunWithCli(run, input = {}) {
  await mkdir(RUN_OUTPUT_DIR, { recursive: true });
  const codexBin = resolveCodexBin(input);
  const childPath = input.path || process.env.MISSION_CONTROL_RUNNER_PATH || DEFAULT_RUNNER_PATH;
  const timeoutMs = Math.max(60_000, Number(input.timeoutMs || process.env.MISSION_CONTROL_RUN_TIMEOUT_MS || DEFAULT_RUN_TIMEOUT_MS));
  const outputPath = run.outputPath || path.join(RUN_OUTPUT_DIR, `${run.id}.log`);
  const lastMessagePath = run.lastMessagePath || path.join(RUN_OUTPUT_DIR, `${run.id}.last-message.md`);
  const log = createWriteStream(outputPath, { flags: "a" });
  let executionRun = run;
  let prompt = "";
  let authContext = null;
  try {
    authContext = run.group === "architect" ? null : await prepareRunAuth(run, input);
    log.write(githubWorkflowAuthForLog(run, authContext));
    const workspace = await prepareRunWorkspace(run, input, log, authContext);
    executionRun = await withExecutionImpactPlan(withExecutionWorkspace(run, workspace));
    executionRun = await withRepositoryContext(executionRun, input.repositoryContext);
    executionRun.failureEvidenceConfiguration = failureExecutionConfiguration(executionRun, input);
    log.write(`Repository context: ${JSON.stringify(executionRun.repositoryContext)}\n`);
    const stoppedBeforeClaim = await stopHeldRunBeforeProviderStart(run.id, input);
    if (stoppedBeforeClaim) {
      log.end();
      await cleanupGitHubAppAuth(authContext);
      return stoppedBeforeClaim;
    }
    const failureClaim = await claimCurrentFailureAttempt(executionRun, input);
    if (!failureClaim.admitted) {
      log.write(`StudioOps skipped provider launch because ${failureClaim.reason} is active for ${failureClaim.incident.incidentId}.\n`);
      log.end();
      await cleanupGitHubAppAuth(authContext);
      return observedDeniedFailureRun(run.id, input);
    }
    prompt = runnerPrompt(executionRun, executionRun.project, authContext);
  } catch (error) {
    const notes = redactSecrets(error?.message || String(error), githubAppAuthSecrets(authContext));
    log.write(`\nWorkspace preparation failed: ${notes}\n`);
    log.end();
    await cleanupGitHubAppAuth(authContext);
    try {
      await writeFile(lastMessagePath, notes, "utf8");
    } catch {
      // Keep the run failure intact even if the summary file cannot be written.
    }
    const completed = await completeRunAfterExecution(run, {
      status: "failed",
      exitCode: nonRetryableWorkspaceFailureReason(notes) || "workspace_error",
      outputPath,
      lastMessagePath,
      notes,
    }, executionRun);
    const pauseReason = nonRetryableWorkspaceFailureReason(notes);
    if (pauseReason) await pauseTaskForAutomationConfig(run, pauseReason, notes, completed);
    return completed;
  }
  const stoppedBeforeLaunch = await stopHeldRunBeforeProviderStart(run.id, input);
  if (stoppedBeforeLaunch) {
    log.end();
    await cleanupGitHubAppAuth(authContext);
    return stoppedBeforeLaunch;
  }
  const args = [
    "exec",
    "--model",
    run.model || input.model || DEFAULT_EXECUTION_POLICY.model,
    "--config",
    `model_reasoning_effort=${JSON.stringify(run.modelReasoningEffort || input.modelReasoningEffort || DEFAULT_EXECUTION_POLICY.reasoningEffort)}`,
    "--config",
    `tool_output_token_limit=${MODEL_TOOL_OUTPUT_TOKEN_LIMIT}`,
    "--cd",
    executionRun.project.repoPath,
    "--dangerously-bypass-approvals-and-sandbox",
    "--output-last-message",
    lastMessagePath,
    "-",
  ];

  return new Promise((resolve) => {
    let settled = false;
    let streamedOutputChars = 0;
    let outputBudgetViolation = "";
    const outputGuard = normalizeRunOutputGuard(input.outputGuard);
    const secrets = githubAppAuthSecrets(authContext);
    const stdoutRedactor = createSecretRedactor(secrets);
    const stderrRedactor = createSecretRedactor(secrets);
    log.write(`StudioOps Runner started ${run.id} at ${new Date().toISOString()}\n`);
    log.write(`Command: ${codexBin} ${args.join(" ")}\n\n`);
    log.write(`PATH: ${childPath}\n`);
    log.write(`Repo: ${executionRun.project.repoPath}\n`);
    log.write(`Source repo: ${executionRun.project.sourceRepoPath || run.project.repoPath}\n`);
    log.write(`Workspace strategy: ${executionRun.workspaceStrategy || "source-checkout"}\n`);
    log.write(`Timeout: ${Math.round(timeoutMs / 1000)}s\n\n`);
    const child = spawn(codexBin, args, {
      cwd: executionRun.project.repoPath,
      stdio: ["pipe", "pipe", "pipe"],
      env: withGitHooksEnv(workflowAuthEnv(run.workflowMode, authContext, {
        ...process.env,
        PATH: childPath,
        MISSION_CONTROL_RUN_ID: run.id,
        MISSION_CONTROL_TASK_ID: run.taskId,
        MISSION_CONTROL_WORKSPACE_PATH: executionRun.project.repoPath,
        MISSION_CONTROL_SOURCE_REPO_PATH: executionRun.project.sourceRepoPath || run.project.repoPath,
        MISSION_CONTROL_WORK_LANE: run.lane || "",
        STUDIOOPS_ROOT: process.env.STUDIOOPS_ROOT || missionControlRoot(),
        MISSION_CONTROL_ROOT: process.env.MISSION_CONTROL_ROOT || missionControlRoot(),
        STUDIOOPS_CONFIG_ROOT: process.env.STUDIOOPS_CONFIG_ROOT || missionControlRoot(),
        MISSION_CONTROL_CONFIG_ROOT: process.env.MISSION_CONTROL_CONFIG_ROOT || missionControlRoot(),
        MISSION_CONTROL_DATA_DIR: DATA_DIR,
        MISSION_CONTROL_RUN_MODEL: run.model || input.model || DEFAULT_EXECUTION_POLICY.model,
        MISSION_CONTROL_RUN_REASONING_EFFORT: run.modelReasoningEffort || input.modelReasoningEffort || DEFAULT_EXECUTION_POLICY.reasoningEffort,
      }), executionRun.gitHooksPath),
    });
    const writeBoundedOutput = (text) => {
      if (outputBudgetViolation) return;
      streamedOutputChars += String(text || "").length;
      if (streamedOutputChars > outputGuard.maxCumulativeCommandOutputChars) {
        outputBudgetViolation = "cumulative_command_output_budget_exceeded";
        log.write(`\nStudioOps output circuit breaker: CLI output exceeded ${outputGuard.maxCumulativeCommandOutputChars.toLocaleString()} characters. Redirect noisy commands to local files and print only bounded summaries.\n`);
        child.kill("SIGTERM");
        return;
      }
      log.write(text);
    };

    const timeout = setTimeout(() => {
      if (settled) return;
      log.write(`\nRunner timeout after ${Math.round(timeoutMs / 1000)}s. Sending SIGTERM to child process.\n`);
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!settled) {
          log.write("\nRunner child did not exit after SIGTERM. Sending SIGKILL.\n");
          child.kill("SIGKILL");
        }
      }, 10_000).unref();
    }, timeoutMs);
    timeout.unref();

    child.stdout.on("data", (chunk) => stdoutRedactor.write(chunk, writeBoundedOutput));
    child.stderr.on("data", (chunk) => stderrRedactor.write(chunk, writeBoundedOutput));
    child.on("error", async (error) => {
      settled = true;
      clearTimeout(timeout);
      stdoutRedactor.flush(writeBoundedOutput);
      stderrRedactor.flush(writeBoundedOutput);
      const notes = redactSecrets(error.message, secrets);
      log.write(`\nRunner spawn error: ${notes}\n`);
      log.end();
      await cleanupGitHubAppAuth(authContext);
      const completed = await completeRunAfterExecution(run, {
        status: "failed",
        exitCode: "spawn_error",
        outputPath,
        lastMessagePath,
        notes,
      }, executionRun);
      resolve(completed);
    });
    child.on("close", async (code) => {
      settled = true;
      clearTimeout(timeout);
      let notes = "";
      try {
        notes = redactSecrets((await readFile(lastMessagePath, "utf8")).trim(), secrets);
        if (notes) await writeFile(lastMessagePath, notes, "utf8");
      } catch {
        notes = "";
      }
      stdoutRedactor.flush(writeBoundedOutput);
      stderrRedactor.flush(writeBoundedOutput);
      log.write(`\nStudioOps Runner finished ${run.id} at ${new Date().toISOString()} with code ${code}\n`);
      log.end();
      await cleanupGitHubAppAuth(authContext);
      let completionStatus = outputBudgetViolation ? "failed" : code === 0 ? "completed" : "failed";
      let completionCode = outputBudgetViolation || code;
      let validationAttestation = null;
      let validationFailureWhileAttemptingHandoff = false;
      if (completionStatus === "completed" && run.group === "builder" && run.workflowMode !== "local"
        && !(await readRunHandoff(run.id, input.state)).task?.workerHandoffBlock) {
        try {
          validationAttestation = await readPrePushValidationAttestation(
            executionRun,
            executionRun.project.repoPath,
          );
          if (!validationAttestation) throw new Error("No exact-SHA pre-push validation attestation was produced.");
        } catch (error) {
          completionStatus = "failed";
          completionCode = "validation_evidence_missing";
          validationFailureWhileAttemptingHandoff = true;
          notes = `${notes}\n\n${error.message}`.trim();
        }
      }
      const completed = await completeRunAfterExecution(run, {
        status: completionStatus,
        exitCode: completionCode,
        outputPath,
        lastMessagePath,
        notes,
        impactPlan: executionRun.impactPlan,
        contextEvidence: { validationAttestation },
        validationFailureWhileAttemptingHandoff,
        workspaceRoot: input.workspaceRoot,
      }, executionRun);
      resolve(completed);
    });
    child.stdin.end(prompt);
  });
}

export async function runClaimedRun(run, input = {}) {
  const provider = normalizeProvider(input.provider || run.provider);
  if (provider === "codex-sdk") return runClaimedRunWithSdk(run, input);
  return runClaimedRunWithCli(run, input);
}

async function defaultRecoveryBranchCheck(run, authContext, input = {}) {
  try {
    await git(["ls-remote", "--exit-code", "origin", `refs/heads/${run.branchName}`], {
      cwd: run.project.repoPath,
      env: githubAppAuthEnv(authContext, process.env),
      timeout: Number(input.recoveryBranchTimeoutMs || 60_000),
    });
    return { exists: true };
  } catch (error) {
    if (Number(error?.code) === 2) return { exists: false };
    return {
      exists: null,
      diagnostic: error?.message || String(error),
    };
  }
}

async function defaultRecoveryPrCheck(run, authContext, input = {}) {
  try {
    const result = await execFileAsync("gh", [
      "pr",
      "view",
      run.prUrl,
      "--json",
      "state,headRefName,url",
    ], {
      cwd: run.project.repoPath,
      env: githubAppAuthEnv(authContext, process.env),
      timeout: Number(input.recoveryPrTimeoutMs || 30_000),
      maxBuffer: 1024 * 1024,
    });
    return { ok: true, pr: JSON.parse(result.stdout || "{}") };
  } catch (error) {
    const diagnostic = `${error?.message || error}\n${error?.stderr || ""}`.trim();
    if (/not found|no pull requests found|could not resolve to a pullrequest/i.test(diagnostic)) {
      return { ok: false, missing: true, diagnostic };
    }
    return { ok: false, missing: false, diagnostic };
  }
}

function recoveryPreflightRepository(preflight = {}) {
  const repository = parseGitHubRepoUrl(preflight.originUrl);
  if (repository) {
    return {
      owner: repository.owner.toLowerCase(),
      repository: repository.name.toLowerCase(),
    };
  }
  const owner = String(preflight.owner || "").trim().toLowerCase();
  const name = String(preflight.repository || "").trim().replace(/\.git$/i, "").toLowerCase();
  return owner && name ? { owner, repository: name } : null;
}

function exactRepositoryMatches(probe, repository) {
  return Boolean(
    repository
    && repository.owner === probe.owner
    && repository.repository === probe.repository,
  );
}

export async function performGitHubRemoteRecoveryProbe(claim, input = {}) {
  const probe = claim.probe;
  const run = {
    ...claim.sourceRun,
    role: probe.role,
    actionType: probe.actionType,
    branchName: probe.branchName,
    prUrl: probe.prUrl,
    project: claim.project,
  };
  const prepareAuth = input.prepareGitHubAppAuth || prepareGitHubAppAuth;
  const cleanupAuth = input.cleanupGitHubAppAuth || cleanupGitHubAppAuth;
  const checkPreflight = input.preflightRun || preflightRun;
  const checkBranch = input.verifyRecoveryBranch || defaultRecoveryBranchCheck;
  const checkPr = input.verifyRecoveryPr || defaultRecoveryPrCheck;
  let authContext = null;

  try {
    const preflight = await checkPreflight(run, {
      ...input,
      prepareGitHubAppAuth: async (...args) => {
        authContext = await prepareAuth(...args);
        return authContext;
      },
      cleanupGitHubAppAuth: async () => {},
    });
    const preflightRepository = recoveryPreflightRepository(preflight);
    if (
      preflightRepository
      && !exactRepositoryMatches(probe, preflightRepository)
    ) {
      return {
        ok: false,
        probeable: false,
        code: "github_remote_recovery_repository_changed",
        diagnostic: "The current project checkout no longer resolves to the recorded GitHub repository.",
      };
    }
    if (!preflight?.ok) {
      const diagnostic = redactSecrets(
        preflight?.message || preflight?.code || "GitHub remote preflight did not verify access.",
        githubAppAuthSecrets(authContext),
      );
      return {
        ok: false,
        probeable: preflight?.code === "inaccessible_github_remote",
        code: preflight?.code || "github_remote_recovery_preflight_failed",
        diagnostic,
      };
    }
    if (
      preflight.workflowMode !== "github"
      || !exactRepositoryMatches(probe, preflightRepository)
    ) {
      return {
        ok: false,
        probeable: false,
        code: "github_remote_recovery_repository_changed",
        diagnostic: "The current project checkout no longer resolves to the recorded GitHub repository.",
      };
    }

    const branch = await checkBranch(run, authContext, input);
    if (branch === false || branch?.exists === false) {
      return {
        ok: false,
        probeable: false,
        code: "github_remote_recovery_branch_missing",
        diagnostic: `The recorded remote branch no longer exists: ${probe.branchName}.`,
      };
    }
    if (!branch || (branch !== true && branch.exists !== true)) {
      return {
        ok: false,
        probeable: true,
        code: "github_remote_recovery_branch_unverified",
        diagnostic: redactSecrets(
          branch?.diagnostic || `The recorded remote branch could not be verified: ${probe.branchName}.`,
          githubAppAuthSecrets(authContext),
        ),
      };
    }

    if (probe.prUrl) {
      const prResult = await checkPr(run, authContext, input);
      if (!prResult?.ok) {
        return {
          ok: false,
          probeable: !prResult?.missing,
          code: prResult?.missing
            ? "github_remote_recovery_pr_missing"
            : "github_remote_recovery_pr_unverified",
          diagnostic: redactSecrets(
            prResult?.diagnostic || "The recorded pull request could not be verified.",
            githubAppAuthSecrets(authContext),
          ),
        };
      }
      const pr = prResult.pr || prResult;
      if (String(pr.state || "").toUpperCase() !== "OPEN") {
        return {
          ok: false,
          probeable: false,
          code: "github_remote_recovery_pr_closed",
          diagnostic: `The recorded pull request is ${String(pr.state || "not open").toLowerCase()}: ${probe.prUrl}.`,
        };
      }
      if (String(pr.headRefName || "") !== probe.branchName) {
        return {
          ok: false,
          probeable: false,
          code: "github_remote_recovery_pr_head_changed",
          diagnostic: `The recorded pull request head no longer matches ${probe.branchName}.`,
        };
      }
      if (pr.url && String(pr.url) !== probe.prUrl) {
        return {
          ok: false,
          probeable: false,
          code: "github_remote_recovery_pr_target_changed",
          diagnostic: "The pull request lookup no longer matches the recorded pull request target.",
        };
      }
    }

    return {
      ok: true,
      code: "github_remote_recovery_verified",
      diagnostic: `Verified ${probe.owner}/${probe.repository}, branch ${probe.branchName}${probe.prUrl ? ", and its open pull request" : ""}.`,
    };
  } catch (error) {
    return {
      ok: false,
      probeable: true,
      code: "github_remote_recovery_unverified",
      diagnostic: redactSecrets(error?.message || String(error), githubAppAuthSecrets(authContext)),
    };
  } finally {
    await cleanupAuth(authContext);
  }
}

export async function runGitHubRemoteRecoveryProbes(input = {}) {
  const leaseMs = Math.max(15_000, Number(input.recoveryProbeLeaseMs || 90_000));
  const claimProbes = input.claimRecoveryProbes || claimDueGitHubRemoteRecoveryProbes;
  const renewLease = input.renewRecoveryProbeLease || renewGitHubRemoteRecoveryProbeLease;
  const applyResult = input.applyRecoveryProbeResult || applyGitHubRemoteRecoveryProbeResult;
  const claims = await claimProbes({
    ...input,
    leaseMs,
    limit: Math.min(2, Math.max(1, Number(input.recoveryProbeLimit || 2))),
  });
  return Promise.all(claims.map(async (claim) => {
    const renewalIntervalMs = Math.max(5_000, Math.floor(leaseMs / 3));
    const renewalTimer = input.state ? null : setInterval(() => {
      renewLease(claim, {
        ...input,
        nowMs: Date.now(),
        leaseMs,
      }).catch(() => {
        // A failed renewal makes the final compare-and-set safely lose its lease.
      });
    }, renewalIntervalMs);
    renewalTimer?.unref();
    try {
      const result = await (input.performRecoveryProbe || performGitHubRemoteRecoveryProbe)(claim, input);
      const applied = await applyResult(claim, result, input);
      return {
        taskId: claim.taskId,
        code: result.code,
        ...applied,
      };
    } finally {
      if (renewalTimer) clearInterval(renewalTimer);
    }
  }));
}

export async function runQueuedRuns(input = {}) {
  const configuredWorkspaceRoot = path.resolve(input.workspaceRoot || DEFAULT_WORKSPACE_ROOT);
  let configuredRetention = input.workspaceRetention || input.policy;
  if (!configuredRetention && !input.state) {
    try {
      const config = await loadConfig();
      configuredRetention = config?.defaults?.runner?.workspaceRetention || config?.runner?.workspaceRetention;
    } catch {
      configuredRetention = undefined;
    }
  }
  const diskReader = input.readDiskAvailability || (input.disk
    ? async ({ path: target }) => path.resolve(target) === path.resolve(DATA_DIR)
      ? input.disk
      : (input.workspaceDisk || input.disk)
    : readDiskAvailability);
  const cleanup = await runWorkspaceCleanup({
    ...input,
    state: input.state,
    workspaceRoot: configuredWorkspaceRoot,
    readDiskAvailability: diskReader,
    workspaceRetention: configuredRetention,
  });
  const disk = cleanup.after?.data || cleanup.initial.data;
  const state = input.state || await readState();
  const diskRecoveryAwaitingHealth = Boolean(
    state.meta?.diskRecovery?.awaitingWatchdogHealth
      || state.meta?.diskRecovery?.state === "awaiting_watchdog_health",
  );
  const durableDiskIncident = diskPressureIncidentIsActive(state.meta?.diskPressureIncident);
  const postCleanupPressure = Boolean(
    cleanup.after?.data?.pressure || cleanup.after?.workspace?.pressure || disk.pressure,
  );
  if (postCleanupPressure || diskRecoveryAwaitingHealth || durableDiskIncident) {
    return {
      generatedAt: new Date().toISOString(),
      disk,
      cleanup,
      paused: true,
      pauseReason: durableDiskIncident
        ? "disk_recovery_in_progress"
        : diskRecoveryAwaitingHealth
        ? "disk_recovery_awaiting_watchdog_health"
        : "disk_space_below_safety_threshold",
      recovered: [],
      claimed: [],
      results: [],
    };
  }
  if (state.meta?.operatorPause?.active && !input.ignoreOperatorPause) {
    return {
      generatedAt: new Date().toISOString(),
      disk,
      cleanup,
      paused: true,
      pauseReason: state.meta.operatorPause.reason || "operator_pause",
      recovered: [],
      claimed: [],
      results: [],
    };
  }
  const reconcile = input.reconcileStaleRuns || reconcileStaleRuns;
  const claim = input.claimRuns || claimRuns;
  const execute = input.runClaimedRun || runClaimedRun;
  const recoverGitHub = input.runGitHubRemoteRecoveryProbes || runGitHubRemoteRecoveryProbes;
  const recovered = await reconcile(input);
  const claimed = await claim(input);
  const resultsPromise = Promise.all(claimed.map((run) => execute(run, input)));
  const recoveryProbesPromise = recoverGitHub(input);
  const [results, recoveryProbes] = await Promise.all([resultsPromise, recoveryProbesPromise]);
  return {
    generatedAt: new Date().toISOString(),
    disk,
    cleanup,
    recovered,
    recoveryProbes,
    claimed: claimed.map((run) => run.id),
    results,
  };
}

export function formatRunnerReport(report) {
  const lines = [
    `StudioOps runner sweep (${report.generatedAt})`,
    `Recovered: ${(report.recovered || []).length}  GitHub probes: ${(report.recoveryProbes || []).length}  Claimed: ${report.claimed.length}  Finished: ${report.results.length}`,
    "",
  ];
  if (report.paused) {
    lines.push(
      `Automation paused: ${report.pauseReason}.`,
      `Available disk: ${report.disk?.availableBytes || 0} bytes (${report.disk?.availablePercent || 0}%).`,
    );
    return lines.join("\n");
  }
  for (const item of report.recovered || []) {
    lines.push(`[recovered] ${item.runId}: ${item.reason}${item.blocked ? " (retry limit reached)" : ""}`);
  }
  if (report.recovered?.length) lines.push("");
  for (const item of report.recoveryProbes || []) {
    lines.push(`[github-probe] ${item.taskId}: ${item.status || item.reason} (${item.code})`);
  }
  if (report.recoveryProbes?.length) lines.push("");
  if (!report.claimed.length) {
    lines.push("No queued runs claimed.");
    return lines.join("\n");
  }
  for (const run of report.results) {
    lines.push(`[${run.id}] ${run.status}${run.exitCode ? ` (${run.exitCode})` : ""}`);
    lines.push(`  Task: ${run.taskId}`);
    if (run.outputPath) lines.push(`  Output: ${run.outputPath}`);
    if (run.lastMessagePath) lines.push(`  Last message: ${run.lastMessagePath}`);
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

export function formatRunnerPlan(plan) {
  const lines = [
    `StudioOps runner plan (${plan.generatedAt})`,
    `Limit: ${plan.limit}  Active: ${plan.activeCount}  Available: ${plan.available}  Runnable: ${plan.runnable.length}`,
    "",
  ];
  if (!plan.runnable.length) {
    lines.push("No queued builder/reviewer runs are ready for this runner.");
  }
  for (const run of plan.runnable) {
    lines.push(`[${run.id}] ${run.role} ${run.actionType}`);
    lines.push(`  Project: ${run.project?.key || run.projectId}`);
    lines.push(`  Task: ${run.taskId}`);
    lines.push(`  Repo: ${run.project?.repoPath || "(missing)"}`);
    lines.push(`  Provider: ${normalizeProvider(run.provider)}`);
    lines.push(`  Model: ${run.model || DEFAULT_EXECUTION_POLICY.model} (${run.modelReasoningEffort || DEFAULT_EXECUTION_POLICY.reasoningEffort})`);
    if (run.threadId) lines.push(`  Thread: ${run.threadId}`);
    lines.push("");
  }
  const skippedSummary = (plan.skipped || []).reduce((counts, item) => {
    counts[item.reason] = (counts[item.reason] || 0) + 1;
    return counts;
  }, {});
  const skippedText = Object.entries(skippedSummary)
    .map(([reason, count]) => `${reason}: ${count}`)
    .join(", ");
  if (skippedText) lines.push(`Skipped: ${skippedText}`);
  return lines.join("\n").trimEnd();
}
