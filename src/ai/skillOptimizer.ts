import * as fs from 'fs/promises';
import {
  AgentNode,
  AgentRole,
  SkillComparisonAction,
  SkillComparisonEntry,
  SkillComparisonItemRef,
  SkillInfo,
  SkillOptimizationPlan,
  WorkspaceSnapshot,
} from '../types';
import { extractFrontmatter, normalizePosixPath } from '../parser/workspaceScanner';
import { estimateSkillTokens } from './teamRefiner';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'your', 'you',
  'are', 'not', 'but', 'all', 'any', 'can', 'will', 'have', 'has', 'had',
  'use', 'using', 'used', 'when', 'where', 'what', 'how', 'why', 'who',
  'agent', 'agents', 'skill', 'skills', 'task', 'tasks', 'work', 'working',
  'code', 'file', 'files', 'project', 'projects', 'system', 'systems',
  'build', 'create', 'make', 'help', 'guide', 'expert', 'pro', 'best',
  'practices', 'patterns', 'modern', 'production', 'ready', 'tool', 'tools',
  'must', 'should', 'always', 'never', 'only', 'also', 'more', 'most',
  'each', 'other', 'their', 'them', 'they', 'our', 'about', 'after', 'before',
]);

const ROLE_AFFINITY_TERMS: Record<AgentRole, string[]> = {
  orchestrator: [
    'architect', 'architecture', 'planning', 'plan', 'orchestrat', 'workflow',
    'breakdown', 'spec', 'prd', 'roadmap', 'manager', 'coordination', 'review',
    'adr', 'decision', 'design', 'decomposition', 'delegat',
  ],
  auditor: [
    'audit', 'auditor', 'review', 'reviewer', 'security', 'qa', 'test', 'testing',
    'tester', 'playwright', 'vitest', 'jest', 'cypress', 'lint', 'accessibility',
    'a11y', 'wcag', 'compliance', 'verification', 'verify', 'pentest', 'vuln',
    'static', 'guardrail', 'quality', 'bug', 'debug',
  ],
  worker: [
    'implement', 'developer', 'engineer', 'frontend', 'backend', 'fullstack',
    'react', 'nextjs', 'flutter', 'dart', 'typescript', 'python', 'rust', 'go',
    'node', 'api', 'database', 'sql', 'postgres', 'supabase', 'css', 'tailwind',
    'ui', 'ux', 'mobile', 'docker', 'terraform', 'aws', 'azure', 'graphql',
  ],
};

export interface ScoredSkillCandidate {
  skill: SkillInfo;
  rawScore: number;
  relevanceScore: number; // 0..100
  tokenEstimate: number;
  matchedTerms: string[];
  snippet: string;
}

export interface SkillOptimizerTransports {
  lmFn?: (prompt: string) => Promise<string | null>;
  cliFn?: (prompt: string, workspaceRoot: string) => Promise<string>;
}

const SHORT_TECH_TOKENS = new Set([
  'qa', 'ui', 'ux', 'ai', 'ml', 'go', 'ts', 'js', 'py', 'db', 'ci', 'cd', 'k8', 'c#', 'r',
]);

function tokenizeText(text: string): string[] {
  return (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9+#._/-]+/g, ' ')
    .split(/[\s/_.-]+/)
    .map((t) => t.trim())
    .filter((t) => (t.length >= 3 || SHORT_TECH_TOKENS.has(t)) && !STOP_WORDS.has(t));
}

function extractBigrams(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length - 1; i++) {
    out.push(`${tokens[i]} ${tokens[i + 1]}`);
  }
  return out;
}

