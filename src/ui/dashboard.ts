/**
 * Self-contained Observability & Control Plane Console for Agent Coordination Runtime v0.2.
 * Features:
 * - Fleet & Agent Registry (Devices, OS/Arch, Registered Agents, Slot Utilization, Heartbeats)
 * - Causal Task DAG (Curved SVG Edges, Device & Agent Attribution, Task Detail Inspector)
 * - Full End-to-End Trace (Run Waterfall Timeline + Filterable, Searchable, Expandable JSON Event Log)
 * - Inter-Agent & Operator Messages (Mailbox Feed, Inline Steer/FollowUp Composer, Approvals)
 * - Blackboard, Resource Leases & Git Worktree Diff Review + Breakpoint Fork
 */
export function renderDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Agent Coordination Runtime — Observability Console</title>
<style>
  :root {
    --bg: #080c14;
    --bg-elev: #0e1420;
    --panel: #121a2a;
    --panel-2: #182235;
    --panel-hover: #1e2b42;
    --border: rgba(148, 163, 184, 0.16);
    --border-strong: rgba(148, 163, 184, 0.30);
    --text: #e2e8f0;
    --text-strong: #f8fafc;
    --muted: #94a3b8;
    --dim: #64748b;
    --accent: #38bdf8;
    --indigo: #818cf8;
    --green: #34d399;
    --yellow: #fbbf24;
    --orange: #fb923c;
    --red: #f87171;
    --purple: #c084fc;
    --pink: #f472b6;
    --radius: 10px;
    --radius-sm: 6px;
    --mono: ui-monospace, "JetBrains Mono", SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  }

  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { height: 100%; overflow: hidden; }
  body {
    background: var(--bg);
    color: var(--text);
    font-family: var(--sans);
    font-size: 13px;
    line-height: 1.45;
    display: flex;
    flex-direction: column;
  }

  /* Scrollbars */
  ::-webkit-scrollbar { width: 7px; height: 7px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: rgba(148,163,184,0.22); border-radius: 999px; }
  ::-webkit-scrollbar-thumb:hover { background: rgba(148,163,184,0.38); }

  /* Header */
  header {
    height: 54px;
    padding: 0 16px;
    background: var(--bg-elev);
    border-bottom: 1px solid var(--border);
    display: flex;
    align-items: center;
    gap: 12px;
    flex-shrink: 0;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 9px;
    font-weight: 700;
    font-size: 14px;
    color: var(--text-strong);
    letter-spacing: -0.2px;
    white-space: nowrap;
  }
  .brand-dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: var(--accent);
    box-shadow: 0 0 10px var(--accent);
  }
  .brand small {
    font-weight: 500;
    font-size: 11px;
    color: var(--muted);
    padding: 1px 6px;
    border-radius: 999px;
    background: rgba(56,189,248,0.1);
    border: 1px solid rgba(56,189,248,0.25);
    font-family: var(--mono);
  }
  .header-sep { width: 1px; height: 22px; background: var(--border); }

  select, input, textarea, button {
    background: var(--panel);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: 6px 10px;
    font-size: 12px;
    font-family: inherit;
    outline: none;
    transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
  }
  select:focus, input:focus, textarea:focus {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px rgba(56,189,248,0.18);
  }
  button {
    cursor: pointer;
    font-weight: 500;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    white-space: nowrap;
  }
  button:hover { background: var(--panel-hover); border-color: var(--border-strong); }
  button.primary { background: #0284c7; border-color: #38bdf8; color: #fff; }
  button.primary:hover { background: #0369a1; }
  button.success { background: #059669; border-color: #34d399; color: #fff; }
  button.success:hover { background: #047857; }
  button.danger { background: #dc2626; border-color: #f87171; color: #fff; }
  button.danger:hover { background: #b91c1c; }
  button.ghost { background: transparent; border-color: transparent; color: var(--muted); }
  button.ghost:hover { background: var(--panel); color: var(--text); }
  button.sm { padding: 3px 8px; font-size: 11px; }

  #wf-select { min-width: 240px; max-width: 340px; font-weight: 500; }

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
    background: var(--panel);
    color: var(--muted);
    white-space: nowrap;
  }
  .pill .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
  }
  .s-RUNNING, .s-LIVE, .s-ONLINE { color: var(--accent); border-color: rgba(56,189,248,0.35); background: rgba(56,189,248,0.12); }
  .s-SUCCEEDED, .s-APPROVED, .s-ACKED { color: var(--green); border-color: rgba(52,211,153,0.35); background: rgba(52,211,153,0.12); }
  .s-WAITING_APPROVAL, .s-PENDING, .s-READY, .s-LEASED, .s-QUEUED, .s-DRAINING { color: var(--yellow); border-color: rgba(251,191,36,0.35); background: rgba(251,191,36,0.12); }
  .s-FAILED, .s-CANCELLED, .s-HALTED, .s-CIRCUIT_OPEN, .s-DENIED, .s-INTERRUPTED, .s-OFFLINE, .s-DEAD { color: var(--red); border-color: rgba(248,113,113,0.35); background: rgba(248,113,113,0.12); }

  @keyframes pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.45; transform: scale(0.85); }
  }
  .pulse { animation: pulse 1.6s ease-in-out infinite; }

  .agent-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    border-radius: 5px;
    font-size: 11px;
    font-family: var(--mono);
    font-weight: 600;
    border: 1px solid var(--border);
    background: var(--panel-2);
    color: var(--text);
  }
  .ag-acp { color: var(--purple); border-color: rgba(192,132,252,0.38); background: rgba(192,132,252,0.12); }
  .ag-claude-code { color: var(--orange); border-color: rgba(251,146,60,0.38); background: rgba(251,146,60,0.12); }
  .ag-codex { color: var(--accent); border-color: rgba(56,189,248,0.38); background: rgba(56,189,248,0.12); }
  .ag-pi { color: var(--green); border-color: rgba(52,211,153,0.38); background: rgba(52,211,153,0.12); }
  .ag-fake { color: var(--muted); border-color: rgba(148,163,184,0.28); background: rgba(148,163,184,0.10); }

  .device-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    border-radius: 5px;
    font-size: 11px;
    font-family: var(--mono);
    color: #cbd5e1;
    background: rgba(99,102,241,0.12);
    border: 1px solid rgba(129,140,248,0.3);
  }

  .header-right {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .budget-box {
    display: flex;
    align-items: center;
    gap: 8px;
    font-family: var(--mono);
    font-size: 11px;
    color: var(--muted);
  }
  .progress {
    width: 100px;
    height: 6px;
    background: var(--panel-2);
    border-radius: 999px;
    overflow: hidden;
    border: 1px solid var(--border);
  }
  .progress > div {
    height: 100%;
    background: linear-gradient(90deg, var(--accent), var(--indigo));
    transition: width 0.25s ease;
  }

  /* KPI Strip */
  .kpi-strip {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 10px;
    padding: 10px 16px;
    background: var(--bg);
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }
  .kpi-card {
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 3px;
    cursor: pointer;
    transition: border-color 0.15s, background 0.15s;
  }
  .kpi-card:hover { border-color: var(--border-strong); background: var(--panel); }
  .kpi-label { font-size: 11px; color: var(--muted); display: flex; justify-content: space-between; align-items: center; }
  .kpi-value { font-size: 18px; font-weight: 700; color: var(--text-strong); font-family: var(--mono); }
  .kpi-sub { font-size: 11px; color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

  /* Workspace Shell */
  .shell {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: 204px 1fr;
  }

  /* Sidebar */
  nav.sidebar {
    background: var(--bg-elev);
    border-right: 1px solid var(--border);
    padding: 12px 10px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    overflow-y: auto;
  }
  .nav-section {
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.7px;
    color: var(--dim);
    padding: 10px 10px 4px;
    font-weight: 600;
  }
  .nav-btn {
    width: 100%;
    justify-content: space-between;
    padding: 8px 10px;
    border-radius: 8px;
    background: transparent;
    border: 1px solid transparent;
    color: var(--muted);
    font-size: 12.5px;
    text-align: left;
  }
  .nav-btn:hover { background: var(--panel); color: var(--text); border-color: transparent; }
  .nav-btn.active {
    background: rgba(56,189,248,0.12);
    border-color: rgba(56,189,248,0.3);
    color: var(--text-strong);
    font-weight: 600;
  }
  .nav-badge {
    font-family: var(--mono);
    font-size: 10.5px;
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--panel-2);
    color: var(--muted);
  }
  .nav-badge.alert { background: rgba(251,191,36,0.18); color: var(--yellow); }

  /* Main View Container */
  .view-host {
    min-height: 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .view {
    display: none;
    flex: 1;
    min-height: 0;
    overflow: hidden;
    flex-direction: column;
  }
  .view.active { display: flex; }

  .view-head {
    padding: 12px 18px;
    border-bottom: 1px solid var(--border);
    background: var(--bg-elev);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-shrink: 0;
  }
  .view-title { font-size: 14px; font-weight: 600; color: var(--text-strong); display: flex; align-items: center; gap: 8px; }
  .view-body { flex: 1; min-height: 0; overflow: auto; padding: 16px 18px; }

  /* Fleet / Device Cards */
  .fleet-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
    gap: 14px;
  }
  .node-card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 11px;
    transition: border-color 0.15s, transform 0.15s;
  }
  .node-card:hover { border-color: rgba(56,189,248,0.45); }
  .node-card.offline { opacity: 0.72; border-color: rgba(248,113,113,0.28); }
  .node-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
  .node-title { font-family: var(--mono); font-size: 14px; font-weight: 700; color: var(--text-strong); display: flex; align-items: center; gap: 7px; }
  .node-sub { font-size: 11.5px; color: var(--muted); font-family: var(--mono); margin-top: 2px; }
  .node-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .node-section-lbl { font-size: 11px; color: var(--dim); font-weight: 600; margin-bottom: 4px; }
  .label-tag {
    font-family: var(--mono);
    font-size: 10.5px;
    padding: 2px 6px;
    border-radius: 4px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    color: var(--muted);
  }
  .slot-row { display: flex; align-items: center; gap: 10px; font-family: var(--mono); font-size: 11px; color: var(--muted); }
  .slot-bar { flex: 1; height: 7px; background: var(--bg-elev); border-radius: 999px; overflow: hidden; border: 1px solid var(--border); }
  .slot-bar > div { height: 100%; background: linear-gradient(90deg, var(--green), var(--accent)); }
  .node-runs { display: flex; flex-direction: column; gap: 5px; border-top: 1px solid var(--border); padding-top: 9px; }
  .mini-run {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 5px 8px;
    border-radius: 6px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    font-size: 11.5px;
    cursor: pointer;
  }
  .mini-run:hover { border-color: var(--accent); }

  /* DAG Split Layout */
  .dag-split {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: 1fr 380px;
  }
  .dag-stage {
    position: relative;
    overflow: auto;
    background:
      radial-gradient(circle at 1px 1px, rgba(148,163,184,0.12) 1px, transparent 0) 0 0 / 22px 22px,
      var(--bg);
    padding: 20px;
  }
  #dag-canvas { position: relative; min-height: 520px; min-width: 720px; }
  #dag-svg { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; overflow: visible; }
  .dag-node {
    position: absolute;
    width: 268px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 11px 12px;
    cursor: pointer;
    box-shadow: 0 6px 20px rgba(0,0,0,0.35);
    transition: border-color 0.15s, box-shadow 0.15s, transform 0.15s;
  }
  .dag-node:hover { border-color: rgba(56,189,248,0.6); transform: translateY(-1px); }
  .dag-node.selected { border-color: var(--accent); box-shadow: 0 0 0 2px rgba(56,189,248,0.28), 0 10px 24px rgba(0,0,0,0.45); }
  .dag-node-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 7px; }
  .dag-node-id { font-family: var(--mono); font-weight: 700; font-size: 12px; color: var(--text-strong); overflow: hidden; text-overflow: ellipsis; }
  .dag-badges { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 7px; }
  .dag-meta { font-size: 11px; color: var(--muted); font-family: var(--mono); display: flex; justify-content: space-between; margin-bottom: 6px; }
  .dag-actions { display: flex; gap: 5px; margin-top: 8px; padding-top: 7px; border-top: 1px solid var(--border); }

  /* Inspector Drawer */
  .inspector {
    border-left: 1px solid var(--border);
    background: var(--bg-elev);
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .inspector-head {
    padding: 11px 14px;
    border-bottom: 1px solid var(--border);
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-weight: 600;
    color: var(--text-strong);
  }
  .inspector-body { flex: 1; overflow: auto; padding: 12px 14px; display: flex; flex-direction: column; gap: 12px; }
  .kv-grid { display: grid; grid-template-columns: 92px 1fr; gap: 5px 10px; font-size: 12px; }
  .kv-k { color: var(--dim); }
  .kv-v { color: var(--text); font-family: var(--mono); word-break: break-all; }

  /* Trace View */
  .waterfall-box {
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 12px 14px;
    margin-bottom: 14px;
  }
  .wf-span-row {
    display: grid;
    grid-template-columns: 280px 1fr 78px;
    gap: 10px;
    align-items: center;
    padding: 6px 8px;
    border-radius: 6px;
    cursor: pointer;
    font-size: 12px;
  }
  .wf-span-row:hover { background: var(--panel); }
  .wf-span-row.active { background: rgba(56,189,248,0.12); outline: 1px solid rgba(56,189,248,0.35); }
  .wf-track {
    position: relative;
    height: 16px;
    background: rgba(148,163,184,0.08);
    border-radius: 4px;
    overflow: hidden;
  }
  .wf-bar {
    position: absolute;
    top: 2px;
    bottom: 2px;
    min-width: 6px;
    border-radius: 3px;
    background: var(--accent);
  }
  .wf-bar.s-SUCCEEDED { background: var(--green); }
  .wf-bar.s-FAILED, .wf-bar.s-CANCELLED, .wf-bar.s-INTERRUPTED { background: var(--red); }
  .wf-bar.s-WAITING_APPROVAL { background: var(--yellow); }

  .filter-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
    margin-bottom: 12px;
    padding: 10px 12px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }
  .cat-chips { display: flex; flex-wrap: wrap; gap: 5px; }
  .cat-chip {
    padding: 4px 9px;
    border-radius: 999px;
    font-size: 11.5px;
    background: var(--panel);
    border: 1px solid var(--border);
    color: var(--muted);
    cursor: pointer;
  }
  .cat-chip.active { background: rgba(56,189,248,0.16); border-color: rgba(56,189,248,0.45); color: var(--text-strong); }

  .trace-list {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-elev);
    overflow: hidden;
  }
  .trace-item { border-bottom: 1px solid var(--border); }
  .trace-item:last-child { border-bottom: none; }
  .trace-row {
    display: grid;
    grid-template-columns: 54px 76px 156px 168px 1fr auto;
    gap: 10px;
    align-items: center;
    padding: 8px 12px;
    cursor: pointer;
    font-size: 12px;
    transition: background 0.1s;
  }
  .trace-row:hover { background: var(--panel); }
  .trace-seq { font-family: var(--mono); color: var(--purple); font-weight: 700; font-size: 11.5px; }
  .trace-rel { font-family: var(--mono); color: var(--dim); font-size: 11px; }
  .trace-type { font-family: var(--mono); font-size: 11.5px; font-weight: 600; color: var(--accent); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .trace-type.t-msg { color: var(--pink); }
  .trace-type.t-agent { color: var(--green); }
  .trace-type.t-apr { color: var(--yellow); }
  .trace-type.t-err { color: var(--red); }
  .trace-actor { display: flex; align-items: center; gap: 5px; overflow: hidden; }
  .trace-summary { color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .trace-detail {
    display: none;
    padding: 10px 14px 12px 66px;
    background: #0a0f1a;
    border-top: 1px dashed var(--border);
  }
  .trace-item.expanded .trace-detail { display: block; }
  .trace-detail-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    font-family: var(--mono);
    font-size: 11px;
    color: var(--muted);
    margin-bottom: 8px;
  }
  pre.json-pre {
    font-family: var(--mono);
    font-size: 11.5px;
    background: #060911;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 10px 12px;
    overflow-x: auto;
    max-height: 320px;
    color: #cbd5e1;
    line-height: 1.5;
  }

  /* Messages & Blackboard */
  .two-col { display: grid; grid-template-columns: 1.2fr 1fr; gap: 16px; }
  .card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 12px 14px;
    margin-bottom: 10px;
  }
  .card-title { font-weight: 600; color: var(--text-strong); margin-bottom: 6px; display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .muted { color: var(--muted); font-size: 12px; }
  .empty-state {
    text-align: center;
    padding: 36px 20px;
    color: var(--dim);
    border: 1px dashed var(--border);
    border-radius: var(--radius);
    background: rgba(15,23,42,0.35);
  }

  /* Diff */
  .diff-box {
    font-family: var(--mono);
    font-size: 11.5px;
    background: #060911;
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 12px;
    white-space: pre-wrap;
    word-break: break-all;
    line-height: 1.5;
    max-height: 560px;
    overflow: auto;
  }
  .diff-add { color: var(--green); background: rgba(52,211,153,0.1); display: block; }
  .diff-del { color: var(--red); background: rgba(248,113,113,0.1); display: block; }
  .diff-hunk { color: var(--accent); display: block; font-weight: 600; }

  /* Modals */
  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(2, 6, 23, 0.75);
    backdrop-filter: blur(4px);
    display: none;
    align-items: center;
    justify-content: center;
    z-index: 200;
  }
  .modal-backdrop.open { display: flex; }
  .modal {
    background: var(--panel);
    border: 1px solid var(--border-strong);
    border-radius: 12px;
    width: 460px;
    max-width: 92vw;
    padding: 18px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    box-shadow: 0 20px 50px rgba(0,0,0,0.6);
  }
  .modal h3 { font-size: 15px; color: var(--text-strong); }
  .modal label { display: flex; flex-direction: column; gap: 5px; font-size: 12px; color: var(--muted); }
  .modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }

  @media (max-width: 1120px) {
    .kpi-strip { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .dag-split { grid-template-columns: 1fr; }
    .inspector { border-left: none; border-top: 1px solid var(--border); max-height: 300px; }
    .two-col { grid-template-columns: 1fr; }
    .trace-row { grid-template-columns: 48px 66px 130px 1fr auto; }
    .trace-actor { display: none; }
  }
</style>
</head>
<body>
<header>
  <div class="brand">
    <span class="brand-dot"></span>
    <span>Agent Coordination Runtime</span>
    <small>v0.2</small>
  </div>
  <div class="header-sep"></div>
  <select id="wf-select" title="选择 Workflow"></select>
  <span id="wf-state" class="pill">-</span>
  <span id="ws-status" class="pill"><span class="dot"></span>WS: IDLE</span>
  <span id="seq-badge" class="pill">seq #0</span>
  <div class="header-right">
    <div class="budget-box">
      <span id="budget-text">0 / 0 tok</span>
      <div class="progress"><div id="budget-bar" style="width:0%"></div></div>
    </div>
    <button id="btn-token" class="ghost" title="设置 Bearer API Token">🔑 Token</button>
    <button id="btn-refresh">↻ 刷新</button>
  </div>
</header>

<section class="kpi-strip">
  <div class="kpi-card" data-jump="fleet">
    <div class="kpi-label"><span>在线设备 / 节点</span><span id="kpi-nodes-dot" class="pill s-ONLINE">0</span></div>
    <div class="kpi-value" id="kpi-nodes">0 / 0</div>
    <div class="kpi-sub" id="kpi-nodes-sub">等待设备心跳...</div>
  </div>
  <div class="kpi-card" data-jump="fleet">
    <div class="kpi-label"><span>已注册 Agent 能力</span><span>Fleet</span></div>
    <div class="kpi-value" id="kpi-agents">0</div>
    <div class="kpi-sub" id="kpi-agents-sub">-</div>
  </div>
  <div class="kpi-card" data-jump="dag">
    <div class="kpi-label"><span>协同任务 &amp; Runs</span><span>DAG</span></div>
    <div class="kpi-value" id="kpi-tasks">0 / 0</div>
    <div class="kpi-sub" id="kpi-tasks-sub">暂无任务</div>
  </div>
  <div class="kpi-card" data-jump="messages">
    <div class="kpi-label"><span>消息通信 &amp; 审批</span><span id="kpi-apr-pill" class="pill">0 待审批</span></div>
    <div class="kpi-value" id="kpi-msgs">0</div>
    <div class="kpi-sub" id="kpi-msgs-sub">Mailbox &amp; Approvals</div>
  </div>
  <div class="kpi-card" data-jump="trace">
    <div class="kpi-label"><span>完整 Trace 事件</span><span>Gapless</span></div>
    <div class="kpi-value" id="kpi-events">0</div>
    <div class="kpi-sub" id="kpi-events-sub">点击查看完整调用链</div>
  </div>
</section>

<div class="shell">
  <nav class="sidebar">
    <div class="nav-section">观测视图</div>
    <button class="nav-btn active" data-view="fleet">
      <span>🖥️ 设备与 Agent</span>
      <span class="nav-badge" id="nav-nodes-cnt">0</span>
    </button>
    <button class="nav-btn" data-view="dag">
      <span>🔀 任务协作 DAG</span>
      <span class="nav-badge" id="nav-tasks-cnt">0</span>
    </button>
    <button class="nav-btn" data-view="trace">
      <span>📜 完整 Trace</span>
      <span class="nav-badge" id="nav-events-cnt">0</span>
    </button>
    <button class="nav-btn" data-view="messages">
      <span>💬 消息与审批</span>
      <span class="nav-badge" id="nav-msgs-cnt">0</span>
    </button>
    <button class="nav-btn" data-view="blackboard">
      <span>📦 黑板与 Diff</span>
      <span class="nav-badge" id="nav-art-cnt">0</span>
    </button>

    <div class="nav-section" style="margin-top:auto;">当前 Workflow</div>
    <div style="padding:6px 10px;font-size:11.5px;color:var(--muted);line-height:1.5;" id="sidebar-wf-meta">
      未选择 Workflow
    </div>
  </nav>

  <main class="view-host">
    <!-- 1. Fleet & Agents View -->
    <section id="view-fleet" class="view active">
      <div class="view-head">
        <div class="view-title">🖥️ 设备与 Agent 注册拓扑 <span class="muted" id="fleet-summary"></span></div>
        <div style="display:flex;gap:8px;align-items:center;">
          <span class="muted">每 5s 自动同步节点心跳</span>
          <button id="btn-refresh-nodes" class="sm">立即同步</button>
        </div>
      </div>
      <div class="view-body">
        <div id="fleet-grid" class="fleet-grid"></div>
      </div>
    </section>

    <!-- 2. Causal Task DAG View -->
    <section id="view-dag" class="view">
      <div class="view-head">
        <div class="view-title">🔀 Causal Task DAG <span class="muted" id="dag-summary">0 tasks · 0 runs</span></div>
        <div style="display:flex;gap:12px;align-items:center;font-size:11.5px;color:var(--muted);">
          <span><span style="color:var(--indigo);font-weight:700;">- - ▸</span> 父子派生 / Fork</span>
          <span><span style="color:var(--green);font-weight:700;">──▸</span> DAG 依赖接力</span>
        </div>
      </div>
      <div class="dag-split">
        <div class="dag-stage">
          <div id="dag-canvas">
            <svg id="dag-svg"></svg>
          </div>
        </div>
        <aside class="inspector">
          <div class="inspector-head">
            <span id="insp-title">任务详情检视</span>
            <button id="insp-jump-trace" class="sm" style="display:none;">查看该任务 Trace →</button>
          </div>
          <div class="inspector-body" id="insp-body">
            <div class="empty-state">点击左侧任意任务节点，查看其执行设备、Agent、Run 记录、收发消息与因果事件。</div>
          </div>
        </aside>
      </div>
    </section>

    <!-- 3. Full Trace View -->
    <section id="view-trace" class="view">
      <div class="view-head">
        <div class="view-title">📜 完整链路 Trace 与执行瀑布图 <span class="muted" id="trace-count-meta"></span></div>
        <div style="display:flex;gap:8px;align-items:center;">
          <button id="btn-trace-order" class="sm">顺序：时间正序 ↑</button>
          <button id="btn-clear-trace-filter" class="sm">重置筛选</button>
        </div>
      </div>
      <div class="view-body">
        <div class="waterfall-box">
          <div class="card-title" style="margin-bottom:8px;">
            <span>Run 执行时间轴（设备 → Agent → 耗时，点击可按 Run 过滤下方事件）</span>
            <span class="muted" id="wf-span-meta"></span>
          </div>
          <div id="waterfall-rows"></div>
        </div>

        <div class="filter-bar">
          <input id="trace-search" type="search" placeholder="搜索事件类型、消息内容、工具名、任务ID..." style="min-width:240px;flex:1;" />
          <select id="trace-node-filter"><option value="">全部设备</option></select>
          <select id="trace-task-filter"><option value="">全部任务</option></select>
          <div class="cat-chips" id="trace-cats">
            <span class="cat-chip active" data-cat="all">全部</span>
            <span class="cat-chip" data-cat="agent">Agent 输出/工具</span>
            <span class="cat-chip" data-cat="message">消息通信</span>
            <span class="cat-chip" data-cat="lifecycle">任务/Run 生命周期</span>
            <span class="cat-chip" data-cat="approval">审批</span>
            <span class="cat-chip" data-cat="workspace">黑板/租约</span>
          </div>
        </div>

        <div id="trace-list" class="trace-list"></div>
      </div>
    </section>

    <!-- 4. Messages & Approvals View -->
    <section id="view-messages" class="view">
      <div class="view-head">
        <div class="view-title">💬 Agent 消息通信（Mailbox）与人工审批</div>
        <span class="muted" id="msg-summary"></span>
      </div>
      <div class="view-body">
        <div class="two-col">
          <div>
            <div class="card" style="margin-bottom:14px;">
              <div class="card-title"><span>发送指令 / 纠偏消息到指定任务</span></div>
              <div style="display:grid;grid-template-columns:1fr 120px;gap:8px;margin-bottom:8px;">
                <select id="msg-target-task"></select>
                <select id="msg-kind">
                  <option value="steer">steer（实时纠偏）</option>
                  <option value="followUp">followUp（追问/续接）</option>
                  <option value="abort">abort（中止）</option>
                </select>
              </div>
              <div style="display:flex;gap:8px;">
                <input id="msg-text" type="text" placeholder="输入发送给 Agent 的消息内容..." style="flex:1;" />
                <button id="btn-send-msg" class="primary">发送消息</button>
              </div>
            </div>
            <div id="messages-list"></div>
          </div>
          <div>
            <div class="card-title" style="margin-bottom:10px;"><span>审批队列 <span id="apr-count" class="muted"></span></span></div>
            <div id="tab-approvals"></div>
          </div>
        </div>
      </div>
    </section>

    <!-- 5. Blackboard, Leases & Diff View -->
    <section id="view-blackboard" class="view">
      <div class="view-head">
        <div class="view-title">📦 Artifact 黑板、资源租约与 Worktree Diff 审查</div>
      </div>
      <div class="view-body">
        <div class="two-col">
          <div>
            <div class="card-title" style="margin-bottom:8px;"><span>Git Worktree Diff 审查</span></div>
            <div style="display:flex;gap:8px;margin-bottom:10px;align-items:center;">
              <select id="run-diff-select" style="flex:1"></select>
              <button id="btn-load-diff" class="primary">加载 Diff</button>
            </div>
            <div id="diff-files" class="muted" style="margin-bottom:8px;"></div>
            <div id="diff-viewer" class="diff-box">选择一个 Run 以查看其 Git Worktree 代码变更。</div>
          </div>
          <div>
            <div class="card-title" style="margin-bottom:8px;"><span>不可变 Artifacts（版本化黑板）</span></div>
            <div id="artifacts-list" style="margin-bottom:16px;"></div>
            <div class="card-title" style="margin-bottom:8px;"><span>活跃资源租约（防多 Agent 写冲突）</span></div>
            <div id="leases-list"></div>
          </div>
        </div>
      </div>
    </section>
  </main>
</div>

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
      <textarea id="fork-prompt" rows="3" placeholder="从该断点继续执行的新指令..."></textarea>
    </label>
    <div class="modal-actions">
      <button id="fork-cancel">取消</button>
      <button id="fork-submit" class="primary">Fork &amp; 派发</button>
    </div>
  </div>
</div>

<!-- Approval Decision Modal -->
<div id="approval-modal" class="modal-backdrop">
  <div class="modal">
    <h3>需要人工审批（Approval Required）</h3>
    <div id="apr-modal-body" class="card"></div>
    <div class="modal-actions">
      <button id="apr-modal-close">稍后处理</button>
      <button id="apr-modal-deny" class="danger">拒绝 (Deny)</button>
      <button id="apr-modal-approve" class="success">批准 (Approve)</button>
    </div>
  </div>
</div>

<script>
const state = {
  workflows: [],
  nodes: [],
  activeWorkflowId: null,
  graph: null,
  eventsBySeq: new Map(),
  lastSeq: 0,
  ws: null,
  activeView: 'fleet',
  selectedTaskId: null,
  traceFilter: {
    search: '',
    nodeId: '',
    taskId: '',
    runId: '',
    category: 'all',
    asc: true
  },
  expandedSeqs: new Set(),
  forkSourceTaskId: null,
  activeApprovalId: null,
  apiToken: localStorage.getItem('coord_api_token') || ''
};

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

function safeJsonParse(str, fallback = {}) {
  try { return JSON.parse(str); } catch { return fallback; }
}

function agentClass(agent) {
  const k = String(agent || '').toLowerCase();
  if (k === 'acp' || k.includes('acp')) return 'ag-acp';
  if (k.includes('claude')) return 'ag-claude-code';
  if (k.includes('codex')) return 'ag-codex';
  if (k === 'pi') return 'ag-pi';
  return 'ag-fake';
}

function osIcon(osName) {
  const s = String(osName || '').toLowerCase();
  if (s.includes('win')) return '🪟 Windows';
  if (s.includes('darwin') || s.includes('mac')) return '🍎 macOS';
  if (s.includes('linux')) return '🐧 Linux';
  return '💻 ' + (osName || 'Unknown');
}

function fmtDuration(ms) {
  if (ms == null || ms < 0) return '-';
  if (ms < 1000) return Math.round(ms) + 'ms';
  if (ms < 60000) return (ms / 1000).toFixed(2) + 's';
  return Math.floor(ms / 60000) + 'm ' + Math.round((ms % 60000) / 1000) + 's';
}

function fmtAgo(ts) {
  if (!ts) return '-';
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 2000) return '刚刚';
  if (diff < 60000) return Math.floor(diff / 1000) + 's 前';
  if (diff < 3600000) return Math.floor(diff / 60000) + 'm 前';
  return new Date(ts).toLocaleTimeString();
}

