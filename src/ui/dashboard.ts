/**
 * Minimal self-contained Web Observation Panel for Agent Coordination Control Plane v0.1.
 * Features: Causal DAG View, Live Gapless WS Event Stream, Diff Review,
 * Approval Modal, Resource Leases & Artifact Blackboard, and Breakpoint Fork.
 */
export function renderDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Agent Coordination Runtime — Control Plane Console</title>
<style>
  :root {
    --bg: #0d1117;
    --panel: #161b22;
    --panel-2: #1c222b;
    --border: #30363d;
    --text: #e6edf3;
    --muted: #8b949e;
    --accent: #58a6ff;
    --green: #3fb950;
    --yellow: #d29922;
    --red: #f85149;
    --purple: #bc8cff;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 13px;
    height: 100vh;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  header {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 16px;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }
  .brand { font-weight: 700; font-size: 14px; letter-spacing: 0.2px; color: var(--accent); }
  select, input, textarea, button {
    background: var(--panel-2);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 5px 10px;
    font-size: 12px;
    font-family: inherit;
  }
  button { cursor: pointer; font-weight: 500; }
  button:hover { border-color: var(--accent); }
  button.primary { background: #1f6feb; border-color: #388bfd; color: #fff; }
  button.danger { background: #da3633; border-color: #f85149; color: #fff; }
  button.success { background: #238636; border-color: #3fb950; color: #fff; }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    font-family: var(--mono);
    border: 1px solid var(--border);
  }
  .s-RUNNING, .s-LIVE { color: var(--accent); border-color: #1f6feb; background: rgba(88,166,255,0.12); }
  .s-SUCCEEDED, .s-APPROVED { color: var(--green); border-color: #238636; background: rgba(63,185,80,0.12); }
  .s-WAITING_APPROVAL, .s-PENDING, .s-READY { color: var(--yellow); border-color: #9e6a03; background: rgba(210,153,34,0.12); }
  .s-FAILED, .s-CANCELLED, .s-HALTED, .s-CIRCUIT_OPEN, .s-DENIED, .s-INTERRUPTED { color: var(--red); border-color: #da3633; background: rgba(248,81,73,0.12); }
  .budget-wrap { display: flex; align-items: center; gap: 8px; margin-left: auto; font-family: var(--mono); font-size: 11px; color: var(--muted); }
  .bar { width: 120px; height: 6px; background: var(--panel-2); border-radius: 3px; overflow: hidden; border: 1px solid var(--border); }
  .bar > div { height: 100%; background: var(--accent); transition: width 0.2s; }
  main { display: grid; grid-template-columns: 1.25fr 1fr; flex: 1; min-height: 0; }
  .pane { display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--border); }
  .pane:last-child { border-right: none; }
  .pane-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 12px;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
    font-weight: 600;
  }
  .tabs { display: flex; gap: 4px; }
  .tab { padding: 4px 10px; border-radius: 6px; background: transparent; border: 1px solid transparent; color: var(--muted); }
  .tab.active { background: var(--panel-2); border-color: var(--border); color: var(--text); }
  .pane-body { flex: 1; overflow: auto; padding: 12px; position: relative; }
  #dag-canvas { position: relative; min-height: 460px; width: 100%; }
  #dag-svg { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
  .dag-node {
    position: absolute;
    width: 220px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px;
    cursor: pointer;
    transition: border-color 0.15s, transform 0.15s;
  }
  .dag-node:hover, .dag-node.selected { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
  .dag-node-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; }
  .dag-node-id { font-family: var(--mono); font-weight: 600; font-size: 12px; }
  .dag-node-meta { font-size: 11px; color: var(--muted); display: flex; justify-content: space-between; margin-bottom: 6px; font-family: var(--mono); }
  .dag-node-actions { display: flex; gap: 6px; margin-top: 6px; }
  .dag-node-actions button { padding: 3px 7px; font-size: 11px; }
  .event-row {
    font-family: var(--mono);
    font-size: 11.5px;
    padding: 6px 8px;
    border-bottom: 1px solid #21262d;
    display: grid;
    grid-template-columns: 52px 150px 1fr auto;
    gap: 8px;
    align-items: center;
  }
  .event-seq { color: var(--purple); font-weight: 600; }
  .event-type { color: var(--accent); }
  .event-payload { color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .diff-box {
    font-family: var(--mono);
    font-size: 11.5px;
    background: #0a0d12;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 10px;
    white-space: pre-wrap;
    word-break: break-all;
    line-height: 1.45;
  }
  .diff-add { color: var(--green); background: rgba(63,185,80,0.1); display: block; }
  .diff-del { color: var(--red); background: rgba(248,81,73,0.1); display: block; }
  .diff-hunk { color: var(--accent); display: block; }
  .card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 12px;
    margin-bottom: 10px;
  }
  .card-title { font-weight: 600; margin-bottom: 4px; display: flex; justify-content: space-between; align-items: center; }
  .muted { color: var(--muted); font-size: 12px; }
  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0,0,0,0.65);
    display: none;
    align-items: center;
    justify-content: center;
    z-index: 100;
  }
  .modal-backdrop.open { display: flex; }
  .modal {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 10px;
    width: 440px;
    max-width: 92vw;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .modal h3 { font-size: 15px; }
  .modal label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--muted); }
  .modal-actions { display: flex; justify-content: flex-end; gap: 8px; }
</style>
</head>
<body>
<header>
  <span class="brand">Agent Coordination Runtime v0.2</span>
  <select id="wf-select"></select>
  <span id="wf-state" class="pill">-</span>
  <span id="ws-status" class="pill">WS: IDLE</span>
  <span id="seq-badge" class="pill">seq: 0</span>
  <span id="nodes-badge" class="pill">nodes: -</span>
  <div class="budget-wrap">
    <span id="budget-text">0 / 0 tok</span>
    <div class="bar"><div id="budget-bar" style="width:0%"></div></div>
    <button id="btn-refresh">Refresh</button>
  </div>
</header>

<main>
  <section class="pane">
    <div class="pane-head">
      <span>Causal Task DAG</span>
      <span class="muted" id="dag-summary">0 tasks · 0 runs</span>
    </div>
    <div class="pane-body">
      <div id="dag-canvas">
        <svg id="dag-svg"></svg>
      </div>
    </div>
  </section>

  <section class="pane">
    <div class="pane-head">
      <div class="tabs">
        <button class="tab active" data-tab="events">Events</button>
        <button class="tab" data-tab="diff">Diff Review</button>
        <button class="tab" data-tab="blackboard">Blackboard &amp; Leases</button>
        <button class="tab" data-tab="approvals">Approvals <span id="apr-count"></span></button>
      </div>
    </div>
    <div class="pane-body">
      <div id="tab-events"></div>
      <div id="tab-diff" style="display:none">
        <div style="display:flex;gap:8px;margin-bottom:10px;align-items:center;">
          <select id="run-diff-select" style="flex:1"></select>
          <button id="btn-load-diff">Load Diff</button>
        </div>
        <div id="diff-files" class="muted" style="margin-bottom:8px;"></div>
        <div id="diff-viewer" class="diff-box">Select a run to inspect its Git worktree diff.</div>
      </div>
      <div id="tab-blackboard" style="display:none">
        <h4 style="margin-bottom:8px;">Immutable Artifacts</h4>
        <div id="artifacts-list"></div>
        <h4 style="margin:14px 0 8px;">Active Resource Leases</h4>
        <div id="leases-list"></div>
      </div>
      <div id="tab-approvals" style="display:none"></div>
    </div>
  </section>
</main>

<!-- Breakpoint Fork Modal -->
<div id="fork-modal" class="modal-backdrop">
  <div class="modal">
    <h3>Breakpoint Fork</h3>
    <div class="muted" id="fork-meta"></div>
    <label>Agent Type
      <select id="fork-agent">
        <option value="fake">fake</option>
        <option value="codex">codex</option>
        <option value="pi">pi</option>
        <option value="claude-code">claude-code</option>
        <option value="acp">acp (universal)</option>
      </select>
    </label>
    <label>Fork After Seq (optional checkpoint)
      <input id="fork-seq" type="number" min="0" />
    </label>
    <label>Revised Prompt
      <textarea id="fork-prompt" rows="3" placeholder="Continue from checkpoint with revised instructions..."></textarea>
    </label>
    <div class="modal-actions">
      <button id="fork-cancel">Cancel</button>
      <button id="fork-submit" class="primary">Fork &amp; Dispatch</button>
    </div>
  </div>
</div>

<!-- Approval Decision Modal -->
<div id="approval-modal" class="modal-backdrop">
  <div class="modal">
    <h3>Approval Required</h3>
    <div id="apr-modal-body" class="card"></div>
    <div class="modal-actions">
      <button id="apr-modal-close">Later</button>
      <button id="apr-modal-deny" class="danger">Deny</button>
      <button id="apr-modal-approve" class="success">Approve</button>
    </div>
  </div>
</div>

<script>
const state = {
  workflows: [],
  activeWorkflowId: null,
  graph: null,
  events: [],
  lastSeq: 0,
  ws: null,
  forkSourceTaskId: null,
  activeApprovalId: null
};

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
    ...opts
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || res.statusText);
  return data;
}

