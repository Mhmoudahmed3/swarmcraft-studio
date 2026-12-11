import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import {
  AgentNode,
  AgentRole,
  FeedbackLoopEdge,
  NormalizedAgentSpec,
  NormalizedGenerationPlan,
  PersistGeneratedTeamResult,
  StudioGroupFrame,
} from '../types';
import { wouldCreateCycle } from '../graph/topologyBuilder';
import {
  addGeneratedTeamGroupFrame,
  readStudioLayout,
  writeStudioLayout,
} from './layoutManager';
import {
  extractFrontmatter,
  normalizePosixPath,
  parseAgentFile,
  scanWorkspace,
} from './workspaceScanner';

export class CycleDetectionError extends Error {
  public readonly cyclePath?: string[];

  constructor(message: string, cyclePath?: string[]) {
    super(message);
    this.name = 'CycleDetectionError';
    this.cyclePath = cyclePath;
  }
}

export interface WriterOptions {
  agentsDirectory?: string;
  skillsDirectory?: string;
  includeGlobalSkills?: boolean;
  homeDir?: string;
}

const SAFE_SLUG_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const FRONTMATTER_SPLIT_REGEX = /^---\r?\n([\s\S]*?)\r?\n---([\s\S]*)$/;
const EMPTY_FRONTMATTER_SPLIT_REGEX = /^---\r?\n---([\s\S]*)$/;

function validateSlug(rawSlug: string, label: string): string {
  const trimmed = rawSlug.trim();
  if (!trimmed || !SAFE_SLUG_SEGMENT.test(trimmed)) {
    throw new Error(`Invalid ${label}: "${rawSlug}". Use alphanumeric characters, "-" or "_".`);
  }
  return trimmed.toLowerCase();
}

