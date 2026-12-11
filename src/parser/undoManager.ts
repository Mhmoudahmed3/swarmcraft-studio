import * as fs from 'fs/promises';
import * as path from 'path';
import { scanWorkspace, ScanWorkspaceOptions } from './workspaceScanner';
import { STUDIO_LAYOUT_RELATIVE_PATH } from './layoutManager';
import { UndoStatePayload } from '../types';

export const DEFAULT_MAX_UNDO_STEPS = 3;

export interface UndoFileChange {
  absolutePath: string;
  beforeContent: string | null;
  afterContent: string | null;
}

export interface UndoEntry {
  label: string;
  selectedAgentIdAfterUndo?: string | null;
  changes: UndoFileChange[];
}

export async function captureWorkspaceStateFiles(
  workspaceRoot: string,
  options?: ScanWorkspaceOptions
): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const snapshot = await scanWorkspace(workspaceRoot, {
    ...options,
    includeGlobalSkills: false,
  });

  const candidatePaths = new Set<string>();
  for (const agent of snapshot.agents) {
    candidatePaths.add(agent.absolutePath);
  }
  for (const skill of snapshot.allSkills) {
    if (skill.exists && skill.scope === 'workspace' && skill.absolutePath) {
      candidatePaths.add(skill.absolutePath);
    }
  }
  candidatePaths.add(
    snapshot.rulesPath
      ? path.resolve(workspaceRoot, snapshot.rulesPath)
      : path.resolve(workspaceRoot, '.antigravity/rules.md')
  );
  candidatePaths.add(path.resolve(workspaceRoot, STUDIO_LAYOUT_RELATIVE_PATH));

  for (const absPath of candidatePaths) {
    try {
      const content = await fs.readFile(absPath, 'utf8');
      files.set(path.resolve(absPath), content);
    } catch {
      // File does not exist yet
    }
  }

  return files;
}

export function diffCapturedFiles(
  beforeFiles: Map<string, string>,
  afterFiles: Map<string, string>
): UndoFileChange[] {
  const allPaths = new Set<string>([...beforeFiles.keys(), ...afterFiles.keys()]);
  const changes: UndoFileChange[] = [];

  for (const absPath of allPaths) {
    const beforeContent = beforeFiles.has(absPath) ? beforeFiles.get(absPath)! : null;
    const afterContent = afterFiles.has(absPath) ? afterFiles.get(absPath)! : null;
    if (beforeContent !== afterContent) {
      changes.push({ absolutePath: absPath, beforeContent, afterContent });
    }
  }

  return changes;
}

export class UndoManager {
  private readonly _stack: UndoEntry[] = [];
  private readonly _maxSteps: number;

  constructor(maxSteps = DEFAULT_MAX_UNDO_STEPS) {
    this._maxSteps = Math.max(1, maxSteps);
  }

  public getState(): UndoStatePayload {
    const top = this._stack.length > 0 ? this._stack[this._stack.length - 1] : undefined;
    return {
      canUndo: this._stack.length > 0,
      count: this._stack.length,
      ...(top ? { nextLabel: top.label } : {}),
    };
  }

  public clear(): void {
    this._stack.length = 0;
  }

  public record(
    label: string,
    beforeFiles: Map<string, string>,
    afterFiles: Map<string, string>,
    selectedAgentIdAfterUndo?: string | null
  ): boolean {
    const changes = diffCapturedFiles(beforeFiles, afterFiles);
    if (changes.length === 0) {
      return false;
    }

    this._stack.push({
      label,
      selectedAgentIdAfterUndo,
      changes,
    });
    if (this._stack.length > this._maxSteps) {
      this._stack.shift();
    }
    return true;
  }

  public async runWithUndo<T>(
    workspaceRoot: string,
    label: string,
    options: ScanWorkspaceOptions | undefined,
    selectedAgentIdAfterUndo: string | null | undefined,
    fn: () => Promise<T>
  ): Promise<T> {
    const beforeFiles = await captureWorkspaceStateFiles(workspaceRoot, options);
    const result = await fn();
    const afterFiles = await captureWorkspaceStateFiles(workspaceRoot, options);
    this.record(label, beforeFiles, afterFiles, selectedAgentIdAfterUndo);
    return result;
  }

  public async undo(): Promise<UndoEntry | null> {
    const entry = this._stack.pop();
    if (!entry) {
      return null;
    }

    for (const change of entry.changes) {
      if (change.beforeContent === null) {
        try {
          await fs.unlink(change.absolutePath);
        } catch {
          // Already deleted
        }
      } else {
        await fs.mkdir(path.dirname(change.absolutePath), { recursive: true });
        await fs.writeFile(change.absolutePath, change.beforeContent, 'utf8');
      }
    }

    return entry;
  }
}
