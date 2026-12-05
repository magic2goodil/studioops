import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";

import { createHermeticTestEnvironment } from "../scripts/test-environment.js";

// The aggregate intentionally shares a temporary control plane between legacy
// files. Runtime idle/lease tests need their own root before any state module
// binds paths, so unrelated queued/running fixtures cannot relax or trip gates.
const runtimeEnvironment = await createHermeticTestEnvironment();
Object.assign(process.env, runtimeEnvironment.env);
test.after(() => runtimeEnvironment.cleanup());
const { runtimeFixture } = await import("./runtime-install.test.js");
const { activateRuntime, deployRuntime, restoreRuntimeCurrent } = await import("../src/runtime-install.js");
const { inspectRuntimeArtifact, planRuntimeActivation, recoverRuntimeActivation } = await import("../src/runtime-activation.js");
const { mutateState, readState } = await import("../src/store.js");
const { DATABASE_FILE } = await import("../src/state-database.js");
const { missionControlConfigRoot } = await import("../src/runtime-paths.js");
const { buildOwnerQaPacket } = await import("../src/owner-qa-packet.js");
const { hostedRcDigest } = await import("../src/hosted-rc-evidence.js");
const { prepareRuntimeActivation, finishRuntimeActivation, completeRuntimeRecovery } = await import("../src/runtime-activation.js");
const { prepareHostedQaAdmission, runHostedQaCommand } = await import("../src/hosted-qa-adapter.js");

const exec = promisify(execFile);

