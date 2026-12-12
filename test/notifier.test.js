import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import { createHermeticTestEnvironment } from "../scripts/test-environment.js";
import { sanitizedCreditAdmission } from "../src/credit-admission-evidence.js";
import {
  authorizeNotificationOutboxDeliveryInState,
  claimNotificationOutboxInState,
  deliverNotificationOutboxItem,
  enqueueFailureCircuitNotificationsInState,
  enqueueOwnerQaNotificationsInState,
  enqueueReleaseCandidateNotificationsInState,
  escalateDueNotificationsInState,
  notificationForBundle,
  notificationForFailureCircuit,
  notificationForBudgetPause,
  notificationForOwnerQaPacket,
  markBudgetPauseNotificationAttempt,
  notificationForPipelineStall,
  notificationRetryReady,
  planNotifications,
  reconcilePipelineLivenessNotificationInState,
  sendPendingNotifications,
} from "../src/notifier.js";
import { createCandidateEnvelope } from "../src/candidate-manifest.js";

const SOURCE_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);
const INTEGRATION_SHA = "c".repeat(40);

function qaReadyState() {
  const manifest = {
    candidateId: "candidate_1",
    projectId: "project_1",
    base: { branch: "main", sha: BASE_SHA },
    sources: [{
      taskId: "task_1",
      sourceRef: "refs/heads/codex/task-1",
      headSha: SOURCE_SHA,
      candidateCycle: 1,
      reviews: [{
        id: "review_1",
        stageKey: "lead",
        role: "lead-reviewer",
        outcome: "approved",
        subjectSha: SOURCE_SHA,
        candidateCycle: 1,
        reviewedAt: "2026-08-17T00:00:00.000Z",
      }],
    }],
    integration: { branch: "qa/demo", sha: INTEGRATION_SHA },
    checks: [{
      id: "check_1",
      kind: "local-validation",
      name: "npm run check",
      outcome: "passed",
      subjectSha: INTEGRATION_SHA,
      evidenceDigest: `sha256:${"d".repeat(64)}`,
    }],
    preview: {
      url: "http://127.0.0.1:4174/",
      status: "healthy",
      commitSha: INTEGRATION_SHA,
      verifiedAt: "2026-08-17T00:01:00.000Z",
      attestation: { kind: "header", key: "x-studioops-commit", observedSha: INTEGRATION_SHA },
    },
    assembly: { mode: "atomic", requestedTaskIds: ["task_1"], includedTaskIds: ["task_1"], excludedTaskIds: [] },
  };
  const candidate = createCandidateEnvelope({
    qaBundleId: "qa_bundle_1",
    manifest,
    createdAt: "2026-08-17T00:01:00.000Z",
  });
  return {
    projects: [{
      id: "project_1",
      key: "demo",
      repoUrl: "https://github.com/example/demo",
      notificationPolicy: { channels: ["in_app", "macos"], acknowledgementTimeoutMs: 60_000 },
    }],
    tasks: [{
      id: "task_1",
      projectId: "project_1",
      title: "Verify notification handoff",
      status: "qa_review",
      assignedAgentRole: "owner",
      stateVersion: 1,
      acceptanceCriteria: ["The owner receives one exact-SHA QA packet."],
      prUrl: "https://github.com/example/demo/pull/1",
      branchName: "codex/task-1",
      candidateId: candidate.id,
      qaBundleId: "qa_bundle_1",
      candidateManifestDigest: candidate.manifestDigest,
      integrationStatus: "ready",
      integrationCommit: INTEGRATION_SHA,
    }],
    qaBundles: [{
      id: "qa_bundle_1",
      projectId: "project_1",
      candidateId: candidate.id,
      manifestDigest: candidate.manifestDigest,
      status: "ready",
      integrationBranch: "qa/demo",
      integrationCommit: INTEGRATION_SHA,
      previewUrl: "http://127.0.0.1:4174/",
      tasks: [{ id: "task_1", title: "Verify notification handoff" }],
    }],
    candidates: [candidate],
    notificationOutbox: [],
  };
}

function releaseReadyState() {
  const state = qaReadyState();
  state.projects[0].notificationPolicy.channels = ["macos"];
  const candidate = state.candidates[0];
  enqueueOwnerQaNotificationsInState(state, candidate, {
    now: "2026-08-17T00:02:00.000Z",
  });
  state.notificationOutbox = [];
  candidate.status = "release_candidate_ready";
  candidate.qaDecision = {
    outcome: "passed",
    candidateId: candidate.id,
    manifestDigest: candidate.manifestDigest,
    integrationSha: candidate.manifest.integration.sha,
    ownerQaPacketDigest: candidate.qaPacket.packetDigest,
    taskIds: ["task_1"],
    author: "Owner QA",
    repositoryVerifiedAt: "2026-08-17T00:02:30.000Z",
    decidedAt: "2026-08-17T00:02:31.000Z",
  };
  candidate.promotion = {
    branch: "qa/promotion-demo",
    prUrl: "https://github.com/example/demo/pull/42",
    commitSha: INTEGRATION_SHA,
    manifestDigest: candidate.manifestDigest,
  };
  state.tasks[0].status = "user_review";
  Object.assign(state.qaBundles[0], {
    status: "release_candidate_ready",
    qaDecision: candidate.qaDecision,
    promotionBranch: candidate.promotion.branch,
    promotionPrUrl: candidate.promotion.prUrl,
    promotionCommit: candidate.promotion.commitSha,
    promotedTaskIds: ["task_1"],
  });
  return state;
}

test("QA bundles produce one checklist notification with the preview URL", () => {
  const notification = notificationForBundle({
    projectKey: "example-app",
    status: "ready",
    previewUrl: "http://127.0.0.1:4174/",
    tasks: [
      { id: "task_126", title: "Fix map categories" },
      { id: "task_127", title: "Clarify Discover and Map" },
    ],
  });

  assert.equal(notification.title, "StudioOps QA bundle ready");
  assert.match(notification.body, /Ready to test locally: Fix map categories; Clarify Discover and Map/);
  assert.doesNotMatch(notification.body, /task_126|task_127/);
  assert.match(notification.body, /127\.0\.0\.1:4174/);
});

test("release candidates notify with their PR and exhausted notification retries stop", () => {
  const notification = notificationForBundle({
    projectKey: "example-app",
    status: "release_candidate_ready",
    promotionPrUrl: "https://github.com/example/example-app/pull/42",
    tasks: [{ id: "task_126", title: "Fix map categories" }],
  });

  assert.equal(notification.title, "StudioOps release candidate ready");
  assert.match(notification.body, /pull\/42/);
  assert.equal(notificationRetryReady({ notificationStatus: "failed", notificationAttempts: 3 }), false);
  assert.equal(notificationRetryReady({ notificationStatus: "failed", notificationAttempts: 2 }), true);
});

