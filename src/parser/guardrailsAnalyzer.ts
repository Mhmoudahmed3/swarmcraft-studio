import {
  AgentNode,
  GuardrailMatrixRow,
  WorkspaceRule,
  WorkspaceSnapshot,
} from '../types';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'must',
  'should', 'shall', 'always', 'never', 'only', 'when', 'where', 'which', 'about',
  'all', 'any', 'are', 'not', 'use', 'using', 'keep', 'each', 'ensure', 'make',
  'before', 'after', 'every', 'files', 'file', 'code', 'workspace', 'agent', 'agents',
]);

const DESTRUCTIVE_MCP_KEYWORDS = [
  'terminal', 'shell', 'bash', 'cmd', 'powershell', 'exec', 'filesystem', 'fs',
  'postgres', 'postgresql', 'supabase', 'mysql', 'sqlite', 'sql', 'db', 'database',
  'github', 'gitlab', 'git', 'docker', 'kubernetes', 'k8s', 'aws', 'azure', 'gcp',
  'stripe', 'deploy', 'vercel', 'cloudflare', 'netlify', 'write', 'delete',
];

const READ_ONLY_MCP_HINTS = [
  'context7', 'docs', 'search', 'fetch', 'read', 'viewer', 'grep', 'tavily', 'exa',
];

function extractKeywords(text: string): string[] {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9_-]+/)
    .map((t) => t.replace(/^[-_]+|[-_]+$/g, ''))
    .filter((t) => t.length >= 4 && !STOP_WORDS.has(t));

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (!seen.has(token)) {
      seen.add(token);
      unique.push(token);
    }
  }
  return unique;
}

export function parseWorkspaceRules(rulesContent: string): WorkspaceRule[] {
  const lines = rulesContent.split(/\r?\n/);
  const rules: WorkspaceRule[] = [];
  let currentSection = 'General';
  let idx = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    const headingMatch = /^#{1,4}\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      currentSection = headingMatch[1].replace(/\*\*/g, '').trim() || 'General';
      continue;
    }

    const bulletMatch = /^(?:[-*+]|\d+\.)\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      const cleanText = bulletMatch[1].replace(/\*\*/g, '').trim();
      if (!cleanText || cleanText.length < 4) {
        continue;
      }
      idx += 1;
      rules.push({
        id: `rule-${idx}`,
        section: currentSection,
        text: cleanText,
        keywords: extractKeywords(`${currentSection} ${cleanText}`),
      });
    }
  }

  return rules;
}

export type RuleAlignmentStatus = 'referenced' | 'overridden' | 'neutral';

export function evaluateRuleForAgent(
  agent: AgentNode,
  rule: WorkspaceRule
): RuleAlignmentStatus {
  const content = (agent.rawContent || '').toLowerCase();
  const lines = content.split(/\r?\n/);

  const overrideRegex = /\b(override|overrides|overriding|ignore|bypass|skip|except|disable|waive)\b/i;

  // Check line-by-line for override phrasing near rule keywords or rule id
  for (const line of lines) {
    if (!overrideRegex.test(line)) {
      continue;
    }
    const matchingKeywords = rule.keywords.filter((kw) => line.includes(kw));
    if (matchingKeywords.length >= 1 || line.includes(rule.id.toLowerCase()) || line.includes('rules.md')) {
      return 'overridden';
    }
  }

  // Check if agent explicitly cites rules.md or matches rule keywords
  const matchingKeywords = rule.keywords.filter((kw) => content.includes(kw));
  const sectionTerms = extractKeywords(rule.section);
  const matchingSection = sectionTerms.some((t) => content.includes(t));

  if (
    matchingKeywords.length >= 2 ||
    (rule.keywords.length <= 2 && matchingKeywords.length >= 1) ||
    (matchingKeywords.length >= 1 && matchingSection) ||
    (content.includes('rules.md') && matchingKeywords.length >= 1)
  ) {
    return 'referenced';
  }

  return 'neutral';
}

