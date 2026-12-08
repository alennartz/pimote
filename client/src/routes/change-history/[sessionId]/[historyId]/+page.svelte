<script lang="ts">
  import { page } from '$app/state';
  import { ChangeHistoryReview } from '$lib/change-history/review.svelte.js';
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

<main class="min-h-0 flex-1 overflow-auto p-4">
  <h1 class="text-xl font-semibold">Session changes</h1>
  {#if review?.state.error}
    <p role="alert">{review.state.error}</p>
  {:else if !review?.state.history || review.state.loading || review.state.comparing}
    <p>Loading session changes…</p>
  {:else if review.state.comparison?.repositories.every((repo) => repo.kind === 'available' && repo.files.length === 0)}
    <p>No file changes in the selected repositories.</p>
  {:else}
    <p>Session change history is available.</p>
  {/if}
</main>