function setPill(el, text, cls) {
  el.textContent = text;
  el.className = 'pill ' + (cls ? 's-' + cls : '');
}

async function refreshNodes() {
  try {
    const nodes = await api('/v1/nodes');
    const online = nodes.filter(n => n.status === 'ONLINE').length;
    setPill(document.getElementById('nodes-badge'), 'nodes: ' + online + '/' + nodes.length + ' online', online > 0 ? 'SUCCEEDED' : 'FAILED');
  } catch {}
}

async function loadWorkflows() {
  void refreshNodes();
  const list = await api('/v1/workflows');
  state.workflows = list;
  const sel = document.getElementById('wf-select');
  sel.innerHTML = list.length
    ? list.map(w => '<option value="' + w.id + '">' + w.id + ' — ' + escapeHtml(w.goal.slice(0, 40)) + '</option>').join('')
    : '<option value="">No workflows yet</option>';
  if (!state.activeWorkflowId && list.length) {
    state.activeWorkflowId = list[0].id;
  }
  if (state.activeWorkflowId) {
    sel.value = state.activeWorkflowId;
    await selectWorkflow(state.activeWorkflowId);
  }
}

async function selectWorkflow(wfId) {
  if (!wfId) return;
  state.activeWorkflowId = wfId;
  state.events = [];
  state.lastSeq = 0;
  document.getElementById('tab-events').innerHTML = '';
  await refreshGraph();
  connectWs(wfId, 0);
}