function validateSafeRelativePath(workspaceRoot: string, rawRelPath: string): {
  normalized: string;
  absolutePath: string;
} {
  const rawTrimmed = rawRelPath.trim();
  if (!rawTrimmed) {
    throw new Error('Relative path must not be empty.');
  }
  if (path.isAbsolute(rawTrimmed) || /^[a-zA-Z]:/.test(rawTrimmed) || rawTrimmed.startsWith('/')) {
    throw new Error(`Path must be workspace-relative: "${rawRelPath}"`);
  }

  const normalized = normalizePosixPath(rawTrimmed);
  if (!normalized || normalized === '.') {
    throw new Error(`Invalid workspace-relative path: "${rawRelPath}"`);
  }

  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..' || seg === '')) {
    throw new Error(`Path traversal is not allowed: "${rawRelPath}"`);
  }

  const resolvedRoot = path.resolve(workspaceRoot);
  const absolutePath = path.resolve(resolvedRoot, normalized);
  const rel = path.relative(resolvedRoot, absolutePath);

  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Resolved path escapes workspace root: "${rawRelPath}"`);
  }

  return { normalized, absolutePath };
}

function validateAssignableSkillPath(
  workspaceRoot: string,
  rawSkillPath: string,
  homeDir = os.homedir()
): { normalized: string; absolutePath: string } {
  const trimmed = normalizePosixPath(rawSkillPath.trim());
  if (trimmed.startsWith('~/')) {
    const relUnderHome = trimmed.slice(2);
    const { normalized, absolutePath } = validateSafeRelativePath(homeDir, relUnderHome);
    return { normalized: `~/${normalized}`, absolutePath };
  }
  return validateSafeRelativePath(workspaceRoot, rawSkillPath);
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

export async function findAgentOrThrow(
  workspaceRoot: string,
  agentId: string,
  options?: WriterOptions
): Promise<{ agent: AgentNode; parsedSelf: AgentNode }> {
  const normalizedId = agentId.trim().toLowerCase();
  const snapshot = await scanWorkspace(workspaceRoot, options);
  const agent = snapshot.agents.find((a) => a.id === normalizedId);
  if (!agent) {
    throw new Error(`Agent "${agentId}" not found in workspace.`);
  }
  const parsedSelf = parseAgentFile(
    agent.absolutePath,
    agent.relativePath,
    agent.rawContent,
    snapshot.workspaceRoot,
    snapshot.allSkills,
    snapshot.skillsDir,
    snapshot.globalSkills,
    options?.homeDir || os.homedir()
  );
  return { agent, parsedSelf };
}

export function quoteColonModelInYaml(yamlText: string): string {
  return yamlText.replace(
    /^([ \t]*model:[ \t]*)(?!['"])([^\r\n#]+?)([ \t]*(?:#[^\r\n]*)?)$/gm,
    (_full, prefix: string, rawVal: string, suffix: string) => {
      const trimmed = rawVal.trim();
      if (!trimmed.includes(':')) {
        return `${prefix}${rawVal}${suffix}`;
      }
      const escaped = trimmed.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      return `${prefix}"${escaped}"${suffix}`;
    }
  );
}

function serializeYamlFrontmatter(
  data: Record<string, unknown>,
  eol: string,
  afterClosing: string
): string {
  const keys = Object.keys(data);
  if (keys.length === 0) {
    return `---${eol}---${afterClosing}`;
  }
  const dumped = quoteColonModelInYaml(
    yaml
      .dump(data, {
        lineWidth: -1,
        noRefs: true,
        sortKeys: false,
      })
      .replace(/\r?\n/g, eol)
      .replace(/(?:\r?\n)+$/, '')
  );

  return `---${eol}${dumped}${eol}---${afterClosing}`;
}

export function buildSeededFrontmatterUpdate(
  rawContent: string,
  parsedSelf: AgentNode,
  mutate: (data: Record<string, unknown>) => void
): string {
  const eol = rawContent.includes('\r\n') ? '\r\n' : '\n';
  const match = FRONTMATTER_SPLIT_REGEX.exec(rawContent);
  const emptyMatch = !match ? EMPTY_FRONTMATTER_SPLIT_REGEX.exec(rawContent) : null;

  if (match || emptyMatch) {
    const afterClosing = match ? match[2] : emptyMatch![1];
    const { data } = extractFrontmatter(rawContent);
    const cloned: Record<string, unknown> = { ...data };
    mutate(cloned);
    return serializeYamlFrontmatter(cloned, eol, afterClosing);
  }

  // Prose-only file (no YAML frontmatter yet): seed prose-extracted fields before mutating
  const seeded: Record<string, unknown> = {
    name: parsedSelf.name,
    role: parsedSelf.role,
  };
  if (parsedSelf.model && parsedSelf.model !== 'auto') {
    seeded.model = parsedSelf.model;
  }
  if (parsedSelf.supervisedBy !== null) {
    seeded.supervised_by = parsedSelf.supervisedBy;
  }
  if (parsedSelf.delegatesTo.length > 0) {
    seeded.delegates_to = parsedSelf.delegatesTo.map((targetId) => {
      const cond = parsedSelf.delegationConditions?.[targetId];
      return cond ? { target: targetId, condition: cond } : targetId;
    });
  }
  if (parsedSelf.collaboratesWith && parsedSelf.collaboratesWith.length > 0) {
    seeded.collaborates_with = [...parsedSelf.collaboratesWith];
  }
  if (parsedSelf.feedbackLoops && parsedSelf.feedbackLoops.length > 0) {
    seeded.feedback_loops = serializeFeedbackLoopEntries(parsedSelf.feedbackLoops);
  }
  if (parsedSelf.skills.length > 0) {
    seeded.skills = parsedSelf.skills.map((s) => s.relativePath);
  }
  if (parsedSelf.mcpServers.length > 0) {
    seeded.mcp_servers = [...parsedSelf.mcpServers];
  }

  mutate(seeded);

  const trimmedBody = rawContent.replace(/^(?:\r?\n)+/, '');
  const separator = trimmedBody ? `${eol}${eol}` : eol;
  return serializeYamlFrontmatter(seeded, eol, `${separator}${trimmedBody}`);
}

interface DelegationEntry {
  raw: string | Record<string, unknown>;
  targetId: string;
  condition?: string;
}

export function readDelegationListField(
  data: Record<string, unknown>,
  fallbackTargets: string[],
  fallbackConditions?: Record<string, string>
): { keyToWrite: string; entries: DelegationEntry[] } {
  const hasSnake = data.delegates_to !== undefined;
  const hasCamel = data.delegatesTo !== undefined;
  const keyToWrite = hasCamel && !hasSnake ? 'delegatesTo' : 'delegates_to';

  if (!hasSnake && !hasCamel) {
    return {
      keyToWrite,
      entries: fallbackTargets.map((targetId) => {
        const cond = fallbackConditions?.[targetId];
        return cond
          ? { raw: { target: targetId, condition: cond }, targetId, condition: cond }
          : { raw: targetId, targetId };
      }),
    };
  }

  const raw = hasSnake ? data.delegates_to : data.delegatesTo;
  const rawList = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
  const entries: DelegationEntry[] = [];

  for (const item of rawList) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      const targetId = normalizeAgentRefEntry(trimmed);
      if (targetId) {
        entries.push({ raw: trimmed, targetId });
      }
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      const rawTarget =
        typeof obj.target === 'string'
          ? obj.target
          : typeof obj.agent === 'string'
            ? obj.agent
            : typeof obj.id === 'string'
              ? obj.id
              : '';
      const targetId = normalizeAgentRefEntry(rawTarget);
      if (targetId) {
        const rawCond =
          typeof obj.condition === 'string'
            ? obj.condition
            : typeof obj.when === 'string'
              ? obj.when
              : undefined;
        const condition = rawCond && rawCond.trim() ? rawCond.trim() : undefined;
        entries.push({ raw: obj, targetId, condition });
      }
    }
  }

  return { keyToWrite, entries };
}

export function serializeDelegationEntries(entries: DelegationEntry[]): Array<string | Record<string, unknown>> {
  return entries.map((entry) => {
    if (entry.condition && entry.condition.trim()) {
      return {
        target: entry.targetId,
        condition: entry.condition.trim(),
      };
    }
    if (typeof entry.raw === 'string') {
      return entry.raw;
    }
    return entry.targetId;
  });
}

function readFeedbackLoopListField(
  data: Record<string, unknown>,
  fallbackLoops: FeedbackLoopEdge[]
): { keyToWrite: string; entries: FeedbackLoopEdge[] } {
  const hasSnake = data.feedback_loops !== undefined;
  const hasCamel = data.feedbackLoops !== undefined;
  const keyToWrite = hasCamel && !hasSnake ? 'feedbackLoops' : 'feedback_loops';

  if (!hasSnake && !hasCamel) {
    return {
      keyToWrite,
      entries: fallbackLoops.map((l) => ({ ...l })),
    };
  }

  const raw = hasSnake ? data.feedback_loops : data.feedbackLoops;
  const rawList = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  const entries: FeedbackLoopEdge[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }
    const obj = item as Record<string, unknown>;
    const rawTarget =
      typeof obj.target === 'string'
        ? obj.target
        : typeof obj.agent === 'string'
          ? obj.agent
          : typeof obj.to === 'string'
            ? obj.to
            : '';
    const target = normalizeAgentRefEntry(rawTarget);
    if (!target) {
      continue;
    }
    const trigger =
      typeof obj.trigger === 'string' && obj.trigger.trim()
        ? obj.trigger.trim()
        : typeof obj.condition === 'string' && obj.condition.trim()
          ? obj.condition.trim()
          : 'on: review_needed';
    const action = typeof obj.action === 'string' && obj.action.trim() ? obj.action.trim() : undefined;
    const rawMax = obj.max_retries !== undefined ? obj.max_retries : obj.maxRetries;
    const maxRetries =
      typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax > 0
        ? Math.floor(rawMax)
        : undefined;
    const rawOnMax = obj.on_max_retries !== undefined ? obj.on_max_retries : obj.onMaxRetries;
    const onMaxRetries =
      rawOnMax === 'halt' || rawOnMax === 'escalate_to_supervisor' ? rawOnMax : undefined;

    entries.push({
      target,
      trigger,
      ...(action ? { action } : {}),
      ...(maxRetries !== undefined ? { maxRetries } : {}),
      ...(onMaxRetries ? { onMaxRetries } : {}),
    });
  }

  return { keyToWrite, entries };
}

function serializeFeedbackLoopEntries(entries: FeedbackLoopEdge[]): Array<Record<string, unknown>> {
  return entries.map((entry) => {
    const out: Record<string, unknown> = {
      target: entry.target,
      trigger: entry.trigger.trim(),
    };
    if (entry.action && entry.action.trim()) {
      out.action = entry.action.trim();
    }
    if (typeof entry.maxRetries === 'number' && Number.isFinite(entry.maxRetries) && entry.maxRetries > 0) {
      out.max_retries = Math.floor(entry.maxRetries);
    }
    if (entry.onMaxRetries) {
      out.on_max_retries = entry.onMaxRetries;
    }
    return out;
  });
}

export function readStringListField(
  data: Record<string, unknown>,
  snakeKey: string,
  camelKey: string,
  fallback: string[]
): { keyToWrite: string; values: string[] } {
  const hasSnake = data[snakeKey] !== undefined;
  const hasCamel = data[camelKey] !== undefined;
  const keyToWrite = hasCamel && !hasSnake ? camelKey : snakeKey;

  if (!hasSnake && !hasCamel) {
    return { keyToWrite, values: [...fallback] };
  }

  const raw = hasSnake ? data[snakeKey] : data[camelKey];
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return { keyToWrite, values: trimmed ? [trimmed] : [] };
  }
  if (Array.isArray(raw)) {
    return {
      keyToWrite,
      values: raw
        .filter((item): item is string => typeof item === 'string')
        .map((s) => s.trim())
        .filter(Boolean),
    };
  }
  return { keyToWrite, values: [] };
}

function deriveSlugFromSkillPath(skillRelPath: string): string {
  const norm = normalizePosixPath(skillRelPath);
  if (path.posix.basename(norm).toUpperCase() === 'SKILL.MD') {
    return path.posix.basename(path.posix.dirname(norm));
  }
  return path.posix.basename(norm, '.md');
}

function matchesSkillTarget(normEntry: string, normTarget: string, targetSlug: string): boolean {
  const entryIsPath = normEntry.includes('/');
  const targetIsPath = normTarget.includes('/');
  if (normEntry === normTarget) {
    return true;
  }
  if (!entryIsPath && normEntry === targetSlug) {
    return true;
  }
  if (!targetIsPath && deriveSlugFromSkillPath(normEntry) === normTarget) {
    return true;
  }
  return false;
}

function inferSkillCategoryFromText(text: string): string {
  const lower = text.toLowerCase();
  if (/(ui|ux|design|layout|component|frontend|figma)/.test(lower)) {
    return 'UI/UX';
  }
  if (/(css|tailwind|style|theme)/.test(lower)) {
    return 'Styling';
  }
  if (/(state|store|redux|zustand|context)/.test(lower)) {
    return 'State';
  }
  if (/(security|auth|oauth|jwt|rls|xss|pentest)/.test(lower)) {
    return 'Security';
  }
  if (/(db|database|sql|postgres|supabase|prisma)/.test(lower)) {
    return 'Database';
  }
  if (/(test|vitest|playwright|jest|qa|e2e)/.test(lower)) {
    return 'Testing';
  }
  if (/(backend|api|server|node|webhook)/.test(lower)) {
    return 'Backend';
  }
  return 'General';
}

export async function createAgent(
  workspaceRoot: string,
  payload: {
    id: string;
    name: string;
    role: AgentRole;
    parentId: string | null;
    model?: string;
    delegatesTo?: string[];
    skills?: string[];
    mcpServers?: string[];
    bodyMarkdown?: string;
  },
  options?: WriterOptions
): Promise<string> {
  const safeId = validateSlug(payload.id, 'agent id');
  const displayName = payload.name.trim() || safeId;
  const agentsDirRel = options?.agentsDirectory || '.antigravity/agents';
  const { absolutePath } = validateSafeRelativePath(
    workspaceRoot,
    `${normalizePosixPath(agentsDirRel)}/${safeId}.md`
  );

  const snapshot = await scanWorkspace(workspaceRoot, options);
  if (snapshot.agents.some((a) => a.id === safeId) || (await fileExists(absolutePath))) {
    throw new Error(`Agent "${safeId}" already exists.`);
  }

  let parentParsed: { agent: AgentNode; parsedSelf: AgentNode } | null = null;
  const parentId = payload.parentId ? payload.parentId.trim().toLowerCase() : null;
  if (parentId) {
    if (parentId === safeId) {
      throw new Error('An agent cannot supervise itself.');
    }
    parentParsed = await findAgentOrThrow(workspaceRoot, parentId, options);
  }

  const existingAgentIds = new Set(snapshot.agents.map((a) => a.id));
  const cleanDelegates = (payload.delegatesTo ?? [])
    .map((d) => d.trim().toLowerCase())
    .filter((d, idx, arr) => d && d !== safeId && existingAgentIds.has(d) && arr.indexOf(d) === idx);

  const homeDir = options?.homeDir || os.homedir();
  const cleanSkills: string[] = [];
  for (const s of payload.skills ?? []) {
    try {
      const { normalized } = validateAssignableSkillPath(workspaceRoot, s, homeDir);
      if (!cleanSkills.includes(normalized)) {
        cleanSkills.push(normalized);
      }
    } catch {
      // Skip invalid skill paths
    }
  }

  const cleanMcps = (payload.mcpServers ?? [])
    .map((m) => m.trim())
    .filter((m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx);

  const frontmatterObj: Record<string, unknown> = {
    name: displayName,
    role: payload.role,
  };
  if (payload.model && payload.model.trim() && payload.model.trim() !== 'auto') {
    frontmatterObj.model = payload.model.trim();
  }
  if (parentId) {
    frontmatterObj.supervised_by = parentId;
  }
  frontmatterObj.delegates_to = cleanDelegates;
  frontmatterObj.skills = cleanSkills;
  frontmatterObj.mcp_servers = cleanMcps;

  const customBody = payload.bodyMarkdown?.trim();
  const body = customBody
    ? `${customBody}\n`
    : `# Role: ${displayName}\n\n## Objective\nDefine the responsibilities and workflow for ${displayName}.\n`;
  const content = serializeYamlFrontmatter(frontmatterObj, '\n', `\n\n${body}`);

  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, content, 'utf8');

  if (parentParsed) {
    const { parsedSelf } = parentParsed;
    const updatedParent = buildSeededFrontmatterUpdate(
      parsedSelf.rawContent,
      parsedSelf,
      (data) => {
        const { keyToWrite, entries } = readDelegationListField(
          data,
          parsedSelf.delegatesTo,
          parsedSelf.delegationConditions
        );
        if (!entries.some((e) => e.targetId === safeId)) {
          entries.push({ raw: safeId, targetId: safeId });
        }
        data[keyToWrite] = serializeDelegationEntries(entries);
      }
    );
    await fs.writeFile(parsedSelf.absolutePath, updatedParent, 'utf8');
  }

  for (const childId of cleanDelegates) {
    const childSnap = snapshot.agents.find((a) => a.id === childId);
    if (childSnap && childSnap.supervisedBy === null) {
      const childParsed = await findAgentOrThrow(workspaceRoot, childId, options);
      const updatedChild = buildSeededFrontmatterUpdate(
        childParsed.parsedSelf.rawContent,
        childParsed.parsedSelf,
        (data) => {
          const key = data.supervisedBy !== undefined && data.supervised_by === undefined
            ? 'supervisedBy'
            : 'supervised_by';
          data[key] = safeId;
        }
      );
      await fs.writeFile(childParsed.parsedSelf.absolutePath, updatedChild, 'utf8');
    }
  }

  return absolutePath;
}

