import {
  AgentEdge,
  AgentNode,
  FeedbackLoopEdge,
  TokenEstimate,
  TokenTier,
  WorkspaceSnapshot,
} from '../types';

export function classifyTokenTier(totalTokens: number): TokenTier {
  if (totalTokens < 4000) {
    return 'green';
  }
  if (totalTokens <= 12000) {
    return 'amber';
  }
  return 'red';
}

export function calculateTokenEstimate(
  agentMdChars: number,
  attachedSkillChars: number[],
  mcpCount: number
): TokenEstimate {
  const safeMdChars = Math.max(0, Math.floor(agentMdChars));
  const totalSkillChars = attachedSkillChars.reduce(
    (sum, n) => sum + (Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0),
    0
  );
  const safeMcpCount = Math.max(0, Math.floor(mcpCount));
  const textTokens = Math.ceil((safeMdChars + totalSkillChars) / 4);
  const promptTokens = Math.ceil(safeMdChars / 4);
  const skillsTokens = Math.max(0, textTokens - promptTokens);
  const mcpTokens = safeMcpCount * 350;
  const totalTokens = textTokens + mcpTokens;

  return {
    totalTokens,
    promptTokens,
    skillsTokens,
    mcpTokens,
    tier: classifyTokenTier(totalTokens),
  };
}

function isHierarchyEdge(edge: AgentEdge): boolean {
  return !edge.kind || edge.kind === 'delegation';
}

/**
 * BFS reachability check: returns the shortest path from `startId` to `targetId`
 * along directed hierarchy edges, or null if unreachable.
 */
export function findReachablePath(
  edges: AgentEdge[],
  startId: string,
  targetId: string
): string[] | null {
  const start = startId.trim().toLowerCase();
  const target = targetId.trim().toLowerCase();
  if (!start || !target) {
    return null;
  }
  if (start === target) {
    return [start];
  }

  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    if (!isHierarchyEdge(edge)) {
      continue;
    }
    const src = edge.source.trim().toLowerCase();
    const dst = edge.target.trim().toLowerCase();
    const list = adjacency.get(src);
    if (list) {
      list.push(dst);
    } else {
      adjacency.set(src, [dst]);
    }
  }

  const visited = new Set<string>([start]);
  const parent = new Map<string, string>();
  const queue: string[] = [start];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const neighbors = adjacency.get(current) ?? [];
    for (const next of neighbors) {
      if (next === target) {
        const path: string[] = [target];
        let cursor: string | undefined = current;
        while (cursor !== undefined) {
          path.push(cursor);
          if (cursor === start) {
            break;
          }
          cursor = parent.get(cursor);
        }
        path.reverse();
        return path;
      }
      if (!visited.has(next)) {
        visited.add(next);
        parent.set(next, current);
        queue.push(next);
      }
    }
  }

  return null;
}

/**
 * Checks whether adding directed edge `sourceId -> targetId` would create a cycle
 * (self-loop, 2-node loop, or 3+ node indirect loop).
 */
export function wouldCreateCycle(
  edges: AgentEdge[],
  sourceId: string,
  targetId: string
): { hasCycle: boolean; cyclePath?: string[] } {
  const source = sourceId.trim().toLowerCase();
  const target = targetId.trim().toLowerCase();
  if (!source || !target) {
    return { hasCycle: false };
  }
  if (source === target) {
    return { hasCycle: true, cyclePath: [source, target] };
  }

  const pathFromTargetToSource = findReachablePath(edges, target, source);
  if (pathFromTargetToSource) {
    return {
      hasCycle: true,
      cyclePath: [source, ...pathFromTargetToSource],
    };
  }
  return { hasCycle: false };
}

/**
 * DFS check for any existing cycles in a graph snapshot's hierarchy edges (useful for diagnostics).
 */
