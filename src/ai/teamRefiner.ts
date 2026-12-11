import * as fs from 'fs/promises';
import * as path from 'path';
import * as yaml from 'js-yaml';
import {
  AgentEdge,
  AgentNode,
  AgentRole,
  CategorizedChangeNote,
  FeedbackLoopEdge,
  MaxRetriesBehavior,
  MODEL_PRESETS,
  NormalizedDelegationTarget,
  RefineCategory,
  SkillCompressionProposal,
  SkillInfo,
  TeamRefineAgentProposal,
  TeamRefinePlan,
  WorkspaceSnapshot,
} from '../types';
import {
  calculateTokenEstimate,
  classifyTokenTier,
  wouldCreateCycle,
} from '../graph/topologyBuilder';
import { extractFrontmatter, normalizePosixPath, scanWorkspace } from '../parser/workspaceScanner';
import {
  buildSeededFrontmatterUpdate,
  findAgentOrThrow,
  readDelegationListField,
  readStringListField,
  serializeDelegationEntries,
  WriterOptions,
} from '../parser/agentWriter';
import {
  detectSkillStackMismatch,
  detectWorkspaceStack,
  formatStackSummaryList,
  isContextModeEligible,
  WorkspaceStackProfile,
} from '../parser/stackDetector';
import { extractBalancedJsonObject, tryAgyCli, tryVsCodeLmDetailed } from './agentGenerator';

const VALID_ROLES = new Set<AgentRole>(['orchestrator', 'worker', 'auditor']);

const HEAVY_EXECUTION_MCP_PATTERNS = [
  'filesystem',
  'terminal',
  'shell',
  'bash',
  'docker',
  'postgres',
  'supabase',
  'mysql',
  'sqlite',
  'playwright',
  'puppeteer',
  'chrome-devtools',
];

const CODE_REVISION_ACTIONS = new Set([
  'revise_and_resubmit',
  'fix_and_resubmit',
  'fix_code',
  'implement_fix',
  'patch_and_resubmit',
]);

const BLOATED_SKILL_TOKEN_THRESHOLD = 2500;
const DEFAULT_MAX_SKILLS = 2;

function nonEmptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function clampRetries(value: unknown, fallback = 3): number {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) {
    return fallback;
  }
  return Math.max(1, Math.min(10, Math.round(num)));
}

export function estimateSkillTokens(skill: SkillInfo): number {
  if (typeof skill.tokenEstimate === 'number' && skill.tokenEstimate > 0) {
    return skill.tokenEstimate;
  }
  if (typeof skill.charCount === 'number' && skill.charCount > 0) {
    return Math.ceil(skill.charCount / 4);
  }
  const snippetLen = (skill.description || '').length + (skill.name || '').length;
  return Math.max(250, Math.round(snippetLen * 1.5) + 350);
}

export function buildSkillCatalog(snapshot: WorkspaceSnapshot): {
  entries: Array<{
    relativePath: string;
    name: string;
    category: string;
    scope: 'workspace' | 'global';
    description: string;
    estimatedTokens: number;
  }>;
  byNormalizedPath: Map<string, SkillInfo>;
  byId: Map<string, SkillInfo[]>;
} {
  const byNormalizedPath = new Map<string, SkillInfo>();
  const byId = new Map<string, SkillInfo[]>();
  const entries: Array<{
    relativePath: string;
    name: string;
    category: string;
    scope: 'workspace' | 'global';
    description: string;
    estimatedTokens: number;
  }> = [];

  for (const skill of [...(snapshot.allSkills || []), ...(snapshot.globalSkills || [])]) {
    if (skill.exists === false) {
      continue;
    }
    const norm = normalizePosixPath(skill.relativePath);
    if (!byNormalizedPath.has(norm)) {
      byNormalizedPath.set(norm, skill);
      entries.push({
        relativePath: skill.relativePath,
        name: skill.name,
        category: skill.category,
        scope: skill.scope || 'workspace',
        description: skill.description,
        estimatedTokens: estimateSkillTokens(skill),
      });
    }
    const idKey = skill.id.trim().toLowerCase();
    const list = byId.get(idKey) || [];
    if (!list.some((item) => item.relativePath === skill.relativePath)) {
      list.push(skill);
      byId.set(idKey, list);
    }
  }

  return { entries, byNormalizedPath, byId };
}

export function buildMcpCatalog(snapshot: WorkspaceSnapshot): {
  entries: Array<{ id: string; transport: string; scope: 'workspace' | 'global'; disabled: boolean }>;
  byLowerId: Map<string, string>;
} {
  const byLowerId = new Map<string, string>();
  const entries: Array<{ id: string; transport: string; scope: 'workspace' | 'global'; disabled: boolean }> = [];

  for (const mcp of [...(snapshot.allMcpServers || []), ...(snapshot.globalMcpServers || [])]) {
    const lower = mcp.id.trim().toLowerCase();
    if (!byLowerId.has(lower)) {
      byLowerId.set(lower, mcp.id);
      entries.push({
        id: mcp.id,
        transport: mcp.transport || 'unknown',
        scope: mcp.scope || 'workspace',
        disabled: Boolean(mcp.disabled),
      });
    }
  }

  return { entries, byLowerId };
}

export function sanitizeRefinedSkills(
  rawSkills: unknown,
  agent: Pick<AgentNode, 'id' | 'name' | 'role' | 'rawContent'> & { mcpServers?: string[] },
  snapshot: WorkspaceSnapshot,
  maxSkills = DEFAULT_MAX_SKILLS,
  stackProfile?: WorkspaceStackProfile
): string[] {
  const catalog = buildSkillCatalog(snapshot);
  const bodyOnly = extractFrontmatter(agent.rawContent || '').body;
  const candidateTokens = Array.from(
    new Set(
      `${agent.id} ${agent.name} ${agent.role} ${bodyOnly}`
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 3 && t !== 'skill' && t !== 'skills' && t !== 'agent' && t !== 'agents')
    )
  );

  const contextModeAllowed = isContextModeEligible({
    id: agent.id,
    name: agent.name,
    role: agent.role,
    mcpServers: agent.mcpServers || [],
    rawContent: agent.rawContent,
  });

  const rawList = Array.isArray(rawSkills) ? rawSkills : [];
  const validSkills: SkillInfo[] = [];
  const seen = new Set<string>();

  for (const item of rawList) {
    if (typeof item !== 'string' || !item.trim()) {
      continue;
    }
    const norm = normalizePosixPath(item.trim());
    let matched = catalog.byNormalizedPath.get(norm);
    if (!matched) {
      const byId = catalog.byId.get(norm.toLowerCase());
      if (byId && byId.length === 1) {
        matched = byId[0];
      }
    }
    if (!matched) {
      continue;
    }
    // Enforce workspace stack match
    if (stackProfile && detectSkillStackMismatch(matched, stackProfile).mismatched) {
      continue;
    }
    // Enforce context-mode opt-in rule
    if (/context[-_]?mode/i.test(`${matched.id} ${matched.relativePath}`) && !contextModeAllowed) {
      continue;
    }
    if (!seen.has(matched.relativePath)) {
      seen.add(matched.relativePath);
      validSkills.push(matched);
    }
  }

  if (validSkills.length <= maxSkills) {
    return validSkills.map((s) => s.relativePath);
  }

  // Budget-aware scoring: keep top maxSkills most relevant and leanest for this agent's domain
  const scored = validSkills.map((skill, index) => {
    const hay = `${skill.id} ${skill.name} ${skill.category} ${skill.description}`.toLowerCase();
    let score = skill.scope === 'workspace' ? 3 : 0;
    for (const tok of candidateTokens) {
      if (hay.includes(tok)) {
        score += skill.id.toLowerCase().includes(tok) ? 4 : 2;
      }
    }
    // Mild penalty for massively bloated skills (>2,500 tok) when competing against lean ones
    if (estimateSkillTokens(skill) > BLOATED_SKILL_TOKEN_THRESHOLD) {
      score -= 2;
    }
    return { skill, score, index };
  });

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, maxSkills).map((s) => s.skill.relativePath);
}

export function sanitizeRefinedMcps(
  rawMcps: unknown,
  role: AgentRole,
  snapshot: WorkspaceSnapshot,
  agent?: Pick<AgentNode, 'id' | 'name' | 'role' | 'mcpServers' | 'rawContent'>
): string[] {
  const catalog = buildMcpCatalog(snapshot);
  const rawList = Array.isArray(rawMcps) ? rawMcps : [];
  const resolved: string[] = [];
  const seen = new Set<string>();

  const contextModeAllowed = agent
    ? isContextModeEligible(agent)
    : role !== 'orchestrator';

  for (const item of rawList) {
    if (typeof item !== 'string' || !item.trim()) {
      continue;
    }
    const matchedId = catalog.byLowerId.get(item.trim().toLowerCase());
    if (!matchedId || seen.has(matchedId)) {
      continue;
    }
    if (/context[-_]?mode/i.test(matchedId) && !contextModeAllowed) {
      continue;
    }
    seen.add(matchedId);
    resolved.push(matchedId);
  }

  if (role === 'orchestrator' && resolved.length > 1) {
    const light = resolved.filter(
      (id) => !HEAVY_EXECUTION_MCP_PATTERNS.some((pat) => id.toLowerCase().includes(pat))
    );
    return light.length > 0 ? light : resolved.slice(0, 1);
  }

  return resolved;
}

export function deduplicateCoWorkersAgainstFeedback(
  collaboratesWith: string[],
  feedbackLoops: FeedbackLoopEdge[]
): string[] {
  const feedbackTargets = new Set(feedbackLoops.map((lp) => lp.target));
  return collaboratesWith.filter((peerId) => !feedbackTargets.has(peerId));
}

/**
 * Returns strict ancestor IDs ABOVE an agent's direct supervisor.
 * E.g. if dev -> lead -> manager, direct supervisor is `lead`, strict ancestors above boss is `{ manager }`.
 */
export function getStrictBossAncestors(
  agentId: string,
  supervisorMap: Map<string, string | null>
): Set<string> {
  const directSup = supervisorMap.get(agentId) ?? null;
  const strictAncestors = new Set<string>();
  if (!directSup) {
    return strictAncestors;
  }
  const visited = new Set<string>([agentId, directSup]);
  let cursor = supervisorMap.get(directSup) ?? null;
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    strictAncestors.add(cursor);
    cursor = supervisorMap.get(cursor) ?? null;
  }
  return strictAncestors;
}

/**
 * Strips boss-bypass `collaborates_with` edges targeting a manager strictly above `supervised_by`.
 */
export function stripBossBypassCoWorkers(
  agentId: string,
  collaboratesWith: string[],
  supervisorMap: Map<string, string | null>
): { cleaned: string[]; removedBosses: string[] } {
  const strictAncestors = getStrictBossAncestors(agentId, supervisorMap);
  if (strictAncestors.size === 0) {
    return { cleaned: collaboratesWith, removedBosses: [] };
  }
  const cleaned: string[] = [];
  const removedBosses: string[] = [];
  for (const peerId of collaboratesWith) {
    if (strictAncestors.has(peerId)) {
      removedBosses.push(peerId);
    } else {
      cleaned.push(peerId);
    }
  }
  return { cleaned, removedBosses };
}

