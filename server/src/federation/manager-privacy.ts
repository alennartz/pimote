import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, sep } from 'node:path';
import type { PimoteCommand, PimoteEvent, RotationArchive, RotationSnapshot } from '../../../shared/dist/index.js';
import { resolveFilePath } from '../file-edit.js';
import { sessionDirFor } from '../conversation-summaries.js';

function canonical(path: string) {
  try {
    return realpathSync.native(path);
  } catch {
    // Open hooks can materialize a missing workspace after admission.
    return path;
  }
}

/** Origin-side policy for one watch without Manager access. The mapped user
 * can hold private conversations on other connections; never change that profile. */
export class ManagerPrivacy {
  private readonly records: string;
  private readonly hiddenIds = new Set<string>();
  private visibleArchives = new Set<string>();

  constructor(
    private readonly root: string,
    private readonly livePath: (id: string) => string | undefined,
  ) {
    this.records = sessionDirFor(root);
  }

  /** Registry paths are canonical. Pi's session directory encoding also
   * aliases distinct paths, e.g. /a-b and /a/b share one history. */
  readonly listed = (path: string) => path !== this.root && sessionDirFor(path) !== this.records;

  allows(path: string) {
    const resolved = resolveFilePath(path, homedir());
    return this.listed(resolved) && canonical(resolved) !== this.root && (resolved === path || canonical(path) !== this.root);
  }

  assertPath(path: string) {
    if (!this.allows(path)) {
      throw new Error('conversation_not_found');
    }
  }

  private hidden(id: string) {
    const path = this.livePath(id);
    return this.hiddenIds.has(id) || (path !== undefined && !this.allows(path));
  }

  assertCommand(command: PimoteCommand) {
    if ('workspacePath' in command && command.workspacePath !== undefined) {
      this.assertPath(command.workspacePath);
    }
    if (command.type === 'file_get' || command.type === 'file_put') {
      const file = resolveFilePath(command.path, homedir());
      for (const path of [file, canonical(file), canonical(dirname(file))]) {
        if ([this.root, this.records].some((root) => path === root || path.startsWith(root + sep))) {
          throw new Error('File unavailable');
        }
      }
    }
    // Catalog reads go through the scoped control link; a dedicated socket
    // must not bypass that projection by issuing a native listing instead.
    switch (command.type) {
      case 'list_workspaces':
      case 'search_launcher':
      case 'list_users':
      case 'get_global_settings':
      case 'register_push':
      case 'reorder_conversations':
        throw new Error('Local command only');
      default:
        break;
    }
    const ids = command.conversationId ? [command.conversationId] : [];
    if ('conversationIds' in command && command.conversationIds.some((id) => this.hidden(id))) {
      throw new Error('conversation_not_found');
    }
    if (command.type === 'subagent_resurrect') {
      ids.push(command.savedConversationId);
    }
    if (command.type === 'task_workspace' && command.request.op === 'transcript') {
      ids.push(command.request.conversationId);
    }
    if (command.type === 'rotation_action') {
      const { action } = command;
      if ('conversationId' in action) {
        ids.push(action.conversationId);
      }
      if (action.op === 'park' && action.park && 'conversationIds' in action.park) {
        ids.push(...action.park.conversationIds);
      }
      if (action.op === 'control' && !this.visibleArchives.has(action.id)) {
        throw new Error('Archive unavailable');
      }
    }
    if (ids.some((id) => this.hidden(id))) {
      throw new Error('conversation_not_found');
    }
  }

  private archives(archives: Array<RotationArchive>) {
    const visible = archives.filter(({ conversationIds }) => !conversationIds.some((id) => this.hidden(id)));
    this.visibleArchives = new Set(visible.map(({ id }) => id));
    return visible;
  }

  rotation(snapshot: RotationSnapshot): RotationSnapshot {
    const visible = snapshot.rows.filter(({ workspacePath }) => this.allows(workspacePath));
    const members = new Set(visible.map(({ conversationId }) => conversationId));
    const rows = visible.map((row) => {
      const { park } = row;
      // A private dependency still parks the row, without disclosing its ID.
      return park && 'conversationIds' in park && park.conversationIds.some((id) => !members.has(id)) ? { ...row, park: { kind: 'manual' as const } } : row;
    });
    return { ...snapshot, rows, archives: this.archives(snapshot.archives) };
  }

  event(event: PimoteEvent): PimoteEvent | undefined {
    switch (event.type) {
      case 'user_conversations_changed': {
        const conversations = event.conversations.filter(({ conversationId, workspacePath }) => {
          if (!this.allows(workspacePath)) {
            // Dispatch receipts can follow removal of the profile link.
            this.hiddenIds.add(conversationId);
            return false;
          }
          return true;
        });
        const visible = new Set(conversations.map(({ conversationId }) => conversationId));
        return {
          ...event,
          conversations,
          views: event.views.filter((view) => visible.has(view.rootConversationId)),
          order: event.order.filter((id) => visible.has(id)),
          selectedConversationId: event.selectedConversationId && visible.has(event.selectedConversationId) ? event.selectedConversationId : null,
        };
      }
      case 'rotation_archives':
        return { ...event, archives: this.archives(event.archives) };
      case 'rotation_restore':
      case 'rotation_advance':
        return this.hidden(event.sourceId) ? undefined : event;
      case 'rotation_error':
        return event.retry && this.hidden(event.retry.action.conversationId) ? undefined : event;
      case 'change_history_changed': {
        const path = this.livePath(event.conversationId);
        return path && this.allows(path) ? event : undefined;
      }
      case 'workspaces_changed':
        return { ...event, changed: event.changed.filter(({ path }) => this.listed(path)), removedPaths: event.removedPaths.filter(this.listed) };
      case 'conversation_opened':
      case 'conversation_replaced':
        return this.allows(event.workspace.path) ? event : undefined;
      default:
        if ('conversationId' in event && typeof event.conversationId === 'string' && this.hiddenIds.has(event.conversationId)) {
          return undefined;
        }
        return 'workspacePath' in event && typeof event.workspacePath === 'string' && !this.allows(event.workspacePath) ? undefined : event;
    }
  }
}