function extractAgentDomainProfile(
  agent: AgentNode,
  rulesContent?: string
): {
  titleTokens: Set<string>;
  bodyTokens: Set<string>;
  bigrams: Set<string>;
  role: AgentRole;
} {
  const { body } = extractFrontmatter(agent.rawContent || '');
  const titleTokens = new Set(tokenizeText(`${agent.id} ${agent.name}`));
  const bodyTokens = new Set([
    ...tokenizeText(body),
    ...tokenizeText(rulesContent || ''),
  ]);
  const allOrdered = tokenizeText(`${agent.id} ${agent.name} ${body}`);
  const bigrams = new Set(extractBigrams(allOrdered));

  return {
    titleTokens,
    bodyTokens,
    bigrams,
    role: agent.role,
  };
}

function computeSkillRawScore(
  skill: SkillInfo,
  profile: ReturnType<typeof extractAgentDomainProfile>
): { rawScore: number; matchedTerms: string[] } {
  const idTokens = new Set(tokenizeText(`${skill.id} ${skill.name}`));
  const descTokens = new Set(tokenizeText(`${skill.category} ${skill.description}`));
  const fullText = `${skill.id} ${skill.name} ${skill.category} ${skill.description}`.toLowerCase();
  const matched = new Set<string>();
  let score = 0;

  // 1. Direct match against agent title/ID (highest signal)
  for (const tok of profile.titleTokens) {
    if (idTokens.has(tok)) {
      score += 18;
      matched.add(tok);
    } else if (descTokens.has(tok)) {
      score += 9;
      matched.add(tok);
    } else if (tok.length >= 4 && fullText.includes(tok)) {
      score += 6;
      matched.add(tok);
    }
  }

  // 2. Match against agent prompt body & rules
  for (const tok of profile.bodyTokens) {
    if (profile.titleTokens.has(tok)) {
      continue;
    }
    if (idTokens.has(tok)) {
      score += 10;
      matched.add(tok);
    } else if (descTokens.has(tok)) {
      score += 4;
      matched.add(tok);
    }
  }

  // 3. Phrase/bigram bonus
  for (const bg of profile.bigrams) {
    if (fullText.includes(bg)) {
      score += 12;
      matched.add(bg);
    }
  }

  // 4. Role affinity bonus
  const roleTerms = ROLE_AFFINITY_TERMS[profile.role] || [];
  let roleHits = 0;
  for (const rt of roleTerms) {
    if (fullText.includes(rt)) {
      roleHits++;
      if (roleHits <= 3) {
        score += 5;
      }
    }
  }

  // 5. Small preference for workspace-local skills when tied, and penalty for missing files
  if (skill.scope === 'workspace') {
    score += 3;
  }
  if (!skill.exists) {
    score = Math.max(0, score - 15);
  }

  return { rawScore: score, matchedTerms: Array.from(matched).slice(0, 8) };
}

function normalizeRelevanceScore(rawScore: number, maxRawScore: number): number {
  if (rawScore <= 0) {
    return 0;
  }
  const denom = Math.max(36, maxRawScore);
  return Math.max(5, Math.min(99, Math.round((rawScore / denom) * 95)));
}

async function readSkillSnippet(skill: SkillInfo): Promise<string> {
  if (!skill.absolutePath || !skill.exists) {
    return skill.description || '';
  }
  try {
    const content = await fs.readFile(skill.absolutePath, 'utf8');
    const clean = content.replace(/\r\n/g, '\n').trim();
    return clean.slice(0, 650);
  } catch {
    return skill.description || '';
  }
}

function toComparisonRef(item: ScoredSkillCandidate): SkillComparisonItemRef {
  return {
    relativePath: item.skill.relativePath,
    absolutePath: item.skill.absolutePath || '',
    id: item.skill.id,
    name: item.skill.name || item.skill.id,
    scope: item.skill.scope === 'global' ? 'global' : 'workspace',
    category: item.skill.category || 'General',
    description: item.skill.description || '',
    tokenEstimate: item.tokenEstimate,
    relevanceScore: item.relevanceScore,
  };
}