/**
 * Multi-Tier QA Awareness: returns true if `agentId` ALREADY has ANY verification path
 * to ANY auditor (direct outgoing feedback loop to an auditor, incoming feedback loop from
 * an auditor, or direct supervisor is an auditor).
 */
export function hasAuditorVerificationPath(
  agentId: string,
  allAgents: Array<Pick<AgentNode, 'id' | 'role' | 'supervisedBy' | 'feedbackLoops'>>
): boolean {
  const byId = new Map(allAgents.map((a) => [a.id, a]));
  const self = byId.get(agentId);
  if (!self) {
    return false;
  }

  // 1. Outgoing feedback loop to any auditor (e.g. worker -> web-qa-tester / mobile-qa-tester)
  for (const lp of self.feedbackLoops || []) {
    const target = byId.get(lp.target);
    if (target && target.role === 'auditor') {
      return true;
    }
  }

  // 2. Incoming feedback loop from any auditor targeting this worker (e.g. web-qa-tester -> web-frontend)
  for (const other of allAgents) {
    if (other.role !== 'auditor' || other.id === agentId) {
      continue;
    }
    if ((other.feedbackLoops || []).some((lp) => lp.target === agentId)) {
      return true;
    }
  }

  // 3. Direct supervisor is an auditor
  if (self.supervisedBy) {
    const sup = byId.get(self.supervisedBy);
    if (sup && sup.role === 'auditor') {
      return true;
    }
  }

  return false;
}

export function sanitizeFeedbackLoopsList(
  rawLoops: unknown,
  selfId: string,
  validAgentIds: Set<string>,
  selfRole: AgentRole,
  roleById?: Map<string, AgentRole>
): FeedbackLoopEdge[] {
  if (!Array.isArray(rawLoops)) {
    return [];
  }

  const loops: FeedbackLoopEdge[] = [];
  const seenPairs = new Set<string>();
  const defaultAction =
    selfRole === 'auditor' ? 'route_fix_and_reverify' : 'revise_and_resubmit';

  for (const item of rawLoops) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const rawTarget = nonEmptyString(rec.target ?? rec.to).toLowerCase();
    if (!rawTarget || rawTarget === selfId || !validAgentIds.has(rawTarget)) {
      continue;
    }
    const trigger = nonEmptyString(rec.trigger) || 'on: test_fail';
    const pairKey = `${rawTarget}::${trigger.toLowerCase()}`;
    if (seenPairs.has(pairKey)) {
      continue;
    }
    seenPairs.add(pairKey);

    let action = nonEmptyString(rec.action) || defaultAction;
    const targetRole = roleById?.get(rawTarget);
    // No Auditor-to-Auditor code-revision loops: auditors do not write code.
    if (selfRole === 'auditor' && targetRole === 'auditor' && CODE_REVISION_ACTIONS.has(action.toLowerCase())) {
      action = 'route_fix_and_reverify';
    }

    const maxRetries = clampRetries(rec.max_retries ?? rec.maxRetries, 3);
    const onMaxRaw = nonEmptyString(rec.on_max_retries ?? rec.onMaxRetries).toLowerCase();
    const onMaxRetries: MaxRetriesBehavior =
      onMaxRaw === 'halt' ? 'halt' : 'escalate_to_supervisor';

    loops.push({
      target: rawTarget,
      trigger,
      action,
      maxRetries,
      onMaxRetries,
    });
  }

  return loops;
}

/**
 * Compresses a bloated Computer SKILL.md (>2,500 tok) into a lean ~300-600 tok
 * architectural rules checklist suitable for cloning into workspace skills.
 */
export function buildCompressedSkillMarkdown(
  skill: SkillInfo,
  fullRawContent: string
): string {
  const { data, body } = extractFrontmatter(fullRawContent);
  const lines = body.split(/\r?\n/);
  const keptLines: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('```')) {
      continue;
    }
    if (/^#{1,3}\s+/.test(line)) {
      keptLines.push(line);
    } else if (/^[-*+]\s+/.test(line) && line.length <= 160) {
      keptLines.push(line);
    } else if (/^\d+\.\s+/.test(line) && line.length <= 160) {
      keptLines.push(line);
    }
    if (keptLines.join('\n').length >= 1650) {
      break;
    }
  }

  const checklistBody =
    keptLines.length >= 4
      ? keptLines.join('\n')
      : [
          `# ${skill.name || skill.id} (Lean Workspace Rules)`,
          '',
          `## Core Architectural Rules`,
          `- ${skill.description || 'Follow scoped architectural guidelines cleanly.'}`,
          `- Apply only patterns verified in workspace manifests and existing codebase conventions.`,
          `- Keep outputs concise, testable, and aligned with \`.antigravity/rules.md\`.`,
        ].join('\n');

  const fm = {
    name: typeof data.name === 'string' && data.name.trim() ? data.name.trim() : skill.name || skill.id,
    category: skill.category || 'General',
    description: (skill.description || `Lean rules checklist distilled from ${skill.id}`).slice(0, 120),
    compressed_from: skill.relativePath,
  };
  const yamlText = yaml.dump(fm, { lineWidth: 120, noRefs: true }).trim();
  return `---\n${yamlText}\n---\n\n${checklistBody.trim()}\n`;
}

export async function buildSkillCompressionProposalsForAgent(
  agent: AgentNode,
  workspaceSkillsDir = '.antigravity/skills'
): Promise<SkillCompressionProposal[]> {
  const proposals: SkillCompressionProposal[] = [];
  const normSkillsDir = normalizePosixPath(workspaceSkillsDir || '.antigravity/skills').replace(/\/+$/, '');

  for (const skill of agent.skills || []) {
    if (!skill.exists || skill.scope !== 'global') {
      continue;
    }
    let fullText = '';
    try {
      fullText = await fs.readFile(skill.absolutePath, 'utf8');
    } catch {
      continue;
    }
    const beforeTokens = Math.ceil(fullText.length / 4);
    if (beforeTokens <= BLOATED_SKILL_TOKEN_THRESHOLD) {
      continue;
    }

    const compressedContent = buildCompressedSkillMarkdown(skill, fullText);
    const afterTokens = Math.ceil(compressedContent.length / 4);
    const slug = skill.id.replace(/[^a-zA-Z0-9_-]+/g, '-').toLowerCase() || 'skill';
    const targetWorkspacePath = `${normSkillsDir}/${slug}/SKILL.md`;

    proposals.push({
      id: `compress:${agent.id}:${slug}`,
      agentId: agent.id,
      sourceRelativePath: skill.relativePath,
      targetWorkspacePath,
      beforeTokens,
      afterTokens,
      compressedContent,
      reason: `Computer skill "${skill.id}" is bloated (~${(beforeTokens / 1000).toFixed(1)}k tok). Clone to ${targetWorkspacePath} and compress to ~${afterTokens} tok rules checklist.`,
    });
  }

  return proposals;
}

export function categorizeNote(message: string): RefineCategory {
  const lower = message.toLowerCase();
  if (/(role|designer|orchestrator.*supervis|inversion|mismatch.*role)/i.test(lower)) {
    return 'ROLES';
  }
  if (/(skill|token|bloat|compress|stack mismatch|mcp|budget|context-mode)/i.test(lower)) {
    return 'SKILLS & TOKENS';
  }
  if (/(boss-bypass|duplicate co-worker|peer|collaborat|feedback|auditor|loop|contract)/i.test(lower)) {
    return 'RELATIONSHIP';
  }
  if (/(prompt|scope & non-overlap|markdown|instructions|section)/i.test(lower)) {
    return 'PROMPT';
  }
  return 'STRUCTURAL';
}

export function serializeRefinedAgentMarkdown(
  spec: {
    id: string;
    name: string;
    role: AgentRole;
    model: string;
    thinkingLevel?: string;
    supervisedBy: string | null;
    delegatesTo: NormalizedDelegationTarget[];
    collaboratesWith: string[];
    feedbackLoops: FeedbackLoopEdge[];
    skills: string[];
    mcpServers: string[];
    body: string;
  },
  existingRawContent?: string
): string {
  const existingData = existingRawContent ? extractFrontmatter(existingRawContent).data : {};
  const fm: Record<string, unknown> = { ...existingData };

  fm.name = spec.name;
  fm.role = spec.role;
  fm.model = spec.model || 'auto';
  if (spec.thinkingLevel && spec.thinkingLevel !== 'auto') {
    fm.thinking_level = spec.thinkingLevel;
  }
  fm.supervised_by = spec.supervisedBy ?? null;
  fm.delegates_to = spec.delegatesTo.map((d) =>
    d.condition ? { target: d.target, condition: d.condition } : d.target
  );

  delete fm.delegatesTo;
  delete fm.supervisedBy;
  delete fm.collaboratesWith;
  delete fm.feedbackLoops;
  delete fm.mcpServers;

  if (spec.collaboratesWith.length > 0) {
    fm.collaborates_with = [...spec.collaboratesWith];
  } else {
    delete fm.collaborates_with;
  }

  if (spec.feedbackLoops.length > 0) {
    fm.feedback_loops = spec.feedbackLoops.map((lp) => ({
      target: lp.target,
      trigger: lp.trigger,
      ...(lp.action ? { action: lp.action } : {}),
      max_retries: clampRetries(lp.maxRetries, 3),
      on_max_retries: lp.onMaxRetries || 'escalate_to_supervisor',
    }));
  } else {
    delete fm.feedback_loops;
  }

  fm.skills = [...spec.skills];
  fm.mcp_servers = [...spec.mcpServers];

  const yamlText = yaml.dump(fm, { lineWidth: 120, noRefs: true }).trim();
  const cleanBody = (spec.body || `# ${spec.name}`).trim();
  return `---\n${yamlText}\n---\n\n${cleanBody}\n`;
}

