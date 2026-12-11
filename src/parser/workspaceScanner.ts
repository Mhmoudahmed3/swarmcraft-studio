import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import {
  AgentNode,
  AgentRole,
  FeedbackLoopEdge,
  LayoutDirection,
  MaxRetriesBehavior,
  McpServerInfo,
  SkillInfo,
  WorkspaceSnapshot,
} from '../types';
import { buildTopology, calculateTokenEstimate } from '../graph/topologyBuilder';
import { readStudioLayout } from './layoutManager';
import { parseWorkspaceRules } from './guardrailsAnalyzer';

export interface ScanWorkspaceOptions {
  agentsDirectory?: string;
  skillsDirectory?: string;
  defaultLayout?: LayoutDirection;
  includeGlobalSkills?: boolean;
  homeDir?: string;
}

const FRONTMATTER_REGEX = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const EMPTY_FRONTMATTER_REGEX = /^---\r?\n---(?:\r?\n|$)/;
const REPORT_TO_REGEX =
  /\breport\b[^.\r\n]*?\bto\s+[\s`"'*_]*@?(?:\.antigravity\/|\.agents\/|\.agent\/)?agents\/([a-zA-Z0-9_-]+)(?:\.md)?/i;
const DELEGATION_VERB_REGEX = /\b(invoke|delegate|spawn|assign|dispatch|orchestrate)\b/i;
const AGENT_REF_REGEX = /@?(?:\.antigravity\/|\.agents\/|\.agent\/)?agents\/([a-zA-Z0-9_-]+)(?:\.md)?/gi;
const SKILL_PATH_REGEX = /(?:~\/)?(?:\.agents|\.agent|\.antigravity|\.gemini\/antigravity(?:\/builtin)?)\/skills\/[a-zA-Z0-9_/-]+\.md/g;

const ACRONYMS = new Set(['db', 'qa', 'ui', 'ux', 'api', 'mcp', 'ai', 'id', 'seo', 'sql', 'css']);

export function normalizePosixPath(p: string): string {
  const replaced = p.replace(/\\/g, '/').replace(/\/+/g, '/');
  const stripped = replaced.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  return stripped;
}

function toPathKey(absPath: string): string {
  const resolved = path.resolve(absPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function dirExists(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function walkFiles(dirPath: string): Promise<string[]> {
  if (!(await dirExists(dirPath))) {
    return [];
  }
  const results: string[] = [];
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const nested = await walkFiles(full);
      results.push(...nested);
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function humanizeStem(stem: string): string {
  return stem
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (ACRONYMS.has(lower)) {
        return lower.toUpperCase();
      }
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

function inferCategory(text: string): string {
  const lower = text.toLowerCase();
  if (/(ui|ux|design|layout|component|frontend|accessibility|a11y|figma)/.test(lower)) {
    return 'UI/UX';
  }
  if (/(css|tailwind|style|styling|theme|token)/.test(lower)) {
    return 'Styling';
  }
  if (/(state|store|redux|zustand|context|cache|client-state)/.test(lower)) {
    return 'State';
  }
  if (/(security|auth|oauth|jwt|rls|xss|csrf|pentest|crypto|audit|hardening)/.test(lower)) {
    return 'Security';
  }
  if (/(db|database|sql|postgres|supabase|prisma|drizzle|schema|migration)/.test(lower)) {
    return 'Database';
  }
  if (/(test|vitest|playwright|jest|cypress|qa|e2e|spec)/.test(lower)) {
    return 'Testing';
  }
  if (/(backend|api|server|node|express|next|route|webhook|worker)/.test(lower)) {
    return 'Backend';
  }
  return 'General';
}

export function extractFrontmatter(rawContent: string): {
  hasFrontmatter: boolean;
  data: Record<string, unknown>;
  body: string;
} {
  const match = FRONTMATTER_REGEX.exec(rawContent);
  if (match) {
    const yamlText = match[1];
    const body = rawContent.slice(match[0].length);
    try {
      const parsed = yaml.load(yamlText);
      const data =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      return { hasFrontmatter: true, data, body };
    } catch {
      return { hasFrontmatter: true, data: {}, body };
    }
  }

  const emptyMatch = EMPTY_FRONTMATTER_REGEX.exec(rawContent);
  if (emptyMatch) {
    return {
      hasFrontmatter: true,
      data: {},
      body: rawContent.slice(emptyMatch[0].length),
    };
  }

  return { hasFrontmatter: false, data: {}, body: rawContent };
}

function normalizeStringArray(value: unknown): string[] {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed) {
          out.push(trimmed);
        }
      }
    }
    return out;
  }
  return [];
}

function normalizeAgentRef(ref: string): string {
  let clean = normalizePosixPath(ref.trim()).replace(/^@+/, '');
  clean = clean.replace(/^(?:\.antigravity|\.agents|\.agent)\/agents\//i, '');
  clean = clean.replace(/^agents\//i, '');
  clean = clean.replace(/\.md$/i, '');
  const base = path.posix.basename(clean);
  return base.toLowerCase();
}

function extractFirstDescription(body: string): string {
  const lines = body.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed.startsWith('#') || trimmed.startsWith('```') || trimmed === '---') {
      continue;
    }
    const clean = trimmed.replace(/^[-*+]\s+/, '').replace(/\*\*/g, '').trim();
    if (clean) {
      return clean.length > 120 ? `${clean.slice(0, 117)}...` : clean;
    }
  }
  return '';
}