export async function writeGeneratedAgentsPlan(
  workspaceRoot: string,
  plan: NormalizedGenerationPlan,
  options?: WriterOptions
): Promise<PersistGeneratedTeamResult> {
  if (!plan || !Array.isArray(plan.agents) || plan.agents.length === 0) {
    throw new Error('Generation plan must include at least one agent.');
  }

  // Capture workspace snapshot BEFORE writing any new .md files
  const snapshotBefore = await scanWorkspace(workspaceRoot, options);
  const existingAgentIds = new Set(snapshotBefore.agents.map((a) => a.id.toLowerCase()));
  const agentsDirRel = normalizePosixPath(options?.agentsDirectory || '.antigravity/agents') || '.antigravity/agents';

  const plannedWrites: Array<{
    agent: NormalizedAgentSpec;
    safeId: string;
    absolutePath: string;
  }> = [];
  const seenBatchIds = new Set<string>();

  for (const agent of plan.agents) {
    const safeId = validateSlug(agent.id, 'agent id');
    if (seenBatchIds.has(safeId)) {
      throw new Error(`Duplicate agent id "${safeId}" in generation plan.`);
    }
    seenBatchIds.add(safeId);

    const { absolutePath } = validateSafeRelativePath(
      workspaceRoot,
      `${agentsDirRel}/${safeId}.md`
    );

    if (existingAgentIds.has(safeId) || (await fileExists(absolutePath))) {
      throw new Error(`Agent "${safeId}" already exists.`);
    }

    plannedWrites.push({ agent, safeId, absolutePath });
  }

  for (const update of plan.existingAgentUpdates || []) {
    const targetId = update.agentId.trim().toLowerCase();
    if (!targetId || !existingAgentIds.has(targetId)) {
      throw new Error(`Referenced existing agent "${update.agentId}" not found in workspace.`);
    }
  }

  const homeDir = options?.homeDir || os.homedir();
  const createdAgentIds: string[] = [];
  const createdPaths: string[] = [];

  for (const { agent, safeId, absolutePath } of plannedWrites) {
    const displayName = agent.name.trim() || safeId;
    const cleanSkills: string[] = [];
    for (const s of agent.skills ?? []) {
      try {
        const { normalized } = validateAssignableSkillPath(workspaceRoot, s, homeDir);
        if (!cleanSkills.includes(normalized)) {
          cleanSkills.push(normalized);
        }
      } catch {
        // Skip invalid skill paths
      }
    }

    const cleanMcps = (agent.mcpServers ?? [])
      .map((m) => m.trim())
      .filter((m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx);

    const cleanDelegates = (agent.delegatesTo ?? [])
      .map((d) => {
        const cleanTarget = d.target.trim().toLowerCase();
        const cleanCond = d.condition?.trim();
        return cleanCond ? { target: cleanTarget, condition: cleanCond } : cleanTarget;
      })
      .filter((entry) => {
        const targetId = typeof entry === 'string' ? entry : entry.target;
        return Boolean(targetId) && targetId !== safeId;
      });

    const cleanPeers = (agent.collaboratesWith ?? [])
      .map((p) => p.trim().toLowerCase())
      .filter((p, idx, arr) => Boolean(p) && p !== safeId && arr.indexOf(p) === idx);

    const frontmatterObj: Record<string, unknown> = {
      name: displayName,
      role: agent.role,
    };
    if (agent.model && agent.model.trim() && agent.model.trim() !== 'auto') {
      frontmatterObj.model = agent.model.trim();
    }
    if (agent.supervisedBy !== null && agent.supervisedBy.trim()) {
      frontmatterObj.supervised_by = agent.supervisedBy.trim().toLowerCase();
    }
    frontmatterObj.delegates_to = cleanDelegates;
    if (cleanPeers.length > 0) {
      frontmatterObj.collaborates_with = cleanPeers;
    }
    if (agent.feedbackLoops && agent.feedbackLoops.length > 0) {
      frontmatterObj.feedback_loops = serializeFeedbackLoopEntries(agent.feedbackLoops);
    }
    frontmatterObj.skills = cleanSkills;
    frontmatterObj.mcp_servers = cleanMcps;

    const customBody = agent.bodyMarkdown?.trim();
    const body = customBody
      ? `${customBody}\n`
      : `# Role: ${displayName}\n\n## Objective\nDefine the responsibilities and workflow for ${displayName}.\n`;
    const content = serializeYamlFrontmatter(frontmatterObj, '\n', `\n\n${body}`);

    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, content, 'utf8');

    createdAgentIds.push(safeId);
    createdPaths.push(absolutePath);
  }

  const updatedExistingIds: string[] = [];
  for (const update of plan.existingAgentUpdates || []) {
    const addDelegates = (update.addDelegatesTo || [])
      .map((id) => id.trim().toLowerCase())
      .filter(Boolean);
    const addPeers = (update.addCollaboratesWith || [])
      .map((id) => id.trim().toLowerCase())
      .filter(Boolean);
    if (addDelegates.length === 0 && addPeers.length === 0) {
      continue;
    }

    const { parsedSelf } = await findAgentOrThrow(workspaceRoot, update.agentId, options);
    const updatedContent = buildSeededFrontmatterUpdate(
      parsedSelf.rawContent,
      parsedSelf,
      (data) => {
        if (addDelegates.length > 0) {
          const { keyToWrite, entries } = readDelegationListField(
            data,
            parsedSelf.delegatesTo,
            parsedSelf.delegationConditions
          );
          for (const targetId of addDelegates) {
            if (!entries.some((e) => e.targetId === targetId)) {
              entries.push({ raw: targetId, targetId });
            }
          }
          data[keyToWrite] = serializeDelegationEntries(entries);
        }

        if (addPeers.length > 0) {
          const { keyToWrite, values } = readStringListField(
            data,
            'collaborates_with',
            'collaboratesWith',
            parsedSelf.collaboratesWith ?? []
          );
          const nextPeers = values.map((v) => normalizeAgentRefEntry(v)).filter(Boolean);
          for (const peerId of addPeers) {
            if (!nextPeers.includes(peerId)) {
              nextPeers.push(peerId);
            }
          }
          data[keyToWrite] = nextPeers;
        }
      }
    );

    await fs.writeFile(parsedSelf.absolutePath, updatedContent, 'utf8');
    updatedExistingIds.push(parsedSelf.id);
  }

  let layoutWritten = false;
  let groupFrame: StudioGroupFrame | undefined;
  if (plan.agents.length > 1) {
    const frameResult = await addGeneratedTeamGroupFrame(
      workspaceRoot,
      plan.groupName || 'Generated Team',
      plan.agents,
      snapshotBefore.agents.length
    );
    layoutWritten = true;
    groupFrame = frameResult.groupFrame;
  }

  // Count unique relationships created:
  // 1) Unique directed delegation edges across generated agents + queued existing-agent updates
  const delegationEdges = new Set<string>();
  for (const agent of plan.agents) {
    const agentId = agent.id.trim().toLowerCase();
    if (agent.supervisedBy) {
      const supId = agent.supervisedBy.trim().toLowerCase();
      if (supId && supId !== agentId) {
        delegationEdges.add(`${supId}->${agentId}`);
      }
    }
    for (const del of agent.delegatesTo || []) {
      const targetId = del.target.trim().toLowerCase();
      if (targetId && targetId !== agentId) {
        delegationEdges.add(`${agentId}->${targetId}`);
      }
    }
  }
  for (const update of plan.existingAgentUpdates || []) {
    const supId = update.agentId.trim().toLowerCase();
    for (const childId of update.addDelegatesTo || []) {
      const targetId = childId.trim().toLowerCase();
      if (supId && targetId && supId !== targetId) {
        delegationEdges.add(`${supId}->${targetId}`);
      }
    }
  }

  // 2) Deduplicated undirected peer pairs
  const peerPairs = new Set<string>();
  for (const agent of plan.agents) {
    const agentId = agent.id.trim().toLowerCase();
    for (const peer of agent.collaboratesWith || []) {
      const peerId = peer.trim().toLowerCase();
      if (peerId && peerId !== agentId) {
        peerPairs.add([agentId, peerId].sort().join('<->'));
      }
    }
  }
  for (const update of plan.existingAgentUpdates || []) {
    const agentId = update.agentId.trim().toLowerCase();
    for (const peer of update.addCollaboratesWith || []) {
      const peerId = peer.trim().toLowerCase();
      if (peerId && peerId !== agentId) {
        peerPairs.add([agentId, peerId].sort().join('<->'));
      }
    }
  }

  // 3) Feedback loops
  let feedbackLoopCount = 0;
  for (const agent of plan.agents) {
    feedbackLoopCount += (agent.feedbackLoops || []).length;
  }

  const relationshipCount = delegationEdges.size + peerPairs.size + feedbackLoopCount;


  return {
    createdAgentIds,
    createdPaths,
    updatedExistingIds,
    layoutWritten,
    ...(groupFrame ? { groupFrame } : {}),
    relationshipCount,
  };
}

