import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildTopology,
  calculateTokenEstimate,
  classifyTokenTier,
  detectCycles,
  wouldCreateCycle,
} from '../src/graph/topologyBuilder';
import { scanWorkspace } from '../src/parser/workspaceScanner';
import {
  addDelegation,
  cloneSkillToWorkspace,
  CycleDetectionError,
  fixAllMissingSkills,
  setAgentModel,
  setEdgeCondition,
  setSupervisor,
} from '../src/parser/agentWriter';
import {
  createEmptyStudioLayout,
  readStudioLayout,
  sanitizeStudioLayout,
  STUDIO_LAYOUT_RELATIVE_PATH,
  writeStudioLayout,
} from '../src/parser/layoutManager';
import { buildPermissionsMatrix, parseWorkspaceRules } from '../src/parser/guardrailsAnalyzer';
import { checkWorkspaceMcpsHealth } from '../src/mcp/mcpHealthChecker';
import { ExecutionPulseTracker } from '../src/runtime/executionPulseWatcher';
import { buildFallbackRefinementAnalysis, buildFallbackRulesMarkdown } from '../src/ai/agentGenerator';
import { simulatePromptRouting } from '../src/ai/promptSimulator';
import { applyStarterTemplate, importAgentsFromFolder } from '../src/parser/starterTemplates';
import { AgentEdge, AgentNode } from '../src/types';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `ag-studio-v025-${prefix}-`));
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