async function refreshGraph() {
  if (!state.activeWorkflowId) return;
  const g = await api('/v1/workflows/' + state.activeWorkflowId + '/graph');
  state.graph = g;
  renderHeader(g.workflow);
  renderDag(g);
  renderBlackboard(g);
  renderApprovals(g.approvals);
  populateDiffRuns(g.runs);
}

function renderHeader(wf) {
  setPill(document.getElementById('wf-state'), wf.state, wf.state);
  const pct = wf.max_tokens > 0 ? Math.min(100, Math.round((wf.used_tokens / wf.max_tokens) * 100)) : 0;
  document.getElementById('budget-text').textContent = wf.used_tokens + ' / ' + wf.max_tokens + ' tok (' + pct + '%)';
  document.getElementById('budget-bar').style.width = pct + '%';
}

function renderDag(g) {
  const canvas = document.getElementById('dag-canvas');
  const svg = document.getElementById('dag-svg');
  canvas.querySelectorAll('.dag-node').forEach(n => n.remove());
  document.getElementById('dag-summary').textContent = g.tasks.length + ' tasks · ' + g.runs.length + ' runs';

  const byDepth = new Map();
  for (const t of g.tasks) {
    if (!byDepth.has(t.depth)) byDepth.set(t.depth, []);
    byDepth.get(t.depth).push(t);
  }

  const pos = new Map();
  const depths = [...byDepth.keys()].sort((a, b) => a - b);
  depths.forEach((d, rowIdx) => {
    const row = byDepth.get(d);
    row.forEach((t, colIdx) => {
      const x = 20 + colIdx * 250;
      const y = 20 + rowIdx * 135;
      pos.set(t.id, { x, y });
      const node = document.createElement('div');
      node.className = 'dag-node';
      node.style.left = x + 'px';
      node.style.top = y + 'px';
      node.innerHTML =
        '<div class="dag-node-head"><span class="dag-node-id">' + t.id + '</span><span class="pill s-' + t.state + '">' + t.state + '</span></div>' +
        '<div class="dag-node-meta"><span>' + escapeHtml(t.agent_type) + ' · f#' + t.fencing_token + '</span><span>' + t.used_tokens + '/' + t.max_tokens + '</span></div>' +
        '<div class="dag-node-actions">' +
          '<button data-fork="' + t.id + '">Fork</button>' +
          '<button data-steer="' + t.id + '">Steer</button>' +
          '<button data-cancel="' + t.id + '">Cancel</button>' +
        '</div>';
      node.querySelector('[data-fork]').onclick = (e) => { e.stopPropagation(); openForkModal(t); };
      node.querySelector('[data-steer]').onclick = async (e) => {
        e.stopPropagation();
        const msg = prompt('Steer message for ' + t.id + ':');
        if (!msg) return;
        await api('/v1/tasks/' + t.id + '/mailbox', { method: 'POST', body: JSON.stringify({ kind: 'steer', payload: { text: msg } }) });
      };
      node.querySelector('[data-cancel]').onclick = async (e) => {
        e.stopPropagation();
        await api('/v1/tasks/' + t.id + '/cancel', { method: 'POST', body: '{}' });
        await refreshGraph();
      };
      canvas.appendChild(node);
    });
  });

  const edges = [];
  for (const t of g.tasks) {
    if (t.parent_task_id && pos.has(t.parent_task_id) && pos.has(t.id)) {
      const p = pos.get(t.parent_task_id);
      const c = pos.get(t.id);
      edges.push('<line x1="' + (p.x + 110) + '" y1="' + (p.y + 88) + '" x2="' + (c.x + 110) + '" y2="' + c.y + '" stroke="#58a6ff" stroke-width="1.5" stroke-dasharray="4 3" />');
    }
  }
  for (const dep of g.dependencies) {
    if (pos.has(dep.depends_on_task_id) && pos.has(dep.task_id)) {
      const u = pos.get(dep.depends_on_task_id);
      const v = pos.get(dep.task_id);
      edges.push('<line x1="' + (u.x + 220) + '" y1="' + (u.y + 44) + '" x2="' + v.x + '" y2="' + (v.y + 44) + '" stroke="#3fb950" stroke-width="1.8" />');
    }
  }
  svg.innerHTML = edges.join('');
}