test("release candidates are enqueued on the claimed exact-authority path", async () => {
  const state = releaseReadyState();
  const enqueued = enqueueReleaseCandidateNotificationsInState(state, {
    now: "2026-08-17T00:03:00.000Z",
  });
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].kind, "release_candidate");
  assert.equal(enqueued[0].promotionPrUrl, "https://github.com/example/demo/pull/42");

  let deliveryCalls = 0;
  const report = await sendPendingNotifications({
    state,
    nowMs: Date.parse("2026-08-17T00:03:01.000Z"),
    sendMac: async (notification) => {
      deliveryCalls += 1;
      assert.equal(notification.title, "StudioOps release candidate ready");
      assert.match(notification.body, /pull\/42/);
    },
  });
  assert.equal(deliveryCalls, 1);
  assert.equal(report.sent.length, 1);
  assert.ok(Number.isFinite(Date.parse(state.qaBundles[0].promotionNotifiedAt)));
});

test("release notification authority rejects a promotion PR in another repository", () => {
  const state = releaseReadyState();
  state.candidates[0].promotion.prUrl = "https://github.com/attacker/forged-release/pull/42";
  state.qaBundles[0].promotionPrUrl = state.candidates[0].promotion.prUrl;

  const enqueued = enqueueReleaseCandidateNotificationsInState(state, {
    now: "2026-08-17T00:03:00.000Z",
  });

  assert.deepEqual(enqueued, []);
  assert.deepEqual(state.notificationOutbox, []);
});

test("release notification loses delivery authority when the project repository drifts after enqueue", async () => {
  const state = releaseReadyState();
  const enqueued = enqueueReleaseCandidateNotificationsInState(state, {
    now: "2026-08-17T00:03:00.000Z",
  });
  assert.equal(enqueued.length, 1);
  state.projects[0].repoUrl = "https://github.com/example/other-repository";

  let deliveryCalls = 0;
  const report = await sendPendingNotifications({
    state,
    nowMs: Date.parse("2026-08-17T00:03:01.000Z"),
    sendMac: async () => { deliveryCalls += 1; },
  });

  assert.equal(deliveryCalls, 0);
  assert.equal(report.sent.length, 0);
  assert.equal(state.notificationOutbox[0].status, "acknowledged");
  assert.equal(state.notificationOutbox[0].resolutionReason, "qa_authority_changed");
});

test("a forged release handoff cannot retain delivery authority when every notification mirror is rewritten", async () => {
  const state = releaseReadyState();
  enqueueReleaseCandidateNotificationsInState(state, {
    now: "2026-08-17T00:03:00.000Z",
  });
  const forgedPrUrl = "https://github.com/attacker/forged-release/pull/42";
  state.candidates[0].promotion.prUrl = forgedPrUrl;
  state.qaBundles[0].promotionPrUrl = forgedPrUrl;
  state.notificationOutbox[0].promotionPrUrl = forgedPrUrl;

  let deliveryCalls = 0;
  const report = await sendPendingNotifications({
    state,
    nowMs: Date.parse("2026-08-17T00:03:01.000Z"),
    sendMac: async () => { deliveryCalls += 1; },
  });

  assert.equal(deliveryCalls, 0);
  assert.equal(report.sent.length, 0);
  assert.equal(state.notificationOutbox[0].status, "acknowledged");
  assert.equal(state.notificationOutbox[0].resolutionReason, "qa_authority_changed");
});

test("release delivery rejects stale QA decisions and promotion mirrors after enqueue", async (t) => {
  const cases = [
    ["candidate QA decision", (state) => {
      state.candidates[0].qaDecision.integrationSha = SOURCE_SHA;
    }],
    ["bundle QA decision", (state) => {
      state.qaBundles[0].qaDecision = {
        ...state.qaBundles[0].qaDecision,
        author: "Forged reviewer",
      };
    }],
    ["bundle promotion commit", (state) => {
      state.qaBundles[0].promotionCommit = SOURCE_SHA;
    }],
    ["bundle promoted task membership", (state) => {
      state.qaBundles[0].promotedTaskIds = [];
    }],
  ];

  for (const [name, mutateAuthority] of cases) {
    await t.test(name, async () => {
      const state = releaseReadyState();
      const enqueued = enqueueReleaseCandidateNotificationsInState(state, {
        now: "2026-08-17T00:03:00.000Z",
      });
      assert.equal(enqueued.length, 1);
      mutateAuthority(state);
      let deliveryCalls = 0;
      const report = await sendPendingNotifications({
        state,
        nowMs: Date.parse("2026-08-17T00:03:01.000Z"),
        sendMac: async () => { deliveryCalls += 1; },
      });
      assert.equal(deliveryCalls, 0);
      assert.equal(report.sent.length, 0);
      assert.equal(state.notificationOutbox[0].status, "acknowledged");
      assert.equal(state.notificationOutbox[0].resolutionReason, "qa_authority_changed");
    });
  }
});

test("revocation terminalizes delivered, deferred, and escalated QA notifications", () => {
  const state = releaseReadyState();
  enqueueReleaseCandidateNotificationsInState(state, {
    now: "2026-08-17T00:03:00.000Z",
  });
  const original = state.notificationOutbox[0];
  state.notificationOutbox = ["delivered", "deferred", "escalated"].map((status, index) => ({
    ...structuredClone(original),
    id: `notification_stale_${index}`,
    idempotencyKey: `${original.idempotencyKey}:${status}`,
    status,
    deliveredAt: status === "delivered" ? "2026-08-17T00:03:01.000Z" : "",
    acknowledgementDueAt: status === "delivered" ? "2026-08-17T00:03:02.000Z" : "",
  }));
  state.candidates[0].qaRevocationIntent = { pending: true };

  const escalated = escalateDueNotificationsInState(state, {
    nowMs: Date.parse("2026-08-17T00:04:00.000Z"),
  });

  assert.equal(escalated.length, 0);
  assert.ok(state.notificationOutbox.every((item) => item.status === "acknowledged"));
  assert.ok(state.notificationOutbox.every((item) => item.resolutionReason === "qa_authority_changed"));
  assert.equal(state.notificationOutbox[0].deliveredAt, "2026-08-17T00:03:01.000Z");
});

test("pending release revocation suppresses release-ready delivery before and after claim", async () => {
  const beforeClaim = releaseReadyState();
  beforeClaim.candidates[0].qaRevocationIntent = { pending: true };
  let deliveryCalls = 0;
  const suppressed = await sendPendingNotifications({
    state: beforeClaim,
    nowMs: Date.parse("2026-08-17T00:03:00.000Z"),
    sendMac: async () => { deliveryCalls += 1; },
  });
  assert.equal(deliveryCalls, 0);
  assert.equal(suppressed.pending.length, 0);

  const afterClaim = releaseReadyState();
  const raced = await sendPendingNotifications({
    state: afterClaim,
    nowMs: Date.parse("2026-08-17T00:03:00.000Z"),
    beforeOutboxDelivery: async () => {
      afterClaim.candidates[0].qaRevocationIntent = { pending: true };
    },
    sendMac: async () => { deliveryCalls += 1; },
  });
  assert.equal(deliveryCalls, 0);
  assert.equal(raced.sent.length, 0);
  assert.ok(raced.skipped.some((item) => item.reason === "qa_authority_changed"));
});

