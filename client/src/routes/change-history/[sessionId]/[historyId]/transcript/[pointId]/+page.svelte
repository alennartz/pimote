<script lang="ts">
  import { goto } from '$app/navigation';
  import { resolve } from '$app/paths';
  import { page } from '$app/state';
  import Transcript from '#lib/change-history/Transcript.svelte';
  import { reviewHref } from '#lib/change-history/route.js';

  const pointId = $derived(Number(page.params.pointId));
  const validPoint = $derived(/^\d+$/.test(page.params.pointId ?? '') && Number.isSafeInteger(pointId));

  function returnToReview(): void {
    if (page.state.changeHistoryReturn) {
      window.history.back();
    } else if (page.params.sessionId && page.params.historyId) {
      void goto(resolve(reviewHref(page.params.sessionId, page.params.historyId).slice(1) as `change-history/${string}/${string}`));
    }
  }
</script>

<div class="min-h-0 flex-1 overflow-hidden px-3 pt-3 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-6 sm:pt-5">
  {#if validPoint && page.params.sessionId && page.params.historyId}
    <Transcript sessionId={page.params.sessionId} historyId={page.params.historyId} {pointId} onReturn={returnToReview} />
  {:else}
    <p role="alert">Transcript anchor unavailable.</p>
  {/if}
</div>