function appendEventRow(ev) {
  state.events.push(ev);
  state.lastSeq = Math.max(state.lastSeq, ev.seq);
  document.getElementById('seq-badge').textContent = 'seq: ' + state.lastSeq;
  const container = document.getElementById('tab-events');
  const row = document.createElement('div');
  row.className = 'event-row';
  row.innerHTML =
    '<span class="event-seq">#' + ev.seq + '</span>' +
    '<span class="event-type">' + escapeHtml(ev.type) + '</span>' +
    '<span class="event-payload">' + escapeHtml(JSON.stringify(ev.payload)) + '</span>' +
    (ev.taskId ? '<button data-fork-seq="1">Fork</button>' : '<span></span>');
  const btn = row.querySelector('[data-fork-seq]');
  if (btn) {
    btn.onclick = () => {
      const task = state.graph?.tasks.find(t => t.id === ev.taskId) || { id: ev.taskId, agent_type: 'fake' };
      openForkModal(task, ev.seq);
    };
  }
  container.prepend(row);

  if (ev.type === 'approval.requested' && ev.payload?.approvalId) {
    openApprovalModal(ev.payload.approvalId, ev.payload.actionSummary || 'Operator approval requested');
  }
}

function connectWs(workflowId, afterSeq) {
  if (state.ws) { try { state.ws.close(); } catch {} }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(proto + '//' + location.host + '/v1/ws');
  state.ws = ws;
  ws.onopen = () => {
    setPill(document.getElementById('ws-status'), 'WS: LIVE', 'LIVE');
    ws.send(JSON.stringify({ type: 'workflow.subscribe', workflowId, afterSeq }));
  };
  ws.onmessage = (msg) => {
    const ev = JSON.parse(msg.data);
    if (typeof ev.seq === 'number') {
      appendEventRow(ev);
      if (['task.created','run.started','run.completed','run.failed','run.cancelled','run.waiting_approval','approval.requested','approval.resolved','artifact.published','lease.acquired','circuit.tripped','workflow.state'].includes(ev.type)) {
        void refreshGraph();
      }
    }
  };
  ws.onclose = () => {
    setPill(document.getElementById('ws-status'), 'WS: CLOSED', 'FAILED');
  };
}