function fmtClock(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  return d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0');
}

async function api(path, opts = {}) {
  const headers = { 'content-type': 'application/json', ...(opts.headers || {}) };
  if (state.apiToken) headers['authorization'] = 'Bearer ' + state.apiToken;
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || res.statusText);
  return data;
}

function setPill(el, html, cls) {
  el.innerHTML = html;
  el.className = 'pill ' + (cls ? 's-' + cls : '');
}

function switchView(viewName) {
  state.activeView = viewName;
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.view === viewName));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + viewName));
  if (viewName === 'dag' && state.graph) renderDag(state.graph);
  if (viewName === 'trace') renderTraceView();
}

function getTaskMap() {
  const m = new Map();
  for (const t of (state.graph?.tasks || [])) m.set(t.id, t);
  return m;
}

function getRunMap() {
  const m = new Map();
  for (const r of (state.graph?.runs || [])) m.set(r.id, r);
  return m;
}

function getLatestRunForTask(taskId) {
  const runs = (state.graph?.runs || []).filter(r => r.task_id === taskId);
  if (!runs.length) return null;
  return runs.sort((a, b) => b.started_at - a.started_at)[0];
}

function resolveEventActor(ev) {
  const runMap = getRunMap();
  const taskMap = getTaskMap();
  const run = ev.runId ? runMap.get(ev.runId) : (ev.taskId ? getLatestRunForTask(ev.taskId) : null);
  const task = ev.taskId ? taskMap.get(ev.taskId) : (run ? taskMap.get(run.task_id) : null);
  const nodeId = run?.node_id || ev.payload?.nodeId || '';
  const agentType = task?.agent_type || ev.payload?.agentType || '';
  return { nodeId, agentType, task, run };
}

