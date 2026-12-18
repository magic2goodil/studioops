const state = {
  projects: [],
  tasks: [],
  qaBundles: [],
  workerHealth: {},
  qaDecisionCoordinates: { tasks: {}, bundles: {} },
  hostedQaStatus: { tasks: {}, bundles: {} },
  ownerInbox: {
    count: 0,
    totalCount: 0,
    counts: { decisions: 0, operations: 0, legacy: 0 },
    groups: [],
    items: [],
    operatorPause: null,
  },
  progress: { status: "loading", report: null, error: "" },
  progressWindow: "24h",
  progressRequestId: 0,
  selectedProjectId: "",
  selectedTaskId: "",
  routeTaskId: "",
  statusFilter: "",
};

const appLayout = document.querySelector("#appLayout");
const projectList = document.querySelector("#projectList");
const taskBoard = document.querySelector("#taskBoard");
const taskDetail = document.querySelector("#taskDetail");
const projectForm = document.querySelector("#projectForm");
const taskForm = document.querySelector("#taskForm");
const projectSettings = document.querySelector("#projectSettings");
const qaReviewPanel = document.querySelector("#qaReviewPanel");
const newTaskButton = document.querySelector("#newTaskButton");
const automationButton = document.querySelector("#automationButton");
const refreshButton = document.querySelector("#refreshButton");
const statusFilter = document.querySelector("#statusFilter");
const projectCount = document.querySelector("#projectCount");
const configStatus = document.querySelector("#configStatus");
const productPlan = document.querySelector("#productPlan");
const attentionButton = document.querySelector("#attentionButton");
const attentionCount = document.querySelector("#attentionCount");
const operationsButton = document.querySelector("#operationsButton");
const operationsCount = document.querySelector("#operationsCount");
const systemStatus = document.querySelector("#systemStatus");
const ownerInbox = document.querySelector("#ownerInbox");
const ownerInboxCount = document.querySelector("#ownerInboxCount");
const ownerInboxSummary = document.querySelector("#ownerInboxSummary");
const ownerInboxList = document.querySelector("#ownerInboxList");
const projectProgress = document.querySelector("#projectProgress");
const projectProgressBody = document.querySelector("#projectProgressBody");
const progressWindow = document.querySelector("#progressWindow");
const detailPanel = document.querySelector(".detail-panel");
const detailHeading = document.querySelector(".detail-panel .panel-header h2");
const imageModal = document.querySelector("#imageModal");
const imageModalImage = document.querySelector("#imageModalImage");
const imageModalCaption = document.querySelector("#imageModalCaption");
const taskModal = document.querySelector("#taskModal");
const taskModalBody = document.querySelector("#taskModalBody");
const taskModalOpenLink = document.querySelector("#taskModalOpenLink");

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || "Request failed.");
  return body;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function safeHttpUrl(value) {
  const candidate = String(value || "").trim();
  if (!candidate) return "";
  try {
    const url = new URL(candidate, window.location.origin);
    return ["http:", "https:"].includes(url.protocol) ? url.href : "";
  } catch {
    return "";
  }
}

function truthyFlag(value) {
  if (value === true) return true;
  if (typeof value === "string") return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
  return false;
}

function linkifyText(value) {
  const text = String(value ?? "");
  const pattern = /https?:\/\/[^\s<>"']+/g;
  let output = "";
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    output += escapeHtml(text.slice(offset, match.index));
    const href = safeHttpUrl(match[0]);
    output += href
      ? `<a href="${escapeHtml(href)}" target="_blank" rel="noreferrer">${escapeHtml(match[0])}</a>`
      : escapeHtml(match[0]);
    offset = match.index + match[0].length;
  }
  return output + escapeHtml(text.slice(offset));
}

function taskPath(taskId) {
  return `/tasks/${encodeURIComponent(taskId)}`;
}

function taskUrl(taskId) {
  return `${window.location.origin}${taskPath(taskId)}`;
}

function taskById(taskId) {
  return state.tasks.find((task) => task.id === taskId) || null;
}