function normalizeAgentRefEntry(raw: string): string {
  return normalizePosixPath(raw)
    .replace(/^@+/, '')
    .replace(/^(?:\.antigravity|\.agents|\.agent)\/agents\//i, '')
    .replace(/^agents\//i, '')
    .replace(/\.md$/i, '')
    .toLowerCase();
}

export async function setSupervisor(
  workspaceRoot: string,
  agentId: string,
  supervisorId: string | null,
  options?: WriterOptions
): Promise<void> {
  const safeId = agentId.trim().toLowerCase();
  const nextSup = supervisorId ? supervisorId.trim().toLowerCase() : null;
  if (nextSup === safeId) {
    throw new CycleDetectionError('An agent cannot supervise itself.', [safeId, safeId]);
  }

  const snapshot = await scanWorkspace(workspaceRoot, options);
  const targetAgent = snapshot.agents.find((a) => a.id === safeId);
  if (!targetAgent) {
    throw new Error(`Agent "${agentId}" not found in workspace.`);
  }
  if (nextSup !== null && !snapshot.agents.some((a) => a.id === nextSup)) {
    throw new Error(`Supervisor agent "${supervisorId}" not found in workspace.`);
  }

  if (nextSup !== null) {
    // Step 1 below removes prior supervisor edges into `safeId` from parents other than `nextSup`.
    const remainingEdges = snapshot.edges.filter(
      (edge) => !(edge.target === safeId && edge.source !== nextSup)
    );
    const cycleCheck = wouldCreateCycle(remainingEdges, nextSup, safeId);
    if (cycleCheck.hasCycle) {
      const pathLabel = (cycleCheck.cyclePath || [nextSup, safeId]).join(' → ');
      throw new CycleDetectionError(
        `Circular dependency blocked: connecting "${nextSup}" → "${safeId}" would create a cycle (${pathLabel}).`,
        cycleCheck.cyclePath
      );
    }
  }

  // 1. Remove `safeId` from delegates_to of any prior parent other than `nextSup`
  for (const candidate of snapshot.agents) {
    if (candidate.id === safeId || candidate.id === nextSup) {
      continue;
    }
    if (candidate.delegatesTo.includes(safeId)) {
      const { parsedSelf } = await findAgentOrThrow(workspaceRoot, candidate.id, options);
      const updated = buildSeededFrontmatterUpdate(parsedSelf.rawContent, parsedSelf, (data) => {
        const { keyToWrite, entries } = readDelegationListField(
          data,
          parsedSelf.delegatesTo,
          parsedSelf.delegationConditions
        );
        data[keyToWrite] = serializeDelegationEntries(
          entries.filter((entry) => entry.targetId !== safeId)
        );
      });
      await fs.writeFile(parsedSelf.absolutePath, updated, 'utf8');
    }
  }

  // 2. Update `supervised_by` on targetAgent
  {
    const { parsedSelf } = await findAgentOrThrow(workspaceRoot, safeId, options);
    const updated = buildSeededFrontmatterUpdate(parsedSelf.rawContent, parsedSelf, (data) => {
      const key =
        data.supervisedBy !== undefined && data.supervised_by === undefined
          ? 'supervisedBy'
          : 'supervised_by';
      data[key] = nextSup;
    });
    await fs.writeFile(parsedSelf.absolutePath, updated, 'utf8');
  }

  // 3. Ensure `nextSup` delegates_to `safeId`
  if (nextSup !== null) {
    const { parsedSelf } = await findAgentOrThrow(workspaceRoot, nextSup, options);
    const updated = buildSeededFrontmatterUpdate(parsedSelf.rawContent, parsedSelf, (data) => {
      const { keyToWrite, entries } = readDelegationListField(
        data,
        parsedSelf.delegatesTo,
        parsedSelf.delegationConditions
      );
      if (!entries.some((entry) => entry.targetId === safeId)) {
        entries.push({ raw: safeId, targetId: safeId });
      }
      data[keyToWrite] = serializeDelegationEntries(entries);
    });
    await fs.writeFile(parsedSelf.absolutePath, updated, 'utf8');
  }
}

export async function addDelegation(
  workspaceRoot: string,
  sourceId: string,
  targetId: string,
  options?: WriterOptions,
  condition?: string
): Promise<void> {
  const safeSource = sourceId.trim().toLowerCase();
  const safeTarget = targetId.trim().toLowerCase();
  if (!safeSource || !safeTarget) {
    throw new Error('Both source and target agent IDs are required.');
  }
  if (safeSource === safeTarget) {
    throw new CycleDetectionError('An agent cannot delegate to itself.', [safeSource, safeTarget]);
  }

  const snapshot = await scanWorkspace(workspaceRoot, options);
  const sourceSnap = snapshot.agents.find((a) => a.id === safeSource);
  const targetSnap = snapshot.agents.find((a) => a.id === safeTarget);
  if (!sourceSnap) {
    throw new Error(`Agent "${sourceId}" not found in workspace.`);
  }
  if (!targetSnap) {
    throw new Error(`Target agent "${targetId}" not found in workspace.`);
  }

  const cycleCheck = wouldCreateCycle(snapshot.edges, safeSource, safeTarget);
  if (cycleCheck.hasCycle) {
    const pathLabel = (cycleCheck.cyclePath || [safeSource, safeTarget]).join(' → ');
    throw new CycleDetectionError(
      `Circular dependency blocked: connecting "${safeSource}" → "${safeTarget}" would create a cycle (${pathLabel}).`,
      cycleCheck.cyclePath
    );
  }

  const cleanCond = typeof condition === 'string' && condition.trim() ? condition.trim() : undefined;
  const { parsedSelf: parsedSource } = await findAgentOrThrow(workspaceRoot, safeSource, options);
  const updatedSource = buildSeededFrontmatterUpdate(
    parsedSource.rawContent,
    parsedSource,
    (data) => {
      const { keyToWrite, entries } = readDelegationListField(
        data,
        parsedSource.delegatesTo,
        parsedSource.delegationConditions
      );
      const existing = entries.find((entry) => entry.targetId === safeTarget);
      if (!existing) {
        entries.push(
          cleanCond
            ? { raw: { target: safeTarget, condition: cleanCond }, targetId: safeTarget, condition: cleanCond }
            : { raw: safeTarget, targetId: safeTarget }
        );
      } else if (cleanCond !== undefined) {
        existing.condition = cleanCond;
      }
      data[keyToWrite] = serializeDelegationEntries(entries);
    }
  );
  await fs.writeFile(parsedSource.absolutePath, updatedSource, 'utf8');

  if (targetSnap.supervisedBy === null) {
    const { parsedSelf: parsedTarget } = await findAgentOrThrow(workspaceRoot, safeTarget, options);
    const updatedTarget = buildSeededFrontmatterUpdate(
      parsedTarget.rawContent,
      parsedTarget,
      (data) => {
        const key =
          data.supervisedBy !== undefined && data.supervised_by === undefined
            ? 'supervisedBy'
            : 'supervised_by';
        data[key] = safeSource;
      }
    );
    await fs.writeFile(parsedTarget.absolutePath, updatedTarget, 'utf8');
  }
}

export async function removeDelegation(
  workspaceRoot: string,
  sourceId: string,
  targetId: string,
  options?: WriterOptions
): Promise<void> {
  const safeSource = sourceId.trim().toLowerCase();
  const safeTarget = targetId.trim().toLowerCase();
  const snapshot = await scanWorkspace(workspaceRoot, options);
  const sourceSnap = snapshot.agents.find((a) => a.id === safeSource);
  const targetSnap = snapshot.agents.find((a) => a.id === safeTarget);
  if (!sourceSnap || !targetSnap) {
    throw new Error('Source or target agent not found in workspace.');
  }

  const { parsedSelf: parsedSource } = await findAgentOrThrow(workspaceRoot, safeSource, options);
  const updatedSource = buildSeededFrontmatterUpdate(
    parsedSource.rawContent,
    parsedSource,
    (data) => {
      const { keyToWrite, entries } = readDelegationListField(
        data,
        parsedSource.delegatesTo,
        parsedSource.delegationConditions
      );
      data[keyToWrite] = serializeDelegationEntries(
        entries.filter((entry) => entry.targetId !== safeTarget)
      );
    }
  );
  await fs.writeFile(parsedSource.absolutePath, updatedSource, 'utf8');

  if (targetSnap.supervisedBy === safeSource) {
    const { parsedSelf: parsedTarget } = await findAgentOrThrow(workspaceRoot, safeTarget, options);
    const updatedTarget = buildSeededFrontmatterUpdate(
      parsedTarget.rawContent,
      parsedTarget,
      (data) => {
        const key =
          data.supervisedBy !== undefined && data.supervised_by === undefined
            ? 'supervisedBy'
            : 'supervised_by';
        data[key] = null;
      }
    );
    await fs.writeFile(parsedTarget.absolutePath, updatedTarget, 'utf8');
  }
}

export async function setEdgeCondition(
  workspaceRoot: string,
  sourceId: string,
  targetId: string,
  condition: string | null,
  options?: WriterOptions
): Promise<void> {
  const safeSource = sourceId.trim().toLowerCase();
  const safeTarget = targetId.trim().toLowerCase();
  if (!safeSource || !safeTarget) {
    throw new Error('Both source and target agent IDs are required.');
  }
  if (safeSource === safeTarget) {
    throw new CycleDetectionError('An agent cannot delegate to itself.', [safeSource, safeTarget]);
  }

  const snapshot = await scanWorkspace(workspaceRoot, options);
  const sourceSnap = snapshot.agents.find((a) => a.id === safeSource);
  const targetSnap = snapshot.agents.find((a) => a.id === safeTarget);
  if (!sourceSnap || !targetSnap) {
    throw new Error('Source or target agent not found in workspace.');
  }

  const edgeExists = snapshot.edges.some(
    (edge) => edge.source === safeSource && edge.target === safeTarget
  );
  if (!edgeExists) {
    const cycleCheck = wouldCreateCycle(snapshot.edges, safeSource, safeTarget);
    if (cycleCheck.hasCycle) {
      const pathLabel = (cycleCheck.cyclePath || [safeSource, safeTarget]).join(' → ');
      throw new CycleDetectionError(
        `Circular dependency blocked: connecting "${safeSource}" → "${safeTarget}" would create a cycle (${pathLabel}).`,
        cycleCheck.cyclePath
      );
    }
  }

  const cleanCond = typeof condition === 'string' && condition.trim() ? condition.trim() : undefined;
  const { parsedSelf: parsedSource } = await findAgentOrThrow(workspaceRoot, safeSource, options);
  const updatedSource = buildSeededFrontmatterUpdate(
    parsedSource.rawContent,
    parsedSource,
    (data) => {
      const { keyToWrite, entries } = readDelegationListField(
        data,
        parsedSource.delegatesTo,
        parsedSource.delegationConditions
      );
      const existing = entries.find((entry) => entry.targetId === safeTarget);
      if (existing) {
        existing.condition = cleanCond;
        if (!cleanCond && typeof existing.raw !== 'string') {
          existing.raw = safeTarget;
        }
      } else {
        entries.push(
          cleanCond
            ? { raw: { target: safeTarget, condition: cleanCond }, targetId: safeTarget, condition: cleanCond }
            : { raw: safeTarget, targetId: safeTarget }
        );
      }
      data[keyToWrite] = serializeDelegationEntries(entries);
    }
  );
  await fs.writeFile(parsedSource.absolutePath, updatedSource, 'utf8');

  if (!edgeExists && targetSnap.supervisedBy === null) {
    const { parsedSelf: parsedTarget } = await findAgentOrThrow(workspaceRoot, safeTarget, options);
    const updatedTarget = buildSeededFrontmatterUpdate(
      parsedTarget.rawContent,
      parsedTarget,
      (data) => {
        const key =
          data.supervisedBy !== undefined && data.supervised_by === undefined
            ? 'supervisedBy'
            : 'supervised_by';
        data[key] = safeSource;
      }
    );
    await fs.writeFile(parsedTarget.absolutePath, updatedTarget, 'utf8');
  }
}

export async function setAgentModel(
  workspaceRoot: string,
  agentId: string,
  model: string,
  options?: WriterOptions
): Promise<void> {
  const cleanModel = model.trim() || 'auto';
  const { parsedSelf } = await findAgentOrThrow(workspaceRoot, agentId, options);
  const updated = buildSeededFrontmatterUpdate(parsedSelf.rawContent, parsedSelf, (data) => {
    data.model = cleanModel;
  });
  await fs.writeFile(parsedSelf.absolutePath, updated, 'utf8');
}

export async function setAgentRole(
  workspaceRoot: string,
  agentId: string,
  role: AgentRole,
  options?: WriterOptions
): Promise<void> {
  const cleanRole: AgentRole =
    role === 'orchestrator' || role === 'auditor' ? role : 'worker';
  const { parsedSelf } = await findAgentOrThrow(workspaceRoot, agentId, options);
  const updated = buildSeededFrontmatterUpdate(parsedSelf.rawContent, parsedSelf, (data) => {
    data.role = cleanRole;
  });
  await fs.writeFile(parsedSelf.absolutePath, updated, 'utf8');
}

function deriveAgentSlugFromName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function renameAgent(
  workspaceRoot: string,
  agentId: string,
  newName: string,
  options?: WriterOptions
): Promise<{
  oldId: string;
  newId: string;
  newName: string;
  newRelativePath: string;
  updatedReferences: number;
}> {
  const cleanName = newName.trim();
  if (!cleanName) {
    throw new Error('Agent name cannot be empty.');
  }

  const { agent, parsedSelf } = await findAgentOrThrow(workspaceRoot, agentId, options);
  const snapshot = await scanWorkspace(workspaceRoot, options);
  const oldId = agent.id;
  const oldName = agent.name;

  const candidateId = deriveAgentSlugFromName(cleanName);
  const idCollision =
    Boolean(candidateId) &&
    candidateId !== oldId &&
    snapshot.agents.some((a) => a.id.toLowerCase() === candidateId.toLowerCase());

  const finalId =
    candidateId && SAFE_SLUG_SEGMENT.test(candidateId) && !idCollision
      ? candidateId
      : oldId;

  let updatedSelf = buildSeededFrontmatterUpdate(parsedSelf.rawContent, parsedSelf, (data) => {
    data.name = cleanName;
  });

  // Also update the first H1 heading if it matches the previous agent name
  const escapedOldName = escapeRegExpLiteral(oldName);
  const h1Regex = new RegExp(`(^|\\r?\\n)(#\\s+)${escapedOldName}(\\s*(?:\\r?\\n|$))`, 'i');
  if (h1Regex.test(updatedSelf)) {
    updatedSelf = updatedSelf.replace(h1Regex, `$1$2${cleanName}$3`);
  }

  const dirName = path.dirname(parsedSelf.absolutePath);
  const newAbsPath = path.join(dirName, `${finalId}.md`);
  const isFileRename = finalId !== oldId && path.resolve(newAbsPath) !== path.resolve(parsedSelf.absolutePath);

  if (isFileRename) {
    await fs.writeFile(newAbsPath, updatedSelf, 'utf8');
    await fs.unlink(parsedSelf.absolutePath);
  } else {
    await fs.writeFile(parsedSelf.absolutePath, updatedSelf, 'utf8');
  }

  let updatedReferences = 0;

  if (finalId !== oldId) {
    const oldIdEscaped = escapeRegExpLiteral(oldId);
    const backtickIdRe = new RegExp('`' + oldIdEscaped + '`', 'g');
    const mdRefRe = new RegExp(`\\b${oldIdEscaped}\\.md\\b`, 'g');

    for (const other of snapshot.agents) {
      if (other.id === oldId) {
        continue;
      }

      const referencesOld =
        other.supervisedBy === oldId ||
        other.delegatesTo.includes(oldId) ||
        Boolean(other.collaboratesWith?.includes(oldId)) ||
        Boolean(other.feedbackLoops?.some((lp) => lp.target === oldId)) ||
        backtickIdRe.test(other.rawContent) ||
        mdRefRe.test(other.rawContent);

      // Reset regex lastIndex after .test()
      backtickIdRe.lastIndex = 0;
      mdRefRe.lastIndex = 0;

      if (!referencesOld) {
        continue;
      }

      const { parsedSelf: parsedOther } = await findAgentOrThrow(workspaceRoot, other.id, options);
      let updatedOther = buildSeededFrontmatterUpdate(
        parsedOther.rawContent,
        parsedOther,
        (data) => {
          if (other.supervisedBy === oldId) {
            const supKey =
              data.supervisedBy !== undefined && data.supervised_by === undefined
                ? 'supervisedBy'
                : 'supervised_by';
            data[supKey] = finalId;
          }

          if (other.delegatesTo.includes(oldId)) {
            const { keyToWrite, entries } = readDelegationListField(
              data,
              parsedOther.delegatesTo,
              parsedOther.delegationConditions
            );
            const remapped = entries.map((e) =>
              e.targetId === oldId ? { ...e, targetId: finalId } : e
            );
            data[keyToWrite] = serializeDelegationEntries(remapped);
          }

          if (other.collaboratesWith?.includes(oldId)) {
            const { keyToWrite, values } = readStringListField(
              data,
              'collaborates_with',
              'collaboratesWith',
              parsedOther.collaboratesWith ?? []
            );
            const remapped = values.map((v) =>
              normalizeAgentRefEntry(v) === oldId ? finalId : v
            );
            data[keyToWrite] = remapped;
          }

          if (other.feedbackLoops?.some((lp) => lp.target === oldId)) {
            const { keyToWrite, entries } = readFeedbackLoopListField(
              data,
              parsedOther.feedbackLoops ?? []
            );
            const remapped = entries.map((e) =>
              e.target === oldId ? { ...e, target: finalId } : e
            );
            data[keyToWrite] = serializeFeedbackLoopEntries(remapped);
          }
        }
      );

      updatedOther = updatedOther
        .replace(backtickIdRe, '`' + finalId + '`')
        .replace(mdRefRe, `${finalId}.md`);

      await fs.writeFile(parsedOther.absolutePath, updatedOther, 'utf8');
      updatedReferences++;
    }

    // Preserve card coordinates in studio-layout.json under the new agent ID
    try {
      const layout = await readStudioLayout(workspaceRoot);
      if (layout.nodePositions && Object.prototype.hasOwnProperty.call(layout.nodePositions, oldId)) {
        layout.nodePositions[finalId] = layout.nodePositions[oldId];
        delete layout.nodePositions[oldId];
        await writeStudioLayout(workspaceRoot, layout);
      }
    } catch {
      // Ignore layout update errors
    }
  }

  const newRelativePath = normalizePosixPath(path.relative(path.resolve(workspaceRoot), newAbsPath));
  return {
    oldId,
    newId: finalId,
    newName: cleanName,
    newRelativePath,
    updatedReferences,
  };
}

export async function setAgentThinkingLevel(
  workspaceRoot: string,
  agentId: string,
  thinkingLevel: string,
  options?: WriterOptions
): Promise<void> {
  const raw = (thinkingLevel || 'auto').trim().toLowerCase();
  const normalized =
    raw === 'low' || raw === 'medium' || raw === 'high' || raw === 'xhigh'
      ? raw
      : 'auto';
  const { parsedSelf } = await findAgentOrThrow(workspaceRoot, agentId, options);
  const updated = buildSeededFrontmatterUpdate(parsedSelf.rawContent, parsedSelf, (data) => {
    const key =
      data.thinkingLevel !== undefined && data.thinking_level === undefined
        ? 'thinkingLevel'
        : 'thinking_level';
    if (normalized === 'auto') {
      delete data.thinking_level;
      delete data.thinkingLevel;
      delete data.reasoning_effort;
    } else {
      data[key] = normalized;
    }
  });
  await fs.writeFile(parsedSelf.absolutePath, updated, 'utf8');
}

export async function addCoWorker(
  workspaceRoot: string,
  sourceId: string,
  targetId: string,
  options?: WriterOptions
): Promise<void> {
  const safeA = sourceId.trim().toLowerCase();
  const safeB = targetId.trim().toLowerCase();
  if (!safeA || !safeB) {
    throw new Error('Both agent IDs are required to link co-workers.');
  }
  if (safeA === safeB) {
    throw new CycleDetectionError('An agent cannot collaborate with itself as a peer.', [safeA, safeB]);
  }

  const snapshot = await scanWorkspace(workspaceRoot, options);
  const agentA = snapshot.agents.find((a) => a.id === safeA);
  const agentB = snapshot.agents.find((a) => a.id === safeB);
  if (!agentA || !agentB) {
    throw new Error(`One or both agents ("${sourceId}", "${targetId}") were not found.`);
  }

  for (const [ownerId, peerId] of [
    [safeA, safeB],
    [safeB, safeA],
  ] as const) {
    const { parsedSelf } = await findAgentOrThrow(workspaceRoot, ownerId, options);
    const updated = buildSeededFrontmatterUpdate(parsedSelf.rawContent, parsedSelf, (data) => {
      const { keyToWrite, values } = readStringListField(
        data,
        'collaborates_with',
        'collaboratesWith',
        parsedSelf.collaboratesWith ?? []
      );
      const next = values.map((v) => normalizeAgentRefEntry(v)).filter(Boolean);
      if (!next.includes(peerId)) {
        next.push(peerId);
      }
      data[keyToWrite] = next;
    });
    await fs.writeFile(parsedSelf.absolutePath, updated, 'utf8');
  }
}

export async function removeCoWorker(
  workspaceRoot: string,
  sourceId: string,
  targetId: string,
  options?: WriterOptions
): Promise<void> {
  const safeA = sourceId.trim().toLowerCase();
  const safeB = targetId.trim().toLowerCase();
  if (!safeA || !safeB) {
    return;
  }

  for (const [ownerId, peerId] of [
    [safeA, safeB],
    [safeB, safeA],
  ] as const) {
    try {
      const { parsedSelf } = await findAgentOrThrow(workspaceRoot, ownerId, options);
      const updated = buildSeededFrontmatterUpdate(parsedSelf.rawContent, parsedSelf, (data) => {
        const { keyToWrite, values } = readStringListField(
          data,
          'collaborates_with',
          'collaboratesWith',
          parsedSelf.collaboratesWith ?? []
        );
        const remaining = values.filter((v) => normalizeAgentRefEntry(v) !== peerId);
        if (remaining.length > 0) {
          data[keyToWrite] = remaining;
        } else {
          delete data.collaborates_with;
          delete data.collaboratesWith;
        }
      });
      await fs.writeFile(parsedSelf.absolutePath, updated, 'utf8');
    } catch {
      // Ignore if one side is missing on disk
    }
  }
}

export async function upsertFeedbackLoop(
  workspaceRoot: string,
  sourceId: string,
  loop: FeedbackLoopEdge,
  options?: WriterOptions,
  originalTargetId?: string
): Promise<void> {
  const safeSource = sourceId.trim().toLowerCase();
  const safeTarget = loop.target.trim().toLowerCase();
  if (!safeSource || !safeTarget) {
    throw new Error('Both source and target agent IDs are required for a feedback loop.');
  }
  if (safeSource === safeTarget) {
    throw new CycleDetectionError('An agent cannot create a feedback loop to itself.', [
      safeSource,
      safeTarget,
    ]);
  }

  const snapshot = await scanWorkspace(workspaceRoot, options);
  if (!snapshot.agents.some((a) => a.id === safeSource)) {
    throw new Error(`Source agent "${sourceId}" not found.`);
  }
  if (!snapshot.agents.some((a) => a.id === safeTarget)) {
    throw new Error(`Target agent "${loop.target}" not found.`);
  }

  const cleanTrigger = (loop.trigger || '').trim() || 'on: test_fail';
  const normalizedLoop: FeedbackLoopEdge = {
    target: safeTarget,
    trigger: cleanTrigger,
    ...(loop.action && loop.action.trim() ? { action: loop.action.trim() } : {}),
    ...(typeof loop.maxRetries === 'number' && Number.isFinite(loop.maxRetries) && loop.maxRetries > 0
      ? { maxRetries: Math.floor(loop.maxRetries) }
      : {}),
    ...(loop.onMaxRetries ? { onMaxRetries: loop.onMaxRetries } : {}),
  };

  const matchTarget = originalTargetId ? originalTargetId.trim().toLowerCase() : safeTarget;
  const { parsedSelf } = await findAgentOrThrow(workspaceRoot, safeSource, options);
  const updated = buildSeededFrontmatterUpdate(parsedSelf.rawContent, parsedSelf, (data) => {
    const { keyToWrite, entries } = readFeedbackLoopListField(
      data,
      parsedSelf.feedbackLoops ?? []
    );
    const idx = entries.findIndex(
      (e) => e.target === matchTarget && (originalTargetId ? true : e.trigger.toLowerCase() === cleanTrigger.toLowerCase())
    );
    const targetFallbackIdx = idx !== -1 ? idx : entries.findIndex((e) => e.target === matchTarget);
    if (targetFallbackIdx !== -1) {
      entries[targetFallbackIdx] = normalizedLoop;
    } else {
      entries.push(normalizedLoop);
    }
    data[keyToWrite] = serializeFeedbackLoopEntries(entries);
  });
  await fs.writeFile(parsedSelf.absolutePath, updated, 'utf8');
}

export async function removeFeedbackLoop(
  workspaceRoot: string,
  sourceId: string,
  targetId: string,
  trigger?: string,
  options?: WriterOptions
): Promise<void> {
  const safeSource = sourceId.trim().toLowerCase();
  const safeTarget = targetId.trim().toLowerCase();
  const safeTrigger = trigger?.trim().toLowerCase();

  const { parsedSelf } = await findAgentOrThrow(workspaceRoot, safeSource, options);
  const updated = buildSeededFrontmatterUpdate(parsedSelf.rawContent, parsedSelf, (data) => {
    const { keyToWrite, entries } = readFeedbackLoopListField(
      data,
      parsedSelf.feedbackLoops ?? []
    );
    const remaining = entries.filter((e) => {
      if (e.target !== safeTarget) {
        return true;
      }
      if (safeTrigger && e.trigger.toLowerCase() !== safeTrigger) {
        return true;
      }
      return false;
    });
    if (remaining.length > 0) {
      data[keyToWrite] = serializeFeedbackLoopEntries(remaining);
    } else {
      delete data.feedback_loops;
      delete data.feedbackLoops;
    }
  });
  await fs.writeFile(parsedSelf.absolutePath, updated, 'utf8');
}

export async function assignSkill(
  workspaceRoot: string,
  agentId: string,
  skillRelativePath: string,
  options?: WriterOptions
): Promise<void> {
  const { normalized } = validateAssignableSkillPath(
    workspaceRoot,
    skillRelativePath,
    options?.homeDir || os.homedir()
  );
  const targetSlug = deriveSlugFromSkillPath(normalized);
  const { parsedSelf } = await findAgentOrThrow(workspaceRoot, agentId, options);

  const updated = buildSeededFrontmatterUpdate(parsedSelf.rawContent, parsedSelf, (data) => {
    const existingRaw =
      data.skills !== undefined
        ? readStringListField(data, 'skills', 'skills', []).values
        : parsedSelf.skills.map((s) => s.relativePath);

    const alreadyAssigned = existingRaw.some((entry) =>
      matchesSkillTarget(normalizePosixPath(entry), normalized, targetSlug)
    );

    if (!alreadyAssigned) {
      existingRaw.push(normalized);
    }
    data.skills = existingRaw;
  });

  await fs.writeFile(parsedSelf.absolutePath, updated, 'utf8');
}

export async function setAgentSkills(
  workspaceRoot: string,
  agentId: string,
  skillRelativePaths: string[],
  options?: WriterOptions
): Promise<string[]> {
  const homeDir = options?.homeDir || os.homedir();
  const normalizedList: string[] = [];
  const seen = new Set<string>();

  for (const rawPath of skillRelativePaths) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
      continue;
    }
    const { normalized } = validateAssignableSkillPath(workspaceRoot, rawPath, homeDir);
    const key = normalized.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      normalizedList.push(normalized);
    }
  }

  const { parsedSelf } = await findAgentOrThrow(workspaceRoot, agentId, options);
  const updated = buildSeededFrontmatterUpdate(parsedSelf.rawContent, parsedSelf, (data) => {
    data.skills = normalizedList;
  });

  await fs.writeFile(parsedSelf.absolutePath, updated, 'utf8');
  return normalizedList;
}