test("reassignment suppresses both owner-QA and release notifications", async (t) => {
  for (const [name, createState, enqueue] of [
    ["owner QA", qaReadyState, (state) => enqueueOwnerQaNotificationsInState(state, state.candidates[0], {
      now: "2026-08-17T00:02:00.000Z",
    })],
    ["release", releaseReadyState, (state) => enqueueReleaseCandidateNotificationsInState(state, {
      now: "2026-08-17T00:03:00.000Z",
    })],
  ]) {
    await t.test(name, async () => {
      const state = createState();
      state.projects[0].notificationPolicy.channels = ["macos"];
      assert.equal(enqueue(state).length, 1);
      state.tasks[0].assignedAgentRole = "builder";
      let deliveryCalls = 0;
      const report = await sendPendingNotifications({
        state,
        nowMs: Date.parse("2026-08-17T00:04:00.000Z"),
        sendMac: async () => { deliveryCalls += 1; },
      });
      assert.equal(deliveryCalls, 0);
      assert.equal(report.sent.length, 0);
      assert.equal(state.notificationOutbox[0].status, "acknowledged");
      assert.equal(state.notificationOutbox[0].resolutionReason, "qa_authority_changed");
    });
  }
});

test("QA notification enqueue is manifest-idempotent and desktop text is exact-SHA scoped", () => {
  const state = qaReadyState();
  const candidate = state.candidates[0];
  const first = enqueueOwnerQaNotificationsInState(state, candidate, { now: "2026-08-17T00:02:00.000Z" });
  const second = enqueueOwnerQaNotificationsInState(state, candidate, { now: "2026-08-17T00:03:00.000Z" });

  assert.equal(first.length, 2);
  assert.equal(second.length, 2);
  assert.equal(state.notificationOutbox.length, 2);
  assert.equal(state.qaBundles[0].packetDigest, candidate.qaPacket.packetDigest);
  assert.deepEqual(state.qaBundles[0].qaPacket, candidate.qaPacket);
  assert.deepEqual(candidate.qaPacket.actions.map((item) => item.action), ["pass", "fail", "request_changes", "defer", "open_candidate"]);
  const notification = notificationForOwnerQaPacket(candidate.qaPacket);
  assert.match(notification.body, /Ready to test: Verify notification handoff/);
  assert.match(notification.body, /Approval applies only to tested SHA c{12}/);
  assert.doesNotMatch(notification.body, /127\.0\.0\.1|Users\//);
});

function taskHandoffState() {
  return {
    projects: [{ id: "project_1", key: "demo" }],
    tasks: [{
      id: "task_1",
      projectId: "project_1",
      title: "Owner review",
      status: "user_review",
      reviewSubjectSha: SOURCE_SHA,
      reviewSubjectCycle: 5,
    }],
    runs: [{
      id: "run_1",
      projectId: "project_1",
      taskId: "task_1",
      actionType: "notify_owner",
      group: "owner",
      status: "notified",
      reviewSubjectSha: SOURCE_SHA,
      candidateCycle: 5,
    }],
  };
}

test("legacy task notice suppresses a superseded or unbound notice while preserving subjectless pairs", async () => {
  const state = taskHandoffState();
  const run = state.runs[0];
  state.runs.push(
    { ...run, id: "run_stale_sha", reviewSubjectSha: BASE_SHA },
    { ...run, id: "run_stale_cycle", candidateCycle: 4 },
    { ...run, id: "run_unbound", reviewSubjectSha: "" },
  );
  const plan = await planNotifications({ state });
  assert.deepEqual(plan.pending.map((item) => item.id), [run.id]);
  assert.deepEqual(plan.skipped.map((item) => item.reason), [
    "review_candidate_changed", "review_candidate_changed", "review_candidate_changed",
  ]);

  state.tasks[0].reviewSubjectSha = "";
  assert.deepEqual((await planNotifications({ state })).pending.map((item) => item.id), ["run_unbound"]);
});

test("legacy task handoff rechecks candidate immediately before delivery and records a current send once", async () => {
  const state = taskHandoffState();
  let sent = 0;
  const sendMac = async () => { sent += 1; };
  const report = await sendPendingNotifications({
    state,
    sendMac,
    beforeTaskHandoffDelivery: () => { state.tasks[0].reviewSubjectCycle = 6; },
  });
  assert.equal(sent, 0);
  assert.equal(report.sent.length, 0);
  assert.equal(report.skipped[0].reason, "review_candidate_changed");

  state.tasks[0].reviewSubjectCycle = 5;
  const delivered = await sendPendingNotifications({ state, sendMac });
  assert.equal(sent, 1);
  assert.equal(delivered.sent[0].id, "run_1");
  assert.ok(state.runs[0].externalNotifiedAt);
  const repeat = await sendPendingNotifications({ state, sendMac });
  assert.equal(sent, 1);
  assert.equal(repeat.sent.length, 0);
});

test("an unavailable handoff recheck defers only that notice without spending an attempt", async () => {
  const state = taskHandoffState();
  const run = state.runs[0];
  state.runs.push({ ...run, id: "run_next", taskId: "task_next" });
  state.tasks.push({ ...state.tasks[0], id: "task_next", title: "Next handoff" });
  const deliveries = [];
  const result = await sendPendingNotifications({
    state,
    beforeTaskHandoffDelivery: (item) => {
      if (item.id === run.id) throw new Error("transient read failure");
    },
    sendMac: async (notification) => { deliveries.push(notification); },
  });
  assert.deepEqual(result.skipped, [{ runId: run.id, taskId: run.taskId, reason: "notification_recheck_unavailable" }]);
  assert.deepEqual(result.sent.map((entry) => entry.id), ["run_next"]);
  assert.equal(deliveries.length, 1);
  assert.equal(run.notificationAttempts, undefined);
  assert.equal(run.externalNotifiedAt, undefined);
  const retry = await sendPendingNotifications({ state, sendMac: async () => {} });
  assert.deepEqual(retry.sent.map((entry) => entry.id), [run.id]);
});

test("durable handoffs reload just the current delivery records after planning", async () => {
  const isolated = await createHermeticTestEnvironment();
  try {
    const source = `
      import assert from "node:assert/strict";
      import { mutateState, readState } from ${JSON.stringify(new URL("../src/store.js", import.meta.url).href)};
      import { sendPendingNotifications } from ${JSON.stringify(new URL("../src/notifier.js", import.meta.url).href)};
      const fixture = ${JSON.stringify(taskHandoffState())};
      fixture.tasks.push({ ...fixture.tasks[0], id: "task_next", title: "Next handoff" });
      fixture.runs.push({ ...fixture.runs[0], id: "run_next", taskId: "task_next" });
      for (const task of fixture.tasks) {
        task.status = "in_progress";
        delete task.reviewSubjectSha;
        delete task.reviewSubjectCycle;
      }
      for (const run of fixture.runs) delete run.reviewSubjectSha;
      await mutateState(state => Object.assign(state, fixture));
      const delivered = [];
      const report = await sendPendingNotifications({
        beforeTaskHandoffDelivery: async item => {
          if (item.id !== "run_1") return;
          await mutateState(state => { state.runs.find(run => run.id === "run_1").externalNotifiedAt = "2026-08-17T00:30:00.000Z"; });
        },
        sendMac: async notification => { delivered.push(notification.body); },
      });
      assert.deepEqual(delivered, ["Next handoff"]);
      assert.deepEqual(report.skipped, [{ runId: "run_1", taskId: "task_1", reason: "notification_no_longer_pending" }]);
      const state = await readState();
      assert.equal(state.runs.find(run => run.id === "run_1").notificationAttempts, undefined);
      assert.ok(state.runs.find(run => run.id === "run_next").externalNotifiedAt);
    `;
    await promisify(execFile)(process.execPath, ["--input-type=module", "-e", source], { env: isolated.env, timeout: 30_000 });
  } finally {
    await isolated.cleanup();
  }
});

test("legacy task handoff skips a notice already marked delivered since planning", async () => {
  const state = taskHandoffState();
  const report = await sendPendingNotifications({
    state,
    beforeTaskHandoffDelivery: () => { state.runs[0].externalNotifiedAt = "2026-08-17T00:30:00.000Z"; },
    sendMac: async () => { assert.fail("should not deliver the same notice again"); },
  });
  assert.equal(report.sent.length, 0);
  assert.equal(report.skipped[0].reason, "notification_no_longer_pending");
});

test("canonical owner-QA outbox suppresses the duplicate legacy bundle notification", async () => {
  const state = qaReadyState();
  enqueueOwnerQaNotificationsInState(state, state.candidates[0], {
    now: "2026-08-17T00:02:00.000Z",
  });
  const plan = await planNotifications({ state });
  assert.equal(plan.pending.length, 2);
  assert.ok(plan.pending.every((item) => item.notificationType === "outbox"));
  assert.deepEqual(plan.skipped, [{ bundleId: "qa_bundle_1", reason: "canonical_owner_qa_outbox" }]);
});

test("modern QA bundles never fall through to the legacy notifier when their outbox is missing", async (t) => {
  const cases = [
    ["candidate and manifest identity", (state) => {
      state.candidates = [];
    }],
    ["current packet identity", (state) => {
      const bundle = state.qaBundles[0];
      const candidate = state.candidates[0];
      enqueueOwnerQaNotificationsInState(state, candidate, {
        now: "2026-08-17T00:02:00.000Z",
      });
      delete bundle.candidateId;
      delete bundle.manifestDigest;
      state.candidates = [];
    }],
    ["candidate association", (state) => {
      const bundle = state.qaBundles[0];
      delete bundle.candidateId;
      delete bundle.manifestDigest;
    }],
  ];

  for (const [name, prepare] of cases) {
    await t.test(name, async () => {
      const state = qaReadyState();
      prepare(state);
      state.notificationOutbox = [];
      const plan = await planNotifications({ state });
      assert.equal(plan.pending.length, 0);
      assert.deepEqual(plan.skipped, [{
        bundleId: "qa_bundle_1",
        reason: "canonical_owner_qa_outbox_missing",
      }]);
    });
  }
});

test("a deleted modern QA outbox cannot legacy-send after task authority drifts", async () => {
  const state = qaReadyState();
  state.projects[0].notificationPolicy.channels = ["macos"];
  enqueueOwnerQaNotificationsInState(state, state.candidates[0], {
    now: "2026-08-17T00:02:00.000Z",
  });
  state.notificationOutbox = [];
  state.tasks[0].assignedAgentRole = "builder";
  let deliveryCalls = 0;

  const report = await sendPendingNotifications({
    state,
    sendMac: async () => { deliveryCalls += 1; },
  });

  assert.equal(deliveryCalls, 0);
  assert.equal(report.pending.length, 0);
  assert.deepEqual(report.skipped, [{
    bundleId: "qa_bundle_1",
    reason: "canonical_owner_qa_outbox_missing",
  }]);
});

test("an explicit empty channel list yields no pending notification and no Mac delivery", async () => {
  const state = qaReadyState();
  state.projects[0].notificationPolicy.channels = ["macos"];
  enqueueOwnerQaNotificationsInState(state, state.candidates[0], {
    now: "2026-08-17T00:02:00.000Z",
  });
  let deliveryCalls = 0;

  const report = await sendPendingNotifications({
    state,
    channels: [],
    sendMac: async () => { deliveryCalls += 1; },
  });

  assert.equal(deliveryCalls, 0);
  assert.equal(report.pending.length, 0);
  assert.ok(report.skipped.some((item) => (
    item.notificationId === state.notificationOutbox[0].id
    && item.reason === "notification_channel_disabled"
  )));
});

test("a channel disabled after claim is fenced before the Mac adapter", async () => {
  const state = qaReadyState();
  state.projects[0].notificationPolicy.channels = ["macos"];
  enqueueOwnerQaNotificationsInState(state, state.candidates[0], {
    now: "2026-08-17T00:02:00.000Z",
  });
  let deliveryCalls = 0;

  const report = await sendPendingNotifications({
    state,
    nowMs: Date.parse("2026-08-17T00:03:00.000Z"),
    beforeOutboxDelivery: async () => {
      state.projects[0].notificationPolicy.channels = [];
    },
    sendMac: async () => { deliveryCalls += 1; },
  });

  assert.equal(deliveryCalls, 0);
  assert.equal(report.sent.length, 0);
  assert.ok(report.skipped.some((item) => item.reason === "notification_channel_disabled"));
  assert.equal(state.notificationOutbox[0].status, "acknowledged");
  assert.equal(state.notificationOutbox[0].resolutionReason, "notification_channel_disabled");
});

test("truly legacy QA bundles retain Mac fallback only when that channel is enabled", async () => {
  const state = {
    projects: [{
      id: "project_legacy",
      key: "legacy",
      notificationPolicy: { channels: ["macos"] },
    }],
    qaBundles: [{
      id: "qa_bundle_legacy",
      projectId: "project_legacy",
      projectKey: "legacy",
      status: "ready",
      tasks: [{ id: "task_legacy", title: "Legacy QA task" }],
    }],
    candidates: [],
    notificationOutbox: [],
  };

  const enabled = await planNotifications({ state });
  const disabled = await planNotifications({ state, channels: [] });

  assert.equal(enabled.pending.length, 1);
  assert.equal(enabled.pending[0].notificationType, "qa_bundle");
  assert.equal(disabled.pending.length, 0);
  assert.deepEqual(disabled.skipped, [{
    bundleId: "qa_bundle_legacy",
    reason: "notification_channel_disabled",
  }]);
});

test("stale owner-QA notifications are skipped and terminalized before a claim", async () => {
  const state = qaReadyState();
  enqueueOwnerQaNotificationsInState(state, state.candidates[0], {
    now: "2026-08-17T00:02:00.000Z",
  });
  state.candidates[0].status = "qa_passed";
  state.qaBundles[0].status = "passed";

  const plan = await planNotifications({ state });
  assert.equal(plan.pending.length, 0);
  assert.deepEqual(
    plan.skipped.map((item) => item.reason),
    ["qa_authority_changed", "qa_authority_changed"],
  );
  const claimed = claimNotificationOutboxInState(state, {
    nowMs: Date.parse("2026-08-17T00:03:00.000Z"),
  });
  assert.equal(claimed.length, 0);
  assert.ok(state.notificationOutbox.every((item) => item.status === "acknowledged"));
  assert.ok(state.notificationOutbox.every((item) => item.resolutionReason === "qa_authority_changed"));
});

test("enqueue rejects a stored owner packet after current authority changes", () => {
  const state = qaReadyState();
  enqueueOwnerQaNotificationsInState(state, state.candidates[0], {
    now: "2026-08-17T00:02:00.000Z",
  });
  state.projects[0].key = "changed-after-packet";
  assert.throws(
    () => enqueueOwnerQaNotificationsInState(state, state.candidates[0]),
    /packet no longer matches current project or task definitions/i,
  );
  assert.equal(state.notificationOutbox.length, 2);
});

test("outbox claims are leased, stale claims recover, and active claims do not duplicate", () => {
  const state = qaReadyState();
  enqueueOwnerQaNotificationsInState(state, state.candidates[0], { now: "2026-08-17T00:02:00.000Z" });
  const first = claimNotificationOutboxInState(state, {
    ids: [state.notificationOutbox[0].id],
    nowMs: Date.parse("2026-08-17T00:03:00.000Z"),
    claimLeaseMs: 10_000,
  });
  const duplicate = claimNotificationOutboxInState(state, {
    ids: [state.notificationOutbox[0].id],
    nowMs: Date.parse("2026-08-17T00:03:05.000Z"),
  });
  const recovered = claimNotificationOutboxInState(state, {
    ids: [state.notificationOutbox[0].id],
    nowMs: Date.parse("2026-08-17T00:03:11.000Z"),
  });

  assert.equal(first.length, 1);
  assert.equal(duplicate.length, 0);
  assert.equal(recovered.length, 1);
  assert.notEqual(recovered[0].claimToken, first[0].claimToken);
  assert.equal(recovered[0].attempts, 2);
});

test("pre-delivery authorization atomically acknowledges a claimed packet whose QA authority changed", () => {
  const state = qaReadyState();
  state.projects[0].notificationPolicy.channels = ["macos"];
  enqueueOwnerQaNotificationsInState(state, state.candidates[0], {
    now: "2026-08-17T00:02:00.000Z",
  });
  const [claim] = claimNotificationOutboxInState(state, {
    nowMs: Date.parse("2026-08-17T00:03:00.000Z"),
  });
  state.candidates[0].status = "qa_passed";
  state.qaBundles[0].status = "passed";

  const authorization = authorizeNotificationOutboxDeliveryInState(state, {
    id: claim.id,
    claimToken: claim.claimToken,
    nowMs: Date.parse("2026-08-17T00:03:01.000Z"),
  });

  assert.equal(authorization.authorized, false);
  assert.equal(authorization.reason, "qa_authority_changed");
  assert.equal(state.notificationOutbox[0].status, "acknowledged");
  assert.equal(state.notificationOutbox[0].resolutionReason, "qa_authority_changed");
  assert.equal(state.notificationOutbox[0].claimToken, undefined);
});

test("pre-delivery authorization durably records the exact owning claim", () => {
  const state = qaReadyState();
  state.projects[0].notificationPolicy.channels = ["macos"];
  enqueueOwnerQaNotificationsInState(state, state.candidates[0], {
    now: "2026-08-17T00:02:00.000Z",
  });
  const [claim] = claimNotificationOutboxInState(state, {
    nowMs: Date.parse("2026-08-17T00:03:00.000Z"),
  });

  const authorization = authorizeNotificationOutboxDeliveryInState(state, {
    id: claim.id,
    claimToken: claim.claimToken,
    now: "2026-08-17T00:03:01.000Z",
    nowMs: Date.parse("2026-08-17T00:03:01.000Z"),
  });

  assert.equal(authorization.authorized, true);
  assert.equal(state.notificationOutbox[0].deliveryAuthorizedAt, "2026-08-17T00:03:01.000Z");
  assert.equal(state.notificationOutbox[0].deliveryAuthorizedClaimToken, claim.claimToken);
});

test("a revoked persisted claim cannot reach an external adapter after the worker resumes", async () => {
  const state = qaReadyState();
  state.projects[0].notificationPolicy.channels = ["macos"];
  enqueueOwnerQaNotificationsInState(state, state.candidates[0], {
    now: "2026-08-17T00:02:00.000Z",
  });
  let deliveryCalls = 0;
  let observedClaimToken = "";

  const report = await sendPendingNotifications({
    state,
    nowMs: Date.parse("2026-08-17T00:03:00.000Z"),
    beforeOutboxDelivery: async (claim) => {
      const persisted = state.notificationOutbox.find((item) => item.id === claim.id);
      assert.equal(persisted.status, "attempted");
      assert.equal(persisted.claimToken, claim.claimToken);
      observedClaimToken = claim.claimToken;
      persisted.status = "acknowledged";
      persisted.resolutionReason = "qa_authority_changed";
      delete persisted.claimToken;
      delete persisted.claimExpiresAt;
      state.candidates[0].status = "qa_passed";
      state.qaBundles[0].status = "passed";
    },
    sendMac: async () => { deliveryCalls += 1; },
  });

  assert.ok(observedClaimToken);
  assert.equal(deliveryCalls, 0);
  assert.equal(state.notificationOutbox[0].status, "acknowledged");
  assert.equal(report.sent.length, 0);
  assert.ok(report.skipped.some((item) => (
    item.notificationId === state.notificationOutbox[0].id
    && item.reason === "claim_lost"
  )));
});

test("email fails closed without an adapter and macOS delivery receives rendered text", async () => {
  const state = qaReadyState();
  enqueueOwnerQaNotificationsInState(state, state.candidates[0]);
  const packet = state.candidates[0].qaPacket;
  await assert.rejects(
    () => deliverNotificationOutboxItem({ channel: "email", packet }),
    /without a delivery adapter/,
  );
  let delivered;
  await deliverNotificationOutboxItem({ channel: "macos", packet }, {
    sendMac: async (notification) => { delivered = notification; },
  });
  assert.match(delivered.body, /tested SHA/);
});

test("delivered notifications escalate once after their acknowledgement deadline", () => {
  const state = qaReadyState();
  state.notificationOutbox.push({
    id: "notification_1",
    status: "delivered",
    acknowledgementDueAt: "2026-08-17T00:04:00.000Z",
  });
  const escalated = escalateDueNotificationsInState(state, {
    nowMs: Date.parse("2026-08-17T00:05:00.000Z"),
  });
  const duplicate = escalateDueNotificationsInState(state, {
    nowMs: Date.parse("2026-08-17T00:06:00.000Z"),
  });
  assert.equal(escalated.length, 1);
  assert.equal(state.notificationOutbox[0].status, "escalated");
  assert.equal(duplicate.length, 0);
});

test("pipeline stall notifications include cause and recovery and deduplicate until progress resumes", async () => {
  const state = {
    meta: {},
    projects: [{ id: "project_1", key: "demo", notificationPolicy: { channels: ["in_app"] } }],
    notificationOutbox: [],
    events: [],
  };
  const assessment = {
    stalled: true,
    fingerprint: "task_7:start_builder:no_executable_run_admitted",
    projectId: "project_1",
    projectKey: "demo",
    taskId: "task_7",
    taskTitle: "Advance accepted work",
    taskUrl: "http://127.0.0.1:4317/tasks/task_7",
    cause: "no_executable_run_admitted",
    recoveryAction: "Inspect dispatcher admission and run it again.",
  };

  const first = reconcilePipelineLivenessNotificationInState(state, assessment, { now: "2026-09-03T13:00:00.000Z" });
  const duplicate = reconcilePipelineLivenessNotificationInState(state, assessment, { now: "2026-09-03T13:01:00.000Z" });
  const notification = notificationForPipelineStall(first.notifications[0]);

  assert.equal(first.notifications.length, 1);
  assert.equal(duplicate.notifications.length, 1);
  assert.equal(state.notificationOutbox.length, 1);
  assert.match(notification.subtitle, /task_7/);
  assert.match(notification.body, /Cause: no_executable_run_admitted/);
  assert.match(notification.body, /Recovery: Inspect dispatcher admission/);
  const plan = await planNotifications({ state });
  assert.equal(plan.pending.length, 1);
  assert.equal(plan.pending[0].notification.title, "StudioOps pipeline stalled");
  await deliverNotificationOutboxItem(plan.pending[0]);

  reconcilePipelineLivenessNotificationInState(state, { stalled: false }, { now: "2026-09-03T13:02:00.000Z" });
  assert.equal(state.notificationOutbox[0].status, "acknowledged");
  assert.equal(state.notificationOutbox[0].resolutionReason, "pipeline_recovered");
  assert.equal(state.notificationOutbox[0].resolvedAt, "2026-09-03T13:02:00.000Z");
  assert.equal((await planNotifications({ state })).pending.length, 0);

  const recurrence = reconcilePipelineLivenessNotificationInState(state, assessment, { now: "2026-09-03T13:03:00.000Z" });
  assert.equal(recurrence.notifications.length, 1);
  assert.equal(state.notificationOutbox.length, 2);
  assert.notEqual(recurrence.notifications[0].id, first.notifications[0].id);
  const recurrencePlan = await planNotifications({ state });
  assert.deepEqual(recurrencePlan.pending.map((item) => item.id), [recurrence.notifications[0].id]);
});

test("pipeline recovery terminalizes a retryable failed stall notification", async () => {
  const state = {
    meta: {},
    projects: [{ id: "project_1", key: "demo", notificationPolicy: { channels: ["in_app"] } }],
    notificationOutbox: [],
    events: [],
  };
  const assessment = {
    stalled: true,
    fingerprint: "task_8:start_builder:no_executable_run_admitted",
    projectId: "project_1",
    projectKey: "demo",
    taskId: "task_8",
    cause: "no_executable_run_admitted",
  };
  const first = reconcilePipelineLivenessNotificationInState(state, assessment, { now: "2026-09-03T14:00:00.000Z" });
  Object.assign(state.notificationOutbox[0], {
    status: "failed",
    attempts: 1,
    retryNotBefore: "2026-09-03T14:10:00.000Z",
  });

  reconcilePipelineLivenessNotificationInState(state, { stalled: false }, { now: "2026-09-03T14:02:00.000Z" });

  assert.equal(state.notificationOutbox[0].status, "acknowledged");
  assert.equal(state.notificationOutbox[0].acknowledgedAt, "2026-09-03T14:02:00.000Z");
  assert.equal(state.notificationOutbox[0].acknowledgedBy, "pipeline_liveness_reconciliation");
  assert.equal(state.notificationOutbox[0].retryNotBefore, undefined);
  assert.equal((await planNotifications({ state })).pending.length, 0);
  assert.equal(claimNotificationOutboxInState(state, {
    ids: [first.notifications[0].id],
    nowMs: Date.parse("2026-09-03T14:11:00.000Z"),
  }).length, 0);
});

test("one unchanged failure circuit generation creates one local notification independent of backoff time", async () => {
  const state = {
    meta: {},
    projects: [{ id: "project_1", key: "demo", notificationPolicy: { channels: ["in_app", "macos"] } }],
    tasks: [{
      id: "task_9",
      projectId: "project_1",
      title: "Repair bounded failure",
      status: "blocked",
      retryNotBefore: "2026-09-05T13:00:00.000Z",
      automationBlocker: { type: "circuit", reason: "execution_failed" },
      automationCircuit: {
        state: "open",
        reasonCode: "execution_failed",
        incidentGeneration: 2,
        notificationKey: "failure:aaaaaaaaaaaaaaaaaaaaaa:2",
      },
    }],
    notificationOutbox: [],
    events: [],
  };

  const first = enqueueFailureCircuitNotificationsInState(state, { now: "2026-09-05T12:00:00.000Z" });
  state.tasks[0].retryNotBefore = "2026-09-05T14:00:00.000Z";
  const repeated = enqueueFailureCircuitNotificationsInState(state, { now: "2026-09-05T12:05:00.000Z" });
  assert.equal(first.length, 1);
  assert.equal(repeated.length, 0);
  assert.equal(state.notificationOutbox.length, 1);
  assert.equal(state.notificationOutbox[0].channel, "macos");
  assert.match(notificationForFailureCircuit(first[0]).body, /Paid retries remain stopped/);

  state.tasks[0].automationCircuit = {
    ...state.tasks[0].automationCircuit,
    incidentGeneration: 3,
    notificationKey: "failure:aaaaaaaaaaaaaaaaaaaaaa:3",
  };
  const nextGeneration = enqueueFailureCircuitNotificationsInState(state, { now: "2026-09-05T12:10:00.000Z" });
  assert.equal(nextGeneration.length, 1);
  assert.equal(state.notificationOutbox.length, 2);
  assert.equal(state.notificationOutbox[0].status, "acknowledged");
  assert.equal(state.notificationOutbox[0].resolutionReason, "failure_generation_changed");
});

function budgetPauseState() {
  return {
    meta: {},
    projects: [{ id: "project_1", key: "budget-example", notificationPolicy: { channels: ["macos"] } }],
    tasks: [{
      id: "task_1", projectId: "project_1", title: "Wait for credit telemetry",
      status: "in_progress", assignedAgentRole: "builder", stateVersion: 1,
      creditAdmissionPause: {
        active: true, fingerprint: "pause:balanced:unknown", pausedAt: "2026-11-06T01:00:00.000Z",
        reasonCode: "credit_snapshot_unknown", ruleId: "balanced-small",
        creditAdmission: { tier: "balanced" },
      },
    }],
    runs: [], reviews: [], candidates: [], qaBundles: [], comments: [], events: [], notificationOutbox: [],
  };
}

test("budget pauses plan one safe local notification and retain only delivery evidence", async () => {
  const state = qaReadyState();
  state.tasks[0].creditAdmissionPause = {
    active: true,
    fingerprint: "pause:critical:unknown",
    ruleId: "critical-bounded",
    reasonCode: "credit_snapshot_unknown",
    creditAdmission: { tier: "critical" },
  };
  const plan = await planNotifications({ state });
  assert.equal(plan.pending.length, 1);
  assert.equal(plan.pending[0].notificationType, "outbox");
  assert.equal(plan.pending[0].kind, "budget_pause");
  assert.equal(plan.pending[0].notification.title, "StudioOps budget pause");
  assert.match(plan.pending[0].notification.body, /retry automatically/);

  const taskBefore = structuredClone(state.tasks[0]);
  const report = await sendPendingNotifications({ state, sendMac: async () => {} });
  assert.equal(report.sent.length, 1);
  assert.equal(state.tasks[0].status, taskBefore.status);
  assert.equal(state.tasks[0].creditAdmissionPause.notificationStatus, "sent");
  assert.equal(state.tasks[0].creditAdmissionPause.notificationAttempts, 1);
  assert.equal(state.tasks[0].creditAdmissionPause.notificationSentAt.length > 0, true);
  assert.deepEqual(state.tasks[0].creditAdmissionPause.creditAdmission, taskBefore.creditAdmissionPause.creditAdmission);
});

test("budget notification copy distinguishes canonical exhaustion from unknown or stale telemetry", async () => {
  for (const [code, reasonCode, snapshotStatus, telemetryPause] of [
    ["rate_limit_reached", "rate_limit_reached", "available", false],
    ["insufficient_credit_balance", "insufficient_credit_balance", "available", false],
    ["insufficient_quota_headroom", "insufficient_quota_headroom", "available", false],
    ["rate_limit_reached", "rate_limit_reached", "unknown", false],
    ["insufficient_credit_balance", "insufficient_credit_balance", "stale", false],
    ["credit_snapshot_unknown", "explicit_fail_closed_label", "unknown", true],
    ["credit_snapshot_stale", "configured_fail_closed_rule", "stale", true],
  ]) {
    const state = budgetPauseState();
    Object.assign(state.tasks[0].creditAdmissionPause, {
      reasonCode,
      creditAdmission: sanitizedCreditAdmission({ allowed: false, tier: "critical", code, reasonCode, snapshotStatus }),
    });
    const before = structuredClone(state.tasks[0]);
    const planned = await planNotifications({ state });
    assert.equal(planned.pending.length, 1, code);
    const { notification } = planned.pending[0];
    assert.match(notification.body, /Credit admission is paused/);
    assert.match(notification.body, /retry automatically when budget conditions allow/);
    assert.doesNotMatch(notification.body, /Credit telemetry is unavailable/);
    assert.equal(notification.body.includes("Waiting for fresh credit telemetry."), telemetryPause, code);
    assert.equal(planned.pending[0].packet.pause.creditAdmission.code, code);
    assert.deepEqual(state.tasks[0], before);
  }
});

test("concurrent budget-pause notifier passes share one delivery claim", async () => {
  const state = budgetPauseState();
  let deliveries = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const sendMac = async () => { deliveries += 1; await gate; };
  const passes = [sendPendingNotifications({ state, sendMac }), sendPendingNotifications({ state, sendMac })];
  await new Promise(setImmediate);
  release();
  const reports = await Promise.all(passes);
  assert.equal(deliveries, 1);
  assert.equal(reports.reduce((count, report) => count + report.sent.length, 0), 1);
  assert.equal(state.notificationOutbox.length, 1);
  assert.equal(state.notificationOutbox[0].status, "delivered");
  assert.equal(state.notificationOutbox[0].attempts, 1);
  assert.equal(state.tasks[0].creditAdmissionPause.notificationAttempts, 1);
  assert.equal(state.tasks[0].stateVersion, 1);
});

test("durable budget-pause claims exclude concurrent delivery through the existing state API", async () => {
  const isolated = await createHermeticTestEnvironment();
  try {
    const source = `
      import assert from "node:assert/strict";
      import { mutateState, readState } from ${JSON.stringify(new URL("../src/store.js", import.meta.url).href)};
      import { sendPendingNotifications } from ${JSON.stringify(new URL("../src/notifier.js", import.meta.url).href)};
      const fixture = ${JSON.stringify(budgetPauseState())};
      await mutateState(state => {
        state.projects = fixture.projects;
        state.tasks = fixture.tasks;
      });
      let release, started;
      let calls = 0;
      const gate = new Promise(resolve => { release = resolve; });
      const deliveryStarted = new Promise(resolve => { started = resolve; });
      const sendMac = async () => { calls += 1; started(); await gate; };
      const passes = [sendPendingNotifications({sendMac}), sendPendingNotifications({sendMac})];
      let timer;
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("delivery claim did not exclude the second pass")), 10_000); });
      try {
        await Promise.race([deliveryStarted, timeout]);
        const excluded = await Promise.race([...passes, timeout]);
        assert.equal(excluded.sent.length, 0);
      } finally { clearTimeout(timer); release(); }
      await Promise.all(passes);
      const state = await readState();
      console.log(JSON.stringify({calls, notices: state.notificationOutbox.length,
        status: state.notificationOutbox[0].status, attempts: state.notificationOutbox[0].attempts,
        taskStatus: state.tasks[0].status, notificationAttempts: state.tasks[0].creditAdmissionPause.notificationAttempts}));
    `;
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", source], {
      env: isolated.env, timeout: 30_000,
    });
    assert.deepEqual(JSON.parse(stdout.trim().split("\n").at(-1)), {
      calls: 1, notices: 1, status: "delivered", attempts: 1,
      taskStatus: "in_progress", notificationAttempts: 1,
    });
  } finally {
    await isolated.cleanup();
  }
});

