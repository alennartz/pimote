import { connection } from '../stores/connection.svelte.js';
import { branchTreeStore } from '../stores/branch-tree-store.svelte.js';
import { globalSettingsStore } from '../stores/global-settings.svelte.js';
import { loginStore } from '../stores/login-store.js';
import { recapDialog } from '../stores/recap-dialog.svelte.js';
import { panelStore } from '../stores/panel-store.svelte.js';
import { shortcutHelpStore } from '../stores/shortcut-help-store.svelte.js';
import { closeSession, newSessionInWorkspace, sessionRegistry } from '../stores/session-registry.svelte.js';
import { rotation } from '../stores/rotation.svelte.js';
import type { LauncherCommand } from './contracts.js';
import { launchWorkspace, openRotationLauncher } from './rotation-launcher.js';

function hasPanelsForViewedSession(): boolean {
  const viewedId = sessionRegistry.viewedSessionId;
  const hierarchy = viewedId ? sessionRegistry.subagentRoots[viewedId] : null;
  const pendingResurrection = viewedId ? sessionRegistry.getPendingSubagentResurrection(viewedId) : null;
  return panelStore.hasCards || Boolean(hierarchy?.nodes.length || hierarchy?.boards.teams.length) || pendingResurrection !== null;
}

function workspaceCommands(): Array<LauncherCommand> {
  const commands: Array<LauncherCommand> = [
    { id: 'new-in-primary', label: 'New in a primary workspace…', keywords: ['session', 'task', 'create'], group: 'session', run: openRotationLauncher },
  ];
  const current = sessionRegistry.viewed;
  if (current) {
    const task = rotation.snapshot.tasks.find((entry) => entry.path === current.workspacePath);
    const primary = task?.primary ?? current.workspacePath;
    commands.push({
      id: 'new-session-current-workspace',
      label: `New session in ${task?.name ?? current.workspace?.persona?.name ?? current.workspace?.name ?? current.workspaceName}`,
      keywords: ['current workspace', 'start', 'create', 'conversation', 'chat'],
      group: 'session',
      run: () => void newSessionInWorkspace(current.sessionId),
    });
    if (task || current.workspace?.taskCount !== undefined) {
      commands.push({
        id: 'new-task',
        label: `New task in ${primary.split('/').at(-1)}`,
        group: 'session',
        run: () => launchWorkspace({ view: 'create', primary }),
      });
    }
    if (task) {
      commands.push({
        id: 'stack-task',
        label: `Stack task on ${task.name}`,
        group: 'session',
        run: () => launchWorkspace({ view: 'create', primary, stack: task.id }),
      });
    }
  }
  commands.push({ id: 'browse-workspaces', label: 'Browse workspaces', group: 'navigation', run: () => launchWorkspace({ view: 'browse' }) });
  return commands;
}

export function getDefaultLauncherCommands(): Array<LauncherCommand> {
  return [
    ...workspaceCommands(),
    {
      id: 'go-home',
      label: 'Go to Home',
      keywords: ['dashboard', 'workspaces', 'back'],
      group: 'navigation',
      isAvailable: () => sessionRegistry.viewedSessionId !== null,
      run: () => sessionRegistry.goHome(),
    },
    {
      id: 'catch-me-up',
      label: 'Catch me up',
      keywords: ['recap', 'summary', 'conversation'],
      group: 'session',
      isAvailable: () => recapDialog.isEligible(sessionRegistry.viewedSurfaceSessionId),
      run: () => {
        const id = sessionRegistry.viewedSurfaceSessionId;
        if (id) {
          recapDialog.request(id);
        }
      },
    },
    {
      id: 'open-branch-explorer',
      label: 'Open Branch Explorer',
      keywords: ['tree', 'branches', 'history', 'fork'],
      group: 'session',
      isAvailable: () => sessionRegistry.viewedSessionId !== null,
      run: () => {
        const id = sessionRegistry.viewedSessionId;
        if (id) {
          void branchTreeStore.open(id);
        }
      },
    },
    {
      id: 'toggle-panels',
      label: 'Toggle Panels',
      keywords: ['sidebar', 'drawer', 'subagents', 'cards', 'team boards'],
      group: 'session',
      isAvailable: () => hasPanelsForViewedSession(),
      run: () => {
        if (panelStore.isDrawer) {
          panelStore.togglePanel();
        } else {
          panelStore.toggleCollapsed();
        }
      },
    },
    {
      id: 'close-current-session',
      label: 'Close Current Session',
      keywords: ['detach', 'leave', 'exit'],
      group: 'session',
      isAvailable: () => sessionRegistry.viewedSessionId !== null,
      run: () => {
        const id = sessionRegistry.viewedSessionId;
        if (id) {
          closeSession(id);
        }
      },
    },
    {
      id: 'open-settings',
      label: 'Open Settings',
      keywords: ['preferences', 'config', 'theme', 'global'],
      group: 'app',
      isAvailable: () => connection.status === 'connected',
      run: () => void globalSettingsStore.loadManifest(),
    },
    {
      id: 'open-provider-login',
      label: 'Open Provider Login',
      keywords: ['auth', 'oauth', 'account', 'api key'],
      group: 'app',
      isAvailable: () => connection.status === 'connected',
      run: () => void loginStore.open(),
    },
    {
      id: 'view-keyboard-shortcuts',
      label: 'View Keyboard Shortcuts',
      keywords: ['keys', 'hotkeys', 'help', 'cheatsheet', 'bindings', 'map'],
      group: 'app',
      isAvailable: () => true,
      run: () => shortcutHelpStore.open(),
    },
  ];
}
