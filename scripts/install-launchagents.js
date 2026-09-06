#!/usr/bin/env node
import { execFile } from "node:child_process";
import { access, chmod, copyFile, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  defaultRuntimeRoot,
  deployRuntime,
  planSourceRemoteMigration,
  pruneRuntimeReleases,
  sourceCheckoutSafetyError,
  verifyStudioOpsIdentity,
} from "../src/runtime-install.js";
import {
  acquireStudioOpsMaintenanceLease,
  migrateLegacyStudioOpsHome,
  migrateLocalStudioOpsState,
  releaseStudioOpsMaintenanceLease,
} from "../src/local-state-migration.js";
import {
  defaultStudioOpsCredentialsRoot,
  defaultStudioOpsSourceRoot,
  defaultStudioOpsWorkingRoot,
  expandLocalPath,
  studioOpsHome,
  missionControlDataDir,
} from "../src/runtime-paths.js";
import { launchAgentPath } from "../src/launch-agent-environment.js";
import { runQualifiedRuntimeCutover } from "../src/runtime-activation.js";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(process.cwd());
const workingRoot = path.resolve(
  expandLocalPath(
    process.env.STUDIOOPS_WORKING_ROOT
      || process.env.MISSION_CONTROL_WORKING_ROOT
      || defaultStudioOpsWorkingRoot(),
  ),
);
const templateDir = path.join(repoRoot, "deploy", "local");
const launchAgentDir = path.join(os.homedir(), "Library", "LaunchAgents");
const logDir = path.join(workingRoot, "data", "launch-agents");
const uid = String(process.getuid?.() || "");
const defaultHost = process.env.STUDIOOPS_HOST || process.env.MISSION_CONTROL_HOST || "127.0.0.1";
const defaultPort = process.env.STUDIOOPS_PORT || process.env.MISSION_CONTROL_PORT || "4317";
const runtimeRoot = process.env.STUDIOOPS_RUNTIME_ROOT || process.env.MISSION_CONTROL_RUNTIME_ROOT || defaultRuntimeRoot();
const sourceRoot = path.resolve(
  expandLocalPath(
    process.env.STUDIOOPS_SOURCE_ROOT
      || process.env.MISSION_CONTROL_SOURCE_ROOT
      || defaultStudioOpsSourceRoot(),
  ),
);
const sourceBranch = process.env.STUDIOOPS_SOURCE_BRANCH || process.env.MISSION_CONTROL_SOURCE_BRANCH || "main";
const SERVICE_DISPLAY_NAMES = Object.freeze({
  "com.codex.mission-control.web": "StudioOps web UI",
  "com.codex.mission-control.steward": "StudioOps workflow steward",
  "com.codex.mission-control.supervisor": "StudioOps supervisor",
  "com.codex.mission-control.dispatcher": "StudioOps dispatcher",
  "com.codex.mission-control.runner": "StudioOps runner",
  "com.codex.mission-control.notifier": "StudioOps notifier",
  "com.codex.mission-control.qa-integration": "StudioOps QA integration",
  "com.codex.mission-control.promotion": "StudioOps promotion",
  "com.codex.mission-control.self-update": "StudioOps self-update",
  "com.codex.mission-control.watchdog": "StudioOps watchdog",
});

