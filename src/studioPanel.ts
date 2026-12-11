import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  AgentNode,
  AgentRole,
  ExtensionToWebviewMessage,
  LayoutDirection,
  WebviewToExtensionMessage,
  WorkspaceSnapshot,
} from './types';
import { scanWorkspace, ScanWorkspaceOptions } from './parser/workspaceScanner';
import {
  addCoWorker,
  addDelegation,
  assignSkill,
  cloneSkillToWorkspace,
  createAgent,
  createAndAssignSkill,
  createMissingSkill,
  CycleDetectionError,
  deleteAgent,
  enableLiveTraceInRules,
  enableModelRoutingInRules,
  ensureRulesFile,
  fixAllMissingSkills,
  hasLiveTraceRule,
  hasModelRoutingRule,
  hasTeamShortcutSkill,
  installTeamShortcutSkill,
  removeCoWorker,
  removeDelegation,
  removeFeedbackLoop,
  removeSkill,
  renameAgent,
  saveAgentCode,
  setAgentModel,
  setAgentRole,
  setAgentSkills,
  setAgentThinkingLevel,
  setEdgeCondition,
  setSupervisor,
  toggleMcp,
  upsertFeedbackLoop,
  writeGeneratedAgentsPlan,
  WriterOptions,
} from './parser/agentWriter';
import { UndoManager } from './parser/undoManager';
import { createEmptyStudioLayout, writeStudioLayout } from './parser/layoutManager';
import { generateAgentsWithGemini, generateRulesWithGemini, refineAgentWithGemini, tryAgyCli, tryVsCodeLm } from './ai/agentGenerator';
import { discoverAvailableModels } from './ai/modelDiscovery';
import { applySingleRefinementWithSync, applyTeamRefinementPlan, refineTeamWithGemini } from './ai/teamRefiner';
import { optimizeAgentSkillsWithAi } from './ai/skillOptimizer';
import { simulatePromptRouting } from './ai/promptSimulator';
import { checkWorkspaceMcpsHealth } from './mcp/mcpHealthChecker';
import {
  analyzeAgentRulesAlignment,
  buildPermissionsMatrix,
} from './parser/guardrailsAnalyzer';
import { applyStarterTemplate, importAgentsFromFolder } from './parser/starterTemplates';
import { syncWorkspaceRules } from './parser/rulesGenerator';
import { ExecutionPulseWatcher } from './runtime/executionPulseWatcher';
import { LiveTraceWatcher } from './runtime/liveTraceWatcher';

const DIFF_SCHEME = 'swarmcraft-studio-diff';

class RefinementDiffProvider implements vscode.TextDocumentContentProvider {
  private readonly _contents = new Map<string, string>();
  private readonly _onDidChange = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this._onDidChange.event;

  public setContent(uri: vscode.Uri, content: string): void {
    this._contents.set(uri.toString(), content);
    this._onDidChange.fire(uri);
  }

  public provideTextDocumentContent(uri: vscode.Uri): string {
    return this._contents.get(uri.toString()) ?? '';
  }
}

const refinementDiffProvider = new RefinementDiffProvider();
let diffProviderRegistered = false;

function ensureDiffProviderRegistered(): void {
  if (!diffProviderRegistered) {
    diffProviderRegistered = true;
    vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, refinementDiffProvider);
  }
}

export interface StudioConfig extends ScanWorkspaceOptions, WriterOptions {
  defaultLayout: LayoutDirection;
  agentsDirectory: string;
  skillsDirectory: string;
  liveViewerEnabled: boolean;
}

export function getStudioConfig(): StudioConfig {
  const cfg = vscode.workspace.getConfiguration('swarmcraftStudio');
  const rawLayout = cfg.get<string>('defaultLayout', 'TB');
  const defaultLayout: LayoutDirection = rawLayout === 'LR' ? 'LR' : 'TB';
  const agentsDirectory = (cfg.get<string>('agentsDirectory', '.antigravity/agents') || '.antigravity/agents').trim();
  const skillsDirectory = (cfg.get<string>('skillsDirectory', '.agents/skills') || '.agents/skills').trim();
  const liveViewerEnabled = cfg.get<boolean>('liveViewerEnabled', true);

  return {
    defaultLayout,
    agentsDirectory,
    skillsDirectory,
    liveViewerEnabled,
  };
}

export function resolveWorkspaceRoot(): string | null {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return null;
  }
  return folders[0].uri.fsPath;
}

export function createEmptySnapshot(config: StudioConfig): WorkspaceSnapshot {
  return {
    workspaceName: 'No Workspace',
    workspaceRoot: '',
    hasConfig: false,
    rulesPath: null,
    agentsDir: config.agentsDirectory,
    skillsDir: config.skillsDirectory,
    agents: [],
    edges: [],
    allSkills: [],
    globalSkills: [],
    allMcpServers: [],
    globalMcpServers: [],
    layout: createEmptyStudioLayout(),
    defaultLayout: config.defaultLayout,
    lastUpdated: Date.now(),
  };
}

export async function scanCurrentWorkspace(): Promise<WorkspaceSnapshot> {
  const config = getStudioConfig();
  const workspaceRoot = resolveWorkspaceRoot();
  if (!workspaceRoot) {
    return createEmptySnapshot(config);
  }
  return scanWorkspace(workspaceRoot, config);
}

function generateNonce(): string {
  return crypto.randomBytes(16).toString('base64');
}

