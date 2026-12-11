/* global acquireVsCodeApi, cytoscape, cytoscapeDagre */
(function () {
  'use strict';

  const vscode = typeof acquireVsCodeApi === 'function'
    ? acquireVsCodeApi()
    : { postMessage: function () {}, getState: function () { return {}; }, setState: function () {} };

  if (typeof cytoscape !== 'undefined' && typeof cytoscapeDagre !== 'undefined') {
    cytoscape.use(cytoscapeDagre);
  }

  const GROUP_COLORS = ['slate-blue', 'emerald', 'amber', 'purple', 'rose'];
  const MODEL_PRESETS = ['auto', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'deepseek-v4.1-flash', 'claude-sonnet'];
  const THINKING_LEVELS = [
    { value: 'auto', label: 'Auto' },
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'xhigh', label: 'Extra High' }
  ];

  const state = {
    snapshot: null,
    selectedAgentId: null,
    selectedEdgeId: null,
    selectedGroupId: null,
    editingGroupId: null,
    editingAgentNameId: null,
    editingAgentNameSource: null,
    hoveredEdgeId: null,
    hoveredNodeId: null,
    hoveredPortAgentId: null,
    isLoadingSnapshot: true,
    renderedAgentId: null,
    layout: 'TB',
    layoutInitialized: false,
    hasFittedOnce: false,
    layoutData: { version: 1, groups: [], nodePositions: {} },
    groupDrag: null,
    saveLayoutTimer: 0,
    isDirtyEditor: false,
    showCreateSkillBar: false,
    skillSearchQuery: '',
    skillMenuOpen: false,
    skillActiveIndex: 0,
    skillVisibleLimit: 60,
    connectMode: false,
    connectSourceId: null,
    portDrag: null,
    portOverlayRaf: 0,
    searchQuery: '',
    searchRoleFilter: 'all',
    searchMatchedIds: [],
    searchMatchIndex: 0,
    exportMenuOpen: false,
    shortcutsModalOpen: false,
    editingEdgeConditionId: null,
    contextMenuModelPos: null,
    aiPromptDraft: '',
    aiParentDraft: '__auto__',
    isAiGenerating: false,
    aiRulesPromptDraft: '',
    isAiGeneratingRules: false,
    isAiRefining: false,
    isTeamRefining: false,
    teamRefinePlan: null,
    teamRefineSelectedIds: {},
    teamRefineSelectedCompressionIds: {},
    teamRefineLastScope: {},
    teamRefineActiveCategory: 'ALL',
    isOptimizingSkills: false,
    skillOptimizationPlan: null,
    skillOptSelectedIds: {},
    lastGroupHeaderClick: { groupId: null, ts: 0 },
    pendingRefinement: null,
    peerDropPending: null,
    coworkerLoopsOpen: true,
    inspectorCollapsed: false,
    supervisorOverflowOpen: false,
    inspectorSections: {
      skills: true,
      worksWith: true,
      mcp: true,
      rules: true,
      code: true
    },
    addingFeedbackLoop: false,
    simulateTestFailure: false,
    customModelMode: false,
    modelMenuOpen: false,
    modelSubmenuId: null,
    mcpHealthResults: {},
    isTestingMcps: false,
    pulse: { activeAgents: [], activeEdges: [], activeFeedbackEdges: [], lastEvent: null },
    liveTrace: {
      enabled: true,
      events: [],
      nodeStates: {},
      activeEdges: {},
      lastEventTs: null,
      pausedBySimulator: false,
      stripCollapsed: false,
      settleTimers: {},
      livePillTimer: 0
    },
    simulatorOpen: false,
    simulatorPrompt: '',
    simulationResult: null,
    simulationRevealCount: 0,
    simulationTimer: 0,
    emptyAiPromptDraft: '',
    undoState: { canUndo: false, count: 0, nextLabel: '' },
    pendingSelectAgentId: null,
    lastTopologyKey: '',
    slugManuallyEdited: false,
    cy: null
  };

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function escapeXml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function slugify(value) {
    return String(value == null ? '' : value)
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  function truncateText(text, maxLen) {
    const str = String(text == null ? '' : text).trim();
    if (str.length <= maxLen) {
      return str;
    }
    return str.slice(0, Math.max(0, maxLen - 1)) + '…';
  }

  function pluralize(count, singular, plural) {
    return count + ' ' + (count === 1 ? singular : (plural || singular + 's'));
  }

  function normalizePath(p) {
    return String(p == null ? '' : p).replace(/\\/g, '/').replace(/^\.\//, '');
  }

  function getSelectedAgent() {
    if (!state.snapshot || !state.selectedAgentId) {
      return null;
    }
    return state.snapshot.agents.find(function (a) {
      return a.id === state.selectedAgentId;
    }) || null;
  }

  function getRoleConfig(role) {
    if (role === 'orchestrator') {
      return {
        label: 'ORCHESTRATOR',
        textColor: '#fbbf24',
        pillBg: 'rgba(245, 158, 11, 0.14)',
        pillBorder: 'rgba(245, 158, 11, 0.42)',
        pillWidth: 94
      };
    }
    if (role === 'auditor') {
      return {
        label: 'AUDITOR',
        textColor: '#c084fc',
        pillBg: 'rgba(168, 85, 247, 0.14)',
        pillBorder: 'rgba(168, 85, 247, 0.42)',
        pillWidth: 64
      };
    }
    return {
      label: 'WORKER',
      textColor: '#60a5fa',
      pillBg: 'rgba(59, 130, 246, 0.15)',
      pillBorder: 'rgba(59, 130, 246, 0.42)',
      pillWidth: 62
    };
  }

  function formatTokenBadge(tokenEstimate) {
    const total = tokenEstimate && typeof tokenEstimate.totalTokens === 'number'
      ? tokenEstimate.totalTokens
      : 0;
    if (total >= 1000) {
      return '~' + (total / 1000).toFixed(1) + 'k tok';
    }
    return '~' + total + ' tok';
  }

  function getTokenTierColors(tier) {
    if (tier === 'red') {
      return { text: '#f87171', bg: 'rgba(239, 68, 68, 0.16)', border: 'rgba(239, 68, 68, 0.45)' };
    }
    if (tier === 'amber') {
      return { text: '#fbbf24', bg: 'rgba(245, 158, 11, 0.16)', border: 'rgba(245, 158, 11, 0.45)' };
    }
    return { text: '#4ade80', bg: 'rgba(34, 197, 94, 0.14)', border: 'rgba(34, 197, 94, 0.4)' };
  }

  function getModelVendorIconSvg(vendor) {
    if (vendor === 'anthropic') {
      return '<svg class="ag-model-icon is-anthropic" viewBox="0 0 16 16" fill="currentColor"><path d="M8 1v14M1 8h14M3.05 3.05l9.9 9.9M12.95 3.05l-9.9 9.9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
    }
    if (vendor === 'gemini' || vendor === 'google') {
      return '<svg class="ag-model-icon is-gemini" viewBox="0 0 16 16" fill="currentColor"><path d="M8 1c.5 3.6 3.4 6.5 7 7-3.6.5-6.5 3.4-7 7-.5-3.6-3.4-6.5-7-7 3.6-.5 6.5-3.4 7-7z"/></svg>';
    }
    return '<svg class="ag-model-icon is-auto" viewBox="0 0 16 16" fill="currentColor"><path d="M8 2l1.4 4.6L14 8l-4.6 1.4L8 14l-1.4-4.6L2 8l4.6-1.4L8 2z"/></svg>';
  }

  function createModelEntry(rawId, overrides) {
    const id = String(rawId || '').trim();
    const lower = id.toLowerCase();
    const defaultName = id === 'auto'
      ? 'Auto'
      : id.replace(/[-_]+/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); });
    const defaultVendor = lower.indexOf('claude') !== -1
      ? 'anthropic'
      : (lower.indexOf('gemini') !== -1
          ? 'gemini'
          : (lower.indexOf('deepseek') !== -1 ? 'deepseek' : 'auto'));
    return {
      id: id,
      name: (overrides && overrides.name) || defaultName,
      vendor: (overrides && overrides.vendor) || defaultVendor,
      supportsThinking: true,
      thinkingLevels: ['auto', 'low', 'medium', 'high', 'xhigh'],
      source: (overrides && overrides.source) || 'preset'
    };
  }

  function getMergedAvailableModels(snap, agent) {
    const baseList = (snap && Array.isArray(snap.availableModels) && snap.availableModels.length > 0)
      ? snap.availableModels
      : MODEL_PRESETS.map(function (id) { return createModelEntry(id); });

    const result = [];
    const seen = Object.create(null);

    baseList.forEach(function (m) {
      if (!m || typeof m.id !== 'string') {
        return;
      }
      const trimmedId = m.id.trim();
      if (!trimmedId) {
        return;
      }
      const key = trimmedId.toLowerCase();
      if (!seen[key]) {
        seen[key] = true;
        result.push(m);
      }
    });

    const curModelId = (agent && typeof agent.model === 'string') ? agent.model.trim() : '';
    if (curModelId) {
      const curKey = curModelId.toLowerCase();
      if (!seen[curKey]) {
        seen[curKey] = true;
        result.push(createModelEntry(curModelId, {
          source: 'custom'
        }));
      }
    }

    return result;
  }

  function buildCardSvgContent(agent, isSelected, isConnectSource) {
    const isOrch = agent.role === 'orchestrator';
    const w = isOrch ? 240 : 230;
    const hasMissing = (agent.missingSkillsCount || 0) > 0;
    const isOrphan = Boolean(agent.isOrphan);
    const hasUnbounded = Boolean(agent.hasUnboundedLoop);
    const modelName = agent.model && agent.model !== 'auto' ? String(agent.model).trim() : '';
    const hasThirdRow = Boolean(modelName || hasMissing || hasUnbounded);
    const h = hasThirdRow ? (isOrch ? 108 : 104) : (isOrch ? 92 : 88);
    const roleCfg = getRoleConfig(agent.role);

    let borderColor = '#2e3542';
    let borderWidth = 1.25;
    let dashAttr = '';
    if (isConnectSource) {
      borderColor = '#22c55e';
      borderWidth = 2.2;
    } else if (isSelected) {
      borderColor = '#3b82f6';
      borderWidth = 2.2;
    } else if (isOrphan) {
      borderColor = '#f59e0b';
      borderWidth = 1.6;
      dashAttr = ' stroke-dasharray="5 3"';
    } else if (hasMissing) {
      borderColor = '#f59e0b';
      borderWidth = 1.5;
    }

    const accentBarColor = isOrch ? '#f59e0b' : (agent.role === 'auditor' ? '#a855f7' : '#3b82f6');
    const titleText = escapeXml(truncateText(agent.name || agent.id, isOrch ? 24 : 23));
    const titleWeight = isOrch ? '700' : '600';
    const titleSize = isOrch ? '13.5' : '13';
    const titleColor = isOrch ? '#ffffff' : '#f3f4f6';

    let footerParts = [];
    if (isOrch) {
      footerParts.push(pluralize(agent.subagentCount || 0, 'Subagent'));
      footerParts.push(pluralize((agent.skills || []).length, 'Skill'));
      if ((agent.mcpServers || []).length > 0) {
        footerParts.push(pluralize(agent.mcpServers.length, 'MCP'));
      }
    } else {
      footerParts.push(pluralize((agent.skills || []).length, 'Skill'));
      footerParts.push(pluralize((agent.mcpServers || []).length, 'MCP'));
    }
    const footerText = escapeXml(truncateText(footerParts.join(' · '), 34));

    const inset = borderWidth / 2;
    const rectW = w - borderWidth;
    const rectH = h - borderWidth;

    const titleY = 23;
    const row2Y = 32;
    const pillH = 17;
    const row2TextY = row2Y + 12;

    let cursorX = 14;
    const row2Markup = [];

    // Role pill
    const roleW = isOrch ? 88 : (agent.role === 'auditor' ? 60 : 58);
    row2Markup.push(
      '<rect x="' + cursorX + '" y="' + row2Y + '" width="' + roleW + '" height="' + pillH + '" rx="8.5" fill="' + roleCfg.pillBg + '" stroke="' + roleCfg.pillBorder + '" stroke-width="1"/>',
      '<text x="' + (cursorX + roleW / 2) + '" y="' + row2TextY + '" text-anchor="middle" font-size="9" font-weight="700" letter-spacing="0.4" fill="' + roleCfg.textColor + '">' + escapeXml(roleCfg.label) + '</text>'
    );
    cursorX += roleW + 5;

    // Context Weight (~X.Xk tok) pill
    const tokLabel = formatTokenBadge(agent.tokenEstimate);
    const tokTier = (agent.tokenEstimate && agent.tokenEstimate.tier) || 'green';
    const tokColors = getTokenTierColors(tokTier);
    const tokW = Math.max(54, Math.min(76, Math.ceil(tokLabel.length * 5.8 + 16)));
    row2Markup.push(
      '<rect x="' + cursorX + '" y="' + row2Y + '" width="' + tokW + '" height="' + pillH + '" rx="8.5" fill="' + tokColors.bg + '" stroke="' + tokColors.border + '" stroke-width="1"/>',
      '<text x="' + (cursorX + tokW / 2) + '" y="' + row2TextY + '" text-anchor="middle" font-size="9" font-weight="700" fill="' + tokColors.text + '">' + escapeXml(tokLabel) + '</text>'
    );
    cursorX += tokW + 5;

    // Orphan badge
    if (isOrphan && cursorX + 58 <= w - 10) {
      const unlinkedW = Math.min(64, w - 10 - cursorX);
      row2Markup.push(
        '<rect x="' + cursorX + '" y="' + row2Y + '" width="' + unlinkedW + '" height="' + pillH + '" rx="8.5" fill="rgba(245, 158, 11, 0.16)" stroke="rgba(245, 158, 11, 0.5)" stroke-width="1"/>',
        '<text x="' + (cursorX + unlinkedW / 2) + '" y="' + row2TextY + '" text-anchor="middle" font-size="8.8" font-weight="700" fill="#fbbf24">⚠ Unlinked</text>'
      );
    }

    // Row 3: Optional Model pill & Missing skill warning
    let row3Markup = '';
    if (hasThirdRow) {
      const row3Y = 54;
      let r3X = 14;
      if (modelName) {
        const shortModel = truncateText(modelName, hasMissing ? 14 : 23);
        const modW = Math.min(w - 28, Math.max(56, shortModel.length * 5.6 + 16));
        const modTextX = r3X + modW / 2;
        row3Markup +=
          '<rect x="' + r3X + '" y="' + row3Y + '" width="' + modW + '" height="16" rx="8" fill="rgba(148, 163, 184, 0.12)" stroke="rgba(148, 163, 184, 0.3)" stroke-width="1"/>' +
          '<text x="' + modTextX + '" y="' + (row3Y + 11) + '" text-anchor="middle" font-size="8.8" font-weight="600" fill="#cbd5e1">' + escapeXml(shortModel) + '</text>';
        r3X += modW + 6;
      }
      if (hasMissing) {
        const warnText = '⚠ ' + pluralize(agent.missingSkillsCount, 'missing');
        row3Markup += '<text x="' + r3X + '" y="' + (row3Y + 11.5) + '" font-size="10" font-weight="600" fill="#fbbf24">' + escapeXml(warnText) + '</text>';
        r3X += 70;
      }
      if (hasUnbounded) {
        row3Markup += '<text x="' + r3X + '" y="' + (row3Y + 11.5) + '" font-size="9.5" font-weight="700" fill="#fca5a5">⚠ Unbounded</text>';
      }
    }

    const footerY = h - 13;
    const gradId = 'cardBg_' + escapeXml(agent.id).replace(/[^a-zA-Z0-9_-]/g, '_');
    const clipId = 'cardClip_' + escapeXml(agent.id).replace(/[^a-zA-Z0-9_-]/g, '_');

    const innerMarkup =
      '<defs>' +
      '<linearGradient id="' + gradId + '" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="#1f242e"/>' +
      '<stop offset="100%" stop-color="#171b22"/>' +
      '</linearGradient>' +
      '<clipPath id="' + clipId + '"><rect x="' + inset + '" y="' + inset + '" width="' + rectW + '" height="' + rectH + '" rx="9.5"/></clipPath>' +
      '</defs>' +
      '<g font-family="-apple-system, BlinkMacSystemFont, \'Segoe UI\', Roboto, sans-serif">' +
      '<rect x="' + inset + '" y="' + inset + '" width="' + rectW + '" height="' + rectH + '" rx="9.5" fill="url(#' + gradId + ')" stroke="' + borderColor + '" stroke-width="' + borderWidth + '"' + dashAttr + '/>' +
      '<g clip-path="url(#' + clipId + ')">' +
      '<rect x="' + inset + '" y="' + inset + '" width="' + rectW + '" height="3" fill="' + accentBarColor + '" opacity="0.88"/>' +
      '<line x1="10" y1="' + (inset + 3.5) + '" x2="' + (w - 10) + '" y2="' + (inset + 3.5) + '" stroke="rgba(255,255,255,0.06)" stroke-width="1"/>' +
      '</g>' +
      '<text x="14" y="' + titleY + '" font-size="' + titleSize + '" font-weight="' + titleWeight + '" fill="' + titleColor + '">' + titleText + '</text>' +
      row2Markup.join('') +
      row3Markup +
      '<text x="14" y="' + footerY + '" font-size="10.5" font-weight="400" fill="#94a3b8">' + footerText + '</text>' +
      '</g>';

    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '">' +
      innerMarkup +
      '</svg>';

    return {
      width: w,
      height: h,
      innerMarkup: innerMarkup,
      svg: svg
    };
  }

  function buildNodeSvgDataUri(agent, isSelected, isConnectSource) {
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(buildCardSvgContent(agent, isSelected, isConnectSource).svg);
  }

  function renderShell() {
    const root = document.getElementById('app');
    if (!root) {
      return;
    }

    root.innerHTML = [
      '<header class="studio-header">',
      '  <div class="header-left">',
      '    <h1 class="studio-title">Swarmcraft Studio</h1>',
      '    <div class="telemetry-pills" id="telemetry-pills">',
      '      <span class="telemetry-pill">Workspace: <strong>—</strong></span>',
      '      <span class="telemetry-pill">Agents: <strong>0</strong></span>',
      '      <span class="telemetry-pill">Skills: <strong>0</strong></span>',
      '      <span class="telemetry-pill">Active MCPs: <strong>0</strong></span>',
      '    </div>',
      '  </div>',
      '  <div class="header-actions">',
      '    <div class="toolbar-group" role="group" aria-label="Topology actions">',
      '      <button type="button" class="btn-icon" id="btn-refresh" title="Refresh workspace" aria-label="Refresh workspace">',
      '        <svg class="svg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.35-3.6M13.5 2.5v2.75h-2.75"/></svg>',
      '      </button>',
      '    </div>',
      '    <span class="toolbar-divider" aria-hidden="true"></span>',
      '    <div class="toolbar-group" role="group" aria-label="Runtime and audit tools">',
      '      <button type="button" class="btn live-toggle-btn is-on" id="btn-toggle-live-viewer" aria-pressed="true" title="Live Execution Viewer is ON (click to turn off)"><span class="live-toolbar-dot"></span><span id="live-viewer-label">Live: On</span></button>',
      '      <button type="button" class="btn" id="btn-test-mcps" title="Check health of configured workspace and global MCP servers">Test MCPs</button>',
      '      <button type="button" class="btn" id="btn-guardrails-matrix" title="Open Permissions &amp; Guardrails Matrix">Guardrails</button>',
      '    </div>',
      '    <span class="toolbar-divider" aria-hidden="true"></span>',
      '    <div class="toolbar-group" role="group" aria-label="AI and export">',
      '      <button type="button" class="btn btn-ai-accent" id="btn-refine-team" title="Audit and refine the entire team topology, skills, MCPs, and prompts with Gemini">✨ Refine Team</button>',
      '      <div class="header-dropdown" id="export-dropdown">',
      '        <button type="button" class="btn" id="btn-export-menu" aria-haspopup="true" aria-expanded="false" title="Export topology as PNG, SVG, or Mermaid">Export ▾</button>',
      '        <div class="header-dropdown-menu hidden" id="export-dropdown-menu" role="menu">',
      '          <button type="button" class="header-dropdown-item" data-export-format="png" role="menuitem"><span>Export PNG</span><span>.png</span></button>',
      '          <button type="button" class="header-dropdown-item" data-export-format="svg" role="menuitem"><span>Export SVG Vector</span><span>.svg</span></button>',
      '          <button type="button" class="header-dropdown-item" data-export-format="mermaid" role="menuitem"><span>Export Mermaid</span><span>.mmd</span></button>',
      '        </div>',
      '      </div>',
      '      <button type="button" class="btn-icon" id="btn-shortcuts" title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts">?</button>',
      '    </div>',
      '  </div>',
      '</header>',
      '<main class="studio-main">',
      '  <section class="canvas-pane" id="canvas-pane" tabindex="-1">',
      '    <div id="group-frames-layer" class="group-frames-layer"></div>',
      '    <div id="cy"></div>',
      '    <div id="group-frames-chrome" class="group-frames-chrome"></div>',
      '    <svg id="port-overlay" class="port-overlay" xmlns="http://www.w3.org/2000/svg"></svg>',
      '    <div id="edge-labels-layer" class="edge-labels-layer"></div>',
      '    <div class="canvas-loading-overlay' + (state.isLoadingSnapshot ? '' : ' hidden') + '" id="canvas-loading-overlay" role="status">',
      '      <div class="boot-spinner" aria-hidden="true"></div>',
      '      <span>Scanning workspace topology…</span>',
      '    </div>',
      '    <div class="canvas-search-bar hidden" id="canvas-search-bar">',
      '      <input type="text" id="canvas-search-input" class="canvas-search-input" placeholder="Search name, skill, model..." aria-label="Search agents on canvas" />',
      '      <kbd class="search-kbd-hint" aria-hidden="true">/</kbd>',
      '      <select id="canvas-search-role" class="canvas-search-role" aria-label="Filter by role">',
      '        <option value="all">All Roles</option>',
      '        <option value="orchestrator">Orchestrator</option>',
      '        <option value="worker">Worker</option>',
      '        <option value="auditor">Auditor</option>',
      '        <option value="orphan">Unlinked</option>',
      '      </select>',
      '      <span class="canvas-search-count" id="canvas-search-count"></span>',
      '      <button type="button" class="btn-icon" id="btn-search-prev" title="Previous match" aria-label="Previous search match">↑</button>',
      '      <button type="button" class="btn-icon" id="btn-search-next" title="Next match" aria-label="Next search match">↓</button>',
      '      <button type="button" class="btn-icon" id="btn-search-clear" title="Clear filter" aria-label="Clear search filter">✕</button>',
      '    </div>',
      '    <div class="node-tooltip hidden" id="node-tooltip"></div>',
      '    <div class="edge-condition-popover hidden" id="edge-condition-popover"></div>',
      '    <div class="peer-drop-popover hidden" id="peer-drop-popover"></div>',
      '    <div class="canvas-context-menu hidden" id="canvas-context-menu"></div>',
      '    <div class="live-trace-strip hidden" id="live-trace-strip"></div>',
      '    <div class="simulator-drawer hidden" id="simulator-drawer"></div>',
      '    <div class="canvas-wire-bar" id="canvas-wire-bar"></div>',
      '    <div class="canvas-controls-bar" id="canvas-controls-bar" role="toolbar" aria-label="Canvas zoom and layout controls">',
      '      <button type="button" class="canvas-ctrl-btn" id="btn-zoom-out" title="Zoom out" aria-label="Zoom out">−</button>',
      '      <button type="button" class="canvas-ctrl-btn canvas-zoom-pct" id="btn-zoom-reset" title="Reset zoom to 100%" aria-label="Reset zoom to 100%">100%</button>',
      '      <button type="button" class="canvas-ctrl-btn" id="btn-zoom-in" title="Zoom in" aria-label="Zoom in">+</button>',
      '      <span class="canvas-ctrl-sep" aria-hidden="true"></span>',
      '      <button type="button" class="canvas-ctrl-btn" id="btn-fit-view" title="Fit topology to view (F)" aria-label="Fit topology to view">',
      '        <svg class="svg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2.5 5.5v-3h3M10.5 2.5h3v3M13.5 10.5v3h-3M5.5 13.5h-3v-3"/></svg>',
      '      </button>',
      '      <button type="button" class="canvas-ctrl-btn" id="btn-toggle-layout" title="Switch layout direction (Top-Bottom / Left-Right)" aria-label="Toggle layout direction">',
      '        <span id="layout-dir-label">TB</span>',
      '      </button>',
      '    </div>',
      '    <div class="canvas-empty-state hidden" id="empty-state">',
      '      <div class="empty-card empty-card-wide">',
      '        <div class="empty-card-header">',
      '          <div class="empty-icon-wrap">',
      '            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><rect x="9" y="3" width="6" height="4" rx="1"/><rect x="3" y="17" width="6" height="4" rx="1"/><rect x="15" y="17" width="6" height="4" rx="1"/><path d="M12 7v5M6 17v-5h12v5"/></svg>',
      '          </div>',
      '          <div>',
      '            <h2>No Agents Detected in Workspace</h2>',
      '            <p>Launch a proven multi-agent topology in one click, generate your first agent with AI, or import an existing folder.</p>',
      '          </div>',
      '        </div>',
      '        <div class="empty-section-label">1. Starter Templates</div>',
      '        <div class="starter-grid">',
      '          <button type="button" class="starter-card" data-template-id="maker-checker">',
      '            <span class="starter-card-title">Maker-Checker</span>',
      '            <span class="starter-card-desc">Planner Orchestrator delegates implementation to a Coder and verifies every change with a QA Auditor.</span>',
      '            <span class="starter-card-tag">3 agents · 2 skills</span>',
      '          </button>',
      '          <button type="button" class="starter-card" data-template-id="departmental-swarm">',
      '            <span class="starter-card-title">Departmental Swarm</span>',
      '            <span class="starter-card-desc">Lead Orchestrator supervising pre-grouped Engineering and Review teams with conditional security escalation.</span>',
      '            <span class="starter-card-tag">5 agents · 2 Group Frames</span>',
      '          </button>',
      '          <button type="button" class="starter-card" data-template-id="fullstack-team">',
      '            <span class="starter-card-title">Full-Stack Feature Team</span>',
      '            <span class="starter-card-desc">Tech Lead routing frontend React and backend API tasks plus Code Reviewer verification.</span>',
      '            <span class="starter-card-tag">4 agents · Full-Stack</span>',
      '          </button>',
      '        </div>',
      '        <div class="empty-section-label">2. Generate First Agent with AI</div>',
      '        <form class="empty-prompt-form" id="empty-ai-form">',
      '          <textarea class="empty-prompt-textarea" id="empty-ai-prompt" placeholder="Describe the agent you want to scaffold in .antigravity/agents/ (e.g., Create an Orchestrator that coordinates UI and API tasks)..."></textarea>',
      '          <div class="empty-bottom-actions">',
      '            <div class="action-row">',
      '              <button type="submit" class="btn btn-primary" id="btn-empty-ai-generate">✨ Generate First Agent</button>',
      '              <button type="button" class="btn" id="btn-empty-create">+ Manual Blank Agent</button>',
      '            </div>',
      '            <div class="action-row">',
      '              <button type="button" class="btn" id="btn-empty-import">Import Agents Folder...</button>',
      '              <button type="button" class="btn" id="btn-empty-rules">Open rules.md</button>',
      '              <button type="button" class="btn" id="btn-empty-refresh">Refresh</button>',
      '            </div>',
      '          </div>',
      '        </form>',
      '      </div>',
      '    </div>',
      '  </section>',
      '  <aside class="inspector-drawer" id="inspector-drawer">',
      '    <div class="inspector-resize-handle" id="inspector-resize-handle" title="Drag to resize Agent Details panel" aria-label="Resize Agent Details panel"></div>',
      '    <div class="inspector-collapse-bar">',
      '      <span class="inspector-collapse-label">Agent Details</span>',
      '      <button type="button" class="btn-icon" id="btn-toggle-inspector" title="Minimize Details Panel" aria-label="Minimize Details Panel">▸</button>',
      '    </div>',
      '    <div id="inspector-dynamic"></div>',
      '    <div class="inspector-subsection hidden" id="inspector-code-section">',
      '      <button type="button" class="inspector-subsection-toggle" id="btn-toggle-code-section" aria-expanded="true">',
      '        <span><span id="code-section-chevron">▾</span> Code File (.md)</span>',
      '        <span class="dirty-badge hidden" id="dirty-badge">Unsaved changes</span>',
      '      </button>',
      '      <div class="inspector-subsection-body" id="inspector-code-body">',
      '        <textarea id="agent-code-editor" class="agent-code-editor" spellcheck="false" aria-label="Agent Markdown Code Editor"></textarea>',
      '        <button type="button" class="btn-save-code" id="btn-save-agent-code">Save Agent Code (Ctrl+S)</button>',
      '      </div>',
      '    </div>',
      '  </aside>',
      '</main>',
      '<div id="ag-model-menu-portal"></div>',
      '<div class="modal-backdrop hidden" id="new-agent-modal" role="dialog" aria-modal="true" aria-labelledby="new-agent-modal-title">',
      '  <div class="modal-card">',
      '    <div class="modal-header">',
      '      <h3 id="new-agent-modal-title">Create New Agent</h3>',
      '      <button type="button" class="btn-icon" id="btn-close-modal" aria-label="Close modal">✕</button>',
      '    </div>',
      '    <form id="new-agent-form">',
      '      <div class="modal-body">',
      '        <div class="form-field">',
      '          <label for="new-agent-name">Agent Name</label>',
      '          <input type="text" id="new-agent-name" class="studio-input" placeholder="e.g. Auth Guard Agent" required />',
      '        </div>',
      '        <div class="form-field">',
      '          <label for="new-agent-id">Agent ID Slug (filename stem)</label>',
      '          <input type="text" id="new-agent-id" class="studio-input" placeholder="e.g. auth-guard" required />',
      '        </div>',
      '        <div class="form-field">',
      '          <label for="new-agent-role">Role</label>',
      '          <select id="new-agent-role" class="studio-select">',
      '            <option value="worker">Worker</option>',
      '            <option value="orchestrator">Orchestrator</option>',
      '            <option value="auditor">Auditor</option>',
      '          </select>',
      '        </div>',
      '        <div class="form-field">',
      '          <label for="new-agent-parent">Parent / Supervisor</label>',
      '          <select id="new-agent-parent" class="studio-select">',
      '            <option value="">(None - Root)</option>',
      '          </select>',
      '        </div>',
      '        <div class="form-error hidden" id="new-agent-error"></div>',
      '      </div>',
      '      <div class="modal-footer">',
      '        <button type="button" class="btn" id="btn-cancel-modal">Cancel</button>',
      '        <button type="submit" class="btn btn-primary" id="btn-submit-new-agent">Create Agent</button>',
      '      </div>',
      '    </form>',
      '  </div>',
      '</div>',
      '<div class="modal-backdrop hidden" id="mermaid-modal" role="dialog" aria-modal="true" aria-labelledby="mermaid-modal-title">',
      '  <div class="modal-card modal-card-wide">',
      '    <div class="modal-header">',
      '      <h3 id="mermaid-modal-title">Export Mermaid Diagram</h3>',
      '      <button type="button" class="btn-icon" id="btn-close-mermaid-modal" aria-label="Close Mermaid modal">✕</button>',
      '    </div>',
      '    <div class="modal-body">',
      '      <textarea id="mermaid-output-text" class="mermaid-preview-box" readonly></textarea>',
      '    </div>',
      '    <div class="modal-footer">',
      '      <button type="button" class="btn" id="btn-copy-mermaid">Copy to Clipboard</button>',
      '      <button type="button" class="btn btn-primary" id="btn-save-mermaid">Save .mmd File</button>',
      '    </div>',
      '  </div>',
      '</div>',
      '<div class="modal-backdrop hidden" id="shortcuts-modal" role="dialog" aria-modal="true" aria-labelledby="shortcuts-modal-title">',
      '  <div class="modal-card modal-card-wide">',
      '    <div class="modal-header">',
      '      <h3 id="shortcuts-modal-title">Keyboard Shortcuts &amp; Edge Legend</h3>',
      '      <button type="button" class="btn-icon" id="btn-close-shortcuts-modal" aria-label="Close shortcuts">✕</button>',
      '    </div>',
      '    <div class="modal-body">',
      '      <div class="shortcuts-grid">',
      '        <div class="shortcut-item"><span>Traverse parent / child / sibling</span><kbd class="shortcut-kbd">Arrow Keys</kbd></div>',
      '        <div class="shortcut-item"><span>Focus Agent Code editor</span><kbd class="shortcut-kbd">Enter</kbd></div>',
      '        <div class="shortcut-item"><span>Toggle Connect Agents mode</span><kbd class="shortcut-kbd">Space</kbd></div>',
      '        <div class="shortcut-item"><span>New Agent modal</span><kbd class="shortcut-kbd">N</kbd></div>',
      '        <div class="shortcut-item"><span>Fit topology view</span><kbd class="shortcut-kbd">F</kbd></div>',
      '        <div class="shortcut-item"><span>Focus canvas search</span><kbd class="shortcut-kbd">/</kbd></div>',
      '        <div class="shortcut-item"><span>Delete agent / disconnect edge / delete group</span><kbd class="shortcut-kbd">Del / Backspace</kbd></div>',
      '        <div class="shortcut-item"><span>Undo last step (up to 3 steps)</span><kbd class="shortcut-kbd">Ctrl/Cmd + Z</kbd></div>',
      '        <div class="shortcut-item"><span>Save Agent Code</span><kbd class="shortcut-kbd">Ctrl/Cmd + S</kbd></div>',
      '        <div class="shortcut-item"><span>Toggle shortcut &amp; legend overlay</span><kbd class="shortcut-kbd">?</kbd></div>',
      '        <div class="shortcut-item"><span>Cancel wiring / close overlay</span><kbd class="shortcut-kbd">Esc</kbd></div>',
      '      </div>',
      '      <div class="edge-legend-section">',
      '        <h4 class="edge-legend-title">Canonical Edge Relationships (7 Types)</h4>',
      '        <div class="edge-legend-grid">',
      '          <div class="edge-legend-item"><span class="edge-swatch swatch-delegation"></span><div><strong>Hierarchy Delegation</strong> (<code>delegates_to</code> / <code>supervised_by</code>) — Solid gray top-down task authority.</div></div>',
      '          <div class="edge-legend-item"><span class="edge-swatch swatch-coworker"></span><div><strong>Peer Co-Worker Sync</strong> (<code>collaborates_with</code>) — Double-headed dashed teal horizontal peer alignment.</div></div>',
      '          <div class="edge-legend-item"><span class="edge-swatch swatch-handoff"></span><div><strong>Pipeline Stage Handoff</strong> (<code>code_context_ready</code>, <code>requirements_ready</code>, <code>decision_ready</code>, <code>plan_ready</code>) — Dashed amber forward artifact handoff.</div></div>',
      '          <div class="edge-legend-item"><span class="edge-swatch swatch-qa-submit"></span><div><strong>Submit Work to QA</strong> (<code>implementation_ready</code>) — Dashed blue Worker → Auditor verification handoff.</div></div>',
      '          <div class="edge-legend-item"><span class="edge-swatch swatch-qa-passed"></span><div><strong>QA Sign-Off / Delivery</strong> (<code>audit_passed</code>) — Dashed green Auditor → Release/Docs sign-off.</div></div>',
      '          <div class="edge-legend-item"><span class="edge-swatch swatch-fix-loop"></span><div><strong>Bounded Fix Loop</strong> (<code>test_fail</code> / <code>review_reject</code>) — Dashed rose with <code>max_retries</code> (bright red if unbounded).</div></div>',
      '          <div class="edge-legend-item"><span class="edge-swatch swatch-escalation"></span><div><strong>Max-Retries Escalation</strong> (<code>max_retries_exceeded</code>) — Dashed purple upward escalation to supervisor.</div></div>',
      '        </div>',
      '      </div>',
      '    </div>',
      '  </div>',
      '</div>',
      '<div class="modal-backdrop hidden" id="guardrails-modal" role="dialog" aria-modal="true" aria-labelledby="guardrails-modal-title">',
      '  <div class="modal-card modal-card-xl">',
      '    <div class="modal-header">',
      '      <h3 id="guardrails-modal-title">Global Permissions &amp; Guardrails Matrix</h3>',
      '      <button type="button" class="btn-icon" id="btn-close-guardrails-modal" aria-label="Close Guardrails Matrix">✕</button>',
      '    </div>',
      '    <div class="modal-body" id="guardrails-modal-body"></div>',
      '  </div>',
      '</div>',
      '<div class="modal-backdrop hidden" id="team-refine-scope-modal" role="dialog" aria-modal="true" aria-labelledby="team-refine-scope-title">',
      '  <div class="modal-card">',
      '    <div class="modal-header">',
      '      <h3 id="team-refine-scope-title">Refine Team Scope</h3>',
      '      <button type="button" class="btn-icon" id="btn-close-team-scope-modal" aria-label="Close Refine Team Scope">✕</button>',
      '    </div>',
      '    <div class="modal-body" id="team-refine-scope-body"></div>',
      '  </div>',
      '</div>',
      '<div class="modal-backdrop hidden" id="team-refine-modal" role="dialog" aria-modal="true" aria-labelledby="team-refine-modal-title">',
      '  <div class="modal-card modal-card-xl">',
      '    <div class="modal-header">',
      '      <h3 id="team-refine-modal-title">Team Refinement Review</h3>',
      '      <button type="button" class="btn-icon" id="btn-close-team-refine-modal" aria-label="Close Team Refinement Review">✕</button>',
      '    </div>',
      '    <div class="modal-body" id="team-refine-modal-body"></div>',
      '  </div>',
      '</div>',
      '<div class="modal-backdrop hidden" id="skill-optimizer-modal" role="dialog" aria-modal="true" aria-labelledby="skill-optimizer-modal-title">',
      '  <div class="modal-card modal-card-xl">',
      '    <div class="modal-header">',
      '      <h3 id="skill-optimizer-modal-title">Auto-Search &amp; Compare Best Skills</h3>',
      '      <button type="button" class="btn-icon" id="btn-close-skill-opt-modal" aria-label="Close Skill Optimizer">✕</button>',
      '    </div>',
      '    <div class="modal-body" id="skill-optimizer-modal-body"></div>',
      '  </div>',
      '</div>',
      '<div class="toast-container" id="toast-container" aria-live="polite"></div>'
    ].join('\n');
  }

  function initCytoscape() {
    const container = document.getElementById('cy');
    if (!container || typeof cytoscape === 'undefined') {
      return;
    }

    state.cy = cytoscape({
      container: container,
      elements: [],
      minZoom: 0.25,
      maxZoom: 2.2,
      wheelSensitivity: 0.2,
      boxSelectionEnabled: false,
      autounselectify: true,
      style: [
        {
          selector: 'node',
          style: {
            'shape': 'round-rectangle',
            'width': 'data(width)',
            'height': 'data(height)',
            'background-color': '#1c2026',
            'background-opacity': 1,
            'background-image': 'data(svg)',
            'background-fit': 'contain',
            'background-clip': 'none',
            'border-width': 0,
            'label': '',
            'underlay-shape': 'round-rectangle',
            'underlay-color': '#3b82f6',
            'underlay-padding': 0,
            'underlay-opacity': 0
          }
        },
        {
          selector: 'node[?hasMissing]',
          style: {
            'underlay-color': '#f59e0b',
            'underlay-padding': 0,
            'underlay-opacity': 0
          }
        },
        {
          selector: 'node[role = "orchestrator"]',
          style: {
            'underlay-color': '#f59e0b',
            'underlay-padding': 0,
            'underlay-opacity': 0
          }
        },
        {
          selector: 'node[?selected]',
          style: {
            'underlay-color': '#3b82f6',
            'underlay-padding': 4,
            'underlay-opacity': 0.22
          }
        },
        {
          selector: 'node[?connectSource]',
          style: {
            'underlay-color': '#22c55e',
            'underlay-padding': 5,
            'underlay-opacity': 0.28
          }
        },
        {
          selector: 'node[?searchMatch]',
          style: {
            'underlay-color': '#38bdf8',
            'underlay-padding': 5,
            'underlay-opacity': 0.34
          }
        },
        {
          selector: 'node[?dimmed]',
          style: {
            'opacity': 0.22
          }
        },
        {
          selector: 'edge',
          style: {
            'curve-style': 'bezier',
            'control-point-step-size': 48,
            'width': 2.2,
            'line-color': '#64748b',
            'target-arrow-color': '#64748b',
            'target-arrow-shape': 'triangle',
            'arrow-scale': 0.95,
            'overlay-padding': 7,
            'overlay-opacity': 0
          }
        },
        {
          selector: 'edge.edge-hovered',
          style: {
            'width': 3.2,
            'underlay-color': '#cbd5e1',
            'underlay-padding': 3,
            'underlay-opacity': 0.18
          }
        },
        {
          selector: 'edge[?active]',
          style: {
            'line-color': '#3b82f6',
            'target-arrow-color': '#3b82f6',
            'width': 3,
            'underlay-color': '#3b82f6',
            'underlay-padding': 2.5,
            'underlay-opacity': 0.2
          }
        },
        {
          selector: 'edge[edgeKind = "coworker"]',
          style: {
            'curve-style': 'unbundled-bezier',
            'control-point-distances': [26],
            'control-point-weights': [0.5],
            'line-style': 'dashed',
            'line-dash-pattern': [6, 4],
            'line-color': '#14b8a6',
            'target-arrow-shape': 'triangle',
            'source-arrow-shape': 'triangle',
            'target-arrow-color': '#14b8a6',
            'source-arrow-color': '#14b8a6',
            'arrow-scale': 0.8,
            'width': 2.2,
            'overlay-padding': 7,
            'overlay-opacity': 0
          }
        },
        {
          selector: 'edge[edgeKind = "feedback"]',
          style: {
            'curve-style': 'unbundled-bezier',
            'control-point-distances': 'data(curveDistance)',
            'control-point-weights': [0.5],
            'line-style': 'dashed',
            'line-dash-pattern': [7, 4],
            'line-color': '#f59e0b',
            'target-arrow-color': '#f59e0b',
            'target-arrow-shape': 'triangle',
            'arrow-scale': 0.95,
            'width': 2.3,
            'overlay-padding': 7,
            'overlay-opacity': 0
          }
        },
        {
          selector: 'edge[edgeStyle = "stage_handoff"]',
          style: {
            'line-color': '#f59e0b',
            'target-arrow-color': '#f59e0b',
            'width': 2.3
          }
        },
        {
          selector: 'edge[edgeStyle = "qa_submit"]',
          style: {
            'line-color': '#3b82f6',
            'target-arrow-color': '#3b82f6',
            'width': 2.3
          }
        },
        {
          selector: 'edge[edgeStyle = "qa_passed"]',
          style: {
            'line-color': '#22c55e',
            'target-arrow-color': '#22c55e',
            'width': 2.3
          }
        },
        {
          selector: 'edge[edgeStyle = "fix_loop"]',
          style: {
            'line-color': '#f43f5e',
            'target-arrow-color': '#f43f5e',
            'width': 2.3
          }
        },
        {
          selector: 'edge[edgeStyle = "fix_loop_unbounded"]',
          style: {
            'line-color': '#ef4444',
            'target-arrow-color': '#ef4444',
            'width': 2.8
          }
        },
        {
          selector: 'edge[edgeStyle = "escalation"]',
          style: {
            'line-color': '#a855f7',
            'target-arrow-color': '#a855f7',
            'width': 2.4
          }
        },
        {
          selector: 'edge[?edgeSelected]',
          style: {
            'line-color': '#f59e0b',
            'target-arrow-color': '#f59e0b',
            'width': 3.2
          }
        },
        {
          selector: 'edge[?dimmed]',
          style: {
            'opacity': 0.14
          }
        }
      ]
    });

    state.cy.on('tap', 'node', function (evt) {
      closeFloatingMenus();
      const nodeId = evt.target.id();
      state.selectedEdgeId = null;
      state.selectedGroupId = null;
      if (state.connectMode) {
        if (!state.connectSourceId) {
          state.connectSourceId = nodeId;
          updateGraph(false);
          updateCanvasWireBar();
        } else if (state.connectSourceId === nodeId) {
          state.connectSourceId = null;
          updateGraph(false);
          updateCanvasWireBar();
        } else {
          const sourceId = state.connectSourceId;
          state.connectSourceId = null;
          const srcNode = state.cy.getElementById(sourceId);
          const dstNode = evt.target;
          const p1 = srcNode && srcNode.length > 0 ? srcNode.renderedPosition() : { x: 240, y: 180 };
          const p2 = dstNode ? dstNode.renderedPosition() : { x: 340, y: 240 };
          updateGraph(false);
          updateCanvasWireBar();
          openPeerDropPopover(sourceId, nodeId, (p1.x + p2.x) / 2, (p1.y + p2.y) / 2);
        }
        return;
      }
      selectAgent(nodeId);
    });

    state.cy.on('dbltap', 'node', function (evt) {
      if (state.connectMode) {
        return;
      }
      const nodeId = evt.target.id();
      if (nodeId) {
        openCanvasAgentRename(nodeId);
      }
    });

    state.cy.on('grab', 'node', function (evt) {
      closeFloatingMenus();
      if (state.connectMode) {
        return;
      }
      const nodeId = evt.target.id();
      state.selectedEdgeId = null;
      state.selectedGroupId = null;
      if (state.selectedAgentId !== nodeId) {
        selectAgent(nodeId);
      } else {
        updateCanvasWireBar();
      }
    });

    state.cy.on('dragfree', 'node', function () {
      captureNodePositionsFromCy();
      scheduleSaveLayout();
    });

    state.cy.on('mouseover', 'node', function (evt) {
      state.hoveredNodeId = evt.target.id();
      showNodeTooltip(evt.target);
      schedulePortOverlaySync();
    });

    state.cy.on('mouseout', 'node', function (evt) {
      if (state.hoveredNodeId === evt.target.id()) {
        state.hoveredNodeId = null;
        hideNodeTooltip();
        schedulePortOverlaySync();
      }
    });

    state.cy.on('tap', 'edge', function (evt) {
      closeFloatingMenus();
      const edgeId = evt.target.id();
      state.selectedGroupId = null;
      state.selectedEdgeId = state.selectedEdgeId === edgeId ? null : edgeId;
      updateGraph(false);
      updateCanvasWireBar();
      syncGroupFrames();
    });

    state.cy.on('mouseover', 'edge', function (evt) {
      state.hoveredEdgeId = evt.target.id();
      evt.target.addClass('edge-hovered');
      schedulePortOverlaySync();
    });

    state.cy.on('mouseout', 'edge', function (evt) {
      evt.target.removeClass('edge-hovered');
      if (state.hoveredEdgeId === evt.target.id()) {
        state.hoveredEdgeId = null;
        schedulePortOverlaySync();
      }
    });

    state.cy.on('render pan zoom resize position', function () {
      if (state.hoveredNodeId && state.cy) {
        const hoveredEl = state.cy.getElementById(state.hoveredNodeId);
        if (hoveredEl && hoveredEl.length > 0) {
          showNodeTooltip(hoveredEl);
        }
      }
      schedulePortOverlaySync();
    });

    state.cy.on('zoom', function () {
      updateCanvasControls();
    });

    state.cy.on('tap', function (evt) {
      if (evt.target === state.cy) {
        closeFloatingMenus();
        state.selectedEdgeId = null;
        state.selectedGroupId = null;
        if (state.connectMode && state.connectSourceId) {
          state.connectSourceId = null;
          updateGraph(false);
          updateCanvasWireBar();
          syncGroupFrames();
          return;
        }
        selectAgent(null);
        syncGroupFrames();
      }
    });

    state.cy.on('cxttap', function (evt) {
      if (evt.target !== state.cy) {
        return;
      }
      const origEvt = evt.originalEvent;
      if (!origEvt) {
        return;
      }
      openCanvasContextMenu(origEvt.clientX, origEvt.clientY, evt.position);
    });
  }

  function runGraphLayout(shouldFit) {
    if (!state.cy || state.cy.nodes().length === 0) {
      return;
    }

    const layoutName = typeof cytoscapeDagre !== 'undefined' ? 'dagre' : 'breadthfirst';

    const layoutOptions = layoutName === 'dagre'
      ? {
          name: 'dagre',
          rankDir: state.layout,
          nodeSep: 42,
          rankSep: 72,
          edgeSep: 20,
          padding: 36,
          animate: false,
          fit: shouldFit !== false
        }
      : {
          name: 'breadthfirst',
          directed: true,
          padding: 36,
          spacingFactor: 1.25,
          fit: shouldFit !== false
        };

    // Exclude horizontal coworker & feedback edges so Dagre computes pure vertical hierarchy ranks
    const hierarchyEdges = state.cy.edges().filter(function (e) {
      const kind = e.data('edgeKind');
      return !kind || kind === 'delegation';
    });
    const hierarchyEles = state.cy.nodes().union(hierarchyEdges);

    hierarchyEles.layout(layoutOptions).run();
    if (shouldFit !== false) {
      fitGraphView();
    }
    syncGroupFrames();
    schedulePortOverlaySync();
  }

  function fitGraphView() {
    if (!state.cy || state.cy.nodes().length === 0) {
      return;
    }
    state.cy.fit(state.cy.elements(), 44);
    if (state.cy.zoom() > 1.15) {
      state.cy.zoom(1.15);
      state.cy.center();
    }
    state.hasFittedOnce = true;
    syncGroupFrames();
    schedulePortOverlaySync();
  }

  function captureNodePositionsFromCy() {
    if (!state.cy) {
      return;
    }
    const positions = {};
    state.cy.nodes().forEach(function (node) {
      const pos = node.position();
      positions[node.id()] = {
        x: Math.round(pos.x * 100) / 100,
        y: Math.round(pos.y * 100) / 100
      };
    });
    state.layoutData.nodePositions = positions;
  }

  function scheduleSaveLayout() {
    if (state.saveLayoutTimer) {
      clearTimeout(state.saveLayoutTimer);
    }
    state.saveLayoutTimer = setTimeout(function () {
      state.saveLayoutTimer = 0;
      if (!state.snapshot || !state.snapshot.workspaceRoot) {
        return;
      }
      captureNodePositionsFromCy();
      vscode.postMessage({
        type: 'saveLayout',
        payload: {
          version: 1,
          groups: state.layoutData.groups || [],
          nodePositions: state.layoutData.nodePositions || {}
        }
      });
    }, 280);
  }

  function updateUndoButton() {
    const undoBtn = document.getElementById('btn-undo');
    if (!undoBtn) {
      return;
    }
    const u = state.undoState || { canUndo: false, count: 0, nextLabel: '' };
    undoBtn.disabled = !u.canUndo;
    undoBtn.textContent = u.count > 0 ? '↩ Undo (' + u.count + ')' : '↩ Undo';
    undoBtn.title = u.canUndo && u.nextLabel
      ? 'Undo: ' + u.nextLabel + ' (Ctrl+Z — up to 3 steps)'
      : 'Undo last step (Ctrl+Z) — up to 3 recent steps';
  }

  function updateCanvasControls() {
    const zoomBtn = document.getElementById('btn-zoom-reset');
    if (zoomBtn && state.cy) {
      zoomBtn.textContent = Math.round(state.cy.zoom() * 100) + '%';
    }
    const dirLabel = document.getElementById('layout-dir-label');
    if (dirLabel) {
      dirLabel.textContent = state.layout === 'LR' ? 'LR' : 'TB';
    }
  }

  function updateHeader() {
    updateCanvasControls();
    const snap = state.snapshot;
    const pillsEl = document.getElementById('telemetry-pills');
    const refineTeamBtn = document.getElementById('btn-refine-team');

    updateUndoButton();

    if (refineTeamBtn) {
      refineTeamBtn.disabled = Boolean(state.isTeamRefining || !snap || !snap.agents || snap.agents.length === 0);
      refineTeamBtn.textContent = state.isTeamRefining ? '✨ Refining Team…' : '✨ Refine Team';
    }

    if (!pillsEl || !snap) {
      return;
    }

    const mergedMcps = new Map();
    (snap.allMcpServers || []).forEach(function (s) {
      mergedMcps.set(s.id, s);
    });
    (snap.globalMcpServers || []).forEach(function (s) {
      if (!mergedMcps.has(s.id)) {
        mergedMcps.set(s.id, s);
      }
    });
    const activeMcpCount = Array.from(mergedMcps.values()).filter(function (s) {
      return !s.disabled;
    }).length;

    const usedSkillKeys = new Set();
    (snap.agents || []).forEach(function (a) {
      (a.skills || []).forEach(function (s) {
        const key = String(s.relativePath || s.name || '').trim();
        if (key) {
          usedSkillKeys.add(key);
        }
      });
    });

    const totalMissingWorkspace = (snap.agents || []).reduce(function (sum, a) {
      return sum + (a.skills || []).filter(function (s) {
        return s.exists === false && !String(s.relativePath || '').startsWith('~/');
      }).length;
    }, 0);

    pillsEl.innerHTML = [
      '<span class="telemetry-pill">Workspace: <strong>' + escapeHtml(snap.workspaceName || 'workspace') + '</strong></span>',
      '<span class="telemetry-pill">Agents: <strong>' + (snap.agents || []).length + '</strong></span>',
      '<span class="telemetry-pill">Skills: <strong>' + usedSkillKeys.size + '</strong></span>',
      '<span class="telemetry-pill">Active MCPs: <strong>' + activeMcpCount + '</strong></span>',
      totalMissingWorkspace > 0
        ? '<button type="button" class="btn-fix-missing" id="btn-fix-all-missing" title="Scaffold all missing workspace SKILL.md files">⚠ Fix ' + totalMissingWorkspace + ' Missing</button>'
        : ''
    ].join('');
  }

  function agentMatchesSearch(agent) {
    const query = (state.searchQuery || '').trim().toLowerCase();
    const roleFilter = state.searchRoleFilter || 'all';

    if (roleFilter === 'orphan') {
      if (!agent.isOrphan) {
        return false;
      }
    } else if (roleFilter !== 'all' && agent.role !== roleFilter) {
      return false;
    }

    if (!query) {
      return true;
    }

    const terms = query.split(/\s+/).filter(Boolean);
    const skillText = (agent.skills || []).map(function (s) {
      return [s.id, s.name, s.category, s.relativePath].join(' ');
    }).join(' ');
    const hay = [
      agent.id,
      agent.name,
      agent.role,
      agent.model || 'auto',
      skillText,
      (agent.mcpServers || []).join(' ')
    ].join(' ').toLowerCase();

    return terms.every(function (t) {
      return hay.indexOf(t) !== -1;
    });
  }

  function updateSearchControls() {
    const barEl = document.getElementById('canvas-search-bar');
    const countEl = document.getElementById('canvas-search-count');
    const snap = state.snapshot;
    const hasAgents = Boolean(snap && snap.agents && snap.agents.length > 0);
    if (!barEl) {
      return;
    }
    if (!hasAgents) {
      barEl.classList.add('hidden');
      return;
    }
    barEl.classList.remove('hidden');

    const hasFilter = Boolean((state.searchQuery || '').trim()) || (state.searchRoleFilter && state.searchRoleFilter !== 'all');
    if (countEl) {
      if (!hasFilter) {
        countEl.textContent = '';
      } else if (state.searchMatchedIds.length === 0) {
        countEl.textContent = '0 matches';
      } else {
        countEl.textContent = (state.searchMatchIndex + 1) + '/' + state.searchMatchedIds.length;
      }
    }
  }

  function applyCanvasSearch(focusMatch) {
    const snap = state.snapshot;
    if (!snap || !snap.agents || !state.cy) {
      state.searchMatchedIds = [];
      updateSearchControls();
      return;
    }

    const hasFilter = Boolean((state.searchQuery || '').trim()) || (state.searchRoleFilter && state.searchRoleFilter !== 'all');
    if (!hasFilter) {
      state.searchMatchedIds = [];
      state.searchMatchIndex = 0;
      state.cy.batch(function () {
        state.cy.nodes().forEach(function (n) {
          n.data('searchMatch', false);
          n.data('dimmed', false);
        });
        state.cy.edges().forEach(function (e) {
          e.data('dimmed', false);
        });
      });
      updateSearchControls();
      return;
    }

    const matchedIds = [];
    const matchedSet = new Set();
    snap.agents.forEach(function (agent) {
      if (agentMatchesSearch(agent)) {
        matchedIds.push(agent.id);
        matchedSet.add(agent.id);
      }
    });
    state.searchMatchedIds = matchedIds;
    if (state.searchMatchIndex >= matchedIds.length) {
      state.searchMatchIndex = 0;
    }

    state.cy.batch(function () {
      state.cy.nodes().forEach(function (n) {
        const isMatch = matchedSet.has(n.id());
        n.data('searchMatch', isMatch);
        n.data('dimmed', !isMatch);
      });
      state.cy.edges().forEach(function (e) {
        const edgeVisible = matchedSet.has(e.data('source')) || matchedSet.has(e.data('target'));
        e.data('dimmed', !edgeVisible);
      });
    });

    updateSearchControls();

    if (focusMatch && matchedIds.length > 0) {
      focusMatchedAgent(matchedIds[state.searchMatchIndex]);
    }
  }

  function focusMatchedAgent(agentId) {
    if (!state.cy || !agentId) {
      return;
    }
    const node = state.cy.getElementById(agentId);
    if (!node || node.length === 0) {
      return;
    }
    state.cy.animate({
      center: { eles: node },
      zoom: Math.max(state.cy.zoom(), 0.9)
    }, { duration: 180 });
    selectAgent(agentId);
  }

  function updateGraph(forceLayout) {
    const snap = state.snapshot;
    const emptyEl = document.getElementById('empty-state');

    if (!snap || !snap.agents || snap.agents.length === 0) {
      if (emptyEl) {
        emptyEl.classList.remove('hidden');
      }
      if (state.cy) {
        state.cy.elements().remove();
      }
      state.lastTopologyKey = '';
      syncGroupFrames();
      updateSearchControls();
      schedulePortOverlaySync();
      return;
    }

    if (emptyEl) {
      emptyEl.classList.add('hidden');
    }

    if (!state.cy) {
      return;
    }

    const topologyKey =
      snap.agents.map(function (a) { return a.id + ':' + a.role; }).join(',') +
      '|' +
      (snap.edges || []).map(function (e) { return e.id; }).join(',');

    const structureChanged = forceLayout || topologyKey !== state.lastTopologyKey;
    state.lastTopologyKey = topologyKey;

    if (structureChanged) {
      const elements = [];
      snap.agents.forEach(function (agent) {
        const isSelected = agent.id === state.selectedAgentId;
        const isConnectSource = state.connectMode && agent.id === state.connectSourceId;
        const card = buildCardSvgContent(agent, isSelected, isConnectSource);
        elements.push({
          group: 'nodes',
          data: {
            id: agent.id,
            role: agent.role,
            width: card.width,
            height: card.height,
            hasMissing: (agent.missingSkillsCount || 0) > 0,
            selected: isSelected,
            connectSource: isConnectSource,
            searchMatch: false,
            dimmed: false,
            svg: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(card.svg)
          }
        });
      });

      const allEdgesList = snap.edges || [];
      const computeFeedbackCurveDist = function (edge) {
        const hasReverse = allEdgesList.some(function (other) {
          return other.id !== edge.id && (other.source === edge.target && other.target === edge.source);
        });
        const hasParallel = allEdgesList.some(function (other) {
          return other.id !== edge.id && other.source === edge.source && other.target === edge.target;
        });
        // +48 on directed pairs bows A->B and B->A outward in opposite screen directions
        return (hasReverse || hasParallel) ? 48 : 34;
      };
      allEdgesList.forEach(function (edge) {
        const isActive = Boolean(
          state.selectedAgentId &&
          (edge.source === state.selectedAgentId || edge.target === state.selectedAgentId)
        );
        const isEdgeSelected = state.selectedEdgeId === edge.id;
        const kind = edge.kind || 'delegation';
        const edgeStyle = classifyCanonicalEdge(edge);
        elements.push({
          group: 'edges',
          data: {
            id: edge.id,
            source: edge.source,
            target: edge.target,
            edgeKind: kind,
            edgeStyle: edgeStyle,
            condition: edge.condition || edge.trigger || '',
            curveDistance: kind === 'feedback' ? computeFeedbackCurveDist(edge) : 0,
            active: isActive,
            edgeSelected: isEdgeSelected,
            dimmed: false
          }
        });
      });

      state.cy.batch(function () {
        state.cy.elements().remove();
        state.cy.add(elements);
      });

      const savedPositions = (state.layoutData && state.layoutData.nodePositions) || {};
      const nodesWithSaved = snap.agents.filter(function (a) {
        return savedPositions[a.id] && Number.isFinite(savedPositions[a.id].x) && Number.isFinite(savedPositions[a.id].y);
      });

      if (!forceLayout && nodesWithSaved.length > 0) {
        if (nodesWithSaved.length < snap.agents.length) {
          runGraphLayout(false);
        }
        state.cy.batch(function () {
          nodesWithSaved.forEach(function (a) {
            const node = state.cy.getElementById(a.id);
            if (node && node.length > 0) {
              node.position({ x: savedPositions[a.id].x, y: savedPositions[a.id].y });
            }
          });
        });
        if (!state.hasFittedOnce) {
          fitGraphView();
        }
      } else {
        runGraphLayout(true);
        if (forceLayout) {
          captureNodePositionsFromCy();
          if ((state.layoutData.groups || []).length > 0 || Object.keys(savedPositions).length > 0) {
            scheduleSaveLayout();
          }
        }
      }
    } else {
      state.cy.batch(function () {
        snap.agents.forEach(function (agent) {
          const node = state.cy.getElementById(agent.id);
          if (node && node.length > 0) {
            const isSelected = agent.id === state.selectedAgentId;
            const isConnectSource = state.connectMode && agent.id === state.connectSourceId;
            const card = buildCardSvgContent(agent, isSelected, isConnectSource);
            node.data({
              role: agent.role,
              width: card.width,
              height: card.height,
              hasMissing: (agent.missingSkillsCount || 0) > 0,
              selected: isSelected,
              connectSource: isConnectSource,
              svg: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(card.svg)
            });
          }
        });

        (snap.edges || []).forEach(function (edge) {
          const edgeEl = state.cy.getElementById(edge.id);
          if (edgeEl && edgeEl.length > 0) {
            const isActive = Boolean(
              state.selectedAgentId &&
              (edge.source === state.selectedAgentId || edge.target === state.selectedAgentId)
            );
            edgeEl.data({
              edgeKind: edge.kind || 'delegation',
              edgeStyle: classifyCanonicalEdge(edge),
              condition: edge.condition || edge.trigger || '',
              active: isActive,
              edgeSelected: state.selectedEdgeId === edge.id
            });
          }
        });
      });
    }

    applyCanvasSearch(false);
    updateCanvasWireBar();
    syncGroupFrames();
    schedulePortOverlaySync();
  }

  function getNodePortCoords(node, zoom) {
    const pos = node.renderedPosition();
    const halfW = ((Number(node.data('width')) || 214) * zoom) / 2;
    const halfH = ((Number(node.data('height')) || 84) * zoom) / 2;
    if (state.layout === 'LR') {
      return {
        pos: pos,
        halfW: halfW,
        halfH: halfH,
        inPort: { x: pos.x - halfW, y: pos.y },
        outPort: { x: pos.x + halfW, y: pos.y },
        peerLeft: { x: pos.x, y: pos.y - halfH },
        peerRight: { x: pos.x, y: pos.y + halfH }
      };
    }
    return {
      pos: pos,
      halfW: halfW,
      halfH: halfH,
      inPort: { x: pos.x, y: pos.y - halfH },
      outPort: { x: pos.x, y: pos.y + halfH },
      peerLeft: { x: pos.x - halfW, y: pos.y },
      peerRight: { x: pos.x + halfW, y: pos.y }
    };
  }

  function buildPeerCurvedWirePath(srcCoords, dstCoords, edgeId) {
    const dx = Math.abs(dstCoords.pos.x - srcCoords.pos.x);
    const dy = Math.abs(dstCoords.pos.y - srcCoords.pos.y);
    const isCoworkerEdge = typeof edgeId === 'string' && edgeId.indexOf('<->') !== -1;
    let p1;
    let p2;

    if (!isCoworkerEdge && dy > dx * 1.15 && srcCoords.outPort && srcCoords.inPort && dstCoords.outPort && dstCoords.inPort) {
      if (dstCoords.pos.y >= srcCoords.pos.y) {
        p1 = srcCoords.outPort;
        p2 = dstCoords.inPort;
      } else {
        p1 = srcCoords.inPort;
        p2 = dstCoords.outPort;
      }
    } else {
      const cands = [
        [srcCoords.peerRight, dstCoords.peerLeft],
        [srcCoords.peerLeft, dstCoords.peerRight],
        [srcCoords.peerRight, dstCoords.peerRight],
        [srcCoords.peerLeft, dstCoords.peerLeft]
      ];
      let best = cands[0];
      let bestDist = Infinity;
      cands.forEach(function (pair) {
        const d = Math.hypot(pair[1].x - pair[0].x, pair[1].y - pair[0].y);
        if (d < bestDist) {
          bestDist = d;
          best = pair;
        }
      });
      p1 = best[0];
      p2 = best[1];
    }

    let midPt = null;
    if (state.cy && edgeId) {
      const edgeEl = state.cy.getElementById(edgeId);
      if (edgeEl && edgeEl.length > 0 && typeof edgeEl.renderedMidpoint === 'function') {
        try {
          midPt = edgeEl.renderedMidpoint();
        } catch {
          midPt = null;
        }
      }
    }
    if (midPt && Number.isFinite(midPt.x) && Number.isFinite(midPt.y)) {
      const cx = 2 * midPt.x - 0.5 * (p1.x + p2.x);
      const cy = 2 * midPt.y - 0.5 * (p1.y + p2.y);
      return 'M ' + p1.x + ' ' + p1.y + ' Q ' + cx + ' ' + cy + ' ' + p2.x + ' ' + p2.y;
    }
    const mx = (p1.x + p2.x) / 2;
    const my = (p1.y + p2.y) / 2 - 42;
    return 'M ' + p1.x + ' ' + p1.y + ' Q ' + mx + ' ' + my + ' ' + p2.x + ' ' + p2.y;
  }

  function schedulePortOverlaySync() {
    if (state.portOverlayRaf) {
      return;
    }
    if (typeof requestAnimationFrame === 'function') {
      state.portOverlayRaf = requestAnimationFrame(function () {
        state.portOverlayRaf = 0;
        syncGroupFrames();
        syncPortOverlay();
      });
    } else {
      syncGroupFrames();
      syncPortOverlay();
    }
  }

  function buildComfyWirePath(x1, y1, x2, y2) {
    if (state.layout === 'LR') {
      const dx = Math.max(40, Math.abs(x2 - x1) * 0.5);
      return 'M ' + x1 + ' ' + y1 + ' C ' + (x1 + dx) + ' ' + y1 + ', ' + (x2 - dx) + ' ' + y2 + ', ' + x2 + ' ' + y2;
    }
    const dy = Math.max(40, Math.abs(y2 - y1) * 0.5);
    return 'M ' + x1 + ' ' + y1 + ' C ' + x1 + ' ' + (y1 + dy) + ', ' + x2 + ' ' + (y2 - dy) + ', ' + x2 + ' ' + y2;
  }

  function syncPortOverlay() {
    const overlay = document.getElementById('port-overlay');
    const edgeLabelsLayer = document.getElementById('edge-labels-layer');
    if (!overlay) {
      return;
    }

    const snap = state.snapshot;
    if (!state.cy || !snap || !snap.agents || snap.agents.length === 0) {
      overlay.innerHTML = '';
      if (edgeLabelsLayer) {
        edgeLabelsLayer.innerHTML = '';
      }
      return;
    }

    const zoom = state.cy.zoom();
    const portR = Math.max(4.5, Math.min(7, 5.5 * zoom));
    const hitR = Math.max(11, portR + 6);
    const agentById = new Map();
    snap.agents.forEach(function (a) {
      agentById.set(a.id, a);
    });

    const coordsMap = new Map();
    state.cy.nodes().forEach(function (node) {
      coordsMap.set(node.id(), getNodePortCoords(node, zoom));
    });

    const svgParts = [];
    const labelParts = [];

    const getEdgeMidpoint = function (edgeEl, sourceId, targetId) {
      let mid = null;
      try {
        if (typeof edgeEl.renderedMidpoint === 'function') {
          mid = edgeEl.renderedMidpoint();
        }
      } catch {
        mid = null;
      }
      if (!mid && coordsMap.has(sourceId) && coordsMap.has(targetId)) {
        const sPt = coordsMap.get(sourceId).outPort;
        const tPt = coordsMap.get(targetId).inPort;
        mid = { x: (sPt.x + tPt.x) / 2, y: (sPt.y + tPt.y) / 2 };
      }
      return mid;
    };

    // 1. Live drag wire (when dragging from a ComfyUI port circle)
    if (state.portDrag) {
      const drag = state.portDrag;
      let targetX = drag.curX;
      let targetY = drag.curY;
      let wireColor =
        drag.mode === 'connect-peer'
          ? '#14b8a6'
          : drag.mode === 'rewire-in'
            ? '#f59e0b'
            : '#3b82f6';
      let dotColor = drag.mode === 'connect-peer' ? '#2dd4bf' : '#fbbf24';

      if (drag.hoverTargetId && coordsMap.has(drag.hoverTargetId)) {
        const targetCoords = coordsMap.get(drag.hoverTargetId);
        let snapPt;
        if (drag.mode === 'connect-peer') {
          snapPt = targetCoords.pos.x >= drag.anchorX ? targetCoords.peerLeft : targetCoords.peerRight;
        } else {
          snapPt = drag.mode === 'connect-out' ? targetCoords.inPort : targetCoords.outPort;
        }
        targetX = snapPt.x;
        targetY = snapPt.y;
        if (drag.isDisconnectTarget) {
          wireColor = '#ef4444';
          dotColor = '#ef4444';
        } else {
          wireColor = drag.mode === 'connect-peer' ? '#14b8a6' : '#22c55e';
          dotColor = drag.mode === 'connect-peer' ? '#2dd4bf' : '#22c55e';
        }
      } else if (drag.mode === 'rewire-in' && drag.moved) {
        wireColor = '#ef4444';
        dotColor = '#ef4444';
      }

      const d = buildComfyWirePath(drag.anchorX, drag.anchorY, targetX, targetY);
      const dashAttr = drag.mode === 'connect-peer' ? ' stroke-dasharray="6 4"' : '';
      svgParts.push(
        '<path class="comfy-drag-wire" d="' + d + '" stroke="' + wireColor + '" stroke-width="2.6"' + dashAttr + ' fill="none" stroke-linecap="round"/>',
        '<circle cx="' + targetX + '" cy="' + targetY + '" r="' + (portR + 1.2) + '" fill="' + dotColor + '" stroke="#121417" stroke-width="1.5"/>'
      );
    }

    // 2. Wire Labels (shown ONLY on edge hover; color-coded edges by default) & Disconnect button
    const hoveredEdgeId = !state.portDrag ? state.hoveredEdgeId : null;
    const activeEdgeId = !state.portDrag ? (state.hoveredEdgeId || state.selectedEdgeId) : null;
    (snap.edges || []).forEach(function (edge) {
      const edgeEl = state.cy.getElementById(edge.id);
      if (!edgeEl || edgeEl.length === 0) {
        return;
      }
      const edgeKind = edge.kind || 'delegation';
      const isHoveredEdge = hoveredEdgeId === edge.id;
      const isActiveEdge = activeEdgeId === edge.id;
      const hasCondition = Boolean(edge.condition && edge.condition.trim());
      const isFeedback = edgeKind === 'feedback';
      const isCoworker = edgeKind === 'coworker';

      if (!isHoveredEdge && !isActiveEdge) {
        return;
      }

      const mid = getEdgeMidpoint(edgeEl, edge.source, edge.target);
      if (!mid || !Number.isFinite(mid.x) || !Number.isFinite(mid.y)) {
        return;
      }

      if (edgeLabelsLayer && (isHoveredEdge || isActiveEdge)) {
        if (isFeedback) {
          const edgeStyle = classifyCanonicalEdge(edge);
          const pillInfo = formatFeedbackEdgePill(edge, edgeStyle);
          const labelY = mid.y - 12;
          labelParts.push(
            '<button type="button" class="edge-condition-pill ' + pillInfo.pillClass + '"' +
            ' style="left:' + mid.x + 'px;top:' + labelY + 'px;"' +
            ' data-action="focus-edge-agent" data-edge-id="' + escapeHtml(edge.id) + '" data-source-id="' + escapeHtml(edge.source) + '"' +
            ' title="' + escapeHtml((edge.action || 'Feedback loop') + ' (click to edit in Inspector)') + '">' +
            escapeHtml(pillInfo.text) + '</button>'
          );
        } else if (isCoworker) {
          labelParts.push(
            '<span class="edge-condition-pill is-coworker" style="left:' + mid.x + 'px;top:' + (mid.y - 13) + 'px;">⇄ co-worker</span>'
          );
        } else if (hasCondition) {
          const isFallback = edge.condition.toLowerCase().indexOf('fallback') !== -1;
          labelParts.push(
            '<button type="button" class="edge-condition-pill' + (isFallback ? ' is-fallback' : '') + '"' +
            ' style="left:' + mid.x + 'px;top:' + (mid.y - 12) + 'px;"' +
            ' data-action="edit-edge-condition" data-edge-id="' + escapeHtml(edge.id) + '" data-source-id="' + escapeHtml(edge.source) + '" data-target-id="' + escapeHtml(edge.target) + '"' +
            ' title="Edit delegation condition">' + escapeHtml(edge.condition) + '</button>'
          );
        } else {
          labelParts.push(
            '<button type="button" class="edge-condition-pill is-placeholder"' +
            ' style="left:' + mid.x + 'px;top:' + (mid.y - 15) + 'px;"' +
            ' data-action="edit-edge-condition" data-edge-id="' + escapeHtml(edge.id) + '" data-source-id="' + escapeHtml(edge.source) + '" data-target-id="' + escapeHtml(edge.target) + '"' +
            ' title="Add conditional routing label">+ condition</button>'
          );
        }
      }
    });

    // 2b. Live Execution Pulse wires & agent card glows (delegation + curved feedback loops)
    const pulse = state.pulse || { activeAgents: [], activeEdges: [], activeFeedbackEdges: [] };
    const activePulseEdgeSet = new Set([].concat(pulse.activeEdges || [], pulse.activeFeedbackEdges || []));
    activePulseEdgeSet.forEach(function (edgeId) {
      const edge = (snap.edges || []).find(function (e) { return e.id === edgeId; });
      if (!edge || !coordsMap.has(edge.source) || !coordsMap.has(edge.target)) {
        return;
      }
      const sCoords = coordsMap.get(edge.source);
      const tCoords = coordsMap.get(edge.target);
      if (edge.kind === 'feedback') {
        svgParts.push('<path class="pulse-feedback-wire" d="' + buildPeerCurvedWirePath(sCoords, tCoords, edge.id) + '"/>');
      } else {
        svgParts.push('<path class="pulse-flow-wire" d="' + buildComfyWirePath(sCoords.outPort.x, sCoords.outPort.y, tCoords.inPort.x, tCoords.inPort.y) + '"/>');
      }
    });

    (pulse.activeAgents || []).forEach(function (agentId) {
      const coords = coordsMap.get(agentId);
      if (!coords) {
        return;
      }
      svgParts.push(
        '<rect class="pulse-glow-rect" x="' + (coords.pos.x - coords.halfW - 3) + '" y="' + (coords.pos.y - coords.halfH - 3) +
        '" width="' + (coords.halfW * 2 + 6) + '" height="' + (coords.halfH * 2 + 6) + '" rx="11"/>'
      );
    });

    // 2b-live. Real-Time Live Chat Trace nodes, edges, status transitions & numbered step badges
    const live = state.liveTrace;
    if (live && live.enabled && !live.pausedBySimulator) {
      const liveEdges = live.activeEdges || {};
      Object.keys(liveEdges).forEach(function (edgeKey) {
        const le = liveEdges[edgeKey];
        if (!le || !coordsMap.has(le.from) || !coordsMap.has(le.to)) {
          return;
        }
        const sCoords = coordsMap.get(le.from);
        const tCoords = coordsMap.get(le.to);
        if (le.status === 'peer_sync' || le.edgeType === 'collaborates_with') {
          svgParts.push('<path class="live-edge-peer-sync" d="' + buildPeerCurvedWirePath(sCoords, tCoords, le.edgeId || edgeKey) + '"/>');
        } else if (le.status === 'test_fail' || le.edgeType === 'feedback_loops') {
          const cls = le.status === 'test_fail' ? 'live-edge-test-fail' : 'live-edge-ready';
          svgParts.push('<path class="' + cls + '" d="' + buildPeerCurvedWirePath(sCoords, tCoords, le.edgeId || edgeKey) + '"/>');
        } else {
          svgParts.push('<path class="live-edge-running" d="' + buildComfyWirePath(sCoords.outPort.x, sCoords.outPort.y, tCoords.inPort.x, tCoords.inPort.y) + '"/>');
        }
      });

      const liveNodes = live.nodeStates || {};
      Object.keys(liveNodes).forEach(function (agentId) {
        const ns = liveNodes[agentId];
        const coords = coordsMap.get(agentId);
        if (!ns || !coords) {
          return;
        }
        let rectCls = 'live-node-running';
        let badgeFill = '#0ea5e9';
        let badgeStroke = '#e0f2fe';
        if (ns.status === 'peer_sync') {
          rectCls = 'live-node-peer-sync';
          badgeFill = '#14b8a6';
          badgeStroke = '#ccfbf1';
        } else if (ns.status === 'implementation_ready') {
          rectCls = 'live-node-ready';
          badgeFill = '#6366f1';
          badgeStroke = '#e0e7ff';
        } else if (ns.status === 'test_fail') {
          rectCls = 'live-node-test-fail';
          badgeFill = '#ef4444';
          badgeStroke = '#fee2e2';
        } else if (ns.status === 'verified' || ns.status === 'completed') {
          rectCls = ns.settled ? 'live-node-settled' : 'live-node-verified';
          badgeFill = ns.settled ? '#15803d' : '#22c55e';
          badgeStroke = '#dcfce7';
        }

        const bx = coords.pos.x + coords.halfW - 4;
        const by = coords.pos.y - coords.halfH + 4;
        svgParts.push(
          '<rect class="' + rectCls + '" x="' + (coords.pos.x - coords.halfW - 3) + '" y="' + (coords.pos.y - coords.halfH - 3) +
          '" width="' + (coords.halfW * 2 + 6) + '" height="' + (coords.halfH * 2 + 6) + '" rx="11"/>',
          '<circle cx="' + bx + '" cy="' + by + '" r="10" fill="' + badgeFill + '" stroke="' + badgeStroke + '" stroke-width="1.5"/>',
          '<text x="' + bx + '" y="' + (by + 3.5) + '" text-anchor="middle" font-size="10.5" font-weight="700" fill="#ffffff">' + escapeHtml(ns.step) + '</text>'
        );
      });
    }

    // 2c. Dry-Run Prompt Simulator step highlights & numbered badges
    if (state.simulationResult && Array.isArray(state.simulationResult.steps) && state.simulationRevealCount > 0) {
      const revealedSteps = state.simulationResult.steps.slice(0, state.simulationRevealCount);
      revealedSteps.forEach(function (step) {
        if (step.edgeId) {
          const edge = (snap.edges || []).find(function (e) { return e.id === step.edgeId; });
          const srcId = edge ? edge.source : step.edgeId.split(/(?:->|~>|<->)/)[0];
          const dstId = edge ? edge.target : step.edgeId.split(/(?:->|~>|<->)/)[1];
          if (coordsMap.has(srcId) && coordsMap.has(dstId)) {
            const sCoords = coordsMap.get(srcId);
            const tCoords = coordsMap.get(dstId);
            if ((edge && edge.kind === 'feedback') || step.edgeKind === 'feedback' || step.isRetryStep) {
              const wireCls = step.isRetryStep ? 'sim-retry-wire' : 'sim-highlight-wire';
              svgParts.push('<path class="' + wireCls + '" d="' + buildPeerCurvedWirePath(sCoords, tCoords, step.edgeId) + '"/>');
            } else {
              svgParts.push('<path class="sim-highlight-wire" d="' + buildComfyWirePath(sCoords.outPort.x, sCoords.outPort.y, tCoords.inPort.x, tCoords.inPort.y) + '"/>');
            }
          }
        }

        const coords = coordsMap.get(step.agentId);
        if (coords) {
          const bx = coords.pos.x + coords.halfW - 4;
          const by = coords.pos.y - coords.halfH + 4;
          const stepColor = step.isRetryStep ? '#f59e0b' : step.isPassStep ? '#16a34a' : '#0284c7';
          const stepStroke = step.isRetryStep ? '#fef3c7' : step.isPassStep ? '#dcfce7' : '#e0f2fe';
          svgParts.push(
            '<rect x="' + (coords.pos.x - coords.halfW - 2) + '" y="' + (coords.pos.y - coords.halfH - 2) +
            '" width="' + (coords.halfW * 2 + 4) + '" height="' + (coords.halfH * 2 + 4) +
            '" rx="10" fill="none" stroke="' + stepColor + '" stroke-width="2" stroke-opacity="0.9"/>',
            '<circle cx="' + bx + '" cy="' + by + '" r="10" fill="' + stepColor + '" stroke="' + stepStroke + '" stroke-width="1.5"/>',
            '<text x="' + bx + '" y="' + (by + 3.5) + '" text-anchor="middle" font-size="10.5" font-weight="700" fill="#ffffff">' + escapeHtml(step.step) + '</text>'
          );
        }
      });
    }

    // 3. ComfyUI input/output (Top/Bottom) AND Co-Worker/Feedback peer (Left/Right) port circles
    coordsMap.forEach(function (coords, agentId) {
      const agent = agentById.get(agentId);
      if (!agent) {
        return;
      }

      const hasSupervisor = Boolean(agent.supervisedBy);
      const hasDelegates = (agent.delegatesTo || []).length > 0;
      const hasPeers = (agent.collaboratesWith || []).length > 0;
      const hasFeedback = (agent.feedbackLoops || []).length > 0 || (snap.edges || []).some(function (e) {
        return e.kind === 'feedback' && (e.source === agentId || e.target === agentId);
      });
      const isOrch = agent.role === 'orchestrator';
      const isConnectSrc = state.connectMode && state.connectSourceId === agentId;
      const isHoveredTarget = state.portDrag && state.portDrag.hoverTargetId === agentId;
      const isProminent = Boolean(
        state.connectMode ||
        state.portDrag ||
        state.hoveredNodeId === agentId ||
        state.hoveredPortAgentId === agentId ||
        state.selectedAgentId === agentId
      );
      const quietClass = isProminent ? '' : ' is-quiet';
      const groupClass = isProminent ? ' is-prominent' : '';
      const activePortR = isProminent ? portR : Math.max(2.2, portR * 0.45);
      const activePeerR = isProminent ? Math.max(4, portR - 0.5) : Math.max(2, portR * 0.42);

      let inFill = hasSupervisor ? '#3b82f6' : '#181b20';
      let inStroke = hasSupervisor ? '#121417' : '#64748b';
      if (isHoveredTarget && state.portDrag.mode === 'connect-out') {
        inFill = state.portDrag.isDisconnectTarget ? '#ef4444' : '#22c55e';
        inStroke = '#ffffff';
      }

      let outFill = isConnectSrc ? '#22c55e' : (hasDelegates ? (isOrch ? '#f59e0b' : '#3b82f6') : '#181b20');
      let outStroke = (isConnectSrc || hasDelegates) ? '#121417' : (isOrch ? '#f59e0b' : '#64748b');
      if (isHoveredTarget && state.portDrag.mode === 'rewire-in') {
        outFill = '#22c55e';
        outStroke = '#ffffff';
      }

      let peerFill = hasFeedback ? '#f59e0b' : (hasPeers ? '#14b8a6' : '#181b20');
      let peerStroke = (hasFeedback || hasPeers) ? '#121417' : '#64748b';
      if (isHoveredTarget && state.portDrag.mode === 'connect-peer') {
        peerFill = '#14b8a6';
        peerStroke = '#ffffff';
      }

      const inTitle = hasSupervisor
        ? 'Supervised by ' + agent.supervisedBy + ' — drag off to disconnect, or click to disconnect'
        : 'Input socket (Supervised By) — drop a wire here to connect';
      const outTitle = 'Output socket (Delegates To) — drag to another agent to connect (or click then click target)';
      const peerTitle = 'Peer / Review socket — drag to another agent to link Co-Worker (⇄) or Feedback Loop (↻)';

      svgParts.push(
        '<g class="node-port-group' + groupClass + '" data-port-type="in" data-agent-id="' + escapeHtml(agentId) + '">',
        '  <title>' + escapeHtml(inTitle) + '</title>',
        '  <circle class="node-port-hit" cx="' + coords.inPort.x + '" cy="' + coords.inPort.y + '" r="' + hitR + '" fill="transparent"/>',
        '  <circle class="node-port' + (hasSupervisor ? ' connected' : '') + quietClass + '" cx="' + coords.inPort.x + '" cy="' + coords.inPort.y + '" r="' + activePortR + '" fill="' + inFill + '" stroke="' + inStroke + '" stroke-width="1.6"/>',
        '</g>',
        '<g class="node-port-group' + groupClass + '" data-port-type="out" data-agent-id="' + escapeHtml(agentId) + '">',
        '  <title>' + escapeHtml(outTitle) + '</title>',
        '  <circle class="node-port-hit" cx="' + coords.outPort.x + '" cy="' + coords.outPort.y + '" r="' + hitR + '" fill="transparent"/>',
        '  <circle class="node-port' + (hasDelegates ? ' connected' : '') + quietClass + '" cx="' + coords.outPort.x + '" cy="' + coords.outPort.y + '" r="' + activePortR + '" fill="' + outFill + '" stroke="' + outStroke + '" stroke-width="1.6"/>',
        '</g>',
        '<g class="node-port-group port-peer' + groupClass + '" data-port-type="peer" data-port-side="left" data-agent-id="' + escapeHtml(agentId) + '">',
        '  <title>' + escapeHtml(peerTitle) + '</title>',
        '  <circle class="node-port-hit" cx="' + coords.peerLeft.x + '" cy="' + coords.peerLeft.y + '" r="' + hitR + '" fill="transparent"/>',
        '  <circle class="node-port' + ((hasPeers || hasFeedback) ? ' connected' : '') + quietClass + '" cx="' + coords.peerLeft.x + '" cy="' + coords.peerLeft.y + '" r="' + activePeerR + '" fill="' + peerFill + '" stroke="' + peerStroke + '" stroke-width="1.5"/>',
        '</g>',
        '<g class="node-port-group port-peer' + groupClass + '" data-port-type="peer" data-port-side="right" data-agent-id="' + escapeHtml(agentId) + '">',
        '  <title>' + escapeHtml(peerTitle) + '</title>',
        '  <circle class="node-port-hit" cx="' + coords.peerRight.x + '" cy="' + coords.peerRight.y + '" r="' + hitR + '" fill="transparent"/>',
        '  <circle class="node-port' + ((hasPeers || hasFeedback) ? ' connected' : '') + quietClass + '" cx="' + coords.peerRight.x + '" cy="' + coords.peerRight.y + '" r="' + activePeerR + '" fill="' + peerFill + '" stroke="' + peerStroke + '" stroke-width="1.5"/>',
        '</g>'
      );
    });

    overlay.classList.toggle('is-connect-mode', Boolean(state.connectMode || state.portDrag));
    overlay.innerHTML = svgParts.join('');
    if (edgeLabelsLayer) {
      edgeLabelsLayer.innerHTML = labelParts.join('');
    }
  }

  // ==========================================================================
  // Group Frames, Tooltip, Condition Popover, Context Menu & Export
  // ==========================================================================

  function syncGroupFrames() {
    const backdropLayer = document.getElementById('group-frames-layer');
    const chromeLayer = document.getElementById('group-frames-chrome');
    if (!backdropLayer || !chromeLayer) {
      return;
    }

    const groups = (state.layoutData && state.layoutData.groups) || [];
    const snap = state.snapshot;
    if (!state.cy || !snap || !snap.agents || snap.agents.length === 0 || groups.length === 0) {
      backdropLayer.innerHTML = '';
      chromeLayer.innerHTML = '';
      return;
    }

    const zoom = state.cy.zoom();
    const pan = state.cy.pan();
    const backdropParts = [];
    const chromeParts = [];

    groups.forEach(function (grp) {
      const left = grp.bounds.x * zoom + pan.x;
      const top = grp.bounds.y * zoom + pan.y;
      const width = grp.bounds.width * zoom;
      const height = grp.bounds.height * zoom;
      const isSelected = state.selectedGroupId === grp.id;
      const isEditing = state.editingGroupId === grp.id;
      const colorClass = 'group-color-' + (grp.color || 'slate-blue');

      backdropParts.push(
        '<div class="group-frame-box ' + escapeHtml(colorClass) + (isSelected ? ' selected' : '') + '"' +
        ' style="left:' + left + 'px;top:' + top + 'px;width:' + width + 'px;height:' + height + 'px;"></div>'
      );

      const toolbarHtml = isSelected
        ? '<div class="group-floating-toolbar">' +
          GROUP_COLORS.map(function (c) {
            return '<button type="button" class="group-swatch group-swatch-' + c + (grp.color === c ? ' active' : '') + '"' +
              ' data-group-action="color" data-group-id="' + escapeHtml(grp.id) + '" data-color="' + c + '"' +
              ' title="Color: ' + c + '" aria-label="Group color ' + c + '"></button>';
          }).join('') +
          '<span class="group-toolbar-sep"></span>' +
          '<button type="button" class="group-toolbar-btn" data-group-action="fit" data-group-id="' + escapeHtml(grp.id) + '" title="Fit bounds to enclosed agents">Fit to Nodes</button>' +
          '<button type="button" class="group-toolbar-btn danger" data-group-action="delete" data-group-id="' + escapeHtml(grp.id) + '" title="Delete visual frame (keeps agent files)">Delete</button>' +
          '</div>'
        : '';

      const titleHtml = isEditing
        ? '<input type="text" class="group-title-input" id="group-title-input-' + escapeHtml(grp.id) + '" data-group-id="' + escapeHtml(grp.id) + '" value="' + escapeHtml(grp.title) + '" />'
        : '<span class="group-frame-title" title="Double-click name to rename · Drag header to move group + agents · Shift+Drag to move frame only">' + escapeHtml(grp.title) + '</span>';

      const handlesHtml = [
        'n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'
      ].map(function (dir) {
        return '<div class="group-resize-handle group-resize-' + dir + '" data-group-resize="' + dir + '" data-group-id="' + escapeHtml(grp.id) + '"></div>';
      }).join('');

      chromeParts.push(
        '<div class="group-frame-chrome-item ' + escapeHtml(colorClass) + '"' +
        ' style="left:' + left + 'px;top:' + top + 'px;width:' + width + 'px;height:' + height + 'px;">' +
        toolbarHtml +
        '<div class="group-frame-header" data-group-header="' + escapeHtml(grp.id) + '">' +
        '  <span class="group-color-dot"></span>' +
        '  ' + titleHtml +
        '</div>' +
        handlesHtml +
        '</div>'
      );
    });

    backdropLayer.innerHTML = backdropParts.join('');
    chromeLayer.innerHTML = chromeParts.join('');

    if (state.editingGroupId) {
      const inputEl = document.getElementById('group-title-input-' + state.editingGroupId);
      if (inputEl) {
        inputEl.focus();
        inputEl.select();
      }
    }
  }

  function createGroupFrame(modelCenter) {
    if (!state.cy || !state.snapshot || !state.snapshot.agents || state.snapshot.agents.length === 0) {
      showToast('warning', 'Add at least one agent before creating a Group Frame.');
      return;
    }

    const zoom = state.cy.zoom();
    const pan = state.cy.pan();
    const cyEl = document.getElementById('cy');
    const rect = cyEl ? cyEl.getBoundingClientRect() : { width: 600, height: 400 };
    let cx = modelCenter && Number.isFinite(modelCenter.x) ? modelCenter.x : (rect.width / 2 - pan.x) / zoom;
    let cyPos = modelCenter && Number.isFinite(modelCenter.y) ? modelCenter.y : (rect.height / 2 - pan.y) / zoom;

    if (!modelCenter && state.selectedAgentId) {
      const selNode = state.cy.getElementById(state.selectedAgentId);
      if (selNode && selNode.length > 0) {
        cx = selNode.position().x;
        cyPos = selNode.position().y;
      }
    }

    const groups = state.layoutData.groups || [];
    const nextColor = GROUP_COLORS[groups.length % GROUP_COLORS.length];
    const id = 'grp-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1000);
    groups.push({
      id: id,
      title: 'Agent Group ' + (groups.length + 1),
      color: nextColor,
      bounds: {
        x: Math.round(cx - 220),
        y: Math.round(cyPos - 140),
        width: 440,
        height: 280
      }
    });
    state.layoutData.groups = groups;
    state.selectedGroupId = id;
    state.selectedAgentId = null;
    state.selectedEdgeId = null;
    updateGraph(false);
    renderInspector();
    scheduleSaveLayout();
  }

  function isNodeInsideBounds(node, bounds) {
    const pos = node.position();
    return (
      pos.x >= bounds.x &&
      pos.x <= bounds.x + bounds.width &&
      pos.y >= bounds.y &&
      pos.y <= bounds.y + bounds.height
    );
  }

  function fitGroupToNodes(groupId) {
    const grp = (state.layoutData.groups || []).find(function (g) { return g.id === groupId; });
    if (!grp || !state.cy) {
      return;
    }

    const enclosed = [];
    state.cy.nodes().forEach(function (node) {
      if (isNodeInsideBounds(node, grp.bounds)) {
        enclosed.push(node);
      }
    });

    if (enclosed.length === 0) {
      showToast('warning', 'Place at least one agent card inside this group frame first, then click Fit to Nodes.');
      return;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    enclosed.forEach(function (node) {
      const pos = node.position();
      const hw = (Number(node.data('width')) || 230) / 2;
      const hh = (Number(node.data('height')) || 100) / 2;
      minX = Math.min(minX, pos.x - hw);
      minY = Math.min(minY, pos.y - hh);
      maxX = Math.max(maxX, pos.x + hw);
      maxY = Math.max(maxY, pos.y + hh);
    });

    grp.bounds = {
      x: Math.round(minX - 36),
      y: Math.round(minY - 52),
      width: Math.max(220, Math.round(maxX - minX + 72)),
      height: Math.max(140, Math.round(maxY - minY + 84))
    };
    syncGroupFrames();
    scheduleSaveLayout();
  }

  function deleteGroupFrame(groupId) {
    const groups = state.layoutData.groups || [];
    const next = groups.filter(function (g) { return g.id !== groupId; });
    if (next.length === groups.length) {
      return;
    }
    state.layoutData.groups = next;
    if (state.selectedGroupId === groupId) {
      state.selectedGroupId = null;
    }
    if (state.editingGroupId === groupId) {
      state.editingGroupId = null;
    }
    syncGroupFrames();
    scheduleSaveLayout();
    showToast('info', 'Removed visual group frame (agent files remain untouched).');
  }

  function showNodeTooltip(node) {
    const tipEl = document.getElementById('node-tooltip');
    const snap = state.snapshot;
    if (!tipEl || !snap || !node) {
      return;
    }
    const agent = snap.agents.find(function (a) { return a.id === node.id(); });
    if (!agent) {
      tipEl.classList.add('hidden');
      return;
    }
    const te = agent.tokenEstimate || { totalTokens: 0, promptTokens: 0, skillsTokens: 0, mcpTokens: 0, tier: 'green' };
    const tierClass = 'node-tooltip-tier-' + (te.tier || 'green');
    const modelLabel = agent.model || 'auto';

    tipEl.innerHTML = [
      '<div class="node-tooltip-title">' + escapeHtml(agent.name || agent.id) + '</div>',
      '<div>Model: <strong>' + escapeHtml(modelLabel) + '</strong></div>',
      '<div>Context Weight: <span class="' + tierClass + '">' + escapeHtml(formatTokenBadge(te)) + ' (' + escapeHtml(String(te.tier || 'green').toUpperCase()) + ')</span></div>',
      '<div>Prompt: ' + te.promptTokens + ' • Skills: ' + te.skillsTokens + ' • MCPs: ' + te.mcpTokens + ' tok</div>',
      agent.isOrphan ? '<div style="color:#fbbf24;">⚠ Unlinked agent (no edges)</div>' : ''
    ].join('');

    const rp = node.renderedPosition();
    const halfH = ((Number(node.data('height')) || 100) * state.cy.zoom()) / 2;
    tipEl.style.left = Math.max(12, rp.x - 105) + 'px';
    tipEl.style.top = Math.max(12, rp.y + halfH + 10) + 'px';
    tipEl.classList.remove('hidden');
  }

  function hideNodeTooltip() {
    const tipEl = document.getElementById('node-tooltip');
    if (tipEl) {
      tipEl.classList.add('hidden');
    }
  }

  function openEdgeConditionPopover(edgeId, anchorX, anchorY) {
    const popEl = document.getElementById('edge-condition-popover');
    const snap = state.snapshot;
    if (!popEl || !snap) {
      return;
    }
    const edge = (snap.edges || []).find(function (e) { return e.id === edgeId; });
    if (!edge) {
      return;
    }
    state.editingEdgeConditionId = edgeId;
    const current = edge.condition || '';
    const presets = ['on: test_fail', 'on: security_flag', 'fallback', 'on: error'];

    popEl.innerHTML = [
      '<div style="font-size:11.5px;font-weight:600;color:#fff;">Condition: ' + escapeHtml(edge.source) + ' → ' + escapeHtml(edge.target) + '</div>',
      '<input type="text" id="input-edge-condition" class="studio-input" value="' + escapeHtml(current) + '" placeholder="e.g. on: test_fail or fallback" />',
      '<div class="edge-cond-presets">',
      presets.map(function (p) {
        return '<button type="button" class="edge-cond-preset-btn" data-cond-preset="' + escapeHtml(p) + '">' + escapeHtml(p) + '</button>';
      }).join(''),
      '</div>',
      '<div class="inline-skill-actions">',
      '  <button type="button" class="btn btn-compact" id="btn-clear-edge-cond">Clear</button>',
      '  <button type="button" class="btn btn-compact" id="btn-cancel-edge-cond">Cancel</button>',
      '  <button type="button" class="btn btn-compact btn-primary" id="btn-save-edge-cond">Save</button>',
      '</div>'
    ].join('');

    const pane = document.getElementById('canvas-pane');
    const maxW = pane ? pane.clientWidth - 280 : 400;
    const maxH = pane ? pane.clientHeight - 160 : 300;
    popEl.style.left = Math.max(12, Math.min(maxW, anchorX - 130)) + 'px';
    popEl.style.top = Math.max(12, Math.min(maxH, anchorY + 14)) + 'px';
    popEl.classList.remove('hidden');

    const inputEl = document.getElementById('input-edge-condition');
    if (inputEl) {
      inputEl.focus();
      inputEl.select();
    }
  }

  function closeEdgeConditionPopover() {
    state.editingEdgeConditionId = null;
    const popEl = document.getElementById('edge-condition-popover');
    if (popEl) {
      popEl.classList.add('hidden');
      popEl.innerHTML = '';
    }
  }

  function openCanvasContextMenu(clientX, clientY, modelPos) {
    const menuEl = document.getElementById('canvas-context-menu');
    const pane = document.getElementById('canvas-pane');
    if (!menuEl || !pane) {
      return;
    }
    state.contextMenuModelPos = modelPos || null;
    const rect = pane.getBoundingClientRect();
    const x = Math.max(8, Math.min(pane.clientWidth - 205, clientX - rect.left));
    const y = Math.max(8, Math.min(pane.clientHeight - 210, clientY - rect.top));

    menuEl.innerHTML = [
      '<button type="button" class="canvas-context-item" data-ctx-action="add-group">+ Add Group Frame here</button>',
      '<button type="button" class="canvas-context-item" data-ctx-action="new-agent">+ New Agent</button>',
      '<button type="button" class="canvas-context-item" data-ctx-action="fit-view">Fit View</button>',
      '<div class="canvas-context-sep"></div>',
      '<button type="button" class="canvas-context-item" data-ctx-action="export-png">Export PNG</button>',
      '<button type="button" class="canvas-context-item" data-ctx-action="export-svg">Export SVG Vector</button>',
      '<button type="button" class="canvas-context-item" data-ctx-action="export-mermaid">Export Mermaid (.mmd)</button>'
    ].join('');

    menuEl.style.left = x + 'px';
    menuEl.style.top = y + 'px';
    menuEl.classList.remove('hidden');
  }

  function closePeerDropPopover() {
    state.peerDropPending = null;
    const popEl = document.getElementById('peer-drop-popover');
    if (popEl) {
      popEl.classList.add('hidden');
      popEl.innerHTML = '';
    }
  }

  function openPeerDropPopover(sourceId, targetId, anchorX, anchorY) {
    const popEl = document.getElementById('peer-drop-popover');
    if (!popEl || !sourceId || !targetId || sourceId === targetId) {
      return;
    }

    closeFloatingMenus();
    state.peerDropPending = { sourceId: sourceId, targetId: targetId };

    const snap = state.snapshot;
    const srcAgent = snap && snap.agents ? snap.agents.find(function (a) { return a.id === sourceId; }) : null;
    const dstAgent = snap && snap.agents ? snap.agents.find(function (a) { return a.id === targetId; }) : null;
    const srcLabel = (srcAgent && srcAgent.name) || sourceId;
    const dstLabel = (dstAgent && dstAgent.name) || targetId;
    const defaultTrigger = (dstAgent && dstAgent.role === 'worker' && srcAgent && srcAgent.role === 'auditor')
      ? 'test_fail'
      : 'implementation_ready';
    const defaultRetries = defaultTrigger === 'test_fail' ? '3' : '';

    popEl.innerHTML = [
      '<div class="peer-pop-header">',
      '  <div class="peer-pop-route" title="' + escapeHtml(srcLabel + ' → ' + dstLabel) + '">',
      '    <span class="peer-pop-agent">' + escapeHtml(srcLabel) + '</span>',
      '    <span class="peer-pop-arrow">→</span>',
      '    <span class="peer-pop-agent">' + escapeHtml(dstLabel) + '</span>',
      '  </div>',
      '  <button type="button" class="peer-pop-close" id="btn-cancel-peer-drop" aria-label="Close">✕</button>',
      '</div>',
      '<div class="peer-pop-group-label">Structure</div>',
      '<div class="peer-pop-list">',
      '  <button type="button" class="peer-opt-card is-delegation" data-peer-choice="delegation">',
      '    <span class="peer-opt-swatch swatch-delegation"></span>',
      '    <span class="peer-opt-body">',
      '      <span class="peer-opt-title">Hierarchy Delegation</span>',
      '      <span class="peer-opt-sub">Supervisor → subagent task authority</span>',
      '    </span>',
      '    <span class="peer-opt-go">→</span>',
      '  </button>',
      '  <button type="button" class="peer-opt-card is-coworker" data-peer-choice="coworker">',
      '    <span class="peer-opt-swatch swatch-coworker"></span>',
      '    <span class="peer-opt-body">',
      '      <span class="peer-opt-title">Peer Co-Worker Sync</span>',
      '      <span class="peer-opt-sub">Bidirectional peer alignment</span>',
      '    </span>',
      '    <span class="peer-opt-go">⇄</span>',
      '  </button>',
      '</div>',
      '<div class="peer-pop-group-label">Workflow &amp; QA</div>',
      '<div class="peer-pop-list">',
      '  <button type="button" class="peer-opt-card is-handoff" data-peer-choice="quick-loop" data-loop-trigger="plan_ready" data-loop-action="handoff_to_next_stage" data-loop-retries="">',
      '    <span class="peer-opt-swatch swatch-handoff"></span>',
      '    <span class="peer-opt-body">',
      '      <span class="peer-opt-title">Stage Handoff <span class="peer-opt-tag">plan_ready</span></span>',
      '      <span class="peer-opt-sub">Pass artifact to next pipeline stage</span>',
      '    </span>',
      '    <span class="peer-opt-go">→</span>',
      '  </button>',
      '  <button type="button" class="peer-opt-card is-qa-submit" data-peer-choice="quick-loop" data-loop-trigger="implementation_ready" data-loop-action="submit_for_qa" data-loop-retries="">',
      '    <span class="peer-opt-swatch swatch-qa-submit"></span>',
      '    <span class="peer-opt-body">',
      '      <span class="peer-opt-title">Submit to QA <span class="peer-opt-tag">implementation_ready</span></span>',
      '      <span class="peer-opt-sub">Hand off completed work for audit</span>',
      '    </span>',
      '    <span class="peer-opt-go">→</span>',
      '  </button>',
      '  <button type="button" class="peer-opt-card is-qa-passed" data-peer-choice="quick-loop" data-loop-trigger="audit_passed" data-loop-action="trigger_release_delivery" data-loop-retries="">',
      '    <span class="peer-opt-swatch swatch-qa-passed"></span>',
      '    <span class="peer-opt-body">',
      '      <span class="peer-opt-title">QA Sign-Off <span class="peer-opt-tag">audit_passed</span></span>',
      '      <span class="peer-opt-sub">Trigger docs, changelog, or release</span>',
      '    </span>',
      '    <span class="peer-opt-go">→</span>',
      '  </button>',
      '  <button type="button" class="peer-opt-card is-fix-loop" data-peer-choice="quick-loop" data-loop-trigger="test_fail" data-loop-action="revise_and_resubmit" data-loop-retries="3" data-loop-on-max="escalate_to_supervisor">',
      '    <span class="peer-opt-swatch swatch-fix-loop"></span>',
      '    <span class="peer-opt-body">',
      '      <span class="peer-opt-title">Bounded Fix Loop <span class="peer-opt-tag">max 3×</span></span>',
      '      <span class="peer-opt-sub">Return failed tests for revision</span>',
      '    </span>',
      '    <span class="peer-opt-go">↻</span>',
      '  </button>',
      '  <button type="button" class="peer-opt-card is-escalation" data-peer-choice="quick-loop" data-loop-trigger="max_retries_exceeded" data-loop-action="escalate_to_supervisor" data-loop-retries="" data-loop-on-max="escalate_to_supervisor">',
      '    <span class="peer-opt-swatch swatch-escalation"></span>',
      '    <span class="peer-opt-body">',
      '      <span class="peer-opt-title">Escalation <span class="peer-opt-tag">max_retries_exceeded</span></span>',
      '      <span class="peer-opt-sub">Escalate blocked loop to supervisor</span>',
      '    </span>',
      '    <span class="peer-opt-go">↑</span>',
      '  </button>',
      '</div>',
      '<button type="button" class="peer-custom-toggle" id="btn-toggle-peer-custom" aria-expanded="false">⚙ Custom trigger or retries ▾</button>',
      '<div class="peer-custom-drawer hidden" id="peer-custom-drawer">',
      '  <div class="edge-cond-presets" style="margin-bottom:6px;">',
      '    <button type="button" class="edge-cond-preset-btn preset-handoff" data-peer-trigger="code_context_ready" data-peer-retries="" data-peer-action="handoff_to_next_stage">code_context_ready</button>',
      '    <button type="button" class="edge-cond-preset-btn preset-handoff" data-peer-trigger="requirements_ready" data-peer-retries="" data-peer-action="handoff_to_next_stage">requirements_ready</button>',
      '    <button type="button" class="edge-cond-preset-btn preset-handoff" data-peer-trigger="decision_ready" data-peer-retries="" data-peer-action="handoff_to_next_stage">decision_ready</button>',
      '    <button type="button" class="edge-cond-preset-btn preset-fix-loop" data-peer-trigger="review_reject" data-peer-retries="3" data-peer-action="revise_and_resubmit">review_reject</button>',
      '  </div>',
      '  <label class="peer-field-label">Trigger',
      '    <input type="text" class="studio-input" id="peer-loop-trigger" value="' + escapeHtml(defaultTrigger) + '" placeholder="e.g. plan_ready, test_fail" />',
      '  </label>',
      '  <div class="peer-custom-grid">',
      '    <label class="peer-field-label">Max Retries',
      '      <input type="number" class="studio-input" id="peer-loop-retries" value="' + escapeHtml(defaultRetries) + '" min="1" max="10" placeholder="none" />',
      '    </label>',
      '    <label class="peer-field-label">On Limit',
      '      <select class="studio-select" id="peer-loop-escalate">',
      '        <option value="escalate_to_supervisor" selected>Escalate</option>',
      '        <option value="halt">Halt</option>',
      '      </select>',
      '    </label>',
      '  </div>',
      '  <input type="hidden" id="peer-loop-action" value="' + (defaultTrigger === 'test_fail' ? 'revise_and_resubmit' : 'submit_for_qa') + '" />',
      '  <div class="inline-skill-actions" style="margin-top:6px;">',
      '    <button type="button" class="btn btn-compact btn-primary" id="btn-confirm-peer-feedback">Create Custom Loop</button>',
      '  </div>',
      '</div>'
    ].join('');

    popEl.classList.remove('hidden');
    clampPeerDropPopoverPosition(anchorX, anchorY);
  }

  function clampPeerDropPopoverPosition(anchorX, anchorY) {
    const popEl = document.getElementById('peer-drop-popover');
    const pane = document.getElementById('canvas-pane');
    if (!popEl || popEl.classList.contains('hidden')) {
      return;
    }
    const paneW = pane ? pane.clientWidth : 800;
    const paneH = pane ? pane.clientHeight : 600;
    const popW = popEl.offsetWidth || 320;
    const popH = popEl.offsetHeight || 480;
    const maxLeft = Math.max(12, paneW - popW - 12);
    const maxTop = Math.max(12, paneH - popH - 12);
    const curLeft = typeof anchorX === 'number' ? anchorX - Math.round(popW / 2) : (parseFloat(popEl.style.left) || 12);
    const curTop = typeof anchorY === 'number' ? anchorY - 20 : (parseFloat(popEl.style.top) || 12);
    popEl.style.left = Math.max(12, Math.min(maxLeft, Math.round(curLeft))) + 'px';
    popEl.style.top = Math.max(12, Math.min(maxTop, Math.round(curTop))) + 'px';
  }

  function closeFloatingMenus() {
    const ctxEl = document.getElementById('canvas-context-menu');
    if (ctxEl) {
      ctxEl.classList.add('hidden');
    }
    const exportMenu = document.getElementById('export-dropdown-menu');
    if (exportMenu) {
      exportMenu.classList.add('hidden');
      state.exportMenuOpen = false;
    }
    if (state.modelMenuOpen || state.modelSubmenuId) {
      state.modelMenuOpen = false;
      state.modelSubmenuId = null;
      const portal = document.getElementById('ag-model-menu-portal');
      if (portal) {
        portal.innerHTML = '';
      }
    }
    closeEdgeConditionPopover();
    closePeerDropPopover();
  }

  function findEnclosingGroupForNode(nodePos) {
    const groups = (state.layoutData && state.layoutData.groups) || [];
    for (let i = 0; i < groups.length; i++) {
      const b = groups[i].bounds;
      if (nodePos.x >= b.x && nodePos.x <= b.x + b.width && nodePos.y >= b.y && nodePos.y <= b.y + b.height) {
        return groups[i];
      }
    }
    return null;
  }

  function sanitizeMermaidId(id) {
    return String(id || 'node').replace(/[^a-zA-Z0-9_]/g, '_');
  }

  function generateMermaidDiagram() {
    const snap = state.snapshot;
    if (!snap || !snap.agents || snap.agents.length === 0) {
      return 'flowchart TD\n  empty["No agents configured"]';
    }

    const dir = state.layout === 'LR' ? 'LR' : 'TD';
    const lines = ['flowchart ' + dir];
    const groups = (state.layoutData && state.layoutData.groups) || [];
    const groupedNodes = new Map();
    const ungroupedAgents = [];

    groups.forEach(function (g) {
      groupedNodes.set(g.id, []);
    });

    snap.agents.forEach(function (agent) {
      let placed = false;
      if (state.cy) {
        const node = state.cy.getElementById(agent.id);
        if (node && node.length > 0) {
          const grp = findEnclosingGroupForNode(node.position());
          if (grp) {
            groupedNodes.get(grp.id).push(agent);
            placed = true;
          }
        }
      }
      if (!placed) {
        ungroupedAgents.push(agent);
      }
    });

    const formatNodeLine = function (agent, indent) {
      const mId = sanitizeMermaidId(agent.id);
      const label = (agent.name || agent.id).replace(/"/g, "'") + ' (' + agent.role.toUpperCase() + ')';
      return indent + mId + '["' + label + '"]';
    };

    groups.forEach(function (grp) {
      const list = groupedNodes.get(grp.id) || [];
      if (list.length === 0) {
        return;
      }
      lines.push('  subgraph ' + sanitizeMermaidId(grp.id) + ' ["' + grp.title.replace(/"/g, "'") + '"]');
      list.forEach(function (agent) {
        lines.push(formatNodeLine(agent, '    '));
      });
      lines.push('  end');
    });

    ungroupedAgents.forEach(function (agent) {
      lines.push(formatNodeLine(agent, '  '));
    });

    (snap.edges || []).forEach(function (edge) {
      const s = sanitizeMermaidId(edge.source);
      const t = sanitizeMermaidId(edge.target);
      if (edge.kind === 'coworker') {
        lines.push('  ' + s + ' <-. "co-worker" .-> ' + t);
      } else if (edge.kind === 'feedback') {
        const trig = edge.trigger || 'feedback';
        const suffix = (typeof edge.maxRetries === 'number' && edge.maxRetries > 0)
          ? ' (max ' + edge.maxRetries + 'x)'
          : '';
        lines.push('  ' + s + ' -. "' + (trig + suffix).replace(/"/g, "'") + '" .-> ' + t);
      } else if (edge.condition) {
        lines.push('  ' + s + ' -->|"' + edge.condition.replace(/"/g, "'") + '"| ' + t);
      } else {
        lines.push('  ' + s + ' --> ' + t);
      }
    });

    return lines.join('\n');
  }

  function openMermaidModal() {
    const modal = document.getElementById('mermaid-modal');
    const textarea = document.getElementById('mermaid-output-text');
    if (!modal || !textarea) {
      return;
    }
    textarea.value = generateMermaidDiagram();
    modal.classList.remove('hidden');
  }

  function exportTopologyAsSvg() {
    const snap = state.snapshot;
    if (!state.cy || !snap || !snap.agents || snap.agents.length === 0) {
      showToast('warning', 'Nothing to export yet.');
      return;
    }

    const groups = (state.layoutData && state.layoutData.groups) || [];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    state.cy.nodes().forEach(function (node) {
      const pos = node.position();
      const hw = (Number(node.data('width')) || 230) / 2;
      const hh = (Number(node.data('height')) || 100) / 2;
      minX = Math.min(minX, pos.x - hw);
      minY = Math.min(minY, pos.y - hh);
      maxX = Math.max(maxX, pos.x + hw);
      maxY = Math.max(maxY, pos.y + hh);
    });

    groups.forEach(function (g) {
      minX = Math.min(minX, g.bounds.x);
      minY = Math.min(minY, g.bounds.y);
      maxX = Math.max(maxX, g.bounds.x + g.bounds.width);
      maxY = Math.max(maxY, g.bounds.y + g.bounds.height);
    });

    const pad = 44;
    const vbX = minX - pad;
    const vbY = minY - pad;
    const vbW = Math.max(400, (maxX - minX) + pad * 2);
    const vbH = Math.max(300, (maxY - minY) + pad * 2);

    const groupColors = {
      'slate-blue': { fill: 'rgba(59,130,246,0.09)', stroke: '#3b82f6' },
      'emerald': { fill: 'rgba(16,185,129,0.09)', stroke: '#10b981' },
      'amber': { fill: 'rgba(245,158,11,0.09)', stroke: '#f59e0b' },
      'purple': { fill: 'rgba(168,85,247,0.09)', stroke: '#a855f7' },
      'rose': { fill: 'rgba(244,63,94,0.09)', stroke: '#f43f5e' }
    };

    const svgParts = [
      '<svg xmlns="http://www.w3.org/2000/svg" width="' + Math.round(vbW) + '" height="' + Math.round(vbH) + '" viewBox="' + vbX + ' ' + vbY + ' ' + vbW + ' ' + vbH + '">',
      '  <defs>',
      '    <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b"/></marker>',
      '    <marker id="arrow-feedback" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#f59e0b"/></marker>',
      '    <marker id="arrow-feedback-fail" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#fb7185"/></marker>',
      '  </defs>',
      '  <rect x="' + vbX + '" y="' + vbY + '" width="' + vbW + '" height="' + vbH + '" fill="#121417"/>'
    ];

    groups.forEach(function (g) {
      const pal = groupColors[g.color] || groupColors['slate-blue'];
      svgParts.push(
        '  <g>',
        '    <rect x="' + g.bounds.x + '" y="' + g.bounds.y + '" width="' + g.bounds.width + '" height="' + g.bounds.height + '" rx="12" fill="' + pal.fill + '" stroke="' + pal.stroke + '" stroke-width="1.5"/>',
        '    <text x="' + (g.bounds.x + 12) + '" y="' + (g.bounds.y + 19) + '" font-family="Segoe UI, sans-serif" font-size="12" font-weight="700" fill="#f3f4f6">' + escapeXml(g.title) + '</text>',
        '  </g>'
      );
    });

    (snap.edges || []).forEach(function (edge) {
      const sNode = state.cy.getElementById(edge.source);
      const tNode = state.cy.getElementById(edge.target);
      if (!sNode || !tNode || sNode.length === 0 || tNode.length === 0) {
        return;
      }
      const sp = sNode.position();
      const tp = tNode.position();
      const sHalfW = (Number(sNode.data('width')) || 230) / 2;
      const sHalfH = (Number(sNode.data('height')) || 100) / 2;
      const tHalfW = (Number(tNode.data('width')) || 230) / 2;
      const tHalfH = (Number(tNode.data('height')) || 100) / 2;

      if (edge.kind === 'coworker' || edge.kind === 'feedback') {
        const sPorts = state.layout === 'LR'
          ? [{ x: sp.x, y: sp.y - sHalfH }, { x: sp.x, y: sp.y + sHalfH }]
          : [{ x: sp.x - sHalfW, y: sp.y }, { x: sp.x + sHalfW, y: sp.y }];
        const tPorts = state.layout === 'LR'
          ? [{ x: tp.x, y: tp.y - tHalfH }, { x: tp.x, y: tp.y + tHalfH }]
          : [{ x: tp.x - tHalfW, y: tp.y }, { x: tp.x + tHalfW, y: tp.y }];
        let p1 = sPorts[1];
        let p2 = tPorts[0];
        let bestD = Infinity;
        sPorts.forEach(function (a) {
          tPorts.forEach(function (b) {
            const dist = Math.hypot(b.x - a.x, b.y - a.y);
            if (dist < bestD) {
              bestD = dist;
              p1 = a;
              p2 = b;
            }
          });
        });
        const dx = p2.x - p1.x;
        const dy = p2.y - p1.y;
        const len = Math.max(1, Math.hypot(dx, dy));
        const bow = edge.kind === 'coworker' ? -28 : 42;
        const cx = (p1.x + p2.x) / 2 + (-dy / len) * bow;
        const cy = (p1.y + p2.y) / 2 + (dx / len) * bow;
        const mx = 0.25 * p1.x + 0.5 * cx + 0.25 * p2.x;
        const my = 0.25 * p1.y + 0.5 * cy + 0.25 * p2.y;
        const dPeer = 'M ' + p1.x + ' ' + p1.y + ' Q ' + cx + ' ' + cy + ' ' + p2.x + ' ' + p2.y;
        if (edge.kind === 'coworker') {
          svgParts.push('  <path d="' + dPeer + '" stroke="#14b8a6" stroke-width="2" stroke-dasharray="6 4" fill="none"/>');
          svgParts.push(
            '  <rect x="' + (mx - 38) + '" y="' + (my - 10) + '" width="76" height="20" rx="10" fill="#0f292a" stroke="#14b8a6" stroke-width="1"/>',
            '  <text x="' + mx + '" y="' + (my + 4) + '" text-anchor="middle" font-family="Consolas, monospace" font-size="10.5" fill="#5eead4">⇄ co-worker</text>'
          );
        } else {
          const isFail = /\b(fail|reject|error|retry|fix)\b/.test(String(edge.trigger || '').toLowerCase()) || Boolean(edge.maxRetries && edge.maxRetries > 0);
          const strokeCol = edge.isUnboundedLoop ? '#f59e0b' : (isFail ? '#fb7185' : '#f59e0b');
          const markerRef = isFail ? 'url(#arrow-feedback-fail)' : 'url(#arrow-feedback)';
          const pillText = (edge.trigger || 'feedback') + (typeof edge.maxRetries === 'number' && edge.maxRetries > 0 ? ' · max ' + edge.maxRetries + 'x' : '');
          const pw = Math.max(68, pillText.length * 6.5 + 16);
          svgParts.push('  <path d="' + dPeer + '" stroke="' + strokeCol + '" stroke-width="2.2" stroke-dasharray="6 4" fill="none" marker-end="' + markerRef + '"/>');
          svgParts.push(
            '  <rect x="' + (mx - pw / 2) + '" y="' + (my - 10) + '" width="' + pw + '" height="20" rx="10" fill="#1e1712" stroke="' + strokeCol + '" stroke-width="1"/>',
            '  <text x="' + mx + '" y="' + (my + 4) + '" text-anchor="middle" font-family="Consolas, monospace" font-size="10.5" fill="#fde68a">' + escapeXml(pillText) + '</text>'
          );
        }
        return;
      }

      const x1 = state.layout === 'LR' ? sp.x + sHalfW : sp.x;
      const y1 = state.layout === 'LR' ? sp.y : sp.y + sHalfH;
      const x2 = state.layout === 'LR' ? tp.x - tHalfW : tp.x;
      const y2 = state.layout === 'LR' ? tp.y : tp.y - tHalfH;
      const d = buildComfyWirePath(x1, y1, x2, y2);
      svgParts.push('  <path d="' + d + '" stroke="#64748b" stroke-width="2" fill="none" marker-end="url(#arrow)"/>');
      if (edge.condition) {
        const mx = (x1 + x2) / 2;
        const my = (y1 + y2) / 2;
        const pw = Math.max(54, edge.condition.length * 6.5 + 14);
        svgParts.push(
          '  <rect x="' + (mx - pw / 2) + '" y="' + (my - 10) + '" width="' + pw + '" height="20" rx="10" fill="#161920" stroke="#3b82f6" stroke-width="1"/>',
          '  <text x="' + mx + '" y="' + (my + 4) + '" text-anchor="middle" font-family="Consolas, monospace" font-size="10.5" fill="#93c5fd">' + escapeXml(edge.condition) + '</text>'
        );
      }
    });

    snap.agents.forEach(function (agent) {
      const node = state.cy.getElementById(agent.id);
      if (!node || node.length === 0) {
        return;
      }
      const pos = node.position();
      const card = buildCardSvgContent(agent, false, false);
      const tx = pos.x - card.width / 2;
      const ty = pos.y - card.height / 2;
      svgParts.push('  <g transform="translate(' + tx + ',' + ty + ')">' + card.innerMarkup + '</g>');
    });

    svgParts.push('</svg>');
    vscode.postMessage({
      type: 'exportTopology',
      payload: { format: 'svg', data: svgParts.join('\n') }
    });
  }

  function exportTopologyAsPng() {
    if (!state.cy || !state.snapshot || !state.snapshot.agents || state.snapshot.agents.length === 0) {
      showToast('warning', 'Nothing to export yet.');
      return;
    }

    try {
      const dataUri = state.cy.png({
        output: 'base64uri',
        bg: '#121417',
        full: true,
        scale: 2
      });
      vscode.postMessage({
        type: 'exportTopology',
        payload: { format: 'png', data: dataUri }
      });
    } catch {
      showToast('error', 'Failed to render PNG snapshot.');
    }
  }

  function toggleShortcutsModal(forceOpen) {
    const modal = document.getElementById('shortcuts-modal');
    if (!modal) {
      return;
    }
    const nextOpen = typeof forceOpen === 'boolean' ? forceOpen : modal.classList.contains('hidden');
    state.shortcutsModalOpen = nextOpen;
    if (nextOpen) {
      modal.classList.remove('hidden');
    } else {
      modal.classList.add('hidden');
    }
  }

  function findPortDropTarget(clientX, clientY, drag) {
    const overlay = document.getElementById('port-overlay');
    if (!overlay || !state.cy || !state.snapshot) {
      return { targetId: null, isDisconnect: false };
    }
    const rect = overlay.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const zoom = state.cy.zoom();

    let matchedId = null;
    state.cy.nodes().forEach(function (node) {
      if (matchedId) {
        return;
      }
      const id = node.id();
      if (id === drag.originAgentId) {
        return;
      }
      const coords = getNodePortCoords(node, zoom);
      const pad = 16;
      const inBox =
        x >= coords.pos.x - coords.halfW - pad &&
        x <= coords.pos.x + coords.halfW + pad &&
        y >= coords.pos.y - coords.halfH - pad &&
        y <= coords.pos.y + coords.halfH + pad;
      if (inBox) {
        matchedId = id;
      }
    });

    if (!matchedId) {
      return { targetId: null, isDisconnect: false };
    }

    if (drag.mode === 'connect-out') {
      const alreadyConnected = (state.snapshot.edges || []).some(function (e) {
        return e.source === drag.sourceId && e.target === matchedId;
      });
      return { targetId: matchedId, isDisconnect: alreadyConnected };
    }

    return { targetId: matchedId, isDisconnect: false };
  }

  function clearSimulation(clearPrompt) {
    if (state.simulationTimer) {
      clearInterval(state.simulationTimer);
      state.simulationTimer = 0;
    }
    state.simulationResult = null;
    state.simulationRevealCount = 0;
    if (clearPrompt) {
      state.simulatorPrompt = '';
    }
    renderSimulatorDrawer();
    schedulePortOverlaySync();
  }

  function startSimulationReplay() {
    if (state.simulationTimer) {
      clearInterval(state.simulationTimer);
      state.simulationTimer = 0;
    }
    const steps = (state.simulationResult && state.simulationResult.steps) ? state.simulationResult.steps : [];
    if (steps.length === 0) {
      state.simulationRevealCount = 0;
      renderSimulatorDrawer();
      schedulePortOverlaySync();
      return;
    }

    state.simulationRevealCount = 1;
    renderSimulatorDrawer();
    schedulePortOverlaySync();

    if (steps.length <= 1) {
      return;
    }

    state.simulationTimer = setInterval(function () {
      if (state.simulationRevealCount >= steps.length) {
        clearInterval(state.simulationTimer);
        state.simulationTimer = 0;
        return;
      }
      state.simulationRevealCount += 1;
      renderSimulatorDrawer();
      schedulePortOverlaySync();
    }, 480);
  }

  function renderSimulatorDrawer() {
    const drawer = document.getElementById('simulator-drawer');
    if (!drawer) {
      return;
    }
    const snap = state.snapshot;
    const hasAgents = Boolean(snap && snap.agents && snap.agents.length > 0);
    if (!state.simulatorOpen || !hasAgents) {
      drawer.classList.add('hidden');
      return;
    }

    drawer.classList.remove('hidden');
    const sim = state.simulationResult;
    const stepsHtml = sim && Array.isArray(sim.steps) && sim.steps.length > 0
      ? '<div class="simulator-steps-row">' + sim.steps.map(function (step) {
        const isActive = step.step <= state.simulationRevealCount;
        const condText = step.condition ? ' (' + escapeHtml(step.condition) + ')' : '';
        const stepClass = 'simulator-step-chip' +
          (isActive ? ' active' : '') +
          (step.isRetryStep ? ' is-retry-step' : '') +
          (step.isPassStep ? ' is-pass-step' : '');
        return (
          '<button type="button" class="' + stepClass + '" data-sim-select-agent="' + escapeHtml(step.agentId) + '" title="' + escapeHtml(step.reason) + '">' +
          '<span class="simulator-step-num">' + escapeHtml(step.step) + '</span>' +
          '<span>' + escapeHtml(step.agentName || step.agentId) + condText + '</span>' +
          '</button>'
        );
      }).join('') + '</div>' +
      (sim.infoNote ? '<div class="hint-text" style="color:#fbbf24;margin-bottom:4px;">ℹ ' + escapeHtml(sim.infoNote) + '</div>' : '') +
      '<div class="hint-text">' + escapeHtml(sim.summary || '') + '</div>'
      : (sim ? '<div class="hint-text">' + escapeHtml(sim.summary || 'No matching route found.') + '</div>' : '<div class="hint-text">Enter a sample user request to trace how the topology routes work through orchestrators, conditions, skills, and auditors.</div>');

    drawer.innerHTML = [
      '<div class="simulator-header">',
      '  <span class="simulator-title">▶ Dry-Run Prompt Routing Simulator <span class="badge-note">Offline TF-IDF + Edges</span></span>',
      '  <div class="action-row">',
      sim && sim.steps && sim.steps.length > 0 ? '<button type="button" class="btn btn-compact" id="btn-replay-simulator">Replay</button>' : '',
      sim ? '<button type="button" class="btn btn-compact" id="btn-clear-simulator">Clear</button>' : '',
      '    <button type="button" class="btn-icon" id="btn-close-simulator" title="Hide simulator" aria-label="Hide simulator">✕</button>',
      '  </div>',
      '</div>',
      '<form class="simulator-form" id="simulator-form">',
      '  <input type="text" class="studio-input" id="simulator-prompt-input" value="' + escapeHtml(state.simulatorPrompt) + '" placeholder="e.g., Fix PostgreSQL RLS authentication tests and review security..." />',
      '  <label class="sim-failure-toggle" title="Simulate 1x test failure to trace retry / auditor loop"><input type="checkbox" id="sim-failure-checkbox"' + (state.simulateTestFailure ? ' checked' : '') + ' /> Simulate Test Failure (1×)</label>',
      '  <button type="submit" class="btn btn-primary btn-compact" id="btn-run-simulator">Simulate</button>',
      '</form>',
      stepsHtml
    ].join('');
  }

  function updateLiveToolbarPill() {
    const btn = document.getElementById('btn-toggle-live-viewer');
    if (!btn) {
      return;
    }
    const lt = state.liveTrace;
    const isEnabled = !lt || lt.enabled !== false;
    const lastTs = lt && lt.lastEventTs;
    const isActiveRecently = isEnabled && Boolean(lastTs && (Date.now() - lastTs) < 30000);
    btn.classList.toggle('is-on', isEnabled);
    btn.classList.toggle('is-off', !isEnabled);
    btn.classList.toggle('is-streaming', isActiveRecently);
    btn.setAttribute('aria-pressed', isEnabled ? 'true' : 'false');
    btn.title = isEnabled
      ? 'Live Execution Viewer is ON (click to turn off)'
      : 'Live Execution Viewer is OFF (click to turn on)';
    const labelEl = document.getElementById('live-viewer-label');
    if (labelEl) {
      labelEl.textContent = isActiveRecently ? 'LIVE' : (isEnabled ? 'Live: On' : 'Live: Off');
    }
  }

  function focusChangeModelForAgent(agentId) {
    if (!agentId) {
      return;
    }
    if (state.inspectorCollapsed) {
      state.inspectorCollapsed = false;
      const drawerEl = document.getElementById('inspector-drawer');
      if (drawerEl) {
        drawerEl.classList.remove('is-collapsed');
      }
      const toggleBtn = document.getElementById('btn-toggle-inspector');
      if (toggleBtn) {
        toggleBtn.textContent = '▸';
        toggleBtn.title = 'Minimize Details Panel';
        toggleBtn.setAttribute('aria-label', toggleBtn.title);
      }
    }
    selectAgent(agentId);
    if (state.cy) {
      const node = state.cy.getElementById(agentId);
      if (node && node.length > 0) {
        state.cy.animate({ center: { eles: node } }, { duration: 220 });
      }
    }
    setTimeout(function () {
      state.modelMenuOpen = true;
      state.modelSubmenuId = null;
      renderModelMenuPortal();
      const trigger = document.getElementById('btn-model-menu-trigger');
      if (trigger) {
        trigger.setAttribute('aria-expanded', 'true');
        trigger.focus();
      }
    }, 60);
  }

  function clearLiveTraceState() {
    const lt = state.liveTrace;
    if (!lt) {
      return;
    }
    Object.keys(lt.settleTimers || {}).forEach(function (k) {
      clearTimeout(lt.settleTimers[k]);
    });
    if (lt.livePillTimer) {
      clearTimeout(lt.livePillTimer);
    }
    lt.events = [];
    lt.nodeStates = {};
    lt.activeEdges = {};
    lt.lastEventTs = null;
    lt.settleTimers = {};
    lt.livePillTimer = 0;
    updateLiveToolbarPill();
    renderLiveTraceStrip();
    schedulePortOverlaySync();
  }

  function applyLiveTraceEvent(event) {
    if (!event || !event.agent) {
      return;
    }
    const lt = state.liveTrace;
    if (lt && lt.enabled === false) {
      return;
    }

    // New live event automatically resumes live highlights and clears dry-run highlights so they never conflict
    if (lt.pausedBySimulator) {
      lt.pausedBySimulator = false;
      if (state.simulationResult) {
        clearSimulation(false);
      }
    }

    const stepNum = typeof event.step === 'number' && event.step > 0 ? event.step : (lt.events.length + 1);
    const enriched = Object.assign({}, event, { step: stepNum });
    lt.events.push(enriched);
    if (lt.events.length > 60) {
      lt.events = lt.events.slice(-60);
    }
    lt.lastEventTs = Date.now();

    if (lt.settleTimers[event.agent]) {
      clearTimeout(lt.settleTimers[event.agent]);
      delete lt.settleTimers[event.agent];
    }

    lt.nodeStates[event.agent] = {
      agentId: event.agent,
      status: event.status,
      step: stepNum,
      updatedAt: event.ts || Date.now(),
      settled: false
    };

    if (event.status === 'verified' || event.status === 'completed') {
      Object.keys(lt.activeEdges).forEach(function (key) {
        const edge = lt.activeEdges[key];
        if (edge && (edge.from === event.agent || edge.to === event.agent)) {
          delete lt.activeEdges[key];
        }
      });
      // Settle verified/completed node into calm visited state after 4 seconds while keeping its numbered step badge
      lt.settleTimers[event.agent] = setTimeout(function () {
        if (lt.nodeStates[event.agent] && (lt.nodeStates[event.agent].status === 'verified' || lt.nodeStates[event.agent].status === 'completed')) {
          lt.nodeStates[event.agent].settled = true;
          schedulePortOverlaySync();
        }
      }, 4000);
    } else if (event.from && event.to && event.from !== event.to) {
      const edgeType = event.edgeType || (
        event.status === 'peer_sync'
          ? 'collaborates_with'
          : (event.status === 'test_fail' || event.status === 'implementation_ready' ? 'feedback_loops' : 'delegates_to')
      );
      const edgeKey = event.edgeId || (event.from + '->' + event.to + ':' + edgeType);
      lt.activeEdges[edgeKey] = {
        key: edgeKey,
        edgeId: event.edgeId,
        from: event.from,
        to: event.to,
        edgeType: edgeType,
        status: event.status,
        updatedAt: event.ts || Date.now()
      };
    }

    if (lt.livePillTimer) {
      clearTimeout(lt.livePillTimer);
    }
    updateLiveToolbarPill();
    lt.livePillTimer = setTimeout(function () {
      updateLiveToolbarPill();
    }, 30500);

    renderLiveTraceStrip();
    schedulePortOverlaySync();
  }

  function renderLiveTraceStrip() {
    const strip = document.getElementById('live-trace-strip');
    if (!strip) {
      return;
    }
    const lt = state.liveTrace;
    if (!lt || lt.enabled === false || !Array.isArray(lt.events) || lt.events.length === 0) {
      strip.classList.add('hidden');
      strip.innerHTML = '';
      return;
    }

    strip.classList.remove('hidden');
    strip.classList.toggle('is-collapsed', Boolean(lt.stripCollapsed));
    const snap = state.snapshot;
    const hasRule = Boolean(snap && snap.hasLiveTraceRule);

    const chipsHtml = lt.events.map(function (ev, idx) {
      const statusCls = 'live-chip-' + (ev.status || 'running');
      const statusLabel = ev.status && ev.status !== 'running' ? ' (' + ev.status.replace(/_/g, ' ') + ')' : '';
      const arrow = idx < lt.events.length - 1 ? '<span class="live-trace-arrow">→</span>' : '';
      return (
        '<button type="button" class="simulator-step-chip active ' + statusCls + '" data-live-select-agent="' + escapeHtml(ev.agent) + '" title="' + escapeHtml((ev.agentName || ev.agent) + ' · ' + ev.status) + '">' +
        '<span class="simulator-step-num">' + escapeHtml(ev.step) + '</span>' +
        '<span>' + escapeHtml(ev.agentName || ev.agent) + escapeHtml(statusLabel) + '</span>' +
        '</button>' + arrow
      );
    }).join('');

    const pausedHint = lt.pausedBySimulator
      ? '<span class="badge-note">Paused during Dry-Run</span>'
      : '';

    strip.innerHTML = [
      '<div class="live-trace-header">',
      '  <span class="live-trace-title"><span class="live-toolbar-dot"></span> Live Execution Trace <span class="badge-note">' + lt.events.length + ' step' + (lt.events.length === 1 ? '' : 's') + '</span> ' + pausedHint + '</span>',
      '  <div class="action-row">',
      !hasRule ? '<button type="button" class="btn btn-compact" id="btn-enable-live-trace-rule" title="Add Live Trace JSONL instruction to rules.md">Enable in rules.md</button>' : '',
      '    <button type="button" class="btn btn-compact" id="btn-clear-live-trace" title="Truncate .antigravity/live-trace.jsonl and reset highlights">Clear</button>',
      '    <button type="button" class="btn-icon" id="btn-toggle-live-trace-strip" title="' + (lt.stripCollapsed ? 'Expand Live Trace' : 'Collapse Live Trace') + '" aria-label="' + (lt.stripCollapsed ? 'Expand Live Trace' : 'Collapse Live Trace') + '">' + (lt.stripCollapsed ? '▴' : '▾') + '</button>',
      '  </div>',
      '</div>',
      lt.stripCollapsed ? '' : '<div class="simulator-steps-row live-trace-chips">' + chipsHtml + '</div>'
    ].join('');
  }

  function updateCanvasWireBar() {
    const barEl = document.getElementById('canvas-wire-bar');
    if (!barEl) {
      return;
    }

    const snap = state.snapshot;
    const hasAgents = Boolean(snap && snap.agents && snap.agents.length > 0);
    if (!hasAgents) {
      barEl.innerHTML = '';
      barEl.classList.add('hidden');
      return;
    }

    barEl.classList.remove('hidden');

    const selectedEdge = state.selectedEdgeId && snap.edges
      ? snap.edges.find(function (e) { return e.id === state.selectedEdgeId; })
      : null;

    const parts = [
      '<button type="button" class="btn btn-compact' + (state.connectMode ? ' btn-connect-active' : '') + '" id="btn-toggle-connect-mode" title="Wire Supervised By / Delegates To directly on canvas">',
      '  <span>' + (state.connectMode ? '✓ Wiring Mode' : '⇄ Connect Agents') + '</span>',
      '</button>'
    ];

    if (state.connectMode) {
      const hint = state.connectSourceId
        ? 'Supervisor: <strong>' + escapeHtml(state.connectSourceId) + '</strong> → click target Subordinate (Esc to cancel)'
        : 'Click Supervisor node, then click Subordinate node';
      parts.push('<span class="wire-bar-hint">' + hint + '</span>');
    } else if (selectedEdge) {
      if (selectedEdge.kind === 'coworker') {
        parts.push(
          '<span class="wire-bar-edge-pill">' +
          escapeHtml(selectedEdge.source) + ' ↔ ' + escapeHtml(selectedEdge.target) + ' (Co-Worker)' +
          '</span>' +
          '<button type="button" class="btn btn-compact btn-danger-outline" data-action="disconnect-edge" data-edge-kind="coworker" data-source-id="' + escapeHtml(selectedEdge.source) + '" data-target-id="' + escapeHtml(selectedEdge.target) + '">Disconnect</button>'
        );
      } else if (selectedEdge.kind === 'feedback') {
        const trigText = selectedEdge.trigger || 'feedback';
        const maxText = (typeof selectedEdge.maxRetries === 'number' && selectedEdge.maxRetries > 0)
          ? ' · max ' + selectedEdge.maxRetries + 'x'
          : (selectedEdge.isUnboundedLoop ? ' · ⚠ Unbounded' : '');
        parts.push(
          '<span class="wire-bar-edge-pill">' +
          escapeHtml(selectedEdge.source) + ' ~> ' + escapeHtml(selectedEdge.target) +
          '</span>' +
          '<button type="button" class="btn btn-compact" data-action="focus-edge-agent" data-source-id="' + escapeHtml(selectedEdge.source) + '" title="Edit feedback loop in inspector">' + escapeHtml(trigText + maxText) + '</button>' +
          '<button type="button" class="btn btn-compact btn-danger-outline" data-action="disconnect-edge" data-edge-kind="feedback" data-edge-trigger="' + escapeHtml(selectedEdge.trigger || '') + '" data-source-id="' + escapeHtml(selectedEdge.source) + '" data-target-id="' + escapeHtml(selectedEdge.target) + '">Disconnect</button>'
        );
      } else {
        const condBadge = selectedEdge.condition
          ? '<button type="button" class="btn btn-compact" data-action="edit-edge-condition" data-edge-id="' + escapeHtml(selectedEdge.id) + '" data-source-id="' + escapeHtml(selectedEdge.source) + '" data-target-id="' + escapeHtml(selectedEdge.target) + '" title="Edit edge condition">Cond: ' + escapeHtml(selectedEdge.condition) + '</button>'
          : '<button type="button" class="btn btn-compact" data-action="edit-edge-condition" data-edge-id="' + escapeHtml(selectedEdge.id) + '" data-source-id="' + escapeHtml(selectedEdge.source) + '" data-target-id="' + escapeHtml(selectedEdge.target) + '" title="Add edge condition">+ Condition</button>';
        parts.push(
          '<span class="wire-bar-edge-pill">' +
          escapeHtml(selectedEdge.source) + ' → ' + escapeHtml(selectedEdge.target) +
          '</span>' +
          condBadge +
          '<button type="button" class="btn btn-compact btn-danger-outline" data-action="disconnect-edge" data-edge-kind="delegation" data-source-id="' + escapeHtml(selectedEdge.source) + '" data-target-id="' + escapeHtml(selectedEdge.target) + '">Disconnect</button>'
        );
      }
    } else {
      parts.push('<span class="wire-bar-hint">Click an arrow to disconnect, or use Connect Agents to wire</span>');
    }

    const activePulseCount = (state.pulse && Array.isArray(state.pulse.activeAgents))
      ? state.pulse.activeAgents.length
      : 0;
    if (activePulseCount > 0) {
      const lastMsg = state.pulse.lastEvent && state.pulse.lastEvent.agentId
        ? 'Active: ' + state.pulse.lastEvent.agentId
        : activePulseCount + ' active in logs';
      parts.push(
        '<span class="pulse-live-badge" title="' + escapeHtml(lastMsg) + '">' +
        '<span class="pulse-live-dot"></span>' +
        escapeHtml(activePulseCount + ' Live') +
        '</span>'
      );
    }

    parts.push(
      '<button type="button" class="btn btn-compact' + (state.simulatorOpen ? ' btn-connect-active' : '') + '" id="btn-toggle-simulator" title="Dry-run prompt routing across agents &amp; conditions">' +
      '  <span>▶ Simulate Prompt</span>' +
      '</button>'
    );

    barEl.innerHTML = parts.join('');
  }

  function updateDirtyBadge() {
    const badge = document.getElementById('dirty-badge');
    if (!badge) {
      return;
    }
    if (state.isDirtyEditor) {
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
  }

  function renderUnselectedInspector(snap) {
    const hasAgents = Boolean(snap && snap.agents && snap.agents.length > 0);
    const roleDraft = (state.aiParentDraft === 'orchestrator' || state.aiParentDraft === 'auditor' || state.aiParentDraft === 'worker')
      ? state.aiParentDraft
      : 'auto';
    const roleOptions = [
      '<option value="auto"' + (roleDraft === 'auto' ? ' selected' : '') + '>Let Gemini Decide</option>',
      '<option value="orchestrator"' + (roleDraft === 'orchestrator' ? ' selected' : '') + '>Orchestrator</option>',
      '<option value="auditor"' + (roleDraft === 'auditor' ? ' selected' : '') + '>Auditor</option>',
      '<option value="worker"' + (roleDraft === 'worker' ? ' selected' : '') + '>Worker</option>'
    ].join('');

    const title = hasAgents ? 'Select an Agent Node' : 'Workspace Inspector';
    const subtitle = hasAgents
      ? 'Click any agent card on the topology canvas to inspect and edit it, or describe a new agent below to generate.'
      : 'No agents exist yet. Describe your first agent below to create it directly on the canvas.';

    return [
      '<div class="inspector-unselected-wrap">',
      '  <div class="inspector-placeholder compact">',
      '    <div class="inspector-placeholder-icon">',
      '      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M5 12h14M12 5l7 7-7 7"/></svg>',
      '    </div>',
      '    <h3>' + title + '</h3>',
      '    <p>' + subtitle + '</p>',
      '  </div>',
      '  <section class="ai-generator-card">',
      '    <div class="ai-generator-header">',
      '      <h4 class="ai-generator-title">Create Agent(s) from Prompt</h4>',
      '    </div>',
      '    <form id="ai-agent-form" class="ai-generator-form">',
      '      <textarea id="ai-agent-prompt" class="studio-textarea ai-prompt-input" placeholder="Describe one agent or a team (e.g., \'Create a Stripe webhook auditor that reports to manager\' OR \'Create a feature squad: lead architect, backend worker, and QA auditor with a 3-retry test_fail loop\')..."' + (state.isAiGenerating ? ' disabled' : '') + '>' + escapeHtml(state.aiPromptDraft) + '</textarea>',
      '      <select id="ai-agent-parent" class="studio-select"' + (state.isAiGenerating ? ' disabled' : '') + ' aria-label="Agent role mode">' + roleOptions + '</select>',
      '      <div class="ai-generator-actions">',
      '        <button type="submit" class="btn btn-primary ai-generate-btn" id="btn-ai-generate-agent"' + (state.isAiGenerating ? ' disabled' : '') + '>' + (state.isAiGenerating ? 'Generating…' : '✨ Generate Agent(s)') + '</button>',
      '        <button type="button" class="btn" id="btn-open-manual-new-agent"' + (state.isAiGenerating ? ' disabled' : '') + '>+ Manual</button>',
      '      </div>',
      '    </form>',
      '  </section>',
      '  <section class="ai-generator-card">',
      '    <div class="ai-generator-header">',
      '      <h4 class="ai-generator-title">' + (snap && snap.rulesPath ? 'Edit rules.md with AI' : 'Create rules.md with AI') + '</h4>',
      '    </div>',
      '    <form id="ai-rules-form" class="ai-generator-form">',
      '      <textarea id="ai-rules-prompt" class="studio-textarea ai-prompt-input" placeholder="Describe workspace guardrails to add or edit in ' + escapeHtml((snap && snap.rulesPath) || '.antigravity/rules.md') + ' (e.g., Require vitest before merge and forbid hardcoded secrets)..."' + (state.isAiGeneratingRules ? ' disabled' : '') + '>' + escapeHtml(state.aiRulesPromptDraft) + '</textarea>',
      '      <div class="ai-generator-actions">',
      '        <button type="submit" class="btn btn-primary ai-generate-btn" id="btn-ai-generate-rules"' + (state.isAiGeneratingRules ? ' disabled' : '') + '>' + (state.isAiGeneratingRules ? 'Updating rules.md…' : (snap && snap.rulesPath ? '✨ Update rules.md' : '✨ Create rules.md')) + '</button>',
      '        <button type="button" class="btn" id="btn-open-rules-inline"' + (state.isAiGeneratingRules ? ' disabled' : '') + '>Open rules.md</button>',
      '      </div>',
      '    </form>',
      '  </section>',
      '</div>'
    ].join('');
  }

  function renderInspector() {
    const dynamicEl = document.getElementById('inspector-dynamic');
    const codeSectionEl = document.getElementById('inspector-code-section');
    const editorEl = document.getElementById('agent-code-editor');
    if (!dynamicEl || !codeSectionEl || !editorEl) {
      return;
    }

    const snap = state.snapshot;
    const agent = getSelectedAgent();

    if (!snap || !snap.agents || snap.agents.length === 0 || !agent) {
      state.renderedAgentId = null;
      state.isDirtyEditor = false;
      editorEl.value = '';
      codeSectionEl.classList.add('hidden');
      updateDirtyBadge();
      dynamicEl.innerHTML = renderUnselectedInspector(snap);
      return;
    }

    const roleClass = 'role-pill-' + agent.role;
    const roleLabel = getRoleConfig(agent.role).label;

    const otherAgents = (snap.agents || []).filter(function (a) {
      return a.id !== agent.id;
    });

    const supervisorIds = [];
    if (agent.supervisedBy) {
      supervisorIds.push(agent.supervisedBy);
    }
    (snap.edges || []).forEach(function (edge) {
      if ((!edge.kind || edge.kind === 'delegation') && edge.target === agent.id && edge.source !== agent.id) {
        if (supervisorIds.indexOf(edge.source) === -1) {
          supervisorIds.push(edge.source);
        }
      }
    });

    const supervisedMarkup = supervisorIds.length === 0
      ? '<span class="hierarchy-chip muted">none</span>'
      : (
          '<button type="button" class="hierarchy-chip clickable" data-select-agent="' + escapeHtml(supervisorIds[0]) + '">' + escapeHtml(supervisorIds[0]) + '</button>' +
          (supervisorIds.length > 1
            ? '<span class="supervisor-overflow-wrap">' +
              '  <button type="button" class="supervisor-overflow-btn" id="btn-supervisor-overflow" title="Show ' + (supervisorIds.length - 1) + ' more supervisor(s)" aria-expanded="' + (state.supervisorOverflowOpen ? 'true' : 'false') + '">+' + (supervisorIds.length - 1) + '</button>' +
              '  <div class="supervisor-overflow-menu' + (state.supervisorOverflowOpen ? '' : ' hidden') + '" id="supervisor-overflow-menu">' +
              supervisorIds.slice(1).map(function (supId) {
                return '<button type="button" class="supervisor-overflow-item" data-select-agent="' + escapeHtml(supId) + '">' + escapeHtml(supId) + '</button>';
              }).join('') +
              '  </div>' +
              '</span>'
            : '')
        );

    const delegatesMarkup = (agent.delegatesTo && agent.delegatesTo.length > 0)
      ? agent.delegatesTo.map(function (childId) {
          return '<span class="hierarchy-chip-group">' +
            '<button type="button" class="hierarchy-chip clickable" data-select-agent="' + escapeHtml(childId) + '">' + escapeHtml(childId) + '</button>' +
            '<button type="button" class="hierarchy-chip-remove" title="Remove delegation to ' + escapeHtml(childId) + '" aria-label="Remove delegation to ' + escapeHtml(childId) + '" data-action="remove-delegation" data-target-id="' + escapeHtml(childId) + '">×</button>' +
          '</span>';
        }).join('')
      : '<span class="hierarchy-chip muted">none</span>';

    const currentModel = (agent.model && String(agent.model).trim()) ? String(agent.model).trim() : 'auto';
    const currentThinking = (agent.thinkingLevel && String(agent.thinkingLevel).trim().toLowerCase()) || 'auto';

    function getThinkingLabel(val) {
      const found = THINKING_LEVELS.find(function (t) { return t.value === val; });
      return found ? found.label : 'Auto';
    }

    const availableModels = getMergedAvailableModels(snap, agent);

    const activeModelMeta = availableModels.find(function (m) { return m.id.toLowerCase() === currentModel.toLowerCase(); });
    const activeModelName = activeModelMeta ? activeModelMeta.name : (currentModel === 'auto' ? 'Auto' : currentModel);
    const activeVendor = activeModelMeta
      ? activeModelMeta.vendor
      : (currentModel.toLowerCase().indexOf('claude') !== -1 ? 'anthropic' : (currentModel.toLowerCase().indexOf('gemini') !== -1 ? 'gemini' : 'auto'));
    const showCustomModelInput = Boolean(state.customModelMode);
    const customInputInitialValue = currentModel === 'auto' ? '' : currentModel;
    const customInputPlaceholder = 'e.g. gemini-4-pro';
    const thinkingBadgeText = currentThinking !== 'auto' ? getThinkingLabel(currentThinking) : '';

    const modelSelectorMarkup =
      '<div class="ag-model-picker" id="ag-model-picker">' +
      '  <span class="ag-model-label">Model:</span>' +
      '  <div class="ag-model-trigger-wrap">' +
      '    <button type="button" class="ag-model-trigger" id="btn-model-menu-trigger" aria-expanded="' + (state.modelMenuOpen ? 'true' : 'false') + '">' +
      getModelVendorIconSvg(activeVendor) +
      '      <span class="ag-model-trigger-name">' + escapeHtml(activeModelName) + '</span>' +
      (thinkingBadgeText ? '<span class="ag-model-trigger-thinking">' + escapeHtml(thinkingBadgeText) + '</span>' : '') +
      '      <span class="ag-model-trigger-caret">▾</span>' +
      '    </button>' +
      '  </div>' +
      '</div>' +
      (showCustomModelInput
        ? '<div class="model-selector-row">' +
          '  <input type="text" id="input-agent-model-custom" class="studio-input model-custom-input" value="' + escapeHtml(customInputInitialValue) + '" placeholder="' + escapeHtml(customInputPlaceholder) + '" aria-label="Custom model name" />' +
          '  <button type="button" class="btn btn-compact btn-primary" id="btn-apply-custom-model">Set</button>' +
          '  <button type="button" class="btn btn-compact" id="btn-cancel-custom-model">Cancel</button>' +
          '</div>'
        : '');

    const thinkingSelectorMarkup = '';

    // Render portal menu after inspector DOM is updated
    setTimeout(function () {
      renderModelMenuPortal();
    }, 0);

    const assignedSkills = agent.skills || [];
    const assignedPathSet = new Set(assignedSkills.map(function (s) {
      return normalizePath(s.relativePath);
    }));

    const skillCardsMarkup = assignedSkills.length > 0
      ? assignedSkills.map(function (skill) {
          const isMissing = skill.exists === false;
          const descText = skill.description
            ? skill.description
            : (isMissing ? 'Missing file on disk (' + skill.relativePath + ')' : 'No description provided');

          const cloneBtn = (!isMissing && skill.scope === 'global')
            ? '<button type="button" class="btn btn-compact btn-clone-ws" title="Clone global skill into workspace and switch reference" data-action="clone-skill" data-skill-path="' + escapeHtml(skill.relativePath) + '">Clone to Workspace</button>'
            : '';

          const actionsHtml = isMissing
            ? '<button type="button" class="btn btn-compact btn-amber" data-action="create-missing-skill" data-skill-path="' + escapeHtml(skill.relativePath) + '">Create SKILL.md</button>' +
              '<button type="button" class="btn-icon btn-danger" title="Remove skill from agent" aria-label="Remove skill" data-action="remove-skill" data-skill-path="' + escapeHtml(skill.relativePath) + '">' +
              '  <svg class="svg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 4.5h10M6 4.5V3h4v1.5M5 4.5l.5 8.5h5L11 4.5"/></svg>' +
              '</button>'
            : cloneBtn +
              '<button type="button" class="btn-icon" title="Open skill file" aria-label="Open skill file" data-action="open-skill" data-abs-path="' + escapeHtml(skill.absolutePath) + '">' +
              '  <svg class="svg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M6.5 3.5H3.5v9h9v-3M9.5 2.5h4v4M13.5 2.5L7.5 8.5"/></svg>' +
              '</button>' +
              '<button type="button" class="btn-icon btn-danger" title="Remove skill from agent" aria-label="Remove skill" data-action="remove-skill" data-skill-path="' + escapeHtml(skill.relativePath) + '">' +
              '  <svg class="svg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 4.5h10M6 4.5V3h4v1.5M5 4.5l.5 8.5h5L11 4.5"/></svg>' +
              '</button>';

          return [
            '<div class="skill-card' + (isMissing ? ' skill-missing' : '') + '">',
            '  <div class="skill-info">',
            '    <div class="skill-top-line">',
            '      <span class="skill-name">' + escapeHtml(skill.name || skill.id) + '</span>',
            '      <span class="skill-category-pill">' + escapeHtml(skill.category || 'General') + '</span>',
            skill.scope === 'global' ? '<span class="skill-scope-pill skill-scope-global">Computer</span>' : '<span class="skill-scope-pill skill-scope-workspace">Workspace</span>',
            isMissing ? '<span class="skill-missing-badge">Missing</span>' : '',
            '    </div>',
            '    <div class="skill-desc" title="' + escapeHtml(descText) + '">' + escapeHtml(descText) + '</div>',
            '  </div>',
            '  <div class="skill-actions">' + actionsHtml + '</div>',
            '</div>'
          ].join('');
        }).join('')
      : '<div class="muted-empty-note">No scoped skills assigned to this agent yet.</div>';

    const workspaceUnassigned = (snap.allSkills || []).filter(function (s) {
      return s.exists !== false && !assignedPathSet.has(normalizePath(s.relativePath));
    });
    const computerUnassigned = (snap.globalSkills || []).filter(function (s) {
      return s.exists !== false && !assignedPathSet.has(normalizePath(s.relativePath));
    });
    const totalUnassignedCount = workspaceUnassigned.length + computerUnassigned.length;

    // Merge configured workspace + global Antigravity MCP servers with any agent-specific server IDs
    const mcpMap = new Map();
    (snap.allMcpServers || []).forEach(function (srv) {
      mcpMap.set(srv.id, srv);
    });
    (snap.globalMcpServers || []).forEach(function (srv) {
      if (!mcpMap.has(srv.id)) {
        mcpMap.set(srv.id, srv);
      }
    });
    (agent.mcpServers || []).forEach(function (srvId) {
      if (!mcpMap.has(srvId)) {
        mcpMap.set(srvId, { id: srvId, disabled: false });
      }
    });
    const mcpList = Array.from(mcpMap.values());
    const enabledMcpSet = new Set(agent.mcpServers || []);

    const mcpMarkup = mcpList.length > 0
      ? mcpList.map(function (srv) {
          const isEnabled = enabledMcpSet.has(srv.id);
          const health = state.mcpHealthResults ? state.mcpHealthResults[srv.id] : null;
          const healthDot = health
            ? '<span class="mcp-health-dot mcp-health-' + escapeHtml(health.status) + '" title="' + escapeHtml(health.summary + (health.details ? ' — ' + health.details : '')) + '"></span>'
            : '';
          const sourceHint = srv.sourcePath ? ' (' + srv.sourcePath + ')' : '';
          const healthHint = health ? ' • Health: ' + health.summary + (health.details ? ' (' + health.details + ')' : '') : '';
          const titleAttr = srv.disabled
            ? ' title="Disabled in mcp_config.json' + escapeHtml(sourceHint + healthHint) + '"'
            : ' title="' + escapeHtml((srv.sourcePath || srv.id) + healthHint) + '"';
          return [
            '<button type="button" class="mcp-pill' + (isEnabled ? ' enabled' : '') + '" data-action="toggle-mcp" data-server-id="' + escapeHtml(srv.id) + '" data-enabled="' + (isEnabled ? 'true' : 'false') + '"' + titleAttr + '>',
            '  <span class="mcp-pill-check">' + (isEnabled ? '✓' : '') + '</span>',
            healthDot,
            '  <span>' + escapeHtml(srv.id) + '</span>',
            srv.disabled ? '<span class="mcp-config-disabled-tag">(off)</span>' : '',
            '</button>'
          ].join('');
        }).join('')
      : '<div class="muted-empty-note">No MCP servers configured in <code>.agents/mcp_config.json</code>, <code>.antigravity/mcp_config.json</code>, or <code>~/.gemini/config/mcp_config.json</code>.</div>';

    const workspaceRules = snap.workspaceRules || [];
    const agentAlignments = (snap.ruleAlignments && snap.ruleAlignments[agent.id]) || {};
    const rulesMarkup = workspaceRules.length > 0
      ? '<div class="rules-chip-list">' +
        workspaceRules.map(function (rule) {
          const status = agentAlignments[rule.id] || 'neutral';
          const statusLabel = status === 'referenced' ? 'Aligned' : (status === 'overridden' ? '⚠ Override' : 'Uncited');
          const citeBtn = status === 'neutral'
            ? '<button type="button" class="btn btn-compact" data-action="cite-rule" data-rule-text="' + escapeHtml(rule.text) + '" title="Insert citation into Agent Code">+ Cite</button>'
            : '';
          return [
            '<div class="rule-chip-item rule-' + escapeHtml(status) + '">',
            '  <div class="rule-chip-meta">',
            '    <span class="rule-chip-section">' + escapeHtml(rule.section) + '</span>',
            '    <span class="rule-chip-text">' + escapeHtml(rule.text) + '</span>',
            '  </div>',
            '  <div style="display:flex;align-items:center;gap:4px;">',
            citeBtn,
            '    <span class="rule-status-tag rule-status-' + escapeHtml(status) + '">' + escapeHtml(statusLabel) + '</span>',
            '  </div>',
            '</div>'
          ].join('');
        }).join('') +
        '</div>'
      : '<div class="muted-empty-note">No <code>rules.md</code> rules found yet. Click <strong>Open rules.md</strong> to define global guardrails.</div>';

    let pendingRef = '';
    if (state.pendingRefinement && state.pendingRefinement.agentId === agent.id) {
      const refData = state.pendingRefinement;
      if (refData.aiFailed) {
        pendingRef = [
          '<div class="refine-error-banner">',
          '  <div class="refine-error-banner-title">⚠ AI Refinement Failed</div>',
          '  <p class="refinement-assessment" style="margin:0 0 6px 0;">AI did not complete refinement and was NOT silently replaced with an offline heuristic.</p>',
          '  <div class="refine-error-diagnostic">' + escapeHtml(refData.diagnosticError || 'Unknown AI transport error.') + '</div>',
          '  <div class="refine-error-actions">',
          '    <button type="button" class="btn btn-compact btn-primary" id="btn-retry-single-refine">↻ Retry AI Refine</button>',
          '    <button type="button" class="btn btn-compact" id="btn-fallback-single-refine">Run Offline Heuristic</button>',
          '    <button type="button" class="btn btn-compact" id="btn-dismiss-refinement">Dismiss</button>',
          '  </div>',
          '</div>'
        ].join('');
      } else {
        const needsUpdate = refData.needsUpdate !== false;
        const headLabel = needsUpdate
          ? '✨ Update Recommended (' + escapeHtml(refData.source || 'AI') + ')'
          : '✓ Agent Instructions Look Solid (' + escapeHtml(refData.source || 'AI') + ')';
        const assessmentHtml = refData.assessment
          ? '<p class="refinement-assessment">' + escapeHtml(refData.assessment) + '</p>'
          : '';
        const notesHtml = Array.isArray(refData.teamworkNotes) && refData.teamworkNotes.length > 0
          ? '<ul class="refinement-notes">' + refData.teamworkNotes.map(function (n) {
            return '<li>' + escapeHtml(n) + '</li>';
          }).join('') + '</ul>'
          : '';
        const attachedSet = new Set((agent.skills || []).map(function (s) { return s.relativePath; }));
        const recsHtml = Array.isArray(refData.recommendedSkills) && refData.recommendedSkills.length > 0
          ? '<div class="refinement-rec-list">' +
            '<span class="refinement-rec-title">Recommended Skills for Tasks &amp; Teamwork</span>' +
            refData.recommendedSkills.map(function (rec) {
              const isAlready = attachedSet.has(rec.relativePath);
              return '<div class="refinement-rec-item">' +
                '<div class="refinement-rec-info">' +
                '  <span class="refinement-rec-name">' + escapeHtml(rec.name || rec.relativePath) + '</span>' +
                '  <span class="refinement-rec-reason">' + escapeHtml(rec.reason || '') + '</span>' +
                '</div>' +
                (isAlready
                  ? '<span class="badge-note">✓ Attached</span>'
                  : '<button type="button" class="btn btn-compact btn-primary" data-action="attach-recommended-skill" data-skill-path="' + escapeHtml(rec.relativePath) + '">+ Attach</button>') +
                '</div>';
            }).join('') +
            '</div>'
          : '';
        const hasDiff = (refData.proposedContent || '').trim() !== (agent.rawContent || '').trim();
        pendingRef = '<div class="refinement-banner">' +
          '<div class="refinement-banner-head">' +
          '  <strong>' + headLabel + '</strong>' +
          '  <div class="refinement-banner-actions">' +
          (hasDiff ? '    <button type="button" class="btn btn-compact btn-primary" id="btn-apply-refinement">Apply Code Changes</button>' : '') +
          '    <button type="button" class="btn btn-compact" id="btn-dismiss-refinement">Dismiss</button>' +
          '  </div>' +
          '</div>' +
          assessmentHtml +
          notesHtml +
          recsHtml +
          '</div>';
      }
    }

    const coworkerIds = Array.isArray(agent.collaboratesWith) ? agent.collaboratesWith : [];
    const coworkerSet = new Set(coworkerIds);
    const availableCoworkers = (snap.agents || []).filter(function (a) {
      return a.id !== agent.id && !coworkerSet.has(a.id);
    });
    const coworkerChipsHtml = coworkerIds.length > 0
      ? coworkerIds.map(function (cid) {
          const peerAgent = (snap.agents || []).find(function (a) { return a.id === cid; });
          const peerLabel = (peerAgent && peerAgent.name) || cid;
          return '<span class="hierarchy-chip-group">' +
            '<button type="button" class="hierarchy-chip is-peer clickable" data-select-agent="' + escapeHtml(cid) + '">⇄ ' + escapeHtml(peerLabel) + '</button>' +
            '<button type="button" class="hierarchy-chip-remove" data-action="remove-coworker" data-target-id="' + escapeHtml(cid) + '" title="Remove co-worker ' + escapeHtml(cid) + '" aria-label="Remove co-worker ' + escapeHtml(cid) + '">×</button>' +
          '</span>';
        }).join('')
      : '<span class="hierarchy-chip muted">none</span>';

    const outgoingLoops = Array.isArray(agent.feedbackLoops) ? agent.feedbackLoops : [];
    const incomingLoopEdges = (snap.edges || []).filter(function (e) {
      return e.kind === 'feedback' && e.target === agent.id;
    });
    const loopOtherAgents = (snap.agents || []).filter(function (a) { return a.id !== agent.id; });
    const unboundedCount = outgoingLoops.filter(function (lp) {
      const mEdge = (snap.edges || []).find(function (e) {
        return e.kind === 'feedback' && e.source === agent.id && e.target === lp.target && (!lp.trigger || e.trigger === lp.trigger);
      });
      return Boolean(lp.isUnboundedLoop || (mEdge && mEdge.isUnboundedLoop));
    }).length;

    const outgoingLoopsHtml = outgoingLoops.length > 0
      ? '<div class="loop-editor-list">' + outgoingLoops.map(function (loop, idx) {
          const targetAgent = (snap.agents || []).find(function (a) { return a.id === loop.target; });
          const targetLabel = (targetAgent && targetAgent.name) || loop.target;
          const edgeObj = (snap.edges || []).find(function (e) {
            return e.kind === 'feedback' && e.source === agent.id && e.target === loop.target && (!loop.trigger || e.trigger === loop.trigger);
          });
          const isUnbounded = Boolean(loop.isUnboundedLoop || (edgeObj && edgeObj.isUnboundedLoop));
          const escVal = loop.onMaxRetries === 'halt' ? 'halt' : 'escalate_to_supervisor';
          const retriesVal = typeof loop.maxRetries === 'number' && loop.maxRetries > 0 ? String(loop.maxRetries) : '';
          return [
            '<div class="loop-editor-card' + (isUnbounded ? ' is-unbounded' : '') + '" data-loop-card="' + idx + '" data-orig-target="' + escapeHtml(loop.target) + '" data-orig-trigger="' + escapeHtml(loop.trigger || '') + '">',
            '  <div class="loop-card-top">',
            '    <span class="loop-route-pill">' + escapeHtml(agent.id) + ' ~&gt; ' + escapeHtml(loop.target) + '</span>',
            '    <button type="button" class="hierarchy-chip clickable" data-select-agent="' + escapeHtml(loop.target) + '"><strong>' + escapeHtml(targetLabel) + '</strong></button>',
            isUnbounded ? '    <span class="unbounded-warning-badge" title="Feedback cycle has no finite max_retries">⚠ Unbounded loop</span>' : '',
            '    <div class="action-row">',
            '      <button type="button" class="btn btn-compact btn-primary" data-action="save-feedback-loop" data-orig-target="' + escapeHtml(loop.target) + '" data-loop-index="' + idx + '">Save</button>',
            '      <button type="button" class="btn-icon btn-danger" data-action="remove-feedback-loop" data-target-id="' + escapeHtml(loop.target) + '" data-trigger="' + escapeHtml(loop.trigger || '') + '" title="Remove feedback loop" aria-label="Remove feedback loop">✕</button>',
            '    </div>',
            '  </div>',
            '  <div class="loop-card-grid">',
            '    <label class="loop-field-label">Target<select class="studio-select" data-loop-field="target">' +
              loopOtherAgents.map(function (a) {
                return '<option value="' + escapeHtml(a.id) + '"' + (a.id === loop.target ? ' selected' : '') + '>' + escapeHtml(a.name || a.id) + ' (' + escapeHtml(a.id) + ')</option>';
              }).join('') +
            '</select></label>',
            '    <label class="loop-field-label">Trigger<input type="text" class="studio-input" data-loop-field="trigger" value="' + escapeHtml(loop.trigger || '') + '" placeholder="test_fail" /></label>',
            '    <label class="loop-field-label">Action<input type="text" class="studio-input" data-loop-field="action" value="' + escapeHtml(loop.action || '') + '" placeholder="revise_and_resubmit" /></label>',
            '    <label class="loop-field-label">Max Retries (1-10)<input type="number" class="studio-input" data-loop-field="maxRetries" value="' + escapeHtml(retriesVal) + '" min="1" max="10" placeholder="3" /></label>',
            '    <label class="loop-field-label loop-full">On Max Retries<select class="studio-select" data-loop-field="onMaxRetries">' +
              '<option value="escalate_to_supervisor"' + (escVal === 'escalate_to_supervisor' ? ' selected' : '') + '>Escalate to supervisor (escalate_to_supervisor)</option>' +
              '<option value="halt"' + (escVal === 'halt' ? ' selected' : '') + '>Halt (halt)</option>' +
            '</select></label>',
            '  </div>',
            '</div>'
          ].join('');
        }).join('') + '</div>'
      : '<div class="hint-text">No outgoing feedback loops configured.</div>';

    const incomingLoopsHtml = incomingLoopEdges.length > 0
      ? '<div class="hierarchy-group"><span class="hierarchy-group-label">Incoming Loops</span><div class="hierarchy-chips-wrap">' + incomingLoopEdges.map(function (ie) {
          const srcAgent = (snap.agents || []).find(function (a) { return a.id === ie.source; });
          const srcLabel = (srcAgent && srcAgent.name) || ie.source;
          return '<button type="button" class="hierarchy-chip clickable" data-action="focus-edge-agent" data-edge-id="' + escapeHtml(ie.id) + '" data-source-id="' + escapeHtml(ie.source) + '" title="Select source agent to edit">' +
            escapeHtml(srcLabel) + ' (' + escapeHtml(ie.trigger || 'feedback') + ') ~&gt;</button>';
        }).join('') + '</div></div>'
      : '';

    const addLoopFormHtml = state.addingFeedbackLoop
      ? [
        '<div class="loop-editor-card">',
        '  <div class="loop-card-grid">',
        '    <label class="loop-field-label loop-full">Relationship Preset<select class="studio-select" id="new-loop-preset">',
        '      <option value="fix_loop" selected>Bounded Fix Loop (test_fail · max 3×)</option>',
        '      <option value="qa_submit">Submit to QA (implementation_ready)</option>',
        '      <option value="qa_passed">QA Passed / Delivery (audit_passed)</option>',
        '      <option value="stage_handoff">Stage Handoff (plan_ready)</option>',
        '      <option value="escalation">Max-Retries Escalation (max_retries_exceeded)</option>',
        '      <option value="delegation">Hierarchy Delegation (delegates_to)</option>',
        '      <option value="coworker">Peer Co-Worker Sync (collaborates_with)</option>',
        '    </select></label>',
        '    <label class="loop-field-label loop-full">Target Agent<select class="studio-select" id="new-loop-target">' + loopOtherAgents.map(function (a) {
          return '<option value="' + escapeHtml(a.id) + '">' + escapeHtml(a.name || a.id) + ' (' + escapeHtml(a.id) + ')</option>';
        }).join('') + '</select></label>',
        '    <label class="loop-field-label">Trigger<input type="text" class="studio-input" id="new-loop-trigger" value="test_fail" placeholder="test_fail" /></label>',
        '    <label class="loop-field-label">Action<input type="text" class="studio-input" id="new-loop-action" value="revise_and_resubmit" placeholder="revise_and_resubmit" /></label>',
        '    <label class="loop-field-label">Max Retries (1-10)<input type="number" class="studio-input" id="new-loop-max-retries" value="3" min="1" max="10" placeholder="optional" /></label>',
        '    <label class="loop-field-label">On Max Retries<select class="studio-select" id="new-loop-on-max">',
        '      <option value="escalate_to_supervisor" selected>Escalate to supervisor</option>',
        '      <option value="halt">Halt</option>',
        '    </select></label>',
        '  </div>',
        '  <div class="inline-skill-actions">',
        '    <button type="button" class="btn btn-compact" id="btn-cancel-add-loop">Cancel</button>',
        '    <button type="button" class="btn btn-compact btn-primary" id="btn-confirm-add-loop">Add Relationship</button>',
        '  </div>',
        '</div>'
      ].join('')
      : '';

    const sectionsState = state.inspectorSections || { skills: true, worksWith: true, mcp: true, rules: true, code: true };
    const worksWithCount = supervisorIds.length + (agent.delegatesTo ? agent.delegatesTo.length : 0) + coworkerIds.length + outgoingLoops.length;

    const skillsSectionMarkup = [
      '<div class="inspector-subsection">',
      '  <button type="button" class="inspector-subsection-toggle" data-toggle-section="skills" aria-expanded="' + (sectionsState.skills ? 'true' : 'false') + '">',
      '    <span>' + (sectionsState.skills ? '▾' : '▸') + ' Skills <span class="section-count-badge">' + assignedSkills.length + '</span></span>',
      '    <span class="hint-text" style="font-size:10.5px;">Scoped knowledge</span>',
      '  </button>',
      sectionsState.skills ? [
        '  <div class="inspector-subsection-body">',
        '    <div class="skill-list">' + skillCardsMarkup + '</div>',
        '    <div class="skill-action-bar">',
        '      <div class="skill-combobox" id="skill-combobox">',
        '        <div class="skill-search-wrap">',
        '          <input type="text" id="skill-search-input" class="studio-input skill-search-input" placeholder="' + (totalUnassignedCount > 0 ? 'Type skill name (' + totalUnassignedCount + ' available)...' : 'No unassigned skills') + '" value="' + escapeHtml(state.skillSearchQuery) + '" autocomplete="off"' + (totalUnassignedCount === 0 ? ' disabled' : '') + ' aria-label="Search workspace or computer skills" />',
        '          <button type="button" class="skill-menu-toggle" id="btn-toggle-skill-menu" title="Browse all computer &amp; workspace skills" aria-label="Toggle skills menu"' + (totalUnassignedCount === 0 ? ' disabled' : '') + '>▾</button>',
        '        </div>',
        '        <div id="skill-picker-menu" class="skill-picker-menu' + (state.skillMenuOpen ? '' : ' hidden') + '" role="listbox"></div>',
        '      </div>',
        '    </div>',
        '    <button type="button" class="btn btn-ai-skills" id="btn-auto-find-skills" title="Auto-search all skills on your computer &amp; workspace, compare them against current skills, and pick the best set for this agent"' + (state.isOptimizingSkills ? ' disabled' : '') + '>' + (state.isOptimizingSkills ? '🔍 Searching &amp; comparing all skills…' : '✨ Auto-Find Best Skills') + '</button>',
        '  </div>'
      ].join('\n') : '',
      '</div>'
    ].join('\n');

    const worksWithSectionMarkup = [
      '<div class="inspector-subsection" id="works-with-subsection">',
      '  <button type="button" class="inspector-subsection-toggle" data-toggle-section="worksWith" aria-expanded="' + (sectionsState.worksWith ? 'true' : 'false') + '">',
      '    <span>' + (sectionsState.worksWith ? '▾' : '▸') + ' Works With <span class="section-count-badge">' + worksWithCount + '</span>' +
        (unboundedCount > 0 ? ' <span class="unbounded-warning-badge">⚠ ' + unboundedCount + ' unbounded</span>' : '') + '</span>',
      '    <span class="hint-text" style="font-size:10.5px;">Hierarchy &amp; peers</span>',
      '  </button>',
      sectionsState.worksWith ? [
        '  <div class="inspector-subsection-body">',
        '    <div class="hierarchy-group"><span class="hierarchy-group-label">Supervised By</span><div class="hierarchy-chips-wrap">' + supervisedMarkup + '</div></div>',
        '    <div class="hierarchy-group"><span class="hierarchy-group-label">Delegates To</span><div class="hierarchy-chips-wrap">' + delegatesMarkup + '</div></div>',
        '    <div class="hierarchy-group"><span class="hierarchy-group-label">Co-Workers</span><div class="hierarchy-chips-wrap">' + coworkerChipsHtml +
        (availableCoworkers.length > 0
          ? '<select class="hierarchy-inline-select" id="select-add-coworker" aria-label="Add co-worker"><option value="">+ Add Co-Worker ▾</option>' +
            availableCoworkers.map(function (a) {
              return '<option value="' + escapeHtml(a.id) + '">' + escapeHtml(a.name || a.id) + ' (' + escapeHtml(a.id) + ')</option>';
            }).join('') + '</select>'
          : '') +
        '    </div></div>',
        incomingLoopsHtml,
        '    <div class="loop-card-top"><span style="font-size:11px;font-weight:600;color:var(--studio-text-secondary);">Feedback Loops (' + outgoingLoops.length + ')</span>' +
        (!state.addingFeedbackLoop && loopOtherAgents.length > 0
          ? '<button type="button" class="btn btn-compact" id="btn-toggle-add-loop">+ Add Feedback Loop</button>'
          : '') +
        '    </div>',
        outgoingLoopsHtml,
        addLoopFormHtml,
        '  </div>'
      ].join('\n') : '',
      '</div>'
    ].join('\n');

    const mcpSectionMarkup = [
      '<div class="inspector-subsection">',
      '  <button type="button" class="inspector-subsection-toggle" data-toggle-section="mcp" aria-expanded="' + (sectionsState.mcp ? 'true' : 'false') + '">',
      '    <span>' + (sectionsState.mcp ? '▾' : '▸') + ' MCP (' + (agent.mcpServers || []).length + '/' + mcpList.length + ')</span>',
      '    <span class="hint-text" style="font-size:10.5px;">Tool servers</span>',
      '  </button>',
      sectionsState.mcp ? [
        '  <div class="inspector-subsection-body">',
        '    <div style="display:flex;justify-content:flex-end;">',
        '      <button type="button" class="btn btn-compact" id="btn-inline-test-mcps"' + (state.isTestingMcps ? ' disabled' : '') + '>' + (state.isTestingMcps ? 'Testing…' : 'Ping MCPs') + '</button>',
        '    </div>',
        '    <div class="mcp-pill-row">' + mcpMarkup + '</div>',
        '  </div>'
      ].join('\n') : '',
      '</div>'
    ].join('\n');

    const uncitedRulesCount = workspaceRules.filter(function (rule) {
      return (agentAlignments[rule.id] || 'neutral') === 'neutral';
    }).length;

    const rulesSectionMarkup = [
      '<div class="inspector-subsection">',
      '  <button type="button" class="inspector-subsection-toggle" data-toggle-section="rules" aria-expanded="' + (sectionsState.rules ? 'true' : 'false') + '">',
      '    <span>' + (sectionsState.rules ? '▾' : '▸') + ' Rules (' + workspaceRules.length + ')</span>',
      '    <span class="hint-text" style="font-size:10.5px;">rules.md alignment</span>',
      '  </button>',
      sectionsState.rules ? [
        '  <div class="inspector-subsection-body">',
        '    <div style="display:flex;justify-content:flex-end;gap:6px;flex-wrap:wrap;">',
        uncitedRulesCount > 0
          ? '      <button type="button" class="btn btn-compact" id="btn-cite-all-rules" title="Cite all uncited rules in Agent Code">+ Cite All (' + uncitedRulesCount + ')</button>'
          : '',
        '      <button type="button" class="btn btn-compact" id="btn-inspector-open-rules">Edit rules.md</button>',
        '    </div>',
        rulesMarkup,
        '  </div>'
      ].join('\n') : '',
      '</div>'
    ].join('\n');

    const roleSummaryText =
      agent.role === 'orchestrator'
        ? 'Orchestrator · Plans, delegates, and coordinates subagents'
        : agent.role === 'auditor'
          ? 'Auditor · Reviews, tests, and verifies outputs'
          : 'Worker · Executes scoped implementation and delivery tasks';
    const agentDescText = (agent.description && String(agent.description).trim()) || roleSummaryText;
    const isEditingInspectorName =
      state.editingAgentNameId === agent.id && state.editingAgentNameSource === 'inspector';
    const agentNameMarkup = isEditingInspectorName
      ? '<input type="text" id="inspector-agent-name-input" class="inspector-name-input" data-agent-id="' + escapeHtml(agent.id) + '" value="' + escapeHtml(agent.name || agent.id) + '" aria-label="Rename agent" />'
      : '<h2 id="inspector-agent-name" class="inspector-agent-name-dedicated" data-agent-id="' + escapeHtml(agent.id) + '" title="Double-click to rename agent">' + escapeHtml(agent.name || agent.id) + '</h2>';

    dynamicEl.innerHTML = [
      '<section class="inspector-header-section">',
      '  ' + agentNameMarkup,
      '  <div class="inspector-sub-header-row">',
      '    <select id="select-agent-role" class="role-pill role-select ' + roleClass + '" title="Change agent type (Orchestrator / Worker / Auditor)" aria-label="Agent role">',
      '      <option value="orchestrator"' + (agent.role === 'orchestrator' ? ' selected' : '') + '>ORCHESTRATOR</option>',
      '      <option value="worker"' + (agent.role === 'worker' ? ' selected' : '') + '>WORKER</option>',
      '      <option value="auditor"' + (agent.role === 'auditor' ? ' selected' : '') + '>AUDITOR</option>',
      '    </select>',
      '    <div class="inspector-header-actions">',
      '      <button type="button" class="btn btn-compact" data-action="refine-agent-ai" title="Refine &amp; optimize this agent with AI (opens diff preview)"' + (state.isAiRefining ? ' disabled' : '') + '>',
      '        <span>' + (state.isAiRefining ? 'Refining…' : '✨ Refine') + '</span>',
      '      </button>',
      '      <button type="button" class="btn-icon-action" data-action="open-agent-file" data-abs-path="' + escapeHtml(agent.absolutePath) + '" title="Open Agent File" aria-label="Open Agent File">',
      '        <svg class="svg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M6.5 3.5H3.5v9h9v-3M9.5 2.5h4v4M13.5 2.5L7.5 8.5"/></svg>',
      '      </button>',
      '      <button type="button" class="btn-icon-action" data-action="open-settings" title="Extension Settings" aria-label="Extension Settings">',
      '        <svg class="svg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="2.2"/><path d="M6.7 1.6h2.6l.35 1.45c.4.14.77.35 1.1.61l1.4-.45 1.3 2.25-1.08.99c.05.36.05.74 0 1.1l1.08.99-1.3 2.25-1.4-.45c-.33.26-.7.47-1.1.61L9.3 14.4H6.7l-.35-1.45a4.6 4.6 0 0 1-1.1-.61l-1.4.45-1.3-2.25 1.08-.99a4.6 4.6 0 0 1 0-1.1l-1.08-.99 1.3-2.25 1.4.45c.33-.26.7-.47 1.1-.61L6.7 1.6z"/></svg>',
      '      </button>',
      '      <button type="button" class="btn-icon-action btn-danger-icon" data-action="delete-agent" title="Delete Agent (Del)" aria-label="Delete Agent">',
      '        <svg class="svg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4.25h11M6 4.25V2.75h4v1.5M4.75 4.25l.6 8.75h5.3l.6-8.75M6.75 6.75v3.75M9.25 6.75v3.75"/></svg>',
      '      </button>',
      '    </div>',
      '  </div>',
      '  <div class="inspector-path" title="' + escapeHtml(agent.relativePath) + '">' + escapeHtml(agent.relativePath) + '</div>',
      '  <div class="inspector-description-box">',
      '    <div class="inspector-role-summary">' + escapeHtml(roleSummaryText) + '</div>',
      '    <div class="inspector-agent-desc">' + escapeHtml(agentDescText) + '</div>',
      '  </div>',
      '  <div class="inspector-model-card">',
      '    <div class="model-controls-stack">',
      modelSelectorMarkup,
      thinkingSelectorMarkup,
      '    </div>',
      '  </div>',
      '</section>',
      '<div class="inspector-sections-stack">',
      skillsSectionMarkup,
      worksWithSectionMarkup,
      mcpSectionMarkup,
      rulesSectionMarkup,
      '</div>',
      pendingRef
    ].join('\n');

    codeSectionEl.classList.remove('hidden');
    const codeBodyEl = document.getElementById('inspector-code-body');
    const codeToggleEl = document.getElementById('btn-toggle-code-section');
    const codeChevronEl = document.getElementById('code-section-chevron');
    if (codeBodyEl && codeToggleEl && codeChevronEl) {
      const isCodeOpen = Boolean(sectionsState.code);
      codeBodyEl.classList.toggle('hidden', !isCodeOpen);
      codeToggleEl.setAttribute('aria-expanded', isCodeOpen ? 'true' : 'false');
      codeChevronEl.textContent = isCodeOpen ? '▾' : '▸';
    }

    const agentChanged = state.renderedAgentId !== agent.id;
    if (agentChanged || !state.isDirtyEditor) {
      editorEl.value = agent.rawContent || '';
      state.isDirtyEditor = false;
      state.renderedAgentId = agent.id;
    }
    updateDirtyBadge();
    renderSkillPickerMenu();
  }

  function getFilteredUnassignedSkills() {
    const snap = state.snapshot;
    const agent = getSelectedAgent();
    if (!snap || !agent) {
      return [];
    }

    const assignedPathSet = new Set((agent.skills || []).map(function (s) {
      return normalizePath(s.relativePath);
    }));

    const wsSkills = (snap.allSkills || []).filter(function (s) {
      return s.exists !== false && !assignedPathSet.has(normalizePath(s.relativePath));
    });
    const globalSkills = (snap.globalSkills || []).filter(function (s) {
      return s.exists !== false && !assignedPathSet.has(normalizePath(s.relativePath));
    });

    const combined = wsSkills.concat(globalSkills);
    const query = (state.skillSearchQuery || '').trim().toLowerCase();
    if (!query) {
      return combined;
    }

    const terms = query.split(/\s+/).filter(Boolean);
    return combined.filter(function (skill) {
      const haystack = (
        (skill.id || '') + ' ' +
        (skill.name || '') + ' ' +
        (skill.category || '') + ' ' +
        (skill.description || '') + ' ' +
        (skill.scope === 'global' ? 'computer global' : 'workspace')
      ).toLowerCase();
      return terms.every(function (term) {
        return haystack.indexOf(term) !== -1;
      });
    });
  }

  function renderSkillPickerMenu() {
    const menuEl = document.getElementById('skill-picker-menu');
    if (!menuEl) {
      return;
    }
    if (!state.skillMenuOpen) {
      menuEl.classList.add('hidden');
      menuEl.innerHTML = '';
      return;
    }

    menuEl.classList.remove('hidden');
    const matches = getFilteredUnassignedSkills();
    if (matches.length === 0) {
      menuEl.innerHTML = '<div class="skill-picker-empty">No matching skills found. Click "+ Create &amp; Assign Skill" to create a new one.</div>';
      return;
    }

    const limit = state.skillVisibleLimit || 60;
    const visible = matches.slice(0, limit);
    if (state.skillActiveIndex >= visible.length) {
      state.skillActiveIndex = 0;
    }

    const itemsHtml = visible.map(function (skill, idx) {
      const isGlobal = skill.scope === 'global';
      const scopeLabel = isGlobal ? 'Computer' : 'Workspace';
      const scopeClass = isGlobal ? 'skill-scope-global' : 'skill-scope-workspace';
      const activeClass = idx === state.skillActiveIndex ? ' active' : '';
      return [
        '<button type="button" class="skill-picker-item' + activeClass + '" role="option" data-action="pick-skill" data-skill-path="' + escapeHtml(skill.relativePath) + '">',
        '  <div class="skill-picker-item-top">',
        '    <span class="skill-picker-item-name">' + escapeHtml(skill.name || skill.id) + '</span>',
        '    <div class="skill-picker-badges">',
        '      <span class="skill-scope-pill ' + scopeClass + '">' + scopeLabel + '</span>',
        '      <span class="skill-category-pill">' + escapeHtml(skill.category || 'General') + '</span>',
        '    </div>',
        '  </div>',
        '  <div class="skill-picker-item-desc">' + escapeHtml(truncateText(skill.description || skill.relativePath, 90)) + '</div>',
        '</button>'
      ].join('');
    }).join('');

    const remaining = matches.length - visible.length;
    const footerHtml = remaining > 0
      ? '<div class="skill-picker-footer">' +
        '  <span>Showing ' + visible.length + ' of ' + matches.length + ' skills</span>' +
        '  <div class="skill-picker-footer-actions">' +
        '    <button type="button" class="skill-picker-more-btn" data-action="show-more-skills">Show more (+' + Math.min(100, remaining) + ')</button>' +
        '    <button type="button" class="skill-picker-more-btn" data-action="show-all-skills">Show all</button>' +
        '  </div>' +
        '</div>'
      : '<div class="skill-picker-footer"><span>' + matches.length + ' skill' + (matches.length === 1 ? '' : 's') + ' available</span></div>';

    menuEl.innerHTML = itemsHtml + footerHtml;
  }

  function assignSkillFromPicker(skillRelativePath) {
    const agent = getSelectedAgent();
    if (!agent || !skillRelativePath) {
      return;
    }
    state.skillMenuOpen = false;
    state.skillSearchQuery = '';
    state.skillActiveIndex = 0;
    state.skillVisibleLimit = 60;
    const searchInput = document.getElementById('skill-search-input');
    if (searchInput) {
      searchInput.value = '';
    }
    renderSkillPickerMenu();
    vscode.postMessage({
      type: 'assignSkill',
      payload: {
        agentId: agent.id,
        skillRelativePath: skillRelativePath
      }
    });
  }

  function selectAgent(agentId) {
    if (agentId && state.snapshot) {
      const exists = state.snapshot.agents.some(function (a) { return a.id === agentId; });
      if (!exists) {
        return;
      }
    }

    if (state.selectedAgentId !== agentId) {
      state.isDirtyEditor = false;
      state.showCreateSkillBar = false;
      state.skillMenuOpen = false;
      state.skillSearchQuery = '';
      state.skillActiveIndex = 0;
      state.customModelMode = false;
    }

    state.selectedAgentId = agentId || null;
    updateGraph(false);
    renderInspector();
  }

  function saveAgentCode() {
    const agent = getSelectedAgent();
    const editorEl = document.getElementById('agent-code-editor');
    if (!agent || !editorEl) {
      return;
    }

    state.isDirtyEditor = false;
    updateDirtyBadge();
    vscode.postMessage({
      type: 'saveAgentCode',
      payload: {
        agentId: agent.id,
        rawContent: editorEl.value
      }
    });
  }

  function openNewAgentModal() {
    const modal = document.getElementById('new-agent-modal');
    const nameInput = document.getElementById('new-agent-name');
    const idInput = document.getElementById('new-agent-id');
    const roleSelect = document.getElementById('new-agent-role');
    const parentSelect = document.getElementById('new-agent-parent');
    const errorEl = document.getElementById('new-agent-error');

    if (!modal || !nameInput || !idInput || !roleSelect || !parentSelect) {
      return;
    }

    state.slugManuallyEdited = false;
    nameInput.value = '';
    idInput.value = '';
    roleSelect.value = 'worker';
    if (errorEl) {
      errorEl.textContent = '';
      errorEl.classList.add('hidden');
    }

    const agents = (state.snapshot && state.snapshot.agents) ? state.snapshot.agents : [];
    const options = ['<option value="">(None - Root)</option>'];
    agents.forEach(function (a) {
      options.push('<option value="' + escapeHtml(a.id) + '">' + escapeHtml(a.name || a.id) + ' (' + escapeHtml(a.id) + ')</option>');
    });
    parentSelect.innerHTML = options.join('');

    // Pre-select currently selected agent (or orchestrator) as a convenient default parent
    if (state.selectedAgentId) {
      parentSelect.value = state.selectedAgentId;
    } else {
      const firstOrch = agents.find(function (a) { return a.role === 'orchestrator'; });
      if (firstOrch) {
        parentSelect.value = firstOrch.id;
      }
    }

    modal.classList.remove('hidden');
    setTimeout(function () { nameInput.focus(); }, 0);
  }

  function closeNewAgentModal() {
    const modal = document.getElementById('new-agent-modal');
    if (modal) {
      modal.classList.add('hidden');
    }
  }

  function showToast(level, message) {
    const container = document.getElementById('toast-container');
    if (!container || !message) {
      return;
    }

    const toast = document.createElement('div');
    const levelClass = level === 'error'
      ? 'toast-error'
      : (level === 'warning'
        ? 'toast-warning'
        : (level === 'success' ? 'toast-success' : 'toast-info'));
    toast.className = 'toast ' + levelClass;
    toast.setAttribute('role', level === 'error' ? 'alert' : 'status');

    const iconChar = level === 'error' ? '✕' : (level === 'warning' ? '⚠' : (level === 'success' ? '✓' : 'ℹ'));
    const bodyEl = document.createElement('div');
    bodyEl.className = 'toast-body';
    const iconSpan = document.createElement('span');
    iconSpan.setAttribute('aria-hidden', 'true');
    iconSpan.textContent = iconChar;
    const msgSpan = document.createElement('span');
    msgSpan.textContent = message;
    bodyEl.appendChild(iconSpan);
    bodyEl.appendChild(msgSpan);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'toast-close';
    closeBtn.setAttribute('aria-label', 'Dismiss notification');
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', function () {
      if (toast.parentNode) {
        toast.parentNode.removeChild(toast);
      }
    });

    toast.appendChild(bodyEl);
    toast.appendChild(closeBtn);
    container.appendChild(toast);

    setTimeout(function () {
      if (toast.parentNode) {
        toast.parentNode.removeChild(toast);
      }
    }, 3800);
  }

  function isEditableTarget(el) {
    if (!(el instanceof Element)) {
      return false;
    }
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      return true;
    }
    return Boolean(el.closest('[contenteditable="true"]'));
  }

  function navigateGraphWithArrow(key) {
    const snap = state.snapshot;
    if (!snap || !snap.agents || snap.agents.length === 0) {
      return;
    }
    const agents = snap.agents;
    const current = getSelectedAgent();
    if (!current) {
      const rootOrch = agents.find(function (a) { return a.role === 'orchestrator'; }) || agents[0];
      if (rootOrch) {
        focusMatchedAgent(rootOrch.id);
      }
      return;
    }

    const isLR = state.layout === 'LR';
    const parentKey = isLR ? 'ArrowLeft' : 'ArrowUp';
    const childKey = isLR ? 'ArrowRight' : 'ArrowDown';
    const prevSibKey = isLR ? 'ArrowUp' : 'ArrowLeft';
    const nextSibKey = isLR ? 'ArrowDown' : 'ArrowRight';

    let nextId = null;
    if (key === parentKey) {
      nextId = current.supervisedBy || null;
    } else if (key === childKey) {
      nextId = (current.delegatesTo && current.delegatesTo[0]) || null;
    } else if (key === prevSibKey || key === nextSibKey) {
      let siblings;
      if (current.supervisedBy) {
        const sup = agents.find(function (a) { return a.id === current.supervisedBy; });
        siblings = sup && sup.delegatesTo ? sup.delegatesTo : [current.id];
      } else {
        siblings = agents.filter(function (a) { return !a.supervisedBy; }).map(function (a) { return a.id; });
      }
      if (siblings.length > 1) {
        const idx = siblings.indexOf(current.id);
        const delta = key === nextSibKey ? 1 : -1;
        nextId = siblings[(idx + delta + siblings.length) % siblings.length];
      }
    }

    if (nextId) {
      focusMatchedAgent(nextId);
    }
  }

  function commitGroupTitleEdit(inputEl) {
    if (!inputEl) {
      return;
    }
    const groupId = inputEl.getAttribute('data-group-id');
    const nextTitle = inputEl.value.trim();
    state.editingGroupId = null;
    if (groupId && nextTitle) {
      const grp = (state.layoutData.groups || []).find(function (g) { return g.id === groupId; });
      if (grp) {
        grp.title = nextTitle;
        scheduleSaveLayout();
      }
    }
    syncGroupFrames();
  }

  function openGuardrailsModal() {
    const modal = document.getElementById('guardrails-modal');
    const body = document.getElementById('guardrails-modal-body');
    if (!modal || !body) {
      return;
    }

    const snap = state.snapshot;
    const rows = (snap && snap.guardrailsMatrix) || [];
    if (rows.length === 0) {
      body.innerHTML = '<div class="muted-empty-note">No agents detected in this workspace yet.</div>';
      modal.classList.remove('hidden');
      return;
    }

    const gapCount = rows.filter(function (r) { return r.hasSecurityGap; }).length;
    const summaryHtml = gapCount > 0
      ? '<div class="guardrails-summary-bar has-gaps"><span>⚠ <strong>' + gapCount + ' security / guardrail gap(s)</strong> detected across ' + rows.length + ' agents.</span><span>Review ungated workers or rules.md overrides below.</span></div>'
      : '<div class="guardrails-summary-bar"><span>✓ All ' + rows.length + ' agents satisfy guardrail checks.</span><span>Zero ungated destructive MCP gaps found.</span></div>';

    const hasLiveRule = Boolean(snap && snap.hasLiveTraceRule);
    const liveTraceRuleHtml = hasLiveRule
      ? '<div class="guardrails-summary-bar" style="margin-top:8px;"><span>● <strong>Live Execution Trace:</strong> Enabled in <code>rules.md</code> (<code>.antigravity/live-trace.jsonl</code>).</span><span class="guardrail-badge guardrail-ok">Active</span></div>'
      : '<div class="guardrails-summary-bar" style="margin-top:8px;"><span>● <strong>Live Execution Trace:</strong> Not yet configured in <code>rules.md</code>. Add the trace rule so agents animate the canvas live during chat runs.</span><button type="button" class="btn btn-primary btn-compact" id="btn-enable-live-trace-rule">Enable Live Trace in rules.md</button></div>';

    const hasModelRouting = Boolean(snap && snap.hasModelRoutingRule);
    const modelRoutingRuleHtml = hasModelRouting
      ? '<div class="guardrails-summary-bar" style="margin-top:8px;"><span>⚙ <strong>Per-Agent Model &amp; Thinking Routing:</strong> Enabled in <code>rules.md</code> (maps each agent\'s <code>model</code> &amp; <code>thinking_level</code>).</span><span class="guardrail-badge guardrail-ok">Active</span></div>'
      : '<div class="guardrails-summary-bar" style="margin-top:8px;"><span>⚙ <strong>Per-Agent Model &amp; Thinking Routing:</strong> Not yet in <code>rules.md</code>. Add routing rule so orchestrators honor each agent\'s <code>model</code> &amp; <code>thinking_level</code>.</span><button type="button" class="btn btn-primary btn-compact" id="btn-enable-model-routing-rule">Enable Model Routing in rules.md</button></div>';

    const hasShortcut = Boolean(snap && snap.hasTeamShortcutSkill);
    const shortcutHtml =
      '<div class="guardrails-summary-bar" style="margin-top:8px;">' +
      '  <span>⚡ <strong><code>/my-agents</code> Slash Shortcut:</strong> Type <code>/my-agents</code> in Antigravity chat to run your <code>.antigravity/agents/</code> team with live trace logging.</span>' +
      '  <div class="action-row">' +
      '    <button type="button" class="btn btn-compact" id="btn-copy-team-prompt" title="Copy team execution prompt to clipboard">Copy Prompt</button>' +
      (hasShortcut
        ? '<span class="guardrail-badge guardrail-ok">Installed</span>'
        : '<button type="button" class="btn btn-primary btn-compact" id="btn-install-team-shortcut">Install /my-agents</button>') +
      '  </div>' +
      '</div>';

    const rowsHtml = rows.map(function (row) {
      const roleClass = 'role-pill-' + row.role;
      const rulesBadgeClass = row.rulesAlignment.status === 'override'
        ? 'guardrail-danger'
        : (row.rulesAlignment.status === 'aligned' ? 'guardrail-ok' : 'guardrail-muted');
      const scopeBadgeClass = row.fileWriteScope === 'read-only'
        ? 'guardrail-ok'
        : (row.fileWriteScope === 'broad' ? 'guardrail-warn' : 'guardrail-muted');
      const mcpBadgeClass = row.destructiveMcpAccess.hasDestructive ? 'guardrail-warn' : 'guardrail-ok';
      const gateBadgeClass = row.auditorGate.gated ? 'guardrail-ok' : 'guardrail-danger';

      return [
        '<tr class="' + (row.hasSecurityGap ? 'gap-row' : '') + '"' + (row.gapReason ? ' title="' + escapeHtml(row.gapReason) + '"' : '') + '>',
        '  <td><button type="button" class="hierarchy-chip clickable" data-guardrail-agent="' + escapeHtml(row.agentId) + '">' + escapeHtml(row.agentName || row.agentId) + '</button></td>',
        '  <td><span class="role-pill ' + roleClass + '">' + escapeHtml(row.role.toUpperCase()) + '</span></td>',
        '  <td><span class="guardrail-badge ' + rulesBadgeClass + '">' + escapeHtml(row.rulesAlignment.label) + '</span></td>',
        '  <td><span class="guardrail-badge ' + scopeBadgeClass + '">' + escapeHtml(row.fileWriteScope) + '</span></td>',
        '  <td><span class="guardrail-badge ' + mcpBadgeClass + '">' + escapeHtml(row.destructiveMcpAccess.label) + '</span></td>',
        '  <td><span class="guardrail-badge ' + gateBadgeClass + '">' + escapeHtml(row.auditorGate.label) + '</span></td>',
        '</tr>'
      ].join('');
    }).join('');

    body.innerHTML = [
      summaryHtml,
      liveTraceRuleHtml,
      modelRoutingRuleHtml,
      shortcutHtml,
      '<div class="guardrails-table-wrap">',
      '  <table class="guardrails-table">',
      '    <thead>',
      '      <tr>',
      '        <th>Agent</th>',
      '        <th>Role</th>',
      '        <th>rules.md Alignment</th>',
      '        <th>File-Write Scope</th>',
      '        <th>Destructive MCP Access</th>',
      '        <th>Auditor Gate</th>',
      '      </tr>',
      '    </thead>',
      '    <tbody>' + rowsHtml + '</tbody>',
      '  </table>',
      '</div>'
    ].join('');

    modal.classList.remove('hidden');
  }

  function closeGuardrailsModal() {
    const modal = document.getElementById('guardrails-modal');
    if (modal) {
      modal.classList.add('hidden');
    }
  }

  function getGroupAgentIds(group) {
    if (!state.cy || !group || !group.bounds) {
      return [];
    }
    const ids = [];
    state.cy.nodes().forEach(function (node) {
      if (isNodeInsideBounds(node, group.bounds)) {
        ids.push(node.id());
      }
    });
    return ids;
  }

  function closeTeamRefineScopeModal() {
    const modal = document.getElementById('team-refine-scope-modal');
    if (modal) {
      modal.classList.add('hidden');
    }
  }

  function openTeamRefineScopeModal() {
    const groups = (state.layoutData && state.layoutData.groups) || [];
    if (!groups.length || !state.cy) {
      vscode.postMessage({ type: 'refineTeamWithAi', payload: {} });
      return;
    }

    const modal = document.getElementById('team-refine-scope-modal');
    const body = document.getElementById('team-refine-scope-body');
    if (!modal || !body) {
      vscode.postMessage({ type: 'refineTeamWithAi', payload: {} });
      return;
    }

    const totalAgents = state.snapshot && state.snapshot.agents ? state.snapshot.agents.length : 0;
    const groupButtons = groups.map(function (group) {
      const memberIds = getGroupAgentIds(group);
      return [
        '<button type="button" class="btn team-refine-scope-btn" data-refine-scope-group="' + escapeHtml(group.id) + '" ' + (memberIds.length === 0 ? 'disabled' : '') + '>',
        '  <span>Group: ' + escapeHtml(group.title || group.id) + '</span>',
        '  <span class="hint-text">' + memberIds.length + ' agent(s)</span>',
        '</button>'
      ].join('');
    }).join('');

    body.innerHTML = [
      '<p class="hint-text" style="margin-top:0">Choose whether to audit and refine the entire workspace topology or a specific Group Frame.</p>',
      '<div class="team-refine-scope-list">',
      '  <button type="button" class="btn btn-primary team-refine-scope-btn" data-refine-scope-group="__all__">',
      '    <span>Entire Workspace Topology</span>',
      '    <span class="hint-text" style="color:inherit">' + totalAgents + ' agent(s)</span>',
      '  </button>',
      groupButtons,
      '</div>'
    ].join('');

    modal.classList.remove('hidden');
  }

  function closeTeamRefineModal() {
    const modal = document.getElementById('team-refine-modal');
    if (modal) {
      modal.classList.add('hidden');
    }
  }

  function formatCompactTok(tokens) {
    const n = Number(tokens) || 0;
    return n >= 1000 ? '~' + (n / 1000).toFixed(1) + 'k tok' : '~' + n + ' tok';
  }

  function catCssClass(cat) {
    if (cat === 'SKILLS & TOKENS') {
      return 'cat-SKILLS';
    }
    return 'cat-' + (cat || 'STRUCTURAL');
  }

  function renderTeamRefineModal() {
    const body = document.getElementById('team-refine-modal-body');
    const plan = state.teamRefinePlan;
    if (!body || !plan) {
      return;
    }

    // Explicit AI failure view — NEVER silently pretend offline heuristic is an AI result
    if (plan.status === 'ai_error' || plan.source === 'error') {
      const stackHtml = Array.isArray(plan.detectedStack) && plan.detectedStack.length > 0
        ? '<div class="team-refine-meta-row"><span class="hint-text">Detected stack:</span>' +
          plan.detectedStack.map(function (t) { return '<span class="stack-chip">' + escapeHtml(t) + '</span>'; }).join('') +
          '</div>'
        : '';

      body.innerHTML = [
        '<div class="refine-error-banner">',
        '  <div class="refine-error-banner-title">⚠ AI Team Refinement Failed</div>',
        '  <div><strong>Scope:</strong> ' + escapeHtml(plan.scopeLabel || 'Entire Workspace Topology') + '</div>',
        '  <p style="margin:6px 0 4px 0;font-size:12px;">The AI call failed or returned invalid JSON after retry. To avoid applying naive automated edits silently, offline heuristic refinement was <strong>not</strong> run automatically.</p>',
        '  <div class="refine-error-diagnostic">' + escapeHtml(plan.aiError || plan.fallbackReason || 'Unknown AI execution error.') + '</div>',
        stackHtml,
        '  <div class="refine-error-actions" style="margin-top:10px;">',
        '    <button type="button" class="btn btn-primary" id="btn-retry-team-refine">↻ Retry AI Refine</button>',
        '    <button type="button" class="btn" id="btn-fallback-team-refine">Run Offline Heuristic Audit</button>',
        '    <button type="button" class="btn" id="btn-cancel-team-refine">Cancel</button>',
        '  </div>',
        '</div>'
      ].join('');
      return;
    }

    const agents = Array.isArray(plan.agents) ? plan.agents : [];
    const compressions = Array.isArray(plan.skillCompressions) ? plan.skillCompressions : [];
    const activeCat = state.teamRefineActiveCategory || 'ALL';

    const AUDIT_ONLY_NOTE_RE = /^\s*(verified|no changes|already aligned|confirmed|unchanged)\b/i;
    function isPendingDiffNote(message) {
      const trimmed = String(message || '').trim();
      return trimmed.length > 0 && !AUDIT_ONLY_NOTE_RE.test(trimmed);
    }

    function getAgentNotes(agent) {
      return Array.isArray(agent.categorizedNotes) && agent.categorizedNotes.length > 0
        ? agent.categorizedNotes
        : (agent.changeNotes || []).map(function (m) { return { category: 'STRUCTURAL', message: m }; });
    }

    function getPendingDiffNotes(agent) {
      if (!agent.hasChanges) {
        return [];
      }
      return getAgentNotes(agent).filter(function (n) {
        return isPendingDiffNote(n.message);
      });
    }

    const selectedAgentCount = agents.filter(function (a) {
      return Boolean(a.hasChanges && state.teamRefineSelectedIds[a.id]);
    }).length;
    const selectedCompCount = compressions.filter(function (c) {
      return Boolean(state.teamRefineSelectedCompressionIds[c.id]);
    }).length;
    const totalSelectedCount = selectedAgentCount + selectedCompCount;

    // Count ONLY actual pending diffs (excluding unchanged agents and "Verified..." audit notes)
    const ALL_CATEGORIES = ['STRUCTURAL', 'RELATIONSHIP', 'SKILLS & TOKENS', 'ROLES', 'PROMPT'];
    const catCounts = { ALL: 0, STRUCTURAL: 0, RELATIONSHIP: 0, 'SKILLS & TOKENS': 0, ROLES: 0, PROMPT: 0 };
    agents.forEach(function (agent) {
      const pendingNotes = getPendingDiffNotes(agent);
      pendingNotes.forEach(function (n) {
        catCounts.ALL++;
        if (catCounts[n.category] !== undefined) {
          catCounts[n.category]++;
        }
      });
    });

    const catBarHtml = [
      '<div class="team-refine-cat-bar">',
      '  <button type="button" class="team-refine-cat-pill' + (activeCat === 'ALL' ? ' is-active' : '') + '" data-team-refine-cat="ALL">ALL (' + catCounts.ALL + ')</button>',
      ALL_CATEGORIES.map(function (cat) {
        return '<button type="button" class="team-refine-cat-pill' + (activeCat === cat ? ' is-active' : '') + '" data-team-refine-cat="' + escapeHtml(cat) + '">' + escapeHtml(cat) + ' (' + (catCounts[cat] || 0) + ')</button>';
      }).join(''),
      '</div>'
    ].join('');

    const totalBeforeTok = agents.reduce(function (s, a) {
      return s + (Number(a.beforeTokens) || 0);
    }, 0);
    const totalAfterTok = agents.reduce(function (s, a) {
      const beforeTok = Number(a.beforeTokens) || 0;
      const afterTok = a.hasChanges ? (Number(a.afterTokens) || beforeTok) : beforeTok;
      return s + afterTok;
    }, 0);

    const filteredAgents = activeCat === 'ALL'
      ? agents
      : agents.filter(function (agent) {
          return getPendingDiffNotes(agent).some(function (n) { return n.category === activeCat; });
        });

    const rowsHtml = filteredAgents.map(function (agent) {
      const hasChanges = Boolean(agent.hasChanges);
      const checked = hasChanges && Boolean(state.teamRefineSelectedIds[agent.id]);
      const rowCls = 'team-refine-agent-row' + (hasChanges ? '' : ' is-unchanged');
      const badges = [];
      if (agent.addedEdgesCount > 0) {
        badges.push('<span class="team-refine-diff-badge is-add">+' + agent.addedEdgesCount + ' edge' + (agent.addedEdgesCount === 1 ? '' : 's') + '</span>');
      }
      if (agent.removedEdgesCount > 0) {
        badges.push('<span class="team-refine-diff-badge is-remove">-' + agent.removedEdgesCount + ' edge' + (agent.removedEdgesCount === 1 ? '' : 's') + '</span>');
      }
      if (agent.addedSkillsCount > 0) {
        badges.push('<span class="team-refine-diff-badge is-add">+' + agent.addedSkillsCount + ' skill' + (agent.addedSkillsCount === 1 ? '' : 's') + '</span>');
      }
      if (agent.removedSkillsCount > 0) {
        badges.push('<span class="team-refine-diff-badge is-remove">-' + agent.removedSkillsCount + ' skill' + (agent.removedSkillsCount === 1 ? '' : 's') + '</span>');
      }
      if (agent.addedMcpsCount > 0) {
        badges.push('<span class="team-refine-diff-badge is-add">+' + agent.addedMcpsCount + ' MCP' + (agent.addedMcpsCount === 1 ? '' : 's') + '</span>');
      }
      if (agent.removedMcpsCount > 0) {
        badges.push('<span class="team-refine-diff-badge is-remove">-' + agent.removedMcpsCount + ' MCP' + (agent.removedMcpsCount === 1 ? '' : 's') + '</span>');
      }
      if (hasChanges && badges.length === 0) {
        badges.push('<span class="team-refine-diff-badge is-add">Prompt refined</span>');
      }

      const diffBadges = hasChanges
        ? '<span class="team-refine-diff-badges">' + badges.join('') + '</span>'
        : '<span class="hint-text">No changes</span>';

      const beforeTok = Number(agent.beforeTokens) || 0;
      const afterTok = hasChanges ? (Number(agent.afterTokens) || beforeTok) : beforeTok;
      const beforeTier = agent.beforeTier || 'green';
      const afterTier = hasChanges ? (agent.afterTier || beforeTier) : beforeTier;
      const tokPill = '<span class="token-delta-pill" title="Estimated context tokens before and after refinement">' +
        '<span class="token-tier-' + escapeHtml(beforeTier) + '">' + escapeHtml(formatCompactTok(beforeTok)) + '</span>' +
        '<span>➔</span>' +
        '<span class="token-tier-' + escapeHtml(afterTier) + '">' + escapeHtml(formatCompactTok(afterTok)) + '</span>' +
        '</span>';

      const rawNotes = getAgentNotes(agent);
      const visibleNotes = activeCat === 'ALL'
        ? rawNotes
        : getPendingDiffNotes(agent).filter(function (n) { return n.category === activeCat; });

      const notesListHtml = visibleNotes.length > 0
        ? '<ul class="refine-cat-notes">' + visibleNotes.map(function (n) {
            return '<li><span class="refine-cat-tag ' + catCssClass(n.category) + '">' + escapeHtml(n.category) + '</span><span>' + escapeHtml(n.message) + '</span></li>';
          }).join('') + '</ul>'
        : '<p class="team-refine-notes">' + escapeHtml(hasChanges ? 'Updated agent configuration and instructions.' : 'Already aligned with team topology.') + '</p>';

      return [
        '<div class="' + rowCls + '">',
        '  <label class="team-refine-agent-main">',
        '    <input type="checkbox" data-team-refine-toggle="' + escapeHtml(agent.id) + '" ' + (checked ? 'checked' : '') + (hasChanges ? '' : ' disabled') + ' />',
        '    <div class="team-refine-agent-info">',
        '      <div class="team-refine-agent-title">',
        '        <span>' + escapeHtml(agent.name || agent.id) + '</span>',
        '        <span class="badge badge-' + escapeHtml(agent.role || 'worker') + '">' + escapeHtml((agent.role || 'worker').toUpperCase()) + '</span>',
        '        ' + tokPill,
        '        ' + diffBadges,
        '      </div>',
        '      ' + notesListHtml,
        '    </div>',
        '  </label>',
        '  <button type="button" class="btn btn-compact" data-action="view-team-diff" data-agent-id="' + escapeHtml(agent.id) + '">View Diff</button>',
        '</div>'
      ].join('');
    }).join('');

    const compressionsHtml = compressions.length > 0
      ? [
          '<div class="skill-comp-section">',
          '  <div class="skill-comp-section-title">⚡ Bloated Computer Skills (&gt;2.5k tok) — Clone &amp; Compress to Workspace Checklist</div>',
          compressions.map(function (cp) {
            const cChecked = Boolean(state.teamRefineSelectedCompressionIds[cp.id]);
            return [
              '<label class="skill-comp-row">',
              '  <input type="checkbox" data-team-comp-toggle="' + escapeHtml(cp.id) + '" ' + (cChecked ? 'checked' : '') + ' />',
              '  <span><strong>' + escapeHtml(cp.agentId) + ':</strong> ' + escapeHtml(cp.sourceRelativePath) +
                ' ➔ <code>' + escapeHtml(cp.targetWorkspacePath) + '</code> ' +
                '<span class="token-delta-pill"><span class="token-tier-red">' + escapeHtml(formatCompactTok(cp.beforeTokens)) + '</span><span>➔</span><span class="token-tier-green">' + escapeHtml(formatCompactTok(cp.afterTokens)) + '</span></span></span>',
              '</label>'
            ].join('');
          }).join(''),
          '</div>'
        ].join('')
      : '';

    const sourceBadge = plan.source === 'fallback'
      ? '<span class="hint-text">Source: Explicit Offline Heuristic Audit</span>'
      : '<span class="hint-text">Source: Antigravity Gemini (' + escapeHtml(plan.source) + ')</span>';

    const stackChipsHtml = Array.isArray(plan.detectedStack) && plan.detectedStack.length > 0
      ? '<span class="hint-text">Stack:</span>' + plan.detectedStack.map(function (t) {
          return '<span class="stack-chip">' + escapeHtml(t) + '</span>';
        }).join('')
      : '<span class="hint-text">Stack: no workspace manifests detected</span>';

    const teamTokPill = '<span class="token-delta-pill">Team: ' + escapeHtml(formatCompactTok(totalBeforeTok)) + ' ➔ ' + escapeHtml(formatCompactTok(totalAfterTok)) + '</span>';

    body.innerHTML = [
      '<div class="team-refine-summary">',
      '  <div><strong>Scope:</strong> ' + escapeHtml(plan.scopeLabel || 'Entire Workspace Topology') + ' · ' + sourceBadge + '</div>',
      '  <div style="margin-top:4px">' + escapeHtml(plan.architectureSummary || '') + '</div>',
      '  <div class="team-refine-meta-row">' + teamTokPill + stackChipsHtml + '</div>',
      '</div>',
      catBarHtml,
      '<div class="team-refine-list">' + (rowsHtml || '<p class="hint-text">No findings in this category.</p>') + '</div>',
      compressionsHtml,
      '<div class="team-refine-footer">',
      plan.source === 'fallback'
        ? '  <button type="button" class="btn" id="btn-retry-team-refine">↻ Retry AI Refine</button>'
        : '',
      '  <button type="button" class="btn" id="btn-cancel-team-refine">Cancel</button>',
      '  <button type="button" class="btn btn-primary" id="btn-apply-team-refine" ' + (totalSelectedCount === 0 ? 'disabled' : '') + '>Apply Selected Changes (' + totalSelectedCount + ')</button>',
      '</div>'
    ].join('');
  }

  function openTeamRefineModal() {
    const modal = document.getElementById('team-refine-modal');
    if (!modal) {
      return;
    }
    renderTeamRefineModal();
    modal.classList.remove('hidden');
  }

  function closeSkillOptimizerModal() {
    const modal = document.getElementById('skill-optimizer-modal');
    if (modal) {
      modal.classList.add('hidden');
    }
  }

  function computeOptimalSkillsFromSelections() {
    const plan = state.skillOptimizationPlan;
    if (!plan) {
      return [];
    }
    const agent = state.snapshot && (state.snapshot.agents || []).find(function (a) {
      return a.id === plan.agentId;
    });
    const currentPaths = agent && Array.isArray(agent.skills)
      ? agent.skills.map(function (s) { return s.relativePath; })
      : [];
    const resulting = currentPaths.slice();

    function addUnique(p) {
      if (p && resulting.indexOf(p) === -1) {
        resulting.push(p);
      }
    }
    function removePath(p) {
      const idx = resulting.indexOf(p);
      if (idx !== -1) {
        resulting.splice(idx, 1);
      }
    }

    (plan.comparisons || []).forEach(function (cmp) {
      if (!state.skillOptSelectedIds[cmp.id]) {
        return;
      }
      if (cmp.action === 'replace' && cmp.currentSkill && cmp.candidateSkill) {
        removePath(cmp.currentSkill.relativePath);
        addUnique(cmp.candidateSkill.relativePath);
      } else if (cmp.action === 'keep_both' && cmp.candidateSkill) {
        if (cmp.currentSkill) {
          addUnique(cmp.currentSkill.relativePath);
        }
        addUnique(cmp.candidateSkill.relativePath);
      } else if (cmp.action === 'add' && cmp.candidateSkill) {
        addUnique(cmp.candidateSkill.relativePath);
      } else if (cmp.action === 'remove' && cmp.currentSkill) {
        removePath(cmp.currentSkill.relativePath);
      }
    });

    return resulting;
  }

  function renderSkillOptBox(item, label, isCandidate) {
    if (!item) {
      return '';
    }
    const scopeChip = item.scope === 'global'
      ? '<span class="skill-scope-badge is-global">Computer</span>'
      : '<span class="skill-scope-badge is-workspace">Workspace</span>';
    const tokLabel = item.tokenEstimate >= 1000
      ? '~' + (item.tokenEstimate / 1000).toFixed(1) + 'k tok'
      : '~' + (item.tokenEstimate || 0) + ' tok';
    const openBtn = item.absolutePath
      ? '<button type="button" class="btn-icon-sm" data-open-file="' + escapeHtml(item.absolutePath) + '" title="Open SKILL.md" aria-label="Open SKILL.md">↗</button>'
      : '';
    return [
      '<div class="skill-opt-box' + (isCandidate ? ' is-candidate' : '') + '">',
      '  <div class="skill-opt-box-label">',
      '    <span>' + escapeHtml(label) + ' · ' + (item.relevanceScore || 0) + '% match · ' + escapeHtml(tokLabel) + '</span>',
      '    ' + openBtn,
      '  </div>',
      '  <div class="skill-opt-box-title">',
      '    <span>' + escapeHtml(item.id || item.name) + '</span>',
      '    <span class="skill-category-badge">' + escapeHtml(item.category || 'General') + '</span>',
      '    ' + scopeChip,
      '  </div>',
      '  <p class="skill-opt-box-desc">' + escapeHtml(item.description || item.relativePath) + '</p>',
      '</div>'
    ].join('');
  }

  function renderSkillOptimizerModal() {
    const body = document.getElementById('skill-optimizer-modal-body');
    const plan = state.skillOptimizationPlan;
    if (!body || !plan) {
      return;
    }

    const comparisons = Array.isArray(plan.comparisons) ? plan.comparisons : [];
    const resultingPaths = computeOptimalSkillsFromSelections();
    const actionableSelected = comparisons.filter(function (c) {
      return c.action !== 'keep' && Boolean(state.skillOptSelectedIds[c.id]);
    }).length;

    const sourceBadge = plan.source === 'fallback'
      ? '<span class="hint-text">Source: Local semantic comparator</span>'
      : '<span class="hint-text">Source: Antigravity Gemini</span>';

    const cardsHtml = comparisons.length > 0
      ? comparisons.map(function (cmp) {
          const isKeep = cmp.action === 'keep';
          const checked = Boolean(state.skillOptSelectedIds[cmp.id]);
          const actionTitle = cmp.verdictLabel || cmp.action;
          const toggleHtml = isKeep
            ? '<span class="skill-opt-toggle"><span style="color:#94a3b8;">✓</span><span>' + escapeHtml(actionTitle) + '</span></span>'
            : '<label class="skill-opt-toggle"><input type="checkbox" data-skill-opt-toggle="' + escapeHtml(cmp.id) + '" ' + (checked ? 'checked' : '') + ' /><span>' + escapeHtml(actionTitle) + '</span></label>';

          let compareBody = '';
          if (cmp.currentSkill && cmp.candidateSkill) {
            const sym = cmp.action === 'keep_both' ? '+' : '➔';
            compareBody = [
              '<div class="skill-opt-compare-grid">',
              renderSkillOptBox(cmp.currentSkill, 'Current Skill', false),
              '  <div class="skill-opt-compare-arrow">' + sym + '</div>',
              renderSkillOptBox(cmp.candidateSkill, 'Best Match Found', true),
              '</div>'
            ].join('');
          } else if (cmp.candidateSkill) {
            compareBody = '<div class="skill-opt-compare-single">' + renderSkillOptBox(cmp.candidateSkill, 'New Skill Found', true) + '</div>';
          } else if (cmp.currentSkill) {
            compareBody = '<div class="skill-opt-compare-single">' + renderSkillOptBox(cmp.currentSkill, 'Current Skill', false) + '</div>';
          }

          return [
            '<div class="skill-opt-card">',
            '  <div class="skill-opt-card-header">',
            '    ' + toggleHtml,
            '    <span class="skill-opt-verdict is-' + escapeHtml(cmp.action) + '">' + escapeHtml(cmp.action.replace('_', ' ')) + '</span>',
            '  </div>',
            '  ' + compareBody,
            '  <p class="skill-opt-reason">' + escapeHtml(cmp.reason || '') + '</p>',
            '</div>'
          ].join('');
        }).join('')
      : '<p class="hint-text">No skill changes recommended — current skills are already optimal.</p>';

    const resultChipsHtml = resultingPaths.length > 0
      ? resultingPaths.map(function (p) {
          const parts = p.split('/');
          const label = parts.length >= 2 && parts[parts.length - 1].toLowerCase() === 'skill.md'
            ? parts[parts.length - 2]
            : parts[parts.length - 1];
          return '<span class="skill-opt-result-chip" title="' + escapeHtml(p) + '">' + escapeHtml(label) + '</span>';
        }).join('')
      : '<span class="hint-text">None</span>';

    body.innerHTML = [
      '<div class="team-refine-summary">',
      '  <div><strong>Agent:</strong> ' + escapeHtml(plan.agentName || plan.agentId) + ' · <strong>Scanned:</strong> ' + (plan.totalSkillsScanned || 0) + ' skills · ' + sourceBadge + '</div>',
      '  <div style="margin-top:4px">' + escapeHtml(plan.summary || '') + '</div>',
      '</div>',
      '<div class="skill-opt-list">' + cardsHtml + '</div>',
      '<div class="skill-opt-result-preview">',
      '  <div><strong>Resulting Optimal Skills (' + resultingPaths.length + '):</strong></div>',
      '  <div class="skill-opt-result-chips">' + resultChipsHtml + '</div>',
      '</div>',
      '<div class="team-refine-footer">',
      '  <button type="button" class="btn" id="btn-cancel-skill-opt">Cancel</button>',
      '  <button type="button" class="btn btn-primary" id="btn-apply-skill-opt" ' + (actionableSelected === 0 ? 'disabled' : '') + '>Apply Optimal Skills (' + resultingPaths.length + ')</button>',
      '</div>'
    ].join('');
  }

  function openSkillOptimizerModal() {
    const modal = document.getElementById('skill-optimizer-modal');
    if (!modal) {
      return;
    }
    renderSkillOptimizerModal();
    modal.classList.remove('hidden');
  }

  function bindEvents() {
    const app = document.getElementById('app');
    if (!app) {
      return;
    }

    app.addEventListener('click', function (evt) {
      const target = evt.target;
      if (!(target instanceof Element)) {
        return;
      }

      const guardrailAgentBtn = target.closest('[data-guardrail-agent]');
      if (guardrailAgentBtn) {
        const agentId = guardrailAgentBtn.getAttribute('data-guardrail-agent');
        closeGuardrailsModal();
        if (agentId) {
          focusMatchedAgent(agentId);
        }
        return;
      }

      const selectAgentBtn = target.closest('[data-select-agent]');
      if (selectAgentBtn) {
        const targetId = selectAgentBtn.getAttribute('data-select-agent');
        if (targetId) {
          selectAgent(targetId);
        }
        return;
      }

      const groupActionEl = target.closest('[data-group-action]');
      if (groupActionEl) {
        const gAction = groupActionEl.getAttribute('data-group-action');
        const groupId = groupActionEl.getAttribute('data-group-id');
        if (gAction === 'color' && groupId) {
          const color = groupActionEl.getAttribute('data-color');
          const grp = (state.layoutData.groups || []).find(function (g) { return g.id === groupId; });
          if (grp && color) {
            grp.color = color;
            syncGroupFrames();
            scheduleSaveLayout();
          }
        } else if (gAction === 'fit' && groupId) {
          fitGroupToNodes(groupId);
        } else if (gAction === 'delete' && groupId) {
          deleteGroupFrame(groupId);
        }
        return;
      }

      const exportItem = target.closest('[data-export-format]');
      if (exportItem) {
        const fmt = exportItem.getAttribute('data-export-format');
        closeFloatingMenus();
        if (fmt === 'png') {
          exportTopologyAsPng();
        } else if (fmt === 'svg') {
          exportTopologyAsSvg();
        } else if (fmt === 'mermaid') {
          openMermaidModal();
        }
        return;
      }

      const ctxItem = target.closest('[data-ctx-action]');
      if (ctxItem) {
        const cAction = ctxItem.getAttribute('data-ctx-action');
        const pos = state.contextMenuModelPos;
        closeFloatingMenus();
        if (cAction === 'add-group') {
          createGroupFrame(pos);
        } else if (cAction === 'new-agent') {
          openNewAgentModal();
        } else if (cAction === 'fit-view') {
          fitGraphView();
        } else if (cAction === 'export-png') {
          exportTopologyAsPng();
        } else if (cAction === 'export-svg') {
          exportTopologyAsSvg();
        } else if (cAction === 'export-mermaid') {
          openMermaidModal();
        }
        return;
      }

      const templateBtn = target.closest('[data-template-id]');
      if (templateBtn) {
        const templateId = templateBtn.getAttribute('data-template-id');
        if (templateId) {
          vscode.postMessage({ type: 'applyStarterTemplate', templateId: templateId });
        }
        return;
      }

      const simAgentBtn = target.closest('[data-sim-select-agent]');
      if (simAgentBtn) {
        const simAgentId = simAgentBtn.getAttribute('data-sim-select-agent');
        if (simAgentId) {
          selectAgent(simAgentId);
          focusMatchedAgent(simAgentId);
        }
        return;
      }

      const liveAgentBtn = target.closest('[data-live-select-agent]');
      if (liveAgentBtn) {
        const liveAgentId = liveAgentBtn.getAttribute('data-live-select-agent');
        if (liveAgentId) {
          selectAgent(liveAgentId);
          focusMatchedAgent(liveAgentId);
        }
        return;
      }

      const peerTriggerPreset = target.closest('[data-peer-trigger]');
      if (peerTriggerPreset) {
        const presetVal = peerTriggerPreset.getAttribute('data-peer-trigger') || '';
        const presetRetries = peerTriggerPreset.getAttribute('data-peer-retries');
        const presetAction = peerTriggerPreset.getAttribute('data-peer-action');
        const inputEl = document.getElementById('peer-loop-trigger');
        const retriesEl = document.getElementById('peer-loop-retries');
        const actionEl = document.getElementById('peer-loop-action');
        if (inputEl) {
          inputEl.value = presetVal;
          inputEl.focus();
        }
        if (retriesEl && presetRetries !== null) {
          retriesEl.value = presetRetries;
        }
        if (actionEl && presetAction) {
          actionEl.value = presetAction;
        }
        return;
      }

      const peerChoiceBtn = target.closest('[data-peer-choice]');
      if (peerChoiceBtn && state.peerDropPending) {
        const choice = peerChoiceBtn.getAttribute('data-peer-choice');
        const pending = state.peerDropPending;
        if (choice === 'delegation') {
          closePeerDropPopover();
          vscode.postMessage({
            type: 'addDelegation',
            payload: { sourceId: pending.sourceId, targetId: pending.targetId }
          });
        } else if (choice === 'coworker') {
          closePeerDropPopover();
          vscode.postMessage({
            type: 'addCoWorker',
            payload: { sourceId: pending.sourceId, targetId: pending.targetId }
          });
        } else if (choice === 'quick-loop') {
          const trigger = peerChoiceBtn.getAttribute('data-loop-trigger') || 'implementation_ready';
          const actionVal = peerChoiceBtn.getAttribute('data-loop-action') || undefined;
          const retriesAttr = peerChoiceBtn.getAttribute('data-loop-retries');
          const rawRetries = retriesAttr && retriesAttr.trim() ? Number(retriesAttr.trim()) : undefined;
          const onMax = peerChoiceBtn.getAttribute('data-loop-on-max') || undefined;
          closePeerDropPopover();
          vscode.postMessage({
            type: 'upsertFeedbackLoop',
            payload: {
              sourceId: pending.sourceId,
              loop: {
                target: pending.targetId,
                trigger: trigger,
                action: actionVal,
                maxRetries: (typeof rawRetries === 'number' && !Number.isNaN(rawRetries) && rawRetries > 0) ? Math.min(10, Math.round(rawRetries)) : undefined,
                onMaxRetries: onMax === 'halt' ? 'halt' : (onMax === 'escalate_to_supervisor' ? 'escalate_to_supervisor' : undefined)
              }
            }
          });
        }
        return;
      }

      const condPresetBtn = target.closest('[data-cond-preset]');
      if (condPresetBtn) {
        const preset = condPresetBtn.getAttribute('data-cond-preset') || '';
        const inputEl = document.getElementById('input-edge-condition');
        if (inputEl) {
          inputEl.value = preset;
          inputEl.focus();
        }
        return;
      }

      const actionEl = target.closest('[data-action]');
      if (actionEl) {
        const action = actionEl.getAttribute('data-action');
        const agent = getSelectedAgent();

        if (action === 'open-agent-file' || action === 'open-skill') {
          const absPath = actionEl.getAttribute('data-abs-path');
          if (absPath) {
            vscode.postMessage({ type: 'openFile', absolutePath: absPath });
          }
          return;
        }
        if (action === 'open-settings') {
          vscode.postMessage({ type: 'openSettings' });
          return;
        }
        if (action === 'show-more-skills') {
          evt.stopPropagation();
          state.skillVisibleLimit = (state.skillVisibleLimit || 60) + 100;
          renderSkillPickerMenu();
          return;
        }
        if (action === 'show-all-skills') {
          evt.stopPropagation();
          state.skillVisibleLimit = 100000;
          renderSkillPickerMenu();
          return;
        }
        if (action === 'create-missing-skill' && agent) {
          const skillPath = actionEl.getAttribute('data-skill-path');
          if (skillPath) {
            vscode.postMessage({
              type: 'createMissingSkill',
              payload: { agentId: agent.id, skillRelativePath: skillPath }
            });
          }
          return;
        }
        if (action === 'clone-skill' && agent) {
          const skillPath = actionEl.getAttribute('data-skill-path');
          if (skillPath) {
            vscode.postMessage({
              type: 'cloneSkillToWorkspace',
              payload: { agentId: agent.id, skillRelativePath: skillPath }
            });
          }
          return;
        }
        if (action === 'refine-agent-ai' && agent) {
          vscode.postMessage({
            type: 'refineAgentWithAi',
            payload: { agentId: agent.id }
          });
          return;
        }
        if (action === 'fix-blocked-model') {
          const targetId = actionEl.getAttribute('data-agent-id') || (agent && agent.id);
          if (targetId) {
            focusChangeModelForAgent(targetId);
          }
          return;
        }
        if (action === 'delete-agent' && agent) {
          vscode.postMessage({
            type: 'deleteAgent',
            payload: { agentId: agent.id }
          });
          return;
        }
        if (action === 'attach-recommended-skill' && agent) {
          const skillPath = actionEl.getAttribute('data-skill-path');
          if (skillPath) {
            vscode.postMessage({
              type: 'assignSkill',
              payload: { agentId: agent.id, skillRelativePath: skillPath }
            });
          }
          return;
        }
        if (action === 'cite-rule' && agent) {
          const ruleText = actionEl.getAttribute('data-rule-text') || '';
          const editorEl = document.getElementById('agent-code-editor');
          if (editorEl && ruleText) {
            const addition = '\n- Follow workspace rule: ' + ruleText + '\n';
            editorEl.value = editorEl.value.replace(/\s*$/, '') + addition;
            state.isDirtyEditor = true;
            updateDirtyBadge();
            editorEl.focus();
            showToast('info', 'Added rule citation to editor. Click Save Agent Code (Ctrl+S) to persist.');
          }
          return;
        }
        if (action === 'remove-skill' && agent) {
          const skillPath = actionEl.getAttribute('data-skill-path');
          if (skillPath) {
            vscode.postMessage({
              type: 'removeSkill',
              payload: { agentId: agent.id, skillRelativePath: skillPath }
            });
          }
          return;
        }
        if (action === 'pick-skill' && agent) {
          const skillPath = actionEl.getAttribute('data-skill-path');
          if (skillPath) {
            assignSkillFromPicker(skillPath);
          }
          return;
        }
        if (action === 'focus-edge-agent') {
          const edgeId = actionEl.getAttribute('data-edge-id');
          const srcId = actionEl.getAttribute('data-source-id') || actionEl.getAttribute('data-agent-id');
          if (edgeId) {
            state.selectedEdgeId = edgeId;
          }
          state.coworkerLoopsOpen = true;
          if (srcId) {
            selectAgent(srcId);
          } else {
            renderInspector();
          }
          return;
        }
        if (action === 'remove-coworker' && agent) {
          const targetId = actionEl.getAttribute('data-target-id');
          if (targetId) {
            vscode.postMessage({
              type: 'removeCoWorker',
              payload: { sourceId: agent.id, targetId: targetId }
            });
          }
          return;
        }
        if (action === 'save-feedback-loop' && agent) {
          const card = actionEl.closest('[data-loop-card]');
          const origTargetId = actionEl.getAttribute('data-orig-target') || (card && card.getAttribute('data-orig-target')) || '';
          if (card) {
            const targetSel = card.querySelector('[data-loop-field="target"]');
            const trigInput = card.querySelector('[data-loop-field="trigger"]');
            const actInput = card.querySelector('[data-loop-field="action"]');
            const retriesInput = card.querySelector('[data-loop-field="maxRetries"]');
            const escSel = card.querySelector('[data-loop-field="onMaxRetries"]');
            const targetId = (targetSel && targetSel.value) ? targetSel.value : origTargetId;
            const trigger = trigInput ? trigInput.value.trim() : '';
            const actionName = actInput ? actInput.value.trim() : '';
            const rawRetries = retriesInput && retriesInput.value.trim() ? Number(retriesInput.value.trim()) : undefined;
            const onMaxRetries = (escSel && escSel.value === 'halt') ? 'halt' : 'escalate_to_supervisor';
            if (!targetId || !trigger) {
              showToast('error', 'Target agent and trigger are required for a feedback loop.');
              return;
            }
            const loopPayload = {
              target: targetId,
              trigger: trigger,
              action: actionName || undefined,
              maxRetries: (typeof rawRetries === 'number' && !Number.isNaN(rawRetries) && rawRetries > 0) ? Math.min(10, Math.round(rawRetries)) : undefined,
              onMaxRetries: onMaxRetries
            };
            vscode.postMessage({
              type: 'upsertFeedbackLoop',
              payload: { sourceId: agent.id, loop: loopPayload, originalTargetId: origTargetId || undefined }
            });
          }
          return;
        }
        if (action === 'remove-feedback-loop' && agent) {
          const targetId = actionEl.getAttribute('data-target-id');
          const trigger = actionEl.getAttribute('data-trigger') || undefined;
          if (targetId) {
            vscode.postMessage({
              type: 'removeFeedbackLoop',
              payload: { sourceId: agent.id, targetId: targetId, trigger: trigger }
            });
          }
          return;
        }
        if (action === 'edit-edge-condition') {
          const edgeId = actionEl.getAttribute('data-edge-id');
          if (edgeId) {
            const pane = document.getElementById('canvas-pane');
            const rect = pane ? pane.getBoundingClientRect() : { left: 0, top: 0 };
            const ax = evt.clientX - rect.left;
            const ay = evt.clientY - rect.top;
            openEdgeConditionPopover(edgeId, ax, ay);
          }
          return;
        }
        if (action === 'disconnect-edge') {
          const sourceId = actionEl.getAttribute('data-source-id');
          const targetId = actionEl.getAttribute('data-target-id');
          const edgeKind = actionEl.getAttribute('data-edge-kind') || 'delegation';
          const edgeTrigger = actionEl.getAttribute('data-edge-trigger') || undefined;
          if (sourceId && targetId) {
            state.selectedEdgeId = null;
            if (edgeKind === 'coworker') {
              vscode.postMessage({
                type: 'removeCoWorker',
                payload: { sourceId: sourceId, targetId: targetId }
              });
            } else if (edgeKind === 'feedback') {
              vscode.postMessage({
                type: 'removeFeedbackLoop',
                payload: { sourceId: sourceId, targetId: targetId, trigger: edgeTrigger }
              });
            } else {
              vscode.postMessage({
                type: 'removeDelegation',
                payload: { sourceId: sourceId, targetId: targetId }
              });
            }
          }
          return;
        }
        if (action === 'remove-delegation' && agent) {
          const targetId = actionEl.getAttribute('data-target-id');
          if (targetId) {
            vscode.postMessage({
              type: 'removeDelegation',
              payload: { sourceId: agent.id, targetId: targetId }
            });
          }
          return;
        }
        if (action === 'toggle-mcp' && agent) {
          const serverId = actionEl.getAttribute('data-server-id');
          const currentlyEnabled = actionEl.getAttribute('data-enabled') === 'true';
          if (serverId) {
            vscode.postMessage({
              type: 'toggleMcp',
              payload: { agentId: agent.id, serverId: serverId, enabled: !currentlyEnabled }
            });
          }
          return;
        }
      }

      if (state.skillMenuOpen && !target.closest('#skill-combobox')) {
        state.skillMenuOpen = false;
        state.skillVisibleLimit = 60;
        renderSkillPickerMenu();
      }

      if (state.exportMenuOpen && !target.closest('#export-dropdown')) {
        state.exportMenuOpen = false;
        const menu = document.getElementById('export-dropdown-menu');
        if (menu) {
          menu.classList.add('hidden');
        }
      }

      if (!target.closest('#canvas-context-menu')) {
        const ctxEl = document.getElementById('canvas-context-menu');
        if (ctxEl) {
          ctxEl.classList.add('hidden');
        }
      }

      if (state.editingEdgeConditionId && !target.closest('#edge-condition-popover') && !target.closest('[data-action="edit-edge-condition"]')) {
        closeEdgeConditionPopover();
      }

      if (state.peerDropPending && !target.closest('#peer-drop-popover') && !target.closest('.node-port-group')) {
        closePeerDropPopover();
      }

      if (state.supervisorOverflowOpen && !target.closest('.supervisor-overflow-wrap')) {
        state.supervisorOverflowOpen = false;
        const supMenu = document.getElementById('supervisor-overflow-menu');
        if (supMenu) {
          supMenu.classList.add('hidden');
        }
      }

      if (state.modelMenuOpen && !target.closest('#ag-model-picker') && !target.closest('#ag-model-menu-portal')) {
        state.modelMenuOpen = false;
        state.modelSubmenuId = null;
        renderModelMenuPortal();
        const trig = document.getElementById('btn-model-menu-trigger');
        if (trig) {
          trig.setAttribute('aria-expanded', 'false');
        }
      }

      const submenuArrow = target.closest('[data-action="open-model-submenu"]');
      if (submenuArrow) {
        evt.stopPropagation();
        const subModelId = submenuArrow.getAttribute('data-model-id');
        if (subModelId) {
          updateModelThinkingSubmenu(subModelId, submenuArrow.closest('[data-model-hover-id]'));
        }
        return;
      }

      const btn = target.closest('button');
      if (!btn) {
        return;
      }

      if (btn.id === 'btn-model-menu-trigger') {
        state.modelMenuOpen = !state.modelMenuOpen;
        state.modelSubmenuId = null;
        btn.setAttribute('aria-expanded', state.modelMenuOpen ? 'true' : 'false');
        renderModelMenuPortal();
        return;
      }
      if (btn.getAttribute('data-action') === 'pick-model') {
        const agent = getSelectedAgent();
        const modelId = btn.getAttribute('data-model-id');
        if (agent && modelId) {
          state.modelMenuOpen = false;
          state.modelSubmenuId = null;
          state.customModelMode = false;
          renderModelMenuPortal();
          vscode.postMessage({
            type: 'setAgentModel',
            payload: { agentId: agent.id, model: modelId }
          });
        }
        return;
      }
      if (btn.getAttribute('data-action') === 'pick-model-thinking') {
        const agent = getSelectedAgent();
        const modelId = btn.getAttribute('data-model-id');
        const thinkingLevel = btn.getAttribute('data-thinking-level');
        if (agent && modelId && thinkingLevel) {
          state.modelMenuOpen = false;
          state.modelSubmenuId = null;
          state.customModelMode = false;
          renderModelMenuPortal();
          vscode.postMessage({
            type: 'setAgentModelAndThinking',
            payload: { agentId: agent.id, model: modelId, thinkingLevel: thinkingLevel }
          });
        }
        return;
      }
      if (btn.getAttribute('data-action') === 'open-custom-model') {
        state.modelMenuOpen = false;
        state.modelSubmenuId = null;
        state.customModelMode = 'generic';
        renderModelMenuPortal();
        renderInspector();
        const customInput = document.getElementById('input-agent-model-custom');
        if (customInput) {
          customInput.focus();
          if (typeof customInput.setSelectionRange === 'function') {
            const len = customInput.value.length;
            customInput.setSelectionRange(len, len);
          }
        }
        return;
      }
      if (btn.getAttribute('data-action') === 'fix-blocked-model') {
        const targetId = btn.getAttribute('data-agent-id');
        if (targetId) {
          focusChangeModelForAgent(targetId);
        }
        return;
      }
      if (btn.id === 'btn-toggle-inspector') {
        state.inspectorCollapsed = !state.inspectorCollapsed;
        const drawerEl = document.getElementById('inspector-drawer');
        if (drawerEl) {
          drawerEl.classList.toggle('is-collapsed', state.inspectorCollapsed);
        }
        btn.textContent = state.inspectorCollapsed ? '◂' : '▸';
        btn.title = state.inspectorCollapsed ? 'Expand Details Panel' : 'Minimize Details Panel';
        btn.setAttribute('aria-label', btn.title);
        if (state.cy) {
          setTimeout(function () {
            if (state.cy) {
              state.cy.resize();
              syncGroupFrames();
              schedulePortOverlaySync();
            }
          }, 180);
        }
        return;
      }
      if (btn.id === 'btn-toggle-code-section') {
        if (!state.inspectorSections) {
          state.inspectorSections = { skills: true, worksWith: true, mcp: true, rules: true, code: true };
        }
        state.inspectorSections.code = !state.inspectorSections.code;
        const codeBodyEl = document.getElementById('inspector-code-body');
        const codeChevronEl = document.getElementById('code-section-chevron');
        if (codeBodyEl) {
          codeBodyEl.classList.toggle('hidden', !state.inspectorSections.code);
        }
        if (codeChevronEl) {
          codeChevronEl.textContent = state.inspectorSections.code ? '▾' : '▸';
        }
        btn.setAttribute('aria-expanded', state.inspectorSections.code ? 'true' : 'false');
        return;
      }
      if (btn.id === 'btn-supervisor-overflow') {
        state.supervisorOverflowOpen = !state.supervisorOverflowOpen;
        const menuEl = document.getElementById('supervisor-overflow-menu');
        if (menuEl) {
          menuEl.classList.toggle('hidden', !state.supervisorOverflowOpen);
        }
        btn.setAttribute('aria-expanded', state.supervisorOverflowOpen ? 'true' : 'false');
        return;
      }
      const scopeGroupId = btn.getAttribute('data-refine-scope-group');
      if (scopeGroupId) {
        closeTeamRefineScopeModal();
        if (scopeGroupId === '__all__') {
          state.teamRefineLastScope = {};
          vscode.postMessage({ type: 'refineTeamWithAi', payload: {} });
        } else {
          const groups = (state.layoutData && state.layoutData.groups) || [];
          const grp = groups.find(function (g) { return g.id === scopeGroupId; });
          const agentIds = grp ? getGroupAgentIds(grp) : [];
          const scopePayload = {
            scopeLabel: grp ? 'Group: ' + (grp.title || grp.id) : scopeGroupId,
            agentIds: agentIds
          };
          state.teamRefineLastScope = scopePayload;
          vscode.postMessage({
            type: 'refineTeamWithAi',
            payload: scopePayload
          });
        }
        return;
      }
      const teamCatAttr = btn.getAttribute('data-team-refine-cat');
      if (teamCatAttr) {
        state.teamRefineActiveCategory = teamCatAttr;
        renderTeamRefineModal();
        return;
      }
      if (btn.getAttribute('data-action') === 'view-team-diff') {
        const agentId = btn.getAttribute('data-agent-id');
        const plan = state.teamRefinePlan;
        if (agentId && plan && Array.isArray(plan.agents)) {
          const item = plan.agents.find(function (a) { return a.id === agentId; });
          if (item) {
            vscode.postMessage({
              type: 'viewTeamRefineDiff',
              payload: { agentId: item.id, proposedContent: item.proposedContent }
            });
          }
        }
        return;
      }
      const openFileAttr = btn.getAttribute('data-open-file');
      if (openFileAttr) {
        vscode.postMessage({ type: 'openFile', absolutePath: openFileAttr });
        return;
      }
      const toggleSectionKey = btn.getAttribute('data-toggle-section');
      if (toggleSectionKey) {
        if (!state.inspectorSections) {
          state.inspectorSections = { skills: true, worksWith: true, mcp: true, rules: true, code: true };
        }
        state.inspectorSections[toggleSectionKey] = !state.inspectorSections[toggleSectionKey];
        renderInspector();
        return;
      }
      if (btn.id === 'btn-toggle-coworker-loops') {
        state.coworkerLoopsOpen = !state.coworkerLoopsOpen;
        renderInspector();
        return;
      }
      if (btn.id === 'btn-toggle-add-loop') {
        state.addingFeedbackLoop = true;
        state.coworkerLoopsOpen = true;
        renderInspector();
        return;
      }
      if (btn.id === 'btn-cancel-add-loop') {
        state.addingFeedbackLoop = false;
        renderInspector();
        return;
      }
      if (btn.id === 'btn-confirm-add-loop') {
        const agent = getSelectedAgent();
        const presetEl = document.getElementById('new-loop-preset');
        const presetMode = presetEl ? presetEl.value : 'fix_loop';
        const targetEl = document.getElementById('new-loop-target');
        const trigEl = document.getElementById('new-loop-trigger');
        const actEl = document.getElementById('new-loop-action');
        const retriesEl = document.getElementById('new-loop-retries');
        const onMaxEl = document.getElementById('new-loop-escalate');
        const retriesElAlt = document.getElementById('new-loop-max-retries');
        const onMaxElAlt = document.getElementById('new-loop-on-max');
        const rInput = retriesEl || retriesElAlt;
        const oSelect = onMaxEl || onMaxElAlt;
        if (agent && targetEl) {
          const targetId = targetEl.value;
          if (!targetId) {
            showToast('error', 'Target agent is required.');
            return;
          }
          if (presetMode === 'delegation') {
            state.addingFeedbackLoop = false;
            vscode.postMessage({
              type: 'addDelegation',
              payload: { sourceId: agent.id, targetId: targetId }
            });
            return;
          }
          if (presetMode === 'coworker') {
            state.addingFeedbackLoop = false;
            vscode.postMessage({
              type: 'addCoWorker',
              payload: { sourceId: agent.id, targetId: targetId }
            });
            return;
          }
          const trigger = trigEl ? trigEl.value.trim() : '';
          const actionName = actEl ? actEl.value.trim() : '';
          const rawRetries = rInput && rInput.value.trim() ? Number(rInput.value.trim()) : undefined;
          const onMaxRetries = (oSelect && oSelect.value === 'halt') ? 'halt' : 'escalate_to_supervisor';
          if (!trigger) {
            showToast('error', 'Target agent and trigger are required for a feedback loop.');
            return;
          }
          state.addingFeedbackLoop = false;
          vscode.postMessage({
            type: 'upsertFeedbackLoop',
            payload: {
              sourceId: agent.id,
              loop: {
                target: targetId,
                trigger: trigger,
                action: actionName || undefined,
                maxRetries: (typeof rawRetries === 'number' && !Number.isNaN(rawRetries) && rawRetries > 0) ? Math.min(10, Math.round(rawRetries)) : undefined,
                onMaxRetries: onMaxRetries
              }
            }
          });
        }
        return;
      }
      if (btn.id === 'btn-toggle-peer-custom') {
        const drawer = document.getElementById('peer-custom-drawer');
        if (drawer) {
          const willOpen = drawer.classList.contains('hidden');
          drawer.classList.toggle('hidden', !willOpen);
          btn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
          btn.textContent = willOpen ? '⚙ Custom trigger or retries ▴' : '⚙ Custom trigger or retries ▾';
          clampPeerDropPopoverPosition();
          if (willOpen) {
            const trigInput = document.getElementById('peer-loop-trigger');
            if (trigInput) {
              trigInput.focus();
              trigInput.select();
            }
          }
        }
        return;
      }
      if (btn.id === 'btn-cancel-peer-drop') {
        closePeerDropPopover();
        return;
      }
      if (btn.id === 'btn-confirm-peer-feedback' && state.peerDropPending) {
        const pending = state.peerDropPending;
        const trigInput = document.getElementById('peer-loop-trigger');
        const retriesInput = document.getElementById('peer-loop-retries');
        const escSel = document.getElementById('peer-loop-escalate');
        const trigger = trigInput ? trigInput.value.trim() : '';
        if (!trigger) {
          showToast('error', 'Enter a feedback trigger (for example test_fail).');
          if (trigInput) trigInput.focus();
          return;
        }
        const rawRetries = retriesInput && retriesInput.value.trim() ? Number(retriesInput.value.trim()) : undefined;
        const onMaxRetries = (escSel && escSel.value === 'halt') ? 'halt' : 'escalate_to_supervisor';
        closePeerDropPopover();
        const actionInput = document.getElementById('peer-loop-action');
        const actionVal = actionInput && actionInput.value.trim() ? actionInput.value.trim() : 'revise_and_resubmit';
        vscode.postMessage({
          type: 'upsertFeedbackLoop',
          payload: {
            sourceId: pending.sourceId,
            loop: {
              target: pending.targetId,
              trigger: trigger,
              action: actionVal,
              maxRetries: (typeof rawRetries === 'number' && !Number.isNaN(rawRetries) && rawRetries > 0) ? Math.min(10, Math.round(rawRetries)) : undefined,
              onMaxRetries: onMaxRetries
            }
          }
        });
        return;
      }

      switch (btn.id) {
        case 'btn-undo':
          vscode.postMessage({ type: 'undo' });
          break;
        case 'btn-new-agent':
        case 'btn-empty-create':
        case 'btn-open-manual-new-agent':
          openNewAgentModal();
          break;
        case 'btn-add-group':
          createGroupFrame(null);
          break;
        case 'btn-fix-all-missing':
          vscode.postMessage({ type: 'fixAllMissingSkills' });
          break;
        case 'btn-export-menu': {
          state.exportMenuOpen = !state.exportMenuOpen;
          const menu = document.getElementById('export-dropdown-menu');
          if (menu) {
            if (state.exportMenuOpen) {
              menu.classList.remove('hidden');
            } else {
              menu.classList.add('hidden');
            }
          }
          break;
        }
        case 'btn-shortcuts':
          toggleShortcutsModal();
          break;
        case 'btn-close-shortcuts-modal':
          toggleShortcutsModal(false);
          break;
        case 'btn-close-mermaid-modal': {
          const mModal = document.getElementById('mermaid-modal');
          if (mModal) {
            mModal.classList.add('hidden');
          }
          break;
        }
        case 'btn-copy-mermaid': {
          const ta = document.getElementById('mermaid-output-text');
          if (ta) {
            vscode.postMessage({ type: 'copyToClipboard', text: ta.value });
          }
          break;
        }
        case 'btn-save-mermaid': {
          const ta = document.getElementById('mermaid-output-text');
          if (ta) {
            vscode.postMessage({
              type: 'exportTopology',
              payload: { format: 'mermaid', data: ta.value }
            });
          }
          break;
        }
        case 'btn-search-prev':
          if (state.searchMatchedIds.length > 0) {
            state.searchMatchIndex = (state.searchMatchIndex - 1 + state.searchMatchedIds.length) % state.searchMatchedIds.length;
            updateSearchControls();
            focusMatchedAgent(state.searchMatchedIds[state.searchMatchIndex]);
          }
          break;
        case 'btn-search-next':
          if (state.searchMatchedIds.length > 0) {
            state.searchMatchIndex = (state.searchMatchIndex + 1) % state.searchMatchedIds.length;
            updateSearchControls();
            focusMatchedAgent(state.searchMatchedIds[state.searchMatchIndex]);
          }
          break;
        case 'btn-search-clear': {
          state.searchQuery = '';
          state.searchRoleFilter = 'all';
          state.searchMatchIndex = 0;
          const sInput = document.getElementById('canvas-search-input');
          const sRole = document.getElementById('canvas-search-role');
          if (sInput) sInput.value = '';
          if (sRole) sRole.value = 'all';
          applyCanvasSearch(false);
          break;
        }
        case 'btn-save-edge-cond': {
          const edge = state.snapshot && (state.snapshot.edges || []).find(function (e) {
            return e.id === state.editingEdgeConditionId;
          });
          const inputEl = document.getElementById('input-edge-condition');
          if (edge && inputEl) {
            const val = inputEl.value.trim();
            closeEdgeConditionPopover();
            vscode.postMessage({
              type: 'setEdgeCondition',
              payload: { sourceId: edge.source, targetId: edge.target, condition: val || null }
            });
          }
          break;
        }
        case 'btn-clear-edge-cond': {
          const edge = state.snapshot && (state.snapshot.edges || []).find(function (e) {
            return e.id === state.editingEdgeConditionId;
          });
          if (edge) {
            closeEdgeConditionPopover();
            vscode.postMessage({
              type: 'setEdgeCondition',
              payload: { sourceId: edge.source, targetId: edge.target, condition: null }
            });
          }
          break;
        }
        case 'btn-cancel-edge-cond':
          closeEdgeConditionPopover();
          break;
        case 'btn-toggle-connect-mode':
          state.connectMode = !state.connectMode;
          state.connectSourceId = null;
          state.selectedEdgeId = null;
          updateGraph(false);
          break;
        case 'btn-fit-view':
          fitGraphView();
          break;
        case 'btn-zoom-in':
          if (state.cy) {
            const nextZoom = Math.min(2.2, state.cy.zoom() * 1.22);
            state.cy.zoom({ level: nextZoom, renderedPosition: { x: state.cy.width() / 2, y: state.cy.height() / 2 } });
            updateCanvasControls();
          }
          break;
        case 'btn-zoom-out':
          if (state.cy) {
            const nextZoom = Math.max(0.25, state.cy.zoom() * 0.82);
            state.cy.zoom({ level: nextZoom, renderedPosition: { x: state.cy.width() / 2, y: state.cy.height() / 2 } });
            updateCanvasControls();
          }
          break;
        case 'btn-zoom-reset':
          if (state.cy) {
            state.cy.zoom({ level: 1, renderedPosition: { x: state.cy.width() / 2, y: state.cy.height() / 2 } });
            updateCanvasControls();
          }
          break;
        case 'btn-toggle-layout': {
          const nextDir = state.layout === 'LR' ? 'TB' : 'LR';
          state.layout = nextDir;
          state.layoutInitialized = true;
          updateCanvasControls();
          runGraphLayout(true);
          captureNodePositionsFromCy();
          scheduleSaveLayout();
          vscode.postMessage({ type: 'setDefaultLayout', direction: nextDir });
          break;
        }
        case 'btn-cite-all-rules': {
          const agent = getSelectedAgent();
          const snap = state.snapshot;
          const editorEl = document.getElementById('agent-code-editor');
          if (!agent || !snap || !editorEl) {
            break;
          }
          const workspaceRules = snap.workspaceRules || [];
          const agentAlignments = (snap.ruleAlignments && snap.ruleAlignments[agent.id]) || {};
          const uncited = workspaceRules.filter(function (rule) {
            return (agentAlignments[rule.id] || 'neutral') === 'neutral';
          });
          if (uncited.length === 0) {
            showToast('info', 'All workspace rules are already cited.');
            break;
          }
          const existing = editorEl.value || '';
          const lines = uncited
            .map(function (r) { return '- Follow workspace rule: ' + r.text; })
            .filter(function (line) { return existing.indexOf(line) === -1; });
          if (lines.length === 0) {
            showToast('info', 'All uncited rules are already in the editor.');
            break;
          }
          editorEl.value = existing.replace(/\s*$/, '') + '\n' + lines.join('\n') + '\n';
          state.isDirtyEditor = true;
          updateDirtyBadge();
          editorEl.focus();
          showToast('info', 'Cited ' + lines.length + ' rule(s) in editor. Click Save Agent Code (Ctrl+S) to persist.');
          break;
        }
        case 'btn-open-rules':
        case 'btn-empty-rules':
        case 'btn-inspector-open-rules':
        case 'btn-open-rules-inline':
          vscode.postMessage({ type: 'openRules' });
          break;
        case 'btn-test-mcps':
        case 'btn-inline-test-mcps':
          state.isTestingMcps = true;
          renderInspector();
          vscode.postMessage({ type: 'testMcps' });
          break;
        case 'btn-guardrails-matrix':
          openGuardrailsModal();
          break;
        case 'btn-close-guardrails-modal':
          closeGuardrailsModal();
          break;
        case 'btn-refine-team':
          openTeamRefineScopeModal();
          break;
        case 'btn-close-team-scope-modal':
          closeTeamRefineScopeModal();
          break;
        case 'btn-close-team-refine-modal':
        case 'btn-cancel-team-refine':
          closeTeamRefineModal();
          break;
        case 'btn-retry-team-refine': {
          closeTeamRefineModal();
          const lastScope = state.teamRefineLastScope || {};
          vscode.postMessage({
            type: 'refineTeamWithAi',
            payload: {
              scopeLabel: lastScope.scopeLabel,
              agentIds: lastScope.agentIds,
              useOfflineFallback: false
            }
          });
          break;
        }
        case 'btn-fallback-team-refine': {
          closeTeamRefineModal();
          const lastScope = state.teamRefineLastScope || {};
          vscode.postMessage({
            type: 'refineTeamWithAi',
            payload: {
              scopeLabel: lastScope.scopeLabel,
              agentIds: lastScope.agentIds,
              useOfflineFallback: true
            }
          });
          break;
        }
        case 'btn-retry-single-refine': {
          const agent = getSelectedAgent();
          if (agent) {
            state.pendingRefinement = null;
            renderInspector();
            vscode.postMessage({
              type: 'refineAgentWithAi',
              payload: { agentId: agent.id, useOfflineFallback: false }
            });
          }
          break;
        }
        case 'btn-fallback-single-refine': {
          const agent = getSelectedAgent();
          if (agent) {
            state.pendingRefinement = null;
            renderInspector();
            vscode.postMessage({
              type: 'refineAgentWithAi',
              payload: { agentId: agent.id, useOfflineFallback: true }
            });
          }
          break;
        }
        case 'btn-auto-find-skills': {
          const agent = getSelectedAgent();
          if (agent && !state.isOptimizingSkills) {
            state.isOptimizingSkills = true;
            renderInspector();
            vscode.postMessage({
              type: 'optimizeAgentSkills',
              payload: { agentId: agent.id }
            });
          }
          break;
        }
        case 'btn-close-skill-opt-modal':
        case 'btn-cancel-skill-opt':
          closeSkillOptimizerModal();
          break;
        case 'btn-apply-skill-opt': {
          const plan = state.skillOptimizationPlan;
          if (plan) {
            const resultingPaths = computeOptimalSkillsFromSelections();
            closeSkillOptimizerModal();
            vscode.postMessage({
              type: 'applyOptimizedSkills',
              payload: {
                agentId: plan.agentId,
                skillRelativePaths: resultingPaths
              }
            });
          }
          break;
        }
        case 'btn-apply-team-refine': {
          const plan = state.teamRefinePlan;
          if (plan) {
            const selectedAgents = (plan.agents || [])
              .filter(function (a) {
                return Boolean(state.teamRefineSelectedIds[a.id]);
              })
              .map(function (a) {
                return { id: a.id, proposedContent: a.proposedContent };
              });
            const selectedCompressions = (plan.skillCompressions || []).filter(function (c) {
              return Boolean(state.teamRefineSelectedCompressionIds[c.id]);
            });
            if (selectedAgents.length > 0 || selectedCompressions.length > 0) {
              closeTeamRefineModal();
              vscode.postMessage({
                type: 'applyTeamRefinement',
                payload: {
                  agents: selectedAgents,
                  skillCompressions: selectedCompressions
                }
              });
            }
          }
          break;
        }
        case 'btn-apply-custom-model': {
          const agent = getSelectedAgent();
          const inputEl = document.getElementById('input-agent-model-custom');
          if (agent && inputEl) {
            let customModel = inputEl.value.trim();
            if (!customModel) {
              customModel = 'auto';
            }
            state.customModelMode = false;
            renderInspector();
            vscode.postMessage({
              type: 'setAgentModel',
              payload: { agentId: agent.id, model: customModel }
            });
          }
          break;
        }
        case 'btn-cancel-custom-model':
          state.customModelMode = false;
          renderInspector();
          break;
        case 'btn-apply-refinement': {
          const agent = getSelectedAgent();
          if (agent && state.pendingRefinement && state.pendingRefinement.agentId === agent.id) {
            const proposed = state.pendingRefinement.proposedContent;
            state.pendingRefinement = null;
            state.isDirtyEditor = false;
            vscode.postMessage({
              type: 'applyRefinement',
              payload: { agentId: agent.id, proposedContent: proposed }
            });
          }
          break;
        }
        case 'btn-dismiss-refinement':
          state.pendingRefinement = null;
          renderInspector();
          break;
        case 'btn-refresh':
        case 'btn-empty-refresh':
          vscode.postMessage({ type: 'refresh' });
          break;
        case 'btn-empty-import':
          vscode.postMessage({ type: 'importAgentsFolder' });
          break;
        case 'btn-toggle-simulator': {
          state.simulatorOpen = !state.simulatorOpen;
          renderSimulatorDrawer();
          updateCanvasWireBar();
          if (state.simulatorOpen) {
            const simInput = document.getElementById('simulator-prompt-input');
            if (simInput) {
              simInput.focus();
            }
          }
          break;
        }
        case 'btn-close-simulator':
          state.simulatorOpen = false;
          if (!state.simulationResult) {
            state.liveTrace.pausedBySimulator = false;
            renderLiveTraceStrip();
            schedulePortOverlaySync();
          }
          renderSimulatorDrawer();
          updateCanvasWireBar();
          break;
        case 'btn-clear-simulator':
          clearSimulation(true);
          state.liveTrace.pausedBySimulator = false;
          renderLiveTraceStrip();
          schedulePortOverlaySync();
          break;
        case 'btn-replay-simulator':
          state.liveTrace.pausedBySimulator = true;
          renderLiveTraceStrip();
          startSimulationReplay();
          break;
        case 'btn-toggle-live-viewer': {
          const nextEnabled = !(state.liveTrace && state.liveTrace.enabled !== false);
          if (state.liveTrace) {
            state.liveTrace.enabled = nextEnabled;
          }
          if (!nextEnabled) {
            clearLiveTraceState();
          } else {
            updateLiveToolbarPill();
          }
          vscode.postMessage({
            type: 'setLiveViewerEnabled',
            payload: { enabled: nextEnabled }
          });
          break;
        }
        case 'btn-clear-live-trace':
          clearLiveTraceState();
          vscode.postMessage({ type: 'clearLiveTrace' });
          break;
        case 'btn-toggle-live-trace-strip':
          state.liveTrace.stripCollapsed = !state.liveTrace.stripCollapsed;
          renderLiveTraceStrip();
          break;
        case 'btn-enable-live-trace-rule':
          vscode.postMessage({ type: 'enableLiveTraceRule' });
          break;
        case 'btn-enable-model-routing-rule':
          vscode.postMessage({ type: 'enableModelRoutingRule' });
          break;
        case 'btn-install-team-shortcut':
          vscode.postMessage({ type: 'installTeamShortcutSkill' });
          break;
        case 'btn-copy-team-prompt': {
          const promptTxt = 'Use the agents in .antigravity/agents/ (following .antigravity/rules.md), spawn each specialist subagent for its part of the work, and log each step to .antigravity/live-trace.jsonl.';
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(promptTxt).then(function () {
              showToast('info', 'Copied /my-agents team prompt to clipboard.');
            }).catch(function () {
              showToast('info', promptTxt);
            });
          } else {
            showToast('info', promptTxt);
          }
          break;
        }
        case 'btn-toggle-skill-menu': {
          state.skillMenuOpen = !state.skillMenuOpen;
          state.skillActiveIndex = 0;
          renderSkillPickerMenu();
          if (state.skillMenuOpen) {
            const searchInput = document.getElementById('skill-search-input');
            if (searchInput) {
              searchInput.focus();
            }
          }
          break;
        }
        case 'btn-toggle-create-skill':
          state.showCreateSkillBar = !state.showCreateSkillBar;
          renderInspector();
          if (state.showCreateSkillBar) {
            const slugEl = document.getElementById('new-skill-slug');
            if (slugEl) {
              slugEl.focus();
            }
          }
          break;
        case 'btn-cancel-create-skill':
          state.showCreateSkillBar = false;
          renderInspector();
          break;
        case 'btn-save-agent-code':
          saveAgentCode();
          break;
        case 'btn-close-modal':
        case 'btn-cancel-modal':
          closeNewAgentModal();
          break;
        default:
          break;
      }
    });

    app.addEventListener('change', function (evt) {
      const target = evt.target;
      if (target instanceof HTMLInputElement && target.id === 'sim-failure-checkbox') {
        state.simulateTestFailure = Boolean(target.checked);
        return;
      }
      if (!(target instanceof HTMLSelectElement)) {
        return;
      }

      if (target.id === 'new-loop-preset') {
        const mode = target.value;
        const trigEl = document.getElementById('new-loop-trigger');
        const actEl = document.getElementById('new-loop-action');
        const retEl = document.getElementById('new-loop-max-retries');
        const escEl = document.getElementById('new-loop-on-max');
        const presetMap = {
          fix_loop: { trigger: 'test_fail', action: 'revise_and_resubmit', retries: '3', esc: 'escalate_to_supervisor' },
          qa_submit: { trigger: 'implementation_ready', action: 'submit_for_qa', retries: '', esc: 'escalate_to_supervisor' },
          qa_passed: { trigger: 'audit_passed', action: 'trigger_release_delivery', retries: '', esc: 'halt' },
          stage_handoff: { trigger: 'plan_ready', action: 'handoff_to_next_stage', retries: '', esc: 'escalate_to_supervisor' },
          escalation: { trigger: 'max_retries_exceeded', action: 'escalate_to_supervisor', retries: '', esc: 'escalate_to_supervisor' }
        };
        const cfg = presetMap[mode];
        if (cfg) {
          if (trigEl) trigEl.value = cfg.trigger;
          if (actEl) actEl.value = cfg.action;
          if (retEl) retEl.value = cfg.retries;
          if (escEl) escEl.value = cfg.esc;
        }
        return;
      }

      if (target.id === 'select-agent-role') {
        const agent = getSelectedAgent();
        if (agent && target.value) {
          vscode.postMessage({
            type: 'setAgentRole',
            payload: { agentId: agent.id, role: target.value }
          });
        }
        return;
      }

      if (target.id === 'canvas-search-role') {
        state.searchRoleFilter = target.value || 'all';
        state.searchMatchIndex = 0;
        applyCanvasSearch(true);
        return;
      }

      if (target.id === 'select-agent-model') {
        const agent = getSelectedAgent();
        if (agent) {
          if (target.value === '__custom__') {
            state.customModelMode = true;
            renderInspector();
            const customInput = document.getElementById('input-agent-model-custom');
            if (customInput) {
              customInput.focus();
            }
          } else {
            state.customModelMode = false;
            vscode.postMessage({
              type: 'setAgentModel',
              payload: { agentId: agent.id, model: target.value }
            });
          }
        }
        return;
      }

      if (target.id === 'select-thinking-level') {
        const agent = getSelectedAgent();
        if (agent) {
          vscode.postMessage({
            type: 'setAgentThinkingLevel',
            payload: { agentId: agent.id, thinkingLevel: target.value }
          });
        }
        return;
      }

      if (target.id === 'select-supervised-by') {
        const agent = getSelectedAgent();
        if (agent) {
          const supervisorId = target.value ? target.value : null;
          vscode.postMessage({
            type: 'setSupervisor',
            payload: { agentId: agent.id, supervisorId: supervisorId }
          });
        }
        return;
      }

      if (target.id === 'select-add-delegate') {
        const agent = getSelectedAgent();
        const targetId = target.value;
        if (agent && targetId) {
          vscode.postMessage({
            type: 'addDelegation',
            payload: { sourceId: agent.id, targetId: targetId }
          });
        }
        target.value = '';
        return;
      }

      if (target.id === 'select-add-coworker') {
        const agent = getSelectedAgent();
        const targetId = target.value;
        if (agent && targetId) {
          vscode.postMessage({
            type: 'addCoWorker',
            payload: { sourceId: agent.id, targetId: targetId }
          });
        }
        target.value = '';
        return;
      }

      if (target.id === 'ai-agent-parent') {
        state.aiParentDraft = target.value;
        return;
      }

      const teamRefineToggleId = target.getAttribute('data-team-refine-toggle');
      if (teamRefineToggleId) {
        state.teamRefineSelectedIds[teamRefineToggleId] = Boolean(target.checked);
        renderTeamRefineModal();
        return;
      }

      const teamCompToggleId = target.getAttribute('data-team-comp-toggle');
      if (teamCompToggleId) {
        state.teamRefineSelectedCompressionIds[teamCompToggleId] = Boolean(target.checked);
        renderTeamRefineModal();
        return;
      }

      const skillOptToggleId = target.getAttribute('data-skill-opt-toggle');
      if (skillOptToggleId) {
        state.skillOptSelectedIds[skillOptToggleId] = Boolean(target.checked);
        renderSkillOptimizerModal();
        return;
      }

      if (target.id === 'select-add-skill') {
        const skillRelativePath = target.value;
        const agent = getSelectedAgent();
        if (agent && skillRelativePath) {
          vscode.postMessage({
            type: 'assignSkill',
            payload: {
              agentId: agent.id,
              skillRelativePath: skillRelativePath
            }
          });
        }
        target.value = '';
      }
    });

    app.addEventListener('focusin', function (evt) {
      const target = evt.target;
      if (target instanceof HTMLInputElement && target.id === 'skill-search-input') {
        if (!state.skillMenuOpen) {
          state.skillMenuOpen = true;
          state.skillActiveIndex = 0;
          renderSkillPickerMenu();
        }
      }
    });

    app.addEventListener('input', function (evt) {
      const target = evt.target;
      if (!(target instanceof HTMLElement)) {
        return;
      }

      if (target.id === 'canvas-search-input') {
        state.searchQuery = target.value;
        state.searchMatchIndex = 0;
        applyCanvasSearch(false);
        return;
      }

      if (target.id === 'ai-agent-prompt') {
        state.aiPromptDraft = target.value;
        return;
      }

      if (target.id === 'ai-rules-prompt') {
        state.aiRulesPromptDraft = target.value;
        return;
      }

      if (target.id === 'empty-ai-prompt') {
        state.emptyAiPromptDraft = target.value;
        return;
      }

      if (target.id === 'simulator-prompt-input') {
        state.simulatorPrompt = target.value;
        return;
      }

      if (target.id === 'skill-search-input') {
        state.skillSearchQuery = target.value;
        state.skillMenuOpen = true;
        state.skillActiveIndex = 0;
        renderSkillPickerMenu();
        return;
      }

      if (target.id === 'agent-code-editor') {
        state.isDirtyEditor = true;
        updateDirtyBadge();
        return;
      }

      if (target.id === 'new-agent-name') {
        if (!state.slugManuallyEdited) {
          const idInput = document.getElementById('new-agent-id');
          if (idInput) {
            idInput.value = slugify(target.value);
          }
        }
        return;
      }

      if (target.id === 'new-agent-id') {
        state.slugManuallyEdited = target.value.trim().length > 0;
      }
    });

    app.addEventListener('focusout', function (evt) {
      const target = evt.target;
      if (target instanceof HTMLInputElement && target.classList.contains('group-title-input')) {
        commitGroupTitleEdit(target);
      } else if (
        target instanceof HTMLInputElement &&
        (target.id === 'inspector-agent-name-input' || target.id === 'canvas-agent-rename-input')
      ) {
        commitAgentRename(target);
      }
    });

    app.addEventListener('dblclick', function (evt) {
      const target = evt.target;
      if (!(target instanceof Element)) {
        return;
      }
      const nameHeading = target.closest('#inspector-agent-name');
      if (nameHeading) {
        const agentId = nameHeading.getAttribute('data-agent-id');
        if (agentId) {
          evt.preventDefault();
          closeCanvasAgentRename();
          state.editingAgentNameId = agentId;
          state.editingAgentNameSource = 'inspector';
          renderInspector();
          const inp = document.getElementById('inspector-agent-name-input');
          if (inp) {
            inp.focus();
            inp.select();
          }
        }
        return;
      }
      const header = target.closest('.group-frame-header');
      if (header) {
        const groupId = header.getAttribute('data-group-header');
        if (groupId) {
          state.selectedGroupId = groupId;
          state.editingGroupId = groupId;
          syncGroupFrames();
        }
      }
    });

    app.addEventListener('mousedown', function (evt) {
      const target = evt.target;
      if (!(target instanceof Element)) {
        return;
      }
      if (target.classList.contains('group-title-input')) {
        return;
      }

      const resizeEl = target.closest('[data-group-resize]');
      if (resizeEl && state.cy) {
        evt.preventDefault();
        evt.stopPropagation();
        const groupId = resizeEl.getAttribute('data-group-id');
        const dir = resizeEl.getAttribute('data-group-resize');
        const grp = (state.layoutData.groups || []).find(function (g) { return g.id === groupId; });
        if (grp && dir) {
          state.selectedGroupId = groupId;
          state.selectedAgentId = null;
          state.selectedEdgeId = null;
          state.groupDrag = {
            type: 'resize',
            groupId: groupId,
            dir: dir,
            startX: evt.clientX,
            startY: evt.clientY,
            origBounds: { x: grp.bounds.x, y: grp.bounds.y, width: grp.bounds.width, height: grp.bounds.height }
          };
          syncGroupFrames();
        }
        return;
      }

      const headerEl = target.closest('[data-group-header]');
      if (headerEl && state.cy) {
        evt.preventDefault();
        evt.stopPropagation();
        const groupId = headerEl.getAttribute('data-group-header');
        const grp = (state.layoutData.groups || []).find(function (g) { return g.id === groupId; });
        if (grp) {
          const now = Date.now();
          const isSecondPress =
            evt.detail >= 2 ||
            (state.lastGroupHeaderClick &&
              state.lastGroupHeaderClick.groupId === groupId &&
              now - state.lastGroupHeaderClick.ts < 420);

          if (isSecondPress && !evt.shiftKey) {
            state.lastGroupHeaderClick = { groupId: null, ts: 0 };
            state.groupDrag = null;
            state.selectedGroupId = groupId;
            state.selectedAgentId = null;
            state.selectedEdgeId = null;
            state.editingGroupId = groupId;
            syncGroupFrames();
            return;
          }

          state.lastGroupHeaderClick = { groupId: groupId, ts: now };
          state.selectedGroupId = groupId;
          state.selectedAgentId = null;
          state.selectedEdgeId = null;

          const enclosedNodes = [];
          if (!evt.shiftKey) {
            state.cy.nodes().forEach(function (node) {
              if (isNodeInsideBounds(node, grp.bounds)) {
                const pos = node.position();
                enclosedNodes.push({ id: node.id(), origX: pos.x, origY: pos.y });
              }
            });
          }

          state.groupDrag = {
            type: 'move',
            groupId: groupId,
            startX: evt.clientX,
            startY: evt.clientY,
            origBounds: { x: grp.bounds.x, y: grp.bounds.y, width: grp.bounds.width, height: grp.bounds.height },
            enclosedNodes: enclosedNodes
          };
          updateGraph(false);
          renderInspector();
          syncGroupFrames();
        }
      }
    });

    window.addEventListener('keydown', function (evt) {
      const target = evt.target;
      const shortcutsModal = document.getElementById('shortcuts-modal');
      const isShortcutsOpen = Boolean(shortcutsModal && !shortcutsModal.classList.contains('hidden'));
      if (isShortcutsOpen) {
        if (evt.key === 'Escape' || evt.key === '?') {
          evt.preventDefault();
          toggleShortcutsModal(false);
          const cp = document.getElementById('canvas-pane');
          if (cp) {
            cp.focus({ preventScroll: true });
          }
        }
        return;
      }
      if (target instanceof HTMLInputElement && target.classList.contains('group-title-input')) {
        if (evt.key === 'Enter') {
          evt.preventDefault();
          commitGroupTitleEdit(target);
        } else if (evt.key === 'Escape') {
          evt.preventDefault();
          state.editingGroupId = null;
          syncGroupFrames();
        }
        return;
      }

      if (
        target instanceof HTMLInputElement &&
        (target.id === 'inspector-agent-name-input' || target.id === 'canvas-agent-rename-input')
      ) {
        if (evt.key === 'Enter') {
          evt.preventDefault();
          commitAgentRename(target);
        } else if (evt.key === 'Escape') {
          evt.preventDefault();
          target.dataset.committed = '1';
          state.editingAgentNameId = null;
          state.editingAgentNameSource = null;
          closeCanvasAgentRename();
          renderInspector();
        }
        return;
      }

      if (target instanceof HTMLInputElement && target.id === 'input-agent-model-custom') {
        if (evt.key === 'Enter') {
          evt.preventDefault();
          const applyBtn = document.getElementById('btn-apply-custom-model');
          if (applyBtn) applyBtn.click();
        } else if (evt.key === 'Escape') {
          evt.preventDefault();
          state.customModelMode = false;
          renderInspector();
        }
        return;
      }

      if (target instanceof HTMLInputElement && target.id === 'input-edge-condition') {
        if (evt.key === 'Enter') {
          evt.preventDefault();
          const saveBtn = document.getElementById('btn-save-edge-cond');
          if (saveBtn) saveBtn.click();
        } else if (evt.key === 'Escape') {
          evt.preventDefault();
          closeEdgeConditionPopover();
        }
        return;
      }

      if (target instanceof HTMLInputElement && target.id === 'canvas-search-input') {
        if (evt.key === 'Enter' && state.searchMatchedIds.length > 0) {
          evt.preventDefault();
          if (evt.shiftKey) {
            state.searchMatchIndex = (state.searchMatchIndex - 1 + state.searchMatchedIds.length) % state.searchMatchedIds.length;
          } else {
            focusMatchedAgent(state.searchMatchedIds[state.searchMatchIndex]);
            state.searchMatchIndex = (state.searchMatchIndex + 1) % state.searchMatchedIds.length;
          }
          updateSearchControls();
          return;
        }
        if (evt.key === 'Escape') {
          if (state.searchQuery || state.searchRoleFilter !== 'all') {
            evt.preventDefault();
            state.searchQuery = '';
            state.searchRoleFilter = 'all';
            const si = document.getElementById('canvas-search-input');
            const sr = document.getElementById('canvas-search-role');
            if (si) si.value = '';
            if (sr) sr.value = 'all';
            applyCanvasSearch(false);
          } else {
            target.blur();
            const cp = document.getElementById('canvas-pane');
            if (cp) cp.focus();
          }
          return;
        }
      }

      if ((evt.ctrlKey || evt.metaKey) && evt.key.toLowerCase() === 's') {
        if ((target instanceof HTMLElement && target.id === 'agent-code-editor') || getSelectedAgent()) {
          evt.preventDefault();
          saveAgentCode();
        }
        return;
      }

      if (target instanceof HTMLInputElement && target.id === 'skill-search-input') {
        const items = document.querySelectorAll('#skill-picker-menu .skill-picker-item');
        if (evt.key === 'ArrowDown' && items.length > 0) {
          evt.preventDefault();
          state.skillMenuOpen = true;
          state.skillActiveIndex = (state.skillActiveIndex + 1) % items.length;
          renderSkillPickerMenu();
          return;
        }
        if (evt.key === 'ArrowUp' && items.length > 0) {
          evt.preventDefault();
          state.skillMenuOpen = true;
          state.skillActiveIndex = (state.skillActiveIndex - 1 + items.length) % items.length;
          renderSkillPickerMenu();
          return;
        }
        if (evt.key === 'Enter' && state.skillMenuOpen && items.length > 0) {
          evt.preventDefault();
          const activeItem = items[state.skillActiveIndex] || items[0];
          const skillPath = activeItem && activeItem.getAttribute('data-skill-path');
          if (skillPath) {
            assignSkillFromPicker(skillPath);
          }
          return;
        }
        if (evt.key === 'Escape' && state.skillMenuOpen) {
          evt.preventDefault();
          state.skillMenuOpen = false;
          renderSkillPickerMenu();
          return;
        }
      }

      if (evt.key === 'Escape') {
        closeFloatingMenus();
        toggleShortcutsModal(false);
        closeGuardrailsModal();
        closeTeamRefineScopeModal();
        closeTeamRefineModal();
        closeSkillOptimizerModal();
        const mModal = document.getElementById('mermaid-modal');
        if (mModal && !mModal.classList.contains('hidden')) {
          mModal.classList.add('hidden');
        }
        if (state.portDrag) {
          state.portDrag = null;
          syncPortOverlay();
        }
        if (state.connectMode || state.connectSourceId || state.selectedEdgeId || state.selectedGroupId) {
          state.connectMode = false;
          state.connectSourceId = null;
          state.selectedEdgeId = null;
          state.selectedGroupId = null;
          updateGraph(false);
          syncGroupFrames();
        }
        if (state.skillMenuOpen) {
          state.skillMenuOpen = false;
          renderSkillPickerMenu();
        }
        const modal = document.getElementById('new-agent-modal');
        if (modal && !modal.classList.contains('hidden')) {
          closeNewAgentModal();
          return;
        }
        if (state.searchQuery || state.searchRoleFilter !== 'all') {
          state.searchQuery = '';
          state.searchRoleFilter = 'all';
          const si = document.getElementById('canvas-search-input');
          const sr = document.getElementById('canvas-search-role');
          if (si) si.value = '';
          if (sr) sr.value = 'all';
          applyCanvasSearch(false);
          return;
        }
        if (state.selectedAgentId) {
          selectAgent(null);
        }
        return;
      }

      if ((evt.ctrlKey || evt.metaKey) && !evt.shiftKey && !evt.altKey && evt.key.toLowerCase() === 'z' && !isEditableTarget(target)) {
        evt.preventDefault();
        vscode.postMessage({ type: 'undo' });
        return;
      }

      // Global Canvas & Navigation Keyboard Shortcuts (when not typing in inputs)
      if (!isEditableTarget(target) && !evt.ctrlKey && !evt.metaKey && !evt.altKey) {
        if (evt.key === '?') {
          evt.preventDefault();
          toggleShortcutsModal();
          return;
        }
        if (evt.key === '/') {
          const searchInput = document.getElementById('canvas-search-input');
          if (searchInput && !searchInput.closest('.hidden')) {
            evt.preventDefault();
            searchInput.focus();
            searchInput.select();
          }
          return;
        }
        if (evt.key === 'n' || evt.key === 'N') {
          evt.preventDefault();
          openNewAgentModal();
          return;
        }
        if (evt.key === 'f' || evt.key === 'F') {
          evt.preventDefault();
          fitGraphView();
          return;
        }
        if (evt.key === ' ') {
          evt.preventDefault();
          state.connectMode = !state.connectMode;
          state.connectSourceId = null;
          state.selectedEdgeId = null;
          updateGraph(false);
          return;
        }
        if (evt.key === 'Enter') {
          const selAgent = getSelectedAgent();
          const editorEl = document.getElementById('agent-code-editor');
          if (selAgent && editorEl) {
            evt.preventDefault();
            editorEl.focus();
          } else {
            const aiPrompt = document.getElementById('ai-agent-prompt');
            if (aiPrompt) {
              evt.preventDefault();
              aiPrompt.focus();
            }
          }
          return;
        }
        if (evt.key === 'Delete' || evt.key === 'Backspace') {
          if (state.selectedEdgeId && state.snapshot) {
            const edge = (state.snapshot.edges || []).find(function (e) { return e.id === state.selectedEdgeId; });
            if (edge) {
              evt.preventDefault();
              state.selectedEdgeId = null;
              if (edge.kind === 'coworker') {
                vscode.postMessage({
                  type: 'removeCoWorker',
                  payload: { sourceId: edge.source, targetId: edge.target }
                });
              } else if (edge.kind === 'feedback') {
                vscode.postMessage({
                  type: 'removeFeedbackLoop',
                  payload: { sourceId: edge.source, targetId: edge.target, trigger: edge.trigger }
                });
              } else {
                vscode.postMessage({
                  type: 'removeDelegation',
                  payload: { sourceId: edge.source, targetId: edge.target }
                });
              }
            }
          } else if (state.selectedGroupId) {
            evt.preventDefault();
            deleteGroupFrame(state.selectedGroupId);
          } else if (state.selectedAgentId) {
            evt.preventDefault();
            vscode.postMessage({
              type: 'deleteAgent',
              payload: { agentId: state.selectedAgentId }
            });
          }
          return;
        }
        if (evt.key === 'ArrowUp' || evt.key === 'ArrowDown' || evt.key === 'ArrowLeft' || evt.key === 'ArrowRight') {
          evt.preventDefault();
          navigateGraphWithArrow(evt.key);
        }
      }
    });

    app.addEventListener('submit', function (evt) {
      const form = evt.target;
      if (!(form instanceof HTMLFormElement)) {
        return;
      }
      evt.preventDefault();

      if (form.id === 'simulator-form') {
        const simInput = document.getElementById('simulator-prompt-input');
        const simText = simInput ? simInput.value.trim() : '';
        if (!simText) {
          showToast('error', 'Enter a sample prompt to simulate routing.');
          if (simInput) simInput.focus();
          return;
        }
        state.simulatorPrompt = simText;
        vscode.postMessage({
          type: 'simulatePrompt',
          prompt: simText,
          simulateTestFailure: Boolean(state.simulateTestFailure)
        });
        return;
      }

      if (form.id === 'empty-ai-form') {
        const emptyInput = document.getElementById('empty-ai-prompt');
        const promptText = emptyInput ? emptyInput.value.trim() : '';
        if (!promptText) {
          showToast('error', 'Describe what you want your first agent to do.');
          if (emptyInput) emptyInput.focus();
          return;
        }
        state.emptyAiPromptDraft = promptText;
        state.isAiGenerating = true;
        vscode.postMessage({
          type: 'generateAgentWithAi',
          payload: { prompt: promptText, parentId: null }
        });
        return;
      }

      if (form.id === 'ai-rules-form') {
        const promptEl = document.getElementById('ai-rules-prompt');
        const promptText = promptEl ? promptEl.value.trim() : '';
        if (!promptText) {
          showToast('error', 'Describe the rules you want to add or edit first.');
          if (promptEl) {
            promptEl.focus();
          }
          return;
        }
        state.aiRulesPromptDraft = promptText;
        state.isAiGeneratingRules = true;
        renderInspector();
        vscode.postMessage({
          type: 'generateRulesWithAi',
          payload: { prompt: promptText }
        });
        return;
      }

      if (form.id === 'ai-agent-form') {
        const promptEl = document.getElementById('ai-agent-prompt');
        const parentEl = document.getElementById('ai-agent-parent');
        const promptText = promptEl ? promptEl.value.trim() : '';
        if (!promptText) {
          showToast('error', 'Describe what you want the agent to do first.');
          if (promptEl) {
            promptEl.focus();
          }
          return;
        }
        const roleVal = parentEl ? parentEl.value : 'auto';
        const effectivePrompt = (roleVal === 'orchestrator' || roleVal === 'auditor' || roleVal === 'worker')
          ? promptText + '\n\n[Preferred Role: ' + roleVal + ']'
          : promptText;
        state.aiPromptDraft = promptText;
        state.isAiGenerating = true;
        renderInspector();
        vscode.postMessage({
          type: 'generateAgentWithAi',
          payload: {
            prompt: effectivePrompt,
            parentId: undefined
          }
        });
        return;
      }

      if (form.id === 'create-skill-form') {
        const agent = getSelectedAgent();
        const slugEl = document.getElementById('new-skill-slug');
        const catEl = document.getElementById('new-skill-category');
        const descEl = document.getElementById('new-skill-desc');
        if (!agent || !slugEl) {
          return;
        }
        const slug = slugify(slugEl.value);
        if (!slug) {
          showToast('error', 'Please enter a valid skill slug (letters, numbers, hyphens).');
          slugEl.focus();
          return;
        }
        vscode.postMessage({
          type: 'createAndAssignSkill',
          payload: {
            agentId: agent.id,
            slug: slug,
            category: catEl ? catEl.value.trim() : '',
            description: descEl ? descEl.value.trim() : ''
          }
        });
        state.showCreateSkillBar = false;
        renderInspector();
        return;
      }

      if (form.id === 'new-agent-form') {
        const nameInput = document.getElementById('new-agent-name');
        const idInput = document.getElementById('new-agent-id');
        const roleSelect = document.getElementById('new-agent-role');
        const parentSelect = document.getElementById('new-agent-parent');
        const errorEl = document.getElementById('new-agent-error');

        const name = nameInput ? nameInput.value.trim() : '';
        const id = slugify(idInput ? idInput.value : '');
        const role = roleSelect ? roleSelect.value : 'worker';
        const parentId = parentSelect && parentSelect.value ? parentSelect.value : null;

        if (!name || !id) {
          if (errorEl) {
            errorEl.textContent = 'Both Agent Name and a valid ID Slug are required.';
            errorEl.classList.remove('hidden');
          }
          return;
        }

        const agents = (state.snapshot && state.snapshot.agents) ? state.snapshot.agents : [];
        if (agents.some(function (a) { return a.id === id; })) {
          if (errorEl) {
            errorEl.textContent = 'An agent with ID "' + id + '" already exists.';
            errorEl.classList.remove('hidden');
          }
          return;
        }

        state.pendingSelectAgentId = id;
        closeNewAgentModal();
        vscode.postMessage({
          type: 'createAgent',
          payload: {
            id: id,
            name: name,
            role: role,
            parentId: parentId
          }
        });
      }
    });

    const modalBackdrop = document.getElementById('new-agent-modal');
    if (modalBackdrop) {
      modalBackdrop.addEventListener('click', function (evt) {
        if (evt.target === modalBackdrop) {
          closeNewAgentModal();
        }
      });
    }

    const mermaidBackdrop = document.getElementById('mermaid-modal');
    if (mermaidBackdrop) {
      mermaidBackdrop.addEventListener('click', function (evt) {
        if (evt.target === mermaidBackdrop) {
          mermaidBackdrop.classList.add('hidden');
        }
      });
    }

    const shortcutsBackdrop = document.getElementById('shortcuts-modal');
    if (shortcutsBackdrop) {
      shortcutsBackdrop.addEventListener('click', function (evt) {
        if (evt.target === shortcutsBackdrop) {
          toggleShortcutsModal(false);
        }
      });
    }

    const guardrailsBackdrop = document.getElementById('guardrails-modal');
    if (guardrailsBackdrop) {
      guardrailsBackdrop.addEventListener('click', function (evt) {
        if (evt.target === guardrailsBackdrop) {
          closeGuardrailsModal();
        }
      });
    }

    const portOverlay = document.getElementById('port-overlay');
    if (portOverlay) {
      portOverlay.addEventListener('mouseover', function (evt) {
        const target = evt.target;
        if (!(target instanceof Element)) return;
        const group = target.closest('.node-port-group[data-agent-id]');
        const aid = group ? group.getAttribute('data-agent-id') : null;
        if (aid !== state.hoveredPortAgentId) {
          state.hoveredPortAgentId = aid;
          schedulePortOverlaySync();
        }
      });
      portOverlay.addEventListener('mouseout', function (evt) {
        const target = evt.target;
        if (!(target instanceof Element)) return;
        const group = target.closest('.node-port-group[data-agent-id]');
        if (!group) return;
        const related = evt.relatedTarget;
        if (related instanceof Element && related.closest('.node-port-group[data-agent-id]') === group) {
          return;
        }
        if (state.hoveredPortAgentId) {
          state.hoveredPortAgentId = null;
          schedulePortOverlaySync();
        }
      });
      portOverlay.addEventListener('mousedown', function (evt) {
        const target = evt.target;
        if (!(target instanceof Element)) {
          return;
        }

        const disconnectDot = target.closest('.edge-disconnect-dot');
        if (disconnectDot) {
          evt.preventDefault();
          evt.stopPropagation();
          const sourceId = disconnectDot.getAttribute('data-source-id');
          const targetId = disconnectDot.getAttribute('data-target-id');
          const edgeKind = disconnectDot.getAttribute('data-edge-kind') || 'delegation';
          const edgeTrigger = disconnectDot.getAttribute('data-edge-trigger') || undefined;
          if (sourceId && targetId) {
            state.selectedEdgeId = null;
            state.hoveredEdgeId = null;
            if (edgeKind === 'coworker') {
              vscode.postMessage({
                type: 'removeCoWorker',
                payload: { sourceId: sourceId, targetId: targetId }
              });
            } else if (edgeKind === 'feedback') {
              vscode.postMessage({
                type: 'removeFeedbackLoop',
                payload: { sourceId: sourceId, targetId: targetId, trigger: edgeTrigger }
              });
            } else {
              vscode.postMessage({
                type: 'removeDelegation',
                payload: { sourceId: sourceId, targetId: targetId }
              });
            }
          }
          return;
        }

        const portGroup = target.closest('.node-port-group');
        if (!portGroup || !state.cy || !state.snapshot) {
          return;
        }

        evt.preventDefault();
        evt.stopPropagation();

        const portType = portGroup.getAttribute('data-port-type');
        const agentId = portGroup.getAttribute('data-agent-id');
        if (!portType || !agentId) {
          return;
        }

        const agent = state.snapshot.agents.find(function (a) { return a.id === agentId; });
        const node = state.cy.getElementById(agentId);
        if (!agent || !node || node.length === 0) {
          return;
        }

        const rect = portOverlay.getBoundingClientRect();
        const zoom = state.cy.zoom();
        const coords = getNodePortCoords(node, zoom);

        if (portType === 'out') {
          state.portDrag = {
            mode: 'connect-out',
            sourceId: agentId,
            originAgentId: agentId,
            anchorX: coords.outPort.x,
            anchorY: coords.outPort.y,
            startX: evt.clientX,
            startY: evt.clientY,
            curX: evt.clientX - rect.left,
            curY: evt.clientY - rect.top,
            hoverTargetId: null,
            isDisconnectTarget: false,
            moved: false
          };
          syncPortOverlay();
          return;
        }

        if (portType === 'peer') {
          const portSide = portGroup.getAttribute('data-port-side') === 'left' ? 'left' : 'right';
          const anchorPt = portSide === 'left' ? coords.peerLeft : coords.peerRight;
          state.portDrag = {
            mode: 'connect-peer',
            sourceId: agentId,
            originAgentId: agentId,
            anchorX: anchorPt.x,
            anchorY: anchorPt.y,
            startX: evt.clientX,
            startY: evt.clientY,
            curX: evt.clientX - rect.left,
            curY: evt.clientY - rect.top,
            hoverTargetId: null,
            isDisconnectTarget: false,
            moved: false
          };
          syncPortOverlay();
          return;
        }

        if (portType === 'in') {
          // If connected, unplug/rewire from its current supervisor's output socket (ComfyUI style)
          let anchorX = coords.inPort.x;
          let anchorY = coords.inPort.y;
          if (agent.supervisedBy) {
            const supNode = state.cy.getElementById(agent.supervisedBy);
            if (supNode && supNode.length > 0) {
              const supCoords = getNodePortCoords(supNode, zoom);
              anchorX = supCoords.outPort.x;
              anchorY = supCoords.outPort.y;
            }
          }
          state.portDrag = {
            mode: agent.supervisedBy ? 'rewire-in' : 'connect-in-click',
            sourceId: agent.supervisedBy || null,
            originAgentId: agentId,
            anchorX: anchorX,
            anchorY: anchorY,
            startX: evt.clientX,
            startY: evt.clientY,
            curX: evt.clientX - rect.left,
            curY: evt.clientY - rect.top,
            hoverTargetId: null,
            isDisconnectTarget: false,
            moved: false
          };
          syncPortOverlay();
        }
      });
    }

    document.addEventListener('mousemove', function (evt) {
      if (state.groupDrag && state.cy) {
        const gDrag = state.groupDrag;
        const grp = (state.layoutData.groups || []).find(function (g) { return g.id === gDrag.groupId; });
        if (!grp) {
          return;
        }
        const zoom = state.cy.zoom() || 1;
        const dx = (evt.clientX - gDrag.startX) / zoom;
        const dy = (evt.clientY - gDrag.startY) / zoom;

        if (gDrag.type === 'move') {
          grp.bounds.x = Math.round(gDrag.origBounds.x + dx);
          grp.bounds.y = Math.round(gDrag.origBounds.y + dy);
          if (gDrag.enclosedNodes.length > 0) {
            state.cy.batch(function () {
              gDrag.enclosedNodes.forEach(function (item) {
                const node = state.cy.getElementById(item.id);
                if (node && node.length > 0) {
                  node.position({ x: item.origX + dx, y: item.origY + dy });
                }
              });
            });
          }
        } else if (gDrag.type === 'resize') {
          const b = gDrag.origBounds;
          let nx = b.x;
          let ny = b.y;
          let nw = b.width;
          let nh = b.height;
          const minW = 220;
          const minH = 140;

          if (gDrag.dir.indexOf('e') !== -1) {
            nw = Math.max(minW, b.width + dx);
          }
          if (gDrag.dir.indexOf('s') !== -1) {
            nh = Math.max(minH, b.height + dy);
          }
          if (gDrag.dir.indexOf('w') !== -1) {
            const proposedW = b.width - dx;
            if (proposedW >= minW) {
              nx = b.x + dx;
              nw = proposedW;
            } else {
              nx = b.x + (b.width - minW);
              nw = minW;
            }
          }
          if (gDrag.dir.indexOf('n') !== -1) {
            const proposedH = b.height - dy;
            if (proposedH >= minH) {
              ny = b.y + dy;
              nh = proposedH;
            } else {
              ny = b.y + (b.height - minH);
              nh = minH;
            }
          }

          grp.bounds = {
            x: Math.round(nx),
            y: Math.round(ny),
            width: Math.round(nw),
            height: Math.round(nh)
          };
        }

        syncGroupFrames();
        syncPortOverlay();
        return;
      }

      const drag = state.portDrag;
      if (!drag) {
        return;
      }
      const overlay = document.getElementById('port-overlay');
      if (!overlay) {
        return;
      }
      const dx = evt.clientX - drag.startX;
      const dy = evt.clientY - drag.startY;
      if (Math.hypot(dx, dy) > 6) {
        drag.moved = true;
      }

      if (drag.mode === 'connect-in-click') {
        return;
      }

      const rect = overlay.getBoundingClientRect();
      drag.curX = evt.clientX - rect.left;
      drag.curY = evt.clientY - rect.top;

      const hit = findPortDropTarget(evt.clientX, evt.clientY, drag);
      drag.hoverTargetId = hit.targetId;
      drag.isDisconnectTarget = hit.isDisconnect;
      syncPortOverlay();
    });

    document.addEventListener('mouseup', function () {
      if (state.groupDrag) {
        state.groupDrag = null;
        captureNodePositionsFromCy();
        scheduleSaveLayout();
        syncGroupFrames();
        syncPortOverlay();
        return;
      }

      const drag = state.portDrag;
      if (!drag) {
        return;
      }
      state.portDrag = null;

      if (drag.mode === 'connect-in-click') {
        if (state.connectMode && state.connectSourceId && state.connectSourceId !== drag.originAgentId) {
          const sourceId = state.connectSourceId;
          state.connectSourceId = null;
          vscode.postMessage({
            type: 'addDelegation',
            payload: { sourceId: sourceId, targetId: drag.originAgentId }
          });
        } else {
          selectAgent(drag.originAgentId);
        }
        syncPortOverlay();
        return;
      }

      if (!drag.moved) {
        // Click without dragging on a port circle
        if (drag.mode === 'connect-out') {
          if (state.connectMode && state.connectSourceId && state.connectSourceId !== drag.originAgentId) {
            const sourceId = state.connectSourceId;
            state.connectSourceId = null;
            vscode.postMessage({
              type: 'addDelegation',
              payload: { sourceId: sourceId, targetId: drag.originAgentId }
            });
          } else {
            state.connectMode = true;
            state.connectSourceId = drag.originAgentId;
            updateGraph(false);
          }
        } else if (drag.mode === 'rewire-in') {
          // Click connected input circle -> disconnect supervisor immediately
          vscode.postMessage({
            type: 'setSupervisor',
            payload: { agentId: drag.originAgentId, supervisorId: null }
          });
        } else if (drag.mode === 'connect-peer') {
          showToast('info', 'Drag from a side Peer socket onto another agent card to create a Co-Worker or Feedback Loop link.');
        }
        syncPortOverlay();
        return;
      }

      // Dragged ComfyUI wire drop
      if (drag.mode === 'connect-out') {
        if (drag.hoverTargetId) {
          if (drag.isDisconnectTarget) {
            vscode.postMessage({
              type: 'removeDelegation',
              payload: { sourceId: drag.sourceId, targetId: drag.hoverTargetId }
            });
          } else {
            vscode.postMessage({
              type: 'addDelegation',
              payload: { sourceId: drag.sourceId, targetId: drag.hoverTargetId }
            });
          }
        }
      } else if (drag.mode === 'connect-peer') {
        if (drag.hoverTargetId && drag.hoverTargetId !== drag.originAgentId) {
          openPeerDropPopover(drag.originAgentId, drag.hoverTargetId, drag.curX, drag.curY);
        }
      } else if (drag.mode === 'rewire-in') {
        if (drag.hoverTargetId && drag.hoverTargetId !== drag.originAgentId) {
          vscode.postMessage({
            type: 'setSupervisor',
            payload: { agentId: drag.originAgentId, supervisorId: drag.hoverTargetId }
          });
        } else {
          // Dropped in open canvas -> unplug supervisor
          vscode.postMessage({
            type: 'setSupervisor',
            payload: { agentId: drag.originAgentId, supervisorId: null }
          });
        }
      }

      syncPortOverlay();
    });
  }

  function handleSnapshot(snapshot, explicitSelectedAgentId) {
    state.snapshot = snapshot;
    state.isLoadingSnapshot = false;
    const loadingEl = document.getElementById('canvas-loading-overlay');
    if (loadingEl) {
      loadingEl.classList.add('hidden');
    }

    if (!state.groupDrag && snapshot && snapshot.layout) {
      state.layoutData = {
        version: 1,
        groups: Array.isArray(snapshot.layout.groups)
          ? snapshot.layout.groups.map(function (g) {
              return {
                id: g.id,
                title: g.title,
                color: g.color,
                bounds: { x: g.bounds.x, y: g.bounds.y, width: g.bounds.width, height: g.bounds.height }
              };
            })
          : [],
        nodePositions: snapshot.layout.nodePositions ? Object.assign({}, snapshot.layout.nodePositions) : {}
      };
    }

    if (!state.layoutInitialized && snapshot && snapshot.defaultLayout) {
      state.layout = snapshot.defaultLayout === 'LR' ? 'LR' : 'TB';
      state.layoutInitialized = true;
    }

    const agents = (snapshot && snapshot.agents) ? snapshot.agents : [];
    const hasAgent = function (id) {
      return Boolean(id && agents.some(function (a) { return a.id === id; }));
    };

    if (explicitSelectedAgentId !== undefined) {
      if (hasAgent(explicitSelectedAgentId)) {
        if (state.selectedAgentId !== explicitSelectedAgentId) {
          state.isDirtyEditor = false;
        }
        state.selectedAgentId = explicitSelectedAgentId;
      } else if (explicitSelectedAgentId === null) {
        state.selectedAgentId = null;
        state.isDirtyEditor = false;
      }
    } else if (state.pendingSelectAgentId && hasAgent(state.pendingSelectAgentId)) {
      state.selectedAgentId = state.pendingSelectAgentId;
      state.pendingSelectAgentId = null;
      state.isDirtyEditor = false;
    } else if (state.selectedAgentId && !hasAgent(state.selectedAgentId)) {
      state.selectedAgentId = null;
      state.isDirtyEditor = false;
    }

    updateHeader();
    updateGraph(false);
    renderSimulatorDrawer();
    renderInspector();
  }

  function handleExtensionMessage(event) {
    const msg = event.data;
    if (!msg || typeof msg.type !== 'string') {
      return;
    }

    switch (msg.type) {
      case 'snapshot':
        if (state.liveTrace) {
          state.liveTrace.enabled = msg.payload && typeof msg.payload.liveViewerEnabled === 'boolean'
            ? msg.payload.liveViewerEnabled
            : true;
          updateLiveToolbarPill();
          if (!state.liveTrace.enabled) {
            clearLiveTraceState();
          }
        }
        handleSnapshot(msg.payload, msg.selectedAgentId);
        break;
      case 'undoState':
        state.undoState = msg.payload || { canUndo: false, count: 0, nextLabel: '' };
        updateUndoButton();
        break;
      case 'toast':
        showToast(msg.level || 'info', msg.message || '');
        break;
      case 'aiGenerating': {
        state.isAiGenerating = Boolean(msg.active);
        if (!state.isAiGenerating && (msg.clearDraft || getSelectedAgent())) {
          state.aiPromptDraft = '';
          state.emptyAiPromptDraft = '';
        }
        const emptyGenBtn = document.getElementById('btn-empty-ai-generate');
        if (emptyGenBtn) {
          emptyGenBtn.disabled = state.isAiGenerating;
          emptyGenBtn.textContent = state.isAiGenerating ? '✨ Generating with Gemini...' : '✨ Generate First Agent';
        }
        const emptyPromptEl = document.getElementById('empty-ai-prompt');
        if (emptyPromptEl && !state.isAiGenerating && !state.emptyAiPromptDraft) {
          emptyPromptEl.value = '';
        }
        renderInspector();
        break;
      }
      case 'aiGeneratingRules': {
        state.isAiGeneratingRules = Boolean(msg.active);
        if (!state.isAiGeneratingRules) {
          state.aiRulesPromptDraft = '';
        }
        renderInspector();
        break;
      }
      case 'aiRefining':
        state.isAiRefining = Boolean(msg.active);
        renderInspector();
        break;
      case 'pendingRefinement':
        state.pendingRefinement = msg.payload || null;
        renderInspector();
        break;
      case 'teamRefining':
        state.isTeamRefining = Boolean(msg.active);
        updateHeader();
        break;
      case 'teamRefinePlan': {
        state.teamRefinePlan = msg.payload || null;
        state.teamRefineSelectedIds = {};
        state.teamRefineSelectedCompressionIds = {};
        state.teamRefineActiveCategory = 'ALL';
        if (state.teamRefinePlan && Array.isArray(state.teamRefinePlan.agents)) {
          state.teamRefinePlan.agents.forEach(function (a) {
            if (a.hasChanges) {
              state.teamRefineSelectedIds[a.id] = true;
            }
          });
        }
        if (state.teamRefinePlan && Array.isArray(state.teamRefinePlan.skillCompressions)) {
          state.teamRefinePlan.skillCompressions.forEach(function (cp) {
            state.teamRefineSelectedCompressionIds[cp.id] = true;
          });
        }
        openTeamRefineModal();
        break;
      }
      case 'optimizingSkills':
        state.isOptimizingSkills = Boolean(msg.active);
        renderInspector();
        break;
      case 'skillOptimizationPlan': {
        state.skillOptimizationPlan = msg.payload || null;
        state.skillOptSelectedIds = {};
        if (state.skillOptimizationPlan && Array.isArray(state.skillOptimizationPlan.comparisons)) {
          state.skillOptimizationPlan.comparisons.forEach(function (cmp) {
            if (cmp.recommendedByDefault) {
              state.skillOptSelectedIds[cmp.id] = true;
            }
          });
        }
        openSkillOptimizerModal();
        break;
      }
      case 'mcpHealthResults':
        state.isTestingMcps = false;
        state.mcpHealthResults = msg.results || {};
        renderInspector();
        break;
      case 'executionPulse':
        state.pulse = msg.payload || { activeAgents: [], activeEdges: [], lastEvent: null };
        updateCanvasWireBar();
        schedulePortOverlaySync();
        break;
      case 'live-trace-event':
        applyLiveTraceEvent(msg.event);
        break;
      case 'live-trace-clear':
        clearLiveTraceState();
        break;
      case 'simulationResult':
        state.liveTrace.pausedBySimulator = true;
        renderLiveTraceStrip();
        state.simulationResult = msg.payload || null;
        state.simulatorOpen = true;
        startSimulationReplay();
        updateCanvasWireBar();
        break;
      case 'fitView':
        fitGraphView();
        break;
      case 'setLayout':
        if (msg.direction === 'TB' || msg.direction === 'LR') {
          state.layout = msg.direction;
          state.layoutInitialized = true;
          updateHeader();
          runGraphLayout(true);
          captureNodePositionsFromCy();
          scheduleSaveLayout();
        }
        break;
      default:
        break;
    }
  }

  function initInspectorResize() {
    const drawerEl = document.getElementById('inspector-drawer');
    const handleEl = document.getElementById('inspector-resize-handle');
    if (!drawerEl || !handleEl) {
      return;
    }

    let isDragging = false;
    let startX = 0;
    let startWidth = 0;

    handleEl.addEventListener('mousedown', function (evt) {
      evt.preventDefault();
      if (state.inspectorCollapsed) {
        state.inspectorCollapsed = false;
        drawerEl.classList.remove('is-collapsed');
        const toggleBtn = document.getElementById('btn-toggle-inspector');
        if (toggleBtn) {
          toggleBtn.textContent = '▸';
          toggleBtn.title = 'Minimize Details Panel';
          toggleBtn.setAttribute('aria-label', 'Minimize Details Panel');
        }
      }
      isDragging = true;
      startX = evt.clientX;
      startWidth = drawerEl.getBoundingClientRect().width;
      drawerEl.classList.add('is-resizing');
      handleEl.classList.add('is-active');
      document.body.style.cursor = 'col-resize';
    });

    window.addEventListener('mousemove', function (evt) {
      if (!isDragging) {
        return;
      }
      const delta = startX - evt.clientX;
      const maxWidth = Math.max(360, Math.min(820, window.innerWidth - 280));
      const nextWidth = Math.max(300, Math.min(maxWidth, startWidth + delta));
      drawerEl.style.width = nextWidth + 'px';
      if (state.cy) {
        state.cy.resize();
      }
    });

    window.addEventListener('mouseup', function () {
      if (!isDragging) {
        return;
      }
      isDragging = false;
      drawerEl.classList.remove('is-resizing');
      handleEl.classList.remove('is-active');
      document.body.style.cursor = '';
      if (state.cy) {
        state.cy.resize();
        syncGroupFrames();
        schedulePortOverlaySync();
      }
    });
  }

  function renderModelMenuPortal() {
    const portal = document.getElementById('ag-model-menu-portal');
    if (!portal) {
      return;
    }
    const trigger = document.getElementById('btn-model-menu-trigger');
    const agent = getSelectedAgent();
    if (!state.modelMenuOpen || !trigger || !agent) {
      portal.innerHTML = '';
      return;
    }

    const snap = state.snapshot;
    const currentModel = (agent.model && String(agent.model).trim()) ? String(agent.model).trim() : 'auto';
    const currentThinking = (agent.thinkingLevel && String(agent.thinkingLevel).trim().toLowerCase()) || 'auto';
    const availableModels = getMergedAvailableModels(snap, agent);

    const labelMap = { auto: 'Auto', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High' };
    const thinkingBadgeText = currentThinking !== 'auto' ? (labelMap[currentThinking] || currentThinking) : '';
    const ideScannedCount = availableModels.filter(function (m) { return m.source === 'ide-lm'; }).length;

    function renderModelRow(m) {
      const isSelected = m.id.toLowerCase() === currentModel.toLowerCase();
      return '<div class="ag-model-row-wrap' + (isSelected ? ' is-selected' : '') + '" data-model-hover-id="' + escapeHtml(m.id) + '">' +
        '  <button type="button" class="ag-model-row-btn" data-action="pick-model" data-model-id="' + escapeHtml(m.id) + '">' +
        '    <span class="ag-model-row-left">' +
        getModelVendorIconSvg(m.vendor) +
        '      <span class="ag-model-row-name">' + escapeHtml(m.name) + '</span>' +
        (isSelected && thinkingBadgeText ? '<span class="ag-model-row-thinking">' + escapeHtml(thinkingBadgeText) + '</span>' : '') +
        '    </span>' +
        '    <span class="ag-model-row-right">' +
        (isSelected ? '<span class="ag-check">✓</span>' : '') +
        '    </span>' +
        '  </button>' +
        (m.supportsThinking !== false
          ? '<button type="button" class="ag-submenu-arrow" data-action="open-model-submenu" data-model-id="' + escapeHtml(m.id) + '" title="Choose thinking effort" aria-label="Choose thinking effort">›</button>'
          : '') +
        '</div>';
    }

    const cloudRowsHtml = availableModels.map(renderModelRow).join('');

    portal.innerHTML =
      '<div class="ag-model-menu ag-model-menu-fixed" id="ag-model-menu" role="menu">' +
      '  <div class="ag-model-menu-header">' +
      '    <span>Model</span>' +
      '    <span class="ag-model-scan-badge">' + (ideScannedCount > 0 ? escapeHtml(ideScannedCount + ' from Antigravity') : escapeHtml(availableModels.length + ' available')) + '</span>' +
      '  </div>' +
      '  <div class="ag-model-menu-list" id="ag-model-menu-list">' + cloudRowsHtml + '</div>' +
      '  <div class="ag-model-menu-footer">' +
      '    <button type="button" class="ag-model-custom-btn" data-action="open-custom-model">Custom model ID…</button>' +
      '  </div>' +
      '</div>' +
      '<div class="ag-thinking-submenu ag-thinking-submenu-fixed hidden" id="ag-thinking-submenu"></div>';

    const menuEl = document.getElementById('ag-model-menu');
    if (menuEl) {
      const trigRect = trigger.getBoundingClientRect();
      const menuWidth = Math.max(265, Math.min(310, Math.round(trigRect.width)));
      menuEl.style.width = menuWidth + 'px';
      const leftPos = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, trigRect.right - menuWidth));
      const actualHeight = menuEl.offsetHeight || 360;
      const maxTop = Math.max(12, window.innerHeight - actualHeight - 12);
      const topPos = Math.max(8, Math.min(maxTop, trigRect.bottom + 5));
      menuEl.style.left = Math.round(leftPos) + 'px';
      menuEl.style.top = Math.round(topPos) + 'px';
    }

    const allRows = menuEl ? Array.prototype.slice.call(menuEl.querySelectorAll('[data-model-hover-id]')) : [];
    const activeRow = allRows.find(function (r) {
      return (r.getAttribute('data-model-hover-id') || '').toLowerCase() === currentModel.toLowerCase();
    }) || allRows[0] || null;
    if (activeRow) {
      updateModelThinkingSubmenu(state.modelSubmenuId || activeRow.getAttribute('data-model-hover-id'), activeRow);
    }
  }

  function updateModelThinkingSubmenu(modelId, rowEl) {
    const menuEl = document.getElementById('ag-model-menu');
    const submenuEl = document.getElementById('ag-thinking-submenu');
    if (!menuEl || !submenuEl || !modelId) {
      return;
    }
    state.modelSubmenuId = modelId;

    const rows = menuEl.querySelectorAll('.ag-model-row-wrap');
    rows.forEach(function (r) {
      const rid = r.getAttribute('data-model-hover-id') || '';
      r.classList.toggle('is-submenu-open', rid.toLowerCase() === modelId.toLowerCase());
    });

    const snap = state.snapshot;
    const agent = getSelectedAgent();
    const currentModel = (agent && agent.model && String(agent.model).trim()) ? String(agent.model).trim() : 'auto';
    const currentThinking = (agent && agent.thinkingLevel && String(agent.thinkingLevel).trim().toLowerCase()) || 'auto';
    const availableModels = getMergedAvailableModels(snap, agent);

    const m = availableModels.find(function (item) {
      return item.id.toLowerCase() === modelId.toLowerCase();
    });
    if (!m || m.supportsThinking === false) {
      submenuEl.classList.add('hidden');
      return;
    }

    const isSelected = m.id.toLowerCase() === currentModel.toLowerCase();
    const levels = Array.isArray(m.thinkingLevels) && m.thinkingLevels.length > 0
      ? m.thinkingLevels
      : ['auto', 'low', 'medium', 'high', 'xhigh'];
    const labelMap = { auto: 'Auto', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High' };

    submenuEl.innerHTML = '<div class="ag-submenu-header">Thinking effort</div>' +
      levels.map(function (lvl) {
        const isLvlActive = isSelected && currentThinking === lvl;
        return '<button type="button" class="ag-submenu-item' + (isLvlActive ? ' is-selected' : '') + '" data-action="pick-model-thinking" data-model-id="' + escapeHtml(m.id) + '" data-thinking-level="' + escapeHtml(lvl) + '">' +
          '<span>' + escapeHtml(labelMap[lvl] || lvl) + '</span>' +
          (isLvlActive ? '<span class="ag-check">✓</span>' : '') +
          '</button>';
      }).join('');
    submenuEl.classList.remove('hidden');

    const menuRect = menuEl.getBoundingClientRect();
    const rowRect = rowEl && typeof rowEl.getBoundingClientRect === 'function'
      ? rowEl.getBoundingClientRect()
      : menuRect;
    const subWidth = submenuEl.offsetWidth || 165;
    const subHeight = submenuEl.offsetHeight || 190;
    const leftPos = menuRect.left >= subWidth + 14
      ? menuRect.left - subWidth - 6
      : Math.min(window.innerWidth - subWidth - 8, menuRect.right + 6);
    const topPos = Math.max(8, Math.min(window.innerHeight - subHeight - 8, rowRect.top - 4));
    submenuEl.style.left = Math.round(leftPos) + 'px';
    submenuEl.style.top = Math.round(topPos) + 'px';
  }

  function classifyCanonicalEdge(edge) {
    const kind = (edge && edge.kind) || 'delegation';
    if (kind === 'delegation') {
      return 'delegation';
    }
    if (kind === 'coworker') {
      return 'coworker';
    }
    const trig = String((edge && edge.trigger) || '').trim().toLowerCase();
    const hasFiniteRetries = typeof edge.maxRetries === 'number' && Number.isFinite(edge.maxRetries) && edge.maxRetries > 0;

    // 7. Max-Retries Escalation (purple)
    if (
      trig === 'max_retries_exceeded' ||
      trig === 'max-retries-exceeded' ||
      trig === 'escalate_to_supervisor' ||
      trig === 'escalation' ||
      (trig.indexOf('escalat') !== -1 && !/\b(fail|reject)\b/.test(trig))
    ) {
      return 'escalation';
    }

    // 4. Submit Work to QA (blue)
    if (trig === 'implementation_ready' || trig === 'implementation-ready') {
      return 'qa_submit';
    }

    // 5. QA Sign-Off / Final Delivery (green)
    if (
      trig === 'audit_passed' ||
      trig === 'audit-passed' ||
      trig === 'qa_passed' ||
      trig === 'tests_passed'
    ) {
      return 'qa_passed';
    }

    // 3. Pipeline Stage Handoff (amber)
    if (
      trig === 'code_context_ready' ||
      trig === 'requirements_ready' ||
      trig === 'decision_ready' ||
      trig === 'plan_ready' ||
      /_ready$/.test(trig)
    ) {
      return 'stage_handoff';
    }

    // 6. Bounded Failure / Fix Loop (rose when bounded, bright red when unbounded)
    if (
      trig === 'test_fail' ||
      trig === 'review_reject' ||
      /\b(fail|reject|error|retry|fix)\b/.test(trig)
    ) {
      return hasFiniteRetries ? 'fix_loop' : 'fix_loop_unbounded';
    }

    if (edge && edge.isUnboundedLoop && !hasFiniteRetries) {
      return 'fix_loop_unbounded';
    }
    if (hasFiniteRetries) {
      return 'fix_loop';
    }
    return 'stage_handoff';
  }

  function formatFeedbackEdgePill(edge, edgeStyle) {
    const trig = String((edge && edge.trigger) || '').trim() || 'feedback';
    const hasRetries = typeof edge.maxRetries === 'number' && Number.isFinite(edge.maxRetries) && edge.maxRetries > 0;
    const maxTag = hasRetries ? ' · max ' + edge.maxRetries + '×' : '';

    if (edgeStyle === 'escalation') {
      return {
        text: (trig === 'max_retries_exceeded' ? 'max_retries_exceeded' : trig) + ' → escalate',
        pillClass: 'is-escalation'
      };
    }
    if (edgeStyle === 'qa_submit') {
      return {
        text: trig + maxTag,
        pillClass: 'is-implementation-ready'
      };
    }
    if (edgeStyle === 'qa_passed') {
      return {
        text: trig,
        pillClass: 'is-qa-passed'
      };
    }
    if (edgeStyle === 'stage_handoff') {
      return {
        text: trig + maxTag,
        pillClass: 'is-feedback'
      };
    }
    if (edgeStyle === 'fix_loop_unbounded') {
      return {
        text: trig + ' · unbounded !',
        pillClass: 'is-unbounded'
      };
    }
    return {
      text: trig + maxTag,
      pillClass: 'is-feedback-fail'
    };
  }

  function closeCanvasAgentRename() {
    const existing = document.getElementById('canvas-agent-rename-input');
    if (existing && existing.parentNode) {
      existing.parentNode.removeChild(existing);
    }
  }

  function openCanvasAgentRename(nodeId) {
    if (!state.cy || !state.snapshot) {
      return;
    }
    const agent = (state.snapshot.agents || []).find(function (a) { return a.id === nodeId; });
    const nodeEl = state.cy.getElementById(nodeId);
    const canvasPane = document.getElementById('canvas-pane');
    if (!agent || !nodeEl || nodeEl.length === 0 || !canvasPane) {
      return;
    }
    selectAgent(nodeId);
    closeCanvasAgentRename();
    state.editingAgentNameId = nodeId;
    state.editingAgentNameSource = 'canvas';

    const bb = nodeEl.renderedBoundingBox({ includeLabels: false, includeOverlays: false });
    const width = Math.max(160, Math.min(280, Math.round(bb.w - 20)));
    const left = Math.max(8, Math.round(bb.x1 + 10));
    const top = Math.max(8, Math.round(bb.y1 + 8));

    const inp = document.createElement('input');
    inp.type = 'text';
    inp.id = 'canvas-agent-rename-input';
    inp.className = 'canvas-agent-rename-input';
    inp.setAttribute('data-agent-id', agent.id);
    inp.setAttribute('aria-label', 'Rename agent');
    inp.value = agent.name || agent.id;
    inp.style.left = left + 'px';
    inp.style.top = top + 'px';
    inp.style.width = width + 'px';

    canvasPane.appendChild(inp);
    inp.focus();
    inp.select();
  }

  function commitAgentRename(inputEl) {
    if (!inputEl || inputEl.dataset.committed === '1') {
      return;
    }
    inputEl.dataset.committed = '1';
    const agentId = inputEl.getAttribute('data-agent-id');
    const nextName = inputEl.value.trim();
    const wasInspector = inputEl.id === 'inspector-agent-name-input';
    state.editingAgentNameId = null;
    state.editingAgentNameSource = null;
    closeCanvasAgentRename();

    const agent = (state.snapshot && state.snapshot.agents || []).find(function (a) { return a.id === agentId; });
    if (agent && nextName && nextName !== agent.name) {
      vscode.postMessage({
        type: 'renameAgent',
        payload: { agentId: agent.id, newName: nextName }
      });
    } else if (wasInspector) {
      renderInspector();
    }
  }

  function init() {
    renderShell();
    bindEvents();
    initInspectorResize();
    const canvasPane = document.getElementById('canvas-pane');
    if (canvasPane) {
      canvasPane.addEventListener('mousedown', function (evt) {
        const t = evt.target;
        if (
          t instanceof HTMLInputElement ||
          t instanceof HTMLTextAreaElement ||
          t instanceof HTMLSelectElement ||
          (t instanceof Element && t.closest('input, textarea, select, [contenteditable="true"]'))
        ) {
          return;
        }
        canvasPane.focus({ preventScroll: true });
      });
    }

    const appEl = document.getElementById('app');
    if (appEl) {
      appEl.addEventListener('mouseover', function (evt) {
        if (!state.modelMenuOpen) {
          return;
        }
        const t = evt.target;
        if (!(t instanceof Element)) {
          return;
        }
        if (t.closest('#ag-thinking-submenu')) {
          return;
        }
        const rowWrap = t.closest('[data-model-hover-id]');
        if (rowWrap) {
          const hoverId = rowWrap.getAttribute('data-model-hover-id');
          if (hoverId && hoverId !== state.modelSubmenuId) {
            updateModelThinkingSubmenu(hoverId, rowWrap);
          }
        }
      });
    }

    initCytoscape();
    window.addEventListener('message', handleExtensionMessage);
    vscode.postMessage({ type: 'ready' });
    if (canvasPane) {
      canvasPane.focus({ preventScroll: true });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