function usage() {
  console.log(`StudioOps LaunchAgent installer

Usage:
  npm run install-agents
  npm run uninstall-agents
  npm run status-agents
  node scripts/install-launchagents.js verify [--json]

Optional environment:
  STUDIOOPS_HOME=~/.codex/studioops  Local-only root for all StudioOps operational state
  STUDIOOPS_HOST=0.0.0.0        Bind web UI to the local network
  STUDIOOPS_PORT=4317           Web UI port
  STUDIOOPS_NODE_PATH=...       Stable Node.js binary for every LaunchAgent
  STUDIOOPS_NPM_PATH=...        npm binary used for immutable runtime staging
  STUDIOOPS_WORKING_ROOT=...    Persistent config and SQLite state root
  STUDIOOPS_MIGRATE_FROM=...    Legacy working root to migrate after active runs finish
  STUDIOOPS_LEGACY_HOME=...     Legacy operational workspace root; defaults to ~/.mission-control
  STUDIOOPS_RUNTIME_ROOT=...    Immutable installed runtime root
  STUDIOOPS_SOURCE_ROOT=...     Clean main checkout used by self-update
  STUDIOOPS_SOURCE_BRANCH=main  Self-update source branch

Compatibility environment fallbacks (only when the matching STUDIOOPS variable is unset):
  MISSION_CONTROL_HOST=0.0.0.0   Bind web UI to the local network
  MISSION_CONTROL_PORT=4317      Web UI port
  MISSION_CONTROL_NODE_PATH=...  Stable Node.js binary for every LaunchAgent
  MISSION_CONTROL_NPM_PATH=...   Legacy alias for STUDIOOPS_NPM_PATH
  MISSION_CONTROL_RUNTIME_ROOT=...  Legacy alias for STUDIOOPS_RUNTIME_ROOT
  MISSION_CONTROL_WORKING_ROOT=... Use a separate source/config/data checkout
  MISSION_CONTROL_SOURCE_ROOT=... Legacy alias for STUDIOOPS_SOURCE_ROOT
  MISSION_CONTROL_SOURCE_BRANCH=main Legacy alias for STUDIOOPS_SOURCE_BRANCH
`);
}

async function pathExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function ensureWorkingRoot() {
  await mkdir(studioOpsHome(), { recursive: true, mode: 0o700 });
  await chmod(studioOpsHome(), 0o700).catch(() => {});
  await mkdir(workingRoot, { recursive: true, mode: 0o700 });
  await chmod(workingRoot, 0o700).catch(() => {});
  if (workingRoot === repoRoot) return;

  const configNames = ["studioops.config.md", "mission-control.config.md"];
  for (const name of configNames) {
    if (await pathExists(path.join(workingRoot, name))) return;
  }
  for (const name of configNames) {
    const source = path.join(repoRoot, name);
    if (!(await pathExists(source))) continue;
    const destination = path.join(workingRoot, name);
    await copyFile(source, destination);
    await chmod(destination, 0o600).catch(() => {});
    console.log(`Copied local StudioOps configuration to ${destination}.`);
    return;
  }
  throw new Error(
    `No StudioOps configuration found. Run \`studioops setup\` in ${repoRoot} before installing agents, or place studioops.config.md in ${workingRoot}.`,
  );
}

async function installedWorkingRoot() {
  const webPlist = targetPathForLabel("com.codex.mission-control.web");
  if (!(await pathExists(webPlist))) return "";
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/plutil",
      ["-extract", "WorkingDirectory", "raw", "-o", "-", webPlist],
      { timeout: 10_000 },
    );
    return path.resolve(String(stdout || "").trim());
  } catch {
    return "";
  }
}

async function rootHasLocalState(root) {
  if (!root) return false;
  for (const candidate of [
    path.join(root, "data", "mission-control.sqlite3"),
    path.join(root, "studioops.config.md"),
    path.join(root, "mission-control.config.md"),
  ]) {
    if (await pathExists(candidate)) return true;
  }
  return false;
}

async function snapshotLaunchAgentFiles(templateList) {
  const snapshots = new Map();
  for (const template of templateList) {
    const target = targetPathForLabel(template.label);
    snapshots.set(target, (await pathExists(target)) ? await readFile(target, "utf8") : null);
  }
  return snapshots;
}

async function restoreLaunchAgentFiles(snapshots) {
  for (const [target, contents] of snapshots) {
    if (contents === null) await rm(target, { force: true });
    else await writeFile(target, contents, "utf8");
  }
}

