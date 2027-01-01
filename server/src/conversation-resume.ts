import type { ExtensionAPI, ExtensionContext, ExtensionFactory, SessionEntry } from '@earendil-works/pi-coding-agent';

/** Custom entry that records a turn the agent finished on its own terms. */
export const CONVERSATION_IDLE_MARKER = 'conversation-idle';
/** Custom message that starts the continuation turn of an interrupted conversation. */
export const CONVERSATION_RESUME_MESSAGE = 'conversation-resumed';

const RESUME_TEXT = '[conversation resumed]';

export interface CreateConversationResumeExtensionOptions {
  /**
   * True while pimote tears runtimes down mid-turn, as during server shutdown.
   * The abort pi records then is pimote's own interruption, so the transcript
   * must stay resumable instead of ending on an idle marker.
   */
  isRuntimeTeardown: () => boolean;
}

/**
 * Whether the branch ends on a finished turn. A process that died mid-turn
 * leaves the last message as the branch tip, so the conversation earns one
 * continuation turn when it loads again.
 */
function endsWithIdleMarker(ctx: ExtensionContext): boolean {
  const branch: Array<SessionEntry> = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    // Older Pi transcripts carry the original marker; missing it starts an unsolicited turn.
    if (entry.type === 'custom' && (entry.customType === CONVERSATION_IDLE_MARKER || entry.customType === 'session-idle')) {
      return true;
    }
    // User-initiated !/!! bash results belong to the user, not to a run.
    if (entry.type === 'message' && entry.message.role === 'bashExecution') {
      continue;
    }
    if (entry.type === 'message' || entry.type === 'custom_message') {
      return false;
    }
  }
  return true;
}

/** Resume conversations that load after an interruption. */
export function createConversationResumeExtension(options: CreateConversationResumeExtensionOptions): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    const markIdle = () => pi.appendEntry(CONVERSATION_IDLE_MARKER, { at: new Date().toISOString() });

    pi.on('agent_end', async () => {
      if (options.isRuntimeTeardown()) {
        return;
      }
      markIdle();
    });

    pi.on('session_start', async (event, ctx) => {
      if (!ctx.sessionManager.getSessionFile()) {
        return;
      }
      if (ctx.sessionManager.getEntries().length === 0) {
        return;
      }
      if (endsWithIdleMarker(ctx)) {
        return;
      }

      if (event.reason === 'fork') {
        markIdle();
        return;
      }

      pi.sendMessage({ customType: CONVERSATION_RESUME_MESSAGE, content: RESUME_TEXT, display: false }, { triggerTurn: true });
    });
  };
}