function categorizeEvent(type) {
  const t = String(type || '');
  if (t.startsWith('mailbox.') || t.includes('steer') || t.includes('followUp')) return 'message';
  if (t.startsWith('approval.')) return 'approval';
  if (t.startsWith('artifact.') || t.startsWith('lease.') || t.startsWith('merge.')) return 'workspace';
  if (t.startsWith('agent.') || t.startsWith('tool.') || t.includes('output') || t.includes('delta') || t.includes('message')) return 'agent';
  return 'lifecycle';
}

function summarizeEvent(ev) {
  const p = ev.payload || {};
  const t = ev.type;
  if (t === 'workflow.created') return '创建 Workflow: ' + (p.goal || '');
  if (t === 'task.created') return '创建任务 [' + (p.agentType || '') + '] ' + (p.prompt ? String(p.prompt).slice(0, 72) : '');
  if (t === 'task.forked') return '从 ' + (p.sourceTaskId || '') + ' (seq #' + (p.forkAfterSeq ?? '-') + ') 断点 Fork';
  if (t === 'run.started') return '派发至设备 ' + (p.nodeId || 'local') + (p.providerSessionId ? ' · session ' + p.providerSessionId : '');
  if (t === 'run.completed') return '执行成功' + (p.tokensUsed ? ' · 消耗 ' + p.tokensUsed + ' tok' : '');
  if (t === 'run.failed' || t === 'run.interrupted') return '异常终止: ' + (p.error || p.reason || p.errorCode || '');
  if (t === 'mailbox.enqueued' || t === 'mailbox.delivered') {
    const body = p.payload?.text || p.text || JSON.stringify(p.payload || p);
    return '[' + (p.kind || 'msg') + '] ' + String(body).slice(0, 90);
  }
  if (t === 'approval.requested') return '请求审批: ' + (p.actionSummary || p.approvalId || '');
  if (t === 'approval.resolved') return '审批结果: ' + (p.decision || '');
  if (t === 'artifact.published') return '发布产物 ' + (p.name || '') + ' v' + (p.version ?? 1);
  if (t === 'lease.acquired') return '申请路径锁 [' + (p.mode || '') + '] ' + (p.resourceKey || '');
  if (typeof p.text === 'string' && p.text.trim()) return p.text.trim().slice(0, 110);
  if (typeof p.message === 'string' && p.message.trim()) return p.message.trim().slice(0, 110);
  if (typeof p.delta === 'string' && p.delta.trim()) return p.delta.trim().slice(0, 110);
  if (p.toolName || p.tool) return '调用工具 ' + (p.toolName || p.tool) + (p.status ? ' (' + p.status + ')' : '');
  const raw = JSON.stringify(p);
  return raw === '{}' ? '-' : raw.slice(0, 120);
}

