import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type * as vscode from 'vscode';
import {
  AgentEdge,
  AgentNode,
  LiveTraceEdgeHighlight,
  LiveTraceEdgeType,
  LiveTraceEvent,
  LiveTraceNodeHighlight,
  LiveTraceSnapshot,
  LiveTraceStatus,
} from '../types';

const STATUS_ALIASES: Record<string, LiveTraceStatus> = {
  running: 'running',
  start: 'running',
  started: 'running',
  in_progress: 'running',
  active: 'running',
  invoked: 'running',
  invoke: 'running',
  dispatch: 'running',
  dispatched: 'running',
  delegating: 'running',
  agent_start: 'running',
  step_start: 'running',

  peer_sync: 'peer_sync',
  peersync: 'peer_sync',
  'peer-sync': 'peer_sync',
  sync: 'peer_sync',
  collaborating: 'peer_sync',
  collaborates_with: 'peer_sync',

  implementation_ready: 'implementation_ready',
  implementationready: 'implementation_ready',
  'implementation-ready': 'implementation_ready',
  ready_for_qa: 'implementation_ready',
  submit_qa: 'implementation_ready',

  test_fail: 'test_fail',
  testfail: 'test_fail',
  'test-fail': 'test_fail',
  fail: 'test_fail',
  failed: 'test_fail',
  error: 'test_fail',
  review_reject: 'test_fail',
  retry: 'test_fail',
  retrying: 'test_fail',

  verified: 'verified',
  pass: 'verified',
  passed: 'verified',
  approved: 'verified',

  completed: 'completed',
  complete: 'completed',
  done: 'completed',
  finish: 'completed',
  finished: 'completed',
  success: 'completed',
  succeeded: 'completed',
  stopped: 'completed',
  idle: 'completed',
  agent_complete: 'completed',
  step_complete: 'completed',
};

function normalizeSlug(raw: unknown): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/^(?:\.antigravity|\.agents|\.agent)\/agents\//i, '')
    .replace(/^agents\//i, '')
    .replace(/\.md$/i, '')
    .replace(/[\s_]+/g, '-');
}

export function resolveAgentSlug(rawCandidate: unknown, agents: AgentNode[]): AgentNode | null {
  if (typeof rawCandidate !== 'string') {
    return null;
  }
  const trimmed = rawCandidate.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }
  const slug = normalizeSlug(trimmed);

  // 1. Exact ID match
  const exactId = agents.find((a) => a.id.toLowerCase() === slug || a.id.toLowerCase() === trimmed);
  if (exactId) {
    return exactId;
  }

  // 2. Exact name match (or normalized slug of name)
  const exactName = agents.find(
    (a) => a.name.toLowerCase() === trimmed || normalizeSlug(a.name) === slug
  );
  if (exactName) {
    return exactName;
  }

  // 3. Substring/word-boundary match when a session log embeds a role title (e.g. "Web Backend Developer")
  if (slug.length >= 4) {
    const partial = agents.find((a) => {
      const aSlug = normalizeSlug(a.id);
      const nSlug = normalizeSlug(a.name);
      return (
        (aSlug.length >= 4 && (slug.includes(aSlug) || aSlug.includes(slug))) ||
        (nSlug.length >= 4 && (slug.includes(nSlug) || nSlug.includes(slug)))
      );
    });
    if (partial) {
      return partial;
    }
  }

  return null;
}

function normalizeEdgeType(raw: unknown, status: LiveTraceStatus): LiveTraceEdgeType | undefined {
  if (typeof raw === 'string') {
    const cleaned = raw.trim().toLowerCase();
    if (cleaned === 'delegates_to' || cleaned === 'delegation') {
      return 'delegates_to';
    }
    if (cleaned === 'collaborates_with' || cleaned === 'coworker' || cleaned === 'peer') {
      return 'collaborates_with';
    }
    if (cleaned === 'feedback_loops' || cleaned === 'feedback') {
      return 'feedback_loops';
    }
  }
  if (status === 'peer_sync') {
    return 'collaborates_with';
  }
  if (status === 'test_fail' || status === 'implementation_ready') {
    return 'feedback_loops';
  }
  if (status === 'running') {
    return 'delegates_to';
  }
  return undefined;
}