function parseSkillFile(
  absolutePath: string,
  relativePath: string,
  rawContent: string,
  baseSkillsDirRel: string,
  isSkillMdFolderStyle: boolean,
  scope: 'workspace' | 'global' = 'workspace'
): SkillInfo {
  const { data, body } = extractFrontmatter(rawContent);

  let id: string;
  if (isSkillMdFolderStyle) {
    const relFromSkills = normalizePosixPath(
      path.posix.relative(baseSkillsDirRel, path.posix.dirname(relativePath))
    );
    id = relFromSkills && relFromSkills !== '.' ? relFromSkills : path.posix.basename(path.posix.dirname(relativePath));
  } else {
    const relFromSkills = normalizePosixPath(path.posix.relative(baseSkillsDirRel, relativePath));
    id = relFromSkills.replace(/\.md$/i, '');
  }

  const yamlName = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : null;
  const defaultTitle = isSkillMdFolderStyle ? `${id} / SKILL.md` : `${id}.md`;
  const name = yamlName ?? defaultTitle;

  const yamlDesc =
    typeof data.description === 'string' && data.description.trim()
      ? data.description.trim()
      : null;
  const rawDesc = yamlDesc ?? (extractFirstDescription(body) || defaultTitle);
  const description = rawDesc.length > 120 ? `${rawDesc.slice(0, 117)}...` : rawDesc;

  const yamlCat =
    typeof data.category === 'string' && data.category.trim() ? data.category.trim() : null;
  const category = yamlCat ?? inferCategory(`${id} ${relativePath} ${name} ${description}`);

  return {
    id,
    name,
    relativePath,
    absolutePath,
    category,
    description,
    exists: true,
    scope,
    ...(scope === 'workspace'
      ? {
          charCount: rawContent.length,
          tokenEstimate: Math.ceil(rawContent.length / 4),
        }
      : {}),
  };
}

async function discoverSkills(
  workspaceRoot: string,
  configuredSkillsDir?: string
): Promise<{ skills: SkillInfo[]; charCounts: Map<string, number> }> {
  const discovered: SkillInfo[] = [];
  const charCounts = new Map<string, number>();
  const seenAbs = new Set<string>();
  const seenRel = new Set<string>();

  const addSkillFile = async (
    absFile: string,
    baseRelDir: string,
    isSkillMdFolderStyle: boolean
  ): Promise<void> => {
    const absKey = toPathKey(absFile);
    const relPath = normalizePosixPath(path.relative(workspaceRoot, absFile));
    if (seenAbs.has(absKey) || seenRel.has(relPath)) {
      return;
    }
    seenAbs.add(absKey);
    seenRel.add(relPath);
    const raw = await fs.readFile(absFile, 'utf8');
    charCounts.set(absKey, raw.length);
    discovered.push(parseSkillFile(absFile, relPath, raw, baseRelDir, isSkillMdFolderStyle));
  };

  // 1. .agents/skills/**/SKILL.md
  for (const baseRel of ['.agents/skills', '.agent/skills']) {
    const absBase = path.resolve(workspaceRoot, baseRel);
    const files = await walkFiles(absBase);
    for (const file of files) {
      if (path.basename(file).toUpperCase() === 'SKILL.MD') {
        await addSkillFile(file, baseRel, true);
      }
    }
  }

  // 2. .antigravity/skills/**/*.md
  {
    const baseRel = '.antigravity/skills';
    const absBase = path.resolve(workspaceRoot, baseRel);
    const files = await walkFiles(absBase);
    for (const file of files) {
      if (file.toLowerCase().endsWith('.md')) {
        const isFolderSkill = path.basename(file).toUpperCase() === 'SKILL.MD';
        await addSkillFile(file, baseRel, isFolderSkill);
      }
    }
  }

  // 3. Custom configured skillsDirectory (if outside standard locations)
  if (configuredSkillsDir) {
    const normCustom = normalizePosixPath(configuredSkillsDir);
    if (normCustom) {
      const absBase = path.resolve(workspaceRoot, normCustom);
      const files = await walkFiles(absBase);
      for (const file of files) {
        if (path.basename(file).toUpperCase() === 'SKILL.MD') {
          await addSkillFile(file, normCustom, true);
        }
      }
      for (const file of files) {
        if (file.toLowerCase().endsWith('.md') && path.basename(file).toUpperCase() !== 'SKILL.MD') {
          await addSkillFile(file, normCustom, false);
        }
      }
    }
  }

  return { skills: discovered, charCounts };
}

const GLOBAL_SKILLS_CACHE_TTL_MS = 15_000;
const globalSkillsCache = new Map<string, { timestamp: number; skills: SkillInfo[] }>();

async function readHeadUtf8(filePath: string, maxBytes = 4096): Promise<string> {
  const fh = await fs.open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
}