async function refreshNodes() {
  try {
    state.nodes = await api('/v1/nodes');
    renderFleet();
    renderKpis();
    populateTraceFilters();
  } catch (err) {
    console.error('refreshNodes failed:', err);
  }
}

async function loadWorkflows() {
  await refreshNodes();
  try {
    const list = await api('/v1/workflows');
    state.workflows = list;
    const sel = document.getElementById('wf-select');
    sel.innerHTML = list.length
      ? list.map(w => '<option value="' + escapeHtml(w.id) + '">' + escapeHtml(w.id) + ' · ' + escapeHtml(w.goal.slice(0, 36)) + '</option>').join('')
      : '<option value="">暂无 Workflow（等待任务提交）</option>';
    if (!state.activeWorkflowId && list.length) {
      state.activeWorkflowId = list[0].id;
    }
    if (state.activeWorkflowId) {
      sel.value = state.activeWorkflowId;
      await selectWorkflow(state.activeWorkflowId);
    } else {
      renderKpis();
      renderTraceView();
    }
  } catch (err) {
    console.error('loadWorkflows failed:', err);
  }
}

async function selectWorkflow(wfId) {
  if (!wfId) return;
  state.activeWorkflowId = wfId;
  state.eventsBySeq.clear();
  state.lastSeq = 0;
  state.selectedTaskId = null;
  await refreshGraph();
  await loadHistoricalEvents(wfId);
  connectWs(wfId, state.lastSeq);
}

async function loadHistoricalEvents(wfId) {
  try {
    const events = await api('/v1/workflows/' + wfId + '/events?afterSeq=0&limit=1000');
    for (const ev of events) {
      state.eventsBySeq.set(ev.seq, ev);
      state.lastSeq = Math.max(state.lastSeq, ev.seq);
    }
    document.getElementById('seq-badge').textContent = 'seq #' + state.lastSeq;
    renderKpis();
    renderTraceView();
  } catch (err) {
    console.error('loadHistoricalEvents failed:', err);
  }
}

async function refreshGraph() {
  if (!state.activeWorkflowId) return;
  const g = await api('/v1/workflows/' + state.activeWorkflowId + '/graph');
  state.graph = g;
  renderHeader(g.workflow);
  renderKpis();
  renderFleet();
  renderDag(g);
  renderTaskInspector();
  renderMessagesAndApprovals(g);
  renderBlackboard(g);
  populateDiffRuns(g.runs);
  populateTraceFilters();
  renderTraceView();
}

function renderHeader(wf) {
  setPill(document.getElementById('wf-state'), '<span class="dot"></span>' + escapeHtml(wf.state), wf.state);
  const pct = wf.max_tokens > 0 ? Math.min(100, Math.round((wf.used_tokens / wf.max_tokens) * 100)) : 0;
  document.getElementById('budget-text').textContent = wf.used_tokens.toLocaleString() + ' / ' + wf.max_tokens.toLocaleString() + ' tok (' + pct + '%)';
  document.getElementById('budget-bar').style.width = pct + '%';
  document.getElementById('sidebar-wf-meta').innerHTML =
    '<div style="color:var(--text-strong);font-weight:600;margin-bottom:3px;">' + escapeHtml(wf.goal) + '</div>' +
    '<div style="font-family:var(--mono);font-size:11px;">ID: ' + escapeHtml(wf.id) + '</div>' +
    '<div style="font-family:var(--mono);font-size:11px;">maxDepth: ' + wf.max_depth + ' · nextSeq: ' + wf.next_seq + '</div>';
}

