import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { simulatePromptRouting } from '../src/ai/promptSimulator';
import { AgentEdge, AgentNode, WorkspaceSnapshot } from '../src/types';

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

function makeSnapshot(agents: AgentNode[], edges: AgentEdge[]): WorkspaceSnapshot {
  return {
    workspaceName: 'test-workspace',
    workspaceRoot: '/workspace',
    agentsDir: '/workspace/.antigravity/agents',
    skillsDir: '/workspace/.antigravity/skills',
    hasConfig: true,
    agents,
    edges,
    allSkills: [],
    globalSkills: [],
    allMcpServers: [],
    globalMcpServers: [],
    rulesPath: null,
    defaultLayout: 'TB',
    lastUpdated: Date.now(),
  };
}

describe('Universal Topology-Agnostic Prompt Routing Simulator suite', () => {
  it('1. Flat Hub-and-Spoke Team (1 Manager -> 3 Workers + 1 Auditor): enters at Manager, runs matched worker(s) before Auditor, and loops cleanly on simulated failure', () => {
    const manager = makeAgent({
      id: 'hub-director',
      name: 'Hub Director',
      role: 'orchestrator',
      delegatesTo: ['billing-specialist', 'inventory-specialist', 'shipping-specialist', 'compliance-checker'],
      rawContent: '---\nname: Hub Director\nrole: orchestrator\n---\nCoordinate requests across specialists.',
    });
    const billing = makeAgent({
      id: 'billing-specialist',
      name: 'Billing Specialist',
      role: 'worker',
      supervisedBy: 'hub-director',
      rawContent: '---\nname: Billing Specialist\nrole: worker\n---\nHandles invoices, ledger reconciliation, refunds, and payment webhooks.',
      feedbackLoops: [{ target: 'compliance-checker', trigger: 'implementation_ready', action: 'revise_and_resubmit', maxRetries: 4 }],
    });
    const inventory = makeAgent({
      id: 'inventory-specialist',
      name: 'Inventory Specialist',
      role: 'worker',
      supervisedBy: 'hub-director',
      rawContent: '---\nname: Inventory Specialist\nrole: worker\n---\nManages warehouse SKUs, stock counts, and reorder thresholds.',
    });
    const shipping = makeAgent({
      id: 'shipping-specialist',
      name: 'Shipping Specialist',
      role: 'worker',
      supervisedBy: 'hub-director',
      rawContent: '---\nname: Shipping Specialist\nrole: worker\n---\nGenerates carrier labels, freight quotes, and customs manifests.',
    });
    // Intentionally wordy auditor to prove subtree roll-up prevents auditor from beating orchestrator/worker
    const auditor = makeAgent({
      id: 'compliance-checker',
      name: 'Compliance Checker',
      role: 'auditor',
      supervisedBy: 'hub-director',
      rawContent: '---\nname: Compliance Checker\nrole: auditor\n---\nVerifies invoices, ledger, refunds, stock, warehouse, shipping, and carrier compliance.',
      feedbackLoops: [{ target: 'billing-specialist', trigger: 'test_fail', action: 'revise_and_resubmit', maxRetries: 4 }],
    });

    const edges: AgentEdge[] = [
      { id: 'hub-director->billing-specialist', source: 'hub-director', target: 'billing-specialist' },
      { id: 'hub-director->inventory-specialist', source: 'hub-director', target: 'inventory-specialist' },
      { id: 'hub-director->shipping-specialist', source: 'hub-director', target: 'shipping-specialist' },
      { id: 'hub-director->compliance-checker', source: 'hub-director', target: 'compliance-checker' },
      { id: 'billing-specialist~>compliance-checker', source: 'billing-specialist', target: 'compliance-checker', kind: 'feedback', trigger: 'implementation_ready', maxRetries: 4 },
      { id: 'compliance-checker~>billing-specialist', source: 'compliance-checker', target: 'billing-specialist', kind: 'feedback', trigger: 'test_fail', maxRetries: 4 },
    ];

    const snap = makeSnapshot([manager, billing, inventory, shipping, auditor], edges);

    // Normal pass
    const normal = simulatePromptRouting('Reconcile invoice ledger and refund webhook', snap);
    assert.equal(normal.steps[0].agentId, 'hub-director', 'Must enter at root orchestrator');
    const billingIdx = normal.steps.findIndex((s) => s.agentId === 'billing-specialist');
    const auditorIdx = normal.steps.findIndex((s) => s.agentId === 'compliance-checker');
    assert.ok(billingIdx > 0, 'Matched billing worker must execute');
    assert.ok(auditorIdx > billingIdx, 'Auditor must execute AFTER matched worker');
    assert.ok(!normal.steps.some((s) => s.agentId === 'shipping-specialist'), 'Unrelated worker must not be activated');

    // Simulated failure (1x)
    const failSim = simulatePromptRouting('Reconcile invoice ledger and refund webhook', snap, { simulateTestFailure: true });
    assert.equal(failSim.simulatedFailure, true);
    const readyIdx = failSim.steps.findIndex((s) => s.agentId === 'billing-specialist' && s.condition === 'implementation_ready');
    const failIdx = failSim.steps.findIndex((s) => s.agentId === 'compliance-checker' && s.isRetryStep && s.condition?.includes('max 4×'));
    const fixIdx = failSim.steps.findIndex((s) => s.agentId === 'billing-specialist' && s.condition === 'retry 1 fix');
    const passIdx = failSim.steps.findIndex((s) => s.agentId === 'compliance-checker' && s.isPassStep);
    assert.ok(readyIdx >= 0 && failIdx > readyIdx && fixIdx > failIdx && passIdx > fixIdx, 'Causal order: implementation_ready -> test_fail (max 4×) -> retry 1 fix -> retry 1 passed ✓');
  });

  it('2. Multi-Department Hierarchy (2 sibling departments + peer bridge + top-level Auditor): isolates single-dept prompts, fans out on cross-dept prompts, traverses peer bridge once, and escalates top-level QA failures through orchestrator', () => {
    const vp = makeAgent({
      id: 'vp-operations',
      name: 'VP Operations',
      role: 'orchestrator',
      delegatesTo: ['alpha-lead', 'beta-lead', 'release-gatekeeper'],
      rawContent: '---\nname: VP Operations\nrole: orchestrator\n---\nOversees Alpha and Beta divisions.',
    });
    const alphaLead = makeAgent({
      id: 'alpha-lead',
      name: 'Alpha Lead',
      role: 'orchestrator',
      supervisedBy: 'vp-operations',
      delegatesTo: ['alpha-artisan'],
      rawContent: '---\nname: Alpha Lead\nrole: orchestrator\n---\nLeads Alpha division.',
    });
    const alphaWorker = makeAgent({
      id: 'alpha-artisan',
      name: 'Alpha Artisan',
      role: 'worker',
      supervisedBy: 'alpha-lead',
      collaboratesWith: ['beta-artisan'],
      rawContent: '---\nname: Alpha Artisan\nrole: worker\n---\nSpecializes in telemetry ingestion pipelines and parquet compaction.',
    });
    const betaLead = makeAgent({
      id: 'beta-lead',
      name: 'Beta Lead',
      role: 'orchestrator',
      supervisedBy: 'vp-operations',
      delegatesTo: ['beta-artisan'],
      rawContent: '---\nname: Beta Lead\nrole: orchestrator\n---\nLeads Beta division.',
    });
    const betaWorker = makeAgent({
      id: 'beta-artisan',
      name: 'Beta Artisan',
      role: 'worker',
      supervisedBy: 'beta-lead',
      collaboratesWith: ['alpha-artisan'],
      rawContent: '---\nname: Beta Artisan\nrole: worker\n---\nSpecializes in forecasting dashboards and anomaly alerts.',
    });
    const releaseAuditor = makeAgent({
      id: 'release-gatekeeper',
      name: 'Release Gatekeeper',
      role: 'auditor',
      supervisedBy: 'vp-operations',
      rawContent: '---\nname: Release Gatekeeper\nrole: auditor\n---\nCross-division release verification gate.',
      // Escalates failures back to vp-operations (orchestrator escalation target!)
      feedbackLoops: [{ target: 'vp-operations', trigger: 'test_fail', action: 'route_fix_and_reverify', maxRetries: 2 }],
    });

    const edges: AgentEdge[] = [
      { id: 'vp-operations->alpha-lead', source: 'vp-operations', target: 'alpha-lead' },
      { id: 'vp-operations->beta-lead', source: 'vp-operations', target: 'beta-lead' },
      { id: 'vp-operations->release-gatekeeper', source: 'vp-operations', target: 'release-gatekeeper' },
      { id: 'alpha-lead->alpha-artisan', source: 'alpha-lead', target: 'alpha-artisan' },
      { id: 'beta-lead->beta-artisan', source: 'beta-lead', target: 'beta-artisan' },
      { id: 'alpha-artisan<->beta-artisan', source: 'alpha-artisan', target: 'beta-artisan', kind: 'coworker' },
      { id: 'release-gatekeeper~>vp-operations', source: 'release-gatekeeper', target: 'vp-operations', kind: 'feedback', trigger: 'test_fail', maxRetries: 2 },
    ];

    const snap = makeSnapshot([vp, alphaLead, alphaWorker, betaLead, betaWorker, releaseAuditor], edges);

    // 2a. Single-department prompt isolates Alpha only (does NOT wake Beta)
    const singleDept = simulatePromptRouting('Optimize telemetry ingestion and parquet compaction', snap);
    assert.equal(singleDept.steps[0].agentId, 'vp-operations');
    assert.ok(singleDept.steps.some((s) => s.agentId === 'alpha-lead'));
    assert.ok(singleDept.steps.some((s) => s.agentId === 'alpha-artisan'));
    assert.ok(!singleDept.steps.some((s) => s.agentId === 'beta-lead'), 'Single-dept prompt must isolate Alpha from Beta');
    assert.ok(!singleDept.steps.some((s) => s.agentId === 'beta-artisan'));
    // Release auditor runs AFTER Alpha rolls back up
    const alphaIdx = singleDept.steps.findIndex((s) => s.agentId === 'alpha-artisan');
    const relIdx = singleDept.steps.findIndex((s) => s.agentId === 'release-gatekeeper');
    assert.ok(relIdx > alphaIdx, 'Top-level release auditor must run after department worker rolls up');

    // 2b. Cross-department prompt fans out to BOTH Alpha and Beta, traverses peer bridge ONCE
    const crossDept = simulatePromptRouting('Connect telemetry ingestion with forecasting dashboards and anomaly alerts', snap);
    assert.ok(crossDept.steps.some((s) => s.agentId === 'alpha-artisan'));
    assert.ok(crossDept.steps.some((s) => s.agentId === 'beta-artisan'));
    const peerSyncSteps = crossDept.steps.filter((s) => s.edgeKind === 'coworker');
    assert.equal(peerSyncSteps.length, 1, 'Horizontal peer bridge must be traversed exactly once');

    // 2c. Top-level auditor failure escalates back through vp-operations orchestrator -> active worker -> auditor pass
    const crossFail = simulatePromptRouting('Connect telemetry ingestion with forecasting dashboards', snap, { simulateTestFailure: true });
    const failStepIdx = crossFail.steps.findIndex((s) => s.agentId === 'release-gatekeeper' && s.isRetryStep);
    const escOrchIdx = crossFail.steps.findIndex((s, i) => i > failStepIdx && s.agentId === 'vp-operations' && s.isRetryStep);
    const workerFixIdx = crossFail.steps.findIndex((s, i) => i > escOrchIdx && s.role === 'worker' && s.condition === 'retry 1 fix');
    const passStepIdx = crossFail.steps.findIndex((s, i) => i > workerFixIdx && s.agentId === 'release-gatekeeper' && s.isPassStep);
    assert.ok(failStepIdx > 0 && escOrchIdx > failStepIdx && workerFixIdx > escOrchIdx && passStepIdx > workerFixIdx, 'Orchestrator escalation path must route Auditor -> Orchestrator -> Worker -> Auditor ✓');
  });

  it('3. Linear Pipeline / Chain (Worker A -> Worker B -> Auditor): respects directed handoff order from start to finish', () => {
    const workerA = makeAgent({
      id: 'stage-extract',
      name: 'Stage Extract',
      role: 'worker',
      delegatesTo: ['stage-transform'],
      rawContent: '---\nname: Stage Extract\nrole: worker\n---\nExtracts raw CSV records from SFTP.',
    });
    const workerB = makeAgent({
      id: 'stage-transform',
      name: 'Stage Transform',
      role: 'worker',
      supervisedBy: 'stage-extract',
      rawContent: '---\nname: Stage Transform\nrole: worker\n---\nNormalizes extracted records into warehouse tables.',
      feedbackLoops: [{ target: 'stage-verify', trigger: 'implementation_ready', maxRetries: 3 }],
    });
    const auditor = makeAgent({
      id: 'stage-verify',
      name: 'Stage Verify',
      role: 'auditor',
      supervisedBy: 'stage-transform',
      rawContent: '---\nname: Stage Verify\nrole: auditor\n---\nValidates row counts and checksums.',
      feedbackLoops: [{ target: 'stage-transform', trigger: 'test_fail', maxRetries: 3 }],
    });

    const edges: AgentEdge[] = [
      { id: 'stage-extract->stage-transform', source: 'stage-extract', target: 'stage-transform' },
      { id: 'stage-transform~>stage-verify', source: 'stage-transform', target: 'stage-verify', kind: 'feedback', trigger: 'implementation_ready', maxRetries: 3 },
      { id: 'stage-verify~>stage-transform', source: 'stage-verify', target: 'stage-transform', kind: 'feedback', trigger: 'test_fail', maxRetries: 3 },
    ];

    const snap = makeSnapshot([workerA, workerB, auditor], edges);
    const sim = simulatePromptRouting('Extract raw CSV records and normalize warehouse tables', snap);

    const idxA = sim.steps.findIndex((s) => s.agentId === 'stage-extract');
    const idxB = sim.steps.findIndex((s) => s.agentId === 'stage-transform');
    const idxAud = sim.steps.findIndex((s) => s.agentId === 'stage-verify');
    assert.equal(idxA, 0, 'Pipeline must start at Stage Extract');
    assert.ok(idxB > idxA, 'Stage Transform must follow Stage Extract');
    assert.ok(idxAud > idxB, 'Stage Verify auditor must run after Stage Transform');
  });

  it('4. Auditor-Less Team (Manager -> 2 Workers, zero Auditors): executes cleanly without crashing when Simulate Test Failure (1x) is toggled on', () => {
    const manager = makeAgent({
      id: 'studio-lead',
      name: 'Studio Lead',
      role: 'orchestrator',
      delegatesTo: ['copy-writer', 'video-editor'],
      rawContent: '---\nname: Studio Lead\nrole: orchestrator\n---\nCoordinates creative deliverables.',
    });
    const writer = makeAgent({
      id: 'copy-writer',
      name: 'Copy Writer',
      role: 'worker',
      supervisedBy: 'studio-lead',
      rawContent: '---\nname: Copy Writer\nrole: worker\n---\nDrafts campaign headlines and email sequences.',
    });
    const editor = makeAgent({
      id: 'video-editor',
      name: 'Video Editor',
      role: 'worker',
      supervisedBy: 'studio-lead',
      rawContent: '---\nname: Video Editor\nrole: worker\n---\nCuts launch trailers and motion graphics.',
    });

    const edges: AgentEdge[] = [
      { id: 'studio-lead->copy-writer', source: 'studio-lead', target: 'copy-writer' },
      { id: 'studio-lead->video-editor', source: 'studio-lead', target: 'video-editor' },
    ];

    const snap = makeSnapshot([manager, writer, editor], edges);
    const sim = simulatePromptRouting('Draft campaign headlines and email sequences', snap, { simulateTestFailure: true });

    assert.equal(sim.steps[0].agentId, 'studio-lead');
    assert.ok(sim.steps.some((s) => s.agentId === 'copy-writer'));
    assert.equal(sim.infoNote, 'No AUDITOR in active path — QA failure loop skipped');
    assert.ok(!sim.steps.some((s) => s.isRetryStep));
  });

  it('5. Single-Agent Workspace (1 standalone Worker): executes that single node directly', () => {
    const solo = makeAgent({
      id: 'solo-builder',
      name: 'Solo Builder',
      role: 'worker',
      rawContent: '---\nname: Solo Builder\nrole: worker\n---\nHandles everything end-to-end.',
    });

    const snap = makeSnapshot([solo], []);
    const sim = simulatePromptRouting('Refactor configuration parser', snap);

    assert.equal(sim.steps.length, 1);
    assert.equal(sim.steps[0].agentId, 'solo-builder');
    assert.equal(sim.steps[0].role, 'worker');
  });

  it('6. Batch Squad Workers Before Squad QA & Parent Roll-Up: both Backend + Frontend emit implementation_ready prior to Squad QA, and Squad QA verifies before Department QA', () => {
    const deptMgr = makeAgent({
      id: 'dept-manager',
      name: 'Department Manager',
      role: 'orchestrator',
      delegatesTo: ['web-squad-lead', 'dept-qa'],
      rawContent: '---\nname: Department Manager\nrole: orchestrator\n---\nOversees engineering squads.',
    });
    const squadLead = makeAgent({
      id: 'web-squad-lead',
      name: 'Web Squad Lead',
      role: 'orchestrator',
      supervisedBy: 'dept-manager',
      delegatesTo: ['web-backend', 'web-frontend', 'web-qa'],
      rawContent: '---\nname: Web Squad Lead\nrole: orchestrator\n---\nCoordinates web backend, frontend, and squad QA.',
    });
    const backend = makeAgent({
      id: 'web-backend',
      name: 'Web Backend',
      role: 'worker',
      supervisedBy: 'web-squad-lead',
      collaboratesWith: ['web-frontend'],
      feedbackLoops: [{ target: 'web-qa', trigger: 'implementation_ready', action: 'verify', maxRetries: 3 }],
      rawContent: '---\nname: Web Backend\nrole: worker\n---\nBuilds REST API endpoints, auth middleware, and Postgres queries.',
    });
    const frontend = makeAgent({
      id: 'web-frontend',
      name: 'Web Frontend',
      role: 'worker',
      supervisedBy: 'web-squad-lead',
      collaboratesWith: ['web-backend'],
      feedbackLoops: [{ target: 'web-qa', trigger: 'implementation_ready', action: 'verify', maxRetries: 3 }],
      rawContent: '---\nname: Web Frontend\nrole: worker\n---\nBuilds React components, dashboard state, and REST API client hooks.',
    });
    const squadQa = makeAgent({
      id: 'web-qa',
      name: 'Squad QA',
      role: 'auditor',
      supervisedBy: 'web-squad-lead',
      feedbackLoops: [
        { target: 'web-backend', trigger: 'test_fail', action: 'revise_and_resubmit', maxRetries: 3 },
        { target: 'web-frontend', trigger: 'test_fail', action: 'revise_and_resubmit', maxRetries: 3 },
      ],
      rawContent: '---\nname: Squad QA\nrole: auditor\n---\nVerifies web squad end-to-end integration tests.',
    });
    const deptQa = makeAgent({
      id: 'dept-qa',
      name: 'Department QA',
      role: 'auditor',
      supervisedBy: 'dept-manager',
      rawContent: '---\nname: Department QA\nrole: auditor\n---\nRelease-level department QA gate.',
    });

    const edges: AgentEdge[] = [
      { id: 'dept-manager->web-squad-lead', source: 'dept-manager', target: 'web-squad-lead' },
      { id: 'dept-manager->dept-qa', source: 'dept-manager', target: 'dept-qa' },
      { id: 'web-squad-lead->web-backend', source: 'web-squad-lead', target: 'web-backend' },
      { id: 'web-squad-lead->web-frontend', source: 'web-squad-lead', target: 'web-frontend' },
      { id: 'web-squad-lead->web-qa', source: 'web-squad-lead', target: 'web-qa' },
      { id: 'web-backend<->web-frontend', source: 'web-backend', target: 'web-frontend', kind: 'coworker' },
      { id: 'web-backend~>web-qa', source: 'web-backend', target: 'web-qa', kind: 'feedback', trigger: 'implementation_ready', maxRetries: 3 },
      { id: 'web-frontend~>web-qa', source: 'web-frontend', target: 'web-qa', kind: 'feedback', trigger: 'implementation_ready', maxRetries: 3 },
      { id: 'web-qa~>web-backend', source: 'web-qa', target: 'web-backend', kind: 'feedback', trigger: 'test_fail', maxRetries: 3 },
      { id: 'web-qa~>web-frontend', source: 'web-qa', target: 'web-frontend', kind: 'feedback', trigger: 'test_fail', maxRetries: 3 },
    ];

    const snap = makeSnapshot([deptMgr, squadLead, backend, frontend, squadQa, deptQa], edges);
    const sim = simulatePromptRouting('Build REST API endpoints and React components for user profile', snap);

    const backendReadyIdx = sim.steps.findIndex((s) => s.agentId === 'web-backend' && s.condition === 'implementation_ready');
    const frontendReadyIdx = sim.steps.findIndex((s) => s.agentId === 'web-frontend' && s.condition === 'implementation_ready');
    const peerSyncIdx = sim.steps.findIndex((s) => s.edgeKind === 'coworker' && s.condition === 'peer sync');
    const squadQaIdx = sim.steps.findIndex((s) => s.agentId === 'web-qa');
    const deptQaIdx = sim.steps.findIndex((s) => s.agentId === 'dept-qa');

    assert.ok(backendReadyIdx >= 0, 'Backend must emit implementation_ready');
    assert.ok(frontendReadyIdx >= 0, 'Frontend must emit implementation_ready');
    assert.ok(peerSyncIdx >= 0, 'Peer sync bridge must run once');
    assert.ok(squadQaIdx >= 0, 'Squad QA must run');
    assert.ok(deptQaIdx >= 0, 'Department QA must run');
    assert.ok(peerSyncIdx < squadQaIdx, 'Peer sync must run before Squad QA');
    assert.ok(backendReadyIdx < squadQaIdx, 'Backend implementation_ready must occur before Squad QA');
    assert.ok(frontendReadyIdx < squadQaIdx, 'Frontend implementation_ready must occur before Squad QA');
    assert.ok(squadQaIdx < deptQaIdx, 'Squad QA must verify before rolling up to Department QA');
  });

  it('7. Causal Design -> Build Ordering & Primary Worker Failure Routing: UI/UX Designer runs before Frontend/Backend, and Simulate Test Failure (1x) routes to primary worker and re-verifies at Squad QA', () => {
    const deptMgr = makeAgent({
      id: 'product-mgr',
      name: 'Product Manager',
      role: 'orchestrator',
      delegatesTo: ['app-squad', 'release-qa'],
      rawContent: '---\nname: Product Manager\nrole: orchestrator\n---\nManages product squads.',
    });
    const squad = makeAgent({
      id: 'app-squad',
      name: 'App Squad Lead',
      role: 'orchestrator',
      supervisedBy: 'product-mgr',
      delegatesTo: ['ui-ux-designer', 'frontend-dev', 'backend-dev', 'squad-qa'],
      rawContent: '---\nname: App Squad Lead\nrole: orchestrator\n---\nLeads design and implementation.',
    });
    const designer = makeAgent({
      id: 'ui-ux-designer',
      name: 'UI/UX Designer',
      role: 'worker',
      supervisedBy: 'app-squad',
      rawContent: '---\nname: UI/UX Designer\nrole: worker\n---\nCreates UI screen layouts, wireframes, and checkout modal designs.',
    });
    const frontend = makeAgent({
      id: 'frontend-dev',
      name: 'Frontend Developer',
      role: 'worker',
      supervisedBy: 'app-squad',
      rawContent: '---\nname: Frontend Developer\nrole: worker\n---\nImplements interactive checkout screen UI components, forms, and checkout modal state.',
    });
    const backend = makeAgent({
      id: 'backend-dev',
      name: 'Backend Developer',
      role: 'worker',
      supervisedBy: 'app-squad',
      rawContent: '---\nname: Backend Developer\nrole: worker\n---\nManages database migrations and background cron billing jobs.',
    });
    const squadQa = makeAgent({
      id: 'squad-qa',
      name: 'Squad QA',
      role: 'auditor',
      supervisedBy: 'app-squad',
      feedbackLoops: [
        { target: 'ui-ux-designer', trigger: 'test_fail', action: 'revise_and_resubmit', maxRetries: 3 },
        { target: 'frontend-dev', trigger: 'test_fail', action: 'revise_and_resubmit', maxRetries: 3 },
        { target: 'backend-dev', trigger: 'test_fail', action: 'revise_and_resubmit', maxRetries: 3 },
      ],
      rawContent: '---\nname: Squad QA\nrole: auditor\n---\nRuns UI and integration verification tests.',
    });
    const releaseQa = makeAgent({
      id: 'release-qa',
      name: 'Department QA',
      role: 'auditor',
      supervisedBy: 'product-mgr',
      rawContent: '---\nname: Department QA\nrole: auditor\n---\nFinal release sign-off.',
    });

    const edges: AgentEdge[] = [
      { id: 'product-mgr->app-squad', source: 'product-mgr', target: 'app-squad' },
      { id: 'product-mgr->release-qa', source: 'product-mgr', target: 'release-qa' },
      { id: 'app-squad->ui-ux-designer', source: 'app-squad', target: 'ui-ux-designer' },
      { id: 'app-squad->frontend-dev', source: 'app-squad', target: 'frontend-dev' },
      { id: 'app-squad->backend-dev', source: 'app-squad', target: 'backend-dev' },
      { id: 'app-squad->squad-qa', source: 'app-squad', target: 'squad-qa' },
      { id: 'squad-qa~>ui-ux-designer', source: 'squad-qa', target: 'ui-ux-designer', kind: 'feedback', trigger: 'test_fail', maxRetries: 3 },
      { id: 'squad-qa~>frontend-dev', source: 'squad-qa', target: 'frontend-dev', kind: 'feedback', trigger: 'test_fail', maxRetries: 3 },
      { id: 'squad-qa~>backend-dev', source: 'squad-qa', target: 'backend-dev', kind: 'feedback', trigger: 'test_fail', maxRetries: 3 },
    ];

    const snap = makeSnapshot([deptMgr, squad, designer, frontend, backend, squadQa, releaseQa], edges);
    // Prompt strongly targets interactive checkout screen UI components & modal (Frontend highest score, Designer >= 0.65, Backend weak/absent)
    const sim = simulatePromptRouting(
      'Design and implement interactive checkout screen UI components, forms, and checkout modal state',
      snap,
      { simulateTestFailure: true }
    );

    const designerExecIdx = sim.steps.findIndex((s) => s.agentId === 'ui-ux-designer' && !s.condition);
    const frontendExecIdx = sim.steps.findIndex((s) => s.agentId === 'frontend-dev' && !s.condition);
    const backendActive = sim.steps.some((s) => s.agentId === 'backend-dev');

    assert.ok(designerExecIdx >= 0, 'UI/UX Designer should execute');
    assert.ok(frontendExecIdx >= 0, 'Frontend Developer should execute');
    assert.ok(designerExecIdx < frontendExecIdx, 'UI/UX Designer must execute BEFORE Frontend Developer on UI/screen prompts');
    assert.equal(backendActive, false, 'Weak/unrelated Backend worker (< 0.65 threshold) should not bleed into UI screen task');

    // Verify Simulate Test Failure (1x) routes to the highest-scoring primary worker (frontend-dev) and re-verifies at Squad QA before Department QA
    const failIdx = sim.steps.findIndex((s) => s.agentId === 'squad-qa' && s.isRetryStep && /test_fail.*max 3/.test(s.condition || ''));
    const fixIdx = sim.steps.findIndex((s) => s.agentId === 'frontend-dev' && s.condition === 'retry 1 fix');
    const passIdx = sim.steps.findIndex((s) => s.agentId === 'squad-qa' && s.isPassStep && /retry 1 passed/.test(s.condition || ''));
    const deptQaIdx = sim.steps.findIndex((s) => s.agentId === 'release-qa');

    assert.ok(failIdx > frontendExecIdx, 'Squad QA failure must occur after workers finish');
    assert.ok(fixIdx > failIdx, 'Primary worker (frontend-dev) must receive retry 1 fix');
    assert.ok(passIdx > fixIdx, 'Squad QA must re-verify retry 1 passed');
    assert.ok(deptQaIdx > passIdx, 'Department QA must run only after Squad QA passes');
  });

  it('8. Strict Query-Token Coverage: single-platform prompt 100% covered by one branch never fans out to a sibling branch echoing shared terms', () => {
    const devMgr = makeAgent({
      id: 'dev-manager',
      name: 'Development Manager',
      role: 'orchestrator',
      delegatesTo: ['web-lead', 'mobile-lead', 'dept-qa'],
      rawContent: '---\nname: Development Manager\nrole: orchestrator\n---\nCoordinates web and mobile squads.',
    });
    const webLead = makeAgent({
      id: 'web-lead',
      name: 'Web Squad Lead',
      role: 'orchestrator',
      supervisedBy: 'dev-manager',
      delegatesTo: ['web-backend', 'web-qa'],
      rawContent: '---\nname: Web Squad Lead\nrole: orchestrator\n---\nLeads web REST API services.',
    });
    const webBackend = makeAgent({
      id: 'web-backend',
      name: 'Web Backend Developer',
      role: 'worker',
      supervisedBy: 'web-lead',
      collaboratesWith: ['mobile-backend'],
      rawContent:
        '---\nname: Web Backend Developer\nrole: worker\n---\nBuilds web REST API endpoints, rate limiting middleware, and JWT refresh token rotation.',
    });
    const webQa = makeAgent({
      id: 'web-qa',
      name: 'Web QA Tester',
      role: 'auditor',
      supervisedBy: 'web-lead',
      rawContent: '---\nname: Web QA Tester\nrole: auditor\n---\nTests web REST API endpoints.',
    });
    const mobileLead = makeAgent({
      id: 'mobile-lead',
      name: 'Mobile Squad Lead',
      role: 'orchestrator',
      supervisedBy: 'dev-manager',
      delegatesTo: ['mobile-backend', 'mobile-qa'],
      rawContent: '---\nname: Mobile Squad Lead\nrole: orchestrator\n---\nLeads mobile Flutter and API clients.',
    });
    const mobileBackend = makeAgent({
      id: 'mobile-backend',
      name: 'Mobile Backend Developer',
      role: 'worker',
      supervisedBy: 'mobile-lead',
      collaboratesWith: ['web-backend'],
      rawContent:
        '---\nname: Mobile Backend Developer\nrole: worker\n---\nMaintains mobile Flutter REST API client, JWT auth tokens, and offline sync.',
    });
    const mobileQa = makeAgent({
      id: 'mobile-qa',
      name: 'Mobile QA Tester',
      role: 'auditor',
      supervisedBy: 'mobile-lead',
      rawContent: '---\nname: Mobile QA Tester\nrole: auditor\n---\nTests mobile Flutter apps.',
    });
    const deptQa = makeAgent({
      id: 'dept-qa',
      name: 'Department QA',
      role: 'auditor',
      supervisedBy: 'dev-manager',
      rawContent: '---\nname: Department QA\nrole: auditor\n---\nFinal release QA.',
    });

    const edges: AgentEdge[] = [
      { id: 'dev-manager->web-lead', source: 'dev-manager', target: 'web-lead' },
      { id: 'dev-manager->mobile-lead', source: 'dev-manager', target: 'mobile-lead' },
      { id: 'dev-manager->dept-qa', source: 'dev-manager', target: 'dept-qa' },
      { id: 'web-lead->web-backend', source: 'web-lead', target: 'web-backend' },
      { id: 'web-lead->web-qa', source: 'web-lead', target: 'web-qa' },
      { id: 'mobile-lead->mobile-backend', source: 'mobile-lead', target: 'mobile-backend' },
      { id: 'mobile-lead->mobile-qa', source: 'mobile-lead', target: 'mobile-qa' },
      { id: 'web-backend<->mobile-backend', source: 'web-backend', target: 'mobile-backend', kind: 'coworker' },
    ];

    const snap = makeSnapshot(
      [devMgr, webLead, webBackend, webQa, mobileLead, mobileBackend, mobileQa, deptQa],
      edges
    );
    const sim = simulatePromptRouting(
      'Add rate limiting and JWT refresh token rotation to the web REST API',
      snap
    );

    assert.ok(sim.steps.some((s) => s.agentId === 'web-lead'), 'Web branch should execute');
    assert.ok(sim.steps.some((s) => s.agentId === 'web-backend'), 'Web Backend should execute');
    assert.ok(sim.steps.some((s) => s.agentId === 'web-qa'), 'Web QA should verify');
    assert.equal(
      sim.steps.some((s) => s.agentId === 'mobile-lead' || s.agentId === 'mobile-backend' || s.agentId === 'mobile-qa'),
      false,
      'Mobile sibling branch must NOT activate when Web branch covers 100% of matched query tokens'
    );
  });

  it('9. Cross-Branch Peer Sync Before Squad QA: on a multi-branch prompt, horizontal peer sync appears strictly before any AUDITOR verification step', () => {
    const devMgr = makeAgent({
      id: 'dev-manager',
      name: 'Development Manager',
      role: 'orchestrator',
      delegatesTo: ['web-lead', 'mobile-lead', 'dept-qa'],
      rawContent: '---\nname: Development Manager\nrole: orchestrator\n---\nCoordinates web and mobile squads.',
    });
    const webLead = makeAgent({
      id: 'web-lead',
      name: 'Web Squad Lead',
      role: 'orchestrator',
      supervisedBy: 'dev-manager',
      delegatesTo: ['web-backend', 'web-qa'],
      rawContent: '---\nname: Web Squad Lead\nrole: orchestrator\n---\nLeads web dashboard and REST API.',
    });
    const webBackend = makeAgent({
      id: 'web-backend',
      name: 'Web Backend Developer',
      role: 'worker',
      supervisedBy: 'web-lead',
      collaboratesWith: ['mobile-backend'],
      rawContent: '---\nname: Web Backend Developer\nrole: worker\n---\nBuilds web dashboard GraphQL endpoints.',
    });
    const webQa = makeAgent({
      id: 'web-qa',
      name: 'Web QA Tester',
      role: 'auditor',
      supervisedBy: 'web-lead',
      rawContent: '---\nname: Web QA Tester\nrole: auditor\n---\nVerifies web squad.',
    });
    const mobileLead = makeAgent({
      id: 'mobile-lead',
      name: 'Mobile Squad Lead',
      role: 'orchestrator',
      supervisedBy: 'dev-manager',
      delegatesTo: ['mobile-backend', 'mobile-qa'],
      rawContent: '---\nname: Mobile Squad Lead\nrole: orchestrator\n---\nLeads mobile Flutter sync.',
    });
    const mobileBackend = makeAgent({
      id: 'mobile-backend',
      name: 'Mobile Backend Developer',
      role: 'worker',
      supervisedBy: 'mobile-lead',
      collaboratesWith: ['web-backend'],
      rawContent: '---\nname: Mobile Backend Developer\nrole: worker\n---\nBuilds Flutter push notifications and mobile offline sync.',
    });
    const mobileQa = makeAgent({
      id: 'mobile-qa',
      name: 'Mobile QA Tester',
      role: 'auditor',
      supervisedBy: 'mobile-lead',
      rawContent: '---\nname: Mobile QA Tester\nrole: auditor\n---\nVerifies mobile squad.',
    });
    const deptQa = makeAgent({
      id: 'dept-qa',
      name: 'Department QA',
      role: 'auditor',
      supervisedBy: 'dev-manager',
      rawContent: '---\nname: Department QA\nrole: auditor\n---\nFinal release QA.',
    });

    const edges: AgentEdge[] = [
      { id: 'dev-manager->web-lead', source: 'dev-manager', target: 'web-lead' },
      { id: 'dev-manager->mobile-lead', source: 'dev-manager', target: 'mobile-lead' },
      { id: 'dev-manager->dept-qa', source: 'dev-manager', target: 'dept-qa' },
      { id: 'web-lead->web-backend', source: 'web-lead', target: 'web-backend' },
      { id: 'web-lead->web-qa', source: 'web-lead', target: 'web-qa' },
      { id: 'mobile-lead->mobile-backend', source: 'mobile-lead', target: 'mobile-backend' },
      { id: 'mobile-lead->mobile-qa', source: 'mobile-lead', target: 'mobile-qa' },
      { id: 'web-backend<->mobile-backend', source: 'web-backend', target: 'mobile-backend', kind: 'coworker' },
    ];

    const snap = makeSnapshot(
      [devMgr, webLead, webBackend, webQa, mobileLead, mobileBackend, mobileQa, deptQa],
      edges
    );
    const sim = simulatePromptRouting(
      'Sync web dashboard GraphQL endpoints with Flutter push notifications and mobile offline sync',
      snap
    );

    const peerSyncSteps = sim.steps
      .map((s, idx) => ({ s, idx }))
      .filter((x) => x.s.edgeKind === 'coworker' && x.s.condition === 'peer sync');
    const firstAuditorIdx = sim.steps.findIndex((s) => s.role === 'auditor');
    const webQaIdx = sim.steps.findIndex((s) => s.agentId === 'web-qa');
    const mobileQaIdx = sim.steps.findIndex((s) => s.agentId === 'mobile-qa');
    const deptQaIdx = sim.steps.findIndex((s) => s.agentId === 'dept-qa');

    assert.equal(peerSyncSteps.length, 1, 'Cross-branch peer bridge should traverse exactly once');
    assert.ok(firstAuditorIdx > 0, 'Auditors must run after workers');
    assert.ok(
      peerSyncSteps[0].idx < firstAuditorIdx,
      'Cross-branch (peer sync) must appear strictly BEFORE any AUDITOR verification step'
    );
    assert.ok(webQaIdx > peerSyncSteps[0].idx && webQaIdx < deptQaIdx, 'Web Squad QA must verify after peer sync and before Department QA');
    assert.ok(mobileQaIdx > peerSyncSteps[0].idx && mobileQaIdx < deptQaIdx, 'Mobile Squad QA must verify after peer sync and before Department QA');
  });
});
