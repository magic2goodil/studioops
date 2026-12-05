import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  canonicalCreditPolicyConfig,
  effectiveAutomationCapacity,
  extractConfigJson,
  normalizeConfig,
  normalizeCreditPolicyConfig,
  normalizeGlobalRunAdmission,
  normalizeProjectRunAdmissionPolicy,
  normalizeRunOutputGuard,
  normalizeWorkspaceRetention,
  projectFromConfig,
  renderConfigMarkdown,
  writeConfig,
} from "../src/config.js";
import { createHermeticTestEnvironment } from "../scripts/test-environment.js";
import { HOSTED_RC_STANDARD, MODULAR_ARCHITECTURE_STANDARD, resolveStandardReference } from "../src/config.js";

const execFileAsync = promisify(execFile);

test("new projects receive hosted defaults while existing config policies remain unchanged", () => {
  const custom = ["/private/custom/standard.md", "docs/PROJECT_POLICY.md", "https://example.invalid/policy"];
  const config = normalizeConfig({ defaults: { standards: custom } });
  assert.deepEqual(config.defaults.standards, custom);
  assert.deepEqual(normalizeConfig(config), config);
  const project = projectFromConfig({ key: "example", standards: custom }, config.defaults);
  assert.deepEqual(project.standards, [MODULAR_ARCHITECTURE_STANDARD, HOSTED_RC_STANDARD, ...custom]);
  assert.equal(resolveStandardReference(custom[0]), custom[0]);
  assert.equal(resolveStandardReference(custom[2]), custom[2]);
});

test("loading and round-tripping existing project configuration does not adopt hosted settings", () => {
  const projects = ["project-alpha", "project-beta", "project-gamma"].map((key) => ({
    key, standards: [`docs/${key}-policy.md`], reviewPolicy: { trustLeadApprovals: false },
    promotion: { enabled: false }, qaIntegration: { enabled: false },
    safetyRules: ["Preserve existing project identity, data and release authority."],
  }));
  const input = { defaults: { standards: ["docs/EXISTING_DEFAULT.md"] }, projects };
  const before = structuredClone(input);
  const loaded = normalizeConfig(input);
  assert.deepEqual(input, before, "loading must not mutate the input");
  assert.deepEqual(loaded.projects, before.projects);
  assert.deepEqual(loaded.defaults.standards, before.defaults.standards);
  assert.deepEqual(extractConfigJson(renderConfigMarkdown(loaded)).projects, before.projects);
  assert.equal(Object.hasOwn(normalizeConfig({ defaults: {} }).defaults, "standards"), false,
    "absence is preserved rather than silently installing policy");
});

test("runner output guard defaults are finite and configurable", () => {
  assert.deepEqual(normalizeRunOutputGuard(), {
    maxCommandOutputChars: 24_000,
    maxCumulativeCommandOutputChars: 160_000,
  });
  const config = normalizeConfig({
    defaults: { runner: { outputGuard: { maxCommandOutputChars: 12_000 } } },
  });
  assert.equal(config.defaults.runner.outputGuard.maxCommandOutputChars, 12_000);
  assert.equal(config.defaults.runner.outputGuard.maxCumulativeCommandOutputChars, 160_000);
});

test("completed-run admission windows normalize to inert compatibility evidence", () => {
  assert.deepEqual(normalizeGlobalRunAdmission(), {
    maxActiveMeteredRuns: 2,
    maxMeteredRunsPerWindow: 0,
    runWindowMinutes: 60,
  });

  const legacyGlobal = normalizeGlobalRunAdmission({
    maxActiveMeteredRuns: 3,
    maxMeteredRunsPerWindow: 12,
    runWindowMinutes: 45,
  });
  assert.equal(legacyGlobal.maxActiveMeteredRuns, 3);
  assert.equal(legacyGlobal.maxMeteredRunsPerWindow, 0);
  assert.deepEqual(legacyGlobal.deprecatedTotalWindowAdmission, {
    schemaVersion: 1,
    status: "inert",
    configuredMaxRunsPerWindow: 12,
    configuredRunWindowMinutes: 45,
  });
  assert.deepEqual(normalizeGlobalRunAdmission(legacyGlobal), legacyGlobal);

  const legacyProject = normalizeProjectRunAdmissionPolicy({
    maxActiveRuns: 1,
    maxRunsPerWindow: 4,
    runWindowMinutes: 60,
  });
  assert.equal(legacyProject.maxActiveRuns, 1);
  assert.equal(legacyProject.maxRunsPerWindow, 0);
  assert.deepEqual(legacyProject.deprecatedTotalWindowAdmission, {
    schemaVersion: 1,
    status: "inert",
    configuredMaxRunsPerWindow: 4,
    configuredRunWindowMinutes: 60,
  });
  assert.deepEqual(normalizeProjectRunAdmissionPolicy(legacyProject), legacyProject);
});