test("budget-pause delivery rechecks recovery and same-fingerprint replacement before sending", async () => {
  for (const replacement of ["recovered", "same-fingerprint-new-episode"]) {
    const state = budgetPauseState();
    let deliveries = 0;
    const report = await sendPendingNotifications({
      state,
      beforeOutboxDelivery: async () => {
        state.tasks[0].creditAdmissionPause = {
          ...state.tasks[0].creditAdmissionPause,
          ...(replacement === "recovered" ? { active: false } : { pausedAt: "2026-11-06T01:01:00.000Z" }),
        };
      },
      sendMac: async () => { deliveries += 1; },
    });
    assert.equal(deliveries, 0, replacement);
    assert.equal(report.skipped.some((item) => item.reason === "pause_changed"), true);
    assert.equal(state.notificationOutbox[0].status, "acknowledged");
    assert.equal(state.tasks[0].creditAdmissionPause.notificationStatus, undefined);
    assert.equal(state.tasks[0].status, "in_progress");
  }
});

test("an authorized old delivery cannot annotate a newer budget pause", async () => {
  const state = budgetPauseState();
  await sendPendingNotifications({ state, sendMac: async () => {
    state.tasks[0].creditAdmissionPause = {
      ...state.tasks[0].creditAdmissionPause, pausedAt: "2026-11-06T01:01:00.000Z",
    };
  } });
  assert.equal(state.notificationOutbox[0].status, "delivered");
  assert.equal(state.tasks[0].creditAdmissionPause.notificationStatus, undefined);
  let deliveries = 0;
  await sendPendingNotifications({ state, sendMac: async () => { deliveries += 1; } });
  assert.equal(deliveries, 1);
  assert.equal(state.notificationOutbox.length, 2);
  assert.equal(state.tasks[0].creditAdmissionPause.notificationAttempts, 1);
});