export async function createAndAssignSkill(
  workspaceRoot: string,
  payload: { agentId: string; slug: string; category?: string; description?: string },
  options?: WriterOptions
): Promise<string> {
  const safeSlug = validateSlug(payload.slug, 'skill slug');
  // Verify target agent exists first before creating skill files on disk
  await findAgentOrThrow(workspaceRoot, payload.agentId, options);

  const skillsDir = normalizePosixPath(options?.skillsDirectory || '.agents/skills') || '.agents/skills';
  const relSkillPath = skillsDir.endsWith('.antigravity/skills')
    ? `${skillsDir}/${safeSlug}.md`
    : `${skillsDir}/${safeSlug}/SKILL.md`;

  const { normalized, absolutePath } = validateSafeRelativePath(workspaceRoot, relSkillPath);
  const category = payload.category?.trim() || inferSkillCategoryFromText(safeSlug);
  const description =
    payload.description?.trim() || `Scoped skill instructions for ${safeSlug}.`;

  if (!(await fileExists(absolutePath))) {
    const skillContent = [
      '---',
      `name: ${safeSlug} / SKILL.md`,
      `description: ${description}`,
      `category: ${category}`,
      '---',
      '',
      `# ${safeSlug}`,
      '',
      description,
      '',
    ].join('\n');

    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, skillContent, 'utf8');
  }

  await assignSkill(workspaceRoot, payload.agentId, normalized, options);
  return absolutePath;
}

