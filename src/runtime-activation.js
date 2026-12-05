import { createHash, randomUUID } from "node:crypto";
import { fchmodSync, closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync,
  readSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { missionControlDataDir, missionControlConfigRoot, defaultStudioOpsRuntimeRoot } from "./runtime-paths.js";
import { withStudioOpsMaintenanceFences } from "./local-state-migration.js";
import { prepareRuntimeActivationRecord, commitRuntimeActivationRecord, recoverRuntimeActivationRecord,
  confirmRuntimeActivationRecord, finishRuntimeActivationRecord, settleRuntimeActivationRecord,
  getRuntimeActivationOperation, runtimeOrchestrationRecord, closeRuntimeOrchestrationRecord, sealRuntimeOrchestrationRecord } from "./store.js";

const PROVENANCE = "studioops-runtime-provenance.v1.json";
const REPOSITORY = "https://github.com/magic2goodil/studioops";
const operations = new WeakMap();
const digest = (value) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
function blocked(code) { const e = new Error(`Hosted runtime activation blocked: ${code}. Stage the exact qualified artifact and retry.`); e.code = code; throw e; }
function fileDigest(file) {
  const fd = openSync(file, "r");
  const hash = createHash("sha256"), buffer = Buffer.alloc(65536);
  try { for (let size; (size = readSync(fd, buffer)) > 0;) hash.update(buffer.subarray(0, size)); }
  finally { closeSync(fd); }
  return `sha256:${hash.digest("hex")}`;
}
function directory(file) {
  const stat = lstatSync(file);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o022)
    || stat.uid !== process.getuid?.()) blocked("artifact_directory_untrusted");
}
function containedRelease(runtimeRoot, releasePath) {
  directory(runtimeRoot); directory(path.join(runtimeRoot, "releases")); directory(releasePath);
  const root = realpathSync(runtimeRoot), release = realpathSync(releasePath);
  if (realpathSync(path.join(runtimeRoot, "releases")) !== path.join(root, "releases")
    || path.dirname(release) !== path.join(root, "releases")) blocked("artifact_path_mismatch");
  return { root, release };
}

/** Shared measurement for hosted distribution and local cutover. Includes installed
 * dependencies, modes and contained npm links; provenance is hashed separately to
 * avoid a self-referential artifact. No caller-supplied hashes are trusted.
 */
export function inspectRuntimeArtifact(runtimeRoot, releasePath) {
  const { root, release } = containedRelease(path.resolve(runtimeRoot), path.resolve(releasePath));
  const manifestPath = path.join(release, PROVENANCE);
  if (lstatSync(manifestPath).size > 8 * 1024 * 1024 || lstatSync(manifestPath).isSymbolicLink()) blocked("provenance_malformed");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.repository !== REPOSITORY || !/^[a-f0-9]{40}$/.test(manifest.source?.commit || "")
    || manifest.source.commit !== path.basename(release) || manifest.source.clean !== true) blocked("provenance_mismatch");
  const entries = [], dependencies = [];
  let bytes = 0;
  function visit(relative) {
    const file = path.join(release, relative), stat = lstatSync(file);
    if ((!stat.isSymbolicLink() && (stat.mode & 0o022)) || entries.length > 100000) blocked("artifact_untrusted");
    if (stat.isDirectory()) {
      for (const name of readdirSync(file).sort()) visit(path.join(relative, name));
      return;
    }
    let item;
    if (stat.isSymbolicLink()) {
      const link = readlinkSync(file);
      if (!relative.startsWith(`node_modules${path.sep}`) || path.isAbsolute(link)
        || !realpathSync(file).startsWith(`${release}${path.sep}`)) blocked("artifact_link_untrusted");
      item = { path: relative, link };
    } else {
      if (!stat.isFile() || (bytes += stat.size) > 1024 * 1024 * 1024) blocked("artifact_too_large");
      item = { path: relative, size: stat.size, mode: stat.mode & 0o777, digest: fileDigest(file) };
    }
    entries.push(item);
    if (relative.startsWith(`node_modules${path.sep}`) || relative === "package-lock.json") dependencies.push(item);
  }
  for (const name of readdirSync(release).sort()) if (name !== PROVENANCE) visit(name);
  // A changed tracked payload must not be laundered by a matching package label.
  const byPath = new Map(entries.map((e) => [e.path, e]));
  for (const expected of manifest.payload?.files || []) {
    const actual = byPath.get(expected.path);
    if (!actual || actual.digest !== `sha256:${expected.sha256}` || actual.mode !== expected.mode || actual.size !== expected.size) blocked("artifact_mismatch");
  }
  if (!manifest.payload?.files?.length) blocked("provenance_malformed");
  const runtimeDigest = digest(JSON.stringify({ platform: process.platform, architecture: process.arch,
    node: process.version, nodeBinaryDigest: fileDigest(process.execPath), modules: process.versions.modules, dependencyDigest: digest(JSON.stringify(dependencies)),
    configSchemaDigest: fileDigest(path.join(release, "src", "config.js")) }));
  return Object.freeze({ repository: REPOSITORY, sourceSha: manifest.source.commit,
    artifactDigest: digest(JSON.stringify(entries)), provenanceDigest: fileDigest(manifestPath), runtimeDigest,
    runtimeRoot: root, releasePath: release });
}

