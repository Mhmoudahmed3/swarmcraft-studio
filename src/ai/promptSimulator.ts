import {
  AgentEdge,
  AgentNode,
  PromptSimulationResult,
  SimulationStep,
  WorkspaceSnapshot,
} from '../types';
import { extractFrontmatter } from '../parser/workspaceScanner';

/**
 * Language-neutral English stop words only.
 * Zero domain, tech-stack, department, or agent-name keywords are hardcoded.
 */
const SIM_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'add',
  'create', 'make', 'build', 'write', 'implement', 'update', 'fix', 'use', 'using',
  'all', 'new', 'please', 'should', 'will', 'can', 'need', 'want', 'how', 'are',
  'was', 'were', 'been', 'has', 'have', 'had', 'not', 'but', 'you', 'our', 'their',
  'about', 'over', 'under', 'also', 'then', 'than', 'when', 'where', 'what', 'which',
  'who', 'run', 'get', 'set', 'one', 'two', 'out', 'via', 'per', 'any', 'both',
]);

const SUBTREE_DECAY = 0.85;
const WORKER_SCOPE_THRESHOLD_RATIO = 0.65;

const UI_DESIGN_PROMPT_RE =
  /\b(ui|ux|design|screen|screens|page|pages|layout|wireframe|mockup|prototype|visual|figma|theme|style|component|view|interface|dashboard|modal|form)\b/i;
const DESIGN_WORKER_RE =
  /\b(design|designer|ui|ux|wireframe|mockup|prototype|visual|figma)\b/i;
const BUILD_WORKER_RE =
  /\b(frontend|backend|fullstack|engineer|developer|coder|api|database|server|devops)\b/i;

function lightStem(token: string): string {
  if (token.length >= 5 && token.endsWith('ies')) {
    return token.slice(0, -3) + 'y';
  }
  if (token.length >= 5 && token.endsWith('ing')) {
    return token.slice(0, -3);
  }
  if (token.length >= 4 && token.endsWith('es') && !token.endsWith('ses')) {
    return token.slice(0, -2);
  }
  if (token.length >= 4 && token.endsWith('s') && !token.endsWith('ss') && !token.endsWith('us') && !token.endsWith('is')) {
    return token.slice(0, -1);
  }
  return token;
}

function tokenize(text: string): string[] {
  if (!text) {
    return [];
  }
  const raw = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !SIM_STOP_WORDS.has(t));

  const out: string[] = [];
  for (const tok of raw) {
    out.push(tok);
    const stemmed = lightStem(tok);
    if (stemmed !== tok && stemmed.length >= 2 && !SIM_STOP_WORDS.has(stemmed)) {
      out.push(stemmed);
    }
  }
  return out;
}

function tokenizeUnique(text: string): string[] {
  return Array.from(new Set(tokenize(text)));
}

function buildAgentDocumentTerms(agent: AgentNode): Map<string, number> {
  const bodyOnly = extractFrontmatter(agent.rawContent || '').body;
  const weightedParts: Array<{ text: string; weight: number }> = [
    { text: agent.id.replace(/[-_]/g, ' '), weight: 3.0 },
    { text: agent.name, weight: 3.0 },
    { text: agent.role, weight: 1.0 },
    { text: bodyOnly, weight: 1.0 },
    { text: (agent.mcpServers || []).join(' '), weight: 2.0 },
  ];

  for (const skill of agent.skills || []) {
    weightedParts.push({
      text: `${skill.id} ${skill.name} ${skill.category} ${skill.description}`,
      weight: 2.5,
    });
  }

  const tf = new Map<string, number>();
  for (const part of weightedParts) {
    const tokens = tokenize(part.text);
    for (const tok of tokens) {
      tf.set(tok, (tf.get(tok) ?? 0) + part.weight);
    }
  }
  return tf;
}

export interface SimulatePromptOptions {
  simulateTestFailure?: boolean;
}