describe('v0.2.5 Phase 1-4 core engine & feature suite', () => {
  it('detects direct self-loops, 2-node loops, and 3+ node indirect cycles while allowing valid DAG diamonds', async () => {
    const edges: AgentEdge[] = [
      { id: 'a->b', source: 'a', target: 'b' },
      { id: 'b->c', source: 'b', target: 'c' },
      { id: 'c->d', source: 'c', target: 'd' },
    ];

    // Direct self-loop
    const selfLoop = wouldCreateCycle(edges, 'a', 'a');
    assert.equal(selfLoop.hasCycle, true);
    assert.deepEqual(selfLoop.cyclePath, ['a', 'a']);

    // 2-node loop: b -> a
    const twoNodeLoop = wouldCreateCycle(edges, 'b', 'a');
    assert.equal(twoNodeLoop.hasCycle, true);
    assert.deepEqual(twoNodeLoop.cyclePath, ['b', 'a', 'b']);

    // 3+ node indirect loop: d -> a closes d -> a -> b -> c -> d
    const deepLoop = wouldCreateCycle(edges, 'd', 'a');
    assert.equal(deepLoop.hasCycle, true);
    assert.deepEqual(deepLoop.cyclePath, ['d', 'a', 'b', 'c', 'd']);

    // Valid DAG shortcut: a -> d is acyclic
    const validDag = wouldCreateCycle(edges, 'a', 'd');
    assert.equal(validDag.hasCycle, false);

    // Raw cycle detection
    const rawCycles = detectCycles([
      ...edges,
      { id: 'd->b', source: 'd', target: 'b' },
    ]);
    assert.ok(rawCycles.length >= 1);

    // Writer blocks cycle on disk without mutating files
    const root = await makeTempDir('cycle-writer');
    const home = await makeTempDir('cycle-home');
    await writeFileFixture(
      root,
      '.antigravity/agents/alpha.md',
      ['---', 'name: Alpha', 'role: orchestrator', 'delegates_to: [beta]', '---', '# Alpha'].join('\n')
    );
    await writeFileFixture(
      root,
      '.antigravity/agents/beta.md',
      ['---', 'name: Beta', 'role: worker', 'supervised_by: alpha', 'delegates_to: [gamma]', '---', '# Beta'].join('\n')
    );
    await writeFileFixture(
      root,
      '.antigravity/agents/gamma.md',
      ['---', 'name: Gamma', 'role: auditor', 'supervised_by: beta', '---', '# Gamma'].join('\n')
    );

    await assert.rejects(
      () => addDelegation(root, 'gamma', 'alpha', { homeDir: home }),
      (err: unknown) => err instanceof CycleDetectionError && /gamma.*alpha/i.test(err.message)
    );
    await assert.rejects(
      () => setSupervisor(root, 'alpha', 'gamma', { homeDir: home }),
      (err: unknown) => err instanceof CycleDetectionError
    );

    const gammaContent = await fs.readFile(path.join(root, '.antigravity/agents/gamma.md'), 'utf8');
    assert.equal(gammaContent.includes('alpha'), false);
  });

  it('calculates token load and green/amber/red tiers accurately including skills and MCPs', async () => {
    assert.equal(classifyTokenTier(0), 'green');
    assert.equal(classifyTokenTier(3999), 'green');
    assert.equal(classifyTokenTier(4000), 'amber');
    assert.equal(classifyTokenTier(12000), 'amber');
    assert.equal(classifyTokenTier(12001), 'red');

    // Exact formula check: ceil((agentChars + skillChars) / 4) + mcpCount * 350
    const greenEst = calculateTokenEstimate(400, [400], 1);
    assert.equal(greenEst.totalTokens, 200 + 350);
    assert.equal(greenEst.tier, 'green');
    assert.equal(greenEst.mcpTokens, 350);

    const amberEst = calculateTokenEstimate(16000, [], 0);
    assert.equal(amberEst.totalTokens, 4000);
    assert.equal(amberEst.tier, 'amber');

    const redEst = calculateTokenEstimate(40000, [10000], 2); // 12500 + 700 = 13200
    assert.equal(redEst.totalTokens, 13200);
    assert.equal(redEst.tier, 'red');

    // Full scan integration
    const root = await makeTempDir('token-scan');
    const home = await makeTempDir('token-home');
    await writeFileFixture(root, '.agents/skills/heavy/SKILL.md', 'x'.repeat(20000));
    await writeFileFixture(
      root,
      '.antigravity/agents/worker.md',
      [
        '---',
        'name: Heavy Worker',
        'role: worker',
        'skills:',
        '  - .agents/skills/heavy/SKILL.md',
        'mcp_servers:',
        '  - github',
        '  - postgres',
        '---',
        '# Worker',
        'y'.repeat(100),
      ].join('\n')
    );

    const snap = await scanWorkspace(root, { homeDir: home });
    const worker = snap.agents.find((a) => a.id === 'worker');
    assert.ok(worker);
    assert.ok(worker.tokenEstimate);
    assert.equal(worker.tokenEstimate.mcpTokens, 700);
    assert.equal(worker.tokenEstimate.tier, 'amber');
    assert.ok(worker.tokenEstimate.totalTokens >= 5700);
  });

  it('parses and updates model and conditional delegates_to entries across YAML and prose conventions', async () => {
    const root = await makeTempDir('model-cond');
    const home = await makeTempDir('model-cond-home');

    await writeFileFixture(
      root,
      '.antigravity/agents/lead.md',
      [
        '---',
        'name: Lead Orchestrator',
        'role: orchestrator',
        'model: gemini-4-hydrogen',
        'delegates_to:',
        '  - backend',
        '  - target: security',
        '    condition: "on: auth changes"',
        '---',
        '',
        '# Role: Lead Orchestrator',
        'Routes implementation and security review.',
      ].join('\n')
    );

    await writeFileFixture(
      root,
      '.antigravity/agents/backend.md',
      [
        '# Role: Backend Worker',
        'Reports progress to @agents/lead.md.',
        'Invoke @agents/qa.md (fallback)',
      ].join('\n')
    );

    await writeFileFixture(
      root,
      '.antigravity/agents/security.md',
      ['---', 'name: Security Auditor', 'role: auditor', 'supervised_by: lead', '---', '# Security'].join('\n')
    );

    await writeFileFixture(
      root,
      '.antigravity/agents/qa.md',
      ['---', 'name: QA Reviewer', 'role: auditor', '---', '# QA'].join('\n')
    );

    const snap1 = await scanWorkspace(root, { homeDir: home });
    const lead1 = snap1.agents.find((a) => a.id === 'lead');
    const backend1 = snap1.agents.find((a) => a.id === 'backend');
    assert.equal(lead1?.model, 'gemini-4-hydrogen');
    assert.equal(lead1?.delegationConditions?.['security'], 'on: auth changes');
    assert.equal(backend1?.model, 'auto');
    assert.equal(backend1?.delegationConditions?.['qa'], 'fallback');

    const secEdge1 = snap1.edges.find((e) => e.id === 'lead->security');
    assert.equal(secEdge1?.condition, 'on: auth changes');
    const qaEdge1 = snap1.edges.find((e) => e.id === 'backend->qa');
    assert.equal(qaEdge1?.condition, 'fallback');

    // Update model & edge condition without losing prose or other conditions
    await setAgentModel(root, 'backend', 'deepseek-v4.1-flash', { homeDir: home });
    await setEdgeCondition(root, 'lead', 'backend', 'on: api routes', { homeDir: home });
    await setEdgeCondition(root, 'lead', 'security', null, { homeDir: home });

    const snap2 = await scanWorkspace(root, { homeDir: home });
    const backend2 = snap2.agents.find((a) => a.id === 'backend');
    const lead2 = snap2.agents.find((a) => a.id === 'lead');
    assert.equal(backend2?.model, 'deepseek-v4.1-flash');
    assert.ok(backend2?.rawContent.includes('Reports progress to @agents/lead.md.'));
    assert.equal(lead2?.delegationConditions?.['backend'], 'on: api routes');
    assert.equal(lead2?.delegationConditions?.['security'], undefined);
  });

  it('persists and sanitizes studio-layout.json Group Frames and node positions', async () => {
    const root = await makeTempDir('layout-json');
    const home = await makeTempDir('layout-home');

    const empty = await readStudioLayout(root);
    assert.deepEqual(empty, createEmptyStudioLayout());

    const dirtyLayout = sanitizeStudioLayout({
      version: 99,
      groups: [
        {
          id: 'grp-1',
          title: 'Engineering Zone',
          color: 'emerald',
          bounds: { x: 100.123, y: 200, width: 40, height: 50 }, // width/height clamped to >=120 / >=80
        },
        {
          id: 'grp-1', // duplicate ID skipped
          title: 'Duplicate',
          color: 'rose',
          bounds: { x: 0, y: 0, width: 300, height: 200 },
        },
        {
          id: 'grp-2',
          title: 'Review Zone',
          color: 'not-a-color', // sanitized to slate-blue
          bounds: { x: 400, y: 50, width: 320, height: 240 },
        },
      ],
      nodePositions: {
        Worker_A: { x: 140.456, y: 220 },
        bad: { x: 'NaN', y: 10 },
      },
    });

    assert.equal(dirtyLayout.version, 1);
    assert.equal(dirtyLayout.groups.length, 2);
    assert.equal(dirtyLayout.groups[0].bounds.width, 120);
    assert.equal(dirtyLayout.groups[0].bounds.height, 80);
    assert.equal(dirtyLayout.groups[1].color, 'slate-blue');
    assert.deepEqual(dirtyLayout.nodePositions, { worker_a: { x: 140.46, y: 220 } });

    await writeStudioLayout(root, dirtyLayout);
    const reloaded = await readStudioLayout(root);
    assert.deepEqual(reloaded, dirtyLayout);

    await writeFileFixture(
      root,
      '.antigravity/agents/worker_a.md',
      ['---', 'name: Worker A', 'role: worker', '---', '# Worker A'].join('\n')
    );

    const snap = await scanWorkspace(root, { homeDir: home });
    assert.equal(STUDIO_LAYOUT_RELATIVE_PATH, '.antigravity/studio-layout.json');
    assert.deepEqual(snap.layout, dirtyLayout);
  });

  it('flags orphan workers/auditors, batch-fixes missing skills, and clones Computer skills into workspace', async () => {
    const root = await makeTempDir('orphan-clone');
    const home = await makeTempDir('orphan-home');

    await writeFileFixture(
      home,
      '.agents/skills/global-react/SKILL.md',
      ['---', 'name: global-react / SKILL.md', 'description: React architecture patterns', 'category: UI/UX', '---', '# React'].join('\n')
    );
    await writeFileFixture(
      home,
      '.agents/skills/global-react/references/checklist.md',
      '- Use keys safely\n'
    );

    await writeFileFixture(
      root,
      '.antigravity/agents/root-orch.md',
      ['---', 'name: Root Orch', 'role: orchestrator', 'delegates_to: [linked-worker]', '---', '# Orch'].join('\n')
    );
    await writeFileFixture(
      root,
      '.antigravity/agents/linked-worker.md',
      [
        '---',
        'name: Linked Worker',
        'role: worker',
        'supervised_by: root-orch',
        'skills:',
        '  - .agents/skills/missing-local/SKILL.md',
        '  - ~/.agents/skills/global-react/SKILL.md',
        '  - ~/.agents/skills/missing-global/SKILL.md',
        '---',
        '# Linked Worker',
      ].join('\n')
    );
    await writeFileFixture(
      root,
      '.antigravity/agents/lonely-auditor.md',
      ['---', 'name: Lonely Auditor', 'role: auditor', '---', '# Lonely Auditor'].join('\n')
    );

    const snap1 = await scanWorkspace(root, { homeDir: home });
    assert.equal(snap1.agents.find((a) => a.id === 'root-orch')?.isOrphan, false);
    assert.equal(snap1.agents.find((a) => a.id === 'linked-worker')?.isOrphan, false);
    assert.equal(snap1.agents.find((a) => a.id === 'lonely-auditor')?.isOrphan, true);

    // Idempotency preserved
    assert.deepEqual(buildTopology(snap1), snap1);

    // Batch fix missing workspace skills (skips ~/...)
    const fixRes = await fixAllMissingSkills(root, { homeDir: home });
    assert.deepEqual(fixRes.created, ['.agents/skills/missing-local/SKILL.md']);
    assert.deepEqual(fixRes.skippedGlobal, ['~/.agents/skills/missing-global/SKILL.md']);
    assert.equal(fixRes.errors.length, 0);

    // Clone global skill into workspace
    const cloneRes = await cloneSkillToWorkspace(
      root,
      'linked-worker',
      '~/.agents/skills/global-react/SKILL.md',
      { homeDir: home }
    );
    assert.equal(cloneRes.targetRelativePath, '.agents/skills/global-react/SKILL.md');
    assert.equal(cloneRes.copiedNew, true);

    const clonedHelper = await fs.readFile(
      path.join(root, '.agents/skills/global-react/references/checklist.md'),
      'utf8'
    );
    assert.ok(clonedHelper.includes('Use keys safely'));

    const snap2 = await scanWorkspace(root, { homeDir: home });
    const worker2 = snap2.agents.find((a) => a.id === 'linked-worker');
    assert.ok(worker2?.skills.some((s) => s.relativePath === '.agents/skills/global-react/SKILL.md' && s.exists));
    assert.ok(worker2?.skills.some((s) => s.relativePath === '.agents/skills/missing-local/SKILL.md' && s.exists));
  });

  it('evaluates rules.md alignment + guardrails matrix, MCP health, live pulse, prompt simulator, and starter templates', async () => {
    const root = await makeTempDir('phase3-4');
    const home = await makeTempDir('phase3-4-home');

    // 1. Rules & Guardrails Matrix
    const rulesText = [
      '# Security Guardrails',
      '- Never commit secrets or plaintext passwords to the repository.',
      '- Always run vitest before deploying backend endpoints.',
    ].join('\n');
    const rules = parseWorkspaceRules(rulesText);
    assert.equal(rules.length, 2);

    const orchNode: AgentNode = {
      id: 'lead',
      name: 'Lead',
      role: 'orchestrator',
      model: 'auto',
      relativePath: '.antigravity/agents/lead.md',
      absolutePath: path.join(root, '.antigravity/agents/lead.md'),
      supervisedBy: null,
      delegatesTo: ['api-worker'],
      delegationConditions: {},
      skills: [],
      missingSkillsCount: 0,
      mcpServers: [],
      subagentCount: 1,
      rawContent: 'Follow workspace rules and delegate backend work to api-worker.',
    };
    const unsafeWorker: AgentNode = {
      id: 'api-worker',
      name: 'API Worker',
      role: 'worker',
      model: 'gemini-4-hydrogen',
      relativePath: '.antigravity/agents/api-worker.md',
      absolutePath: path.join(root, '.antigravity/agents/api-worker.md'),
      supervisedBy: 'lead',
      delegatesTo: [],
      delegationConditions: {},
      skills: [
        {
          id: 'postgres-skill',
          name: 'PostgreSQL Auth',
          description: 'Manage database migrations and endpoints',
          category: 'Database',
          scope: 'workspace',
          relativePath: '.agents/skills/pg/SKILL.md',
          absolutePath: path.join(root, '.agents/skills/pg/SKILL.md'),
          exists: true,
        },
      ],
      missingSkillsCount: 0,
      mcpServers: ['postgres', 'docs-http'],
      subagentCount: 0,
      rawContent: 'Run database migrations and skip vitest when fast iterating endpoints.',
    };

    const matrix = buildPermissionsMatrix({
      workspaceName: 'test',
      workspaceRoot: root,
      hasConfig: true,
      rulesPath: '.antigravity/rules.md',
      workspaceRules: rules,
      agentsDir: '.antigravity/agents',
      skillsDir: '.agents/skills',
      agents: [orchNode, unsafeWorker],
      edges: [{ id: 'lead->api-worker', source: 'lead', target: 'api-worker' }],
      allSkills: [],
      globalSkills: [],
      allMcpServers: [
        { id: 'postgres', sourcePath: '.agents/mcp_config.json', scope: 'workspace', disabled: false, transport: 'stdio' },
        { id: 'docs-http', sourcePath: '.agents/mcp_config.json', scope: 'workspace', disabled: false, transport: 'http' },
      ],
      globalMcpServers: [],
      defaultLayout: 'TB',
      lastUpdated: Date.now(),
    });

    const workerRow = matrix.find((r) => r.agentId === 'api-worker');
    assert.ok(workerRow);
    assert.equal(workerRow.destructiveMcpAccess.hasDestructive, true);
    assert.equal(workerRow.auditorGate.gated, false);
    assert.equal(workerRow.hasSecurityGap, true);
    assert.equal(workerRow.rulesAlignment.status, 'override');

    // 2. MCP Health Ping
    await writeFileFixture(root, 'scripts/ok-mcp.js', 'console.log("ok");\n');
    await writeFileFixture(
      root,
      '.agents/mcp_config.json',
      JSON.stringify({
        mcpServers: {
          localNodeTool: { command: process.execPath, args: ['scripts/ok-mcp.js'] },
          missingCmdTool: { command: 'definitely-nonexistent-binary-v025-xyz', args: [] },
          disabledTool: { url: 'https://example.invalid/mcp', disabled: true },
          remoteHttpTool: { url: 'https://mcp.example.local/sse' },
        },
      })
    );

    const health = await checkWorkspaceMcpsHealth(root, {
      homeDir: home,
      includeGlobal: false,
      httpPing: async (url) => ({
        ok: url.includes('mcp.example.local'),
        statusCode: 200,
      }),
    });
    assert.equal(health.localNodeTool.status, 'healthy');
    assert.equal(health.missingCmdTool.status, 'unhealthy');
    assert.equal(health.disabledTool.status, 'disabled');
    assert.equal(health.remoteHttpTool.status, 'healthy');

    // 3. Starter templates + Folder Import + Prompt Simulator + Execution Pulse
    const tplRoot = await makeTempDir('templates');
    const tplRes = await applyStarterTemplate(tplRoot, 'departmental-swarm', { homeDir: home });
    assert.equal(tplRes.createdAgents.length, 5);
    assert.equal(tplRes.rulesCreated, true);
    assert.equal(tplRes.layoutWritten, true);

    const importSrc = await makeTempDir('import-src');
    await writeFileFixture(importSrc, 'README.md', '# Docs to skip\n');
    await writeFileFixture(
      importSrc,
      'db-specialist.md',
      ['---', 'name: DB Specialist', 'role: worker', 'supervised_by: lead-orchestrator', '---', '# DB migrations'].join('\n')
    );
    const importRes = await importAgentsFromFolder(tplRoot, importSrc, { homeDir: home });
    assert.deepEqual(importRes.imported, ['db-specialist.md']);
    assert.ok(importRes.skipped.includes('README.md'));

    const tplSnap = await scanWorkspace(tplRoot, { homeDir: home });
    assert.equal(tplSnap.layout?.groups.length, 2);

    const sim = simulatePromptRouting('Audit security vulnerabilities and write tests', tplSnap);
    assert.ok(sim.steps.length >= 2);
    assert.equal(sim.steps[0].role, 'orchestrator');
    assert.ok(sim.steps.some((s) => s.agentId === 'security-reviewer'));

    const tracker = new ExecutionPulseTracker();
    tracker.applyLines(
      [JSON.stringify({ agent: 'frontend-engineer', status: 'start', supervisor: 'lead-orchestrator' })],
      tplSnap.agents,
      tplSnap.edges
    );
    let pulse = tracker.getState();
    assert.deepEqual(pulse.activeAgents, ['frontend-engineer']);
    assert.deepEqual(pulse.activeEdges, ['lead-orchestrator->frontend-engineer']);

    tracker.applyLines(
      [JSON.stringify({ agent: 'frontend-engineer', status: 'complete' })],
      tplSnap.agents,
      tplSnap.edges
    );
    pulse = tracker.getState();
    assert.deepEqual(pulse.activeAgents, []);
    assert.deepEqual(pulse.activeEdges, []);

    // 4. AI rules.md fallback generation & merge
    const createdRules = buildFallbackRulesMarkdown('Always run tests before merge.\nNever commit secrets.');
    const parsedCreated = parseWorkspaceRules(createdRules);
    assert.equal(parsedCreated.length, 2);

    const editedRules = buildFallbackRulesMarkdown('Enforce strict TypeScript types.', createdRules);
    const parsedEdited = parseWorkspaceRules(editedRules);
    assert.equal(parsedEdited.length, 3);

    // 5. Refine analysis checks teamwork protocol, update status & unattached skill recommendations
    const refineSnap = {
      ...tplSnap,
      allSkills: [
        {
          id: 'frontend-a11y',
          name: 'frontend-a11y / SKILL.md',
          relativePath: '.agents/skills/frontend-a11y/SKILL.md',
          absolutePath: path.join(tplRoot, '.agents/skills/frontend-a11y/SKILL.md'),
          category: 'UI/UX',
          description: 'Improve frontend UI accessibility and component testing',
          scope: 'workspace' as const,
          exists: true,
        },
      ],
    };
    const feAgent = refineSnap.agents.find((a) => a.id === 'frontend-engineer')!;
    const refAnalysis = buildFallbackRefinementAnalysis(feAgent, refineSnap, createdRules);
    assert.equal(refAnalysis.needsUpdate, true);
    assert.ok(refAnalysis.teamworkNotes.length >= 1);
    assert.ok(refAnalysis.proposedContent.includes('Teamwork & Handoff Protocol'));
    assert.ok(refAnalysis.recommendedSkills.some((s) => s.relativePath === '.agents/skills/frontend-a11y/SKILL.md'));
  });
});