function isPathInsideWorkspace(workspaceRoot: string, targetPath: string): boolean {
  const resolvedRoot = path.resolve(workspaceRoot);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

export class StudioPanel {
  public static currentPanel: StudioPanel | undefined;
  public static readonly viewType = 'swarmcraftStudio';

  private readonly _panel: vscode.WebviewPanel;
  private readonly _extensionUri: vscode.Uri;
  private readonly _workspaceState?: vscode.Memento;
  private readonly _disposables: vscode.Disposable[] = [];

  private _onSnapshotUpdated?: (snapshot: WorkspaceSnapshot) => void;
  private _pendingSelectedAgentId: string | null = null;
  private _isWebviewReady = false;
  private _debounceTimer: NodeJS.Timeout | undefined;
  private _latestSnapshot: WorkspaceSnapshot | undefined;
  private _suppressLayoutRefreshUntil = 0;
  private _suppressLayoutUndoUntil = 0;
  private readonly _undoManager = new UndoManager(3);
  private _pulseWatcher: ExecutionPulseWatcher | undefined;
  private _liveTraceWatcher: LiveTraceWatcher | undefined;

  public static isOpen(): boolean {
    return StudioPanel.currentPanel !== undefined;
  }

  public static createOrShow(
    extensionUri: vscode.Uri,
    selectedAgentId?: string | null,
    onSnapshotUpdated?: (snapshot: WorkspaceSnapshot) => void,
    workspaceState?: vscode.Memento
  ): StudioPanel {
    const column = vscode.ViewColumn.One;

    if (StudioPanel.currentPanel) {
      const panel = StudioPanel.currentPanel;
      if (onSnapshotUpdated) {
        panel._onSnapshotUpdated = onSnapshotUpdated;
      }
      panel._panel.reveal(column);

      if (selectedAgentId !== undefined && selectedAgentId !== null) {
        if (panel._isWebviewReady) {
          void panel.refresh(selectedAgentId);
        } else {
          panel._pendingSelectedAgentId = selectedAgentId;
        }
      }
      return panel;
    }

    const mediaUri = vscode.Uri.joinPath(extensionUri, 'media');
    const webviewPanel = vscode.window.createWebviewPanel(
      StudioPanel.viewType,
      'Swarmcraft Studio',
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [mediaUri],
      }
    );

    webviewPanel.iconPath = vscode.Uri.joinPath(mediaUri, 'icon.svg');

    const studioPanel = new StudioPanel(
      webviewPanel,
      extensionUri,
      selectedAgentId ?? null,
      onSnapshotUpdated,
      workspaceState
    );
    StudioPanel.currentPanel = studioPanel;
    return studioPanel;
  }

  public static async refreshIfOpen(selectedAgentId?: string | null): Promise<WorkspaceSnapshot | undefined> {
    if (!StudioPanel.currentPanel) {
      return undefined;
    }
    return StudioPanel.currentPanel.refresh(selectedAgentId);
  }

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    pendingSelectedAgentId: string | null,
    onSnapshotUpdated?: (snapshot: WorkspaceSnapshot) => void,
    workspaceState?: vscode.Memento
  ) {
    this._panel = panel;
    this._extensionUri = extensionUri;
    this._workspaceState = workspaceState;
    this._pendingSelectedAgentId = pendingSelectedAgentId;
    this._onSnapshotUpdated = onSnapshotUpdated;

    this._panel.webview.html = this._getHtmlForWebview(this._panel.webview);

    this._panel.onDidDispose(() => this.dispose(), null, this._disposables);

    this._panel.webview.onDidReceiveMessage(
      (message: WebviewToExtensionMessage) => {
        void this._handleMessage(message);
      },
      null,
      this._disposables
    );

    this._setupFileWatcher();
    this._setupPulseWatcher();
    this._setupLiveTraceWatcher();

    const lmAny = (vscode as unknown as { lm?: { onDidChangeChatModels?: (cb: () => void) => vscode.Disposable } }).lm;
    if (lmAny && typeof lmAny.onDidChangeChatModels === 'function') {
      this._disposables.push(
        lmAny.onDidChangeChatModels(() => {
          void this.refresh();
        })
      );
    }
  }

  private _setupPulseWatcher(): void {
    this._pulseWatcher = new ExecutionPulseWatcher(
      () => ({
        agents: this._latestSnapshot?.agents || [],
        edges: this._latestSnapshot?.edges || [],
      }),
      (pulse) => {
        if (this._isWebviewReady) {
          void this._postMessage({
            type: 'executionPulse',
            payload: pulse,
          });
        }
      }
    );
    this._pulseWatcher.start(vscode, resolveWorkspaceRoot());
    this._disposables.push(this._pulseWatcher);
  }

  private _setupLiveTraceWatcher(): void {
    this._liveTraceWatcher = new LiveTraceWatcher(
      () => ({
        agents: this._latestSnapshot?.agents || [],
        edges: this._latestSnapshot?.edges || [],
      }),
      (event) => {
        if (this._isWebviewReady && getStudioConfig().liveViewerEnabled) {
          void this._postMessage({
            type: 'live-trace-event',
            event,
          });
        }
      },
      () => {
        if (this._isWebviewReady) {
          void this._postMessage({
            type: 'live-trace-clear',
          });
        }
      }
    );
    this._liveTraceWatcher.start(vscode, resolveWorkspaceRoot());
    this._disposables.push(this._liveTraceWatcher);
  }

  private _setupFileWatcher(): void {
    const watcher = vscode.workspace.createFileSystemWatcher(
      '**/{.antigravity,.agents,.agent}/**/*.{md,json}'
    );

    const scheduleRefresh = (uri?: vscode.Uri) => {
      if (
        uri &&
        uri.fsPath.toLowerCase().endsWith('studio-layout.json') &&
        Date.now() < this._suppressLayoutRefreshUntil
      ) {
        return;
      }
      if (this._debounceTimer) {
        clearTimeout(this._debounceTimer);
      }
      this._debounceTimer = setTimeout(() => {
        this._debounceTimer = undefined;
        void this.refresh();
      }, 150);
    };

    watcher.onDidCreate(scheduleRefresh, null, this._disposables);
    watcher.onDidChange(scheduleRefresh, null, this._disposables);
    watcher.onDidDelete(scheduleRefresh, null, this._disposables);
    this._disposables.push(watcher);
  }

  public async refresh(selectedAgentId?: string | null): Promise<WorkspaceSnapshot> {
    const snapshot = await scanCurrentWorkspace();
    const rules = snapshot.workspaceRules || [];
    const ruleAlignments: Record<string, Record<string, 'referenced' | 'overridden' | 'neutral'>> = {};
    for (const agent of snapshot.agents) {
      ruleAlignments[agent.id] = analyzeAgentRulesAlignment(agent, rules);
    }
    snapshot.ruleAlignments = ruleAlignments;
    snapshot.guardrailsMatrix = buildPermissionsMatrix(snapshot);

    snapshot.availableModels = await discoverAvailableModels({
      agents: snapshot.agents,
    });
    snapshot.liveViewerEnabled = getStudioConfig().liveViewerEnabled;
    snapshot.hasLiveTraceRule = false;
    snapshot.hasModelRoutingRule = false;
    snapshot.hasTeamShortcutSkill = snapshot.workspaceRoot
      ? await hasTeamShortcutSkill(snapshot.workspaceRoot)
      : false;
    if (snapshot.rulesPath && snapshot.workspaceRoot) {
      try {
        const rulesAbs = path.resolve(snapshot.workspaceRoot, snapshot.rulesPath);
        const rulesRaw = await fs.readFile(rulesAbs, 'utf8');
        snapshot.hasLiveTraceRule = hasLiveTraceRule(rulesRaw);
        snapshot.hasModelRoutingRule = hasModelRoutingRule(rulesRaw);
      } catch {
        snapshot.hasLiveTraceRule = false;
        snapshot.hasModelRoutingRule = false;
      }
    }
    this._latestSnapshot = snapshot;

    if (this._isWebviewReady) {
      const message: ExtensionToWebviewMessage = {
        type: 'snapshot',
        payload: snapshot,
      };
      if (selectedAgentId !== undefined) {
        message.selectedAgentId = selectedAgentId;
      }
      await this._postMessage(message);
      await this._postUndoState();
    } else if (selectedAgentId !== undefined && selectedAgentId !== null) {
      this._pendingSelectedAgentId = selectedAgentId;
    }

    if (this._onSnapshotUpdated) {
      this._onSnapshotUpdated(snapshot);
    }

    return snapshot;
  }

  private async _postMessage(message: ExtensionToWebviewMessage): Promise<void> {
    await this._panel.webview.postMessage(message);
  }

  private async _postUndoState(): Promise<void> {
    if (this._isWebviewReady) {
      await this._postMessage({
        type: 'undoState',
        payload: this._undoManager.getState(),
      });
    }
  }

  private async _runUndoable<T>(
    workspaceRoot: string,
    label: string,
    selectedAgentIdAfterUndo: string | null | undefined,
    fn: () => Promise<T>
  ): Promise<T> {
    const config = getStudioConfig();
    const result = await this._undoManager.runWithUndo(
      workspaceRoot,
      label,
      config,
      selectedAgentIdAfterUndo,
      fn
    );
    await this._postUndoState();
    return result;
  }

  private _requireWorkspaceRoot(): string {
    const root = resolveWorkspaceRoot();
    if (!root) {
      throw new Error('Open a workspace folder before modifying Antigravity agents or skills.');
    }
    return root;
  }

  private async _handleMessage(message: WebviewToExtensionMessage): Promise<void> {
    if (!message || typeof message.type !== 'string') {
      return;
    }

    try {
      switch (message.type) {
        case 'ready': {
          this._isWebviewReady = true;
          const pending = this._pendingSelectedAgentId;
          this._pendingSelectedAgentId = null;
          await this.refresh(pending !== null ? pending : undefined);
          await this._postUndoState();
          if (this._pulseWatcher) {
            const pulseState = this._pulseWatcher.getState();
            if (pulseState.activeAgents.length > 0 || pulseState.activeEdges.length > 0) {
              await this._postMessage({ type: 'executionPulse', payload: pulseState });
            }
          }
          if (this._liveTraceWatcher && getStudioConfig().liveViewerEnabled) {
            const traceSnap = this._liveTraceWatcher.getSnapshot();
            for (const event of traceSnap.steps) {
              await this._postMessage({ type: 'live-trace-event', event });
            }
          }
          break;
        }

        case 'setLiveViewerEnabled': {
          const nextEnabled = Boolean(message.payload?.enabled);
          const cfg = vscode.workspace.getConfiguration('swarmcraftStudio');
          const hasFolder = Boolean(vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0);
          await cfg.update(
            'liveViewerEnabled',
            nextEnabled,
            hasFolder ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global
          );
          if (this._latestSnapshot) {
            this._latestSnapshot.liveViewerEnabled = nextEnabled;
          }
          if (!nextEnabled) {
            await this._postMessage({ type: 'live-trace-clear' });
          } else if (this._liveTraceWatcher) {
            const traceSnap = this._liveTraceWatcher.getSnapshot();
            for (const event of traceSnap.steps) {
              await this._postMessage({ type: 'live-trace-event', event });
            }
          }
          await this.refresh();
          break;
        }

        case 'clearLiveTrace': {
          if (this._liveTraceWatcher) {
            await this._liveTraceWatcher.clearTrace();
          } else {
            await this._postMessage({ type: 'live-trace-clear' });
          }
          break;
        }

        case 'enableLiveTraceRule': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const result = await enableLiveTraceInRules(workspaceRoot);
          await this.refresh();
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: result.added
              ? 'Enabled Live Trace instruction in rules.md (.antigravity/live-trace.jsonl).'
              : 'Live Trace instruction is already present in rules.md.',
          });
          break;
        }

        case 'enableModelRoutingRule': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const result = await enableModelRoutingInRules(workspaceRoot, this._extensionUri.fsPath);
          await this.refresh();
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: result.added
              ? 'Enabled per-agent Model & Thinking routing in rules.md.'
              : 'Model & Thinking routing rule is already present in rules.md.',
          });
          break;
        }

        case 'installTeamShortcutSkill': {
          const workspaceRoot = this._requireWorkspaceRoot();
          await installTeamShortcutSkill(workspaceRoot, undefined, this._extensionUri.fsPath);
          const refreshedShortcut = await this.refresh();
          await syncWorkspaceRules(workspaceRoot, {
            ...refreshedShortcut,
            extensionPath: this._extensionUri.fsPath,
          });
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: 'Installed /my-agents slash command skill (.agents/skills/my-agents/SKILL.md & global ~/.agents/skills/my-agents/SKILL.md).',
          });
          break;
        }

        case 'refresh': {
          await this.refresh();
          break;
        }

        case 'undo': {
          const entry = await this._undoManager.undo();
          if (!entry) {
            await this._postUndoState();
            await this._postMessage({
              type: 'toast',
              level: 'info',
              message: 'Nothing to undo (keeps up to 3 recent steps).',
            });
            break;
          }
          this._suppressLayoutRefreshUntil = Date.now() + 800;
          this._suppressLayoutUndoUntil = Date.now() + 1500;
          await this.refresh(entry.selectedAgentIdAfterUndo);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Undid: ${entry.label}.`,
          });
          break;
        }

        case 'openRules': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const snapshot = this._latestSnapshot ?? (await scanCurrentWorkspace());
          let targetPath: string;
          if (snapshot.rulesPath) {
            targetPath = path.resolve(workspaceRoot, snapshot.rulesPath);
            try {
              const stat = await fs.stat(targetPath);
              if (!stat.isFile()) {
                targetPath = await ensureRulesFile(workspaceRoot);
              }
            } catch {
              targetPath = await ensureRulesFile(workspaceRoot);
            }
          } else {
            targetPath = await ensureRulesFile(workspaceRoot);
          }
          await this.refresh();
          await this._openDocumentBeside(targetPath);
          break;
        }

        case 'openSettings': {
          await vscode.commands.executeCommand(
            'workbench.action.openSettings',
            'swarmcraftStudio'
          );
          break;
        }

        case 'openFile': {
          await this._openWorkspaceFile(message.absolutePath);
          break;
        }

        case 'createAgent': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          const payload = {
            id: message.payload.id,
            name: message.payload.name,
            role: message.payload.role as AgentRole,
            parentId: message.payload.parentId,
          };
          const createdId = payload.id.trim().toLowerCase();
          await this._runUndoable(
            workspaceRoot,
            `Create Agent "${createdId}"`,
            null,
            () => createAgent(workspaceRoot, payload, config)
          );
          await this.refresh(createdId);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Created agent "${createdId}".`,
          });
          break;
        }

        case 'deleteAgent': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          const snapshot = this._latestSnapshot ?? (await scanWorkspace(workspaceRoot, config));
          const targetId = (message.payload?.agentId || '').trim().toLowerCase();
          const agent = snapshot.agents.find((a) => a.id === targetId);
          if (!agent) {
            throw new Error(`Agent "${message.payload?.agentId}" not found.`);
          }

          const choice = await vscode.window.showWarningMessage(
            `Delete agent "${agent.name}" (${agent.id})?`,
            {
              modal: true,
              detail: `This deletes ${agent.relativePath} and removes its hierarchy, co-worker, and feedback links from other agents. You can undo this within 3 steps (Ctrl+Z or Undo button).`,
            },
            'Delete Agent'
          );
          if (choice !== 'Delete Agent') {
            break;
          }

          this._suppressLayoutRefreshUntil = Date.now() + 800;
          this._suppressLayoutUndoUntil = Date.now() + 1500;
          const deleted = await this._runUndoable(
            workspaceRoot,
            `Delete Agent "${agent.name}"`,
            agent.id,
            () => deleteAgent(workspaceRoot, agent.id, config)
          );
          await this.refresh(null);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Deleted agent "${deleted.deletedName}" (${deleted.deletedId}).`,
          });
          break;
        }

        case 'generateAgentWithAi': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const promptText = (message.payload?.prompt || '').trim();
          if (!promptText) {
            throw new Error('Describe what you want the agent to do first.');
          }
          await this._postMessage({ type: 'aiGenerating', active: true });
          let clearDraft = false;
          try {
            const config = getStudioConfig();
            const snapshot = this._latestSnapshot ?? (await scanWorkspace(workspaceRoot, config));
            const result = await generateAgentsWithGemini(
              promptText,
              snapshot,
              message.payload.parentId
            );
            this._suppressLayoutRefreshUntil = Date.now() + 800;
            this._suppressLayoutUndoUntil = Date.now() + 1500;
            const persisted = await this._runUndoable(
              workspaceRoot,
              result.plan.agents.length > 1
                ? `Generate ${result.plan.agents.length} Agents with AI`
                : `Generate Agent "${result.plan.agents[0]?.name || 'agent'}"`,
              null,
              () => writeGeneratedAgentsPlan(workspaceRoot, result.plan, config)
            );
            clearDraft = true;
            const postSnap =
              persisted.createdAgentIds.length === 1
                ? await this.refresh(persisted.createdAgentIds[0])
                : await this.refresh(null);
            if (persisted.createdAgentIds.length !== 1) {
              await this._postMessage({ type: 'fitView' });
            }
            await syncWorkspaceRules(workspaceRoot, postSnap);
            const count = persisted.createdAgentIds.length;
            const relCount = persisted.relationshipCount;
            const idList = persisted.createdAgentIds.join(', ');
            const sourceNote =
              result.source === 'fallback'
                ? ' (local template — Gemini CLI unavailable)'
                : '';
            await this._postMessage({
              type: 'toast',
              level: 'info',
              message: `Created ${count} ${count === 1 ? 'agent' : 'agents'} (${idList}) and ${relCount} ${relCount === 1 ? 'relationship' : 'relationships'}${sourceNote}.`,
            });
          } finally {
            await this._postMessage({ type: 'aiGenerating', active: false, clearDraft });
          }
          break;
        }

        case 'generateRulesWithAi': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const promptText = (message.payload?.prompt || '').trim();
          if (!promptText) {
            throw new Error('Describe the rules you want to add or edit first.');
          }
          await this._postMessage({ type: 'aiGeneratingRules', active: true });
          try {
            const config = getStudioConfig();
            const snapshot = this._latestSnapshot ?? (await scanWorkspace(workspaceRoot, config));
            const targetRelPath = snapshot.rulesPath || '.antigravity/rules.md';
            const targetAbsPath = path.resolve(workspaceRoot, targetRelPath);

            let existingRules: string | undefined;
            try {
              existingRules = await fs.readFile(targetAbsPath, 'utf8');
            } catch {
              existingRules = undefined;
            }

            const result = await generateRulesWithGemini(
              promptText,
              snapshot,
              existingRules
            );
            await this._runUndoable(
              workspaceRoot,
              existingRules ? 'Update rules.md with AI' : 'Create rules.md with AI',
              null,
              async () => {
                await fs.mkdir(path.dirname(targetAbsPath), { recursive: true });
                await fs.writeFile(targetAbsPath, result.rulesContent, 'utf8');
              }
            );
            await this.refresh();
            await this._openDocumentBeside(targetAbsPath);

            const sourceLabel =
              result.source === 'fallback'
                ? 'using local formatter (Gemini CLI unavailable)'
                : 'with Antigravity Gemini';
            await this._postMessage({
              type: 'toast',
              level: 'info',
              message: `${existingRules ? 'Updated' : 'Created'} ${targetRelPath} ${sourceLabel}.`,
            });
          } finally {
            await this._postMessage({ type: 'aiGeneratingRules', active: false });
          }
          break;
        }

        case 'refineAgentWithAi': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          const snapshot = this._latestSnapshot ?? (await scanWorkspace(workspaceRoot, config));
          const agent = snapshot.agents.find((a) => a.id === message.payload.agentId);
          if (!agent) {
            throw new Error(`Agent "${message.payload.agentId}" not found.`);
          }

          await this._postMessage({ type: 'aiRefining', active: true, agentId: agent.id });
          try {
            let rulesContent: string | undefined;
            if (snapshot.rulesPath) {
              try {
                rulesContent = await fs.readFile(path.resolve(workspaceRoot, snapshot.rulesPath), 'utf8');
              } catch {
                rulesContent = undefined;
              }
            }

            const result = await refineAgentWithGemini(
              agent,
              snapshot,
              rulesContent,
              undefined,
              { allowFallback: Boolean(message.payload.useOfflineFallback) }
            );

            if (result.aiFailed) {
              await this._postMessage({
                type: 'pendingRefinement',
                payload: {
                  agentId: agent.id,
                  proposedContent: result.proposedContent,
                  source: result.source,
                  aiFailed: true,
                  diagnosticError: result.diagnosticError,
                  needsUpdate: false,
                  assessment: result.assessment,
                  recommendedSkills: [],
                  teamworkNotes: [],
                },
              });
              await this._postMessage({
                type: 'toast',
                level: 'warning',
                message: `AI refinement failed: ${result.diagnosticError || 'unknown error'}. Use Retry or Run Offline Heuristic.`,
              });
              break;
            }

            ensureDiffProviderRegistered();
            const proposedUri = vscode.Uri.parse(
              `${DIFF_SCHEME}:/${encodeURIComponent(agent.id)}-proposed.md?ts=${Date.now()}`
            );
            refinementDiffProvider.setContent(proposedUri, result.proposedContent);

            await vscode.commands.executeCommand(
              'vscode.diff',
              vscode.Uri.file(agent.absolutePath),
              proposedUri,
              `Refine Agent: ${agent.name} (Current ↔ Proposed)`,
              { viewColumn: vscode.ViewColumn.Beside, preview: true }
            );

            await this._postMessage({
              type: 'pendingRefinement',
              payload: {
                agentId: agent.id,
                proposedContent: result.proposedContent,
                source: result.source,
                needsUpdate: result.needsUpdate,
                assessment: result.assessment,
                recommendedSkills: result.recommendedSkills,
                teamworkNotes: result.teamworkNotes,
              },
            });

            const sourceNote =
              result.source === 'fallback'
                ? 'explicit offline heuristic refinement'
                : 'Antigravity Gemini';
            await this._postMessage({
              type: 'toast',
              level: 'info',
              message: `Diff preview opened (${sourceNote}). Review and apply changes when ready.`,
            });

            void vscode.window
              .showInformationMessage(
                `Proposed refinement for "${agent.name}" is open in the diff viewer.`,
                'Apply Proposed Changes',
                'Dismiss'
              )
              .then(async (choice) => {
                if (choice === 'Apply Proposed Changes') {
                  this._suppressLayoutRefreshUntil = Date.now() + 800;
                  const syncResult = await this._runUndoable(
                    workspaceRoot,
                    `Refine "${agent.id}"`,
                    agent.id,
                    () => applySingleRefinementWithSync(workspaceRoot, agent.id, result.proposedContent, config)
                  );
                  await this.refresh(agent.id);
                  const neighborNote = syncResult.updatedNeighbors.length > 0
                    ? ` (synced ${syncResult.updatedNeighbors.join(', ')})`
                    : '';
                  await this._postMessage({
                    type: 'toast',
                    level: 'info',
                    message: `Applied AI refinement to ${agent.id}.md${neighborNote}.`,
                  });
                }
              });
          } finally {
            await this._postMessage({ type: 'aiRefining', active: false, agentId: agent.id });
          }
          break;
        }

        case 'applyRefinement': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          this._suppressLayoutRefreshUntil = Date.now() + 800;
          const syncResult = await this._runUndoable(
            workspaceRoot,
            `Refine "${message.payload.agentId}"`,
            message.payload.agentId,
            () =>
              applySingleRefinementWithSync(
                workspaceRoot,
                message.payload.agentId,
                message.payload.proposedContent,
                config
              )
          );
          const refreshedRefine = await this.refresh(message.payload.agentId);
          await syncWorkspaceRules(workspaceRoot, refreshedRefine);
          const neighborNote =
            syncResult.updatedNeighbors.length > 0
              ? ` (synced ${syncResult.updatedNeighbors.join(', ')})`
              : '';
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Applied AI refinement to ${message.payload.agentId}.md${neighborNote}.`,
          });
          break;
        }

        case 'refineTeamWithAi': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          const snapshot = this._latestSnapshot ?? (await scanWorkspace(workspaceRoot, config));
          if (snapshot.agents.length === 0) {
            await this._postMessage({
              type: 'toast',
              level: 'warning',
              message: 'No agents in workspace to refine.',
            });
            break;
          }

          await this._postMessage({ type: 'teamRefining', active: true });
          try {
            let rulesContent: string | undefined;
            if (snapshot.rulesPath) {
              try {
                rulesContent = await fs.readFile(path.resolve(workspaceRoot, snapshot.rulesPath), 'utf8');
              } catch {
                rulesContent = undefined;
              }
            }
            const plan = await refineTeamWithGemini(
              snapshot,
              rulesContent,
              {
                scopeLabel: message.payload?.scopeLabel,
                scopeAgentIds: message.payload?.agentIds,
                allowFallback: Boolean(message.payload?.useOfflineFallback),
              }
            );
            await this._postMessage({
              type: 'teamRefinePlan',
              payload: plan,
            });
          } finally {
            await this._postMessage({ type: 'teamRefining', active: false });
          }
          break;
        }

        case 'viewTeamRefineDiff': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          const snapshot = this._latestSnapshot ?? (await scanWorkspace(workspaceRoot, config));
          const agent = snapshot.agents.find((a) => a.id === message.payload.agentId);
          if (!agent) {
            throw new Error(`Agent "${message.payload.agentId}" not found.`);
          }
          ensureDiffProviderRegistered();
          const proposedUri = vscode.Uri.parse(
            `${DIFF_SCHEME}:/${encodeURIComponent(agent.id)}-team-proposed.md?ts=${Date.now()}`
          );
          refinementDiffProvider.setContent(proposedUri, message.payload.proposedContent);
          await vscode.commands.executeCommand(
            'vscode.diff',
            vscode.Uri.file(agent.absolutePath),
            proposedUri,
            `Team Refine: ${agent.name} (Current ↔ Proposed)`,
            { viewColumn: vscode.ViewColumn.Beside, preview: true }
          );
          break;
        }

        case 'applyTeamRefinement': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          const agentsToApply = message.payload?.agents || [];
          const skillCompressions = message.payload?.skillCompressions || [];
          if (agentsToApply.length === 0 && skillCompressions.length === 0) {
            await this._postMessage({
              type: 'toast',
              level: 'warning',
              message: 'No agents or skill compressions selected to apply.',
            });
            break;
          }
          this._suppressLayoutRefreshUntil = Date.now() + 800;
          this._suppressLayoutUndoUntil = Date.now() + 1500;
          const result = await this._runUndoable(
            workspaceRoot,
            `Refine Team (${agentsToApply.length} agent${agentsToApply.length === 1 ? '' : 's'})`,
            null,
            () => applyTeamRefinementPlan(workspaceRoot, agentsToApply, config, skillCompressions)
          );
          const refreshedTeamRefine = await this.refresh(null);
          await syncWorkspaceRules(workspaceRoot, refreshedTeamRefine);
          await this._postMessage({ type: 'fitView' });
          const compNote =
            result.compressedSkills.length > 0
              ? ` and cloned/compressed ${result.compressedSkills.length} bloated skill(s)`
              : '';
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Applied team refinement to ${result.updatedIds.length} agent(s)${compNote}.`,
          });
          break;
        }

        case 'optimizeAgentSkills': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          const snapshot = this._latestSnapshot ?? (await scanWorkspace(workspaceRoot, config));
          const agent = snapshot.agents.find((a) => a.id === message.payload.agentId);
          if (!agent) {
            throw new Error(`Agent "${message.payload.agentId}" not found.`);
          }

          await this._postMessage({ type: 'optimizingSkills', active: true, agentId: agent.id });
          try {
            let rulesContent: string | undefined;
            if (snapshot.rulesPath) {
              try {
                rulesContent = await fs.readFile(path.resolve(workspaceRoot, snapshot.rulesPath), 'utf8');
              } catch {
                rulesContent = undefined;
              }
            }
            const plan = await optimizeAgentSkillsWithAi(agent, snapshot, rulesContent, {
              lmFn: tryVsCodeLm,
              cliFn: tryAgyCli,
            });
            await this._postMessage({
              type: 'skillOptimizationPlan',
              payload: plan,
            });
          } finally {
            await this._postMessage({ type: 'optimizingSkills', active: false, agentId: agent.id });
          }
          break;
        }

        case 'applyOptimizedSkills': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          const agentId = message.payload.agentId;
          const skillPaths = message.payload.skillRelativePaths || [];
          this._suppressLayoutRefreshUntil = Date.now() + 800;
          const applied = await this._runUndoable(
            workspaceRoot,
            `Optimize skills for "${agentId}"`,
            agentId,
            () => setAgentSkills(workspaceRoot, agentId, skillPaths, config)
          );
          await this.refresh(agentId);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Updated ${agentId}.md with ${applied.length} optimal skill(s).`,
          });
          break;
        }

        case 'applyStarterTemplate': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          this._suppressLayoutUndoUntil = Date.now() + 1500;
          const res = await this._runUndoable(
            workspaceRoot,
            `Apply "${message.templateId}" Template`,
            null,
            () => applyStarterTemplate(workspaceRoot, message.templateId, config)
          );

          await this.refresh();
          await this._postMessage({ type: 'fitView' });
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Scaffolded ${res.createdAgents.length} starter agent(s)${res.layoutWritten ? ' with visual Group Frames' : ''}.`,
          });
          break;
        }

        case 'importAgentsFolder': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          const picked = await vscode.window.showOpenDialog({
            canSelectFolders: true,
            canSelectFiles: false,
            canSelectMany: false,
            title: 'Select Folder Containing Agent .md Files',
            openLabel: 'Import Agents Folder',
          });
          if (!picked || picked.length === 0) {
            break;
          }
          this._suppressLayoutUndoUntil = Date.now() + 1500;
          const res = await this._runUndoable(
            workspaceRoot,
            'Import Agents Folder',
            null,
            () => importAgentsFromFolder(workspaceRoot, picked[0].fsPath, config)
          );
          await this.refresh();
          await this._postMessage({ type: 'fitView' });
          await this._postMessage({
            type: 'toast',
            level: res.imported.length > 0 ? 'info' : 'warning',
            message:
              res.imported.length > 0
                ? `Imported ${res.imported.length} agent file(s)${res.skipped.length > 0 ? ` (${res.skipped.length} skipped)` : ''}.`
                : 'No new agent .md files were imported from that folder.',
          });
          break;
        }

        case 'simulatePrompt': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          const snapshot = this._latestSnapshot ?? (await scanWorkspace(workspaceRoot, config));
          const result = simulatePromptRouting(message.prompt, snapshot, {
            simulateTestFailure: message.simulateTestFailure,
          });

          await this._postMessage({
            type: 'simulationResult',
            payload: result,
          });
          break;
        }

        case 'setSupervisor': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          await this._runUndoable(
            workspaceRoot,
            message.payload.supervisorId
              ? `Set Supervisor of "${message.payload.agentId}"`
              : `Clear Supervisor of "${message.payload.agentId}"`,
            message.payload.agentId,
            () =>
              setSupervisor(
                workspaceRoot,
                message.payload.agentId,
                message.payload.supervisorId,
                config
              )
          );
          const refreshedRefine = await this.refresh(message.payload.agentId);
          await syncWorkspaceRules(workspaceRoot, refreshedRefine);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: message.payload.supervisorId
              ? `Updated supervisor of "${message.payload.agentId}" to "${message.payload.supervisorId}".`
              : `Cleared supervisor for "${message.payload.agentId}".`,
          });
          break;
        }

        case 'addDelegation': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          await this._runUndoable(
            workspaceRoot,
            `Wire "${message.payload.sourceId}" → "${message.payload.targetId}"`,
            message.payload.sourceId,
            () =>
              addDelegation(
                workspaceRoot,
                message.payload.sourceId,
                message.payload.targetId,
                config,
                message.payload.condition
              )
          );
          await this.refresh(message.payload.sourceId);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Wired "${message.payload.sourceId}" → "${message.payload.targetId}".`,
          });
          break;
        }

        case 'removeDelegation': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          await this._runUndoable(
            workspaceRoot,
            `Remove Delegation "${message.payload.sourceId}" → "${message.payload.targetId}"`,
            message.payload.sourceId,
            () =>
              removeDelegation(
                workspaceRoot,
                message.payload.sourceId,
                message.payload.targetId,
                config
              )
          );
          await this.refresh(message.payload.sourceId);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Removed delegation "${message.payload.sourceId}" → "${message.payload.targetId}".`,
          });
          break;
        }

        case 'addCoWorker': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          await this._runUndoable(
            workspaceRoot,
            `Link Co-Workers "${message.payload.sourceId}" ⇄ "${message.payload.targetId}"`,
            message.payload.sourceId,
            () =>
              addCoWorker(
                workspaceRoot,
                message.payload.sourceId,
                message.payload.targetId,
                config
              )
          );
          await this.refresh(message.payload.sourceId);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Linked co-workers "${message.payload.sourceId}" ⇄ "${message.payload.targetId}".`,
          });
          break;
        }

        case 'removeCoWorker': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          await this._runUndoable(
            workspaceRoot,
            `Unlink Co-Workers "${message.payload.sourceId}" ⇄ "${message.payload.targetId}"`,
            message.payload.sourceId,
            () =>
              removeCoWorker(
                workspaceRoot,
                message.payload.sourceId,
                message.payload.targetId,
                config
              )
          );
          await this.refresh(message.payload.sourceId);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Unlinked co-workers "${message.payload.sourceId}" ⇄ "${message.payload.targetId}".`,
          });
          break;
        }

        case 'upsertFeedbackLoop': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          await this._runUndoable(
            workspaceRoot,
            `Save Feedback Loop "${message.payload.sourceId}" ~> "${message.payload.loop.target}"`,
            message.payload.sourceId,
            () =>
              upsertFeedbackLoop(
                workspaceRoot,
                message.payload.sourceId,
                message.payload.loop,
                config,
                message.payload.originalTargetId
              )
          );
          const refreshed = await this.refresh(message.payload.sourceId);
          const hasUnboundedOnEdge = refreshed?.edges.some(
            (e) =>
              e.kind === 'feedback' &&
              e.source === message.payload.sourceId &&
              e.target === message.payload.loop.target &&
              e.isUnboundedLoop
          );
          await this._postMessage({
            type: 'toast',
            level: hasUnboundedOnEdge ? 'warning' : 'info',
            message: hasUnboundedOnEdge
              ? `Saved feedback loop "${message.payload.sourceId}" ~> "${message.payload.loop.target}" (⚠ Unbounded loop: add max_retries to bound retries).`
              : `Saved feedback loop "${message.payload.sourceId}" ~> "${message.payload.loop.target}".`,
          });
          break;
        }

        case 'removeFeedbackLoop': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          await this._runUndoable(
            workspaceRoot,
            `Remove Feedback Loop "${message.payload.sourceId}" ~> "${message.payload.targetId}"`,
            message.payload.sourceId,
            () =>
              removeFeedbackLoop(
                workspaceRoot,
                message.payload.sourceId,
                message.payload.targetId,
                message.payload.trigger,
                config
              )
          );
          await this.refresh(message.payload.sourceId);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Removed feedback loop "${message.payload.sourceId}" ~> "${message.payload.targetId}".`,
          });
          break;
        }

        case 'setEdgeCondition': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          await this._runUndoable(
            workspaceRoot,
            `Set Edge Condition ${message.payload.sourceId} → ${message.payload.targetId}`,
            message.payload.sourceId,
            () =>
              setEdgeCondition(
                workspaceRoot,
                message.payload.sourceId,
                message.payload.targetId,
                message.payload.condition,
                config
              )
          );
          await this.refresh(message.payload.sourceId);
          const label = message.payload.condition?.trim();
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: label
              ? `Updated condition "${label}" on ${message.payload.sourceId} → ${message.payload.targetId}.`
              : `Cleared condition on ${message.payload.sourceId} → ${message.payload.targetId}.`,
          });
          break;
        }

        case 'setAgentModel': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          await this._runUndoable(
            workspaceRoot,
            `Change Model for "${message.payload.agentId}"`,
            message.payload.agentId,
            () =>
              setAgentModel(
                workspaceRoot,
                message.payload.agentId,
                message.payload.model,
                config
              )
          );
          const refreshedModel = await this.refresh(message.payload.agentId);
          await syncWorkspaceRules(workspaceRoot, refreshedModel);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Updated model for "${message.payload.agentId}" to "${message.payload.model || 'auto'}".`,
          });
          break;
        }

        case 'setAgentRole': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          const nextRole =
            message.payload.role === 'orchestrator' || message.payload.role === 'auditor'
              ? message.payload.role
              : 'worker';
          await this._runUndoable(
            workspaceRoot,
            `Change Role for "${message.payload.agentId}" to ${nextRole}`,
            message.payload.agentId,
            () =>
              setAgentRole(
                workspaceRoot,
                message.payload.agentId,
                nextRole,
                config
              )
          );
          const refreshedRefine = await this.refresh(message.payload.agentId);
          await syncWorkspaceRules(workspaceRoot, refreshedRefine);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Updated role for "${message.payload.agentId}" to "${nextRole.toUpperCase()}".`,
          });
          break;
        }

        case 'renameAgent': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          let renameResult: Awaited<ReturnType<typeof renameAgent>> | null = null;
          await this._runUndoable(
            workspaceRoot,
            `Rename Agent "${message.payload.agentId}" to "${message.payload.newName}"`,
            message.payload.agentId,
            async () => {
              renameResult = await renameAgent(
                workspaceRoot,
                message.payload.agentId,
                message.payload.newName,
                config
              );
            }
          );
          const nextSelectedId = renameResult ? (renameResult as { newId: string }).newId : message.payload.agentId;
          const refCount = renameResult ? (renameResult as { updatedReferences: number }).updatedReferences : 0;
          await this.refresh(nextSelectedId);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message:
              refCount > 0
                ? `Renamed agent to "${message.payload.newName}" and updated ${refCount} connected agent file(s).`
                : `Renamed agent to "${message.payload.newName}".`,
          });
          break;
        }

        case 'setAgentThinkingLevel': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          await this._runUndoable(
            workspaceRoot,
            `Set Thinking Level for "${message.payload.agentId}"`,
            message.payload.agentId,
            () =>
              setAgentThinkingLevel(
                workspaceRoot,
                message.payload.agentId,
                message.payload.thinkingLevel,
                config
              )
          );
          const refreshedRefine = await this.refresh(message.payload.agentId);
          await syncWorkspaceRules(workspaceRoot, refreshedRefine);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Updated thinking level for "${message.payload.agentId}" to "${message.payload.thinkingLevel || 'auto'}".`,
          });
          break;
        }

        case 'setAgentModelAndThinking': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          const nextModel = message.payload.model || 'auto';
          const nextThinking = message.payload.thinkingLevel || 'auto';
          await this._runUndoable(
            workspaceRoot,
            `Set Model & Thinking for "${message.payload.agentId}"`,
            message.payload.agentId,
            async () => {
              await setAgentModel(workspaceRoot, message.payload.agentId, nextModel, config);
              await setAgentThinkingLevel(workspaceRoot, message.payload.agentId, nextThinking, config);
            }
          );
          const refreshedMT = await this.refresh(message.payload.agentId);
          await syncWorkspaceRules(workspaceRoot, refreshedMT);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Updated "${message.payload.agentId}" to ${nextModel} (${nextThinking}).`,
          });
          break;
        }

        case 'assignSkill': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          await this._runUndoable(
            workspaceRoot,
            `Assign Skill to "${message.payload.agentId}"`,
            message.payload.agentId,
            () =>
              assignSkill(
                workspaceRoot,
                message.payload.agentId,
                message.payload.skillRelativePath,
                config
              )
          );
          const refreshedRefine = await this.refresh(message.payload.agentId);
          await syncWorkspaceRules(workspaceRoot, refreshedRefine);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Assigned skill to "${message.payload.agentId}".`,
          });
          break;
        }

        case 'cloneSkillToWorkspace': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          const res = await this._runUndoable(
            workspaceRoot,
            `Clone Skill to Workspace`,
            message.payload.agentId,
            () =>
              cloneSkillToWorkspace(
                workspaceRoot,
                message.payload.agentId,
                message.payload.skillRelativePath,
                config
              )
          );
          const refreshedRefine = await this.refresh(message.payload.agentId);
          await syncWorkspaceRules(workspaceRoot, refreshedRefine);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: res.copiedNew
              ? `Cloned skill to workspace: ${res.targetRelativePath}`
              : `Linked existing workspace skill: ${res.targetRelativePath}`,
          });
          break;
        }

        case 'createAndAssignSkill': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          await this._runUndoable(
            workspaceRoot,
            `Create Skill "${message.payload.slug}"`,
            message.payload.agentId,
            () => createAndAssignSkill(workspaceRoot, message.payload, config)
          );
          const refreshedRefine = await this.refresh(message.payload.agentId);
          await syncWorkspaceRules(workspaceRoot, refreshedRefine);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Created and assigned skill "${message.payload.slug}".`,
          });
          break;
        }

        case 'createMissingSkill': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          await this._runUndoable(
            workspaceRoot,
            `Create Missing Skill`,
            message.payload.agentId,
            () =>
              createMissingSkill(
                workspaceRoot,
                message.payload.agentId,
                message.payload.skillRelativePath,
                config
              )
          );
          const refreshedRefine = await this.refresh(message.payload.agentId);
          await syncWorkspaceRules(workspaceRoot, refreshedRefine);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Created skill file "${message.payload.skillRelativePath}".`,
          });
          break;
        }

        case 'fixAllMissingSkills': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          const result = await this._runUndoable(
            workspaceRoot,
            'Fix All Missing Skills',
            undefined,
            () => fixAllMissingSkills(workspaceRoot, config)
          );
          await this.refresh();
          const parts: string[] = [];
          if (result.created.length > 0) {
            parts.push(`Scaffolded ${result.created.length} missing skill file(s).`);
          } else {
            parts.push('No missing workspace skills to scaffold.');
          }
          if (result.skippedGlobal.length > 0) {
            parts.push(`Skipped ${result.skippedGlobal.length} global ~/ path(s).`);
          }
          if (result.errors.length > 0) {
            parts.push(`${result.errors.length} error(s) occurred.`);
          }
          await this._postMessage({
            type: 'toast',
            level: result.errors.length > 0 ? 'warning' : 'info',
            message: parts.join(' '),
          });
          break;
        }

        case 'removeSkill': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          await this._runUndoable(
            workspaceRoot,
            `Remove Skill from "${message.payload.agentId}"`,
            message.payload.agentId,
            () =>
              removeSkill(
                workspaceRoot,
                message.payload.agentId,
                message.payload.skillRelativePath,
                config
              )
          );
          const refreshedRefine = await this.refresh(message.payload.agentId);
          await syncWorkspaceRules(workspaceRoot, refreshedRefine);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Removed skill from "${message.payload.agentId}".`,
          });
          break;
        }

        case 'toggleMcp': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          await this._runUndoable(
            workspaceRoot,
            `Toggle MCP "${message.payload.serverId}" on "${message.payload.agentId}"`,
            message.payload.agentId,
            () =>
              toggleMcp(
                workspaceRoot,
                message.payload.agentId,
                message.payload.serverId,
                message.payload.enabled,
                config
              )
          );
          const refreshedMcp = await this.refresh(message.payload.agentId);
          await syncWorkspaceRules(workspaceRoot, refreshedMcp);
          break;
        }

        case 'testMcps': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          const results = await checkWorkspaceMcpsHealth(workspaceRoot, {
            homeDir: config.homeDir,
            includeGlobal: config.includeGlobalSkills !== false,
          });
          await this._postMessage({
            type: 'mcpHealthResults',
            results,
          });
          const values = Object.values(results);
          const healthyCount = values.filter((r) => r.status === 'healthy').length;
          const unhealthyCount = values.filter((r) => r.status === 'unhealthy').length;
          await this._postMessage({
            type: 'toast',
            level: unhealthyCount > 0 ? 'warning' : 'info',
            message:
              values.length === 0
                ? 'No MCP servers found to test.'
                : `MCP Health Ping: ${healthyCount} healthy, ${unhealthyCount} unreachable/misconfigured.`,
          });
          break;
        }

        case 'saveAgentCode': {
          const workspaceRoot = this._requireWorkspaceRoot();
          const config = getStudioConfig();
          await this._runUndoable(
            workspaceRoot,
            `Edit "${message.payload.agentId}.md"`,
            message.payload.agentId,
            () =>
              saveAgentCode(
                workspaceRoot,
                message.payload.agentId,
                message.payload.rawContent,
                config
              )
          );
          const refreshedSaved = await this.refresh(message.payload.agentId);
          await syncWorkspaceRules(workspaceRoot, refreshedSaved);
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: `Saved ${message.payload.agentId}.md.`,
          });
          break;
        }

        case 'saveLayout': {
          const workspaceRoot = this._requireWorkspaceRoot();
          this._suppressLayoutRefreshUntil = Date.now() + 800;
          if (Date.now() > this._suppressLayoutUndoUntil) {
            const savedLayout = await this._runUndoable(
              workspaceRoot,
              'Update Canvas Layout',
              undefined,
              () => writeStudioLayout(workspaceRoot, message.payload)
            );
            if (this._latestSnapshot) {
              this._latestSnapshot.layout = savedLayout;
            }
          } else {
            const savedLayout = await writeStudioLayout(workspaceRoot, message.payload);
            if (this._latestSnapshot) {
              this._latestSnapshot.layout = savedLayout;
            }
          }
          break;
        }

        case 'exportTopology': {
          const workspaceRoot = resolveWorkspaceRoot();
          if (workspaceRoot && this._latestSnapshot) {
            await syncWorkspaceRules(workspaceRoot, this._latestSnapshot);
          }
          await this._handleExportTopology(message.payload.format, message.payload.data);
          break;
        }

        case 'copyToClipboard': {
          await vscode.env.clipboard.writeText(message.text || '');
          await this._postMessage({
            type: 'toast',
            level: 'info',
            message: 'Copied to clipboard.',
          });
          break;
        }

        case 'setDefaultLayout': {
          const direction: LayoutDirection = message.direction === 'LR' ? 'LR' : 'TB';
          const cfg = vscode.workspace.getConfiguration('swarmcraftStudio');
          const target =
            vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0
              ? vscode.ConfigurationTarget.Workspace
              : vscode.ConfigurationTarget.Global;
          await cfg.update('defaultLayout', direction, target);
          await this._postMessage({
            type: 'setLayout',
            direction,
          });
          break;
        }

        default:
          break;
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      await this._postMessage({
        type: 'toast',
        level: error instanceof CycleDetectionError ? 'warning' : 'error',
        message: errorMessage,
      });
    }
  }

  private async _handleExportTopology(
    format: 'png' | 'svg' | 'mermaid',
    data: string
  ): Promise<void> {
    if (!data) {
      throw new Error('Nothing to export.');
    }
    const workspaceRoot = resolveWorkspaceRoot();
    const ext = format === 'mermaid' ? 'mmd' : format;
    const defaultName = `antigravity-topology.${ext}`;
    const defaultUri = workspaceRoot
      ? vscode.Uri.file(path.join(workspaceRoot, defaultName))
      : undefined;

    const filters: Record<string, string[]> =
      format === 'png'
        ? { 'PNG Image': ['png'] }
        : format === 'svg'
          ? { 'SVG Vector': ['svg'] }
          : { 'Mermaid Diagram': ['mmd', 'md'] };

    const targetUri = await vscode.window.showSaveDialog({
      defaultUri,
      filters,
      saveLabel: `Export ${format.toUpperCase()}`,
    });
    if (!targetUri) {
      return;
    }

    if (format === 'png') {
      const base64 = data.replace(/^data:image\/png;base64,/, '');
      await fs.writeFile(targetUri.fsPath, Buffer.from(base64, 'base64'));
    } else {
      await fs.writeFile(targetUri.fsPath, data, 'utf8');
    }

    await this._postMessage({
      type: 'toast',
      level: 'info',
      message: `Exported topology to ${path.basename(targetUri.fsPath)}.`,
    });
  }

  private async _openWorkspaceFile(rawAbsolutePath: string): Promise<void> {
    if (!rawAbsolutePath || typeof rawAbsolutePath !== 'string') {
      throw new Error('File path is required.');
    }

    const workspaceRoot = this._requireWorkspaceRoot();
    const resolved = path.resolve(rawAbsolutePath);

    let allowed = isPathInsideWorkspace(workspaceRoot, resolved);
    if (!allowed && this._latestSnapshot) {
      const knownPaths = new Set<string>();
      for (const agent of this._latestSnapshot.agents) {
        knownPaths.add(path.resolve(agent.absolutePath));
        for (const skill of agent.skills) {
          knownPaths.add(path.resolve(skill.absolutePath));
        }
      }
      for (const skill of this._latestSnapshot.allSkills) {
        knownPaths.add(path.resolve(skill.absolutePath));
      }
      for (const skill of this._latestSnapshot.globalSkills || []) {
        knownPaths.add(path.resolve(skill.absolutePath));
      }
      if (this._latestSnapshot.rulesPath) {
        knownPaths.add(path.resolve(workspaceRoot, this._latestSnapshot.rulesPath));
      }
      allowed = knownPaths.has(resolved);
    }

    if (!allowed) {
      throw new Error(`Refusing to open file outside workspace: "${rawAbsolutePath}"`);
    }

    const stat = await fs.stat(resolved);
    if (!stat.isFile()) {
      throw new Error(`Target is not a file: "${resolved}"`);
    }

    await this._openDocumentBeside(resolved);
  }

  private async _openDocumentBeside(filePath: string): Promise<void> {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    await vscode.window.showTextDocument(doc, {
      viewColumn: vscode.ViewColumn.Beside,
      preview: false,
    });
  }

  private _getHtmlForWebview(webview: vscode.Webview): string {
    const nonce = generateNonce();
    const mediaUri = vscode.Uri.joinPath(this._extensionUri, 'media');

    const stylesUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaUri, 'styles.css'));
    const cytoscapeUri = webview.asWebviewUri(
      vscode.Uri.joinPath(mediaUri, 'vendor', 'cytoscape.min.js')
    );
    const dagreUri = webview.asWebviewUri(
      vscode.Uri.joinPath(mediaUri, 'vendor', 'dagre.min.js')
    );
    const cytoscapeDagreUri = webview.asWebviewUri(
      vscode.Uri.joinPath(mediaUri, 'vendor', 'cytoscape-dagre.js')
    );
    const appUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaUri, 'app.js'));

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
  <link rel="stylesheet" href="${stylesUri}" />
</head>
<body>
  <div id="app">
    <div class="studio-boot-skeleton" role="status" aria-label="Loading Swarmcraft Studio">
      <div class="boot-header-skeleton">
        <div class="boot-pill boot-pill-lg"></div>
        <div class="boot-pill boot-pill-sm"></div>
        <div class="boot-pill boot-pill-sm"></div>
      </div>
      <div class="boot-canvas-skeleton">
        <div class="boot-spinner" aria-hidden="true"></div>
        <span>Initializing Swarmcraft Studio…</span>
      </div>
    </div>
  </div>
  <script nonce="${nonce}" src="${cytoscapeUri}"></script>
  <script nonce="${nonce}" src="${dagreUri}"></script>
  <script nonce="${nonce}" src="${cytoscapeDagreUri}"></script>
  <script nonce="${nonce}" src="${appUri}"></script>
</body>
</html>`;
  }

  public dispose(): void {
    StudioPanel.currentPanel = undefined;

    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = undefined;
    }

    this._panel.dispose();

    while (this._disposables.length > 0) {
      const disposable = this._disposables.pop();
      if (disposable) {
        disposable.dispose();
      }
    }
  }
}
