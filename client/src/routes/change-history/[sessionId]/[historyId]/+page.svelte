<script lang="ts">
  import { goto } from '$app/navigation';
  import { resolve } from '$app/paths';
  import { page } from '$app/state';
  import { ChangeHistoryReview } from '$lib/change-history/review.svelte.js';
  import ChangeHistoryReviewView from '$lib/change-history/ChangeHistoryReview.svelte';
  import { repoIdsFromSearchParams, showTranscript } from '$lib/change-history/route.js';
  import { connection } from '$lib/stores/connection.svelte.js';
  import { sessionRegistry } from '$lib/stores/session-registry.svelte.js';

  type ReviewView = ReturnType<typeof ChangeHistoryReviewView>;
  type ViewSnapshot = ReturnType<ReviewView['capture']>;
  let review = $state<ChangeHistoryReview | null>(null);
  let view = $state<ReviewView | undefined>();
  let pendingSnapshot = $state<ViewSnapshot | null>(null);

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
    current.restore(saved);
  });

  function openTranscript(pointId: number): void {
    const instance = review;
    const point = instance?.state.history?.points.find((item) => item.id === pointId);
    if (!instance || !point) return;
    showTranscript(
      { sessionId: instance.state.sessionId, historyId: instance.state.historyId, pointId, anchor: point.anchor },
      {
        showEntry: (sessionId, entryId) => sessionRegistry.showTranscriptEntry(sessionId, entryId),
        navigate: (url) => void goto(resolve(url as `/change-history/${string}/${string}/transcript/${string}`), { state: { ...page.state, changeHistoryReturn: true } }),
      },
    );
  }

  $effect(() => {
    const sessionId = page.params.sessionId;
    const historyId = page.params.historyId;
    if (!sessionId || !historyId) return;
    const instance = new ChangeHistoryReview(
      { send: (command) => connection.send(command), onEvent: (listener) => connection.onEvent(listener) },
      { sessionId, historyId, initialRepoIds: repoIdsFromSearchParams(page.url.searchParams) },
    );
    review = instance;
    return () => instance.dispose();
  });

  $effect(() => {
    const instance = review;
    const connected = connection.status === 'connected';
    if (instance) void instance.setConnectionState(connected);
  });
</script>

<div class="min-h-0 flex-1 overflow-hidden px-3 pt-3 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-6 sm:pt-5">
  {#if review}
    <ChangeHistoryReviewView {review} onShowTranscript={openTranscript} bind:this={view} />
  {:else}
    <p>Loading session changes…</p>
  {/if}
</div>
