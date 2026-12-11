import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { AgentNode, AvailableModelInfo } from '../types';

const DEFAULT_THINKING_LEVELS: Array<'auto' | 'low' | 'medium' | 'high' | 'xhigh'> = [
  'auto',
  'low',
  'medium',
  'high',
  'xhigh',
];

const BASELINE_PRESETS: AvailableModelInfo[] = [
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    vendor: 'gemini',
    family: 'gemini-4',
    supportsThinking: true,
    thinkingLevels: DEFAULT_THINKING_LEVELS,
    source: 'preset',
  },
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    vendor: 'gemini',
    family: 'gemini-4',
    supportsThinking: true,
    thinkingLevels: DEFAULT_THINKING_LEVELS,
    source: 'preset',
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    vendor: 'gemini',
    family: 'gemini-4',
    supportsThinking: true,
    thinkingLevels: DEFAULT_THINKING_LEVELS,
    source: 'preset',
  },
  {
    id: 'gemini-3.8-flash',
    name: 'Gemini 3.8 Flash',
    vendor: 'gemini',
    family: 'gemini-3',
    supportsThinking: true,
    thinkingLevels: DEFAULT_THINKING_LEVELS,
    source: 'preset',
  },
  {
    id: 'claude-opus-5.5',
    name: 'Claude Opus 5.5',
    vendor: 'anthropic',
    family: 'claude',
    supportsThinking: true,
    thinkingLevels: DEFAULT_THINKING_LEVELS,
    source: 'preset',
  },
  {
    id: 'claude-sonnet-5.5',
    name: 'Claude Sonnet 5.5',
    vendor: 'anthropic',
    family: 'claude',
    supportsThinking: true,
    thinkingLevels: DEFAULT_THINKING_LEVELS,
    source: 'preset',
  },
  {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    vendor: 'deepseek',
    family: 'deepseek',
    supportsThinking: true,
    thinkingLevels: DEFAULT_THINKING_LEVELS,
    source: 'preset',
  },
];

export interface RawChatModelLike {
  id?: string;
  name?: string;
  vendor?: string;
  family?: string;
}

export interface DiscoverModelsOptions {
  homeDir?: string;
  agents?: AgentNode[];
  selectChatModelsFn?: () => Promise<RawChatModelLike[]>;
}

function formatModelDisplayName(rawId: string, rawName?: string): string {
  if (rawName && rawName.trim().length > 0) {
    return rawName.trim();
  }
  return rawId
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => (/^\d+(\.\d+)?$/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ');
}

function inferVendor(id: string, vendor?: string, family?: string): string {
  const combined = `${vendor || ''} ${family || ''} ${id}`.toLowerCase();
  if (combined.includes('claude') || combined.includes('anthropic')) {
    return 'anthropic';
  }
  if (combined.includes('gemini') || combined.includes('google')) {
    return 'gemini';
  }
  if (combined.includes('deepseek')) {
    return 'deepseek';
  }
  if (combined.includes('gpt') || combined.includes('openai') || /^o[134]\b/.test(id.toLowerCase())) {
    return 'openai';
  }
  return (vendor || '').trim().toLowerCase() || 'other';
}

function inferSupportsThinking(id: string, family?: string): boolean {
  const combined = `${id} ${family || ''}`.toLowerCase();
  if (
    combined.includes('gemini') ||
    combined.includes('claude') ||
    combined.includes('opus') ||
    combined.includes('sonnet') ||
    combined.includes('deepseek') ||
    /\bo[134]\b/.test(combined) ||
    combined.includes('reason') ||
    combined.includes('think')
  ) {
    return true;
  }
  return true;
}

async function readConfigModels(homeDir: string): Promise<AvailableModelInfo[]> {
  const candidateFiles = [
    path.join(homeDir, '.gemini', 'antigravity', 'settings.json'),
    path.join(homeDir, '.gemini', 'settings.json'),
    path.join(homeDir, '.antigravity', 'config.json'),
  ];

  const found: AvailableModelInfo[] = [];

  for (const filePath of candidateFiles) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object') {
        continue;
      }

      const listCandidates = [
        parsed.models,
        parsed.availableModels,
        parsed.customModels,
      ];

      for (const list of listCandidates) {
        if (!Array.isArray(list)) {
          continue;
        }
        for (const item of list) {
          if (typeof item === 'string' && item.trim()) {
            const id = item.trim();
            found.push({
              id,
              name: formatModelDisplayName(id),
              vendor: inferVendor(id),
              supportsThinking: inferSupportsThinking(id),
              thinkingLevels: DEFAULT_THINKING_LEVELS,
              source: 'config',
            });
          } else if (item && typeof item === 'object') {
            const obj = item as Record<string, unknown>;
            const id = typeof obj.id === 'string' ? obj.id.trim() : '';
            if (!id) {
              continue;
            }
            const name = typeof obj.name === 'string' ? obj.name.trim() : undefined;
            const vendor = typeof obj.vendor === 'string' ? obj.vendor.trim() : undefined;
            const family = typeof obj.family === 'string' ? obj.family.trim() : undefined;
            found.push({
              id,
              name: formatModelDisplayName(id, name),
              vendor: inferVendor(id, vendor, family),
              ...(family ? { family } : {}),
              supportsThinking: inferSupportsThinking(id, family),
              thinkingLevels: DEFAULT_THINKING_LEVELS,
              source: 'config',
            });
          }
        }
      }
    } catch {
      // Ignore missing or unreadable config files
    }
  }

  return found;
}

