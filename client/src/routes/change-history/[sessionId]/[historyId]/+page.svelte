<script lang="ts">
  import { page } from '$app/state';
  import { ChangeHistoryReview } from '$lib/change-history/review.svelte.js';
  import ChangeHistoryReviewView from '$lib/change-history/ChangeHistoryReview.svelte';
  import { repoIdsFromSearchParams } from '$lib/change-history/route.js';
  import { connection } from '$lib/stores/connection.svelte.js';

  let review = $state<ChangeHistoryReview | null>(null);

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
    <ChangeHistoryReviewView {review} />
  {:else}
    <p>Loading session changes…</p>
  {/if}
</div>
