export type AgentRole = 'orchestrator' | 'worker' | 'auditor';
export type LayoutDirection = 'TB' | 'LR';

export const MODEL_PRESETS = [
  'auto',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'deepseek-v4.1-flash',
  'claude-sonnet',
] as const;

export const THINKING_LEVELS = [
  'auto',
  'low',
  'medium',
  'high',
  'xhigh',
] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export type GroupFrameColor = 'slate-blue' | 'emerald' | 'amber' | 'purple' | 'rose';

export interface GroupFrameBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface StudioGroupFrame {
  id: string;
  title: string;
  color: GroupFrameColor;
  bounds: GroupFrameBounds;
}

export interface StudioNodePosition {
  x: number;
  y: number;
}

export interface StudioLayout {
  version: number;
  groups: StudioGroupFrame[];
  nodePositions: Record<string, StudioNodePosition>;
}

export type TokenTier = 'green' | 'amber' | 'red';

export interface TokenEstimate {
  totalTokens: number;
  promptTokens: number;
  skillsTokens: number;
  mcpTokens: number;
  tier: TokenTier;
}

export interface SkillInfo {
  id: string;              // Slug or normalized relative identifier (e.g., "frontend-ui")
  name: string;            // Display title (e.g., "frontend-ui / SKILL.md")
  relativePath: string;    // Workspace-relative path or ~/... for global computer skills
  absolutePath: string;    // Full filesystem path
  category: string;        // E.g., "UI/UX", "Styling", "State", "Security", "General"
  description: string;     // Single-line snippet
  exists: boolean;         // false if referenced by an agent but missing on disk
  scope?: 'workspace' | 'global';
  charCount?: number;      // Exact file character count when read from disk
  tokenEstimate?: number;  // Exact token weight (~chars/4) when read from disk
}

export interface McpServerInfo {
  id: string;              // Key from mcpServers object (e.g., "figma")
  sourcePath: string;      // POSIX workspace-relative path or ~/... for global Antigravity config
  command?: string;        // Optional command or url summary
  transport: 'stdio' | 'sse' | 'http' | 'unknown';
  disabled?: boolean;      // true if server entry has disabled: true
  scope?: 'workspace' | 'global';
}

export type EdgeKind = 'delegation' | 'coworker' | 'feedback';
export type MaxRetriesBehavior = 'escalate_to_supervisor' | 'halt';

export interface FeedbackLoopEdge {
  target: string;
  trigger: string;
  action?: string;
  maxRetries?: number;
  onMaxRetries?: MaxRetriesBehavior;
  isUnboundedLoop?: boolean;
}

export interface AgentNode {
  id: string;              // Filename stem (e.g., "frontend-shell")
  name: string;            // Display name (e.g., "Frontend Shell Agent")
  role: AgentRole;
  description?: string;    // Concise summary of what this agent does
  model?: string;          // Assigned LLM model or "auto"
  thinkingLevel?: ThinkingLevel; // Model thinking/reasoning level (auto | low | medium | high | xhigh)
  relativePath: string;    // E.g., ".antigravity/agents/frontend-shell.md"
  absolutePath: string;
  supervisedBy: string | null;
  delegatesTo: string[];
  delegationConditions?: Record<string, string>;
  collaboratesWith?: string[];
  feedbackLoops?: FeedbackLoopEdge[];
  hasUnboundedLoop?: boolean;
  skills: SkillInfo[];
  missingSkillsCount: number;
  mcpServers: string[];
  subagentCount: number;   // Resolved outgoing children count
  tokenEstimate?: TokenEstimate;
  isOrphan?: boolean;      // True when a worker/auditor has 0 incoming and 0 outgoing edges
  rawContent: string;      // Exact file contents for the inline .md editor
}

export interface AgentEdge {
  id: string;              // `${source}->${target}` | `${source}<->${target}` | `${source}~>${target}`
  source: string;          // Supervisor / Peer A / Source agent id
  target: string;          // Subordinate / Peer B / Target agent id
  kind?: EdgeKind;         // Omitted or 'delegation' for hierarchy, 'coworker', 'feedback'
  condition?: string;      // Optional conditional/fallback routing label
  trigger?: string;        // Feedback loop trigger condition
  action?: string;         // Feedback loop handoff instruction
  maxRetries?: number;     // Feedback loop max retry iterations
  onMaxRetries?: MaxRetriesBehavior;
  isUnboundedLoop?: boolean;
}

export interface WorkspaceRule {
  id: string;
  section: string;
  text: string;
  keywords: string[];
}

export interface McpHealthStatus {
  serverId: string;
  status: 'healthy' | 'unhealthy' | 'disabled' | 'unknown';
  summary: string;
  details?: string;
}

export interface ExecutionPulseEvent {
  agentId: string;
  status: 'start' | 'complete' | 'error';
  message?: string;
  timestamp: number;
}