async function setPlistEnvironment(target, nodePath) {
  const values = {
    PATH: launchAgentPath(nodePath),
    STUDIOOPS_HOME: studioOpsHome(),
    STUDIOOPS_ROOT: workingRoot,
    STUDIOOPS_CONFIG_ROOT: workingRoot,
    STUDIOOPS_DATA_DIR: path.join(workingRoot, "data"),
    STUDIOOPS_RUNTIME_ROOT: runtimeRoot,
    STUDIOOPS_SOURCE_ROOT: sourceRoot,
  };
  try {
    await execFileAsync("/usr/bin/plutil", ["-extract", "EnvironmentVariables", "xml1", "-o", "-", target]);
  } catch {
    await execFileAsync("/usr/bin/plutil", ["-insert", "EnvironmentVariables", "-xml", "<dict/>", target]);
  }
  for (const [key, value] of Object.entries(values)) {
    const plistKey = `EnvironmentVariables.${key}`;
    try {
      await execFileAsync("/usr/bin/plutil", ["-replace", plistKey, "-string", value, target]);
    } catch {
      await execFileAsync("/usr/bin/plutil", ["-insert", plistKey, "-string", value, target]);
    }
  }
}

function ensureMac() {
  if (process.platform !== "darwin") {
    throw new Error("LaunchAgent installation is only supported on macOS. Use npm run dispatcher/runner/notifier manually on other systems.");
  }
}

function labelFromTemplate(fileName) {
  return fileName.replace(/\.plist\.example$/, "");
}

function targetPathForLabel(label) {
  return path.join(launchAgentDir, `${label}.plist`);
}

function serviceDisplayName(label) {
  return SERVICE_DISPLAY_NAMES[label] || "StudioOps service";
}

function printCompatibilityLabels(labels) {
  console.log("Compatibility detail (legacy LaunchAgent service ABI):");
  for (const label of labels) console.log(`- ${serviceDisplayName(label)}: ${label}`);
}

async function launchctl(args, options = {}) {
  try {
    const result = await execFileAsync("launchctl", args, { timeout: 15_000 });
    return `${result.stdout}${result.stderr}`.trim();
  } catch (error) {
    if (options.ignoreErrors) return `${error.stdout || ""}${error.stderr || error.message}`.trim();
    throw error;
  }
}

async function labelIsLoaded(label) {
  try {
    await launchctl(["print", `gui/${uid}/${label}`]);
    return true;
  } catch {
    return false;
  }
}

async function assertLabelsUnloaded(labels) {
  const loaded = [];
  for (const label of labels) {
    if (await labelIsLoaded(label)) loaded.push(label);
  }
  if (loaded.length) throw new Error(`StudioOps agents did not stop cleanly: ${loaded.join(", ")}`);
}

async function assertLabelsLoaded(labels) {
  const missing = [];
  for (const label of labels) {
    if (!(await labelIsLoaded(label))) missing.push(label);
  }
  if (missing.length) throw new Error(`StudioOps agents did not load cleanly: ${missing.join(", ")}`);
}

async function templates() {
  const files = await readdir(templateDir);
  return files
    .filter((file) => file.endsWith(".plist.example"))
    .sort()
    .map((file) => ({
      file,
      label: labelFromTemplate(file),
      source: path.join(templateDir, file),
    }));
}

async function nodeCandidates() {
  const candidates = [
    process.execPath,
    "/opt/homebrew/opt/node@22/bin/node",
    "/usr/local/opt/node@22/bin/node",
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
  ];
  for (const root of [
    path.join(os.homedir(), ".nvm", "versions", "node"),
    path.join(os.homedir(), "Library", "Application Support", "Herd", "config", "nvm", "versions", "node"),
  ]) {
    try {
      for (const version of await readdir(root)) candidates.push(path.join(root, version, "bin", "node"));
    } catch {
      // Optional Node managers are not required.
    }
  }
  return [...new Set(candidates)];
}

