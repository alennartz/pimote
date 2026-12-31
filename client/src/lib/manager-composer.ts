/** Minimal facts about the conversation currently on screen. */
export interface SessionView {
  sessionId: string;
}

export type ManagerComposerAction = { action: 'continue'; sessionId: string } | { action: 'open-new' };

/** Continue the viewed Manager session, including when retrying a failed send.
 * From the dashboard or a code session, open the pinned Manager conversation. */
export function managerComposerAction(viewed: SessionView | undefined, viewedIsManager: boolean): ManagerComposerAction {
  if (viewed !== undefined && viewedIsManager) {
    return { action: 'continue', sessionId: viewed.sessionId };
  }
  return { action: 'open-new' };
}

/** The server cannot resolve client-side placeholder IDs (`pending-*`). */
export function isPlaceholderSessionId(sessionId: string): boolean {
  return sessionId.startsWith('pending-');
}

/** Outcome of the ordinary `open_session` command at the manager root. */
export interface OpenedManagerSession {
  success: boolean;
  sessionId?: string;
}

/** Ordinary session seams the shared submit operation drives. One operation
 *  serves every manager-area entry control; callers supply the ports. */
export interface ManagerSubmitPorts {
  /** Ordinary `open_session` at `managerRoot`; resolves the server-confirmed outcome. */
  openManagerSession(managerRoot: string): Promise<OpenedManagerSession>;
  /** True when the server accepts the message. */
  sendMessage(sessionId: string, message: string): Promise<boolean>;
  /** Bring the session on screen through the existing session registry. */
  switchToSession(sessionId: string): void;
}

/** One submit at a time across all manager-area entry controls. */
let submitInFlight = false;

/** Send to Manager, opening the pinned conversation if needed.
 * If the send fails, select the confirmed session so a retry can reuse it.
 * Return true only when the server accepts the message. */
export async function submitManagerMessage(
  input: { viewed: SessionView | undefined; viewedIsManager: boolean; managerRoot: string; text: string; hasImages?: boolean },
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
      if (isPlaceholderSessionId(action.sessionId)) {
        return false;
      }
      return await ports.sendMessage(action.sessionId, message);
    }

    const opened = await ports.openManagerSession(input.managerRoot);
    if (!opened.success || !opened.sessionId || isPlaceholderSessionId(opened.sessionId)) {
      return false;
    }
    const sent = await ports.sendMessage(opened.sessionId, message);
    // Opening already selected this visit. Reselecting it would invalidate auto-advance.
    if (!sent) {
      ports.switchToSession(opened.sessionId);
    }
    return sent;
  } finally {
    submitInFlight = false;
  }
}