export interface ExecutionPulseState {
  activeAgents: string[];
  activeEdges: string[];
  activeFeedbackEdges?: string[];
  lastEvent?: ExecutionPulseEvent;
}

export type LiveTraceEdgeType = 'delegates_to' | 'collaborates_with' | 'feedback_loops';

export type LiveTraceStatus =
  | 'running'
  | 'peer_sync'
  | 'implementation_ready'
  | 'test_fail'
  | 'verified'
  | 'completed';

export interface LiveTraceEvent {
  ts: number;
  runId?: string;
  agent: string;
  agentName?: string;
  from?: string;
  to?: string;
  edgeId?: string;
  edgeType?: LiveTraceEdgeType;
  status: LiveTraceStatus;
  step?: number;
  source?: 'live-trace' | 'session-log';
}

export interface LiveTraceNodeHighlight {
  agentId: string;
  status: LiveTraceStatus;
  step: number;
  updatedAt: number;
  settled?: boolean;
}

export interface LiveTraceEdgeHighlight {
  key: string;
  edgeId?: string;
  from: string;
  to: string;
  edgeType: LiveTraceEdgeType;
  status: LiveTraceStatus;
  updatedAt: number;
}

export interface LiveTraceSnapshot {
  steps: LiveTraceEvent[];
  nodeStates: Record<string, LiveTraceNodeHighlight>;
  activeEdges: Record<string, LiveTraceEdgeHighlight>;
  lastEventTs: number | null;
}

export interface AvailableModelInfo {
  id: string;
  name: string;
  vendor?: string;
  family?: string;
  supportsThinking?: boolean;
  thinkingLevels?: Array<'auto' | 'low' | 'medium' | 'high' | 'xhigh'>;
  source: 'ide-lm' | 'config' | 'preset';
}

export interface SimulationStep {
  step: number;
  agentId: string;
  agentName: string;
  role: AgentRole;
  score: number;
  reason: string;
  edgeId?: string;
  edgeKind?: EdgeKind;
  condition?: string;
  isRetryStep?: boolean;
  isPassStep?: boolean;
}

export interface PromptSimulationResult {
  prompt: string;
  steps: SimulationStep[];
  summary: string;
  simulatedFailure?: boolean;
  infoNote?: string;
}

export type StarterTemplateId =
  | 'maker-checker'
  | 'departmental-swarm'
  | 'fullstack-team';

export interface GuardrailMatrixRow {
  agentId: string;
  agentName: string;
  role: AgentRole;
  rulesAlignment: {
    status: 'aligned' | 'partial' | 'override' | 'no-rules';
    alignedCount: number;
    overriddenCount: number;
    totalRules: number;
    label: string;
  };
  fileWriteScope: 'read-only' | 'scoped' | 'broad';
  destructiveMcpAccess: {
    hasDestructive: boolean;
    servers: string[];
    label: string;
  };
  auditorGate: {
    gated: boolean;
    gateAgents: string[];
    label: string;
  };
  hasSecurityGap: boolean;
  gapReason?: string;
}

export interface WorkspaceSnapshot {
  workspaceName: string;
  workspaceRoot: string;
  hasConfig: boolean;      // true if any agents, skills, mcpConfig, or rules.md exist
  rulesPath: string | null;
  hasLiveTraceRule?: boolean;
  hasModelRoutingRule?: boolean;
  hasTeamShortcutSkill?: boolean;
  liveViewerEnabled?: boolean;
  availableModels?: AvailableModelInfo[];
  workspaceRules?: WorkspaceRule[];
  guardrailsMatrix?: GuardrailMatrixRow[];
  ruleAlignments?: Record<string, Record<string, 'referenced' | 'overridden' | 'neutral'>>;
  agentsDir: string;       // Preferred/detected agents directory relative path (default ".antigravity/agents")
  skillsDir: string;       // Preferred/detected skills directory relative path (default ".agents/skills")
  agents: AgentNode[];
  edges: AgentEdge[];
  allSkills: SkillInfo[];
  globalSkills: SkillInfo[];
  allMcpServers: McpServerInfo[];
  globalMcpServers: McpServerInfo[];
  layout?: StudioLayout;
  defaultLayout: LayoutDirection;
  lastUpdated: number;
}

export interface RecommendedSkillSuggestion {
  relativePath: string;
  name: string;
  reason: string;
}

export interface NormalizedDelegationTarget {
  target: string;
  condition?: string;
}

export interface NormalizedAgentSpec {
  id: string;
  name: string;
  role: AgentRole;
  model: string;
  supervisedBy: string | null;
  delegatesTo: NormalizedDelegationTarget[];
  collaboratesWith: string[];
  feedbackLoops: FeedbackLoopEdge[];
  skills: string[];
  mcpServers: string[];
  bodyMarkdown: string;
}