export function simulatePromptRouting(
  prompt: string,
  snapshot: WorkspaceSnapshot,
  options?: SimulatePromptOptions
): PromptSimulationResult {
  const cleanPrompt = prompt.trim();
  const agents = snapshot.agents || [];
  const edges = snapshot.edges || [];
  const simulateTestFailure = Boolean(options?.simulateTestFailure);

  if (!cleanPrompt || agents.length === 0) {
    return {
      prompt: cleanPrompt,
      steps: [],
      summary: agents.length === 0 ? 'No agents available in workspace.' : 'Enter a prompt to simulate routing.',
      ...(simulateTestFailure ? { simulatedFailure: true } : {}),
    };
  }

  const byId = new Map<string, AgentNode>(agents.map((a) => [a.id, a]));
  const promptTokens = tokenizeUnique(cleanPrompt);

  // ---------------------------------------------------------------------------
  // 1. Dynamic TF-IDF Corpus (100% data-driven from workspace agents)
  // ---------------------------------------------------------------------------
  const docCount = agents.length;
  const docFreq = new Map<string, number>();
  const agentDocs = new Map<string, Map<string, number>>();

  for (const agent of agents) {
    const tf = buildAgentDocumentTerms(agent);
    agentDocs.set(agent.id, tf);
    for (const term of tf.keys()) {
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    }
  }

  const ownScores = new Map<string, number>();
  const ownMatchedTokens = new Map<string, Set<string>>();

  for (const agent of agents) {
    const tf = agentDocs.get(agent.id)!;
    let total = 0;
    const matched = new Set<string>();
    for (const term of promptTokens) {
      const freq = tf.get(term) ?? 0;
      if (freq <= 0) {
        continue;
      }
      const df = docFreq.get(term) ?? 1;
      const idf = Math.log(1 + docCount / df) + 0.5;
      total += Math.min(freq, 8) * idf;
      matched.add(term);
    }
    ownScores.set(agent.id, Math.round(total * 100) / 100);
    ownMatchedTokens.set(agent.id, matched);
  }

  // ---------------------------------------------------------------------------
  // Build Graph Adjacency Structures
  // ---------------------------------------------------------------------------
  const isDelegationEdge = (e: AgentEdge): boolean => !e.kind || e.kind === 'delegation';
  const supChildren = new Map<string, string[]>();
  const supParents = new Map<string, string[]>();
  const supEdgeLookup = new Map<string, AgentEdge>();
  const feedbackEdges: AgentEdge[] = [];
  const coworkerEdges: AgentEdge[] = [];

  for (const a of agents) {
    supChildren.set(a.id, []);
    supParents.set(a.id, []);
  }

  const addSupLink = (parentId: string, childId: string, edge?: AgentEdge) => {
    if (parentId === childId || !byId.has(parentId) || !byId.has(childId)) {
      return;
    }
    const kids = supChildren.get(parentId)!;
    if (!kids.includes(childId)) {
      kids.push(childId);
    }
    const pars = supParents.get(childId)!;
    if (!pars.includes(parentId)) {
      pars.push(parentId);
    }
    if (edge) {
      supEdgeLookup.set(`${parentId}->${childId}`, edge);
    }
  };

  for (const edge of edges) {
    if (edge.kind === 'feedback') {
      feedbackEdges.push(edge);
    } else if (edge.kind === 'coworker') {
      coworkerEdges.push(edge);
    } else if (isDelegationEdge(edge)) {
      addSupLink(edge.source, edge.target, edge);
    }
  }

  // Also ensure supervisedBy / delegatesTo fields are reflected even if edges list was partial
  for (const a of agents) {
    if (a.supervisedBy && byId.has(a.supervisedBy)) {
      addSupLink(a.supervisedBy, a.id);
    }
    for (const childId of a.delegatesTo || []) {
      if (byId.has(childId)) {
        addSupLink(a.id, childId);
      }
    }
    // Also ensure agent.collaboratesWith is reflected in coworkerEdges if missing
    for (const peerId of a.collaboratesWith || []) {
      if (
        peerId !== a.id &&
        byId.has(peerId) &&
        !coworkerEdges.some(
          (e) =>
            (e.source === a.id && e.target === peerId) ||
            (e.source === peerId && e.target === a.id)
        )
      ) {
        coworkerEdges.push({
          id: `${a.id}<->${peerId}`,
          source: a.id,
          target: peerId,
          kind: 'coworker',
        });
      }
    }
    // Also ensure agent.feedbackLoops are reflected if missing
    for (const lp of a.feedbackLoops || []) {
      if (
        lp.target !== a.id &&
        byId.has(lp.target) &&
        !feedbackEdges.some((e) => e.source === a.id && e.target === lp.target)
      ) {
        feedbackEdges.push({
          id: `${a.id}~>${lp.target}`,
          source: a.id,
          target: lp.target,
          kind: 'feedback',
          trigger: lp.trigger,
          action: lp.action,
          maxRetries: lp.maxRetries,
          onMaxRetries: lp.onMaxRetries,
        });
      }
    }
  }

  // Score optional edge condition match against prompt tokens
  const scoreEdgeConditionBonus = (edge?: AgentEdge): number => {
    if (!edge) {
      return 0;
    }
    const condText = edge.condition || edge.trigger;
    if (!condText) {
      return 0;
    }
    const condTokens = tokenizeUnique(condText.replace(/^on:\s*/i, ''));
    let hits = 0;
    for (const ct of condTokens) {
      if (promptTokens.includes(ct)) {
        hits++;
      }
    }
    return hits > 0 ? hits * 1.5 : 0;
  };

  // ---------------------------------------------------------------------------
  // Subtree TF-IDF Roll-Up (Bottom-Up with Cycle Protection)
  // effectiveScore(node) = ownScore(node) + decay * max(effectiveScore(child) for non-auditor children)
  // ---------------------------------------------------------------------------
  const effectiveScores = new Map<string, number>();
  const effectiveMatchedTokens = new Map<string, Set<string>>();
  const visiting = new Set<string>();

  const computeEffectiveScore = (nodeId: string): number => {
    if (effectiveScores.has(nodeId)) {
      return effectiveScores.get(nodeId)!;
    }
    if (visiting.has(nodeId)) {
      return ownScores.get(nodeId) ?? 0;
    }
    visiting.add(nodeId);

    const own = ownScores.get(nodeId) ?? 0;
    const mergedTokens = new Set<string>(ownMatchedTokens.get(nodeId) ?? []);
    const nonAuditorKids = (supChildren.get(nodeId) ?? []).filter(
      (cid) => byId.get(cid)?.role !== 'auditor'
    );

    let maxChildScore = 0;
    for (const childId of nonAuditorKids) {
      const childScore = computeEffectiveScore(childId);
      if (childScore > maxChildScore) {
        maxChildScore = childScore;
      }
      const childToks = effectiveMatchedTokens.get(childId);
      if (childToks) {
        for (const t of childToks) {
          mergedTokens.add(t);
        }
      }
    }

    visiting.delete(nodeId);
    const eff = Math.round((own + SUBTREE_DECAY * maxChildScore) * 100) / 100;
    effectiveScores.set(nodeId, eff);
    effectiveMatchedTokens.set(nodeId, mergedTokens);
    return eff;
  };

  for (const a of agents) {
    computeEffectiveScore(a.id);
  }

  // Helper: check if a subtree contains at least one WORKER
  const subtreeHasWorker = (nodeId: string, seen = new Set<string>()): boolean => {
    if (seen.has(nodeId)) {
      return false;
    }
    seen.add(nodeId);
    const node = byId.get(nodeId);
    if (!node) {
      return false;
    }
    if (node.role === 'worker') {
      return true;
    }
    for (const cid of supChildren.get(nodeId) ?? []) {
      if (subtreeHasWorker(cid, seen)) {
        return true;
      }
    }
    return false;
  };

  // Helper: collect all workers in a node's subtree
  const collectSubtreeWorkers = (nodeId: string, seen = new Set<string>(), acc: AgentNode[] = []): AgentNode[] => {
    if (seen.has(nodeId)) {
      return acc;
    }
    seen.add(nodeId);
    const node = byId.get(nodeId);
    if (!node) {
      return acc;
    }
    if (node.role === 'worker') {
      acc.push(node);
    }
    for (const cid of supChildren.get(nodeId) ?? []) {
      collectSubtreeWorkers(cid, seen, acc);
    }
    return acc;
  };

  // Helper: dynamic relative fan-out selection over candidate branches
  const selectBranches = (parentId: string | null, candidateIds: string[]): string[] => {
    if (candidateIds.length === 0) {
      return [];
    }
    const ranked = candidateIds
      .map((cid) => {
        const edge = parentId ? supEdgeLookup.get(`${parentId}->${cid}`) : undefined;
        const score = Math.round(((effectiveScores.get(cid) ?? 0) + scoreEdgeConditionBonus(edge)) * 100) / 100;
        const matched = effectiveMatchedTokens.get(cid) ?? new Set<string>();
        const hasWorker = subtreeHasWorker(cid);
        return { id: cid, score, matched, hasWorker };
      })
      .sort((a, b) => {
        if (b.score !== a.score) {
          return b.score - a.score;
        }
        if (a.hasWorker !== b.hasWorker) {
          return a.hasWorker ? -1 : 1;
        }
        return a.id.localeCompare(b.id);
      });

    const topScore = ranked[0].score;
    if (topScore <= 0) {
      // Abstract/generic prompt fallback: select active worker-bearing branches cleanly (never auditor)
      const workerBranches = ranked.filter((r) => r.hasWorker);
      return (workerBranches.length > 0 ? workerBranches : ranked).map((r) => r.id);
    }

    const selected: string[] = [ranked[0].id];
    const coveredTokens = new Set<string>(ranked[0].matched);

    for (let i = 1; i < ranked.length; i++) {
      const cand = ranked[i];
      if (cand.score <= 0) {
        continue;
      }
      // Strict query-token coverage: only fan out to a secondary branch if it matches
      // at least one non-stopword query token that already-selected branches did NOT match.
      let coversDistinctToken = false;
      for (const tok of cand.matched) {
        if (!coveredTokens.has(tok)) {
          coversDistinctToken = true;
          break;
        }
      }
      if (coversDistinctToken) {
        selected.push(cand.id);
        for (const tok of cand.matched) {
          coveredTokens.add(tok);
        }
      }
    }

    return selected;
  };

  // Helper: tighter intra-scope worker selection (>= 0.65 * topWorkerScore) so weak incidental matches do not bleed in
  const selectWorkersInScope = (parentId: string | null, workerIds: string[]): string[] => {
    if (workerIds.length === 0) {
      return [];
    }
    const ranked = workerIds
      .map((cid) => {
        const edge = parentId ? supEdgeLookup.get(`${parentId}->${cid}`) : undefined;
        const score = Math.round(((effectiveScores.get(cid) ?? 0) + scoreEdgeConditionBonus(edge)) * 100) / 100;
        return { id: cid, score };
      })
      .sort((a, b) => {
        if (b.score !== a.score) {
          return b.score - a.score;
        }
        return a.id.localeCompare(b.id);
      });

    const topWorkerScore = ranked[0].score;
    if (topWorkerScore <= 0) {
      // Abstract/generic prompt fallback: keep active worker branches in scope
      return ranked.map((r) => r.id);
    }

    const threshold = WORKER_SCOPE_THRESHOLD_RATIO * topWorkerScore;
    return ranked.filter((r) => r.score >= threshold).map((r) => r.id);
  };

  const hasUiDesignPrompt = UI_DESIGN_PROMPT_RE.test(cleanPrompt);

  // Causal intra-squad phase priority: Design/UI/UX (0) ahead of Implementation/Build (1) when UI/design/screen keywords are present
  const getWorkerCausalPhase = (workerId: string): number => {
    if (!hasUiDesignPrompt) {
      return 1;
    }
    const w = byId.get(workerId);
    if (!w) {
      return 1;
    }
    const identityText = `${w.id.replace(/[-_]/g, ' ')} ${w.name} ${(w.skills || [])
      .map((s) => `${s.id} ${s.name} ${s.category}`)
      .join(' ')}`;
    const isDesign = DESIGN_WORKER_RE.test(identityText);
    const isBuild = BUILD_WORKER_RE.test(`${w.id.replace(/[-_]/g, ' ')} ${w.name}`);
    if (isDesign && !isBuild) {
      return 0;
    }
    return 1;
  };

  const compareReadyWorkers = (a: string, b: string): number => {
    const phaseDiff = getWorkerCausalPhase(a) - getWorkerCausalPhase(b);
    if (phaseDiff !== 0) {
      return phaseDiff;
    }
    const scoreDiff = (effectiveScores.get(b) ?? 0) - (effectiveScores.get(a) ?? 0);
    if (scoreDiff !== 0) {
      return scoreDiff;
    }
    return a.localeCompare(b);
  };

  // Helper: topological sort for active workers using directed handoff edges first, then causal Design -> Build ordering
  const topoSortWorkers = (workerIds: string[]): string[] => {
    const idSet = new Set(workerIds);
    const inDeg = new Map<string, number>();
    const outAdj = new Map<string, string[]>();
    for (const id of workerIds) {
      inDeg.set(id, 0);
      outAdj.set(id, []);
    }

    for (const edge of edges) {
      if (!idSet.has(edge.source) || !idSet.has(edge.target) || edge.source === edge.target) {
        continue;
      }
      if (edge.kind === 'coworker') {
        continue;
      }
      if (edge.kind === 'feedback' && /\b(fail|reject|error|retry)\b/i.test(edge.trigger || '')) {
        continue;
      }
      const list = outAdj.get(edge.source)!;
      if (!list.includes(edge.target)) {
        list.push(edge.target);
        inDeg.set(edge.target, (inDeg.get(edge.target) ?? 0) + 1);
      }
    }

    const ready = workerIds
      .filter((id) => (inDeg.get(id) ?? 0) === 0)
      .sort(compareReadyWorkers);
    const ordered: string[] = [];

    while (ready.length > 0) {
      const cur = ready.shift()!;
      ordered.push(cur);
      for (const nxt of outAdj.get(cur) ?? []) {
        const nextDeg = (inDeg.get(nxt) ?? 1) - 1;
        inDeg.set(nxt, nextDeg);
        if (nextDeg === 0) {
          ready.push(nxt);
          ready.sort(compareReadyWorkers);
        }
      }
    }

    // Append any remaining nodes if there was a worker cycle
    for (const id of workerIds) {
      if (!ordered.includes(id)) {
        ordered.push(id);
      }
    }
    return ordered;
  };

  // ---------------------------------------------------------------------------
  // 2. Universal Root Entry Selection
  // ---------------------------------------------------------------------------
  let rootCandidates = agents
    .filter((a) => (supParents.get(a.id)?.length ?? 0) === 0 && a.supervisedBy === null)
    .map((a) => a.id);

  if (rootCandidates.length === 0) {
    const orchs = agents.filter((a) => a.role === 'orchestrator').map((a) => a.id);
    const nonAuditors = agents.filter((a) => a.role !== 'auditor').map((a) => a.id);
    rootCandidates = orchs.length > 0 ? orchs : nonAuditors.length > 0 ? nonAuditors : agents.map((a) => a.id);
  }

  // If multiple roots exist and some are non-auditors, prefer non-auditor roots as entry
  const nonAuditorRoots = rootCandidates.filter((id) => byId.get(id)?.role !== 'auditor');
  const effectiveRootPool = nonAuditorRoots.length > 0 ? nonAuditorRoots : rootCandidates;
  const entryRootIds = selectBranches(null, effectiveRootPool);

  // ---------------------------------------------------------------------------
  // 3 & 4. Role- & Edge-Driven 5-Phase Execution + Universal Test Failure (1x)
  // ---------------------------------------------------------------------------
  const steps: SimulationStep[] = [];
  const activeNodeIds = new Set<string>();
  const activeWorkerIds = new Set<string>();
  const executedAuditors = new Set<string>();
  const emittedReadyWorkers = new Set<string>();
  const traversedPeerBridges = new Set<string>();
  let failureSimulated = false;
  let anyAuditorExecuted = false;

  const pushStep = (opts: {
    agentId: string;
    reason: string;
    edgeId?: string;
    edgeKind?: AgentEdge['kind'];
    condition?: string;
    isRetryStep?: boolean;
    isPassStep?: boolean;
  }) => {
    const node = byId.get(opts.agentId);
    if (!node) {
      return;
    }
    activeNodeIds.add(node.id);
    if (node.role === 'worker') {
      activeWorkerIds.add(node.id);
    }
    steps.push({
      step: steps.length + 1,
      agentId: node.id,
      agentName: node.name,
      role: node.role,
      score: effectiveScores.get(node.id) ?? 0,
      reason: opts.reason,
      ...(opts.edgeId ? { edgeId: opts.edgeId } : {}),
      ...(opts.edgeKind ? { edgeKind: opts.edgeKind } : {}),
      ...(opts.condition ? { condition: opts.condition } : {}),
      ...(opts.isRetryStep ? { isRetryStep: true } : {}),
      ...(opts.isPassStep ? { isPassStep: true } : {}),
    });
  };

  const formatMatchedSuffix = (nodeId: string): string => {
    const toks = Array.from(ownMatchedTokens.get(nodeId) ?? []);
    if (toks.length === 0) {
      const subToks = Array.from(effectiveMatchedTokens.get(nodeId) ?? []);
      return subToks.length > 0 ? ` (subtree matched: ${subToks.slice(0, 4).join(', ')})` : '';
    }
    return ` (matched: ${toks.slice(0, 4).join(', ')})`;
  };

  const traversePeerBridgesForSet = (scopeActiveIds: Set<string>) => {
    for (const edge of coworkerEdges) {
      if (!scopeActiveIds.has(edge.source) || !scopeActiveIds.has(edge.target)) {
        continue;
      }
      const pairKey =
        edge.source < edge.target
          ? `${edge.source}::${edge.target}`
          : `${edge.target}::${edge.source}`;
      if (traversedPeerBridges.has(pairKey)) {
        continue;
      }
      traversedPeerBridges.add(pairKey);
      const srcNode = byId.get(edge.source)!;
      const dstNode = byId.get(edge.target)!;
      pushStep({
        agentId: dstNode.id,
        reason: `Horizontal peer bridge sync: ${srcNode.name} ⇄ ${dstNode.name}`,
        edgeId: edge.id,
        edgeKind: 'coworker',
        condition: 'peer sync',
      });
    }
  };

  const pickPrimaryWorkerId = (candidateWorkers: string[]): string | null => {
    const pool = candidateWorkers.length > 0 ? candidateWorkers : Array.from(activeWorkerIds);
    if (pool.length === 0) {
      return null;
    }
    const sorted = [...pool].sort((a, b) => {
      const diff = (effectiveScores.get(b) ?? 0) - (effectiveScores.get(a) ?? 0);
      if (diff !== 0) {
        return diff;
      }
      return a.localeCompare(b);
    });
    return sorted[0];
  };

  const triggerAuditorGate = (auditorId: string, scopeWorkers: string[], scopeLabel: string) => {
    if (executedAuditors.has(auditorId)) {
      return;
    }
    const auditor = byId.get(auditorId);
    if (!auditor) {
      return;
    }
    executedAuditors.add(auditorId);
    anyAuditorExecuted = true;

    const primaryWorkerId = pickPrimaryWorkerId(scopeWorkers);

    // Emit implementation_ready for EVERY active worker in this scope BEFORE invoking the auditor
    for (const wId of scopeWorkers) {
      if (emittedReadyWorkers.has(wId)) {
        continue;
      }
      const worker = byId.get(wId);
      if (!worker) {
        continue;
      }
      emittedReadyWorkers.add(wId);
      const workerFbEdge = feedbackEdges.find((e) => e.source === wId && e.target === auditorId);
      pushStep({
        agentId: worker.id,
        reason: `${worker.name} emits implementation_ready to ${auditor.name}`,
        edgeId: workerFbEdge?.id,
        edgeKind: workerFbEdge ? 'feedback' : undefined,
        condition: 'implementation_ready',
      });
    }

    const incomingFb = primaryWorkerId
      ? feedbackEdges.find((e) => e.source === primaryWorkerId && e.target === auditorId) ??
        feedbackEdges.find((e) => scopeWorkers.includes(e.source) && e.target === auditorId)
      : undefined;
    const incomingSup = Array.from(supEdgeLookup.values()).find((e) => e.target === auditorId);
    const entryEdge = incomingFb ?? incomingSup;

    // Universal Simulate Test Failure (1x) at the FIRST active AUDITOR
    if (simulateTestFailure && !failureSimulated) {
      failureSimulated = true;

      const scopeWorkerSet = new Set(scopeWorkers);
      const outgoingFromAuditor = feedbackEdges.filter((e) => e.source === auditorId);

      // Prefer outgoing feedback edges targeting active workers in this scope, ranked by highest-scoring primary worker
      const activeWorkerEdges = outgoingFromAuditor
        .filter((e) => byId.get(e.target)?.role === 'worker' && (scopeWorkerSet.has(e.target) || activeWorkerIds.has(e.target)))
        .sort((a, b) => {
          const aInScope = scopeWorkerSet.has(a.target) ? 1 : 0;
          const bInScope = scopeWorkerSet.has(b.target) ? 1 : 0;
          if (bInScope !== aInScope) {
            return bInScope - aInScope;
          }
          const scoreDiff = (effectiveScores.get(b.target) ?? 0) - (effectiveScores.get(a.target) ?? 0);
          if (scoreDiff !== 0) {
            return scoreDiff;
          }
          const aFail = /\b(fail|reject|error|retry|fix)\b/i.test(a.trigger || '') ? 1 : 0;
          const bFail = /\b(fail|reject|error|retry|fix)\b/i.test(b.trigger || '') ? 1 : 0;
          if (bFail !== aFail) {
            return bFail - aFail;
          }
          return a.target.localeCompare(b.target);
        });

      const activeOrchEdges = outgoingFromAuditor.filter(
        (e) => byId.get(e.target)?.role === 'orchestrator' && activeNodeIds.has(e.target)
      );

      const failEdge =
        activeWorkerEdges[0] ??
        activeOrchEdges.find((e) => /\b(fail|reject|error|retry|fix)\b/i.test(e.trigger || '')) ??
        activeOrchEdges[0] ??
        outgoingFromAuditor.find((e) => /\b(fail|reject|error|retry|fix)\b/i.test(e.trigger || '')) ??
        outgoingFromAuditor[0];

      const maxRetries = failEdge?.maxRetries ?? incomingFb?.maxRetries ?? 3;
      const failTrigger = failEdge?.trigger
        ? failEdge.trigger.replace(/^on:\s*/i, '')
        : 'test_fail';

      pushStep({
        agentId: auditorId,
        reason: `${auditor.name} detects failure in ${scopeLabel} — triggering retry loop (max ${maxRetries}×)`,
        edgeId: entryEdge?.id,
        edgeKind: entryEdge?.kind,
        condition: `${failTrigger} · max ${maxRetries}×`,
        isRetryStep: true,
      });

      const targetNode =
        activeWorkerEdges[0]
          ? byId.get(activeWorkerEdges[0].target)
          : failEdge
            ? byId.get(failEdge.target)
            : primaryWorkerId
              ? byId.get(primaryWorkerId)
              : undefined;

      if (targetNode && targetNode.role === 'orchestrator') {
        // Orchestrator Escalation Target -> delegate down to highest-scoring active worker in subtree -> fix -> return to auditor
        pushStep({
          agentId: targetNode.id,
          reason: `${auditor.name} escalates failure to orchestrator ${targetNode.name}`,
          edgeId: failEdge?.id,
          edgeKind: 'feedback',
          condition: `escalate · ${failTrigger}`,
          isRetryStep: true,
        });

        const subtreeWorkers = collectSubtreeWorkers(targetNode.id);
        const activeSubtreeWorkers = subtreeWorkers.filter((w) => activeWorkerIds.has(w.id));
        const pool = activeSubtreeWorkers.length > 0 ? activeSubtreeWorkers : subtreeWorkers;
        pool.sort((a, b) => (effectiveScores.get(b.id) ?? 0) - (effectiveScores.get(a.id) ?? 0));
        const chosenWorker = pool[0] ?? (primaryWorkerId ? byId.get(primaryWorkerId) : undefined);

        if (chosenWorker) {
          const delEdge = supEdgeLookup.get(`${targetNode.id}->${chosenWorker.id}`);
          pushStep({
            agentId: chosenWorker.id,
            reason: `${targetNode.name} delegates failure remediation to ${chosenWorker.name}`,
            edgeId: delEdge?.id,
            edgeKind: delEdge?.kind,
            condition: 'retry 1 fix',
            isRetryStep: true,
          });
        }
      } else if (targetNode) {
        // Direct Primary Worker Target -> retry 1 fix -> return to auditor
        pushStep({
          agentId: targetNode.id,
          reason: `${targetNode.name} applies fix for ${auditor.name} failure`,
          edgeId: failEdge?.id,
          edgeKind: 'feedback',
          condition: 'retry 1 fix',
          isRetryStep: true,
        });
      }

      // Return to auditor -> retry 1 passed
      pushStep({
        agentId: auditorId,
        reason: `${auditor.name} re-verifies fix — retry 1 passed`,
        edgeId: incomingFb?.id,
        edgeKind: incomingFb ? 'feedback' : undefined,
        condition: 'retry 1 passed ✓',
        isPassStep: true,
      });
      return;
    }

    // Normal pass step (no simulated failure, or subsequent higher-tier auditor after retry passed)
    pushStep({
      agentId: auditorId,
      reason: `${auditor.name} verifies ${scopeLabel}${formatMatchedSuffix(auditorId)}`,
      edgeId: entryEdge?.id,
      edgeKind: entryEdge?.kind,
      condition: 'verified ✓',
      isPassStep: true,
    });
  };

  // Recursive 5-phase executor for any node (orchestrator, worker pipeline, or standalone worker)
  // When multiple sibling branches are active, child AUDITOR gates are deferred until after
  // cross-branch horizontal peer bridges (collaborates_with) complete, ensuring peer sync always runs before QA.
  type DeferredAuditorGate = {
    auditorId: string;
    scopeWorkers: string[];
    scopeLabel: string;
  };

  const visitedScopes = new Set<string>();

  const executeNode = (
    nodeId: string,
    parentId: string | null,
    isRootEntry: boolean,
    ancestorOrchIds: Set<string>,
    deferAuditors: boolean
  ): {
    workersExecuted: string[];
    activeInSubtree: Set<string>;
    deferredAuditors: DeferredAuditorGate[];
  } => {
    const activeInSubtree = new Set<string>();
    const workersExecuted: string[] = [];
    const deferredAuditors: DeferredAuditorGate[] = [];

    if (visitedScopes.has(nodeId)) {
      return { workersExecuted, activeInSubtree, deferredAuditors };
    }
    visitedScopes.add(nodeId);

    const node = byId.get(nodeId);
    if (!node) {
      return { workersExecuted, activeInSubtree, deferredAuditors };
    }

    const incomingEdge = parentId ? supEdgeLookup.get(`${parentId}->${nodeId}`) : undefined;
    const entryReason = isRootEntry
      ? node.role === 'orchestrator'
        ? `Root orchestrator entry${formatMatchedSuffix(nodeId)}`
        : `Root entry agent${formatMatchedSuffix(nodeId)}`
      : `Delegated ${node.role} under ${byId.get(parentId!)?.name || parentId}${formatMatchedSuffix(nodeId)}`;

    pushStep({
      agentId: node.id,
      reason: entryReason,
      edgeId: incomingEdge?.id,
      edgeKind: incomingEdge?.kind,
      condition: incomingEdge?.condition,
    });
    activeInSubtree.add(node.id);

    // -------------------------------------------------------------------------
    // Case 1: WORKER node (handles single-agent & linear worker pipelines A -> B -> Auditor)
    // -------------------------------------------------------------------------
    if (node.role === 'worker') {
      workersExecuted.push(node.id);

      // Follow any directed worker-to-worker handoff chain (delegates_to or non-fail feedback)
      const directNextWorkers = (supChildren.get(node.id) ?? []).filter(
        (cid) => byId.get(cid)?.role === 'worker' && !visitedScopes.has(cid)
      );
      const fbNextWorkers = feedbackEdges
        .filter(
          (e) =>
            e.source === node.id &&
            byId.get(e.target)?.role === 'worker' &&
            !/\b(fail|reject|error|retry)\b/i.test(e.trigger || '') &&
            !visitedScopes.has(e.target)
        )
        .map((e) => e.target);
      const nextWorkers = topoSortWorkers(Array.from(new Set([...directNextWorkers, ...fbNextWorkers])));

      for (const nextWId of nextWorkers) {
        const subRes = executeNode(nextWId, node.id, false, ancestorOrchIds, deferAuditors);
        for (const w of subRes.workersExecuted) {
          workersExecuted.push(w);
        }
        for (const id of subRes.activeInSubtree) {
          activeInSubtree.add(id);
        }
        deferredAuditors.push(...subRes.deferredAuditors);
      }

      // If this worker is a root (no orchestrator parent), also run peer bridges & reachable auditors directly
      if (isRootEntry) {
        traversePeerBridgesForSet(activeInSubtree);
        const reachableAuditors = new Set<string>();
        for (const wId of workersExecuted) {
          for (const cid of supChildren.get(wId) ?? []) {
            if (byId.get(cid)?.role === 'auditor') {
              reachableAuditors.add(cid);
            }
          }
          for (const fe of feedbackEdges) {
            if (fe.source === wId && byId.get(fe.target)?.role === 'auditor') {
              reachableAuditors.add(fe.target);
            }
          }
        }
        const lastWorker = workersExecuted[workersExecuted.length - 1] ?? node.id;
        for (const audId of reachableAuditors) {
          const gate: DeferredAuditorGate = {
            auditorId: audId,
            scopeWorkers: [...workersExecuted],
            scopeLabel: `${byId.get(lastWorker)?.name || lastWorker} pipeline`,
          };
          if (deferAuditors) {
            deferredAuditors.push(gate);
          } else {
            triggerAuditorGate(gate.auditorId, gate.scopeWorkers, gate.scopeLabel);
            activeInSubtree.add(audId);
          }
        }
      }

      return { workersExecuted, activeInSubtree, deferredAuditors };
    }

    // -------------------------------------------------------------------------
    // Case 2: ORCHESTRATOR node — Strict 5-Phase Causal Execution
    // -------------------------------------------------------------------------
    if (node.role === 'orchestrator') {
      const nextAncestors = new Set<string>(ancestorOrchIds);
      nextAncestors.add(node.id);

      const allChildren = supChildren.get(node.id) ?? [];
      const subOrchKids = allChildren.filter((cid) => byId.get(cid)?.role === 'orchestrator');
      const directWorkerKids = allChildren.filter((cid) => byId.get(cid)?.role === 'worker');
      const directAuditorKids = allChildren.filter((cid) => byId.get(cid)?.role === 'auditor');

      let selectedSubOrchs: string[] = [];
      let selectedDirectWorkers: string[] = [];

      if (subOrchKids.length > 0 && directWorkerKids.length === 0) {
        selectedSubOrchs = selectBranches(node.id, subOrchKids);
      } else if (subOrchKids.length === 0 && directWorkerKids.length > 0) {
        selectedDirectWorkers = topoSortWorkers(selectWorkersInScope(node.id, directWorkerKids));
      } else if (subOrchKids.length > 0 && directWorkerKids.length > 0) {
        const selectedNonAuditors = selectBranches(node.id, [...subOrchKids, ...directWorkerKids]);
        selectedSubOrchs = selectedNonAuditors.filter((cid) => byId.get(cid)?.role === 'orchestrator');
        const candidateWorkers = selectedNonAuditors.filter((cid) => byId.get(cid)?.role === 'worker');
        selectedDirectWorkers = topoSortWorkers(selectWorkersInScope(node.id, candidateWorkers));
      }

      // If multiple sibling sub-orchestrators are active (or parent already deferred),
      // defer child Squad QA gates until AFTER cross-branch peer sync bridges complete!
      const childDeferAuditors = deferAuditors || selectedSubOrchs.length > 1;
      const pendingChildAuditors: DeferredAuditorGate[] = [];

      // Phase 1 — Sub-Orchestrators (recursively execute matched child orchestrator subtrees first)
      for (const subOrchId of selectedSubOrchs) {
        const subRes = executeNode(subOrchId, node.id, false, nextAncestors, childDeferAuditors);
        for (const w of subRes.workersExecuted) {
          workersExecuted.push(w);
        }
        for (const id of subRes.activeInSubtree) {
          activeInSubtree.add(id);
        }
        pendingChildAuditors.push(...subRes.deferredAuditors);
      }

      // Phase 2 — Workers (batch-execute ALL matched direct WORKER nodes before any scope AUDITOR)
      const directWorkersExecuted: string[] = [];
      for (const wId of selectedDirectWorkers) {
        const wRes = executeNode(wId, node.id, false, nextAncestors, childDeferAuditors);
        for (const w of wRes.workersExecuted) {
          workersExecuted.push(w);
          directWorkersExecuted.push(w);
        }
        for (const id of wRes.activeInSubtree) {
          activeInSubtree.add(id);
        }
        pendingChildAuditors.push(...wRes.deferredAuditors);
      }

      // Phase 3 — Horizontal Peer Bridges (collaborates_with across active nodes in this scope & sibling branches)
      // Always runs BEFORE any deferred Squad QA or parent Department QA!
      traversePeerBridgesForSet(activeInSubtree);

      // Phase 4 — Scope Auditors (feedback-linked squad auditors first, then supervised scope auditors)
      // Never prematurely trigger an auditor owned by an ancestor orchestrator on the stack
      const isOwnedByAncestor = (audId: string): boolean => {
        const aud = byId.get(audId);
        if (aud?.supervisedBy && ancestorOrchIds.has(aud.supervisedBy)) {
          return true;
        }
        const parents = supParents.get(audId) ?? [];
        return parents.some((p) => ancestorOrchIds.has(p));
      };

      const scopeAuditorsOrdered: string[] = [];
      const seenAud = new Set<string>();

      // 4a. Auditors reachable via feedback_loops from workers executed directly in this scope (excluding ancestor-level QA)
      for (const wId of directWorkersExecuted) {
        for (const fe of feedbackEdges) {
          if (
            fe.source === wId &&
            byId.get(fe.target)?.role === 'auditor' &&
            !seenAud.has(fe.target) &&
            !isOwnedByAncestor(fe.target)
          ) {
            seenAud.add(fe.target);
            scopeAuditorsOrdered.push(fe.target);
          }
        }
      }

      // 4b. Auditors supervised directly by this orchestrator (e.g. squad QA or parent/release-level QA)
      const sortedDirectAuditors = [...directAuditorKids].sort(
        (a, b) => (ownScores.get(b) ?? 0) - (ownScores.get(a) ?? 0)
      );
      for (const audId of sortedDirectAuditors) {
        if (!seenAud.has(audId)) {
          seenAud.add(audId);
          scopeAuditorsOrdered.push(audId);
        }
      }

      const thisScopeGates: DeferredAuditorGate[] = scopeAuditorsOrdered.map((audId) => ({
        auditorId: audId,
        scopeWorkers: directWorkersExecuted.length > 0 ? [...directWorkersExecuted] : [...workersExecuted],
        scopeLabel: node.name,
      }));

      if (deferAuditors) {
        deferredAuditors.push(...pendingChildAuditors, ...thisScopeGates);
      } else {
        // First run all deferred Squad QA gates from sibling branches (now that cross-branch peer sync is done)
        for (const gate of pendingChildAuditors) {
          triggerAuditorGate(gate.auditorId, gate.scopeWorkers, gate.scopeLabel);
          activeInSubtree.add(gate.auditorId);
        }
        // Then run this parent orchestrator's own AUDITOR gates (Department / Release QA)
        for (const gate of thisScopeGates) {
          const workersForParentGate =
            directWorkersExecuted.length > 0
              ? directWorkersExecuted
              : gate.scopeWorkers.filter((w) => !emittedReadyWorkers.has(w));
          triggerAuditorGate(gate.auditorId, workersForParentGate, gate.scopeLabel);
          activeInSubtree.add(gate.auditorId);
        }
      }

      // Phase 5 — Upward Roll-Up happens naturally as control returns to parent orchestrator
      return { workersExecuted, activeInSubtree, deferredAuditors };
    }

    // Standalone auditor root (workspace with only auditors)
    return { workersExecuted, activeInSubtree, deferredAuditors };
  };

  // Execute selected root(s)
  const deferAcrossRoots = entryRootIds.length > 1;
  const rootDeferredAuditors: DeferredAuditorGate[] = [];
  for (const rootId of entryRootIds) {
    const res = executeNode(rootId, null, true, new Set<string>(), deferAcrossRoots);
    rootDeferredAuditors.push(...res.deferredAuditors);
  }

  // Final cross-root peer bridge sweep before any deferred root auditors verify
  if (deferAcrossRoots) {
    traversePeerBridgesForSet(activeNodeIds);
    for (const gate of rootDeferredAuditors) {
      triggerAuditorGate(gate.auditorId, gate.scopeWorkers, gate.scopeLabel);
    }
  }

  // Subtle info note when Simulate Test Failure (1x) is toggled on an auditor-less path
  const infoNote =
    simulateTestFailure && !anyAuditorExecuted
      ? 'No AUDITOR in active path — QA failure loop skipped'
      : undefined;

  const routeNames = steps.map((s) => (s.condition ? `${s.agentName} (${s.condition})` : s.agentName));
  const summary =
    steps.length > 0
      ? `Simulated route (${steps.length} step${steps.length === 1 ? '' : 's'}): ${routeNames.join(' → ')}${infoNote ? ` · ${infoNote}` : ''}`
      : 'No matching route found.';

  return {
    prompt: cleanPrompt,
    steps,
    summary,
    ...(simulateTestFailure ? { simulatedFailure: true } : {}),
    ...(infoNote ? { infoNote } : {}),
  };
}