/**
 * Scans Antigravity IDE (`vscode.lm.selectChatModels()`), local Gemini/Antigravity config files,
 * and workspace agent frontmatter to build a deduplicated list of usable models with thinking support.
 */
export async function discoverAvailableModels(
  options?: DiscoverModelsOptions
): Promise<AvailableModelInfo[]> {
  const byId = new Map<string, AvailableModelInfo>();

  // Always include 'auto' first
  byId.set('auto', {
    id: 'auto',
    name: 'Auto',
    vendor: 'auto',
    supportsThinking: true,
    thinkingLevels: DEFAULT_THINKING_LEVELS,
    source: 'preset',
  });

  // 1. Scan Antigravity / VS Code Language Model API
  let lmModels: RawChatModelLike[] = [];
  if (options?.selectChatModelsFn) {
    try {
      lmModels = await options.selectChatModelsFn();
    } catch {
      lmModels = [];
    }
  } else {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const vscodeMod = require('vscode') as {
        lm?: { selectChatModels?: (selector?: Record<string, unknown>) => Promise<RawChatModelLike[]> };
      };
      if (vscodeMod?.lm && typeof vscodeMod.lm.selectChatModels === 'function') {
        lmModels = await vscodeMod.lm.selectChatModels();
      }
    } catch {
      lmModels = [];
    }
  }

  for (const m of lmModels || []) {
    const rawId = typeof m.id === 'string' ? m.id.trim() : '';
    if (!rawId || rawId.toLowerCase() === 'auto') {
      continue;
    }
    const key = rawId.toLowerCase();
    byId.set(key, {
      id: rawId,
      name: formatModelDisplayName(rawId, m.name),
      vendor: inferVendor(rawId, m.vendor, m.family),
      ...(m.family ? { family: m.family } : {}),
      supportsThinking: inferSupportsThinking(rawId, m.family),
      thinkingLevels: DEFAULT_THINKING_LEVELS,
      source: 'ide-lm',
    });
  }

  // 2. Scan local Antigravity / Gemini settings files
  const homeDir = options?.homeDir ?? os.homedir();
  const configModels = await readConfigModels(homeDir);
  for (const cm of configModels) {
    const key = cm.id.toLowerCase();
    if (!byId.has(key)) {
      byId.set(key, cm);
    }
  }

  // 3. Include any models already referenced by workspace agents
  for (const agent of options?.agents || []) {
    const rawId = (agent.model || '').trim();
    if (!rawId || rawId.toLowerCase() === 'auto') {
      continue;
    }
    const key = rawId.toLowerCase();
    if (!byId.has(key)) {
      byId.set(key, {
        id: rawId,
        name: formatModelDisplayName(rawId),
        vendor: inferVendor(rawId),
        supportsThinking: inferSupportsThinking(rawId),
        thinkingLevels: DEFAULT_THINKING_LEVELS,
        source: 'config',
      });
    }
  }

  // 4. If IDE LM API returned no models (e.g., outside host or offline), include baseline Antigravity presets
  const hasIdeModels = Array.from(byId.values()).some((m) => m.source === 'ide-lm');
  if (!hasIdeModels) {
    for (const preset of BASELINE_PRESETS) {
      const key = preset.id.toLowerCase();
      if (!byId.has(key)) {
        byId.set(key, preset);
      }
    }
  }

  const autoEntry = byId.get('auto')!;
  const rest = Array.from(byId.values())
    .filter((m) => m.id.toLowerCase() !== 'auto')
    .sort((a, b) => {
      // Sort live IDE-scanned models first, then alphabetical by display name
      if (a.source === 'ide-lm' && b.source !== 'ide-lm') {
        return -1;
      }
      if (b.source === 'ide-lm' && a.source !== 'ide-lm') {
        return 1;
      }
      return a.name.localeCompare(b.name);
    });

  return [autoEntry, ...rest];
}