export function sanitizeProposedAgentMarkdown(
  proposedRaw: string,
  targetAgent: AgentNode,
  snapshot: WorkspaceSnapshot,
  stackProfile?: WorkspaceStackProfile
): string {
  const { data, body } = extractFrontmatter(proposedRaw);
  const validAgentIds = new Set(snapshot.agents.map((a) => a.id));
  const roleById = new Map(snapshot.agents.map((a) => [a.id, a.role]));
  const supervisorMap = new Map(snapshot.agents.map((a) => [a.id, a.supervisedBy]));

  const name = nonEmptyString(data.name) || targetAgent.name;
  const rawRole = nonEmptyString(data.role).toLowerCase() as AgentRole;
  const role: AgentRole = VALID_ROLES.has(rawRole) ? rawRole : targetAgent.role;
  const rawModel = nonEmptyString(data.model) || targetAgent.model || 'auto';
  const model =
    rawModel === 'auto' ||
    (MODEL_PRESETS as readonly string[]).includes(rawModel) ||
    /^[a-z0-9._-]+$/i.test(rawModel)
      ? rawModel
      : 'auto';

  let supervisedBy: string | null = null;
  const rawSup = data.supervised_by ?? data.supervisedBy;
  if (typeof rawSup === 'string' && rawSup.trim()) {
    const cleanSup = rawSup.trim().toLowerCase();
    if (cleanSup !== targetAgent.id && validAgentIds.has(cleanSup)) {
      supervisedBy = cleanSup;
    }
  } else if (rawSup === undefined) {
    supervisedBy = targetAgent.supervisedBy;
  }
  supervisorMap.set(targetAgent.id, supervisedBy);

  const rawDelegates = data.delegates_to ?? data.delegatesTo;
  const delegatesTo: NormalizedDelegationTarget[] = [];
  const seenDel = new Set<string>();
  const baseEdgesWithoutSelf: AgentEdge[] = (snapshot.edges || []).filter(
    (e) => (!e.kind || e.kind === 'delegation') && e.source !== targetAgent.id
  );
  const dynamicEdges = [...baseEdgesWithoutSelf];

  if (Array.isArray(rawDelegates)) {
    for (const item of rawDelegates) {
      let target = '';
      let condition: string | undefined;
      if (typeof item === 'string') {
        target = item.trim().toLowerCase();
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        target = nonEmptyString(obj.target ?? obj.id).toLowerCase();
        condition = nonEmptyString(obj.condition) || undefined;
      }
      if (!target || target === targetAgent.id || !validAgentIds.has(target) || seenDel.has(target)) {
        continue;
      }
      if (wouldCreateCycle(dynamicEdges, targetAgent.id, target).hasCycle) {
        continue;
      }
      seenDel.add(target);
      delegatesTo.push(condition ? { target, condition } : { target });
      dynamicEdges.push({
        id: `${targetAgent.id}->${target}`,
        source: targetAgent.id,
        target,
        kind: 'delegation',
      });
    }
  } else if (rawDelegates === undefined) {
    for (const childId of targetAgent.delegatesTo || []) {
      const cond = targetAgent.delegationConditions?.[childId];
      delegatesTo.push(cond ? { target: childId, condition: cond } : { target: childId });
    }
  }

  if (supervisedBy && delegatesTo.some((d) => d.target === supervisedBy)) {
    supervisedBy = null;
    supervisorMap.set(targetAgent.id, null);
  }

  const feedbackLoops = sanitizeFeedbackLoopsList(
    data.feedback_loops ?? data.feedbackLoops ?? targetAgent.feedbackLoops ?? [],
    targetAgent.id,
    validAgentIds,
    role,
    roleById
  );

  const rawPeers = data.collaborates_with ?? data.collaboratesWith ?? targetAgent.collaboratesWith ?? [];
  const rawPeerList: string[] = Array.isArray(rawPeers)
    ? Array.from(
        new Set(
          rawPeers
            .filter((p): p is string => typeof p === 'string')
            .map((p) => p.trim().toLowerCase())
            .filter((p) => p && p !== targetAgent.id && validAgentIds.has(p))
        )
      )
    : [];
  const dedupedPeers = deduplicateCoWorkersAgainstFeedback(rawPeerList, feedbackLoops);
  const { cleaned: collaboratesWith } = stripBossBypassCoWorkers(targetAgent.id, dedupedPeers, supervisorMap);

  const rawMcpsInput =
    data.mcp_servers !== undefined || data.mcpServers !== undefined
      ? data.mcp_servers ?? data.mcpServers
      : targetAgent.mcpServers;
  const mcpServers = sanitizeRefinedMcps(rawMcpsInput, role, snapshot, {
    id: targetAgent.id,
    name,
    role,
    mcpServers: Array.isArray(rawMcpsInput) ? rawMcpsInput.filter((m): m is string => typeof m === 'string') : [],
    rawContent: body,
  });

  const rawSkillsInput =
    data.skills !== undefined
      ? data.skills
      : (targetAgent.skills || []).map((s) => s.relativePath);
  const skills = sanitizeRefinedSkills(
    rawSkillsInput,
    { id: targetAgent.id, name, role, rawContent: body, mcpServers },
    snapshot,
    DEFAULT_MAX_SKILLS,
    stackProfile
  );

  const fallbackBody = extractFrontmatter(targetAgent.rawContent).body || `# ${name}`;
  return serializeRefinedAgentMarkdown(
    {
      id: targetAgent.id,
      name,
      role,
      model,
      thinkingLevel: targetAgent.thinkingLevel,
      supervisedBy,
      delegatesTo,
      collaboratesWith,
      feedbackLoops,
      skills,
      mcpServers,
      body: body.trim() || fallbackBody,
    },
    targetAgent.rawContent
  );
}

/**
 * Applies a single-agent refinement AND performs non-destructive bidirectional frontmatter sync
 * on any neighbor agents whose `delegates_to`, `supervised_by`, or `collaborates_with` links changed.
 */
export async function applySingleRefinementWithSync(
  workspaceRoot: string,
  agentId: string,
  proposedContent: string,
  options?: WriterOptions
): Promise<{ updatedNeighbors: string[] }> {
  const snapshotBefore = await scanWorkspace(workspaceRoot, options);
  const stackProfile = await detectWorkspaceStack(workspaceRoot);
  const { agent, parsedSelf } = await findAgentOrThrow(workspaceRoot, agentId, options);
  const sanitizedContent = sanitizeProposedAgentMarkdown(proposedContent, agent, snapshotBefore, stackProfile);
  await fs.writeFile(parsedSelf.absolutePath, sanitizedContent, 'utf8');

  const { data } = extractFrontmatter(sanitizedContent);
  const newSup =
    typeof data.supervised_by === 'string' && data.supervised_by.trim()
      ? data.supervised_by.trim().toLowerCase()
      : null;
  const newDelegates = Array.isArray(data.delegates_to)
    ? data.delegates_to
        .map((d) =>
          typeof d === 'string'
            ? d.trim().toLowerCase()
            : d && typeof d === 'object'
            ? nonEmptyString((d as Record<string, unknown>).target).toLowerCase()
            : ''
        )
        .filter(Boolean)
    : [];
  const newPeers = Array.isArray(data.collaborates_with)
    ? data.collaborates_with
        .filter((p): p is string => typeof p === 'string')
        .map((p) => p.trim().toLowerCase())
        .filter(Boolean)
    : [];

  const updatedNeighbors = new Set<string>();

  for (const neighbor of snapshotBefore.agents) {
    if (neighbor.id === agent.id) {
      continue;
    }

    const shouldDelegateToTarget = newSup === neighbor.id;
    const currentlyDelegatesToTarget = neighbor.delegatesTo.includes(agent.id);
    const needsDelegateUpdate =
      (shouldDelegateToTarget && !currentlyDelegatesToTarget) ||
      (!shouldDelegateToTarget && agent.supervisedBy === neighbor.id && currentlyDelegatesToTarget);

    const shouldBeSupervisedByTarget = newDelegates.includes(neighbor.id);
    const currentlySupervisedByTarget = neighbor.supervisedBy === agent.id;
    const needsSupUpdate =
      (shouldBeSupervisedByTarget && !currentlySupervisedByTarget) ||
      (!shouldBeSupervisedByTarget && agent.delegatesTo.includes(neighbor.id) && currentlySupervisedByTarget);

    const shouldCollaborateWithTarget = newPeers.includes(neighbor.id);
    const currentlyCollaboratesWithTarget = (neighbor.collaboratesWith || []).includes(agent.id);
    const neighborHasFeedbackToTarget = (neighbor.feedbackLoops || []).some((f) => f.target === agent.id);
    const needsPeerUpdate =
      (shouldCollaborateWithTarget && !currentlyCollaboratesWithTarget && !neighborHasFeedbackToTarget) ||
      (!shouldCollaborateWithTarget && (agent.collaboratesWith || []).includes(neighbor.id) && currentlyCollaboratesWithTarget);

    if (!needsDelegateUpdate && !needsSupUpdate && !needsPeerUpdate) {
      continue;
    }

    const { parsedSelf: neighborParsed } = await findAgentOrThrow(
      workspaceRoot,
      neighbor.id,
      options
    );
    const updatedNeighbor = buildSeededFrontmatterUpdate(
      neighborParsed.rawContent,
      neighborParsed,
      (nData: Record<string, unknown>) => {
        if (needsDelegateUpdate) {
          const { keyToWrite, entries } = readDelegationListField(
            nData,
            neighborParsed.delegatesTo,
            neighborParsed.delegationConditions
          );
          const next = shouldDelegateToTarget
            ? entries.some((e: { targetId: string }) => e.targetId === agent.id)
              ? entries
              : [...entries, { raw: agent.id, targetId: agent.id }]
            : entries.filter((e: { targetId: string }) => e.targetId !== agent.id);
          nData[keyToWrite] = serializeDelegationEntries(next);
        }

        if (needsSupUpdate) {
          const supKey =
            nData.supervisedBy !== undefined && nData.supervised_by === undefined
              ? 'supervisedBy'
              : 'supervised_by';
          nData[supKey] = shouldBeSupervisedByTarget ? agent.id : null;
        }

        if (needsPeerUpdate) {
          const { keyToWrite, values } = readStringListField(
            nData,
            'collaborates_with',
            'collaboratesWith',
            neighborParsed.collaboratesWith ?? []
          );
          const clean = values.map((v: string) => v.trim().toLowerCase()).filter(Boolean);
          const nextPeers = shouldCollaborateWithTarget
            ? clean.includes(agent.id)
              ? clean
              : [...clean, agent.id]
            : clean.filter((p: string) => p !== agent.id);
          if (nextPeers.length > 0) {
            nData[keyToWrite] = nextPeers;
          } else {
            delete nData.collaborates_with;
            delete nData.collaboratesWith;
          }
        }
      }
    );

    if (updatedNeighbor !== neighborParsed.rawContent) {
      await fs.writeFile(neighborParsed.absolutePath, updatedNeighbor, 'utf8');
      updatedNeighbors.add(neighbor.id);
    }
  }

  return { updatedNeighbors: Array.from(updatedNeighbors) };
}

/**
 * Selects a compact, stack-compatible shortlist of candidate skills for the team prompt
 * (avoiding dumping 1,800+ raw Computer skills into the prompt).
 */