async function resolveNodePath() {
  const configured = process.env.STUDIOOPS_NODE_PATH || process.env.MISSION_CONTROL_NODE_PATH;
  if (configured) return path.resolve(configured);
  const supported = [];
  for (const candidate of await nodeCandidates()) {
    try {
      await access(candidate);
      const { stdout } = await execFileAsync(candidate, ["--version"], { timeout: 5_000 });
      const match = String(stdout).trim().match(/^v(\d+)\.(\d+)\.(\d+)/);
      if (!match) continue;
      const major = Number(match[1]);
      if (major >= 22) supported.push({ candidate, major, minor: Number(match[2]), patch: Number(match[3]) });
    } catch {
      // Ignore invalid candidates and continue looking for a stable runtime.
    }
  }
  supported.sort((left, right) => {
    const leftLts = left.major % 2 === 0 ? 1 : 0;
    const rightLts = right.major % 2 === 0 ? 1 : 0;
    return rightLts - leftLts || right.major - left.major || right.minor - left.minor || right.patch - left.patch;
  });
  if (!supported.length) throw new Error("StudioOps requires Node.js 22.5 or newer.");
  return supported[0].candidate;
}

async function ensureSourceCheckout() {
  if (sourceRoot === repoRoot) return sourceRoot;
  const { stdout: originOutput } = await execFileAsync("git", ["remote", "get-url", "origin"], {
    cwd: repoRoot,
    timeout: 15_000,
  });
  const desiredOrigin = originOutput.trim();
  const gitMarker = path.join(sourceRoot, ".git");
  try {
    await access(gitMarker);
  } catch {
    // Create the canonical checkout below.
    try {
      await access(sourceRoot);
      throw new Error(`StudioOps source root exists but is not a Git checkout: ${sourceRoot}`);
    } catch (error) {
      if (!String(error?.message || "").includes("ENOENT") && error?.code !== "ENOENT") throw error;
    }
    await mkdir(path.dirname(sourceRoot), { recursive: true, mode: 0o700 });
    await execFileAsync("git", ["clone", "--no-tags", "--branch", sourceBranch, desiredOrigin, sourceRoot], {
      timeout: 5 * 60_000,
    });
    return sourceRoot;
  }

  const { stdout: statusOutput } = await execFileAsync("git", ["status", "--porcelain"], {
    cwd: sourceRoot,
    timeout: 15_000,
  });
  const { stdout: branchOutput } = await execFileAsync("git", ["symbolic-ref", "--short", "HEAD"], {
    cwd: sourceRoot,
    timeout: 15_000,
  }).catch(() => ({ stdout: "" }));
  const currentBranch = branchOutput.trim();
  const initialSafetyError = sourceCheckoutSafetyError({ statusOutput, currentBranch, sourceBranch });
  if (initialSafetyError) throw new Error(`StudioOps source checkout ${initialSafetyError}: ${sourceRoot}`);

  const { stdout: existingOriginOutput } = await execFileAsync("git", ["remote", "get-url", "origin"], {
    cwd: sourceRoot,
    timeout: 15_000,
  });
  const existingOrigin = existingOriginOutput.trim();
  const migration = planSourceRemoteMigration(existingOrigin, desiredOrigin);
  if (migration.action === "reject") {
    throw new Error(`StudioOps source checkout uses an unrelated origin and will not be rewritten: ${sourceRoot}`);
  }

  if (migration.action === "migrate") {
    await execFileAsync("git", ["remote", "set-url", "origin", desiredOrigin], {
      cwd: sourceRoot,
      timeout: 15_000,
    });
  }

  try {
    await execFileAsync("git", ["fetch", "--no-tags", "origin", sourceBranch], {
      cwd: sourceRoot,
      timeout: 5 * 60_000,
    });
    const { stdout: divergenceOutput } = await execFileAsync(
      "git",
      ["rev-list", "--left-right", "--count", `HEAD...origin/${sourceBranch}`],
      { cwd: sourceRoot, timeout: 15_000 },
    );
    const [ahead, behind] = divergenceOutput.trim().split(/\s+/).map(Number);
    const divergenceError = sourceCheckoutSafetyError({ currentBranch, sourceBranch, ahead });
    if (divergenceError) throw new Error(`StudioOps source checkout ${divergenceError}: ${sourceRoot}`);
    if (behind > 0) {
      await execFileAsync("git", ["merge", "--ff-only", `origin/${sourceBranch}`], {
        cwd: sourceRoot,
        timeout: 60_000,
      });
    }
  } catch (error) {
    if (migration.action === "migrate") {
      await execFileAsync("git", ["remote", "set-url", "origin", existingOrigin], {
        cwd: sourceRoot,
        timeout: 15_000,
      }).catch(() => {});
    }
    throw error;
  }

  if (migration.action === "migrate") {
    console.log(`Migrated StudioOps self-update source from ${migration.existing} to ${migration.desired}.`);
  }
  return sourceRoot;
}