async function discoverGlobalSkills(homeDir: string): Promise<SkillInfo[]> {
  const resolvedHome = path.resolve(homeDir);
  const cacheKey = process.platform === 'win32' ? resolvedHome.toLowerCase() : resolvedHome;
  const cached = globalSkillsCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < GLOBAL_SKILLS_CACHE_TTL_MS) {
    return cached.skills.map((s) => ({ ...s }));
  }

  const globalRoots: Array<{ relDir: string; allowFlatMd: boolean }> = [
    { relDir: '.agents/skills', allowFlatMd: false },
    { relDir: '.agent/skills', allowFlatMd: false },
    { relDir: '.antigravity/skills', allowFlatMd: true },
    { relDir: '.gemini/antigravity/skills', allowFlatMd: false },
    { relDir: '.gemini/antigravity/builtin/skills', allowFlatMd: false },
  ];

  interface CandidateGlobalSkill {
    absFile: string;
    relPath: string;
    baseRel: string;
    isFolderSkill: boolean;
  }

  const candidates: CandidateGlobalSkill[] = [];
  const seenAbs = new Set<string>();
  const seenRel = new Set<string>();

  for (const rootSpec of globalRoots) {
    const absBase = path.resolve(resolvedHome, rootSpec.relDir);
    if (!(await dirExists(absBase))) {
      continue;
    }

    let entries;
    try {
      entries = await fs.readdir(absBase, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.isDirectory()) {
        const skillMdUpper = path.join(absBase, entry.name, 'SKILL.md');
        const absFile = skillMdUpper;
        const absKey = toPathKey(absFile);
        const relUnderHome = normalizePosixPath(path.relative(resolvedHome, absFile));
        const tildePath = `~/${relUnderHome}`;
        if (!seenAbs.has(absKey) && !seenRel.has(tildePath)) {
          seenAbs.add(absKey);
          seenRel.add(tildePath);
          candidates.push({
            absFile,
            relPath: tildePath,
            baseRel: `~/${rootSpec.relDir}`,
            isFolderSkill: true,
          });
        }
      } else if (rootSpec.allowFlatMd && entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        const absFile = path.join(absBase, entry.name);
        const absKey = toPathKey(absFile);
        const relUnderHome = normalizePosixPath(path.relative(resolvedHome, absFile));
        const tildePath = `~/${relUnderHome}`;
        if (!seenAbs.has(absKey) && !seenRel.has(tildePath)) {
          seenAbs.add(absKey);
          seenRel.add(tildePath);
          candidates.push({
            absFile,
            relPath: tildePath,
            baseRel: `~/${rootSpec.relDir}`,
            isFolderSkill: false,
          });
        }
      }
    }
  }

  const discovered: SkillInfo[] = [];
  const BATCH_SIZE = 64;
  for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
    const batch = candidates.slice(i, i + BATCH_SIZE);
    const parsedBatch = await Promise.all(
      batch.map(async (item): Promise<SkillInfo | null> => {
        try {
          const head = await readHeadUtf8(item.absFile);
          return parseSkillFile(
            item.absFile,
            item.relPath,
            head,
            item.baseRel,
            item.isFolderSkill,
            'global'
          );
        } catch {
          return null;
        }
      })
    );
    for (const skill of parsedBatch) {
      if (skill) {
        discovered.push(skill);
      }
    }
  }

  globalSkillsCache.set(cacheKey, { timestamp: Date.now(), skills: discovered });
  return discovered.map((s) => ({ ...s }));
}

async function readMcpConfigFile(
  absPath: string,
  sourceLabel: string,
  scope: 'workspace' | 'global',
  servers: McpServerInfo[],
  seenIds: Set<string>
): Promise<void> {
  if (!(await fileExists(absPath))) {
    return;
  }

  try {
    const raw = await fs.readFile(absPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') {
      return;
    }
    const mcpServersObj = (parsed as { mcpServers?: unknown }).mcpServers;
    if (!mcpServersObj || typeof mcpServersObj !== 'object' || Array.isArray(mcpServersObj)) {
      return;
    }

    for (const [serverId, entryRaw] of Object.entries(mcpServersObj as Record<string, unknown>)) {
      if (seenIds.has(serverId)) {
        continue;
      }
      seenIds.add(serverId);

      const entry =
        entryRaw && typeof entryRaw === 'object' && !Array.isArray(entryRaw)
          ? (entryRaw as Record<string, unknown>)
          : {};

      const urlStr =
        typeof entry.url === 'string' && entry.url.trim()
          ? entry.url.trim()
          : typeof entry.serverUrl === 'string' && entry.serverUrl.trim()
            ? entry.serverUrl.trim()
            : undefined;

      let command: string | undefined;
      if (typeof entry.command === 'string' && entry.command.trim()) {
        const args = Array.isArray(entry.args)
          ? entry.args.filter((a): a is string => typeof a === 'string')
          : [];
        command = args.length > 0 ? `${entry.command.trim()} ${args.join(' ')}` : entry.command.trim();
      } else if (urlStr) {
        command = urlStr;
      }

      let transport: McpServerInfo['transport'] = 'unknown';
      const explicitTransport =
        typeof entry.transport === 'string'
          ? entry.transport.toLowerCase()
          : typeof entry.type === 'string'
            ? entry.type.toLowerCase()
            : '';
      if (explicitTransport === 'stdio' || explicitTransport === 'sse' || explicitTransport === 'http') {
        transport = explicitTransport;
      } else if (typeof entry.command === 'string' && entry.command.trim()) {
        transport = 'stdio';
      } else if (urlStr) {
        transport = urlStr.toLowerCase().includes('/sse') ? 'sse' : 'http';
      }

      const info: McpServerInfo = {
        id: serverId,
        sourcePath: sourceLabel,
        transport,
        scope,
      };
      if (command !== undefined) {
        info.command = command;
      }
      if (typeof entry.disabled === 'boolean') {
        info.disabled = entry.disabled;
      }

      servers.push(info);
    }
  } catch {
    // Ignore malformed mcp_config.json so the rest of the workspace still loads
  }
}

