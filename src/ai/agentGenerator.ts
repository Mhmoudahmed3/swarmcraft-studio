import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type * as vscode from 'vscode';
import {
  AgentEdge,
  AgentNode,
  AgentRole,
  ExistingAgentRelationUpdate,
  FeedbackLoopEdge,
  MaxRetriesBehavior,
  MODEL_PRESETS,
  NormalizedAgentSpec,
  NormalizedDelegationTarget,
  NormalizedGenerationPlan,
  RecommendedSkillSuggestion,
  SkillInfo,
  WorkspaceSnapshot,
} from '../types';
import { wouldCreateCycle } from '../graph/topologyBuilder';
import { normalizePosixPath } from '../parser/workspaceScanner';
import {
  detectSkillStackMismatch,
  detectWorkspaceStack,
  formatStackSummaryList,
  WorkspaceStackProfile,
} from '../parser/stackDetector';
import {
  buildMcpCatalog,
  estimateSkillTokens,
  sanitizeProposedAgentMarkdown,
} from './teamRefiner';

export interface GeneratedAgentSpec {
  id: string;
  name: string;
  role: AgentRole;
  supervisedBy: string | null;
  delegatesTo: string[];
  skills: string[];
  mcpServers: string[];
  bodyMarkdown: string;
}

export interface GenerateAgentResult {
  spec: GeneratedAgentSpec;
  source: 'vscode-lm' | 'agy-gemini' | 'fallback';
  fallbackReason?: string;
}

interface VsCodeLmMessage {
  role: number;
  content: string;
}

interface VsCodeLmChatModel {
  id?: string;
  vendor?: string;
  family?: string;
  sendRequest(
    messages: VsCodeLmMessage[],
    options?: Record<string, unknown>,
    token?: vscode.CancellationToken
  ): Promise<{ text: AsyncIterable<string> }>;
}

interface VsCodeLmNamespace {
  selectChatModels?(selector?: Record<string, unknown>): Promise<VsCodeLmChatModel[]>;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function ensureUniqueAgentId(baseSlug: string, existingIds: Set<string>): string {
  const clean = slugify(baseSlug) || 'custom-agent';
  if (!existingIds.has(clean)) {
    return clean;
  }
  let suffix = 2;
  while (existingIds.has(`${clean}-${suffix}`)) {
    suffix += 1;
  }
  return `${clean}-${suffix}`;
}

function selectRelevantSkills(prompt: string, snapshot: WorkspaceSnapshot, limit = 25): SkillInfo[] {
  const words = prompt
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3);

  const scored = [...snapshot.allSkills, ...(snapshot.globalSkills || [])]
    .filter((s) => s.exists !== false)
    .map((skill) => {
      const hay = `${skill.id} ${skill.name} ${skill.category} ${skill.description}`.toLowerCase();
      let score = skill.scope === 'workspace' ? 3 : 0;
      for (const word of words) {
        if (hay.includes(word)) {
          score += 2;
        }
      }
      return { skill, score };
    });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((item) => item.skill);
}

export function buildAgentGenerationPrompt(
  userPrompt: string,
  snapshot: WorkspaceSnapshot,
  explicitParentId?: string | null
): string {
  const agentsSummary = snapshot.agents.map((a) => ({
    id: a.id,
    name: a.name,
    role: a.role,
  }));
  const relevantSkills = selectRelevantSkills(userPrompt, snapshot, 40).map((s) => ({
    path: s.relativePath,
    category: s.category,
    description: s.description,
    scope: s.scope || 'workspace',
  }));
  const mcpSummary = [...snapshot.allMcpServers, ...(snapshot.globalMcpServers || [])]
    .map((m) => m.id)
    .filter((id, idx, arr) => arr.indexOf(id) === idx);

  const parentInstruction =
    explicitParentId === undefined
      ? 'Choose the most logical existing supervisor ID or null for top-level root(s); for multi-agent teams, internal subagents set "supervised_by" to their team orchestrator\'s "id".'
      : explicitParentId === null || explicitParentId === ''
        ? 'The user explicitly chose NO supervisor: set "supervised_by": null on the single agent or team root agent(s).'
        : `The user explicitly chose "${explicitParentId}" as supervisor: set "supervised_by": "${explicitParentId}" on the single agent or team root agent(s), while internal subagents keep their internal "supervised_by".`;

  return [
    'You are designing Antigravity agent definition file(s) (.md) for a software project.',
    'Return ONLY a single valid JSON object (no markdown fences, no commentary before or after).',
    '',
    'CRITICAL GUIDELINES:',
    '- Default to returning an "agents" array with length 1 (a single agent) UNLESS the user explicitly requests a team, squad, multiple roles, delegation, peer collaboration, or a review/retry loop.',
    '- "delegates_to" MUST form a DAG (acyclic; NO self-loops and NO delegation cycles). Review/retry cycles belong exclusively in "feedback_loops" with finite "max_retries" (integer 1..10, default 3) and "on_max_retries" ("escalate_to_supervisor" or "halt").',
    '- Reference ONLY real skill paths from "Available skills" and real MCP server IDs from "Available MCP servers" (or [] if none apply).',
    '',
    'Required unified JSON schema:',
    '{',
    '  "group_name": "Optional Group Frame title (only when agents.length > 1)",',
    '  "agents": [',
    '    {',
    '      "id": "kebab-case-unique-id",',
    '      "name": "Human-Readable Display Name",',
    '      "role": "orchestrator | worker | auditor",',
    '      "model": "auto | gemini-4-hydrogen | gemini-3.8-flash | deepseek-v4.1-flash | claude-sonnet",',
    '      "supervised_by": "parent-agent-id-or-null",',
    '      "delegates_to": ["subagent-id", { "target": "conditional-subagent-id", "condition": "on: condition" }],',
    '      "collaborates_with": ["peer-agent-id"],',
    '      "feedback_loops": [',
    '        {',
    '          "target": "worker-id",',
    '          "trigger": "test_fail",',
    '          "action": "revise_and_resubmit",',
    '          "max_retries": 3,',
    '          "on_max_retries": "escalate_to_supervisor"',
    '        }',
    '      ],',
    '      "skills": [".agents/skills/example/SKILL.md"],',
    '      "mcp_servers": ["github"],',
    '      "body": "# Display Name\\nClear system prompt instructions referencing collaborators and rules.md where relevant."',
    '    }',
    '  ]',
    '}',
    '',
    `Supervisor instruction: ${parentInstruction}`,
    `Existing workspace agents: ${JSON.stringify(agentsSummary)}`,
    `Available skills (choose only relevant paths from this list, or [] if none apply): ${JSON.stringify(relevantSkills)}`,
    `Available MCP servers (choose only relevant IDs from this list, or []): ${JSON.stringify(mcpSummary)}`,
    '',
    'User request:',
    userPrompt.trim(),
  ].join('\n');
}

function normalizeRole(raw: unknown, fallbackPrompt: string): AgentRole {
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'orchestrator' || lower === 'manager' || lower === 'lead') {
      return 'orchestrator';
    }
    if (/(auditor|qa|security|tester|review|hacker)/.test(lower)) {
      return 'auditor';
    }
    if (lower === 'worker') {
      return 'worker';
    }
  }
  const promptLower = fallbackPrompt.toLowerCase();
  if (/(orchestrat|coordinat|lead manager|supervis)/.test(promptLower)) {
    return 'orchestrator';
  }
  if (/(audit|security|pentest|review|qa|test engineer)/.test(promptLower)) {
    return 'auditor';
  }
  return 'worker';
}

