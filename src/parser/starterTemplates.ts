import * as fs from 'fs/promises';
import * as path from 'path';
import {
  AgentRole,
  FeedbackLoopEdge,
  StarterTemplateId,
  StudioLayout,
} from '../types';
import { ensureRulesFile, WriterOptions } from './agentWriter';
import { writeStudioLayout } from './layoutManager';
import { syncWorkspaceRules } from './rulesGenerator';
import { normalizePosixPath, scanWorkspace } from './workspaceScanner';

export interface TemplateAgentSpec {
  id: string;
  name: string;
  role: AgentRole;
  model?: string;
  supervisedBy?: string;
  delegatesTo: Array<string | { target: string; condition: string }>;
  collaboratesWith?: string[];
  feedbackLoops?: FeedbackLoopEdge[];
  body: string;
}

export interface StarterTemplateDefinition {
  id: StarterTemplateId;
  title: string;
  agents: TemplateAgentSpec[];
  layout?: StudioLayout;
}

const STARTER_TEMPLATES: Record<StarterTemplateId, StarterTemplateDefinition> = {
  'maker-checker': {
    id: 'maker-checker',
    title: 'Maker-Checker Loop',
    agents: [
      {
        id: 'orchestrator',
        name: 'Lead Orchestrator',
        role: 'orchestrator',
        model: 'gemini-4-hydrogen',
        delegatesTo: [
          'builder-worker',
          { target: 'quality-auditor', condition: 'on: ready_for_review' },
        ],
        body: [
          '# Role: Lead Orchestrator',
          '',
          '## Objective',
          'Plan feature execution, delegate implementation to `builder-worker`, and require sign-off from `quality-auditor` before completion.',
          '',
          '## Workflow',
          '1. Break the user request into scoped implementation tasks for `builder-worker`.',
          '2. Dispatch `quality-auditor` to verify tests, edge cases, and workspace rules.',
        ].join('\n'),
      },
      {
        id: 'builder-worker',
        name: 'Builder Worker',
        role: 'worker',
        model: 'auto',
        supervisedBy: 'orchestrator',
        delegatesTo: [],
        feedbackLoops: [
          {
            target: 'quality-auditor',
            trigger: 'on: implementation_ready',
            action: 'submit code and unit tests for verification',
          },
        ],
        body: [
          '# Role: Builder Worker',
          '',
          '## Objective',
          'Implement requested changes cleanly, write focused unit tests, and follow `.antigravity/rules.md`.',
        ].join('\n'),
      },
      {
        id: 'quality-auditor',
        name: 'Quality Auditor',
        role: 'auditor',
        model: 'gemini-3.8-flash',
        supervisedBy: 'orchestrator',
        delegatesTo: [],
        feedbackLoops: [
          {
            target: 'builder-worker',
            trigger: 'on: test_fail',
            action: 'return failing test logs and stack trace for rewrite',
            maxRetries: 3,
            onMaxRetries: 'escalate_to_supervisor',
          },
        ],
        body: [
          '# Role: Quality Auditor',
          '',
          '## Objective',
          'Verify correctness, test coverage, security hygiene, and adherence to `.antigravity/rules.md`. Return failing test logs to `builder-worker` up to 3 retries.',
          '',
          '## Guardrails',
          '- Read-only review unless asked to supply patch recommendations to `orchestrator`.',
        ].join('\n'),
      },
    ],
  },
  'departmental-swarm': {
    id: 'departmental-swarm',
    title: 'Departmental Swarm',
    agents: [
      {
        id: 'lead-orchestrator',
        name: 'Lead Orchestrator',
        role: 'orchestrator',
        model: 'gemini-4-hydrogen',
        delegatesTo: [
          'backend-engineer',
          'frontend-engineer',
          { target: 'security-reviewer', condition: 'on: security_flag' },
          { target: 'qa-reviewer', condition: 'on: build_complete' },
        ],
        body: [
          '# Role: Lead Orchestrator',
          '',
          '## Objective',
          'Coordinate parallel workstreams across Engineering (`backend-engineer`, `frontend-engineer`) and Review (`security-reviewer`, `qa-reviewer`).',
        ].join('\n'),
      },
      {
        id: 'backend-engineer',
        name: 'Backend Engineer',
        role: 'worker',
        model: 'auto',
        supervisedBy: 'lead-orchestrator',
        delegatesTo: [],
        body: [
          '# Role: Backend Engineer',
          '',
          '## Objective',
          'Own API routes, data validation, persistence schemas, and server-side reliability.',
        ].join('\n'),
      },
      {
        id: 'frontend-engineer',
        name: 'Frontend Engineer',
        role: 'worker',
        model: 'auto',
        supervisedBy: 'lead-orchestrator',
        delegatesTo: [],
        body: [
          '# Role: Frontend Engineer',
          '',
          '## Objective',
          'Build accessible UI components, responsive state flows, and client-side interactions.',
        ].join('\n'),
      },
      {
        id: 'security-reviewer',
        name: 'Security Reviewer',
        role: 'auditor',
        model: 'gemini-4-hydrogen',
        supervisedBy: 'lead-orchestrator',
        delegatesTo: [],
        body: [
          '# Role: Security Reviewer',
          '',
          '## Objective',
          'Audit auth boundaries, input sanitization, secrets handling, and least-privilege access.',
        ].join('\n'),
      },
      {
        id: 'qa-reviewer',
        name: 'QA Reviewer',
        role: 'auditor',
        model: 'gemini-3.8-flash',
        supervisedBy: 'lead-orchestrator',
        delegatesTo: [],
        body: [
          '# Role: QA Reviewer',
          '',
          '## Objective',
          'Run end-to-end verification, regression suites, and edge-case checks before release.',
        ].join('\n'),
      },
    ],
    layout: {
      version: 1,
      groups: [
        {
          id: 'grp-engineering',
          title: 'Engineering',
          color: 'slate-blue',
          bounds: { x: 40, y: 185, width: 540, height: 195 },
        },
        {
          id: 'grp-review',
          title: 'Review',
          color: 'purple',
          bounds: { x: 620, y: 185, width: 540, height: 195 },
        },
      ],
      nodePositions: {
        'lead-orchestrator': { x: 600, y: 60 },
        'backend-engineer': { x: 180, y: 290 },
        'frontend-engineer': { x: 440, y: 290 },
        'security-reviewer': { x: 760, y: 290 },
        'qa-reviewer': { x: 1020, y: 290 },
      },
    },
  },
  'fullstack-team': {
    id: 'fullstack-team',
    title: 'Full-Stack Feature Team',
    agents: [
      {
        id: 'architect-orchestrator',
        name: 'Architect Orchestrator',
        role: 'orchestrator',
        model: 'gemini-4-hydrogen',
        delegatesTo: [
          'frontend-worker',
          'backend-worker',
          { target: 'security-auditor', condition: 'on: security_flag' },
        ],
        body: [
          '# Role: Architect Orchestrator',
          '',
          '## Objective',
          'Design end-to-end feature architecture and coordinate Frontend, Backend, and Security Auditor workflows.',
        ].join('\n'),
      },
      {
        id: 'frontend-worker',
        name: 'Frontend Worker',
        role: 'worker',
        model: 'gemini-3.8-flash',
        supervisedBy: 'architect-orchestrator',
        delegatesTo: [],
        body: [
          '# Role: Frontend Worker',
          '',
          '## Objective',
          'Implement UI views, state management, and client integration tests.',
        ].join('\n'),
      },
      {
        id: 'backend-worker',
        name: 'Backend Worker',
        role: 'worker',
        model: 'auto',
        supervisedBy: 'architect-orchestrator',
        delegatesTo: ['security-auditor'],
        body: [
          '# Role: Backend Worker',
          '',
          '## Objective',
          'Implement backend endpoints, migrations, and API unit tests.',
        ].join('\n'),
      },
      {
        id: 'security-auditor',
        name: 'Security Auditor',
        role: 'auditor',
        model: 'gemini-4-hydrogen',
        supervisedBy: 'architect-orchestrator',
        delegatesTo: [],
        body: [
          '# Role: Security Auditor',
          '',
          '## Objective',
          'Inspect authentication middleware, input validation, and permission boundaries.',
        ].join('\n'),
      },
    ],
  },
};

