import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { loadProjectContextFiles } from '@earendil-works/pi-coding-agent';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import type { WorkspaceInfo, TaskWorkspace } from '../../shared/dist/index.js';
import type { TaskWorkspaces } from './task-workspaces.js';
import { sessionDirFor } from './conversation-summaries.js';

/** Reserve the workspace before asynchronous verification. The caller keeps
 * admission through startup until archive and isolation can see the live slot. */
export async function withWorkspaceOpen<T>(tasks: Pick<TaskWorkspaces, 'beginOpen' | 'verify'> | undefined, cwd: string, start: () => Promise<T>): Promise<T> {
  if (!tasks) {
    return start();
  }
  const release = tasks.beginOpen(cwd);
  try {
    await tasks.verify(cwd);
    return await start();
  } finally {
    release();
  }
}

/** Every task conversation, including an untouched one, must be discoverable
 * after the worktree is retired. Pi normally waits for the first message. */
export function prepareTaskRecord(session: SessionManager, primary: string, agentDir: string): void {
  const file = session.getSessionFile();
  const cwd = session.getCwd();
  if (!file || dirname(file) !== sessionDirFor(cwd, agentDir) || session.getHeader()?.cwd !== cwd) {
    throw new Error('The session file does not belong to this task workspace.');
  }
  if (!existsSync(file)) {
    session.appendCustomEntry('pimote-task-workspace', { primary }, { persist: true });
  }
}

/** Rebuild on Pi reload as well as on startup. The primary's own instructions
 * belong to a different revision; only its containing directories are inherited. */
export function taskContextFiles(primary: string, cwd: string, agentDir: string, files: ReturnType<typeof loadProjectContextFiles>) {
  const inherited = loadProjectContextFiles({ cwd: dirname(primary), agentDir });
  const local = files.filter((file) => dirname(file.path) === cwd && realpathSync(file.path).startsWith(cwd + sep));
  return { agentsFiles: [...inherited, ...local] };
}

/** The recorder needs materialized members, not the primary's discovery row.
 * The first checkout is the task root, discovered by the recorder itself. */
export function taskHistoryWorkspace(task: TaskWorkspace): { kind: 'found'; value: WorkspaceInfo } | { kind: 'unavailable' } {
  if (task.state === 'archived') {
    return { kind: 'unavailable' };
  }
  return {
    kind: 'found',
    value: {
      path: task.path,
      name: task.name,
      nature: 'code',
      favorite: false,
      archived: false,
      missing: false,
      tags: [],
      shortcutCount: 0,
      activeConversationCount: 0,
      externalProcessCount: 0,
      members: task.checkouts.slice(1).map(({ name, source, mode }) => ({
        name,
        path: source,
        nature: mode === 'agent' ? 'agent' : 'code',
        representation: mode === 'worktree' ? 'worktree' : 'symlink',
        worktreePath: mode === 'worktree' ? join(task.path, name) : undefined,
      })),
    },
  };
}