async function qualifiedRuntimeFixture({ skipped = false, installer = false, dependency = false } = {}) {
  // This factory is provided by C's sealed composition. All admissions use its
  // actual TLS observer and signed machine trust, never an approval callback.
  const { createHostedAdapterFixture } = await import("./hosted-rc-adapters.test.js");
  const { createCandidateEnvelope } = await import("../src/candidate-manifest.js");
  const { normalizeReleaseDecisionObservation } = await import("../src/release-qualification.js");
  const { runHostedQaCommand } = await import("../src/hosted-qa-adapter.js");
  const fixture = await runtimeFixture();
  let hosted;
  try {
  if (installer) {
    await mkdir(path.join(fixture.sourceRoot, "deploy", "local"), { recursive: true });
    for (const label of ["com.codex.mission-control.web", "com.codex.mission-control.runner"]) {
      await writeFile(path.join(fixture.sourceRoot, "deploy", "local", `${label}.plist.example`),
        `<plist><dict><key>Label</key><string>${label}</string><key>WorkingDirectory</key><string>__MISSION_CONTROL_REPO__</string><key>ProgramArguments</key><array><string>__NODE_PATH__</string><string>__MISSION_CONTROL_RUNTIME__/src/server.js</string></array></dict></plist>`);
    }
    await exec("git", ["add", "deploy/local"], { cwd: fixture.sourceRoot });
    await exec("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture", "commit", "-m", "installer templates"], { cwd: fixture.sourceRoot });
  }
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
  const project = { id: "project_1", key: "fixture", repoUrl: target.repository, standards: [],
    ...(skipped ? { deliveryPolicy: { profile: "prototype-fast-lane" } } : {}) };
  const task = { id: "task_1", projectId: project.id, title: "Qualified runtime fixture", status: "qa_review",
    qaBundleId: candidate.qaBundleId, candidateId: candidate.id,
    stateVersion: 1, architectureRequired: false, architectureStatus: "not_required", assignedAgentRole: "owner",
    candidateManifestDigest: candidate.manifestDigest, integrationStatus: "ready",
    integrationCommit: staged.version, integrationBranch: candidate.manifest.integration.branch,
    reviewSubjectSha: staged.version, reviewSubjectCycle: 1, reviewCycle: 1, impactEvidence: { changedFiles: ["src/store.js"] } };
  const prerequisite = { id: "task_dependency", projectId: project.id, title: "Verified prerequisite",
    expectedOutcome: "Retain this exact dependency definition", status: "done" };
  if (dependency) task.dependsOnTaskIds = [prerequisite.id];
  const bundle = { id: candidate.qaBundleId, projectId: project.id, candidateId: candidate.id,
    manifestDigest: candidate.manifestDigest, integrationBranch: candidate.manifest.integration.branch,
    integrationCommit: staged.version, previewUrl: candidate.manifest.preview.url, status: "ready",
    tasks: [{ id: task.id, title: task.title, prUrl: "", branchName: "", acceptanceCriteria: [] }] };
  candidate.qaPacket = buildOwnerQaPacket({ projects: [project], tasks: dependency ? [task, prerequisite] : [task], reviews }, candidate, { bundle });
  bundle.qaPacket = candidate.qaPacket;
  bundle.packetDigest = candidate.qaPacket.packetDigest;
  candidate.qaDecision = { outcome: "passed", candidateId: candidate.id, ownerQaPacketDigest: candidate.qaPacket.packetDigest,
    manifestDigest: candidate.manifestDigest, integrationSha: staged.version, taskIds: [task.id],
    author: "Fixture Owner", repositoryVerifiedAt: new Date().toISOString(), decidedAt: new Date().toISOString() };
  await readState();
  const db = new DatabaseSync(DATABASE_FILE);
  const meta = JSON.parse(db.prepare("SELECT payload FROM state_meta WHERE singleton_id=1").get().payload);
  delete meta.selfUpdateLease; meta.runtimeActivationOperations = {};
  db.prepare("UPDATE state_meta SET payload=?, version=version+1").run(JSON.stringify(meta));
  db.prepare("INSERT OR REPLACE INTO projects(id,sequence,key,payload) VALUES (?,?,?,?)").run(project.id, 1, project.key, JSON.stringify(project));
  db.prepare("INSERT OR REPLACE INTO tasks(id,sequence,project_id,status,payload) VALUES (?,?,?,?,?)")
    .run(task.id, 1, project.id, task.status, JSON.stringify(task));
  db.prepare("DELETE FROM tasks WHERE id=?").run(prerequisite.id);
  if (dependency) db.prepare("INSERT INTO tasks(id,sequence,project_id,status,payload) VALUES (?,?,?,?,?)")
    .run(prerequisite.id, 2, project.id, prerequisite.status, JSON.stringify(prerequisite));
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

test("explicit standards adoption preserves historical receipts but blocks every fresh authority path", async () => {
  const f = await qualifiedRuntimeFixture();
  try {
    const admission = await prepareHostedQaAdmission({ ...f.input, productionTarget: f.target });
    const before = await readState();
    const { buildQaReviewList } = await import("../src/qa-review-list.js");
    const currentList = buildQaReviewList(before);
    assert.equal(currentList.tasks.find(row => row.task.id === "task_1").hostedQa.status, "qualified");
    assert.equal(currentList.bundles.find(row => row.bundle.id === "qa_bundle_1").hostedQa.status, "qualified");
    const coordinates = await (await import("../src/store.js")).readHostedQaCoordinates(f.input.projectId, f.input.candidateId);
    assert.ok(admission.assertCurrent(coordinates));
    const store = await import("../src/store.js");
    assert.equal((await store.adoptDefaultProjectStandards(f.input.projectId)).changed, true);
    const after = await readState();
    for (const key of ["candidates", "reviews", "qaBundles", "tasks"]) assert.deepEqual(after[key], before[key], key);
    const view = await store.getCurrentReleaseQualification(f.input.projectId, f.input.candidateId);
    assert.equal(view.qualification, null);
    assert.equal(view.reason, "owner_packet_changed");
    assert.equal(view.historicalDigest, coordinates.record.qualifications.at(-1).digest);
    const status = await runHostedQaCommand({ action: "status", ...f.input });
    assert.equal(status.status, "stale");
    assert.equal(status.reason, "owner_packet_changed");
    assert.equal(status.authority, "display_only");
    const reviewList = buildQaReviewList(after);
    const taskRow = reviewList.tasks.find(row => row.task.id === "task_1");
    assert.equal(taskRow.hostedQa.status, "stale");
    assert.equal(taskRow.hostedQa.reason, "owner_packet_changed");
    assert.equal(taskRow.actionable, false);
    assert.equal(reviewList.bundles.some(row => row.bundle.id === "qa_bundle_1"), false);
    const evidenceDigest = coordinates.record.qualifications.at(-1).qualification.evidenceDigest;
    assert.ok((await store.getHostedRcEvidence(f.input.projectId, f.input.candidateId, evidenceDigest)).evidence);
    const current = await store.readHostedQaCoordinates(f.input.projectId, f.input.candidateId);
    assert.throws(() => admission.assertCurrent(current), /no longer matches/);
    await assert.rejects(store.recordReleaseQualification({ ...f.input,
      expectedVersion: current.record.version, evidenceDigest }, admission.authority), /no longer matches/);
    await assert.rejects(runHostedQaCommand({ action: "verify", ...f.input }), /no longer matches/);
    await assert.rejects(prepareRuntimeActivation(f.staged, f.input), /no longer matches/);
    assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.old.releasePath);
    assert.deepEqual((await readState()).candidates, before.candidates);
    assert.equal(Object.keys((await readState()).meta.runtimeActivationOperations).length, 0);
  } finally { await f.cleanup(); }
});