function buildCompactTeamSkillCandidates(
  targetAgents: AgentNode[],
  snapshot: WorkspaceSnapshot,
  stackProfile?: WorkspaceStackProfile
): Array<{
  relativePath: string;
  name: string;
  category: string;
  scope: 'workspace' | 'global';
  estimatedTokens: number;
  description: string;
}> {
  const attachedPaths = new Set<string>();
  const teamTokens = new Set<string>();
  for (const a of targetAgents) {
    for (const s of a.skills || []) {
      attachedPaths.add(normalizePosixPath(s.relativePath));
    }
    const toks = `${a.id} ${a.name} ${a.role} ${extractFrontmatter(a.rawContent).body.slice(0, 400)}`
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3);
    for (const t of toks) {
      teamTokens.add(t);
    }
  }

  const allSkills = [...(snapshot.allSkills || []), ...(snapshot.globalSkills || [])].filter(
    (s) => s.exists !== false
  );
  const seen = new Set<string>();
  const deduped: SkillInfo[] = [];
  for (const s of allSkills) {
    const norm = normalizePosixPath(s.relativePath);
    if (!seen.has(norm)) {
      seen.add(norm);
      deduped.push(s);
    }
  }

  // Always include workspace skills (up to 25) + top 20 stack-compatible Computer skills
  const workspaceSkills = deduped
    .filter((s) => s.scope !== 'global' && (!stackProfile || !detectSkillStackMismatch(s, stackProfile).mismatched))
    .slice(0, 25);

  const globalCandidates = deduped
    .filter(
      (s) =>
        s.scope === 'global' &&
        !attachedPaths.has(normalizePosixPath(s.relativePath)) &&
        (!stackProfile || !detectSkillStackMismatch(s, stackProfile).mismatched)
    )
    .map((s) => {
      const hay = `${s.id} ${s.name} ${s.category} ${s.description}`.toLowerCase();
      let score = 0;
      for (const tok of teamTokens) {
        if (hay.includes(tok)) {
          score += s.id.toLowerCase().includes(tok) ? 4 : 1;
        }
      }
      return { s, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.s.id.localeCompare(b.s.id))
    .slice(0, 20)
    .map((x) => x.s);

  return [...workspaceSkills, ...globalCandidates].map((s) => ({
    relativePath: s.relativePath,
    name: s.name,
    category: s.category,
    scope: s.scope || 'workspace',
    estimatedTokens: estimateSkillTokens(s),
    description: s.description.slice(0, 100),
  }));
}

export function buildTeamRefinementPrompt(
  snapshot: WorkspaceSnapshot,
  rulesContent?: string,
  options?: { scopeLabel?: string; scopeAgentIds?: string[]; stackProfile?: WorkspaceStackProfile }
): string {
  const scopeSet =
    options?.scopeAgentIds && options.scopeAgentIds.length > 0
      ? new Set(options.scopeAgentIds.map((id) => id.trim().toLowerCase()))
      : null;

  const targetAgents = scopeSet
    ? snapshot.agents.filter((a) => scopeSet.has(a.id))
    : snapshot.agents;
  const externalAgents = scopeSet
    ? snapshot.agents.filter((a) => !scopeSet.has(a.id))
    : [];

  const stackProfile = options?.stackProfile;
  const compactSkillCatalog = buildCompactTeamSkillCandidates(targetAgents, snapshot, stackProfile);
  const mcpCatalog = buildMcpCatalog(snapshot).entries;

  const agentPayloads = targetAgents.map((a) => {
    const targetMaxTokens = a.role === 'orchestrator' ? 2500 : 4000;
    const totalTokens = a.tokenEstimate?.totalTokens ?? 0;
    const attachedSkills = (a.skills || []).map((s) => {
      const tokens = estimateSkillTokens(s);
      const mismatch = stackProfile ? detectSkillStackMismatch(s, stackProfile) : { mismatched: false };
      return {
        relativePath: s.relativePath,
        scope: s.scope || 'workspace',
        tokens,
        bloated: s.scope === 'global' && tokens > BLOATED_SKILL_TOKEN_THRESHOLD,
        ...(mismatch.mismatched ? { stackMismatch: mismatch.reason } : {}),
      };
    });

    return {
      id: a.id,
      name: a.name,
      role: a.role,
      model: a.model || 'auto',
      thinking_level: a.thinkingLevel || 'auto',
      tokenBreakdown: {
        totalTokens,
        promptTokens: a.tokenEstimate?.promptTokens ?? 0,
        skillsTokens: a.tokenEstimate?.skillsTokens ?? 0,
        mcpTokens: a.tokenEstimate?.mcpTokens ?? 0,
        tier: a.tokenEstimate?.tier ?? 'green',
        targetMaxTokens,
        over8k: totalTokens > 8000,
        over12k: totalTokens > 12000,
      },
      supervised_by: a.supervisedBy,
      delegates_to: a.delegatesTo.map((d) =>
        a.delegationConditions?.[d]
          ? { target: d, condition: a.delegationConditions[d] }
          : d
      ),
      collaborates_with: a.collaboratesWith || [],
      feedback_loops: a.feedbackLoops || [],
      attachedSkills,
      mcp_servers: a.mcpServers,
      body: extractFrontmatter(a.rawContent).body.slice(0, 1200),
    };
  });

  return [
    'You are a Principal Antigravity Multi-Agent Architect auditing and refining a team topology.',
    `Scope: ${options?.scopeLabel || 'Entire Workspace Topology'} (${targetAgents.length} agents in scope).`,
    '',
    'Apply ALL of these STRICT architecture rules:',
    '1. 7 CANONICAL RELATIONSHIP TYPES: Wire agents using the exact semantics of all 7 supported relationship types:',
    '   - Hierarchy Delegation (`delegates_to` / `supervised_by`, optional `{ "target", "condition" }`): top-down DAG authority.',
    '   - Peer Co-Worker Sync (`collaborates_with`): symmetric bidirectional contract/schema alignment between peers.',
    '   - Pipeline Stage Handoff (`feedback_loops` with `trigger`: `code_context_ready`, `requirements_ready`, `decision_ready`, `plan_ready`): forward assembly-line artifact handoffs.',
    '   - Submit Work to QA (`feedback_loops` with `trigger`: `implementation_ready`): worker submitting completed work to an `auditor`.',
    '   - QA Sign-Off / Delivery (`feedback_loops` with `trigger`: `audit_passed`): auditor signaling verification passed to trigger release/docs/orchestrator.',
    '   - Bounded Fix Loop (`feedback_loops` with `trigger`: `test_fail` or `review_reject`, `max_retries`: 1..10): auditor returning defects to the responsible worker.',
    '   - Max-Retries Escalation (`feedback_loops` with `trigger`: `max_retries_exceeded`, `on_max_retries`: `escalate_to_supervisor`): escalating exhausted retries to the parent orchestrator.',
    '2. MULTI-TIER QA AWARENESS (CRITICAL): NEVER wire a `worker` directly to a department/release-level `auditor` (e.g., `development-qa-tester`) if that worker ALREADY has a bounded `feedback_loops` gate to a squad/platform `auditor` (e.g., `web-qa-tester`, `mobile-qa-tester`). Only flag a worker as unverified if it has ZERO path to any auditor.',
    '3. NO DUPLICATE WIRES: Never place the same pair of agents in both `collaborates_with` and `feedback_loops`.',
    '4. NO BOSS-BYPASS WIRES: Flag and remove any `collaborates_with` edge that lets a subagent bypass its `supervised_by` orchestrator to message a higher-level ancestor manager directly.',
    '5. NO AUDITOR-TO-AUDITOR CODE-REVISION LOOPS: Auditors do not write code; cross-tier QA failures must route back to the responsible orchestrator or use explicit routing action `route_fix_and_reverify` with finite `max_retries` (1..10), never unbounded auditor ping-pong.',
    '6. CONTRACT & ROLE ALIGNMENT: Add missing symmetric `collaborates_with` links between coupled backends/frontends (e.g., Web Backend <-> Mobile Backend), and flag/fix role mismatches (e.g., a UI/UX Designer acting as `orchestrator` supervising Backend workers).',
    '7. WORKSPACE STACK DETECTION & CONTEXT-MODE GUARD: Remove any skill flagged with `stackMismatch` (library/stack absent from workspace manifests). Never auto-attach `context-mode` to orchestrators or pure database-MCP agents; keep it strictly opt-in for heavy shell/build/test workers or auditors.',
    '8. TOKEN BUDGET & SKILL BLOAT: Target <2.5k tok for orchestrators and <4k tok (green) for workers/auditors. Flag >8k tok (amber) or >12k tok (red). Cap recommended skills to 1–2 focused skills per agent. If an attached Computer skill has `bloated: true` (>2,500 tok), note cloning & compressing it into a lean workspace rules checklist (~300–600 tok).',
    '9. THINKING EFFORT & MODEL TIERING: Optimize `thinking_level` (`auto | low | medium | high | xhigh`) per agent complexity — use `high` or `xhigh` for complex orchestrators, security/architecture auditors, and multi-step planners; `medium` for standard workers/QA; `low` for lightweight formatters/routers.',
    '10. STRUCTURED PROMPTS & DAG GUARD: Keep `delegates_to` strictly acyclic and mirrored with `supervised_by`. Include concise `Scope & Non-Overlap` and `Outputs & Escalation` aligned with `.antigravity/rules.md`.',
    '',
    'Think deeply through topology bottlenecks, missing stage handoffs (`*_ready`, `implementation_ready`, `audit_passed`), QA coverage, and thinking effort allocation in `"reasoning"` first, then respond ONLY with a single valid JSON object (no markdown fences, no prose before or after JSON) matching this schema:',
    '{',
    '  "reasoning": "Step-by-step architectural analysis of topology gaps, relationship routing, QA coverage, and thinking effort.",',
    '  "architecture_summary": "High-level summary of structural, stack, and token improvements.",',
    '  "structural_changes": ["Concise structural change bullet"],',
    '  "agents": [',
    '    {',
    '      "id": "existing-agent-id",',
    '      "name": "Display Name",',
    '      "role": "orchestrator | worker | auditor",',
    '      "model": "auto | gemini-4-hydrogen | gemini-3.8-flash | deepseek-v4.1-flash | claude-sonnet",',
    '      "thinking_level": "auto | low | medium | high | xhigh",',
    '      "supervised_by": "parent-id-or-null",',
    '      "delegates_to": ["subagent-id"],',
    '      "collaborates_with": ["peer-id"],',
    '      "feedback_loops": [',
    '        { "target": "qa-or-worker-id", "trigger": "implementation_ready | audit_passed | test_fail | review_reject | code_context_ready | requirements_ready | decision_ready | plan_ready | max_retries_exceeded", "action": "revise_and_resubmit", "max_retries": 3, "on_max_retries": "escalate_to_supervisor" }',
    '      ],',
    '      "skills": [".antigravity/skills/example/SKILL.md"],',
    '      "mcp_servers": ["github"],',
    '      "body": "# Display Name\\nStructured Markdown prompt...",',
    '      "change_notes": ["Concise note of what changed on this agent"]',
    '    }',
    '  ]',
    '}',
    '',
    `Detected Workspace Tech Stack: ${JSON.stringify(
      stackProfile
        ? {
            manifests: stackProfile.manifestsFound,
            languages: stackProfile.languages,
            frameworks: stackProfile.frameworks,
          }
        : { manifests: [], languages: [], frameworks: [] }
    )}`,
    `Agents in scope: ${JSON.stringify(agentPayloads)}`,
    externalAgents.length > 0
      ? `External workspace agents (read-only context): ${JSON.stringify(
          externalAgents.map((a) => ({ id: a.id, name: a.name, role: a.role }))
        )}`
      : '',
    `Candidate Stack-Compatible Skills (Workspace + Top Computer): ${JSON.stringify(compactSkillCatalog)}`,
    `Available MCP Catalog (Workspace + Computer): ${JSON.stringify(mcpCatalog)}`,
    `Workspace rules (.antigravity/rules.md):\n${rulesContent ? rulesContent.trim().slice(0, 1500) : '(none)'}`,
  ]
    .filter(Boolean)
    .join('\n');
}

function parseRawDelegations(
  rawDel: unknown,
  selfId: string,
  validIds: Set<string>
): NormalizedDelegationTarget[] {
  if (!Array.isArray(rawDel)) {
    return [];
  }
  const result: NormalizedDelegationTarget[] = [];
  const seen = new Set<string>();
  for (const item of rawDel) {
    let target = '';
    let condition: string | undefined;
    if (typeof item === 'string') {
      target = item.trim().toLowerCase();
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      target = nonEmptyString(obj.target ?? obj.id).toLowerCase();
      condition = nonEmptyString(obj.condition) || undefined;
    }
    if (!target || target === selfId || !validIds.has(target) || seen.has(target)) {
      continue;
    }
    seen.add(target);
    result.push(condition ? { target, condition } : { target });
  }
  return result;
}

export function normalizeTeamRefinementPlan(
  rawPayload: Record<string, unknown>,
  snapshot: WorkspaceSnapshot,
  source: 'vscode-lm' | 'agy-gemini' | 'fallback',
  options?: {
    scopeLabel?: string;
    scopeAgentIds?: string[];
    fallbackReason?: string;
    stackProfile?: WorkspaceStackProfile;
    compressionsByAgent?: Map<string, SkillCompressionProposal[]>;
  }
): TeamRefinePlan {
  const scopeSet =
    options?.scopeAgentIds && options.scopeAgentIds.length > 0
      ? new Set(options.scopeAgentIds.map((id) => id.trim().toLowerCase()))
      : new Set(snapshot.agents.map((a) => a.id));

  const targetAgents = snapshot.agents.filter((a) => scopeSet.has(a.id));
  const targetById = new Map(targetAgents.map((a) => [a.id, a]));
  const allValidIds = new Set(snapshot.agents.map((a) => a.id));
  const catalog = buildSkillCatalog(snapshot);
  const stackProfile = options?.stackProfile;

  const rawAgentsArr = Array.isArray(rawPayload.agents) ? rawPayload.agents : [];
  const rawById = new Map<string, Record<string, unknown>>();
  for (const item of rawAgentsArr) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const id = nonEmptyString(rec.id).toLowerCase();
    if (id && targetById.has(id) && !rawById.has(id)) {
      rawById.set(id, rec);
    }
  }

  // Pre-build role map across all agents (updated with proposed roles in scope)
  const roleById = new Map<string, AgentRole>(snapshot.agents.map((a) => [a.id, a.role]));
  for (const orig of targetAgents) {
    const raw = rawById.get(orig.id);
    if (raw) {
      const r = nonEmptyString(raw.role).toLowerCase() as AgentRole;
      if (VALID_ROLES.has(r)) {
        roleById.set(orig.id, r);
      }
    }
  }

  interface WorkingAgent {
    id: string;
    name: string;
    role: AgentRole;
    model: string;
    thinkingLevel?: string;
    supervisedBy: string | null;
    delegatesTo: NormalizedDelegationTarget[];
    collaboratesWith: string[];
    feedbackLoops: FeedbackLoopEdge[];
    skills: string[];
    mcpServers: string[];
    body: string;
    changeNotes: string[];
    orig: AgentNode;
  }

  const working: WorkingAgent[] = [];
  const workingById = new Map<string, WorkingAgent>();

  for (const orig of targetAgents) {
    const raw = rawById.get(orig.id) || {};
    const name = nonEmptyString(raw.name) || orig.name;
    const role: AgentRole = roleById.get(orig.id) || orig.role;
    const rawModel = nonEmptyString(raw.model) || orig.model || 'auto';
    const model =
      rawModel === 'auto' ||
      (MODEL_PRESETS as readonly string[]).includes(rawModel) ||
      /^[a-z0-9._-]+$/i.test(rawModel)
        ? rawModel
        : 'auto';

    let supervisedBy: string | null = orig.supervisedBy;
    if ('supervised_by' in raw || 'supervisedBy' in raw) {
      const supVal = raw.supervised_by ?? raw.supervisedBy;
      if (typeof supVal === 'string' && supVal.trim()) {
        const clean = supVal.trim().toLowerCase();
        supervisedBy = clean !== orig.id && allValidIds.has(clean) ? clean : null;
      } else {
        supervisedBy = null;
      }
    }

    const delegatesTo: NormalizedDelegationTarget[] =
      'delegates_to' in raw || 'delegatesTo' in raw
        ? parseRawDelegations(raw.delegates_to ?? raw.delegatesTo, orig.id, allValidIds)
        : orig.delegatesTo.map((d) =>
            orig.delegationConditions?.[d] ? { target: d, condition: orig.delegationConditions[d] } : { target: d }
          );

    const feedbackLoops = sanitizeFeedbackLoopsList(
      'feedback_loops' in raw || 'feedbackLoops' in raw
        ? raw.feedback_loops ?? raw.feedbackLoops
        : orig.feedbackLoops || [],
      orig.id,
      allValidIds,
      role,
      roleById
    );

    const rawPeers =
      'collaborates_with' in raw || 'collaboratesWith' in raw
        ? raw.collaborates_with ?? raw.collaboratesWith
        : orig.collaboratesWith || [];
    const peerList = Array.isArray(rawPeers)
      ? Array.from(
          new Set(
            rawPeers
              .filter((p): p is string => typeof p === 'string')
              .map((p) => p.trim().toLowerCase())
              .filter((p) => p && p !== orig.id && allValidIds.has(p))
          )
        )
      : [];
    const collaboratesWith = deduplicateCoWorkersAgainstFeedback(peerList, feedbackLoops);

    const body =
      nonEmptyString(raw.body ?? raw.prompt_body ?? raw.promptBody) ||
      extractFrontmatter(orig.rawContent).body ||
      `# ${name}`;

    const rawMcpsInput =
      raw.mcp_servers !== undefined || raw.mcpServers !== undefined
        ? raw.mcp_servers ?? raw.mcpServers
        : orig.mcpServers;
    const mcpServers = sanitizeRefinedMcps(rawMcpsInput, role, snapshot, {
      id: orig.id,
      name,
      role,
      mcpServers: Array.isArray(rawMcpsInput) ? rawMcpsInput.filter((m): m is string => typeof m === 'string') : [],
      rawContent: body,
    });

    const skills = sanitizeRefinedSkills(
      raw.skills !== undefined ? raw.skills : orig.skills.map((s) => s.relativePath),
      { id: orig.id, name, role, rawContent: body, mcpServers },
      snapshot,
      DEFAULT_MAX_SKILLS,
      stackProfile
    );

    const changeNotes = Array.isArray(raw.change_notes ?? raw.changeNotes)
      ? ((raw.change_notes ?? raw.changeNotes) as unknown[])
          .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
          .map((c) => c.trim())
      : [];

    const rawThinking = nonEmptyString(raw.thinking_level ?? raw.thinkingLevel).toLowerCase();
    const validThinkingLevels = new Set(['auto', 'low', 'medium', 'high', 'xhigh']);
    const thinkingLevel = validThinkingLevels.has(rawThinking) ? rawThinking : orig.thinkingLevel;

    const entry: WorkingAgent = {
      id: orig.id,
      name,
      role,
      model,
      thinkingLevel,
      supervisedBy,
      delegatesTo,
      collaboratesWith,
      feedbackLoops,
      skills,
      mcpServers,
      body,
      changeNotes,
      orig,
    };
    working.push(entry);
    workingById.set(entry.id, entry);
  }

  // Pass 2: bidirectional sync within scope + Boss-Bypass Guard + Smart Cycle Guard
  const supervisorMap = new Map<string, string | null>(snapshot.agents.map((a) => [a.id, a.supervisedBy]));
  for (const agent of working) {
    supervisorMap.set(agent.id, agent.supervisedBy);
  }

  for (const agent of working) {
    if (agent.supervisedBy && workingById.has(agent.supervisedBy)) {
      const sup = workingById.get(agent.supervisedBy)!;
      if (!sup.delegatesTo.some((d) => d.target === agent.id)) {
        sup.delegatesTo.push({ target: agent.id });
      }
    }
    for (const del of agent.delegatesTo) {
      const child = workingById.get(del.target);
      if (child && !child.supervisedBy) {
        child.supervisedBy = agent.id;
        supervisorMap.set(child.id, agent.id);
      }
    }
  }

  // Enforce Boss-Bypass Guard on all in-scope agents BEFORE symmetric peer mirror
  for (const agent of working) {
    const { cleaned, removedBosses } = stripBossBypassCoWorkers(
      agent.id,
      agent.collaboratesWith,
      supervisorMap
    );
    if (removedBosses.length > 0) {
      agent.collaboratesWith = cleaned;
      agent.changeNotes.push(
        `Removed boss-bypass co-worker wire(s) to ${removedBosses.join(', ')} (must route through supervisor "${agent.supervisedBy}").`
      );
      // Also strip reverse link on the higher manager if in scope
      for (const bossId of removedBosses) {
        const boss = workingById.get(bossId);
        if (boss) {
          boss.collaboratesWith = boss.collaboratesWith.filter((p) => p !== agent.id);
        }
      }
    }
  }

  // Symmetric collaborates_with pass (never re-creating a boss-bypass or duplicate feedback pair)
  for (const agent of working) {
    for (const peerId of agent.collaboratesWith) {
      const peer = workingById.get(peerId);
      if (!peer) {
        continue;
      }
      const peerHasFbToAgent = peer.feedbackLoops.some((lp) => lp.target === agent.id);
      const agentHasFbToPeer = agent.feedbackLoops.some((lp) => lp.target === peer.id);
      const peerAncestors = getStrictBossAncestors(peer.id, supervisorMap);
      const agentAncestors = getStrictBossAncestors(agent.id, supervisorMap);
      if (
        !peerHasFbToAgent &&
        !agentHasFbToPeer &&
        !peerAncestors.has(agent.id) &&
        !agentAncestors.has(peer.id) &&
        !peer.collaboratesWith.includes(agent.id)
      ) {
        peer.collaboratesWith.push(agent.id);
      }
    }
  }

  // Re-deduplicate co-workers against both outgoing and incoming feedback loops
  for (const agent of working) {
    const incomingFbSources = new Set(
      working
        .filter((other) => other.feedbackLoops.some((lp) => lp.target === agent.id))
        .map((other) => other.id)
    );
    agent.collaboratesWith = deduplicateCoWorkersAgainstFeedback(
      agent.collaboratesWith,
      agent.feedbackLoops
    ).filter((peerId) => !incomingFbSources.has(peerId));
  }

  // Smart Cycle Guard across combined graph
  const combinedEdges: AgentEdge[] = (snapshot.edges || []).filter(
    (e) => (!e.kind || e.kind === 'delegation') && !scopeSet.has(e.source)
  );
  for (const agent of working) {
    const kept: NormalizedDelegationTarget[] = [];
    for (const del of agent.delegatesTo) {
      if (wouldCreateCycle(combinedEdges, agent.id, del.target).hasCycle) {
        const child = workingById.get(del.target);
        if (child && child.supervisedBy === agent.id) {
          child.supervisedBy = null;
        }
      } else {
        kept.push(del);
        combinedEdges.push({
          id: `${agent.id}->${del.target}`,
          source: agent.id,
          target: del.target,
          kind: 'delegation',
        });
      }
    }
    agent.delegatesTo = kept;
  }

  const allCompressions: SkillCompressionProposal[] = [];

  const proposals: TeamRefineAgentProposal[] = working.map((agent) => {
    const origEdgeKeys = new Set<string>([
      ...agent.orig.delegatesTo.map((d) => `del:${d}`),
      ...(agent.orig.collaboratesWith || []).map((c) => `peer:${c}`),
      ...(agent.orig.feedbackLoops || []).map((f) => `fb:${f.target}:${f.trigger}:${f.action || ''}:${f.maxRetries ?? 3}:${f.onMaxRetries || ''}`),
    ]);
    const nextEdgeKeys = new Set<string>([
      ...agent.delegatesTo.map((d) => `del:${d.target}`),
      ...agent.collaboratesWith.map((c) => `peer:${c}`),
      ...agent.feedbackLoops.map((f) => `fb:${f.target}:${f.trigger}:${f.action || ''}:${f.maxRetries ?? 3}:${f.onMaxRetries || ''}`),
    ]);
    let addedEdgesCount = 0;
    let removedEdgesCount = 0;
    for (const k of nextEdgeKeys) {
      if (!origEdgeKeys.has(k)) {
        addedEdgesCount++;
      }
    }
    for (const k of origEdgeKeys) {
      if (!nextEdgeKeys.has(k)) {
        removedEdgesCount++;
      }
    }

    const origSkills = new Set(agent.orig.skills.map((s) => normalizePosixPath(s.relativePath)));
    const nextSkills = new Set(agent.skills.map((s) => normalizePosixPath(s)));
    let addedSkillsCount = 0;
    let removedSkillsCount = 0;
    for (const s of nextSkills) {
      if (!origSkills.has(s)) {
        addedSkillsCount++;
      }
    }
    for (const s of origSkills) {
      if (!nextSkills.has(s)) {
        removedSkillsCount++;
      }
    }

    const origMcps = new Set(agent.orig.mcpServers);
    const nextMcps = new Set(agent.mcpServers);
    let addedMcpsCount = 0;
    let removedMcpsCount = 0;
    for (const m of nextMcps) {
      if (!origMcps.has(m)) {
        addedMcpsCount++;
      }
    }
    for (const m of origMcps) {
      if (!nextMcps.has(m)) {
        removedMcpsCount++;
      }
    }

    const agentCompressions = (options?.compressionsByAgent?.get(agent.id) || []).filter((cp) =>
      nextSkills.has(normalizePosixPath(cp.sourceRelativePath))
    );
    allCompressions.push(...agentCompressions);
    const compressionBySource = new Map(
      agentCompressions.map((cp) => [normalizePosixPath(cp.sourceRelativePath), cp])
    );

    const origBody = extractFrontmatter(agent.orig.rawContent).body.trim();
    const nextBody = (agent.body || '').trim();
    const hasSemanticChange =
      agent.name !== agent.orig.name ||
      agent.role !== agent.orig.role ||
      (agent.model || 'auto') !== (agent.orig.model || 'auto') ||
      (agent.thinkingLevel || 'auto') !== (agent.orig.thinkingLevel || 'auto') ||
      (agent.supervisedBy || null) !== (agent.orig.supervisedBy || null) ||
      addedEdgesCount > 0 ||
      removedEdgesCount > 0 ||
      addedSkillsCount > 0 ||
      removedSkillsCount > 0 ||
      addedMcpsCount > 0 ||
      removedMcpsCount > 0 ||
      nextBody !== origBody ||
      agentCompressions.length > 0;

    // Avoid spurious YAML re-serialization diffs when nothing semantically changed
    const proposedContent = hasSemanticChange
      ? serializeRefinedAgentMarkdown(agent, agent.orig.rawContent)
      : agent.orig.rawContent;

    // Unified before & after token estimator — uses the exact same function for both
    const estimateProposalTokens = (
      content: string,
      skillPaths: string[],
      mcpCount: number,
      compressMap?: Map<string, SkillCompressionProposal>
    ) => {
      const skillChars = skillPaths.map((relPath) => {
        const norm = normalizePosixPath(relPath);
        const cp = compressMap?.get(norm);
        if (cp) {
          return cp.afterTokens * 4;
        }
        const meta =
          catalog.byNormalizedPath.get(norm) ||
          agent.orig.skills.find((s) => normalizePosixPath(s.relativePath) === norm);
        if (meta) {
          return meta.charCount ?? estimateSkillTokens(meta) * 4;
        }
        return 1600;
      });
      return calculateTokenEstimate(content.length, skillChars, mcpCount);
    };

    const beforeEst = estimateProposalTokens(
      agent.orig.rawContent,
      agent.orig.skills.map((s) => s.relativePath),
      agent.orig.mcpServers.length
    );
    const afterEst = estimateProposalTokens(
      proposedContent,
      agent.skills,
      agent.mcpServers.length,
      compressionBySource
    );

    const dedupNotes = Array.from(new Set(agent.changeNotes));
    const categorizedNotes: CategorizedChangeNote[] = dedupNotes.map((msg) => ({
      category: categorizeNote(msg),
      message: msg,
    }));

    const hasChanges =
      proposedContent.trim() !== agent.orig.rawContent.trim() || agentCompressions.length > 0;

    // Force identical before/after token counts & tiers whenever an agent has No changes
    const beforeTokens = beforeEst.totalTokens;
    const beforeTier = beforeEst.tier;
    const afterTokens = hasChanges ? afterEst.totalTokens : beforeTokens;
    const afterTier = hasChanges ? afterEst.tier : beforeTier;

    return {
      id: agent.id,
      name: agent.name,
      role: agent.role,
      model: agent.model,
      supervisedBy: agent.supervisedBy,
      delegatesTo: agent.delegatesTo,
      collaboratesWith: agent.collaboratesWith,
      feedbackLoops: agent.feedbackLoops,
      skills: agent.skills,
      mcpServers: agent.mcpServers,
      body: agent.body,
      proposedContent,
      currentContent: agent.orig.rawContent,
      changeNotes: dedupNotes,
      categorizedNotes,
      beforeTokens,
      afterTokens,
      beforeTier,
      afterTier,
      skillCompressions: agentCompressions,
      addedEdgesCount,
      removedEdgesCount,
      addedSkillsCount,
      removedSkillsCount,
      addedMcpsCount,
      removedMcpsCount,
      hasChanges,
    };
  });

  const architectureSummary =
    nonEmptyString(rawPayload.architecture_summary ?? rawPayload.architectureSummary) ||
    `Audited ${proposals.length} agent(s) for multi-tier QA hygiene, workspace stack alignment, and token budgets.`;

  const structuralChanges = Array.isArray(
    rawPayload.structural_changes ?? rawPayload.structuralChanges
  )
    ? ((rawPayload.structural_changes ?? rawPayload.structuralChanges) as unknown[])
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .map((s) => s.trim())
    : [];

  return {
    status: 'ok',
    scopeLabel: options?.scopeLabel || 'Entire Workspace Topology',
    ...(options?.scopeAgentIds ? { scopeAgentIds: options.scopeAgentIds } : {}),
    detectedStack: stackProfile ? formatStackSummaryList(stackProfile) : [],
    architectureSummary,
    structuralChanges,
    agents: proposals,
    skillCompressions: allCompressions,
    source,
    ...(options?.fallbackReason ? { fallbackReason: options.fallbackReason } : {}),
  };
}

