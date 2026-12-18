import type { AgentPath } from '@pimote/shared';
import { mobileSessionNavigation } from '#lib/mobile-session-router.js';
import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';

/** Switch conversations inside the viewed session without releasing other child views. */
export async function openAgentChat(rootSessionId: string, path: AgentPath): Promise<void> {
  if (isMobileViewport()) {
    mobileSessionNavigation.close();
  }
  if (path.length === 0) {
    sessionRegistry.selectSubagentView(rootSessionId, null);
    return;
  }
  const attachment = sessionRegistry.getSubagentAttachment(rootSessionId, path);
  const node = sessionRegistry.getSubagentNode(rootSessionId, path);
  if (node && attachment && !attachment.closed && attachment.sessionId === node.sessionId && attachment.incarnation === node.incarnation) {
    sessionRegistry.selectSubagentView(rootSessionId, path);
  } else {
    await sessionRegistry.openSubagentView(rootSessionId, path);
  }
}
