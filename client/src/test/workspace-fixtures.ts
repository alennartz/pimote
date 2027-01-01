import type { ListWorkspacesResponseData, FullResyncEvent, PimoteAgentMessage } from '@pimote/shared';

export function archivedSnapshot(conversationId: string, messages: Array<PimoteAgentMessage> = []): FullResyncEvent {
  return {
    type: 'full_resync',
    conversationId,
    messages,
    state: {
      conversationId,
      sessionFile: undefined,
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming: false,
      isCompacting: false,
      autoCompactionEnabled: false,
      messageCount: messages.length,
      features: [],
    },
  };
}

export function listWorkspacesData(
  workspaces: ListWorkspacesResponseData['workspaces'],
  { roots = [], orderToken = 'tok' }: Partial<Pick<ListWorkspacesResponseData, 'roots' | 'orderToken'>> = {},
): ListWorkspacesResponseData {
  return { workspaces, roots, orderToken, epoch: 0, managerRoot: '/manager', total: workspaces.length, more: false };
}