function routeTaskId() {
  const routeMatch = window.location.pathname.match(/^\/tasks\/([^/]+)$/);
  if (routeMatch) return decodeURIComponent(routeMatch[1]);
  return decodeURIComponent(window.location.hash.replace(/^#/, ""));
}

function isImageAttachment(item) {
  const value = item.url || item.label || "";
  return item.type === "image" || /\.(png|jpe?g|gif|webp|svg)$/i.test(value);
}

function attachmentImageSrc(item) {
  const value = item.url || item.label || "";
  if (!isImageAttachment(item) || !value) return "";
  if (/^https?:\/\//i.test(value)) return safeHttpUrl(value);
  if (value.startsWith("/api/")) return value;
  if (value.startsWith("file://") || value.startsWith("/")) {
    return `/api/attachments/local-image?path=${encodeURIComponent(value)}`;
  }
  return "";
}

function repoWebUrl(project) {
  const raw = (project?.repoUrl || "").trim();
  if (!raw) return "";
  const sshMatch = raw.match(/^git@github\.com:([^/]+)\/(.+?)(?:\.git)?$/);
  if (sshMatch) return safeHttpUrl(`https://github.com/${sshMatch[1]}/${sshMatch[2].replace(/\.git$/, "")}`);
  const httpsMatch = raw.match(/^https:\/\/github\.com\/([^/]+)\/(.+?)(?:\.git)?$/);
  if (httpsMatch) return safeHttpUrl(`https://github.com/${httpsMatch[1]}/${httpsMatch[2].replace(/\.git$/, "")}`);
  return raw.startsWith("https://github.com/") ? safeHttpUrl(raw.replace(/\.git$/, "")) : "";
}

function branchUrl(project, branchName) {
  const repoUrl = repoWebUrl(project);
  const branch = String(branchName || "").trim();
  if (!repoUrl || !branch) return "";
  return `${repoUrl}/tree/${branch.split("/").map(encodeURIComponent).join("/")}`;
}

function integrationBranch(task, project) {
  return String(
    task.integrationBranch
    || project?.reviewPolicy?.integrationBranch
    || project?.reviewPolicy?.reviewBranch
    || project?.integrationBranch
    || "",
  ).trim();
}

function integrationBranchUrl(task, project) {
  const linkedUrl = String(task.integrationBranchUrl || "").trim();
  if (linkedUrl) return safeHttpUrl(linkedUrl);
  return safeHttpUrl(branchUrl(project, integrationBranch(task, project)));
}

function integrationStatusLabel(task) {
  const status = String(task.integrationStatus || "").trim();
  if (!status) return "pending";
  return status.replaceAll("_", " ");
}

function trustLeadApprovalsEnabled(project) {
  const policy = project?.reviewPolicy || {};
  if (Object.prototype.hasOwnProperty.call(policy, "trustLeadApprovals")) return truthyFlag(policy.trustLeadApprovals);
  if (Object.prototype.hasOwnProperty.call(policy, "trustLeads")) return truthyFlag(policy.trustLeads);
  return truthyFlag(project?.trustLeadApprovals);
}

function taskSummaryMeta(task) {
  const project = projectFor(task);
  const owner = workflowOwner(task);
  return [
    project?.key || "unknown",
    task.status || "unknown",
    task.type || "",
    owner ? `owner: ${owner}` : "",
  ].filter(Boolean).join(" · ");
}

function taskReferenceCard(task) {
  if (!task) return "";
  return `
    <article class="task-reference-card">
      <button type="button" class="task-reference-main" data-task-preview-id="${escapeHtml(task.id)}">
        <span class="task-id-pill">${escapeHtml(task.id)}</span>
        <strong>${escapeHtml(task.title)}</strong>
        <small>${escapeHtml(taskSummaryMeta(task))}</small>
      </button>
      <a class="task-reference-open" href="${escapeHtml(taskPath(task.id))}" aria-label="Open ${escapeHtml(task.id)} full page">Open</a>
    </article>
  `;
}

function taskRelationshipList(tasks, emptyText) {
  if (!tasks?.length) return `<p class="muted-note">${escapeHtml(emptyText)}</p>`;
  return `<div class="task-link-list">${tasks.map((task) => taskReferenceCard(task)).join("")}</div>`;
}

function workflowOwner(task) {
  if (task.assignedAgentRole) return task.assignedAgentRole;
  if (["architecture_pending", "architecture_in_progress"].includes(task.status)) return "systems-architect";
  if (task.status === "architecture_ready") return "product";
  if (task.status === "qa_review") return "local QA";
  if (task.status === "approved_for_main") return "promotion-worker";
  if (task.status === "promotion_blocked") return "builder";
  if (task.status === "user_review") return "owner";
  if (["ready", "queued", "in_progress", "needs_changes"].includes(task.status)) return "builder";
  if (task.status === "builder_review") return "automation";
  return "";
}

function workflowGate(task) {
  const owner = workflowOwner(task);
  if (task.status === "qa_review") {
    if (task.integrationStatus === "ready") return "QA bundle ready";
    if (["conflict", "validation_failed", "push_failed", "blocked"].includes(task.integrationStatus)) return "QA integration blocked";
    return "QA integration pending";
  }
  if (task.status === "approved_for_main") return "Approved for main promotion";
  if (task.status === "promotion_blocked") return "Promotion blocked";
  if (owner) return `Owner: ${owner}`;
  if (task.status === "blocked") return "Waiting on dependencies";
  if (["done", "closed", "merged", "deployed"].includes(task.status)) return "Complete";
  return "Unassigned";
}

function reviewStageOptions(project) {
  const stages = project?.reviewPipeline?.length ? project.reviewPipeline : [
    { key: "backend", label: "Backend Review", role: "backend-reviewer" },
    { key: "frontend", label: "Frontend Review", role: "frontend-reviewer" },
    { key: "accessibility", label: "Accessibility Review", role: "accessibility-reviewer" },
    { key: "lead", label: "Primary Lead Review", role: "lead-reviewer" },
  ];
  return stages.map((stage) => `<option value="${escapeHtml(stage.key || stage.role)}">${escapeHtml(stage.label || stage.key || stage.role)}</option>`).join("");
}

function renderReviewPanel(task, project) {
  const reviews = task.reviews || [];
  const prUrl = safeHttpUrl(task.prUrl);
  return `
    <section class="detail-section workflow-section">
      <div class="section-heading">
        <h3>Review Workflow</h3>
        <span>Cycle ${escapeHtml(task.reviewCycle || 0)}</span>
      </div>
      <div class="workflow-grid">
        <div>
          <strong>Current owner</strong>
          <span>${escapeHtml(workflowGate(task))}</span>
        </div>
        <div>
          <strong>Status</strong>
          <span>${escapeHtml(task.status || "unknown")}</span>
        </div>
        <div>
          <strong>Branch</strong>
          <span>${escapeHtml(task.branchName || "not linked")}</span>
        </div>
        <div>
          <strong>Pull request</strong>
          <span>${prUrl ? `<a href="${escapeHtml(prUrl)}" target="_blank" rel="noreferrer">Open PR</a>` : "not linked"}</span>
        </div>
      </div>
      <div class="review-list">
        ${reviews.map((review) => `
          <article class="review-card">
            <div>
              <strong>${escapeHtml(review.stageKey || review.role || "review")}: ${escapeHtml(review.outcome || "recorded")}</strong>
              <time>${escapeHtml(new Date(review.createdAt).toLocaleString())}</time>
            </div>
            ${review.body ? `<p>${linkifyText(review.body)}</p>` : ""}
          </article>
        `).join("") || `<p class="muted-note">No review outcomes recorded for this task yet.</p>`}
      </div>
      <form class="review-form" data-review-form>
        <label>Review Stage
          <select name="stage">${reviewStageOptions(project)}</select>
        </label>
        <label>Outcome
          <select name="outcome">
            <option value="approved">Approved</option>
            <option value="skipped">Skipped</option>
            <option value="changes_requested">Changes requested</option>
          </select>
        </label>
        <label>Reviewer <input name="author" value="${escapeHtml(workflowOwner(task) || "reviewer")}"></label>
        <label>Review Notes <textarea name="body" rows="4" placeholder="Scope reviewed, findings, validation checked, residual risk..."></textarea></label>
        <button type="submit">Record Review Outcome</button>
      </form>
    </section>
  `;
}

function renderRemediationPanel(task) {
  const handoff = task.currentRemediationHandoff;
  const history = task.remediationHistory || [];
  if (!handoff && !history.length) return "";
  const findings = handoff?.findings || [];
  const prUrl = safeHttpUrl(task.prUrl);
  const artifactRef = safeHttpUrl(handoff?.artifactRef);
  return `
    <section class="detail-section remediation-section" id="remediation-handoff">
      <div class="section-heading">
        <h3>Reviewer Remediation</h3>
        <span>${escapeHtml(handoff?.status || history.at(-1)?.status || "resolved")}</span>
      </div>
      ${handoff ? `
        <div class="remediation-meta">
          <span>Candidate ${escapeHtml(handoff.candidateCycle)}</span>
          <code title="Exact rejected subject SHA">${escapeHtml(handoff.subjectSha)}</code>
          ${prUrl ? `<a href="${escapeHtml(prUrl)}" target="_blank" rel="noreferrer">Open PR</a>` : ""}
          ${artifactRef ? `<a href="${escapeHtml(artifactRef)}">Open local artifact</a>` : `<span>Local artifact unavailable</span>`}
        </div>
        <ol class="remediation-findings">
          ${findings.map((finding) => `
            <li class="remediation-finding severity-${escapeHtml(finding.severity || "medium")}">
              <div><strong>${escapeHtml(finding.severity || "medium")}</strong><span>${escapeHtml((finding.sources || []).map((source) => `${source.stageKey}/${source.role} (${source.reviewId})`).join(", "))}</span></div>
              <p>${linkifyText(finding.body)}</p>
            </li>
          `).join("") || `<li class="muted-note">The reviewer did not provide detailed findings.</li>`}
        </ol>
        ${handoff.omittedFindingCount ? `<p class="muted-note">${escapeHtml(handoff.omittedFindingCount)} additional finding(s) are in the local artifact.</p>` : ""}
      ` : `<p class="muted-note">No remediation handoff is active for the current candidate.</p>`}
      ${history.length ? `
        <details class="remediation-history">
          <summary>Prior handoffs (${history.length})</summary>
          <ul>
            ${history.slice().reverse().map((item) => `<li><strong>${escapeHtml(item.status || "resolved")}</strong> · candidate ${escapeHtml(item.candidateCycle)} · <code>${escapeHtml(item.subjectSha)}</code>${item.resolution ? `<br>${escapeHtml(item.resolution)}` : ""}</li>`).join("")}
          </ul>
        </details>
      ` : ""}
    </section>
  `;
}

function attachmentList(attachments) {
  if (!attachments?.length) return "";
  return `
    <h3>Visual Attachments</h3>
    <div class="attachment-list">
      ${attachments.map((item, index) => {
        const imageSrc = attachmentImageSrc(item);
        return `
        <div class="attachment-item ${imageSrc ? "has-preview" : ""}">
          ${imageSrc ? `
            <button class="attachment-preview" type="button" data-expand-attachment data-src="${escapeHtml(imageSrc)}" data-title="${escapeHtml(item.label || item.url || "Attachment")}">
              <img src="${escapeHtml(imageSrc)}" alt="${escapeHtml(item.label || item.url || `Attachment ${index + 1}`)}" loading="lazy" onerror="this.closest('.attachment-preview').classList.add('missing-preview')">
              <span>Click to expand</span>
            </button>
          ` : ""}
          <strong>${escapeHtml(item.label || item.url || "Attachment")}</strong>
          <span>${escapeHtml(item.type || "reference")}${item.note ? ` - ${escapeHtml(item.note)}` : ""}</span>
          ${item.url ? `<code>${escapeHtml(item.url)}</code>` : ""}
        </div>
      `;
      }).join("")}
    </div>
  `;
}

async function loadState() {
  renderInboxLoading();
  const data = await api("/api/state?view=board");
  state.projects = data.projects || [];
  state.tasks = data.tasks || [];
  state.qaBundles = data.qaBundles || [];
  state.qaDecisionCoordinates = data.qaDecisionCoordinates || { tasks: {}, bundles: {} };
  state.hostedQaStatus = data.hostedQaStatus || { tasks: {}, bundles: {} };
  state.ownerInbox = data.ownerInbox || {
    count: 0,
    totalCount: 0,
    counts: { decisions: 0, operations: 0, legacy: 0 },
    groups: [],
    items: [],
    operatorPause: null,
  };
  state.productAccess = data.productAccess || null;
  state.workerHealth = data.workerHealth || {};
  if (productPlan && state.productAccess) {
    productPlan.textContent = `${state.productAccess.planName} · ${state.productAccess.connectedToCloud ? "cloud" : "local"}`;
  }
  state.routeTaskId = routeTaskId();
  const linkedTask = state.routeTaskId ? state.tasks.find((task) => task.id === state.routeTaskId) : null;
  if (linkedTask) {
    state.selectedTaskId = linkedTask.id;
    state.selectedProjectId = linkedTask.projectId;
  } else if (state.routeTaskId) {
    state.selectedTaskId = state.routeTaskId;
    state.selectedProjectId = "";
  }
  if (!state.routeTaskId && !state.selectedProjectId && state.projects[0]) state.selectedProjectId = state.projects[0].id;
  if (!state.routeTaskId && !state.selectedTaskId && state.tasks[0]) state.selectedTaskId = state.tasks[0].id;
  configStatus.textContent = data.configLoaded
    ? "Local StudioOps configuration loaded"
    : "No local configuration yet. Run npm run setup or studioops setup.";
  state.progress = { status: "loading", report: null, error: "" };
  render();
  await loadProgress();
}

async function loadProgress() {
  const project = selectedProject();
  const requestId = ++state.progressRequestId;
  const projectId = project?.id || "";
  const requestWindow = state.progressWindow;
  const projectQuery = project ? `&project=${encodeURIComponent(project.key || project.id)}` : "";
  try {
    const report = await api(`/api/automation/progress?window=${encodeURIComponent(requestWindow)}${projectQuery}`);
    if (requestId !== state.progressRequestId || selectedProject()?.id !== projectId || state.progressWindow !== requestWindow) return;
    state.progress = { status: "ready", report, error: "" };
  } catch (error) {
    if (requestId !== state.progressRequestId || selectedProject()?.id !== projectId || state.progressWindow !== requestWindow) return;
    state.progress = { status: "error", report: null, error: error.message };
  }
  renderProgressBoard();
  renderTaskContainment();
}

function projectFor(task) {
  return state.projects.find((project) => project.id === task.projectId) || null;
}

function activeProjectForNewTask() {
  const selectedTask = taskById(state.selectedTaskId || state.routeTaskId);
  return projectFor(selectedTask) || selectedProject() || state.projects[0] || null;
}

function visibleTasks() {
  return state.tasks.filter((task) => {
    if (state.selectedProjectId && task.projectId !== state.selectedProjectId) return false;
    if (state.statusFilter && task.status !== state.statusFilter) return false;
    return true;
  });
}

function renderProjects() {
  projectCount.textContent = state.projects.length;
  projectList.innerHTML = state.projects.map((project) => `
    <button type="button" class="project-item ${project.id === state.selectedProjectId ? "active" : ""}" data-project-id="${escapeHtml(project.id)}">
      <strong>${escapeHtml(project.name)}</strong>
      <span>${escapeHtml(project.repoPath || project.repoUrl || project.key)}</span>
    </button>
  `).join("") || `<div class="project-item"><strong>No projects yet</strong><span>Add one below or run setup.</span></div>`;

  const select = taskForm.elements.project;
  select.innerHTML = state.projects.map((project) => `<option value="${escapeHtml(project.key)}">${escapeHtml(project.name)}</option>`).join("");
  const activeProject = activeProjectForNewTask();
  if (activeProject) select.value = activeProject.key;
  renderProjectSettings();
  renderQaReviewPanel();
}

function selectedProject() {
  return state.projects.find((project) => project.id === state.selectedProjectId) || null;
}

function metricCard(value, label, note) {
  return `<article class="progress-metric"><strong>${escapeHtml(value)}</strong><span>${escapeHtml(label)}</span><small>${escapeHtml(note)}</small></article>`;
}

function renderProgressBoard() {
  if (!projectProgress || !projectProgressBody) return;
  const progress = state.progress;
  projectProgress.setAttribute("aria-busy", progress.status === "loading" ? "true" : "false");
  if (progress.status === "loading") {
    projectProgressBody.className = "progress-state";
    projectProgressBody.innerHTML = `<span>Loading durable progress and containment records…</span>`;
    return;
  }
  if (progress.status === "error") {
    projectProgressBody.className = "progress-state error";
    projectProgressBody.innerHTML = `<strong>Progress is temporarily unavailable.</strong><span>${escapeHtml(progress.error)}</span><button type="button" data-retry-progress>Retry</button>`;
    return;
  }
  const report = progress.report;
  const summary = report?.summary || {};
  projectProgressBody.className = "progress-state";
  projectProgressBody.innerHTML = `
    ${report?.degraded?.length ? `<div class="progress-degraded"><strong>Degraded view</strong><span>${escapeHtml(report.degraded.join(", ").replaceAll("_", " "))}</span></div>` : ""}
    <div class="progress-metrics">
      ${metricCard(summary.productiveCompletions || 0, "completed runs", "productive")}
      ${metricCard(summary.meaningfulAdvances || 0, "stage advances", "meaningful")}
      ${metricCard(summary.containedFingerprintGenerations || 0, "contained failures", "stable generations")}
      ${metricCard(summary.cheapProbesAndRepairs || 0, "probes + repairs", "model-free")}
      ${metricCard(summary.paidModelAttempts || 0, "paid attempts", "bounded")}
      ${metricCard(summary.avoidedModelRetries || 0, "avoided retries", "usage protected")}
    </div>
    ${report?.waiting?.length
      ? `<p class="progress-footnote">${plural(report.waiting.length, "task")} waiting with an exact next action.</p>`
      : `<p class="progress-footnote">No project tasks are waiting.</p>`}
  `;
}

function renderContainmentPanel(task) {
  const progress = state.progress;
  if (progress.status === "loading") return `<section class="detail-section containment-panel" aria-busy="true"><h3>Automation containment</h3><p class="muted-note">Loading the durable waiting reason…</p></section>`;
  if (progress.status === "error") return `<section class="detail-section containment-panel degraded"><h3>Automation containment</h3><p>Waiting diagnostics are temporarily unavailable.</p><button type="button" data-retry-progress>Retry</button></section>`;
  const waiting = progress.report?.waiting?.find((item) => item.taskId === task.id);
  if (!waiting) return `<section class="detail-section containment-panel empty"><h3>Automation containment</h3><p class="muted-note">No active containment or waiting condition.</p></section>`;
  return `
    <section class="detail-section containment-panel">
      <div class="section-heading"><h3>Automation containment</h3><span>${escapeHtml(waiting.reasonCode.replaceAll("_", " "))}</span></div>
      <p>${escapeHtml(waiting.reason)}</p>
      <dl><div><dt>Next action</dt><dd>${escapeHtml(waiting.nextAction)}</dd></div>${waiting.retryAt ? `<div><dt>Retry after</dt><dd><time datetime="${escapeHtml(waiting.retryAt)}">${escapeHtml(new Date(waiting.retryAt).toLocaleString())}</time></dd></div>` : ""}</dl>
    </section>
  `;
}

function renderTaskContainment() {
  const container = document.querySelector("#taskContainment");
  const task = taskById(state.selectedTaskId);
  if (container && task) container.innerHTML = renderContainmentPanel(task);
}

function notificationStatusText(notification) {
  if (!notification) return "Desktop notification pending";
  if (notification.status === "not_applicable") return "No desktop notification requested";
  if (notification.status === "sent") {
    return `Desktop notification sent${notification.attemptedAt ? ` ${new Date(notification.attemptedAt).toLocaleString()}` : ""}`;
  }
  if (notification.status === "failed") {
    return `Desktop notification failed${notification.error ? `: ${notification.error}` : ""}`;
  }
  return "Desktop notification pending";
}

function plural(count, singular, pluralLabel = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralLabel}`;
}

function formatAge(ageMs) {
  if (!Number.isFinite(ageMs)) return "age unavailable";
  if (ageMs < 60_000) return "just now";
  if (ageMs < 60 * 60_000) return `${Math.floor(ageMs / 60_000)}m old`;
  if (ageMs < 24 * 60 * 60_000) return `${Math.floor(ageMs / (60 * 60_000))}h old`;
  if (ageMs < 14 * 24 * 60 * 60_000) return `${Math.floor(ageMs / (24 * 60 * 60_000))}d old`;
  return `${Math.floor(ageMs / (7 * 24 * 60 * 60_000))}w old`;
}

function inboxAgeMs(item) {
  const timestamp = Date.parse(String(item.updatedAt || ""));
  return Number.isFinite(timestamp) ? Math.max(0, Date.now() - timestamp)
    : item.ageMs === null || item.ageMs === undefined ? Number.NaN : Number(item.ageMs);
}

function inboxAge(item) {
  const updatedAt = String(item.updatedAt || "");
  const label = formatAge(inboxAgeMs(item));
  return updatedAt
    ? `<time datetime="${escapeHtml(updatedAt)}" title="${escapeHtml(new Date(updatedAt).toLocaleString())}">${escapeHtml(label)}</time>`
    : `<span>${escapeHtml(label)}</span>`;
}

function inboxChecklist(item) {
  const checklist = Array.isArray(item.checklist) ? item.checklist : [];
  const label = item.checklistLabel || "Handoff checklist";
  if (!checklist.length) {
    return `
      <div class="owner-inbox-checklist empty">
        <strong>${escapeHtml(label)}</strong>
        <p>No acceptance criteria were recorded for this handoff.</p>
      </div>
    `;
  }
  return `
    <details class="owner-inbox-checklist">
      <summary>${escapeHtml(label)} · ${plural(checklist.length, "item")}</summary>
      <ul>
        ${checklist.map((entry) => {
    const text = typeof entry === "string" ? entry : entry.text;
    const taskId = typeof entry === "string" ? "" : entry.taskId;
    return `<li>${taskId ? `<span>${escapeHtml(taskId)}</span>` : ""}${escapeHtml(text)}</li>`;
  }).join("")}
      </ul>
    </details>
  `;
}

function renderSystemStatus() {
  const pause = state.ownerInbox?.operatorPause;
  const promotion = state.workerHealth?.promotion;
  const promotionProblem = promotion && !promotion.ok;
  const promotionMessage = {
    heartbeat_missing: "The promotion worker has not reported its health yet.",
    heartbeat_invalid: "The promotion worker health record could not be verified.",
    heartbeat_stale: "The promotion worker has not reported recently.",
    promotion_sweep_failed: "One or more promotion checks need attention.",
    worker_data_root_mismatch: "The promotion worker is connected to the wrong data directory.",
  }[promotion?.reason] || "Promotion health is unavailable.";
  systemStatus.hidden = !pause && !promotionProblem;
  if (systemStatus.hidden) {
    systemStatus.innerHTML = "";
    return;
  }
  systemStatus.innerHTML = `${pause ? `
    <div>
      <strong>Automation is paused</strong>
      <span>${escapeHtml(pause.reason || "StudioOps is not starting new builder or reviewer runs.")}</span>
    </div>
    <button type="button" data-resume-automation>Resume after verification</button>
  ` : ""}${promotionProblem ? `
    <div role="status">
      <strong>Promotion needs attention</strong>
      <span>${escapeHtml(promotionMessage)}${promotion.activeFailureCount ? ` (${Number(promotion.activeFailureCount)} affected candidates)` : ""} This warning does not pause other workers.</span>
    </div>
  ` : ""}`;
}

function inboxTaskLinks(item) {
  if (item.tasks?.length) {
    return item.tasks.map((task) => `
      <button type="button" class="inbox-task-link" data-inbox-task-id="${escapeHtml(task.id)}">
        <span>${escapeHtml(task.id)}</span>
        <strong>${escapeHtml(task.title)}</strong>
      </button>
    `).join("");
  }
  if (!item.taskId) return "";
  return `
    <button type="button" class="inbox-task-link" data-inbox-task-id="${escapeHtml(item.taskId)}">
      <span>${escapeHtml(item.taskId)}</span>
      <strong>Open task details</strong>
    </button>
  `;
}

function inboxPrimaryAction(item) {
  const action = item.primaryAction || {};
  const href = safeHttpUrl(action.href);
  if (action.type === "task" && action.taskId) {
    return `
      <button type="button" class="primary-action" data-inbox-task-id="${escapeHtml(action.taskId)}">
        ${escapeHtml(action.label || "Open task")}
      </button>
    `;
  }
  if (action.type === "command" && action.value) {
    return `
      <button type="button" class="primary-action" data-copy-inbox-value="${escapeHtml(action.value)}">
        ${escapeHtml(action.label || "Copy command")}
      </button>
    `;
  }
  if (href) {
    const external = action.type === "pr" ? ` target="_blank" rel="noreferrer"` : "";
    return `<a class="primary-action" href="${escapeHtml(href)}"${external}>${escapeHtml(action.label || "Open")}</a>`;
  }
  return `<span class="primary-action unavailable" aria-disabled="true">Primary action unavailable</span>`;
}

function inboxSecondaryActions(item) {
  if (item.group === "operations") return "";
  const primaryHref = safeHttpUrl(item.primaryAction?.href);
  const prUrl = safeHttpUrl(item.prUrl);
  const links = [];
  if (prUrl && prUrl !== primaryHref) {
    links.push(`<a href="${escapeHtml(prUrl)}" target="_blank" rel="noreferrer">Open pull request</a>`);
  }
  if (item.integrationBranch) links.push(`<span>${escapeHtml(item.integrationBranch)}</span>`);
  return links.join("");
}

function admissionSummary(item) {
  if (item.classification !== "budget_pause" || !item.admission) return "";
  const admission = item.admission;
  const limit = (current, maximum, label) => {
    if (maximum === null || maximum === undefined) return "";
    return `<div><dt>${escapeHtml(label)}</dt><dd>${current === null || current === undefined ? "" : `${escapeHtml(current)} of `}${escapeHtml(maximum)}</dd></div>`;
  };
  return `
    <dl class="admission-summary" aria-label="Bounded credit admission summary">
      <div><dt>Tier</dt><dd>${escapeHtml(admission.tier || "unclassified")}</dd></div>
      <div><dt>Reason</dt><dd>${escapeHtml(admission.reason || "credit admission paused")}</dd></div>
      <div><dt>Retry</dt><dd>${escapeHtml(admission.retry || "Automatic telemetry retry")}</dd></div>
      ${limit(null, admission.maxConcurrentRuns, "Concurrency")}
      ${limit(admission.attemptsConsumed, admission.maxAttempts, "Attempts")}
      ${limit(admission.estimatedTokensPerRun, admission.maxInFlightEstimatedTokens, "Estimated tokens")}
    </dl>
  `;
}

function inboxItemMarkup(item) {
  const identity = item.taskId || item.bundleId || "project";
  const showTaskLinks = item.tasks?.length
    || (item.taskId && item.primaryAction?.type !== "task");
  const diagnostic = item.diagnostic
    ? `<span class="inbox-label diagnostic">${escapeHtml(item.diagnosticLabel || "Non-production diagnostic")}</span>`
    : "";
  const stale = item.stale ? `<span class="inbox-label stale">Stale record</span>` : "";
  const budgetPaused = item.classification === "budget_pause"
    ? `<span class="inbox-label budget-paused">Budget paused</span>` : "";
  return `
    <article class="owner-inbox-item ${escapeHtml(item.severity || "action")}">
      <div class="owner-inbox-item-heading">
        <div>
          <span class="inbox-item-meta">
            <strong>${escapeHtml(item.projectKey || item.projectName || "project")}</strong>
            <span aria-hidden="true">·</span>
            <span>${escapeHtml(identity)}</span>
            <span aria-hidden="true">·</span>
            ${inboxAge(item)}
          </span>
          <h3>${escapeHtml(item.title)}</h3>
        </div>
        <div class="inbox-labels">
          ${diagnostic}
          ${budgetPaused}
          ${stale}
          <span class="inbox-status">${escapeHtml(String(item.status || "").replaceAll("_", " "))}</span>
        </div>
      </div>
      <p>${escapeHtml(item.nextAction || "")}</p>
      ${item.blocker ? `
        <div class="inbox-blocker">
          <strong>${escapeHtml(item.blocker.reason || "Automation blocked")}</strong>
          ${item.blocker.attempts ? `<span>${escapeHtml(item.blocker.attempts)} attempt${item.blocker.attempts === 1 ? "" : "s"} consumed${item.blocker.maxAttempts ? ` of ${escapeHtml(item.blocker.maxAttempts)}` : ""}</span>` : ""}
        </div>
      ` : ""}
      ${admissionSummary(item)}
      ${inboxChecklist(item)}
      <div class="owner-inbox-actions">
        ${inboxPrimaryAction(item)}
        ${inboxSecondaryActions(item)}
      </div>
      ${showTaskLinks ? `<div class="owner-inbox-tasks" aria-label="Tasks in this handoff">${inboxTaskLinks(item)}</div>` : ""}
      <small class="notification-delivery ${escapeHtml(item.notification?.status || "pending")}">${escapeHtml(notificationStatusText(item.notification))}</small>
    </article>
  `;
}

function inboxGroups(inbox) {
  if (Array.isArray(inbox.groups) && inbox.groups.length) return inbox.groups;
  const definitions = {
    decisions: ["Owner decisions", "Validated QA, release approvals, and explicit owner exceptions."],
    operations: ["Operations", "Automation recovery that does not require code or product approval."],
    legacy: ["Legacy records", "Historical records that are not current QA handoffs."],
  };
  return Object.entries(definitions).map(([id, [label, description]]) => {
    const items = (inbox.items || []).filter((item) => (item.group || "decisions") === id);
    return { id, label, description, count: items.length, oldestAt: "", items };
  });
}

function inboxGroupMarkup(group) {
  const items = Array.isArray(group.items) ? group.items : [];
  const count = Number(group.count ?? items.length);
  const ages = items
    .map(inboxAgeMs)
    .filter(Number.isFinite);
  const oldestAge = ages.length
    ? formatAge(Math.max(...ages))
    : "No records";
  const open = group.id !== "legacy" ? " open" : "";
  return `
    <details id="inbox-group-${escapeHtml(group.id)}" class="owner-inbox-group ${escapeHtml(group.id)}"${open}>
      <summary>
        <span class="inbox-group-count">
          <span aria-hidden="true">${escapeHtml(count)}</span>
          <span class="visually-hidden">${plural(count, "record")} in this group.</span>
        </span>
        <span class="inbox-group-copy">
          <strong>${escapeHtml(group.label || group.id)}</strong>
          <span>${escapeHtml(group.description || "")}</span>
        </span>
        <span class="inbox-group-age">${escapeHtml(oldestAge === "No records" ? oldestAge : `Oldest ${oldestAge}`)}</span>
      </summary>
      <div class="inbox-group-items">
        ${items.length ? items.map(inboxItemMarkup).join("") : `
          <div class="inbox-state empty">
            <strong>No ${escapeHtml(String(group.label || group.id).toLowerCase())}</strong>
            <span>This group will update on refresh when a matching record exists.</span>
          </div>
        `}
      </div>
    </details>
  `;
}

function renderInboxLoading() {
  ownerInbox.hidden = false;
  ownerInbox.setAttribute("aria-busy", "true");
  attentionButton.disabled = true;
  attentionCount.textContent = "…";
  operationsButton.hidden = true;
  ownerInboxCount.textContent = "Loading…";
  ownerInboxSummary.textContent = "Loading current decisions and operational records…";
  ownerInboxList.innerHTML = `
    <div class="inbox-state" role="status">
      <strong>Loading owner inbox</strong>
      <span>Classifying decision, operations, and legacy records without changing task state.</span>
    </div>
  `;
}

function renderInboxError(error) {
  ownerInbox.hidden = false;
  ownerInbox.setAttribute("aria-busy", "false");
  attentionButton.disabled = true;
  attentionCount.textContent = "!";
  operationsButton.hidden = true;
  ownerInboxCount.textContent = "Unavailable";
  ownerInboxSummary.textContent = "The latest inbox state could not be loaded.";
  ownerInboxList.innerHTML = `
    <div class="inbox-state error" role="alert">
      <strong>Owner inbox failed to load</strong>
      <span>${escapeHtml(error?.message || "Request failed.")}</span>
      <button type="button" data-retry-inbox>Retry</button>
    </div>
  `;
}

function renderOwnerInbox() {
  const inbox = state.ownerInbox || {};
  const groups = inboxGroups(inbox);
  const counts = Object.fromEntries(groups.map((group) => [group.id, Number(group.count || 0)]));
  const decisionCount = counts.decisions || 0;
  const operationCount = counts.operations || 0;
  const legacyCount = counts.legacy || 0;
  ownerInbox.hidden = false;
  ownerInbox.setAttribute("aria-busy", "false");
  attentionButton.disabled = false;
  attentionCount.textContent = String(decisionCount);
  attentionButton.setAttribute("aria-label", plural(decisionCount, "owner decision"));
  operationsButton.hidden = operationCount === 0;
  operationsCount.textContent = String(operationCount);
  operationsButton.setAttribute("aria-label", plural(operationCount, "operational record"));
  ownerInboxCount.textContent = plural(decisionCount, "decision");
  ownerInboxSummary.textContent = `${plural(decisionCount, "owner decision")} · ${plural(operationCount, "operation")} · ${plural(legacyCount, "legacy record")}`;
  ownerInboxList.innerHTML = groups.map(inboxGroupMarkup).join("");
}

function renderProjectSettings() {
  const project = selectedProject();
  if (!project) {
    projectSettings.innerHTML = "";
    return;
  }
  const policy = project.reviewPolicy || {};
  projectSettings.innerHTML = `
    <form class="project-settings-form" data-project-settings>
      <h3>Review Policy</h3>
      <label class="checkbox-row">
        <input name="trustLeadApprovals" type="checkbox" ${policy.trustLeadApprovals ? "checked" : ""}>
        Trust Leads
      </label>
      <p class="muted-note">Lead-approved work goes to QA Review instead of asking you to review every task one by one.</p>
      <label>QA Integration Branch
        <input name="integrationBranch" value="${escapeHtml(policy.integrationBranch || "")}" placeholder="qa/${escapeHtml(project.key)}">
      </label>
      <button type="submit">Save Policy</button>
    </form>
  `;
}

function hostedQaMessage(record) {
  const messages = {
    qualification_missing: "Hosted QA receipt: not recorded",
    owner_packet_changed: "Hosted QA receipt: stale after requirements or owner review changed",
    review_changed: "Hosted QA receipt: stale after review changed",
    evidence_stale: "Hosted QA receipt: expired",
    policy_mismatch: "Hosted QA receipt: current policy differs",
    revoked: "Hosted QA receipt: revoked",
    qualified: "Hosted QA receipt: current",
  };
  return messages[record?.reason] || "Hosted QA receipt: unavailable";
}

function renderQaReviewPanel() {
  const project = selectedProject();
  if (!project) {
    qaReviewPanel.innerHTML = "";
    return;
  }
  const items = state.tasks
    .filter((task) => task.projectId === project.id)
    .filter((task) => ["qa_review", "approved_for_main", "promotion_blocked"].includes(task.status));
  const bundles = state.qaBundles
    .filter((bundle) => bundle.projectId === project.id)
    .filter((bundle) => ["ready", "partially_reviewed", "passed", "release_candidate_ready"].includes(bundle.status));
  qaReviewPanel.innerHTML = `
    <section class="qa-review-list">
      <div class="section-heading">
        <h3>QA Bundles</h3>
        <span>${bundles.length} active</span>
      </div>
      ${bundles.map((bundle) => {
    const firstDecision = ["ready", "partially_reviewed"].includes(bundle.status);
    const packetDigest = state.qaDecisionCoordinates.bundles?.[bundle.id] || "";
    const promotionPrUrl = safeHttpUrl(bundle.promotionPrUrl);
    const previewUrl = safeHttpUrl(bundle.previewUrl);
    const presentation = qaBundlePresentation(bundle, state.ownerInbox);
    return `
        <article class="qa-bundle-card">
          <div class="qa-bundle-heading">
            <span class="task-id-pill">${escapeHtml(bundle.id)}</span>
            <strong>${escapeHtml(presentation.summary)}</strong>
          </div>
          <p>${escapeHtml(bundle.integrationBranch || "QA branch")} · ${escapeHtml((bundle.integrationCommit || "").slice(0, 10))}</p>
          <p class="muted-note">Owner review packet <code>${escapeHtml(packetDigest.slice(0, 19) || "unavailable")}</code></p>
          <p class="muted-note">${escapeHtml(hostedQaMessage(state.hostedQaStatus.bundles[bundle.id]))}</p>
          ${presentation.revocationPending
    ? `<span class="empty-pill">QA revocation pending</span>`
    : presentation.releaseReady
    ? promotionPrUrl
      ? `<a href="${escapeHtml(promotionPrUrl)}" target="_blank" rel="noreferrer">Open release-candidate PR</a>`
      : `<span class="empty-pill">Release-candidate PR unavailable</span>`
    : previewUrl ? `<a href="${escapeHtml(previewUrl)}">Open local QA preview</a>` : `<code>${escapeHtml(bundle.previewCheckoutPath || "Preview URL not configured")}</code>`}
          <div class="qa-bundle-tasks">
            ${(bundle.tasks || []).map((task) => `
              <button type="button" data-task-id="${escapeHtml(task.id)}">
                <span>${escapeHtml(task.id)}</span>
                <strong>${escapeHtml(task.title)}</strong>
              </button>
            `).join("")}
          </div>
          ${presentation.revocationPending ? `
            <p class="muted-note" role="status">This candidate has a durable QA revocation request. Release approval actions are unavailable until reconciliation completes.</p>
          ` : presentation.releaseReady ? `
            <p class="muted-note">Lead review and local QA passed. Merging the PR updates main; production still requires an explicit release.</p>
          ` : bundle.status === "passed" ? `
            <p class="muted-note">This exact candidate passed QA and is queued for promotion. You can still revoke approval before merge.</p>
          ` : ""}
          ${presentation.revocationPending ? "" : `
            <label>QA notes
              <textarea rows="2" data-qa-bundle-notes="${escapeHtml(bundle.id)}" placeholder="What you tested, or what needs to change"></textarea>
            </label>
            <div class="qa-bundle-actions">
              ${firstDecision ? `<button type="button" data-qa-bundle-decision="passed" data-qa-bundle-id="${escapeHtml(bundle.id)}" ${packetDigest ? "" : "disabled"}>Pass bundle</button>` : ""}
              <button type="button" class="secondary" data-qa-bundle-decision="failed" data-qa-bundle-id="${escapeHtml(bundle.id)}" ${packetDigest ? "" : "disabled"}>${firstDecision ? "Return bundle" : "Revoke QA approval"}</button>
            </div>
          `}
        </article>
      `;
  }).join("") || `<p class="muted-note">No validated QA bundle is ready yet.</p>`}
      <div class="section-heading qa-task-heading">
        <h3>Tasks in QA</h3>
        <span>${items.length} active</span>
      </div>
      ${items.length ? `
        <div class="qa-review-items">
          ${items.map((task) => {
            const qaBranch = integrationBranch(task, project);
            const qaBranchHref = integrationBranchUrl(task, project);
            const qaBranchMeta = qaBranch
              ? `<div class="qa-card-meta">
                  <span>${escapeHtml(task.status === "approved_for_main" ? "promotion queued" : task.status === "promotion_blocked" ? "promotion blocked" : `QA ${integrationStatusLabel(task)}`)}</span>
                  ${qaBranchHref ? `<a href="${escapeHtml(qaBranchHref)}" target="_blank" rel="noreferrer">Open ${escapeHtml(qaBranch)}</a>` : `<span>${escapeHtml(qaBranch)}</span>`}
                </div>`
              : "";
            return `
            <article class="qa-review-item">
              <button type="button" data-task-id="${escapeHtml(task.id)}">
                <span class="task-id-pill">${escapeHtml(task.id)}</span>
                <strong>${escapeHtml(task.title)}</strong>
                <small>${escapeHtml(task.branchName || "No branch")} ${task.prUrl ? "· PR linked" : "· No PR"}</small>
                <small>${escapeHtml(hostedQaMessage(state.hostedQaStatus.tasks[task.id]))}</small>
              </button>
              ${qaBranchMeta}
            </article>
          `;
          }).join("")}
        </div>
      ` : `<p class="muted-note">Nothing is waiting for local QA yet.</p>`}
    </section>
  `;
}

function qaBundlePresentation(bundle, inbox) {
  const groups = Array.isArray(inbox?.groups) ? inbox.groups : [];
  const fallbackItems = Array.isArray(inbox?.items) ? inbox.items : [];
  const items = groups.length ? groups.flatMap((group) => group.items || []) : fallbackItems;
  const revocationPending = items.some((item) => (
    item.bundleId === bundle.id
    && item.classification === "revocation_pending"
  ));
  const releaseApproval = items.some((item) => (
    item.bundleId === bundle.id
    && item.classification === "release_approval"
  ));
  const releaseReady = bundle.status === "release_candidate_ready"
    && releaseApproval
    && !revocationPending;
  return {
    revocationPending,
    releaseReady,
    summary: `${bundle.tasks?.length || 0} changes ${revocationPending
      ? "blocked by pending QA revocation"
      : releaseReady
        ? "ready to merge"
        : bundle.status === "release_candidate_ready"
          ? "blocked pending release reconciliation"
          : "ready to test"}`,
  };
}

function renderTasks() {
  const tasks = visibleTasks();
  taskBoard.innerHTML = tasks.map((task) => {
    const project = projectFor(task);
    const childCount = state.tasks.filter((item) => item.parentTaskId === task.id).length;
    const dependencies = (task.dependsOnTaskIds || []).map(taskById).filter(Boolean);
    const parent = task.parentTaskId ? taskById(task.parentTaskId) : null;
    const qaBranch = integrationBranch(task, project);
    const qaBranchHref = integrationBranchUrl(task, project);
    const qaMeta = ["qa_review", "approved_for_main", "promotion_blocked"].includes(task.status) && (qaBranch || task.promotionStatus)
      ? `<div class="qa-card-meta">
          <span>${escapeHtml(task.promotionStatus ? `Promotion ${promotionStatusLabel(task)}` : `QA ${integrationStatusLabel(task)}`)}</span>
          ${qaBranchHref ? `<a href="${escapeHtml(qaBranchHref)}" target="_blank" rel="noreferrer">Open ${escapeHtml(qaBranch)}</a>` : `<span>${escapeHtml(qaBranch)}</span>`}
        </div>`
      : "";
    return `
      <article class="task-card ${task.id === state.selectedTaskId ? "selected" : ""}">
        <button type="button" class="task-card-main" data-task-id="${escapeHtml(task.id)}">
          <div class="task-card-top">
            <span class="task-id-pill">${escapeHtml(task.id)}</span>
            <span class="priority">${escapeHtml(task.type || task.priority || "task")}</span>
          </div>
          <span class="status ${escapeHtml(task.status)}">${escapeHtml(task.status)}</span>
          <h3>${escapeHtml(task.title)}</h3>
          <p>${escapeHtml(task.description || "No description yet.")}</p>
          <span class="workflow-owner">${escapeHtml(workflowGate(task))}${task.reviewCycle ? ` · cycle ${escapeHtml(task.reviewCycle)}` : ""}</span>
          <small>${escapeHtml(project?.key || "unknown")} · ${escapeHtml(task.priority || "medium")}${parent ? ` · parent ${escapeHtml(parent.id)} ${escapeHtml(parent.title)}` : ""}${childCount ? ` · ${childCount} child${childCount === 1 ? "" : "ren"}` : ""}${dependencies.length ? ` · depends on ${dependencies.map((item) => `${item.id} ${item.title}`).join(", ")}` : ""}${task.attachmentCount ? ` · ${task.attachmentCount} attachment${task.attachmentCount === 1 ? "" : "s"}` : ""}</small>
        </button>
        ${qaMeta}
      </article>
    `;
  }).join("") || `<p>No tasks match this view.</p>`;
}

function renderHierarchyPanel(task) {
  const dependsOnValue = (task.dependsOnTaskIds || []).join(", ");
  return `
    <section class="detail-section hierarchy-section">
      <div class="section-heading">
        <h3>Epic & Dependencies</h3>
        <span>${escapeHtml(task.type || "task")}</span>
      </div>
      <div class="relationship-grid">
        <div>
          <h4>Parent</h4>
          ${task.parent ? taskReferenceCard(task.parent) : `<p class="muted-note">No parent epic/task linked.</p>`}
        </div>
        <div>
          <h4>Children</h4>
          ${taskRelationshipList(task.children || [], "No child tasks yet.")}
        </div>
        <div>
          <h4>Depends On</h4>
          ${taskRelationshipList(task.dependencies || [], "No dependencies recorded.")}
        </div>
      </div>
      <div class="relationship-edit-grid">
        <h4>Edit Relationship IDs</h4>
        <label>Parent Epic/Task ID <input name="detailParentTaskId" value="${escapeHtml(task.parentTaskId || "")}" placeholder="task_12"></label>
        <label>Depends On Task IDs <textarea name="detailDependsOnTaskIds" rows="2" placeholder="task_1, task_2">${escapeHtml(dependsOnValue)}</textarea></label>
        <button type="button" data-action="save-relationships">Save Relationships</button>
      </div>
    </section>
  `;
}

function renderBranchPanel(task, project) {
  const branchHref = safeHttpUrl(branchUrl(project, task.branchName));
  const prUrl = safeHttpUrl(task.prUrl);
  return `
    <section class="detail-section branch-section">
      <div class="section-heading">
        <h3>Git Association</h3>
        <span>${escapeHtml(task.branchName || "No branch linked yet")}</span>
      </div>
      <div class="branch-links">
        ${branchHref ? `<a href="${escapeHtml(branchHref)}" target="_blank" rel="noreferrer">Open Feature Branch</a>` : `<span class="empty-pill">Add a GitHub repo URL and branch name to open the branch.</span>`}
        ${prUrl ? `<a href="${escapeHtml(prUrl)}" target="_blank" rel="noreferrer">Open Pull Request</a>` : `<span class="empty-pill">No PR linked yet</span>`}
      </div>
      <div class="branch-edit-grid">
        <label>Feature Branch <input name="branchName" value="${escapeHtml(task.branchName || "")}" placeholder="codex/project-task-short-title"></label>
        <label>Pull Request URL <input name="prUrl" value="${escapeHtml(task.prUrl || "")}" placeholder="https://github.com/owner/repo/pull/123"></label>
        <button type="button" data-action="save-git-links">Save Git Links</button>
      </div>
    </section>
  `;
}

function renderIntegrationPanel(task, project) {
  const enabled = trustLeadApprovalsEnabled(project);
  const qaBranch = integrationBranch(task, project);
  if (!enabled && !qaBranch && !task.integrationStatus) return "";
  const qaBranchHref = integrationBranchUrl(task, project);
  const validation = task.integrationValidation?.commands || [];
  return `
    <section class="detail-section integration-section">
      <div class="section-heading">
        <h3>QA Integration</h3>
        <span>${escapeHtml(integrationStatusLabel(task))}</span>
      </div>
      <div class="workflow-grid">
        <div>
          <strong>Trust Leads</strong>
          <span>${enabled ? "enabled" : "disabled"}</span>
        </div>
        <div>
          <strong>Integration branch</strong>
          <span>${qaBranchHref ? `<a class="inline-link" href="${escapeHtml(qaBranchHref)}" target="_blank" rel="noreferrer">${escapeHtml(qaBranch)}</a>` : escapeHtml(qaBranch || "not configured")}</span>
        </div>
        <div>
          <strong>Commit</strong>
          <span>${escapeHtml(task.integrationCommit || "not ready")}</span>
        </div>
        <div>
          <strong>Updated</strong>
          <span>${task.integrationUpdatedAt ? escapeHtml(new Date(task.integrationUpdatedAt).toLocaleString()) : "not run"}</span>
        </div>
      </div>
      ${task.integrationConflictFiles?.length ? `
        <div class="conflict-list">
          <strong>Conflicts</strong>
          ${task.integrationConflictFiles.map((file) => `<code>${escapeHtml(file)}</code>`).join("")}
        </div>
      ` : ""}
      ${validation.length ? `
        <div class="validation-list">
          <strong>Validation</strong>
          ${validation.map((item) => `<code>${escapeHtml(item.command)}: ${item.ok ? "passed" : "failed"}</code>`).join("")}
        </div>
      ` : ""}
    </section>
  `;
}

function promotionStatusLabel(task) {
  const status = String(task.promotionStatus || "").trim();
  if (!status) return task.status === "approved_for_main" ? "queued" : "not queued";
  return status.replaceAll("_", " ");
}

function renderPromotionPanel(task, project) {
  if (!["approved_for_main", "promotion_blocked", "merged"].includes(task.status) && !task.promotionStatus) return "";
  const targetBranch = task.promotionTargetBranch || project?.promotion?.targetBranch || project?.defaultBranch || "main";
  const targetHref = branchUrl(project, targetBranch);
  const validation = task.promotionValidation?.commands || [];
  return `
    <section class="detail-section promotion-section">
      <div class="section-heading">
        <h3>Main Promotion</h3>
        <span>${escapeHtml(promotionStatusLabel(task))}</span>
      </div>
      <div class="workflow-grid">
        <div>
          <strong>Target branch</strong>
          <span>${targetHref ? `<a class="inline-link" href="${escapeHtml(targetHref)}" target="_blank" rel="noreferrer">${escapeHtml(targetBranch)}</a>` : escapeHtml(targetBranch || "not configured")}</span>
        </div>
        <div>
          <strong>Commit</strong>
          <span>${escapeHtml(task.promotionCommit || "not promoted")}</span>
        </div>
        <div>
          <strong>Updated</strong>
          <span>${task.promotionUpdatedAt ? escapeHtml(new Date(task.promotionUpdatedAt).toLocaleString()) : "not run"}</span>
        </div>
        <div>
          <strong>Worker</strong>
          <span>${escapeHtml(task.assignedAgentRole || "promotion-worker")}</span>
        </div>
      </div>
      ${task.promotionConflictFiles?.length ? `
        <div class="conflict-list">
          <strong>Conflicts</strong>
          ${task.promotionConflictFiles.map((file) => `<code>${escapeHtml(file)}</code>`).join("")}
        </div>
      ` : ""}
      ${validation.length ? `
        <div class="validation-list">
          <strong>Validation</strong>
          ${validation.map((item) => `<code>${escapeHtml(item.command)}: ${item.ok ? "passed" : "failed"}</code>`).join("")}
        </div>
      ` : ""}
    </section>
  `;
}

function renderQaDecisionPanel(task) {
  if (!["qa_review", "approved_for_main", "promotion_blocked"].includes(task.status)) return "";
  const firstDecision = task.status === "qa_review";
  const packetDigest = state.qaDecisionCoordinates.tasks?.[task.id] || "";
  const ready = task.status === "approved_for_main" || !task.integrationStatus || task.integrationStatus === "ready";
  const disabledAttr = ready ? "" : "disabled";
  const statusCopy = task.status === "approved_for_main"
    ? "This task passed local QA and is queued for promotion."
    : ready
      ? "Review the local QA preview, then pass or fail this task."
      : `QA cannot pass until integration is ready. Current state: ${integrationStatusLabel(task)}.`;
  return `
    <section class="detail-section qa-decision-section">
      <div class="section-heading">
        <h3>Owner QA Decision</h3>
        <span>${escapeHtml(task.status === "approved_for_main" ? "passed" : integrationStatusLabel(task))}</span>
      </div>
      <p class="muted-note">${escapeHtml(statusCopy)}</p>
      <p class="muted-note">Owner review packet <code>${escapeHtml(packetDigest.slice(0, 19) || "unavailable")}</code></p>
      ${task.qaDecision ? `
        <div class="workflow-grid">
          <div>
            <strong>Last decision</strong>
            <span>${escapeHtml(task.qaDecision.outcome || "")}</span>
          </div>
          <div>
            <strong>By</strong>
            <span>${escapeHtml(task.qaDecision.author || "")}</span>
          </div>
          <div>
            <strong>At</strong>
            <span>${task.qaDecision.decidedAt ? escapeHtml(new Date(task.qaDecision.decidedAt).toLocaleString()) : ""}</span>
          </div>
        </div>
      ` : ""}
      <label>QA Notes
        <textarea name="qaDecisionNotes" rows="3" placeholder="What you checked locally, what failed, or anything the builder should know.">${escapeHtml(task.qaDecision?.notes || "")}</textarea>
      </label>
      <div class="qa-decision-actions">
        ${firstDecision ? `<button type="button" data-qa-decision="passed" ${disabledAttr} ${packetDigest ? "" : "disabled"}>QA Passed</button>` : ""}
        <button type="button" data-qa-decision="failed" ${packetDigest ? "" : "disabled"}>${firstDecision ? "QA Failed" : "Revoke QA approval"}</button>
      </div>
    </section>
  `;
}

function renderStandardsPanel(project) {
  const standards = project?.standards || [];
  return `
    <section class="detail-section standards-section">
      <div class="section-heading">
        <h3>Project Standards</h3>
        <span>${standards.length} file${standards.length === 1 ? "" : "s"}</span>
      </div>
      <div class="standards-list">
        ${standards.map((item) => `<code>${escapeHtml(item)}</code>`).join("") || `<p class="muted-note">No standards attached to this project yet.</p>`}
      </div>
    </section>
  `;
}

function renderComments(comments) {
  return `
    <section class="detail-section comments-section">
      <div class="section-heading">
        <h3>Builder Notes & PR Updates</h3>
        <span>${comments.length} comment${comments.length === 1 ? "" : "s"}</span>
      </div>
      <div class="comment-list">
        ${comments.map((comment) => `
          <article class="comment-card">
            <div>
              <strong>${escapeHtml(comment.author || "user")}</strong>
              <time>${escapeHtml(new Date(comment.createdAt).toLocaleString())}</time>
            </div>
            <p>${linkifyText(comment.body)}</p>
          </article>
        `).join("") || `<p class="muted-note">No builder notes yet.</p>`}
      </div>
      <form class="comment-form" data-comment-form>
        <label>Author <input name="author" value="Codex Builder"></label>
        <label>Comment <textarea name="body" rows="4" placeholder="What changed, validation results, PR link, known gaps..."></textarea></label>
        <button type="submit">Add Comment</button>
      </form>
    </section>
  `;
}

async function renderDetail() {
  const task = state.tasks.find((item) => item.id === state.selectedTaskId);
  if (!task) {
    taskDetail.innerHTML = `<p>${state.routeTaskId ? `Task ${escapeHtml(state.routeTaskId)} was not found.` : "Select a task to view prompts and review metadata."}</p>`;
    return;
  }
  const detail = await api(`/api/tasks/${task.id}/detail`);
  const fullTask = detail.task;
  const project = fullTask.project || projectFor(task);
  const prompts = detail.prompts || {};
  const link = taskUrl(task.id);
  const isFullPage = Boolean(state.routeTaskId);
  taskDetail.innerHTML = `
    ${isFullPage ? `<button class="back-link" type="button" data-action="back-to-board">Back to board</button>` : ""}
    <div class="detail-hero">
      <div>
        <span class="task-id-pill hero-task-id">${escapeHtml(fullTask.id)}</span>
        <div class="detail-title">${escapeHtml(fullTask.title)}</div>
        <p>${escapeHtml(project?.name || "Unknown project")} · ${escapeHtml(fullTask.status)} · ${escapeHtml(fullTask.priority)}</p>
      </div>
      ${!isFullPage ? `<a href="${escapeHtml(link)}">Open Full Page</a>` : ""}
    </div>
    ${renderRemediationPanel(fullTask)}
    ${renderReviewPanel(fullTask, project)}
    <div id="taskContainment">${renderContainmentPanel(fullTask)}</div>
    <div class="detail-grid ${isFullPage ? "detail-grid-full" : ""}">
      <section class="detail-section">
        <h3>Description</h3>
        <p>${escapeHtml(fullTask.description || "No description yet.")}</p>
        ${fullTask.userStory ? `<h3>User Story</h3><p>${escapeHtml(fullTask.userStory)}</p>` : ""}
        ${fullTask.expectedOutcome ? `<h3>Expected Outcome</h3><p>${escapeHtml(fullTask.expectedOutcome)}</p>` : ""}
        <h3>Delivery Mode</h3><p>${escapeHtml(fullTask.deliveryMode || "functional")}</p>
        ${fullTask.architectureRequired ? `<h3>Systems Architecture</h3><p>${escapeHtml(fullTask.architectureStatus || "pending")}</p>${fullTask.architectureSummary ? `<p>${escapeHtml(fullTask.architectureSummary)}</p>` : ""}` : ""}
      </section>
      ${renderHierarchyPanel(fullTask)}
      ${renderBranchPanel(fullTask, project)}
      ${renderIntegrationPanel(fullTask, project)}
      ${renderQaDecisionPanel(fullTask)}
      ${renderPromotionPanel(fullTask, project)}
      ${renderStandardsPanel(project)}
    </div>
    ${attachmentList(fullTask.attachments)}
    <h3>Task Link</h3>
    <p><a class="plain-link" href="${escapeHtml(taskPath(task.id))}">${escapeHtml(link)}</a></p>
    <div class="detail-actions">
      <button type="button" data-status="ready">Ready</button>
      <button type="button" data-status="in_progress">In Progress</button>
      <button type="button" data-status="builder_review">Builder Review</button>
      <button type="button" data-status="backend_review">Backend Review</button>
      <button type="button" data-status="frontend_review">Frontend Review</button>
      <button type="button" data-status="accessibility_review">Accessibility Review</button>
      <button type="button" data-status="regression_review">Regression Review</button>
      <button type="button" data-status="lead_review">Lead Review</button>
      <button type="button" data-status="qa_review">QA Review</button>
      <button type="button" data-status="approved_for_main">Approved For Main</button>
      <button type="button" data-status="promotion_blocked">Promotion Blocked</button>
      <button type="button" data-status="needs_changes">Needs Changes</button>
      <button type="button" data-status="user_review">User Review</button>
      <button type="button" data-status="done">Done</button>
    </div>
    ${renderComments(fullTask.comments || [])}
    <h3>Systems Architect Prompt</h3>
    <div class="prompt-box">${escapeHtml(prompts["systems-architect"] || "Prompt unavailable.")}</div>
    <h3>Builder Prompt</h3>
    <div class="prompt-box">${escapeHtml(prompts.builder || "Prompt unavailable.")}</div>
    <h3>Backend Reviewer Prompt</h3>
    <div class="prompt-box">${escapeHtml(prompts["backend-reviewer"] || "Prompt unavailable.")}</div>
    <h3>Frontend Reviewer Prompt</h3>
    <div class="prompt-box">${escapeHtml(prompts["frontend-reviewer"] || "Prompt unavailable.")}</div>
    <h3>Accessibility Reviewer Prompt</h3>
    <div class="prompt-box">${escapeHtml(prompts["accessibility-reviewer"] || "Prompt unavailable.")}</div>
    <h3>Primary Lead Reviewer Prompt</h3>
    <div class="prompt-box">${escapeHtml(prompts["lead-reviewer"] || "Prompt unavailable.")}</div>
  `;
}

function render() {
  const isTaskPage = Boolean(state.routeTaskId);
  document.body.classList.toggle("task-page", isTaskPage);
  appLayout.classList.toggle("task-route", isTaskPage);
  detailPanel.classList.toggle("full-detail", isTaskPage);
  detailHeading.textContent = isTaskPage ? "Task Workspace" : "Task Detail";
  renderSystemStatus();
  renderOwnerInbox();
  renderProjects();
  renderTasks();
  renderDetail().catch((error) => {
    taskDetail.innerHTML = `<p>${escapeHtml(error.message)}</p>`;
  });
}

function openImageModal(src, title) {
  if (!src) return;
  imageModalImage.src = src;
  imageModalImage.alt = title || "Attachment preview";
  imageModalCaption.textContent = title || "Attachment preview";
  imageModal.hidden = false;
  document.body.classList.add("modal-open");
}

function closeImageModal() {
  imageModal.hidden = true;
  imageModalImage.removeAttribute("src");
  imageModalCaption.textContent = "";
  document.body.classList.remove("modal-open");
}

async function openTaskModal(taskId) {
  const detail = await api(`/api/tasks/${encodeURIComponent(taskId)}/detail`);
  const task = detail.task;
  const project = task.project || projectFor(task);
  const qaSummary = ["qa_review", "approved_for_main", "promotion_blocked"].includes(task.status) || integrationBranch(task, project) || task.integrationStatus
    ? `<section>
        <h3>QA & Promotion</h3>
        <p>${escapeHtml(integrationStatusLabel(task))}${task.promotionStatus ? ` · promotion ${escapeHtml(promotionStatusLabel(task))}` : ""}${integrationBranch(task, project) ? ` · ${escapeHtml(integrationBranch(task, project))}` : ""}</p>
      </section>`
    : "";
  taskModalOpenLink.href = taskPath(task.id);
  taskModalBody.innerHTML = `
    <div class="task-modal-hero">
      <span class="task-id-pill">${escapeHtml(task.id)}</span>
      <h2 id="taskModalTitle">${escapeHtml(task.title)}</h2>
      <p>${escapeHtml(project?.name || "Unknown project")} · ${escapeHtml(task.status)} · ${escapeHtml(task.priority || "medium")}</p>
    </div>
    <div class="task-modal-grid">
      <section>
        <h3>Description</h3>
        <p>${escapeHtml(task.description || "No description recorded.")}</p>
      </section>
      <section>
        <h3>Current Owner</h3>
        <p>${escapeHtml(workflowGate(task))}</p>
      </section>
      ${qaSummary}
      <section>
        <h3>Parent</h3>
        ${task.parent ? taskReferenceCard(task.parent) : `<p class="muted-note">No parent linked.</p>`}
      </section>
      <section>
        <h3>Depends On</h3>
        ${taskRelationshipList(task.dependencies || [], "No dependencies recorded.")}
      </section>
    </div>
  `;
  taskModal.hidden = false;
  document.body.classList.add("modal-open");
}

function closeTaskModal() {
  taskModal.hidden = true;
  taskModalBody.innerHTML = "";
  taskModalOpenLink.href = "/";
  document.body.classList.remove("modal-open");
}

projectList.addEventListener("click", (event) => {
  const button = event.target.closest("[data-project-id]");
  if (!button) return;
  state.selectedProjectId = button.dataset.projectId;
  state.selectedTaskId = visibleTasks()[0]?.id || "";
  state.routeTaskId = "";
  window.history.pushState(null, "", "/");
  state.progress = { status: "loading", report: null, error: "" };
  render();
  loadProgress();
});

projectProgress.addEventListener("click", (event) => {
  if (!event.target.closest("[data-retry-progress]")) return;
  state.progress = { status: "loading", report: null, error: "" };
  renderProgressBoard();
  loadProgress();
});

progressWindow.addEventListener("change", () => {
  state.progressWindow = progressWindow.value;
  state.progress = { status: "loading", report: null, error: "" };
  renderProgressBoard();
  loadProgress();
});

projectSettings.addEventListener("submit", async (event) => {
  const form = event.target.closest("[data-project-settings]");
  if (!form) return;
  event.preventDefault();
  const project = selectedProject();
  if (!project) return;
  const formData = new FormData(form);
  await api(`/api/projects/${encodeURIComponent(project.id)}`, {
    method: "PATCH",
    body: JSON.stringify({
      reviewPolicy: {
        trustLeadApprovals: formData.get("trustLeadApprovals") === "on",
        integrationBranch: formData.get("integrationBranch") || "",
      },
    }),
  });
  await loadState();
});

qaReviewPanel.addEventListener("click", async (event) => {
  const decisionButton = event.target.closest("[data-qa-bundle-decision]");
  if (decisionButton) {
    const bundleId = decisionButton.dataset.qaBundleId;
    const bundle = state.qaBundles.find((item) => item.id === bundleId);
    if (!bundle) return;
    const notes = qaReviewPanel.querySelector(`[data-qa-bundle-notes="${CSS.escape(bundleId)}"]`)?.value || "";
    await api(`/api/qa/bundles/${encodeURIComponent(bundleId)}/decision`, {
      method: "POST",
      body: JSON.stringify({
        outcome: decisionButton.dataset.qaBundleDecision,
        notes,
        author: "Owner QA",
        candidateId: bundle.candidateId || "",
        manifestDigest: bundle.manifestDigest || "",
        integrationSha: bundle.integrationCommit || "",
        ownerQaPacketDigest: state.qaDecisionCoordinates.bundles?.[bundle.id] || "",
      }),
    });
    await loadState();
    return;
  }
  const button = event.target.closest("[data-task-id]");
  if (!button) return;
  state.selectedTaskId = button.dataset.taskId;
  window.history.pushState(null, "", taskPath(state.selectedTaskId));
  loadState().catch((error) => alert(error.message));
});

taskBoard.addEventListener("click", (event) => {
  const button = event.target.closest("[data-task-id]");
  if (!button) return;
  state.selectedTaskId = button.dataset.taskId;
  window.history.pushState(null, "", taskPath(state.selectedTaskId));
  loadState().catch((error) => alert(error.message));
});

taskDetail.addEventListener("click", async (event) => {
  if (event.target.closest("[data-retry-progress]")) {
    state.progress = { status: "loading", report: null, error: "" };
    renderTaskContainment();
    await loadProgress();
    return;
  }
  const taskPreviewButton = event.target.closest("[data-task-preview-id]");
  if (taskPreviewButton) {
    await openTaskModal(taskPreviewButton.dataset.taskPreviewId);
    return;
  }

  const backButton = event.target.closest("[data-action='back-to-board']");
  if (backButton) {
    state.routeTaskId = "";
    window.history.pushState(null, "", "/");
    await loadState();
    return;
  }

  const attachmentButton = event.target.closest("[data-expand-attachment]");
  if (attachmentButton) {
    openImageModal(attachmentButton.dataset.src, attachmentButton.dataset.title);
    return;
  }

  const gitButton = event.target.closest("[data-action='save-git-links']");
  if (gitButton && state.selectedTaskId) {
    await api(`/api/tasks/${state.selectedTaskId}`, {
      method: "PATCH",
      body: JSON.stringify({
        branchName: taskDetail.querySelector("[name='branchName']")?.value || "",
        prUrl: taskDetail.querySelector("[name='prUrl']")?.value || "",
      }),
    });
    await loadState();
    return;
  }

  const relationshipButton = event.target.closest("[data-action='save-relationships']");
  if (relationshipButton && state.selectedTaskId) {
    await api(`/api/tasks/${state.selectedTaskId}`, {
      method: "PATCH",
      body: JSON.stringify({
        parentTaskId: taskDetail.querySelector("[name='detailParentTaskId']")?.value || "",
        dependsOnTaskIds: taskDetail.querySelector("[name='detailDependsOnTaskIds']")?.value || "",
      }),
    });
    await loadState();
    return;
  }

  const qaDecisionButton = event.target.closest("[data-qa-decision]");
  if (qaDecisionButton && state.selectedTaskId) {
    const task = taskById(state.selectedTaskId);
    if (!task) return;
    await api(`/api/tasks/${state.selectedTaskId}/qa-decision`, {
      method: "POST",
      body: JSON.stringify({
        outcome: qaDecisionButton.dataset.qaDecision,
        notes: taskDetail.querySelector("[name='qaDecisionNotes']")?.value || "",
        author: "Owner QA",
        candidateId: task.candidateId || "",
        manifestDigest: task.candidateManifestDigest || "",
        integrationSha: task.integrationCommit || "",
        ownerQaPacketDigest: state.qaDecisionCoordinates.tasks?.[task.id] || "",
      }),
    });
    await loadState();
    return;
  }

  const statusButton = event.target.closest("[data-status]");
  if (!statusButton || !state.selectedTaskId) return;
  await api(`/api/tasks/${state.selectedTaskId}`, {
    method: "PATCH",
    body: JSON.stringify({ status: statusButton.dataset.status }),
  });
  await loadState();
});

taskDetail.addEventListener("submit", async (event) => {
  const reviewForm = event.target.closest("[data-review-form]");
  if (reviewForm && state.selectedTaskId) {
    event.preventDefault();
    const body = Object.fromEntries(new FormData(reviewForm).entries());
    await api(`/api/tasks/${state.selectedTaskId}/reviews`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    reviewForm.reset();
    await loadState();
    return;
  }

  const form = event.target.closest("[data-comment-form]");
  if (!form || !state.selectedTaskId) return;
  event.preventDefault();
  const body = Object.fromEntries(new FormData(form).entries());
  await api(`/api/tasks/${state.selectedTaskId}/comments`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  form.reset();
  await loadState();
});

projectForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(projectForm);
  const body = Object.fromEntries(form.entries());
  body.reviewPolicy = {
    trustLeadApprovals: form.get("trustLeadApprovals") === "on",
    integrationBranch: form.get("integrationBranch") || "",
  };
  delete body.trustLeadApprovals;
  delete body.integrationBranch;
  await api("/api/projects", {
    method: "POST",
    body: JSON.stringify(body),
  });
  projectForm.reset();
  await loadState();
});

taskForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(taskForm);
  const body = Object.fromEntries(form.entries());
  const result = await api("/api/tasks", {
    method: "POST",
    body: JSON.stringify(body),
  });
  taskForm.reset();
  if (result.task?.id) window.history.pushState(null, "", taskPath(result.task.id));
  await loadState();
});

newTaskButton.addEventListener("click", () => {
  const activeProject = activeProjectForNewTask();
  if (activeProject) taskForm.elements.project.value = activeProject.key;
  taskForm.scrollIntoView({ behavior: "smooth", block: "start" });
  taskForm.classList.add("form-highlight");
  window.setTimeout(() => taskForm.classList.remove("form-highlight"), 1400);
  taskForm.elements.title.focus({ preventScroll: true });
});

refreshButton.addEventListener("click", () => {
  loadState().catch(renderInboxError);
});

function focusInboxGroup(groupId) {
  const group = document.querySelector(`#inbox-group-${groupId}`);
  const scrollBehavior = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    ? "auto"
    : "smooth";
  if (group) {
    group.open = true;
    group.scrollIntoView({ behavior: scrollBehavior, block: "start" });
    group.querySelector("summary")?.focus({ preventScroll: true });
    return;
  }
  ownerInbox.scrollIntoView({ behavior: scrollBehavior, block: "start" });
  document.querySelector("#ownerInboxTitle")?.focus({ preventScroll: true });
}

async function copyInboxValue(value) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const fallback = document.createElement("textarea");
  fallback.value = value;
  fallback.setAttribute("readonly", "");
  fallback.className = "clipboard-fallback";
  document.body.append(fallback);
  fallback.select();
  const copied = document.execCommand("copy");
  fallback.remove();
  if (!copied) throw new Error("Clipboard access is unavailable.");
}

attentionButton.addEventListener("click", () => focusInboxGroup("decisions"));
operationsButton.addEventListener("click", () => focusInboxGroup("operations"));

systemStatus.addEventListener("click", async (event) => {
  if (!event.target.closest("[data-resume-automation]")) return;
  await api("/api/automation/resume", {
    method: "POST",
    body: JSON.stringify({
      reason: "Owner verified the local StudioOps runtime and resumed automation from the persistent status banner.",
      author: "StudioOps Owner",
    }),
  });
  await loadState();
});

ownerInbox.addEventListener("click", async (event) => {
  const retryButton = event.target.closest("[data-retry-inbox]");
  if (retryButton) {
    loadState().catch(renderInboxError);
    return;
  }
  const copyButton = event.target.closest("[data-copy-inbox-value]");
  if (copyButton) {
    const originalLabel = copyButton.textContent;
    try {
      await copyInboxValue(copyButton.dataset.copyInboxValue);
      copyButton.textContent = "Copied";
      window.setTimeout(() => {
        copyButton.textContent = originalLabel;
      }, 1600);
    } catch (error) {
      copyButton.textContent = error.message;
    }
    return;
  }
  const taskButton = event.target.closest("[data-inbox-task-id]");
  if (!taskButton) return;
  state.selectedTaskId = taskButton.dataset.inboxTaskId;
  window.history.pushState(null, "", taskPath(state.selectedTaskId));
  loadState().catch(renderInboxError);
});

automationButton.addEventListener("click", async () => {
  try {
    const project = state.projects.find((item) => item.id === state.selectedProjectId);
    const result = await api("/api/automation/tick", {
      method: "POST",
      body: JSON.stringify({
        project: project?.key || project?.id || "",
        limit: 10,
      }),
    });
    await loadState();
    alert(result.actions?.length ? result.actions.join("\n") : "No automation actions.");
  } catch (error) {
    alert(error.message);
  }
});

window.addEventListener("hashchange", () => {
  loadState().catch((error) => alert(error.message));
});

window.addEventListener("popstate", () => {
  loadState().catch((error) => alert(error.message));
});

imageModal.addEventListener("click", (event) => {
  if (event.target.closest("[data-close-image-modal]")) closeImageModal();
});

taskModal.addEventListener("click", async (event) => {
  if (event.target.closest("[data-close-task-modal]")) {
    closeTaskModal();
    return;
  }
  const taskPreviewButton = event.target.closest("[data-task-preview-id]");
  if (taskPreviewButton) {
    await openTaskModal(taskPreviewButton.dataset.taskPreviewId);
  }
});

window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !imageModal.hidden) closeImageModal();
});

statusFilter.addEventListener("change", () => {
  state.statusFilter = statusFilter.value;
  render();
});

loadState().catch(renderInboxError);
