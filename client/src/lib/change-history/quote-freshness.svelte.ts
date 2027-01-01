import { untrack } from 'svelte';
import { MAX_DIFF_QUOTES } from '@pimote/shared';
import type { ChangeQuoteRef, CheckChangeQuotesResponseData } from '@pimote/shared';
import type { ReplyChip } from '#lib/rich/interactive/replies.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { isObject } from '#lib/wire-guards.js';

function reference({ historyId, revision, from, to, repoId, fileKey }: ChangeQuoteRef): ChangeQuoteRef {
  return { historyId, revision, from, to, repoId, fileKey };
}

function isResult(data: unknown, count: number): data is CheckChangeQuotesResponseData {
  return isObject(data) && 'stale' in data && Array.isArray(data.stale) && data.stale.every((index) => Number.isInteger(index) && index >= 0 && index < count);
}

export function watchQuoteFreshness(conversation: () => string | undefined, chips: () => ReadonlyArray<ReplyChip>, archived: () => boolean) {
  const quotes = $derived(chips().flatMap((chip) => (chip.diff ? [chip.diff] : [])));
  const target = $derived.by(() => {
    if (!quotes.length) {
      return 'none';
    }
    if (quotes.length > MAX_DIFF_QUOTES) {
      return 'tooMany';
    }
    const conversationId = conversation();
    if (!conversationId || quotes.some((quote) => quote.conversationId !== conversationId)) {
      return 'wrongConversation';
    }
    if (archived()) {
      return 'deferred';
    }
    return { conversationId, quotes: quotes.map(reference) };
  });
  // Only a change to the quoted snapshots, not typing in a comment, needs another read.
  const key = $derived(typeof target === 'string' ? undefined : JSON.stringify(target));
  let result = $state.raw<CheckChangeQuotesResponseData | 'checking' | 'failed'>('checking');
  let version = 0;
  let initialCheck: Promise<boolean> | undefined;

  async function check(): Promise<boolean> {
    const current = target;
    if (typeof current === 'string' || !connection.ready) {
      return false;
    }
    const request = ++version;
    result = 'checking';
    try {
      const response = await connection.send({ type: 'check_change_quotes', ...current });
      if (request !== version) {
        return false;
      }
      if (response.success && isResult(response.data, current.quotes.length)) {
        result = response.data;
        return !result.stale.length;
      }
    } catch {
      // A lost connection is not proof that the quoted lines are still current.
    }
    if (request === version) {
      result = 'failed';
    }
    return false;
  }

  $effect(() => {
    if (!key || !connection.ready) {
      return;
    }
    const current = untrack(() => target);
    if (typeof current === 'string') {
      return;
    }
    const unsubscribe = connection.onEvent((event) => {
      if (event.type === 'change_history_changed' && event.conversationId === current.conversationId && current.quotes.some((quote) => quote.historyId === event.historyId)) {
        void check();
      }
    });
    initialCheck = untrack(check);
    return () => {
      initialCheck = undefined;
      version++;
      result = 'checking';
      unsubscribe();
    };
  });

  const state = $derived.by(() => {
    if (typeof target === 'string') {
      return target;
    }
    if (typeof result === 'string') {
      return result;
    }
    return result.stale.length ? 'stale' : 'fresh';
  });
  const stale = $derived(state === 'stale' && typeof result !== 'string' ? result.stale.map((index) => quotes[index]) : []);
  return {
    get state() {
      return state;
    },
    get initialCheck() {
      return initialCheck;
    },
    get stale() {
      return stale;
    },
    check,
  };
}