function renderKpis() {
  const nodes = state.nodes || [];
  const onlineNodes = nodes.filter(n => n.status === 'ONLINE');
  document.getElementById('kpi-nodes').textContent = onlineNodes.length + ' / ' + nodes.length;
  setPill(document.getElementById('kpi-nodes-dot'), onlineNodes.length + ' 在线', onlineNodes.length > 0 ? 'ONLINE' : 'OFFLINE');
  document.getElementById('nav-nodes-cnt').textContent = String(nodes.length);

  const osSet = new Set();
  const agentSet = new Set();
  for (const n of nodes) {
    const labels = safeJsonParse(n.labels_json, {});
    if (labels.os) osSet.add(labels.os);
    if (Array.isArray(labels.agents)) labels.agents.forEach(a => agentSet.add(a));
  }
  document.getElementById('kpi-nodes-sub').textContent = osSet.size ? '平台: ' + [...osSet].join(', ') : '尚无节点信息';
  document.getElementById('kpi-agents').textContent = String(agentSet.size);
  document.getElementById('kpi-agents-sub').textContent = agentSet.size ? [...agentSet].join(' · ') : '未注册 Agent';

  const tasks = state.graph?.tasks || [];
  const runs = state.graph?.runs || [];
  const runningTasks = tasks.filter(t => t.state === 'RUNNING' || t.state === 'WAITING_APPROVAL').length;
  const okTasks = tasks.filter(t => t.state === 'SUCCEEDED').length;
  const failTasks = tasks.filter(t => t.state === 'FAILED' || t.state === 'INTERRUPTED' || t.state === 'CIRCUIT_OPEN').length;
  document.getElementById('kpi-tasks').textContent = tasks.length + ' / ' + runs.length;
  document.getElementById('kpi-tasks-sub').textContent = '运行中 ' + runningTasks + ' · 成功 ' + okTasks + ' · 异常 ' + failTasks;
  document.getElementById('nav-tasks-cnt').textContent = String(tasks.length);

  const msgs = state.graph?.messages || [];
  const approvals = state.graph?.approvals || [];
  const pendingApr = approvals.filter(a => a.state === 'PENDING').length;
  document.getElementById('kpi-msgs').textContent = String(msgs.length);
  setPill(document.getElementById('kpi-apr-pill'), pendingApr + ' 待审批', pendingApr > 0 ? 'PENDING' : 'SUCCEEDED');
  document.getElementById('kpi-msgs-sub').textContent = '审批总计 ' + approvals.length + ' 条';
  const msgBadge = document.getElementById('nav-msgs-cnt');
  msgBadge.textContent = pendingApr > 0 ? msgs.length + ' · !' + pendingApr : String(msgs.length);
  msgBadge.className = 'nav-badge' + (pendingApr > 0 ? ' alert' : '');

  const evCount = state.eventsBySeq.size;
  document.getElementById('kpi-events').textContent = String(evCount);
  document.getElementById('kpi-events-sub').textContent = '最新 seq #' + state.lastSeq;
  document.getElementById('nav-events-cnt').textContent = String(evCount);

  const arts = state.graph?.artifacts || [];
  document.getElementById('nav-art-cnt').textContent = String(arts.length);
}

function renderFleet() {
  const grid = document.getElementById('fleet-grid');
  const nodes = state.nodes || [];
  const onlineCount = nodes.filter(n => n.status === 'ONLINE').length;
  document.getElementById('fleet-summary').textContent = onlineCount + ' 台在线 / 共 ' + nodes.length + ' 台设备';

  if (!nodes.length) {
    grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1;">暂无已注册设备。启动 Control Plane 或运行 <code>npm run worker</code> 后将自动出现在此处。</div>';
    return;
  }

  const runs = state.graph?.runs || [];
  const taskMap = getTaskMap();

  grid.innerHTML = nodes.map(n => {
    const labels = safeJsonParse(n.labels_json, {});
    const agents = Array.isArray(labels.agents) ? labels.agents : [];
    const customLabels = Object.entries(labels).filter(([k]) => !['os', 'arch', 'hostname', 'agents'].includes(k));
    const slotPct = n.max_slots > 0 ? Math.min(100, Math.round((n.active_slots / n.max_slots) * 100)) : 0;
    const nodeRuns = runs.filter(r => r.node_id === n.id).sort((a, b) => b.started_at - a.started_at).slice(0, 4);

    return '<div class="node-card ' + (n.status === 'OFFLINE' ? 'offline' : '') + '">' +
      '<div class="node-head">' +
        '<div>' +
          '<div class="node-title">' +
            '<span>' + escapeHtml(n.id) + '</span>' +
            '<span class="pill">' + (n.kind === 'local' ? 'LOCAL' : 'REMOTE WS') + '</span>' +
          '</div>' +
          '<div class="node-sub">' +
            escapeHtml(osIcon(labels.os)) +
            (labels.arch ? ' · ' + escapeHtml(labels.arch) : '') +
            (labels.hostname ? ' · ' + escapeHtml(labels.hostname) : '') +
          '</div>' +
        '</div>' +
        '<span class="pill s-' + n.status + '"><span class="dot ' + (n.status === 'ONLINE' ? 'pulse' : '') + '"></span>' + n.status + '</span>' +
      '</div>' +

      '<div>' +
        '<div class="node-section-lbl">已注册 Agent（' + agents.length + '）</div>' +
        '<div class="node-row">' +
          (agents.length
            ? agents.map(a => '<span class="agent-chip ' + agentClass(a) + '">' + escapeHtml(a) + '</span>').join('')
            : '<span class="muted">未声明 Agent 能力</span>') +
        '</div>' +
      '</div>' +

      '<div>' +
        '<div class="node-section-lbl">并发槽位与心跳</div>' +
        '<div class="slot-row">' +
          '<span>' + n.active_slots + ' / ' + n.max_slots + ' slots</span>' +
          '<div class="slot-bar"><div style="width:' + slotPct + '%"></div></div>' +
          '<span>♥ ' + escapeHtml(fmtAgo(n.last_heartbeat_at)) + '</span>' +
        '</div>' +
      '</div>' +

      (customLabels.length
        ? '<div class="node-row">' + customLabels.map(([k, v]) => '<span class="label-tag">' + escapeHtml(k) + '=' + escapeHtml(String(v)) + '</span>').join('') + '</div>'
        : '') +

      '<div class="node-runs">' +
        '<div class="node-section-lbl" style="display:flex;justify-content:space-between;">' +
          '<span>当前 Workflow 在此设备上的执行记录（' + nodeRuns.length + '）</span>' +
          '<button class="ghost sm" onclick="filterTraceByNode(\\'' + escapeHtml(n.id) + '\\')">查看设备 Trace →</button>' +
        '</div>' +
        (nodeRuns.length
          ? nodeRuns.map(r => {
              const t = taskMap.get(r.task_id);
              const dur = fmtDuration((r.finished_at || Date.now()) - r.started_at);
              return '<div class="mini-run" onclick="inspectTaskAndJump(\\'' + escapeHtml(r.task_id) + '\\')">' +
                '<div style="display:flex;align-items:center;gap:6px;min-width:0;">' +
                  '<span class="agent-chip ' + agentClass(t?.agent_type) + '">' + escapeHtml(t?.agent_type || '-') + '</span>' +
                  '<span style="font-family:var(--mono);overflow:hidden;text-overflow:ellipsis;">' + escapeHtml(r.task_id) + '</span>' +
                '</div>' +
                '<div style="display:flex;align-items:center;gap:6px;">' +
                  '<span class="muted" style="font-family:var(--mono);font-size:11px;">' + dur + '</span>' +
                  '<span class="pill s-' + r.state + '">' + r.state + '</span>' +
                '</div>' +
              '</div>';
            }).join('')
          : '<div class="muted" style="font-size:11.5px;">当前 Workflow 尚未调度任务到此设备。</div>') +
      '</div>' +
    '</div>';
  }).join('');
}

function renderDag(g) {
  const canvas = document.getElementById('dag-canvas');
  const svg = document.getElementById('dag-svg');
  canvas.querySelectorAll('.dag-node').forEach(n => n.remove());
  document.getElementById('dag-summary').textContent = g.tasks.length + ' tasks · ' + g.runs.length + ' runs';

  if (!g.tasks.length) {
    svg.innerHTML = '';
    return;
  }

  const byDepth = new Map();
  for (const t of g.tasks) {
    if (!byDepth.has(t.depth)) byDepth.set(t.depth, []);
    byDepth.get(t.depth).push(t);
  }

  const nodeW = 268;
  const nodeH = 148;
  const gapX = 310;
  const gapY = 186;
  const pos = new Map();
  const depths = [...byDepth.keys()].sort((a, b) => a - b);
  let maxX = 720;
  let maxY = 520;

  depths.forEach((d, rowIdx) => {
    const row = byDepth.get(d);
    row.forEach((t, colIdx) => {
      const x = 24 + colIdx * gapX;
      const y = 24 + rowIdx * gapY;
      maxX = Math.max(maxX, x + nodeW + 60);
      maxY = Math.max(maxY, y + nodeH + 60);
      pos.set(t.id, { x, y });

      const runs = g.runs.filter(r => r.task_id === t.id).sort((a, b) => b.started_at - a.started_at);
      const latestRun = runs[0];
      const dur = latestRun ? fmtDuration((latestRun.finished_at || Date.now()) - latestRun.started_at) : '-';
      const tokPct = t.max_tokens > 0 ? Math.min(100, Math.round((t.used_tokens / t.max_tokens) * 100)) : 0;

      const node = document.createElement('div');
      node.className = 'dag-node' + (state.selectedTaskId === t.id ? ' selected' : '');
      node.style.left = x + 'px';
      node.style.top = y + 'px';
      node.innerHTML =
        '<div class="dag-node-head">' +
          '<span class="dag-node-id" title="' + escapeHtml(t.id) + '">' + escapeHtml(t.id) + '</span>' +
          '<span class="pill s-' + t.state + '"><span class="dot ' + (t.state === 'RUNNING' ? 'pulse' : '') + '"></span>' + t.state + '</span>' +
        '</div>' +
        '<div class="dag-badges">' +
          '<span class="agent-chip ' + agentClass(t.agent_type) + '">' + escapeHtml(t.agent_type) + '</span>' +
          (latestRun ? '<span class="device-chip">💻 ' + escapeHtml(latestRun.node_id) + '</span>' : '<span class="pill">未调度</span>') +
        '</div>' +
        '<div class="dag-meta">' +
          '<span>runs: ' + runs.length + ' · ' + dur + '</span>' +
          '<span>' + t.used_tokens + '/' + t.max_tokens + ' tok</span>' +
        '</div>' +
        '<div class="progress" style="width:100%;height:4px;"><div style="width:' + tokPct + '%"></div></div>' +
        '<div class="dag-actions">' +
          '<button class="sm" data-trace="' + escapeHtml(t.id) + '">Trace</button>' +
          '<button class="sm" data-fork="' + escapeHtml(t.id) + '">Fork</button>' +
          '<button class="sm" data-steer="' + escapeHtml(t.id) + '">Steer</button>' +
          '<button class="sm" data-cancel="' + escapeHtml(t.id) + '">Cancel</button>' +
        '</div>';

      node.onclick = () => {
        state.selectedTaskId = t.id;
        renderDag(g);
        renderTaskInspector();
      };
      node.querySelector('[data-trace]').onclick = (e) => {
        e.stopPropagation();
        filterTraceByTask(t.id);
      };
      node.querySelector('[data-fork]').onclick = (e) => {
        e.stopPropagation();
        openForkModal(t);
      };
      node.querySelector('[data-steer]').onclick = async (e) => {
        e.stopPropagation();
        const msg = prompt('向任务 ' + t.id + ' 发送 Steer 纠偏消息:');
        if (!msg) return;
        await api('/v1/tasks/' + t.id + '/mailbox', { method: 'POST', body: JSON.stringify({ kind: 'steer', payload: { text: msg } }) });
        await refreshGraph();
      };
      node.querySelector('[data-cancel]').onclick = async (e) => {
        e.stopPropagation();
        await api('/v1/tasks/' + t.id + '/cancel', { method: 'POST', body: '{}' });
        await refreshGraph();
      };
      canvas.appendChild(node);
    });
  });

  canvas.style.minWidth = maxX + 'px';
  canvas.style.minHeight = maxY + 'px';

  const defs =
    '<defs>' +
      '<marker id="arr-indigo" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#818cf8"/></marker>' +
      '<marker id="arr-green" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#34d399"/></marker>' +
    '</defs>';

  const edges = [defs];
  for (const t of g.tasks) {
    if (t.parent_task_id && pos.has(t.parent_task_id) && pos.has(t.id)) {
      const p = pos.get(t.parent_task_id);
      const c = pos.get(t.id);
      const x1 = p.x + nodeW / 2, y1 = p.y + nodeH;
      const x2 = c.x + nodeW / 2, y2 = c.y;
      const cy = (y1 + y2) / 2;
      edges.push('<path d="M ' + x1 + ' ' + y1 + ' C ' + x1 + ' ' + cy + ', ' + x2 + ' ' + cy + ', ' + x2 + ' ' + y2 + '" fill="none" stroke="#818cf8" stroke-width="1.7" stroke-dasharray="5 4" marker-end="url(#arr-indigo)" />');
    }
  }
  for (const dep of g.dependencies) {
    if (pos.has(dep.depends_on_task_id) && pos.has(dep.task_id)) {
      const u = pos.get(dep.depends_on_task_id);
      const v = pos.get(dep.task_id);
      const x1 = u.x + nodeW, y1 = u.y + nodeH / 2;
      const x2 = v.x, y2 = v.y + nodeH / 2;
      const cx = (x1 + x2) / 2;
      edges.push('<path d="M ' + x1 + ' ' + y1 + ' C ' + cx + ' ' + y1 + ', ' + cx + ' ' + y2 + ', ' + x2 + ' ' + y2 + '" fill="none" stroke="#34d399" stroke-width="2" marker-end="url(#arr-green)" />');
    }
  }
  svg.innerHTML = edges.join('');
}

