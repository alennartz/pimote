import { collection } from '@zag-js/tree-view';
import type { ConversationInfo, TaskIndexRow, TaskConversation, TaskState, WorkspaceInfo } from '@pimote/shared';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { userIdentity } from '#lib/stores/user-identity.svelte.js';
import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';

export interface TreeTasks {
  rows: Array<TaskIndexRow>;
  tab: 'all' | TaskState;
  conversations: (task: TaskIndexRow) => Array<TaskConversation> | undefined;
}

type Folder = { kind: 'folder'; count: number };
type Entry =
  | Folder
  | { kind: 'primary'; workspace: WorkspaceInfo; tasks: Array<TaskIndexRow>; contextOnly: boolean }
  | { kind: 'task'; task: TaskIndexRow; loaded: boolean }
  | { kind: 'conversation'; conversation: ConversationInfo; path: string }
  | { kind: 'task-conversation'; conversation: TaskConversation; task: TaskIndexRow };
export type HomeNode = Entry & { value: string; label: string; children: Array<HomeNode> };

function group(conversation: ConversationInfo | TaskConversation) {
  if (conversation.archived) {
    return 3;
  }
  if (conversationRegistry.isActiveConversation(conversation.id) || conversation.openUsers?.includes(userIdentity.connectionName)) {
    return 0;
  }
  return conversation.openUsers?.length ? 1 : 2;
}
function modified(conversation: ConversationInfo | TaskConversation) {
  return 'updatedAt' in conversation ? conversation.updatedAt : Date.parse(conversation.modified);
}
function sortedConversations<T extends ConversationInfo | TaskConversation>(conversations: Array<T>, includeArchived = false) {
  return conversations.filter((s) => !s.archived || includeArchived || workspaceStore.showArchived).sort((a, b) => group(a) - group(b) || modified(b) - modified(a));
}

export function foldersOf(workspace: WorkspaceInfo) {
  const path = workspace.folderPath ?? [];
  return path.map((label, i) => ({ label, key: 'folder:' + JSON.stringify(path.slice(0, i + 1)) }));
}

export function workspaceTree(matches: Array<WorkspaceInfo>, tasks: TreeTasks | undefined, searching: boolean, choices: ReadonlyMap<string, boolean>, expandAll?: boolean) {
  const rootNode: HomeNode = { kind: 'folder', value: 'root', label: 'Workspaces', children: [], count: 0 };
  const folders = new Map<string, HomeNode & Folder>();
  const owners = Map.groupBy(tasks?.rows ?? [], (t) => t.primary);
  const filtered = !!tasks && tasks.tab !== 'all';
  const expandedValue: Array<string> = [];
  const entries = new Map(matches.map((w) => [w.path, w]));
  const directHits = new Set(entries.keys());
  // A task or one of its conversations can match without its primary matching.
  if (searching) {
    for (const workspace of workspaceStore.workspaces) {
      if (workspace.nature === 'code' && owners.has(workspace.path) && !(workspaceStore.hideMissing && workspace.missing)) {
        entries.set(workspace.path, workspace);
      }
    }
  }
  const expand = (value: string, initial: boolean) => {
    const open = choices.get(value) ?? expandAll ?? initial;
    if (open) {
      expandedValue.push(value);
    }
    return open;
  };
  for (const workspace of entries.values()) {
    const { path } = workspace;
    const owned = owners.get(path) ?? [];
    if (filtered && !owned.length) {
      continue;
    }
    const contextOnly = filtered || !directHits.has(path);
    let parent = rootNode;
    for (const { key, label } of foldersOf(workspace)) {
      let folder = folders.get(key);
      if (!folder) {
        folder = { kind: 'folder', value: key, label, children: [], count: 0 };
        folders.set(key, folder);
        parent.children.push(folder);
        expand(key, true);
      }
      folder.count += owned.length;
      parent = folder;
    }
    const children: Array<HomeNode> = [];
    parent.children.push({ kind: 'primary', value: path, label: workspace.name, workspace, children, tasks: owned, contextOnly });
    if (workspace.missing) {
      continue;
    }
    const previews = searching && !contextOnly ? workspaceStore.matchingConversations(path) : [];
    const open = expand(path, filtered || (searching && (!!previews.length || !!owned.length)));
    for (const task of owned) {
      const value = 'task:' + task.id;
      const expanded = expand(value, searching && !!task.matchedConversations?.length);
      const history = expanded ? tasks?.conversations(task) : undefined;
      children.push({
        kind: 'task',
        value,
        label: task.name,
        task,
        loaded: !!history,
        children: sortedConversations(history ?? [], task.state === 'archived').map((conversation) => ({
          kind: 'task-conversation',
          task,
          conversation,
          value: 'conversation:' + conversation.id,
          label: conversation.name || conversation.firstMessage || conversation.id,
          children: [],
        })),
      });
    }
    if (open && !contextOnly) {
      const conversations = searching && !expandAll && !choices.has(path) ? previews : workspaceStore.visibleConversations(path);
      for (const conversation of sortedConversations(conversations)) {
        children.push({
          kind: 'conversation',
          path,
          conversation,
          value: 'conversation:' + conversation.id,
          label: conversation.name || conversation.firstMessage || conversation.id,
          children: [],
        });
      }
    }
  }
  if (!searching) {
    for (const branch of [rootNode, ...folders.values()]) {
      branch.children.sort((a, b) => {
        if (a.kind !== 'folder') {
          return b.kind === 'folder' ? 1 : 0;
        }
        return b.kind === 'folder' ? a.label.localeCompare(b.label) : -1;
      });
    }
  }
  return {
    collection: collection<HomeNode>({
      rootNode,
      nodeToChildrenCount: (n) => (n.kind === 'task' || (n.kind === 'primary' && !n.workspace.missing) ? n.children.length : undefined),
    }),
    expandedValue,
  };
}
