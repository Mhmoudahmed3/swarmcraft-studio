import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { WorkspaceSnapshot } from './types';
import { scanCurrentWorkspace } from './studioPanel';

type SidebarToExtensionMessage =
  | { type: 'ready' }
  | { type: 'openStudio'; agentId?: string }
  | { type: 'createAgent' }
  | { type: 'refresh' };

type ExtensionToSidebarMessage = {
  type: 'snapshot';
  payload: WorkspaceSnapshot;
};

function generateNonce(): string {
  return crypto.randomBytes(16).toString('base64');
}

export class SidebarViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'swarmcraftStudio.launcher';

  private readonly _extensionUri: vscode.Uri;
  private _view?: vscode.WebviewView;
  private _snapshot?: WorkspaceSnapshot;
  private _isWebviewReady = false;

  constructor(extensionUri: vscode.Uri) {
    this._extensionUri = extensionUri;
  }

  public resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ): void {
    this._view = webviewView;
    this._isWebviewReady = false;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, 'media')],
    };

    webviewView.webview.html = this._getHtmlForWebview(webviewView.webview);

    webviewView.webview.onDidReceiveMessage((message: SidebarToExtensionMessage) => {
      void this._handleMessage(message);
    });

    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        void this.refresh();
      }
    });

    webviewView.onDidDispose(() => {
      this._view = undefined;
      this._isWebviewReady = false;
    });
  }

  public async refresh(snapshot?: WorkspaceSnapshot): Promise<void> {
    const resolvedSnapshot = snapshot ?? (await scanCurrentWorkspace());
    this._snapshot = resolvedSnapshot;

    if (this._view && this._isWebviewReady) {
      const msg: ExtensionToSidebarMessage = {
        type: 'snapshot',
        payload: resolvedSnapshot,
      };
      await this._view.webview.postMessage(msg);
    }
  }

  private async _handleMessage(message: SidebarToExtensionMessage): Promise<void> {
    if (!message || typeof message.type !== 'string') {
      return;
    }

    switch (message.type) {
      case 'ready': {
        this._isWebviewReady = true;
        await this.refresh(this._snapshot);
        break;
      }
      case 'openStudio': {
        if (typeof message.agentId === 'string' && message.agentId.trim()) {
          await vscode.commands.executeCommand('swarmcraftStudio.open', message.agentId);
        } else {
          await vscode.commands.executeCommand('swarmcraftStudio.open');
        }
        break;
      }
      case 'createAgent': {
        await vscode.commands.executeCommand('swarmcraftStudio.createAgent');
        break;
      }
      case 'refresh': {
        await vscode.commands.executeCommand('swarmcraftStudio.refresh');
        break;
      }
      default:
        break;
    }
  }

  private _getHtmlForWebview(webview: vscode.Webview): string {
    const nonce = generateNonce();

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta
    http-equiv="Content-Security-Policy"
    content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};"
  />
  <title>Swarmcraft Studio</title>
  <style>
    :root {
      /* Theme-aware first, hardcoded values only as fallbacks (dark themes
         without the corresponding --vscode-* variables). */
      --bg: var(--vscode-sideBar-background, #121417);
      --panel: var(--vscode-input-background, #181b20);
      --surface: var(--vscode-list-hoverBackground, #1f242d);
      --surface-hover: var(--vscode-list-hoverBackground, #262c37);
      --border: var(--vscode-widget-border, var(--vscode-panel-border, #2b303b));
      --border-strong: var(--vscode-focusBorder, #3a4252);
      --text: var(--vscode-foreground, #f3f4f6);
      --text-muted: var(--vscode-descriptionForeground, #9ca3af);
      --blue: var(--vscode-button-background, #2563eb);
      --blue-hover: var(--vscode-button-hoverBackground, #1d4ed8);
      --blue-text: var(--vscode-button-foreground, #ffffff);
      --blue-bright: #60a5fa;
      --focus: var(--vscode-focusBorder, #60a5fa);
      --amber: #f59e0b;
      --amber-text: #fbbf24;
      --amber-soft: rgba(245, 158, 11, 0.14);
      --blue-soft: rgba(59, 130, 246, 0.15);
      --purple-text: #c084fc;
      --purple-soft: rgba(168, 85, 247, 0.14);
      color-scheme: light dark;
    }

    * {
      box-sizing: border-box;
    }

    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif);
      font-size: 12.5px;
      line-height: 1.4;
    }

    .sidebar-root {
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .summary-card {
      background: linear-gradient(180deg, rgba(31, 36, 45, 0.72), rgba(24, 27, 32, 0.95));
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 11px 12px;
      display: flex;
      flex-direction: column;
      gap: 9px;
    }

    .workspace-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .workspace-label {
      font-size: 10.5px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-muted);
      font-weight: 600;
    }

    .workspace-name {
      font-size: 12px;
      font-weight: 600;
      color: var(--text);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 150px;
    }

    .metrics-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 6px;
    }

    .metric-box {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 6px 8px;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 3px;
      min-width: 0;
    }

    .metric-value {
      font-size: 14px;
      font-weight: 700;
      line-height: 1.15;
      color: var(--text);
    }

    .metric-label {
      font-size: 10.5px;
      line-height: 1.2;
      color: var(--text-muted);
    }

    .actions-stack {
      display: flex;
      flex-direction: column;
      gap: 7px;
    }

    .shortcut-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 7px;
    }

    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 7px 10px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      transition: background-color 0.12s ease, border-color 0.12s ease;
    }

    .btn:hover {
      background: var(--surface-hover);
      border-color: var(--border-strong);
    }

    .btn:active {
      transform: translateY(1px);
    }

    .btn:disabled {
      opacity: 0.6;
      cursor: progress;
      transform: none;
    }

    .btn:focus-visible,
    .role-filter-pill:focus-visible,
    .agent-item:focus-visible,
    .sidebar-search:focus-visible,
    .clear-search-btn:focus-visible,
    .empty-action-btn:focus-visible {
      outline: 2px solid var(--focus);
      outline-offset: 1px;
    }

    .btn-primary {
      width: 100%;
      background: var(--blue);
      border-color: #3b82f6;
      color: var(--blue-text);
      font-weight: 600;
      padding: 8px 12px;
    }

    .btn-primary:hover {
      background: var(--blue-hover);
    }

    .refresh-spinner {
      display: none;
      width: 11px;
      height: 11px;
      flex-shrink: 0;
      border-radius: 50%;
      border: 2px solid currentColor;
      border-top-color: transparent;
      animation: sidebar-spin 0.7s linear infinite;
    }

    .btn.is-refreshing .refresh-spinner {
      display: inline-block;
    }

    @keyframes sidebar-spin {
      to { transform: rotate(360deg); }
    }

    .section-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-muted);
      padding-top: 2px;
    }

    .agent-list {
      display: flex;
      flex-direction: column;
      gap: 7px;
    }

    .filter-controls {
      display: flex;
      flex-direction: column;
      gap: 7px;
      /* Keep search/filter reachable while scrolling long agent lists. */
      position: sticky;
      top: 0;
      z-index: 2;
      padding: 6px 0;
      background: var(--bg);
    }

    .search-wrap {
      position: relative;
      display: flex;
      align-items: center;
    }

    .sidebar-search {
      width: 100%;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 7px;
      color: var(--text);
      font-family: inherit;
      font-size: 12px;
      padding: 6px 28px 6px 10px;
      outline: none;
      transition: border-color 0.12s ease;
    }

    .sidebar-search:focus {
      border-color: var(--blue-bright);
    }

    .clear-search-btn {
      position: absolute;
      right: 3px;
      display: none;
      align-items: center;
      justify-content: center;
      width: 22px;
      height: 22px;
      padding: 0;
      border: none;
      border-radius: 5px;
      background: transparent;
      color: var(--text-muted);
      font-family: inherit;
      font-size: 13px;
      line-height: 1;
      cursor: pointer;
    }

    .clear-search-btn:hover {
      color: var(--text);
      background: var(--surface-hover);
    }

    .search-wrap.has-query .clear-search-btn {
      display: inline-flex;
    }

    .sidebar-search::placeholder {
      color: var(--text-muted);
    }

    .role-filter-row {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 4px;
    }

    .role-filter-pill {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 6px;
      color: var(--text-muted);
      font-family: inherit;
      font-size: 10.5px;
      font-weight: 600;
      padding: 4px 4px;
      cursor: pointer;
      text-align: center;
      white-space: nowrap;
      overflow: hidden;
      min-width: 0;
      transition: background-color 0.12s ease, color 0.12s ease, border-color 0.12s ease;
    }

    .role-filter-pill:hover {
      color: var(--text);
      border-color: #3a4252;
    }

    .role-filter-pill.active {
      background: var(--blue-soft);
      border-color: rgba(59, 130, 246, 0.5);
      color: var(--blue-bright);
    }

    .role-filter-count {
      opacity: 0.75;
      font-weight: 500;
    }

    .agent-item {
      width: 100%;
      text-align: left;
      background: var(--panel);
      border: 1px solid var(--border);
      border-left-width: 3px;
      border-radius: 8px;
      padding: 9px 10px;
      color: inherit;
      font-family: inherit;
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 5px;
      transition: background-color 0.12s ease, border-color 0.12s ease, transform 0.1s ease;
    }

    .agent-item.role-card-orchestrator { border-left-color: var(--amber); }
    .agent-item.role-card-worker { border-left-color: var(--blue-bright); }
    .agent-item.role-card-auditor { border-left-color: var(--purple-text); }

    .agent-item:hover {
      background: var(--surface);
      border-color: var(--focus);
      transform: translateY(-1px);
    }

    .agent-item-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }

    .agent-name {
      font-size: 12.5px;
      font-weight: 600;
      color: var(--text);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .role-badge {
      flex-shrink: 0;
      font-size: 9.5px;
      font-weight: 700;
      letter-spacing: 0.04em;
      padding: 2px 6px;
      border-radius: 999px;
      border: 1px solid transparent;
    }

    .role-orchestrator {
      color: var(--amber-text);
      background: var(--amber-soft);
      border-color: rgba(245, 158, 11, 0.4);
    }

    .role-worker {
      color: var(--blue-bright);
      background: var(--blue-soft);
      border-color: rgba(59, 130, 246, 0.4);
    }

    .role-auditor {
      color: var(--purple-text);
      background: var(--purple-soft);
      border-color: rgba(168, 85, 247, 0.4);
    }

    .agent-item-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-size: 11px;
      color: var(--text-muted);
    }

    .agent-submeta {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .agent-description {
      color: var(--text-muted);
      font-size: 11px;
      overflow: hidden;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
    }

    .agent-model {
      flex-shrink: 0;
      max-width: 110px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--text-muted);
    }

    .warning-pill {
      flex-shrink: 0;
      color: var(--amber-text);
      background: var(--amber-soft);
      border: 1px solid rgba(245, 158, 11, 0.35);
      border-radius: 4px;
      padding: 1px 5px;
      font-size: 10.5px;
      font-weight: 600;
    }

    .empty-note {
      background: var(--panel);
      border: 1px dashed var(--border);
      border-radius: 7px;
      padding: 12px;
      color: var(--text-muted);
      font-size: 11.5px;
      text-align: center;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 8px;
    }

    .empty-action-btn {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 6px;
      color: var(--text);
      font-family: inherit;
      font-size: 11.5px;
      font-weight: 500;
      padding: 5px 10px;
      cursor: pointer;
    }

    .empty-action-btn:hover {
      background: var(--surface-hover);
      border-color: var(--border-strong);
    }

    .skeleton-card {
      border: 1px solid var(--border);
      border-left: 3px solid var(--border);
      border-radius: 8px;
      padding: 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .skeleton-line {
      height: 10px;
      border-radius: 4px;
      background: var(--surface-hover);
      animation: sidebar-pulse 1.2s ease-in-out infinite;
    }

    .skeleton-line.short {
      width: 55%;
    }

    @keyframes sidebar-pulse {
      0%, 100% { opacity: 0.45; }
      50% { opacity: 0.9; }
    }

    .updated-note {
      font-size: 10.5px;
      color: var(--text-muted);
      text-align: right;
      min-height: 14px;
    }

    @media (prefers-reduced-motion: reduce) {
      .btn,
      .role-filter-pill,
      .agent-item,
      .sidebar-search {
        transition: none;
      }

      .btn:active,
      .agent-item:hover {
        transform: none;
      }

      .refresh-spinner,
      .skeleton-line {
        animation: none;
      }
    }
  </style>
</head>
<body>
  <div class="sidebar-root" id="sidebar-root">
    <div class="summary-card">
      <div class="workspace-row">
        <span class="workspace-label">Workspace</span>
        <span class="workspace-name" id="ws-name">—</span>
      </div>
      <div class="metrics-grid">
        <div class="metric-box" title="Detected agents in this workspace">
          <span class="metric-value" id="count-agents">0</span>
          <span class="metric-label">Agents</span>
        </div>
        <div class="metric-box" title="Distinct skills referenced by agents">
          <span class="metric-value" id="count-skills">0</span>
          <span class="metric-label">Skills</span>
        </div>
        <div class="metric-box" title="Workspace and global MCP servers">
          <span class="metric-value" id="count-mcps">0</span>
          <span class="metric-label">MCPs</span>
        </div>
      </div>
    </div>

    <div class="actions-stack">
      <button type="button" class="btn btn-primary" id="btn-open-studio" title="Open Swarmcraft Studio">Open Swarmcraft Studio</button>
      <div class="shortcut-row">
        <button type="button" class="btn" id="btn-new-agent" title="Create a new agent">+ New Agent</button>
        <button type="button" class="btn" id="btn-refresh" title="Re-scan the workspace" aria-busy="false"><span class="refresh-spinner" aria-hidden="true"></span><span id="btn-refresh-label">Refresh</span></button>
      </div>
    </div>

    <div class="filter-controls">
      <div class="search-wrap" id="sidebar-search-wrap">
        <input type="text" class="sidebar-search" id="sidebar-search-input" autocomplete="off" spellcheck="false" placeholder="Search agents or skills..." aria-label="Search agents and skills" title="Filter by agent name, id, role, or skill (Esc clears)" />
        <button type="button" class="clear-search-btn" id="btn-clear-search" aria-label="Clear search" title="Clear search">&times;</button>
      </div>
      <div class="role-filter-row" id="role-filter-row" role="group" aria-label="Filter agents by role">
        <button type="button" class="role-filter-pill active" data-role-filter="all" aria-pressed="true" title="Show all agents">All</button>
        <button type="button" class="role-filter-pill" data-role-filter="orchestrator" aria-pressed="false" title="Orchestrators only" aria-label="Show orchestrator agents">Orch</button>
        <button type="button" class="role-filter-pill" data-role-filter="worker" aria-pressed="false" title="Workers only" aria-label="Show worker agents">Worker</button>
        <button type="button" class="role-filter-pill" data-role-filter="auditor" aria-pressed="false" title="Auditors only" aria-label="Show auditor agents">Auditor</button>
      </div>
    </div>

    <div class="section-header">
      <span>Detected Agents</span>
      <span id="agents-header-count" role="status" aria-live="polite">0</span>
    </div>

    <div class="agent-list" id="agent-list" aria-label="Detected agents">
      <div class="skeleton-card" aria-hidden="true"><div class="skeleton-line"></div><div class="skeleton-line short"></div></div>
      <div class="skeleton-card" aria-hidden="true"><div class="skeleton-line"></div><div class="skeleton-line short"></div></div>
      <span class="empty-note" role="status">Scanning workspace…</span>
    </div>

    <div class="updated-note" id="snapshot-updated" aria-live="off"></div>
  </div>

  <script nonce="${nonce}">
    (function () {
      'use strict';

      const vscode = typeof acquireVsCodeApi === 'function'
        ? acquireVsCodeApi()
        : { postMessage: function () {} };

      function escapeHtml(value) {
        return String(value == null ? '' : value)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function getRoleLabel(role) {
        if (role === 'orchestrator') return 'ORCHESTRATOR';
        if (role === 'auditor') return 'AUDITOR';
        return 'WORKER';
      }

      function getRoleClass(role) {
        if (role === 'orchestrator') return 'role-orchestrator';
        if (role === 'auditor') return 'role-auditor';
        return 'role-worker';
      }

      let latestSnapshot = null;
      let searchQuery = '';
      let activeRoleFilter = 'all';
      let refreshTimer = null;

      function formatUpdated(ts) {
        if (!ts || typeof ts !== 'number' || isNaN(ts)) return '';
        try {
          return 'Updated ' + new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        } catch (e) {
          return '';
        }
      }

      function setRefreshBusy(busy) {
        const refreshBtn = document.getElementById('btn-refresh');
        const refreshLabel = document.getElementById('btn-refresh-label');
        if (refreshBtn) {
          refreshBtn.disabled = !!busy;
          refreshBtn.setAttribute('aria-busy', busy ? 'true' : 'false');
          refreshBtn.classList.toggle('is-refreshing', !!busy);
        }
        if (refreshLabel) refreshLabel.textContent = busy ? 'Refreshing…' : 'Refresh';
        if (refreshTimer) {
          clearTimeout(refreshTimer);
          refreshTimer = null;
        }
        if (busy) {
          // Failsafe: if no snapshot arrives (e.g. scan failed), restore the button.
          refreshTimer = setTimeout(function () { setRefreshBusy(false); }, 3000);
        }
      }

      function clearSearch() {
        searchQuery = '';
        const inputEl = document.getElementById('sidebar-search-input');
        const wrapEl = document.getElementById('sidebar-search-wrap');
        if (inputEl) inputEl.value = '';
        if (wrapEl) wrapEl.classList.remove('has-query');
        if (latestSnapshot) renderSnapshot(latestSnapshot);
      }

      function clearFilters() {
        activeRoleFilter = 'all';
        document.querySelectorAll('.role-filter-pill').forEach(function (el) {
          const isAll = el.getAttribute('data-role-filter') === 'all';
          el.classList.toggle('active', isAll);
          el.setAttribute('aria-pressed', isAll ? 'true' : 'false');
        });
        clearSearch();
      }

      function getFilteredAgents(agents) {
        const q = searchQuery.trim().toLowerCase();
        return agents.filter(function (agent) {
          const role = agent.role || 'worker';
          if (activeRoleFilter !== 'all' && role !== activeRoleFilter) {
            return false;
          }
          if (!q) {
            return true;
          }
          const haystack = [
            agent.name || '',
            agent.id || '',
            role,
            agent.description || '',
            agent.model || ''
          ].concat((agent.skills || []).map(function (s) { return s.name || ''; })).join(' ').toLowerCase();
          return haystack.indexOf(q) !== -1;
        });
      }

      function renderSnapshot(snapshot) {
        latestSnapshot = snapshot;
        const wsNameEl = document.getElementById('ws-name');
        const agentsCountEl = document.getElementById('count-agents');
        const skillsCountEl = document.getElementById('count-skills');
        const mcpsCountEl = document.getElementById('count-mcps');
        const headerCountEl = document.getElementById('agents-header-count');
        const listEl = document.getElementById('agent-list');

        const agents = (snapshot && snapshot.agents) ? snapshot.agents : [];
        const usedSkillKeys = new Set();
        agents.forEach(function (a) {
          (a.skills || []).forEach(function (s) {
            const key = String(s.relativePath || s.name || '').trim();
            if (key) usedSkillKeys.add(key);
          });
        });
        const mcps = (snapshot && snapshot.allMcpServers) ? snapshot.allMcpServers : [];
        const globalMcps = (snapshot && snapshot.globalMcpServers) ? snapshot.globalMcpServers : [];
        const totalMcpCount = mcps.length + globalMcps.filter(function (g) {
          return !mcps.some(function (w) { return w.id === g.id; });
        }).length;

        const filteredAgents = getFilteredAgents(agents);

        if (wsNameEl) {
          wsNameEl.textContent = (snapshot && snapshot.workspaceName) ? snapshot.workspaceName : 'No Workspace';
          wsNameEl.title = (snapshot && snapshot.workspaceRoot) ? snapshot.workspaceRoot : '';
        }
        if (agentsCountEl) agentsCountEl.textContent = String(agents.length);
        if (skillsCountEl) skillsCountEl.textContent = String(usedSkillKeys.size);
        if (mcpsCountEl) mcpsCountEl.textContent = String(totalMcpCount);
        if (headerCountEl) {
          headerCountEl.textContent = filteredAgents.length === agents.length
            ? String(agents.length)
            : filteredAgents.length + ' / ' + agents.length;
        }

        const updatedEl = document.getElementById('snapshot-updated');
        if (updatedEl) updatedEl.textContent = formatUpdated(snapshot && snapshot.lastUpdated);

        document.querySelectorAll('.role-filter-pill').forEach(function (pill) {
          const pillRole = pill.getAttribute('data-role-filter') || 'all';
          const pillCount = pillRole === 'all'
            ? agents.length
            : agents.filter(function (a) { return (a.role || 'worker') === pillRole; }).length;
          pill.title = 'Show ' + (pillRole === 'all' ? 'all' : pillRole) + ' agents (' + pillCount + ')';
          let badge = pill.querySelector('.role-filter-count');
          if (!badge) {
            badge = document.createElement('span');
            badge.className = 'role-filter-count';
            pill.appendChild(document.createTextNode(' '));
            pill.appendChild(badge);
          }
          badge.textContent = pillCount > 0 ? String(pillCount) : '';
        });

        if (!listEl) return;

        if (agents.length === 0) {
          const message = (snapshot && !snapshot.workspaceRoot)
            ? 'Open a workspace folder to inspect Antigravity agents and skills.'
            : 'No agents detected. Click "+ New Agent" or open the Studio to create one.';
          listEl.innerHTML = '<div class="empty-note">' + escapeHtml(message) + '</div>';
          return;
        }

        if (filteredAgents.length === 0) {
          listEl.innerHTML = '<div class="empty-note" role="status"><span>No agents match your current filter.</span>'
            + '<button type="button" class="empty-action-btn" data-clear-filters="true">Clear search &amp; filters</button></div>';
          return;
        }

        listEl.innerHTML = filteredAgents.map(function (agent) {
          const role = agent.role || 'worker';
          const missingCount = agent.missingSkillsCount || 0;
          const skillCount = (agent.skills || []).length;
          const mcpCount = (agent.mcpServers || []).length;
          const metaParts = [
            agent.id + '.md',
            skillCount + (skillCount === 1 ? ' skill' : ' skills')
          ];
          if (mcpCount > 0) {
            metaParts.push(mcpCount + ' MCP');
          }

          const warningHtml = missingCount > 0
            ? '<span class="warning-pill" aria-label="' + escapeHtml(missingCount + ' missing skill file(s)') + '" title="' + escapeHtml(missingCount + ' missing skill file(s)') + '">⚠ ' + missingCount + '</span>'
            : '';

          const descriptionHtml = agent.description && String(agent.description).trim()
            ? '<div class="agent-description">' + escapeHtml(agent.description) + '</div>'
            : '';
          const modelHtml = agent.model && String(agent.model).trim()
            ? '<span class="agent-model" title="' + escapeHtml(agent.model) + '">' + escapeHtml(agent.model) + '</span>'
            : '';

          return [
            '<button type="button" class="agent-item role-card-' + escapeHtml(role) + '" data-agent-id="' + escapeHtml(agent.id) + '" aria-label="Open ' + escapeHtml(agent.name || agent.id) + ' in Studio" title="' + escapeHtml(agent.name || agent.id) + '">',
            '  <div class="agent-item-top">',
            '    <span class="agent-name">' + escapeHtml(agent.name || agent.id) + '</span>',
            '    <span class="role-badge ' + getRoleClass(role) + '">' + escapeHtml(getRoleLabel(role)) + '</span>',
            '  </div>',
            descriptionHtml,
            '  <div class="agent-item-meta">',
            '    <span class="agent-submeta">' + escapeHtml(metaParts.join(' • ')) + '</span>',
            (modelHtml && !warningHtml ? modelHtml : ''),
            warningHtml,
            '  </div>',
            '</button>'
          ].join('');
        }).join('');
      }

      const searchInputEl = document.getElementById('sidebar-search-input');
      const searchWrapEl = document.getElementById('sidebar-search-wrap');
      if (searchInputEl) {
        searchInputEl.addEventListener('input', function () {
          searchQuery = searchInputEl.value || '';
          if (searchWrapEl) searchWrapEl.classList.toggle('has-query', searchQuery.length > 0);
          if (latestSnapshot) renderSnapshot(latestSnapshot);
        });
        searchInputEl.addEventListener('keydown', function (evt) {
          if (evt.key === 'Escape' && searchInputEl.value) {
            evt.preventDefault();
            clearSearch();
          }
        });
      }

      document.getElementById('sidebar-root').addEventListener('click', function (evt) {
        const target = evt.target;
        if (!(target instanceof Element)) return;

        const clearFiltersBtn = target.closest('[data-clear-filters]');
        if (clearFiltersBtn) {
          clearFilters();
          return;
        }

        const filterPill = target.closest('[data-role-filter]');
        if (filterPill) {
          activeRoleFilter = filterPill.getAttribute('data-role-filter') || 'all';
          document.querySelectorAll('.role-filter-pill').forEach(function (el) {
            const isActive = el === filterPill;
            el.classList.toggle('active', isActive);
            el.setAttribute('aria-pressed', isActive ? 'true' : 'false');
          });
          if (latestSnapshot) renderSnapshot(latestSnapshot);
          return;
        }

        const agentBtn = target.closest('[data-agent-id]');
        if (agentBtn) {
          const agentId = agentBtn.getAttribute('data-agent-id');
          if (agentId) {
            vscode.postMessage({ type: 'openStudio', agentId: agentId });
          }
          return;
        }

        const btn = target.closest('button');
        if (!btn) return;

        if (btn.id === 'btn-open-studio') {
          vscode.postMessage({ type: 'openStudio' });
        } else if (btn.id === 'btn-new-agent') {
          vscode.postMessage({ type: 'createAgent' });
        } else if (btn.id === 'btn-clear-search') {
          clearSearch();
          if (searchInputEl) searchInputEl.focus();
        } else if (btn.id === 'btn-refresh') {
          setRefreshBusy(true);
          vscode.postMessage({ type: 'refresh' });
        }
      });

      window.addEventListener('message', function (event) {
        const msg = event.data;
        if (msg && msg.type === 'snapshot' && msg.payload) {
          renderSnapshot(msg.payload);
          setRefreshBusy(false);
        }
      });

      vscode.postMessage({ type: 'ready' });
    })();
  </script>
</body>
</html>`;
  }
}
