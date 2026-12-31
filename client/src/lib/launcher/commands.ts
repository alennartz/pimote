import { connection } from '../stores/connection.svelte.js';
import { branchTreeStore } from '../stores/branch-tree-store.svelte.js';
import { globalSettingsStore } from '../stores/global-settings.svelte.js';
import { loginStore } from '../stores/login-store.js';
import { recapDialog } from '../stores/recap-dialog.svelte.js';
import { desktopPanes } from '../desktop-panes.svelte.js';
import { mobileSessionNavigation } from '../mobile-session-router.js';
import { isMobileViewport } from '../mobile-viewport.svelte.js';
import { shortcutHelpStore } from '../stores/shortcut-help-store.svelte.js';
import { closeSession, openExistingSession, openNewSession, sessionRegistry, switchToSession } from '../stores/session-registry.svelte.js';
import { isSessionOpenCancelledResponse } from '../session-open-response.js';
import { homeNavigation, showWorkspaces } from '../home/navigation.svelte.js';
import { rotation } from '../stores/rotation.svelte.js';
import type { GlobalLauncherActions, LauncherCommand } from './contracts.js';
import { launchWorkspace, openRotationLauncher } from './rotation-launcher.js';
import { hasSessionFeature } from '../session-harness.js';

export const defaultActions: GlobalLauncherActions = {
  async startSessionInWorkspace(path) {
    const response = await openNewSession(path);
    if (!response.success && !isSessionOpenCancelledResponse(response)) {
      throw new Error(response.error ?? 'Could not start a conversation.');
    }
  },
  async openSession(hit) {
    const { sessionId, workspacePath, archived, taskArchived, taskId, primary } = hit;
    if (taskArchived) {
      if (!taskId || !primary) {
        throw new Error('Could not find this archived task.');
      }
      return showWorkspaces({ kind: 'task', primary, id: taskId });
    }
    if (sessionRegistry.isActiveSession(sessionId)) {
      return switchToSession(sessionId);
    }
    if (archived) {
      const response = await connection.send({ type: 'archive_session', workspacePath, sessionIds: [sessionId], archived: false });
      if (!response.success) {
        throw new Error(response.error ?? 'Could not unarchive the conversation.');
      }
    }
    if (!(await openExistingSession(sessionId, workspacePath, { switchTo: true, harness: hit }))) {
      throw new Error('Could not resume this conversation.');
    }
  },
};

function workspaceCommands(actions: GlobalLauncherActions): Array<LauncherCommand> {
  const commands: Array<LauncherCommand> = [];
  const current = sessionRegistry.viewed;
  if (current?.workspacePath && !current.durable) {
    const task = rotation.snapshot.tasks.find((entry) => entry.path === current.workspacePath);
    const primary = task?.primary ?? current.workspacePath;
    commands.push({
      id: 'new-session-current-workspace',
      label: `New conversation in ${task?.name ?? connection.managerLabel(current.workspacePath) ?? current.workspace?.name ?? current.workspaceName}`,
      keywords: ['current workspace', 'start', 'create', 'conversation', 'chat'],
      group: 'session',
      run: () => actions.startSessionInWorkspace(current.workspacePath),
    });
    if (task || (current.workspace?.taskCount !== undefined && !current.workspace.archived)) {
      commands.push({
        id: 'new-task',
        label: `New task in ${primary.split('/').at(-1)}`,
        group: 'session',
        run: () => launchWorkspace({ view: 'create', primary }),
      });
    }
    if (task) {
      commands.push(
        {
          id: 'new-session-parent',
          label: `New conversation in ${primary.split('/').at(-1)} (primary)`,
          group: 'session',
          run: () => actions.startSessionInWorkspace(primary),
        },
        {
          id: 'stack-task',
          label: `Stack task on ${task.name}`,
          group: 'session',
          run: () => launchWorkspace({ view: 'create', primary, stack: task.id }),
        },
      );
    }
  }
  commands.push(
    { id: 'pick-task', label: 'New task…', keywords: ['isolated', 'create'], group: 'session', run: () => launchWorkspace({ view: 'task' }) },
    { id: 'new-in-primary', label: 'New conversation in primary…', keywords: ['original files'], group: 'session', run: () => launchWorkspace({ view: 'primary' }) },
    { id: 'pick-session', label: 'New conversation in existing workspace…', keywords: ['create', 'chat'], group: 'session', run: openRotationLauncher },
    {
      id: 'browse-workspaces',
      label: 'Show primary workspaces',
      keywords: ['browse', 'directory', 'folders'],
      group: 'navigation',
      run: () => showWorkspaces({ kind: 'directory' }),
    },
    {
      id: 'create-workspace',
      label: 'Create workspace…',
      keywords: ['repository', 'hub'],
      group: 'app',
      run: () => showWorkspaces({ kind: 'workspace' }),
    },
    { id: 'agents', label: 'Show agents and teams', group: 'navigation', run: () => showWorkspaces({ kind: 'agents' }) },
    {
      id: 'new-agent',
      label: 'New agent',
      group: 'app',
      keywords: ['create'],
      run: () => {
        homeNavigation.dialog = { kind: 'agent' };
      },
    },
    {
      id: 'new-team',
      label: 'New team',
      group: 'app',
      keywords: ['create', 'roster'],
      run: () => {
        homeNavigation.dialog = { kind: 'team' };
      },
    },
    {
      id: 'ask-manager',
      label: 'Ask Manager',
      group: 'app',
      isAvailable: () => !!connection.managerRoot && connection.ready,
      keywords: ['home', 'dashboard'],
      run: () => {
        if (connection.managerRoot) {
          return actions.startSessionInWorkspace(connection.managerRoot);
        }
      },
    },
  );
  const next = rotation.readyRows[0];
  if (next) {
    commands.push({ id: 'open-next', label: 'Open next', group: 'navigation', run: () => rotation.select(next.sessionId) });
  }
  return commands;
}

export function getDefaultLauncherCommands(actions: GlobalLauncherActions = defaultActions): Array<LauncherCommand> {
  return [
    ...workspaceCommands(actions),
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
      isAvailable: () => !sessionRegistry.viewed?.durable && hasSessionFeature(sessionRegistry.viewed, 'treeNavigation'),
      run: () => {
        const session = sessionRegistry.viewed;
        if (session && !session.durable && hasSessionFeature(session, 'treeNavigation')) {
          void branchTreeStore.open(session.sessionId);
        }
      },
    },
    {
      id: 'toggle-panels',
      label: 'Toggle Subagent Board',
      keywords: ['sidebar', 'drawer', 'subagents', 'panels'],
      group: 'session',
      isAvailable: () => {
        const id = sessionRegistry.viewedSessionId;
        return Boolean(id && sessionRegistry.subagentRoots[id]?.nodes.length);
      },
      run: () => {
        if (!isMobileViewport()) {
          desktopPanes.toggleRight();
        } else if (mobileSessionNavigation.screen) {
          mobileSessionNavigation.close();
        } else {
          mobileSessionNavigation.open('boards');
        }
      },
    },
    {
      id: 'close-current-session',
      label: 'Close Current Conversation',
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