test("budget-pause delivery failures back off and stop after three actual claims", async () => {
  const state = budgetPauseState();
  const before = structuredClone(state.tasks[0]);
  const nowMs = Date.now();
  let deliveries = 0;
  const sendMac = async () => { deliveries += 1; throw new Error("local adapter unavailable"); };
  await sendPendingNotifications({ state, nowMs, sendMac });
  await sendPendingNotifications({ state, nowMs: nowMs + 1, sendMac });
  assert.equal(deliveries, 1);
  for (let attempt = 1; attempt < 3; attempt += 1) {
    await sendPendingNotifications({ state, nowMs: nowMs + attempt * 300_000, sendMac });
  }
  await sendPendingNotifications({ state, nowMs: nowMs + 3_600_000, sendMac });
  assert.equal(deliveries, 3);
  assert.equal(state.notificationOutbox.length, 1);
  assert.equal(state.notificationOutbox[0].attempts, 3);
  assert.equal(state.tasks[0].creditAdmissionPause.notificationAttempts, 3);
  assert.equal(state.tasks[0].creditAdmissionPause.notificationStatus, "failed");
  assert.equal((await planNotifications({ state, nowMs: nowMs + 3_600_000 })).pending.length, 0);
  assert.equal(state.tasks[0].status, before.status);
  assert.equal(state.tasks[0].assignedAgentRole, before.assignedAgentRole);
  assert.equal(state.tasks[0].stateVersion, before.stateVersion);
  assert.deepEqual(state.tasks[0].creditAdmissionPause.creditAdmission, before.creditAdmissionPause.creditAdmission);
});

