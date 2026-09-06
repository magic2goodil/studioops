import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { runtimeFixture } from "./runtime-install.test.js";
import { activateRuntime, deployRuntime, restoreRuntimeCurrent } from "../src/runtime-install.js";
import { inspectRuntimeArtifact, planRuntimeActivation, recoverRuntimeActivation } from "../src/runtime-activation.js";
import { mutateState, readState } from "../src/store.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { DATABASE_FILE } from "../src/state-database.js";
import { missionControlConfigRoot } from "../src/runtime-paths.js";
import { buildOwnerQaPacket } from "../src/owner-qa-packet.js";
import { hostedRcDigest } from "../src/hosted-rc-evidence.js";
import { prepareRuntimeActivation, finishRuntimeActivation, completeRuntimeRecovery } from "../src/runtime-activation.js";

const exec = promisify(execFile);

async function qualifiedRuntimeFixture({ skipped = false } = {}) {
  // This factory is provided by C's sealed composition. All admissions use its
  // actual TLS observer and signed machine trust, never an approval callback.
  const { createHostedAdapterFixture } = await import("./hosted-rc-adapters.test.js");
  const { createCandidateEnvelope } = await import("../src/candidate-manifest.js");
  const { normalizeReleaseDecisionObservation } = await import("../src/release-qualification.js");
  const { runHostedQaCommand } = await import("../src/hosted-qa-adapter.js");
  const fixture = await runtimeFixture();
  let hosted;
  try {
  const old = await deployRuntime({ ...fixture, activate: false });
  await symlink(old.releasePath, path.join(fixture.runtimeRoot, "current"));
  await writeFile(path.join(fixture.sourceRoot, "src", "server.js"), "export const candidate = 2;\n");
  await exec("git", ["add", "src/server.js"], { cwd: fixture.sourceRoot });
  await exec("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture", "commit", "-m", "candidate"], { cwd: fixture.sourceRoot });
  const staged = await deployRuntime({ ...fixture, activate: false });
  const { releasePath: ignoredPath, ...measurement } = inspectRuntimeArtifact(fixture.runtimeRoot, staged.releasePath);
  const previous = inspectRuntimeArtifact(fixture.runtimeRoot, old.releasePath);
  const target = { projectId: "project_1", ...measurement };
  const reviews = ["backend", "frontend", "accessibility", "lead"].map((role, i) => ({ id: `review_${role}`, taskId: "task_1", projectId: "project_1",
    stageKey: role, role: `${role}-reviewer`, candidateCycle: 1, subjectSha: staged.version,
    cycle: 1, outcome: skipped && ["frontend", "accessibility"].includes(role) ? "skipped" : "approved", author: `reviewer_${i}`, createdAt: new Date().toISOString() }));
  const candidate = createCandidateEnvelope({ qaBundleId: "qa_bundle_1", manifest: {
    candidateId: "candidate_1", projectId: "project_1", base: { branch: "main", sha: old.version },
    sources: [{ taskId: "task_1", sourceRef: "refs/heads/codex/fixture", headSha: staged.version, candidateCycle: 1,
      reviews: reviews.map((r) => ({ ...r, reviewedAt: r.createdAt })) }],
    integration: { branch: "qa/fixture", sha: staged.version },
    checks: [{ id: "check_1", kind: "local-validation", name: "fixture", outcome: "passed", subjectSha: staged.version,
      evidenceDigest: hostedRcDigest({ test: "regression" }) }],
    preview: { url: "http://127.0.0.1:4174/", status: "healthy", commitSha: staged.version, verifiedAt: new Date().toISOString(),
      attestation: { kind: "header", key: "commit", observedSha: staged.version } },
    assembly: { mode: "atomic", requestedTaskIds: ["task_1"], includedTaskIds: ["task_1"], excludedTaskIds: [] },
  } });
  const project = { id: "project_1", key: "fixture", repoUrl: target.repository,
    ...(skipped ? { deliveryPolicy: { profile: "prototype-fast-lane" } } : {}) };
  const task = { id: "task_1", projectId: project.id, title: "Qualified runtime fixture", status: "qa_review",
    qaBundleId: candidate.qaBundleId, candidateId: candidate.id,
    reviewSubjectSha: staged.version, reviewSubjectCycle: 1, reviewCycle: 1, impactEvidence: { changedFiles: ["src/store.js"] } };
  const bundle = { id: candidate.qaBundleId, projectId: project.id, candidateId: candidate.id,
    manifestDigest: candidate.manifestDigest, integrationBranch: candidate.manifest.integration.branch,
    integrationCommit: staged.version, previewUrl: candidate.manifest.preview.url, status: "ready",
    tasks: [{ id: task.id, title: task.title, prUrl: "", branchName: "", acceptanceCriteria: [] }] };
  candidate.qaPacket = buildOwnerQaPacket({ projects: [project], tasks: [task], reviews }, candidate, { bundle });
  bundle.qaPacket = candidate.qaPacket;
  bundle.packetDigest = candidate.qaPacket.packetDigest;
  candidate.qaDecision = { outcome: "passed", candidateId: candidate.id, ownerQaPacketDigest: candidate.qaPacket.packetDigest };
  await readState();
  const db = new DatabaseSync(DATABASE_FILE);
  const meta = JSON.parse(db.prepare("SELECT payload FROM state_meta WHERE singleton_id=1").get().payload);
  delete meta.selfUpdateLease; meta.runtimeActivationOperations = {};
  db.prepare("UPDATE state_meta SET payload=?, version=version+1").run(JSON.stringify(meta));
  db.prepare("INSERT OR REPLACE INTO projects(id,sequence,key,payload) VALUES (?,?,?,?)").run(project.id, 1, project.key, JSON.stringify(project));
  db.prepare("INSERT OR REPLACE INTO tasks(id,sequence,project_id,status,payload) VALUES (?,?,?,?,?)")
    .run(task.id, 1, project.id, task.status, JSON.stringify(task));
  db.prepare("INSERT OR REPLACE INTO qa_bundles(id,sequence,project_id,status,integration_commit,payload) VALUES (?,?,?,?,?,?)")
    .run(bundle.id, 1, project.id, bundle.status, staged.version, JSON.stringify(bundle));
  db.prepare("INSERT OR REPLACE INTO candidates(id,sequence,project_id,status,manifest_digest,payload) VALUES (?,?,?,?,?,?)")
    .run(candidate.id, 1, project.id, candidate.status, candidate.manifestDigest, JSON.stringify(candidate));
  for (const [i, r] of reviews.entries()) db.prepare("INSERT OR REPLACE INTO reviews(id,sequence,task_id,outcome,created_at,payload) VALUES (?,?,?,?,?,?)")
    .run(r.id, i, r.taskId, r.outcome, r.createdAt, JSON.stringify(r));
  db.close();
  const { reviewStagesForTask } = await import("../src/store.js");
  const required = new Set(reviewStagesForTask(project, task).filter((s) => s.required !== false).map((s) => s.key));
  const reviewStages = { schemaVersion: "studioops.release-review-stages.v1", tasks: [{ taskId: task.id,
    stages: reviews.map((r) => ({ stageId: r.stageKey, workflowRequired: required.has(r.stageKey),
      disposition: r.outcome === "skipped" ? "not_applicable" : "required",
      dispositionDigest: r.outcome === "skipped" ? hostedRcDigest(r) : null })) }] };
  hosted = await createHostedAdapterFixture({ configRoot: missionControlConfigRoot(), candidate, project, reviews, productionTarget: target, reviewStages });
  for (const key of ["sourceSha", "artifactDigest", "provenanceDigest", "runtimeDigest"]) hosted.readiness.rollback[key] = previous[key];
  const contract = hostedRcDigest(hosted.readiness);
  hosted.context.policy.environmentContractDigest = contract;
  hosted.input.evidence.environment.contractDigest = contract;
  hosted.seal();
  await hosted.writeTrust();
  const command = async (action, value) => {
    const file = path.join(fixture.root, `${action}.json`);
    await writeFile(file, JSON.stringify(value), { mode: 0o600 });
    return runHostedQaCommand({ action, projectId: project.id, candidateId: candidate.id, file });
  };
  await command("policy", { policy: hosted.context.policy, proof: hosted.context.policyProof });
  const { packet } = await command("collect", hosted.input);
  const decision = normalizeReleaseDecisionObservation({ schemaVersion: "studioops.release-decision-observation.v2",
    binding: hosted.input.evidence.binding, inputsDigest: packet.inputsDigest, evidenceDigest: hostedRcDigest(hosted.input.evidence),
    policyDigest: hosted.input.evidence.policyDigest, ownerPacketDigest: packet.packetDigest,
    decisionDigest: hostedRcDigest(candidate.qaDecision), actorId: "release-owner", outcome: "approved",
    revocationGeneration: 0, reviews: packet.inputs.reviews, decidedAt: new Date().toISOString() });
  await command("decide", { payload: decision, proof: hosted.proof("decision", decision, "owner") });
  return { ...fixture, staged, old, hosted, target, command,
    input: { projectId: project.id, candidateId: candidate.id },
    cleanup: async () => { await hosted.cleanup(); await rm(fixture.root, { recursive: true, force: true }); } };
  } catch (error) { await hosted?.cleanup(); await rm(fixture.root, { recursive: true, force: true }); throw error; }
}

