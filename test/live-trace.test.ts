import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  IncrementalJsonlReader,
  LiveTraceStateMachine,
  parseSessionLogLine,
} from '../src/runtime/liveTraceWatcher';
import {
  enableLiveTraceInRules,
  hasLiveTraceRule,
} from '../src/parser/agentWriter';
import { AgentEdge, AgentNode } from '../src/types';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `ag-studio-livetrace-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  await Promise.all(tempDirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

function makeAgent(partial: Partial<AgentNode> & { id: string; name: string; role: AgentNode['role'] }): AgentNode {
  return {
    id: partial.id,
    name: partial.name,
    role: partial.role,
    model: partial.model || 'auto',
    relativePath: `.antigravity/agents/${partial.id}.md`,
    absolutePath: `/workspace/.antigravity/agents/${partial.id}.md`,
    supervisedBy: partial.supervisedBy ?? null,
    delegatesTo: partial.delegatesTo ?? [],
    collaboratesWith: partial.collaboratesWith ?? [],
    feedbackLoops: partial.feedbackLoops ?? [],
    skills: partial.skills ?? [],
    mcpServers: partial.mcpServers ?? [],
    rawContent: partial.rawContent ?? `---\nname: ${partial.name}\nrole: ${partial.role}\n---\n# ${partial.name}\n`,
    missingSkillsCount: 0,
    subagentCount: (partial.delegatesTo ?? []).length,
    isOrphan: false,
  };
}

function buildFixtureTopology(): { agents: AgentNode[]; edges: AgentEdge[] } {
  const manager = makeAgent({
    id: 'development-manager',
    name: 'Development Manager',
    role: 'orchestrator',
    delegatesTo: ['web-backend', 'mobile-backend', 'web-qa'],
  });
  const webBackend = makeAgent({
    id: 'web-backend',
    name: 'Web Backend Developer',
    role: 'worker',
    supervisedBy: 'development-manager',
    collaboratesWith: ['mobile-backend'],
    feedbackLoops: [{ target: 'web-qa', trigger: 'implementation_ready', action: 'verify', maxRetries: 3 }],
  });
  const mobileBackend = makeAgent({
    id: 'mobile-backend',
    name: 'Mobile Backend Developer',
    role: 'worker',
    supervisedBy: 'development-manager',
    collaboratesWith: ['web-backend'],
  });
  const webQa = makeAgent({
    id: 'web-qa',
    name: 'Web QA Tester',
    role: 'auditor',
    supervisedBy: 'development-manager',
    feedbackLoops: [{ target: 'web-backend', trigger: 'test_fail', action: 'revise_and_resubmit', maxRetries: 3 }],
  });

  const edges: AgentEdge[] = [
    { id: 'development-manager->web-backend', source: 'development-manager', target: 'web-backend', kind: 'delegation' },
    { id: 'development-manager->mobile-backend', source: 'development-manager', target: 'mobile-backend', kind: 'delegation' },
    { id: 'development-manager->web-qa', source: 'development-manager', target: 'web-qa', kind: 'delegation' },
    { id: 'web-backend<->mobile-backend', source: 'web-backend', target: 'mobile-backend', kind: 'coworker' },
    { id: 'web-backend~>web-qa', source: 'web-backend', target: 'web-qa', kind: 'feedback', trigger: 'implementation_ready', maxRetries: 3 },
    { id: 'web-qa~>web-backend', source: 'web-qa', target: 'web-backend', kind: 'feedback', trigger: 'test_fail', maxRetries: 3 },
  ];

  return { agents: [manager, webBackend, mobileBackend, webQa], edges };
}