export function parseGeneratedAgentJson(
  rawText: string,
  userPrompt: string,
  snapshot: WorkspaceSnapshot,
  explicitParentId?: string | null
): GeneratedAgentSpec | null {
  const stripped = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '');

  const firstBrace = stripped.indexOf('{');
  const lastBrace = stripped.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) {
    return null;
  }

  let parsed: Record<string, unknown>;
  try {
    const candidate = JSON.parse(stripped.slice(firstBrace, lastBrace + 1)) as unknown;
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      return null;
    }
    parsed = candidate as Record<string, unknown>;
  } catch {
    return null;
  }

  const existingIds = new Set(snapshot.agents.map((a) => a.id));
  const rawName = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : '';
  const rawId = typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim() : rawName;
  const id = ensureUniqueAgentId(rawId || deriveSlugFromPrompt(userPrompt), existingIds);
  const name = rawName || humanizePromptTitle(id);
  const role = normalizeRole(parsed.role, userPrompt);

  let supervisedBy: string | null = null;
  if (explicitParentId !== undefined) {
    const cleanExplicit = explicitParentId ? explicitParentId.trim().toLowerCase() : null;
    supervisedBy = cleanExplicit && existingIds.has(cleanExplicit) ? cleanExplicit : null;
  } else if (typeof parsed.supervisedBy === 'string' && parsed.supervisedBy.trim()) {
    const sup = parsed.supervisedBy.trim().toLowerCase();
    supervisedBy = existingIds.has(sup) ? sup : null;
  }

  const delegatesTo = Array.isArray(parsed.delegatesTo)
    ? parsed.delegatesTo
        .filter((d): d is string => typeof d === 'string')
        .map((d) => d.trim().toLowerCase())
        .filter((d, idx, arr) => existingIds.has(d) && d !== id && arr.indexOf(d) === idx)
    : [];

  const knownSkillPaths = new Set(
    [...snapshot.allSkills, ...(snapshot.globalSkills || [])].map((s) => s.relativePath)
  );
  const skills = Array.isArray(parsed.skills)
    ? parsed.skills
        .filter((s): s is string => typeof s === 'string')
        .map((s) => s.trim())
        .filter((s, idx, arr) => knownSkillPaths.has(s) && arr.indexOf(s) === idx)
    : [];

  const knownMcps = new Set(
    [...snapshot.allMcpServers, ...(snapshot.globalMcpServers || [])].map((m) => m.id)
  );
  const mcpServers = Array.isArray(parsed.mcpServers)
    ? parsed.mcpServers
        .filter((m): m is string => typeof m === 'string')
        .map((m) => m.trim())
        .filter((m, idx, arr) => knownMcps.has(m) && arr.indexOf(m) === idx)
    : [];

  const bodyMarkdown =
    typeof parsed.bodyMarkdown === 'string' && parsed.bodyMarkdown.trim()
      ? parsed.bodyMarkdown.trim()
      : buildDefaultBody(name, userPrompt);

  return {
    id,
    name,
    role,
    supervisedBy,
    delegatesTo,
    skills,
    mcpServers,
    bodyMarkdown,
  };
}

function deriveSlugFromPrompt(prompt: string): string {
  const stopWords = new Set([
    'create',
    'make',
    'build',
    'generate',
    'agent',
    'that',
    'which',
    'with',
    'for',
    'the',
    'and',
    'want',
    'need',
    'this',
    'should',
    'will',
  ]);
  const words = prompt
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2 && !stopWords.has(w))
    .slice(0, 3);
  return words.join('-') || 'custom-agent';
}

