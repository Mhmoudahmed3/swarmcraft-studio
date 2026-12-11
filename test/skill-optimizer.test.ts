import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  optimizeAgentSkillsWithAi,
  searchAndScoreAllSkillsForAgent,
} from '../src/ai/skillOptimizer';
import { setAgentSkills } from '../src/parser/agentWriter';
import { UndoManager } from '../src/parser/undoManager';
import { scanWorkspace } from '../src/parser/workspaceScanner';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `ag-studio-skillopt-${prefix}-`));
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

describe('Auto-Search & Compare Best Skills suite', () => {
  it('scans all workspace + computer skills, scores relevance, and validates Gemini replace & keep_both comparisons without hallucinations', async () => {
    const root = await makeTempDir('gemini');
    const home = await makeTempDir('gemini-home');

    // Workspace skill (current weak/generic skill)
    await writeFileFixture(
      root,
      '.antigravity/skills/basic-testing/SKILL.md',
      '---\nname: Basic Testing\ncategory: testing\ndescription: Basic smoke testing checklist.\n---\n# Basic Testing\nRun manual checks.\n'
    );
    // Global computer skills
    await writeFileFixture(
      home,
      '.agents/skills/playwright-e2e-pro/SKILL.md',
      '---\nname: Playwright E2E Pro\ncategory: testing\ndescription: Automated Playwright browser E2E testing and flake prevention.\n---\n# Playwright E2E Pro\nFull browser automation and regression suite.\n'
    );
    await writeFileFixture(
      home,
      '.agents/skills/security-audit-expert/SKILL.md',
      '---\nname: Security Audit Expert\ncategory: security\ndescription: OWASP vulnerability review and auth boundary security auditing.\n---\n# Security Audit Expert\nInspect auth, CSRF, XSS, and secrets.\n'
    );
    await writeFileFixture(
      home,
      '.agents/skills/cooking-recipes/SKILL.md',
      '---\nname: Cooking Recipes\ncategory: lifestyle\ndescription: Pasta and soup recipes.\n---\n# Cooking\nBoil water.\n'
    );

    await writeFileFixture(
      root,
      '.antigravity/agents/qa-auditor.md',
      [
        '---',
        'name: QA & Security Auditor',
        'role: auditor',
        'skills:',
        '  - .antigravity/skills/basic-testing/SKILL.md',
        '---',
        '# QA & Security Auditor',
        'Run Playwright E2E tests and perform OWASP security audits before release.',
        '',
      ].join('\n')
    );

    const snapshot = await scanWorkspace(root, { homeDir: home, includeGlobalSkills: true });
    const agent = snapshot.agents.find((a) => a.id === 'qa-auditor')!;

    // Stage 1: verify retrieval scores relevant computer skills above irrelevant ones
    const scored = await searchAndScoreAllSkillsForAgent(agent, snapshot);
    assert.equal(scored.totalSkillsScanned, 4);
    assert.equal(scored.currentSkills.length, 1);
    assert.ok(scored.topCandidates[0].skill.id !== 'cooking-recipes');
    assert.ok(scored.topCandidates.some((c) => c.skill.id === 'playwright-e2e-pro' && c.snippet.includes('browser automation')));

    // Stage 2: mocked Gemini response with replace, keep_both, and a hallucinated skill that MUST be stripped
    const mockedJson = JSON.stringify({
      summary: 'Replace basic-testing with playwright-e2e-pro and add security-audit-expert for full QA + security coverage.',
      comparisons: [
        {
          action: 'replace',
          verdictLabel: 'Replace with stronger E2E skill',
          currentSkillPath: '.antigravity/skills/basic-testing/SKILL.md',
          candidateSkillPath: '~/.agents/skills/playwright-e2e-pro/SKILL.md',
          reason: 'Playwright E2E Pro directly covers automated browser testing whereas Basic Testing is only a manual checklist.',
        },
        {
          action: 'keep_both',
          verdictLabel: 'Keep both (complementary)',
          currentSkillPath: '.antigravity/skills/basic-testing/SKILL.md',
          candidateSkillPath: '~/.agents/skills/security-audit-expert/SKILL.md',
          reason: 'Security Audit Expert complements testing by adding OWASP security verification.',
        },
        {
          action: 'add',
          verdictLabel: 'Hallucinated skill (should be dropped)',
          candidateSkillPath: '~/.agents/skills/nonexistent-fake-skill/SKILL.md',
          reason: 'Should never pass validation.',
        },
      ],
      recommendedSkillPaths: [
        '~/.agents/skills/playwright-e2e-pro/SKILL.md',
        '~/.agents/skills/security-audit-expert/SKILL.md',
        '~/.agents/skills/nonexistent-fake-skill/SKILL.md',
      ],
    });

    const plan = await optimizeAgentSkillsWithAi(agent, snapshot, undefined, {
      lmFn: async () => mockedJson,
      cliFn: async () => '',
    });

    assert.equal(plan.source, 'vscode-lm');
    assert.equal(plan.totalSkillsScanned, 4);
    assert.equal(plan.comparisons.length, 2, 'Hallucinated skill comparison must be dropped');
    assert.equal(plan.comparisons[0].action, 'replace');
    assert.equal(plan.comparisons[1].action, 'keep_both');
    assert.deepEqual(plan.recommendedSkillPaths, [
      '~/.agents/skills/playwright-e2e-pro/SKILL.md',
      '~/.agents/skills/security-audit-expert/SKILL.md',
    ]);
  });

  it('offline fallback comparator recommends replace for weak/overlapping current skills and keep_both/add for complementary matches', async () => {
    const root = await makeTempDir('fallback');
    const home = await makeTempDir('fallback-home');

    // Weak off-domain current skill on a Flutter developer
    await writeFileFixture(
      home,
      '.agents/skills/minecraft-bukkit/SKILL.md',
      '---\nname: Minecraft Bukkit\ncategory: gaming\ndescription: Spigot Minecraft server plugins.\n---\n# Minecraft\nServer plugins.\n'
    );
    // Strong Flutter computer skill
    await writeFileFixture(
      home,
      '.agents/skills/flutter-expert/SKILL.md',
      '---\nname: Flutter Expert\ncategory: mobile\ndescription: Master Flutter development with Dart 3, widgets, and state management.\n---\n# Flutter Expert\nDart 3 and Flutter architecture.\n'
    );
    // Complementary mobile UI skill
    await writeFileFixture(
      home,
      '.agents/skills/mobile-design/SKILL.md',
      '---\nname: Mobile Design\ncategory: design\ndescription: Touch-first mobile UI/UX and responsive layout patterns.\n---\n# Mobile Design\nTouch ergonomics and mobile navigation.\n'
    );

    await writeFileFixture(
      root,
      '.antigravity/agents/flutter-dev.md',
      [
        '---',
        'name: Flutter Mobile Developer',
        'role: worker',
        'skills:',
        '  - ~/.agents/skills/minecraft-bukkit/SKILL.md',
        '---',
        '# Flutter Mobile Developer',
        'Build Flutter Dart 3 apps with clean mobile UI/UX widgets and state management.',
        '',
      ].join('\n')
    );

    const snapshot = await scanWorkspace(root, { homeDir: home, includeGlobalSkills: true });
    const agent = snapshot.agents.find((a) => a.id === 'flutter-dev')!;

    const plan = await optimizeAgentSkillsWithAi(agent, snapshot, undefined, {
      lmFn: async () => null,
      cliFn: async () => '',
    });

    assert.equal(plan.source, 'fallback');
    assert.ok(plan.comparisons.some((c) => c.action === 'replace' && c.currentSkill?.id === 'minecraft-bukkit'));
    assert.ok(
      plan.recommendedSkillPaths.includes('~/.agents/skills/flutter-expert/SKILL.md'),
      'Should select flutter-expert as an optimal skill'
    );
    assert.ok(
      !plan.recommendedSkillPaths.includes('~/.agents/skills/minecraft-bukkit/SKILL.md'),
      'Should replace off-domain minecraft-bukkit skill'
    );
  });

  it('setAgentSkills updates frontmatter skills atomically while preserving body and supports 1-step Undo', async () => {
    const root = await makeTempDir('apply-undo');
    const home = await makeTempDir('apply-undo-home');

    const bodyText = '# Backend Engineer\nPreserve this exact prose body.\n- Never touch unrelated sections.';
    const origFile = [
      '---',
      'name: Backend Engineer',
      'role: worker',
      'model: gemini-4-hydrogen',
      'skills:',
      '  - ~/.agents/skills/old-skill/SKILL.md',
      '---',
      bodyText,
      '',
    ].join('\n');

    await writeFileFixture(home, '.agents/skills/old-skill/SKILL.md', '# Old\n');
    await writeFileFixture(home, '.agents/skills/postgres-pro/SKILL.md', '# Postgres\n');
    await writeFileFixture(home, '.agents/skills/fastapi-pro/SKILL.md', '# FastAPI\n');
    await writeFileFixture(root, '.antigravity/agents/backend-dev.md', origFile);

    const undoManager = new UndoManager(3);
    await undoManager.runWithUndo(root, 'Optimize skills for "backend-dev"', { homeDir: home }, 'backend-dev', () =>
      setAgentSkills(
        root,
        'backend-dev',
        ['~/.agents/skills/postgres-pro/SKILL.md', '~/.agents/skills/fastapi-pro/SKILL.md'],
        { homeDir: home }
      )
    );

    const updated = await fs.readFile(path.join(root, '.antigravity/agents/backend-dev.md'), 'utf8');
    assert.ok(updated.includes('postgres-pro/SKILL.md'));
    assert.ok(updated.includes('fastapi-pro/SKILL.md'));
    assert.ok(!updated.includes('old-skill/SKILL.md'));
    assert.ok(updated.includes(bodyText), 'Markdown body must be preserved intact');
    assert.ok(updated.includes('model: gemini-4-hydrogen'), 'Other frontmatter fields must be preserved');

    const undone = await undoManager.undo();
    assert.ok(undone);
    const restored = await fs.readFile(path.join(root, '.antigravity/agents/backend-dev.md'), 'utf8');
    assert.equal(restored, origFile);
  });
});
