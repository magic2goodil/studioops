import { databaseReadinessHealth } from "./state-database.js";

export function livenessReport() { return { status: "alive", scope: "process" }; }

/** Queue/coordination observation only. Approval and release gates remain separate. */
export async function readinessReport(input = {}) {
  let timer;
  const started = Date.now();
  try {
    const observation = await Promise.race([
      (input.readDatabase || databaseReadinessHealth)(),
      new Promise(resolve => { timer = setTimeout(() => resolve({ ok: false, reason: "observation_timeout" }), 250); }),
    ]);
    const ready = observation.ok === true && Date.now() - started <= 250;
    return { status: ready ? "ready" : "blocked", scope: "workflow_queue", authority: "diagnostic_only", ...observation,
      ok: ready, observedAt: new Date().toISOString() };
  } catch {
    return { status: "blocked", scope: "workflow_queue", authority: "diagnostic_only", ok: false, reason: "observation_unavailable" };
  } finally { clearTimeout(timer); }
}