function renderTaskInspector() {
  const titleEl = document.getElementById('insp-title');
  const jumpBtn = document.getElementById('insp-jump-trace');
  const body = document.getElementById('insp-body');
  if (!state.selectedTaskId || !state.graph) {
    titleEl.textContent = '任务详情检视';
    jumpBtn.style.display = 'none';
    body.innerHTML = '<div class="empty-state">点击左侧任意任务节点，查看其执行设备、Agent、Run 记录、收发消息与因果事件。</div>';
    return;
  }
  const t = state.graph.tasks.find(x => x.id === state.selectedTaskId);
  if (!t) return;
  titleEl.textContent = '任务: ' + t.id;
  jumpBtn.style.display = 'inline-flex';
  jumpBtn.onclick = () => filterTraceByTask(t.id);

  const runs = state.graph.runs.filter(r => r.task_id === t.id).sort((a, b) => b.started_at - a.started_at);
  const msgs = (state.graph.messages || []).filter(m => m.task_id === t.id);
  const deps = state.graph.dependencies.filter(d => d.task_id === t.id).map(d => d.depends_on_task_id);
  const selector = safeJsonParse(t.selector_json, {});

  body.innerHTML =
    '<div class="card" style="margin:0;">' +
      '<div class="card-title">' +
        '<span class="agent-chip ' + agentClass(t.agent_type) + '">' + escapeHtml(t.agent_type) + '</span>' +
        '<span class="pill s-' + t.state + '">' + t.state + '</span>' +
      '</div>' +
      '<div class="kv-grid">' +
        '<span class="kv-k">Task ID</span><span class="kv-v">' + escapeHtml(t.id) + '</span>' +
        '<span class="kv-k">Parent</span><span class="kv-v">' + escapeHtml(t.parent_task_id || '-') + '</span>' +
        '<span class="kv-k">Depends On</span><span class="kv-v">' + escapeHtml(deps.length ? deps.join(', ') : '-') + '</span>' +
        '<span class="kv-k">Selector</span><span class="kv-v">' + escapeHtml(JSON.stringify(selector)) + '</span>' +
        '<span class="kv-k">Fencing</span><span class="kv-v">#' + t.fencing_token + ' · depth ' + t.depth + '</span>' +
        '<span class="kv-k">Tokens</span><span class="kv-v">' + t.used_tokens + ' / ' + t.max_tokens + '</span>' +
      '</div>' +
    '</div>' +

    '<div>' +
      '<div class="node-section-lbl">Runs 执行记录（' + runs.length + '）</div>' +
      (runs.length ? runs.map(r =>
        '<div class="card" style="margin-bottom:8px;padding:9px 11px;">' +
          '<div class="card-title" style="font-size:12px;">' +
            '<span class="device-chip">💻 ' + escapeHtml(r.node_id) + '</span>' +
            '<span class="pill s-' + r.state + '">' + r.state + '</span>' +
          '</div>' +
          '<div class="muted" style="font-family:var(--mono);font-size:11px;">run: ' + escapeHtml(r.id) + '</div>' +
          (r.provider_session_id ? '<div class="muted" style="font-family:var(--mono);font-size:11px;">session: ' + escapeHtml(r.provider_session_id) + '</div>' : '') +
          '<div class="muted" style="font-family:var(--mono);font-size:11px;">耗时: ' + fmtDuration((r.finished_at || Date.now()) - r.started_at) + (r.error_code ? ' · err: ' + escapeHtml(r.error_code) : '') + '</div>' +
          '<div style="display:flex;gap:6px;margin-top:6px;">' +
            '<button class="sm" onclick="filterTraceByRun(\\'' + escapeHtml(r.id) + '\\')">查看 Run Trace</button>' +
            (r.worktree_path ? '<button class="sm" onclick="openRunDiff(\\'' + escapeHtml(r.id) + '\\')">查看 Diff</button>' : '') +
          '</div>' +
        '</div>'
      ).join('') : '<div class="muted">尚无 Run</div>') +
    '</div>' +

    '<div>' +
      '<div class="node-section-lbl">信箱消息（' + msgs.length + '）</div>' +
      (msgs.length ? msgs.map(m =>
        '<div class="card" style="margin-bottom:6px;padding:8px 10px;">' +
          '<div class="card-title" style="font-size:11.5px;"><span>[' + escapeHtml(m.kind) + ']</span><span class="pill s-' + m.state + '">' + m.state + '</span></div>' +
          '<pre class="json-pre" style="margin-top:4px;padding:6px 8px;max-height:110px;">' + escapeHtml(JSON.stringify(safeJsonParse(m.payload_json, m.payload_json), null, 2)) + '</pre>' +
        '</div>'
      ).join('') : '<div class="muted">暂无消息</div>') +
    '</div>';
}

function populateTraceFilters() {
  const nodeSel = document.getElementById('trace-node-filter');
  const prevNode = nodeSel.value;
  const nodeIds = new Set((state.nodes || []).map(n => n.id));
  for (const r of (state.graph?.runs || [])) nodeIds.add(r.node_id);
  nodeSel.innerHTML = '<option value="">全部设备</option>' + [...nodeIds].map(id => '<option value="' + escapeHtml(id) + '">' + escapeHtml(id) + '</option>').join('');
  if (prevNode && nodeIds.has(prevNode)) nodeSel.value = prevNode;

  const taskSel = document.getElementById('trace-task-filter');
  const prevTask = taskSel.value;
  const tasks = state.graph?.tasks || [];
  taskSel.innerHTML = '<option value="">全部任务</option>' + tasks.map(t => '<option value="' + escapeHtml(t.id) + '">' + escapeHtml(t.id) + ' (' + escapeHtml(t.agent_type) + ')</option>').join('');
  if (prevTask && tasks.some(t => t.id === prevTask)) taskSel.value = prevTask;

  const msgTaskSel = document.getElementById('msg-target-task');
  const prevMsgTask = msgTaskSel.value;
  msgTaskSel.innerHTML = tasks.length
    ? tasks.map(t => '<option value="' + escapeHtml(t.id) + '">' + escapeHtml(t.id) + ' [' + escapeHtml(t.agent_type) + ' · ' + t.state + ']</option>').join('')
    : '<option value="">暂无可选任务</option>';
  if (prevMsgTask && tasks.some(t => t.id === prevMsgTask)) msgTaskSel.value = prevMsgTask;
}