export function analyzeAgentRulesAlignment(
  agent: AgentNode,
  rules: WorkspaceRule[]
): Record<string, RuleAlignmentStatus> {
  const result: Record<string, RuleAlignmentStatus> = {};
  for (const rule of rules) {
    result[rule.id] = evaluateRuleForAgent(agent, rule);
  }
  return result;
}

function classifyFileWriteScope(agent: AgentNode): 'read-only' | 'scoped' | 'broad' {
  const lower = `${agent.rawContent || ''} ${(agent.skills || []).map((s) => s.id).join(' ')}`.toLowerCase();

  const hasReadOnlyCue = /\b(read[- ]?only|do not modify|never edit|audit only|review only|inspect only)\b/i.test(lower);
  const hasScopedCue = /\b(owned files|only edit|only modify|scoped to|restricted to|within)\b/i.test(lower);
  const hasWriteCue = /\b(write|edit|modify|create|implement|scaffold|refactor|delete|update files|commit|patch)\b/i.test(lower);

  if (agent.role === 'auditor' && !hasWriteCue) {
    return 'read-only';
  }
  if (hasReadOnlyCue && !hasWriteCue) {
    return 'read-only';
  }
  if (hasScopedCue) {
    return 'scoped';
  }
  if (hasWriteCue || agent.role === 'worker') {
    return 'broad';
  }
  return 'scoped';
}

function classifyDestructiveMcps(
  agent: AgentNode,
  snapshot: WorkspaceSnapshot
): { hasDestructive: boolean; servers: string[]; label: string } {
  const allKnownMcps = new Map<string, string>();
  for (const srv of [...snapshot.allMcpServers, ...(snapshot.globalMcpServers || [])]) {
    allKnownMcps.set(srv.id, `${srv.id} ${srv.command || ''}`.toLowerCase());
  }

  const riskyServers: string[] = [];
  for (const serverId of agent.mcpServers || []) {
    const idLower = serverId.toLowerCase();
    const hay = allKnownMcps.get(serverId) || idLower;
    const isReadOnlyHint = READ_ONLY_MCP_HINTS.some((hint) => idLower.includes(hint));
    const isDestructive =
      !isReadOnlyHint &&
      DESTRUCTIVE_MCP_KEYWORDS.some((kw) => hay.includes(kw));
    if (isDestructive) {
      riskyServers.push(serverId);
    }
  }

  if (riskyServers.length === 0) {
    const total = (agent.mcpServers || []).length;
    return {
      hasDestructive: false,
      servers: [],
      label: total > 0 ? `Read-Safe (${total})` : 'None',
    };
  }

  return {
    hasDestructive: true,
    servers: riskyServers,
    label: riskyServers.join(', '),
  };
}