test("CLI wires output guard only inside the runner command scope", async () => {
  const source = await readFile("src/mission-control-cli.js", "utf8");
  const dispatcherSection = source.split('if (command === "dispatcher" || command === "dispatch")')[1]
    .split('if (command === "runner" || command === "run")')[0];
  const runnerSection = source.split('if (command === "runner" || command === "run")')[1];
  assert.doesNotMatch(dispatcherSection, /runnerDefaults\.outputGuard/);
  assert.match(runnerSection, /runnerDefaults\.outputGuard/);
});

test("credit policy config emits the canonical versioned degraded-telemetry contract", () => {
  const config = normalizeConfig({
    defaults: {
      creditPolicy: {
        enabled: true,
        failClosedTiers: ["critical", "frontier"],
        tierBudgets: {
          critical: { estimatedCredits: 50, minRemainingPercent: 25 },
        },
      },
    },
  });
  const policy = config.defaults.creditPolicy;

  assert.equal(policy.degradedTelemetryFallback.policyVersion, 1);
  assert.equal(Object.hasOwn(policy, "failClosedTiers"), false);
  assert.equal(policy.degradedTelemetryFallback.rules.critical.mode, "fail_closed");
  assert.equal(
    policy.degradedTelemetryFallback.rules.critical.ruleId,
    "legacy-critical-fail-closed-v1",
  );
  assert.equal(policy.tierBudgets.critical.estimatedCredits, 50);
  assert.match(renderConfigMarkdown(config), /degradedTelemetryFallback/);
  assert.match(renderConfigMarkdown(config), /never model IDs/);
});

test("canonical critical fallback remains bounded and top-level overrides retain default policy values", () => {
  const defaults = normalizeCreditPolicyConfig({ enabled: true });
  const config = normalizeConfig({
    defaults: {
      creditPolicy: {
        enabled: true,
        reserveCredits: 9,
      },
    },
    creditPolicy: {
      snapshotMaxAgeMs: 30_000,
    },
  });

  assert.equal(defaults.degradedTelemetryFallback.rules.critical.mode, "bounded");
  assert.equal(defaults.degradedTelemetryFallback.rules.frontier.mode, "fail_closed");
  assert.equal(config.creditPolicy.reserveCredits, 9);
  assert.equal(config.creditPolicy.snapshotMaxAgeMs, 30_000);
  assert.equal(config.creditPolicy.degradedTelemetryFallback.rules.critical.maxAttempts, 1);
});

test("setup and tracked example configuration use canonical bounded critical defaults", async () => {
  const canonical = canonicalCreditPolicyConfig();
  const cliSource = await readFile("src/mission-control-cli.js", "utf8");
  const example = extractConfigJson(await readFile("studioops.config.example.md", "utf8"));

  assert.equal(Object.hasOwn(canonical, "failClosedTiers"), false);
  assert.equal(canonical.degradedTelemetryFallback.rules.critical.mode, "bounded");
  assert.equal(canonical.degradedTelemetryFallback.rules.frontier.mode, "fail_closed");
  assert.deepEqual(example.defaults.creditPolicy, canonical);
  assert.match(cliSource, /creditPolicy:\s*canonicalCreditPolicyConfig\(\)/);
  assert.doesNotMatch(cliSource, /failClosedTiers:\s*\["critical",\s*"frontier"\]/);
});

test("canonical missing or malformed fallback rules are preserved for fail-closed evaluation", () => {
  const policy = normalizeCreditPolicyConfig({
    enabled: true,
    degradedTelemetryFallback: {
      policyVersion: 1,
      explicitFailClosedLabels: [],
      rules: {
        critical: {
          ruleId: "invalid-critical",
          mode: "bounded",
          maxConcurrentRuns: 0,
        },
      },
    },
  });

  assert.deepEqual(Object.keys(policy.degradedTelemetryFallback.rules), ["critical"]);
  assert.equal(policy.degradedTelemetryFallback.rules.critical.maxConcurrentRuns, 0);
  assert.equal(policy.degradedTelemetryFallback.rules.critical.maxAttempts, undefined);
});

test("missing installed automation capacity normalizes to three builders, reviewers, and runners", () => {
  const config = normalizeConfig({ defaults: {} });

  assert.equal(config.defaults.dispatcher.builderConcurrency, 3);
  assert.equal(config.defaults.dispatcher.reviewerConcurrency, 3);
  assert.equal(config.defaults.runner.limit, 3);
  assert.deepEqual(effectiveAutomationCapacity(config), {
    builderConcurrency: 3,
    reviewerConcurrency: 3,
    runnerLimit: 3,
  });
});

