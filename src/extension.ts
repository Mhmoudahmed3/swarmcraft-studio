import * as vscode from 'vscode';
import { AgentRole, WorkspaceSnapshot } from './types';
import { createAgent, fixAllMissingSkills } from './parser/agentWriter';
import { SidebarViewProvider } from './sidebarView';
import {
  getStudioConfig,
  resolveWorkspaceRoot,
  scanCurrentWorkspace,
  StudioPanel,
} from './studioPanel';

const SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

function slugifyName(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function activate(context: vscode.ExtensionContext): void {
  const sidebarProvider = new SidebarViewProvider(context.extensionUri);

  const syncSidebar = (snapshot: WorkspaceSnapshot) => {
    void sidebarProvider.refresh(snapshot);
  };

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SidebarViewProvider.viewType, sidebarProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  const refreshAll = async (): Promise<void> => {
    const panelSnapshot = await StudioPanel.refreshIfOpen();
    if (panelSnapshot) {
      await sidebarProvider.refresh(panelSnapshot);
    } else {
      await sidebarProvider.refresh();
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('swarmcraftStudio.open', (agentId?: unknown) => {
      const selectedId = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : undefined;
      StudioPanel.createOrShow(context.extensionUri, selectedId, syncSidebar, context.workspaceState);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('swarmcraftStudio.refresh', async () => {
      await refreshAll();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('swarmcraftStudio.createAgent', async () => {
      const workspaceRoot = resolveWorkspaceRoot();
      if (!workspaceRoot) {
        void vscode.window.showErrorMessage(
          'Open a workspace folder before creating an Antigravity agent.'
        );
        return;
      }

      const snapshot = await scanCurrentWorkspace();
      const existingIds = new Set(snapshot.agents.map((a) => a.id.toLowerCase()));

      const rawName = await vscode.window.showInputBox({
        title: 'New Antigravity Agent (1/4)',
        prompt: 'Enter display name for the new agent',
        placeHolder: 'e.g. Auth Guard Agent',
        ignoreFocusOut: true,
        validateInput: (value) => {
          if (!value || !value.trim()) {
            return 'Agent name is required.';
          }
          return null;
        },
      });
      if (!rawName) {
        return;
      }
      const name = rawName.trim();
      const suggestedSlug = slugifyName(name) || 'new-agent';

      const rawId = await vscode.window.showInputBox({
        title: 'New Antigravity Agent (2/4)',
        prompt: 'Enter agent ID slug (filename stem)',
        value: suggestedSlug,
        placeHolder: 'e.g. auth-guard',
        ignoreFocusOut: true,
        validateInput: (value) => {
          const trimmed = value.trim().toLowerCase();
          if (!trimmed || !SLUG_REGEX.test(trimmed)) {
            return 'Use letters, numbers, "-" or "_" (must start with alphanumeric).';
          }
          if (existingIds.has(trimmed)) {
            return `An agent with ID "${trimmed}" already exists.`;
          }
          return null;
        },
      });
      if (!rawId) {
        return;
      }
      const id = rawId.trim().toLowerCase();

      const rolePick = await vscode.window.showQuickPick<
        vscode.QuickPickItem & { role: AgentRole }
      >(
        [
          {
            label: 'Worker',
            description: 'worker — executes scoped implementation or domain tasks',
            role: 'worker',
          },
          {
            label: 'Orchestrator',
            description: 'orchestrator — delegates and supervises subagents',
            role: 'orchestrator',
          },
          {
            label: 'Auditor',
            description: 'auditor — verifies security, quality, and compliance',
            role: 'auditor',
          },
        ],
        {
          title: 'New Antigravity Agent (3/4)',
          placeHolder: 'Select agent role',
          ignoreFocusOut: true,
        }
      );
      if (!rolePick) {
        return;
      }

      const sortedAgents = [...snapshot.agents].sort((a, b) => {
        if (a.role === 'orchestrator' && b.role !== 'orchestrator') return -1;
        if (a.role !== 'orchestrator' && b.role === 'orchestrator') return 1;
        return a.name.localeCompare(b.name);
      });

      const parentItems: Array<vscode.QuickPickItem & { agentId: string | null }> = [
        {
          label: '(None - Root)',
          description: 'Top-level agent with no supervisor',
          agentId: null,
        },
        ...sortedAgents.map((agent) => ({
          label: agent.name || agent.id,
          description: `${agent.id} (${agent.role})`,
          agentId: agent.id,
        })),
      ];

      const parentPick = await vscode.window.showQuickPick(parentItems, {
        title: 'New Antigravity Agent (4/4)',
        placeHolder: 'Select parent / supervisor agent',
        ignoreFocusOut: true,
      });
      if (!parentPick) {
        return;
      }

      try {
        const config = getStudioConfig();
        await createAgent(
          workspaceRoot,
          {
            id,
            name,
            role: rolePick.role,
            parentId: parentPick.agentId,
          },
          config
        );

        const updatedSnapshot = await scanCurrentWorkspace();
        await sidebarProvider.refresh(updatedSnapshot);
        StudioPanel.createOrShow(context.extensionUri, id, syncSidebar, context.workspaceState);
        void vscode.window.showInformationMessage(`Created agent "${id}".`);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(`Failed to create agent: ${errorMessage}`);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('swarmcraftStudio.fixAllMissingSkills', async () => {
      const workspaceRoot = resolveWorkspaceRoot();
      if (!workspaceRoot) {
        void vscode.window.showErrorMessage(
          'Open a workspace folder before scaffolding missing skills.'
        );
        return;
      }
      try {
        const config = getStudioConfig();
        const result = await fixAllMissingSkills(workspaceRoot, config);
        await refreshAll();
        if (result.created.length === 0) {
          void vscode.window.showInformationMessage('No missing workspace skills found.');
        } else {
          void vscode.window.showInformationMessage(
            `Scaffolded ${result.created.length} missing skill file(s).`
          );
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(`Failed to fix missing skills: ${errorMessage}`);
      }
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('swarmcraftStudio')) {
        void refreshAll();
      }
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void refreshAll();
    })
  );

  // Keep the sidebar updated on config changes even while the StudioPanel is closed
  const sidebarWatcher = vscode.workspace.createFileSystemWatcher(
    '**/{.antigravity,.agents,.agent}/**/*.{md,json}'
  );
  let sidebarDebounce: NodeJS.Timeout | undefined;
  const scheduleSidebarRefresh = () => {
    if (StudioPanel.isOpen()) {
      // StudioPanel's own watcher refreshes both the panel and the sidebar via syncSidebar
      return;
    }
    if (sidebarDebounce) {
      clearTimeout(sidebarDebounce);
    }
    sidebarDebounce = setTimeout(() => {
      sidebarDebounce = undefined;
      void sidebarProvider.refresh();
    }, 150);
  };

  sidebarWatcher.onDidCreate(scheduleSidebarRefresh, null, context.subscriptions);
  sidebarWatcher.onDidChange(scheduleSidebarRefresh, null, context.subscriptions);
  sidebarWatcher.onDidDelete(scheduleSidebarRefresh, null, context.subscriptions);
  context.subscriptions.push(sidebarWatcher);
  context.subscriptions.push({
    dispose: () => {
      if (sidebarDebounce) {
        clearTimeout(sidebarDebounce);
        sidebarDebounce = undefined;
      }
    },
  });

  void sidebarProvider.refresh();
}

export function deactivate(): void {
  if (StudioPanel.currentPanel) {
    StudioPanel.currentPanel.dispose();
  }
}
