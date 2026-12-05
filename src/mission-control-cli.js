#!/usr/bin/env node
import { runHostedQaCommand } from "./hosted-qa-adapter.js";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { readFile, stat, open } from "node:fs/promises";
import os from "node:os";
import { laneProfile, laneProfilesConflict, repositoryConflictIdentity } from "./work-lanes.js";
import {
  addComment,
  adoptDefaultProjectStandards,
  addProject,
  addTask,
  adoptOperatorCandidate,
  automationTick,
  completeArchitecture,
  generatePrompt,
  recordQaBundleDecision,
  recordQaDecision,
  recordReview,
  readState,
  readStateReadOnly,
  resetAutomationCircuit,
  resolveWorkerHandoff,
  resumeBudgetPause,
  resumeOperatorAutomation,
  setOperatorPause,
  updateProject,
  updateTask,
  updateRun,
} from "./store.js";
import { createSupervisorReport, formatSupervisorReport } from "./supervisor.js";
import {
  dispatchSupervisorActions,
  formatDispatchReport,
  resolveDispatcherProvider,
} from "./dispatcher.js";
import { formatRunnerPlan, formatRunnerReport, planRunnableRuns, runQueuedRuns } from "./runner.js";
import { formatNotificationReport, sendPendingNotifications } from "./notifier.js";
import { formatQaIntegrationReport, planQaIntegrations, runQaIntegration } from "./qa-integration.js";
import { recoverAbandonedQaClaim } from "./qa-claim-recovery.js";
import { resolveQaIntegrationOptions } from "./qa-integration-options.js";
import { formatPromotionReport, planPromotions, runPromotion } from "./promotion.js";
import { formatSelfUpdateReport, runSelfUpdate } from "./self-update.js";
import { reconcileRuntimeOperation } from "./runtime-activation.js";
import { branchWebUrl, integrationBranchName } from "./integration-policy.js";
import {
  canonicalCreditPolicyConfig,
  effectiveAutomationCapacity,
  expandHome,
  INSTALLED_AUTOMATION_CAPACITY,
  loadConfig,
  MODULAR_ARCHITECTURE_STANDARD,
  HOSTED_RC_STANDARD,
  projectFromConfig,
  writeConfig,
} from "./config.js";
import { backupStateDatabase } from "./state-database.js";
import { getCodexCreditSnapshot } from "./credit-policy.js";
import {
  defaultStudioOpsCredentialsRoot,
  defaultStudioOpsGitLockRoot,
  defaultStudioOpsWorkspaceRoot,
} from "./runtime-paths.js";
import { buildQaReviewList } from "./qa-review-list.js";
import { planHostedRcAdoption, formatHostedRcAdoptionPlan } from "./hosted-rc-adoption.js";

const execFileAsync = promisify(execFile);

function parseArgs(argv) {
  const args = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) {
      args._.push(item);
      continue;
    }
    const rawKey = item.slice(2);
    const equalsIndex = rawKey.indexOf("=");
    if (equalsIndex !== -1) {
      args[rawKey.slice(0, equalsIndex)] = rawKey.slice(equalsIndex + 1);
      continue;
    }
    const key = rawKey;
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      index += 1;
    }
  }
  return args;
}

function printTable(rows, columns) {
  if (rows.length === 0) {
    console.log("(none)");
    return;
  }
  const widths = columns.map((column) => Math.max(column.length, ...rows.map((row) => String(row[column] || "").length)));
  console.log(columns.map((column, index) => column.padEnd(widths[index])).join("  "));
  console.log(columns.map((column, index) => "-".repeat(widths[index])).join("  "));
  for (const row of rows) {
    console.log(columns.map((column, index) => String(row[column] || "").padEnd(widths[index])).join("  "));
  }
}

