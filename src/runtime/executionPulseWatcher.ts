import * as fs from 'fs/promises';
import * as path from 'path';
import type * as vscode from 'vscode';
import {
  AgentEdge,
  AgentNode,
  ExecutionPulseEvent,
  ExecutionPulseState,
} from '../types';

const START_STATUSES = new Set([
  'start',
  'started',
  'running',
  'in_progress',
  'invoked',
  'invoke',
  'dispatch',
  'dispatched',
  'delegating',
  'active',
  'agent_start',
  'step_start',
]);

const COMPLETE_STATUSES = new Set([
  'complete',
  'completed',
  'done',
  'finish',
  'finished',
  'success',
  'succeeded',
  'stopped',
  'stop',
  'idle',
  'agent_complete',
  'step_complete',
]);

const ERROR_STATUSES = new Set(['error', 'failed', 'fail', 'aborted', 'cancelled', 'timeout']);
const FEEDBACK_RETRY_STATUSES = new Set([
  'retry',
  'feedback',
  'test_fail',
  'review_reject',
  'fail_return',
  'escalation',
  'retrying',
]);

function normalizeRef(raw: unknown): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/^(?:\.antigravity|\.agents|\.agent)\/agents\//i, '')
    .replace(/^agents\//i, '')
    .replace(/\.md$/i, '');
}

function resolveKnownAgentId(
  rawCandidate: unknown,
  agents: AgentNode[]
): string | null {
  const norm = normalizeRef(rawCandidate);
  if (!norm) {
    return null;
  }
  const exact = agents.find((a) => a.id === norm);
  if (exact) {
    return exact.id;
  }
  const byName = agents.find((a) => a.name.toLowerCase() === norm);
  return byName ? byName.id : null;
}

export class ExecutionPulseTracker {
  private readonly _activeAgents = new Set<string>();
  private readonly _activeEdges = new Set<string>();
  private readonly _activeFeedbackEdges = new Set<string>();
  private _lastEvent: ExecutionPulseEvent | undefined;

  public reset(): void {
    this._activeAgents.clear();
    this._activeEdges.clear();
    this._activeFeedbackEdges.clear();
    this._lastEvent = undefined;
  }

  public getState(): ExecutionPulseState {
    const state: ExecutionPulseState = {
      activeAgents: Array.from(this._activeAgents),
      activeEdges: Array.from(this._activeEdges),
      ...(this._activeFeedbackEdges.size > 0
        ? { activeFeedbackEdges: Array.from(this._activeFeedbackEdges) }
        : {}),
    };
    if (this._lastEvent) {
      state.lastEvent = { ...this._lastEvent };
    }
    return state;
  }

  public applyLines(
    lines: string[],
    agents: AgentNode[],
    edges: AgentEdge[]
  ): boolean {
    let changed = false;

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        continue;
      }

      let entry: Record<string, unknown>;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          continue;
        }
        entry = parsed as Record<string, unknown>;
      } catch {
        continue;
      }

      const rawAgent =
        entry.agentId ?? entry.agent ?? entry.target ?? entry.subagent ?? entry.name;
      const agentId = resolveKnownAgentId(rawAgent, agents);
      if (!agentId) {
        continue;
      }

      const rawStatus = String(
        entry.status ?? entry.event ?? entry.type ?? entry.state ?? ''
      )
        .trim()
        .toLowerCase();
      if (!rawStatus) {
        continue;
      }

      const rawMessage =
        typeof entry.message === 'string'
          ? entry.message
          : typeof entry.task === 'string'
            ? entry.task
            : undefined;
      const timestamp =
        typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp)
          ? entry.timestamp
          : Date.now();

      const isExplicitFeedback =
        FEEDBACK_RETRY_STATUSES.has(rawStatus) ||
        entry.edgeType === 'feedback' ||
        entry.loop === true ||
        (typeof entry.trigger === 'string' && entry.trigger.trim().length > 0);

      if (isExplicitFeedback || START_STATUSES.has(rawStatus)) {
        this._activeAgents.add(agentId);

        const supervisorId = resolveKnownAgentId(
          entry.supervisor ?? entry.parent ?? entry.from ?? entry.source,
          agents
        );

        if (isExplicitFeedback) {
          if (supervisorId) {
            this._activeAgents.add(supervisorId);
            const fbEdge = edges.find(
              (e) => e.kind === 'feedback' && e.source === supervisorId && e.target === agentId
            );
            if (fbEdge) {
              this._activeFeedbackEdges.add(fbEdge.id);
              this._activeEdges.add(fbEdge.id);
            }
          } else {
            for (const edge of edges) {
              if (edge.kind === 'feedback' && edge.target === agentId) {
                this._activeFeedbackEdges.add(edge.id);
                this._activeEdges.add(edge.id);
              }
            }
          }
        } else if (supervisorId) {
          const explicitEdgeId = `${supervisorId}->${agentId}`;
          const explicitFbEdge = edges.find(
            (e) => e.kind === 'feedback' && e.source === supervisorId && e.target === agentId
          );
          if (edges.some((e) => e.id === explicitEdgeId)) {
            this._activeEdges.add(explicitEdgeId);
          } else if (explicitFbEdge) {
            this._activeFeedbackEdges.add(explicitFbEdge.id);
            this._activeEdges.add(explicitFbEdge.id);
          }
        } else {
          for (const edge of edges) {
            if (edge.target === agentId && (!edge.kind || edge.kind === 'delegation')) {
              this._activeEdges.add(edge.id);
            }
          }
        }

        this._lastEvent = {
          agentId,
          status: 'start',
          ...(rawMessage ? { message: rawMessage } : {}),
          timestamp,
        };
        changed = true;
      } else if (COMPLETE_STATUSES.has(rawStatus) || ERROR_STATUSES.has(rawStatus)) {
        this._activeAgents.delete(agentId);
        for (const edgeId of Array.from(this._activeEdges)) {
          if (edgeId.endsWith(`->${agentId}`) || edgeId.endsWith(`~>${agentId}`)) {
            this._activeEdges.delete(edgeId);
          }
        }
        for (const fbId of Array.from(this._activeFeedbackEdges)) {
          if (fbId.endsWith(`~>${agentId}`) || fbId.startsWith(`${agentId}~>`)) {
            this._activeFeedbackEdges.delete(fbId);
          }
        }
        this._lastEvent = {
          agentId,
          status: ERROR_STATUSES.has(rawStatus) ? 'error' : 'complete',
          ...(rawMessage ? { message: rawMessage } : {}),
          timestamp,
        };
        changed = true;
      }
    }

    return changed;
  }
}

