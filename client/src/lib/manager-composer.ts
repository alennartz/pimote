/** Minimal facts about the conversation currently on screen. */
export interface ConversationView {
  conversationId: string;
}

export type ManagerComposerAction = { action: 'continue'; conversationId: string } | { action: 'open-new' };

/** Continue the viewed Manager conversation, including when retrying a failed send.
 * From the dashboard or a code conversation, open the pinned Manager conversation. */
export function managerComposerAction(viewed: ConversationView | undefined, viewedIsManager: boolean): ManagerComposerAction {
  if (viewed !== undefined && viewedIsManager) {
    return { action: 'continue', conversationId: viewed.conversationId };
  }
  return { action: 'open-new' };
}

/** The server cannot resolve client-side placeholder IDs (`pending-*`). */
export function isPlaceholderConversationId(conversationId: string): boolean {
  return conversationId.startsWith('pending-');
}

/** Outcome of the ordinary `open_conversation` command at the manager root. */
export interface OpenedManagerConversation {
  success: boolean;
  conversationId?: string;
}

/** Ordinary conversation seams the shared submit operation drives. One operation
 *  serves every manager-area entry control; callers supply the ports. */
export interface ManagerSubmitPorts {
  /** Ordinary `open_conversation` at `managerRoot`; resolves the server-confirmed outcome. */
  openManagerConversation(managerRoot: string): Promise<OpenedManagerConversation>;
  /** True when the server accepts the message. */
  sendMessage(conversationId: string, message: string): Promise<boolean>;
  /** Bring the conversation on screen through the existing conversation registry. */
  switchToConversation(conversationId: string): void;
}

/** One submit at a time across all manager-area entry controls. */
let submitInFlight = false;

/** Send to Manager, opening the pinned conversation if needed.
 * If the send fails, select the confirmed conversation so a retry can reuse it.
 * Return true only when the server accepts the message. */
export async function submitManagerMessage(
  input: { viewed: ConversationView | undefined; viewedIsManager: boolean; managerRoot: string; text: string; hasImages?: boolean },
  ports: ManagerSubmitPorts,
): Promise<boolean> {
  const message = input.text.trim();
  if ((!message && !input.hasImages) || !input.managerRoot) {
    return false;
  }
  if (submitInFlight) {
    return false;
  }
  submitInFlight = true;
  try {
    const action = managerComposerAction(input.viewed, input.viewedIsManager);
    if (action.action === 'continue') {
      if (isPlaceholderConversationId(action.conversationId)) {
        return false;
      }
      return await ports.sendMessage(action.conversationId, message);
    }

    const opened = await ports.openManagerConversation(input.managerRoot);
    if (!opened.success || !opened.conversationId || isPlaceholderConversationId(opened.conversationId)) {
      return false;
    }
    const sent = await ports.sendMessage(opened.conversationId, message);
    // Opening already selected this visit. Reselecting it would invalidate auto-advance.
    if (!sent) {
      ports.switchToConversation(opened.conversationId);
    }
    return sent;
  } finally {
    submitInFlight = false;
  }
}
