import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createHermeticTestEnvironment } from "../scripts/test-environment.js";

const isolated = await createHermeticTestEnvironment();
Object.assign(process.env, isolated.env);
test.after(() => isolated.cleanup());
const { createStudioOpsServer } = await import("../src/server.js");
const { readState, readStateReadOnly, mutateState, dependencyGraphErrors } = await import("../src/store.js");
const { DATABASE_FILE } = await import("../src/state-database.js");
const { readinessReport } = await import("../src/operational-readiness.js");
const { dispatchSupervisorActions } = await import("../src/dispatcher.js");
const { createSupervisorReport } = await import("../src/supervisor.js");

test("normal HTTP intake keeps relationships project-local and readiness reads preserve history", async () => {
  const server = createStudioOpsServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = async (pathname, body, method = "POST") => {
    const response = await fetch(origin + pathname, body ? {
      method, headers: { "content-type": "application/json", origin }, body: JSON.stringify(body),
    } : undefined);
    return { response, body: await response.json() };
  };
  try {
    const databaseExisted = existsSync(DATABASE_FILE);
    const live = await request("/api/live");
    assert.equal(live.response.status, 200); assert.equal(live.body.status, "alive");
    assert.equal(existsSync(DATABASE_FILE), databaseExisted, "liveness must not initialize storage");
    assert.equal(live.response.headers.get("x-content-type-options"), "nosniff");
    if (!databaseExisted) {
      const cold = await request("/api/ready");
      assert.equal(cold.response.status, 503);
      assert.equal(cold.body.database.reason, "database_unavailable");
      assert.equal(existsSync(DATABASE_FILE), false, "readiness must not initialize or migrate storage");
    }
    const left = (await request("/api/projects", { key: "fixture-delivery", name: "Delivery fixture" })).body.project;
    const right = (await request("/api/projects", { key: "fixture-operations", name: "Operations fixture" })).body.project;
    assert.ok(left.id); assert.ok(right.id);
    const taskInput = project => ({ project, title: "A concrete fixture repair", type: "bug", status: "ready",
      architectureRequired: false, description: "A bounded source repair", userStory: "As an owner I need a complete handoff",
      expectedOutcome: "A reviewable candidate", acceptanceCriteria: ["Checks pass"], workAreas: ["src/feature.js"],
      affectedSurfaces: ["src/feature.js"], validationPlan: ["node --test test/feature.test.js"], riskClassification: "low",
      privacyNotes: "Synthetic fixture only", securityNotes: "No external services or executor" });
    const dependencyResponse = await request("/api/tasks", taskInput(left.id));
    assert.equal(dependencyResponse.response.status, 201, JSON.stringify(dependencyResponse.body));
    const dependency = dependencyResponse.body.task;
    const child = await request("/api/tasks", { ...taskInput(left.id), parentTaskId: dependency.id, dependsOnTaskIds: [dependency.id] });
    assert.equal(child.response.status, 201); assert.deepEqual(child.body.task.dependsOnTaskIds, [dependency.id]);
    for (const relation of [{ dependsOnTaskIds: [dependency.id] }, { parentTaskId: dependency.id }]) {
      const before = await readState();
      const rejected = await request("/api/tasks", { ...taskInput(right.id), ...relation });
      assert.equal(rejected.response.status, 400);
      assert.match(rejected.body.code, /^cross_project_(dependency|parent)$/);
      assert.equal(rejected.body.diagnostic.sourceProjectId, right.id);
      assert.equal(rejected.body.diagnostic.targetProjectId, left.id);
      assert.deepEqual(await readState(), before, "rejected intake must leave history/accounting/configuration intact");
    }
    const foreign = (await request("/api/tasks", taskInput(right.id))).body.task;
    const beforeUpdate = await readState();
    const rejected = await request(`/api/tasks/${child.body.task.id}`, { dependsOnTaskIds: [foreign.id] }, "PATCH");
    assert.equal(rejected.response.status, 400); assert.equal(rejected.body.code, "cross_project_dependency");
    assert.deepEqual(await readState(), beforeUpdate);
    // Simulate an existing record imported by an earlier version; the normal
    // request adapter must retain its history while rejecting new foreign edges.
    const writer = new DatabaseSync(DATABASE_FILE);
    try {
      const legacy = JSON.parse(writer.prepare("SELECT payload FROM tasks WHERE id=?").get(child.body.task.id).payload);
      legacy.parentTaskId = foreign.id; legacy.dependsOnTaskIds = [foreign.id];
      writer.prepare("UPDATE tasks SET payload=? WHERE id=?").run(JSON.stringify(legacy),legacy.id);
      writer.exec("UPDATE state_meta SET version=version+1 WHERE singleton_id=1");
    } finally { writer.close(); }
    const edited = await request(`/api/tasks/${child.body.task.id}`, { title: "An unrelated legacy title edit" }, "PATCH");
    assert.equal(edited.response.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.task.parentTaskId, foreign.id); assert.deepEqual(edited.body.task.dependsOnTaskIds,[foreign.id]);
    const linked = await request(`/api/tasks/${child.body.task.id}`, { prUrl: "https://github.com/example/fixture/pull/1" }, "PATCH");
    assert.equal(linked.response.status,200,JSON.stringify(linked.body));
    const blockedEdit = await request(`/api/tasks/${child.body.task.id}`, { status: "blocked" }, "PATCH");
    assert.equal(blockedEdit.response.status,200,JSON.stringify(blockedEdit.body));
    const legacyState=await readState(), legacyTask=legacyState.tasks.find(t=>t.id===child.body.task.id);
    assert.ok(dependencyGraphErrors(legacyState,legacyTask).some(error=>error.startsWith("Cross-project parent")));
    assert.ok(dependencyGraphErrors(legacyState,legacyTask).some(error=>error.startsWith("Cross-project dependency")));
    const foreignNext=(await request("/api/tasks",taskInput(right.id))).body.task;
    for (const relation of [{parentTaskId:foreignNext.id},{dependsOnTaskIds:[foreignNext.id]}]) {
      const unchanged=await readState();
      const denied=await request(`/api/tasks/${child.body.task.id}`,relation,"PATCH");
      assert.equal(denied.response.status,400,JSON.stringify(denied.body));assert.deepEqual(await readState(),unchanged);
    }
    const repaired=await request(`/api/tasks/${child.body.task.id}`,{parentTaskId:"",dependsOnTaskIds:[]},"PATCH");
    assert.equal(repaired.response.status,200,JSON.stringify(repaired.body));
    assert.equal(dependencyGraphErrors(await readState(),repaired.body.task).length,0);
    const beforeReads = await readState();
    assert.deepEqual(await readStateReadOnly(),beforeReads,"ordinary whole-state inspection keeps its existing snapshot path");
    const board = await request("/api/state?view=board");
    assert.equal(board.response.status, 200); assert.ok(board.body.hostedQaStatus);
    const ready = await request("/api/ready");
    assert.equal(ready.response.status, 200); assert.equal(ready.body.status, "ready");
    assert.equal(ready.body.authority, "diagnostic_only"); assert.equal(ready.body.queue.observedCount, 0);
    assert.deepEqual(await readState(), beforeReads, "board/readiness observations must be read-only");
    await mutateState(state => { state.meta.operatorPause = { active: true, reason: "Synthetic verification hold" }; });
    const paused = await readState();
    const blocked = await request("/api/ready");
    assert.equal(blocked.response.status, 503); assert.equal(blocked.body.maintenance.reason, "operator_pause");
    assert.deepEqual(await readState(), paused, "status reads cannot clear a hold");
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test("unavailable readiness observation returns a bounded blocked diagnostic", async () => {
  const report = await readinessReport({ readDatabase: () => new Promise(() => {}) });
  assert.equal(report.status, "blocked"); assert.equal(report.reason, "observation_timeout");
  assert.equal(report.authority, "diagnostic_only");
});

test("HTTP readiness uses one ordinary read snapshot across a concurrent WAL pause commit", async () => {
  const before=await readState(), task=before.tasks[0];
  const writer=new DatabaseSync(DATABASE_FILE), original=DatabaseSync.prototype.prepare;
  const meta=writer.prepare("SELECT payload FROM state_meta WHERE singleton_id=1").get().payload;
  const initial=JSON.parse(meta);delete initial.operatorPause;
  writer.prepare("UPDATE state_meta SET payload=?,version=version+1 WHERE singleton_id=1").run(JSON.stringify(initial));
  writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  assert.equal(existsSync(`${DATABASE_FILE}-wal`)?statSync(`${DATABASE_FILE}-wal`).size:0,0);
  let committed=false;
  DatabaseSync.prototype.prepare=function(sql) {
    if (!committed && this!==writer && sql.includes("FROM runs WHERE status = 'queued'")) {
      committed=true;writer.exec("BEGIN IMMEDIATE");
      const paused={...initial,operatorPause:{active:true,reason:"Concurrent fixture pause"}};
      writer.prepare("UPDATE state_meta SET payload=?,version=version+1 WHERE singleton_id=1").run(JSON.stringify(paused));
      const now=new Date(Date.now()-360000).toISOString();
      const run={id:"run_snapshot_fixture",taskId:task.id,projectId:task.projectId,status:"queued",role:"builder",createdAt:now};
      writer.prepare("INSERT INTO runs(id,sequence,project_id,task_id,status,role,updated_at,payload) VALUES (?,?,?,?,?,?,?,?)")
        .run(run.id,99999,run.projectId,run.taskId,run.status,run.role,now,JSON.stringify(run));
      writer.exec("COMMIT");
    }
    return original.call(this,sql);
  };
  const server=createStudioOpsServer();await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const url=`http://127.0.0.1:${server.address().port}/api/ready`;
  try {
    const firstResponse=await fetch(url), first=await firstResponse.json();
    assert.ok(committed);assert.equal(firstResponse.status,200,JSON.stringify(first));
    assert.equal(first.queue.observedCount,0);assert.equal(first.maintenance.reason,"");
    assert.ok(statSync(`${DATABASE_FILE}-wal`).size>0);
    const secondResponse=await fetch(url),second=await secondResponse.json();
    assert.equal(secondResponse.status,503);assert.equal(second.queue.observedCount,1);
    assert.equal(second.maintenance.reason,"operator_pause");
  } finally {
    DatabaseSync.prototype.prepare=original;
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    writer.prepare("DELETE FROM runs WHERE id='run_snapshot_fixture'").run();
    writer.prepare("UPDATE state_meta SET payload=?,version=version+1 WHERE singleton_id=1").run(meta);writer.close();
  }
});

test("dependency admission rechecks persisted legacy links after HTTP metadata edits", async () => {
  const server = createStudioOpsServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = async (pathname, body, method = "POST") => {
    const response = await fetch(origin + pathname, {
      method, headers: { "content-type": "application/json", origin }, body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result));
    return result;
  };
  const taskInput = project => ({ project, title: "Dispatch fixture repair", type: "bug", status: "ready",
    architectureRequired: false, description: "A bounded source repair", userStory: "As an owner I need a complete handoff",
    expectedOutcome: "A reviewable candidate", acceptanceCriteria: ["Checks pass"], workAreas: ["src/feature.js"],
    affectedSurfaces: ["src/feature.js"], validationPlan: ["node --test test/feature.test.js"], riskClassification: "low",
    privacyNotes: "Synthetic fixture only", securityNotes: "No external services or executor" });
  let previousPause;
  try {
    const left = (await request("/api/projects", { key: "fixture-dispatch", name: "Dispatch fixture" })).project;
    const right = (await request("/api/projects", { key: "fixture-other-dispatch", name: "Other dispatch fixture" })).project;
    const dependency = (await request("/api/tasks", taskInput(left.id))).task;
    const target = (await request("/api/tasks", { ...taskInput(left.id), dependsOnTaskIds: [dependency.id] })).task;
    const foreign = (await request("/api/tasks", { ...taskInput(right.id), title: "Undisclosed foreign fixture detail" })).task;
    previousPause = (await readState()).meta.operatorPause;
    // Clear only the isolated test's earlier readiness pause. No live state is used.
    await mutateState(state => { delete state.meta.operatorPause; });
    const setFixture = (id, patch) => {
      const db = new DatabaseSync(DATABASE_FILE);
      try {
        const value = { ...JSON.parse(db.prepare("SELECT payload FROM tasks WHERE id=?").get(id).payload), ...patch };
        db.prepare("UPDATE tasks SET status=?,payload=? WHERE id=?").run(value.status, JSON.stringify(value), id);
        db.exec("UPDATE state_meta SET version=version+1 WHERE singleton_id=1");
      } finally { db.close(); }
    };
    setFixture(dependency.id, { status: "done" });
    const planned = createSupervisorReport(await readState()).actions.find(action => action.taskId === target.id);
    assert.equal(planned.type, "start_builder");
    // The old action was legitimate. Persist a historical invalid link afterward;
    // native dispatch must use current durable coordinates, not the old action.
    setFixture(target.id, { dependsOnTaskIds: [foreign.id] });
    const edited = (await request(`/api/tasks/${target.id}`, { title: "Unrelated legacy metadata edit" }, "PATCH")).task;
    assert.deepEqual(edited.dependsOnTaskIds, [foreign.id]);
    let probes = 0;
    for (const status of ["approved", "merged", "deployed", "done", "closed", "ready", "blocked", "in_progress"]) {
      setFixture(foreign.id, { status });
      const before = await readState();
      const result = await dispatchSupervisorActions([planned], {
        provider: "prompt-outbox", failureIncidents: [], creditPolicy: { enabled: true },
        creditSnapshotProbe: async () => { probes += 1; throw new Error("No telemetry request is permitted"); },
      });
      assert.equal(result.runs.length, 0);
      assert.equal(result.skipped[0].reason, "dependency_project_scope_invalid");
      assert.deepEqual(await readState(), before, "invalid links must not alter runs, history, credit or project settings");
    }
    assert.equal(probes, 0);
    await request(`/api/tasks/${target.id}`, { dependsOnTaskIds: [dependency.id] }, "PATCH");
    setFixture(dependency.id, { status: "ready" });
    const waiting = createSupervisorReport(await readState(), { all: true }).actions.find(action => action.taskId === target.id);
    assert.equal(waiting.type, "waiting_on_dependency");
    const held = await dispatchSupervisorActions([waiting], { provider: "prompt-outbox", failureIncidents: [], creditPolicy: { enabled: false } });
    assert.equal(held.runs.length, 0);
    setFixture(dependency.id, { status: "done" });
    const before = await readState();
    const current = createSupervisorReport(before).actions.find(action => action.taskId === target.id);
    assert.equal(current.type, "start_builder");
    const admitted = await dispatchSupervisorActions([current], { provider: "prompt-outbox", failureIncidents: [], creditPolicy: { enabled: false } });
    assert.equal(admitted.runs.length, 1);
    assert.equal(admitted.runs[0].taskId, target.id);
    assert.equal(admitted.runs[0].status, "queued");
    const after = await readState();
    assert.deepEqual(after.projects, before.projects);
    assert.deepEqual(after.tasks.filter(task => task.projectId === right.id), before.tasks.filter(task => task.projectId === right.id));
  } finally {
    if (previousPause) await mutateState(state => { state.meta.operatorPause = previousPause; });
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});
