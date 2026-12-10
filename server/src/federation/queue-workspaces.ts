import { isTaskResult } from '../../../shared/dist/index.js';
import type { TaskRequest } from '../../../shared/dist/index.js';
import { localSessionId, originOf, qualifyId, unqualify } from './identity.js';
import type { QueuePeers } from './queue-link.js';
import { routeTask } from './workspaces-tasks.js';

export async function startQueueSession(peers: QueuePeers | undefined, path: string, firstMessage?: string, harnessId?: string) {
  const origin = originOf(path);
  const reply = await peers?.request(origin, { type: 'start', workspacePath: unqualify(origin, path), firstMessage, harnessId });
  const data = reply?.data;
  if (!reply?.success || !data || typeof data !== 'object' || !('sessionId' in data) || typeof data.sessionId !== 'string') {
    throw new Error(reply?.error ?? 'Could not start a session on the project’s server.');
  }
  return qualifyId(origin, localSessionId(origin, data.sessionId));
}

export async function requestQueueTask(peers: QueuePeers | undefined, request: Extract<TaskRequest, { op: 'choices' | 'create' }>) {
  const reply = peers && (await routeTask((origin, command) => peers.request(origin, command), request));
  if (!reply?.success || !isTaskResult(request.op, reply.data)) {
    throw new Error(reply?.error ?? 'The project’s server is unavailable.');
  }
  return reply.data;
}