async function discoverMcpServers(workspaceRoot: string): Promise<McpServerInfo[]> {
  const candidateRelPaths = [
    '.agents/mcp_config.json',
    '.agent/mcp_config.json',
    '.antigravity/mcp_config.json',
  ];

  const servers: McpServerInfo[] = [];
  const seenIds = new Set<string>();

  for (const relPath of candidateRelPaths) {
    const absPath = path.resolve(workspaceRoot, relPath);
    await readMcpConfigFile(absPath, normalizePosixPath(relPath), 'workspace', servers, seenIds);
  }

  return servers;
}

async function discoverGlobalMcpServers(homeDir: string): Promise<McpServerInfo[]> {
  const resolvedHome = path.resolve(homeDir);
  const servers: McpServerInfo[] = [];
  const seenIds = new Set<string>();

  const staticRelPaths = [
    '.gemini/config/mcp_config.json',
    '.gemini/antigravity/mcp_config.json',
    '.agents/mcp_config.json',
    '.agent/mcp_config.json',
    '.antigravity/mcp_config.json',
  ];

  for (const relPath of staticRelPaths) {
    const absPath = path.resolve(resolvedHome, relPath);
    await readMcpConfigFile(absPath, `~/${normalizePosixPath(relPath)}`, 'global', servers, seenIds);
  }

  // Also scan ~/.gemini/config/plugins/*/mcp_config.json
  const pluginsDir = path.resolve(resolvedHome, '.gemini/config/plugins');
  if (await dirExists(pluginsDir)) {
    try {
      const entries = await fs.readdir(pluginsDir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue;
        }
        const pluginMcpAbs = path.join(pluginsDir, entry.name, 'mcp_config.json');
        const sourceLabel = `~/.gemini/config/plugins/${entry.name}/mcp_config.json`;
        await readMcpConfigFile(pluginMcpAbs, sourceLabel, 'global', servers, seenIds);
      }
    } catch {
      // Ignore unreadable plugin dir
    }
  }

  return servers;
}

function extractHeadings(body: string): { roleTitle: string | null; firstHeading: string | null } {
  const lines = body.split(/\r?\n/);
  let roleTitle: string | null = null;
  let firstHeading: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    const roleMatch = /^#\s+Role\s*:\s*(.+)$/i.exec(trimmed);
    if (roleMatch && roleTitle === null) {
      roleTitle = roleMatch[1].trim();
    }
    const h1Match = /^#\s+(.+)$/.exec(trimmed);
    if (h1Match && firstHeading === null) {
      firstHeading = h1Match[1].trim();
    }
    if (roleTitle !== null && firstHeading !== null) {
      break;
    }
  }

  return { roleTitle, firstHeading };
}

function classifyRole(
  yamlRole: unknown,
  id: string,
  roleTitle: string | null,
  delegatesTo: string[],
  supervisedBy: string | null
): AgentRole {
  if (typeof yamlRole === 'string' && yamlRole.trim()) {
    const lower = yamlRole.trim().toLowerCase();
    if (/(orchestrator|manager|lead)/.test(lower)) {
      return 'orchestrator';
    }
    if (/(auditor|qa|security|reviewer|tester|hacker)/.test(lower)) {
      return 'auditor';
    }
    return 'worker';
  }

  const roleLower = (roleTitle ?? '').toLowerCase();
  const idLower = id.toLowerCase();

  if (
    idLower === 'manager' ||
    idLower === 'orchestrator' ||
    /\borchestrator\b/.test(roleLower) ||
    /architect\s*&\s*orchestrator/.test(roleLower) ||
    (delegatesTo.length > 0 && supervisedBy === null)
  ) {
    return 'orchestrator';
  }

  const auditorCue = /(auditor|qa|security|hacker|tester|review)/i;
  if (auditorCue.test(idLower) || auditorCue.test(roleLower)) {
    return 'auditor';
  }

  return 'worker';
}

function extractInlineCondition(line: string): string | undefined {
  const explicitCond = /(?:\(|\[)\s*(?:condition\s*:\s*([^)\]]+)|(on\s*:\s*[^)\]]+)|(fallback))\s*(?:\)|\])/i.exec(
    line
  );
  if (!explicitCond) {
    return undefined;
  }
  const raw = explicitCond[1] ?? explicitCond[2] ?? explicitCond[3];
  const cleaned = raw ? raw.trim() : '';
  return cleaned || undefined;
}

function parseYamlDelegations(
  value: unknown,
  selfId: string
): { targets: string[]; conditions: Record<string, string> } {
  const targets: string[] = [];
  const conditions: Record<string, string> = {};
  const seen = new Set<string>();

  const addEntry = (rawTarget: string, rawCondition?: string) => {
    const norm = normalizeAgentRef(rawTarget);
    if (!norm || norm === selfId) {
      return;
    }
    const cleanCond = typeof rawCondition === 'string' && rawCondition.trim() ? rawCondition.trim() : undefined;
    if (!seen.has(norm)) {
      seen.add(norm);
      targets.push(norm);
    }
    if (cleanCond && !conditions[norm]) {
      conditions[norm] = cleanCond;
    }
  };

  if (typeof value === 'string') {
    addEntry(value);
    return { targets, conditions };
  }

  const items = Array.isArray(value) ? value : value && typeof value === 'object' ? [value] : [];
  for (const item of items) {
    if (typeof item === 'string') {
      addEntry(item);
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
      const rawCond =
        typeof obj.condition === 'string'
          ? obj.condition
          : typeof obj.when === 'string'
            ? obj.when
            : undefined;
      if (rawTarget.trim()) {
        addEntry(rawTarget, rawCond);
      }
    }
  }

  return { targets, conditions };
}

