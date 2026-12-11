import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { AgentNode } from '../src/types';
import {
  compileWorkspaceRules,
  syncWorkspaceRules,
  USER_CUSTOM_RULES_MARKER,
} from '../src/parser/rulesGenerator';
import { applyStarterTemplate } from '../src/parser/starterTemplates';

function makeAgent(overrides: Partial<AgentNode> & { id: string }): AgentNode {
  return {
    name: overrides.name ?? overrides.id,
    role: overrides.role ?? 'worker',
    model: overrides.model ?? 'gemini-4-hydrogen',
    relativePath: `.antigravity/agents/${overrides.id}.md`,
    absolutePath: `/tmp/${overrides.id}.md`,
    supervisedBy: overrides.supervisedBy ?? null,
    delegatesTo: overrides.delegatesTo ?? [],
    skills: [],
    missingSkillsCount: 0,
    mcpServers: overrides.mcpServers ?? [],
    subagentCount: 0,
    rawContent: '',
    ...overrides,
  };
}

describe('Dynamic Topology-Aware rules.md Generator', () => {
  it('renders Core Hygiene and Handoff/QA rules for cloud-only topologies without conditional blocks', () => {
    const cloudAgents = [
      makeAgent({ id: 'lead-orchestrator', role: 'orchestrator', model: 'gemini-4-hydrogen' }),
      makeAgent({ id: 'api-worker', role: 'worker', model: 'gemini-3.8-flash', mcpServers: ['github'] }),
      makeAgent({ id: 'qa-auditor', role: 'auditor', model: 'gemini-4-hydrogen' }),
    ];

    const output = compileWorkspaceRules({
      agents: cloudAgents,
    });

    // Always-included blocks
    assert.match(output, /Max 2 Full Reads per File/);
    assert.match(output, /200 lines/);
    assert.match(output, /Trust Upstream Context Packets/);
    assert.match(output, /Batch Edits per File/);
    assert.match(output, /file_path:line_number/);
    assert.match(output, /max 2 retry cycles/);
    assert.match(output, /\.antigravity\/live-trace\.jsonl/);
    assert.match(output, /## Agent Model & Thinking Routing/);

    // Conditional blocks MUST NOT be present for cloud-only without serena/browser MCPs
    assert.doesNotMatch(output, /## Symbol-First Code Exploration/);
    assert.doesNotMatch(output, /## Post-Batch Visual Verification/);
  });

  it('injects Symbol-First and Post-Batch Visual blocks for serena + chrome-devtools-mcp topologies', () => {
    const mcpAgents = [
      makeAgent({
        id: 'lead-orchestrator',
        role: 'orchestrator',
        model: 'gemini-4-hydrogen',
      }),
      makeAgent({
        id: 'backend-worker',
        role: 'worker',
        model: 'gemini-3.8-flash',
        mcpServers: ['serena'],
      }),
      makeAgent({
        id: 'ui-worker',
        role: 'worker',
        model: 'gemini-3.8-flash',
        mcpServers: ['chrome-devtools-mcp'],
      }),
    ];

    const output = compileWorkspaceRules({
      agents: mcpAgents,
    });

    assert.match(output, /## Symbol-First Code Exploration/);
    assert.match(output, /serena/);

    assert.match(output, /## Post-Batch Visual Verification/);
    assert.match(output, /chrome-devtools-mcp/);
  });

  it('injects Post-Batch Visual Verification for playwright MCP', () => {
    const agents = [
      makeAgent({
        id: 'e2e-worker',
        role: 'worker',
        model: 'gemini-3.8-flash',
        mcpServers: ['playwright'],
      }),
    ];

    const output = compileWorkspaceRules({
      agents,
    });

    assert.match(output, /## Post-Batch Visual Verification/);
    assert.doesNotMatch(output, /## Symbol-First Code Exploration/);
  });

  it('preserves user-authored content below <!-- USER-CUSTOM-RULES across regenerations', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ag-rules-gen-'));
    try {
      const rulesDir = path.join(tmp, '.antigravity');
      await fs.mkdir(rulesDir, { recursive: true });
      const rulesPath = path.join(rulesDir, 'rules.md');

      const customTail = [
        `${USER_CUSTOM_RULES_MARKER} -->`,
        '## Custom Project Security Rules',
        '- Never commit `.env` or API tokens.',
        '- Always run `npm run lint` before finishing.',
      ].join('\n');

      await fs.writeFile(rulesPath, `# Old Rules\n\n${customTail}\n`, 'utf8');

      // 1. Sync with serena MCP
      const symbolRes = await syncWorkspaceRules(tmp, {
        agents: [
          makeAgent({ id: 'repo-coder', model: 'gemini-3.8-flash', mcpServers: ['serena'] }),
        ],
      });
      assert.equal(symbolRes.changed, true);

      const afterSymbol = await fs.readFile(rulesPath, 'utf8');
      assert.match(afterSymbol, /## Symbol-First Code Exploration/);
      assert.ok(afterSymbol.includes('Never commit `.env` or API tokens.'));
      assert.ok(afterSymbol.includes('Always run `npm run lint` before finishing.'));

      // 2. Re-sync with identical state -> changed should be false
      const noopRes = await syncWorkspaceRules(tmp, {
        agents: [
          makeAgent({ id: 'repo-coder', model: 'gemini-3.8-flash', mcpServers: ['serena'] }),
        ],
      });
      assert.equal(noopRes.changed, false);

      // 3. Transition back to no-MCP -> Symbol block removed, custom rules still preserved
      const cloudRes = await syncWorkspaceRules(tmp, {
        agents: [makeAgent({ id: 'cloud-coder', model: 'gemini-4-hydrogen' })],
      });
      assert.equal(cloudRes.changed, true);

      const afterCloud = await fs.readFile(rulesPath, 'utf8');
      assert.doesNotMatch(afterCloud, /## Symbol-First Code Exploration/);
      assert.ok(afterCloud.includes('Never commit `.env` or API tokens.'));
      assert.ok(afterCloud.includes('Always run `npm run lint` before finishing.'));
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('compiles topology-aware rules.md automatically when applying starter templates', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ag-tpl-rules-'));
    try {
      await applyStarterTemplate(tmp, 'maker-checker');
      const rules = await fs.readFile(path.join(tmp, '.antigravity', 'rules.md'), 'utf8');
      assert.match(rules, /## Core Hygiene Rules/);
      assert.match(rules, /## Handoff & QA Rules/);
      assert.match(rules, /<!-- USER-CUSTOM-RULES/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