export async function createMissingSkill(
  workspaceRoot: string,
  agentId: string,
  skillRelativePath: string,
  options?: WriterOptions
): Promise<string> {
  const { normalized, absolutePath } = validateSafeRelativePath(workspaceRoot, skillRelativePath);
  // Ensure agent exists in workspace
  await findAgentOrThrow(workspaceRoot, agentId, options);

  await scaffoldMissingSkillAt(normalized, absolutePath);
  return absolutePath;
}

async function scaffoldMissingSkillAt(normalized: string, absolutePath: string): Promise<boolean> {
  if (await fileExists(absolutePath)) {
    return false;
  }

  const slug = deriveSlugFromSkillPath(normalized);
  const isFolderSkill = path.posix.basename(normalized).toUpperCase() === 'SKILL.MD';
  const displayName = isFolderSkill ? `${slug} / SKILL.md` : `${slug}.md`;
  const category = inferSkillCategoryFromText(`${slug} ${normalized}`);
  const description = `Scoped skill instructions for ${slug}.`;

  const skillContent = [
    '---',
    `name: ${displayName}`,
    `description: ${description}`,
    `category: ${category}`,
    '---',
    '',
    `# ${slug}`,
    '',
    description,
    '',
  ].join('\n');

  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, skillContent, 'utf8');
  return true;
}

