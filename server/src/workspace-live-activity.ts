import type { ConversationStateChangedEvent } from '../../shared/dist/index.js';

export interface WorkspaceLiveConversation {
  status: 'idle' | 'working';
  needsAttention: boolean;
}

export function summarizeWorkspaceActivity(
  conversations: ReadonlyArray<WorkspaceLiveConversation>,
): Pick<ConversationStateChangedEvent, 'workspaceActiveConversationCount' | 'workspaceActiveStatus'> {
  const count = conversations.length;
  let status: ConversationStateChangedEvent['workspaceActiveStatus'] = null;
  if (conversations.some((conversation) => conversation.status === 'working')) {
    status = 'working';
  } else if (conversations.some((conversation) => conversation.needsAttention)) {
    status = 'attention';
  } else if (count > 0) {
    status = 'idle';
  }
  return { workspaceActiveConversationCount: count, workspaceActiveStatus: status };
}