/**
 * Picks the best squad/platform auditor for an unverified worker (never blindly jumping to a
 * department-wide auditor if a platform-matched squad auditor exists).
 */
function pickBestAuditorForWorker(worker: AgentNode, auditors: AgentNode[]): AgentNode | null {
  if (auditors.length === 0) {
    return null;
  }
  const workerTokens = new Set(
    `${worker.id} ${worker.name}`.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3)
  );
  // Prefer auditor sharing same supervisor OR platform prefix (e.g. web-, mobile-)
  let best: { auditor: AgentNode; score: number } | null = null;
  for (const aud of auditors) {
    if (aud.id === worker.id) {
      continue;
    }
    let score = 0;
    if (worker.supervisedBy && aud.supervisedBy === worker.supervisedBy) {
      score += 10;
    }
    const audTokens = `${aud.id} ${aud.name}`.toLowerCase().split(/[^a-z0-9]+/);
    for (const t of audTokens) {
      if (t !== 'qa' && t !== 'tester' && t !== 'auditor' && workerTokens.has(t)) {
        score += 8;
      }
    }
    // Prefer squad/platform QA over department/release-level QA
    if (/(department|release|global|lead|chief)/i.test(`${aud.id} ${aud.name}`)) {
      score -= 5;
    }
    if (!best || score > best.score) {
      best = { auditor: aud, score };
    }
  }
  return best ? best.auditor : null;
}

