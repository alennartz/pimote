import { isObject } from '#lib/wire-guards.js';
import { submitManagerMessage } from '#lib/manager-composer.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { openNewConversation, conversationRegistry, switchToConversation } from '#lib/stores/conversation-registry.svelte.js';

// The root page unmounts as soon as openNewConversation selects its placeholder.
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
      const response = await openNewConversation(connection.managerRoot);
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
          openManagerConversation: async (root) => {
            const { success, data, error } = await openNewConversation(root);
            if (!success && error) {
              this.error = `Could not open Manager: ${error}`;
            }
            const conversationId = isObject(data) && 'conversationId' in data && typeof data.conversationId === 'string' ? data.conversationId : undefined;
            return { success, conversationId };
          },
          sendMessage: async (conversationId, message) => {
            try {
              const response = await connection.send({ type: 'submit_chat_message', conversationId, message, delivery: 'steer', clientMessageId: crypto.randomUUID() });
              if (response.success) {
                return true;
              }
              this.error = response.error || 'Could not send to Manager.';
            } catch {
              this.error = 'Could not reach Manager.';
            }
            const conversation = conversationRegistry.conversations[conversationId];
            if (conversation && !conversation.draftText && !conversation.chatDraftImages?.length && !conversation.draftFiles.items.length) {
              conversationRegistry.setDraftText(conversationId, this.text);
              this.clear();
            }
            return false;
          },
          switchToConversation,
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