function computeSkillOverlap(a: ScoredSkillCandidate, b: ScoredSkillCandidate): number {
  const tokensA = new Set(
    tokenizeText(`${a.skill.id} ${a.skill.name} ${a.skill.category} ${a.skill.description} ${a.snippet}`)
  );
  const tokensB = new Set(
    tokenizeText(`${b.skill.id} ${b.skill.name} ${b.skill.category} ${b.skill.description} ${b.snippet}`)
  );
  if (tokensA.size === 0 || tokensB.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) {
      intersection++;
    }
  }
  const union = tokensA.size + tokensB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

/**
 * Searches ALL workspace + computer skills in the snapshot, scores them against the agent,
 * and loads actual SKILL.md snippets for all current skills + top candidate skills.
 */
export async function searchAndScoreAllSkillsForAgent(
  agent: AgentNode,
  snapshot: WorkspaceSnapshot,
  rulesContent?: string,
  topCandidateLimit = 24
): Promise<{
  totalSkillsScanned: number;
  currentSkills: ScoredSkillCandidate[];
  topCandidates: ScoredSkillCandidate[];
  allByPath: Map<string, ScoredSkillCandidate>;
}> {
  const profile = extractAgentDomainProfile(agent, rulesContent);
  const catalogSkills = [
    ...(snapshot.allSkills || []),
    ...(snapshot.globalSkills || []),
  ];

  // Deduplicate catalog skills by normalized relativePath
  const uniqueSkills = new Map<string, SkillInfo>();
  for (const s of catalogSkills) {
    const key = normalizePosixPath(s.relativePath);
    if (!uniqueSkills.has(key)) {
      uniqueSkills.set(key, s);
    }
  }

  // Also ensure any currently attached skills on the agent are represented
  const attachedPaths = new Set<string>();
  for (const s of agent.skills || []) {
    const key = normalizePosixPath(s.relativePath);
    attachedPaths.add(key);
    if (!uniqueSkills.has(key)) {
      uniqueSkills.set(key, s);
    }
  }

  const scoredRaw: Array<{ skill: SkillInfo; rawScore: number; matchedTerms: string[] }> = [];
  let maxRaw = 0;

  for (const skill of uniqueSkills.values()) {
    const { rawScore, matchedTerms } = computeSkillRawScore(skill, profile);
    if (rawScore > maxRaw) {
      maxRaw = rawScore;
    }
    scoredRaw.push({ skill, rawScore, matchedTerms });
  }

  const currentRaw = scoredRaw.filter((entry) =>
    attachedPaths.has(normalizePosixPath(entry.skill.relativePath))
  );
  const candidateRaw = scoredRaw
    .filter((entry) => !attachedPaths.has(normalizePosixPath(entry.skill.relativePath)) && entry.skill.exists)
    .sort((a, b) => b.rawScore - a.rawScore || a.skill.id.localeCompare(b.skill.id))
    .slice(0, topCandidateLimit);

  // Read SKILL.md snippets in parallel for current skills + top candidates
  const [currentSkills, topCandidates] = await Promise.all([
    Promise.all(
      currentRaw.map(async (entry) => ({
        skill: entry.skill,
        rawScore: entry.rawScore,
        relevanceScore: normalizeRelevanceScore(entry.rawScore, maxRaw),
        tokenEstimate: estimateSkillTokens(entry.skill),
        matchedTerms: entry.matchedTerms,
        snippet: await readSkillSnippet(entry.skill),
      }))
    ),
    Promise.all(
      candidateRaw.map(async (entry) => ({
        skill: entry.skill,
        rawScore: entry.rawScore,
        relevanceScore: normalizeRelevanceScore(entry.rawScore, maxRaw),
        tokenEstimate: estimateSkillTokens(entry.skill),
        matchedTerms: entry.matchedTerms,
        snippet: await readSkillSnippet(entry.skill),
      }))
    ),
  ]);

  const allByPath = new Map<string, ScoredSkillCandidate>();
  for (const item of [...currentSkills, ...topCandidates]) {
    allByPath.set(normalizePosixPath(item.skill.relativePath), item);
  }

  return {
    totalSkillsScanned: uniqueSkills.size,
    currentSkills,
    topCandidates,
    allByPath,
  };
}

