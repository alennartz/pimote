import { isPlaceholderSessionId, submitManagerMessage } from './manager-composer.js';
import { connection } from './stores/connection.svelte.js';
import { openNewSession, sessionRegistry, switchToSession } from './stores/session-registry.svelte.js';

export interface SentManagerRequest {
  success: true;
  sessionId: string;
  startIndex: number;
}

type ManagerResult = SentManagerRequest | { success: false; error: string };

/** Omit the current view to start a fresh Manager conversation. */
export async function sendManagerRequest(managerRoot: string, text: string, viewed?: { sessionId: string; workspacePath: string } | null): Promise<ManagerResult> {
  const viewedIsManager = !!viewed && !isPlaceholderSessionId(viewed.sessionId) && viewed.workspacePath === managerRoot;
  let result: ManagerResult = { success: false, error: 'Could not open Manager. Try again.' };
  await submitManagerMessage(
    { viewed: viewed ?? undefined, viewedIsManager, managerRoot, text },
    {
      openManagerSession: async (root) => {
        const response = await openNewSession(root);
        const { data } = response;
        const sessionId = data && typeof data === 'object' && 'sessionId' in data && typeof data.sessionId === 'string' ? data.sessionId : undefined;
        return { success: response.success, sessionId };
      },
      sendMessage: async (sessionId, message) => {
        const startIndex = sessionRegistry.sessions[sessionId]?.messages.length ?? 0;
        try {
          const response = await connection.send({ type: 'submit_chat_message', sessionId, message, delivery: 'steer' });
          if (response.success) {
            result = { success: true, sessionId, startIndex };
            return true;
          }
          result = { success: false, error: response.error || 'Could not send to Manager.' };
        } catch {
          result = { success: false, error: 'Could not reach Manager.' };
        }
        // Opening the session can navigate away from Home before the send completes.
        const session = sessionRegistry.sessions[sessionId];
        if (session && !session.draftText) {
          sessionRegistry.setDraftText(sessionId, message);
        }
        return false;
      },
      switchToSession,
    },
  );
  return result;
}
