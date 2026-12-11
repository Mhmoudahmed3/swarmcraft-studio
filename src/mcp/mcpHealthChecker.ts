import * as fs from 'fs/promises';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import { McpHealthStatus } from '../types';

interface RawMcpServerEntry {
  id: string;
  sourcePath: string;
  transport: 'stdio' | 'sse' | 'http' | 'unknown';
  command?: string;
  args: string[];
  url?: string;
  env?: Record<string, string>;
  disabled: boolean;
}

export interface CheckMcpHealthOptions {
  homeDir?: string;
  includeGlobal?: boolean;
  timeoutMs?: number;
  httpPing?: (url: string, timeoutMs: number) => Promise<{ ok: boolean; statusCode?: number; error?: string }>;
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function collectRawEntriesFromFile(
  absPath: string,
  sourceLabel: string,
  entries: RawMcpServerEntry[],
  seenIds: Set<string>
): Promise<void> {
  if (!(await isRegularFile(absPath))) {
    return;
  }
  try {
    const raw = await fs.readFile(absPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return;
    }
    const mcpServers = (parsed as { mcpServers?: unknown }).mcpServers;
    if (!mcpServers || typeof mcpServers !== 'object' || Array.isArray(mcpServers)) {
      return;
    }

    for (const [id, entryRaw] of Object.entries(mcpServers as Record<string, unknown>)) {
      if (seenIds.has(id)) {
        continue;
      }
      seenIds.add(id);

      const entry =
        entryRaw && typeof entryRaw === 'object' && !Array.isArray(entryRaw)
          ? (entryRaw as Record<string, unknown>)
          : {};

      const url =
        typeof entry.url === 'string' && entry.url.trim()
          ? entry.url.trim()
          : typeof entry.serverUrl === 'string' && entry.serverUrl.trim()
            ? entry.serverUrl.trim()
            : undefined;
      const command =
        typeof entry.command === 'string' && entry.command.trim() ? entry.command.trim() : undefined;
      const args = Array.isArray(entry.args)
        ? entry.args.filter((a): a is string => typeof a === 'string')
        : [];

      let transport: RawMcpServerEntry['transport'] = 'unknown';
      const explicit =
        typeof entry.transport === 'string'
          ? entry.transport.toLowerCase()
          : typeof entry.type === 'string'
            ? entry.type.toLowerCase()
            : '';
      if (explicit === 'stdio' || explicit === 'sse' || explicit === 'http') {
        transport = explicit;
      } else if (command) {
        transport = 'stdio';
      } else if (url) {
        transport = url.toLowerCase().includes('/sse') ? 'sse' : 'http';
      }

      const env: Record<string, string> = {};
      if (entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)) {
        for (const [k, v] of Object.entries(entry.env as Record<string, unknown>)) {
          if (typeof v === 'string') {
            env[k] = v;
          } else if (v === null || v === undefined) {
            env[k] = '';
          } else {
            env[k] = String(v);
          }
        }
      }

      entries.push({
        id,
        sourcePath: sourceLabel,
        transport,
        command,
        args,
        url,
        env,
        disabled: entry.disabled === true,
      });
    }
  } catch {
    // Ignore malformed config file
  }
}

