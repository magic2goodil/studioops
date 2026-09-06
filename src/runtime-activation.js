import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync,
  readSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import { missionControlDataDir } from "./runtime-paths.js";
import { withStudioOpsMaintenanceFences } from "./local-state-migration.js";
import { prepareRuntimeActivationRecord, commitRuntimeActivationRecord, recoverRuntimeActivationRecord,
  confirmRuntimeActivationRecord, finishRuntimeActivationRecord, settleRuntimeActivationRecord,
  getRuntimeActivationOperation } from "./store.js";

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
    bindingDigest: operation.bindingDigest };
}
function durableDirectory(root) { const fd = openSync(root, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } }
function privateFile(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid?.()
    || (stat.mode & 0o777) !== 0o600 || stat.size > 65536) blocked("journal_untrusted");
  return JSON.parse(readFileSync(file, "utf8"));
}
function durableJson(file, value, exclusive = false) {
  const next = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(next, "wx", 0o600);
  try { writeFileSync(fd, `${JSON.stringify(value)}\n`); fsyncSync(fd); }
  finally { closeSync(fd); }
  if (exclusive) { linkSync(next, file); unlinkSync(next); }
  else renameSync(next, file);
  durableDirectory(path.dirname(file));
}
function authorityCheckpoint(dir, operation, initialize = false, advance = false) {
  const names = readdirSync(dir).filter((name) => /^authority-\d{8}\.json$/.test(name)).sort();
  if (names.length > 128) blocked("history_limit");
  let prior = null, priorDigest = "";
  for (const [index, name] of names.entries()) {
    const checkpoint = privateFile(path.join(dir, name));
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
    const held = privateFile(lock);
    if (held.operationId !== operation.id) blocked("runtime_operation_conflict");
    try { process.kill(held.pid, 0); blocked("runtime_operation_conflict"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
    unlinkSync(lock); durableDirectory(dir);
  }
  durableJson(lock, { operationId: operation.id, pid: process.pid }, true);
  try {
    authorityCheckpoint(dir, operation, create);
    const file = path.join(dir, `${operation.id}.json`), consumedFile = path.join(dir, `${operation.id}.consumed.json`);
    let journal = existsSync(file) ? privateFile(file) : null;
    const binding = journalBinding(operation);
    if (journal && (journal.schemaVersion !== "studioops.runtime-cutover-journal.v1" || !same(journal.binding, binding))) blocked("journal_binding_changed");
    const consumed = existsSync(consumedFile) ? privateFile(consumedFile) : null;
    if (consumed && (consumed.schemaVersion !== "studioops.runtime-cutover-consumed.v1" || !same(consumed.binding, binding))) blocked("journal_binding_changed");
    return callback({ journal, consumed,
      transition(phases, phase) {
        if (consumed || !phases.includes(journal?.phase || "absent")) blocked("journal_transition_rejected");
        journal = { schemaVersion: "studioops.runtime-cutover-journal.v1", binding, phase,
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
        j.transition([terminal === "completed" ? "finishing" : "finishing_rollback"], terminal);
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
  const ids = await coordinates(input);
  const { releasePath, ...measured } = inspectRuntimeArtifact(runtime.runtimeRoot, runtime.releasePath);
  const target = { projectId: ids.projectId, ...measured };
  const prepared = await admission(target, ids);
  const prior = currentTarget(target.runtimeRoot);
  const previous = prior ? inspectRuntimeArtifact(target.runtimeRoot, prior) : null;
  if (!previous) blocked("bootstrap_qualification_missing");
  prepared.assertRollback(rollbackIdentity(previous));
  const operation = await prepareRuntimeActivationRecord({ ...ids, id: randomUUID(), target, releasePath,
    previous, leaseId: input.leaseId, maintenanceRoots: input.maintenanceRoots,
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
  await recoverRuntimeActivationRecord(operation, filesystem);
  return confirmRuntimeActivationRecord(operation, filesystem);
}
/** Crash recovery takes only an operation ID. Paths/previous targets come from
 * protected durable state, not a caller-provided runtime descriptor.
 */
export async function recoverRuntimeActivation(operationId) {
  const operation = await getRuntimeActivationOperation(operationId);
  if (!operation) blocked("recovery_not_permitted");
  await recoverRuntimeActivationRecord(operation, filesystem);
  return confirmRuntimeActivationRecord(operation, filesystem);
}
export async function completeRuntimeRecovery(operationId) {
  const operation = await getRuntimeActivationOperation(operationId);
  if (!operation || operation.status !== "recovered") blocked("recovery_not_permitted");
  await finishRuntimeActivationRecord(operation, filesystem);
  return settleRuntimeActivationRecord(operation, filesystem);
}
export async function finishRuntimeActivation(runtime) {
  const operation = operations.get(runtime);
  if (!operation) blocked("recovery_not_permitted");
  await finishRuntimeActivationRecord(operation, filesystem);
  return settleRuntimeActivationRecord(operation, filesystem);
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
  await prepareRuntimeActivation(runtime, input);
  let stopped = false;
  try {
    await adapters.prepare();
    stopped = true;
    await adapters.stop();
    await adapters.stage();
    const activation = await activateQualifiedRuntime(runtime, { ...input, deferCompletion: true });
    await adapters.start();
    await adapters.verify();
    await finishRuntimeActivation(runtime);
    return activation;
  } catch (error) {
    try {
      if (stopped) await adapters.stop();
      await recoverQualifiedRuntime(runtime);
      if (stopped) {
        await adapters.restore();
        await adapters.resume();
        await adapters.verifyPrevious();
      }
      await finishRuntimeActivation(runtime);
    } catch (recoveryError) {
      const failure = new AggregateError([error, recoveryError], "Runtime cutover recovery could not be verified; maintenance remains active.");
      failure.recoveryFailed = true;
      failure.activationOperationId = operations.get(runtime)?.id;
      throw failure;
    }
    throw error;
  }
}