function renderTemplate(raw, runtime, canonicalSourceRoot, nodePath) {
  return raw
    .replaceAll("__NODE_PATH__", nodePath)
    .replaceAll("__MISSION_CONTROL_REPO__", workingRoot)
    .replaceAll("__MISSION_CONTROL_RUNTIME__", runtime.currentPath)
    .replaceAll("__MISSION_CONTROL_SOURCE_REPO__", canonicalSourceRoot)
    .replaceAll("__LOG_DIR__", logDir)
    .replaceAll("__HOST__", defaultHost)
    .replaceAll("__PORT__", defaultPort);
}

async function install() {
  ensureMac();
  const nodePath = await resolveNodePath();
  await access(nodePath);
  if (await realpath(nodePath) !== await realpath(process.execPath)) {
    throw new Error("Run the installer with the exact Node.js binary selected for workers; hosted runtime identity must match.");
  }
  await mkdir(launchAgentDir, { recursive: true });
  const templateList = await templates();
  const previousWorkingRoot = await installedWorkingRoot();
  const explicitMigrationRoot = expandLocalPath(process.env.STUDIOOPS_MIGRATE_FROM || "");
  const repoHasState = await rootHasLocalState(repoRoot);
  const migrationRoot = explicitMigrationRoot
    ? path.resolve(explicitMigrationRoot)
    : previousWorkingRoot || (repoHasState ? repoRoot : "");
  const maintenanceId = `local_root_install_${process.pid}_${Date.now()}`;
  const maintenanceRoots = [...new Set([migrationRoot, workingRoot].filter(Boolean).map((item) => path.resolve(item)))];
  if (migrationRoot && path.resolve(migrationRoot) !== workingRoot && await pathExists(workingRoot)) {
    throw new Error("Refusing to merge migration state into an existing StudioOps working root.");
  }
  if (path.resolve(missionControlDataDir()) !== path.join(path.resolve(migrationRoot || workingRoot), "data")) {
    throw new Error("Select the active qualification database with STUDIOOPS_ROOT (and its config root) before installation; source and authority roots differ.");
  }
  const installed = [];
  let previousPlists = null;
  let maintenanceReleased = false;
  let migrationResult = null;
  let migrationAttempted = false;
  let migrationTargetExisted = false;
  let stagedRuntime = null;

  const releaseMaintenance = async () => {
    if (maintenanceReleased) return;
    for (const root of [...new Set([...maintenanceRoots, workingRoot])]) {
      await releaseStudioOpsMaintenanceLease(root, maintenanceId);
    }
    maintenanceReleased = true;
  };

  let canonicalSourceRoot = "";
  const previousLabels = () => templateList
    .filter((template) => previousPlists?.get(targetPathForLabel(template.label)) !== null)
    .map((template) => template.label);
  try {
    for (const root of maintenanceRoots) {
      await acquireStudioOpsMaintenanceLease(root, { id: maintenanceId });
    }
    stagedRuntime = await deployRuntime({ sourceRoot: repoRoot, runtimeRoot, activate: false });
    await runQualifiedRuntimeCutover(stagedRuntime, {
      leaseId: maintenanceId, maintenanceRoots, maintenanceTargetRoot: workingRoot,
    }, {
      prepare: async () => {
        canonicalSourceRoot = await ensureSourceCheckout();
        previousPlists = await snapshotLaunchAgentFiles(templateList);
      },
      stop: async () => {
        for (const template of templateList) {
          await launchctl(["bootout", `gui/${uid}`, targetPathForLabel(template.label)], { ignoreErrors: true });
        }
        await assertLabelsUnloaded(templateList.map((template) => template.label));
      },
      stage: async () => {
    const legacyHome = path.resolve(expandLocalPath(
      process.env.STUDIOOPS_LEGACY_HOME || path.join(os.homedir(), ".mission-control"),
    ));
    const homeMigration = await migrateLegacyStudioOpsHome({
      sourceHome: legacyHome,
      targetHome: studioOpsHome(),
    });
    if (homeMigration.copied.length) {
      console.log(`Migrated legacy StudioOps workspace directories: ${homeMigration.copied.join(", ")}.`);
    }
    if (migrationRoot && path.resolve(migrationRoot) !== workingRoot) {
      migrationAttempted = true;
      migrationTargetExisted = await pathExists(workingRoot);
      migrationResult = await migrateLocalStudioOpsState({
        sourceRoot: migrationRoot,
        targetRoot: workingRoot,
        credentialsRoot: defaultStudioOpsCredentialsRoot(),
        legacyHome,
        studioHome: studioOpsHome(),
      });
      console.log(`Migrated StudioOps working state from ${migrationRoot} to ${workingRoot}.`);
      if (migrationResult.backupPath) console.log(`Migration backup: ${migrationResult.backupPath}`);
    }
    await ensureWorkingRoot();
    await mkdir(logDir, { recursive: true, mode: 0o700 });
    await chmod(logDir, 0o700).catch(() => {});
    for (const template of templateList) {
      const target = targetPathForLabel(template.label);
      const rendered = renderTemplate(await readFile(template.source, "utf8"), stagedRuntime, canonicalSourceRoot, nodePath);
      await writeFile(target, rendered, "utf8");
      await setPlistEnvironment(target, nodePath);
    }
      },
      start: async () => {
        for (const template of templateList) {
          await launchctl(["bootstrap", `gui/${uid}`, targetPathForLabel(template.label)]);
          await launchctl(["enable", `gui/${uid}/${template.label}`], { ignoreErrors: true });
          installed.push(template.label);
        }
      },
      verify: () => assertLabelsLoaded(templateList.map((template) => template.label)),
      restore: async () => {
        if ((migrationResult?.status === "migrated" || (migrationAttempted && !migrationTargetExisted))
          && await pathExists(workingRoot)) {
          const quarantinePath = `${workingRoot}.failed-${new Date().toISOString().replace(/[:.]/g, "-")}`;
          await rename(workingRoot, quarantinePath);
          console.error(`Quarantined failed StudioOps migration at ${quarantinePath}.`);
        }
        await restoreLaunchAgentFiles(previousPlists);
      },
      resume: async () => {
        for (const label of previousLabels()) {
          await launchctl(["bootstrap", `gui/${uid}`, targetPathForLabel(label)]);
          await launchctl(["enable", `gui/${uid}/${label}`], { ignoreErrors: true });
        }
      },
      verifyPrevious: () => assertLabelsLoaded(previousLabels()),
    });
    await releaseMaintenance();
    await pruneRuntimeReleases(stagedRuntime).catch((pruneError) => {
      console.error(`StudioOps runtime cleanup deferred: ${pruneError.message}`);
    });
  } catch (error) {
    if (!error.recoveryFailed) await releaseMaintenance();
    throw error;
  }

  console.log(`Installed ${installed.length} StudioOps services:`);
  for (const label of installed) console.log(`- ${serviceDisplayName(label)}`);
  console.log(`Logs: ${logDir}`);
  console.log(`Runtime: ${runtimeRoot}`);
  console.log(`Node: ${nodePath}`);
  console.log(`Self-update source: ${sourceRoot}`);
  if (process.argv.includes("--compatibility")) printCompatibilityLabels(installed);
}

