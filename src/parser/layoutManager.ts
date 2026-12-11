import * as fs from 'fs/promises';
import * as path from 'path';
import {
  AgentRole,
  GroupFrameColor,
  StudioGroupFrame,
  StudioLayout,
  StudioNodePosition,
} from '../types';

export const STUDIO_LAYOUT_RELATIVE_PATH = '.antigravity/studio-layout.json';

export const VALID_GROUP_COLORS: readonly GroupFrameColor[] = [
  'slate-blue',
  'emerald',
  'amber',
  'purple',
  'rose',
];

const GROUP_COLOR_SET = new Set<string>(VALID_GROUP_COLORS);

export function createEmptyStudioLayout(): StudioLayout {
  return {
    version: 1,
    groups: [],
    nodePositions: {},
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function sanitizeGroupColor(value: unknown): GroupFrameColor {
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (GROUP_COLOR_SET.has(trimmed)) {
      return trimmed as GroupFrameColor;
    }
  }
  return 'slate-blue';
}

export function sanitizeStudioLayout(raw: unknown): StudioLayout {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createEmptyStudioLayout();
  }

  const obj = raw as Record<string, unknown>;
  const groups: StudioGroupFrame[] = [];
  const seenGroupIds = new Set<string>();

  if (Array.isArray(obj.groups)) {
    for (const entry of obj.groups) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        continue;
      }
      const g = entry as Record<string, unknown>;
      const rawId = typeof g.id === 'string' ? g.id.trim() : '';
      if (!rawId || seenGroupIds.has(rawId)) {
        continue;
      }

      const rawBounds =
        g.bounds && typeof g.bounds === 'object' && !Array.isArray(g.bounds)
          ? (g.bounds as Record<string, unknown>)
          : null;
      if (
        !rawBounds ||
        !isFiniteNumber(rawBounds.x) ||
        !isFiniteNumber(rawBounds.y) ||
        !isFiniteNumber(rawBounds.width) ||
        !isFiniteNumber(rawBounds.height)
      ) {
        continue;
      }

      const rawTitle = typeof g.title === 'string' ? g.title.trim() : '';
      seenGroupIds.add(rawId);
      groups.push({
        id: rawId,
        title: rawTitle || 'Group',
        color: sanitizeGroupColor(g.color),
        bounds: {
          x: Math.round(rawBounds.x * 100) / 100,
          y: Math.round(rawBounds.y * 100) / 100,
          width: Math.max(120, Math.round(rawBounds.width * 100) / 100),
          height: Math.max(80, Math.round(rawBounds.height * 100) / 100),
        },
      });
    }
  }

  const nodePositions: Record<string, StudioNodePosition> = {};
  if (obj.nodePositions && typeof obj.nodePositions === 'object' && !Array.isArray(obj.nodePositions)) {
    for (const [rawAgentId, posRaw] of Object.entries(obj.nodePositions as Record<string, unknown>)) {
      const agentId = rawAgentId.trim().toLowerCase();
      if (!agentId || !posRaw || typeof posRaw !== 'object' || Array.isArray(posRaw)) {
        continue;
      }
      const p = posRaw as Record<string, unknown>;
      if (isFiniteNumber(p.x) && isFiniteNumber(p.y)) {
        nodePositions[agentId] = {
          x: Math.round(p.x * 100) / 100,
          y: Math.round(p.y * 100) / 100,
        };
      }
    }
  }

  return {
    version: 1,
    groups,
    nodePositions,
  };
}

export async function readStudioLayout(workspaceRoot: string): Promise<StudioLayout> {
  const layoutPath = path.resolve(workspaceRoot, STUDIO_LAYOUT_RELATIVE_PATH);
  try {
    const rawText = await fs.readFile(layoutPath, 'utf8');
    const parsed = JSON.parse(rawText) as unknown;
    return sanitizeStudioLayout(parsed);
  } catch {
    return createEmptyStudioLayout();
  }
}