export function buildSkillComparisonPrompt(
  agent: AgentNode,
  totalSkillsScanned: number,
  currentSkills: ScoredSkillCandidate[],
  topCandidates: ScoredSkillCandidate[],
  rulesContent?: string
): string {
  const { body } = extractFrontmatter(agent.rawContent || '');
  return [
    'You are the Antigravity Skill Optimizer & Comparator.',
    `We scanned all ${totalSkillsScanned} skills available across the workspace and the user's computer.`,
    'Your goal is to select the BEST possible set of skills for this agent by comparing its CURRENT skills against the TOP newly discovered candidate skills.',
    '',
    'For each relevant current skill and top candidate skill, decide whether:',
    '- "replace": A newly discovered skill is clearly BETTER / more focused than a current skill (specify both currentSkillPath and candidateSkillPath).',
    '- "keep_both": BOTH the current skill AND a newly discovered skill are better TOGETHER because they cover complementary parts of the agent\'s job (specify both currentSkillPath and candidateSkillPath).',
    '- "add": A newly discovered skill fills an important missing gap for this agent (specify candidateSkillPath).',
    '- "keep": A current skill is already strong and optimal with no better replacement (specify currentSkillPath).',
    '- "remove": A current skill is off-domain, redundant, or bloats token context without helping this agent (specify currentSkillPath).',
    '',
    'Strict Rules:',
    '1. NEVER invent or hallucinate skill paths. Every relativePath MUST come verbatim from CURRENT_SKILLS or TOP_CANDIDATE_SKILLS below.',
    '2. Aim for a focused, high-impact final skill set (ideally 2 to 4 skills, max 5 when keep_both is justified).',
    '3. Keep explanations crisp (1-2 sentences) explaining specifically WHY the new skill is better, OR WHY both together are better.',
    '4. Return ONLY valid JSON matching this schema (no markdown commentary outside JSON):',
    '{',
    '  "summary": "2-sentence overview of the best skill strategy for this agent",',
    '  "comparisons": [',
    '    {',
    '      "action": "replace" | "keep_both" | "add" | "keep" | "remove",',
    '      "verdictLabel": "Short label e.g. Replace with better match | Keep both (complementary) | Add missing capability | Keep current | Remove off-domain",',
    '      "currentSkillPath": "optional relativePath from CURRENT_SKILLS",',
    '      "candidateSkillPath": "optional relativePath from TOP_CANDIDATE_SKILLS",',
    '      "reason": "Specific comparison of why the new skill is better or why both together are better"',
    '    }',
    '  ],',
    '  "recommendedSkillPaths": ["final ordered list of best relativePaths for this agent"]',
    '}',
    '',
    `TARGET_AGENT: ${JSON.stringify({
      id: agent.id,
      name: agent.name,
      role: agent.role,
      supervised_by: agent.supervisedBy,
      delegates_to: agent.delegatesTo,
      collaborates_with: agent.collaboratesWith || [],
      promptBody: body.slice(0, 1400),
    })}`,
    '',
    `WORKSPACE_RULES: ${rulesContent ? rulesContent.slice(0, 600) : '(none)'}`,
    '',
    `CURRENT_SKILLS (${currentSkills.length}): ${JSON.stringify(
      currentSkills.map((c) => ({
        relativePath: c.skill.relativePath,
        id: c.skill.id,
        name: c.skill.name,
        category: c.skill.category,
        scope: c.skill.scope,
        tokenEstimate: c.tokenEstimate,
        relevanceScore: c.relevanceScore,
        snippet: c.snippet.slice(0, 320),
      }))
    )}`,
    '',
    `TOP_CANDIDATE_SKILLS (${topCandidates.length} best matches out of ${totalSkillsScanned} scanned): ${JSON.stringify(
      topCandidates.map((c) => ({
        relativePath: c.skill.relativePath,
        id: c.skill.id,
        name: c.skill.name,
        category: c.skill.category,
        scope: c.skill.scope,
        tokenEstimate: c.tokenEstimate,
        relevanceScore: c.relevanceScore,
        matchedTerms: c.matchedTerms,
        snippet: c.snippet.slice(0, 280),
      }))
    )}`,
  ].join('\n');
}

