import * as fs from 'fs/promises';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { AgentNode, SkillInfo } from '../types';

export interface WorkspaceStackProfile {
  manifestsFound: string[];
  languages: string[];
  frameworks: string[];
  dependencies: Set<string>;
  hasManifests: boolean;
}

export interface SkillStackCheckResult {
  mismatched: boolean;
  reason?: string;
}

const IGNORED_SUBDIRS = new Set([
  'node_modules',
  '.git',
  '.antigravity',
  '.agents',
  '.agent',
  '.vscode',
  'dist',
  'build',
  'out',
  'out-test',
  'coverage',
  '.next',
  '.dart_tool',
  'target',
  '__pycache__',
  'venv',
  '.venv',
]);

async function readTextIfExists(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

async function collectManifestDirs(workspaceRoot: string): Promise<string[]> {
  const dirs = [workspaceRoot];
  try {
    const entries = await fs.readdir(workspaceRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || IGNORED_SUBDIRS.has(entry.name)) {
        continue;
      }
      const subDir = path.join(workspaceRoot, entry.name);
      dirs.push(subDir);
      // Also scan 1 level under monorepo containers like apps/* or packages/*
      if (entry.name === 'apps' || entry.name === 'packages' || entry.name === 'services') {
        try {
          const nested = await fs.readdir(subDir, { withFileTypes: true });
          for (const child of nested) {
            if (child.isDirectory() && !IGNORED_SUBDIRS.has(child.name)) {
              dirs.push(path.join(subDir, child.name));
            }
          }
        } catch {
          // Ignore unreadable monorepo container
        }
      }
    }
  } catch {
    // Ignore unreadable root
  }
  return dirs;
}