async function resolveExecutable(command: string, workspaceRoot: string): Promise<string | null> {
  const trimmed = command.trim().replace(/^["']|["']$/g, '');
  if (!trimmed) {
    return null;
  }

  const hasSeparator = trimmed.includes('/') || trimmed.includes('\\') || path.isAbsolute(trimmed);
  if (hasSeparator) {
    const candidate = path.isAbsolute(trimmed) ? trimmed : path.resolve(workspaceRoot, trimmed);
    if (await isRegularFile(candidate)) {
      return candidate;
    }
    if (process.platform === 'win32') {
      const pathExts = (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean);
      for (const ext of pathExts) {
        const withExt = `${candidate}${ext.toLowerCase()}`;
        if (await isRegularFile(withExt)) {
          return withExt;
        }
      }
    }
    return null;
  }

  const pathEnv = process.env.PATH || process.env.Path || '';
  const pathDirs = pathEnv.split(path.delimiter).filter(Boolean);
  const extensions =
    process.platform === 'win32'
      ? ['', ...(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
      : [''];

  for (const dir of pathDirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `${trimmed}${ext}`);
      if (await isRegularFile(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

function findMissingOrPlaceholderEnvKeys(env: Record<string, string> | undefined): string[] {
  if (!env) {
    return [];
  }
  const issues: string[] = [];
  for (const [key, val] of Object.entries(env)) {
    const trimmed = val.trim();
    if (!trimmed) {
      issues.push(`${key} (empty)`);
      continue;
    }
    if (/^<[^>]+>$/.test(trimmed) || /^YOUR_[A-Z0-9_]+$/i.test(trimmed) || /^REPLACE_ME$/i.test(trimmed)) {
      issues.push(`${key} (placeholder)`);
      continue;
    }
    const envRefMatch = /^\$\{([A-Za-z0-9_]+)\}$/.exec(trimmed) ?? /^\$([A-Za-z0-9_]+)$/.exec(trimmed);
    if (envRefMatch) {
      const varName = envRefMatch[1];
      if (!process.env[varName]) {
        issues.push(`${key} (missing $${varName})`);
      }
    }
  }
  return issues;
}

async function defaultHttpPing(
  urlStr: string,
  timeoutMs: number
): Promise<{ ok: boolean; statusCode?: number; error?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { ok: false, error: `Invalid URL: ${urlStr}` };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `Unsupported protocol: ${parsed.protocol}` };
  }

  const client = parsed.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: { ok: boolean; statusCode?: number; error?: string }) => {
      if (!settled) {
        settled = true;
        resolve(res);
      }
    };

    const req = client.request(
      parsed,
      {
        method: 'GET',
        timeout: timeoutMs,
        headers: {
          Accept: 'text/event-stream, application/json, */*',
          'User-Agent': 'Swarmcraft-Studio/0.2.5',
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        // Destroy stream immediately so SSE endpoints don't hold the request open
        res.destroy();
        if (statusCode > 0 && statusCode < 500) {
          finish({ ok: true, statusCode });
        } else {
          finish({ ok: false, statusCode, error: `HTTP ${statusCode}` });
        }
      }
    );

    req.on('timeout', () => {
      req.destroy();
      finish({ ok: false, error: `Timed out after ${timeoutMs}ms` });
    });

    req.on('error', (err) => {
      finish({ ok: false, error: err.message });
    });

    req.end();
  });
}

async function evaluateEntry(
  entry: RawMcpServerEntry,
  workspaceRoot: string,
  options: CheckMcpHealthOptions
): Promise<McpHealthStatus> {
  if (entry.disabled) {
    return {
      serverId: entry.id,
      status: 'disabled',
      summary: 'Disabled in config',
      details: `disabled: true in ${entry.sourcePath}`,
    };
  }

  if (entry.transport === 'stdio') {
    if (!entry.command) {
      return {
        serverId: entry.id,
        status: 'unhealthy',
        summary: 'Missing command',
        details: `No command specified in ${entry.sourcePath}`,
      };
    }

    const resolvedExe = await resolveExecutable(entry.command, workspaceRoot);
    if (!resolvedExe) {
      return {
        serverId: entry.id,
        status: 'unhealthy',
        summary: `Executable "${entry.command}" not found`,
        details: `Could not resolve "${entry.command}" on PATH or workspace (${entry.sourcePath})`,
      };
    }

    // Check script path if runner is node / python / tsx
    const baseExe = path.basename(resolvedExe).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
    if (['node', 'python', 'python3', 'tsx', 'ts-node'].includes(baseExe)) {
      const scriptArg = entry.args.find((a) => !a.startsWith('-'));
      if (scriptArg && /\.(js|mjs|cjs|ts|py)$/i.test(scriptArg)) {
        const scriptAbs = path.isAbsolute(scriptArg)
          ? scriptArg
          : path.resolve(workspaceRoot, scriptArg);
        if (!(await isRegularFile(scriptAbs))) {
          return {
            serverId: entry.id,
            status: 'unhealthy',
            summary: `Script not found: ${scriptArg}`,
            details: `Executable ${resolvedExe} found, but script does not exist at ${scriptAbs}`,
          };
        }
      }
    }

    const envIssues = findMissingOrPlaceholderEnvKeys(entry.env);
    if (envIssues.length > 0) {
      return {
        serverId: entry.id,
        status: 'unhealthy',
        summary: `Env var issue: ${envIssues[0]}`,
        details: `Misconfigured env vars in ${entry.sourcePath}: ${envIssues.join(', ')}`,
      };
    }

    return {
      serverId: entry.id,
      status: 'healthy',
      summary: `Ready (${path.basename(resolvedExe)})`,
      details: `Resolved: ${resolvedExe} (${entry.sourcePath})`,
    };
  }

  if (entry.transport === 'http' || entry.transport === 'sse') {
    if (!entry.url) {
      return {
        serverId: entry.id,
        status: 'unhealthy',
        summary: 'Missing URL',
        details: `No url/serverUrl specified in ${entry.sourcePath}`,
      };
    }

    const pingFn = options.httpPing || defaultHttpPing;
    const result = await pingFn(entry.url, options.timeoutMs ?? 3000);
    if (result.ok) {
      const codeNote = result.statusCode ? `HTTP ${result.statusCode}` : 'Reachable';
      return {
        serverId: entry.id,
        status: 'healthy',
        summary: `Reachable (${codeNote})`,
        details: `${entry.url} responded (${codeNote})`,
      };
    }

    return {
      serverId: entry.id,
      status: 'unhealthy',
      summary: result.error || 'Unreachable',
      details: `Failed to ping ${entry.url}: ${result.error || 'unreachable'}`,
    };
  }

  return {
    serverId: entry.id,
    status: 'unknown',
    summary: 'Unknown transport',
    details: `Could not determine transport in ${entry.sourcePath}`,
  };
}

export async function checkWorkspaceMcpsHealth(
  workspaceRoot: string,
  options: CheckMcpHealthOptions = {}
): Promise<Record<string, McpHealthStatus>> {
  const resolvedRoot = path.resolve(workspaceRoot);
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const includeGlobal = options.includeGlobal !== false;

  const entries: RawMcpServerEntry[] = [];
  const seenIds = new Set<string>();

  for (const relPath of ['.agents/mcp_config.json', '.agent/mcp_config.json', '.antigravity/mcp_config.json']) {
    await collectRawEntriesFromFile(
      path.resolve(resolvedRoot, relPath),
      relPath,
      entries,
      seenIds
    );
  }

  if (includeGlobal) {
    for (const relPath of [
      '.gemini/config/mcp_config.json',
      '.gemini/antigravity/mcp_config.json',
      '.agents/mcp_config.json',
      '.agent/mcp_config.json',
      '.antigravity/mcp_config.json',
    ]) {
      await collectRawEntriesFromFile(
        path.resolve(homeDir, relPath),
        `~/${relPath}`,
        entries,
        seenIds
      );
    }

    const pluginsDir = path.resolve(homeDir, '.gemini/config/plugins');
    if (await isDirectory(pluginsDir)) {
      try {
        const dirs = await fs.readdir(pluginsDir, { withFileTypes: true });
        dirs.sort((a, b) => a.name.localeCompare(b.name));
        for (const d of dirs) {
          if (!d.isDirectory()) {
            continue;
          }
          await collectRawEntriesFromFile(
            path.join(pluginsDir, d.name, 'mcp_config.json'),
            `~/.gemini/config/plugins/${d.name}/mcp_config.json`,
            entries,
            seenIds
          );
        }
      } catch {
        // Ignore unreadable plugin directory
      }
    }
  }

  const resultsList = await Promise.all(
    entries.map((entry) => evaluateEntry(entry, resolvedRoot, options))
  );
  const map: Record<string, McpHealthStatus> = {};
  for (const res of resultsList) {
    map[res.serverId] = res;
  }
  return map;
}