test("budget notices respect filtering and recover an expired claim without owner acknowledgement", async () => {
  const state = budgetPauseState();
  const nowMs = Date.now();
  let deliveries = 0;
  const sendMac = async () => { deliveries += 1; };
  state.projects[0].notificationPolicy.doNotDisturb = true;
  await sendPendingNotifications({ state, nowMs, sendMac });
  assert.equal(deliveries, 0);
  assert.equal(state.notificationOutbox[0].attempts, 0);
  state.projects[0].notificationPolicy.doNotDisturb = false;
  const claim = claimNotificationOutboxInState(state, { nowMs, claimLeaseMs: 10_000 });
  assert.equal(claim.length, 1);
  await sendPendingNotifications({ state, nowMs: nowMs + 1, sendMac });
  assert.equal(deliveries, 0);
  await sendPendingNotifications({ state, nowMs: nowMs + 10_001, sendMac });
  assert.equal(deliveries, 1);
  assert.equal(state.tasks[0].creditAdmissionPause.notificationAttempts, 2);
  assert.equal(escalateDueNotificationsInState(state, { nowMs: nowMs + 3 * 86_400_000 }).length, 0);
  assert.equal(state.notificationOutbox[0].status, "delivered");
});

test("budget pause marks cannot overwrite a newer fingerprint and stop after three failures", async () => {
  const state = qaReadyState();
  state.tasks[0].creditAdmissionPause = {
    active: true,
    fingerprint: "pause:old",
    creditAdmission: { tier: "critical" },
  };
  state.tasks[0].creditAdmissionPause.fingerprint = "pause:new";
  const stale = await markBudgetPauseNotificationAttempt("task_1", "pause:old", {
    notificationStatus: "sent",
  }, { state, now: "2026-08-17T00:03:00.000Z" });
  assert.equal(stale.applied, false);
  assert.equal(state.tasks[0].creditAdmissionPause.notificationStatus, undefined);

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const marked = await markBudgetPauseNotificationAttempt("task_1", "pause:new", {
      notificationStatus: "failed",
      notificationError: "local adapter unavailable",
    }, { state, nowMs: Date.now() - (attempt * 600_000) });
    assert.equal(marked.applied, true);
  }
  assert.equal(state.tasks[0].creditAdmissionPause.notificationAttempts, 3);
  assert.equal(state.tasks[0].creditAdmissionPause.notificationRetryNotBefore, "");
  assert.equal((await planNotifications({ state })).pending.length, 0);
});

test("budget pause copy excludes provider text, account identity, credentials, and local paths", () => {
  const notification = notificationForBudgetPause({
    projectKey: "account@example.invalid",
    taskId: "/Users/private/task",
    pause: {
      ruleId: "Bearer abcdefghijklmnopqrstuvwxyz",
      reasonCode: "token=secret-value",
      creditAdmission: { tier: "critical" },
    },
  });
  const copy = JSON.stringify(notification);
  assert.doesNotMatch(copy, /account@example|\/Users\/private|abcdefghijklmnopqrstuvwxyz|secret-value/);
  assert.match(notification.body, /Tier: critical/);
});