function findMatchingEdge(
  fromId: string | undefined,
  toId: string | undefined,
  edgeType: LiveTraceEdgeType | undefined,
  edges: AgentEdge[]
): AgentEdge | undefined {
  if (!fromId || !toId) {
    return undefined;
  }
  if (edgeType === 'collaborates_with') {
    return edges.find(
      (e) =>
        e.kind === 'coworker' &&
        ((e.source === fromId && e.target === toId) || (e.source === toId && e.target === fromId))
    );
  }
  if (edgeType === 'feedback_loops') {
    return (
      edges.find((e) => e.kind === 'feedback' && e.source === fromId && e.target === toId) ||
      edges.find((e) => e.kind === 'feedback' && e.source === toId && e.target === fromId)
    );
  }
  return (
    edges.find((e) => (!e.kind || e.kind === 'delegation') && e.source === fromId && e.target === toId) ||
    edges.find((e) => e.source === fromId && e.target === toId)
  );
}

/**
 * Parses a single JSONL line from `.antigravity/live-trace.jsonl`.
 */
export function parseLiveTraceLine(
  rawLine: string,
  agents: AgentNode[],
  edges: AgentEdge[]
): LiveTraceEvent | null {
  const trimmed = rawLine.trim();
  if (!trimmed) {
    return null;
  }

  let entry: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    entry = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const rawAgent = entry.agent ?? entry.agentId ?? entry.subagent ?? entry.name;
  const resolvedAgent = resolveAgentSlug(rawAgent, agents);
  if (!resolvedAgent) {
    return null;
  }

  const rawStatus = String(entry.status ?? entry.event ?? entry.state ?? '').trim().toLowerCase();
  const status = STATUS_ALIASES[rawStatus];
  if (!status) {
    return null;
  }

  const ts =
    typeof entry.ts === 'number' && Number.isFinite(entry.ts)
      ? entry.ts
      : typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp)
        ? entry.timestamp
        : Date.now();

  const runId = typeof entry.runId === 'string' && entry.runId.trim() ? entry.runId.trim() : undefined;
  const resolvedFrom = resolveAgentSlug(entry.from ?? entry.parent ?? entry.supervisor, agents);
  const resolvedTo = resolveAgentSlug(entry.to ?? entry.target, agents);

  const edgeType = normalizeEdgeType(entry.edgeType ?? entry.edge_type, status);

  // Infer from/to endpoints when omitted so incoming/outgoing wires animate automatically
  let fromId = resolvedFrom?.id;
  let toId = resolvedTo?.id;

  if (status === 'running') {
    fromId = fromId ?? resolvedAgent.supervisedBy ?? undefined;
    toId = toId ?? resolvedAgent.id;
  } else if (status === 'peer_sync') {
    fromId = fromId ?? resolvedAgent.id;
    if (!toId && resolvedAgent.collaboratesWith && resolvedAgent.collaboratesWith.length > 0) {
      toId = resolvedAgent.collaboratesWith[0];
    }
  } else if (status === 'test_fail' || status === 'implementation_ready') {
    fromId = fromId ?? resolvedAgent.id;
    if (!toId && resolvedAgent.feedbackLoops && resolvedAgent.feedbackLoops.length > 0) {
      toId = resolvedAgent.feedbackLoops[0].target;
    }
  }

  const matchedEdge = findMatchingEdge(fromId, toId, edgeType, edges);

  return {
    ts,
    ...(runId ? { runId } : {}),
    agent: resolvedAgent.id,
    agentName: resolvedAgent.name,
    ...(fromId ? { from: fromId } : {}),
    ...(toId ? { to: toId } : {}),
    ...(matchedEdge ? { edgeId: matchedEdge.id } : {}),
    ...(edgeType ? { edgeType } : {}),
    status,
    source: 'live-trace',
  };
}