function booleanOption(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

function normalizeList(value) {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (!value) return [];
  return String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function adoptionRequestDigest(request) {
  const canonical = (value) => Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
      : value;
  const material = JSON.stringify(canonical(request));
  return `sha256:${createHash("sha256").update(material).digest("hex")}`;
}

async function bestEffortCheck(command, args) {
  try {
    const result = await execFileAsync(command, args, { timeout: 10_000 });
    return { ok: true, output: `${result.stdout}${result.stderr}`.trim() };
  } catch (error) {
    return { ok: false, output: `${error.stdout || ""}${error.stderr || error.message}`.trim() };
  }
}

async function setup() {
  const rl = readline.createInterface({ input, output });
  try {
    console.log("StudioOps setup");
    console.log("This will write the local StudioOps configuration. It will not ask for or store private keys.\n");
    const displayName = await rl.question("Your display name: ");
    const githubOwner = await rl.question("GitHub user or organization for repos: ");
    const workspaceRoot = await rl.question("Local workspace root [~/.codex/workspaces]: ");
    const preferredProtocol = await rl.question("Git protocol [ssh]: ");
    const aiToolsRaw = await rl.question("AI tools to generate prompts for [codex]: ");
    const addFirstProject = (await rl.question("Add a first project now? [Y/n]: ")).trim().toLowerCase() !== "n";

    const config = {
      owner: {
        displayName: displayName.trim() || "Local User",
        githubOwner: githubOwner.trim() || "",
      },
      git: {
        preferredProtocol: preferredProtocol.trim() || "ssh",
        defaultBranch: "main",
        branchPrefix: "codex/",
      },
      aiTools: (aiToolsRaw.trim() || "codex").split(",").map((tool) => tool.trim()).filter(Boolean),
      workspace: {
        root: workspaceRoot.trim() || "~/.codex/workspaces",
      },
      githubApps: {
        credentialsDir: defaultStudioOpsCredentialsRoot(),
        defaultRole: "default",
        roleMap: {
          builder: "default",
          "backend-reviewer": "default",
          "frontend-reviewer": "default",
          "accessibility-reviewer": "default",
          "lead-reviewer": "default",
          "promotion-worker": "default",
        },
      },
      defaults: {
        executionPolicy: {
          model: "gpt-5.6-sol",
          reasoningEffort: "high",
          architectReasoningEffort: "xhigh",
          leadReasoningEffort: "xhigh",
          complexReasoningEffort: "xhigh",
          mechanicalLabels: ["spark-ok"],
          escalationLabels: ["ultra-review"],
          modelTiers: {
            mechanical: {
              model: "gpt-5.3-codex-spark",
              reasoningEffort: "high",
            },
            economy: {
              model: "gpt-5.6-luna",
              reasoningEffort: "medium",
            },
            balanced: {
              model: "gpt-5.6-terra",
              reasoningEffort: "high",
            },
            critical: {
              model: "gpt-5.6-sol",
              reasoningEffort: "high",
            },
            frontier: {
              model: "gpt-5.6-sol",
              reasoningEffort: "ultra",
            },
          },
          tierRouting: {
            defaultTier: "economy",
            mechanicalTier: "mechanical",
            architectTier: "critical",
            leadTier: "critical",
            complexTier: "critical",
            escalationTier: "frontier",
          },
          roles: {
            "backend-reviewer": { tier: "balanced" },
            "frontend-reviewer": { tier: "balanced" },
            "accessibility-reviewer": { tier: "balanced" },
          },
          maxAttempts: 2,
          retryBackoffMs: 30000,
          staleRunMs: 7200000,
        },
        creditPolicy: canonicalCreditPolicyConfig(),
        supervisor: {
          intervalSeconds: 15,
          baseUrl: "http://127.0.0.1:4317",
          ownerNotificationStatus: "user_review",
          builderConcurrency: 1,
          reviewerConcurrency: 2,
          requireHumanMerge: true,
          requireGitHubActionsDeploy: true,
        },
        steward: {
          intervalSeconds: 10,
          limit: 50,
        },
        dispatcher: {
          intervalSeconds: 10,
          provider: "prompt-outbox",
          maxDispatchesPerSweep: 6,
          architectConcurrency: 1,
          builderConcurrency: INSTALLED_AUTOMATION_CAPACITY.builderConcurrency,
          reviewerConcurrency: INSTALLED_AUTOMATION_CAPACITY.reviewerConcurrency,
          ownerConcurrency: 10,
          requireHumanMerge: true,
          requireGitHubActionsDeploy: true,
        },
        runner: {
          intervalSeconds: 10,
          limit: INSTALLED_AUTOMATION_CAPACITY.runnerLimit,
          provider: "codex-cli",
          model: "gpt-5.6-sol",
          modelReasoningEffort: "high",
          useWorkspaces: true,
          workspaceRoot: defaultStudioOpsWorkspaceRoot("run"),
          outputGuard: {
            maxCommandOutputChars: 24000,
            maxCumulativeCommandOutputChars: 160000,
          },
          gitLock: {
            lockRoot: defaultStudioOpsGitLockRoot(),
          },
          timeoutMs: 7200000,
        },
        globalRunAdmission: {
          maxActiveMeteredRuns: 2,
          maxMeteredRunsPerWindow: 0,
          runWindowMinutes: 60,
        },
        qaIntegration: {
          intervalSeconds: 300,
          validationTimeoutMs: 600000,
          workspaceRoot: defaultStudioOpsWorkspaceRoot("qa"),
        },
        promotion: {
          intervalSeconds: 300,
          validationTimeoutMs: 600000,
          workspaceRoot: defaultStudioOpsWorkspaceRoot("promotion"),
          githubAppAuth: true,
          githubAppRole: "promotion-worker",
        },
        notifier: {
          intervalSeconds: 10,
          channel: "macos",
          limit: 10,
        },
        selfUpdate: {
          intervalSeconds: 300,
          remote: "origin",
          branch: "main",
          staleRunMs: 7200000,
          notify: false,
        },
        validationCommands: [],
        reviewPolicy: {
          maxBuilderReviewCycles: 2,
          reviewerMayFixSmallIssues: true,
          leadOwnsFinalDecisionAtLimit: true,
          trustLeadApprovals: false,
          qaReviewerRole: "qa-reviewer",
          integrationBranch: "",
        },
        trustLeadApprovals: false,
        integrationBranch: "",
        standards: [
          MODULAR_ARCHITECTURE_STANDARD,
          HOSTED_RC_STANDARD,
          "standards/engineering.md",
          "standards/design-system.md",
          "standards/frontend.md",
          "standards/styles.md",
          "standards/javascript.md",
          "standards/assets.md",
          "standards/content.md",
          "standards/data.md",
          "standards/mockup-intake.md",
          "standards/seo.md",
          "standards/performance.md",
          "standards/accessibility.md",
          "standards/security-privacy.md",
          "standards/testing.md",
          "standards/release-deployment.md",
          "standards/review-checklist.md",
        ],
        reviewPipeline: [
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
        ],
        safetyRules: [
          "Do not deploy production without explicit approval.",
          "PR merges and protected integration branch pushes must not deploy production by default; production deploys must run from explicit releases or tags after safety checks.",
          "Release/tag deploy workflows must verify the target commit is reachable from the protected integration branch and gated to the approved deploy owner or allowed deployer list.",
          "Manual workflow_dispatch deploys must be dry-run or preview-only unless explicitly approved for an emergency production path.",
          "Production deployment automation must not use broad delete/sync cleanup or remove production env files, databases, uploads, media, generated assets, logs, virtualenvs, backups, or production-only state.",
          "Do not send emails, push notifications, or external messages without explicit approval.",
          "Do not commit secrets, private keys, tokens, or private customer data.",
          "Do not add sensitive data collection, training, personalization, or outbound messaging without clear consent and opt-out behavior.",
        ],
      },
      projects: [],
    };

    if (addFirstProject) {
      const key = await rl.question("Project key, such as myapp: ");
      const name = await rl.question("Project name: ");
      const repoPath = await rl.question("Local repo path: ");
      const repoUrl = await rl.question("Git repo URL, optional: ");
      const validation = await rl.question("Validation command, optional: ");
      config.projects.push({
        key: key.trim(),
        name: name.trim() || key.trim(),
        description: "",
        repoPath: repoPath.trim(),
        repoUrl: repoUrl.trim(),
        defaultBranch: "main",
        contextLinks: ["README.md", "AGENTS.md"],
        standards: config.defaults.standards,
        validationCommands: validation.trim() ? [validation.trim()] : [],
        safetyRules: config.defaults.safetyRules,
        reviewPolicy: config.defaults.reviewPolicy,
        trustLeadApprovals: false,
        integrationBranch: "",
      });
    }

    const configPath = await writeConfig(config);
    console.log(`\nWrote ${configPath}`);

    for (const rawProject of config.projects) {
      const project = projectFromConfig(rawProject, config.defaults);
      try {
        await addProject(project);
        console.log(`Registered project: ${project.name}`);
      } catch (error) {
        console.log(`Skipped project ${project.key}: ${error.message}`);
      }
    }

    const gh = await bestEffortCheck("gh", ["auth", "status"]);
    console.log(`GitHub CLI check: ${gh.ok ? "ok" : "not ready"}`);
    if (!gh.ok) console.log("Run `gh auth login` if you want GitHub CLI integration.");

    const ssh = await bestEffortCheck("ssh", ["-T", "git@github.com"]);
    const sshLooksOk = ssh.ok || ssh.output.includes("successfully authenticated");
    console.log(`GitHub SSH check: ${sshLooksOk ? "ok" : "not ready"}`);
    if (!sshLooksOk) console.log("Add a GitHub SSH key or use HTTPS/GitHub CLI auth.");
  } finally {
    rl.close();
  }
}

async function importConfig() {
  const config = await loadConfig();
  if (!config) throw new Error("No local StudioOps configuration found. Run `studioops setup` first.");
  let count = 0;
  for (const rawProject of config.projects || []) {
    const project = projectFromConfig(rawProject, config.defaults);
    await addProject(project);
    count += 1;
  }
  console.log(`Imported ${count} project(s).`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0] || "help";

  if (command === "help" || args.help) {
    console.log(`StudioOps

Commands:
  setup                         Create studioops.config.md interactively
  import-config                 Register projects from StudioOps configuration
  projects                      List projects
  tasks                         List tasks, optionally --project key and --status value
  show-task TASK_ID             Read-only inspection of one task and its current review subject
  adopt-candidate TASK_ID       Owner-authorized verified candidate adoption (--request-file FILE [--preview])
  adoption-status TASK_ID       Read-only adoption stateVersion/scope/intake inspection
  add-project --key --name      Add a project
  update-project PROJECT        Update project settings and Trust Leads policy
  adopt-default-standards PROJECT|--all
                                Add required standards without replaying historical work
                                --plan [--json] is read-only; --limit 1..50 --after PROJECT_ID resumes
  add-task --project --title    Add a task
  update-task TASK_ID           Update task status, branch, PR, or metadata
  status TASK_ID --status       Mutate task status (builder_review also requires --subject-sha FULL_SHA)
  resolve-worker-handoff TASK_ID --expected-state-version N --reason TEXT  Resolve an explicit worker block
  comment TASK_ID --body        Add a builder/reviewer comment
  architecture-complete TASK   Record the architecture decision and implementation task graph
  review TASK_ID --stage        Record approved, skipped, or changes_requested
  automation-tick               Advance ready, blocked, and review tasks
  automation-pause              Pause new builder and reviewer work
  automation-resume             Resume builder and reviewer work after verification
  circuit-reset                 Reset one verified task or project circuit using its expected generation
  budget-resume TASK_ID         Resume a preserved over-budget handoff after owner review
  supervisor                    Show next builder, reviewer, dependency, and owner actions
  dispatcher                    Create durable dispatch runs from supervisor actions
  runner                        Run queued builder/reviewer dispatches with Codex
  qa-integrate                  Assemble reviewed commits into immutable local QA candidates
  qa-recover-claim               Recover one exact QA claim whose local owner is absent
  qa-pass TASK_ID|--bundle BUNDLE_ID --candidate ID --manifest-digest DIGEST --integration-sha SHA --owner-qa-packet-digest DIGEST --body NOTES
                                Approve the exact immutable candidate tested in local QA
  qa-fail TASK_ID|--bundle BUNDLE_ID --candidate ID --manifest-digest DIGEST --integration-sha SHA --owner-qa-packet-digest DIGEST --body NOTES
                                Fail the exact immutable candidate and return its tasks for changes
  promote                       Create a release-candidate PR from an owner-approved candidate
  notifier                      Send local owner/failure notifications
  runtime-recover <operation-id> Reconcile the recorded runtime and service operation
  self-update                   Fast-forward StudioOps main and restart workers
  backup [--output PATH]        Create a transactionally consistent SQLite backup
  runs                          List dispatch runs
  run-prompt RUN_ID             Print the prompt snapshot for a dispatch run
  update-run RUN_ID             Update dispatch run status, thread ID, or notes
  prompt TASK_ID --role         Print builder, architect, reviewer, QA, or release-manager prompt
  qa-list [--json]              List QA tasks/bundles, hosted states and exact decision coordinates
  hosted-qa policy|collect|decide|revoke|verify|status --project ID --candidate ID [--file SIGNED_JSON]
                               Inspect or collect authenticated hosted release authority

Task fields:
  --story                       User story, such as "As a customer..."
  --expected                    Expected outcome or feature behavior
  --criteria                    Acceptance criteria, comma or newline separated
  --affected-surfaces           User-facing or operational surfaces affected, comma or newline separated
  --validation-plan             Required validation evidence, comma or newline separated
  --risk-classification         Delivery risk classification
  --attachment                  Image, screenshot, mockup, URL, or reference path
  --delivery-mode               functional, prototype, or visual-only
  --architecture-required       Route this task through systems architecture before builders
  --architecture-approved       Stage a --parent child for atomic approval when parent architecture completes
  --lane                        Work lane: backend, frontend, design, devops, product
  --labels                      Task policy labels, comma or newline separated
  --work-area                   Expected file/work areas, comma or newline separated
  --branch                      Associated feature branch
  --pr-url                      Associated pull request URL
  --standards                   Project standards, comma or newline separated
  --trust-leads                 Route lead-approved work to QA integration and review
  --trust-lead-approvals        Alias for --trust-leads
  --no-trust-leads              Disable Trust Leads for a project
  --integration-branch          Non-production branch used for QA integration bundles
  --max-active-runs             Project WIP guard for concurrent builder/reviewer runs
  --max-runs-per-window         Deprecated inert compatibility input; completed-run windows no longer throttle work
  --run-window-minutes          Compatibility window used for duplicate-stage detection and deprecation evidence
  --subject-sha                 Exact full source SHA submitted for the current review cycle
  --tree-sha                    Exact candidate tree SHA for fast-lane review intake
  --base-sha                    Exact protected-base SHA for fast-lane review intake
  --impact-files                Comma-separated changed paths for deterministic impact routing
  --impact                      Comma-separated explicit impact classifications
  --partial-tasks               Explicit subset for an authorized partial QA candidate
  --partial-actor-id            Non-sensitive actor ID authorizing a partial candidate
  --partial-reason-code         Bounded reason code for excluding tasks
  --workflow-mode               Project workflow: auto, local, or github
  --parent                      Parent epic/task ID
  --depends-on                  Dependency task IDs, comma or newline separated

Automation:
  studioops automation-tick --project sample-app --limit 10
  studioops automation-pause --reason "Incident investigation"
  studioops automation-resume --reason "Database and workers verified"
  studioops circuit-reset --task task_101 --expected-opened-at 2026-01-01T00:00:00.000Z --reason "Credentials verified"
  studioops budget-resume task_101 --expected-run-id run_55 --reason "Preserved handoff verified"
  studioops status task_1 --status builder_review --subject-sha SHA --tree-sha TREE --base-sha BASE --branch feature/x --impact-files src/x.js
  studioops supervisor --json
  studioops dispatcher --plan
  studioops runner --plan
  studioops runner --provider codex-sdk
  studioops qa-integrate --plan
  studioops qa-integrate --project app --partial-tasks task_1 --partial-actor-id release-owner --partial-reason-code independent_repair
  studioops promote --plan
  studioops notifier --plan
  studioops self-update --plan
  studioops runs --status queued
  studioops review task_1 --stage backend --outcome approved --body "Reviewed API and migrations."
  studioops qa-list --json
  studioops qa-pass task_1 --candidate candidate_ID --manifest-digest sha256:DIGEST --integration-sha FULL_SHA --owner-qa-packet-digest sha256:PACKET_DIGEST --body "Looks good locally."
  studioops qa-fail --bundle qa_bundle_ID --candidate candidate_ID --manifest-digest sha256:DIGEST --integration-sha FULL_SHA --owner-qa-packet-digest sha256:PACKET_DIGEST --body "The bundle needs changes."
`);
    return;
  }

  if (command === "setup") {
    await setup();
    return;
  }

  if (command === "import-config") {
    await importConfig();
    return;
  }

  if (command === "backup") {
    const outputPath = await backupStateDatabase(args.output || args.path || "");
    console.log(`StudioOps backup created: ${outputPath}`);
    return;
  }

  if (command === "projects") {
    const state = await readState();
    printTable(state.projects.map((project) => ({
      id: project.id,
      key: project.key,
      name: project.name,
      workflowMode: project.workflowMode || "auto",
      repo: project.repoPath || project.repoUrl,
      trustLeads: project.reviewPolicy?.trustLeadApprovals ? "yes" : "no",
      integrationBranch: project.reviewPolicy?.integrationBranch || "",
    })), ["id", "key", "name", "workflowMode", "repo", "trustLeads", "integrationBranch"]);
    return;
  }

  if (command === "hosted-qa") {
    const result = await runHostedQaCommand({ action: args._[1], projectId: args.project,
      candidateId: args.candidate, file: args.file });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === "qa-list") {
    const state = await readState();
    const projectFilter = args.project
      ? state.projects.find((project) => project.id === args.project || project.key === args.project)
      : null;
    if (args.project && !projectFilter) throw new Error(`Unknown project: ${args.project}`);
    const reviewList = buildQaReviewList(state, { projectId: projectFilter?.id || "" });
    const tasks = reviewList.tasks.map(({ task, ...authority }) => ({ ...task, ...authority }));
    const bundles = reviewList.bundles.map(({ bundle, ...authority }) => ({ ...bundle, ...authority }));
    if (args.json) {
      console.log(JSON.stringify({ project: projectFilter || null, tasks, bundles }, null, 2));
      return;
    }
    const taskRows = tasks.map((task) => {
      const project = state.projects.find((item) => item.id === task.projectId);
      const integrationBranch = task.integrationBranch || integrationBranchName(project);
      const integrationLink = task.integrationBranchUrl || branchWebUrl(project, integrationBranch);
      return {
        kind: "task",
        id: task.id,
        project: project?.key || task.projectId,
        actionable: task.actionable ? "yes" : "no",
        hostedQa: task.hostedQa.status,
        hostedOrigin: task.hostedQa.origin,
        decisionSelector: task.decisionSelector
          ? `${task.decisionSelector.kind}:${task.decisionSelector.id}`
          : "",
        qaBundleId: task.qaBundleId,
        candidateId: task.candidateId,
        manifestDigest: task.manifestDigest,
        integrationSha: task.integrationSha,
        ownerQaPacketDigest: task.ownerQaPacketDigest,
        integrationBranch,
        integrationLink,
        branch: task.branchName || "",
        pr: task.prUrl || "",
        title: task.title,
      };
    });
    const bundleRows = bundles.map((bundle) => {
      const project = state.projects.find((item) => item.id === bundle.projectId);
      return {
        kind: "bundle",
        id: bundle.id,
        project: project?.key || bundle.projectId,
        actionable: "yes",
        decisionSelector: `bundle:${bundle.id}`,
        qaBundleId: bundle.id,
        candidateId: bundle.candidateId,
        manifestDigest: bundle.manifestDigest,
        integrationSha: bundle.integrationSha,
        ownerQaPacketDigest: bundle.ownerQaPacketDigest,
        integrationBranch: bundle.integrationBranch || "",
        integrationLink: bundle.integrationBranchUrl || branchWebUrl(project, bundle.integrationBranch || ""),
        branch: "",
        pr: "",
        title: `${(bundle.tasks || []).length} task(s)`,
      };
    });
    printTable([...taskRows, ...bundleRows], [
      "kind",
      "id",
      "project",
      "actionable",
      "hostedQa",
      "hostedOrigin",
      "decisionSelector",
      "qaBundleId",
      "candidateId",
      "manifestDigest",
      "integrationSha",
      "ownerQaPacketDigest",
      "integrationBranch",
      "integrationLink",
      "branch",
      "pr",
      "title",
    ]);
    return;
  }

  if (command === "qa-pass" || command === "qa-fail") {
    const taskId = args._[1] || args.task || args["task-id"];
    const hasBundleSelector = Object.prototype.hasOwnProperty.call(args, "bundle");
    const bundleId = typeof args.bundle === "string" ? args.bundle.trim() : "";
    if (hasBundleSelector && !bundleId) throw new Error("--bundle requires an exact QA bundle ID.");
    if (taskId && bundleId) throw new Error("Choose exactly one QA decision selector: TASK_ID or --bundle BUNDLE_ID.");
    if (!taskId && !bundleId) {
      throw new Error(`Usage: ${command} TASK_ID|--bundle BUNDLE_ID --candidate ID --manifest-digest DIGEST --integration-sha SHA --owner-qa-packet-digest DIGEST --body NOTES`);
    }
    const input = {
      outcome: command === "qa-pass" ? "passed" : "failed",
      body: args.body || args.notes || "",
      author: args.author || "Owner QA",
      candidateId: args.candidate || args["candidate-id"],
      manifestDigest: args.digest || args["manifest-digest"],
      integrationSha: args["integration-sha"] || args.sha,
      ownerQaPacketDigest: args["owner-qa-packet-digest"] || args["packet-digest"],
    };
    const result = bundleId
      ? await recordQaBundleDecision(bundleId, input)
      : await recordQaDecision(taskId, input);
    console.log(`${result.candidate.id}: QA ${result.outcome || result.candidate.qaDecision.outcome}. Status now ${result.candidate.status}.`);
    return;
  }

  if (command === "tasks") {
    const state = await readState();
    const projectFilter = args.project
      ? state.projects.find((project) => project.id === args.project || project.key === args.project)
      : null;
    if (args.project && !projectFilter) throw new Error(`Unknown project: ${args.project}`);
    const tasks = state.tasks
      .filter((task) => !projectFilter || task.projectId === projectFilter.id)
      .filter((task) => !args.status || task.status === args.status);
    printTable(tasks.map((task) => {
      const project = state.projects.find((item) => item.id === task.projectId);
      return {
        id: task.id,
        project: project?.key || task.projectId,
        status: task.status,
        owner: task.assignedAgentRole || (task.status === "user_review" ? "owner" : ""),
        cycle: task.reviewCycle || 0,
        type: task.type,
        priority: task.priority,
        parent: task.parentTaskId || "",
        title: task.title,
      };
    }), ["id", "project", "status", "owner", "cycle", "type", "priority", "parent", "title"]);
    return;
  }

  if (command === "show-task") {
    const taskId = args._[1];
    if (!taskId) throw new Error("Usage: show-task TASK_ID [--json] (read-only task inspection)");
    const state = await readStateReadOnly();
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    const project = state.projects.find((item) => item.id === task.projectId);
    const inspection = {
      id: task.id,
      title: task.title,
      project: project?.key || task.projectId,
      status: task.status,
      assignedRole: task.assignedAgentRole || "",
      reviewCycle: task.reviewCycle || 0,
      reviewSubjectSha: task.reviewSubjectSha || "",
      reviewSubjectCycle: task.reviewSubjectCycle || 0,
      branchName: task.branchName || "",
      prUrl: task.prUrl || "",
      updatedAt: task.updatedAt || "",
    };
    if (args.json) console.log(JSON.stringify(inspection, null, 2));
    else printTable([inspection], ["id", "project", "status", "assignedRole", "reviewCycle", "reviewSubjectSha", "branchName", "prUrl", "updatedAt"]);
    return;
  }

  if (command === "adoption-status") {
    const taskId = args._[1];
    const state = await readStateReadOnly();
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error("adoption_task_unknown");
    console.log(JSON.stringify({ taskId, stateVersion: task.stateVersion, status: task.status,
      scope: task.impactScopePlan || task.impactPlan || null, intake: task.operatorIntake || null,
      unresolvedDependencies: (task.dependsOnTaskIds || []).filter((id) => !state.tasks.some((item) => item.id === id && ["done", "closed", "merged", "deployed"].includes(item.status))) }, null, 2));
    return;
  }

  if (command === "adopt-candidate") {
    if (Object.keys(args).some((key) => !["_", "request-file", "preview"].includes(key)) || args._.length !== 2) throw new Error("adoption_cli_arguments_invalid");
    const taskId = args._[1];
    const requestFile = args["request-file"];
    if (!taskId || typeof requestFile !== "string") throw new Error("Usage: adopt-candidate TASK_ID --request-file FILE [--preview]");
    const file = await open(requestFile, "r");
    let request;
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.size > 65_536) throw new Error("adoption_request_too_large");
      // A bounded read also handles a request file growing after stat.
      const bytes = Buffer.alloc(65_537);
      const read = await file.read(bytes, 0, bytes.length, 0);
      if (read.bytesRead > 65_536) throw new Error("adoption_request_too_large");
      request = JSON.parse(bytes.subarray(0, read.bytesRead).toString("utf8"));
    } finally { await file.close(); }
    const authority = {
      assertNoConflicts(state, task, files, ids) {
        const project = state.projects.find((item) => item.id === task.projectId);
        const profile = { ...laneProfile(task, { role: "builder", fileScope: files, fileScopeExplicit: true }),
          ...repositoryConflictIdentity(project), projectId: project.id };
        const conflictTaskIds = state.tasks.filter((other) => {
          if (other.id === task.id) return false;
          const otherProject = state.projects.find((item) => item.id === other.projectId);
          if (!otherProject) return true;
          return laneProfilesConflict(profile, { ...laneProfile(other, { role: "builder" }),
            ...repositoryConflictIdentity(otherProject), projectId: otherProject.id });
        }).map((item) => item.id);
        for (const run of state.runs || []) {
          if (!["queued", "running"].includes(run.status)) continue;
          if (ids.includes(run.taskId)) throw new Error("adoption_active_run");
          const other = state.tasks.find((item) => item.id === run.taskId);
          const otherProject = state.projects.find((item) => item.id === (other?.projectId || run.projectId));
          if (!otherProject || !other) throw new Error("adoption_conflict_unknown");
          const otherProfile = { ...laneProfile(other, { role: run.role || "builder" }),
            ...repositoryConflictIdentity(otherProject), projectId: otherProject.id };
          if (laneProfilesConflict(profile, otherProfile)) throw new Error("adoption_repository_conflict");
        }
        return conflictTaskIds;
      },
      async confirm(preview) {
        if (process.env.MISSION_CONTROL_RUN_ID || process.env.MISSION_CONTROL_RUNNER_PATH || !input.isTTY || !output.isTTY) throw new Error("adoption_interactive_owner_required");
        const tty = await open("/dev/tty", "r+");
        try {
          const ttyMetadata = await tty.stat();
          if (!ttyMetadata.isCharacterDevice()) throw new Error("adoption_controlling_terminal_required");
          const owner = os.userInfo();
          const databaseOwner = await stat((await import("./state-database.js")).DATABASE_FILE);
          if (databaseOwner.uid !== owner.uid || owner.uid !== process.geteuid()) throw new Error("adoption_os_owner_mismatch");
          const terminal = readline.createInterface({ input, output });
          try {
            console.log(JSON.stringify(preview, null, 2));
            const expected = `ADOPT ${preview.requestDigest}`;
            const answer = await terminal.question(`Confirm this exact local candidate by typing ${expected}: `);
            if (answer !== expected) throw new Error("adoption_confirmation_cancelled");
          } finally { terminal.close(); }
          return `local-os:${owner.uid}:${owner.username}`;
        } finally { await tty.close(); }
      },
    };
    const result = await adoptOperatorCandidate(taskId, request, authority, { preview: args.preview === true });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "runs") {
    const state = await readState();
    const projectFilter = args.project
      ? state.projects.find((project) => project.id === args.project || project.key === args.project)
      : null;
    if (args.project && !projectFilter) throw new Error(`Unknown project: ${args.project}`);
    const runs = (state.runs || [])
      .filter((run) => !projectFilter || run.projectId === projectFilter.id)
      .filter((run) => !args.status || run.status === args.status);
    printTable(runs.map((run) => {
      const task = state.tasks.find((item) => item.id === run.taskId);
      const project = state.projects.find((item) => item.id === run.projectId);
      return {
        id: run.id,
        project: project?.key || run.projectId,
        task: run.taskId,
        status: run.status,
        role: run.role,
        action: run.actionType,
        model: run.model || "",
        effort: run.modelReasoningEffort || "",
        attempt: run.attempt ? `${run.attempt}/${run.maxAttempts || "?"}` : "",
        thread: run.threadId || "",
        title: task?.title || "",
      };
    }), ["id", "project", "task", "status", "role", "action", "model", "effort", "attempt", "thread", "title"]);
    return;
  }

  if (command === "run-prompt") {
    const state = await readState();
    const runId = args._[1];
    const run = (state.runs || []).find((item) => item.id === runId);
    if (!run) throw new Error(`Unknown run: ${runId}`);
    console.log(run.prompt || "");
    return;
  }

  if (command === "add-project") {
    const trustLeadApprovals = args["no-trust-leads"]
      ? false
      : args["trust-lead-approvals"] || args.trustLeadApprovals || args["trust-leads"];
    const integrationBranch = args["integration-branch"] || args.integrationBranch || "";
    const project = await addProject({
      key: args.key,
      name: args.name,
      description: args.description,
      repoPath: expandHome(args["repo-path"] || ""),
      repoUrl: args["repo-url"],
      workflowMode: args["workflow-mode"] || "auto",
      defaultBranch: args["default-branch"] || "main",
      validationCommands: args.validation,
      contextLinks: args.context,
      standards: args.standards,
      safetyRules: args.safety,
      wipPolicy: {
        ...(Object.prototype.hasOwnProperty.call(args, "max-active-runs") ? { maxActiveRuns: args["max-active-runs"] } : {}),
        ...(Object.prototype.hasOwnProperty.call(args, "max-runs-per-window") ? { maxRunsPerWindow: args["max-runs-per-window"] } : {}),
        ...(Object.prototype.hasOwnProperty.call(args, "run-window-minutes") ? { runWindowMinutes: args["run-window-minutes"] } : {}),
      },
      reviewPolicy: {
        trustLeadApprovals,
        integrationBranch,
      },
      trustLeadApprovals,
      integrationBranch,
    });
    console.log(`Added project ${project.id}: ${project.name}`);
    return;
  }

  if (command === "update-project") {
    const projectId = args._[1] || args.project;
    const patch = {};
    if (Object.prototype.hasOwnProperty.call(args, "name")) patch.name = args.name;
    if (Object.prototype.hasOwnProperty.call(args, "description")) patch.description = args.description;
    if (Object.prototype.hasOwnProperty.call(args, "repo-path")) patch.repoPath = expandHome(args["repo-path"] || "");
    if (Object.prototype.hasOwnProperty.call(args, "repo-url")) patch.repoUrl = args["repo-url"];
    if (Object.prototype.hasOwnProperty.call(args, "workflow-mode")) patch.workflowMode = args["workflow-mode"];
    if (Object.prototype.hasOwnProperty.call(args, "default-branch")) patch.defaultBranch = args["default-branch"];
    if (Object.prototype.hasOwnProperty.call(args, "validation")) patch.validationCommands = args.validation;
    if (Object.prototype.hasOwnProperty.call(args, "context")) patch.contextLinks = args.context;
    if (Object.prototype.hasOwnProperty.call(args, "standards")) patch.standards = args.standards;
    if (Object.prototype.hasOwnProperty.call(args, "safety")) patch.safetyRules = args.safety;
    if (
      Object.prototype.hasOwnProperty.call(args, "max-active-runs")
      || Object.prototype.hasOwnProperty.call(args, "max-runs-per-window")
      || Object.prototype.hasOwnProperty.call(args, "run-window-minutes")
    ) {
      patch.wipPolicy = {
        ...(Object.prototype.hasOwnProperty.call(args, "max-active-runs") ? { maxActiveRuns: args["max-active-runs"] } : {}),
        ...(Object.prototype.hasOwnProperty.call(args, "max-runs-per-window") ? { maxRunsPerWindow: args["max-runs-per-window"] } : {}),
        ...(Object.prototype.hasOwnProperty.call(args, "run-window-minutes") ? { runWindowMinutes: args["run-window-minutes"] } : {}),
      };
    }
    const reviewPolicy = {};
    if (Object.prototype.hasOwnProperty.call(args, "trust-leads")) reviewPolicy.trustLeadApprovals = true;
    if (Object.prototype.hasOwnProperty.call(args, "trust-lead-approvals")) reviewPolicy.trustLeadApprovals = args["trust-lead-approvals"];
    if (Object.prototype.hasOwnProperty.call(args, "no-trust-leads")) reviewPolicy.trustLeadApprovals = false;
    if (Object.prototype.hasOwnProperty.call(args, "qa-reviewer-role")) reviewPolicy.qaReviewerRole = args["qa-reviewer-role"];
    if (Object.prototype.hasOwnProperty.call(args, "integration-branch")) reviewPolicy.integrationBranch = args["integration-branch"];
    if (Object.keys(reviewPolicy).length) patch.reviewPolicy = reviewPolicy;
    if (
      Object.prototype.hasOwnProperty.call(args, "local-qa-preview")
      || Object.prototype.hasOwnProperty.call(args, "no-local-qa-preview")
      || Object.prototype.hasOwnProperty.call(args, "local-qa-preview-checkout")
      || Object.prototype.hasOwnProperty.call(args, "local-qa-preview-branch")
      || Object.prototype.hasOwnProperty.call(args, "local-qa-preview-stash-dirty")
      || Object.prototype.hasOwnProperty.call(args, "local-qa-preview-create")
      || Object.prototype.hasOwnProperty.call(args, "local-qa-preview-post-update")
      || Object.prototype.hasOwnProperty.call(args, "local-qa-preview-restart-agent")
    ) {
      patch.localQaPreview = args["no-local-qa-preview"] ? null : {
        enabled: booleanOption(args["local-qa-preview"], true),
        checkoutPath: expandHome(args["local-qa-preview-checkout"] || ""),
        branch: args["local-qa-preview-branch"] || args["integration-branch"] || "",
        stashDirty: booleanOption(args["local-qa-preview-stash-dirty"], false),
        createIfMissing: booleanOption(args["local-qa-preview-create"], false),
        postUpdateCommands: normalizeList(args["local-qa-preview-post-update"]),
        restartLaunchAgents: normalizeList(args["local-qa-preview-restart-agent"]),
      };
    }
    const project = await updateProject(projectId, patch);
    console.log(`Updated project ${project.id}: ${project.name}`);
    return;
  }

  if (command === "adopt-default-standards") {
    const state = await readStateReadOnly();
    const target = args._[1] || args.project;
    if (!args.all && !state.projects.some((project) => [project.id, project.key].includes(target))) {
      throw new Error(`Unknown project: ${target || "(missing)"}`);
    }
    const plan = planHostedRcAdoption(state.projects, {
      project: args.all ? "" : target, limit: args.limit === undefined ? 50 : Number(args.limit), after: args.after || "",
    });
    if (args.plan) {
      console.log(args.json ? JSON.stringify(plan, null, 2) : formatHostedRcAdoptionPlan(plan));
      return;
    }
    const results = [];
    for (const item of plan.items) {
      const result = await adoptDefaultProjectStandards(item.projectId);
      results.push({ projectId: item.projectId, changed: result.changed, added: result.added });
    }
    console.log(args.json ? JSON.stringify({ results, nextAfter: plan.nextAfter }, null, 2)
      : `${formatHostedRcAdoptionPlan(plan)}\nAdopted standards for ${results.filter((item) => item.changed).length} project(s); historical work preserved.`);
    return;
  }

  if (command === "add-task") {
    const task = await addTask({
      project: args.project,
      title: args.title,
      description: args.description,
      status: args.status,
      priority: args.priority,
      type: args.type,
      area: args.area,
      lane: args.lane,
      labels: args.labels || args.label,
      workAreas: args["work-area"] || args["work-areas"],
      parentTaskId: args.parent || args["parent-task-id"] || args.epic,
      dependsOnTaskIds: args["depends-on"] || args.dependencies,
      userStory: args.story || args["user-story"],
      expectedOutcome: args.expected || args["expected-outcome"],
      affectedSurfaces: args["affected-surfaces"] || args.surfaces,
      validationPlan: args["validation-plan"] || args.validation,
      riskClassification: args["risk-classification"] || args.risk,
      attachments: args.attachment || args.attachments,
      acceptanceCriteria: args.criteria,
      deliveryMode: args["delivery-mode"],
      ...(Object.prototype.hasOwnProperty.call(args, "architecture-required")
        ? { architectureRequired: booleanOption(args["architecture-required"], true) }
        : Object.prototype.hasOwnProperty.call(args, "no-architecture-required")
          ? { architectureRequired: false }
          : {}),
      ...(Object.prototype.hasOwnProperty.call(args, "architecture-approved")
        ? { architectureApproved: booleanOption(args["architecture-approved"], true) }
        : {}),
      architectureParentTaskId: args["architecture-parent"] || "",
      privacyNotes: args.privacy,
      securityNotes: args.security,
      branchName: args.branch || args["branch-name"],
      prUrl: args.pr || args["pr-url"],
    });
    console.log(`Added task ${task.id}: ${task.title}`);
    return;
  }

  if (command === "update-task") {
    const taskId = args._[1];
    const patch = {};
    if (Object.prototype.hasOwnProperty.call(args, "status")) patch.status = args.status;
    if (Object.prototype.hasOwnProperty.call(args, "branch")) patch.branchName = args.branch;
    if (Object.prototype.hasOwnProperty.call(args, "branch-name")) patch.branchName = args["branch-name"];
    if (Object.prototype.hasOwnProperty.call(args, "pr")) patch.prUrl = args.pr;
    if (Object.prototype.hasOwnProperty.call(args, "pr-url")) patch.prUrl = args["pr-url"];
    if (Object.prototype.hasOwnProperty.call(args, "subject-sha")) patch.subjectSha = args["subject-sha"];
    if (Object.prototype.hasOwnProperty.call(args, "sha")) patch.subjectSha = args.sha;
    const candidateIdentity = {};
    if (Object.prototype.hasOwnProperty.call(args, "tree-sha")) candidateIdentity.treeSha = args["tree-sha"];
    if (Object.prototype.hasOwnProperty.call(args, "base-sha")) candidateIdentity.baseSha = args["base-sha"];
    if (Object.keys(candidateIdentity).length) patch.candidateIdentity = candidateIdentity;
    if (
      Object.prototype.hasOwnProperty.call(args, "impact-files")
      || Object.prototype.hasOwnProperty.call(args, "impact")
    ) {
      patch.impactEvidence = {
        changedFiles: normalizeList(args["impact-files"]),
        impact: normalizeList(args.impact),
      };
    }
    if (Object.prototype.hasOwnProperty.call(args, "description")) patch.description = args.description;
    if (Object.prototype.hasOwnProperty.call(args, "type")) patch.type = args.type;
    if (Object.prototype.hasOwnProperty.call(args, "lane")) patch.lane = args.lane;
    if (Object.prototype.hasOwnProperty.call(args, "labels")) patch.labels = args.labels;
    if (Object.prototype.hasOwnProperty.call(args, "label")) patch.labels = args.label;
    if (Object.prototype.hasOwnProperty.call(args, "work-area")) patch.workAreas = args["work-area"];
    if (Object.prototype.hasOwnProperty.call(args, "work-areas")) patch.workAreas = args["work-areas"];
    if (["remap-reason", "remap-work-areas", "remap-plan-digest", "remap-sha"].some((key) => Object.prototype.hasOwnProperty.call(args, key))) {
      patch.impactRemap = {
        reason: args["remap-reason"], workAreas: normalizeList(args["remap-work-areas"]),
        expectedPlanDigest: args["remap-plan-digest"], commitSha: args["remap-sha"],
      };
    }
    if (Object.prototype.hasOwnProperty.call(args, "priority")) patch.priority = args.priority;
    if (Object.prototype.hasOwnProperty.call(args, "parent")) patch.parentTaskId = args.parent;
    if (Object.prototype.hasOwnProperty.call(args, "parent-task-id")) patch.parentTaskId = args["parent-task-id"];
    if (Object.prototype.hasOwnProperty.call(args, "depends-on")) patch.dependsOnTaskIds = args["depends-on"];
    if (Object.prototype.hasOwnProperty.call(args, "dependencies")) patch.dependsOnTaskIds = args.dependencies;
    if (Object.prototype.hasOwnProperty.call(args, "story")) patch.userStory = args.story;
    if (Object.prototype.hasOwnProperty.call(args, "expected")) patch.expectedOutcome = args.expected;
    if (Object.prototype.hasOwnProperty.call(args, "affected-surfaces")) patch.affectedSurfaces = args["affected-surfaces"];
    if (Object.prototype.hasOwnProperty.call(args, "surfaces")) patch.affectedSurfaces = args.surfaces;
    if (Object.prototype.hasOwnProperty.call(args, "validation-plan")) patch.validationPlan = args["validation-plan"];
    if (Object.prototype.hasOwnProperty.call(args, "validation")) patch.validationPlan = args.validation;
    if (Object.prototype.hasOwnProperty.call(args, "risk-classification")) patch.riskClassification = args["risk-classification"];
    if (Object.prototype.hasOwnProperty.call(args, "risk")) patch.riskClassification = args.risk;
    if (Object.prototype.hasOwnProperty.call(args, "privacy")) patch.privacyNotes = args.privacy;
    if (Object.prototype.hasOwnProperty.call(args, "security")) patch.securityNotes = args.security;
    if (Object.prototype.hasOwnProperty.call(args, "criteria")) patch.acceptanceCriteria = args.criteria;
    if (Object.prototype.hasOwnProperty.call(args, "attachment")) patch.attachments = args.attachment;
    if (Object.prototype.hasOwnProperty.call(args, "delivery-mode")) patch.deliveryMode = args["delivery-mode"];
    if (Object.prototype.hasOwnProperty.call(args, "architecture-required")) {
      patch.architectureRequired = booleanOption(args["architecture-required"], true);
    }
    if (Object.prototype.hasOwnProperty.call(args, "no-architecture-required")) patch.architectureRequired = false;
    if (Object.prototype.hasOwnProperty.call(args, "architecture-approved")) {
      patch.architectureApproved = booleanOption(args["architecture-approved"], true);
    }
    if (Object.prototype.hasOwnProperty.call(args, "architecture-parent")) {
      patch.architectureParentTaskId = args["architecture-parent"];
    }
    const task = await updateTask(taskId, patch);
    console.log(`Updated ${task.id}: ${task.title}`);
    return;
  }

  if (command === "resolve-worker-handoff") {
    const taskId = args._[1];
    const version = Number(args["expected-state-version"]);
    if (!taskId || !Number.isSafeInteger(version) || version < 1 || typeof args.reason !== "string") {
      throw new Error("Usage: resolve-worker-handoff TASK_ID --expected-state-version N --reason VERIFIED_REASON");
    }
    const task = await resolveWorkerHandoff(taskId, { expectedStateVersion: version, reason: args.reason });
    console.log(`Resolved the handoff for ${task.id}; the task remains blocked until explicitly resumed.`);
    return;
  }

  if (command === "status") {
    const taskId = args._[1];
    if (!taskId || !Object.prototype.hasOwnProperty.call(args, "status") || typeof args.status !== "string" || !args.status.trim()) {
      throw new Error("Usage: status TASK_ID --status CANONICAL_STATUS (status is a mutation; use show-task TASK_ID for read-only inspection)");
    }
    const patch = { status: args.status };
    if (args.status.trim() === "builder_review") {
      const subjectSha = args["subject-sha"] ?? args.sha;
      if (typeof subjectSha !== "string" || !subjectSha.trim()) {
        throw new Error("Usage: status TASK_ID --status builder_review --subject-sha FULL_SHA (the exact full head SHA is required for reviewer intake)");
      }
      patch.subjectSha = subjectSha;
      if (Object.prototype.hasOwnProperty.call(args, "branch")) patch.branchName = args.branch;
      if (Object.prototype.hasOwnProperty.call(args, "branch-name")) patch.branchName = args["branch-name"];
      if (Object.prototype.hasOwnProperty.call(args, "pr")) patch.prUrl = args.pr;
      if (Object.prototype.hasOwnProperty.call(args, "pr-url")) patch.prUrl = args["pr-url"];
      const candidateIdentity = {};
      if (Object.prototype.hasOwnProperty.call(args, "tree-sha")) candidateIdentity.treeSha = args["tree-sha"];
      if (Object.prototype.hasOwnProperty.call(args, "base-sha")) candidateIdentity.baseSha = args["base-sha"];
      if (Object.keys(candidateIdentity).length) patch.candidateIdentity = candidateIdentity;
      if (
        Object.prototype.hasOwnProperty.call(args, "impact-files")
        || Object.prototype.hasOwnProperty.call(args, "impact")
      ) {
        patch.impactEvidence = {
          changedFiles: normalizeList(args["impact-files"]),
          impact: normalizeList(args.impact),
        };
      }
    }
    const task = await updateTask(taskId, patch);
    console.log(`${task.id} -> ${task.status}`);
    return;
  }

  if (command === "budget-resume") {
    const taskId = args._[1];
    if (!taskId || !String(args["expected-run-id"] || "").trim()) {
      throw new Error("Usage: budget-resume TASK_ID --expected-run-id RUN_ID --reason VERIFIED_REASON");
    }
    const task = await resumeBudgetPause({
      task: taskId,
      expectedRunId: args["expected-run-id"],
      reason: args.reason,
      author: args.author,
    });
    console.log(`Budget continuation resumed for ${task.id}: ${task.status}`);
    return;
  }

  if (command === "comment") {
    const taskId = args._[1];
    const comment = await addComment(taskId, args.body, args.author || "Codex Builder");
    console.log(`Added comment ${comment.id} to ${taskId}`);
    return;
  }

  if (command === "architecture-complete") {
    const taskId = args._[1];
    const task = await completeArchitecture(taskId, {
      body: args.body || args.summary,
      taskIds: args["task-ids"] || args.tasks,
      author: args.author,
    });
    console.log(`Architecture completed for ${task.id}: ${task.status}`);
    return;
  }

  if (command === "review") {
    const taskId = args._[1];
    const result = await recordReview(taskId, {
      stage: args.stage || args.role,
      outcome: args.outcome,
      body: args.body,
      author: args.author,
      subjectSha: args["subject-sha"] || args.sha,
      candidateCycle: args["candidate-cycle"] || args.cycle,
    });
    console.log(`Recorded review ${result.review.id}: ${result.review.stageKey} -> ${result.review.outcome}`);
    for (const action of result.actions || []) console.log(`- ${action}`);
    return;
  }

  if (command === "automation-tick" || command === "tick") {
    const result = await automationTick({
      project: args.project,
      limit: args.limit,
    });
    if (!result.actions.length) {
      console.log("No automation actions.");
      return;
    }
    for (const action of result.actions) console.log(`- ${action}`);
    return;
  }

  if (command === "automation-pause") {
    const pause = await setOperatorPause({
      reason: args.reason,
      author: args.author,
    });
    console.log(`StudioOps automation paused: ${pause.reason}`);
    return;
  }

  if (command === "automation-resume") {
    const pause = await resumeOperatorAutomation({
      reason: args.reason,
      author: args.author,
    });
    console.log(`StudioOps automation resumed: ${pause.resumeReason}`);
    return;
  }

  if (command === "circuit-reset") {
    const target = await resetAutomationCircuit({
      task: args.task,
      project: args.project,
      reason: args.reason,
      author: args.author,
      expectedOpenedAt: args["expected-opened-at"],
    });
    console.log(`Reset automation circuit for ${target.id}.`);
    return;
  }

  if (command === "dispatcher" || command === "dispatch") {
    const state = await readState();
    const config = await loadConfig();
    const dispatcherDefaults = {
      ...(config?.defaults?.supervisor || {}),
      ...(config?.defaults?.dispatcher || {}),
      ...(config?.supervisor || {}),
      ...(config?.dispatcher || {}),
    };
    const effectiveCapacity = effectiveAutomationCapacity(config || {});
    const supervisor = createSupervisorReport(state, {
      baseUrl: args["base-url"] || "http://127.0.0.1:4317",
      intervalSeconds: args.interval || args["interval-seconds"] || 10,
    });
    const options = {
      project: args.project || args.projects,
      dryRun: args["dry-run"] || args.dryRun,
      provider: resolveDispatcherProvider({
        requestedProvider: args.provider,
        dispatcherProvider: dispatcherDefaults.provider,
        runnerProvider: config?.runner?.provider || config?.defaults?.runner?.provider,
      }),
      failureProvider: args["failure-provider"]
        || config?.runner?.provider
        || config?.defaults?.runner?.provider
        || "codex-cli",
      maxDispatchesPerSweep: args.limit || args["max-dispatches"] || dispatcherDefaults.maxDispatchesPerSweep,
      builderConcurrency: args["builder-concurrency"] || effectiveCapacity.builderConcurrency,
      architectConcurrency: args["architect-concurrency"] || dispatcherDefaults.architectConcurrency,
      reviewerConcurrency: args["reviewer-concurrency"] || effectiveCapacity.reviewerConcurrency,
      ownerConcurrency: args["owner-concurrency"] || dispatcherDefaults.ownerConcurrency,
      executionPolicy: {
        ...(config?.defaults?.executionPolicy || {}),
        ...(config?.executionPolicy || {}),
      },
      creditPolicy: {
        ...(config?.defaults?.creditPolicy || {}),
        ...(config?.creditPolicy || {}),
      },
      globalRunAdmission: {
        ...(config?.defaults?.globalRunAdmission || {}),
        ...(config?.globalRunAdmission || {}),
      },
    };
    options.creditSnapshot = await getCodexCreditSnapshot(options.creditPolicy);
    if (args.plan) {
      const report = await dispatchSupervisorActions(supervisor.actions, {
        ...options,
        state,
        dryRun: true,
        loadFailureIncidents: true,
      });
      if (args.json) console.log(JSON.stringify(report, null, 2));
      else console.log(formatDispatchReport(report));
      return;
    }
    const report = await dispatchSupervisorActions(supervisor.actions, options);
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatDispatchReport(report));
    return;
  }

  if (command === "runner" || command === "run") {
    const config = await loadConfig();
    const runnerDefaults = {
      ...(config?.defaults?.runner || {}),
      ...(config?.runner || {}),
    };
    const effectiveCapacity = effectiveAutomationCapacity(config || {});
    const options = {
      project: args.project || args.projects,
      limit: args.limit || args["max-runs"] || effectiveCapacity.runnerLimit,
      provider: args.provider || process.env.MISSION_CONTROL_RUNNER_PROVIDER || runnerDefaults.provider,
      codexBin: args["codex-bin"],
      model: args.model || process.env.MISSION_CONTROL_RUNNER_MODEL || runnerDefaults.model || "gpt-5.6-sol",
      modelReasoningEffort: args["model-reasoning-effort"] || args.reasoning || process.env.MISSION_CONTROL_RUNNER_REASONING_EFFORT || runnerDefaults.modelReasoningEffort || "high",
      executionPolicy: {
        ...(config?.defaults?.executionPolicy || {}),
        ...(config?.executionPolicy || {}),
      },
      outputGuard: {
        ...(runnerDefaults.outputGuard || {}),
      },
      useWorkspaces: args["no-workspace"] ? false : args.workspaces,
      workspaceRoot: args["workspace-root"],
      timeoutMs: args["timeout-ms"],
      githubAppAuth: args["no-github-app-auth"] ? false : args["github-app-auth"],
      githubAppFallbackToLocalAuth: args["github-app-local-fallback"]
        ? true
        : args["no-github-app-local-fallback"]
          ? false
          : undefined,
      githubAppCredentialsDir: args["github-apps-dir"],
    };
    if (args.plan || args["dry-run"] || args.dryRun) {
      const state = await readState();
      const plan = planRunnableRuns(state, options);
      if (args.json) console.log(JSON.stringify(plan, null, 2));
      else console.log(formatRunnerPlan(plan));
      return;
    }
    const report = await runQueuedRuns(options);
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatRunnerReport(report));
    return;
  }

  if (command === "notifier" || command === "notify") {
    const report = await sendPendingNotifications({
      project: args.project || args.projects,
      limit: args.limit || args["max-notifications"],
      dryRun: Boolean(args.plan || args["dry-run"] || args.dryRun),
    });
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatNotificationReport(report));
    return;
  }

  if (command === "runtime-recover") {
    if (args._.length !== 2 || Object.keys(args).some((key) => key !== "_")) throw new Error("Usage: studioops runtime-recover <operation-id>");
    console.log(JSON.stringify(await reconcileRuntimeOperation(args._[1]))); return;
  }
  if (command === "self-update") {
    const config = await loadConfig();
    const defaults = {
      ...(config?.defaults?.selfUpdate || {}),
      ...(config?.selfUpdate || {}),
    };
    const report = await runSelfUpdate({
      repoPath: args.repo || args["repo-path"] || defaults.repoPath || process.cwd(),
      projectId: args.project || defaults.projectId,
      candidateId: args.candidate || defaults.candidateId,
      remote: args.remote || defaults.remote,
      branch: args.branch || defaults.branch || defaults.defaultBranch,
      staleRunMs: args["stale-run-ms"] || defaults.staleRunMs,
      restartAgentLabels: args.agents || args["restart-agents"] || defaults.restartAgentLabels || defaults.agents,
      restartAgents: args["no-restart"] ? false : booleanOption(args.restart || defaults.restartAgents, true),
      commentTaskId: args.task || args["task-id"] || defaults.commentTaskId || defaults.taskId,
      notify: args["no-notify"] ? false : booleanOption(args.notify || defaults.notify, false),
      recordNoop: booleanOption(args["record-noop"] || defaults.recordNoop, false),
      dryRun: Boolean(args.plan || args["dry-run"] || args.dryRun),
      fetch: args.plan || args["dry-run"] || args.dryRun ? false : undefined,
      checkPids: args["check-pids"] ? true : booleanOption(defaults.checkPids, false),
    });
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatSelfUpdateReport(report));
    return;
  }

  if (command === "qa-recover-claim") {
    if (args.apply !== undefined && args.apply !== true) throw new Error("--apply is a flag and does not accept a value.");
    const report = await recoverAbandonedQaClaim({
      projectId: args["project-id"], claimId: args["claim-id"], fence: args.fence,
      ownerPid: args["owner-pid"], ownerHost: args["owner-host"],
      dryRun: !args.apply || Boolean(args.plan || args["dry-run"]),
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (command === "qa-integrate" || command === "qa-integration") {
    const config = await loadConfig();
    const options = resolveQaIntegrationOptions(args, config);
    if (args.plan || args["dry-run"] || args.dryRun) {
      const state = await readState();
      const plan = planQaIntegrations(state, options);
      if (args.json) console.log(JSON.stringify(plan, null, 2));
      else console.log(formatQaIntegrationReport(plan));
      return;
    }
    const report = await runQaIntegration(options);
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatQaIntegrationReport(report));
    return;
  }

  if (command === "promote" || command === "promotion") {
    const config = await loadConfig();
    const defaults = {
      ...(config?.defaults?.promotion || {}),
      ...(config?.promotion || {}),
    };
    const options = {
      project: args.project || args.projects || defaults.projects || defaults.enabledProjects,
      task: args.task || args.tasks || args["task-id"],
      dryRun: Boolean(args.plan || args["dry-run"] || args.dryRun),
      validationTimeoutMs: args["validation-timeout-ms"] || defaults.validationTimeoutMs,
      promotionWorkspaceRoot: args["workspace-root"] || defaults.workspaceRoot,
      githubAppAuth: args["no-github-app-auth"] ? false : (args["github-app-auth"] || defaults.githubAppAuth),
      githubAppCredentialsDir: args["github-apps-dir"] || defaults.githubAppCredentialsDir,
      githubAppRole: args["github-app-role"] || defaults.githubAppRole || "promotion-worker",
      githubAppDefaultRole: args["github-app-default-role"] || defaults.githubAppDefaultRole,
    };
    if (args.plan || args["dry-run"] || args.dryRun) {
      const state = await readState();
      const plan = planPromotions(state, options);
      if (args.json) console.log(JSON.stringify(plan, null, 2));
      else console.log(formatPromotionReport(plan));
      return;
    }
    const report = await runPromotion(options);
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatPromotionReport(report));
    return;
  }

  if (command === "update-run") {
    const runId = args._[1];
    const patch = {};
    if (Object.prototype.hasOwnProperty.call(args, "status")) patch.status = args.status;
    if (Object.prototype.hasOwnProperty.call(args, "thread")) patch.threadId = args.thread;
    if (Object.prototype.hasOwnProperty.call(args, "thread-id")) patch.threadId = args["thread-id"];
    if (Object.prototype.hasOwnProperty.call(args, "notes")) patch.notes = args.notes;
    if (Object.prototype.hasOwnProperty.call(args, "provider")) patch.provider = args.provider;
    const run = await updateRun(runId, patch);
    console.log(`Updated ${run.id}: ${run.status}`);
    return;
  }

  if (command === "supervisor") {
    const state = await readState();
    const report = createSupervisorReport(state, {
      baseUrl: args["base-url"] || "http://127.0.0.1:4317",
      includeWaiting: args.all || args["include-waiting"],
      intervalSeconds: args.interval || args["interval-seconds"] || 15,
    });
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatSupervisorReport(report));
    return;
  }

  if (command === "prompt") {
    const state = await readState();
    const taskId = args._[1];
    console.log(generatePrompt(state, taskId, args.role || "builder"));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
});