function renderTemplateAgentMd(spec: TemplateAgentSpec): string {
  const lines: string[] = [
    '---',
    `name: ${spec.name}`,
    `role: ${spec.role}`,
  ];
  if (spec.model) {
    lines.push(`model: ${spec.model}`);
  }
  if (spec.supervisedBy) {
    lines.push(`supervised_by: ${spec.supervisedBy}`);
  }
  if (spec.delegatesTo.length === 0) {
    lines.push('delegates_to: []');
  } else {
    lines.push('delegates_to:');
    for (const d of spec.delegatesTo) {
      if (typeof d === 'string') {
        lines.push(`  - ${d}`);
      } else {
        lines.push(`  - target: ${d.target}`);
        lines.push(`    condition: "${d.condition}"`);
      }
    }
  }
  if (spec.collaboratesWith && spec.collaboratesWith.length > 0) {
    lines.push('collaborates_with:');
    for (const peer of spec.collaboratesWith) {
      lines.push(`  - ${peer}`);
    }
  }
  if (spec.feedbackLoops && spec.feedbackLoops.length > 0) {
    lines.push('feedback_loops:');
    for (const loop of spec.feedbackLoops) {
      lines.push(`  - target: ${loop.target}`);
      lines.push(`    trigger: "${loop.trigger}"`);
      if (loop.action) {
        lines.push(`    action: "${loop.action}"`);
      }
      if (loop.maxRetries !== undefined) {
        lines.push(`    max_retries: ${loop.maxRetries}`);
      }
      if (loop.onMaxRetries) {
        lines.push(`    on_max_retries: ${loop.onMaxRetries}`);
      }
    }
  }
  lines.push('skills: []');
  lines.push('mcp_servers: []');
  lines.push('---', '', spec.body, '');
  return lines.join('\n');
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

export async function applyStarterTemplate(
  workspaceRoot: string,
  templateId: StarterTemplateId,
  options?: WriterOptions
): Promise<{
  createdAgents: string[];
  rulesCreated: boolean;
  layoutWritten: boolean;
}> {
  const template = STARTER_TEMPLATES[templateId];
  if (!template) {
    throw new Error(`Unknown starter template: "${templateId}"`);
  }

  const resolvedRoot = path.resolve(workspaceRoot);
  const agentsDirRel = normalizePosixPath(options?.agentsDirectory || '.antigravity/agents') || '.antigravity/agents';
  const absAgentsDir = path.resolve(resolvedRoot, agentsDirRel);
  await fs.mkdir(absAgentsDir, { recursive: true });

  const hadRules = await fileExists(path.resolve(resolvedRoot, '.antigravity/rules.md'));
  await ensureRulesFile(resolvedRoot);

  const createdAgents: string[] = [];
  for (const agentSpec of template.agents) {
    const targetPath = path.join(absAgentsDir, `${agentSpec.id}.md`);
    if (!(await fileExists(targetPath))) {
      await fs.writeFile(targetPath, renderTemplateAgentMd(agentSpec), 'utf8');
      createdAgents.push(agentSpec.id);
    }
  }

  let layoutWritten = false;
  if (template.layout) {
    await writeStudioLayout(resolvedRoot, template.layout);
    layoutWritten = true;
  }

  const scanned = await scanWorkspace(resolvedRoot, {
    ...options,
    includeGlobalSkills: false,
  });
  await syncWorkspaceRules(resolvedRoot, {
    agents: scanned.agents,
    workspaceName: scanned.workspaceName,
  });

  return {
    createdAgents,
    rulesCreated: !hadRules,
    layoutWritten,
  };
}

const NON_AGENT_FILENAMES = new Set(['readme.md', 'changelog.md', 'license.md', 'skill.md', 'rules.md']);

export async function importAgentsFromFolder(
  workspaceRoot: string,
  sourceFolderPath: string,
  options?: WriterOptions
): Promise<{ imported: string[]; skipped: string[] }> {
  const resolvedRoot = path.resolve(workspaceRoot);
  const resolvedSrc = path.resolve(sourceFolderPath);
  const agentsDirRel = normalizePosixPath(options?.agentsDirectory || '.antigravity/agents') || '.antigravity/agents';
  const absAgentsDir = path.resolve(resolvedRoot, agentsDirRel);
  await fs.mkdir(absAgentsDir, { recursive: true });

  const entries = await fs.readdir(resolvedSrc, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const imported: string[] = [];
  const skipped: string[] = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) {
      continue;
    }

    const srcFile = path.join(resolvedSrc, entry.name);
    const lowerName = entry.name.toLowerCase();
    const content = await fs.readFile(srcFile, 'utf8');

    if (NON_AGENT_FILENAMES.has(lowerName) && !/^(?:role:|#\s+Role\s*:)/im.test(content)) {
      skipped.push(entry.name);
      continue;
    }

    const stem = path
      .basename(entry.name, '.md')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!stem) {
      skipped.push(entry.name);
      continue;
    }

    const destFile = path.join(absAgentsDir, `${stem}.md`);
    if (await fileExists(destFile)) {
      skipped.push(`${entry.name} (already exists)`);
      continue;
    }

    await fs.writeFile(destFile, content, 'utf8');
    imported.push(`${stem}.md`);
  }

  return { imported, skipped };
}
