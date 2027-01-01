import type { AgentPath } from '@pimote/shared';
import { mobileConversationNavigation } from '#lib/mobile-conversation-router.js';
import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';

/** Switch between the root and its children without releasing other child views. */
export async function openAgentChat(rootConversationId: string, path: AgentPath): Promise<void> {
  if (isMobileViewport()) {
    mobileConversationNavigation.close();
  }
  if (path.length === 0) {
    conversationRegistry.selectSubagentView(rootConversationId, null);
    return;
  }
  const attachment = conversationRegistry.getSubagentAttachment(rootConversationId, path);
  const node = conversationRegistry.getSubagentNode(rootConversationId, path);
  if (node && attachment && !attachment.closed && attachment.conversationId === node.conversationId && attachment.incarnation === node.incarnation) {
    conversationRegistry.selectSubagentView(rootConversationId, path);
  } else {
    await conversationRegistry.openSubagentView(rootConversationId, path);
  }
}