function renderTraceView() {
  // 1. Waterfall
  const wfRows = document.getElementById('waterfall-rows');
  const runs = (state.graph?.runs || []).slice().sort((a, b) => a.started_at - b.started_at);
  const taskMap = getTaskMap();
  if (!runs.length) {
    document.getElementById('wf-span-meta').textContent = '0 runs';
    wfRows.innerHTML = '<div class="muted">当前 Workflow 暂无 Run 执行记录。</div>';
  } else {
    const minT = Math.min(...runs.map(r => r.started_at));
    const maxT = Math.max(...runs.map(r => r.finished_at || Date.now()), minT + 1);
    const totalSpan = Math.max(1, maxT - minT);
    document.getElementById('wf-span-meta').textContent = runs.length + ' runs · 总跨度 ' + fmtDuration(totalSpan);

    wfRows.innerHTML = runs.map(r => {
      const t = taskMap.get(r.task_id);
      const startPct = ((r.started_at - minT) / totalSpan) * 100;
      const endTs = r.finished_at || Date.now();
      const widthPct = Math.max(1.5, ((endTs - r.started_at) / totalSpan) * 100);
      const isAct = state.traceFilter.runId === r.id;
      return '<div class="wf-span-row ' + (isAct ? 'active' : '') + '" onclick="toggleRunFilter(\\'' + escapeHtml(r.id) + '\\')">' +
        '<div style="display:flex;align-items:center;gap:6px;overflow:hidden;">' +
          '<span class="device-chip">💻 ' + escapeHtml(r.node_id) + '</span>' +
          '<span class="agent-chip ' + agentClass(t?.agent_type) + '">' + escapeHtml(t?.agent_type || '-') + '</span>' +
          '<span style="font-family:var(--mono);font-size:11px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;">' + escapeHtml(r.task_id) + '</span>' +
        '</div>' +
        '<div class="wf-track"><div class="wf-bar s-' + r.state + '" style="left:' + startPct.toFixed(2) + '%;width:' + Math.min(100 - startPct, widthPct).toFixed(2) + '%;"></div></div>' +
        '<div style="text-align:right;font-family:var(--mono);font-size:11px;color:var(--muted);">' + fmtDuration(endTs - r.started_at) + '</div>' +
      '</div>';
    }).join('');
  }

  // 2. Event List
  const allEvents = [...state.eventsBySeq.values()].sort((a, b) => state.traceFilter.asc ? a.seq - b.seq : b.seq - a.seq);
  const firstTs = allEvents.length ? Math.min(...allEvents.map(e => e.createdAt || 0)) : 0;
  const kw = state.traceFilter.search.trim().toLowerCase();

  const filtered = allEvents.filter(ev => {
    const actor = resolveEventActor(ev);
    if (state.traceFilter.nodeId && actor.nodeId !== state.traceFilter.nodeId) return false;
    if (state.traceFilter.taskId && ev.taskId !== state.traceFilter.taskId) return false;
    if (state.traceFilter.runId && ev.runId !== state.traceFilter.runId) return false;
    if (state.traceFilter.category !== 'all' && categorizeEvent(ev.type) !== state.traceFilter.category) return false;
    if (kw) {
      const hay = (ev.type + ' ' + (ev.taskId || '') + ' ' + (ev.runId || '') + ' ' + actor.nodeId + ' ' + actor.agentType + ' ' + JSON.stringify(ev.payload)).toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });

  document.getElementById('trace-count-meta').textContent = '显示 ' + filtered.length + ' / 共 ' + allEvents.length + ' 条事件' + (state.traceFilter.runId ? ' (已按 Run ' + state.traceFilter.runId + ' 过滤)' : '');
  const listEl = document.getElementById('trace-list');
  if (!filtered.length) {
    listEl.innerHTML = '<div class="empty-state" style="border:none;">没有匹配当前筛选条件的 Trace 事件。</div>';
    return;
  }

  listEl.innerHTML = filtered.map(ev => {
    const actor = resolveEventActor(ev);
    const cat = categorizeEvent(ev.type);
    const typeCls = cat === 'message' ? 't-msg' : cat === 'agent' ? 't-agent' : cat === 'approval' ? 't-apr' : (ev.type.includes('fail') || ev.type.includes('error') || ev.type.includes('circuit') ? 't-err' : '');
    const relMs = firstTs && ev.createdAt ? ev.createdAt - firstTs : 0;
    const isExp = state.expandedSeqs.has(ev.seq);

    return '<div class="trace-item ' + (isExp ? 'expanded' : '') + '" data-seq="' + ev.seq + '">' +
      '<div class="trace-row" onclick="toggleTraceExpand(' + ev.seq + ')">' +
        '<span class="trace-seq">#' + ev.seq + '</span>' +
        '<span class="trace-rel" title="' + escapeHtml(fmtClock(ev.createdAt)) + '">+' + fmtDuration(relMs) + '</span>' +
        '<span class="trace-type ' + typeCls + '" title="' + escapeHtml(ev.type) + '">' + escapeHtml(ev.type) + '</span>' +
        '<span class="trace-actor">' +
          (actor.nodeId ? '<span class="device-chip">' + escapeHtml(actor.nodeId) + '</span>' : '') +
          (actor.agentType ? '<span class="agent-chip ' + agentClass(actor.agentType) + '">' + escapeHtml(actor.agentType) + '</span>' : '') +
        '</span>' +
        '<span class="trace-summary" title="' + escapeHtml(summarizeEvent(ev)) + '">' + escapeHtml(summarizeEvent(ev)) + '</span>' +
        '<div style="display:flex;gap:5px;">' +
          (ev.taskId ? '<button class="sm" onclick="event.stopPropagation();openForkFromSeq(\\'' + escapeHtml(ev.taskId) + '\\',' + ev.seq + ')">Fork</button>' : '') +
        '</div>' +
      '</div>' +
      '<div class="trace-detail">' +
        '<div class="trace-detail-meta">' +
          '<span>时间: ' + escapeHtml(fmtClock(ev.createdAt)) + '</span>' +
          '<span>Task: ' + escapeHtml(ev.taskId || '-') + '</span>' +
          '<span>Run: ' + escapeHtml(ev.runId || '-') + '</span>' +
          '<span>Device: ' + escapeHtml(actor.nodeId || '-') + '</span>' +
          '<span>Causation: ' + escapeHtml(ev.causationId || '-') + '</span>' +
          '<button class="sm" onclick="copyJson(' + ev.seq + ')">复制 JSON</button>' +
        '</div>' +
        '<pre class="json-pre">' + escapeHtml(JSON.stringify(ev.payload, null, 2)) + '</pre>' +
      '</div>' +
    '</div>';
  }).join('');
}

function renderMessagesAndApprovals(g) {
  const msgs = g.messages || [];
  const taskMap = getTaskMap();
  document.getElementById('msg-summary').textContent = '共 ' + msgs.length + ' 条信箱消息 · ' + g.approvals.length + ' 条审批';

  const msgEl = document.getElementById('messages-list');
  msgEl.innerHTML = msgs.length
    ? msgs.slice().reverse().map(m => {
        const t = taskMap.get(m.task_id);
        const latestRun = getLatestRunForTask(m.task_id);
        const parsed = safeJsonParse(m.payload_json, m.payload_json);
        return '<div class="card">' +
          '<div class="card-title">' +
            '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
              '<span class="pill s-' + (m.kind === 'abort' ? 'FAILED' : 'RUNNING') + '">' + escapeHtml(m.kind) + '</span>' +
              '<span style="font-family:var(--mono);font-size:12px;">→ ' + escapeHtml(m.task_id) + '</span>' +
              (t ? '<span class="agent-chip ' + agentClass(t.agent_type) + '">' + escapeHtml(t.agent_type) + '</span>' : '') +
              (latestRun ? '<span class="device-chip">💻 ' + escapeHtml(latestRun.node_id) + '</span>' : '') +
            '</div>' +
            '<span class="pill s-' + m.state + '">' + m.state + '</span>' +
          '</div>' +
          '<div class="muted" style="font-family:var(--mono);font-size:11px;margin-bottom:6px;">' +
            fmtClock(m.created_at) + ' · attempts ' + m.attempt + '/' + m.max_attempts +
            (m.coalesce_key ? ' · coalesce:' + escapeHtml(m.coalesce_key) : '') +
          '</div>' +
          '<pre class="json-pre" style="max-height:140px;">' + escapeHtml(typeof parsed === 'string' ? parsed : JSON.stringify(parsed, null, 2)) + '</pre>' +
        '</div>';
      }).join('')
    : '<div class="empty-state">暂无信箱消息。可在上方直接向任意运行中任务发送 Steer 纠偏或 FollowUp 指令。</div>';

  const approvals = g.approvals || [];
  const pending = approvals.filter(a => a.state === 'PENDING');
  document.getElementById('apr-count').textContent = pending.length ? '(' + pending.length + ' 待处理)' : '';
  const aprEl = document.getElementById('tab-approvals');
  aprEl.innerHTML = approvals.length
    ? approvals.slice().reverse().map(a => {
        const t = taskMap.get(a.task_id);
        const r = getRunMap().get(a.run_id);
        return '<div class="card">' +
          '<div class="card-title">' +
            '<span style="font-family:var(--mono);font-size:12px;">' + escapeHtml(a.id) + '</span>' +
            '<span class="pill s-' + a.state + '">' + a.state + '</span>' +
          '</div>' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px;">' +
            (t ? '<span class="agent-chip ' + agentClass(t.agent_type) + '">' + escapeHtml(t.agent_type) + '</span>' : '') +
            (r ? '<span class="device-chip">💻 ' + escapeHtml(r.node_id) + '</span>' : '') +
            '<span class="muted" style="font-family:var(--mono);font-size:11px;">task: ' + escapeHtml(a.task_id) + '</span>' +
          '</div>' +
          '<div style="margin-bottom:8px;color:var(--text);">' + escapeHtml(a.action_summary) + '</div>' +
          (a.state === 'PENDING'
            ? '<div style="display:flex;gap:8px;"><button class="success sm" onclick="decideApproval(\\'' + escapeHtml(a.id) + '\\',\\'APPROVED\\')">批准 (Approve)</button><button class="danger sm" onclick="decideApproval(\\'' + escapeHtml(a.id) + '\\',\\'DENIED\\')">拒绝 (Deny)</button></div>'
            : '<div class="muted" style="font-size:11px;">决策时间: ' + (a.decided_at ? fmtClock(a.decided_at) : '-') + '</div>') +
        '</div>';
      }).join('')
    : '<div class="empty-state">暂无审批记录。</div>';
}

function renderBlackboard(g) {
  const artEl = document.getElementById('artifacts-list');
  artEl.innerHTML = g.artifacts.length
    ? g.artifacts.map(a =>
        '<div class="card">' +
          '<div class="card-title"><span>' + escapeHtml(a.name) + ' <small style="color:var(--accent);">v' + a.version + '</small></span><span class="pill">f#' + a.fencing_token + '</span></div>' +
          '<div class="muted" style="font-family:var(--mono);font-size:11px;">' + escapeHtml(a.uri) + '</div>' +
          '<div class="muted" style="font-family:var(--mono);font-size:11px;margin-top:3px;">sha256: ' + escapeHtml(a.sha256.slice(0, 16)) + ' · task: ' + escapeHtml(a.task_id) + '</div>' +
        '</div>'
      ).join('')
    : '<div class="empty-state">尚未发布 Artifact。</div>';

  const leaseEl = document.getElementById('leases-list');
  leaseEl.innerHTML = g.leases.length
    ? g.leases.map(l =>
        '<div class="card">' +
          '<div class="card-title"><span style="font-family:var(--mono);font-size:12px;">' + escapeHtml(l.resource_key) + '</span><span class="pill s-' + (l.mode === 'WRITE' ? 'WAITING_APPROVAL' : 'RUNNING') + '">' + l.mode + '</span></div>' +
          '<div class="muted" style="font-family:var(--mono);font-size:11px;">run: ' + escapeHtml(l.run_id) + ' · task: ' + escapeHtml(l.task_id) + ' · expires: ' + fmtClock(l.expires_at) + '</div>' +
        '</div>'
      ).join('')
    : '<div class="empty-state">当前无活跃资源租约。</div>';
}

function populateDiffRuns(runs) {
  const sel = document.getElementById('run-diff-select');
  const prev = sel.value;
  const taskMap = getTaskMap();
  sel.innerHTML = runs.length
    ? runs.map(r => {
        const t = taskMap.get(r.task_id);
        return '<option value="' + escapeHtml(r.id) + '">' + escapeHtml(r.id) + ' · ' + escapeHtml(t?.agent_type || '-') + ' @ ' + escapeHtml(r.node_id) + ' (' + r.state + ')' + (r.worktree_path ? ' [worktree]' : '') + '</option>';
      }).join('')
    : '<option value="">暂无 Run</option>';
  if (prev && runs.some(r => r.id === prev)) sel.value = prev;
}

async function loadRunDiff() {
  const runId = document.getElementById('run-diff-select').value;
  if (!runId) return;
  const data = await api('/v1/runs/' + runId + '/diff');
  document.getElementById('diff-files').textContent = data.changedFiles.length
    ? '变更文件 (' + data.changedFiles.length + '): ' + data.changedFiles.map(f => f.status + ' ' + f.path).join(', ')
    : '该 Run 暂无 Worktree 代码变更。';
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

function connectWs(workflowId, afterSeq) {
  if (state.ws) { try { state.ws.close(); } catch {} }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(proto + '//' + location.host + '/v1/ws');
  state.ws = ws;
  ws.onopen = () => {
    setPill(document.getElementById('ws-status'), '<span class="dot pulse"></span>WS: LIVE', 'LIVE');
    ws.send(JSON.stringify({ type: 'workflow.subscribe', workflowId, afterSeq }));
  };
  ws.onmessage = (msg) => {
    const ev = safeJsonParse(msg.data, null);
    if (ev && typeof ev.seq === 'number') {
      state.eventsBySeq.set(ev.seq, ev);
      state.lastSeq = Math.max(state.lastSeq, ev.seq);
      document.getElementById('seq-badge').textContent = 'seq #' + state.lastSeq;
      renderKpis();
      if (state.activeView === 'trace') renderTraceView();
      if (ev.type === 'approval.requested' && ev.payload?.approvalId) {
        openApprovalModal(ev.payload.approvalId, ev.payload.actionSummary || 'Operator approval requested');
      }
      if (['task.created','task.forked','run.started','run.completed','run.failed','run.cancelled','run.interrupted','run.waiting_approval','approval.requested','approval.resolved','artifact.published','lease.acquired','mailbox.enqueued','mailbox.delivered','circuit.tripped','workflow.state'].includes(ev.type)) {
        void refreshGraph();
      }
    }
  };
  ws.onclose = () => {
    setPill(document.getElementById('ws-status'), '<span class="dot"></span>WS: CLOSED', 'FAILED');
  };
}

function openForkModal(task, seq) {
  state.forkSourceTaskId = task.id;
  document.getElementById('fork-meta').textContent = '源任务: ' + task.id + (seq ? ' @ seq #' + seq : '');
  document.getElementById('fork-agent').value = task.agent_type || 'fake';
  document.getElementById('fork-seq').value = seq ?? '';
  document.getElementById('fork-prompt').value = '';
  document.getElementById('fork-modal').classList.add('open');
}

function openApprovalModal(approvalId, summary) {
  state.activeApprovalId = approvalId;
  document.getElementById('apr-modal-body').innerHTML =
    '<div class="card-title"><span style="font-family:var(--mono);">' + escapeHtml(approvalId) + '</span><span class="pill s-PENDING">PENDING</span></div>' +
    '<div style="color:var(--text);">' + escapeHtml(summary) + '</div>';
  document.getElementById('approval-modal').classList.add('open');
}

/* Global handlers for inline onclick */
window.toggleTraceExpand = function(seq) {
  if (state.expandedSeqs.has(seq)) state.expandedSeqs.delete(seq);
  else state.expandedSeqs.add(seq);
  renderTraceView();
};

window.copyJson = function(seq) {
  const ev = state.eventsBySeq.get(seq);
  if (ev && navigator.clipboard) {
    navigator.clipboard.writeText(JSON.stringify(ev, null, 2));
  }
};

window.openForkFromSeq = function(taskId, seq) {
  const task = state.graph?.tasks.find(t => t.id === taskId) || { id: taskId, agent_type: 'fake' };
  openForkModal(task, seq);
};

window.filterTraceByNode = function(nodeId) {
  state.traceFilter.nodeId = nodeId;
  state.traceFilter.taskId = '';
  state.traceFilter.runId = '';
  document.getElementById('trace-node-filter').value = nodeId;
  document.getElementById('trace-task-filter').value = '';
  switchView('trace');
};

window.filterTraceByTask = function(taskId) {
  state.traceFilter.taskId = taskId;
  state.traceFilter.runId = '';
  document.getElementById('trace-task-filter').value = taskId;
  switchView('trace');
};

window.filterTraceByRun = function(runId) {
  state.traceFilter.runId = runId;
  switchView('trace');
};

window.toggleRunFilter = function(runId) {
  state.traceFilter.runId = state.traceFilter.runId === runId ? '' : runId;
  renderTraceView();
};

window.inspectTaskAndJump = function(taskId) {
  state.selectedTaskId = taskId;
  switchView('dag');
  renderTaskInspector();
};

window.openRunDiff = function(runId) {
  switchView('blackboard');
  document.getElementById('run-diff-select').value = runId;
  void loadRunDiff();
};

window.decideApproval = async function(approvalId, decision) {
  await api('/v1/approvals/' + approvalId + '/decision', {
    method: 'POST',
    body: JSON.stringify({ decision })
  });
  document.getElementById('approval-modal').classList.remove('open');
  await refreshGraph();
};

/* Wire UI controls */
document.querySelectorAll('.nav-btn').forEach(btn => {
  btn.onclick = () => switchView(btn.dataset.view);
});
document.querySelectorAll('.kpi-card[data-jump]').forEach(card => {
  card.onclick = () => switchView(card.dataset.jump);
});
document.getElementById('wf-select').onchange = (e) => selectWorkflow(e.target.value);
document.getElementById('btn-refresh').onclick = () => { void refreshNodes(); void refreshGraph(); };
document.getElementById('btn-refresh-nodes').onclick = () => void refreshNodes();
document.getElementById('btn-token').onclick = () => {
  const next = prompt('设置 Control Plane Bearer Token（留空清除）:', state.apiToken);
  if (next === null) return;
  state.apiToken = next.trim();
  if (state.apiToken) localStorage.setItem('coord_api_token', state.apiToken);
  else localStorage.removeItem('coord_api_token');
  void loadWorkflows();
};

document.getElementById('trace-search').oninput = (e) => { state.traceFilter.search = e.target.value; renderTraceView(); };
document.getElementById('trace-node-filter').onchange = (e) => { state.traceFilter.nodeId = e.target.value; renderTraceView(); };
document.getElementById('trace-task-filter').onchange = (e) => { state.traceFilter.taskId = e.target.value; renderTraceView(); };
document.querySelectorAll('#trace-cats .cat-chip').forEach(ch => {
  ch.onclick = () => {
    document.querySelectorAll('#trace-cats .cat-chip').forEach(x => x.classList.remove('active'));
    ch.classList.add('active');
    state.traceFilter.category = ch.dataset.cat;
    renderTraceView();
  };
});
document.getElementById('btn-trace-order').onclick = (e) => {
  state.traceFilter.asc = !state.traceFilter.asc;
  e.target.textContent = state.traceFilter.asc ? '顺序：时间正序 ↑' : '顺序：最新倒序 ↓';
  renderTraceView();
};
document.getElementById('btn-clear-trace-filter').onclick = () => {
  state.traceFilter = { search: '', nodeId: '', taskId: '', runId: '', category: 'all', asc: state.traceFilter.asc };
  document.getElementById('trace-search').value = '';
  document.getElementById('trace-node-filter').value = '';
  document.getElementById('trace-task-filter').value = '';
  document.querySelectorAll('#trace-cats .cat-chip').forEach(x => x.classList.toggle('active', x.dataset.cat === 'all'));
  renderTraceView();
};

document.getElementById('btn-send-msg').onclick = async () => {
  const taskId = document.getElementById('msg-target-task').value;
  const kind = document.getElementById('msg-kind').value;
  const text = document.getElementById('msg-text').value.trim();
  if (!taskId || !text) return;
  await api('/v1/tasks/' + taskId + '/mailbox', {
    method: 'POST',
    body: JSON.stringify({ kind, payload: { text } })
  });
  document.getElementById('msg-text').value = '';
  await refreshGraph();
};

document.getElementById('btn-load-diff').onclick = () => void loadRunDiff();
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

setInterval(() => { void refreshNodes(); }, 5000);
void loadWorkflows();
</script>
</body>
</html>`;
}