export async function fixAllMissingSkills(
  workspaceRoot: string,
  options?: WriterOptions
): Promise<{ created: string[]; skippedGlobal: string[]; errors: string[] }> {
  const snapshot = await scanWorkspace(workspaceRoot, options);
  const created: string[] = [];
  const skippedGlobal: string[] = [];
  const errors: string[] = [];
  const seenPaths = new Set<string>();

  for (const agent of snapshot.agents) {
    for (const skill of agent.skills) {
      if (skill.exists) {
        continue;
      }
      const norm = normalizePosixPath(skill.relativePath);
      if (seenPaths.has(norm)) {
        continue;
      }
      seenPaths.add(norm);

      if (norm.startsWith('~/')) {
        skippedGlobal.push(norm);
        continue;
      }

      try {
        const { normalized, absolutePath } = validateSafeRelativePath(workspaceRoot, norm);
        const didCreate = await scaffoldMissingSkillAt(normalized, absolutePath);
        if (didCreate) {
          created.push(normalized);
        }
      } catch (err) {
        errors.push(`${norm}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return { created, skippedGlobal, errors };
}

async function copyDirectorySafe(srcDir: string, destDir: string): Promise<void> {
  await fs.mkdir(destDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isSymbolicLink()) {
      continue;
    }
    if (entry.isDirectory()) {
      await copyDirectorySafe(srcPath, destPath);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

export async function cloneSkillToWorkspace(
  workspaceRoot: string,
  agentId: string,
  skillRelativePath: string,
  options?: WriterOptions
): Promise<{ targetRelativePath: string; copiedNew: boolean }> {
  const homeDir = options?.homeDir || os.homedir();
  const { normalized: sourceNorm, absolutePath: sourceAbs } = validateAssignableSkillPath(
    workspaceRoot,
    skillRelativePath,
    homeDir
  );
  if (!(await fileExists(sourceAbs))) {
    throw new Error(`Source skill file not found: "${skillRelativePath}"`);
  }

  const { parsedSelf } = await findAgentOrThrow(workspaceRoot, agentId, options);
  const rawSlug = deriveSlugFromSkillPath(sourceNorm);
  const safeSlug = validateSlug(rawSlug, 'skill slug');

  const skillsDir = normalizePosixPath(options?.skillsDirectory || '.agents/skills') || '.agents/skills';
  const targetRelCandidate = skillsDir.endsWith('.antigravity/skills')
    ? `${skillsDir}/${safeSlug}.md`
    : `${skillsDir}/${safeSlug}/SKILL.md`;

  const { normalized: targetRel, absolutePath: targetAbs } = validateSafeRelativePath(
    workspaceRoot,
    targetRelCandidate
  );

  let copiedNew = false;
  if (!(await fileExists(targetAbs))) {
    const isSourceFolderSkill = path.basename(sourceAbs).toUpperCase() === 'SKILL.MD';
    const isTargetFolderSkill = path.posix.basename(targetRel).toUpperCase() === 'SKILL.MD';

    if (isSourceFolderSkill && isTargetFolderSkill) {
      await copyDirectorySafe(path.dirname(sourceAbs), path.dirname(targetAbs));
    } else {
      await fs.mkdir(path.dirname(targetAbs), { recursive: true });
      await fs.copyFile(sourceAbs, targetAbs);
    }
    copiedNew = true;
  }

  const updated = buildSeededFrontmatterUpdate(parsedSelf.rawContent, parsedSelf, (data) => {
    const existingRaw =
      data.skills !== undefined
        ? readStringListField(data, 'skills', 'skills', []).values
        : parsedSelf.skills.map((s) => s.relativePath);

    let replaced = false;
    const nextSkills: string[] = [];
    for (const entry of existingRaw) {
      const normEntry = normalizePosixPath(entry);
      if (matchesSkillTarget(normEntry, sourceNorm, safeSlug)) {
        if (!nextSkills.includes(targetRel)) {
          nextSkills.push(targetRel);
        }
        replaced = true;
      } else if (!nextSkills.includes(normEntry)) {
        nextSkills.push(entry);
      }
    }
    if (!replaced && !nextSkills.includes(targetRel)) {
      nextSkills.push(targetRel);
    }
    data.skills = nextSkills;
  });

  await fs.writeFile(parsedSelf.absolutePath, updated, 'utf8');
  return { targetRelativePath: targetRel, copiedNew };
}

export async function removeSkill(
  workspaceRoot: string,
  agentId: string,
  skillRelativePath: string,
  options?: WriterOptions
): Promise<void> {
  const normTarget = normalizePosixPath(skillRelativePath.trim());
  const targetSlug = deriveSlugFromSkillPath(normTarget);
  const { parsedSelf } = await findAgentOrThrow(workspaceRoot, agentId, options);

  const updated = buildSeededFrontmatterUpdate(parsedSelf.rawContent, parsedSelf, (data) => {
    const existingRaw =
      data.skills !== undefined
        ? readStringListField(data, 'skills', 'skills', []).values
        : parsedSelf.skills.map((s) => s.relativePath);

    data.skills = existingRaw.filter(
      (entry) => !matchesSkillTarget(normalizePosixPath(entry), normTarget, targetSlug)
    );
  });

  await fs.writeFile(parsedSelf.absolutePath, updated, 'utf8');
}

export async function toggleMcp(
  workspaceRoot: string,
  agentId: string,
  serverId: string,
  enabled: boolean,
  options?: WriterOptions
): Promise<void> {
  const cleanServerId = serverId.trim();
  if (!cleanServerId) {
    throw new Error('MCP serverId must not be empty.');
  }
  const { parsedSelf } = await findAgentOrThrow(workspaceRoot, agentId, options);

  const updated = buildSeededFrontmatterUpdate(parsedSelf.rawContent, parsedSelf, (data) => {
    const { keyToWrite, values } = readStringListField(
      data,
      'mcp_servers',
      'mcpServers',
      parsedSelf.mcpServers
    );

    const filtered = values.filter((id) => id !== cleanServerId);
    if (enabled) {
      filtered.push(cleanServerId);
    }
    data[keyToWrite] = filtered;
  });

  await fs.writeFile(parsedSelf.absolutePath, updated, 'utf8');
}

export async function saveAgentCode(
  workspaceRoot: string,
  agentId: string,
  rawContent: string,
  options?: WriterOptions
): Promise<void> {
  const { agent } = await findAgentOrThrow(workspaceRoot, agentId, options);
  await fs.writeFile(agent.absolutePath, rawContent, 'utf8');
}

export async function deleteAgent(
  workspaceRoot: string,
  agentId: string,
  options?: WriterOptions
): Promise<{ deletedId: string; deletedName: string; deletedPath: string }> {
  const { agent, parsedSelf } = await findAgentOrThrow(workspaceRoot, agentId, options);
  const snapshot = await scanWorkspace(workspaceRoot, options);
  const safeId = agent.id;

  // Clean up references in all other workspace agents while preserving their bodies
  for (const other of snapshot.agents) {
    if (other.id === safeId) {
      continue;
    }

    const referencesDeleted =
      other.supervisedBy === safeId ||
      other.delegatesTo.includes(safeId) ||
      Boolean(other.collaboratesWith?.includes(safeId)) ||
      Boolean(other.feedbackLoops?.some((lp) => lp.target === safeId));

    if (!referencesDeleted) {
      continue;
    }

    const { parsedSelf: parsedOther } = await findAgentOrThrow(workspaceRoot, other.id, options);

    const updatedOther = buildSeededFrontmatterUpdate(
      parsedOther.rawContent,
      parsedOther,
      (data) => {
        if (other.supervisedBy === safeId) {
          const supKey =
            data.supervisedBy !== undefined && data.supervised_by === undefined
              ? 'supervisedBy'
              : 'supervised_by';
          data[supKey] = null;
        }

        if (other.delegatesTo.includes(safeId)) {
          const { keyToWrite, entries } = readDelegationListField(
            data,
            parsedOther.delegatesTo,
            parsedOther.delegationConditions
          );
          const remaining = entries.filter((e) => e.targetId !== safeId);
          data[keyToWrite] = serializeDelegationEntries(remaining);
        }

        if (other.collaboratesWith?.includes(safeId)) {
          const { keyToWrite, values } = readStringListField(
            data,
            'collaborates_with',
            'collaboratesWith',
            parsedOther.collaboratesWith ?? []
          );
          const remaining = values.filter((v) => normalizeAgentRefEntry(v) !== safeId);
          if (remaining.length > 0) {
            data[keyToWrite] = remaining;
          } else {
            delete data.collaborates_with;
            delete data.collaboratesWith;
          }
        }

        if (other.feedbackLoops?.some((lp) => lp.target === safeId)) {
          const { keyToWrite, entries } = readFeedbackLoopListField(
            data,
            parsedOther.feedbackLoops ?? []
          );
          const remaining = entries.filter((e) => e.target !== safeId);
          if (remaining.length > 0) {
            data[keyToWrite] = serializeFeedbackLoopEntries(remaining);
          } else {
            delete data.feedback_loops;
            delete data.feedbackLoops;
          }
        }
      }
    );

    await fs.writeFile(parsedOther.absolutePath, updatedOther, 'utf8');
  }

  // Remove stale node position if studio-layout.json tracks this agent
  try {
    const layout = await readStudioLayout(workspaceRoot);
    if (layout.nodePositions && Object.prototype.hasOwnProperty.call(layout.nodePositions, safeId)) {
      delete layout.nodePositions[safeId];
      await writeStudioLayout(workspaceRoot, layout);
    }
  } catch {
    // Ignore layout cleanup errors
  }

  await fs.unlink(parsedSelf.absolutePath);

  return {
    deletedId: safeId,
    deletedName: agent.name,
    deletedPath: agent.relativePath,
  };
}

export async function ensureRulesFile(workspaceRoot: string): Promise<string> {
  const resolvedRoot = path.resolve(workspaceRoot);
  for (const candidate of ['.antigravity/rules.md', '.agent/rules.md', '.agents/rules.md']) {
    const abs = path.resolve(resolvedRoot, candidate);
    if (await fileExists(abs)) {
      return abs;
    }
  }

  const targetPath = path.resolve(resolvedRoot, '.antigravity/rules.md');
  const starterContent = [
    '# Antigravity Workspace Rules',
    '',
    '## Core Principles',
    '- Define global architectural, security, and quality standards for all agents in this workspace.',
    '- Keep each agent focused on its assigned files and scoped skills.',
    '',
  ].join('\n');

  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, starterContent, 'utf8');
  return targetPath;
}

export const LIVE_TRACE_RULE_MARKER = '.antigravity/live-trace.jsonl';

export const LIVE_TRACE_RULE_SNIPPET = [
  '## Live Execution Trace (Swarmcraft Studio)',
  '- During execution, append a single JSON line to `.antigravity/live-trace.jsonl` when starting work (`"status":"running"`), syncing with a peer (`"status":"peer_sync"`), submitting to QA (`"status":"implementation_ready"`), or completing/failing QA (`"status":"verified"` or `"status":"test_fail"`).',
  '- Schema: `{"ts":<epoch_ms>,"agent":"<agent-id>","from":"<source-id>","to":"<target-id>","edgeType":"delegates_to|collaborates_with|feedback_loops","status":"running|peer_sync|implementation_ready|test_fail|verified|completed"}`',
].join('\n');

export function hasLiveTraceRule(rulesContent: string): boolean {
  return rulesContent.includes(LIVE_TRACE_RULE_MARKER);
}

export async function enableLiveTraceInRules(
  workspaceRoot: string
): Promise<{ rulesPath: string; added: boolean }> {
  const rulesPath = await ensureRulesFile(workspaceRoot);
  const existing = await fs.readFile(rulesPath, 'utf8');
  if (hasLiveTraceRule(existing)) {
    return { rulesPath, added: false };
  }
  const trimmed = existing.trimEnd();
  const nextContent = `${trimmed}\n\n${LIVE_TRACE_RULE_SNIPPET}\n`;
  await fs.writeFile(rulesPath, nextContent, 'utf8');
  return { rulesPath, added: true };
}

export const MODEL_ROUTING_RULE_MARKER = '## Agent Model & Thinking Routing';

export function buildModelRoutingRuleSnippet(_extensionPath?: string): string {
  return [
    '## Agent Model & Thinking Routing (Swarmcraft Studio)',
    '- Before spawning any agent from `.antigravity/agents/*.md`, read its YAML frontmatter `model` and `thinking_level` (`auto`, `low`, `medium`, `high`, `xhigh`).',
    '- In `/swarm` (`swarm add` / `swarm model`), pin `model` to the agent\'s configured model and thinking variant from `swarm models` whenever available.',
    '- In `invoke_subagent`, map the agent\'s `model` and `thinking_level` to the closest `Model` tier: `low` / `flash-lite` / `flash` -> `flash_lite` or `flash`; `medium` -> `flash`; `high` / `xhigh` / `pro` -> `pro`; `auto` -> `inherit`.',
  ].join('\n');
}

export const MODEL_ROUTING_RULE_SNIPPET = buildModelRoutingRuleSnippet();

export function hasModelRoutingRule(rulesContent: string): boolean {
  return rulesContent.includes(MODEL_ROUTING_RULE_MARKER);
}

export async function enableModelRoutingInRules(
  workspaceRoot: string,
  extensionPath?: string
): Promise<{ rulesPath: string; added: boolean }> {
  const rulesPath = await ensureRulesFile(workspaceRoot);
  const existing = await fs.readFile(rulesPath, 'utf8');
  const snippet = buildModelRoutingRuleSnippet(extensionPath);
  if (hasModelRoutingRule(existing)) {
    return { rulesPath, added: false };
  }
  const trimmed = existing.trimEnd();
  const nextContent = `${trimmed}\n\n${snippet}\n`;
  await fs.writeFile(rulesPath, nextContent, 'utf8');
  return { rulesPath, added: true };
}

export const TEAM_SHORTCUT_SKILL_NAME = 'my-agents';

export const TEAM_SHORTCUT_PROMPT_TEXT =
  'Use the agents in .antigravity/agents/ (following .antigravity/rules.md), spawn each specialist subagent for its part of the work, and log each step to .antigravity/live-trace.jsonl.';

export function buildTeamShortcutSkillContent(_extensionPath?: string): string {
  return [
    '---',
    `name: ${TEAM_SHORTCUT_SKILL_NAME}`,
    'description: >-',
    '  Run the current task using the workspace agents defined in .antigravity/agents/',
    '  (following .antigravity/rules.md), spawning each specialist subagent with its',
    '  configured model and logging live execution events to .antigravity/live-trace.jsonl.',
    '---',
    '',
    '# Use Workspace Agents (`/my-agents`)',
    '',
    TEAM_SHORTCUT_PROMPT_TEXT,
    '',
    '## Execution Protocol',
    '1. Read `.antigravity/rules.md` (if present) and scan `.antigravity/agents/*.md` to discover the workspace\'s Orchestrator, Worker, and Auditor agents, their `delegates_to`, `collaborates_with`, `feedback_loops`, `skills`, `mcp_servers`, `model`, and `thinking_level`.',
    '2. **Per-Agent Model Routing:** Map `model` & `thinking_level` in `invoke_subagent` (`low` / `flash-lite` -> `flash_lite`; `medium` / `flash` / `gemini-3.8-flash` -> `flash`; `high` / `xhigh` / `pro` / `gemini-4-neon` -> `pro`; `auto` -> `inherit`) or pin the exact model in `/swarm`.',
    '3. Respect the defined topology: delegate downward along `delegates_to` / `supervised_by`, run peer syncs (`collaborates_with`), forward stage handoffs (`*_ready`, `implementation_ready`), and run bounded QA loops (`feedback_loops` with `max_retries`).',
    '4. **Live Trace Logging:** During execution, append a single JSON line per transition to `.antigravity/live-trace.jsonl` so Swarmcraft Studio animates the live graph:',
    '   `{"ts":<epoch_ms>,"agent":"<agent-id>","from":"<source-id>","to":"<target-id>","edgeType":"delegates_to|collaborates_with|feedback_loops","status":"running|peer_sync|implementation_ready|test_fail|verified|completed"}`',
    '',
  ].join('\n');
}

export const TEAM_SHORTCUT_SKILL_CONTENT = buildTeamShortcutSkillContent();

export async function hasTeamShortcutSkill(
  workspaceRoot: string,
  homeDir: string = os.homedir()
): Promise<boolean> {
  const wsSkill = path.resolve(workspaceRoot, '.agents', 'skills', TEAM_SHORTCUT_SKILL_NAME, 'SKILL.md');
  const globalSkill = path.resolve(homeDir, '.agents', 'skills', TEAM_SHORTCUT_SKILL_NAME, 'SKILL.md');
  return (await fileExists(wsSkill)) || (await fileExists(globalSkill));
}

export async function installTeamShortcutSkill(
  workspaceRoot: string,
  homeDir: string = os.homedir(),
  extensionPath?: string
): Promise<{ workspaceSkillPath: string; globalSkillPath: string }> {
  const resolvedHome = homeDir || os.homedir();
  const content = buildTeamShortcutSkillContent(extensionPath);
  const wsSkill = path.resolve(workspaceRoot, '.agents', 'skills', TEAM_SHORTCUT_SKILL_NAME, 'SKILL.md');
  const globalSkill = path.resolve(resolvedHome, '.agents', 'skills', TEAM_SHORTCUT_SKILL_NAME, 'SKILL.md');
  await fs.mkdir(path.dirname(wsSkill), { recursive: true });
  await fs.writeFile(wsSkill, content, 'utf8');
  await fs.mkdir(path.dirname(globalSkill), { recursive: true });
  await fs.writeFile(globalSkill, content, 'utf8');
  return { workspaceSkillPath: wsSkill, globalSkillPath: globalSkill };
}
