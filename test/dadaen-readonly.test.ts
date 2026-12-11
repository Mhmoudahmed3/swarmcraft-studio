import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { scanWorkspace } from '../src/parser/workspaceScanner';
import { buildTopology } from '../src/graph/topologyBuilder';

const DADAEN_ROOT = 'd:\\work in active\\داداين';
const DADAEN_ANTIGRAVITY = path.join(DADAEN_ROOT, '.antigravity');

interface FileFingerprint {
  relativePath: string;
  size: number;
  mtimeMs: number;
  sha256: string;
}

async function inventoryDirectory(baseDir: string): Promise<FileFingerprint[]> {
  const results: FileFingerprint[] = [];

  async function walk(currentDir: string): Promise<void> {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const stat = await fs.stat(fullPath);
        const content = await fs.readFile(fullPath);
        const sha256 = crypto.createHash('sha256').update(content).digest('hex');
        const rel = path.relative(baseDir, fullPath).replace(/\\/g, '/');
        results.push({
          relativePath: rel,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          sha256,
        });
      }
    }
  }

  await walk(baseDir);
  results.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return results;
}

describe('dadain (.antigravity) strictly read-only scan', () => {
  it('discovers all 9 agents and rules.md without modifying any file in داداين', async () => {
    const beforeInventory = await inventoryDirectory(DADAEN_ANTIGRAVITY);
    assert.ok(beforeInventory.length >= 10, 'Expected rules.md + 9 agent files in داداين/.antigravity');

    const snapshot = await scanWorkspace(DADAEN_ROOT);
    const topologySnapshot = buildTopology(snapshot);

    const afterInventory = await inventoryDirectory(DADAEN_ANTIGRAVITY);
    assert.deepEqual(
      afterInventory,
      beforeInventory,
      'داداين/.antigravity files, sizes, mtimes, and SHA-256 hashes must remain 100% identical'
    );

    assert.equal(snapshot.hasConfig, true);
    assert.equal(snapshot.rulesPath, '.antigravity/rules.md');

    const expectedIds = [
      'checkout-admin',
      'cybersecurity',
      'db-architect',
      'ethical-hacker',
      'frontend-store',
      'manager',
      'qa-auditor',
      'tester',
      'ui-ux-designer',
    ];
    const actualIds = snapshot.agents.map((a) => a.id).sort();
    assert.deepEqual(actualIds, expectedIds);

    const manager = snapshot.agents.find((a) => a.id === 'manager');
    assert.ok(manager);
    assert.equal(manager.role, 'orchestrator');
    assert.ok(manager.delegatesTo.length >= 1, 'Expected manager to delegate to at least 1 subagent');

    const tester = snapshot.agents.find((a) => a.id === 'tester');
    assert.ok(tester);
    assert.equal(tester.supervisedBy, 'manager');

    const ethicalHacker = snapshot.agents.find((a) => a.id === 'ethical-hacker');
    assert.ok(ethicalHacker);

    // Verify buildTopology idempotency on real workspace data
    assert.deepEqual(topologySnapshot, snapshot);
  });
});
