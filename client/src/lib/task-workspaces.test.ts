import type { PimoteResponse, TaskRequest, TaskResult } from '@pimote/shared';
import { describe, expect, it, vi } from 'vitest';
import { taskWorkspace } from './task-workspaces.js';

const { send } = vi.hoisted(() => ({ send: vi.fn<() => Promise<PimoteResponse>>() }));
vi.mock('./stores/connection.svelte.js', () => ({ connection: { send } }));

describe('taskWorkspace', () => {
  it('sends a server-level request and returns the task with its checkout information', async () => {
    const request: TaskRequest = { op: 'create', name: 'Change', primary: '/repo', basedOn: 'task-a', overrides: [{ mode: 'worktree', name: 'api', branch: 'release' }] };
    const data: TaskResult = {
      task: {
        id: 'task-b',
        name: 'Change',
        primary: '/repo',
        path: '/tasks/b',
        basedOn: 'task-a',
        state: 'active',
        createdAt: 42,
        checkouts: [{ mode: 'worktree', name: 'api', source: '/api', startBranch: 'release' }],
      },
    };
    send.mockResolvedValueOnce({ id: 'request', success: true, data });
    await expect(taskWorkspace(request)).resolves.toEqual(data);
    expect(send).toHaveBeenCalledWith({ type: 'task_workspace', request });
  });

  it('surfaces server failures and rejects malformed or unrelated successes', async () => {
    const list: TaskRequest = { op: 'list', primary: '/repo' };
    send.mockResolvedValueOnce({ id: 'a', success: false, error: 'Primary no longer available' });
    await expect(taskWorkspace(list)).rejects.toThrow('Primary no longer available');
    for (const data of [undefined, { choices: [] }, { tasks: [{ conversations: [] }] }]) {
      send.mockResolvedValueOnce({ id: 'b', success: true, data });
      await expect(taskWorkspace(list)).rejects.toThrow();
    }
  });
});