/**
 * Secondary fallback parser for Antigravity IDE local session / subagent JSONL logs.
 * Maps spawned subagent slugs/roles/names to `running` / `completed` events.
 */
export function parseSessionLogLine(
  rawLine: string,
  agents: AgentNode[],
  edges: AgentEdge[]
): LiveTraceEvent | null {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed[0] !== '{') {
    return null;
  }

  let entry: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    entry = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  // Look for explicit agent/subagent invocation fields or tool_calls containing invoke_subagent
  const candidateStrings: string[] = [];
  for (const key of ['agent', 'agentId', 'subagent', 'role', 'name', 'typeName', 'TypeName', 'Role']) {
    if (typeof entry[key] === 'string') {
      candidateStrings.push(entry[key] as string);
    }
  }

  let inferredStatus: LiveTraceStatus | null = null;

  // Check tool_calls array (Antigravity transcript.jsonl format)
  if (Array.isArray(entry.tool_calls)) {
    for (const tc of entry.tool_calls as Array<Record<string, unknown>>) {
      const toolName = String(tc?.name ?? '').toLowerCase();
      if (toolName.includes('subagent') || toolName.includes('swarm') || toolName.includes('agent')) {
        const args = (tc.args && typeof tc.args === 'object' ? tc.args : {}) as Record<string, unknown>;
        for (const k of ['Role', 'role', 'TypeName', 'typeName', 'name', 'agent']) {
          if (typeof args[k] === 'string') {
            candidateStrings.push(args[k] as string);
          }
        }
        inferredStatus = 'running';
      }
    }
  }

  let resolvedAgent: AgentNode | null = null;
  for (const cand of candidateStrings) {
    resolvedAgent = resolveAgentSlug(cand, agents);
    if (resolvedAgent) {
      break;
    }
  }
  if (!resolvedAgent) {
    return null;
  }

  const rawStatus = String(entry.status ?? entry.state ?? entry.event ?? '').trim().toLowerCase();
  const status: LiveTraceStatus =
    STATUS_ALIASES[rawStatus] ??
    (inferredStatus ?? (rawStatus === 'done' || rawStatus === 'completed' ? 'completed' : 'running'));

  const ts =
    typeof entry.ts === 'number' && Number.isFinite(entry.ts)
      ? entry.ts
      : typeof entry.created_at === 'string' && Number.isFinite(Date.parse(entry.created_at))
        ? Date.parse(entry.created_at)
        : Date.now();

  const fromId = resolvedAgent.supervisedBy ?? undefined;
  const edgeType: LiveTraceEdgeType | undefined = status === 'running' ? 'delegates_to' : undefined;
  const matchedEdge = findMatchingEdge(fromId, resolvedAgent.id, edgeType, edges);

  return {
    ts,
    agent: resolvedAgent.id,
    agentName: resolvedAgent.name,
    ...(fromId ? { from: fromId } : {}),
    to: resolvedAgent.id,
    ...(matchedEdge ? { edgeId: matchedEdge.id } : {}),
    ...(edgeType ? { edgeType } : {}),
    status,
    source: 'session-log',
  };
}

/**
 * Pure state machine mapping live trace events into Cytoscape node/edge highlights and step badges.
 */
export class LiveTraceStateMachine {
  private _stepCounter = 0;
  private _steps: LiveTraceEvent[] = [];
  private _nodeStates: Record<string, LiveTraceNodeHighlight> = {};
  private _activeEdges: Record<string, LiveTraceEdgeHighlight> = {};
  private _lastEventTs: number | null = null;
  private _seenKeys = new Set<string>();

  public reset(): void {
    this._stepCounter = 0;
    this._steps = [];
    this._nodeStates = {};
    this._activeEdges = {};
    this._lastEventTs = null;
    this._seenKeys.clear();
  }