export function detectCycles(edges: AgentEdge[]): string[][] {
  const adjacency = new Map<string, string[]>();
  const nodes = new Set<string>();
  for (const edge of edges) {
    if (!isHierarchyEdge(edge)) {
      continue;
    }
    nodes.add(edge.source);
    nodes.add(edge.target);
    const list = adjacency.get(edge.source);
    if (list) {
      list.push(edge.target);
    } else {
      adjacency.set(edge.source, [edge.target]);
    }
  }

  const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=visited
  const stack: string[] = [];
  const cycles: string[][] = [];

  const dfs = (node: string) => {
    state.set(node, 1);
    stack.push(node);
    for (const next of adjacency.get(node) ?? []) {
      const nextState = state.get(next) ?? 0;
      if (nextState === 1) {
        const idx = stack.indexOf(next);
        if (idx !== -1) {
          cycles.push([...stack.slice(idx), next]);
        }
      } else if (nextState === 0) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  };

  for (const node of nodes) {
    if ((state.get(node) ?? 0) === 0) {
      dfs(node);
    }
  }

  return cycles;
}

function computeUnboundedFeedbackEdgeIds(
  hierarchyEdges: AgentEdge[],
  feedbackEdges: AgentEdge[]
): Set<string> {
  const unboundedIds = new Set<string>();
  if (feedbackEdges.length === 0) {
    return unboundedIds;
  }

  // Build adjacency over directed feedback + hierarchy edges so both pure
  // feedback cycles (A ~> B ~> A) and mixed delegation+feedback cycles (A -> B ~> A)
  // are evaluated safely without false positives.
  const combined = [...feedbackEdges, ...hierarchyEdges];
  const outByNode = new Map<string, AgentEdge[]>();
  for (const edge of combined) {
    const list = outByNode.get(edge.source);
    if (list) {
      list.push(edge);
    } else {
      outByNode.set(edge.source, [edge]);
    }
  }

function isNonLoopFeedbackTrigger(trigger?: string): boolean {
  const clean = (trigger ?? '').trim().toLowerCase();
  if (!clean) {
    return false;
  }
  return (
    clean === 'implementation_ready' ||
    clean === 'implementation-ready' ||
    clean === 'audit_passed' ||
    clean === 'audit-passed' ||
    clean === 'qa_passed' ||
    clean === 'tests_passed' ||
    clean === 'max_retries_exceeded' ||
    clean === 'max-retries-exceeded' ||
    clean === 'escalate_to_supervisor' ||
    clean === 'escalation' ||
    clean.endsWith('_ready')
  );
}

  // For every feedback edge src ~> dst that has no finite maxRetries > 0, check if dst
  // can reach src through unbounded edges ONLY (i.e. a cycle containing `edge` where
  // ZERO edges along the cycle specify finite maxRetries > 0).
  const canCompleteUnboundedCycle = (startFeedbackEdge: AgentEdge): boolean => {
    const start = startFeedbackEdge.target;
    const goal = startFeedbackEdge.source;
    const visited = new Set<string>();
    const queue: string[] = [start];

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current === goal) {
        return true;
      }
      if (visited.has(current)) {
        continue;
      }
      visited.add(current);

      for (const nextEdge of outByNode.get(current) ?? []) {
        // If this hop is a bounded feedback edge or a one-way stage/escalation trigger,
        // it does not form an unbounded retry loop.
        if (
          nextEdge.kind === 'feedback' &&
          ((typeof nextEdge.maxRetries === 'number' &&
            Number.isFinite(nextEdge.maxRetries) &&
            nextEdge.maxRetries > 0) ||
            isNonLoopFeedbackTrigger(nextEdge.trigger))
        ) {
          continue;
        }
        if (!visited.has(nextEdge.target)) {
          queue.push(nextEdge.target);
        }
      }
    }
    return false;
  };

  for (const fbEdge of feedbackEdges) {
    const isBounded =
      typeof fbEdge.maxRetries === 'number' &&
      Number.isFinite(fbEdge.maxRetries) &&
      fbEdge.maxRetries > 0;
    if (isBounded || isNonLoopFeedbackTrigger(fbEdge.trigger)) {
      continue;
    }
    if (canCompleteUnboundedCycle(fbEdge)) {
      unboundedIds.add(fbEdge.id);
    }
  }

  return unboundedIds;
}