function currentTarget(root) {
  const current = path.join(root, "current");
  try {
    if (!lstatSync(current).isSymbolicLink()) blocked("current_not_symlink");
    return path.resolve(root, readlinkSync(current));
  } catch (error) { if (error.code === "ENOENT") return ""; throw error; }
}
function same(left, right) { return JSON.stringify(left) === JSON.stringify(right); }
function canonicalRoot(root) {
  if (existsSync(root)) return realpathSync(root);
  return path.join(canonicalRoot(path.dirname(root)), path.basename(root));
}
function journalBinding(operation) {
  return { id: operation.id, projectId: operation.projectId, candidateId: operation.candidateId,
    target: operation.target, releasePath: operation.releasePath, previous: operation.previous,
    qualification: operation.qualification, contractDigest: operation.contractDigest,
    authorityDatabase: realpathSync(operation.authorityDatabase),
    targetDatabase: canonicalRoot(operation.targetDatabase),
    maintenanceRoots: operation.maintenanceRoots.map(canonicalRoot).sort(),
    initialLeaseId: operation.initialLeaseId || operation.leaseId, preparedAt: operation.preparedAt,
    bindingDigest: operation.bindingDigest, orchestration: operation.orchestration || null };
}
function durableDirectory(root) { const fd = openSync(root, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } }
function privateFile(file, repairTemporaryLink = false) {
  let stat = lstatSync(file);
  if (repairTemporaryLink && stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 2 && stat.uid === process.getuid?.()
    && (stat.mode & 0o777) === 0o600) {
    const dir = path.dirname(file); directory(dir);
    if ((lstatSync(dir).mode & 0o777) !== 0o700) blocked("journal_untrusted");
    const names = readdirSync(dir);
    if (names.length > 1024) blocked("history_limit");
    const prefix = `${path.basename(file)}.`;
    const links = names.filter((name) => name.startsWith(prefix) && /^[a-f0-9-]{36}\.tmp$/.test(name.slice(prefix.length)))
      .map((name) => path.join(dir, name)).filter((candidate) => {
        const other = lstatSync(candidate); return other.dev === stat.dev && other.ino === stat.ino && other.isFile() && !other.isSymbolicLink();
      });
    // Exact interrupted create-only link/unlink, never an arbitrary extra link.
    if (links.length !== 1) blocked("journal_untrusted");
    unlinkSync(links[0]); durableDirectory(dir); stat = lstatSync(file);
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid?.()
    || (stat.mode & 0o777) !== 0o600 || stat.size > 65536) blocked("journal_untrusted");
  return JSON.parse(readFileSync(file, "utf8"));
}
function durableJson(file, value, exclusive = false) {
  if (Buffer.byteLength(JSON.stringify(value)) > 65536) blocked("journal_size_limit");
  const next = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(next, "wx", 0o600);
  try { writeFileSync(fd, `${JSON.stringify(value)}\n`); fsyncSync(fd); }
  finally { closeSync(fd); }
  if (exclusive) { linkSync(next, file); unlinkSync(next); }
  else renameSync(next, file);
  durableDirectory(path.dirname(file));
}
function authorityCheckpoint(dir, operation, initialize = false, advance = false, repairTemporaryLink = false) {
  const names = readdirSync(dir).filter((name) => /^authority-\d{8}\.json$/.test(name)).sort();
  if (names.length > 128) blocked("history_limit");
  let prior = null, priorDigest = "";
  for (const [index, name] of names.entries()) {
    const checkpoint = privateFile(path.join(dir, name), repairTemporaryLink);
    if (checkpoint.schemaVersion !== "studioops.runtime-authority-root.v1" || checkpoint.epoch !== index
      || checkpoint.previousDigest !== priorDigest) blocked("authority_checkpoint_changed");
    prior = checkpoint;
    priorDigest = digest(JSON.stringify(checkpoint));
  }
  const source = realpathSync(operation.authorityDatabase);
  const destination = canonicalRoot(operation.targetDatabase);
  if (advance && destination !== source) {
    const stat = lstatSync(destination);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o022)) blocked("authority_root_changed");
  }
  if (!prior && !initialize) blocked("authority_checkpoint_missing");
  if (!prior || advance && prior.authorityDatabase !== destination) {
    if (prior && prior.authorityDatabase !== source) blocked("authority_root_changed");
    const checkpoint = { schemaVersion: "studioops.runtime-authority-root.v1", epoch: names.length,
      previousDigest: priorDigest, authorityDatabase: advance ? destination : source, operationId: operation.id };
    durableJson(path.join(dir, `authority-${String(names.length).padStart(8, "0")}.json`), checkpoint, true);
    prior = checkpoint;
  }
  if (initialize && prior.authorityDatabase !== source) blocked("authority_root_changed");
  return prior;
}
function withJournal(operation, callback, create = false, reclaim = true) {
  if (!/^[a-f0-9-]{36}$/.test(operation.id)) blocked("journal_untrusted");
  if (realpathSync(operation.authorityDatabase) !== realpathSync(path.join(missionControlDataDir(), "mission-control.sqlite3"))) blocked("authority_root_changed");
  directory(operation.target.runtimeRoot);
  const dir = path.join(operation.target.runtimeRoot, ".activation-journal");
  if (!existsSync(dir) && create) { mkdirSync(dir, { mode: 0o700 }); durableDirectory(operation.target.runtimeRoot); }
  directory(dir);
  if ((lstatSync(dir).mode & 0o777) !== 0o700) blocked("journal_untrusted");
  const lock = path.join(dir, "operation.lock");
  // Every call holds the same canonical source database fence. A dead process's
  // short synchronous file lock can therefore be reclaimed without a TOCTOU race.
  if (existsSync(lock)) {
    if (!reclaim) blocked("runtime_operation_conflict");
    const held = privateFile(lock, true);
    if (held.operationId !== operation.id) blocked("runtime_operation_conflict");
    try { process.kill(held.pid, 0); blocked("runtime_operation_conflict"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
    unlinkSync(lock); durableDirectory(dir);
  }
  durableJson(lock, { operationId: operation.id, pid: process.pid }, true);
  try {
    const checkpoint = authorityCheckpoint(dir, operation, create, false, true);
    const file = path.join(dir, `${operation.id}.json`), consumedFile = path.join(dir, `${operation.id}.consumed.json`), closedFile = path.join(dir, `${operation.id}.closed.json`);
    let journal = existsSync(file) ? privateFile(file) : null;
    const binding = journalBinding(operation);
    if (journal && (journal.schemaVersion !== "studioops.runtime-cutover-journal.v1" || !same(journal.binding, binding))) blocked("journal_binding_changed");
    const consumed = existsSync(consumedFile) ? privateFile(consumedFile, true) : null;
    if (consumed && (consumed.schemaVersion !== "studioops.runtime-cutover-consumed.v1" || !same(consumed.binding, binding))) blocked("journal_binding_changed");
    const closed = existsSync(closedFile) ? privateFile(closedFile, true) : null;
    if (closed && (closed.schemaVersion !== "studioops.runtime-cutover-closed.v1" || !same(closed.binding, binding))) blocked("journal_binding_changed");
    return callback({ journal, consumed, closed, checkpoint,
      sealClose() {
        if (closed || !operation.closedAt || !consumed || consumed.outcome !== operation.status || journal?.phase !== operation.status) blocked("recovery_not_permitted");
        durableJson(closedFile, { schemaVersion: "studioops.runtime-cutover-closed.v1", binding, outcome: operation.status, closedAt: operation.closedAt }, true);
      },
      markOrchestration(phase, verifiedServices = undefined) {
        if (consumed || !journal || !operation.orchestration) blocked("recovery_not_permitted");
        journal = { ...journal, orchestrationPhase: phase, effectsStarted: journal.effectsStarted || phase === "staging", ...(verifiedServices ? { verifiedServices } : {}), sequence: journal.sequence + 1, updatedAt: new Date().toISOString() };
        durableJson(file, journal);
      },
      transition(phases, phase) {
        if (consumed || !phases.includes(journal?.phase || "absent")) blocked("journal_transition_rejected");
        journal = { ...journal, schemaVersion: "studioops.runtime-cutover-journal.v1", binding, phase,
          sequence: (journal?.sequence || 0) + 1, leaseId: operation.leaseId,
          cutover: operation.activationQualification ? { qualification: operation.activationQualification,
            observation: operation.activationObservation } : journal?.cutover || null,
          updatedAt: new Date().toISOString() };
        durableJson(file, journal);
      },
      consume(outcome) {
        if (consumed) { if (consumed.outcome !== outcome) blocked("journal_transition_rejected"); return; }
        durableJson(consumedFile, { schemaVersion: "studioops.runtime-cutover-consumed.v1", binding, outcome }, true);
      },
      advanceAuthority() { authorityCheckpoint(dir, operation, false, true); },
    });
  } finally { unlinkSync(lock); durableDirectory(dir); }
}
function mirrors(operation, status, callback = () => {}, releaseLease = false) {
  return withStudioOpsMaintenanceFences(operation.maintenanceRoots, operation.leaseId, operation.authorityDatabase,
    callback, { operation, status, releaseLease, previousLeaseId: operation.previousLeaseId, recoveryLease: operation.recoveryLease });
}
function checkCurrent(operation, allowCandidate = false) {
  const actual = currentTarget(operation.target.runtimeRoot);
  const prior = operation.previous?.releasePath || "";
  if (actual !== prior && !(allowCandidate && actual === operation.releasePath)) blocked("current_changed");
  if (operation.previous && !same(inspectRuntimeArtifact(operation.target.runtimeRoot, prior), operation.previous)) blocked("previous_runtime_changed");
  return actual;
}
function checkCandidate(operation) {
  const { releasePath, ...measured } = inspectRuntimeArtifact(operation.target.runtimeRoot, operation.releasePath);
  if (!same({ projectId: operation.projectId, ...measured }, operation.target)) blocked("artifact_changed");
}
function swap(root, target) {
  const current = path.join(root, "current");
  if (!target) { if (existsSync(current) || currentTarget(root)) unlinkSync(current); return; }
  const next = path.join(root, `.current-${randomUUID()}`);
  symlinkSync(target, next, "dir");
  try { renameSync(next, current); durableDirectory(root); }
  finally { if (existsSync(next)) unlinkSync(next); }
}
const filesystem = Object.freeze({
  prepare(operation, recheck) {
    checkCurrent(operation);
    checkCandidate(operation);
    recheck();
    withJournal(operation, (j) => j.transition(["absent"], "prepared"), true);
  },
  activate(operation, recheck) {
    checkCurrent(operation);
    checkCandidate(operation);
    recheck();
    const undo = () => {
      checkCurrent(operation, true);
      swap(operation.target.runtimeRoot, operation.previous?.releasePath || "");
    };
    withJournal(operation, (j) => {
      j.transition(["prepared"], "swapping");
      try {
        mirrors(operation, "activated", () => { recheck(); swap(operation.target.runtimeRoot, operation.releasePath); });
      } catch (error) { undo(); throw error; }
    });
    return undo;
  },
  assertRecoverable(operation) {
    withJournal(operation, (j) => {
      if (j.consumed || !["prepared", "swapping", "activated", "finishing", "recovering", "recovered", "finishing_rollback"].includes(j.journal?.phase)) blocked("recovery_not_permitted");
      if (["completed", "rolled_back"].includes(operation.status)
        && !["finishing", "finishing_rollback", "recovering"].includes(j.journal.phase)) blocked("recovery_not_permitted");
    });
  },
  recover(operation) {
    // Only the recorded predecessor of this unfinished operation is permitted.
    checkCurrent(operation, true);
    withJournal(operation, (j) => {
      j.transition(["prepared", "swapping", "activated", "finishing", "recovering", "recovered", "finishing_rollback"], "recovering");
      mirrors(operation, "recovered", () => swap(operation.target.runtimeRoot, operation.previous.releasePath));
    });
  },
  confirm(operation) {
    withJournal(operation, (j) => {
      const phase = operation.status === "activated" ? "activated" : "recovered";
      const expected = operation.status === "activated" ? operation.releasePath : operation.previous.releasePath;
      if (currentTarget(operation.target.runtimeRoot) !== expected) blocked("current_changed");
      mirrors(operation, operation.status);
      j.transition(phase === "activated" ? ["swapping"] : ["recovering"], phase);
    });
  },
  finish(operation) {
    withJournal(operation, (j) => {
      const recovered = operation.status === "recovered";
      if (operation.orchestration && j.journal.orchestrationPhase !== (recovered ? "recovery_verified" : "verified")) blocked("service_verification_required");
      if (currentTarget(operation.target.runtimeRoot) !== (recovered ? operation.previous.releasePath : operation.releasePath)) blocked("current_changed");
      j.transition([recovered ? "recovered" : "activated"], recovered ? "finishing_rollback" : "finishing");
      mirrors(operation, recovered ? "rolled_back" : "completed");
    });
  },
  settle(operation) {
    withJournal(operation, (j) => {
      const terminal = operation.status;
      if (j.consumed) { if (j.consumed.outcome !== terminal) blocked("recovery_not_permitted"); }
      else {
        mirrors(operation, terminal);
        if (j.journal.phase !== terminal) j.transition([terminal === "completed" ? "finishing" : "finishing_rollback"], terminal);
        if (terminal === "completed") j.advanceAuthority();
        j.consume(terminal);
      }
      // Installer-owned leases remain in every root until the caller has a
      // durable terminal result. Releasing copies here would race source COMMIT.
    });
  },
});

async function coordinates(input) {
  const configured = (await loadConfig())?.hostedRuntimeRelease || {};
  const projectId = input.projectId || configured.projectId;
  const candidateId = input.candidateId || configured.candidateId;
  if (!projectId || !candidateId) blocked("qualification_missing");
  return { projectId, candidateId };
}
async function admission(target, ids) {
  let adapter;
  try { adapter = await import("./hosted-qa-adapter.js"); }
  catch (error) { if (error.code === "ERR_MODULE_NOT_FOUND") blocked("authority_required"); throw error; }
  return adapter.prepareHostedQaAdmission({ ...ids, productionTarget: target });
}
export async function planRuntimeActivation(runtime, input = {}) {
  try {
    const ids = await coordinates(input);
    const { releasePath, ...measured } = inspectRuntimeArtifact(runtime.runtimeRoot, runtime.releasePath);
    const target = { projectId: ids.projectId, ...measured };
    const prepared = await admission(target, ids);
    const prior = currentTarget(target.runtimeRoot);
    if (!prior) blocked("bootstrap_qualification_missing");
    const previous = inspectRuntimeArtifact(target.runtimeRoot, prior);
    prepared.assertRollback(rollbackIdentity(previous));
    return { eligible: true, reasons: ["qualified"], ...ids, sourceSha: target.sourceSha,
      qualificationDigest: prepared.contractDigest };
  } catch (error) { return { eligible: false, reasons: [error.code || "qualification_unavailable"] }; }
}
export async function prepareRuntimeActivation(runtime, input = {}) {
  if (input.orchestration && orchestrationPlans.get(input.orchestration) !== digest(JSON.stringify(input.orchestration))) blocked("orchestration_untrusted");
  const ids = await coordinates(input);
  const { releasePath, ...measured } = inspectRuntimeArtifact(runtime.runtimeRoot, runtime.releasePath);
  const target = { projectId: ids.projectId, ...measured };
  if (input.orchestration?.source && input.orchestration.source.targetSha !== target.sourceSha) blocked("orchestration_source_mismatch");
  if (input.orchestration) {
    const expectedRoot = input.orchestration.migration?.targetRoot || path.dirname(path.dirname(realpathSync(path.join(missionControlDataDir(), "mission-control.sqlite3"))));
    if (canonicalRoot(input.maintenanceTargetRoot || expectedRoot) !== expectedRoot) blocked("orchestration_root_mismatch");
    if (input.orchestration.migration && !input.maintenanceTargetRoot) blocked("orchestration_root_mismatch");
  }
  const prepared = await admission(target, ids);
  const prior = currentTarget(target.runtimeRoot);
  const previous = prior ? inspectRuntimeArtifact(target.runtimeRoot, prior) : null;
  if (!previous) blocked("bootstrap_qualification_missing");
  prepared.assertRollback(rollbackIdentity(previous));
  const operation = await prepareRuntimeActivationRecord({ ...ids, id: randomUUID(), target, releasePath,
    previous, orchestration: input.orchestration || null, leaseId: input.leaseId, maintenanceRoots: input.maintenanceRoots,
    targetDatabase: input.maintenanceTargetRoot ? path.join(path.resolve(input.maintenanceTargetRoot), "data", "mission-control.sqlite3") : undefined }, prepared, filesystem);
  operations.set(runtime, operation);
  return Object.freeze({ operationId: operation.id, qualification: operation.qualification });
}
function rollbackIdentity({ sourceSha, artifactDigest, provenanceDigest, runtimeDigest }) {
  return { sourceSha, artifactDigest, provenanceDigest, runtimeDigest };
}
export async function activateQualifiedRuntime(runtime, input = {}) {
  if (!operations.has(runtime)) await prepareRuntimeActivation(runtime, input);
  const operation = operations.get(runtime);
  try {
    const prepared = await admission(operation.target, operation);
    prepared.assertRollback(rollbackIdentity(operation.previous));
    await commitRuntimeActivationRecord({ ...operation }, prepared, filesystem);
    await confirmRuntimeActivationRecord(operation, filesystem);
    return { operationId: operation.id, runtimeRoot: operation.target.runtimeRoot, currentTarget: operation.releasePath };
  } catch (error) {
    error.activationOperationId = operation.id;
    if (input.deferCompletion !== true) {
      try {
        await recoverRuntimeActivationRecord(operation, filesystem);
        await confirmRuntimeActivationRecord(operation, filesystem);
        await finishRuntimeActivationRecord(operation, filesystem);
        await settleRuntimeActivationRecord(operation, filesystem);
      } catch (recoveryError) {
        throw new AggregateError([error, recoveryError], `Cutover failed; operation ${operation.id} requires recovery and maintenance remains active.`);
      }
    }
    throw error;
  }
}
export async function recoverQualifiedRuntime(runtime) {
  const operation = operations.get(runtime);
  if (!operation) blocked("recovery_not_permitted");
  if (operation.orchestration) blocked("orchestration_recovery_required");
  await recoverRuntimeActivationRecord(operation, filesystem);
  return confirmRuntimeActivationRecord(operation, filesystem);
}
/** Crash recovery takes only an operation ID. Paths/previous targets come from
 * protected durable state, not a caller-provided runtime descriptor.
 */
export async function recoverRuntimeActivation(operationId) {
  const operation = await getRuntimeActivationOperation(operationId);
  if (!operation) blocked("recovery_not_permitted");
  if (operation.orchestration) blocked("orchestration_recovery_required");
  await recoverRuntimeActivationRecord(operation, filesystem);
  return confirmRuntimeActivationRecord(operation, filesystem);
}
export async function completeRuntimeRecovery(operationId) {
  const operation = await getRuntimeActivationOperation(operationId);
  if (!operation || operation.status !== "recovered") blocked("recovery_not_permitted");
  if (operation.orchestration) blocked("orchestration_recovery_required");
  await finishRuntimeActivationRecord(operation, filesystem);
  return settleRuntimeActivationRecord(operation, filesystem);
}
export async function finishRuntimeActivation(runtime) {
  const operation = operations.get(runtime);
  if (!operation) blocked("recovery_not_permitted");
  await finishRuntimeActivationRecord(operation, filesystem);
  const result = await settleRuntimeActivationRecord(operation, filesystem);
  if (operation.orchestration) await closeAndSealOrchestration(operation);
  return result;
}

export async function pruneQualifiedRuntime(runtime, input = {}) {
  const operation = operations.get(runtime);
  if (!operation) return { status: "deferred", reason: "operation_required" };
  try {
    return withJournal(operation, (j) => {
      if (!j.consumed) blocked("runtime_recovery_retention");
      const dir = path.join(operation.target.runtimeRoot, ".activation-journal");
      if (authorityCheckpoint(dir, operation).authorityDatabase !== realpathSync(operation.authorityDatabase)) blocked("authority_root_changed");
      const releasesRoot = path.join(operation.target.runtimeRoot, "releases");
      const active = currentTarget(operation.target.runtimeRoot);
      if (path.dirname(active) !== releasesRoot) blocked("current_changed");
      const protectedPaths = new Set([active, operation.releasePath]);
      const journals = readdirSync(dir).filter((name) => /^[a-f0-9-]{36}\.json$/.test(name));
      if (journals.length > 128) blocked("history_limit");
      for (const name of journals) {
        const entry = privateFile(path.join(dir, name));
        if (!["completed", "rolled_back"].includes(entry.phase)) {
          protectedPaths.add(entry.binding.releasePath);
          protectedPaths.add(entry.binding.previous?.releasePath);
        }
      }
      const names = readdirSync(releasesRoot).filter((name) => /^[a-f0-9]{40}$/.test(name)).sort().reverse();
      const keep = Math.max(3, Math.min(10, Number(input.keepReleases) || 3));
      for (const name of names.slice(0, keep)) protectedPaths.add(path.join(releasesRoot, name));
      let removed = 0;
      for (const name of names) {
        const release = path.join(releasesRoot, name);
        if (protectedPaths.has(release)) continue;
        directory(release);
        rmSync(release, { recursive: true });
        removed += 1;
      }
      durableDirectory(releasesRoot);
      return { status: "pruned", removed };
    }, false, false);
  } catch (error) { return { status: "deferred", reason: error.code || "retention_unavailable" }; }
}

/** Platform worker/state adapters cannot replace qualification or activation.
 * This sequence is shared by the installer and its hermetic worker fixtures.
 */
export async function runQualifiedRuntimeCutover(runtime, input, adapters) {
  const prepared = await prepareRuntimeActivation(runtime, input);
  console.error(`Runtime operation ${prepared.operationId}; recovery: studioops runtime-recover ${prepared.operationId}`);
  try {
    await markRuntimeOrchestration(runtime, "preparing");
    await adapters.prepare();
    verifyRuntimeServices(input.orchestration, true);
    await markRuntimeOrchestration(runtime, "stopping");
    await adapters.stop();
    await markRuntimeOrchestration(runtime, "stopped");
    await markRuntimeOrchestration(runtime, "staging");
    await adapters.stage();
    const activation = await activateQualifiedRuntime(runtime, { ...input, deferCompletion: true });
    await markRuntimeOrchestration(runtime, "starting");
    await adapters.start();
    await adapters.verify();
    await markRuntimeOrchestration(runtime, "verified");
    await finishRuntimeActivation(runtime);
    return activation;
  } catch (error) {
    try { await reconcileRuntimeOrchestrationCurrent(operations.get(runtime)?.id); }
    catch (recoveryError) {
      const failure = new AggregateError([error, recoveryError], "Runtime cutover recovery could not be verified; maintenance remains active.");
      failure.recoveryFailed = true; failure.activationOperationId = operations.get(runtime)?.id; throw failure;
    }
    throw error;
  }
}

const orchestrationPlans = new WeakMap();
function serviceCommand(args, optional = false) {
  try { return execFileSync("/bin/launchctl", args, { encoding: "utf8", timeout: 15000, maxBuffer: 65536 }); }
  catch (error) { if (optional && Number.isInteger(error.status)) return null; throw error; }
}
function serviceDomain(plan) { if (plan.uid !== process.getuid?.()) blocked("service_owner_changed"); return `gui/${plan.uid}`; }
function serviceFile(file) {
  if (!existsSync(file)) return null;
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o022)
    || stat.size > 32768) blocked("service_file_untrusted");
  return { bytes: readFileSync(file).toString("base64"), mode: stat.mode & 0o777 };
}
function verifyServiceDirectory(plan) {
  if (plan.services.length && realpathSync(plan.launchAgentDir) !== plan.launchAgentDir) blocked("service_path_changed");
  if (plan.services.length) directory(plan.launchAgentDir);
}
function serviceState(plan) {
  verifyServiceDirectory(plan);
  const domain = serviceDomain(plan);
  const disabled = plan.services.length ? serviceCommand(["print-disabled", domain]) : "";
  return plan.services.map((service) => {
    const file = serviceFile(service.path);
    return { label: service.label, fileDigest: file ? digest(JSON.stringify(file)) : null,
      loaded: serviceCommand(["print", `${domain}/${service.label}`], true) !== null,
      disabled: disabled.includes(`"${service.label}" => true`) };
  });
}
/** Read-only snapshot capability: no submitted plist bytes/paths/commands are accepted. */
export function captureRuntimeOrchestration({ kind, labels = [], source = null, targetRoot = null }) {
  if (!["installer", "self-update"].includes(kind) || labels.length > 32 || new Set(labels).size !== labels.length
    || labels.some((label) => !/^com\.codex\.mission-control\.[a-z-]+$/.test(label))) blocked("service_set_untrusted");
  const launchAgentDir = canonicalRoot(path.join(os.homedir(), "Library", "LaunchAgents"));
  const plan = { schemaVersion: "studioops.runtime-orchestration.v1", kind, uid: process.getuid?.(),
    configRoot: realpathSync(missionControlConfigRoot()), launchAgentDir,
    services: labels.map((label) => ({ label, path: path.join(launchAgentDir, `${label}.plist`) })), source: null, migration: null };
  const states = serviceState(plan);
  plan.services = plan.services.map((service, index) => ({ ...service, ...serviceFile(service.path), ...states[index] }));
  if (plan.services.some((service) => service.loaded && !service.bytes)) blocked("service_snapshot_missing");
  if (Buffer.byteLength(JSON.stringify(plan.services)) > 48000) blocked("service_snapshot_too_large");
  if (source) {
    const root = realpathSync(source.root);
    const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 15000 }).trim();
    if (!/^[a-f0-9]{40}$/.test(source.targetSha) || git("status", "--porcelain") || git("rev-parse", "HEAD") !== source.previousSha) blocked("source_changed");
    plan.source = { root, previousSha: source.previousSha, targetSha: source.targetSha, branch: git("symbolic-ref", "HEAD") };
  }
  const authorityRoot = path.dirname(path.dirname(realpathSync(path.join(missionControlDataDir(), "mission-control.sqlite3"))));
  if (targetRoot && canonicalRoot(path.resolve(targetRoot)) !== authorityRoot) {
    const target = canonicalRoot(path.resolve(targetRoot));
    if (existsSync(target) || target === path.dirname(target) || target.startsWith(`${authorityRoot}${path.sep}`)) blocked("migration_target_untrusted");
    directory(path.dirname(target));
    plan.migration = { sourceRoot: authorityRoot, targetRoot: target };
  }
  orchestrationPlans.set(plan, digest(JSON.stringify(plan)));
  return plan;
}
export function stopRuntimeServices(plan) {
  verifyServiceDirectory(plan); const domain = serviceDomain(plan);
  for (const service of plan.services) serviceCommand(["bootout", domain, service.path], true);
  if (serviceState(plan).some((service) => service.loaded)) blocked("services_not_stopped");
}
export function startRuntimeServices(plan, previous = false) {
  verifyServiceDirectory(plan); const domain = serviceDomain(plan);
  for (const service of plan.services) {
    if (previous ? service.loaded : plan.kind === "installer" || service.loaded) {
      serviceCommand(["bootstrap", domain, service.path]);
    }
    serviceCommand([(previous || plan.kind === "self-update") && service.disabled ? "disable" : "enable", `${domain}/${service.label}`]);
  }
}
export function verifyRuntimeServices(plan, previous = false) {
  const actual = serviceState(plan);
  if (actual.some((service, index) => {
    const expected = plan.services[index];
    return service.loaded !== (previous ? expected.loaded : plan.kind === "installer" || expected.loaded)
      || service.disabled !== ((previous || plan.kind === "self-update") && expected.disabled)
      || previous && service.fileDigest !== expected.fileDigest;
  })) blocked("service_verification_failed");
  return actual;
}
export async function markRuntimeOrchestration(runtime, phase) {
  const operation = operations.get(runtime);
  if (!operation?.orchestration) blocked("orchestration_required");
  const verified = phase === "verified" ? verifyRuntimeServices(operation.orchestration) : undefined;
  return runtimeOrchestrationRecord(operation, (current) => withJournal(current, (j) => j.markOrchestration(phase, verified)));
}
function restoreRecordedSource(plan) {
  if (!plan.source) return;
  const source = plan.source;
  if (realpathSync(source.root) !== source.root) blocked("source_changed");
  const git = (...args) => execFileSync("git", ["-C", source.root, ...args], { encoding: "utf8", timeout: 15000 }).trim();
  if (git("status", "--porcelain") || git("symbolic-ref", "HEAD") !== source.branch) blocked("source_changed");
  const current = git("rev-parse", "HEAD");
  if (current === source.previousSha) return;
  if (current !== source.targetSha) blocked("source_changed");
  git("reset", "--keep", source.previousSha);
}
function restoreRecordedPlists(plan) {
  verifyServiceDirectory(plan);
  for (const service of plan.services) {
    serviceFile(service.path);
    if (!service.bytes) { if (existsSync(service.path)) unlinkSync(service.path); }
    else {
      const next = `${service.path}.restore-${randomUUID()}`;
      const fd = openSync(next, "wx", service.mode);
      try { writeFileSync(fd, Buffer.from(service.bytes, "base64")); fchmodSync(fd, service.mode); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(next, service.path);
    }
    durableDirectory(plan.launchAgentDir);
  }
}
/** Called in a fresh process bound to the recorded authority DB, never a target copy. */
export async function reconcileRuntimeOrchestrationCurrent(operationId) {
  let operation = await getRuntimeActivationOperation(operationId);
  if (!operation?.orchestration) blocked("recovery_not_permitted");
  if (operation.closedAt || operation.settledAt) {
    await closeAndSealOrchestration(operation);
    return { operationId, status: operation.status };
  }
  let journal;
  operation = await runtimeOrchestrationRecord({ ...operation, recover: true }, (current) => withJournal(current, (j) => {
    journal = j.journal;
    if (!journal || j.closed) blocked("recovery_not_permitted");
    if (j.checkpoint.authorityDatabase !== current.authorityDatabase && !["completed", "rolled_back"].includes(journal.phase)) blocked("authority_root_changed");
    if (!j.consumed) j.markOrchestration("recovery_started");
  }));
  const plan = operation.orchestration;
  if (["completed", "rolled_back"].includes(journal.phase)) {
    await runtimeOrchestrationRecord(operation, (current) => mirrors(current, current.status));
    // A crash after durable consumption but before the final DB COMMIT can only
    // complete verified bookkeeping; it never regains rollback authority.
    const previous = journal.phase === "rolled_back";
    if (previous) checkCurrent(operation, true); else checkCandidate(operation);
    if (currentTarget(operation.target.runtimeRoot) !== (previous ? operation.previous.releasePath : operation.releasePath)) blocked("current_changed");
    if (previous) verifyRuntimeServices(plan, true);
    else if (!same(serviceState(plan), journal.verifiedServices)) blocked("service_verification_failed");
    await settleRuntimeActivationRecord(operation, filesystem);
  } else {
    if (!journal.effectsStarted && plan.services.some((service) => {
      const actual = serviceFile(service.path); return (actual ? digest(JSON.stringify(actual)) : null) !== service.fileDigest;
    })) blocked("service_snapshot_changed");
    stopRuntimeServices(plan);
    if (plan.migration) {
      const target = plan.migration.targetRoot, quarantine = `${target}.failed-runtime-${operation.id}`;
      if (existsSync(target)) {
        if (!journal.effectsStarted) blocked("migration_target_changed");
        directory(target);
        if (existsSync(quarantine)) blocked("migration_quarantine_conflict");
        // This exact destination was absent at preparation and is protected by
        // the operation's maintenance roots. Never merge or delete its content.
        renameSync(target, quarantine); durableDirectory(path.dirname(target));
      } else if (existsSync(quarantine)) directory(quarantine);
    }
    await recoverRuntimeActivationRecord(operation, filesystem);
    await confirmRuntimeActivationRecord(operation, filesystem);
    if (plan.source && !journal.effectsStarted && execFileSync("git", ["-C", plan.source.root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() !== plan.source.previousSha) blocked("source_changed");
    restoreRecordedSource(plan); restoreRecordedPlists(plan);
    startRuntimeServices(plan, true); verifyRuntimeServices(plan, true);
    await runtimeOrchestrationRecord(operation, (current) => withJournal(current, (j) => j.markOrchestration("recovery_verified")));
    await finishRuntimeActivationRecord(operation, filesystem);
    await settleRuntimeActivationRecord(operation, filesystem);
  }
  await closeAndSealOrchestration(operation);
  return { operationId, status: journal.phase === "completed" ? "completed" : "rolled_back" };
}
async function closeAndSealOrchestration(operation) {
  if (!operation.closedAt) await closeRuntimeOrchestrationRecord(operation, closeOrchestration);
  // The external seal follows source COMMIT. If that COMMIT is interrupted,
  // recovery may only seal completed cleanup; it cannot repeat service effects.
  await sealRuntimeOrchestrationRecord(operation, (current) => withJournal(current, (j) => j.sealClose()));
}
function closeOrchestration(operation) {
  withJournal(operation, (j) => {
    if (j.closed || !j.consumed || j.consumed.outcome !== operation.status || j.journal.phase !== operation.status) blocked("recovery_not_permitted");
    const previous = operation.status === "rolled_back";
    if (currentTarget(operation.target.runtimeRoot) !== (previous ? operation.previous.releasePath : operation.releasePath)) blocked("current_changed");
    if (previous) { checkCurrent(operation, true); verifyRuntimeServices(operation.orchestration, true); }
    else {
      checkCandidate(operation);
      if (!same(serviceState(operation.orchestration), j.journal.verifiedServices)) blocked("service_verification_failed");
    }
    mirrors(operation, operation.status, () => {}, true);
  });
}
/** Supported command accepts only an ID; root and source paths come from the
 * protected runtime journal, then the fixed child imports state at that root. */
export async function reconcileRuntimeOperation(operationId) {
  if (!/^[a-f0-9-]{36}$/.test(operationId || "")) blocked("recovery_not_permitted");
  const root = canonicalRoot(process.env.STUDIOOPS_RUNTIME_ROOT || process.env.MISSION_CONTROL_RUNTIME_ROOT || defaultStudioOpsRuntimeRoot());
  directory(root); const dir = path.join(root, ".activation-journal"); directory(dir);
  const journal = privateFile(path.join(dir, `${operationId}.json`));
  const operation = journal.binding;
  if (operation.id !== operationId || operation.target.runtimeRoot !== root || !operation.orchestration) blocked("recovery_not_permitted");
  if (realpathSync(operation.authorityDatabase) === realpathSync(path.join(missionControlDataDir(), "mission-control.sqlite3"))) return reconcileRuntimeOrchestrationCurrent(operationId);
  const env = { ...process.env, STUDIOOPS_ROOT: path.dirname(path.dirname(operation.authorityDatabase)),
    STUDIOOPS_DATA_DIR: path.dirname(operation.authorityDatabase), STUDIOOPS_CONFIG_ROOT: operation.orchestration.configRoot };
  delete env.STUDIOOPS_MAINTENANCE_LEASE_ID;
  const result = execFileSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), "--recover-current", operationId],
    { env, encoding: "utf8", timeout: 120000, maxBuffer: 65536 });
  return JSON.parse(result);
}
if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === "--recover-current") {
  reconcileRuntimeOrchestrationCurrent(process.argv[3]).then((result) => console.log(JSON.stringify(result))).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