function normalizeOnMaxRetries(raw: unknown): MaxRetriesBehavior | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const clean = raw.trim().toLowerCase();
  if (clean === 'halt' || clean === 'stop') {
    return 'halt';
  }
  if (clean === 'escalate_to_supervisor' || clean === 'escalate') {
    return 'escalate_to_supervisor';
  }
  return undefined;
}

function parseYamlCoWorkers(value: unknown, selfId: string): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  for (const raw of normalizeStringArray(value)) {
    const norm = normalizeAgentRef(raw);
    if (norm && norm !== selfId && !seen.has(norm)) {
      seen.add(norm);
      results.push(norm);
    }
  }
  return results;
}

function extractProseCoWorkers(body: string, selfId: string): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const lines = body.split(/\r?\n/);
  for (const line of lines) {
    if (!/\b(?:collaborates?\s+with|co-?workers?)\b/i.test(line)) {
      continue;
    }
    AGENT_REF_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = AGENT_REF_REGEX.exec(line)) !== null) {
      const targetId = match[1].toLowerCase();
      if (targetId && targetId !== selfId && !seen.has(targetId)) {
        seen.add(targetId);
        results.push(targetId);
      }
    }
  }
  return results;
}

function parseYamlFeedbackLoops(value: unknown, selfId: string): FeedbackLoopEdge[] {
  const items = Array.isArray(value) ? value : value && typeof value === 'object' ? [value] : [];
  const loops: FeedbackLoopEdge[] = [];
  const seenKeys = new Set<string>();

  for (const item of items) {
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
    const target = normalizeAgentRef(rawTarget);
    if (!target || target === selfId) {
      continue;
    }

    const rawTrigger =
      typeof obj.trigger === 'string' && obj.trigger.trim()
        ? obj.trigger.trim()
        : typeof obj.condition === 'string' && obj.condition.trim()
          ? obj.condition.trim()
          : 'on: review_needed';

    const dedupeKey = `${target}::${rawTrigger.toLowerCase()}`;
    if (seenKeys.has(dedupeKey)) {
      continue;
    }
    seenKeys.add(dedupeKey);

    const rawAction = typeof obj.action === 'string' && obj.action.trim() ? obj.action.trim() : undefined;
    const rawMaxRetries = obj.max_retries !== undefined ? obj.max_retries : obj.maxRetries;
    const parsedMax =
      typeof rawMaxRetries === 'number' && Number.isFinite(rawMaxRetries) && rawMaxRetries > 0
        ? Math.floor(rawMaxRetries)
        : undefined;
    const rawOnMax = normalizeOnMaxRetries(
      obj.on_max_retries !== undefined ? obj.on_max_retries : obj.onMaxRetries
    );

    const edge: FeedbackLoopEdge = {
      target,
      trigger: rawTrigger,
      ...(rawAction ? { action: rawAction } : {}),
      ...(parsedMax !== undefined ? { maxRetries: parsedMax } : {}),
      ...(rawOnMax ? { onMaxRetries: rawOnMax } : {}),
    };
    loops.push(edge);
  }

  return loops;
}

function extractProseDelegations(
  body: string,
  selfId: string
): { targets: string[]; conditions: Record<string, string> } {
  const results: string[] = [];
  const conditions: Record<string, string> = {};
  const seen = new Set<string>();
  const lines = body.split(/\r?\n/);

  let inDelegationSection = false;

  for (const line of lines) {
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line.trim());
    if (headingMatch) {
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();
      if (level <= 2 && /^(execution\s*order|delegation|subagents)\b/i.test(title)) {
        inDelegationSection = true;
      } else if (level <= 2) {
        inDelegationSection = false;
      }
      continue;
    }

    if (!inDelegationSection && !DELEGATION_VERB_REGEX.test(line)) {
      continue;
    }

    const lineCondition = extractInlineCondition(line);
    AGENT_REF_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = AGENT_REF_REGEX.exec(line)) !== null) {
      const targetId = match[1].toLowerCase();
      if (targetId !== selfId) {
        if (!seen.has(targetId)) {
          seen.add(targetId);
          results.push(targetId);
        }
        if (lineCondition && !conditions[targetId]) {
          conditions[targetId] = lineCondition;
        }
      }
    }
  }

  return { targets: results, conditions };
}

function extractProseSupervision(body: string, selfId: string): string | null {
  const lines = body.split(/\r?\n/);
  for (const line of lines) {
    const match = REPORT_TO_REGEX.exec(line);
    if (match) {
      const targetId = match[1].toLowerCase();
      if (targetId !== selfId) {
        return targetId;
      }
    }
  }
  return null;
}

