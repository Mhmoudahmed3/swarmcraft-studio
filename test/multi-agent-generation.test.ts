import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildAgentGenerationPrompt,
  generateAgentsWithGemini,
  normalizeGeneratedTeam,
  parseGeneratedTeamResponse,
} from '../src/ai/agentGenerator';
import { detectCycles } from '../src/graph/topologyBuilder';
import { writeGeneratedAgentsPlan } from '../src/parser/agentWriter';
import { readStudioLayout, STUDIO_LAYOUT_RELATIVE_PATH } from '../src/parser/layoutManager';
import { scanWorkspace } from '../src/parser/workspaceScanner';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `ag-studio-multigen-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function writeFixtureFile(root: string, relPath: string, content: string): Promise<void> {
  const abs = path.join(root, relPath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, 'utf8');
}

function splitFrontmatterAndBody(rawContent: string): { frontmatter: string; body: string } {
  const match = /^---\r?\n[\s\S]*?\r?\n---([\s\S]*)$/.exec(rawContent);
  if (!match) {
    return { frontmatter: '', body: rawContent };
  }
  const fmEnd = rawContent.length - match[1].length;
  return {
    frontmatter: rawContent.slice(0, fmEnd),
    body: match[1],
  };
}

after(async () => {
  for (const dir of tempDirs) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('multi-agent prompt generation, normalization, persistence & Group Frame', () => {
  it('1. generates a single agent into configured agentsDirectory without creating a Group Frame', async () => {
    const root = await makeTempDir('single-agent');
    const home = await makeTempDir('single-home');
    const customAgentsDir = '.agents/custom-agents';

    await writeFixtureFile(
      root,
      `${customAgentsDir}/manager.md`,
      [
        '---',
        'name: Engineering Manager',
        'role: orchestrator',
        'delegates_to: []',
        '---',
        '',
        '# Engineering Manager',
        'Coordinates workspace tasks.',
      ].join('\n')
    );

    await writeFixtureFile(
      root,
      '.agents/skills/stripe-audit/SKILL.md',
      [
        '---',
        'name: stripe-audit / SKILL.md',
        'description: Verify Stripe webhook signatures and idempotency',
        'category: Security',
        '---',
        '# Stripe Audit',
      ].join('\n')
    );

    await writeFixtureFile(
      root,
      '.agents/mcp_config.json',
      JSON.stringify({
        mcpServers: {
          stripe: { url: 'https://mcp.stripe.example.com/sse' },
        },
      })
    );

    const scanOpts = {
      agentsDirectory: customAgentsDir,
      homeDir: home,
      includeGlobalSkills: false,
    };

    const snapshotBefore = await scanWorkspace(root, scanOpts);

    // 1A. Single agent attached to selected existing supervisor `manager`
    const mockSingleResponse = JSON.stringify({
      group_name: 'Should Be Ignored For Single Agent',
      agents: [
        {
          id: 'stripe-webhook-auditor',
          name: 'Stripe Webhook Auditor',
          role: 'auditor',
          model: 'claude-sonnet',
          supervised_by: null,
          delegates_to: [],
          collaborates_with: [],
          feedback_loops: [],
          skills: ['.agents/skills/stripe-audit/SKILL.md'],
          mcp_servers: ['stripe'],
          body: '# Stripe Webhook Auditor\nAudit Stripe webhook endpoints and signature verification.',
        },
      ],
    });

    const genResult = await generateAgentsWithGemini(
      'Create a Stripe webhook auditor that reports to manager',
      snapshotBefore,
      'manager',
      {
        lmCall: async () => null,
        cliCall: async () => mockSingleResponse,
      }
    );

    assert.equal(genResult.source, 'agy-gemini');
    assert.equal(genResult.plan.agents.length, 1);
    assert.equal(genResult.plan.groupName, '');
    assert.equal(genResult.plan.agents[0].supervisedBy, 'manager');

    const persisted = await writeGeneratedAgentsPlan(root, genResult.plan, scanOpts);
    assert.deepEqual(persisted.createdAgentIds, ['stripe-webhook-auditor']);
    assert.deepEqual(persisted.updatedExistingIds, ['manager']);
    assert.equal(persisted.layoutWritten, false);
    assert.equal(persisted.groupFrame, undefined);

    const writtenPath = path.resolve(root, customAgentsDir, 'stripe-webhook-auditor.md');
    const stat = await fs.stat(writtenPath);
    assert.equal(stat.isFile(), true);

    // Must not exist under default .antigravity/agents when custom agentsDirectory is configured
    await assert.rejects(
      () => fs.stat(path.resolve(root, '.antigravity/agents/stripe-webhook-auditor.md')),
      /ENOENT/
    );

    // .antigravity/studio-layout.json must NOT be created for single-agent generation
    await assert.rejects(
      () => fs.stat(path.resolve(root, STUDIO_LAYOUT_RELATIVE_PATH)),
      /ENOENT/
    );
    const layoutAfter = await readStudioLayout(root);
    assert.equal(layoutAfter.groups.length, 0);

    const snapshotAfter = await scanWorkspace(root, scanOpts);
    const created = snapshotAfter.agents.find((a) => a.id === 'stripe-webhook-auditor');
    const manager = snapshotAfter.agents.find((a) => a.id === 'manager');
    assert.ok(created);
    assert.ok(manager);
    assert.equal(created.role, 'auditor');
    assert.equal(created.model, 'claude-sonnet');
    assert.equal(created.supervisedBy, 'manager');
    assert.deepEqual(created.skills.map((s) => s.relativePath), ['.agents/skills/stripe-audit/SKILL.md']);
    assert.deepEqual(created.mcpServers, ['stripe']);
    assert.ok(manager.delegatesTo.includes('stripe-webhook-auditor'));

    // 1B. Top-level single agent with explicitParentId = null
    const topLevelGen = await generateAgentsWithGemini(
      'Create a standalone changelog summarizer',
      snapshotAfter,
      null,
      {
        lmCall: async () => null,
        cliCall: async () =>
          JSON.stringify({
            id: 'changelog-summarizer',
            name: 'Changelog Summarizer',
            role: 'worker',
            supervised_by: 'manager',
            body: '# Changelog Summarizer\nSummarize release commits.',
          }),
      }
    );

    assert.equal(topLevelGen.plan.agents.length, 1);
    assert.equal(topLevelGen.plan.agents[0].supervisedBy, null);
    assert.equal(topLevelGen.plan.existingAgentUpdates.length, 0);

    const topPersisted = await writeGeneratedAgentsPlan(root, topLevelGen.plan, scanOpts);
    assert.equal(topPersisted.layoutWritten, false);
    assert.equal(topPersisted.groupFrame, undefined);
    await assert.rejects(
      () => fs.stat(path.resolve(root, STUDIO_LAYOUT_RELATIVE_PATH)),
      /ENOENT/
    );

    const snapshotFinal = await scanWorkspace(root, scanOpts);
    const standalone = snapshotFinal.agents.find((a) => a.id === 'changelog-summarizer');
    assert.ok(standalone);
    assert.equal(standalone.supervisedBy, null);
  });

  it('2. generates a 3-agent team with bidirectional delegation, symmetric collaboration, bounded feedback loops, and Group Frame', async () => {
    const root = await makeTempDir('multi-agent');
    const home = await makeTempDir('multi-home');
    const scanOpts = { homeDir: home, includeGlobalSkills: false };

    await writeFixtureFile(
      root,
      '.agents/skills/backend-api/SKILL.md',
      '---\nname: backend-api / SKILL.md\ndescription: API implementation\n---\n# Backend API\n'
    );
    await writeFixtureFile(
      root,
      '.agents/mcp_config.json',
      JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['server-github'] } } })
    );

    const snapshotBefore = await scanWorkspace(root, scanOpts);

    const teamResponse = [
      '```json',
      JSON.stringify({
        group_name: 'Feature Delivery Squad',
        agents: [
          {
            id: 'lead-architect',
            name: 'Lead Architect',
            role: 'orchestrator',
            model: 'gemini-4-hydrogen',
            supervised_by: null,
            delegates_to: [
              'backend-worker',
              { target: 'qa-auditor', condition: 'on: implementation ready' },
            ],
            collaborates_with: [],
            feedback_loops: [],
            skills: [],
            mcp_servers: ['github'],
            body: '# Lead Architect\nCoordinate architecture, backend delivery, and QA review.',
          },
          {
            id: 'backend-worker',
            name: 'Backend Worker',
            role: 'worker',
            model: 'deepseek-v4.1-flash',
            supervised_by: 'lead-architect',
            delegates_to: [],
            collaborates_with: ['qa-auditor'],
            feedback_loops: [],
            skills: ['.agents/skills/backend-api/SKILL.md'],
            mcp_servers: ['github'],
            body: '# Backend Worker\nImplement backend services and unit tests.',
          },
          {
            id: 'qa-auditor',
            name: 'QA Auditor',
            role: 'auditor',
            model: 'claude-sonnet',
            // Intentionally omitted supervised_by & collaborates_with to verify Pass 2 bidirectional sync
            supervised_by: null,
            delegates_to: [],
            collaborates_with: [],
            feedback_loops: [
              {
                target: 'backend-worker',
                trigger: 'test_fail',
                action: 'revise_and_resubmit',
                max_retries: 4,
                on_max_retries: 'escalate_to_supervisor',
              },
            ],
            skills: [],
            mcp_servers: [],
            body: '# QA Auditor\nRun test suites and gate release readiness.',
          },
        ],
      }),
      '```',
    ].join('\n');

    const genResult = await generateAgentsWithGemini(
      'Create a feature squad with lead architect, backend worker, and QA auditor with a feedback loop',
      snapshotBefore,
      undefined,
      {
        lmCall: async () => null,
        cliCall: async () => teamResponse,
      }
    );

    assert.equal(genResult.source, 'agy-gemini');
    assert.equal(genResult.plan.groupName, 'Feature Delivery Squad');
    assert.equal(genResult.plan.agents.length, 3);
    assert.deepEqual(genResult.plan.strippedCycleEdges, []);

    const persisted = await writeGeneratedAgentsPlan(root, genResult.plan, scanOpts);
    assert.deepEqual(persisted.createdAgentIds, ['lead-architect', 'backend-worker', 'qa-auditor']);
    assert.equal(persisted.layoutWritten, true);
    assert.ok(persisted.groupFrame);
    assert.equal(persisted.groupFrame.title, 'Feature Delivery Squad');
    assert.ok(persisted.relationshipCount >= 4);

    for (const id of ['lead-architect', 'backend-worker', 'qa-auditor']) {
      const fileStat = await fs.stat(path.resolve(root, '.antigravity/agents', `${id}.md`));
      assert.equal(fileStat.isFile(), true);
    }

    const snapshotAfter = await scanWorkspace(root, scanOpts);
    assert.equal(snapshotAfter.agents.length, 3);
    assert.equal(detectCycles(snapshotAfter.edges).length, 0);

    const lead = snapshotAfter.agents.find((a) => a.id === 'lead-architect')!;
    const worker = snapshotAfter.agents.find((a) => a.id === 'backend-worker')!;
    const auditor = snapshotAfter.agents.find((a) => a.id === 'qa-auditor')!;

    // Bidirectional delegates_to <-> supervised_by
    assert.deepEqual(lead.delegatesTo, ['backend-worker', 'qa-auditor']);
    assert.equal(lead.delegationConditions?.['qa-auditor'], 'on: implementation ready');
    assert.equal(worker.supervisedBy, 'lead-architect');
    assert.equal(auditor.supervisedBy, 'lead-architect');

    // Symmetric collaborates_with
    assert.deepEqual(worker.collaboratesWith, ['qa-auditor']);
    assert.deepEqual(auditor.collaboratesWith, ['backend-worker']);

    // Bounded feedback_loops
    assert.equal(auditor.feedbackLoops?.length, 1);
    assert.deepEqual(auditor.feedbackLoops?.[0], {
      target: 'backend-worker',
      trigger: 'test_fail',
      action: 'revise_and_resubmit',
      maxRetries: 4,
      onMaxRetries: 'escalate_to_supervisor',
    });

    const feedbackEdge = snapshotAfter.edges.find((e) => e.kind === 'feedback');
    assert.ok(feedbackEdge);
    assert.equal(feedbackEdge.source, 'qa-auditor');
    assert.equal(feedbackEdge.target, 'backend-worker');
    assert.equal(feedbackEdge.maxRetries, 4);
    assert.equal(feedbackEdge.onMaxRetries, 'escalate_to_supervisor');
    assert.notEqual(feedbackEdge.isUnboundedLoop, true);

    const coworkerEdges = snapshotAfter.edges.filter((e) => e.kind === 'coworker');
    assert.equal(coworkerEdges.length, 1);

    // Group Frame & nodePositions in .antigravity/studio-layout.json
    const layout = await readStudioLayout(root);
    assert.equal(layout.groups.length, 1);
    const group = layout.groups[0];
    assert.equal(group.title, 'Feature Delivery Squad');

    for (const id of ['lead-architect', 'backend-worker', 'qa-auditor']) {
      const pos = layout.nodePositions[id];
      assert.ok(pos, `Expected nodePositions entry for ${id}`);
      assert.ok(
        pos.x >= group.bounds.x && pos.x <= group.bounds.x + group.bounds.width,
        `Node ${id} x=${pos.x} should be inside [${group.bounds.x}, ${group.bounds.x + group.bounds.width}]`
      );
      assert.ok(
        pos.y >= group.bounds.y && pos.y <= group.bounds.y + group.bounds.height,
        `Node ${id} y=${pos.y} should be inside [${group.bounds.y}, ${group.bounds.y + group.bounds.height}]`
      );
    }
  });

  it('3. deduplicates ID collisions with batch ref remapping, strips self-loops, validates role/model, clamps max_retries, and strips delegation cycles', async () => {
    const root = await makeTempDir('sanitize-cycle');
    const home = await makeTempDir('sanitize-home');
    const scanOpts = { homeDir: home, includeGlobalSkills: false };

    // Existing workspace agent causing collision on ID "worker"
    const originalWorkerContent = [
      '---',
      'name: Existing Worker',
      'role: worker',
      '---',
      '',
      '# Existing Worker',
      'Pre-existing agent must remain intact.',
    ].join('\n');
    await writeFixtureFile(root, '.antigravity/agents/worker.md', originalWorkerContent);

    const snapshotBefore = await scanWorkspace(root, scanOpts);

    const dirtyResponse = JSON.stringify({
      group_name: 'Sanitized Squad',
      agents: [
        {
          // Collides with existing worker.md -> worker-2
          id: 'worker',
          name: 'Generated Worker',
          role: 'superhero', // invalid -> 'worker'
          model: 'gpt-99', // invalid -> 'auto'
          supervised_by: 'worker', // remaps to 'worker-2' -> self-loop -> stripped to null
          delegates_to: ['worker', 'Code Reviewer!!'], // self-loop stripped, 'Code Reviewer!!' -> 'code-reviewer'
          collaborates_with: ['worker', 'QA_Bot'], // self-loop stripped, 'QA_Bot' -> 'qa-bot'
          feedback_loops: [
            {
              target: 'worker', // self-loop -> stripped
              trigger: 'self_retry',
              max_retries: 2,
            },
            {
              target: 'Code Reviewer!!',
              trigger: 'low_bound',
              max_retries: 0, // clamped to 1, on_max_retries defaults to 'escalate_to_supervisor'
            },
            {
              target: 'Code Reviewer!!',
              trigger: 'high_bound',
              max_retries: 99, // clamped to 10
              on_max_retries: 'halt',
            },
            {
              target: 'QA_Bot',
              trigger: 'missing_bound',
              // max_retries missing -> default 3, on_max_retries -> 'escalate_to_supervisor'
            },
          ],
          skills: [],
          mcp_servers: [],
          body: '# Worker Two',
        },
        {
          id: 'Code Reviewer!!', // non-kebab -> 'code-reviewer'
          name: 'Code Reviewer',
          role: 'auditor',
          model: 'claude-sonnet',
          supervised_by: 'worker', // remapped to 'worker-2'
          delegates_to: ['QA_Bot'],
          collaborates_with: [],
          feedback_loops: [],
          skills: [],
          mcp_servers: [],
          body: '# Code Reviewer',
        },
        {
          id: 'QA_Bot', // non-kebab -> 'qa-bot'
          name: 'QA Bot',
          role: 'worker',
          model: 'gemini-3.8-flash',
          supervised_by: 'Code Reviewer!!', // remapped to 'code-reviewer'
          delegates_to: ['worker'], // remapped to 'worker-2' -> closes cycle worker-2 -> code-reviewer -> qa-bot -> worker-2!
          collaborates_with: [],
          feedback_loops: [],
          skills: [],
          mcp_servers: [],
          body: '# QA Bot',
        },
      ],
    });

    const parsedRaw = parseGeneratedTeamResponse(dirtyResponse);
    assert.ok(parsedRaw);

    const plan = normalizeGeneratedTeam(parsedRaw, 'Build sanitized squad', snapshotBefore);
    assert.ok(plan);

    const [a1, a2, a3] = plan.agents;
    assert.equal(a1.id, 'worker-2');
    assert.equal(a2.id, 'code-reviewer');
    assert.equal(a3.id, 'qa-bot');

    // Role & model validation
    assert.equal(a1.role, 'worker');
    assert.equal(a1.model, 'auto');
    assert.equal(a2.role, 'auditor');
    assert.equal(a2.model, 'claude-sonnet');
    assert.equal(a3.role, 'worker');
    assert.equal(a3.model, 'gemini-3.8-flash');

    // Self-loop removal
    assert.equal(a1.delegatesTo.some((d) => d.target === 'worker-2'), false);
    assert.equal(a1.collaboratesWith.includes('worker-2'), false);
    assert.equal(a1.feedbackLoops.some((f) => f.target === 'worker-2'), false);

    // Batch reference remapping for collaborates_with
    assert.deepEqual(a1.collaboratesWith, ['qa-bot']);
    assert.deepEqual(a3.collaboratesWith, ['worker-2']);

    // max_retries clamping (1..10, default 3) & on_max_retries default
    const lowLoop = a1.feedbackLoops.find((f) => f.trigger === 'low_bound');
    const highLoop = a1.feedbackLoops.find((f) => f.trigger === 'high_bound');
    const missingLoop = a1.feedbackLoops.find((f) => f.trigger === 'missing_bound');
    assert.deepEqual(lowLoop, {
      target: 'code-reviewer',
      trigger: 'low_bound',
      maxRetries: 1,
      onMaxRetries: 'escalate_to_supervisor',
    });
    assert.deepEqual(highLoop, {
      target: 'code-reviewer',
      trigger: 'high_bound',
      maxRetries: 10,
      onMaxRetries: 'halt',
    });
    assert.deepEqual(missingLoop, {
      target: 'qa-bot',
      trigger: 'missing_bound',
      maxRetries: 3,
      onMaxRetries: 'escalate_to_supervisor',
    });

    // Circular delegation back-edge qa-bot -> worker-2 must be stripped & mirrored supervisedBy cleared
    assert.deepEqual(plan.strippedCycleEdges, [{ source: 'qa-bot', target: 'worker-2' }]);
    assert.deepEqual(a1.delegatesTo.map((d) => d.target), ['code-reviewer']);
    assert.deepEqual(a2.delegatesTo.map((d) => d.target), ['qa-bot']);
    assert.deepEqual(a3.delegatesTo.map((d) => d.target), []);
    assert.equal(a1.supervisedBy, null);
    assert.equal(a2.supervisedBy, 'worker-2');
    assert.equal(a3.supervisedBy, 'code-reviewer');

    // Persist and verify workspace stays acyclic and existing worker.md is untouched
    await writeGeneratedAgentsPlan(root, plan, scanOpts);
    const snapshotAfter = await scanWorkspace(root, scanOpts);
    assert.equal(detectCycles(snapshotAfter.edges).length, 0);
    assert.equal(
      await fs.readFile(path.resolve(root, '.antigravity/agents/worker.md'), 'utf8'),
      originalWorkerContent
    );
    assert.ok(snapshotAfter.agents.some((a) => a.id === 'worker-2'));
  });

  it('4. performs non-destructive delegates_to updates on an existing supervisor while preserving custom frontmatter and Markdown body byte-for-byte', async () => {
    const root = await makeTempDir('nondestructive');
    const home = await makeTempDir('nondestructive-home');
    const scanOpts = { homeDir: home, includeGlobalSkills: false };

    const supervisorBody = [
      '',
      '# Supervisor Lead',
      '',
      '<!-- SENTINEL_BODY_DO_NOT_ALTER_98765 -->',
      '',
      '## Operating Principles',
      '- Never lose custom YAML keys or Markdown sections.',
      '- Coordinate `legacy-worker` and `legacy-auditor`.',
      '',
      '```ts',
      'export const sentinelMarker = "byte-for-byte-identical";',
      '```',
      '',
    ].join('\n');

    const supervisorRaw = [
      '---',
      'name: Supervisor Lead',
      'role: orchestrator',
      'custom_owner: platform-team',
      'priority_tier: 1',
      'tags:',
      '  - core',
      '  - production',
      'delegates_to:',
      '  - legacy-worker',
      '  - target: legacy-auditor',
      '    condition: "on: release"',
      '---',
    ].join('\n') + supervisorBody;

    await writeFixtureFile(root, '.antigravity/agents/supervisor-lead.md', supervisorRaw);
    await writeFixtureFile(
      root,
      '.antigravity/agents/legacy-worker.md',
      '---\nname: Legacy Worker\nrole: worker\nsupervised_by: supervisor-lead\n---\n# Legacy Worker\n'
    );
    await writeFixtureFile(
      root,
      '.antigravity/agents/legacy-auditor.md',
      '---\nname: Legacy Auditor\nrole: auditor\nsupervised_by: supervisor-lead\n---\n# Legacy Auditor\n'
    );

    // 4A. Single-agent dropdown attachment overrides raw supervised_by: null
    const snap1 = await scanWorkspace(root, scanOpts);
    const singleResult = await generateAgentsWithGemini(
      'Create a release notes worker',
      snap1,
      'supervisor-lead',
      {
        lmCall: async () => null,
        cliCall: async () =>
          JSON.stringify({
            agents: [
              {
                id: 'release-notes-worker',
                name: 'Release Notes Worker',
                role: 'worker',
                model: 'auto',
                supervised_by: null,
                delegates_to: [],
                body: '# Release Notes Worker\nDraft release notes.',
              },
            ],
          }),
      }
    );

    assert.equal(singleResult.plan.agents[0].supervisedBy, 'supervisor-lead');
    await writeGeneratedAgentsPlan(root, singleResult.plan, scanOpts);

    const updatedAfterSingle = await fs.readFile(
      path.resolve(root, '.antigravity/agents/supervisor-lead.md'),
      'utf8'
    );
    const splitAfterSingle = splitFrontmatterAndBody(updatedAfterSingle);
    assert.equal(splitAfterSingle.body, supervisorBody);
    assert.match(splitAfterSingle.frontmatter, /custom_owner: platform-team/);
    assert.match(splitAfterSingle.frontmatter, /priority_tier: 1/);

    const snap2 = await scanWorkspace(root, scanOpts);
    const supAfterSingle = snap2.agents.find((a) => a.id === 'supervisor-lead')!;
    assert.deepEqual(supAfterSingle.delegatesTo, [
      'legacy-worker',
      'legacy-auditor',
      'release-notes-worker',
    ]);
    assert.equal(supAfterSingle.delegationConditions?.['legacy-auditor'], 'on: release');

    // 4B. Multi-agent team with dropdown explicitParentId attaches root agent while preserving internal supervised_by
    const multiResult = await generateAgentsWithGemini(
      'Create a docs sub-team with a docs lead and docs writer',
      snap2,
      'supervisor-lead',
      {
        lmCall: async () => null,
        cliCall: async () =>
          JSON.stringify({
            group_name: 'Docs Sub-Team',
            agents: [
              {
                id: 'docs-lead',
                name: 'Docs Lead',
                role: 'orchestrator',
                supervised_by: null,
                delegates_to: ['docs-writer'],
                body: '# Docs Lead',
              },
              {
                id: 'docs-writer',
                name: 'Docs Writer',
                role: 'worker',
                supervised_by: 'docs-lead',
                delegates_to: [],
                body: '# Docs Writer',
              },
            ],
          }),
      }
    );

    assert.equal(multiResult.plan.agents.find((a) => a.id === 'docs-lead')?.supervisedBy, 'supervisor-lead');
    assert.equal(multiResult.plan.agents.find((a) => a.id === 'docs-writer')?.supervisedBy, 'docs-lead');

    await writeGeneratedAgentsPlan(root, multiResult.plan, scanOpts);

    const updatedAfterMulti = await fs.readFile(
      path.resolve(root, '.antigravity/agents/supervisor-lead.md'),
      'utf8'
    );
    const splitAfterMulti = splitFrontmatterAndBody(updatedAfterMulti);
    assert.equal(splitAfterMulti.body, supervisorBody);
    assert.match(splitAfterMulti.frontmatter, /custom_owner: platform-team/);
    assert.match(splitAfterMulti.frontmatter, /priority_tier: 1/);
    assert.match(splitAfterMulti.frontmatter, /- core/);
    assert.match(splitAfterMulti.frontmatter, /- production/);

    const snap3 = await scanWorkspace(root, scanOpts);
    const supFinal = snap3.agents.find((a) => a.id === 'supervisor-lead')!;
    assert.deepEqual(supFinal.delegatesTo, [
      'legacy-worker',
      'legacy-auditor',
      'release-notes-worker',
      'docs-lead',
    ]);
    assert.equal(supFinal.delegationConditions?.['legacy-auditor'], 'on: release');
    assert.equal(snap3.agents.find((a) => a.id === 'docs-lead')?.supervisedBy, 'supervisor-lead');
    assert.equal(snap3.agents.find((a) => a.id === 'docs-writer')?.supervisedBy, 'docs-lead');
    assert.equal(detectCycles(snap3.edges).length, 0);
  });

  it('5. injects workspace context into Gemini prompt and falls back cleanly when LM and CLI fail', async () => {
    const root = await makeTempDir('prompt-fallback');
    const home = await makeTempDir('prompt-home');
    const scanOpts = { homeDir: home, includeGlobalSkills: false };

    await writeFixtureFile(
      root,
      '.antigravity/agents/manager.md',
      '---\nname: Manager\nrole: orchestrator\n---\n# Manager\n'
    );
    await writeFixtureFile(
      root,
      '.agents/skills/webhook-sec/SKILL.md',
      '---\nname: webhook-sec / SKILL.md\ndescription: Webhook signature validation\ncategory: Security\n---\n# Webhook Sec\n'
    );
    await writeFixtureFile(
      root,
      '.agents/mcp_config.json',
      JSON.stringify({
        mcpServers: {
          github: { command: 'npx', args: ['server-github'] },
          stripe: { url: 'https://mcp.stripe.example.com/sse' },
        },
      })
    );

    const snapshot = await scanWorkspace(root, scanOpts);
    const prompt = buildAgentGenerationPrompt('Create a Stripe webhook auditor', snapshot, 'manager');

    // Existing agents, skills, and MCP server IDs
    assert.match(prompt, /"id":"manager"/);
    assert.match(prompt, /"role":"orchestrator"/);
    assert.match(prompt, /\.agents\/skills\/webhook-sec\/SKILL\.md/);
    assert.match(prompt, /"github"/);
    assert.match(prompt, /"stripe"/);

    // Default-to-1, DAG delegates_to, bounded feedback_loops & unified JSON schema
    assert.match(prompt, /Default to returning an "agents" array with length 1/i);
    assert.match(prompt, /"delegates_to" MUST form a DAG \(acyclic/i);
    assert.match(prompt, /"feedback_loops"/);
    assert.match(prompt, /"max_retries"/);
    assert.match(prompt, /"on_max_retries"/);
    assert.match(prompt, /"group_name"/);
    assert.match(prompt, /"supervised_by": "manager"/);

    // Fallback when both lmCall and cliCall fail
    const fallbackResult = await generateAgentsWithGemini(
      'Create a Redis cache monitor',
      snapshot,
      'manager',
      {
        lmCall: async () => {
          throw new Error('VS Code LM unavailable');
        },
        cliCall: async () => {
          throw new Error('CLI binary not found');
        },
      }
    );

    assert.equal(fallbackResult.source, 'fallback');
    assert.match(fallbackResult.fallbackReason || '', /CLI binary not found/);
    assert.equal(fallbackResult.plan.agents.length, 1);
    assert.equal(fallbackResult.plan.groupName, '');
    assert.equal(fallbackResult.plan.agents[0].supervisedBy, 'manager');
    assert.deepEqual(fallbackResult.plan.existingAgentUpdates, [
      {
        agentId: 'manager',
        addDelegatesTo: [fallbackResult.plan.agents[0].id],
        addCollaboratesWith: [],
      },
    ]);
  });

  it('6. attaches team root to explicitParentId even when a stripped delegation cycle back-edge targets the root', async () => {
    const root = await makeTempDir('cycle-root-parent');
    const home = await makeTempDir('cycle-root-parent-home');
    const scanOpts = { homeDir: home, includeGlobalSkills: false };

    await writeFixtureFile(
      root,
      '.antigravity/agents/existing-sup.md',
      '---\nname: Existing Supervisor\nrole: orchestrator\ndelegates_to: []\n---\n# Existing Supervisor\n'
    );

    const snapshotBefore = await scanWorkspace(root, scanOpts);

    // Gemini emits a mutual delegation cycle new-a <-> new-b where both have supervised_by: null
    // while the user explicitly selected `existing-sup` in the supervisor dropdown.
    const cyclicTeamPayload = {
      group_name: 'Mutual Cycle Team',
      agents: [
        {
          id: 'new-a',
          name: 'New A',
          role: 'orchestrator',
          supervised_by: null,
          delegates_to: ['new-b'],
          body: '# New A',
        },
        {
          id: 'new-b',
          name: 'New B',
          role: 'worker',
          supervised_by: null,
          delegates_to: ['new-a'],
          body: '# New B',
        },
      ],
    };

    const plan = normalizeGeneratedTeam(
      cyclicTeamPayload,
      'Create a 2-agent squad under existing-sup',
      snapshotBefore,
      'existing-sup'
    );
    assert.ok(plan);

    assert.deepEqual(plan.strippedCycleEdges, [{ source: 'new-b', target: 'new-a' }]);
    const newA = plan.agents.find((a) => a.id === 'new-a');
    const newB = plan.agents.find((a) => a.id === 'new-b');
    assert.ok(newA && newB);

    // After stripping the cycle back-edge new-b -> new-a, new-a is the team root and must attach to existing-sup
    assert.equal(newA.supervisedBy, 'existing-sup');
    assert.equal(newB.supervisedBy, 'new-a');
    assert.deepEqual(plan.existingAgentUpdates, [
      {
        agentId: 'existing-sup',
        addDelegatesTo: ['new-a'],
        addCollaboratesWith: [],
      },
    ]);

    await writeGeneratedAgentsPlan(root, plan, scanOpts);
    const snapshotAfter = await scanWorkspace(root, scanOpts);
    assert.equal(detectCycles(snapshotAfter.edges).length, 0);
    assert.ok(
      snapshotAfter.agents.find((a) => a.id === 'existing-sup')?.delegatesTo.includes('new-a'),
      'existing-sup must delegate to team root new-a'
    );
  });

  it('7. handles triple ID collisions, combined-graph cycles with existing chains, CRLF/prose-only updates, and feedback_loops edge bounds', async () => {
    const root = await makeTempDir('edge-boundaries');
    const home = await makeTempDir('edge-boundaries-home');
    const scanOpts = { homeDir: home, includeGlobalSkills: false };

    // Existing chain ext-a -> ext-b + worker & worker-2 collisions + CRLF custom YAML + prose-only supervisor
    await writeFixtureFile(
      root,
      '.antigravity/agents/ext-a.md',
      '---\nname: Ext A\nrole: orchestrator\ndelegates_to:\n  - ext-b\n---\n# Ext A\n'
    );
    await writeFixtureFile(
      root,
      '.antigravity/agents/ext-b.md',
      '---\nname: Ext B\nrole: orchestrator\nsupervised_by: ext-a\ndelegates_to: []\n---\n# Ext B\n'
    );
    await writeFixtureFile(root, '.antigravity/agents/worker.md', '---\nname: Worker 1\nrole: worker\n---\n# W1\n');
    await writeFixtureFile(root, '.antigravity/agents/worker-2.md', '---\nname: Worker 2\nrole: worker\n---\n# W2\n');

    const crlfBody = '\r\n# CRLF Sup\r\n<!-- keep comment -->\r\nKeep CRLF body.\r\n';
    const crlfRaw =
      ['---', 'name: CRLF Sup', 'role: orchestrator', 'custom_tier: gold', 'delegatesTo:', '  - worker', '---'].join(
        '\r\n'
      ) + crlfBody;
    await writeFixtureFile(root, '.antigravity/agents/crlf-sup.md', crlfRaw);

    const proseSupBody = '# Role: Prose Sup\n\n- Invoke `@agents/worker-2.md` for routine tasks.\n\nKeep exact prose.\n';
    await writeFixtureFile(root, '.antigravity/agents/prose-sup.md', proseSupBody);

    const snapBefore = await scanWorkspace(root, scanOpts);

    const rawTeam = {
      group_name: '   ', // blank -> fallback "Generated Team"
      agents: [
        {
          id: 'worker', // triple collision -> worker-3
          name: 'Worker Three',
          role: 'worker',
          supervised_by: 'ext-b', // combined cycle guard test: ext-a -> ext-b -> worker-3 -> ext-a
          delegates_to: ['ext-a', { target: 'auditor', condition: 'on: ready' }],
          collaborates_with: ['prose-sup'],
          body: '# Worker Three',
        },
        {
          id: 'auditor',
          name: 'Auditor',
          role: 'auditor',
          supervised_by: 'crlf-sup',
          feedback_loops: [
            { target: 'worker', trigger: 'neg_retry', max_retries: -5, on_max_retries: 'invalid' },
            { target: 'worker', trigger: 'float_retry', max_retries: 3.7, on_max_retries: 'STOP' },
            { target: 'worker', trigger: 'over_retry', max_retries: 15 },
            { target: 'worker', trigger: 'nan_retry', max_retries: Number.NaN },
            { target: 'worker', trigger: 'Test_Fail', max_retries: 2 },
            { target: 'worker', trigger: 'test_fail', max_retries: 9 }, // case-insensitive duplicate -> dropped
          ],
          body: '# Auditor',
        },
      ],
    };

    const plan = normalizeGeneratedTeam(rawTeam, 'Boundary edge team', snapBefore);
    assert.ok(plan);
    assert.equal(plan.groupName, 'Generated Team');

    const w3 = plan.agents.find((a) => a.id === 'worker-3');
    const aud = plan.agents.find((a) => a.id === 'auditor');
    assert.ok(w3 && aud);

    // Combined-graph cycle ext-a -> ext-b -> worker-3 -> ext-a must be stripped
    assert.deepEqual(plan.strippedCycleEdges, [{ source: 'worker-3', target: 'ext-a' }]);
    assert.deepEqual(w3.delegatesTo, [{ target: 'auditor', condition: 'on: ready' }]);

    // feedback_loops remapped to worker-3 and clamped/deduped
    assert.equal(aud.feedbackLoops.length, 5);
    const byTrigger = Object.fromEntries(aud.feedbackLoops.map((l) => [l.trigger, l]));
    assert.equal(byTrigger.neg_retry.target, 'worker-3');
    assert.equal(byTrigger.neg_retry.maxRetries, 1);
    assert.equal(byTrigger.neg_retry.onMaxRetries, 'escalate_to_supervisor');
    assert.equal(byTrigger.float_retry.maxRetries, 4);
    assert.equal(byTrigger.float_retry.onMaxRetries, 'halt');
    assert.equal(byTrigger.over_retry.maxRetries, 10);
    assert.equal(byTrigger.nan_retry.maxRetries, 3);
    assert.equal(byTrigger.Test_Fail.maxRetries, 2);

    const persisted = await writeGeneratedAgentsPlan(root, plan, scanOpts);
    assert.equal(persisted.groupFrame?.title, 'Generated Team');

    // Verify CRLF preservation + camelCase delegatesTo + custom key on crlf-sup.md
    const updatedCrlf = await fs.readFile(path.join(root, '.antigravity/agents/crlf-sup.md'), 'utf8');
    assert.ok(updatedCrlf.endsWith(crlfBody));
    assert.ok(updatedCrlf.includes('custom_tier: gold'));
    assert.ok(updatedCrlf.includes('delegatesTo:'));
    assert.ok(!updatedCrlf.includes('delegates_to:'));
    assert.equal(/(?<!\r)\n/.test(updatedCrlf.slice(0, updatedCrlf.length - crlfBody.length)), false);

    // Verify prose-only existing agent keeps its prose body and gains collaborates_with without losing prose delegation
    const updatedProse = await fs.readFile(path.join(root, '.antigravity/agents/prose-sup.md'), 'utf8');
    assert.ok(updatedProse.endsWith(proseSupBody));

    const snapAfter = await scanWorkspace(root, scanOpts);
    assert.equal(detectCycles(snapAfter.edges).length, 0);
    const proseAfter = snapAfter.agents.find((a) => a.id === 'prose-sup')!;
    assert.ok(proseAfter.delegatesTo.includes('worker-2'));
    assert.ok(proseAfter.collaboratesWith?.includes('worker-3'));
  });
});