function defaultVerdictLabel(action: SkillComparisonAction): string {
  switch (action) {
    case 'replace':
      return 'Replace with better skill';
    case 'keep_both':
      return 'Keep both (complementary)';
    case 'add':
      return 'Add new skill';
    case 'keep':
      return 'Keep current skill';
    case 'remove':
      return 'Remove off-domain skill';
  }
}

function resolveCatalogCandidate(
  rawPath: unknown,
  allByPath: Map<string, ScoredSkillCandidate>,
  snapshot: WorkspaceSnapshot
): ScoredSkillCandidate | null {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return null;
  }
  const normalized = normalizePosixPath(rawPath.trim());
  const exact = allByPath.get(normalized);
  if (exact) {
    return exact;
  }
  const lower = normalized.toLowerCase();
  for (const [k, v] of allByPath.entries()) {
    if (k.toLowerCase() === lower || v.skill.id.toLowerCase() === lower) {
      return v;
    }
  }
  // Also allow matching any valid skill in full snapshot (workspace + computer) if Gemini referenced by id
  const found = [...(snapshot.allSkills || []), ...(snapshot.globalSkills || [])].find(
    (s) =>
      normalizePosixPath(s.relativePath).toLowerCase() === lower ||
      s.id.toLowerCase() === lower
  );
  if (!found) {
    return null;
  }
  return {
    skill: found,
    rawScore: 20,
    relevanceScore: 55,
    tokenEstimate: estimateSkillTokens(found),
    matchedTerms: [],
    snippet: found.description || '',
  };
}

