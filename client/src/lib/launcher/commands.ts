import { connection } from '../stores/connection.svelte.js';
import { branchTreeStore } from '../stores/branch-tree-store.svelte.js';
import { globalSettingsStore } from '../stores/global-settings.svelte.js';
import { loginStore } from '../stores/login-store.js';
import { recapDialog } from '../stores/recap-dialog.svelte.js';
import { desktopPanes } from '../desktop-panes.svelte.js';
import { mobileConversationNavigation } from '../mobile-conversation-router.js';
import { isMobileViewport } from '../mobile-viewport.svelte.js';
import { shortcutHelpStore } from '../stores/shortcut-help-store.svelte.js';
import { closeConversation, openExistingConversation, openNewConversation, conversationRegistry, switchToConversation } from '../stores/conversation-registry.svelte.js';
import { isConversationOpenCancelledResponse } from '../conversation-open-response.js';
import { homeNavigation, showWorkspaces } from '../home/navigation.svelte.js';
import { rotation } from '../stores/rotation.svelte.js';
import type { GlobalLauncherActions, LauncherCommand } from './contracts.js';
import { launchWorkspace, openRotationLauncher } from './rotation-launcher.js';
import { hasConversationFeature } from '../conversation-harness.js';

export const defaultActions: GlobalLauncherActions = {
  async startConversationInWorkspace(path) {
    const response = await openNewConversation(path);
    if (!response.success && !isConversationOpenCancelledResponse(response)) {
      throw new Error(response.error ?? 'Could not start a conversation.');
    }
  },
  async openConversation(hit) {
    const { conversationId, workspacePath, archived, taskArchived, taskId, primary } = hit;
    if (taskArchived) {
      if (!taskId || !primary) {
        throw new Error('Could not find this archived task.');
      }
      return showWorkspaces({ kind: 'task', primary, id: taskId });
    }
    if (conversationRegistry.isActiveConversation(conversationId)) {
      return switchToConversation(conversationId);
    }
    if (archived) {
      const response = await connection.send({ type: 'archive_conversation', workspacePath, conversationIds: [conversationId], archived: false });
      if (!response.success) {
        throw new Error(response.error ?? 'Could not unarchive the conversation.');
      }
    }
    if (!(await openExistingConversation(conversationId, workspacePath, { switchTo: true, harness: hit }))) {
      throw new Error('Could not resume this conversation.');
    }
  },
};

function workspaceCommands(actions: GlobalLauncherActions): Array<LauncherCommand> {
  const commands: Array<LauncherCommand> = [];
  const current = conversationRegistry.viewed;
  if (current?.workspacePath && !current.durable) {
    const task = rotation.snapshot.tasks.find((entry) => entry.path === current.workspacePath);
    const primary = task?.primary ?? current.workspacePath;
    commands.push({
      id: 'new-conversation-current-workspace',
      label: `New conversation in ${task?.name ?? connection.managerLabel(current.workspacePath) ?? current.workspace?.name ?? current.workspaceName}`,
      keywords: ['current workspace', 'start', 'create', 'conversation', 'chat'],
      group: 'conversation',
      run: () => actions.startConversationInWorkspace(current.workspacePath),
    });
    if (task || (current.workspace?.taskCount !== undefined && !current.workspace.archived)) {
      commands.push({
        id: 'new-task',
        label: `New task in ${primary.split('/').at(-1)}`,
        group: 'conversation',
        run: () => launchWorkspace({ view: 'create', primary }),
      });
    }
    if (task) {
      commands.push(
        {
          id: 'new-conversation-parent',
          label: `New conversation in ${primary.split('/').at(-1)} (primary)`,
          group: 'conversation',
          run: () => actions.startConversationInWorkspace(primary),
        },
        {
          id: 'stack-task',
          label: `Stack task on ${task.name}`,
          group: 'conversation',
          run: () => launchWorkspace({ view: 'create', primary, stack: task.id }),
        },
      );
    }
  }
  commands.push(
    { id: 'pick-task', label: 'New task…', keywords: ['isolated', 'create'], group: 'conversation', run: () => launchWorkspace({ view: 'task' }) },
    { id: 'new-in-primary', label: 'New conversation in primary…', keywords: ['original files'], group: 'conversation', run: () => launchWorkspace({ view: 'primary' }) },
    { id: 'pick-conversation', label: 'New conversation in existing workspace…', keywords: ['create', 'chat'], group: 'conversation', run: openRotationLauncher },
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
          return actions.startConversationInWorkspace(connection.managerRoot);
        }
      },
    },
  );
  const next = rotation.readyRows[0];
  if (next) {
    commands.push({ id: 'open-next', label: 'Open next', group: 'navigation', run: () => rotation.select(next.conversationId) });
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
      group: 'conversation',
      isAvailable: () => recapDialog.isEligible(conversationRegistry.viewedSurfaceConversationId),
      run: () => {
        const id = conversationRegistry.viewedSurfaceConversationId;
        if (id) {
          recapDialog.request(id);
        }
      },
    },
    {
      id: 'open-branch-explorer',
      label: 'Open Branch Explorer',
      keywords: ['tree', 'branches', 'history', 'fork'],
      group: 'conversation',
      isAvailable: () => !conversationRegistry.viewed?.durable && hasConversationFeature(conversationRegistry.viewed, 'treeNavigation'),
      run: () => {
        const conversation = conversationRegistry.viewed;
        if (conversation && !conversation.durable && hasConversationFeature(conversation, 'treeNavigation')) {
          void branchTreeStore.open(conversation.conversationId);
        }
      },
    },
    {
      id: 'toggle-panels',
      label: 'Toggle Subagent Board',
      keywords: ['sidebar', 'drawer', 'subagents', 'panels'],
      group: 'conversation',
      isAvailable: () => {
        const id = conversationRegistry.viewedConversationId;
        return Boolean(id && conversationRegistry.subagentRoots[id]?.nodes.length);
      },
      run: () => {
        if (!isMobileViewport()) {
          desktopPanes.toggleRight();
        } else if (mobileConversationNavigation.screen) {
          mobileConversationNavigation.close();
        } else {
          mobileConversationNavigation.open('boards');
        }
      },
    },
    {
      id: 'close-current-conversation',
      label: 'Close Current Conversation',
      keywords: ['detach', 'leave', 'exit'],
      group: 'conversation',
      isAvailable: () => conversationRegistry.viewedConversationId !== null,
      run: () => {
        const id = conversationRegistry.viewedConversationId;
        if (id) {
          closeConversation(id);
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