test("a current owner packet with a direct dependency still authorizes exact activation", async () => {
  const f = await qualifiedRuntimeFixture({ dependency: true });
  try {
    const coordinates = await (await import("../src/store.js")).readHostedQaCoordinates(f.input.projectId, f.input.candidateId);
    assert.ok(coordinates.bundle);
    assert.ok(coordinates.dependencyTasks.some(task => task.id === "task_dependency"));
    await activateRuntime(f.staged, { ...f.input, prune: false });
    assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.staged.releasePath);
  } finally { await f.cleanup(); }
});

test("changed project requirements cannot block recovery of the recorded verified predecessor", async () => {
  const f = await qualifiedRuntimeFixture({ dependency: true });
  try {
    const prepared = await prepareRuntimeActivation(f.staged, f.input);
    const db = new DatabaseSync(DATABASE_FILE);
    try {
      const project = JSON.parse(db.prepare("SELECT payload FROM projects WHERE id='project_1'").get().payload);
      project.standards = ["docs/NEXT_PROJECT_POLICY.md"];
      db.prepare("UPDATE projects SET payload=? WHERE id=?").run(JSON.stringify(project), project.id);
    } finally { db.close(); }
    await recoverRuntimeActivation(prepared.operationId);
    await completeRuntimeRecovery(prepared.operationId);
    assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.old.releasePath);
    const state = await readState();
    assert.deepEqual(state.projects[0].standards, ["docs/NEXT_PROJECT_POLICY.md"]);
    assert.equal(state.meta.runtimeActivationOperations[prepared.operationId].status, "rolled_back");
    assert.equal(state.meta.selfUpdateLease, undefined);
  } finally { await f.cleanup(); }
});