export async function buildFallbackTeamRefinement(
  snapshot: WorkspaceSnapshot,
  rulesContent?: string,
  options?: {
    scopeLabel?: string;
    scopeAgentIds?: string[];
    fallbackReason?: string;
    stackProfile?: WorkspaceStackProfile;
  }
): Promise<TeamRefinePlan> {
  const stackProfile = options?.stackProfile ?? (await detectWorkspaceStack(snapshot.workspaceRoot));
  const scopeSet =
    options?.scopeAgentIds && options.scopeAgentIds.length > 0
      ? new Set(options.scopeAgentIds.map((id) => id.trim().toLowerCase()))
      : new Set(snapshot.agents.map((a) => a.id));

  const targetAgents = snapshot.agents.filter((a) => scopeSet.has(a.id));
  const allAgents = snapshot.agents;
  const roleById = new Map(allAgents.map((a) => [a.id, a.role]));
  const supervisorMap = new Map(allAgents.map((a) => [a.id, a.supervisedBy]));
  const allAuditors = allAgents.filter((a) => a.role === 'auditor');
  const defaultOrchestrator = allAgents.find((a) => a.role === 'orchestrator')?.id || null;
  const validIds = new Set(allAgents.map((a) => a.id));

  const structuralChanges: string[] = [];
  const compressionsByAgent = new Map<string, SkillCompressionProposal[]>();

  // Detect missing peer contracts between coupled backends (e.g. web-backend <-> mobile-backend)
  const backendWorkers = targetAgents.filter(
    (a) => a.role === 'worker' && /backend|api/i.test(`${a.id} ${a.name}`)
  );
  const peerAdditions = new Map<string, Set<string>>();
  if (backendWorkers.length >= 2) {
    for (let i = 0; i < backendWorkers.length; i++) {
      for (let j = i + 1; j < backendWorkers.length; j++) {
        const a = backendWorkers[i];
        const b = backendWorkers[j];
        const alreadyLinked =
          (a.collaboratesWith || []).includes(b.id) ||
          (b.collaboratesWith || []).includes(a.id) ||
          (a.feedbackLoops || []).some((f) => f.target === b.id) ||
          (b.feedbackLoops || []).some((f) => f.target === a.id);
        if (!alreadyLinked) {
          if (!peerAdditions.has(a.id)) {
            peerAdditions.set(a.id, new Set());
          }
          if (!peerAdditions.has(b.id)) {
            peerAdditions.set(b.id, new Set());
          }
          peerAdditions.get(a.id)!.add(b.id);
          peerAdditions.get(b.id)!.add(a.id);
          structuralChanges.push(`Added symmetric API contract peer link: "${a.id}" <-> "${b.id}".`);
        }
      }
    }
  }

  const rawAgents = [];
  for (const agent of targetAgents) {
    const notes: string[] = [];
    let sup = agent.supervisedBy;
    if (!sup && agent.role !== 'orchestrator' && defaultOrchestrator && defaultOrchestrator !== agent.id) {
      sup = defaultOrchestrator;
      supervisorMap.set(agent.id, sup);
      notes.push(`Linked under orchestrator "${defaultOrchestrator}".`);
      structuralChanges.push(`Connected unlinked ${agent.role} "${agent.id}" under "${defaultOrchestrator}".`);
    }

    // Role alignment check: Designer acting as orchestrator over Backend workers
    if (
      agent.role === 'orchestrator' &&
      /(ui|ux|design)/i.test(`${agent.id} ${agent.name}`) &&
      !/(architect|director|cto|vp|engineering)/i.test(`${agent.id} ${agent.name}`)
    ) {
      const supervisedBackends = (agent.delegatesTo || []).filter((childId) =>
        /(backend|api|database|server|infra)/i.test(childId)
      );
      if (supervisedBackends.length > 0) {
        const msg = `Role mismatch: UI/UX Designer "${agent.id}" is acting as orchestrator over backend worker(s) (${supervisedBackends.join(', ')}). Consider reassigning backend workers to an Engineering/Development manager.`;
        notes.push(msg);
        structuralChanges.push(msg);
      }
    }

    // Feedback loop hygiene (incl. auditor-to-auditor code-revision guard)
    const origLoops = agent.feedbackLoops || [];
    const validFeedback = sanitizeFeedbackLoopsList(origLoops, agent.id, validIds, agent.role, roleById);
    for (let i = 0; i < validFeedback.length; i++) {
      const orig = origLoops[i];
      const next = validFeedback[i];
      if (
        agent.role === 'auditor' &&
        roleById.get(next.target) === 'auditor' &&
        orig &&
        orig.action !== next.action
      ) {
        notes.push(
          `Replaced auditor-to-auditor code-revision loop to "${next.target}" with explicit "${next.action}" routing.`
        );
        structuralChanges.push(`Enforced routing-only cross-tier QA action on "${agent.id}" -> "${next.target}".`);
      }
    }

    // Multi-tier QA Awareness: ONLY wire an auditor if worker has ZERO path to ANY auditor!
    if (agent.role === 'worker' && !hasAuditorVerificationPath(agent.id, allAgents)) {
      const bestAuditor = pickBestAuditorForWorker(agent, allAuditors);
      if (bestAuditor) {
        validFeedback.push({
          target: bestAuditor.id,
          trigger: 'on: implementation_ready',
          action: 'revise_and_resubmit',
          maxRetries: 3,
          onMaxRetries: 'escalate_to_supervisor',
        });
        notes.push(`Added bounded auditor verification loop to "${bestAuditor.id}" (worker had zero QA path).`);
        structuralChanges.push(`Added bounded verification gate from unverified "${agent.id}" to "${bestAuditor.id}".`);
      }
    }

    // Duplicate wire & boss-bypass cleanup
    const fbTargetSet = new Set(validFeedback.map((f) => f.target));
    const origPeers = [...(agent.collaboratesWith || [])];
    const extraPeers = peerAdditions.get(agent.id);
    if (extraPeers) {
      for (const p of extraPeers) {
        if (!origPeers.includes(p)) {
          origPeers.push(p);
          notes.push(`Added peer contract collaboration with "${p}".`);
        }
      }
    }
    const dedupPeers = origPeers.filter((p) => !fbTargetSet.has(p));
    if (dedupPeers.length < origPeers.length) {
      notes.push('Removed duplicate co-worker links overlapping feedback loops.');
      structuralChanges.push(`Removed duplicate co-worker overlap on "${agent.id}".`);
    }
    const { cleaned: safePeers, removedBosses } = stripBossBypassCoWorkers(
      agent.id,
      dedupPeers,
      supervisorMap
    );
    if (removedBosses.length > 0) {
      notes.push(
        `Removed boss-bypass co-worker wire(s) to ${removedBosses.join(', ')} (route via supervisor "${sup}").`
      );
      structuralChanges.push(`Removed boss-bypass wire on "${agent.id}" -> ${removedBosses.join(', ')}.`);
    }

    // Stack mismatch detection on attached skills
    for (const s of agent.skills || []) {
      const check = detectSkillStackMismatch(s, stackProfile);
      if (check.mismatched) {
        notes.push(`Removed stack-mismatched skill "${s.id}": ${check.reason}`);
        structuralChanges.push(`Flagged stack mismatch "${s.id}" on "${agent.id}".`);
      }
    }

    // Context-mode check & skill budget (1-2 max)
    const cleanedSkills = sanitizeRefinedSkills(
      agent.skills.map((s) => s.relativePath),
      agent,
      snapshot,
      DEFAULT_MAX_SKILLS,
      stackProfile
    );
    if (cleanedSkills.length < agent.skills.length) {
      notes.push(
        `Trimmed skills from ${agent.skills.length} to ${cleanedSkills.length} (target 1–2 focused stack-aligned skills).`
      );
    }

    // Bloated Computer SKILL.md compression proposals (>2,500 tok)
    const compressionProposals = await buildSkillCompressionProposalsForAgent(agent);
    if (compressionProposals.length > 0) {
      compressionsByAgent.set(agent.id, compressionProposals);
      for (const cp of compressionProposals) {
        notes.push(cp.reason);
        structuralChanges.push(
          `Proposed cloning & compressing bloated Computer skill on "${agent.id}" (~${(cp.beforeTokens / 1000).toFixed(1)}k -> ~${cp.afterTokens} tok).`
        );
      }
    }

    // Token budget flagging
    const totalTokens = agent.tokenEstimate?.totalTokens ?? 0;
    const targetMax = agent.role === 'orchestrator' ? 2500 : 4000;
    if (totalTokens > 12000) {
      notes.push(`Token budget RED (~${(totalTokens / 1000).toFixed(1)}k tok vs <${(targetMax / 1000).toFixed(1)}k target): trimmed/compressed skills.`);
    } else if (totalTokens > 8000) {
      notes.push(`Token budget AMBER (~${(totalTokens / 1000).toFixed(1)}k tok vs <${(targetMax / 1000).toFixed(1)}k target): trimmed/compressed skills.`);
    }

    const cleanedMcps = sanitizeRefinedMcps(agent.mcpServers, agent.role, snapshot, agent);
    if (cleanedMcps.length < agent.mcpServers.length) {
      notes.push('Trimmed unnecessary, heavy, or ineligible MCP servers.');
    }

    const origBody = extractFrontmatter(agent.rawContent).body || `# ${agent.name}`;
    let body = origBody;
    if (!/##\s+Scope & Non-Overlap/i.test(body)) {
      body = `${body.trim()}\n\n## Scope & Non-Overlap\n- Stay within assigned domain boundaries${
        sup ? ` and report outputs to \`${sup}\`` : ''
      }.${rulesContent ? '\n- Follow `.antigravity/rules.md` governance.' : ''}`;
      notes.push('Added Scope & Non-Overlap handoff section to prompt.');
    }

    rawAgents.push({
      id: agent.id,
      name: agent.name,
      role: agent.role,
      model: agent.model || 'auto',
      supervised_by: sup,
      delegates_to: agent.delegatesTo.map((d) =>
        agent.delegationConditions?.[d]
          ? { target: d, condition: agent.delegationConditions[d] }
          : d
      ),
      collaborates_with: safePeers,
      feedback_loops: validFeedback,
      skills: cleanedSkills,
      mcp_servers: cleanedMcps,
      body,
      change_notes: notes,
    });
  }

  return normalizeTeamRefinementPlan(
    {
      architecture_summary:
        structuralChanges.length > 0
          ? `Offline heuristic audited ${targetAgents.length} agents and proposed ${structuralChanges.length} topology, stack, and token fix(es).`
          : `Offline heuristic audited ${targetAgents.length} agents; topology, stack, and token budgets look healthy.`,
      structural_changes: Array.from(new Set(structuralChanges)),
      agents: rawAgents,
    },
    snapshot,
    'fallback',
    { ...options, stackProfile, compressionsByAgent }
  );
}

export async function refineTeamWithGemini(
  snapshot: WorkspaceSnapshot,
  rulesContent?: string,
  options?: { scopeLabel?: string; scopeAgentIds?: string[]; allowFallback?: boolean },
  transports?: {
    lmFn?: (prompt: string) => Promise<string | null>;
    cliFn?: (prompt: string, workspaceRoot: string) => Promise<string>;
  }
): Promise<TeamRefinePlan> {
  const stackProfile = await detectWorkspaceStack(snapshot.workspaceRoot);

  // Explicit offline heuristic request
  if (options?.allowFallback && !transports?.lmFn && !transports?.cliFn) {
    return buildFallbackTeamRefinement(snapshot, rulesContent, { ...options, stackProfile });
  }

  // Pre-compute bloated Computer skill compressions so both AI & fallback surface them
  const scopeSet =
    options?.scopeAgentIds && options.scopeAgentIds.length > 0
      ? new Set(options.scopeAgentIds.map((id) => id.trim().toLowerCase()))
      : null;
  const targetAgents = scopeSet
    ? snapshot.agents.filter((a) => scopeSet.has(a.id))
    : snapshot.agents;
  const compressionsByAgent = new Map<string, SkillCompressionProposal[]>();
  await Promise.all(
    targetAgents.map(async (a) => {
      const list = await buildSkillCompressionProposalsForAgent(a);
      if (list.length > 0) {
        compressionsByAgent.set(a.id, list);
      }
    })
  );

  const prompt = buildTeamRefinementPrompt(snapshot, rulesContent, { ...options, stackProfile });
  const repairPrompt = (badRaw: string) =>
    [
      'Your previous response could not be parsed as valid JSON matching the team refinement schema.',
      'Return ONLY a single valid JSON object (no markdown fences, no commentary) with keys: architecture_summary, structural_changes, agents (array).',
      'Previous invalid response snippet:',
      badRaw.slice(0, 1400),
    ].join('\n');

  const tryParse = (
    raw: string,
    src: 'vscode-lm' | 'agy-gemini'
  ): TeamRefinePlan | null => {
    const parsed = extractBalancedJsonObject(raw);
    if (!parsed || !Array.isArray(parsed.agents)) {
      return null;
    }
    return normalizeTeamRefinementPlan(parsed, snapshot, src, {
      ...options,
      stackProfile,
      compressionsByAgent,
    });
  };

  const errors: string[] = [];

  // 1. VS Code Language Model API (with 1-shot JSON repair retry)
  if (transports?.lmFn) {
    try {
      const lmRaw = await transports.lmFn(prompt);
      if (lmRaw) {
        const plan = tryParse(lmRaw, 'vscode-lm');
        if (plan) {
          return plan;
        }
        const retryRaw = await transports.lmFn(repairPrompt(lmRaw));
        if (retryRaw) {
          const retryPlan = tryParse(retryRaw, 'vscode-lm');
          if (retryPlan) {
            return retryPlan;
          }
        }
        errors.push('VS Code LM returned malformed team JSON (failed after 1 retry).');
      } else {
        errors.push('VS Code LM returned no response.');
      }
    } catch (err) {
      errors.push(`VS Code LM failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (!transports) {
    const lmRes = await tryVsCodeLmDetailed(prompt, 180_000, { preferHighReasoning: true });
    if (lmRes.text) {
      const plan = tryParse(lmRes.text, 'vscode-lm');
      if (plan) {
        return plan;
      }
      const retryRes = await tryVsCodeLmDetailed(repairPrompt(lmRes.text), 90_000, { preferHighReasoning: true });
      if (retryRes.text) {
        const retryPlan = tryParse(retryRes.text, 'vscode-lm');
        if (retryPlan) {
          return retryPlan;
        }
      }
      errors.push('VS Code LM returned malformed team JSON (failed after 1 retry).');
    } else if (lmRes.error) {
      errors.push(lmRes.error);
    }
  }

  // 2. Antigravity CLI via stdin (with 1-shot JSON repair retry)
  const cliCaller = transports?.cliFn ?? (!transports ? tryAgyCli : undefined);
  if (cliCaller) {
    try {
      const cliRaw = await cliCaller(prompt, snapshot.workspaceRoot);
      if (cliRaw) {
        const plan = tryParse(cliRaw, 'agy-gemini');
        if (plan) {
          return plan;
        }
        const retryCliRaw = await cliCaller(repairPrompt(cliRaw), snapshot.workspaceRoot);
        if (retryCliRaw) {
          const retryPlan = tryParse(retryCliRaw, 'agy-gemini');
          if (retryPlan) {
            return retryPlan;
          }
        }
        errors.push('Antigravity CLI returned malformed team JSON (failed after 1 retry).');
      } else {
        errors.push('Antigravity CLI returned empty output.');
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  const combinedError = errors.filter(Boolean).join(' | ') || 'AI team refinement failed.';

  // NEVER silently fall back to heuristic unless explicitly requested via allowFallback: true
  if (options?.allowFallback) {
    return buildFallbackTeamRefinement(snapshot, rulesContent, {
      ...options,
      stackProfile,
      fallbackReason: combinedError,
    });
  }

  return {
    status: 'ai_error',
    aiError: combinedError,
    scopeLabel: options?.scopeLabel || 'Entire Workspace Topology',
    ...(options?.scopeAgentIds ? { scopeAgentIds: options.scopeAgentIds } : {}),
    detectedStack: formatStackSummaryList(stackProfile),
    architectureSummary: 'AI refinement failed. Review the diagnostic details below to retry or run the offline heuristic explicitly.',
    structuralChanges: [],
    agents: [],
    skillCompressions: [],
    source: 'error',
    fallbackReason: combinedError,
  };
}

/**
 * Atomically writes all selected refined agent files, clones/compresses any selected bloated
 * Computer skills into workspace skills, and performs non-destructive bidirectional frontmatter
 * sync on any external neighbor agents referenced by them.
 */
export async function applyTeamRefinementPlan(
  workspaceRoot: string,
  selectedAgents: Array<{ id: string; proposedContent: string }>,
  options?: WriterOptions,
  skillCompressions?: SkillCompressionProposal[]
): Promise<{ updatedIds: string[]; compressedSkills: string[] }> {
  const selectedIds = new Set(selectedAgents.map((a) => a.id.trim().toLowerCase()));
  const updatedIds: string[] = [];
  const compressedSkills: string[] = [];

  // Map compressions by agentId -> sourcePath -> targetPath
  const compByAgent = new Map<string, Map<string, SkillCompressionProposal>>();
  for (const cp of skillCompressions || []) {
    const absTarget = path.resolve(workspaceRoot, cp.targetWorkspacePath);
    await fs.mkdir(path.dirname(absTarget), { recursive: true });
    await fs.writeFile(absTarget, cp.compressedContent, 'utf8');
    compressedSkills.push(cp.targetWorkspacePath);

    const aKey = cp.agentId.trim().toLowerCase();
    if (!compByAgent.has(aKey)) {
      compByAgent.set(aKey, new Map());
    }
    compByAgent.get(aKey)!.set(normalizePosixPath(cp.sourceRelativePath), cp);
  }

  for (const item of selectedAgents) {
    const { parsedSelf } = await findAgentOrThrow(workspaceRoot, item.id, options);
    let contentToWrite = item.proposedContent;
    const agentComps = compByAgent.get(parsedSelf.id);
    if (agentComps && agentComps.size > 0) {
      contentToWrite = buildSeededFrontmatterUpdate(contentToWrite, parsedSelf, (data: Record<string, unknown>) => {
        const current = readStringListField(data, 'skills', 'skills', parsedSelf.skills.map((s) => s.relativePath)).values;
        data.skills = current.map((entry: string) => {
          const match = agentComps.get(normalizePosixPath(entry));
          return match ? match.targetWorkspacePath : entry;
        });
      });
    }
    await fs.writeFile(parsedSelf.absolutePath, contentToWrite, 'utf8');
    updatedIds.push(parsedSelf.id);
  }

  // Also rewrite any agent that had a selected compression even if its agent checkbox wasn't selected
  for (const [agentId, compMap] of compByAgent.entries()) {
    if (selectedIds.has(agentId)) {
      continue;
    }
    const { parsedSelf } = await findAgentOrThrow(workspaceRoot, agentId, options);
    const updated = buildSeededFrontmatterUpdate(parsedSelf.rawContent, parsedSelf, (data: Record<string, unknown>) => {
      const current = readStringListField(data, 'skills', 'skills', parsedSelf.skills.map((s) => s.relativePath)).values;
      data.skills = current.map((entry: string) => {
        const match = compMap.get(normalizePosixPath(entry));
        return match ? match.targetWorkspacePath : entry;
      });
    });
    if (updated !== parsedSelf.rawContent) {
      await fs.writeFile(parsedSelf.absolutePath, updated, 'utf8');
      updatedIds.push(parsedSelf.id);
    }
  }

  // Sync any external neighbors not included in selectedIds
  const snapshotAfter = await scanWorkspace(workspaceRoot, options);
  for (const selected of selectedAgents) {
    const id = selected.id.trim().toLowerCase();
    const selfNode = snapshotAfter.agents.find((a) => a.id === id);
    if (!selfNode) {
      continue;
    }
    if (selfNode.supervisedBy && !selectedIds.has(selfNode.supervisedBy)) {
      const supNode = snapshotAfter.agents.find((a) => a.id === selfNode.supervisedBy);
      if (supNode && !supNode.delegatesTo.includes(id)) {
        const { parsedSelf: supParsed } = await findAgentOrThrow(workspaceRoot, supNode.id, options);
        const updatedSup = buildSeededFrontmatterUpdate(
          supParsed.rawContent,
          supParsed,
          (data: Record<string, unknown>) => {
            const { keyToWrite, entries } = readDelegationListField(
              data,
              supParsed.delegatesTo,
              supParsed.delegationConditions
            );
            if (!entries.some((e: { targetId: string }) => e.targetId === id)) {
              entries.push({ raw: id, targetId: id });
            }
            data[keyToWrite] = serializeDelegationEntries(entries);
          }
        );
        await fs.writeFile(supParsed.absolutePath, updatedSup, 'utf8');
      }
    }
  }

  return { updatedIds, compressedSkills };
}

export interface TeamRefineModalRowViewModel {
  id: string;
  hasChanges: boolean;
  checked: boolean;
  disabled: boolean;
  beforeTokens: number;
  afterTokens: number;
  beforeTier: 'green' | 'amber' | 'red';
  afterTier: 'green' | 'amber' | 'red';
  pendingDiffNotes: CategorizedChangeNote[];
}

export interface TeamRefineModalViewModel {
  rows: TeamRefineModalRowViewModel[];
  categoryCounts: Record<'ALL' | RefineCategory, number>;
  totalBeforeTokens: number;
  totalAfterTokens: number;
  defaultSelectedIds: string[];
}

const AUDIT_ONLY_NOTE_RE = /^\s*(verified|no changes|already aligned|confirmed|unchanged)\b/i;

/**
 * Returns true only for notes that represent an actual pending diff/edit,
 * excluding informational audit notes such as "Verified...".
 */
export function isPendingDiffNote(message: string): boolean {
  const trimmed = (message || '').trim();
  if (!trimmed) {
    return false;
  }
  return !AUDIT_ONLY_NOTE_RE.test(trimmed);
}

/**
 * Pure selector/view-model for the Team Refinement Review modal.
 * Guarantees:
 * - Unchanged (`No changes`) agents have identical before/after tokens & tiers.
 * - Unchanged rows default to unchecked and disabled.
 * - Top category filter counts only include actual pending diffs (not "Verified..." audit notes or unchanged agents).
 */
export function buildTeamRefineModalViewModel(
  plan: TeamRefinePlan
): TeamRefineModalViewModel {
  const categoryCounts: Record<'ALL' | RefineCategory, number> = {
    ALL: 0,
    STRUCTURAL: 0,
    RELATIONSHIP: 0,
    'SKILLS & TOKENS': 0,
    ROLES: 0,
    PROMPT: 0,
  };

  const defaultSelectedIds: string[] = [];
  let totalBeforeTokens = 0;
  let totalAfterTokens = 0;

  const rows: TeamRefineModalRowViewModel[] = (plan.agents || []).map((agent) => {
    const hasChanges = Boolean(agent.hasChanges);
    const beforeTokens = Number(agent.beforeTokens) || 0;
    const afterTokens = hasChanges ? Number(agent.afterTokens) || beforeTokens : beforeTokens;
    const beforeTier: 'green' | 'amber' | 'red' = agent.beforeTier || classifyTokenTier(beforeTokens);
    const afterTier: 'green' | 'amber' | 'red' = hasChanges ? agent.afterTier || classifyTokenTier(afterTokens) : beforeTier;

    totalBeforeTokens += beforeTokens;
    totalAfterTokens += afterTokens;

    if (hasChanges) {
      defaultSelectedIds.push(agent.id);
    }

    const rawNotes: CategorizedChangeNote[] =
      Array.isArray(agent.categorizedNotes) && agent.categorizedNotes.length > 0
        ? agent.categorizedNotes
        : (agent.changeNotes || []).map((msg) => ({
            category: categorizeNote(msg),
            message: msg,
          }));

    const pendingDiffNotes = hasChanges
      ? rawNotes.filter((n) => isPendingDiffNote(n.message))
      : [];

    for (const note of pendingDiffNotes) {
      categoryCounts.ALL++;
      if (categoryCounts[note.category] !== undefined) {
        categoryCounts[note.category]++;
      }
    }

    return {
      id: agent.id,
      hasChanges,
      checked: hasChanges,
      disabled: !hasChanges,
      beforeTokens,
      afterTokens,
      beforeTier,
      afterTier,
      pendingDiffNotes,
    };
  });

  return {
    rows,
    categoryCounts,
    totalBeforeTokens,
    totalAfterTokens,
    defaultSelectedIds,
  };
}