  public getSnapshot(): LiveTraceSnapshot {
    return {
      steps: this._steps.map((s) => ({ ...s })),
      nodeStates: Object.fromEntries(
        Object.entries(this._nodeStates).map(([k, v]) => [k, { ...v }])
      ),
      activeEdges: Object.fromEntries(
        Object.entries(this._activeEdges).map(([k, v]) => [k, { ...v }])
      ),
      lastEventTs: this._lastEventTs,
    };
  }

  public applyEvent(rawEvent: LiveTraceEvent): LiveTraceEvent | null {
    const dedupKey = `${rawEvent.ts}|${rawEvent.runId || ''}|${rawEvent.agent}|${rawEvent.status}|${rawEvent.from || ''}|${rawEvent.to || ''}`;
    if (this._seenKeys.has(dedupKey)) {
      return null;
    }
    this._seenKeys.add(dedupKey);

    this._stepCounter++;
    const stepNum = this._stepCounter;
    const event: LiveTraceEvent = { ...rawEvent, step: stepNum };

    this._steps.push(event);
    this._lastEventTs = event.ts;

    this._nodeStates[event.agent] = {
      agentId: event.agent,
      status: event.status,
      step: stepNum,
      updatedAt: event.ts,
      settled: false,
    };

    if (event.status === 'verified' || event.status === 'completed') {
      // Clear active outgoing/incoming edges involving this agent while preserving its numbered step badge
      for (const key of Object.keys(this._activeEdges)) {
        const edge = this._activeEdges[key];
        if (edge.from === event.agent || edge.to === event.agent) {
          delete this._activeEdges[key];
        }
      }
    } else if (event.from && event.to && event.from !== event.to) {
      const edgeType: LiveTraceEdgeType =
        event.edgeType ??
        (event.status === 'peer_sync'
          ? 'collaborates_with'
          : event.status === 'test_fail' || event.status === 'implementation_ready'
            ? 'feedback_loops'
            : 'delegates_to');
      const edgeKey = event.edgeId || `${event.from}->${event.to}:${edgeType}`;
      this._activeEdges[edgeKey] = {
        key: edgeKey,
        ...(event.edgeId ? { edgeId: event.edgeId } : {}),
        from: event.from,
        to: event.to,
        edgeType,
        status: event.status,
        updatedAt: event.ts,
      };
    }

    return event;
  }

  public applyJsonlChunk(
    chunk: string,
    agents: AgentNode[],
    edges: AgentEdge[],
    source: 'live-trace' | 'session-log' = 'live-trace'
  ): LiveTraceEvent[] {
    const emitted: LiveTraceEvent[] = [];
    const lines = chunk.split(/\r?\n/);
    for (const line of lines) {
      const parsed =
        source === 'live-trace'
          ? parseLiveTraceLine(line, agents, edges)
          : parseSessionLogLine(line, agents, edges);
      if (!parsed) {
        continue;
      }
      const applied = this.applyEvent(parsed);
      if (applied) {
        emitted.push(applied);
      }
    }
    return emitted;
  }
}

export interface IncrementalReadResult {
  chunk: string;
  truncated: boolean;
  bytesRead: number;
}

/**
 * Tracks per-file byte offsets so appended JSONL lines are read incrementally
 * without re-reading the entire file, and detects truncation/clearing cleanly.
 */
export class IncrementalJsonlReader {
  private readonly _offsets = new Map<string, number>();

  public resetFile(filePath: string): void {
    this._offsets.delete(filePath);
  }

  public resetAll(): void {
    this._offsets.clear();
  }

  public getOffset(filePath: string): number {
    return this._offsets.get(filePath) ?? 0;
  }

  public async seedAtEnd(filePath: string): Promise<void> {
    try {
      const stat = await fs.stat(filePath);
      if (stat.isFile()) {
        this._offsets.set(filePath, stat.size);
      }
    } catch {
      // Ignore missing files
    }
  }

