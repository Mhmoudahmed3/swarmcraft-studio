import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { normalizePosixPath, scanWorkspace } from '../src/parser/workspaceScanner';

const tempDirs: string[] = [];

async function makeTempWorkspace(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `ag-studio-parser-${prefix}-`));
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

describe('workspaceScanner & parser', () => {
  it('parses YAML-frontmatter agents with snake_case, camelCase, and single-string normalization', async () => {
    const root = await makeTempWorkspace('yaml-agents');

    await writeFixtureFile(
      root,
      '.agents/skills/frontend-ui/SKILL.md',
      [
        '---',
        'name: frontend-ui / SKILL.md',
        'description: Build accessible dark UI components',
        'category: UI/UX',
        '---',
        '# Frontend UI',
      ].join('\n')
    );

    await writeFixtureFile(
      root,
      '.agent/skills/state-store/SKILL.md',
      [
        '# State Store',
        '',
        'Manage reactive client state cleanly across views.',
      ].join('\n')
    );

    await writeFixtureFile(
      root,
      '.antigravity/skills/security-audit.md',
      [
        '# Security Audit Rules',
        '',
        'Check auth boundaries, XSS defenses, and RLS policies.',
      ].join('\n')
    );

    await writeFixtureFile(
      root,
      '.antigravity/agents/manager.md',
      [
        '---',
        'name: Studio Orchestrator',
        'role: Orchestrator',
        'delegates_to:',
        '  - frontend-shell',
        '  - .antigravity/agents/qa-reviewer.md',
        'skills: frontend-ui',
        'mcp_servers: github',
        '---',
        '# Role: Studio Orchestrator',
      ].join('\n')
    );

    await writeFixtureFile(
      root,
      '.antigravity/agents/frontend-shell.md',
      [
        '---',
        'name: Frontend Shell',
        'role: worker',
        'supervisedBy: "@.antigravity/agents/manager.md"',
        'delegatesTo: state-worker',
        'skills:',
        '  - .agents/skills/frontend-ui/SKILL.md',
        '  - .agent/skills/state-store/SKILL.md',
        '  - .agents/skills/missing-one/SKILL.md',
        'mcpServers:',
        '  - figma',
        '  - context7',
        '---',
        'Body content.',
      ].join('\n')
    );

    await writeFixtureFile(
      root,
      '.antigravity/agents/qa-reviewer.md',
      [
        '---',
        'name: QA Reviewer',
        'role: QA',
        'supervised_by: manager',
        'skills:',
        '  - .antigravity/skills/security-audit.md',
        '---',
        'Reviews code.',
      ].join('\n')
    );

    await writeFixtureFile(
      root,
      '.antigravity/agents/state-worker.md',
      [
        '---',
        'name: State Worker',
        'role: engineer',
        '---',
        'Implements stores.',
      ].join('\n')
    );

    const snapshot = await scanWorkspace(root);
    assert.equal(snapshot.hasConfig, true);
    assert.equal(snapshot.agents.length, 4);

    const manager = snapshot.agents.find((a) => a.id === 'manager');
    assert.ok(manager);
    assert.equal(manager.name, 'Studio Orchestrator');
    assert.equal(manager.role, 'orchestrator');
    assert.deepEqual(manager.delegatesTo, ['frontend-shell', 'qa-reviewer']);
    assert.equal(manager.skills.length, 1);
    assert.equal(manager.skills[0].relativePath, '.agents/skills/frontend-ui/SKILL.md');
    assert.equal(manager.skills[0].exists, true);
    assert.deepEqual(manager.mcpServers, ['github']);

    const shell = snapshot.agents.find((a) => a.id === 'frontend-shell');
    assert.ok(shell);
    assert.equal(shell.role, 'worker');
    assert.equal(shell.supervisedBy, 'manager');
    assert.deepEqual(shell.delegatesTo, ['state-worker']);
    assert.equal(shell.skills.length, 3);
    assert.equal(shell.missingSkillsCount, 1);

    const missing = shell.skills.find((s) => s.relativePath === '.agents/skills/missing-one/SKILL.md');
    assert.ok(missing);
    assert.equal(missing.exists, false);

    const existingStateSkill = shell.skills.find((s) => s.relativePath === '.agent/skills/state-store/SKILL.md');
    assert.ok(existingStateSkill);
    assert.equal(existingStateSkill.exists, true);
    assert.equal(existingStateSkill.category, 'State');
    assert.match(existingStateSkill.description, /Manage reactive client state/);

    const qa = snapshot.agents.find((a) => a.id === 'qa-reviewer');
    assert.ok(qa);
    assert.equal(qa.role, 'auditor');
    assert.equal(qa.skills[0].relativePath, '.antigravity/skills/security-audit.md');
    assert.equal(qa.skills[0].category, 'Security');

    const stateWorker = snapshot.agents.find((a) => a.id === 'state-worker');
    assert.ok(stateWorker);
    assert.equal(stateWorker.role, 'worker');
    assert.equal(stateWorker.supervisedBy, 'frontend-shell');
  });

  it('merges MCP configs in priority order (.agents > .agent > .antigravity) and preserves disabled flag', async () => {
    const root = await makeTempWorkspace('mcp-merge');

    await writeFixtureFile(
      root,
      '.agents/mcp_config.json',
      JSON.stringify({
        mcpServers: {
          shared: { command: 'npx', args: ['-y', '@agents/shared'] },
          disabledOne: { url: 'https://example.com/sse', disabled: true },
        },
      })
    );

    await writeFixtureFile(
      root,
      '.agent/mcp_config.json',
      JSON.stringify({
        mcpServers: {
          shared: { command: 'npx', args: ['-y', '@agent/should-not-win'] },
          agentOnly: { url: 'https://example.com/mcp', transport: 'http' },
        },
      })
    );

    await writeFixtureFile(
      root,
      '.antigravity/mcp_config.json',
      JSON.stringify({
        mcpServers: {
          shared: { command: 'npx', args: ['-y', '@ag/should-not-win'] },
          agOnly: { command: 'node', args: ['server.js'], disabled: false },
        },
      })
    );

    const snapshot = await scanWorkspace(root);
    assert.equal(snapshot.hasConfig, true);
    assert.equal(snapshot.allMcpServers.length, 4);

    const shared = snapshot.allMcpServers.find((s) => s.id === 'shared');
    assert.ok(shared);
    assert.equal(shared.sourcePath, '.agents/mcp_config.json');
    assert.equal(shared.command, 'npx -y @agents/shared');
    assert.equal(shared.transport, 'stdio');

    const disabledOne = snapshot.allMcpServers.find((s) => s.id === 'disabledOne');
    assert.ok(disabledOne);
    assert.equal(disabledOne.disabled, true);
    assert.equal(disabledOne.transport, 'sse');

    const agentOnly = snapshot.allMcpServers.find((s) => s.id === 'agentOnly');
    assert.ok(agentOnly);
    assert.equal(agentOnly.sourcePath, '.agent/mcp_config.json');
    assert.equal(agentOnly.transport, 'http');

    const agOnly = snapshot.allMcpServers.find((s) => s.id === 'agOnly');
    assert.ok(agOnly);
    assert.equal(agOnly.sourcePath, '.antigravity/mcp_config.json');
    assert.equal(agOnly.disabled, false);
  });

  it('parses prose-format fallback agents without misclassifying non-reporting lines', async () => {
    const root = await makeTempWorkspace('prose-fallback');

    await writeFixtureFile(
      root,
      '.antigravity/agents/manager.md',
      [
        '# Role: Lead Technical Architect & Orchestrator',
        '',
        '## Objective',
        'Coordinate the delivery workflow.',
        '',
        '## Execution Order',
        '- **Phase 1:** Invoke `@agents/db-architect.md` -> Design schema.',
        '- **Phase 2:** Invoke `@agents/qa-auditor.md` -> Verify security.',
      ].join('\n')
    );

    await writeFixtureFile(
      root,
      '.antigravity/agents/db-architect.md',
      [
        '# Role: Database & Backend Engineer',
        '',
        '## Objective',
        'Own database schema and use `.agents/skills/db-patterns/SKILL.md` for migrations.',
      ].join('\n')
    );

    await writeFixtureFile(
      root,
      '.antigravity/agents/qa-auditor.md',
      [
        '# Role: Security & Quality Assurance Auditor',
        '',
        '## Objective',
        'Audit deliverables.',
      ].join('\n')
    );

    await writeFixtureFile(
      root,
      '.antigravity/agents/tester.md',
      [
        '# Role: QA Test Runner',
        '',
        '## Owned Files',
        '- Run tests and report the exact failing file and line to `@.antigravity/agents/manager.md`.',
      ].join('\n')
    );

    await writeFixtureFile(
      root,
      '.antigravity/agents/cybersecurity.md',
      [
        '# Role: Defensive Application Security Engineer',
        '',
        '## Objective',
        'Harden endpoints.',
      ].join('\n')
    );

    await writeFixtureFile(
      root,
      '.antigravity/agents/ethical-hacker.md',
      [
        '# Role: Lead Ethical Hacker & Offensive Penetration Tester (Red Team)',
        '',
        '## Owned Files',
        '- Probe endpoints and report flaws for `@.antigravity/agents/cybersecurity.md` to fix.',
      ].join('\n')
    );

    const snapshot = await scanWorkspace(root);

    const manager = snapshot.agents.find((a) => a.id === 'manager');
    assert.ok(manager);
    assert.equal(manager.name, 'Lead Technical Architect & Orchestrator');
    assert.equal(manager.role, 'orchestrator');
    assert.deepEqual(manager.delegatesTo, ['db-architect', 'qa-auditor', 'tester']);

    const db = snapshot.agents.find((a) => a.id === 'db-architect');
    assert.ok(db);
    assert.equal(db.role, 'worker');
    assert.equal(db.supervisedBy, 'manager');
    assert.equal(db.skills.length, 1);
    assert.equal(db.skills[0].relativePath, '.agents/skills/db-patterns/SKILL.md');
    assert.equal(db.skills[0].exists, false);

    const tester = snapshot.agents.find((a) => a.id === 'tester');
    assert.ok(tester);
    assert.equal(tester.role, 'auditor');
    assert.equal(tester.supervisedBy, 'manager');

    const ethicalHacker = snapshot.agents.find((a) => a.id === 'ethical-hacker');
    assert.ok(ethicalHacker);
    assert.equal(ethicalHacker.role, 'auditor');
    assert.equal(
      ethicalHacker.supervisedBy,
      null,
      'Non-reporting phrase "report flaws for ... to fix" must NOT set supervisedBy'
    );
  });

  it('handles empty / unconfigured workspaces cleanly', async () => {
    const root = await makeTempWorkspace('empty');
    const snapshot = await scanWorkspace(root);

    assert.equal(snapshot.hasConfig, false);
    assert.equal(snapshot.rulesPath, null);
    assert.deepEqual(snapshot.agents, []);
    assert.deepEqual(snapshot.edges, []);
    assert.deepEqual(snapshot.allSkills, []);
    assert.deepEqual(snapshot.allMcpServers, []);
  });

  it('discovers global computer skills from homeDir and resolves ~/... references', async () => {
    const root = await makeTempWorkspace('ws-with-global');
    const fakeHome = await makeTempWorkspace('fake-home');

    await writeFixtureFile(
      fakeHome,
      '.agents/skills/computer-ui/SKILL.md',
      [
        '---',
        'name: computer-ui / SKILL.md',
        'description: Reusable global UI skill on computer',
        'category: UI/UX',
        '---',
        '# Computer UI',
      ].join('\n')
    );

    await writeFixtureFile(
      fakeHome,
      '.gemini/antigravity/builtin/skills/builtin-plan/SKILL.md',
      [
        '---',
        'name: builtin-plan / SKILL.md',
        'description: Builtin planning workflow',
        '---',
        '# Builtin Plan',
      ].join('\n')
    );

    await writeFixtureFile(
      root,
      '.antigravity/agents/worker.md',
      [
        '---',
        'name: Worker',
        'role: worker',
        'skills:',
        '  - ~/.agents/skills/computer-ui/SKILL.md',
        '---',
        'Uses a computer skill.',
      ].join('\n')
    );

    const snapshot = await scanWorkspace(root, { homeDir: fakeHome, includeGlobalSkills: true });
    assert.equal(snapshot.allSkills.length, 0);
    assert.equal(snapshot.globalSkills.length, 2);
    assert.equal(snapshot.globalSkills[0].scope, 'global');

    const worker = snapshot.agents.find((a) => a.id === 'worker')!;
    assert.equal(worker.skills.length, 1);
    assert.equal(worker.skills[0].exists, true);
    assert.equal(worker.skills[0].scope, 'global');
    assert.equal(worker.skills[0].relativePath, '~/.agents/skills/computer-ui/SKILL.md');
  });

  it('discovers global Antigravity MCP servers from ~/.gemini/config and plugin configs', async () => {
    const root = await makeTempWorkspace('ws-global-mcp');
    const fakeHome = await makeTempWorkspace('fake-home-mcp');

    await writeFixtureFile(
      fakeHome,
      '.gemini/config/mcp_config.json',
      JSON.stringify({
        mcpServers: {
          'chrome-devtools-mcp': { command: 'npx', args: ['-y', 'chrome-devtools-mcp'] },
          'gmp-code-assist': { serverUrl: 'https://example.com/mcp' },
          comfyui: { command: 'python', args: ['server.py'], disabled: false },
        },
      })
    );

    await writeFixtureFile(
      fakeHome,
      '.gemini/config/plugins/notion/mcp_config.json',
      JSON.stringify({
        mcpServers: {
          notion: { url: 'https://mcp.notion.com/sse' },
        },
      })
    );

    const snapshot = await scanWorkspace(root, { homeDir: fakeHome, includeGlobalSkills: true });
    assert.equal(snapshot.allMcpServers.length, 0);
    assert.equal(snapshot.globalMcpServers.length, 4);

    const gmp = snapshot.globalMcpServers.find((m) => m.id === 'gmp-code-assist');
    assert.ok(gmp);
    assert.equal(gmp.transport, 'http');
    assert.equal(gmp.sourcePath, '~/.gemini/config/mcp_config.json');

    const notion = snapshot.globalMcpServers.find((m) => m.id === 'notion');
    assert.ok(notion);
    assert.equal(notion.transport, 'sse');
    assert.equal(notion.sourcePath, '~/.gemini/config/plugins/notion/mcp_config.json');
  });

  it('normalizes Windows and POSIX paths to clean POSIX relative paths', async () => {
    assert.equal(normalizePosixPath('.\\agents\\skills\\ui\\SKILL.md'), 'agents/skills/ui/SKILL.md');
    assert.equal(normalizePosixPath('./.antigravity//agents\\manager.md/'), '.antigravity/agents/manager.md');

    const root = await makeTempWorkspace('posix-paths');
    await writeFixtureFile(root, '.antigravity/rules.md', '# Rules\n');
    await writeFixtureFile(root, '.antigravity/agents/alpha.md', '# Role: Alpha\n');
    await writeFixtureFile(root, '.agents/skills/my-skill/SKILL.md', '# My Skill\n\nDetails.');
    await writeFixtureFile(
      root,
      '.agents/mcp_config.json',
      JSON.stringify({ mcpServers: { docs: { url: 'https://docs.example.com' } } })
    );

    const snapshot = await scanWorkspace(root);
    assert.equal(snapshot.rulesPath, '.antigravity/rules.md');
    assert.equal(snapshot.agents[0].relativePath, '.antigravity/agents/alpha.md');
    assert.equal(snapshot.allSkills[0].relativePath, '.agents/skills/my-skill/SKILL.md');
    assert.equal(snapshot.allMcpServers[0].sourcePath, '.agents/mcp_config.json');

    for (const agent of snapshot.agents) {
      assert.equal(agent.relativePath.includes('\\'), false);
    }
    for (const skill of snapshot.allSkills) {
      assert.equal(skill.relativePath.includes('\\'), false);
    }
    for (const mcp of snapshot.allMcpServers) {
      assert.equal(mcp.sourcePath.includes('\\'), false);
    }
  });
});