/**
 * Normalizes and reconciles the multi-agent hierarchy graph:
 * - Strips dangling references and self-loops
 * - Performs bidirectional reconciliation between `supervisedBy` and `delegatesTo`
 * - Performs symmetric reconciliation across `collaboratesWith` peers
 * - Emits deduplicated `delegation`, `coworker`, and `feedback` edges
 * - Flags unbounded feedback cycles (`isUnboundedLoop`) without blocking finite review loops
 * - Marks connected agents (`delegatesTo`/`supervisedBy`/`collaboratesWith`/`feedbackLoops`) as non-orphan
 * - Strictly idempotent: `buildTopology(buildTopology(snap))` equals `buildTopology(snap)`
 */
export function buildTopology(snapshot: WorkspaceSnapshot): WorkspaceSnapshot {
  const agentOrder: string[] = [];
  const clonedAgents: AgentNode[] = [];
  const agentById = new Map<string, AgentNode>();

  for (const rawAgent of snapshot.agents) {
    if (agentById.has(rawAgent.id)) {
      continue;
    }
    const clone: AgentNode = {
      ...rawAgent,
      model: typeof rawAgent.model === 'string' && rawAgent.model.trim() ? rawAgent.model.trim() : 'auto',
      delegatesTo: [...rawAgent.delegatesTo],
      skills: rawAgent.skills.map((skill) => ({ ...skill })),
      mcpServers: [...rawAgent.mcpServers],
    };
    if (rawAgent.delegationConditions && Object.keys(rawAgent.delegationConditions).length > 0) {
      clone.delegationConditions = { ...rawAgent.delegationConditions };
    } else {
      delete clone.delegationConditions;
    }
    if (Array.isArray(rawAgent.collaboratesWith) && rawAgent.collaboratesWith.length > 0) {
      clone.collaboratesWith = [...rawAgent.collaboratesWith];
    } else {
      delete clone.collaboratesWith;
    }
    if (Array.isArray(rawAgent.feedbackLoops) && rawAgent.feedbackLoops.length > 0) {
      clone.feedbackLoops = rawAgent.feedbackLoops.map((loop) => ({ ...loop }));
    } else {
      delete clone.feedbackLoops;
    }
    delete clone.hasUnboundedLoop;
    if (rawAgent.tokenEstimate) {
      clone.tokenEstimate = { ...rawAgent.tokenEstimate };
    }
    agentOrder.push(clone.id);
    clonedAgents.push(clone);
    agentById.set(clone.id, clone);
  }

  // Step 1: Sanitize delegatesTo, supervisedBy, collaboratesWith, and feedbackLoops
  for (const agent of clonedAgents) {
    const cleanDelegates: string[] = [];
    const seen = new Set<string>();
    for (const targetId of agent.delegatesTo) {
      if (targetId === agent.id || !agentById.has(targetId) || seen.has(targetId)) {
        continue;
      }
      seen.add(targetId);
      cleanDelegates.push(targetId);
    }
    agent.delegatesTo = cleanDelegates;

    if (agent.supervisedBy !== null) {
      if (agent.supervisedBy === agent.id || !agentById.has(agent.supervisedBy)) {
        agent.supervisedBy = null;
      }
    }

    if (agent.collaboratesWith) {
      const cleanPeers: string[] = [];
      const seenPeers = new Set<string>();
      for (const peerId of agent.collaboratesWith) {
        if (peerId !== agent.id && agentById.has(peerId) && !seenPeers.has(peerId)) {
          seenPeers.add(peerId);
          cleanPeers.push(peerId);
        }
      }
      if (cleanPeers.length > 0) {
        agent.collaboratesWith = cleanPeers;
      } else {
        delete agent.collaboratesWith;
      }
    }

    if (agent.feedbackLoops) {
      const cleanLoops: FeedbackLoopEdge[] = [];
      const seenLoops = new Set<string>();
      for (const loop of agent.feedbackLoops) {
        if (loop.target === agent.id || !agentById.has(loop.target)) {
          continue;
        }
        const trigger = (loop.trigger || 'on: review_needed').trim();
        const key = `${loop.target}::${trigger.toLowerCase()}`;
        if (seenLoops.has(key)) {
          continue;
        }
        seenLoops.add(key);
        const cleanLoop: FeedbackLoopEdge = {
          target: loop.target,
          trigger,
          ...(loop.action && loop.action.trim() ? { action: loop.action.trim() } : {}),
          ...(typeof loop.maxRetries === 'number' && Number.isFinite(loop.maxRetries) && loop.maxRetries > 0
            ? { maxRetries: Math.floor(loop.maxRetries) }
            : {}),
          ...(loop.onMaxRetries ? { onMaxRetries: loop.onMaxRetries } : {}),
        };
        cleanLoops.push(cleanLoop);
      }
      if (cleanLoops.length > 0) {
        agent.feedbackLoops = cleanLoops;
      } else {
        delete agent.feedbackLoops;
      }
    }
  }

  // Step 2: Bidirectional hierarchy reconciliation & symmetric co-worker reconciliation
  for (const child of clonedAgents) {
    if (child.supervisedBy !== null) {
      const parent = agentById.get(child.supervisedBy);
      if (parent && parent.id !== child.id && !parent.delegatesTo.includes(child.id)) {
        parent.delegatesTo.push(child.id);
      }
    }
  }

  for (const parentId of agentOrder) {
    const parent = agentById.get(parentId);
    if (!parent) {
      continue;
    }
    for (const childId of parent.delegatesTo) {
      const child = agentById.get(childId);
      if (child && child.id !== parent.id && child.supervisedBy === null) {
        child.supervisedBy = parent.id;
      }
    }
  }

  for (const agent of clonedAgents) {
    if (!agent.collaboratesWith) {
      continue;
    }
    for (const peerId of agent.collaboratesWith) {
      const peer = agentById.get(peerId);
      if (!peer || peer.id === agent.id) {
        continue;
      }
      if (!peer.collaboratesWith) {
        peer.collaboratesWith = [agent.id];
      } else if (!peer.collaboratesWith.includes(agent.id)) {
        peer.collaboratesWith.push(agent.id);
      }
    }
  }

  // Step 3: Build deduplicated hierarchy, co-worker, and feedback edges
  const hierarchyEdges: AgentEdge[] = [];
  const coworkerEdges: AgentEdge[] = [];
  const feedbackEdges: AgentEdge[] = [];
  const hierarchyKeys = new Set<string>();
  const coworkerKeys = new Set<string>();
  const feedbackIdCounts = new Map<string, number>();
  const hasAnyConnection = new Set<string>();

  for (const agent of clonedAgents) {
    const resolvedDelegates: string[] = [];
    const seenTargets = new Set<string>();
    const cleanConditions: Record<string, string> = {};

    for (const targetId of agent.delegatesTo) {
      if (targetId === agent.id || !agentById.has(targetId) || seenTargets.has(targetId)) {
        continue;
      }
      seenTargets.add(targetId);
      resolvedDelegates.push(targetId);

      const rawCond = agent.delegationConditions?.[targetId];
      const condition = typeof rawCond === 'string' && rawCond.trim() ? rawCond.trim() : undefined;
      if (condition) {
        cleanConditions[targetId] = condition;
      }

      const edgeId = `${agent.id}->${targetId}`;
      if (!hierarchyKeys.has(edgeId)) {
        hierarchyKeys.add(edgeId);
        const edge: AgentEdge = {
          id: edgeId,
          source: agent.id,
          target: targetId,
        };
        if (condition) {
          edge.condition = condition;
        }
        hierarchyEdges.push(edge);
        hasAnyConnection.add(agent.id);
        hasAnyConnection.add(targetId);
      }
    }

    agent.delegatesTo = resolvedDelegates;
    if (Object.keys(cleanConditions).length > 0) {
      agent.delegationConditions = cleanConditions;
    } else {
      delete agent.delegationConditions;
    }
    agent.subagentCount = resolvedDelegates.length;
    agent.missingSkillsCount = agent.skills.filter((s) => !s.exists).length;

    // Symmetric deduplicated coworker edges
    if (agent.collaboratesWith) {
      for (const peerId of agent.collaboratesWith) {
        if (peerId === agent.id || !agentById.has(peerId)) {
          continue;
        }
        const [a, b] = agent.id < peerId ? [agent.id, peerId] : [peerId, agent.id];
        const cwId = `${a}<->${b}`;
        if (!coworkerKeys.has(cwId)) {
          coworkerKeys.add(cwId);
          coworkerEdges.push({
            id: cwId,
            source: a,
            target: b,
            kind: 'coworker',
          });
        }
        hasAnyConnection.add(a);
        hasAnyConnection.add(b);
      }
    }

    // Directed feedback loop edges
    if (agent.feedbackLoops) {
      for (const loop of agent.feedbackLoops) {
        if (loop.target === agent.id || !agentById.has(loop.target)) {
          continue;
        }
        const baseId = `${agent.id}~>${loop.target}`;
        const count = (feedbackIdCounts.get(baseId) ?? 0) + 1;
        feedbackIdCounts.set(baseId, count);
        const fbId = count === 1 ? baseId : `${baseId}#${count}`;
        feedbackEdges.push({
          id: fbId,
          source: agent.id,
          target: loop.target,
          kind: 'feedback',
          trigger: loop.trigger,
          ...(loop.action ? { action: loop.action } : {}),
          ...(loop.maxRetries !== undefined ? { maxRetries: loop.maxRetries } : {}),
          ...(loop.onMaxRetries ? { onMaxRetries: loop.onMaxRetries } : {}),
        });
        hasAnyConnection.add(agent.id);
        hasAnyConnection.add(loop.target);
      }
    }
  }

  // Flag unbounded cycles across feedback_loops
  const unboundedEdgeIds = computeUnboundedFeedbackEdgeIds(hierarchyEdges, feedbackEdges);
  for (const fbEdge of feedbackEdges) {
    if (unboundedEdgeIds.has(fbEdge.id)) {
      fbEdge.isUnboundedLoop = true;
    }
  }

  for (const agent of clonedAgents) {
    if (agent.feedbackLoops) {
      let agentUnbounded = false;
      for (const loop of agent.feedbackLoops) {
        const matchedEdge = feedbackEdges.find(
          (e) =>
            e.source === agent.id &&
            e.target === loop.target &&
            e.trigger === loop.trigger
        );
        if (matchedEdge?.isUnboundedLoop) {
          loop.isUnboundedLoop = true;
          agentUnbounded = true;
        } else {
          delete loop.isUnboundedLoop;
        }
      }
      if (agentUnbounded) {
        agent.hasUnboundedLoop = true;
      }
    }
  }

  for (const agent of clonedAgents) {
    const disconnected = !hasAnyConnection.has(agent.id);
    agent.isOrphan = (agent.role === 'worker' || agent.role === 'auditor') && disconnected;
    if (!agent.tokenEstimate) {
      agent.tokenEstimate = calculateTokenEstimate(
        agent.rawContent.length,
        [],
        agent.mcpServers.length
      );
    }
  }

  return {
    ...snapshot,
    agents: clonedAgents,
    edges: [...hierarchyEdges, ...coworkerEdges, ...feedbackEdges],
  };
}

/**
 * Cycle-safe helper to collect all descendant agent IDs reachable from `rootId`
 * along vertical delegation edges.
 */
export function collectDescendants(rootId: string, edges: AgentEdge[]): Set<string> {
  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    if (!isHierarchyEdge(edge)) {
      continue;
    }
    const list = adjacency.get(edge.source);
    if (list) {
      list.push(edge.target);
    } else {
      adjacency.set(edge.source, [edge.target]);
    }
  }

  const visited = new Set<string>([rootId]);
  const descendants = new Set<string>();
  const queue: string[] = [rootId];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = adjacency.get(current) ?? [];
    for (const child of children) {
      if (!visited.has(child)) {
        visited.add(child);
        descendants.add(child);
        queue.push(child);
      }
    }
  }

  return descendants;
}