function extractProseSkills(body: string): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  SKILL_PATH_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SKILL_PATH_REGEX.exec(body)) !== null) {
    const norm = normalizePosixPath(match[0]);
    if (!seen.has(norm)) {
      seen.add(norm);
      results.push(norm);
    }
  }
  return results;
}

function resolveSkillReferences(
  refs: string[],
  allSkills: SkillInfo[],
  workspaceRoot: string,
  skillsDir = '.agents/skills',
  globalSkills: SkillInfo[] = [],
  homeDir = os.homedir()
): SkillInfo[] {
  const resolved: SkillInfo[] = [];
  const seenKeys = new Set<string>();

  const findInList = (list: SkillInfo[], normRef: string): SkillInfo | undefined =>
    list.find(
      (s) =>
        s.relativePath === normRef ||
        s.id === normRef ||
        s.relativePath === normalizePosixPath(path.posix.join(skillsDir, normRef, 'SKILL.md')) ||
        s.relativePath === normalizePosixPath(path.posix.join('.agents/skills', normRef, 'SKILL.md')) ||
        s.relativePath === normalizePosixPath(path.posix.join('.agent/skills', normRef, 'SKILL.md')) ||
        s.relativePath === normalizePosixPath(path.posix.join('.antigravity/skills', `${normRef}.md`)) ||
        s.relativePath === `~/${normalizePosixPath(path.posix.join('.agents/skills', normRef, 'SKILL.md'))}` ||
        s.relativePath === `~/${normalizePosixPath(path.posix.join('.gemini/antigravity/skills', normRef, 'SKILL.md'))}` ||
        s.relativePath === `~/${normalizePosixPath(path.posix.join('.gemini/antigravity/builtin/skills', normRef, 'SKILL.md'))}`
    );

  for (const rawRef of refs) {
    const normRef = normalizePosixPath(rawRef);
    if (!normRef) {
      continue;
    }

    const match = findInList(allSkills, normRef) ?? findInList(globalSkills, normRef);

    if (match) {
      if (!seenKeys.has(match.relativePath)) {
        seenKeys.add(match.relativePath);
        resolved.push({ ...match });
      }
      continue;
    }

    const relativePath = normRef.includes('/')
      ? normRef
      : normalizePosixPath(path.posix.join(skillsDir, normRef, 'SKILL.md'));

    if (seenKeys.has(relativePath)) {
      continue;
    }
    seenKeys.add(relativePath);

    const isFolderSkill = path.posix.basename(relativePath).toUpperCase() === 'SKILL.MD';
    let id: string;
    if (isFolderSkill) {
      id = path.posix.basename(path.posix.dirname(relativePath));
    } else {
      id = path.posix.basename(relativePath, '.md');
    }

    const isTilde = relativePath.startsWith('~/');
    const resolvedAbsolute = isTilde
      ? path.resolve(homeDir, relativePath.slice(2))
      : path.resolve(workspaceRoot, relativePath);

    const name = isFolderSkill ? `${id} / SKILL.md` : path.posix.basename(relativePath);
    resolved.push({
      id,
      name,
      relativePath,
      absolutePath: resolvedAbsolute,
      category: inferCategory(`${id} ${relativePath}`),
      description: 'Skill file missing on disk',
      exists: false,
      scope: isTilde ? 'global' : 'workspace',
    });
  }

  return resolved;
}