test("ordinary workflow writes cannot fabricate a runtime recovery operation", async () => {
  const prior = (await readState()).meta.runtimeActivationOperations;
  await assert.rejects(mutateState((state) => {
    state.meta.runtimeActivationOperations = { forged: { status: "prepared", previous: "/arbitrary/release" } };
  }), { code: "authority_required" });
  assert.deepEqual((await readState()).meta.runtimeActivationOperations, prior);
});

test("packaging alone never supplies direct, default-deploy or rollback authority", async () => {
  const fixture = await runtimeFixture();
  try {
    const staged = await deployRuntime({ ...fixture, activate: false });
    const before = await readFile(path.join(staged.releasePath, "studioops-runtime-provenance.v1.json"));
    for (const flags of [{}, { force: true }, { restartAgents: false }, { qualification: { eligible: true } }, { activate: false }]) {
      await assert.rejects(activateRuntime(staged, flags), /Hosted runtime activation blocked/);
      await assert.rejects(readlink(path.join(fixture.runtimeRoot, "current")), { code: "ENOENT" });
    }
    await assert.rejects(deployRuntime(fixture), /Hosted runtime activation blocked/);
    await assert.rejects(restoreRuntimeCurrent({ ...staged, previousCurrentTarget: staged.releasePath }), /recovery_not_permitted/);
    await assert.rejects(recoverRuntimeActivation("unknown-operation"), /recovery_not_permitted/);
    assert.deepEqual(await readFile(path.join(staged.releasePath, "studioops-runtime-provenance.v1.json")), before);
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

test("installer rejects missing qualification before invoking any worker or state adapter", async () => {
  const f = await runtimeFixture();
  try {
    const staged = await deployRuntime({ ...f, activate: false });
    const { runQualifiedRuntimeCutover } = await import("../src/runtime-activation.js");
    const calls = [];
    const adapters = Object.fromEntries(["prepare", "stop", "stage", "start", "verify", "restore", "resume", "verifyPrevious"]
      .map((name) => [name, async () => { calls.push(name); }]));
    await assert.rejects(runQualifiedRuntimeCutover(staged, {}, adapters), /qualification_missing/);
    assert.deepEqual(calls, []);
    await assert.rejects(readlink(path.join(f.runtimeRoot, "current")), { code: "ENOENT" });
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("signed qualification cannot invent an unverified first-install recovery target", async () => {
  const f = await qualifiedRuntimeFixture();
  try {
    await rm(path.join(f.runtimeRoot, "current"));
    await assert.rejects(activateRuntime(f.staged, { ...f.input, prune: false }), /bootstrap_qualification_missing/);
    await assert.rejects(readlink(path.join(f.runtimeRoot, "current")), { code: "ENOENT" });
  } finally { await f.cleanup(); }
});

test("default deploy activation consumes the same exact signed authority", async () => {
  const f = await qualifiedRuntimeFixture();
  try {
    const deployed = await deployRuntime({ sourceRoot: f.sourceRoot, runtimeRoot: f.runtimeRoot, ...f.input, prune: false });
    assert.equal(deployed.version, f.staged.version);
    assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.staged.releasePath);
    assert.equal((await readState()).meta.runtimeActivationOperations[deployed.activation.operationId].status, "completed");
  } finally { await f.cleanup(); }
});

test("runtime measurements include installed dependencies and reject forged tracked payload", async () => {
  const fixture = await runtimeFixture();
  try {
    const staged = await deployRuntime({ ...fixture, activate: false });
    const original = inspectRuntimeArtifact(fixture.runtimeRoot, staged.releasePath);
    await mkdir(path.join(staged.releasePath, "node_modules", "fixture"), { recursive: true });
    await writeFile(path.join(staged.releasePath, "node_modules", "fixture", "index.js"), "export default 1;\n");
    const changed = inspectRuntimeArtifact(fixture.runtimeRoot, staged.releasePath);
    assert.notEqual(changed.artifactDigest, original.artifactDigest);
    assert.notEqual(changed.runtimeDigest, original.runtimeDigest);
    assert.equal(changed.provenanceDigest, original.provenanceDigest);
    await writeFile(path.join(staged.releasePath, "src", "server.js"), "forged\n");
    assert.throws(() => inspectRuntimeArtifact(fixture.runtimeRoot, staged.releasePath), { code: "artifact_mismatch" });
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

test("runtime artifact containment rejects dependency links escaping the release", async () => {
  const fixture = await runtimeFixture();
  try {
    const staged = await deployRuntime({ ...fixture, activate: false });
    await mkdir(path.join(staged.releasePath, "node_modules"));
    await symlink(fixture.sourceRoot, path.join(staged.releasePath, "node_modules", "outside"));
    assert.throws(() => inspectRuntimeArtifact(fixture.runtimeRoot, staged.releasePath), { code: "artifact_link_untrusted" });
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

test("planning reports bounded missing qualification and leaves an existing runtime unchanged", async () => {
  const fixture = await runtimeFixture();
  try {
    const staged = await deployRuntime({ ...fixture, activate: false });
    await symlink(staged.releasePath, path.join(fixture.runtimeRoot, "current"));
    const plan = await planRuntimeActivation(staged);
    assert.equal(plan.eligible, false);
    assert.deepEqual(plan.reasons, ["qualification_missing"]);
    assert.equal(await readlink(path.join(fixture.runtimeRoot, "current")), staged.releasePath);
    await chmod(staged.releasePath, 0o777);
    assert.throws(() => inspectRuntimeArtifact(fixture.runtimeRoot, staged.releasePath), { code: "artifact_directory_untrusted" });
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

test("real signed hosted admission activates once and consumed journals reject stale replay", async () => {
  const f = await qualifiedRuntimeFixture();
  try {
    const prepared = await prepareRuntimeActivation(f.staged, f.input);
    const journalPath = path.join(f.runtimeRoot, ".activation-journal", `${prepared.operationId}.json`);
    const oldJournal = await readFile(journalPath);
    const runtime = await activateRuntime(f.staged, { ...f.input, prune: false });
    assert.equal(runtime.activation.operationId, prepared.operationId);
    assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.staged.releasePath);
    assert.equal((await readState()).meta.runtimeActivationOperations[prepared.operationId].status, "completed");
    await assert.rejects(restoreRuntimeCurrent(f.staged), /recovery_not_permitted/);
    await writeFile(journalPath, oldJournal);
    const db = new DatabaseSync(DATABASE_FILE);
    const meta = JSON.parse(db.prepare("SELECT payload FROM state_meta WHERE singleton_id=1").get().payload);
    meta.runtimeActivationOperations[prepared.operationId].status = "prepared";
    db.prepare("UPDATE state_meta SET payload=?,version=version+1").run(JSON.stringify(meta)); db.close();
    await assert.rejects(recoverRuntimeActivation(prepared.operationId), /recovery_not_permitted/);
    assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.staged.releasePath);
  } finally { await f.cleanup(); }
});

for (const race of ["artifact", "revocation", "lease", "trust"]) test(`prepared cutover rejects ${race} race and keeps previous runtime`, async () => {
  const f = await qualifiedRuntimeFixture();
  try {
    const prepared = await prepareRuntimeActivation(f.staged, f.input);
    if (race === "artifact") {
      await mkdir(path.join(f.staged.releasePath, "node_modules"));
      await writeFile(path.join(f.staged.releasePath, "node_modules", "changed.js"), "changed\n");
    } else if (race === "revocation") {
      const payload = { id: "revoke-fixture", projectId: "project_1", candidateId: "candidate_1", generation: 1,
        reason: "owner_revoked", actorId: "release-owner", observedAt: new Date().toISOString() };
      await f.command("revoke", { payload, proof: f.hosted.proof("revocation", payload, "owner") });
    } else if (race === "lease") {
      const db = new DatabaseSync(DATABASE_FILE);
      const meta = JSON.parse(db.prepare("SELECT payload FROM state_meta WHERE singleton_id=1").get().payload);
      meta.selfUpdateLease.expiresAt = new Date(Date.now() - 1000).toISOString();
      db.prepare("UPDATE state_meta SET payload=?,version=version+1").run(JSON.stringify(meta)); db.close();
    } else {
      f.hosted.trust.projects.project_1.approvedOwnerIds = [];
      await f.hosted.writeTrust();
    }
    await assert.rejects(activateRuntime(f.staged, { ...f.input, prune: false }));
    assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.old.releasePath);
    assert.equal((await readState()).meta.runtimeActivationOperations[prepared.operationId].status, "rolled_back");
    assert.equal((await readState()).meta.selfUpdateLease, undefined);
  } finally { await f.cleanup(); }
});

test("v2 signed applicability qualifies retained source skips only for the current workflow", async () => {
  const f = await qualifiedRuntimeFixture({ skipped: true });
  try {
    const runtime = await activateRuntime(f.staged, { ...f.input, prune: false });
    assert.equal((await readState()).meta.runtimeActivationOperations[runtime.activation.operationId].qualification.schemaVersion,
      "studioops.release-qualification.v2");
    assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.staged.releasePath);
  } finally { await f.cleanup(); }
});

for (const race of ["task-sha", "task-cycle", "task-project", "task-missing", "routing", "review-replacement",
  "review-tie", "review-failed", "review-skipped", "review-revoked", "applicability"]) {
  test(`final runtime fence rejects fresh ${race} after successful hosted observation`, async () => {
    const f = await qualifiedRuntimeFixture({ skipped: race === "applicability" });
    const originalExec = DatabaseSync.prototype.exec;
    let injected = false;
    let observedBefore;
    try {
      const prepared = await prepareRuntimeActivation(f.staged, f.input);
      observedBefore = f.hosted.stats.observations;
      // Test-only I/O scheduling: commit a competing write after the fixed real
      // TLS admission, immediately before the runtime begins its final fence.
      // Neither the admission nor filesystem activation is replaced.
      DatabaseSync.prototype.exec = function (sql) {
        if (!injected && sql === "BEGIN IMMEDIATE") {
          assert.ok(f.hosted.stats.observations > observedBefore);
          injected = true;
          const task = JSON.parse(this.prepare("SELECT payload FROM tasks WHERE id='task_1'").get().payload);
          const project = JSON.parse(this.prepare("SELECT payload FROM projects WHERE id='project_1'").get().payload);
          const review = JSON.parse(this.prepare("SELECT payload FROM reviews WHERE id='review_backend'").get().payload);
          if (race === "task-missing") this.prepare("DELETE FROM tasks WHERE id='task_1'").run();
          else if (race.startsWith("task-")) {
            Object.assign(task, race === "task-sha" ? { reviewSubjectSha: "d".repeat(40) }
              : race === "task-cycle" ? { reviewSubjectCycle: 2 } : { projectId: "wrong-project" });
            this.prepare("UPDATE tasks SET payload=? WHERE id='task_1'").run(JSON.stringify(task));
          } else if (["routing", "applicability"].includes(race)) {
            if (race === "applicability") delete project.deliveryPolicy;
            else project.reviewPipeline = ["backend", "frontend", "accessibility", "lead", "extra"].map((key) =>
              ({ key, role: `${key}-reviewer`, status: `${key}_review`, required: true }));
            this.prepare("UPDATE projects SET payload=? WHERE id='project_1'").run(JSON.stringify(project));
          } else if (race === "review-revoked") {
            this.prepare("UPDATE reviews SET payload=? WHERE id=?").run(JSON.stringify({ ...review, invalidatedAt: new Date().toISOString() }), review.id);
          } else {
            const replacement = { ...review, id: "runtime-race-review", createdAt: race === "review-tie" ? review.createdAt : new Date().toISOString(),
              outcome: race === "review-failed" ? "needs_changes" : race === "review-skipped" ? "skipped" : "approved" };
            this.prepare("INSERT INTO reviews(id,sequence,task_id,outcome,created_at,payload) VALUES (?,?,?,?,?,?)")
              .run(replacement.id, 99, replacement.taskId, replacement.outcome, replacement.createdAt, JSON.stringify(replacement));
          }
        }
        return originalExec.call(this, sql);
      };
      await assert.rejects(activateRuntime(f.staged, { ...f.input, prune: false }));
      assert.equal(injected, true, "race must reach the real runtime SQLite fence");
      assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.old.releasePath);
      const state = await readState();
      assert.equal(state.meta.runtimeActivationOperations[prepared.operationId].status, "rolled_back");
      assert.equal(state.meta.selfUpdateLease, undefined);
    } finally {
      DatabaseSync.prototype.exec = originalExec;
      const db = new DatabaseSync(DATABASE_FILE);
      db.prepare("DELETE FROM reviews WHERE id='runtime-race-review'").run(); db.close();
      await f.cleanup();
    }
  });
}

test("SQLite COMMIT failure after rename restores prior runtime before releasing its fence", async () => {
  const f = await qualifiedRuntimeFixture();
  try {
    const prepared = await prepareRuntimeActivation(f.staged, f.input);
    const db = new DatabaseSync(DATABASE_FILE);
    db.exec(`CREATE TABLE runtime_fixture_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE runtime_fixture_child (id INTEGER REFERENCES runtime_fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER runtime_fixture_commit_failure AFTER UPDATE ON state_meta
      WHEN json_extract(NEW.payload, '$.runtimeActivationOperations."${prepared.operationId}".status') = 'activated'
      BEGIN INSERT INTO runtime_fixture_child VALUES (1); END;`);
    try { await assert.rejects(activateRuntime(f.staged, { ...f.input, prune: false }), /FOREIGN KEY|constraint/i); }
    finally { db.exec("DROP TRIGGER runtime_fixture_commit_failure; DROP TABLE runtime_fixture_child; DROP TABLE runtime_fixture_parent;"); db.close(); }
    assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.old.releasePath);
    assert.equal((await readState()).meta.runtimeActivationOperations[prepared.operationId].status, "rolled_back");
  } finally { await f.cleanup(); }
});

for (const mode of ["source-update", "runtime-drift"]) test(`self-update ${mode} consumes the exact real qualification without a deployment hook`, async () => {
  const f = await qualifiedRuntimeFixture();
  try {
    await exec("git", ["update-ref", "refs/remotes/origin/main", f.staged.version], { cwd: f.sourceRoot });
    if (mode === "source-update") await exec("git", ["reset", "--keep", f.old.version], { cwd: f.sourceRoot });
    const { runSelfUpdate } = await import("../src/self-update.js");
    let hookCalls = 0;
    const report = await runSelfUpdate({ ...f.input, repoPath: f.sourceRoot, runtimeRoot: f.runtimeRoot,
      fetch: false, record: false, notify: false, restartAgents: false,
      deployRuntimeFn: () => { hookCalls += 1; throw new Error("must not be called"); } });
    assert.equal(report.status, "updated", report.reason);
    assert.equal(report.sourceUpdateAvailable, mode === "source-update");
    assert.equal(hookCalls, 0);
    assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.staged.releasePath);
    assert.equal((await exec("git", ["rev-parse", "HEAD"], { cwd: f.sourceRoot })).stdout.trim(), f.staged.version);
  } finally { await f.cleanup(); }
});

for (const scenario of ["success", "qualification-race", "worker-failure", "mirror-commit-failure", "source-commit-failure"]) test(`installer worker adapter ${scenario} preserves protected state and recovery order`, async () => {
  const f = await qualifiedRuntimeFixture();
  const sourceRoot = path.dirname(path.dirname(DATABASE_FILE));
  const targetRoot = path.join(f.root, "migrated-state");
  const { runQualifiedRuntimeCutover } = await import("../src/runtime-activation.js");
  const { acquireStudioOpsMaintenanceLease, releaseStudioOpsMaintenanceLease, migrateLocalStudioOpsState } = await import("../src/local-state-migration.js");
  const { rename, stat } = await import("node:fs/promises");
  const order = [];
  const { lease } = await acquireStudioOpsMaintenanceLease(sourceRoot, { id: `installer_${scenario}` });
  let migration;
  let sourceFault;
  try {
    const work = () => runQualifiedRuntimeCutover(f.staged, { ...f.input, leaseId: lease.id,
      maintenanceRoots: [sourceRoot, targetRoot], maintenanceTargetRoot: targetRoot }, {
      prepare: async () => { order.push("prepare"); },
      stop: async () => { order.push("stop"); },
      stage: async () => {
        order.push("migrate");
        migration = await migrateLocalStudioOpsState({ sourceRoot, targetRoot, credentialsRoot: path.join(f.root, "credentials"),
          legacyHome: path.join(f.root, "legacy"), studioHome: f.root });
        assert.equal((await stat(migration.backupPath)).mode & 0o777, 0o600);
        if (scenario === "qualification-race") f.hosted.stats.mode = "offline";
        if (["mirror-commit-failure", "source-commit-failure"].includes(scenario)) {
          const file = scenario === "source-commit-failure" ? DATABASE_FILE : migration.databasePath;
          const fault = new DatabaseSync(file);
          const id = Object.keys((await readState()).meta.runtimeActivationOperations)[0];
          fault.exec(`CREATE TABLE installer_fixture_parent (id INTEGER PRIMARY KEY);
            CREATE TABLE installer_fixture_child (id INTEGER REFERENCES installer_fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
            CREATE TRIGGER installer_fixture_failure AFTER UPDATE ON state_meta
            WHEN json_extract(NEW.payload, '$.runtimeActivationOperations."${id}".status') = 'activated'
            BEGIN INSERT INTO installer_fixture_child VALUES (1); END;`);
          if (scenario === "source-commit-failure") sourceFault = fault; else fault.close();
        }
      },
      start: async () => { order.push("start"); if (scenario === "worker-failure") throw new Error("fixture worker start failure"); },
      verify: async () => { order.push("verify-new"); },
      restore: async () => { order.push("restore-state"); await rename(targetRoot, `${targetRoot}.quarantined`); },
      resume: async () => { order.push("resume-prior"); assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.old.releasePath); },
      verifyPrevious: async () => { order.push("verify-prior"); },
    });
    if (scenario === "success") {
      await work();
      assert.deepEqual(order, ["prepare", "stop", "migrate", "start", "verify-new"]);
      const targetDb = new DatabaseSync(path.join(targetRoot, "data", "mission-control.sqlite3"), { readOnly: true });
      const meta = JSON.parse(targetDb.prepare("SELECT payload FROM state_meta WHERE singleton_id=1").get().payload); targetDb.close();
      assert.equal(Object.values(meta.runtimeActivationOperations)[0].status, "completed");
      assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.staged.releasePath);
      // The old state root is retired even if its qualification still looks valid.
      await assert.rejects(prepareRuntimeActivation({ ...f.staged }, f.input));
    } else {
      await assert.rejects(work());
      assert.ok(order.indexOf("restore-state") < order.indexOf("resume-prior"));
      assert.equal(order.at(-1), "verify-prior");
      if (["qualification-race", "mirror-commit-failure", "source-commit-failure"].includes(scenario)) assert.equal(order.includes("start"), false);
      assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.old.releasePath);
    }
  } finally {
    if (sourceFault) { sourceFault.exec("DROP TRIGGER installer_fixture_failure; DROP TABLE installer_fixture_child; DROP TABLE installer_fixture_parent;"); sourceFault.close(); }
    await releaseStudioOpsMaintenanceLease(sourceRoot, lease.id);
    await releaseStudioOpsMaintenanceLease(targetRoot, lease.id);
    await f.cleanup();
  }
});

for (const boundary of ["before-prepare-commit", "before-rename", "after-rename", "after-source-commit", "after-confirm", "after-terminal-journal"]) {
  test(`process death at ${boundary} cannot invent activation or rollback authority`, async () => {
    const f = await qualifiedRuntimeFixture();
    const { readdir } = await import("node:fs/promises");
    try {
      // Child-only fault injection terminates the process at real IO boundaries.
      // It never returns fabricated qualification, bypasses TLS, or changes product code.
      const script = `
        import fs from 'node:fs';
        import {syncBuiltinESMExports} from 'node:module';
        import {DatabaseSync} from 'node:sqlite';
        const boundary = ${JSON.stringify(boundary)};
        const rename = fs.renameSync;
        fs.renameSync = function(from,to) {
          const current = String(to).endsWith('/current');
          let phase;
          if (String(to).includes('/.activation-journal/') && String(to).endsWith('.json')) {
            try { phase = JSON.parse(fs.readFileSync(from,'utf8')).phase; } catch {}
          }
          if (current && boundary==='before-rename') process.exit(77);
          const result = rename(from,to);
          if (current && boundary==='after-rename') process.exit(77);
          if (phase==='prepared' && boundary==='before-prepare-commit') process.exit(77);
          if (phase==='activated' && boundary==='after-confirm') process.exit(77);
          if (phase==='completed' && boundary==='after-terminal-journal') process.exit(77);
          return result;
        };
        syncBuiltinESMExports();
        const execute = DatabaseSync.prototype.exec;
        DatabaseSync.prototype.exec = function(sql) {
          const result = execute.call(this,sql);
          if (sql==='COMMIT' && boundary==='after-source-commit') {
            let meta; try { meta=JSON.parse(this.prepare('SELECT payload FROM state_meta WHERE singleton_id=1').get().payload); } catch {}
            if (Object.values(meta?.runtimeActivationOperations||{}).some(op=>op.status==='activated')) process.exit(77);
          }
          return result;
        };
        const {activateRuntime} = await import(${JSON.stringify(new URL("../src/runtime-install.js", import.meta.url).href)});
        await activateRuntime(${JSON.stringify(f.staged)},${JSON.stringify({ ...f.input, prune: false })});
        process.exit(9);
      `;
      await assert.rejects(exec(process.execPath, ["--input-type=module", "-e", script], { env: process.env, timeout: 30000 }), (error) => error.code === 77);
      const dir = path.join(f.runtimeRoot, ".activation-journal");
      const file = (await readdir(dir)).find((name) => /^[a-f0-9-]{36}\.json$/.test(name));
      const journal = JSON.parse(await readFile(path.join(dir, file)));
      const id = journal.binding.id;
      const db = new DatabaseSync(DATABASE_FILE);
      const meta = JSON.parse(db.prepare("SELECT payload FROM state_meta WHERE singleton_id=1").get().payload);
      if (meta.selfUpdateLease) meta.selfUpdateLease.expiresAt = new Date(Date.now() - 1000).toISOString();
      db.prepare("UPDATE state_meta SET payload=?,version=version+1").run(JSON.stringify(meta)); db.close();
      if (boundary === "before-prepare-commit") {
        assert.equal(meta.runtimeActivationOperations[id], undefined);
        await assert.rejects(recoverRuntimeActivation(id), /recovery_not_permitted/);
        assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.old.releasePath);
      } else if (boundary === "after-terminal-journal") {
        await assert.rejects(recoverRuntimeActivation(id), /recovery_not_permitted/);
        assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.staged.releasePath);
      } else {
        await recoverRuntimeActivation(id);
        assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.old.releasePath);
        await completeRuntimeRecovery(id);
        await assert.rejects(recoverRuntimeActivation(id), /recovery_not_permitted/);
      }
    } finally { await f.cleanup(); }
  });
}

for (const blocker of ["worker", "claim"]) test(`final ${blocker} conflict preserves the old runtime and maintenance until safe recovery`, async () => {
  const f = await qualifiedRuntimeFixture();
  const db = new DatabaseSync(DATABASE_FILE);
  try {
    await prepareRuntimeActivation(f.staged, f.input);
    if (blocker === "worker") {
      const run = { id: "runtime_fixture_run", taskId: "task_1", projectId: "project_1", status: "running", role: "builder", group: "builder", startedAt: new Date().toISOString() };
      db.prepare("INSERT INTO runs(id,sequence,project_id,task_id,status,role,updated_at,payload) VALUES (?,?,?,?,?,?,?,?)")
        .run(run.id, 9999, run.projectId, run.taskId, run.status, run.role, run.startedAt, JSON.stringify(run));
    } else {
      const meta = JSON.parse(db.prepare("SELECT payload FROM state_meta WHERE singleton_id=1").get().payload);
      meta.qaIntegrationAttemptClaims = { project_1: { status: "active", expiresAt: new Date(Date.now() + 60000).toISOString() } };
      db.prepare("UPDATE state_meta SET payload=?,version=version+1").run(JSON.stringify(meta));
    }
    await assert.rejects(activateRuntime(f.staged, { ...f.input, prune: false }), /maintenance remains active/);
    assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.old.releasePath);
    assert.ok((await readState()).meta.selfUpdateLease);
    db.prepare("DELETE FROM runs WHERE id='runtime_fixture_run'").run();
    const meta = JSON.parse(db.prepare("SELECT payload FROM state_meta WHERE singleton_id=1").get().payload);
    delete meta.qaIntegrationAttemptClaims;
    db.prepare("UPDATE state_meta SET payload=?,version=version+1").run(JSON.stringify(meta));
    await restoreRuntimeCurrent(f.staged);
    await finishRuntimeActivation(f.staged);
    assert.equal((await readState()).meta.selfUpdateLease, undefined);
  } finally { db.prepare("DELETE FROM runs WHERE id='runtime_fixture_run'").run(); db.close(); await f.cleanup(); }
});
