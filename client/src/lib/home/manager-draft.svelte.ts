import { isObject } from '#lib/wire-guards.js';
import { uploadImages } from '#lib/image-upload.js';
import { submitManagerMessage } from '#lib/manager-composer.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { openNewSession, sessionRegistry, switchToSession } from '#lib/stores/session-registry.svelte.js';

// The root page unmounts as soon as openNewSession selects its placeholder.
export class ManagerDraft {
  text = $state('');
  images = $state.raw<Array<string>>([]);
  busy = $state(false);
  error = $state('');

  get canSend() {
    return !this.busy && connection.ready && !!connection.managerRoot && (!!this.text.trim() || this.images.length > 0);
  }

  async submit() {
    const managerRoot = connection.managerRoot;
    if (!managerRoot || !this.canSend) {
      return;
    }
    this.busy = true;
    this.error = '';
    try {
      const images = this.images.length ? await uploadImages(this.images) : [];
      const sent = await submitManagerMessage(
        { viewed: undefined, viewedIsManager: false, managerRoot, text: this.text, hasImages: images.length > 0 },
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
            if (session && !session.draftText && !session.chatDraftImages?.length) {
              session.chatDraftImages = images;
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
      } else if (!this.error && (this.text || this.images.length)) {
        this.error = 'Could not open Manager. Try again.';
      }
    } catch {
      this.error = 'Could not attach images. Try again.';
    } finally {
      this.busy = false;
    }
  }

  private clear() {
    this.text = '';
    this.images = [];
    this.error = '';
  }
}

export const managerDraft = new ManagerDraft();