export function parseSkillComparisonResponse(
  rawText: string,
  agent: AgentNode,
  totalSkillsScanned: number,
  currentSkills: ScoredSkillCandidate[],
  allByPath: Map<string, ScoredSkillCandidate>,
  snapshot: WorkspaceSnapshot,
  source: 'vscode-lm' | 'agy-gemini'
): SkillOptimizationPlan | null {
  const trimmed = rawText.trim();
  const fenceMatch = /```(?:json)?\r?\n([\s\S]*?)\r?\n```/i.exec(trimmed);
  const jsonText = fenceMatch ? fenceMatch[1].trim() : trimmed;
  const firstBrace = jsonText.indexOf('{');
  const lastBrace = jsonText.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) {
    return null;
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(jsonText.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }

  const rawComparisons = Array.isArray(parsed.comparisons) ? parsed.comparisons : [];
  const validActions = new Set<SkillComparisonAction>(['replace', 'keep_both', 'add', 'keep', 'remove']);
  const comparisons: SkillComparisonEntry[] = [];
  const seenKeys = new Set<string>();

  for (let i = 0; i < rawComparisons.length; i++) {
    const item = rawComparisons[i];
    if (!item || typeof item !== 'object') {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const action = typeof rec.action === 'string' ? (rec.action.trim().toLowerCase() as SkillComparisonAction) : null;
    if (!action || !validActions.has(action)) {
      continue;
    }

    const currentItem = resolveCatalogCandidate(
      rec.currentSkillPath ?? rec.current_skill_path ?? rec.currentSkill,
      allByPath,
      snapshot
    );
    const candidateItem = resolveCatalogCandidate(
      rec.candidateSkillPath ?? rec.candidate_skill_path ?? rec.candidateSkill,
      allByPath,
      snapshot
    );

    if ((action === 'replace' || action === 'keep_both') && (!currentItem || !candidateItem)) {
      continue;
    }
    if (action === 'add' && !candidateItem) {
      continue;
    }
    if ((action === 'keep' || action === 'remove') && !currentItem) {
      continue;
    }
    if (
      currentItem &&
      candidateItem &&
      normalizePosixPath(currentItem.skill.relativePath) === normalizePosixPath(candidateItem.skill.relativePath)
    ) {
      continue;
    }

    const dedupeKey = `${action}::${currentItem?.skill.relativePath || ''}::${candidateItem?.skill.relativePath || ''}`;
    if (seenKeys.has(dedupeKey)) {
      continue;
    }
    seenKeys.add(dedupeKey);

    const verdictLabel =
      typeof rec.verdictLabel === 'string' && rec.verdictLabel.trim()
        ? rec.verdictLabel.trim()
        : defaultVerdictLabel(action);
    const reason =
      typeof rec.reason === 'string' && rec.reason.trim()
        ? rec.reason.trim()
        : `Recommended action: ${verdictLabel}.`;

    comparisons.push({
      id: `cmp-${i + 1}`,
      action,
      verdictLabel,
      ...(currentItem ? { currentSkill: toComparisonRef(currentItem) } : {}),
      ...(candidateItem ? { candidateSkill: toComparisonRef(candidateItem) } : {}),
      reason,
      recommendedByDefault: action !== 'keep',
    });
  }

  if (comparisons.length === 0) {
    return null;
  }

  // Compute validated recommendedSkillPaths from Gemini's list or from comparisons
  const recommendedPaths: string[] = [];
  const seenRec = new Set<string>();
  const rawRecs = Array.isArray(parsed.recommendedSkillPaths) ? parsed.recommendedSkillPaths : [];
  for (const r of rawRecs) {
    const resolved = resolveCatalogCandidate(r, allByPath, snapshot);
    if (resolved) {
      const p = resolved.skill.relativePath;
      if (!seenRec.has(p)) {
        seenRec.add(p);
        recommendedPaths.push(p);
      }
    }
  }

  if (recommendedPaths.length === 0) {
    const resulting = new Set<string>(currentSkills.map((c) => c.skill.relativePath));
    for (const cmp of comparisons) {
      if (cmp.action === 'replace' && cmp.currentSkill && cmp.candidateSkill) {
        resulting.delete(cmp.currentSkill.relativePath);
        resulting.add(cmp.candidateSkill.relativePath);
      } else if (cmp.action === 'keep_both' && cmp.candidateSkill) {
        resulting.add(cmp.candidateSkill.relativePath);
      } else if (cmp.action === 'add' && cmp.candidateSkill) {
        resulting.add(cmp.candidateSkill.relativePath);
      } else if (cmp.action === 'remove' && cmp.currentSkill) {
        resulting.delete(cmp.currentSkill.relativePath);
      }
    }
    recommendedPaths.push(...resulting);
  }

  const summary =
    typeof parsed.summary === 'string' && parsed.summary.trim()
      ? parsed.summary.trim()
      : `Scanned ${totalSkillsScanned} skills and identified ${comparisons.length} comparison decision(s) for ${agent.name}.`;

  return {
    agentId: agent.id,
    agentName: agent.name,
    totalSkillsScanned,
    summary,
    comparisons,
    recommendedSkillPaths: recommendedPaths.slice(0, 5),
    source,
  };
}

/**
 * Deterministic local comparator used when Gemini LM/CLI is unavailable.
 * Compares every current skill against top computer/workspace candidates to decide
 * replace vs keep_both vs add vs keep vs remove.
 */
export function buildFallbackSkillOptimizationPlan(
  agent: AgentNode,
  totalSkillsScanned: number,
  currentSkills: ScoredSkillCandidate[],
  topCandidates: ScoredSkillCandidate[],
  fallbackReason?: string
): SkillOptimizationPlan {
  const comparisons: SkillComparisonEntry[] = [];
  const usedCandidates = new Set<string>();
  const handledCurrents = new Set<string>();
  const finalSkillPaths = new Set<string>(currentSkills.map((c) => c.skill.relativePath));

  // Filter viable candidates that actually match the agent
  const strongCandidates = topCandidates.filter((c) => c.relevanceScore >= 35).slice(0, 6);

  // 1. Head-to-head comparison against each current skill
  for (const cur of currentSkills) {
    let bestReplace: { cand: ScoredSkillCandidate; overlap: number; scoreGap: number } | null = null;
    let bestComplementary: { cand: ScoredSkillCandidate; overlap: number } | null = null;

    for (const cand of strongCandidates) {
      if (usedCandidates.has(cand.skill.relativePath)) {
        continue;
      }
      const overlap = computeSkillOverlap(cur, cand);
      const sameCategory =
        cur.skill.category &&
        cand.skill.category &&
        cur.skill.category.toLowerCase() !== 'general' &&
        cur.skill.category.toLowerCase() === cand.skill.category.toLowerCase();
      const scoreGap = cand.relevanceScore - cur.relevanceScore;

      // Replace if overlapping domain or weak current skill AND candidate scores significantly higher
      if ((overlap >= 0.2 || sameCategory || cur.relevanceScore < 28) && scoreGap >= 10) {
        if (!bestReplace || cand.relevanceScore > bestReplace.cand.relevanceScore) {
          bestReplace = { cand, overlap, scoreGap };
        }
      } else if (
        cur.relevanceScore >= 35 &&
        cand.relevanceScore >= 50 &&
        overlap < 0.2 &&
        finalSkillPaths.size < 4
      ) {
        if (!bestComplementary || cand.relevanceScore > bestComplementary.cand.relevanceScore) {
          bestComplementary = { cand, overlap };
        }
      }
    }

    if (bestReplace) {
      const { cand } = bestReplace;
      usedCandidates.add(cand.skill.relativePath);
      handledCurrents.add(cur.skill.relativePath);
      finalSkillPaths.delete(cur.skill.relativePath);
      finalSkillPaths.add(cand.skill.relativePath);

      const matchedHint =
        cand.matchedTerms.length > 0 ? ` (matches: ${cand.matchedTerms.slice(0, 4).join(', ')})` : '';
      comparisons.push({
        id: `cmp-${comparisons.length + 1}`,
        action: 'replace',
        verdictLabel: 'Replace with better skill',
        currentSkill: toComparisonRef(cur),
        candidateSkill: toComparisonRef(cand),
        reason: `"${cand.skill.id}" scores higher for ${agent.name} (${cand.relevanceScore}% vs ${cur.relevanceScore}%)${matchedHint} and covers the same responsibility more directly.`,
        recommendedByDefault: true,
      });
    } else if (bestComplementary) {
      const { cand } = bestComplementary;
      usedCandidates.add(cand.skill.relativePath);
      handledCurrents.add(cur.skill.relativePath);
      finalSkillPaths.add(cand.skill.relativePath);

      const matchedHint =
        cand.matchedTerms.length > 0 ? ` (${cand.matchedTerms.slice(0, 3).join(', ')})` : '';
      comparisons.push({
        id: `cmp-${comparisons.length + 1}`,
        action: 'keep_both',
        verdictLabel: 'Keep both (complementary)',
        currentSkill: toComparisonRef(cur),
        candidateSkill: toComparisonRef(cand),
        reason: `Both skills are better together: "${cur.skill.id}" (${cur.relevanceScore}%) remains relevant while "${cand.skill.id}" (${cand.relevanceScore}%) adds complementary coverage${matchedHint}.`,
        recommendedByDefault: true,
      });
    } else if (cur.relevanceScore < 20 && currentSkills.length > 1) {
      handledCurrents.add(cur.skill.relativePath);
      finalSkillPaths.delete(cur.skill.relativePath);
      comparisons.push({
        id: `cmp-${comparisons.length + 1}`,
        action: 'remove',
        verdictLabel: 'Remove off-domain skill',
        currentSkill: toComparisonRef(cur),
        reason: `"${cur.skill.id}" has low relevance (${cur.relevanceScore}%) to ${agent.name}'s role and adds ~${cur.tokenEstimate} tokens of context overhead.`,
        recommendedByDefault: true,
      });
    } else {
      handledCurrents.add(cur.skill.relativePath);
      comparisons.push({
        id: `cmp-${comparisons.length + 1}`,
        action: 'keep',
        verdictLabel: 'Keep current skill',
        currentSkill: toComparisonRef(cur),
        reason: `"${cur.skill.id}" (${cur.relevanceScore}% match) is already well aligned with ${agent.name}'s tasks.`,
        recommendedByDefault: false,
      });
    }
  }

  // 2. Add top unused candidates if agent has room (< 3 skills)
  for (const cand of strongCandidates) {
    if (finalSkillPaths.size >= 3) {
      break;
    }
    if (usedCandidates.has(cand.skill.relativePath)) {
      continue;
    }
    usedCandidates.add(cand.skill.relativePath);
    finalSkillPaths.add(cand.skill.relativePath);
    const matchedHint =
      cand.matchedTerms.length > 0 ? ` (matches: ${cand.matchedTerms.slice(0, 4).join(', ')})` : '';
    comparisons.push({
      id: `cmp-${comparisons.length + 1}`,
      action: 'add',
      verdictLabel: 'Add new skill',
      candidateSkill: toComparisonRef(cand),
      reason: `"${cand.skill.id}" (${cand.relevanceScore}% match) fills an uncovered capability gap for ${agent.name}${matchedHint}.`,
      recommendedByDefault: true,
    });
  }

  const actionableCount = comparisons.filter((c) => c.action !== 'keep').length;
  const summary =
    actionableCount > 0
      ? `Scanned ${totalSkillsScanned} skills across workspace & computer and found ${actionableCount} improvement(s) for ${agent.name}.`
      : `Scanned ${totalSkillsScanned} skills across workspace & computer — ${agent.name}'s current skills are already optimal.`;

  return {
    agentId: agent.id,
    agentName: agent.name,
    totalSkillsScanned,
    summary,
    comparisons,
    recommendedSkillPaths: Array.from(finalSkillPaths).slice(0, 5),
    source: 'fallback',
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}

export async function optimizeAgentSkillsWithAi(
  agent: AgentNode,
  snapshot: WorkspaceSnapshot,
  rulesContent?: string,
  transports?: SkillOptimizerTransports
): Promise<SkillOptimizationPlan> {
  const { totalSkillsScanned, currentSkills, topCandidates, allByPath } =
    await searchAndScoreAllSkillsForAgent(agent, snapshot, rulesContent, 24);

  const prompt = buildSkillComparisonPrompt(
    agent,
    totalSkillsScanned,
    currentSkills,
    topCandidates,
    rulesContent
  );

  let lastError: string | undefined;

  if (transports?.lmFn) {
    try {
      const lmOut = await transports.lmFn(prompt);
      if (lmOut) {
        const parsed = parseSkillComparisonResponse(
          lmOut,
          agent,
          totalSkillsScanned,
          currentSkills,
          allByPath,
          snapshot,
          'vscode-lm'
        );
        if (parsed) {
          return parsed;
        }
        lastError = 'Gemini LM returned an unexpected skill comparison format.';
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  if (transports?.cliFn) {
    try {
      const cliOut = await transports.cliFn(prompt, snapshot.workspaceRoot);
      if (cliOut) {
        const parsed = parseSkillComparisonResponse(
          cliOut,
          agent,
          totalSkillsScanned,
          currentSkills,
          allByPath,
          snapshot,
          'agy-gemini'
        );
        if (parsed) {
          return parsed;
        }
        lastError = 'Antigravity CLI returned an unexpected skill comparison format.';
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  return buildFallbackSkillOptimizationPlan(
    agent,
    totalSkillsScanned,
    currentSkills,
    topCandidates,
    lastError
  );
}