export function parseAgentFile(
  absolutePath: string,
  relativePath: string,
  rawContent: string,
  workspaceRoot: string,
  allSkills: SkillInfo[],
  skillsDir = '.agents/skills',
  globalSkills: SkillInfo[] = [],
  homeDir = os.homedir(),
  skillCharCounts?: Map<string, number>
): AgentNode {
  const normRelativePath = normalizePosixPath(relativePath);
  const stem = path.basename(absolutePath, '.md');
  const id = stem.toLowerCase();

  const { data, body } = extractFrontmatter(rawContent);
  const { roleTitle, firstHeading } = extractHeadings(body);

  const yamlName = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : null;
  const name = yamlName ?? roleTitle ?? firstHeading ?? humanizeStem(stem);

  const rawModel = typeof data.model === 'string' ? data.model.trim() : '';
  const model = rawModel || 'auto';

  const rawThinking =
    typeof data.thinking_level === 'string'
      ? data.thinking_level
      : typeof data.thinkingLevel === 'string'
      ? data.thinkingLevel
      : typeof data.reasoning_effort === 'string'
      ? data.reasoning_effort
      : '';
  const cleanThinking = rawThinking.trim().toLowerCase();
  const thinkingLevel =
    cleanThinking === 'low' ||
    cleanThinking === 'medium' ||
    cleanThinking === 'high' ||
    cleanThinking === 'xhigh'
      ? cleanThinking
      : undefined;

  // Delegates To (plain strings, { target, condition } objects, or prose)
  const hasYamlDelegates = data.delegates_to !== undefined || data.delegatesTo !== undefined;
  const yamlDelegatesRaw = data.delegates_to !== undefined ? data.delegates_to : data.delegatesTo;
  const parsedDelegations = hasYamlDelegates
    ? parseYamlDelegations(yamlDelegatesRaw, id)
    : extractProseDelegations(body, id);
  const delegatesTo = parsedDelegations.targets;
  const delegationConditions = parsedDelegations.conditions;

  // Collaborates With (symmetric peers)
  const hasYamlCoWorkers = data.collaborates_with !== undefined || data.collaboratesWith !== undefined;
  const yamlCoWorkersRaw =
    data.collaborates_with !== undefined ? data.collaborates_with : data.collaboratesWith;
  const collaboratesWith = hasYamlCoWorkers
    ? parseYamlCoWorkers(yamlCoWorkersRaw, id)
    : extractProseCoWorkers(body, id);

  // Feedback Loops (directed peer/review handoffs & bounded retries)
  const hasYamlFeedback = data.feedback_loops !== undefined || data.feedbackLoops !== undefined;
  const yamlFeedbackRaw =
    data.feedback_loops !== undefined ? data.feedback_loops : data.feedbackLoops;
  const feedbackLoops = hasYamlFeedback ? parseYamlFeedbackLoops(yamlFeedbackRaw, id) : [];

  // Supervised By
  const hasYamlSupervision = data.supervised_by !== undefined || data.supervisedBy !== undefined;
  const yamlSupervisionRaw =
    data.supervised_by !== undefined ? data.supervised_by : data.supervisedBy;
  let supervisedBy: string | null = null;
  if (hasYamlSupervision) {
    if (typeof yamlSupervisionRaw === 'string' && yamlSupervisionRaw.trim()) {
      const normalizedSup = normalizeAgentRef(yamlSupervisionRaw);
      supervisedBy = normalizedSup && normalizedSup !== id ? normalizedSup : null;
    } else {
      supervisedBy = null;
    }
  } else {
    supervisedBy = extractProseSupervision(body, id);
  }

  // Role
  const role = classifyRole(data.role, id, roleTitle, delegatesTo, supervisedBy);

  // Skills
  const hasYamlSkills = data.skills !== undefined;
  const skillRefs = hasYamlSkills ? normalizeStringArray(data.skills) : extractProseSkills(body);
  const skills = resolveSkillReferences(
    skillRefs,
    allSkills,
    workspaceRoot,
    skillsDir,
    globalSkills,
    homeDir
  );
  const missingSkillsCount = skills.filter((s) => !s.exists).length;

  // MCP Servers
  const yamlMcpRaw = data.mcp_servers !== undefined ? data.mcp_servers : data.mcpServers;
  const mcpServers: string[] = [];
  const seenMcp = new Set<string>();
  for (const serverId of normalizeStringArray(yamlMcpRaw)) {
    if (!seenMcp.has(serverId)) {
      seenMcp.add(serverId);
      mcpServers.push(serverId);
    }
  }

  const attachedSkillChars = skills
    .filter((s) => s.exists)
    .map((s) => skillCharCounts?.get(toPathKey(s.absolutePath)) ?? 0);
  const tokenEstimate = calculateTokenEstimate(
    rawContent.length,
    attachedSkillChars,
    mcpServers.length
  );

function extractAgentDescription(
  data: Record<string, unknown>,
  body: string,
  role: AgentRole,
  name: string
): string {
  const fromYaml =
    (typeof data.description === 'string' && data.description.trim()) ||
    (typeof data.summary === 'string' && data.summary.trim()) ||
    '';
  if (fromYaml) {
    return fromYaml.replace(/\s+/g, ' ').trim().slice(0, 260);
  }

  const lines = body.replace(/\r\n/g, '\n').split('\n');
  let inCodeFence = false;
  const collected: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```')) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || !trimmed) {
      if (collected.length > 0 && !trimmed) {
        break;
      }
      continue;
    }
    // Skip markdown headings and structural metadata lines
    if (/^#{1,6}\s+/.test(trimmed)) {
      continue;
    }
    if (/^(?:[-*]\s*)?(?:\*\*)?(?:reports?\s+to|supervised\s+by|delegates?\s+to|collaborates?\s+with|feedback\s+loops?|skills?|mcps?|model|role|thinking)\s*:/i.test(trimmed)) {
      continue;
    }
    if (/^[-*_]{3,}$/.test(trimmed)) {
      continue;
    }
    const cleaned = trimmed
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+\.\s+/, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[`*_~]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned.length >= 12) {
      collected.push(cleaned);
      if (collected.join(' ').length >= 180) {
        break;
      }
    }
  }

  if (collected.length > 0) {
    const joined = collected.join(' ').replace(/\s+/g, ' ').trim();
    return joined.length > 240 ? joined.slice(0, 237).trimEnd() + '…' : joined;
  }

  if (role === 'orchestrator') {
    return `Coordinates planning, task decomposition, and delegation across subagents for ${name}.`;
  }
  if (role === 'auditor') {
    return `Reviews, tests, and verifies outputs before completion as ${name}.`;
  }
  return `Executes scoped implementation and delivery tasks as ${name}.`;
}

  const description = extractAgentDescription(data, body, role, name);

  const node: AgentNode = {
    id,
    name,
    role,
    description,
    model,
    relativePath: normRelativePath,
    absolutePath: path.resolve(absolutePath),
    supervisedBy,
    delegatesTo,
    skills,
    missingSkillsCount,
    mcpServers,
    subagentCount: delegatesTo.length,
    tokenEstimate,
    rawContent,
  };
  if (Object.keys(delegationConditions).length > 0) {
    node.delegationConditions = delegationConditions;
  }
  if (thinkingLevel) {
    node.thinkingLevel = thinkingLevel;
  }
  if (collaboratesWith.length > 0) {
    node.collaboratesWith = collaboratesWith;
  }
  if (feedbackLoops.length > 0) {
    node.feedbackLoops = feedbackLoops;
  }

  return node;
}