function humanizePromptTitle(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function buildDefaultBody(name: string, prompt: string): string {
  return [
    `# Role: ${name}`,
    '',
    '## Objective',
    prompt.trim(),
    '',
    '## Responsibilities',
    '- Execute tasks within your assigned scope cleanly and verify outputs before completion.',
    '- Follow all workspace rules and conventions.',
  ].join('\n');
}

export function buildFallbackAgentSpec(
  userPrompt: string,
  snapshot: WorkspaceSnapshot,
  explicitParentId?: string | null
): GeneratedAgentSpec {
  const existingIds = new Set(snapshot.agents.map((a) => a.id));
  const baseSlug = deriveSlugFromPrompt(userPrompt);
  const id = ensureUniqueAgentId(baseSlug, existingIds);
  const name = `${humanizePromptTitle(baseSlug)} Agent`;
  const role = normalizeRole(undefined, userPrompt);

  let supervisedBy: string | null = null;
  if (explicitParentId !== undefined) {
    const cleanExplicit = explicitParentId ? explicitParentId.trim().toLowerCase() : null;
    supervisedBy = cleanExplicit && existingIds.has(cleanExplicit) ? cleanExplicit : null;
  } else {
    const defaultOrch = snapshot.agents.find((a) => a.role === 'orchestrator');
    supervisedBy = defaultOrch ? defaultOrch.id : null;
  }

  return {
    id,
    name,
    role,
    supervisedBy,
    delegatesTo: [],
    skills: [],
    mcpServers: [],
    bodyMarkdown: buildDefaultBody(name, userPrompt),
  };
}

export interface VsCodeLmDetailedResult {
  text: string | null;
  modelId?: string;
  error?: string;
}

export async function tryVsCodeLmDetailed(
  fullPrompt: string,
  timeoutMs = 90_000,
  options?: { preferHighReasoning?: boolean }
): Promise<VsCodeLmDetailedResult> {
  let vscodeMod:
    | {
        lm?: VsCodeLmNamespace;
        LanguageModelChatMessage?: { User?: (content: string) => VsCodeLmMessage };
        CancellationTokenSource?: new () => { token: unknown; cancel(): void; dispose(): void };
      }
    | undefined;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    vscodeMod = require('vscode');
  } catch {
    return { text: null, error: 'VS Code Language Model API unavailable outside extension host.' };
  }
  const lm = vscodeMod?.lm;
  if (!lm || typeof lm.selectChatModels !== 'function') {
    return { text: null, error: 'vscode.lm.selectChatModels is not available in this IDE.' };
  }

  let tokenSource: { token: unknown; cancel(): void; dispose(): void } | undefined;
  let timer: NodeJS.Timeout | undefined;

  try {
    let models = await lm.selectChatModels({ family: 'gemini' });
    if (!models || models.length === 0) {
      models = await lm.selectChatModels();
    }
    if (!models || models.length === 0) {
      return { text: null, error: 'No VS Code Language Models registered/authorized for this session.' };
    }

    const model = options?.preferHighReasoning
      ? (models.find((m) => /(pro|opus|hydrogen|reasoning|xhigh|high)/i.test(`${m.id || ''} ${m.family || ''}`)) ?? models[0])
      : models[0];
    const message =
      typeof vscodeMod?.LanguageModelChatMessage?.User === 'function'
        ? vscodeMod.LanguageModelChatMessage.User(fullPrompt)
        : { role: 1, content: fullPrompt };

    if (typeof vscodeMod?.CancellationTokenSource === 'function') {
      tokenSource = new vscodeMod.CancellationTokenSource();
      timer = setTimeout(() => tokenSource?.cancel(), timeoutMs);
    }

    const response = await model.sendRequest(
      [message],
      {},
      tokenSource ? (tokenSource.token as vscode.CancellationToken) : undefined
    );

    let collected = '';
    for await (const chunk of response.text) {
      collected += chunk;
    }
    const trimmed = collected.trim();
    if (!trimmed) {
      return {
        text: null,
        modelId: model.id,
        error: `VS Code LM (${model.id || model.family || 'default'}) returned an empty response.`,
      };
    }
    return { text: trimmed, modelId: model.id };
  } catch (err) {
    return {
      text: null,
      error: `VS Code LM error: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    tokenSource?.dispose();
  }
}

export async function tryVsCodeLm(fullPrompt: string): Promise<string | null> {
  const res = await tryVsCodeLmDetailed(fullPrompt);
  return res.text;
}

function resolveAgyExecutable(): string {
  const localGeminiExe = path.join(os.homedir(), '.gemini', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');
  if (fs.existsSync(localGeminiExe)) {
    return localGeminiExe;
  }
  return 'agy';
}

export async function tryAgyCli(
  fullPrompt: string,
  workspaceRoot: string,
  timeoutMs = 120_000
): Promise<string> {
  const exe = resolveAgyExecutable();
  // Deliver prompt over stdin instead of --print=<prompt> to avoid Windows' 32 KB CreateProcessW CLI arg limit.
  const args = [
    '--output-format',
    'text',
    '--disable-slash-commands',
    '--model',
    'gemini-4-hydrogen-low',
  ];

  return new Promise<string>((resolve, reject) => {
    const child = spawn(exe, args, {
      cwd: workspaceRoot || os.tmpdir(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`Antigravity Gemini CLI timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Antigravity CLI spawn failed (${exe}): ${err.message}`));
      }
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE if process exits early; close handler reports stderr/exit code
    });

    child.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (code === 0 && stdout.trim()) {
        resolve(stdout.trim());
      } else {
        const detail = stderr.trim() || stdout.trim().slice(0, 300) || `agy exited with code ${code}`;
        reject(new Error(`Antigravity CLI failed (exit ${code}): ${detail}`));
      }
    });

    child.stdin.write(fullPrompt, 'utf8');
    child.stdin.end();
  });
}

/**
 * Extracts and parses the first balanced JSON object from an LLM response,
 * tolerating markdown code fences and leading/trailing prose (even if prose contains braces).
 */
export function extractBalancedJsonObject(raw: string): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'string') {
    return null;
  }

  const candidates: string[] = [];
  const fenceRegex = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(raw)) !== null) {
    if (match[1] && match[1].trim()) {
      candidates.push(match[1].trim());
    }
  }
  candidates.push(raw.trim());

  for (const text of candidates) {
    try {
      const direct = JSON.parse(text);
      if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
        return direct as Record<string, unknown>;
      }
    } catch {
      // Scan balanced top-level { ... } slices
    }

    for (let i = 0; i < text.length; i++) {
      if (text[i] !== '{') {
        continue;
      }
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let j = i; j < text.length; j++) {
        const ch = text[j];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }
        if (ch === '"') {
          inString = true;
        } else if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) {
            const slice = text.slice(i, j + 1);
            try {
              const parsed = JSON.parse(slice);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parsed as Record<string, unknown>;
              }
            } catch {
              // Keep scanning subsequent top-level braces
            }
            break;
          }
        }
      }
    }
  }

  return null;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeAgentRefToken(rawRef: string): string {
  return rawRef
    .trim()
    .replace(/^@+/, '')
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)?(?:\.antigravity\/|\.agents\/|\.agent\/)?agents\//i, '')
    .replace(/\.md$/i, '')
    .trim()
    .toLowerCase();
}

export function parseGeneratedTeamResponse(rawText: string): Record<string, unknown> | null {
  const stripped = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '');

  const firstBrace = stripped.indexOf('{');
  const lastBrace = stripped.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) {
    return null;
  }

  let parsed: Record<string, unknown>;
  try {
    const candidate = JSON.parse(stripped.slice(firstBrace, lastBrace + 1)) as unknown;
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      return null;
    }
    parsed = candidate as Record<string, unknown>;
  } catch {
    return null;
  }

  if (Array.isArray(parsed.agents)) {
    const validEntries = parsed.agents.filter(
      (entry): entry is Record<string, unknown> =>
        Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry)
    );
    if (validEntries.length === 0) {
      return null;
    }
    const groupName = nonEmptyString(parsed.group_name ?? parsed.groupName);
    return {
      ...(groupName ? { group_name: groupName } : {}),
      agents: validEntries,
    };
  }

  // Legacy single-agent object fallback wrapped into unified agents[]
  const hasSingleAgentShape =
    nonEmptyString(parsed.id) ||
    nonEmptyString(parsed.name) ||
    nonEmptyString(parsed.role) ||
    nonEmptyString(parsed.body) ||
    nonEmptyString(parsed.bodyMarkdown);
  if (!hasSingleAgentShape) {
    return null;
  }
  return {
    agents: [parsed],
  };
}

function setIfAbsent(map: Map<string, string>, key: string, value: string): void {
  if (key && !map.has(key)) {
    map.set(key, value);
  }
}

export function normalizeGeneratedTeam(
  rawPayload: Record<string, unknown>,
  userPrompt: string,
  snapshot: WorkspaceSnapshot,
  explicitParentId?: string | null
): NormalizedGenerationPlan | null {
  const rawAgentsInput = Array.isArray(rawPayload.agents) ? rawPayload.agents : [];
  const rawAgents = rawAgentsInput.filter(
    (item): item is Record<string, unknown> =>
      Boolean(item) && typeof item === 'object' && !Array.isArray(item)
  );
  if (rawAgents.length === 0) {
    return null;
  }

  const existingIdMap = new Map<string, string>();
  const existingWorkspaceIds = new Set<string>();
  for (const existing of snapshot.agents) {
    const lower = existing.id.toLowerCase();
    existingWorkspaceIds.add(lower);
    if (!existingIdMap.has(lower)) {
      existingIdMap.set(lower, existing.id);
    }
  }

  const assignedBatchIds = new Set<string>();
  const idRemap = new Map<string, string>();
  const assignedIdsPerEntry: string[] = [];

  for (const raw of rawAgents) {
    const rawIdStr =
      nonEmptyString(raw.id) || nonEmptyString(raw.name) || deriveSlugFromPrompt(userPrompt);
    const baseSlug = slugify(rawIdStr) || 'custom-agent';

    let finalId = baseSlug;
    if (existingWorkspaceIds.has(finalId) || assignedBatchIds.has(finalId)) {
      let suffix = 2;
      while (
        existingWorkspaceIds.has(`${baseSlug}-${suffix}`) ||
        assignedBatchIds.has(`${baseSlug}-${suffix}`)
      ) {
        suffix += 1;
      }
      finalId = `${baseSlug}-${suffix}`;
    }

    assignedBatchIds.add(finalId);
    assignedIdsPerEntry.push(finalId);
    setIfAbsent(idRemap, rawIdStr.trim().toLowerCase(), finalId);
    setIfAbsent(idRemap, baseSlug, finalId);
  }

  const remapAgentRef = (rawRef: unknown): string | null => {
    if (typeof rawRef !== 'string') {
      return null;
    }
    const norm = normalizeAgentRefToken(rawRef);
    if (!norm || norm === 'null' || norm === 'none') {
      return null;
    }
    const slug = slugify(norm);
    if (idRemap.has(norm)) {
      return idRemap.get(norm)!;
    }
    if (slug && idRemap.has(slug)) {
      return idRemap.get(slug)!;
    }
    if (existingIdMap.has(norm)) {
      return existingIdMap.get(norm)!;
    }
    if (slug && existingIdMap.has(slug)) {
      return existingIdMap.get(slug)!;
    }
    return null;
  };

  const presetSet = new Set<string>(MODEL_PRESETS);

  const knownSkills = [...snapshot.allSkills, ...(snapshot.globalSkills || [])];
  const skillByNormalizedPath = new Map<string, string>();
  const skillsById = new Map<string, string[]>();
  for (const skill of knownSkills) {
    const normPath = normalizePosixPath(skill.relativePath);
    if (!skillByNormalizedPath.has(normPath)) {
      skillByNormalizedPath.set(normPath, skill.relativePath);
    }
    const idKey = skill.id.trim().toLowerCase();
    if (idKey) {
      const list = skillsById.get(idKey);
      if (list) {
        if (!list.includes(skill.relativePath)) {
          list.push(skill.relativePath);
        }
      } else {
        skillsById.set(idKey, [skill.relativePath]);
      }
    }
  }

  const knownMcpByLower = new Map<string, string>();
  for (const mcp of [...snapshot.allMcpServers, ...(snapshot.globalMcpServers || [])]) {
    const lower = mcp.id.trim().toLowerCase();
    if (lower && !knownMcpByLower.has(lower)) {
      knownMcpByLower.set(lower, mcp.id);
    }
  }

  // Pass 1: ID deduplication & schema sanitization
  const agents: NormalizedAgentSpec[] = rawAgents.map((raw, index) => {
    const id = assignedIdsPerEntry[index];
    const name = nonEmptyString(raw.name) || humanizePromptTitle(id);

    let role: AgentRole = 'worker';
    if (typeof raw.role === 'string') {
      const lowerRole = raw.role.trim().toLowerCase();
      if (lowerRole === 'orchestrator' || lowerRole === 'worker' || lowerRole === 'auditor') {
        role = lowerRole;
      }
    }

    let model = 'auto';
    if (typeof raw.model === 'string') {
      const lowerModel = raw.model.trim().toLowerCase();
      if (presetSet.has(lowerModel)) {
        model = lowerModel;
      }
    }

    const rawSupervisedBy = raw.supervised_by ?? raw.supervisedBy;
    let supervisedBy = remapAgentRef(rawSupervisedBy);
    if (supervisedBy === id) {
      supervisedBy = null;
    }

    const rawDelegates = raw.delegates_to ?? raw.delegatesTo;
    const delegatesTo: NormalizedDelegationTarget[] = [];
    const seenDelegates = new Set<string>();
    const delegateItems = Array.isArray(rawDelegates)
      ? rawDelegates
      : rawDelegates !== undefined && rawDelegates !== null
        ? [rawDelegates]
        : [];
    for (const item of delegateItems) {
      let targetRaw: unknown;
      let conditionRaw: unknown;
      if (typeof item === 'string') {
        targetRaw = item;
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const obj = item as Record<string, unknown>;
        targetRaw = obj.target ?? obj.agent ?? obj.id;
        conditionRaw = obj.condition ?? obj.when;
      } else {
        continue;
      }
      const target = remapAgentRef(targetRaw);
      if (!target || target === id || seenDelegates.has(target)) {
        continue;
      }
      seenDelegates.add(target);
      const condition = nonEmptyString(conditionRaw);
      delegatesTo.push(condition ? { target, condition } : { target });
    }

    const rawCollaborates = raw.collaborates_with ?? raw.collaboratesWith;
    const collaboratesWith: string[] = [];
    const seenPeers = new Set<string>();
    const peerItems = Array.isArray(rawCollaborates)
      ? rawCollaborates
      : typeof rawCollaborates === 'string'
        ? [rawCollaborates]
        : [];
    for (const item of peerItems) {
      const peer = remapAgentRef(item);
      if (!peer || peer === id || seenPeers.has(peer)) {
        continue;
      }
      seenPeers.add(peer);
      collaboratesWith.push(peer);
    }

    const rawLoops = raw.feedback_loops ?? raw.feedbackLoops;
    const feedbackLoops: FeedbackLoopEdge[] = [];
    const seenLoopKeys = new Set<string>();
    const loopItems = Array.isArray(rawLoops)
      ? rawLoops
      : rawLoops && typeof rawLoops === 'object'
        ? [rawLoops]
        : [];
    for (const item of loopItems) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        continue;
      }
      const obj = item as Record<string, unknown>;
      const target = remapAgentRef(obj.target ?? obj.agent ?? obj.id);
      if (!target || target === id) {
        continue;
      }
      const trigger = nonEmptyString(obj.trigger) || 'on: review_needed';
      const dedupeKey = `${target}::${trigger.toLowerCase()}`;
      if (seenLoopKeys.has(dedupeKey)) {
        continue;
      }
      seenLoopKeys.add(dedupeKey);

      const action = nonEmptyString(obj.action);
      const rawMax = obj.max_retries ?? obj.maxRetries;
      const maxRetries =
        typeof rawMax === 'number' && Number.isFinite(rawMax)
          ? Math.min(10, Math.max(1, Math.round(rawMax)))
          : 3;
      const rawOnMax = nonEmptyString(obj.on_max_retries ?? obj.onMaxRetries)?.toLowerCase();
      const onMaxRetries: MaxRetriesBehavior =
        rawOnMax === 'halt' || rawOnMax === 'stop' ? 'halt' : 'escalate_to_supervisor';

      feedbackLoops.push({
        target,
        trigger,
        ...(action ? { action } : {}),
        maxRetries,
        onMaxRetries,
      });
    }

    const rawSkills = Array.isArray(raw.skills) ? raw.skills : [];
    const skills: string[] = [];
    const seenSkills = new Set<string>();
    for (const item of rawSkills) {
      if (typeof item !== 'string' || !item.trim()) {
        continue;
      }
      const normSkill = normalizePosixPath(item.trim());
      let resolved = skillByNormalizedPath.get(normSkill);
      if (!resolved) {
        const byId = skillsById.get(normSkill.toLowerCase());
        if (byId && byId.length === 1) {
          resolved = byId[0];
        }
      }
      if (resolved && !seenSkills.has(resolved)) {
        seenSkills.add(resolved);
        skills.push(resolved);
      }
    }

    const rawMcps = raw.mcp_servers ?? raw.mcpServers;
    const mcpServers: string[] = [];
    const seenMcps = new Set<string>();
    if (Array.isArray(rawMcps)) {
      for (const item of rawMcps) {
        if (typeof item !== 'string' || !item.trim()) {
          continue;
        }
        const resolved = knownMcpByLower.get(item.trim().toLowerCase());
        if (resolved && !seenMcps.has(resolved)) {
          seenMcps.add(resolved);
          mcpServers.push(resolved);
        }
      }
    }

    const bodyMarkdown =
      nonEmptyString(raw.body) ||
      nonEmptyString(raw.bodyMarkdown) ||
      buildDefaultBody(name, userPrompt);

    return {
      id,
      name,
      role,
      model,
      supervisedBy,
      delegatesTo,
      collaboratesWith,
      feedbackLoops,
      skills,
      mcpServers,
      bodyMarkdown,
    };
  });

  // Pass 2: Internal delegation sync, dropdown override, existing-agent queue & Smart Cycle Guard
  const batchById = new Map<string, NormalizedAgentSpec>(agents.map((a) => [a.id, a]));

  // 1. Forward in-batch hierarchy sync (delegates_to -> supervised_by) BEFORE dropdown override
  for (const agentA of agents) {
    for (const del of agentA.delegatesTo) {
      const agentB = batchById.get(del.target);
      if (agentB && agentB.supervisedBy === null && agentB.id !== agentA.id) {
        agentB.supervisedBy = agentA.id;
      }
    }
  }

  // 2. Dropdown root supervisor override
  const explicitTargetSup =
    typeof explicitParentId === 'string' && explicitParentId.trim()
      ? (() => {
          const cleanSup = explicitParentId.trim().toLowerCase();
          return existingIdMap.get(cleanSup) ?? (assignedBatchIds.has(cleanSup) ? cleanSup : null);
        })()
      : null;

  if (explicitTargetSup) {
    if (agents.length === 1) {
      if (agents[0].id !== explicitTargetSup) {
        agents[0].supervisedBy = explicitTargetSup;
      }
    } else {
      for (const agent of agents) {
        if (agent.supervisedBy === null && agent.id !== explicitTargetSup) {
          agent.supervisedBy = explicitTargetSup;
        }
      }
    }
  } else if (explicitParentId === null || explicitParentId === '') {
    if (agents.length === 1) {
      agents[0].supervisedBy = null;
    } else {
      for (const agent of agents) {
        if (agent.supervisedBy !== null && !assignedBatchIds.has(agent.supervisedBy)) {
          agent.supervisedBy = null;
        }
      }
    }
  }

  // 3. Backward hierarchy sync (supervised_by -> delegates_to) & existing-agent update queue
  const existingUpdatesMap = new Map<string, ExistingAgentRelationUpdate>();
  const getOrCreateExistingUpdate = (existingId: string): ExistingAgentRelationUpdate => {
    let entry = existingUpdatesMap.get(existingId);
    if (!entry) {
      entry = {
        agentId: existingId,
        addDelegatesTo: [],
        addCollaboratesWith: [],
      };
      existingUpdatesMap.set(existingId, entry);
    }
    return entry;
  };

  for (const child of agents) {
    if (child.supervisedBy === null) {
      continue;
    }
    const supId = child.supervisedBy;
    const batchParent = batchById.get(supId);
    if (batchParent && batchParent.id !== child.id) {
      if (!batchParent.delegatesTo.some((d) => d.target === child.id)) {
        batchParent.delegatesTo.push({ target: child.id });
      }
    } else if (existingIdMap.has(supId.toLowerCase())) {
      const canonicalExistingId = existingIdMap.get(supId.toLowerCase())!;
      const update = getOrCreateExistingUpdate(canonicalExistingId);
      if (!update.addDelegatesTo.includes(child.id)) {
        update.addDelegatesTo.push(child.id);
      }
    }
  }

  // 4. Symmetric peer sync (collaborates_with)
  for (const agentA of agents) {
    for (const peerId of agentA.collaboratesWith) {
      const batchPeer = batchById.get(peerId);
      if (batchPeer && batchPeer.id !== agentA.id) {
        if (!batchPeer.collaboratesWith.includes(agentA.id)) {
          batchPeer.collaboratesWith.push(agentA.id);
        }
      } else if (existingIdMap.has(peerId.toLowerCase())) {
        const canonicalExistingId = existingIdMap.get(peerId.toLowerCase())!;
        const update = getOrCreateExistingUpdate(canonicalExistingId);
        if (!update.addCollaboratesWith.includes(agentA.id)) {
          update.addCollaboratesWith.push(agentA.id);
        }
      }
    }
  }

  // 5. Smart Cycle Guard over combined delegation graph
  const combinedEdges: AgentEdge[] = snapshot.edges
    .filter((e) => !e.kind || e.kind === 'delegation')
    .map((e) => ({ ...e }));
  const strippedCycleEdges: Array<{ source: string; target: string }> = [];

  for (const update of existingUpdatesMap.values()) {
    const keptTargets: string[] = [];
    for (const childId of update.addDelegatesTo) {
      if (wouldCreateCycle(combinedEdges, update.agentId, childId).hasCycle) {
        const child = batchById.get(childId);
        if (child && child.supervisedBy === update.agentId) {
          child.supervisedBy = null;
        }
        strippedCycleEdges.push({ source: update.agentId, target: childId });
      } else {
        keptTargets.push(childId);
        combinedEdges.push({
          id: `${update.agentId}->${childId}`,
          source: update.agentId,
          target: childId,
          kind: 'delegation',
        });
      }
    }
    update.addDelegatesTo = keptTargets;
  }

  for (const agentA of agents) {
    const keptDelegates: NormalizedDelegationTarget[] = [];
    for (const entry of agentA.delegatesTo) {
      if (wouldCreateCycle(combinedEdges, agentA.id, entry.target).hasCycle) {
        const child = batchById.get(entry.target);
        if (child && child.supervisedBy === agentA.id) {
          child.supervisedBy = null;
        }
        strippedCycleEdges.push({ source: agentA.id, target: entry.target });
      } else {
        keptDelegates.push(entry);
        combinedEdges.push({
          id: `${agentA.id}->${entry.target}`,
          source: agentA.id,
          target: entry.target,
          kind: 'delegation',
        });
      }
    }
    agentA.delegatesTo = keptDelegates;
  }

  // Re-attach remaining batch roots (e.g., roots freed after cycle stripping) to explicit dropdown supervisor
  if (explicitTargetSup && strippedCycleEdges.length > 0) {
    for (const agent of agents) {
      if (
        agent.supervisedBy === null &&
        agent.id !== explicitTargetSup &&
        !wouldCreateCycle(combinedEdges, explicitTargetSup, agent.id).hasCycle
      ) {
        agent.supervisedBy = explicitTargetSup;
        if (existingIdMap.has(explicitTargetSup.toLowerCase())) {
          const canonicalExistingId = existingIdMap.get(explicitTargetSup.toLowerCase())!;
          const update = getOrCreateExistingUpdate(canonicalExistingId);
          if (!update.addDelegatesTo.includes(agent.id)) {
            update.addDelegatesTo.push(agent.id);
          }
        } else {
          const batchParent = batchById.get(explicitTargetSup);
          if (batchParent && !batchParent.delegatesTo.some((d) => d.target === agent.id)) {
            batchParent.delegatesTo.push({ target: agent.id });
          }
        }
        combinedEdges.push({
          id: `${explicitTargetSup}->${agent.id}`,
          source: explicitTargetSup,
          target: agent.id,
          kind: 'delegation',
        });
      }
    }
  }

  // 6. Filter empty existing-agent updates
  const existingAgentUpdates = Array.from(existingUpdatesMap.values()).filter(
    (u) => u.addDelegatesTo.length > 0 || u.addCollaboratesWith.length > 0
  );

  // 7. Resolve groupName
  const groupName =
    agents.length > 1
      ? nonEmptyString(rawPayload.group_name ?? rawPayload.groupName) || 'Generated Team'
      : '';

  return {
    groupName,
    agents,
    existingAgentUpdates,
    strippedCycleEdges,
  };
}

export interface GenerateAgentsOptions {
  lmCall?: (fullPrompt: string) => Promise<string | null>;
  cliCall?: (fullPrompt: string, workspaceRoot: string) => Promise<string>;
}

export interface GenerateTeamResult {
  plan: NormalizedGenerationPlan;
  source: 'vscode-lm' | 'agy-gemini' | 'fallback';
  fallbackReason?: string;
}

export async function generateAgentsWithGemini(
  userPrompt: string,
  snapshot: WorkspaceSnapshot,
  explicitParentId?: string | null,
  options?: GenerateAgentsOptions
): Promise<GenerateTeamResult> {
  const fullPrompt = buildAgentGenerationPrompt(userPrompt, snapshot, explicitParentId);
  const lmCall = options?.lmCall ?? tryVsCodeLm;
  const cliCall = options?.cliCall ?? tryAgyCli;

  try {
    const lmRaw = await lmCall(fullPrompt);
    if (lmRaw) {
      const parsedLm = parseGeneratedTeamResponse(lmRaw);
      if (parsedLm) {
        const planLm = normalizeGeneratedTeam(parsedLm, userPrompt, snapshot, explicitParentId);
        if (planLm) {
          return { plan: planLm, source: 'vscode-lm' };
        }
      }
    }
  } catch {
    // Fall through to Gemini CLI
  }

  let cliError: string | undefined;
  try {
    const cliRaw = await cliCall(fullPrompt, snapshot.workspaceRoot);
    if (cliRaw) {
      const parsedCli = parseGeneratedTeamResponse(cliRaw);
      if (parsedCli) {
        const planCli = normalizeGeneratedTeam(parsedCli, userPrompt, snapshot, explicitParentId);
        if (planCli) {
          return { plan: planCli, source: 'agy-gemini' };
        }
      }
    }
    cliError = 'Gemini returned an unrecognized response format.';
  } catch (err) {
    cliError = err instanceof Error ? err.message : String(err);
  }

  const fallbackSpec = buildFallbackAgentSpec(userPrompt, snapshot, explicitParentId);
  const fallbackRaw: Record<string, unknown> = {
    agents: [
      {
        id: fallbackSpec.id,
        name: fallbackSpec.name,
        role: fallbackSpec.role,
        model: 'auto',
        supervised_by: fallbackSpec.supervisedBy,
        delegates_to: fallbackSpec.delegatesTo,
        collaborates_with: [],
        feedback_loops: [],
        skills: fallbackSpec.skills,
        mcp_servers: fallbackSpec.mcpServers,
        body: fallbackSpec.bodyMarkdown,
      },
    ],
  };
  const fallbackPlan =
    normalizeGeneratedTeam(fallbackRaw, userPrompt, snapshot, explicitParentId) ?? {
      groupName: '',
      agents: [
        {
          id: fallbackSpec.id,
          name: fallbackSpec.name,
          role: fallbackSpec.role,
          model: 'auto',
          supervisedBy: fallbackSpec.supervisedBy,
          delegatesTo: fallbackSpec.delegatesTo.map((target) => ({ target })),
          collaboratesWith: [],
          feedbackLoops: [],
          skills: fallbackSpec.skills,
          mcpServers: fallbackSpec.mcpServers,
          bodyMarkdown: fallbackSpec.bodyMarkdown,
        },
      ],
      existingAgentUpdates: [],
      strippedCycleEdges: [],
    };

  return {
    plan: fallbackPlan,
    source: 'fallback',
    fallbackReason: cliError,
  };
}

export async function generateAgentWithGemini(
  userPrompt: string,
  snapshot: WorkspaceSnapshot,
  explicitParentId?: string | null
): Promise<GenerateAgentResult> {
  const fullPrompt = buildAgentGenerationPrompt(userPrompt, snapshot, explicitParentId);

  const lmRaw = await tryVsCodeLm(fullPrompt);
  if (lmRaw) {
    const spec = parseGeneratedAgentJson(lmRaw, userPrompt, snapshot, explicitParentId);
    if (spec) {
      return { spec, source: 'vscode-lm' };
    }
  }

  let cliError: string | undefined;
  try {
    const cliRaw = await tryAgyCli(fullPrompt, snapshot.workspaceRoot);
    const spec = parseGeneratedAgentJson(cliRaw, userPrompt, snapshot, explicitParentId);
    if (spec) {
      return { spec, source: 'agy-gemini' };
    }
    cliError = 'Gemini returned an unrecognized response format.';
  } catch (err) {
    cliError = err instanceof Error ? err.message : String(err);
  }

  return {
    spec: buildFallbackAgentSpec(userPrompt, snapshot, explicitParentId),
    source: 'fallback',
    fallbackReason: cliError,
  };
}

export interface RefineAgentResult {
  proposedContent: string;
  source: 'vscode-lm' | 'agy-gemini' | 'fallback' | 'error';
  aiFailed?: boolean;
  diagnosticError?: string;
  fallbackReason?: string;
  needsUpdate: boolean;
  assessment: string;
  recommendedSkills: RecommendedSkillSuggestion[];
  teamworkNotes: string[];
}

function tokenizeRefineText(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_-]+/)
    .map((t) => t.replace(/^[-_]+|[-_]+$/g, ''))
    .filter((t) => t.length >= 3);
}

export function findCandidateSkillsForAgent(
  agent: AgentNode,
  snapshot: WorkspaceSnapshot,
  maxResults = 12
): Array<{ skill: SkillInfo; score: number }> {
  const attachedPaths = new Set((agent.skills || []).map((s) => s.relativePath));
  const attachedIds = new Set((agent.skills || []).map((s) => s.id));

  const queryTerms = new Set<string>(
    tokenizeRefineText([agent.id, agent.name, agent.role, agent.rawContent || ''].join(' '))
  );

  // Add role/domain teamwork hints
  if (agent.role === 'orchestrator') {
    ['orchestrate', 'planning', 'review', 'workflow', 'architecture', 'delegation'].forEach((t) =>
      queryTerms.add(t)
    );
  } else if (agent.role === 'auditor') {
    ['audit', 'security', 'review', 'testing', 'verification', 'compliance'].forEach((t) =>
      queryTerms.add(t)
    );
  } else {
    ['testing', 'code', 'quality', 'patterns', 'debugging', 'refactor'].forEach((t) =>
      queryTerms.add(t)
    );
  }

  const seenPaths = new Set<string>();
  const pool: SkillInfo[] = [];
  for (const s of [...(snapshot.allSkills || []), ...(snapshot.globalSkills || [])]) {
    if (seenPaths.has(s.relativePath) || attachedPaths.has(s.relativePath) || attachedIds.has(s.id)) {
      continue;
    }
    seenPaths.add(s.relativePath);
    pool.push(s);
  }

  const scored: Array<{ skill: SkillInfo; score: number }> = [];
  for (const skill of pool) {
    const skillText = `${skill.id} ${skill.name} ${skill.category} ${skill.description}`.toLowerCase();
    let score = skill.scope === 'workspace' ? 1.5 : 0;
    for (const term of queryTerms) {
      if (skillText.includes(term)) {
        score += skill.id.toLowerCase().includes(term) ? 3 : 1.5;
      }
    }
    if (score > 1) {
      scored.push({ skill, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.skill.id.localeCompare(b.skill.id));
  return scored.slice(0, maxResults);
}

export function buildAgentRefinementPrompt(
  agent: AgentNode,
  snapshot: WorkspaceSnapshot,
  rulesContent?: string,
  stackProfile?: WorkspaceStackProfile
): string {
  const mcpCatalog = buildMcpCatalog(snapshot).entries;
  const workspaceSkills = (snapshot.allSkills || [])
    .filter((s) => s.exists !== false && (!stackProfile || !detectSkillStackMismatch(s, stackProfile).mismatched))
    .slice(0, 20)
    .map((s) => ({
      relativePath: s.relativePath,
      name: s.name,
      category: s.category,
      scope: s.scope || 'workspace',
      estimatedTokens: s.tokenEstimate ?? estimateSkillTokens(s),
      description: s.description,
    }));

  const candidateSkills = findCandidateSkillsForAgent(agent, snapshot, 20)
    .filter(({ skill }) => !stackProfile || !detectSkillStackMismatch(skill, stackProfile).mismatched)
    .slice(0, 15)
    .map(({ skill }) => ({
      relativePath: skill.relativePath,
      name: skill.name,
      category: skill.category,
      scope: skill.scope || 'workspace',
      estimatedTokens: skill.tokenEstimate ?? estimateSkillTokens(skill),
      description: skill.description,
    }));

  const attachedSkillBreakdown = (agent.skills || []).map((s) => {
    const tokens = s.tokenEstimate ?? estimateSkillTokens(s);
    const mismatch = stackProfile ? detectSkillStackMismatch(s, stackProfile) : { mismatched: false };
    return {
      relativePath: s.relativePath,
      scope: s.scope || 'workspace',
      tokens,
      bloated: s.scope === 'global' && tokens > 2500,
      ...(mismatch.mismatched ? { stackMismatch: mismatch.reason } : {}),
    };
  });

  const orgChart = snapshot.agents.map((a) => ({
    id: a.id,
    name: a.name,
    role: a.role,
    supervised_by: a.supervisedBy,
    delegates_to: a.delegatesTo,
    collaborates_with: a.collaboratesWith || [],
    feedback_loops: a.feedbackLoops || [],
  }));

  const targetMaxTokens = agent.role === 'orchestrator' ? 2500 : 4000;

  return [
    'You are a Principal Antigravity multi-agent architect auditing and refining a single agent definition (.md).',
    'Optimize holistically across relationships, skills, MCP servers, token budget, and Markdown instructions:',
    '1. Strict Topology & Connections (`supervised_by`, `delegates_to`, `collaborates_with`, `feedback_loops`):',
    '   - MULTI-TIER QA AWARENESS: NEVER wire a `worker` directly to a department/release-level `auditor` (e.g. `development-qa-tester`) if it already has a bounded `feedback_loops` gate to a squad/platform `auditor` (e.g. `web-qa-tester`, `mobile-qa-tester`). Only flag unverified if ZERO path to any auditor exists.',
    '   - NO DUPLICATE WIRES: never place the same target agent in both `collaborates_with` and `feedback_loops`.',
    '   - NO BOSS-BYPASS WIRES: remove any `collaborates_with` edge that bypasses `supervised_by` to message a higher-level ancestor manager directly.',
    '   - NO AUDITOR-TO-AUDITOR CODE-REVISION LOOPS: auditors do not write code; use `route_fix_and_reverify` or route to the responsible orchestrator, always bounded `max_retries`: 1..10.',
    '   - SMART CYCLE GUARD: keep `delegates_to` strictly acyclic (no circular delegations or self-loops).',
    '2. Workspace Stack & Budget-Aware Skills (1–2 focused skills max):',
    '   - Remove any attached skill flagged with `stackMismatch` (library/framework absent from workspace manifests).',
    `   - Target <${targetMaxTokens} total tokens (${agent.role === 'orchestrator' ? '<2.5k for orchestrators' : '<4k green for workers/auditors'}; flag >8k amber / >12k red).`,
    '   - Cap skills to 1–2 focused skills directly needed from the provided Workspace/Candidate catalogs. Never invent nonexistent paths.',
    '   - Never auto-attach `context-mode` to orchestrators or pure database-MCP agents; keep it strictly opt-in for heavy shell/build/test workers or auditors.',
    '   - If an attached Computer `SKILL.md` is bloated (>2,500 tok), note in `teamworkNotes` that it should be cloned to workspace and compressed into a ~300–600 tok rules checklist.',
    '3. Least-Privilege MCP Selection:',
    '   - Attach only MCP server IDs genuinely required from the provided MCP catalog (keep orchestrators lightweight).',
    '4. Structured Markdown Prompt Code (`.md` Body):',
    '   - Structure instructions with clear `Scope & Non-Overlap`, `Expected Inputs`, `Responsibilities`, and `Outputs & Escalation` aligned with `.antigravity/rules.md`.',
    '',
    'Respond ONLY with a single valid JSON object (no markdown fences or commentary outside JSON) matching this exact schema:',
    '{',
    '  "needsUpdate": boolean,',
    '  "assessment": "1-2 concise sentences explaining what changed in Relations, Skills & Tokens, MCPs, and Prompt",',
    '  "teamworkNotes": ["concise bullet of relation, stack, token, MCP, or prompt improvement"],',
    '  "recommendedSkills": [',
    '    { "relativePath": "exact relativePath from Candidate skills", "reason": "short explanation of how it improves tasks or teamwork" }',
    '  ],',
    '  "proposedContent": "complete updated Markdown file content starting with ---"',
    '}',
    '',
    `Detected Workspace Tech Stack: ${JSON.stringify(
      stackProfile
        ? {
            manifests: stackProfile.manifestsFound,
            languages: stackProfile.languages,
            frameworks: stackProfile.frameworks,
            summary: formatStackSummaryList(stackProfile),
          }
        : { manifests: [], languages: [], frameworks: [] }
    )}`,
    `Target agent: ${JSON.stringify({
      id: agent.id,
      name: agent.name,
      role: agent.role,
      model: agent.model || 'auto',
      tokenBreakdown: {
        totalTokens: agent.tokenEstimate?.totalTokens ?? 0,
        promptTokens: agent.tokenEstimate?.promptTokens ?? 0,
        skillsTokens: agent.tokenEstimate?.skillsTokens ?? 0,
        mcpTokens: agent.tokenEstimate?.mcpTokens ?? 0,
        tier: agent.tokenEstimate?.tier ?? 'green',
        targetMaxTokens,
      },
      supervised_by: agent.supervisedBy,
      delegates_to: agent.delegatesTo,
      collaborates_with: agent.collaboratesWith || [],
      feedback_loops: agent.feedbackLoops || [],
      attachedSkills: attachedSkillBreakdown,
      mcp_servers: agent.mcpServers,
    })}`,
    `Full Workspace Org Chart: ${JSON.stringify(orgChart)}`,
    `Workspace Skills: ${JSON.stringify(workspaceSkills)}`,
    `Top Candidate Computer/Workspace Skills: ${JSON.stringify(candidateSkills)}`,
    `Available MCP Servers (Workspace + Computer): ${JSON.stringify(mcpCatalog)}`,
    `Workspace rules (.antigravity/rules.md):\n${rulesContent ? rulesContent.trim() : '(none)'}`,
    '',
    'Current agent Markdown file:',
    agent.rawContent,
  ].join('\n');
}

function stripOptionalMarkdownFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:markdown|md|json)?\r?\n([\s\S]*?)\r?\n```(?:\r?\n|$)/i.exec(trimmed);
  return match ? match[1].trim() + '\n' : trimmed + '\n';
}

export function parseRefinementResponse(
  rawResponse: string,
  agent: AgentNode,
  snapshot: WorkspaceSnapshot,
  stackProfile?: WorkspaceStackProfile
): Omit<RefineAgentResult, 'source' | 'fallbackReason'> | null {
  const stripped = stripOptionalMarkdownFence(rawResponse).trim();
  const knownSkillMap = new Map<string, SkillInfo>();
  for (const s of [...(snapshot.allSkills || []), ...(snapshot.globalSkills || [])]) {
    if (!knownSkillMap.has(s.relativePath)) {
      knownSkillMap.set(s.relativePath, s);
    }
  }
  const attachedPaths = new Set((agent.skills || []).map((s) => s.relativePath));

  const parsed = extractBalancedJsonObject(rawResponse);
  if (parsed) {
    const proposedRaw =
      typeof parsed.proposedContent === 'string' ? stripOptionalMarkdownFence(parsed.proposedContent) : '';
    if (proposedRaw && (proposedRaw.includes('#') || proposedRaw.startsWith('---'))) {
      const sanitizedProposed = sanitizeProposedAgentMarkdown(proposedRaw, agent, snapshot, stackProfile);
      const recommendedSkills: RecommendedSkillSuggestion[] = [];
      if (Array.isArray(parsed.recommendedSkills)) {
        for (const item of parsed.recommendedSkills) {
          if (!item || typeof item !== 'object') {
            continue;
          }
          const rec = item as Record<string, unknown>;
          const rel = typeof rec.relativePath === 'string' ? rec.relativePath.trim() : '';
          const skillMeta = knownSkillMap.get(rel);
          if (!skillMeta || attachedPaths.has(rel)) {
            continue;
          }
          if (stackProfile && detectSkillStackMismatch(skillMeta, stackProfile).mismatched) {
            continue;
          }
          recommendedSkills.push({
            relativePath: rel,
            name: skillMeta.name || skillMeta.id,
            reason:
              typeof rec.reason === 'string' && rec.reason.trim()
                ? rec.reason.trim()
                : skillMeta.description || 'Complements agent capabilities.',
          });
          if (recommendedSkills.length >= 2) {
            break;
          }
        }
      }

      const teamworkNotes = Array.isArray(parsed.teamworkNotes)
        ? parsed.teamworkNotes
            .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
            .map((n) => n.trim())
            .slice(0, 6)
        : [];

      const hasDiff = sanitizedProposed.trim() !== (agent.rawContent || '').trim();
      const needsUpdate = typeof parsed.needsUpdate === 'boolean' ? parsed.needsUpdate : hasDiff;
      const assessment =
        typeof parsed.assessment === 'string' && parsed.assessment.trim()
          ? parsed.assessment.trim()
          : hasDiff
            ? 'Refined agent relationships, skills, MCPs, and structured instructions.'
            : 'Agent instructions already look solid for its role.';

      return {
        proposedContent: sanitizedProposed,
        needsUpdate,
        assessment,
        recommendedSkills,
        teamworkNotes,
      };
    }
  }

  if (stripped.includes('#') || stripped.startsWith('---')) {
    const proposed = sanitizeProposedAgentMarkdown(stripped + '\n', agent, snapshot, stackProfile);
    const candidates = findCandidateSkillsForAgent(agent, snapshot, 6)
      .filter(({ skill }) => !stackProfile || !detectSkillStackMismatch(skill, stackProfile).mismatched)
      .slice(0, 2)
      .map(({ skill }) => ({
        relativePath: skill.relativePath,
        name: skill.name || skill.id,
        reason: skill.description || `Matches ${agent.role} tasks (${skill.category}).`,
      }));
    const hasDiff = proposed.trim() !== (agent.rawContent || '').trim();
    return {
      proposedContent: proposed,
      needsUpdate: hasDiff,
      assessment: hasDiff
        ? 'Updated agent prompt for task clarity and teamwork handoffs.'
        : 'Agent instructions already look well structured.',
      recommendedSkills: candidates,
      teamworkNotes: [],
    };
  }

  return null;
}

export function buildFallbackRefinementAnalysis(
  agent: AgentNode,
  snapshot: WorkspaceSnapshot,
  rulesContent?: string
): Omit<RefineAgentResult, 'source' | 'fallbackReason'> {
  const raw = (agent.rawContent || '').trimEnd();
  const additions: string[] = [];
  const teamworkNotes: string[] = [];

  if (!/##\s+Teamwork\b/i.test(raw)) {
    const teamLines: string[] = ['## Teamwork & Handoff Protocol'];
    if (agent.supervisedBy) {
      teamLines.push(
        `- Report structured status, changed files, and verification results back to supervisor \`${agent.supervisedBy}\`.`
      );
      teamworkNotes.push(`Added explicit completion & reporting contract for supervisor \`${agent.supervisedBy}\`.`);
    }
    if ((agent.delegatesTo || []).length > 0) {
      teamLines.push(
        `- Delegate scoped subtasks cleanly to: ${(agent.delegatesTo || []).map((d) => `\`${d}\``).join(', ')}.`
      );
      teamworkNotes.push('Clarified delegation scope and handoff inputs for subordinate agents.');
    }
    const auditor = snapshot.agents.find((a) => a.id !== agent.id && a.role === 'auditor');
    if (agent.role === 'worker' && auditor) {
      teamLines.push(
        `- Flag security, schema, or auth boundary changes for review by \`${auditor.id}\`.`
      );
      teamworkNotes.push(`Added escalation path to auditor \`${auditor.id}\` for high-risk edits.`);
    }
    if (teamLines.length === 1) {
      teamLines.push('- Keep inputs/outputs concise and self-contained so upstream callers can verify results.');
      teamworkNotes.push('Added clear input/output handoff boundaries.');
    }
    additions.push(...teamLines);
  }

  if (!/##\s+Verification\b/i.test(raw)) {
    additions.push(
      '',
      '## Verification & Task Guardrails',
      '- Verify all outputs against scoped requirements and workspace rules before reporting completion.',
      '- Do not modify files outside your assigned responsibility without explicit supervisor delegation.'
    );
    teamworkNotes.push('Added verification & scope-boundary guardrails.');
  }

  if (rulesContent && !/rules\.md/i.test(raw)) {
    const firstRuleLine = rulesContent
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /^[-*+]\s+/.test(l));
    if (firstRuleLine) {
      additions.push(
        '',
        '## Workspace Rules Alignment',
        `- Adhere strictly to \`.antigravity/rules.md\` (${firstRuleLine.replace(/^[-*+]\s+/, '')}).`
      );
      teamworkNotes.push('Linked prompt instructions to `.antigravity/rules.md` guardrails.');
    }
  }

  if ((agent.skills || []).length > 0 && !/##\s+Scoped Skills/i.test(raw)) {
    additions.push(
      '',
      '## Scoped Skills Usage',
      ...agent.skills.map((s) => `- Apply \`${s.relativePath}\`: ${s.description || s.name}`)
    );
  }

  const recommendedSkills = findCandidateSkillsForAgent(agent, snapshot, 3).map(({ skill }) => ({
    relativePath: skill.relativePath,
    name: skill.name || skill.id,
    reason: skill.description || `Matches ${agent.role} tasks (${skill.category}).`,
  }));

  const rawProposed =
    additions.length === 0 ? raw + '\n' : `${raw}\n\n${additions.join('\n').trim()}\n`;
  const proposedContent = sanitizeProposedAgentMarkdown(rawProposed, agent, snapshot);
  const needsUpdate = proposedContent.trim() !== (agent.rawContent || '').trim();
  const assessment = needsUpdate
    ? 'Updates recommended to strengthen teamwork handoffs, verification guardrails, and task clarity.'
    : recommendedSkills.length > 0
      ? 'Prompt structure looks solid; consider attaching the recommended skills below to boost task quality.'
      : 'Agent instructions already cover teamwork, verification, and scoped skills.';

  return {
    proposedContent,
    needsUpdate,
    assessment,
    recommendedSkills,
    teamworkNotes,
  };
}

