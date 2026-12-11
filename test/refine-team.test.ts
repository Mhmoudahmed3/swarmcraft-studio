import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { refineAgentWithGemini } from '../src/ai/agentGenerator';
import {
  applySingleRefinementWithSync,
  applyTeamRefinementPlan,
  buildTeamRefinementPrompt,
  refineTeamWithGemini,
} from '../src/ai/teamRefiner';
import { UndoManager } from '../src/parser/undoManager';
import { scanWorkspace } from '../src/parser/workspaceScanner';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `ag-studio-refine-${prefix}-`));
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

describe('Single-Agent & Full-Team Refine suite', () => {
  it('Single-Agent Refine Normalizer rejects nonexistent skills/MCPs, deduplicates co-worker/feedback overlap, and syncs neighbors non-destructively', async () => {
    const root = await makeTempDir('single');
    const home = await makeTempDir('single-home');

    // Valid workspace skill + global skill
    await writeFileFixture(root, '.antigravity/skills/typescript-pro/SKILL.md', '# TypeScript Pro\nStrict TS patterns.\n');
    await writeFileFixture(home, '.agents/skills/playwright-skill/SKILL.md', '# Playwright\nE2E browser tests.\n');
    await writeFileFixture(
      root,
      '.antigravity/mcp_config.json',
      JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['github-mcp'] } } }, null, 2)
    );
    await writeFileFixture(root, '.antigravity/rules.md', '- Always use TypeScript strict mode.\n');

    const managerBody = '# Engineering Manager\nKeep this prose body completely untouched.';
    const peerBody = '# Backend Engineer\nKeep backend prose body intact.';

    await writeFileFixture(
      root,
      '.antigravity/agents/manager.md',
      [
        '---',
        'name: Engineering Manager',
        'role: orchestrator',
        'delegates_to: []',
        '---',
        managerBody,
        '',
      ].join('\n')
    );

    await writeFileFixture(
      root,
      '.antigravity/agents/backend-dev.md',
      [
        '---',
        'name: Backend Engineer',
        'role: worker',
        'supervised_by: manager',
        '---',
        peerBody,
        '',
      ].join('\n')
    );

    await writeFileFixture(
      root,
      '.antigravity/agents/qa-auditor.md',
      [
        '---',
        'name: QA Auditor',
        'role: auditor',
        'supervised_by: manager',
        '---',
        '# QA Auditor\nAudit code.',
        '',
      ].join('\n')
    );

    await writeFileFixture(
      root,
      '.antigravity/agents/frontend-dev.md',
      [
        '---',
        'name: Frontend Dev',
        'role: worker',
        '---',
        '# Frontend Dev\nBuild UI.',
        '',
      ].join('\n')
    );

    const config = {
      agentSearchPaths: ['.antigravity/agents'],
      skillSearchPaths: ['.antigravity/skills'],
      globalSkillSearchPaths: [path.join(home, '.agents', 'skills')],
      mcpConfigPath: '.antigravity/mcp_config.json',
      globalMcpConfigPath: path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
      defaultLayout: 'TB' as const,
      maxUndoSteps: 3,
    };

    const snapshot = await scanWorkspace(root, config);
    const targetAgent = snapshot.agents.find((a) => a.id === 'frontend-dev')!;

    const mockedProposal = [
      '```markdown',
      '---',
      'name: Frontend Dev',
      'role: worker',
      'supervised_by: manager',
      'collaborates_with:',
      '  - backend-dev',
      '  - qa-auditor',
      'feedback_loops:',
      '  - target: qa-auditor',
      '    trigger: test_fail',
      '    action: fix_and_resubmit',
      '    max_retries: 42',
      'skills:',
      '  - .antigravity/skills/typescript-pro/SKILL.md',
      '  - .antigravity/skills/nonexistent-hallucinated-skill/SKILL.md',
      '  - ~/.agents/skills/playwright-skill/SKILL.md',
      'mcp_servers:',
      '  - github',
      '  - fake-mcp-server',
      '---',
      '# Frontend Dev',
      'Refined frontend implementation prompt.',
      '```',
      '',
      'NEEDS_UPDATE: YES',
      'RECOMMENDED_SKILLS: .antigravity/skills/typescript-pro/SKILL.md, nonexistent-hallucinated-skill',
      'TEAMWORK_NOTES: Connected to manager, backend-dev peer, and qa-auditor loop.',
      'ASSESSMENT: Added TypeScript & Playwright skills and wired teamwork.',
    ].join('\n');

    const refined = await refineAgentWithGemini(
      targetAgent,
      snapshot,
      '- Always use TypeScript strict mode.',
      {
        lmFn: async () => mockedProposal,
        cliFn: async () => '',
      }
    );

    assert.equal(refined.source, 'vscode-lm');
    assert.ok(refined.proposedContent.includes('typescript-pro/SKILL.md'));
    assert.ok(refined.proposedContent.includes('playwright-skill/SKILL.md'));
    assert.ok(!refined.proposedContent.includes('nonexistent-hallucinated-skill'));
    assert.ok(refined.proposedContent.includes('github'));
    assert.ok(!refined.proposedContent.includes('fake-mcp-server'));
    // max_retries clamped to 10
    assert.ok(refined.proposedContent.includes('max_retries: 10'));

    // qa-auditor should be in feedback_loops, NOT duplicated in collaborates_with
    const collabSection = refined.proposedContent.match(/collaborates_with:\n([\s\S]*?)(?=\n[a-z_]+:|\n---)/i)?.[1] ?? '';
    assert.ok(collabSection.includes('backend-dev'));
    assert.ok(!collabSection.includes('qa-auditor'));

    // Apply with bidirectional neighbor sync
    const syncRes = await applySingleRefinementWithSync(root, 'frontend-dev', refined.proposedContent, {
      homeDir: home,
    });
    assert.ok(syncRes.updatedNeighbors.includes('manager'));
    assert.ok(syncRes.updatedNeighbors.includes('backend-dev'));

    const updatedManager = await fs.readFile(path.join(root, '.antigravity/agents/manager.md'), 'utf8');
    const updatedBackend = await fs.readFile(path.join(root, '.antigravity/agents/backend-dev.md'), 'utf8');

    assert.ok(updatedManager.includes('frontend-dev'));
    assert.ok(updatedManager.includes(managerBody), 'Manager prose body must be preserved untouched');
    assert.ok(updatedBackend.includes('frontend-dev'));
    assert.ok(updatedBackend.includes(peerBody), 'Backend prose body must be preserved untouched');
  });

  it('Team Refine Normalizer enforces Smart Cycle Guard, clamps max_retries, and supports single atomic multi-file Undo', async () => {
    const root = await makeTempDir('team');
    const home = await makeTempDir('team-home');

    await writeFileFixture(root, '.antigravity/skills/arch-skill/SKILL.md', '# Architecture\nSystem design.\n');
    await writeFileFixture(root, '.antigravity/skills/qa-skill/SKILL.md', '# QA\nTesting strategy.\n');
    await writeFileFixture(
      root,
      '.antigravity/mcp_config.json',
      JSON.stringify({ mcpServers: { postgres: { command: 'npx', args: ['pg'] } } }, null, 2)
    );

    const origLead = '---\nname: Lead\nrole: orchestrator\n---\nOriginal Lead body.';
    const origDev = '---\nname: Dev\nrole: worker\n---\nOriginal Dev body.';
    const origQa = '---\nname: QA\nrole: auditor\n---\nOriginal QA body.';

    await writeFileFixture(root, '.antigravity/agents/lead.md', origLead);
    await writeFileFixture(root, '.antigravity/agents/dev.md', origDev);
    await writeFileFixture(root, '.antigravity/agents/qa.md', origQa);

    const config = {
      agentSearchPaths: ['.antigravity/agents'],
      skillSearchPaths: ['.antigravity/skills'],
      globalSkillSearchPaths: [path.join(home, '.agents', 'skills')],
      mcpConfigPath: '.antigravity/mcp_config.json',
      globalMcpConfigPath: path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
      defaultLayout: 'TB' as const,
      maxUndoSteps: 3,
    };

    const snapshot = await scanWorkspace(root, config);

    // Mock Gemini returning a cycle lead -> dev -> qa -> lead and invalid max_retries=0
    const mockedTeamJson = JSON.stringify({
      architectureSummary: 'Organized Lead -> Dev with QA bounded review loop.',
      structuralChanges: ['Assigned Lead as root orchestrator', 'Added QA review loop with Dev'],
      agents: [
        {
          id: 'lead',
          role: 'orchestrator',
          supervised_by: null,
          delegates_to: ['dev', 'qa'],
          collaborates_with: ['dev'],
          feedback_loops: [],
          skills: ['.antigravity/skills/arch-skill/SKILL.md', '.antigravity/skills/ghost/SKILL.md'],
          mcp_servers: ['postgres', 'ghost-mcp'],
          thinking_level: 'high',
          notes: 'Removed off-domain hallucinated skills.',
          prompt_body: '# Lead\nCoordinate Dev and QA cleanly.',
        },
        {
          id: 'dev',
          role: 'worker',
          supervised_by: 'lead',
          delegates_to: ['qa'],
          collaborates_with: ['qa'],
          feedback_loops: [
            { target: 'qa', trigger: 'test_fail', action: 'revise', max_retries: 0, on_max_retries: 'escalate_to_supervisor' },
          ],
          skills: ['.antigravity/skills/arch-skill/SKILL.md'],
          mcp_servers: ['postgres'],
          thinking_level: 'medium',
          notes: 'Wired supervised_by lead and QA loop.',
          prompt_body: '# Dev\nImplement features and pass QA.',
        },
        {
          id: 'qa',
          role: 'auditor',
          supervised_by: 'lead',
          // Intentional cycle attempt back to lead! Smart Cycle Guard must strip 'lead'
          delegates_to: ['lead'],
          collaborates_with: [],
          feedback_loops: [],
          skills: ['.antigravity/skills/qa-skill/SKILL.md'],
          mcp_servers: [],
          thinking_level: 'high',
          notes: 'Audit Dev deliverables.',
          prompt_body: '# QA\nVerify quality gates.',
        },
      ],
    });

    const plan = await refineTeamWithGemini(
      snapshot,
      undefined,
      { scopeLabel: 'Entire Workspace Topology' },
      { lmFn: async () => mockedTeamJson, cliFn: async () => '' }
    );

    assert.equal(plan.source, 'vscode-lm');
    assert.equal(plan.agents.length, 3);

    const qaProposal = plan.agents.find((a) => a.id === 'qa')!;
    const devProposal = plan.agents.find((a) => a.id === 'dev')!;
    const leadProposal = plan.agents.find((a) => a.id === 'lead')!;

    // Smart Cycle Guard should strip qa -> lead
    assert.ok(!qaProposal.proposedContent.includes('delegates_to:\n  - lead'));
    // max_retries=0 clamped to 1
    assert.ok(devProposal.proposedContent.includes('max_retries: 1'));
    // qa deduplicated from dev.collaborates_with because dev->qa feedback_loop exists
    const devCollab = devProposal.proposedContent.match(/collaborates_with:\n([\s\S]*?)(?=\n[a-z_]+:|\n---)/i)?.[1] ?? '';
    assert.ok(!devCollab.includes('qa'));
    // Orchestrator least-privilege: heavy 'postgres' stripped from lead, ghost stripped
    assert.ok(!leadProposal.proposedContent.includes('ghost'));

    // Apply via UndoManager and undo atomically in 1 step
    const undoManager = new UndoManager(3);
    await undoManager.runWithUndo(root, 'Refine Team (3 agents)', { homeDir: home }, null, () =>
      applyTeamRefinementPlan(
        root,
        plan.agents.map((a) => ({ id: a.id, proposedContent: a.proposedContent })),
        { homeDir: home }
      )
    );

    const devAfterApply = await fs.readFile(path.join(root, '.antigravity/agents/dev.md'), 'utf8');
    assert.ok(devAfterApply.includes('# Dev\nImplement features and pass QA.'));

    const undone = await undoManager.undo();
    assert.ok(undone);
    assert.equal(await fs.readFile(path.join(root, '.antigravity/agents/lead.md'), 'utf8'), origLead);
    assert.equal(await fs.readFile(path.join(root, '.antigravity/agents/dev.md'), 'utf8'), origDev);
    assert.equal(await fs.readFile(path.join(root, '.antigravity/agents/qa.md'), 'utf8'), origQa);
  });

  it('Budget Guard prunes off-domain skills beyond 3, strips hallucinated MCP IDs, and enforces orchestrator least-privilege MCPs', async () => {
    const root = await makeTempDir('budget');
    const home = await makeTempDir('budget-home');

    for (const s of ['skill-one', 'skill-two', 'skill-three', 'skill-four', 'skill-five']) {
      await writeFileFixture(root, `.antigravity/skills/${s}/SKILL.md`, `# ${s}\nSkill description for ${s}.\n`);
    }
    await writeFileFixture(
      root,
      '.antigravity/mcp_config.json',
      JSON.stringify(
        {
          mcpServers: {
            context7: { command: 'npx', args: ['c7'] },
            supabase: { command: 'npx', args: ['sb'] },
          },
        },
        null,
        2
      )
    );
    await writeFileFixture(
      root,
      '.antigravity/agents/coordinator.md',
      '---\nname: Coordinator\nrole: orchestrator\n---\n# Coordinator\nManage team.\n'
    );

    const config = {
      agentSearchPaths: ['.antigravity/agents'],
      skillSearchPaths: ['.antigravity/skills'],
      globalSkillSearchPaths: [path.join(home, '.agents', 'skills')],
      mcpConfigPath: '.antigravity/mcp_config.json',
      globalMcpConfigPath: path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
      defaultLayout: 'TB' as const,
      maxUndoSteps: 3,
    };

    const snapshot = await scanWorkspace(root, config);
    const coordinator = snapshot.agents.find((a) => a.id === 'coordinator')!;

    const bloatedProposal = [
      '```markdown',
      '---',
      'name: Coordinator',
      'role: orchestrator',
      'skills:',
      '  - .antigravity/skills/skill-one/SKILL.md',
      '  - .antigravity/skills/skill-two/SKILL.md',
      '  - .antigravity/skills/skill-three/SKILL.md',
      '  - .antigravity/skills/skill-four/SKILL.md',
      '  - .antigravity/skills/skill-five/SKILL.md',
      '  - .antigravity/skills/not-real-skill/SKILL.md',
      'mcp_servers:',
      '  - context7',
      '  - supabase',
      '  - invented-mcp',
      '---',
      '# Coordinator',
      'Coordinate delivery cleanly.',
      '```',
      '',
      'NEEDS_UPDATE: YES',
      'ASSESSMENT: Cleaned up skills and MCPs.',
    ].join('\n');

    const refined = await refineAgentWithGemini(coordinator, snapshot, undefined, {
      lmFn: async () => bloatedProposal,
      cliFn: async () => '',
    });

    const skillMatches = refined.proposedContent.match(/SKILL\.md/g) ?? [];
    assert.equal(skillMatches.length, 2, 'Should cap skills at 2 max');
    assert.ok(!refined.proposedContent.includes('not-real-skill'));
    assert.ok(!refined.proposedContent.includes('invented-mcp'));
    assert.ok(refined.proposedContent.includes('context7'), 'Lightweight docs MCP kept on orchestrator');
    assert.ok(!refined.proposedContent.includes('supabase'), 'Heavy database/runtime MCP stripped from orchestrator');
  });

  it('Prompt includes all 7 canonical relationship triggers and thinking_level optimization, and normalizer preserves them', async () => {
    const root = await makeTempDir('relations-thinking');
    const home = await makeTempDir('relations-thinking-home');

    await writeFileFixture(
      root,
      '.antigravity/agents/lead.md',
      [
        '---',
        'name: Lead',
        'role: orchestrator',
        'model: gemini-4-hydrogen',
        'thinking_level: medium',
        'delegates_to:',
        '  - builder',
        '---',
        '# Lead',
        'Orchestrate the team.',
      ].join('\n')
    );

    await writeFileFixture(
      root,
      '.antigravity/agents/builder.md',
      [
        '---',
        'name: Builder',
        'role: worker',
        'model: gemini-3.8-flash',
        'supervised_by: lead',
        '---',
        '# Builder',
        'Build features.',
      ].join('\n')
    );

    await writeFileFixture(
      root,
      '.antigravity/agents/qa.md',
      [
        '---',
        'name: QA',
        'role: auditor',
        'model: gemini-3.8-flash',
        'supervised_by: lead',
        '---',
        '# QA',
        'Verify quality.',
      ].join('\n')
    );

    const snapshot = await scanWorkspace(root, { homeDir: home });
    const prompt = buildTeamRefinementPrompt(snapshot);

    for (const expected of [
      '7 CANONICAL RELATIONSHIP TYPES',
      'code_context_ready',
      'requirements_ready',
      'decision_ready',
      'plan_ready',
      'implementation_ready',
      'audit_passed',
      'test_fail',
      'review_reject',
      'max_retries_exceeded',
      'thinking_level',
      '"reasoning"',
    ]) {
      assert.ok(prompt.includes(expected), `Expected prompt to include "${expected}"`);
    }

    const mockedTeamJson = JSON.stringify({
      reasoning: 'Lead needs xhigh thinking; builder should submit implementation_ready to QA; QA sends audit_passed back to lead.',
      architecture_summary: 'Wired stage handoff, QA sign-off, and thinking_level.',
      structural_changes: ['Upgraded lead thinking_level to xhigh and wired implementation_ready / audit_passed.'],
      agents: [
        {
          id: 'lead',
          role: 'orchestrator',
          thinking_level: 'xhigh',
          delegates_to: ['builder', 'qa'],
          collaborates_with: [],
          feedback_loops: [],
        },
        {
          id: 'builder',
          role: 'worker',
          thinking_level: 'medium',
          supervised_by: 'lead',
          feedback_loops: [
            { target: 'qa', trigger: 'implementation_ready', action: 'submit for QA', max_retries: 3, on_max_retries: 'escalate_to_supervisor' },
          ],
        },
        {
          id: 'qa',
          role: 'auditor',
          thinking_level: 'high',
          supervised_by: 'lead',
          feedback_loops: [
            { target: 'lead', trigger: 'audit_passed', action: 'report verification passed', max_retries: 1, on_max_retries: 'halt' },
          ],
        },
      ],
    });

    const plan = await refineTeamWithGemini(
      snapshot,
      undefined,
      { scopeLabel: 'Entire Workspace Topology' },
      { lmFn: async () => mockedTeamJson, cliFn: async () => '' }
    );

    const leadProposal = plan.agents.find((a) => a.id === 'lead')!;
    const builderProposal = plan.agents.find((a) => a.id === 'builder')!;
    const qaProposal = plan.agents.find((a) => a.id === 'qa')!;

    assert.ok(leadProposal.proposedContent.includes('thinking_level: xhigh'));
    assert.ok(builderProposal.proposedContent.includes('trigger: implementation_ready'));
    assert.ok(qaProposal.proposedContent.includes('trigger: audit_passed'));
    assert.ok(qaProposal.proposedContent.includes('thinking_level: high'));
  });
});
