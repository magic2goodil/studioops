import { qaDecisionCoordinatesForState } from "./store.js";
import { createHash } from "node:crypto";

/** Historical receipts remain visible; this projection grants no release authority. */
function hostedQaStatus(state, candidate, ownerQaPacketDigest, nowMs) {
  const saved = Array.isArray(candidate?.hostedRc?.qualifications) ? candidate.hostedRc.qualifications.at(-1) : null;
  const result = (status, reason) => ({ authority: "display_only", status, reason, historicalDigest: saved?.digest || "" });
  if (!saved) return result("blocked", "qualification_missing");
  const q = saved.qualification;
  if (q?.schemaVersion !== "studioops.release-qualification.v1") return result("blocked", "qualification_unsupported");
  const project = (state.projects || []).find(p => p.id === candidate.projectId);
  if (!project || q.binding?.projectId !== project.id || q.binding?.candidateId !== candidate.id
    || q.binding?.integrationSha !== candidate.manifest?.integration?.sha) return result("stale", "candidate_mismatch");
  if (candidate.invalidation || candidate.qaRevocationIntent || candidate.qaRevocationSettlement
    || q.revocationGeneration !== candidate.hostedRc.generation) return result("stale", "revoked");
  if (q.policyDigest !== project.hostedRc?.activePolicyDigest
    || saved.projectPolicyGeneration !== project.hostedRc?.generation) return result("stale", "policy_mismatch");
  if (!ownerQaPacketDigest || q.ownerPacketDigest !== ownerQaPacketDigest) return result("stale", "owner_packet_changed");
  const ids = new Set((candidate.manifest?.sources || []).flatMap(s => (s.reviews || []).map(r => r.id)));
  if (ids.size > 128) return result("blocked", "history_limit");
  const reviews = (state.reviews || []).filter(r => ids.has(r.id)).sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    .map(row => ({ id: row.id, payloadDigest: createHash("sha256").update(JSON.stringify(row)).digest("hex") }));
  if (JSON.stringify(saved.reviewState) !== JSON.stringify(reviews)) return result("stale", "review_changed");
  const expiresAt = Date.parse(q.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) return result("stale", "evidence_stale");
  return result("qualified", "qualified");
}

const QA_DECISION_TASK_STATUSES = new Set([
  "qa_review",
  "approved_for_main",
  "promotion_blocked",
  "user_review",
]);

function exactCandidateCoordinates(candidate, ownerQaPacketDigest) {
  if (!candidate || !ownerQaPacketDigest) return null;
  const integrationSha = String(candidate.manifest?.integration?.sha || "");
  if (!candidate.id || !candidate.manifestDigest || !integrationSha) return null;
  return {
    candidateId: candidate.id,
    manifestDigest: candidate.manifestDigest,
    integrationSha,
    ownerQaPacketDigest,
  };
}

/**
 * Produce fail-closed owner-QA coordinates from the same canonical packet
 * authority used by decision recording. Rows without current authority remain
 * visible but are explicitly non-actionable and carry no stale coordinates.
 */
export function buildQaReviewList(state, options = {}) {
  const projectId = String(options.projectId || "");
  const authoritativeDigests = qaDecisionCoordinatesForState(state);
  const candidatesById = new Map((state.candidates || []).map((candidate) => [candidate.id, candidate]));
  const bundlesById = new Map((state.qaBundles || []).map((bundle) => [bundle.id, bundle]));
  // Owner QA remains revocable after approval and until the exact release
  // candidate is merged. Keep those lifecycle rows discoverable; canonical
  // packet validation below remains the sole authority for actionability.
  const reviewTasks = (state.tasks || [])
    .filter((task) => QA_DECISION_TASK_STATUSES.has(task.status))
    .filter((task) => !projectId || task.projectId === projectId);

  const tasks = reviewTasks.map((task) => {
    const candidate = candidatesById.get(task.candidateId);
    const bundle = bundlesById.get(task.qaBundleId);
    const taskDigest = authoritativeDigests.tasks[task.id] || "";
    const bundleDigest = authoritativeDigests.bundles[task.qaBundleId] || "";
    const ownerQaPacketDigest = taskDigest || bundleDigest;
    const coordinates = exactCandidateCoordinates(candidate, ownerQaPacketDigest);
    const bundleMatches = Boolean(
      bundle
      && candidate
      && bundle.candidateId === candidate.id
      && candidate.qaBundleId === bundle.id,
    );
    const actionable = Boolean(coordinates && bundleMatches);
    return {
      task,
      actionable,
      hostedQa: hostedQaStatus(state, candidate, ownerQaPacketDigest, options.nowMs ?? Date.now()),
      qaBundleId: actionable ? bundle.id : "",
      candidateId: actionable ? coordinates.candidateId : "",
      manifestDigest: actionable ? coordinates.manifestDigest : "",
      integrationSha: actionable ? coordinates.integrationSha : "",
      ownerQaPacketDigest: actionable ? coordinates.ownerQaPacketDigest : "",
      decisionSelector: actionable ? {
        kind: taskDigest ? "task" : "bundle",
        id: taskDigest ? task.id : bundle.id,
      } : null,
    };
  });

  const relevantBundleIds = new Set(reviewTasks.map((task) => task.qaBundleId).filter(Boolean));
  const bundles = (state.qaBundles || [])
    .filter((bundle) => relevantBundleIds.has(bundle.id))
    .filter((bundle) => !projectId || bundle.projectId === projectId)
    .map((bundle) => {
      const candidate = candidatesById.get(bundle.candidateId);
      const ownerQaPacketDigest = authoritativeDigests.bundles[bundle.id] || "";
      const coordinates = exactCandidateCoordinates(candidate, ownerQaPacketDigest);
      if (!coordinates || candidate.qaBundleId !== bundle.id) return null;
      return {
        bundle,
        actionable: true,
        hostedQa: hostedQaStatus(state, candidate, ownerQaPacketDigest, options.nowMs ?? Date.now()),
        candidateId: coordinates.candidateId,
        manifestDigest: coordinates.manifestDigest,
        integrationSha: coordinates.integrationSha,
        ownerQaPacketDigest: coordinates.ownerQaPacketDigest,
        decisionSelector: { kind: "bundle", id: bundle.id },
      };
    })
    .filter(Boolean);

  return { tasks, bundles };
}