async function uninstall() {
  ensureMac();
  const removed = [];
  for (const template of await templates()) {
    const target = targetPathForLabel(template.label);
    await launchctl(["bootout", `gui/${uid}`, target], { ignoreErrors: true });
    await rm(target, { force: true });
    removed.push(template.label);
  }
  console.log(`Removed ${removed.length} StudioOps services:`);
  for (const label of removed) console.log(`- ${serviceDisplayName(label)}`);
  if (process.argv.includes("--compatibility")) printCompatibilityLabels(removed);
}

async function status() {
  ensureMac();
  const output = await launchctl(["list"]);
  const labels = (await templates()).map((template) => template.label);
  console.log("StudioOps service status:");
  for (const label of labels) {
    const line = output.split("\n").find((item) => item.includes(label));
    if (!line) {
      console.log(`- ${serviceDisplayName(label)}: not loaded`);
      continue;
    }
    const [pid = "-", lastExitStatus = "-"] = line.trim().split(/\s+/);
    const state = pid === "-" ? `loaded, last exit ${lastExitStatus}` : `running, pid ${pid}`;
    console.log(`- ${serviceDisplayName(label)}: ${state}`);
  }
  if (process.argv.includes("--compatibility")) printCompatibilityLabels(labels);
}

function printVerification(report) {
  console.log(`StudioOps identity verification: ${report.ok ? "PASS" : "FAIL"}`);
  console.log(`Source origin: ${report.source.origin || "unavailable"}`);
  console.log(`Source HEAD: ${report.source.head || "unavailable"}`);
  console.log(`Source clean: ${report.source.clean ? "yes" : "no"}`);
  console.log(`Runtime target: ${report.runtime.currentTarget || "unavailable"}`);
  console.log(`Runtime commit: ${report.runtime.commit || "unavailable"}`);
  console.log(
    `Provenance: ${report.provenance.valid ? "valid" : report.provenance.present ? "invalid" : "missing"}`,
  );
  console.log(
    `Package: ${report.package.runtime.name || "unavailable"}@${report.package.runtime.version || "unavailable"} (${report.package.valid ? "valid" : "invalid"})`,
  );
  console.log(
    `Plugin: ${report.plugin.runtime.name || "unavailable"}@${report.plugin.runtime.version || "unavailable"} (${report.plugin.valid ? "valid" : "invalid"})`,
  );
  console.log(
    `Payload: ${report.payload.runtime?.digest || "unavailable"} (${report.payload.valid ? "valid" : "invalid"})`,
  );
  console.log(`Stale user-facing findings: ${report.staleUserFacingFindings.length}`);
  for (const finding of report.staleUserFacingFindings) {
    console.log(`- ${finding.scope}:${finding.path}:${finding.line} ${finding.match}`);
  }
  console.log("Compatibility detail (recognized legacy identifiers only):");
  console.log("- LaunchAgent ABI prefix: com.codex.mission-control");
  console.log("- Environment fallback prefix: MISSION_CONTROL_");
  console.log(`- Findings: ${report.compatibility.findings.length}`);
  for (const finding of report.compatibility.findings) {
    console.log(`  - ${finding.scope}:${finding.path}:${finding.line} ${finding.identifier}`);
  }
  if (report.errors.length) {
    console.log("Identity errors:");
    for (const error of report.errors) console.log(`- ${error.code}: ${error.message}`);
  }
}

async function verify() {
  const report = await verifyStudioOpsIdentity({ sourceRoot, runtimeRoot });
  if (process.argv.includes("--json")) console.log(JSON.stringify(report, null, 2));
  else printVerification(report);
  if (!report.ok) process.exitCode = 1;
}

async function main() {
  const command = process.argv[2] || "install";
  if (command === "--help" || command === "help") {
    usage();
    return;
  }
  if (command === "install") return install();
  if (command === "uninstall") return uninstall();
  if (command === "status") return status();
  if (command === "verify") return verify();
  throw new Error(`Unknown command: ${command}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
