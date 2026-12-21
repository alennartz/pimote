import { isObject } from '#lib/wire-guards.js';
import { DraftFiles } from '#lib/draft-files.svelte.js';
import { submitManagerMessage } from '#lib/manager-composer.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { openNewSession, sessionRegistry, switchToSession } from '#lib/stores/session-registry.svelte.js';

// The root page unmounts as soon as openNewSession selects its placeholder.
export class ManagerDraft {
  text = $state('');
  files = $state(new DraftFiles());
  busy = $state(false);
  error = $state('');

  get canSend() {
    return !this.busy && !this.files.tooLarge && connection.ready && !!connection.managerRoot && (!!this.text.trim() || this.files.items.length > 0);
  }

  async submit() {
    const managerRoot = connection.managerRoot;
    if (!managerRoot || !this.canSend) {
      return;
    }
    this.busy = true;
    this.error = '';
    try {
      const prepared = await this.files.prepare(this.text.trim());
      if (!prepared) {
        return;
      }
      const { images } = prepared;
      const sent = await submitManagerMessage(
        { viewed: undefined, viewedIsManager: false, managerRoot, text: prepared.message, hasImages: images.length > 0 },
        {
          openManagerSession: async (root) => {
            const { success, data } = await openNewSession(root);
            const sessionId = isObject(data) && 'sessionId' in data && typeof data.sessionId === 'string' ? data.sessionId : undefined;
            return { success, sessionId };
          },
          sendMessage: async (sessionId, message) => {
            try {
              const response = await connection.send({ type: 'submit_chat_message', sessionId, message, delivery: 'steer', images: images.length ? images : undefined });
              if (response.success) {
                return true;
              }
              this.error = response.error || 'Could not send to Manager.';
            } catch {
              this.error = 'Could not reach Manager.';
            }
            const session = sessionRegistry.sessions[sessionId];
            if (session && !session.draftText && !session.chatDraftImages?.length && !session.draftFiles.items.length) {
              session.draftFiles = this.files;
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
      } else if (!this.error && (this.text || this.files.items.length)) {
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
    this.files = new DraftFiles();
    this.error = '';
  }
}

export const managerDraft = new ManagerDraft();