describe('Real-Time Live Chat Graph Visualization suite', () => {
  it('1. Incremental JSONL offset parsing appends multiple lines without re-reading or duplicating earlier steps', async () => {
    const dir = await makeTempDir('incremental');
    const traceFile = path.join(dir, '.antigravity', 'live-trace.jsonl');
    await fs.mkdir(path.dirname(traceFile), { recursive: true });

    const { agents, edges } = buildFixtureTopology();
    const reader = new IncrementalJsonlReader();
    const sm = new LiveTraceStateMachine();

    // First write: 1 line
    const line1 = JSON.stringify({ ts: 1001, runId: 'r1', agent: 'development-manager', status: 'running' }) + '\n';
    await fs.writeFile(traceFile, line1, 'utf8');

    const read1 = await reader.readAppended(traceFile);
    assert.equal(read1.truncated, false);
    assert.ok(read1.bytesRead > 0);
    const events1 = sm.applyJsonlChunk(read1.chunk, agents, edges);
    assert.equal(events1.length, 1);
    assert.equal(events1[0].step, 1);
    assert.equal(events1[0].agent, 'development-manager');

    // Re-reading with no new bytes returns empty without duplicating
    const readNoop = await reader.readAppended(traceFile);
    assert.equal(readNoop.bytesRead, 0);
    assert.equal(readNoop.chunk, '');
    assert.equal(sm.getSnapshot().steps.length, 1);

    // Append 2 more lines incrementally
    const line2 = JSON.stringify({ ts: 1002, runId: 'r1', agent: 'web-backend', from: 'development-manager', edgeType: 'delegates_to', status: 'running' }) + '\n';
    const line3 = JSON.stringify({ ts: 1003, runId: 'r1', agent: 'mobile-backend', from: 'development-manager', edgeType: 'delegates_to', status: 'running' }) + '\n';
    await fs.appendFile(traceFile, line2 + line3, 'utf8');

    const read2 = await reader.readAppended(traceFile);
    assert.equal(read2.truncated, false);
    const events2 = sm.applyJsonlChunk(read2.chunk, agents, edges);
    assert.equal(events2.length, 2);
    assert.equal(events2[0].step, 2);
    assert.equal(events2[0].agent, 'web-backend');
    assert.equal(events2[1].step, 3);
    assert.equal(events2[1].agent, 'mobile-backend');

    const snap = sm.getSnapshot();
    assert.equal(snap.steps.length, 3, 'Total steps must be 3 with zero duplicates');
    assert.equal(snap.nodeStates['development-manager'].step, 1);
    assert.equal(snap.nodeStates['web-backend'].step, 2);
    assert.equal(snap.nodeStates['mobile-backend'].step, 3);
  });

  it('2. Maps agent slugs/names and status transitions (running -> peer_sync -> test_fail -> verified) to Cytoscape node/edge highlight states, plus session-log fallback & rules.md helper', async () => {
    const { agents, edges } = buildFixtureTopology();
    const sm = new LiveTraceStateMachine();

    // Name-based resolution ("Web Backend Developer") + running
    const ev1 = sm.applyJsonlChunk(
      JSON.stringify({ ts: 2001, agent: 'Web Backend Developer', from: 'Development Manager', status: 'running' }),
      agents,
      edges
    );
    assert.equal(ev1.length, 1);
    assert.equal(ev1[0].agent, 'web-backend');
    assert.equal(ev1[0].edgeId, 'development-manager->web-backend');
    assert.equal(sm.getSnapshot().nodeStates['web-backend'].status, 'running');
    assert.ok(sm.getSnapshot().activeEdges['development-manager->web-backend']);

    // peer_sync -> highlights collaborates_with edge
    const ev2 = sm.applyJsonlChunk(
      JSON.stringify({ ts: 2002, agent: 'web-backend', to: 'mobile-backend', edgeType: 'collaborates_with', status: 'peer_sync' }),
      agents,
      edges
    );
    assert.equal(ev2.length, 1);
    assert.equal(ev2[0].status, 'peer_sync');
    assert.equal(ev2[0].edgeId, 'web-backend<->mobile-backend');
    assert.equal(sm.getSnapshot().activeEdges['web-backend<->mobile-backend'].edgeType, 'collaborates_with');

    // test_fail -> highlights feedback_loops edge on auditor
    const ev3 = sm.applyJsonlChunk(
      JSON.stringify({ ts: 2003, agent: 'web-qa', to: 'web-backend', edgeType: 'feedback_loops', status: 'test_fail' }),
      agents,
      edges
    );
    assert.equal(ev3.length, 1);
    assert.equal(ev3[0].status, 'test_fail');
    assert.equal(ev3[0].edgeId, 'web-qa~>web-backend');
    assert.equal(sm.getSnapshot().nodeStates['web-qa'].status, 'test_fail');
    assert.equal(sm.getSnapshot().activeEdges['web-qa~>web-backend'].status, 'test_fail');

    // verified -> sets node status to verified, preserves step badge, and clears active edges for that agent
    const ev4 = sm.applyJsonlChunk(
      JSON.stringify({ ts: 2004, agent: 'web-qa', status: 'verified' }),
      agents,
      edges
    );
    assert.equal(ev4.length, 1);
    const snapAfterVerify = sm.getSnapshot();
    assert.equal(snapAfterVerify.nodeStates['web-qa'].status, 'verified');
    assert.equal(snapAfterVerify.nodeStates['web-qa'].step, 4);
    assert.equal(snapAfterVerify.activeEdges['web-qa~>web-backend'], undefined, 'Active edge cleared after verification');

    // Secondary fallback parser maps Antigravity session log invoke_subagent lines
    const sessionEv = parseSessionLogLine(
      JSON.stringify({
        created_at: '2026-12-09T19:00:00Z',
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Web Backend Developer' } }],
      }),
      agents,
      edges
    );
    assert.ok(sessionEv);
    assert.equal(sessionEv.agent, 'web-backend');
    assert.equal(sessionEv.status, 'running');
    assert.equal(sessionEv.source, 'session-log');

    // Auto-setup rules.md helper is idempotent
    const ws = await makeTempDir('rules');
    const res1 = await enableLiveTraceInRules(ws);
    assert.equal(res1.added, true);
    const content = await fs.readFile(res1.rulesPath, 'utf8');
    assert.equal(hasLiveTraceRule(content), true);
    const res2 = await enableLiveTraceInRules(ws);
    assert.equal(res2.added, false);
  });

  it('3. Clearing/truncating .antigravity/live-trace.jsonl resets all active live highlights and step badges', async () => {
    const dir = await makeTempDir('truncate');
    const traceFile = path.join(dir, '.antigravity', 'live-trace.jsonl');
    await fs.mkdir(path.dirname(traceFile), { recursive: true });

    const { agents, edges } = buildFixtureTopology();
    const reader = new IncrementalJsonlReader();
    const sm = new LiveTraceStateMachine();

    await fs.writeFile(
      traceFile,
      JSON.stringify({ ts: 3001, agent: 'development-manager', status: 'running' }) +
        '\n' +
        JSON.stringify({ ts: 3002, agent: 'web-backend', from: 'development-manager', status: 'running' }) +
        '\n',
      'utf8'
    );

    const first = await reader.readAppended(traceFile);
    sm.applyJsonlChunk(first.chunk, agents, edges);
    assert.equal(sm.getSnapshot().steps.length, 2);
    assert.ok(Object.keys(sm.getSnapshot().nodeStates).length === 2);

    // Truncate live-trace.jsonl (simulating Clear button or external log reset)
    await fs.writeFile(traceFile, '', 'utf8');
    const afterTruncate = await reader.readAppended(traceFile);
    assert.equal(afterTruncate.truncated, true);
    assert.equal(reader.getOffset(traceFile), 0);

    sm.reset();
    const cleared = sm.getSnapshot();
    assert.equal(cleared.steps.length, 0);
    assert.equal(Object.keys(cleared.nodeStates).length, 0);
    assert.equal(Object.keys(cleared.activeEdges).length, 0);
    assert.equal(cleared.lastEventTs, null);
  });
});
