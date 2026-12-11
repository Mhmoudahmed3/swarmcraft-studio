import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createAgent,
  deleteAgent,
  saveAgentCode,
  setAgentModel,
} from '../src/parser/agentWriter';
import { UndoManager } from '../src/parser/undoManager';
import { scanWorkspace } from '../src/parser/workspaceScanner';
import { readStudioLayout } from '../src/parser/layoutManager';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `ag-studio-delundo-${prefix}-`));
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

describe('Delete Agent & 3-Step Undo History suite', () => {
  it('deletes an agent file, cleans references on other agents, removes nodePositions, and preserves sibling prose bodies', async () => {
    const root = await makeTempDir('delete-clean');
    const home = await makeTempDir('delete-home');

    const supBody = '# Lead Orchestrator\nCoordinate architecture cleanly.';
    const peerBody = '# Quality Auditor\nReview PRs thoroughly.';

    await writeFileFixture(
      root,
      '.antigravity/agents/lead.md',
      [
        '---',
        'name: Lead Orchestrator',
        'role: orchestrator',
        'delegates_to:',
        '  - target-worker',
        '  - auditor',
        '---',
        '',
        supBody,
        '',
      ].join('\n')
    );
    await writeFileFixture(
      root,
      '.antigravity/agents/target-worker.md',
      [
        '---',
        'name: Target Worker',
        'role: worker',
        'supervised_by: lead',
        'collaborates_with: [auditor]',
        '---',
        '# Target Worker',
      ].join('\n')
    );
    await writeFileFixture(
      root,
      '.antigravity/agents/auditor.md',
      [
        '---',
        'name: Quality Auditor',
        'role: auditor',
        'supervised_by: lead',
        'collaborates_with: [target-worker]',
        'feedback_loops:',
        '  - target: target-worker',
        '    trigger: on: test_fail',
        '    max_retries: 3',
        '---',
        '',
        peerBody,
        '',
      ].join('\n')
    );
    await writeFileFixture(
      root,
      '.antigravity/studio-layout.json',
      JSON.stringify(
        {
          version: 1,
          groups: [],
          nodePositions: {
            lead: { x: 100, y: 100 },
            'target-worker': { x: 200, y: 200 },
          },
        },
        null,
        2
      )
    );

    const res = await deleteAgent(root, 'target-worker', { homeDir: home });
    assert.equal(res.deletedId, 'target-worker');

    const snapAfter = await scanWorkspace(root, { homeDir: home });
    assert.equal(snapAfter.agents.some((a) => a.id === 'target-worker'), false);

    const leadAfter = snapAfter.agents.find((a) => a.id === 'lead');
    assert.deepEqual(leadAfter?.delegatesTo, ['auditor']);
    assert.ok(leadAfter?.rawContent.includes(supBody));

    const auditorAfter = snapAfter.agents.find((a) => a.id === 'auditor');
    assert.equal(auditorAfter?.collaboratesWith?.length ?? 0, 0);
    assert.equal(auditorAfter?.feedbackLoops?.length ?? 0, 0);
    assert.ok(auditorAfter?.rawContent.includes(peerBody));

    const layoutAfter = await readStudioLayout(root);
    assert.equal(layoutAfter.nodePositions['target-worker'], undefined);
    assert.deepEqual(layoutAfter.nodePositions.lead, { x: 100, y: 100 });
  });

  it('undoes up to the past 3 steps including agent deletion, creation, and edits, dropping older steps beyond 3', async () => {
    const root = await makeTempDir('undo-3-steps');
    const home = await makeTempDir('undo-home');
    const undoManager = new UndoManager(3);

    await writeFileFixture(
      root,
      '.antigravity/agents/alpha.md',
      [
        '---',
        'name: Alpha',
        'role: orchestrator',
        'model: auto',
        'delegates_to: []',
        '---',
        '# Alpha Initial',
      ].join('\n')
    );

    // Step 1: Change model on alpha (this will be evicted once 4th step runs!)
    await undoManager.runWithUndo(root, 'Model Step 1', { homeDir: home }, 'alpha', () =>
      setAgentModel(root, 'alpha', 'gemini-4-hydrogen', { homeDir: home })
    );

    // Step 2: Create beta under alpha
    await undoManager.runWithUndo(root, 'Create Beta Step 2', { homeDir: home }, null, () =>
      createAgent(
        root,
        { id: 'beta', name: 'Beta', role: 'worker', parentId: 'alpha' },
        { homeDir: home }
      )
    );

    // Step 3: Edit beta code
    await undoManager.runWithUndo(root, 'Edit Beta Step 3', { homeDir: home }, 'beta', () =>
      saveAgentCode(
        root,
        'beta',
        ['---', 'name: Beta', 'role: worker', 'supervised_by: alpha', '---', '# Beta Custom'].join('\n'),
        { homeDir: home }
      )
    );

    // Step 4: Delete beta (now stack has Steps 2, 3, 4; Step 1 was dropped)
    await undoManager.runWithUndo(root, 'Delete Beta Step 4', { homeDir: home }, 'beta', () =>
      deleteAgent(root, 'beta', { homeDir: home })
    );

    assert.equal(undoManager.getState().count, 3);
    assert.equal(undoManager.getState().nextLabel, 'Delete Beta Step 4');

    // Undo Step 4 -> restores deleted beta AND re-links alpha.delegates_to
    const u4 = await undoManager.undo();
    assert.equal(u4?.label, 'Delete Beta Step 4');
    assert.equal(u4?.selectedAgentIdAfterUndo, 'beta');
    let snap = await scanWorkspace(root, { homeDir: home });
    const betaRestored = snap.agents.find((a) => a.id === 'beta');
    assert.ok(betaRestored);
    assert.ok(betaRestored?.rawContent.includes('# Beta Custom'));
    assert.ok(snap.agents.find((a) => a.id === 'alpha')?.delegatesTo.includes('beta'));

    // Undo Step 3 -> restores beta's pre-edit content
    const u3 = await undoManager.undo();
    assert.equal(u3?.label, 'Edit Beta Step 3');
    snap = await scanWorkspace(root, { homeDir: home });
    assert.equal(snap.agents.find((a) => a.id === 'beta')?.rawContent.includes('# Beta Custom'), false);

    // Undo Step 2 -> removes newly created beta.md and cleans alpha.delegates_to
    const u2 = await undoManager.undo();
    assert.equal(u2?.label, 'Create Beta Step 2');
    snap = await scanWorkspace(root, { homeDir: home });
    assert.equal(snap.agents.some((a) => a.id === 'beta'), false);
    assert.deepEqual(snap.agents.find((a) => a.id === 'alpha')?.delegatesTo, []);

    // Past 3 steps exhausted -> Step 1 was evicted, undo returns null, alpha keeps Step 1 model
    const u1 = await undoManager.undo();
    assert.equal(u1, null);
    assert.equal(undoManager.getState().canUndo, false);
    snap = await scanWorkspace(root, { homeDir: home });
    assert.equal(snap.agents.find((a) => a.id === 'alpha')?.model, 'gemini-4-hydrogen');
  });
});
