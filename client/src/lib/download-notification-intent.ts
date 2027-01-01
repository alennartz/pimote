/** A system notification may open a conversation, but must never redeem a one-shot href. */
export interface DownloadNotificationIntent {
  conversationId: string;
  workspacePath?: string;
  openDownloads: true;
}

/** Narrow adapter over the existing switch/adopt conversation flows and inbox UI state. */
export interface NotificationConversationPort {
  hasConversation(conversationId: string): boolean;
  switchToConversation(conversationId: string): void;
  openExistingConversation(conversationId: string, workspacePath: string): Promise<boolean>;
  openDownloadInbox(conversationId: string): void;
}

/**
 * Switch or adopt the owning conversation before opening its conversation-local inbox.
 * A missing workspace path cannot be adopted, so it is intentionally a no-op.
 */
export async function handleDownloadNotificationIntent(intent: DownloadNotificationIntent, port: NotificationConversationPort): Promise<void> {
  if (port.hasConversation(intent.conversationId)) {
    port.switchToConversation(intent.conversationId);
    port.openDownloadInbox(intent.conversationId);
    return;
  }

  if (!intent.workspacePath) {
    return;
  }

  const adopted = await port.openExistingConversation(intent.conversationId, intent.workspacePath);
  if (adopted) {
    port.openDownloadInbox(intent.conversationId);
  }
}