  public async readAppended(filePath: string): Promise<IncrementalReadResult> {
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch {
      const hadOffset = this._offsets.has(filePath);
      this._offsets.delete(filePath);
      return { chunk: '', truncated: hadOffset, bytesRead: 0 };
    }

    if (!stat.isFile()) {
      return { chunk: '', truncated: false, bytesRead: 0 };
    }

    let prevOffset = this._offsets.get(filePath) ?? 0;
    let truncated = false;

    if (stat.size < prevOffset) {
      truncated = true;
      prevOffset = 0;
    } else if (stat.size === 0 && prevOffset > 0) {
      truncated = true;
      prevOffset = 0;
    }

    if (stat.size <= prevOffset) {
      this._offsets.set(filePath, stat.size);
      return { chunk: '', truncated, bytesRead: 0 };
    }

    const len = stat.size - prevOffset;
    const fh = await fs.open(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, prevOffset);
      this._offsets.set(filePath, prevOffset + bytesRead);
      return {
        chunk: buf.subarray(0, bytesRead).toString('utf8'),
        truncated,
        bytesRead,
      };
    } finally {
      await fh.close();
    }
  }
}

export class LiveTraceWatcher {
  private readonly _stateMachine = new LiveTraceStateMachine();
  private readonly _primaryReader = new IncrementalJsonlReader();
  private readonly _sessionReader = new IncrementalJsonlReader();
  private _primaryWatcher: vscode.FileSystemWatcher | undefined;
  private _sessionPollTimer: ReturnType<typeof setInterval> | undefined;
  private _workspaceRoot: string | null = null;
  private _lastPrimaryEventAt = 0;

  private readonly _getAgentsAndEdges: () => { agents: AgentNode[]; edges: AgentEdge[] };
  private readonly _onEvent: (event: LiveTraceEvent) => void;
  private readonly _onClear: () => void;

  constructor(
    getAgentsAndEdges: () => { agents: AgentNode[]; edges: AgentEdge[] },
    onEvent: (event: LiveTraceEvent) => void,
    onClear: () => void
  ) {
    this._getAgentsAndEdges = getAgentsAndEdges;
    this._onEvent = onEvent;
    this._onClear = onClear;
  }

  public start(vscodeApi: typeof vscode, workspaceRoot: string | null): void {
    this.dispose();
    this._workspaceRoot = workspaceRoot;
    this._stateMachine.reset();
    this._primaryReader.resetAll();
    this._sessionReader.resetAll();
    this._lastPrimaryEventAt = 0;

    if (!workspaceRoot) {
      return;
    }

    // Primary Watcher: **/.antigravity/live-trace.jsonl
    const pattern = new vscodeApi.RelativePattern(workspaceRoot, '**/.antigravity/live-trace.jsonl');
    this._primaryWatcher = vscodeApi.workspace.createFileSystemWatcher(pattern);

    this._primaryWatcher.onDidCreate((uri) => {
      void this._handlePrimaryFile(uri.fsPath);
    });
    this._primaryWatcher.onDidChange((uri) => {
      void this._handlePrimaryFile(uri.fsPath);
    });
    this._primaryWatcher.onDidDelete((uri) => {
      this._primaryReader.resetFile(uri.fsPath);
      this._stateMachine.reset();
      this._onClear();
    });

    // Initial scan of workspace .antigravity/live-trace.jsonl if it already exists
    const defaultTracePath = path.join(workspaceRoot, '.antigravity', 'live-trace.jsonl');
    void this._handlePrimaryFile(defaultTracePath);

    // Secondary Fallback Watcher: Antigravity local session/subagent logs
    void this._seedSessionLogs();
    this._sessionPollTimer = setInterval(() => {
      void this._pollSessionLogs();
    }, 2500);
  }

  public getSnapshot(): LiveTraceSnapshot {
    return this._stateMachine.getSnapshot();
  }

  public async clearTrace(): Promise<void> {
    if (this._workspaceRoot) {
      const tracePath = path.join(this._workspaceRoot, '.antigravity', 'live-trace.jsonl');
      try {
        const stat = await fs.stat(tracePath);
        if (stat.isFile()) {
          await fs.writeFile(tracePath, '', 'utf8');
        }
      } catch {
        // File does not exist — nothing to truncate
      }
      this._primaryReader.resetFile(tracePath);
    }
    this._stateMachine.reset();
    this._onClear();
  }

