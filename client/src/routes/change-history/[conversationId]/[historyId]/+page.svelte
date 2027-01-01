<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { resolve } from '$app/paths';
  import { page } from '$app/state';
  import { ChangeHistoryReview } from '#lib/change-history/review.svelte.js';
  import ChangeHistoryReviewView from '#lib/change-history/ChangeHistoryReview.svelte';
  import { repoIdsFromSearchParams, showTranscript } from '#lib/change-history/route.js';
  import { getConversationDisplayName } from '#lib/conversation-summary.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { conversationRegistry, switchToConversation } from '#lib/stores/conversation-registry.svelte.js';
  import { findQuote, reviewFeedback } from '#lib/change-history/feedback.js';
  import { PatchDraft } from '#lib/change-history/patch-draft.svelte.js';

  type ReviewView = ReturnType<typeof ChangeHistoryReviewView>;
  type ViewSnapshot = ReturnType<ReviewView['capture']>;
  let review = $state<ChangeHistoryReview | null>(null);
  let view = $state<ReviewView | undefined>();
  let scrollContainer = $state<HTMLDivElement>();
  let pendingSnapshot = $state<ViewSnapshot | null>(null);
  let draft = $state.raw(new PatchDraft());
  let quoteSource = $state<string | null>(null);
  let locateQuote = $state(false);
  const replacing = $derived(review && findQuote(conversationRegistry.conversations[review.state.conversationId]?.draftText ?? '', review.state, quoteSource));
  const feedback = $derived.by(() => {
    if (!review) return;
    const { conversationId } = review.state;
    if (!conversationRegistry.isActiveConversation(conversationId)) return;
    return reviewFeedback(review.state, draft, replacing ?? undefined, {
      read: () => (conversationRegistry.isActiveConversation(conversationId) ? conversationRegistry.conversations[conversationId].draftText : undefined),
      write: (message) => conversationRegistry.setDraftText(conversationId, message),
      open() {
        conversationRegistry.selectSubagentView(conversationId, null);
        switchToConversation(conversationId);
      },
      finishReplacement() {
        quoteSource = null;
        draft.clear();
      },
    });
  });

  $effect(() => {
    const instance = review;
    const quote = replacing?.diff;
    const history = instance?.state.history;
    const latest = history?.points.at(-1);
    if (!instance || !locateQuote || !quote || !history || !latest) return;
    locateQuote = false;
    if (!history.points.some((point) => point.id === quote.from) || quote.from >= latest.id) return;
    untrack(() =>
      instance.restore({
        conversationId: quote.conversationId,
        historyId: quote.historyId,
        repoIds: [quote.repoId],
        mode: quote.from === history.baselineId ? 'summary' : 'range',
        from: quote.from,
        to: latest.id,
        selectedFile: { repoId: quote.repoId, fileKey: quote.fileKey },
      }),
    );
  });

  const transcriptRequests = { generation: 0 };
  onDestroy(() => {
    transcriptRequests.generation++;
  });

  export const snapshot = {
    capture: () => view?.capture() ?? null,
    restore: (value: ViewSnapshot | null) => {
      pendingSnapshot = value;
    },
  };

  $effect(() => {
    const current = view;
    const saved = pendingSnapshot;
    if (!current || !saved) return;
    pendingSnapshot = null;
    locateQuote = false;
    current.restore(saved);
  });

  function openTranscript(pointId: number): void {
    const instance = review;
    const point = instance?.state.history?.points.find((item) => item.id === pointId);
    if (!instance || !point) return;
    const generation = ++transcriptRequests.generation;
    const requestedUrl = page.url.href;
    showTranscript(
      { conversationId: instance.state.conversationId, historyId: instance.state.historyId, pointId, anchor: point.anchor },
      {
        showEntry: (conversationId, entryId, turnEndEntryId, jump) => conversationRegistry.showTranscriptEntry(conversationId, entryId, turnEndEntryId, jump),
        navigate: (url) => void goto(resolve(url.slice(1) as `change-history/${string}/${string}/transcript/${string}`), { state: { ...page.state, changeHistoryReturn: true } }),
        isCurrent: () => transcriptRequests.generation === generation && review === instance && page.url.href === requestedUrl,
      },
    );
  }

  $effect(() => {
    const conversationId = connection.publicConversationId(page.params.conversationId ?? '');
    const historyId = page.params.historyId;
    if (!conversationId || !historyId) return;
    const instance = new ChangeHistoryReview(
      { send: (command) => connection.send(command), onEvent: (listener) => connection.onEvent(listener) },
      { conversationId, historyId, initialRepoIds: repoIdsFromSearchParams(page.url.searchParams) },
    );
    draft = new PatchDraft();
    quoteSource = page.url.searchParams.get('quote');
    locateQuote = page.url.searchParams.has('quote');
    review = instance;
    return () => instance.dispose();
  });

  $effect(() => {
    const instance = review;
    const connected = connection.status === 'connected';
    if (instance) void instance.setConnectionState(connected);
  });
</script>

<div bind:this={scrollContainer} class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
  {#if review}
    <ChangeHistoryReviewView
      {review}
      {feedback}
      {scrollContainer}
      conversationName={getConversationDisplayName(conversationRegistry.conversations[review.state.conversationId]) ?? 'Conversation changes'}
      onShowTranscript={openTranscript}
      bind:this={view}
    />
  {:else}
    <p>Loading conversation changes…</p>
  {/if}
</div>