function renderBlackboard(g) {
  const artEl = document.getElementById('artifacts-list');
  artEl.innerHTML = g.artifacts.length
    ? g.artifacts.map(a => '<div class="card"><div class="card-title"><span>' + escapeHtml(a.name) + ' v' + a.version + '</span><span class="pill">f#' + a.fencing_token + '</span></div><div class="muted">' + escapeHtml(a.uri) + ' · sha256:' + a.sha256.slice(0,12) + '</div></div>').join('')
    : '<div class="muted">No artifacts published yet.</div>';

  const leaseEl = document.getElementById('leases-list');
  leaseEl.innerHTML = g.leases.length
    ? g.leases.map(l => '<div class="card"><div class="card-title"><span>' + escapeHtml(l.resource_key) + '</span><span class="pill s-' + (l.mode === 'WRITE' ? 'WAITING_APPROVAL' : 'RUNNING') + '">' + l.mode + '</span></div><div class="muted">run: ' + l.run_id + ' · expires: ' + new Date(l.expires_at).toLocaleTimeString() + '</div></div>').join('')
    : '<div class="muted">No active resource leases.</div>';
}

function renderApprovals(approvals) {
  const pending = approvals.filter(a => a.state === 'PENDING');
  document.getElementById('apr-count').textContent = pending.length ? '(' + pending.length + ')' : '';
  const el = document.getElementById('tab-approvals');
  el.innerHTML = approvals.length
    ? approvals.map(a =>
        '<div class="card">' +
          '<div class="card-title"><span>' + a.id + '</span><span class="pill s-' + a.state + '">' + a.state + '</span></div>' +
          '<div class="muted" style="margin-bottom:8px;">' + escapeHtml(a.action_summary) + '</div>' +
          (a.state === 'PENDING'
            ? '<div style="display:flex;gap:8px;"><button class="success" onclick="decideApproval(\\'' + a.id + '\\',\\'APPROVED\\')">Approve</button><button class="danger" onclick="decideApproval(\\'' + a.id + '\\',\\'DENIED\\')">Deny</button></div>'
            : '') +
        '</div>'
      ).join('')
    : '<div class="muted">No approvals recorded.</div>';
}

function populateDiffRuns(runs) {
  const sel = document.getElementById('run-diff-select');
  const prev = sel.value;
  sel.innerHTML = runs.length
    ? runs.map(r => '<option value="' + r.id + '">' + r.id + ' (' + r.state + ')' + (r.worktree_path ? ' [worktree]' : '') + '</option>').join('')
    : '<option value="">No runs</option>';
  if (prev && runs.some(r => r.id === prev)) sel.value = prev;
}

