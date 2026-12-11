import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  extractBalancedJsonObject,
  refineAgentWithGemini,
} from '../src/ai/agentGenerator';
import {
  applyTeamRefinementPlan,
  buildFallbackTeamRefinement,
  buildTeamRefineModalViewModel,
  normalizeTeamRefinementPlan,
  refineTeamWithGemini,
} from '../src/ai/teamRefiner';
import {
  detectSkillStackMismatch,
  detectWorkspaceStack,
  isContextModeEligible,
} from '../src/parser/stackDetector';
import { UndoManager } from '../src/parser/undoManager';
import { scanWorkspace } from '../src/parser/workspaceScanner';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `ag-studio-refinefix-${prefix}-`));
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

describe('Refine & Refine Team Pipeline Fixes suite', () => {
  it('1. Multi-Tier QA Awareness: workers already wired to platform QA are NOT wired to department QA, while unverified workers ARE flagged', async () => {
    const root = await makeTempDir('multitier-qa');
    const home = await makeTempDir('multitier-qa-home');

    await writeFileFixture(
      root,
      '.antigravity/agents/development-manager.md',
      '---\nname: Development Manager\nrole: orchestrator\ndelegates_to:\n  - development-qa-tester\n  - web-qa-tester\n  - web-frontend\n  - orphan-worker\n---\n# Development Manager\nCoordinate squads.\n'
    );
    // Department/release-level auditor (alphabetically first auditor!)
    await writeFileFixture(
      root,
      '.antigravity/agents/development-qa-tester.md',
      '---\nname: Development Department QA Tester\nrole: auditor\nsupervised_by: development-manager\nfeedback_loops:\n  - target: web-qa-tester\n    trigger: release_gate_fail\n    action: revise_and_resubmit\n    max_retries: 3\n---\n# Development QA\nFinal release gate.\n'
    );
    await writeFileFixture(
      root,
      '.antigravity/agents/web-qa-tester.md',
      '---\nname: Web QA Tester\nrole: auditor\nsupervised_by: development-manager\nfeedback_loops:\n  - target: web-frontend\n    trigger: test_fail\n    action: revise_and_resubmit\n    max_retries: 3\n---\n# Web QA\nVerify web squad.\n'
    );
    // Worker already gated by web-qa-tester
    await writeFileFixture(
      root,
      '.antigravity/agents/web-frontend.md',
      '---\nname: Web Frontend\nrole: worker\nsupervised_by: development-manager\nfeedback_loops:\n  - target: web-qa-tester\n    trigger: implementation_ready\n    action: revise_and_resubmit\n    max_retries: 3\n---\n# Web Frontend\nBuild React UI.\n'
    );
    // Worker with ZERO auditor path
    await writeFileFixture(
      root,
      '.antigravity/agents/orphan-worker.md',
      '---\nname: Orphan Worker\nrole: worker\nsupervised_by: development-manager\n---\n# Orphan Worker\nUnverified worker.\n'
    );

    const snapshot = await scanWorkspace(root, { homeDir: home, includeGlobalSkills: false });
    const plan = await buildFallbackTeamRefinement(snapshot);

    const webFrontend = plan.agents.find((a) => a.id === 'web-frontend')!;
    const orphanWorker = plan.agents.find((a) => a.id === 'orphan-worker')!;
    const deptQa = plan.agents.find((a) => a.id === 'development-qa-tester')!;

    // CRITICAL: web-frontend must NOT be wired to development-qa-tester!
    assert.ok(
      !webFrontend.feedbackLoops.some((f) => f.target === 'development-qa-tester'),
      'Worker already gated by web-qa-tester must NOT be wired to development-qa-tester'
    );
    assert.ok(webFrontend.feedbackLoops.some((f) => f.target === 'web-qa-tester'));

    // Unverified orphan-worker SHOULD get a bounded QA loop (preferring squad QA over department QA)
    assert.ok(orphanWorker.feedbackLoops.length > 0, 'Unverified worker with zero auditor path should be gated');

    // Auditor-to-auditor code-revision action must be converted to route_fix_and_reverify
    const crossTierLoop = deptQa.feedbackLoops.find((f) => f.target === 'web-qa-tester');
    assert.ok(crossTierLoop);
    assert.equal(crossTierLoop.action, 'route_fix_and_reverify');
  });

  it('2. Stack-mismatched skills are flagged for removal when absent from package.json/pubspec.yaml and context-mode is gated by role', async () => {
    const root = await makeTempDir('stack');
    const home = await makeTempDir('stack-home');

    // Workspace has React + TypeScript ONLY (NO fp-ts, NO Flutter/pubspec.yaml)
    await writeFileFixture(
      root,
      'package.json',
      JSON.stringify({ name: 'demo', dependencies: { react: '^19.0.0', typescript: '^5.7.0' } }, null, 2)
    );
    await writeFileFixture(root, '.antigravity/skills/react-patterns/SKILL.md', '# React Patterns\nClean React.\n');
    await writeFileFixture(home, '.agents/skills/fp-backend/SKILL.md', '# fp-ts Backend\nUse fp-ts TaskEither.\n');
    await writeFileFixture(home, '.agents/skills/flutter-expert/SKILL.md', '# Flutter Expert\nDart 3 widgets.\n');
    await writeFileFixture(home, '.agents/skills/context-mode/SKILL.md', '# Context Mode\nShell sandbox.\n');

    await writeFileFixture(
      root,
      '.antigravity/agents/manager.md',
      [
        '---',
        'name: Manager',
        'role: orchestrator',
        'skills:',
        '  - ~/.agents/skills/context-mode/SKILL.md',
        '---',
        '# Manager',
        'Orchestrate.',
      ].join('\n')
    );
    await writeFileFixture(
      root,
      '.antigravity/agents/web-backend.md',
      [
        '---',
        'name: Web Backend',
        'role: worker',
        'supervised_by: manager',
        'skills:',
        '  - .antigravity/skills/react-patterns/SKILL.md',
        '  - ~/.agents/skills/fp-backend/SKILL.md',
        '  - ~/.agents/skills/flutter-expert/SKILL.md',
        '---',
        '# Web Backend',
        'Build TypeScript APIs.',
      ].join('\n')
    );

    const stack = await detectWorkspaceStack(root);
    assert.ok(stack.hasManifests);
    assert.ok(stack.frameworks.includes('react'));
    assert.ok(!stack.dependencies.has('fp-ts'));

    const fpMismatch = detectSkillStackMismatch(
      { id: 'fp-backend', name: 'fp-backend', relativePath: '~/.agents/skills/fp-backend/SKILL.md' },
      stack
    );
    assert.equal(fpMismatch.mismatched, true);

    assert.equal(
      isContextModeEligible({ id: 'manager', name: 'Manager', role: 'orchestrator', mcpServers: [], rawContent: '' }),
      false
    );
    assert.equal(
      isContextModeEligible({ id: 'db-worker', name: 'DB Worker', role: 'worker', mcpServers: ['supabase'], rawContent: 'SQL' }),
      false
    );
    assert.equal(
      isContextModeEligible({ id: 'qa-auditor', name: 'QA Auditor', role: 'auditor', mcpServers: [], rawContent: 'Run tests' }),
      true
    );

    const snapshot = await scanWorkspace(root, { homeDir: home, includeGlobalSkills: true });
    const plan = await buildFallbackTeamRefinement(snapshot);

    const backendProposal = plan.agents.find((a) => a.id === 'web-backend')!;
    const managerProposal = plan.agents.find((a) => a.id === 'manager')!;

    assert.ok(!backendProposal.skills.some((s) => s.includes('fp-backend')), 'fp-backend must be removed when fp-ts is absent');
    assert.ok(!backendProposal.skills.some((s) => s.includes('flutter-expert')), 'flutter-expert must be removed when pubspec.yaml is absent');
    assert.ok(backendProposal.skills.some((s) => s.includes('react-patterns')));
    assert.ok(backendProposal.categorizedNotes?.some((n) => n.category === 'SKILLS & TOKENS'));
    assert.ok(!managerProposal.skills.some((s) => s.includes('context-mode')), 'context-mode must never be kept on orchestrator');
  });

  it('3. Agents >8k tokens trigger skill trimming (<=2) and bloated Computer skill compression (>2,500 tok) with atomic Undo', async () => {
    const root = await makeTempDir('tokens');
    const home = await makeTempDir('tokens-home');

    // Create a bloated Computer SKILL.md (~4,000 tokens = ~16,000 chars)
    const bloatedTutorial = [
      '---',
      'name: Bloated Backend Guide',
      'category: Backend',
      'description: Giant tutorial boilerplate.',
      '---',
      '# Bloated Backend Guide',
      '## Core Rules',
      '- Always validate payloads with schema guards.',
      '- Never leak stack traces in API error responses.',
      '- Keep handlers idempotent and stateless.',
      '- Use parameterized queries everywhere.',
      '',
      '## Tutorial Boilerplate',
      'Lorem ipsum tutorial paragraph explaining basic HTTP concepts. '.repeat(260),
    ].join('\n');

    await writeFileFixture(home, '.agents/skills/bloated-backend/SKILL.md', bloatedTutorial);
    await writeFileFixture(home, '.agents/skills/extra-skill-a/SKILL.md', '# Extra A\n' + 'Details. '.repeat(1200));
    await writeFileFixture(home, '.agents/skills/extra-skill-b/SKILL.md', '# Extra B\n' + 'Details. '.repeat(1200));

    const origAgentMd = [
      '---',
      'name: Backend Developer',
      'role: worker',
      'skills:',
      '  - ~/.agents/skills/bloated-backend/SKILL.md',
      '  - ~/.agents/skills/extra-skill-a/SKILL.md',
      '  - ~/.agents/skills/extra-skill-b/SKILL.md',
      '---',
      '# Backend Developer',
      'Build reliable APIs.',
      '',
    ].join('\n');
    await writeFileFixture(root, '.antigravity/agents/backend-dev.md', origAgentMd);

    const snapshot = await scanWorkspace(root, { homeDir: home, includeGlobalSkills: true });
    const agent = snapshot.agents.find((a) => a.id === 'backend-dev')!;
    assert.ok((agent.tokenEstimate?.totalTokens ?? 0) > 8000, 'Fixture agent should start above 8k tok');

    const plan = await buildFallbackTeamRefinement(snapshot);
    const proposal = plan.agents.find((a) => a.id === 'backend-dev')!;

    assert.ok(proposal.skills.length <= 2, 'Skills capped to 1-2 focused skills');
    assert.ok((proposal.skillCompressions?.length ?? 0) >= 1, 'Bloated >2.5k tok Computer skill must trigger compression proposal');
    const comp = proposal.skillCompressions!.find((c) =>
      c.sourceRelativePath.includes('bloated-backend')
    )!;
    assert.ok(comp, 'Bloated backend Computer skill must be included in compression proposals');
    assert.ok(comp.beforeTokens > 2500);
    assert.ok(comp.afterTokens <= 800, `Compressed checklist should be lean (~300-600 tok), got ${comp.afterTokens}`);
    assert.ok((proposal.afterTokens ?? 99999) < (proposal.beforeTokens ?? 0), 'After tokens must drop significantly');

    // Apply atomically with UndoManager and verify 1-step Undo removes cloned skill & restores agent
    const undoManager = new UndoManager(3);
    await undoManager.runWithUndo(root, 'Refine Team (1 agent)', { homeDir: home }, null, () =>
      applyTeamRefinementPlan(
        root,
        [{ id: proposal.id, proposedContent: proposal.proposedContent }],
        { homeDir: home },
        plan.skillCompressions
      )
    );

    const compressedAbs = path.resolve(root, comp.targetWorkspacePath);
    const compressedFile = await fs.readFile(compressedAbs, 'utf8');
    assert.ok(compressedFile.includes('Always validate payloads'));
    const updatedAgent = await fs.readFile(path.join(root, '.antigravity/agents/backend-dev.md'), 'utf8');
    assert.ok(updatedAgent.includes(comp.targetWorkspacePath));

    await undoManager.undo();
    assert.equal(await fs.readFile(path.join(root, '.antigravity/agents/backend-dev.md'), 'utf8'), origAgentMd);
    await assert.rejects(() => fs.access(compressedAbs), 'Undo must delete newly cloned compressed workspace skill');
  });

  it('4. Rejects duplicate collaborates_with + feedback_loops edges, strips boss-bypass edges, detects peer contracts and designer role inversion', async () => {
    const root = await makeTempDir('hygiene');
    const home = await makeTempDir('hygiene-home');

    await writeFileFixture(
      root,
      '.antigravity/agents/ceo-manager.md',
      '---\nname: CEO Manager\nrole: orchestrator\ndelegates_to:\n  - ui-ux-designer\n---\n# CEO\nTop level.\n'
    );
    await writeFileFixture(
      root,
      '.antigravity/agents/ui-ux-designer.md',
      '---\nname: UI/UX Designer\nrole: orchestrator\nsupervised_by: ceo-manager\ndelegates_to:\n  - web-backend\n  - mobile-backend\n---\n# UI/UX Designer\nDesign UI.\n'
    );
    await writeFileFixture(
      root,
      '.antigravity/agents/qa-tester.md',
      '---\nname: QA Tester\nrole: auditor\nsupervised_by: ui-ux-designer\n---\n# QA Tester\nTest.\n'
    );
    // web-backend has BOTH a boss-bypass wire to ceo-manager AND duplicate peer+feedback to qa-tester
    await writeFileFixture(
      root,
      '.antigravity/agents/web-backend.md',
      [
        '---',
        'name: Web Backend',
        'role: worker',
        'supervised_by: ui-ux-designer',
        'collaborates_with:',
        '  - ceo-manager',
        '  - qa-tester',
        'feedback_loops:',
        '  - target: qa-tester',
        '    trigger: test_fail',
        '    action: revise_and_resubmit',
        '    max_retries: 3',
        '---',
        '# Web Backend',
        'Web API.',
      ].join('\n')
    );
    await writeFileFixture(
      root,
      '.antigravity/agents/mobile-backend.md',
      '---\nname: Mobile Backend\nrole: worker\nsupervised_by: ui-ux-designer\nfeedback_loops:\n  - target: qa-tester\n    trigger: test_fail\n    action: revise_and_resubmit\n    max_retries: 3\n---\n# Mobile Backend\nMobile API.\n'
    );

    const snapshot = await scanWorkspace(root, { homeDir: home, includeGlobalSkills: false });
    const plan = await buildFallbackTeamRefinement(snapshot);

    const webBackend = plan.agents.find((a) => a.id === 'web-backend')!;
    const designer = plan.agents.find((a) => a.id === 'ui-ux-designer')!;

    // Boss-bypass edge to ceo-manager stripped
    assert.ok(!webBackend.collaboratesWith.includes('ceo-manager'), 'Boss-bypass co-worker wire must be stripped');
    // Duplicate peer+feedback to qa-tester stripped from collaboratesWith
    assert.ok(!webBackend.collaboratesWith.includes('qa-tester'), 'Duplicate co-worker overlapping feedback loop must be stripped');
    // Missing peer contract between web-backend and mobile-backend detected & added
    assert.ok(webBackend.collaboratesWith.includes('mobile-backend'), 'Coupled backends should get symmetric collaborates_with link');
    // Role mismatch flagged for UI/UX Designer acting as orchestrator over backend workers
    assert.ok(
      designer.categorizedNotes?.some((n) => n.category === 'ROLES'),
      'UI/UX Designer supervising backend workers must emit a ROLES finding'
    );
  });

  it('5. AI parse/failure paths surface diagnostic ai_error instead of silently falling back, and JSON extractor + 1-shot retry recover malformed output', async () => {
    const root = await makeTempDir('ai-diag');
    const home = await makeTempDir('ai-diag-home');

    await writeFileFixture(root, '.antigravity/agents/dev.md', '---\nname: Dev\nrole: worker\n---\n# Dev\nBuild.\n');
    const snapshot = await scanWorkspace(root, { homeDir: home, includeGlobalSkills: false });

    // Balanced JSON extractor handles markdown fences + trailing prose containing braces
    const fencedWithTrailing = 'Here is the plan:\n```json\n{"agents":[{"id":"dev"}]}\n```\nNote: ignore {extra} braces.';
    const extracted = extractBalancedJsonObject(fencedWithTrailing);
    assert.ok(extracted && Array.isArray(extracted.agents));

    // A. Total AI failure must return status='ai_error' with exact diagnostics (NOT silent fallback!)
    const failedTeamPlan = await refineTeamWithGemini(
      snapshot,
      undefined,
      { scopeLabel: 'Entire Workspace Topology' },
      {
        lmFn: async () => {
          throw new Error('LM quota exceeded');
        },
        cliFn: async () => {
          throw new Error('CLI timed out after 120s');
        },
      }
    );
    assert.equal(failedTeamPlan.status, 'ai_error');
    assert.equal(failedTeamPlan.source, 'error');
    assert.equal(failedTeamPlan.agents.length, 0);
    assert.ok(failedTeamPlan.aiError?.includes('LM quota exceeded'));
    assert.ok(failedTeamPlan.aiError?.includes('CLI timed out'));

    // Single-agent failure also surfaces aiFailed=true instead of silent fallback
    const failedSingle = await refineAgentWithGemini(
      snapshot.agents[0],
      snapshot,
      undefined,
      {
        lmFn: async () => null,
        cliFn: async () => {
          throw new Error('agy spawn ENOENT');
        },
      }
    );
    assert.equal(failedSingle.aiFailed, true);
    assert.equal(failedSingle.source, 'error');
    assert.ok(failedSingle.diagnosticError?.includes('agy spawn ENOENT'));

    // B. 1-shot JSON repair retry succeeds when first response is malformed JSON and second is valid
    let calls = 0;
    const retriedPlan = await refineTeamWithGemini(
      snapshot,
      undefined,
      { scopeLabel: 'Entire Workspace Topology' },
      {
        lmFn: async () => {
          calls++;
          if (calls === 1) {
            return 'Oops truncated { "agents": [ { "id": "dev"';
          }
          return '```json\n{"architecture_summary":"Recovered on retry","structural_changes":[],"agents":[{"id":"dev","body":"# Dev\\nRefined."}]}\n```';
        },
        cliFn: async () => '',
      }
    );
    assert.equal(calls, 2, 'Should retry once on malformed JSON');
    assert.equal(retriedPlan.status, 'ok');
    assert.equal(retriedPlan.source, 'vscode-lm');
    assert.equal(retriedPlan.architectureSummary, 'Recovered on retry');
  });

  it('6. Refinement Review modal model/selector: No changes agents preserve identical before/after token counts, default to unchecked & disabled, and contribute 0 to category counts', async () => {
    const ws = await makeTempDir('modal-unchanged');
    const agentsDir = path.join(ws, '.antigravity', 'agents');
    const skillsDir = path.join(ws, '.antigravity', 'skills', 'clean-skill');
    await fs.mkdir(agentsDir, { recursive: true });
    await fs.mkdir(skillsDir, { recursive: true });

    await fs.writeFile(
      path.join(skillsDir, 'SKILL.md'),
      `---\nname: clean-skill\ncategory: General\ndescription: Lean workspace checklist.\n---\n# Clean Skill\n${'Rule line.\n'.repeat(40)}`,
      'utf8'
    );

    const unchangedRaw = [
      '---',
      'name: Stable Lead',
      'role: orchestrator',
      'model: auto',
      'delegates_to:',
      '  - active-dev',
      'skills:',
      '  - .antigravity/skills/clean-skill/SKILL.md',
      'mcp_servers: []',
      '---',
      '# Stable Lead',
      '',
      '## Scope & Non-Overlap',
      '- Coordinates active-dev cleanly.',
      '',
    ].join('\n');

    const changedRaw = [
      '---',
      'name: Active Dev',
      'role: worker',
      'model: auto',
      'supervised_by: stable-lead',
      'delegates_to: []',
      'skills: []',
      'mcp_servers: []',
      '---',
      '# Active Dev',
      'Builds features.',
      '',
    ].join('\n');

    await fs.writeFile(path.join(agentsDir, 'stable-lead.md'), unchangedRaw, 'utf8');
    await fs.writeFile(path.join(agentsDir, 'active-dev.md'), changedRaw, 'utf8');

    const snapshot = await scanWorkspace(ws, { homeDir: path.join(ws, 'empty-home') });
    // Simulate a stale/mismatched scanner tokenEstimate on stable-lead to prove normalizer uses one unified estimator
    const stableNode = snapshot.agents.find((a) => a.id === 'stable-lead')!;
    stableNode.tokenEstimate = {
      promptTokens: 50,
      skillsTokens: 9999,
      mcpTokens: 0,
      totalTokens: 10049,
      tier: 'amber',
    };

    const plan = normalizeTeamRefinementPlan(
      {
        architecture_summary: 'Audited team.',
        structural_changes: [],
        agents: [
          {
            id: 'stable-lead',
            change_notes: [
              'Verified role, skills, and topology — already aligned.',
              'Verified token budget is within target.',
            ],
          },
          {
            id: 'active-dev',
            body: '# Active Dev\nBuilds features.\n\n## Scope & Non-Overlap\n- Reports outputs to `stable-lead`.',
            change_notes: [
              'Verified existing supervision link.',
              'Added Scope & Non-Overlap section to prompt.',
            ],
          },
        ],
      },
      snapshot,
      'vscode-lm'
    );

    const stableProposal = plan.agents.find((a) => a.id === 'stable-lead')!;
    const activeProposal = plan.agents.find((a) => a.id === 'active-dev')!;

    assert.equal(stableProposal.hasChanges, false, 'Unchanged agent must have hasChanges=false');
    assert.equal(
      stableProposal.afterTokens,
      stableProposal.beforeTokens,
      'No changes agent must have identical beforeTokens and afterTokens'
    );
    assert.equal(stableProposal.afterTier, stableProposal.beforeTier);
    assert.equal(activeProposal.hasChanges, true, 'Modified agent must have hasChanges=true');

    const vm = buildTeamRefineModalViewModel(plan);
    const stableRow = vm.rows.find((r) => r.id === 'stable-lead')!;
    const activeRow = vm.rows.find((r) => r.id === 'active-dev')!;

    assert.equal(stableRow.checked, false, 'No changes row must default to unchecked');
    assert.equal(stableRow.disabled, true, 'No changes row checkbox must be disabled');
    assert.equal(stableRow.afterTokens, stableRow.beforeTokens);
    assert.equal(stableRow.pendingDiffNotes.length, 0, 'No changes row must contribute 0 pending diff notes');

    assert.equal(activeRow.checked, true, 'Modified row must default to checked');
    assert.equal(activeRow.disabled, false, 'Modified row checkbox must be enabled');
    assert.equal(
      activeRow.pendingDiffNotes.length,
      1,
      'Verified... audit note must be excluded from pending diff notes'
    );

    // Category filter pills count ONLY actual pending diffs (1 PROMPT edit, 0 from Verified... notes or No changes agent)
    assert.equal(vm.categoryCounts.ALL, 1);
    assert.equal(vm.categoryCounts.PROMPT, 1);
    assert.equal(vm.categoryCounts.STRUCTURAL, 0);
    assert.equal(vm.categoryCounts.RELATIONSHIP, 0);
    assert.equal(vm.categoryCounts['SKILLS & TOKENS'], 0);
    assert.equal(vm.categoryCounts.ROLES, 0);
    assert.deepEqual(vm.defaultSelectedIds, ['active-dev']);
  });
});