export function buildFallbackRefinedMarkdown(
  agent: AgentNode,
  snapshot: WorkspaceSnapshot,
  rulesContent?: string
): string {
  return buildFallbackRefinementAnalysis(agent, snapshot, rulesContent).proposedContent;
}

export async function refineAgentWithGemini(
  agent: AgentNode,
  snapshot: WorkspaceSnapshot,
  rulesContent?: string,
  transports?: {
    lmFn?: (prompt: string) => Promise<string | null>;
    cliFn?: (prompt: string, workspaceRoot: string) => Promise<string>;
  },
  options?: { allowFallback?: boolean }
): Promise<RefineAgentResult> {
  const stackProfile = await detectWorkspaceStack(snapshot.workspaceRoot);

  if (options?.allowFallback && !transports) {
    const fallback = buildFallbackRefinementAnalysis(agent, snapshot, rulesContent);
    return {
      ...fallback,
      proposedContent: sanitizeProposedAgentMarkdown(fallback.proposedContent, agent, snapshot, stackProfile),
      source: 'fallback',
    };
  }

  const prompt = buildAgentRefinementPrompt(agent, snapshot, rulesContent, stackProfile);
  const repairPrompt = (badRaw: string) =>
    [
      'Your previous response could not be parsed as valid JSON matching the required schema.',
      'Return ONLY a single valid JSON object (no markdown fences, no commentary) with keys: needsUpdate, assessment, teamworkNotes, recommendedSkills, proposedContent.',
      'Previous invalid response snippet:',
      badRaw.slice(0, 1200),
    ].join('\n');

  const errors: string[] = [];

  // 1. VS Code Language Model API (with 1-shot JSON repair retry)
  if (transports?.lmFn) {
    try {
      const lmRaw = await transports.lmFn(prompt);
      if (lmRaw) {
        const parsedLm = parseRefinementResponse(lmRaw, agent, snapshot, stackProfile);
        if (parsedLm) {
          return { ...parsedLm, source: 'vscode-lm' };
        }
        // Retry once on malformed JSON
        const retryRaw = await transports.lmFn(repairPrompt(lmRaw));
        if (retryRaw) {
          const parsedRetry = parseRefinementResponse(retryRaw, agent, snapshot, stackProfile);
          if (parsedRetry) {
            return { ...parsedRetry, source: 'vscode-lm' };
          }
        }
        errors.push('VS Code LM returned malformed JSON (failed after 1 retry).');
      } else {
        errors.push('VS Code LM returned no response.');
      }
    } catch (err) {
      errors.push(`VS Code LM failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    const lmRes = await tryVsCodeLmDetailed(prompt, 90_000);
    if (lmRes.text) {
      const parsedLm = parseRefinementResponse(lmRes.text, agent, snapshot, stackProfile);
      if (parsedLm) {
        return { ...parsedLm, source: 'vscode-lm' };
      }
      const retryRes = await tryVsCodeLmDetailed(repairPrompt(lmRes.text), 60_000);
      if (retryRes.text) {
        const parsedRetry = parseRefinementResponse(retryRes.text, agent, snapshot, stackProfile);
        if (parsedRetry) {
          return { ...parsedRetry, source: 'vscode-lm' };
        }
      }
      errors.push('VS Code LM returned malformed JSON (failed after 1 retry).');
    } else if (lmRes.error) {
      errors.push(lmRes.error);
    }
  }

  // 2. Antigravity CLI over stdin (with 1-shot JSON repair retry)
  const cliCaller = transports?.cliFn ?? tryAgyCli;
  try {
    const cliRaw = await cliCaller(prompt, snapshot.workspaceRoot);
    if (cliRaw) {
      const parsedCli = parseRefinementResponse(cliRaw, agent, snapshot, stackProfile);
      if (parsedCli) {
        return { ...parsedCli, source: 'agy-gemini' };
      }
      const retryCliRaw = await cliCaller(repairPrompt(cliRaw), snapshot.workspaceRoot);
      if (retryCliRaw) {
        const parsedRetryCli = parseRefinementResponse(retryCliRaw, agent, snapshot, stackProfile);
        if (parsedRetryCli) {
          return { ...parsedRetryCli, source: 'agy-gemini' };
        }
      }
      errors.push('Antigravity CLI returned malformed refinement output (failed after 1 retry).');
    } else {
      errors.push('Antigravity CLI returned empty output.');
    }
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  const diagnosticError = errors.filter(Boolean).join(' | ') || 'AI refinement failed.';

  if (options?.allowFallback) {
    const fallback = buildFallbackRefinementAnalysis(agent, snapshot, rulesContent);
    return {
      ...fallback,
      proposedContent: sanitizeProposedAgentMarkdown(fallback.proposedContent, agent, snapshot, stackProfile),
      source: 'fallback',
      fallbackReason: diagnosticError,
    };
  }

  return {
    proposedContent: agent.rawContent,
    source: 'error',
    aiFailed: true,
    diagnosticError,
    fallbackReason: diagnosticError,
    needsUpdate: false,
    assessment: 'AI refinement could not complete. Retry AI Refine or explicitly run the offline heuristic audit.',
    recommendedSkills: [],
    teamworkNotes: [],
  };
}

export interface GenerateRulesResult {
  rulesContent: string;
  source: 'vscode-lm' | 'agy-gemini' | 'fallback';
  fallbackReason?: string;
}

export function buildRulesGenerationPrompt(
  userPrompt: string,
  snapshot: WorkspaceSnapshot,
  existingRulesContent?: string
): string {
  const agentsSummary = snapshot.agents.map((a) => ({
    id: a.id,
    name: a.name,
    role: a.role,
    mcps: a.mcpServers,
  }));

  return [
    'You are an Antigravity multi-agent governance architect maintaining `.antigravity/rules.md`.',
    'Create or update `.antigravity/rules.md` in clean Markdown according to the user request.',
    'REQUIREMENTS:',
    '- Use clear `# Section Headings` and concise `- Bullet point` rules so Swarmcraft Studio can parse every rule into interactive guardrail chips.',
    '- Preserve relevant existing rules unless the user explicitly asks to replace or remove them.',
    '- Return ONLY the complete Markdown content of `rules.md` (no wrapping ```markdown fence or commentary).',
    '',
    `Workspace agents: ${JSON.stringify(agentsSummary)}`,
    `Existing rules.md:\n${existingRulesContent && existingRulesContent.trim() ? existingRulesContent.trim() : '(none yet)'}`,
    '',
    `User request: ${userPrompt.trim()}`,
  ].join('\n');
}

export function buildFallbackRulesMarkdown(
  userPrompt: string,
  existingRulesContent?: string
): string {
  const cleanPrompt = userPrompt.trim();
  const clauses = cleanPrompt
    .split(/(?:\r?\n|[.;])+(?:\s+and\s+)?/i)
    .map((s) => s.replace(/^[-*+\d.)\s]+/, '').trim())
    .filter((s) => s.length >= 4);

  const bullets = (clauses.length > 0 ? clauses : [cleanPrompt]).map((c) => `- ${c.charAt(0).toUpperCase() + c.slice(1)}`);
  const base = (existingRulesContent || '').trim();

  if (!base) {
    return [
      '# Workspace Rules',
      '',
      '## Project Guardrails',
      ...bullets,
      '',
    ].join('\n');
  }

  return [
    base,
    '',
    '## Added Rules',
    ...bullets,
    '',
  ].join('\n');
}

export async function generateRulesWithGemini(
  userPrompt: string,
  snapshot: WorkspaceSnapshot,
  existingRulesContent?: string,
  options?: {
    lmCall?: (fullPrompt: string) => Promise<string | null>;
    cliCall?: (fullPrompt: string, cwd?: string) => Promise<string>;
  }
): Promise<GenerateRulesResult> {
  const cleanPrompt = userPrompt.trim();
  if (!cleanPrompt) {
    throw new Error('Describe the rules you want to add or update first.');
  }

  const prompt = buildRulesGenerationPrompt(cleanPrompt, snapshot, existingRulesContent);
  const lmCaller = options?.lmCall ?? tryVsCodeLm;
  const cliCaller = options?.cliCall ?? tryAgyCli;

  const lmRaw = await lmCaller(prompt);
  if (lmRaw) {
    const cleaned = stripOptionalMarkdownFence(lmRaw);
    if (cleaned.includes('#') || /^[-*+]\s+/m.test(cleaned)) {
      return { rulesContent: cleaned, source: 'vscode-lm' };
    }
  }

  let cliError: string | undefined;
  try {
    const cliRaw = await cliCaller(prompt, snapshot.workspaceRoot);
    const cleaned = stripOptionalMarkdownFence(cliRaw);
    if (cleaned.includes('#') || /^[-*+]\s+/m.test(cleaned)) {
      return { rulesContent: cleaned, source: 'agy-gemini' };
    }
    cliError = 'Gemini returned an unexpected rules.md format.';
  } catch (err) {
    cliError = err instanceof Error ? err.message : String(err);
  }

  return {
    rulesContent: buildFallbackRulesMarkdown(cleanPrompt, existingRulesContent),
    source: 'fallback',
    fallbackReason: cliError,
  };
}