async function loadRunDiff() {
  const runId = document.getElementById('run-diff-select').value;
  if (!runId) return;
  const data = await api('/v1/runs/' + runId + '/diff');
  document.getElementById('diff-files').textContent = data.changedFiles.length
    ? 'Changed: ' + data.changedFiles.map(f => f.status + ' ' + f.path).join(', ')
    : 'No worktree diff for this run.';
  const viewer = document.getElementById('diff-viewer');
  if (!data.diff) {
    viewer.textContent = '(empty diff)';
    return;
  }
  viewer.innerHTML = data.diff.split('\\n').map(line => {
    const safe = escapeHtml(line);
    if (line.startsWith('+') && !line.startsWith('+++')) return '<span class="diff-add">' + safe + '</span>';
    if (line.startsWith('-') && !line.startsWith('---')) return '<span class="diff-del">' + safe + '</span>';
    if (line.startsWith('@@')) return '<span class="diff-hunk">' + safe + '</span>';
    return safe + '\\n';
  }).join('');
}

function openForkModal(task, seq) {
  state.forkSourceTaskId = task.id;
  document.getElementById('fork-meta').textContent = 'Source task: ' + task.id + (seq ? ' @ seq #' + seq : '');
  document.getElementById('fork-agent').value = task.agent_type || 'fake';
  document.getElementById('fork-seq').value = seq ?? '';
  document.getElementById('fork-prompt').value = '';
  document.getElementById('fork-modal').classList.add('open');
}

function openApprovalModal(approvalId, summary) {
  state.activeApprovalId = approvalId;
  document.getElementById('apr-modal-body').innerHTML =
    '<div class="card-title"><span>' + escapeHtml(approvalId) + '</span><span class="pill s-PENDING">PENDING</span></div>' +
    '<div class="muted">' + escapeHtml(summary) + '</div>';
  document.getElementById('approval-modal').classList.add('open');
}

window.decideApproval = async function(approvalId, decision) {
  await api('/v1/approvals/' + approvalId + '/decision', {
    method: 'POST',
    body: JSON.stringify({ decision })
  });
  document.getElementById('approval-modal').classList.remove('open');
  await refreshGraph();
};

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

document.querySelectorAll('.tab').forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    ['events','diff','blackboard','approvals'].forEach(t => {
      document.getElementById('tab-' + t).style.display = btn.dataset.tab === t ? 'block' : 'none';
    });
  };
});

document.getElementById('wf-select').onchange = (e) => selectWorkflow(e.target.value);
document.getElementById('btn-refresh').onclick = () => { void refreshNodes(); void refreshGraph(); };
document.getElementById('btn-load-diff').onclick = () => loadRunDiff();
document.getElementById('fork-cancel').onclick = () => document.getElementById('fork-modal').classList.remove('open');
document.getElementById('fork-submit').onclick = async () => {
  const promptText = document.getElementById('fork-prompt').value.trim();
  if (!promptText || !state.forkSourceTaskId) return;
  const seqVal = document.getElementById('fork-seq').value;
  await api('/v1/tasks/' + state.forkSourceTaskId + '/fork', {
    method: 'POST',
    body: JSON.stringify({
      prompt: promptText,
      agentType: document.getElementById('fork-agent').value,
      forkAfterSeq: seqVal ? Number(seqVal) : undefined
    })
  });
  document.getElementById('fork-modal').classList.remove('open');
  await refreshGraph();
};
document.getElementById('apr-modal-close').onclick = () => document.getElementById('approval-modal').classList.remove('open');
document.getElementById('apr-modal-approve').onclick = () => state.activeApprovalId && window.decideApproval(state.activeApprovalId, 'APPROVED');
document.getElementById('apr-modal-deny').onclick = () => state.activeApprovalId && window.decideApproval(state.activeApprovalId, 'DENIED');

void loadWorkflows();
</script>
</body>
</html>`;
}