export interface ExistingAgentRelationUpdate {
  agentId: string;
  addDelegatesTo: string[];
  addCollaboratesWith: string[];
}

export interface NormalizedGenerationPlan {
  groupName: string;
  agents: NormalizedAgentSpec[];
  existingAgentUpdates: ExistingAgentRelationUpdate[];
  strippedCycleEdges: Array<{ source: string; target: string }>;
}

export interface PersistGeneratedTeamResult {
  createdAgentIds: string[];
  createdPaths: string[];
  updatedExistingIds: string[];
  layoutWritten: boolean;
  groupFrame?: StudioGroupFrame;
  relationshipCount: number;
}

export interface UndoStatePayload {
  canUndo: boolean;
  count: number;
  nextLabel?: string;
}

export type RefineCategory = 'STRUCTURAL' | 'RELATIONSHIP' | 'SKILLS & TOKENS' | 'ROLES' | 'PROMPT';

export interface CategorizedChangeNote {
  category: RefineCategory;
  message: string;
}

export interface SkillCompressionProposal {
  id: string;
  agentId: string;
  sourceRelativePath: string;
  targetWorkspacePath: string;
  beforeTokens: number;
  afterTokens: number;
  compressedContent: string;
  reason: string;
}

export interface TeamRefineAgentProposal {
  id: string;
  name: string;
  role: AgentRole;
  model: string;
  supervisedBy: string | null;
  delegatesTo: NormalizedDelegationTarget[];
  collaboratesWith: string[];
  feedbackLoops: FeedbackLoopEdge[];
  skills: string[];
  mcpServers: string[];
  body: string;
  proposedContent: string;
  currentContent: string;
  changeNotes: string[];
  categorizedNotes?: CategorizedChangeNote[];
  beforeTokens?: number;
  afterTokens?: number;
  beforeTier?: TokenTier;
  afterTier?: TokenTier;
  skillCompressions?: SkillCompressionProposal[];
  addedEdgesCount: number;
  removedEdgesCount: number;
  addedSkillsCount: number;
  removedSkillsCount: number;
  addedMcpsCount: number;
  removedMcpsCount: number;
  hasChanges: boolean;
}

export interface TeamRefinePlan {
  status?: 'ok' | 'ai_error';
  aiError?: string;
  scopeLabel: string;
  scopeAgentIds?: string[];
  detectedStack?: string[];
  architectureSummary: string;
  structuralChanges: string[];
  agents: TeamRefineAgentProposal[];
  skillCompressions?: SkillCompressionProposal[];
  source: 'vscode-lm' | 'agy-gemini' | 'fallback' | 'error';
  fallbackReason?: string;
}

export type SkillComparisonAction = 'replace' | 'keep_both' | 'add' | 'keep' | 'remove';

export interface SkillComparisonItemRef {
  relativePath: string;
  absolutePath: string;
  id: string;
  name: string;
  scope: 'workspace' | 'global';
  category: string;
  description: string;
  tokenEstimate: number;
  relevanceScore: number;
}

export interface SkillComparisonEntry {
  id: string;
  action: SkillComparisonAction;
  verdictLabel: string;
  currentSkill?: SkillComparisonItemRef;
  candidateSkill?: SkillComparisonItemRef;
  reason: string;
  recommendedByDefault: boolean;
}

export interface SkillOptimizationPlan {
  agentId: string;
  agentName: string;
  totalSkillsScanned: number;
  summary: string;
  comparisons: SkillComparisonEntry[];
  recommendedSkillPaths: string[];
  source: 'vscode-lm' | 'agy-gemini' | 'fallback';
  fallbackReason?: string;
}

export type ExtensionToWebviewMessage =
  | { type: 'snapshot'; payload: WorkspaceSnapshot; selectedAgentId?: string | null }
  | { type: 'undoState'; payload: UndoStatePayload }
  | { type: 'toast'; level: 'info' | 'warning' | 'error'; message: string }
  | { type: 'setLayout'; direction: LayoutDirection }
  | { type: 'aiGenerating'; active: boolean; clearDraft?: boolean }
  | { type: 'aiGeneratingRules'; active: boolean }
  | { type: 'aiRefining'; active: boolean; agentId?: string }
  | {
      type: 'pendingRefinement';
      payload: {
        agentId: string;
        proposedContent: string;
        source: string;
        aiFailed?: boolean;
        diagnosticError?: string;
        needsUpdate?: boolean;
        assessment?: string;
        recommendedSkills?: RecommendedSkillSuggestion[];
        teamworkNotes?: string[];
      };
    }
  | { type: 'teamRefining'; active: boolean }
  | { type: 'teamRefinePlan'; payload: TeamRefinePlan }
  | { type: 'optimizingSkills'; active: boolean; agentId?: string }
  | { type: 'skillOptimizationPlan'; payload: SkillOptimizationPlan }
  | { type: 'mcpHealthResults'; results: Record<string, McpHealthStatus> }
  | { type: 'executionPulse'; payload: ExecutionPulseState }
  | { type: 'live-trace-event'; event: LiveTraceEvent }
  | { type: 'live-trace-clear' }
  | { type: 'simulationResult'; payload: PromptSimulationResult }
  | { type: 'fitView' };

