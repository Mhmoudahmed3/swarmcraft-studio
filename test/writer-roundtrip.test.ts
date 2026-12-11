import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  addDelegation,
  assignSkill,
  createAgent,
  createAndAssignSkill,
  createMissingSkill,
  ensureRulesFile,
  removeDelegation,
  removeSkill,
  saveAgentCode,
  setSupervisor,
  toggleMcp,
} from '../src/parser/agentWriter';
import { buildFallbackAgentSpec, parseGeneratedAgentJson } from '../src/ai/agentGenerator';
import { scanWorkspace } from '../src/parser/workspaceScanner';

const tempDirs: string[] = [];

async function makeTempWorkspace(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `ag-studio-writer-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function writeFixtureFile(root: string, relPath: string, content: string): Promise<void> {
  const abs = path.join(root, relPath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, 'utf8');
}

after(async () => {
  for (const dir of tempDirs) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('agentWriter round-trips in isolated temp workspaces', () => {
  it('supports createAgent, assignSkill, createAndAssignSkill, createMissingSkill, removeSkill, toggleMcp, saveAgentCode, and ensureRulesFile on YAML fixtures', async () => {
    const root = await makeTempWorkspace('yaml-roundtrip');

    await writeFixtureFile(
      root,
      '.agents/skills/existing-ui/SKILL.md',
      [
        '---',
        'name: existing-ui / SKILL.md',
        'description: Reusable UI patterns',
        'category: UI/UX',
        '---',
        '# Existing UI',
      ].join('\n')
    );

    await writeFixtureFile(
      root,
      '.agents/mcp_config.json',
      JSON.stringify({
        mcpServers: {
          figma: { url: 'https://figma.example.com/mcp' },
          github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
        },
      })
    );

    // 1. ensureRulesFile creates .antigravity/rules.md and is idempotent when present
    const rulesAbs = await ensureRulesFile(root);
    assert.equal(rulesAbs, path.resolve(root, '.antigravity/rules.md'));
    const initialRules = await fs.readFile(rulesAbs, 'utf8');
    assert.match(initialRules, /# Antigravity Workspace Rules/);

    const customRules = '# Custom Workspace Rules\n\nKeep me intact.\n';
    await fs.writeFile(rulesAbs, customRules, 'utf8');
    await ensureRulesFile(root);
    assert.equal(await fs.readFile(rulesAbs, 'utf8'), customRules);

    // 2. createAgent (root + child wiring both parent delegates_to and child supervised_by)
    await createAgent(root, {
      id: 'lead-orch',
      name: 'Lead Orchestrator',
      role: 'orchestrator',
      parentId: null,
    });

    await createAgent(root, {
      id: 'frontend-worker',
      name: 'Frontend Worker',
      role: 'worker',
      parentId: 'lead-orch',
    });

    let snapshot = await scanWorkspace(root);
    const lead = snapshot.agents.find((a) => a.id === 'lead-orch')!;
    const worker = snapshot.agents.find((a) => a.id === 'frontend-worker')!;
    assert.equal(lead.role, 'orchestrator');
    assert.deepEqual(lead.delegatesTo, ['frontend-worker']);
    assert.equal(worker.supervisedBy, 'lead-orch');

    // Preserve body & custom frontmatter on future edits
    const seededWorkerContent = [
      '---',
      'name: Frontend Worker',
      'role: worker',
      'supervised_by: lead-orch',
      'custom_tag: preserve-me',
      'skills:',
      '  - .agents/skills/missing-folder/SKILL.md',
      '  - .antigravity/skills/missing-flat.md',
      'mcp_servers:',
      '  - unknown-custom-mcp',
      '---',
      '',
      '# Role: Frontend Worker',
      'Original body stays intact.',
      '',
    ].join('\n');
    await saveAgentCode(root, 'frontend-worker', seededWorkerContent);

    snapshot = await scanWorkspace(root);
    assert.equal(snapshot.agents.find((a) => a.id === 'frontend-worker')!.rawContent, seededWorkerContent);
    assert.equal(snapshot.agents.find((a) => a.id === 'frontend-worker')!.missingSkillsCount, 2);

    // 3. assignSkill (POSIX path normalization, no duplicates, preserves body & custom frontmatter)
    await assignSkill(root, 'frontend-worker', '.agents\\skills\\existing-ui\\SKILL.md');
    await assignSkill(root, 'frontend-worker', '.agents/skills/existing-ui/SKILL.md');

    snapshot = await scanWorkspace(root);
    const afterAssign = snapshot.agents.find((a) => a.id === 'frontend-worker')!;
    const existingUiMatches = afterAssign.skills.filter(
      (s) => s.relativePath === '.agents/skills/existing-ui/SKILL.md'
    );
    assert.equal(existingUiMatches.length, 1);
    assert.match(afterAssign.rawContent, /custom_tag: preserve-me/);
    assert.match(afterAssign.rawContent, /Original body stays intact\./);

    // 4. createAndAssignSkill
    const createdSkillAbs = await createAndAssignSkill(root, {
      agentId: 'frontend-worker',
      slug: 'design-tokens',
      category: 'Styling',
      description: 'Use semantic design tokens',
    });
    assert.equal(createdSkillAbs, path.resolve(root, '.agents/skills/design-tokens/SKILL.md'));

    snapshot = await scanWorkspace(root);
    const afterCreateAssign = snapshot.agents.find((a) => a.id === 'frontend-worker')!;
    const tokenSkill = afterCreateAssign.skills.find(
      (s) => s.relativePath === '.agents/skills/design-tokens/SKILL.md'
    );
    assert.ok(tokenSkill);
    assert.equal(tokenSkill.exists, true);
    assert.equal(tokenSkill.category, 'Styling');

    // 5. createMissingSkill (folder SKILL.md + flat .antigravity/skills/*.md + path traversal rejection)
    await assert.rejects(
      () => createMissingSkill(root, 'frontend-worker', '../outside-escape.md'),
      /Path traversal is not allowed/
    );
    await assert.rejects(
      () => createMissingSkill(root, 'frontend-worker', '/abs/escape.md'),
      /Path must be workspace-relative/
    );

    await createMissingSkill(root, 'frontend-worker', '.agents/skills/missing-folder/SKILL.md');
    await createMissingSkill(root, 'frontend-worker', '.antigravity/skills/missing-flat.md');

    snapshot = await scanWorkspace(root);
    const afterMissingCreated = snapshot.agents.find((a) => a.id === 'frontend-worker')!;
    assert.equal(afterMissingCreated.missingSkillsCount, 0);

    // 6. removeSkill (unassigns from agent without deleting skill file on disk)
    await removeSkill(root, 'frontend-worker', '.agents/skills/design-tokens/SKILL.md');
    snapshot = await scanWorkspace(root);
    const afterRemove = snapshot.agents.find((a) => a.id === 'frontend-worker')!;
    assert.equal(
      afterRemove.skills.some((s) => s.relativePath === '.agents/skills/design-tokens/SKILL.md'),
      false
    );
    const statStillExists = await fs.stat(createdSkillAbs);
    assert.equal(statStillExists.isFile(), true);

    // 7. toggleMcp (enable & disable while preserving unknown server IDs)
    await toggleMcp(root, 'frontend-worker', 'figma', true);
    snapshot = await scanWorkspace(root);
    assert.deepEqual(
      snapshot.agents.find((a) => a.id === 'frontend-worker')!.mcpServers,
      ['unknown-custom-mcp', 'figma']
    );

    await toggleMcp(root, 'frontend-worker', 'figma', false);
    snapshot = await scanWorkspace(root);
    assert.deepEqual(
      snapshot.agents.find((a) => a.id === 'frontend-worker')!.mcpServers,
      ['unknown-custom-mcp']
    );
  });

  it('preserves all 4 existing prose delegations and original body when wiring a new child under a prose-only manager.md', async () => {
    const root = await makeTempWorkspace('prose-roundtrip');

    const proseManagerBody = [
      '# Role: Lead Technical Architect & Orchestrator',
      '',
      '## Objective',
      'Coordinate the 4-phase e-commerce build.',
      '',
      '## Execution Order',
      '- **Phase 1:** Invoke `@agents/db-architect.md` -> Build database schema.',
      '- **Phase 2:** Invoke `@agents/frontend-store.md` -> Build storefront.',
      '- **Phase 3:** Invoke `@agents/checkout-admin.md` -> Build checkout.',
      '- **Phase 4:** Invoke `@agents/qa-auditor.md` -> Perform QA.',
      '',
    ].join('\n');

    await writeFixtureFile(root, '.antigravity/rules.md', '# Prose Workspace Rules\n');
    await writeFixtureFile(root, '.antigravity/agents/manager.md', proseManagerBody);
    await writeFixtureFile(root, '.antigravity/agents/db-architect.md', '# Role: Database Engineer\n');
    await writeFixtureFile(root, '.antigravity/agents/frontend-store.md', '# Role: Frontend Store Engineer\n');
    await writeFixtureFile(root, '.antigravity/agents/checkout-admin.md', '# Role: Checkout Admin Engineer\n');
    await writeFixtureFile(root, '.antigravity/agents/qa-auditor.md', '# Role: QA Auditor\n');

    await createAgent(root, {
      id: 'release-bot',
      name: 'Release Bot',
      role: 'worker',
      parentId: 'manager',
    });

    const snapshot = await scanWorkspace(root);
    const manager = snapshot.agents.find((a) => a.id === 'manager')!;
    const releaseBot = snapshot.agents.find((a) => a.id === 'release-bot')!;

    assert.deepEqual(manager.delegatesTo, [
      'db-architect',
      'frontend-store',
      'checkout-admin',
      'qa-auditor',
      'release-bot',
    ]);
    assert.equal(releaseBot.supervisedBy, 'manager');
    assert.ok(
      manager.rawContent.endsWith(proseManagerBody),
      'Original prose Markdown body must remain untouched below seeded YAML frontmatter'
    );
  });

  it('removeSkill does not over-delete distinct skills that share the same basename/slug', async () => {
    const root = await makeTempWorkspace('remove-skill-collision');

    await writeFixtureFile(
      root,
      '.agents/skills/security/SKILL.md',
      [
        '---',
        'name: security / SKILL.md',
        'description: Agents folder security skill',
        'category: Security',
        '---',
        '# Security Folder Skill',
      ].join('\n')
    );

    await writeFixtureFile(
      root,
      '.antigravity/skills/security.md',
      [
        '---',
        'name: security.md',
        'description: Antigravity flat security skill',
        'category: Security',
        '---',
        '# Security Flat Skill',
      ].join('\n')
    );

    await createAgent(root, {
      id: 'sec-auditor',
      name: 'Security Auditor',
      role: 'auditor',
      parentId: null,
    });

    await assignSkill(root, 'sec-auditor', '.agents/skills/security/SKILL.md');
    await assignSkill(root, 'sec-auditor', '.antigravity/skills/security.md');

    let snapshot = await scanWorkspace(root);
    let agent = snapshot.agents.find((a) => a.id === 'sec-auditor')!;
    assert.deepEqual(
      agent.skills.map((s) => s.relativePath).sort(),
      ['.agents/skills/security/SKILL.md', '.antigravity/skills/security.md']
    );

    await removeSkill(root, 'sec-auditor', '.agents/skills/security/SKILL.md');

    snapshot = await scanWorkspace(root);
    agent = snapshot.agents.find((a) => a.id === 'sec-auditor')!;
    assert.deepEqual(
      agent.skills.map((s) => s.relativePath),
      ['.antigravity/skills/security.md']
    );
  });

  it('assigns and removes global computer skills (~/.agents/skills/...) safely', async () => {
    const root = await makeTempWorkspace('global-assign-ws');
    const fakeHome = await makeTempWorkspace('global-assign-home');

    await writeFixtureFile(
      fakeHome,
      '.agents/skills/nextjs-pro/SKILL.md',
      '---\nname: nextjs-pro / SKILL.md\ndescription: Next.js patterns\n---\n# Next.js Pro\n'
    );

    await createAgent(root, {
      id: 'web-worker',
      name: 'Web Worker',
      role: 'worker',
      parentId: null,
    });

    await assignSkill(root, 'web-worker', '~/.agents/skills/nextjs-pro/SKILL.md', {
      homeDir: fakeHome,
      includeGlobalSkills: true,
    });

    let snapshot = await scanWorkspace(root, { homeDir: fakeHome, includeGlobalSkills: true });
    let worker = snapshot.agents.find((a) => a.id === 'web-worker')!;
    assert.equal(worker.skills.length, 1);
    assert.equal(worker.skills[0].exists, true);
    assert.equal(worker.skills[0].relativePath, '~/.agents/skills/nextjs-pro/SKILL.md');

    await removeSkill(root, 'web-worker', '~/.agents/skills/nextjs-pro/SKILL.md', {
      homeDir: fakeHome,
      includeGlobalSkills: true,
    });

    snapshot = await scanWorkspace(root, { homeDir: fakeHome, includeGlobalSkills: true });
    worker = snapshot.agents.find((a) => a.id === 'web-worker')!;
    assert.equal(worker.skills.length, 0);
  });

  it('supports setSupervisor, addDelegation, and removeDelegation including clearing prose-seeded edges', async () => {
    const root = await makeTempWorkspace('hierarchy-roundtrip');

    await writeFixtureFile(
      root,
      '.antigravity/agents/manager.md',
      [
        '# Role: Lead Orchestrator',
        '',
        '## Execution Order',
        '- **Phase 1:** Invoke `@agents/worker-a.md` -> Build feature A.',
        '',
      ].join('\n')
    );
    await writeFixtureFile(root, '.antigravity/agents/worker-a.md', '# Role: Worker A\n');
    await writeFixtureFile(root, '.antigravity/agents/worker-b.md', '# Role: Worker B\n');

    let snapshot = await scanWorkspace(root, { includeGlobalSkills: false });
    assert.deepEqual(snapshot.edges.map((e) => e.id), ['manager->worker-a']);

    // Add delegation manager -> worker-b
    await addDelegation(root, 'manager', 'worker-b', { includeGlobalSkills: false });
    snapshot = await scanWorkspace(root, { includeGlobalSkills: false });
    assert.deepEqual(
      snapshot.agents.find((a) => a.id === 'manager')!.delegatesTo,
      ['worker-a', 'worker-b']
    );
    assert.equal(snapshot.agents.find((a) => a.id === 'worker-b')!.supervisedBy, 'manager');

    // Reassign worker-b supervisor to worker-a
    await setSupervisor(root, 'worker-b', 'worker-a', { includeGlobalSkills: false });
    snapshot = await scanWorkspace(root, { includeGlobalSkills: false });
    assert.deepEqual(snapshot.agents.find((a) => a.id === 'manager')!.delegatesTo, ['worker-a']);
    assert.deepEqual(snapshot.agents.find((a) => a.id === 'worker-a')!.delegatesTo, ['worker-b']);
    assert.equal(snapshot.agents.find((a) => a.id === 'worker-b')!.supervisedBy, 'worker-a');

    // Remove delegation manager -> worker-a (must persist delegates_to: [] instead of falling back to prose)
    await removeDelegation(root, 'manager', 'worker-a', { includeGlobalSkills: false });
    snapshot = await scanWorkspace(root, { includeGlobalSkills: false });
    assert.deepEqual(snapshot.agents.find((a) => a.id === 'manager')!.delegatesTo, []);
    assert.equal(snapshot.agents.find((a) => a.id === 'worker-a')!.supervisedBy, null);

    // Clear supervisor on worker-b
    await setSupervisor(root, 'worker-b', null, { includeGlobalSkills: false });
    snapshot = await scanWorkspace(root, { includeGlobalSkills: false });
    assert.deepEqual(snapshot.edges, []);
  });

  it('parses AI-generated agent JSON cleanly and validates skills, MCPs, and unique IDs', async () => {
    const root = await makeTempWorkspace('ai-gen');
    await writeFixtureFile(root, '.antigravity/agents/manager.md', '# Role: Orchestrator\n');
    await writeFixtureFile(root, '.agents/skills/sec/SKILL.md', '# Sec\n\nAudit auth.');
    await writeFixtureFile(
      root,
      '.agents/mcp_config.json',
      JSON.stringify({ mcpServers: { figma: { url: 'https://figma.example.com' } } })
    );

    const snapshot = await scanWorkspace(root, { includeGlobalSkills: false });
    const rawJson = [
      '```json',
      JSON.stringify({
        id: 'manager',
        name: 'Auth Reviewer',
        role: 'auditor',
        supervisedBy: 'manager',
        delegatesTo: ['non-existent'],
        skills: ['.agents/skills/sec/SKILL.md', '.agents/skills/fake/SKILL.md'],
        mcpServers: ['figma', 'unknown'],
        bodyMarkdown: '# Role: Auth Reviewer\n\nAudit auth boundaries.',
      }),
      '```',
    ].join('\n');

    const spec = parseGeneratedAgentJson(rawJson, 'Review auth boundaries', snapshot);
    assert.ok(spec);
    assert.equal(spec.id, 'manager-2');
    assert.equal(spec.role, 'auditor');
    assert.equal(spec.supervisedBy, 'manager');
    assert.deepEqual(spec.delegatesTo, []);
    assert.deepEqual(spec.skills, ['.agents/skills/sec/SKILL.md']);
    assert.deepEqual(spec.mcpServers, ['figma']);

    const fallback = buildFallbackAgentSpec('Check database queries', snapshot, 'manager');
    assert.equal(fallback.supervisedBy, 'manager');
    assert.ok(fallback.bodyMarkdown.includes('Check database queries'));
  });
});