export async function scanWorkspace(
  workspaceRoot: string,
  options?: ScanWorkspaceOptions
): Promise<WorkspaceSnapshot> {
  const resolvedRoot = path.resolve(workspaceRoot);
  const workspaceName = path.basename(resolvedRoot) || resolvedRoot;

  const agentsDir = normalizePosixPath(options?.agentsDirectory || '.antigravity/agents') || '.antigravity/agents';
  const skillsDir = normalizePosixPath(options?.skillsDirectory || '.agents/skills') || '.agents/skills';
  const defaultLayout: LayoutDirection = options?.defaultLayout === 'LR' ? 'LR' : 'TB';

  // Rules file detection & parsing
  let rulesPath: string | null = null;
  let workspaceRules: WorkspaceSnapshot['workspaceRules'] = undefined;
  for (const candidate of ['.antigravity/rules.md', '.agent/rules.md', '.agents/rules.md']) {
    const absRules = path.resolve(resolvedRoot, candidate);
    if (await fileExists(absRules)) {
      rulesPath = normalizePosixPath(candidate);
      try {
        const rulesRaw = await fs.readFile(absRules, 'utf8');
        workspaceRules = parseWorkspaceRules(rulesRaw);
      } catch {
        workspaceRules = [];
      }
      break;
    }
  }

  // Skills, MCP & Layout discovery
  const homeDir = options?.homeDir || os.homedir();
  const includeGlobal = options?.includeGlobalSkills !== false;
  const [skillResult, globalSkills, allMcpServers, globalMcpServers, layout] = await Promise.all([
    discoverSkills(resolvedRoot, skillsDir),
    includeGlobal ? discoverGlobalSkills(homeDir) : Promise.resolve([]),
    discoverMcpServers(resolvedRoot),
    includeGlobal ? discoverGlobalMcpServers(homeDir) : Promise.resolve([]),
    readStudioLayout(resolvedRoot),
  ]);
  const allSkills = skillResult.skills;
  const skillCharCounts = skillResult.charCounts;

  // Agent discovery (deduplicated by resolved path and lowercase id)
  const agentDirCandidates = ['.antigravity/agents', '.agents/agents', '.agent/agents'];
  if (!agentDirCandidates.includes(agentsDir)) {
    agentDirCandidates.push(agentsDir);
  }

  const agents: AgentNode[] = [];
  const seenAgentPaths = new Set<string>();
  const seenAgentIds = new Set<string>();

  for (const dirRel of agentDirCandidates) {
    const absDir = path.resolve(resolvedRoot, dirRel);
    if (!(await dirExists(absDir))) {
      continue;
    }
    const entries = await fs.readdir(absDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) {
        continue;
      }
      const absFile = path.resolve(absDir, entry.name);
      const pathKey = toPathKey(absFile);
      const agentId = path.basename(entry.name, '.md').toLowerCase();

      if (seenAgentPaths.has(pathKey) || seenAgentIds.has(agentId)) {
        continue;
      }
      seenAgentPaths.add(pathKey);
      seenAgentIds.add(agentId);

      const rawContent = await fs.readFile(absFile, 'utf8');
      const relPath = normalizePosixPath(path.relative(resolvedRoot, absFile));
      const parsedAgent = parseAgentFile(
        absFile,
        relPath,
        rawContent,
        resolvedRoot,
        allSkills,
        skillsDir,
        globalSkills,
        homeDir,
        skillCharCounts
      );
      // Ensure full character count is read for any attached global skills (since global index only reads head)
      let needsTokenRecalc = false;
      for (const skill of parsedAgent.skills) {
        if (!skill.exists) {
          continue;
        }
        const key = toPathKey(skill.absolutePath);
        if (!skillCharCounts.has(key)) {
          try {
            const fullSkillText = await fs.readFile(skill.absolutePath, 'utf8');
            skillCharCounts.set(key, fullSkillText.length);
            needsTokenRecalc = true;
          } catch {
            skillCharCounts.set(key, 0);
          }
        }
        const exactChars = skillCharCounts.get(key) ?? 0;
        skill.charCount = exactChars;
        skill.tokenEstimate = Math.ceil(exactChars / 4);
      }
      if (needsTokenRecalc) {
        const attachedChars = parsedAgent.skills
          .filter((s) => s.exists)
          .map((s) => skillCharCounts.get(toPathKey(s.absolutePath)) ?? 0);
        parsedAgent.tokenEstimate = calculateTokenEstimate(
          rawContent.length,
          attachedChars,
          parsedAgent.mcpServers.length
        );
      }
      agents.push(parsedAgent);
    }
  }

  const hasConfig =
    agents.length > 0 || allSkills.length > 0 || allMcpServers.length > 0 || rulesPath !== null;

  const rawSnapshot: WorkspaceSnapshot = {
    workspaceName,
    workspaceRoot: resolvedRoot,
    hasConfig,
    rulesPath,
    ...(workspaceRules !== undefined ? { workspaceRules } : {}),
    agentsDir,
    skillsDir,
    agents,
    edges: [],
    allSkills,
    globalSkills,
    allMcpServers,
    globalMcpServers,
    layout,
    defaultLayout,
    lastUpdated: Date.now(),
  };

  return buildTopology(rawSnapshot);
}
