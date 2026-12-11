import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { discoverAvailableModels } from '../src/ai/modelDiscovery';
import { AgentNode } from '../src/types';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `ag-studio-models-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  await Promise.all(tempDirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('Antigravity Model Discovery suite', () => {
  it('scans Antigravity LM API models, deduplicates with config & agent models, and attaches thinking effort levels', async () => {
    const home = await makeTempDir('home');
    const agDir = path.join(home, '.gemini', 'antigravity');
    await fs.mkdir(agDir, { recursive: true });
    await fs.writeFile(
      path.join(agDir, 'settings.json'),
      JSON.stringify({ customModels: ['custom-local-model'] }),
      'utf8'
    );

    const agentFixture: AgentNode = {
      id: 'worker-1',
      name: 'Worker 1',
      role: 'worker',
      model: 'claude-sonnet-5.5',
      relativePath: '.antigravity/agents/worker-1.md',
      absolutePath: '/ws/.antigravity/agents/worker-1.md',
      supervisedBy: null,
      delegatesTo: [],
      collaboratesWith: [],
      feedbackLoops: [],
      skills: [],
      mcpServers: [],
      rawContent: '',
      missingSkillsCount: 0,
      subagentCount: 0,
      isOrphan: false,
    };

    const models = await discoverAvailableModels({
      homeDir: home,
      agents: [agentFixture],
      selectChatModelsFn: async () => [
        { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', vendor: 'google', family: 'gemini-4' },
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon', vendor: 'google', family: 'gemini-4' },
        { id: 'claude-opus-5.5', name: 'Claude Opus 5.5', vendor: 'anthropic', family: 'claude' },
      ],
    });

    assert.equal(models[0].id, 'auto', 'Auto must be first');
    const hydrogen = models.find((m) => m.id === 'gemini-4-hydrogen');
    assert.ok(hydrogen);
    assert.equal(hydrogen.source, 'ide-lm');
    assert.equal(hydrogen.vendor, 'gemini');
    assert.equal(hydrogen.supportsThinking, true);
    assert.deepEqual(hydrogen.thinkingLevels, ['auto', 'low', 'medium', 'high', 'xhigh']);

    const opus = models.find((m) => m.id === 'claude-opus-5.5');
    assert.ok(opus);
    assert.equal(opus.vendor, 'anthropic');
    assert.equal(opus.source, 'ide-lm');

    assert.ok(models.some((m) => m.id === 'custom-local-model' && m.source === 'config'));
    assert.ok(models.some((m) => m.id === 'claude-sonnet-5.5' && m.source === 'config'));
  });

  it('falls back cleanly to baseline Antigravity presets when IDE LM API returns empty', async () => {
    const home = await makeTempDir('empty-home');
    const models = await discoverAvailableModels({
      homeDir: home,
      selectChatModelsFn: async () => [],
    });

    assert.equal(models[0].id, 'auto');
    assert.ok(models.some((m) => m.id === 'gemini-4-hydrogen' && m.source === 'preset'));
    assert.ok(models.some((m) => m.id === 'claude-opus-5.5' && m.source === 'preset'));
  });
});