  private async _handlePrimaryFile(filePath: string): Promise<void> {
    try {
      const { chunk, truncated } = await this._primaryReader.readAppended(filePath);
      if (truncated) {
        this._stateMachine.reset();
        this._onClear();
      }
      if (!chunk) {
        return;
      }
      const { agents, edges } = this._getAgentsAndEdges();
      const events = this._stateMachine.applyJsonlChunk(chunk, agents, edges, 'live-trace');
      if (events.length > 0) {
        this._lastPrimaryEventAt = Date.now();
        for (const ev of events) {
          this._onEvent(ev);
        }
      }
    } catch {
      // Ignore transient read/lock errors while an agent is appending
    }
  }

  private async _findRecentSessionLogFiles(): Promise<string[]> {
    const home = os.homedir();
    const appData = process.env.APPDATA || '';
    const candidateRoots = [
      path.join(home, '.antigravity'),
      path.join(home, '.gemini', 'antigravity', 'brain'),
      ...(appData ? [path.join(appData, 'Antigravity')] : []),
    ];

    const found: Array<{ filePath: string; mtimeMs: number }> = [];

    for (const root of candidateRoots) {
      try {
        const entries = await fs.readdir(root, { withFileTypes: true });
        for (const entry of entries) {
          const full = path.join(root, entry.name);
          if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) {
            const st = await fs.stat(full).catch(() => null);
            if (st) {
              found.push({ filePath: full, mtimeMs: st.mtimeMs });
            }
          } else if (entry.isDirectory()) {
            // Check <dir>/.system_generated/logs/transcript.jsonl or <dir>/logs/*.jsonl
            for (const sub of [
              path.join(full, '.system_generated', 'logs', 'transcript.jsonl'),
              path.join(full, 'logs', 'live-trace.jsonl'),
            ]) {
              const st = await fs.stat(sub).catch(() => null);
              if (st && st.isFile()) {
                found.push({ filePath: sub, mtimeMs: st.mtimeMs });
              }
            }
          }
        }
      } catch {
        // Directory may not exist on this machine
      }
    }

    // Only tail the 2 most recently modified session logs to keep overhead near zero
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return found.slice(0, 2).map((f) => f.filePath);
  }

  private async _seedSessionLogs(): Promise<void> {
    const files = await this._findRecentSessionLogFiles();
    for (const f of files) {
      await this._sessionReader.seedAtEnd(f);
    }
  }

  private async _pollSessionLogs(): Promise<void> {
    // Only use fallback session logs when primary live-trace.jsonl hasn't emitted recently
    if (Date.now() - this._lastPrimaryEventAt < 10000) {
      return;
    }
    const files = await this._findRecentSessionLogFiles();
    const { agents, edges } = this._getAgentsAndEdges();
    if (agents.length === 0) {
      return;
    }
    for (const filePath of files) {
      try {
        // If newly discovered log file, seed at end on first sight if it's older than 5s
        if (this._sessionReader.getOffset(filePath) === 0) {
          const st = await fs.stat(filePath).catch(() => null);
          if (st && Date.now() - st.mtimeMs > 5000) {
            await this._sessionReader.seedAtEnd(filePath);
            continue;
          }
        }
        const { chunk } = await this._sessionReader.readAppended(filePath);
        if (!chunk) {
          continue;
        }
        const events = this._stateMachine.applyJsonlChunk(chunk, agents, edges, 'session-log');
        for (const ev of events) {
          this._onEvent(ev);
        }
      } catch {
        // Ignore transient read errors
      }
    }
  }

  public dispose(): void {
    if (this._primaryWatcher) {
      this._primaryWatcher.dispose();
      this._primaryWatcher = undefined;
    }
    if (this._sessionPollTimer) {
      clearInterval(this._sessionPollTimer);
      this._sessionPollTimer = undefined;
    }
  }
}
