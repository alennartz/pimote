import type { TranscriptQuery } from '@pimote/shared';
import { findInConversation } from './conversation-find.js';
import type { FindMatch } from './conversation-find.js';
import { loadHistoryPage, projectToolExecutions, conversationRegistry } from './stores/conversation-registry.svelte.js';

type Page = Awaited<ReturnType<typeof loadHistoryPage>>;

function renderPage(page: Page) {
  const messageKeys = conversationRegistry.generateMessageKeys(page.messages.length);
  return { ...page, messageKeys, toolExecutions: projectToolExecutions(page.messages, messageKeys) };
}

/** A separate reading window keeps the live tail intact, even for jumps years back. */
export class ConversationHistory {
  page = $state.raw<ReturnType<typeof renderPage>>();
  matches = $state.raw<Array<FindMatch>>([]);
  before = $state<string>();
  loading = $state(false);
  error = $state('');
  private request?: AbortController;

  constructor(private readonly conversationId: string) {}

  cancel() {
    this.request?.abort();
    this.request = undefined;
    this.loading = false;
    this.error = '';
  }

  latest() {
    this.cancel();
    this.page = undefined;
  }

  resetFind(before?: string) {
    this.matches = [];
    this.before = before;
  }

  /** Scan one page at a time, retaining only hit locations and the page we land on. */
  async open(anchor: TranscriptQuery['anchor'], query?: string) {
    this.cancel();
    const { signal } = (this.request = new AbortController());
    this.loading = true;
    try {
      while (!signal.aborted) {
        const page = await loadHistoryPage(this.conversationId, anchor, signal);
        if (signal.aborted) {
          return;
        }
        if (query) {
          const hits = findInConversation(page.messages, query);
          this.before = page.hasOlder ? page.firstId : undefined;
          if (!hits.length) {
            if (!this.before) {
              return;
            }
            anchor = { kind: 'before', entryId: this.before };
            continue;
          }
          this.matches = [...hits, ...this.matches];
        } else {
          const target = anchor.kind === 'around' ? anchor.entryId : undefined;
          if (!page.messages.length || (target && !page.messages.some((message) => message.entryId === target))) {
            throw new Error('Message not found.');
          }
        }
        this.page = renderPage(page);
        return this.page;
      }
    } catch (error) {
      if (!signal.aborted) {
        this.error = error instanceof Error ? error.message : 'Could not load conversation history.';
      }
    } finally {
      if (!signal.aborted) {
        this.loading = false;
      }
    }
  }
}