for (const race of ["task-sha", "task-cycle", "task-project", "task-missing", "routing", "review-replacement",
  "review-tie", "review-failed", "review-skipped", "review-revoked", "applicability", "standards", "owner-bundle", "dependency"]) {
  test(`final runtime fence rejects fresh ${race} after successful hosted observation`, async () => {
    const f = await qualifiedRuntimeFixture({ skipped: race === "applicability", dependency: race === "dependency" });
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
          if (race === "standards") {
            project.standards = ["docs/NEW_REQUIREMENTS.md"];
            this.prepare("UPDATE projects SET payload=? WHERE id=?").run(JSON.stringify(project), project.id);
          } else if (race === "owner-bundle") {
            const bundle = JSON.parse(this.prepare("SELECT payload FROM qa_bundles WHERE id='qa_bundle_1'").get().payload);
            bundle.packetDigest = f.hosted.digest("changed-owner-bundle");
            this.prepare("UPDATE qa_bundles SET payload=? WHERE id=?").run(JSON.stringify(bundle), bundle.id);
          } else if (race === "dependency") {
            const dependency = JSON.parse(this.prepare("SELECT payload FROM tasks WHERE id='task_dependency'").get().payload);
            dependency.expectedOutcome = "Changed after the current signed observation";
            this.prepare("UPDATE tasks SET payload=? WHERE id=?").run(JSON.stringify(dependency), dependency.id);
          } else if (race === "task-missing") this.prepare("DELETE FROM tasks WHERE id='task_1'").run();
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
  const { runQualifiedRuntimeCutover, captureRuntimeOrchestration } = await import("../src/runtime-activation.js");
  const { acquireStudioOpsMaintenanceLease, releaseStudioOpsMaintenanceLease, migrateLocalStudioOpsState } = await import("../src/local-state-migration.js");
  const { rename, stat } = await import("node:fs/promises");
  const order = [];
  const { lease } = await acquireStudioOpsMaintenanceLease(sourceRoot, { id: `installer_${scenario}` });
  let migration;
  let sourceFault;
  try {
    const orchestration = captureRuntimeOrchestration({ kind: "installer", labels: [], targetRoot });
    const work = () => runQualifiedRuntimeCutover(f.staged, { ...f.input, orchestration, leaseId: lease.id,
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
      await stat(`${targetRoot}.failed-runtime-${Object.keys((await readState()).meta.runtimeActivationOperations)[0]}`);
      assert.equal((await readState()).meta.selfUpdateLease, undefined);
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

// Process-only service I/O adapter. The child executes the real installer,
// self-update and recovery modules against signed authority and real SQLite.
const serviceProcessPreload = String.raw`
import cp from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
const fixture = JSON.parse(fs.readFileSync(process.env.RUNTIME_SERVICE_FIXTURE, "utf8"));
os.homedir = () => fixture.home;
const point = process.env.RUNTIME_DEATH_POINT;
const save = value => fs.writeFileSync(fixture.stateFile, JSON.stringify(value));
let bootstraps = 0;
function service(args) {
  const state = JSON.parse(fs.readFileSync(fixture.stateFile, "utf8"));
  const label = String(args.at(-1)).split("/").at(-1).replace(/\.plist$/, "");
  if (args[0] === "print-disabled") return Object.entries(state).map(([key,v]) => '"' + key + '" => ' + v.disabled).join("\n");
  if (args[0] === "print") {
    if (!state[label]?.loaded || process.env.RUNTIME_RECOVERY_VERIFY_FAILURE && bootstraps > 0) throw Object.assign(new Error("not loaded"), {status: 3, code: 3});
    return "loaded " + label;
  }
  if (!state[label]) throw new Error("Unrecorded fixture service " + label);
  if (args[0] === "bootout") state[label].loaded = false;
  if (args[0] === "bootstrap") {
    if (!fs.existsSync(args.at(-1))) throw new Error("missing fixture plist");
    state[label].loaded = true; bootstraps += 1;
  }
  if (args[0] === "disable") state[label].disabled = true;
  if (args[0] === "enable") state[label].disabled = false;
  save(state);
  if (point === "partial-bootstrap" && bootstraps === 1) process.exit(77);
  return "";
}
const originalSync = cp.execFileSync, originalAsync = cp.execFile;
cp.execFileSync = function(command,args,options) {
  if (path.basename(command) === "launchctl") return service(args);
  return originalSync.call(this,command,args,options);
};
cp.execFile = function(command,args,options,callback) {
  if (path.basename(command) === "launchctl" || command === "/usr/bin/plutil") {
    try {
      const stdout = command === "/usr/bin/plutil" ? (args[1] === "WorkingDirectory" ? fixture.authorityRoot : "") : service(args);
      queueMicrotask(() => callback(null,stdout,""));
    } catch (error) { queueMicrotask(() => callback(error,"","")); }
    return {};
  }
  // The production fetch command executes against an immutable local fixture
  // remote. Repository identity/provenance still sees its canonical origin.
  if (command === "git" && args[0] === "fetch") args = ["-c","remote.origin.url=" + fixture.remote,...args];
  return originalAsync.call(this,command,args,options,callback);
};
cp.execFile[Symbol.for("nodejs.util.promisify.custom")] = (command,args,options) => new Promise((resolve,reject) => {
  cp.execFile(command,args,options,(error,stdout,stderr) => error ? reject(error) : resolve({stdout,stderr}));
});
const rename = fs.renameSync, link = fs.linkSync;
fs.renameSync = function(from,to) {
  const result = rename.call(this,from,to);
  if (point === "runtime-rename" && String(to) === path.join(fixture.runtimeRoot,"current")) process.exit(77);
  if (String(to).includes(".activation-journal") && String(to).endsWith(".json")) {
    const journal = JSON.parse(fs.readFileSync(to,"utf8"));
    const phases = {"worker-stop":"stopped","migration":"migrated","plist-replacement":"replacing_plists","verification":"verified"};
    if (phases[point] && journal.orchestrationPhase === phases[point]) process.exit(77);
    if (point === "terminal-journal" && journal.phase === "completed") process.exit(77);
  }
  return result;
};
fs.linkSync = function(from,to) {
  const result = link.call(this,from,to);
  if (point === "consumed-journal" && String(to).endsWith(".consumed.json")) process.exit(77);
  return result;
};
const execute = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function(sql) {
  const result = execute.call(this,sql);
  if (sql === "COMMIT" && ["settlement-commit","target-settlement-commit","target-close-commit","source-close-commit"].includes(point)) {
    const dbFile = this.prepare("PRAGMA database_list").all().find(row => row.name === "main")?.file;
    const expected = ["settlement-commit","source-close-commit"].includes(point) ? fixture.authorityRoot : fixture.targetRoot;
    if (dbFile === path.join(expected,"data","mission-control.sqlite3")) {
      const row = this.prepare("SELECT payload FROM state_meta WHERE singleton_id=1").get();
      const operation = Object.values(JSON.parse(row.payload).runtimeActivationOperations || {})[0];
      if (["target-close-commit","source-close-commit"].includes(point) ? operation?.closedAt : operation?.settledAt && !operation.closedAt) process.exit(77);
    }
  }
  if (sql === "COMMIT" && process.env.RUNTIME_RECOVERY_DEATH_POINT) {
    const dbFile = this.prepare("PRAGMA database_list").all().find(row => row.name === "main")?.file;
    const target = process.env.RUNTIME_RECOVERY_DEATH_POINT === "source-lease-commit" ? fixture.authorityRoot : fixture.targetRoot;
    if (dbFile === path.join(target,"data","mission-control.sqlite3")) {
      const row = this.prepare("SELECT payload FROM state_meta WHERE singleton_id=1").get();
      const meta = JSON.parse(row.payload);
      if (String(meta.selfUpdateLease?.ownerPid) === String(process.pid)
        && Object.values(meta.runtimeActivationOperations || {}).some(op => op.status === "completed")) process.exit(77);
    }
  }
  if (sql === "COMMIT" && ["source-commit","target-commit"].includes(point)) {
    const dbFile = this.prepare("PRAGMA database_list").all().find(row => row.name === "main")?.file;
    const expected = path.join(point === "source-commit" ? fixture.authorityRoot : fixture.targetRoot,"data","mission-control.sqlite3");
    if (dbFile === expected) {
      const row = this.prepare("SELECT payload FROM state_meta WHERE singleton_id=1").get();
      if (Object.values(JSON.parse(row.payload).runtimeActivationOperations || {}).some(op => op.status === "activated")) process.exit(77);
    }
  }
  return result;
};
syncBuiltinESMExports();
`;

for (const kind of ["installer", "self-update"]) {
  const points = ["worker-stop", "runtime-rename", "partial-bootstrap", "verification", "source-commit", "terminal-journal", "consumed-journal", "settlement-commit", "source-close-commit",
    ...(kind === "installer" ? ["migration", "plist-replacement", "target-commit", "target-settlement-commit", "target-close-commit"] : [])];
  for (const point of points) test(`orchestration process death: real ${kind} at ${point} recovers in a fresh process`, async () => {
    const f = await qualifiedRuntimeFixture({ installer: true });
    const authorityRoot = path.dirname(path.dirname(DATABASE_FILE));
    const targetRoot = path.join(f.root,"migrated-service-root");
    const home = path.join(f.root,"service-home"), labels = ["com.codex.mission-control.web","com.codex.mission-control.runner"];
    const plistDir = path.join(home,"Library","LaunchAgents");
    const stateFile = path.join(f.root,"service-state.json"), preload = path.join(f.root,"service-preload.mjs");
    const configFile = path.join(missionControlConfigRoot(),"studioops.config.md");
    const priorConfig = await readFile(configFile).catch(() => null);
    const repo = process.cwd();
    try {
      await mkdir(plistDir,{recursive:true,mode:0o700});
      const priorPlists = Object.fromEntries(labels.map(label => [label,'<plist><dict><key>Label</key><string>'+label+'</string><key>WorkingDirectory</key><string>'+authorityRoot+'</string></dict></plist>']));
      for (const label of labels) await writeFile(path.join(plistDir,label+'.plist'),priorPlists[label],{mode:0o640});
      await writeFile(stateFile,JSON.stringify(Object.fromEntries(labels.map(label=>[label,{loaded:true,disabled:false}]))));
      await writeFile(preload,serviceProcessPreload);
      const remote = path.join(f.root,"source-remote.git");
      await exec("git",["clone","--bare",f.sourceRoot,remote]);
      await exec("git",["update-ref","refs/remotes/origin/main",f.staged.version],{cwd:f.sourceRoot});
      await writeFile(configFile,'```json studioops-config\n'+JSON.stringify({hostedRuntimeRelease:f.input})+'\n```\n',{mode:0o600});
      if (kind === "self-update") await exec("git",["reset","--keep",f.old.version],{cwd:f.sourceRoot});
      const fixtureFile = path.join(f.root,"service-fixture.json");
      await writeFile(fixtureFile,JSON.stringify({home,stateFile,authorityRoot,targetRoot,runtimeRoot:f.runtimeRoot,remote}));
      const env = {...process.env,RUNTIME_SERVICE_FIXTURE:fixtureFile,RUNTIME_DEATH_POINT:point,
        STUDIOOPS_ROOT:authorityRoot,STUDIOOPS_DATA_DIR:path.dirname(DATABASE_FILE),STUDIOOPS_CONFIG_ROOT:missionControlConfigRoot(),
        STUDIOOPS_HOME:path.join(f.root,"studio-home"),STUDIOOPS_WORKING_ROOT:targetRoot,STUDIOOPS_MIGRATE_FROM:authorityRoot,
        STUDIOOPS_NODE_PATH:process.execPath,STUDIOOPS_RUNTIME_ROOT:f.runtimeRoot,STUDIOOPS_SOURCE_ROOT:f.sourceRoot,STUDIOOPS_LEGACY_HOME:path.join(f.root,"no-legacy")};
      let args = ["--import",preload,path.join(repo,"scripts/install-launchagents.js"),"install"];
      if (kind === "self-update") {
        const entry = path.join(f.root,"self-update-entry.mjs");
        await writeFile(entry,`import {runSelfUpdate} from ${JSON.stringify(path.join(repo,'src/self-update.js'))};\nconst report=await runSelfUpdate(${JSON.stringify({...f.input,repoPath:f.sourceRoot,runtimeRoot:f.runtimeRoot,fetch:false,record:false,notify:false,restartAgentLabels:labels})}); if(report.status!=="updated") throw new Error(JSON.stringify(report));`);
        args = ["--import",preload,entry];
      }
      await assert.rejects(exec(process.execPath,args,{cwd:f.sourceRoot,env,maxBuffer:65536}), error => {
        assert.equal(error.code,77,String(error.stderr || error.message).slice(-3000)); return true;
      });
      const interruptedMeta = structuredClone((await readState()).meta);
      const operation = Object.values(interruptedMeta.runtimeActivationOperations)[0];
      assert.ok(operation?.orchestration);
      if (point === "source-close-commit") assert.ok(operation.closedAt);
      else assert.equal(operation.closedAt,undefined);
      const { maintenanceWriteBlocker } = await import("../src/state-database.js");
      const { activeSelfUpdateLease } = await import("../src/self-update-lease.js");
      if (point !== "source-close-commit") {
      assert.ok(activeSelfUpdateLease(await readState(),{nowMs:Date.now()+24*60*60*1000}),"prior runtimes must also see maintenance as unexpired");
      assert.ok(maintenanceWriteBlocker(await readState(),{nowMs:Date.now()+24*60*60*1000}),"lease expiry must not clear unresolved orchestration");
      await assert.rejects(mutateState(state=>{state.meta.unrelatedWrite=true;}),{code:"STUDIOOPS_MAINTENANCE"});
      }
      const recoveryEnv = {...env};delete recoveryEnv.RUNTIME_DEATH_POINT;
      // A direct import under a copied target DB must not gain source authority.
      if (kind === "installer" && !["worker-stop"].includes(point)) {
        const copiedDb = path.join(targetRoot,"data","mission-control.sqlite3");
        if (await readFile(copiedDb).catch(()=>null)) {
          await assert.rejects(exec(process.execPath,["--import",preload,path.join(repo,"src/runtime-activation.js"),"--recover-current",operation.id],{
            env:{...recoveryEnv,STUDIOOPS_ROOT:targetRoot,STUDIOOPS_DATA_DIR:path.join(targetRoot,"data")},maxBuffer:65536}));
        }
      }
      const recoverArgs=["--import",preload,path.join(repo,"src/mission-control-cli.js"),"runtime-recover",operation.id];
      if (point === "worker-stop") {
        const planned = JSON.parse((await exec(process.execPath,["--import",preload,path.join(repo,"src/mission-control-cli.js"),"self-update","--plan","--json","--repo",f.sourceRoot],{env:recoveryEnv,maxBuffer:65536})).stdout);
        assert.equal(planned.status,"blocked_runtime_recovery");
        assert.equal(planned.runtimeRecovery.operationId,operation.id);
        await assert.rejects(exec(process.execPath,recoverArgs,{env:{...recoveryEnv,RUNTIME_RECOVERY_VERIFY_FAILURE:"1"},maxBuffer:65536}));
        const uncertain = (await readState()).meta;
        assert.equal(uncertain.runtimeActivationOperations[operation.id].settledAt,undefined);
        assert.ok(uncertain.selfUpdateLease);
        assert.ok(maintenanceWriteBlocker({meta:uncertain},{nowMs:Date.now()+24*60*60*1000}));
      }
      if (kind === "installer" && point !== "worker-stop") {
        recoveryEnv.STUDIOOPS_ROOT=targetRoot; recoveryEnv.STUDIOOPS_DATA_DIR=path.join(targetRoot,"data");
        recoveryEnv.STUDIOOPS_CONFIG_ROOT=targetRoot;
      }
      if (point === "consumed-journal") {
        for (const recoveryPoint of kind === "installer" ? ["source-lease-commit","target-lease-commit"] : ["source-lease-commit"]) {
          const priorLease = (await readState()).meta.selfUpdateLease.id;
          await assert.rejects(exec(process.execPath,recoverArgs,{env:{...recoveryEnv,RUNTIME_RECOVERY_DEATH_POINT:recoveryPoint},maxBuffer:65536}));
          const pending = (await readState()).meta;
          assert.notEqual(pending.selfUpdateLease.id,priorLease);
          assert.equal(pending.runtimeActivationOperations[operation.id].settledAt,undefined);
          if (recoveryPoint === "target-lease-commit") {
            const copied = new DatabaseSync(path.join(targetRoot,"data","mission-control.sqlite3"),{readOnly:true});
            try { assert.equal(JSON.parse(copied.prepare("SELECT payload FROM state_meta WHERE singleton_id=1").get().payload).selfUpdateLease.id,pending.selfUpdateLease.id); }
            finally { copied.close(); }
          }
        }
      }
      const recovered=JSON.parse((await exec(process.execPath,recoverArgs,{env:recoveryEnv,maxBuffer:65536})).stdout);
      const completed=["terminal-journal","consumed-journal","settlement-commit","target-close-commit","source-close-commit"].includes(point);
      assert.equal(recovered.status,completed ? "completed" : "rolled_back");
      assert.equal(await readlink(path.join(f.runtimeRoot,"current")),completed ? f.staged.releasePath : f.old.releasePath);
      assert.ok(Object.values(JSON.parse(await readFile(stateFile,"utf8"))).every(service=>service.loaded));
      if (!completed) for (const label of labels) assert.equal(await readFile(path.join(plistDir,label+'.plist'),"utf8"),priorPlists[label]);
      if (kind === "self-update") assert.equal((await exec("git",["rev-parse","HEAD"],{cwd:f.sourceRoot})).stdout.trim(),completed ? f.staged.version : f.old.version);
      if (kind === "installer" && !completed && point !== "worker-stop") await readFile(path.join(`${targetRoot}.failed-runtime-${operation.id}`,"data","mission-control.sqlite3"));
      const settled=(await readState()).meta;
      assert.ok(settled.runtimeActivationOperations[operation.id].settledAt);
      assert.ok(settled.runtimeActivationOperations[operation.id].closedAt);
      assert.equal(settled.selfUpdateLease,undefined);
      const serviceBeforeReplay=await readFile(stateFile);
      await assert.rejects(exec(process.execPath,recoverArgs,{env:recoveryEnv,maxBuffer:65536}));
      assert.deepEqual(await readFile(stateFile),serviceBeforeReplay);
      const sealFile = path.join(f.runtimeRoot,".activation-journal",`${operation.id}.closed.json`);
      const closureSeal = await readFile(sealFile);
      if (["worker-stop","settlement-commit","source-close-commit"].includes(point)) {
        const db = new DatabaseSync(DATABASE_FILE);
        try {
          db.prepare("UPDATE state_meta SET payload=?,version=version+1 WHERE singleton_id=1").run(JSON.stringify(interruptedMeta));
          const before = db.prepare("SELECT payload,version FROM state_meta WHERE singleton_id=1").get();
          await assert.rejects(exec(process.execPath,recoverArgs,{env:recoveryEnv,maxBuffer:65536}));
          assert.deepEqual(db.prepare("SELECT payload,version FROM state_meta WHERE singleton_id=1").get(),before,"stale copy recovery must not commit even a replacement lease");
        } finally { db.close(); }
        assert.deepEqual(await readFile(stateFile),serviceBeforeReplay);
        assert.deepEqual(await readFile(sealFile),closureSeal);
        assert.equal(await readlink(path.join(f.runtimeRoot,"current")),completed ? f.staged.releasePath : f.old.releasePath);
      }

    } finally {
      if (priorConfig) await writeFile(configFile,priorConfig);else await rm(configFile,{force:true});
      await f.cleanup();
    }
  });
}

for (const outcome of ["blocked", "updated"]) test(`notify-enabled self-update returns ${outcome} report without real notifications`, { skip: process.platform !== "darwin" }, async () => {
  const f = await qualifiedRuntimeFixture();
  try {
    await exec("git", ["update-ref", "refs/remotes/origin/main", f.staged.version], { cwd: f.sourceRoot });
    if (outcome === "blocked") await exec("git", ["checkout", "-b", 'feature/"quoted"'], { cwd: f.sourceRoot });
    const notificationFile = path.join(f.root, "notification-command.json");
    const preload = path.join(f.root, "notification-preload.mjs");
    const entry = path.join(f.root, "notification-entry.mjs");
    await writeFile(preload, `
      import cp from 'node:child_process';
      import fs from 'node:fs';
      import os from 'node:os';
      import {syncBuiltinESMExports} from 'node:module';
      os.homedir = () => ${JSON.stringify(path.join(f.root, "home"))};
      const original = cp.execFile, originalSync = cp.execFileSync;
      cp.execFileSync = function(command,...args) {
        if (String(command).endsWith('/launchctl') || String(command).endsWith('/osascript')) throw new Error('Unexpected service command');
        return originalSync.call(this,command,...args);
      };
      cp.execFile = function(command,args,options,callback) {
        if (String(command).endsWith('/launchctl')) throw new Error('Unexpected service command');
        if (command === '/usr/bin/osascript') {
          fs.writeFileSync(${JSON.stringify(notificationFile)}, JSON.stringify({command,args}));
          queueMicrotask(() => callback(null,'',''));
          return {};
        }
        return original.call(this,command,args,options,callback);
      };
      cp.execFile[Symbol.for('nodejs.util.promisify.custom')] = (command,args,options) => new Promise((resolve,reject) => {
        cp.execFile(command,args,options,(error,stdout,stderr) => error ? reject(error) : resolve({stdout,stderr}));
      });
      syncBuiltinESMExports();
    `);
    await writeFile(entry, `import {runSelfUpdate} from ${JSON.stringify(path.join(process.cwd(), "src/self-update.js"))};
      console.log(JSON.stringify(await runSelfUpdate(${JSON.stringify({ ...f.input, repoPath: f.sourceRoot, runtimeRoot: f.runtimeRoot, fetch: false, record: false, notify: true, restartAgents: false })})));`);
    const report = JSON.parse((await exec(process.execPath, ["--import", preload, entry], { maxBuffer: 65536 })).stdout);
    assert.equal(report.status, outcome === "updated" ? "updated" : "blocked_wrong_branch");
    assert.deepEqual(report.notification, { status: "sent", channel: "macos" });
    const notification = JSON.parse(await readFile(notificationFile, "utf8"));
    assert.equal(notification.command, "/usr/bin/osascript");
    assert.equal(notification.args[0], "-e");
    assert.equal(notification.args.length, 2);
    assert.match(notification.args[1], /^display notification ".*" with title "StudioOps (?:updated|self-update skipped)"$/);
    if (outcome === "blocked") {
      assert.ok(notification.args[1].includes('feature/\\"quoted\\"'), "branch quotes must stay inside the AppleScript string");
      assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.old.releasePath);
      assert.equal(Object.keys((await readState()).meta.runtimeActivationOperations || {}).length, 0);
    } else {
      assert.equal(report.updated, true);
      assert.equal(report.currentCommit, f.staged.version);
      assert.equal(await readlink(path.join(f.runtimeRoot, "current")), f.staged.releasePath);
      const operation = Object.values((await readState()).meta.runtimeActivationOperations)[0];
      assert.equal(operation.status, "completed");
      assert.ok(operation.closedAt);
      assert.equal((await readState()).meta.selfUpdateLease, undefined);
    }
  } finally { await f.cleanup(); }
});
