import type { SessionStateChangedEvent } from '../../shared/dist/index.js';

export interface WorkspaceLiveSession {
  status: 'idle' | 'working';
  needsAttention: boolean;
}

export function summarizeWorkspaceActivity(sessions: ReadonlyArray<WorkspaceLiveSession>): Pick<SessionStateChangedEvent, 'workspaceActiveSessionCount' | 'workspaceActiveStatus'> {
  const count = sessions.length;
  let status: SessionStateChangedEvent['workspaceActiveStatus'] = null;
  if (sessions.some((session) => session.status === 'working')) {
    status = 'working';
  } else if (sessions.some((session) => session.needsAttention)) {
    status = 'attention';
  } else if (count > 0) {
    status = 'idle';
  }
  return { workspaceActiveSessionCount: count, workspaceActiveStatus: status };
}
