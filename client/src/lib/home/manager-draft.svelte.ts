import { isObject } from '#lib/wire-guards.js';
import { submitManagerMessage } from '#lib/manager-composer.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { openNewSession, sessionRegistry, switchToSession } from '#lib/stores/session-registry.svelte.js';

// The root page unmounts as soon as openNewSession selects its placeholder.
export class ManagerDraft {
  text = $state('');
  busy = $state(false);
  error = $state('');

  get canSend() {
    return !this.busy && connection.ready && !!connection.managerRoot && !!this.text.trim();
  }

  async open() {
    if (!connection.managerRoot || this.busy) {
      return;
    }
    this.busy = true;
    this.error = '';
    try {
      const response = await openNewSession(connection.managerRoot);
      if (!response.success) {
        this.error = response.error || 'Could not open Manager.';
      }
    } finally {
      this.busy = false;
    }
  }

  async submit() {
    const managerRoot = connection.managerRoot;
    if (!managerRoot || !this.canSend) {
      return;
    }
    this.busy = true;
    this.error = '';
    try {
      const sent = await submitManagerMessage(
        { viewed: undefined, viewedIsManager: false, managerRoot, text: this.text },
        {
          openManagerSession: async (root) => {
            const { success, data, error } = await openNewSession(root);
            if (!success && error) {
              this.error = `Could not open Manager: ${error}`;
            }
            const sessionId = isObject(data) && 'sessionId' in data && typeof data.sessionId === 'string' ? data.sessionId : undefined;
            return { success, sessionId };
          },
          sendMessage: async (sessionId, message) => {
            try {
              const response = await connection.send({ type: 'submit_chat_message', sessionId, message, delivery: 'steer', clientMessageId: crypto.randomUUID() });
              if (response.success) {
                return true;
              }
              this.error = response.error || 'Could not send to Manager.';
            } catch {
              this.error = 'Could not reach Manager.';
            }
            const session = sessionRegistry.sessions[sessionId];
            if (session && !session.draftText && !session.chatDraftImages?.length && !session.draftFiles.items.length) {
              sessionRegistry.setDraftText(sessionId, this.text);
              this.clear();
            }
            return false;
          },
          switchToSession,
        },
      );
      if (sent) {
        this.clear();
      } else if (!this.error && this.text) {
        this.error = 'Could not open Manager. Try again.';
      }
    } catch {
      this.error = 'Could not send to Manager. Try again.';
    } finally {
      this.busy = false;
    }
  }

  private clear() {
    this.text = '';
    this.error = '';
  }
}

export const managerDraft = new ManagerDraft();
