import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildTopology, collectDescendants } from '../src/graph/topologyBuilder';
import { AgentNode, WorkspaceSnapshot } from '../src/types';

function makeAgent(overrides: Partial<AgentNode> & { id: string }): AgentNode {
  return {
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    role: overrides.role ?? 'worker',
    relativePath: overrides.relativePath ?? `.antigravity/agents/${overrides.id}.md`,
    absolutePath: overrides.absolutePath ?? `/tmp/workspace/.antigravity/agents/${overrides.id}.md`,
    supervisedBy: overrides.supervisedBy ?? null,
    delegatesTo: overrides.delegatesTo ?? [],
    skills: overrides.skills ?? [],
    missingSkillsCount: overrides.missingSkillsCount ?? 0,
    mcpServers: overrides.mcpServers ?? [],
    subagentCount: overrides.subagentCount ?? 0,
    rawContent: overrides.rawContent ?? `# Role: ${overrides.id}\n`,
  };
}

function makeSnapshot(agents: AgentNode[]): WorkspaceSnapshot {
  return {
    workspaceName: 'test-workspace',
    workspaceRoot: '/tmp/workspace',
    hasConfig: agents.length > 0,
    rulesPath: null,
    agentsDir: '.antigravity/agents',
    skillsDir: '.agents/skills',
    agents,
    edges: [],
    allSkills: [],
    globalSkills: [],
    allMcpServers: [],
    globalMcpServers: [],
    defaultLayout: 'TB',
    lastUpdated: 1700000000000,
  };
}

describe('topologyBuilder', () => {
  it('builds multi-level hierarchy edges (Manager -> Backend Core -> Auth Guard)', () => {
    const snap = makeSnapshot([
      makeAgent({
        id: 'manager',
        name: 'Manager',
        role: 'orchestrator',
        delegatesTo: ['backend-core'],
      }),
      makeAgent({
        id: 'backend-core',
        name: 'Backend Core',
        role: 'worker',
        supervisedBy: 'manager',
        delegatesTo: ['auth-guard'],
      }),
      makeAgent({
        id: 'auth-guard',
        name: 'Auth Guard',
        role: 'auditor',
        supervisedBy: 'backend-core',
      }),
    ]);

    const result = buildTopology(snap);

    assert.deepEqual(
      result.edges.map((e) => e.id),
      ['manager->backend-core', 'backend-core->auth-guard']
    );

    const manager = result.agents.find((a) => a.id === 'manager')!;
    const backend = result.agents.find((a) => a.id === 'backend-core')!;
    const auth = result.agents.find((a) => a.id === 'auth-guard')!;

    assert.equal(manager.subagentCount, 1);
    assert.equal(backend.subagentCount, 1);
    assert.equal(auth.subagentCount, 0);

    const descendants = collectDescendants('manager', result.edges);
    assert.deepEqual([...descendants].sort(), ['auth-guard', 'backend-core']);
  });

  it('performs bidirectional reconciliation and deterministic first-parent win', () => {
    const snap = makeSnapshot([
      makeAgent({
        id: 'parent-alpha',
        role: 'orchestrator',
        delegatesTo: ['shared-child'],
      }),
      makeAgent({
        id: 'parent-beta',
        role: 'orchestrator',
        delegatesTo: ['shared-child'],
      }),
      makeAgent({
        id: 'shared-child',
        role: 'worker',
        supervisedBy: null,
      }),
      makeAgent({
        id: 'reporting-child',
        role: 'auditor',
        supervisedBy: 'parent-beta',
      }),
    ]);

    const result = buildTopology(snap);

    const parentAlpha = result.agents.find((a) => a.id === 'parent-alpha')!;
    const parentBeta = result.agents.find((a) => a.id === 'parent-beta')!;
    const sharedChild = result.agents.find((a) => a.id === 'shared-child')!;

    // First parent in deterministic agent order wins when child.supervisedBy === null
    assert.equal(sharedChild.supervisedBy, 'parent-alpha');

    // child.supervisedBy === 'parent-beta' synthesizes edge parent-beta -> reporting-child
    assert.deepEqual(parentBeta.delegatesTo, ['shared-child', 'reporting-child']);
    assert.equal(parentBeta.subagentCount, 2);
    assert.equal(parentAlpha.subagentCount, 1);

    assert.deepEqual(
      result.edges.map((e) => e.id),
      ['parent-alpha->shared-child', 'parent-beta->shared-child', 'parent-beta->reporting-child']
    );
  });

  it('strips self-loops, dangling edges, deduplicates edges, survives cycles, and is idempotent', () => {
    const snap = makeSnapshot([
      makeAgent({
        id: 'alpha',
        role: 'orchestrator',
        supervisedBy: 'alpha',
        delegatesTo: ['alpha', 'beta', 'beta', 'ghost-agent'],
      }),
      makeAgent({
        id: 'beta',
        role: 'worker',
        supervisedBy: 'missing-supervisor',
        delegatesTo: ['alpha'],
      }),
      makeAgent({
        id: 'gamma',
        role: 'auditor',
        supervisedBy: 'gamma',
        delegatesTo: ['gamma', 'unknown-target'],
      }),
    ]);

    const once = buildTopology(snap);

    assert.deepEqual(
      once.edges.map((e) => e.id),
      ['alpha->beta', 'beta->alpha']
    );

    const alpha = once.agents.find((a) => a.id === 'alpha')!;
    const beta = once.agents.find((a) => a.id === 'beta')!;
    const gamma = once.agents.find((a) => a.id === 'gamma')!;

    // Self-loop on gamma stripped, dangling target stripped
    assert.equal(gamma.supervisedBy, null);
    assert.deepEqual(gamma.delegatesTo, []);
    assert.equal(gamma.subagentCount, 0);

    // Self-loop on alpha stripped -> reconciled from beta -> alpha; dangling & duplicate targets stripped
    assert.equal(alpha.supervisedBy, 'beta');
    assert.deepEqual(alpha.delegatesTo, ['beta']);
    assert.equal(alpha.subagentCount, 1);

    // beta.supervisedBy was dangling -> cleared -> reconciled from alpha -> beta
    assert.equal(beta.supervisedBy, 'alpha');
    assert.deepEqual(beta.delegatesTo, ['alpha']);
    assert.equal(beta.subagentCount, 1);

    // Cycle-safe collectDescendants
    const descendants = collectDescendants('alpha', once.edges);
    assert.deepEqual([...descendants], ['beta']);

    // Strictly idempotent
    const twice = buildTopology(once);
    assert.deepEqual(twice, once);
  });
});