export type WebviewToExtensionMessage =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'undo' }
  | { type: 'openRules' }
  | { type: 'openSettings' }
  | { type: 'openFile'; absolutePath: string }
  | { type: 'createAgent'; payload: { id: string; name: string; role: AgentRole; parentId: string | null } }
  | { type: 'deleteAgent'; payload: { agentId: string } }
  | { type: 'generateAgentWithAi'; payload: { prompt: string; parentId?: string | null } }
  | { type: 'generateRulesWithAi'; payload: { prompt: string } }
  | { type: 'refineAgentWithAi'; payload: { agentId: string; useOfflineFallback?: boolean } }
  | { type: 'applyRefinement'; payload: { agentId: string; proposedContent: string } }
  | {
      type: 'refineTeamWithAi';
      payload?: {
        groupId?: string | null;
        scopeLabel?: string;
        agentIds?: string[];
        useOfflineFallback?: boolean;
      };
    }
  | { type: 'viewTeamRefineDiff'; payload: { agentId: string; proposedContent: string } }
  | {
      type: 'applyTeamRefinement';
      payload: {
        agents: Array<{ id: string; proposedContent: string }>;
        skillCompressions?: SkillCompressionProposal[];
      };
    }
  | { type: 'optimizeAgentSkills'; payload: { agentId: string } }
  | { type: 'applyOptimizedSkills'; payload: { agentId: string; skillRelativePaths: string[] } }
  | { type: 'applyStarterTemplate'; templateId: StarterTemplateId }
  | { type: 'importAgentsFolder' }
  | { type: 'simulatePrompt'; prompt: string; simulateTestFailure?: boolean }
  | { type: 'setSupervisor'; payload: { agentId: string; supervisorId: string | null } }
  | { type: 'addDelegation'; payload: { sourceId: string; targetId: string; condition?: string } }
  | { type: 'removeDelegation'; payload: { sourceId: string; targetId: string } }
  | { type: 'addCoWorker'; payload: { sourceId: string; targetId: string } }
  | { type: 'removeCoWorker'; payload: { sourceId: string; targetId: string } }
  | {
      type: 'upsertFeedbackLoop';
      payload: { sourceId: string; loop: FeedbackLoopEdge; originalTargetId?: string };
    }
  | { type: 'removeFeedbackLoop'; payload: { sourceId: string; targetId: string; trigger?: string } }
  | { type: 'setEdgeCondition'; payload: { sourceId: string; targetId: string; condition: string | null } }
  | { type: 'setAgentModel'; payload: { agentId: string; model: string } }
  | { type: 'setAgentRole'; payload: { agentId: string; role: AgentRole } }
  | { type: 'renameAgent'; payload: { agentId: string; newName: string } }
  | { type: 'setAgentThinkingLevel'; payload: { agentId: string; thinkingLevel: string } }
  | { type: 'setAgentModelAndThinking'; payload: { agentId: string; model: string; thinkingLevel: string } }
  | { type: 'assignSkill'; payload: { agentId: string; skillRelativePath: string } }
  | { type: 'cloneSkillToWorkspace'; payload: { agentId: string; skillRelativePath: string } }
  | { type: 'createAndAssignSkill'; payload: { agentId: string; slug: string; category?: string; description?: string } }
  | { type: 'createMissingSkill'; payload: { agentId: string; skillRelativePath: string } }
  | { type: 'fixAllMissingSkills' }
  | { type: 'removeSkill'; payload: { agentId: string; skillRelativePath: string } }
  | { type: 'toggleMcp'; payload: { agentId: string; serverId: string; enabled: boolean } }
  | { type: 'testMcps' }
  | { type: 'saveAgentCode'; payload: { agentId: string; rawContent: string } }
  | { type: 'saveLayout'; payload: StudioLayout }
  | { type: 'exportTopology'; payload: { format: 'png' | 'svg' | 'mermaid'; data: string } }
  | { type: 'copyToClipboard'; text: string }
  | { type: 'setDefaultLayout'; direction: LayoutDirection }
  | { type: 'clearLiveTrace' }
  | { type: 'enableLiveTraceRule' }
  | { type: 'enableModelRoutingRule' }
  | { type: 'installTeamShortcutSkill' }
  | { type: 'setLiveViewerEnabled'; payload: { enabled: boolean } };