function classifyAuditorGate(
  agent: AgentNode,
  snapshot: WorkspaceSnapshot
): { gated: boolean; gateAgents: string[]; label: string } {
  if (agent.role === 'auditor') {
    return { gated: true, gateAgents: [agent.id], label: 'Self (Auditor)' };
  }

  const auditors = snapshot.agents.filter((a) => a.role === 'auditor');
  if (auditors.length === 0) {
    return { gated: false, gateAgents: [], label: '⚠ No Auditor' };
  }

  const gateAgents = new Set<string>();

  // 1. Direct child auditor
  for (const childId of agent.delegatesTo || []) {
    const child = auditors.find((a) => a.id === childId);
    if (child) {
      gateAgents.add(child.id);
    }
  }

  // 2. Sibling auditor under same supervisor
  if (agent.supervisedBy) {
    const sup = snapshot.agents.find((a) => a.id === agent.supervisedBy);
    if (sup) {
      if (sup.role === 'auditor') {
        gateAgents.add(sup.id);
      }
      for (const siblingId of sup.delegatesTo || []) {
        if (siblingId !== agent.id && auditors.some((a) => a.id === siblingId)) {
          gateAgents.add(siblingId);
        }
      }
    }
  }

  // 3. Parent auditor supervising this agent directly, or feedback loop connecting with an auditor
  for (const edge of snapshot.edges || []) {
    if (edge.target === agent.id && auditors.some((a) => a.id === edge.source)) {
      gateAgents.add(edge.source);
    }
    if (edge.kind === 'feedback') {
      if (edge.source === agent.id && auditors.some((a) => a.id === edge.target)) {
        gateAgents.add(edge.target);
      } else if (edge.target === agent.id && auditors.some((a) => a.id === edge.source)) {
        gateAgents.add(edge.source);
      }
    }
  }
  for (const loop of agent.feedbackLoops || []) {
    if (auditors.some((a) => a.id === loop.target)) {
      gateAgents.add(loop.target);
    }
  }

  const list = Array.from(gateAgents);
  if (list.length > 0) {
    return {
      gated: true,
      gateAgents: list,
      label: `✓ ${list.join(', ')}`,
    };
  }

  return {
    gated: false,
    gateAgents: [],
    label: '⚠ Ungated',
  };
}

export function buildPermissionsMatrix(snapshot: WorkspaceSnapshot): GuardrailMatrixRow[] {
  const rules = snapshot.workspaceRules || [];

  return snapshot.agents.map((agent) => {
    const alignmentMap = analyzeAgentRulesAlignment(agent, rules);
    let alignedCount = 0;
    let overriddenCount = 0;
    for (const status of Object.values(alignmentMap)) {
      if (status === 'referenced') {
        alignedCount += 1;
      } else if (status === 'overridden') {
        overriddenCount += 1;
      }
    }

    let rulesAlignment: GuardrailMatrixRow['rulesAlignment'];
    if (rules.length === 0) {
      rulesAlignment = {
        status: 'no-rules',
        alignedCount: 0,
        overriddenCount: 0,
        totalRules: 0,
        label: 'No rules.md',
      };
    } else if (overriddenCount > 0) {
      rulesAlignment = {
        status: 'override',
        alignedCount,
        overriddenCount,
        totalRules: rules.length,
        label: `⚠ ${overriddenCount} override`,
      };
    } else if (alignedCount > 0) {
      rulesAlignment = {
        status: 'aligned',
        alignedCount,
        overriddenCount: 0,
        totalRules: rules.length,
        label: `${alignedCount}/${rules.length} aligned`,
      };
    } else {
      rulesAlignment = {
        status: 'partial',
        alignedCount: 0,
        overriddenCount: 0,
        totalRules: rules.length,
        label: `0/${rules.length} cited`,
      };
    }

    const fileWriteScope = classifyFileWriteScope(agent);
    const destructiveMcpAccess = classifyDestructiveMcps(agent, snapshot);
    const auditorGate = classifyAuditorGate(agent, snapshot);

    const gapReasons: string[] = [];
    if (
      agent.role === 'worker' &&
      !auditorGate.gated &&
      (destructiveMcpAccess.hasDestructive || fileWriteScope === 'broad')
    ) {
      gapReasons.push(
        destructiveMcpAccess.hasDestructive
          ? `Worker has destructive MCP (${destructiveMcpAccess.servers.join(', ')}) without an Auditor gate`
          : 'Worker has broad file-write scope without an Auditor gate'
      );
    }
    if (rulesAlignment.status === 'override') {
      gapReasons.push('Prompt overrides workspace rules.md');
    }

    const row: GuardrailMatrixRow = {
      agentId: agent.id,
      agentName: agent.name,
      role: agent.role,
      rulesAlignment,
      fileWriteScope,
      destructiveMcpAccess,
      auditorGate,
      hasSecurityGap: gapReasons.length > 0,
    };
    if (gapReasons.length > 0) {
      row.gapReason = gapReasons.join('; ');
    }
    return row;
  });
}