export async function detectWorkspaceStack(workspaceRoot: string): Promise<WorkspaceStackProfile> {
  const manifestsFound: string[] = [];
  const languages = new Set<string>();
  const frameworks = new Set<string>();
  const dependencies = new Set<string>();

  if (!workspaceRoot) {
    return {
      manifestsFound,
      languages: [],
      frameworks: [],
      dependencies,
      hasManifests: false,
    };
  }

  const dirs = await collectManifestDirs(workspaceRoot);

  for (const dir of dirs) {
    const relDir = path.relative(workspaceRoot, dir).replace(/\\/g, '/');
    const prefix = relDir ? `${relDir}/` : '';

    // 1. package.json (JS / TS / Node / React / Next / Vue / Svelte / Expo / etc.)
    const pkgText = await readTextIfExists(path.join(dir, 'package.json'));
    if (pkgText) {
      manifestsFound.push(`${prefix}package.json`);
      languages.add('javascript');
      try {
        const pkg = JSON.parse(pkgText) as Record<string, unknown>;
        const depGroups = [
          pkg.dependencies,
          pkg.devDependencies,
          pkg.peerDependencies,
          pkg.optionalDependencies,
        ];
        for (const grp of depGroups) {
          if (grp && typeof grp === 'object') {
            for (const depName of Object.keys(grp as Record<string, unknown>)) {
              dependencies.add(depName.toLowerCase());
            }
          }
        }
      } catch {
        // Ignore malformed package.json
      }
    }

    // 2. pubspec.yaml (Flutter / Dart)
    const pubspecText = await readTextIfExists(path.join(dir, 'pubspec.yaml'));
    if (pubspecText) {
      manifestsFound.push(`${prefix}pubspec.yaml`);
      languages.add('dart');
      try {
        const parsed = yaml.load(pubspecText) as Record<string, unknown> | undefined;
        if (parsed && typeof parsed === 'object') {
          const depGroups = [parsed.dependencies, parsed.dev_dependencies];
          for (const grp of depGroups) {
            if (grp && typeof grp === 'object') {
              for (const depName of Object.keys(grp as Record<string, unknown>)) {
                dependencies.add(depName.toLowerCase());
              }
            }
          }
          if (parsed.flutter || dependencies.has('flutter')) {
            frameworks.add('flutter');
            dependencies.add('flutter');
          }
        }
      } catch {
        if (/\bflutter\s*:/i.test(pubspecText)) {
          frameworks.add('flutter');
          dependencies.add('flutter');
        }
      }
    }

    // 3. requirements.txt / pyproject.toml (Python)
    const reqText = await readTextIfExists(path.join(dir, 'requirements.txt'));
    if (reqText) {
      manifestsFound.push(`${prefix}requirements.txt`);
      languages.add('python');
      for (const line of reqText.split(/\r?\n/)) {
        const cleaned = line.replace(/#.*$/, '').trim();
        if (!cleaned) {
          continue;
        }
        const match = /^([a-zA-Z0-9_.-]+)/.exec(cleaned);
        if (match) {
          dependencies.add(match[1].toLowerCase());
        }
      }
    }

    const pyprojectText = await readTextIfExists(path.join(dir, 'pyproject.toml'));
    if (pyprojectText) {
      manifestsFound.push(`${prefix}pyproject.toml`);
      languages.add('python');
      const depMatches = pyprojectText.matchAll(/["']([a-zA-Z0-9_.-]+)(?:\s*[><=!~][^"']*)?["']/g);
      for (const m of depMatches) {
        if (m[1]) {
          dependencies.add(m[1].toLowerCase());
        }
      }
      // Also detect poetry-style key = "^1.0"
      const poetryMatches = pyprojectText.matchAll(/^\s*([a-zA-Z0-9_.-]+)\s*=\s*["'{]/gm);
      for (const m of poetryMatches) {
        if (m[1]) {
          dependencies.add(m[1].toLowerCase());
        }
      }
    }

    // 4. go.mod (Go)
    const goModText = await readTextIfExists(path.join(dir, 'go.mod'));
    if (goModText) {
      manifestsFound.push(`${prefix}go.mod`);
      languages.add('go');
      const goMatches = goModText.matchAll(/^\s*([a-zA-Z0-9._/-]+)\s+v[0-9]/gm);
      for (const m of goMatches) {
        if (m[1]) {
          dependencies.add(m[1].toLowerCase());
          const tail = m[1].split('/').pop();
          if (tail) {
            dependencies.add(tail.toLowerCase());
          }
        }
      }
    }

    // 5. Cargo.toml (Rust)
    const cargoText = await readTextIfExists(path.join(dir, 'Cargo.toml'));
    if (cargoText) {
      manifestsFound.push(`${prefix}Cargo.toml`);
      languages.add('rust');
      const crateMatches = cargoText.matchAll(/^\s*([a-zA-Z0-9_-]+)\s*=\s*["'{]/gm);
      for (const m of crateMatches) {
        if (m[1]) {
          dependencies.add(m[1].toLowerCase());
        }
      }
    }
  }

  // Derive high-level languages & frameworks from dependencies
  if (dependencies.has('typescript') || dependencies.has('@types/node') || dependencies.has('tsx')) {
    languages.add('typescript');
  }
  if (dependencies.has('react') || dependencies.has('react-dom')) {
    frameworks.add('react');
  }
  if (dependencies.has('next')) {
    frameworks.add('nextjs');
  }
  if (dependencies.has('react-native') || dependencies.has('expo')) {
    frameworks.add('react-native');
  }
  if (dependencies.has('vue') || dependencies.has('nuxt')) {
    frameworks.add('vue');
  }
  if (dependencies.has('svelte') || dependencies.has('@sveltejs/kit')) {
    frameworks.add('svelte');
  }
  if (dependencies.has('@angular/core')) {
    frameworks.add('angular');
  }
  if (dependencies.has('express')) {
    frameworks.add('express');
  }
  if (dependencies.has('@nestjs/core')) {
    frameworks.add('nestjs');
  }
  if (dependencies.has('hono')) {
    frameworks.add('hono');
  }
  if (dependencies.has('fastapi')) {
    frameworks.add('fastapi');
  }
  if (dependencies.has('django')) {
    frameworks.add('django');
  }
  if (dependencies.has('tailwindcss')) {
    frameworks.add('tailwind');
  }
  if (dependencies.has('@supabase/supabase-js') || dependencies.has('supabase_flutter') || dependencies.has('supabase')) {
    frameworks.add('supabase');
  }

  return {
    manifestsFound,
    languages: Array.from(languages).sort(),
    frameworks: Array.from(frameworks).sort(),
    dependencies,
    hasManifests: manifestsFound.length > 0,
  };
}

interface StackRequirementRule {
  skillPattern: RegExp;
  label: string;
  check: (stack: WorkspaceStackProfile) => boolean;
  missingDesc: string;
}

const STACK_REQUIREMENT_RULES: StackRequirementRule[] = [
  {
    skillPattern: /(^|[-_/])(fp-ts|fp-backend|fp-react|fp-async|fp-errors|fp-refactor|fp-either|fp-option|fp-pipe|fp-taskeither|fp-pragmatic)/i,
    label: 'fp-ts',
    check: (s) => s.dependencies.has('fp-ts') || s.dependencies.has('effect'),
    missingDesc: '`fp-ts` is not installed in workspace manifests',
  },
  {
    skillPattern: /(^|[-_/])(flutter|dart)([-_/]|$)/i,
    label: 'Flutter/Dart',
    check: (s) => s.languages.includes('dart') || s.frameworks.includes('flutter'),
    missingDesc: 'no `pubspec.yaml` / Flutter dependency found in workspace',
  },
  {
    skillPattern: /(^|[-_/])(expo|react-native)([-_/]|$)/i,
    label: 'Expo / React Native',
    check: (s) => s.dependencies.has('expo') || s.dependencies.has('react-native'),
    missingDesc: '`expo` / `react-native` is not in workspace manifests',
  },
  {
    skillPattern: /(^|[-_/])(nextjs|next-js)([-_/]|$)/i,
    label: 'Next.js',
    check: (s) => s.dependencies.has('next'),
    missingDesc: '`next` is not in `package.json`',
  },
  {
    skillPattern: /(^|[-_/])(angular)([-_/]|$)/i,
    label: 'Angular',
    check: (s) => s.dependencies.has('@angular/core'),
    missingDesc: '`@angular/core` is not in `package.json`',
  },
  {
    skillPattern: /(^|[-_/])(svelte|sveltekit)([-_/]|$)/i,
    label: 'Svelte',
    check: (s) => s.dependencies.has('svelte') || s.dependencies.has('@sveltejs/kit'),
    missingDesc: '`svelte` is not in `package.json`',
  },
  {
    skillPattern: /(^|[-_/])(zustand)([-_/]|$)/i,
    label: 'Zustand',
    check: (s) => s.dependencies.has('zustand'),
    missingDesc: '`zustand` is not in `package.json`',
  },
  {
    skillPattern: /(^|[-_/])(prisma)([-_/]|$)/i,
    label: 'Prisma',
    check: (s) => s.dependencies.has('prisma') || s.dependencies.has('@prisma/client'),
    missingDesc: '`prisma` is not in `package.json`',
  },
  {
    skillPattern: /(^|[-_/])(drizzle)([-_/]|$)/i,
    label: 'Drizzle ORM',
    check: (s) => s.dependencies.has('drizzle-orm'),
    missingDesc: '`drizzle-orm` is not in `package.json`',
  },
  {
    skillPattern: /(^|[-_/])(clerk)([-_/]|$)/i,
    label: 'Clerk Auth',
    check: (s) => Array.from(s.dependencies).some((d) => d.startsWith('@clerk/') || d === 'clerk'),
    missingDesc: 'Clerk SDK is not in `package.json`',
  },
  {
    skillPattern: /(^|[-_/])(algolia)([-_/]|$)/i,
    label: 'Algolia',
    check: (s) => Array.from(s.dependencies).some((d) => d.includes('algolia')),
    missingDesc: 'Algolia SDK is not in `package.json`',
  },
  {
    skillPattern: /(^|[-_/])(remotion)([-_/]|$)/i,
    label: 'Remotion',
    check: (s) => s.dependencies.has('remotion') || s.dependencies.has('@remotion/cli'),
    missingDesc: '`remotion` is not in `package.json`',
  },
  {
    skillPattern: /(^|[-_/])(fastapi)([-_/]|$)/i,
    label: 'FastAPI',
    check: (s) => s.dependencies.has('fastapi'),
    missingDesc: '`fastapi` is not in Python manifests',
  },
  {
    skillPattern: /(^|[-_/])(django)([-_/]|$)/i,
    label: 'Django',
    check: (s) => s.dependencies.has('django'),
    missingDesc: '`django` is not in Python manifests',
  },
  {
    skillPattern: /(^|[-_/])(pydantic)([-_/]|$)/i,
    label: 'Pydantic',
    check: (s) => s.dependencies.has('pydantic') || s.dependencies.has('pydantic-ai'),
    missingDesc: '`pydantic` is not in Python manifests',
  },
  {
    skillPattern: /(^|[-_/])(rust|makepad|bevy)([-_/]|$)/i,
    label: 'Rust',
    check: (s) => s.languages.includes('rust'),
    missingDesc: 'no `Cargo.toml` found in workspace',
  },
  {
    skillPattern: /(^|[-_/])(golang|go-playwright|go-rod|go-concurrency)([-_/]|$)/i,
    label: 'Go',
    check: (s) => s.languages.includes('go'),
    missingDesc: 'no `go.mod` found in workspace',
  },
  {
    skillPattern: /(^|[-_/])(rails|ruby)([-_/]|$)/i,
    label: 'Ruby/Rails',
    check: (s) => s.languages.includes('ruby') || s.dependencies.has('rails'),
    missingDesc: 'no Ruby/Rails manifest found in workspace',
  },
  {
    skillPattern: /(^|[-_/])(laravel|php)([-_/]|$)/i,
    label: 'PHP/Laravel',
    check: (s) => s.languages.includes('php'),
    missingDesc: 'no PHP/Laravel manifest found in workspace',
  },
  {
    skillPattern: /(^|[-_/])(dotnet|csharp|avalonia)([-_/]|$)/i,
    label: '.NET/C#',
    check: (s) => s.languages.includes('csharp'),
    missingDesc: 'no .NET project manifest found in workspace',
  },
  {
    skillPattern: /(^|[-_/])(swift|swiftui|macos-|ios-)([-_/]|$)/i,
    label: 'Swift/iOS',
    check: (s) => s.languages.includes('swift') || s.frameworks.includes('flutter') || s.dependencies.has('react-native'),
    missingDesc: 'no Swift/iOS/mobile project manifest found in workspace',
  },
  {
    skillPattern: /(^|[-_/])(nestjs)([-_/]|$)/i,
    label: 'NestJS',
    check: (s) => s.dependencies.has('@nestjs/core'),
    missingDesc: '`@nestjs/core` is not in `package.json`',
  },
  {
    skillPattern: /(^|[-_/])(shopify|wordpress|odoo|minecraft|bukkit)([-_/]|$)/i,
    label: 'Third-party CMS/Game platform',
    check: (s) => Array.from(s.dependencies).some((d) => /shopify|wordpress|odoo/i.test(d)),
    missingDesc: 'platform is not present in workspace manifests',
  },
];

export function detectSkillStackMismatch(
  skill: Pick<SkillInfo, 'id' | 'name' | 'relativePath'>,
  stack: WorkspaceStackProfile
): SkillStackCheckResult {
  if (!stack.hasManifests) {
    return { mismatched: false };
  }
  const haystack = `${skill.id} ${skill.name} ${skill.relativePath}`.toLowerCase();
  for (const rule of STACK_REQUIREMENT_RULES) {
    if (rule.skillPattern.test(haystack) && !rule.check(stack)) {
      return {
        mismatched: true,
        reason: `Stack mismatch (${rule.label}): ${rule.missingDesc}.`,
      };
    }
  }
  return { mismatched: false };
}

/**
 * `context-mode` is strictly opt-in for heavy shell/build/test workers or auditors.
 * Never auto-attach it to orchestrators or pure database-MCP agents.
 */
export function isContextModeEligible(agent: Pick<AgentNode, 'id' | 'name' | 'role' | 'mcpServers' | 'rawContent'>): boolean {
  if (agent.role === 'orchestrator') {
    return false;
  }
  const mcps = (agent.mcpServers || []).map((m) => m.toLowerCase());
  const isPureDbAgent =
    mcps.length > 0 &&
    mcps.every((m) => /(postgres|mysql|sqlite|supabase|mongo|redis|neon|prisma|db|database)/i.test(m));
  if (isPureDbAgent) {
    return false;
  }
  if (agent.role === 'auditor') {
    return true;
  }
  const text = `${agent.id} ${agent.name} ${agent.rawContent || ''}`.toLowerCase();
  return /(test|qa|build|ci|shell|terminal|playwright|vitest|jest|cypress|devops|docker|compiler|lint)/i.test(text);
}

export function formatStackSummaryList(stack: WorkspaceStackProfile): string[] {
  if (!stack.hasManifests) {
    return [];
  }
  const tags = new Set<string>();
  for (const lang of stack.languages) {
    tags.add(lang);
  }
  for (const fw of stack.frameworks) {
    tags.add(fw);
  }
  return Array.from(tags);
}