export class ExecutionPulseWatcher {
  private readonly _tracker = new ExecutionPulseTracker();
  private readonly _fileOffsets = new Map<string, number>();
  private _watcher: vscode.FileSystemWatcher | undefined;
  private _getAgentsAndEdges: () => { agents: AgentNode[]; edges: AgentEdge[] };
  private _onPulse: (state: ExecutionPulseState) => void;
  private _workspaceRoot: string | null = null;

  constructor(
    getAgentsAndEdges: () => { agents: AgentNode[]; edges: AgentEdge[] },
    onPulse: (state: ExecutionPulseState) => void
  ) {
    this._getAgentsAndEdges = getAgentsAndEdges;
    this._onPulse = onPulse;
  }

  public start(vscodeApi: typeof vscode, workspaceRoot: string | null): void {
    this.dispose();
    this._workspaceRoot = workspaceRoot;
    this._tracker.reset();
    this._fileOffsets.clear();

    if (!workspaceRoot) {
      return;
    }

    const pattern = new vscodeApi.RelativePattern(workspaceRoot, '.antigravity/logs/*.jsonl');
    this._watcher = vscodeApi.workspace.createFileSystemWatcher(pattern);

    this._watcher.onDidCreate((uri) => {
      void this._processFile(uri.fsPath, true);
    });
    this._watcher.onDidChange((uri) => {
      void this._processFile(uri.fsPath, false);
    });
    this._watcher.onDidDelete((uri) => {
      this._fileOffsets.delete(uri.fsPath);
      this._tracker.reset();
      this._onPulse(this._tracker.getState());
    });

    void this._scanExistingLogs();
  }

  public getState(): ExecutionPulseState {
    return this._tracker.getState();
  }

  private async _scanExistingLogs(): Promise<void> {
    if (!this._workspaceRoot) {
      return;
    }
    const logsDir = path.join(this._workspaceRoot, '.antigravity', 'logs');
    try {
      const entries = await fs.readdir(logsDir, { withFileTypes: true });
      const jsonlFiles = entries
        .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.jsonl'))
        .map((e) => path.join(logsDir, e.name));
      for (const filePath of jsonlFiles) {
        await this._processFile(filePath, true);
      }
    } catch {
      // .antigravity/logs may not exist yet
    }
  }

  private async _processFile(filePath: string, fromStartIfNew: boolean): Promise<void> {
    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile()) {
        return;
      }
      let prevOffset = this._fileOffsets.get(filePath);
      if (prevOffset === undefined) {
        prevOffset = fromStartIfNew ? 0 : Math.max(0, stat.size - 16384);
      } else if (stat.size < prevOffset) {
        // Log file rotated or truncated
        prevOffset = 0;
        this._tracker.reset();
      }

      if (stat.size <= prevOffset) {
        return;
      }

      const fh = await fs.open(filePath, 'r');
      try {
        const len = stat.size - prevOffset;
        const buf = Buffer.allocUnsafe(len);
        const { bytesRead } = await fh.read(buf, 0, len, prevOffset);
        this._fileOffsets.set(filePath, prevOffset + bytesRead);
        const text = buf.subarray(0, bytesRead).toString('utf8');
        const lines = text.split(/\r?\n/);
        const { agents, edges } = this._getAgentsAndEdges();
        const changed = this._tracker.applyLines(lines, agents, edges);
        if (changed) {
          this._onPulse(this._tracker.getState());
        }
      } finally {
        await fh.close();
      }
    } catch {
      // Ignore transient read/lock errors while writer is appending
    }
  }

  public dispose(): void {
    if (this._watcher) {
      this._watcher.dispose();
      this._watcher = undefined;
    }
  }
}
