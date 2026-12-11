import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  addCoWorker,
  addDelegation,
  CycleDetectionError,
  removeCoWorker,
  removeFeedbackLoop,
  upsertFeedbackLoop,
} from '../src/parser/agentWriter';
import { scanWorkspace } from '../src/parser/workspaceScanner';
import { buildTopology } from '../src/graph/topologyBuilder';
import { buildPermissionsMatrix } from '../src/parser/guardrailsAnalyzer';
import { simulatePromptRouting } from '../src/ai/promptSimulator';
import { ExecutionPulseTracker } from '../src/runtime/executionPulseWatcher';
import { applyStarterTemplate } from '../src/parser/starterTemplates';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `ag-studio-loop-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function writeFileFixture(root: string, relPath: string, content: string): Promise<void> {
  const abs = path.join(root, relPath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, 'utf8');
}

after(async () => {
  for (const dir of tempDirs) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Co-Worker & Bounded Feedback Loop suite', () => {
  it('syncs symmetric collaborates_with on both agent files while preserving prose bodies', async () => {
    const root = await makeTempDir('coworker-sync');
    const home = await makeTempDir('coworker-home');

    const alphaBody = '# Alpha Designer\nCoordinate design tokens with engineering peers.';
    const betaBody = '# Beta Worker\nImplement UI components cleanly.';

    await writeFileFixture(
      root,
      '.antigravity/agents/alpha.md',
      ['---', 'name: Alpha Designer', 'role: worker', '---', '', alphaBody, ''].join('\n')
    );
    await writeFileFixture(
      root,
      '.antigravity/agents/beta.md',
      ['---', 'name: Beta Worker', 'role: worker', '---', '', betaBody, ''].join('\n')
    );

    await addCoWorker(root, 'alpha', 'beta', { homeDir: home });

    const snapAdded = await scanWorkspace(root, { homeDir: home });
    const alphaAdded = snapAdded.agents.find((a) => a.id === 'alpha');
    const betaAdded = snapAdded.agents.find((a) => a.id === 'beta');
    assert.ok(alphaAdded?.collaboratesWith?.includes('beta'));
    assert.ok(betaAdded?.collaboratesWith?.includes('alpha'));
    assert.ok(alphaAdded?.rawContent.includes('Coordinate design tokens with engineering peers.'));
    assert.ok(betaAdded?.rawContent.includes('Implement UI components cleanly.'));

    const coworkerEdges = snapAdded.edges.filter((e) => e.kind === 'coworker');
    assert.equal(coworkerEdges.length, 1, 'co-worker edge should be deduplicated to one horizontal link');

    await removeCoWorker(root, 'beta', 'alpha', { homeDir: home });
    const snapRemoved = await scanWorkspace(root, { homeDir: home });
    const alphaRemoved = snapRemoved.agents.find((a) => a.id === 'alpha');
    const betaRemoved = snapRemoved.agents.find((a) => a.id === 'beta');
    assert.equal(alphaRemoved?.collaboratesWith?.length ?? 0, 0);
    assert.equal(betaRemoved?.collaboratesWith?.length ?? 0, 0);
    assert.equal(snapRemoved.edges.filter((e) => e.kind === 'coworker').length, 0);
  });

  it('round-trips feedback_loops metadata and removes targeted loops', async () => {
    const root = await makeTempDir('feedback-rt');
    const home = await makeTempDir('feedback-home');

    await writeFileFixture(
      root,
      '.antigravity/agents/builder.md',
      ['---', 'name: Builder', 'role: worker', '---', '# Builder'].join('\n')
    );
    await writeFileFixture(
      root,
      '.antigravity/agents/tester.md',
      ['---', 'name: Tester', 'role: auditor', '---', '# Tester'].join('\n')
    );

    await upsertFeedbackLoop(
      root,
      'tester',
      {
        target: 'builder',
        trigger: 'test_fail',
        action: 'revise_and_resubmit',
        maxRetries: 3,
        onMaxRetries: 'escalate_to_supervisor',
      },
      { homeDir: home }
    );

    const snap = await scanWorkspace(root, { homeDir: home });
    const tester = snap.agents.find((a) => a.id === 'tester');
    assert.equal(tester?.feedbackLoops?.length, 1);
    assert.deepEqual(tester?.feedbackLoops?.[0], {
      target: 'builder',
      trigger: 'test_fail',
      action: 'revise_and_resubmit',
      maxRetries: 3,
      onMaxRetries: 'escalate_to_supervisor',
    });

    const fbEdge = snap.edges.find((e) => e.kind === 'feedback');
    assert.ok(fbEdge);
    assert.equal(fbEdge?.source, 'tester');
    assert.equal(fbEdge?.target, 'builder');
    assert.equal(fbEdge?.maxRetries, 3);

    await removeFeedbackLoop(root, 'tester', 'builder', 'test_fail', { homeDir: home });
    const snapAfter = await scanWorkspace(root, { homeDir: home });
    assert.equal(snapAfter.agents.find((a) => a.id === 'tester')?.feedbackLoops?.length ?? 0, 0);
  });

  it('enforces Smart Cycle Guard: blocks delegates_to cycles, allows bounded feedback cycles, flags unbounded loops', async () => {
    const root = await makeTempDir('smart-cycle');
    const home = await makeTempDir('smart-cycle-home');

    await writeFileFixture(
      root,
      '.antigravity/agents/worker-a.md',
      [
        '---',
        'name: Worker A',
        'role: worker',
        'delegates_to: [auditor-b]',
        '---',
        '# Worker A',
      ].join('\n')
    );
    await writeFileFixture(
      root,
      '.antigravity/agents/auditor-b.md',
      ['---', 'name: Auditor B', 'role: auditor', '---', '# Auditor B'].join('\n')
    );

    // Hierarchy delegation cycle (auditor-b -> worker-a) MUST be blocked
    await assert.rejects(
      () => addDelegation(root, 'auditor-b', 'worker-a', { homeDir: home }),
      (err: unknown) => err instanceof CycleDetectionError
    );

    // Bounded feedback loop in opposite direction (auditor-b ~> worker-a) + forward feedback (worker-a ~> auditor-b) MUST be allowed
    await upsertFeedbackLoop(
      root,
      'worker-a',
      { target: 'auditor-b', trigger: 'implementation_ready', maxRetries: 3 },
      { homeDir: home }
    );
    await upsertFeedbackLoop(
      root,
      'auditor-b',
      { target: 'worker-a', trigger: 'test_fail', maxRetries: 3, onMaxRetries: 'escalate_to_supervisor' },
      { homeDir: home }
    );

    const boundedSnap = await scanWorkspace(root, { homeDir: home });
    const boundedWorker = boundedSnap.agents.find((a) => a.id === 'worker-a');
    assert.equal(boundedWorker?.hasUnboundedLoop ?? false, false);
    assert.equal(
      boundedSnap.edges.some((e) => e.kind === 'feedback' && e.isUnboundedLoop),
      false
    );

    // Remove maxRetries on return edge -> Smart Cycle Guard flags unbounded cycle
    await upsertFeedbackLoop(
      root,
      'auditor-b',
      { target: 'worker-a', trigger: 'test_fail' },
      { homeDir: home },
      'worker-a'
    );
    const unboundedSnap = await scanWorkspace(root, { homeDir: home });
    assert.equal(
      unboundedSnap.edges.some((e) => e.kind === 'feedback' && e.isUnboundedLoop),
      true
    );
    assert.equal(
      unboundedSnap.agents.some((a) => a.hasUnboundedLoop),
      true
    );
  });

  it('recognizes feedback_loops to an auditor in Guardrails Matrix and clears orphan status for peer/feedback links', async () => {
    const root = await makeTempDir('guardrails-peer');
    const home = await makeTempDir('guardrails-home');

    await writeFileFixture(
      root,
      '.antigravity/agents/db-worker.md',
      [
        '---',
        'name: DB Worker',
        'role: worker',
        'mcp_servers: [postgres, filesystem]',
        'feedback_loops:',
        '  - target: qa-auditor',
        '    trigger: implementation_ready',
        '    max_retries: 2',
        '---',
        '# DB Worker',
      ].join('\n')
    );
    await writeFileFixture(
      root,
      '.antigravity/agents/qa-auditor.md',
      ['---', 'name: QA Auditor', 'role: auditor', '---', '# QA Auditor'].join('\n')
    );
    await writeFileFixture(
      root,
      '.antigravity/agents/peer-designer.md',
      [
        '---',
        'name: Peer Designer',
        'role: worker',
        'collaborates_with: [db-worker]',
        '---',
        '# Peer Designer',
      ].join('\n')
    );

    const snap = buildTopology(await scanWorkspace(root, { homeDir: home }));
    const matrix = buildPermissionsMatrix(snap);

    const workerRow = matrix.find((r) => r.agentId === 'db-worker');
    assert.ok(workerRow);
    assert.equal(workerRow?.auditorGate.gated, true);
    assert.equal(workerRow?.hasSecurityGap, false);

    // None of the three agents should be flagged as orphan because feedback & peer edges connect them
    for (const agent of snap.agents) {
      assert.equal(agent.isOrphan ?? false, false, `${agent.id} should not be orphan when linked via peer/feedback`);
    }
  });

  it('simulates test failure retry loop, tracks pulse feedback edges, and pre-wires maker-checker template', async () => {
    const root = await makeTempDir('sim-pulse-tpl');
    const home = await makeTempDir('sim-pulse-home');

    await applyStarterTemplate(root, 'maker-checker', { homeDir: home });
    const snap = await scanWorkspace(root, { homeDir: home });

    const retryLoopEdge = snap.edges.find(
      (e) => e.kind === 'feedback' && e.trigger?.includes('test_fail') && e.maxRetries === 3
    );
    assert.ok(retryLoopEdge, 'maker-checker starter template should pre-wire max_retries: 3 test_fail loop');

    const simResult = simulatePromptRouting(
      'Implement and verify database migration changes',
      snap,
      { simulateTestFailure: true }
    );
    assert.equal(simResult.simulatedFailure, true);
    assert.ok(simResult.steps.some((s) => s.isRetryStep), 'simulation should include a retry step');
    assert.ok(simResult.steps.some((s) => s.isPassStep), 'simulation should include a final pass step');

    // Pulse tracker tracks retry status on feedback edges
    const tracker = new ExecutionPulseTracker();
    const lines = [
      JSON.stringify({ agent: 'builder-worker', status: 'retrying' }),
    ];
    tracker.applyLines(lines, snap.agents, snap.edges);
    const pulse = tracker.getState();
    assert.ok(pulse.activeAgents.includes('builder-worker'));
    assert.ok(
      pulse.activeFeedbackEdges?.some((edgeId) => edgeId.includes('builder-worker')),
      'pulse tracker should record active feedback retry edge'
    );
  });
});