export async function writeStudioLayout(
  workspaceRoot: string,
  layout: StudioLayout
): Promise<StudioLayout> {
  const sanitized = sanitizeStudioLayout(layout);
  const layoutPath = path.resolve(workspaceRoot, STUDIO_LAYOUT_RELATIVE_PATH);
  await fs.mkdir(path.dirname(layoutPath), { recursive: true });
  await fs.writeFile(layoutPath, `${JSON.stringify(sanitized, null, 2)}\n`, 'utf8');
  return sanitized;
}

function slugifyGroupTitle(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export async function addGeneratedTeamGroupFrame(
  workspaceRoot: string,
  groupTitle: string,
  agents: Array<{
    id: string;
    role: AgentRole;
    supervisedBy: string | null;
    delegatesTo: Array<{ target: string }>;
  }>,
  existingAgentCount = 0
): Promise<{ layout: StudioLayout; groupFrame: StudioGroupFrame }> {
  if (agents.length === 0) {
    throw new Error('Cannot create a group frame for an empty agent batch.');
  }

  const layout = await readStudioLayout(workspaceRoot);
  const batchIds = agents.map((a) => a.id.trim().toLowerCase());
  const batchIdSet = new Set(batchIds);

  const childrenMap = new Map<string, string[]>();
  for (const id of batchIds) {
    childrenMap.set(id, []);
  }

  for (const agent of agents) {
    const id = agent.id.trim().toLowerCase();
    for (const del of agent.delegatesTo) {
      const targetId = del.target.trim().toLowerCase();
      if (batchIdSet.has(targetId) && targetId !== id) {
        const list = childrenMap.get(id)!;
        if (!list.includes(targetId)) {
          list.push(targetId);
        }
      }
    }
    if (agent.supervisedBy) {
      const supId = agent.supervisedBy.trim().toLowerCase();
      if (batchIdSet.has(supId) && supId !== id) {
        const list = childrenMap.get(supId)!;
        if (!list.includes(id)) {
          list.push(id);
        }
      }
    }
  }

  const rankById = new Map<string, number>();
  const queue: string[] = [];
  for (const agent of agents) {
    const id = agent.id.trim().toLowerCase();
    const sup = agent.supervisedBy ? agent.supervisedBy.trim().toLowerCase() : null;
    if (!sup || !batchIdSet.has(sup)) {
      if (!rankById.has(id)) {
        rankById.set(id, 0);
        queue.push(id);
      }
    }
  }
  if (queue.length === 0) {
    const fallbackRoot =
      agents.find((a) => a.role === 'orchestrator')?.id.trim().toLowerCase() ?? batchIds[0];
    rankById.set(fallbackRoot, 0);
    queue.push(fallbackRoot);
  }

  let head = 0;
  while (head < queue.length) {
    const curId = queue[head++];
    const curRank = rankById.get(curId) ?? 0;
    for (const childId of childrenMap.get(curId) ?? []) {
      if (!rankById.has(childId)) {
        rankById.set(childId, curRank + 1);
        queue.push(childId);
      }
    }
  }

  for (const id of batchIds) {
    if (!rankById.has(id)) {
      rankById.set(id, 0);
    }
  }

  const rowsByRank = new Map<number, string[]>();
  for (const id of batchIds) {
    const rank = rankById.get(id) ?? 0;
    const row = rowsByRank.get(rank);
    if (row) {
      row.push(id);
    } else {
      rowsByRank.set(rank, [id]);
    }
  }

  const X_STEP = 280;
  const Y_STEP = 170;
  const HW = 120;
  const HH = 54;
  const PAD_LEFT = 36;
  const PAD_RIGHT = 36;
  const PAD_TOP = 52;
  const PAD_BOTTOM = 36;

  const relPositions = new Map<string, StudioNodePosition>();
  const sortedRanks = Array.from(rowsByRank.keys()).sort((a, b) => a - b);
  let relMinX = Infinity;
  let relMaxX = -Infinity;
  let relMinY = Infinity;
  let relMaxY = -Infinity;

  for (const rank of sortedRanks) {
    const row = rowsByRank.get(rank)!;
    const n = row.length;
    for (let i = 0; i < n; i += 1) {
      const id = row[i];
      const rx = (i - (n - 1) / 2) * X_STEP;
      const ry = rank * Y_STEP;
      relPositions.set(id, { x: rx, y: ry });
      relMinX = Math.min(relMinX, rx);
      relMaxX = Math.max(relMaxX, rx);
      relMinY = Math.min(relMinY, ry);
      relMaxY = Math.max(relMaxY, ry);
    }
  }

  const relFrameLeft = relMinX - HW - PAD_LEFT;
  const relFrameTop = relMinY - HH - PAD_TOP;

  const existingPosValues = Object.values(layout.nodePositions);
  const hasExistingPos = existingPosValues.length > 0;
  const hasExistingGroups = layout.groups.length > 0;

  let targetFrameLeft: number;
  let targetFrameTop: number;

  if (!hasExistingPos && !hasExistingGroups) {
    targetFrameLeft = existingAgentCount > 0 ? existingAgentCount * 280 + 120 : 60;
    targetFrameTop = 60;
  } else {
    const rightEdges: number[] = [];
    const topEdges: number[] = [];
    for (const pos of existingPosValues) {
      rightEdges.push(pos.x + HW + PAD_RIGHT);
      topEdges.push(pos.y - HH - PAD_TOP);
    }
    for (const grp of layout.groups) {
      rightEdges.push(grp.bounds.x + grp.bounds.width);
      topEdges.push(grp.bounds.y);
    }
    const maxExistingRight = Math.max(...rightEdges);
    const minExistingTop = Math.min(...topEdges);

    targetFrameLeft = maxExistingRight + 80;
    if (!hasExistingPos && existingAgentCount > 0) {
      targetFrameLeft = Math.max(targetFrameLeft, existingAgentCount * 280 + 120);
    }
    targetFrameTop = Math.max(40, minExistingTop);
  }

  const offsetX = targetFrameLeft - relFrameLeft;
  const offsetY = targetFrameTop - relFrameTop;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const id of batchIds) {
    const rel = relPositions.get(id)!;
    const placed: StudioNodePosition = {
      x: Math.round((rel.x + offsetX) * 100) / 100,
      y: Math.round((rel.y + offsetY) * 100) / 100,
    };
    if (!layout.nodePositions[id]) {
      layout.nodePositions[id] = placed;
    }
    const finalPos = layout.nodePositions[id];
    minX = Math.min(minX, finalPos.x);
    maxX = Math.max(maxX, finalPos.x);
    minY = Math.min(minY, finalPos.y);
    maxY = Math.max(maxY, finalPos.y);
  }

  const cleanTitle = groupTitle.trim() || 'Generated Team';
  const baseGroupId = `grp-${slugifyGroupTitle(cleanTitle) || 'team'}`;
  const existingGroupIds = new Set(layout.groups.map((g) => g.id));
  let groupId = baseGroupId;
  if (existingGroupIds.has(groupId)) {
    let suffix = 2;
    while (existingGroupIds.has(`${baseGroupId}-${suffix}`)) {
      suffix += 1;
    }
    groupId = `${baseGroupId}-${suffix}`;
  }

  const color = VALID_GROUP_COLORS[layout.groups.length % VALID_GROUP_COLORS.length];
  const groupFrame: StudioGroupFrame = {
    id: groupId,
    title: cleanTitle,
    color,
    bounds: {
      x: Math.round(minX - HW - PAD_LEFT),
      y: Math.round(minY - HH - PAD_TOP),
      width: Math.max(220, Math.round(maxX - minX + HW * 2 + PAD_LEFT + PAD_RIGHT)),
      height: Math.max(140, Math.round(maxY - minY + HH * 2 + PAD_TOP + PAD_BOTTOM)),
    },
  };

  layout.groups.push(groupFrame);
  const persistedLayout = await writeStudioLayout(workspaceRoot, layout);
  const savedGroupFrame =
    persistedLayout.groups.find((g) => g.id === groupFrame.id) ?? groupFrame;

  return {
    layout: persistedLayout,
    groupFrame: savedGroupFrame,
  };
}