test("intentional lower positive automation limits remain the effective configured capacity", () => {
  const config = normalizeConfig({
    defaults: {
      dispatcher: { builderConcurrency: 1, reviewerConcurrency: 2 },
      runner: { limit: 1 },
    },
  });

  assert.equal(config.defaults.dispatcher.builderConcurrency, 1);
  assert.equal(config.defaults.dispatcher.reviewerConcurrency, 2);
  assert.equal(config.defaults.runner.limit, 1);
  assert.deepEqual(effectiveAutomationCapacity(config), {
    builderConcurrency: 1,
    reviewerConcurrency: 2,
    runnerLimit: 1,
  });
});

test("legacy supervisor limits remain effective when dispatcher limits are missing", () => {
  const config = normalizeConfig({
    defaults: {
      supervisor: { builderConcurrency: 1, reviewerConcurrency: 2 },
    },
  });

  assert.equal(config.defaults.dispatcher.builderConcurrency, 1);
  assert.equal(config.defaults.dispatcher.reviewerConcurrency, 2);
  assert.deepEqual(effectiveAutomationCapacity(config), {
    builderConcurrency: 1,
    reviewerConcurrency: 2,
    runnerLimit: 3,
  });
});

test("top-level installed overrides determine effective capacity without rewriting defaults", () => {
  const config = normalizeConfig({
    defaults: {},
    dispatcher: { builderConcurrency: 2, reviewerConcurrency: 1 },
    runner: { maxRuns: 2 },
  });

  assert.deepEqual(effectiveAutomationCapacity(config), {
    builderConcurrency: 2,
    reviewerConcurrency: 1,
    runnerLimit: 2,
  });
});

test("installed runner entrypoint reports the default and explicit lower capacity", async () => {
  const isolated = await createHermeticTestEnvironment();
  try {
    const command = [
      path.resolve("src/mission-control-runner.js"),
      "--plan",
      "--json",
    ];
    const runPlan = () => execFileAsync(process.execPath, command, {
      cwd: process.cwd(),
      env: isolated.env,
      timeout: 30_000,
    });
    const defaultReport = JSON.parse((await runPlan()).stdout);

    assert.equal(defaultReport.limit, 3);

    await writeConfig({ defaults: { runner: { limit: 1 } } }, isolated.configRoot);
    const configuredReport = JSON.parse((await runPlan()).stdout);

    assert.equal(configuredReport.limit, 1);

    await writeConfig({ defaults: {}, runner: { maxRuns: 2 } }, isolated.configRoot);
    const legacyTopLevelReport = JSON.parse((await runPlan()).stdout);

    assert.equal(legacyTopLevelReport.limit, 2);
  } finally {
    await isolated.cleanup();
  }
});

test("project-level prototype fast lane policy survives config import", () => {
  const project = projectFromConfig({
    key: "prototype",
    name: "Prototype",
    deliveryPolicy: { profile: "prototype-fast-lane" },
  });

  assert.deepEqual(project.deliveryPolicy, { profile: "prototype-fast-lane" });
});

test("workspace retention defaults and invalid values fail safe deterministically", () => {
  assert.deepEqual(normalizeConfig({ defaults: {} }).defaults.runner.workspaceRetention, {
    enabled: true,
    retainForHours: { completed: 168, failed: 336, cancelled: 168 },
    pressureMinAgeHours: 24,
    maxRetainedBytes: 53687091200,
    maxDeletesPerSweep: 25,
    sweepIntervalSeconds: 600,
    cleanupLeaseSeconds: 900,
  });
  assert.deepEqual(normalizeWorkspaceRetention({
    enabled: true,
    retainForHours: { completed: 1, failed: 2, cancelled: 3 },
    pressureMinAgeHours: 4,
    maxRetainedBytes: 5,
    maxDeletesPerSweep: 6,
    sweepIntervalSeconds: 7,
    cleanupLeaseSeconds: 8,
  }), {
    enabled: true,
    retainForHours: { completed: 1, failed: 2, cancelled: 3 },
    pressureMinAgeHours: 4,
    maxRetainedBytes: 5,
    maxDeletesPerSweep: 6,
    sweepIntervalSeconds: 7,
    cleanupLeaseSeconds: 8,
  });
  assert.equal(normalizeWorkspaceRetention({ terminalStatuses: ["running"] }).enabled, false);
  assert.equal(normalizeWorkspaceRetention({ maxRetainedBytes: -1, cleanupLeaseSeconds: Infinity }).maxRetainedBytes, 53687091200);
  assert.deepEqual(normalizeWorkspaceRetention({
    retainForHours: { completed: null, failed: " ", cancelled: true },
    pressureMinAgeHours: null,
    maxRetainedBytes: "",
    maxDeletesPerSweep: true,
    sweepIntervalSeconds: null,
    cleanupLeaseSeconds: false,
  }), {
    enabled: true,
    retainForHours: { completed: 168, failed: 336, cancelled: 168 },
    pressureMinAgeHours: 24,
    maxRetainedBytes: 53687091200,
    maxDeletesPerSweep: 25,
    sweepIntervalSeconds: 600,
    cleanupLeaseSeconds: 900,
  });
});
