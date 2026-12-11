<script lang="ts">
  import { untrack } from 'svelte';
  import type { SessionRecapResult } from '@pimote/shared';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';

  let { sessionId, hidden = false }: { sessionId: string; hidden?: boolean } = $props();
  let anchorId = $state<string | null | undefined>(undefined);
  let anchorError = $state('');
  let error = $state('');
  let notice = $state('');
  let result = $state.raw<SessionRecapResult | null>(null);
  let busy = $state<'recap' | 'mark' | null>(null);
  let expanded = $state(false);
  let markedThrough = $state<string | null>(null);
  let visit = $state(0);
  let startedVisit = -1;
  const panelId = $props.id();

  function handleVisibilityChange() {
    if (document.hidden) return;
    visit++;
    anchorId = undefined;
    anchorError = '';
    if (busy === 'recap') busy = null;
    if (!expanded) result = null;
    if (!result) expanded = false;
  }

  async function loadAnchor(forVisit: number) {
    try {
      const response = await sessionRegistry.sendSurfaceCommand(sessionId, { type: 'get_recap_anchor' });
      if (visit !== forVisit) return;
      if (!response.success) throw new Error(response.error || 'Could not load your participation marker.');
      const data = response.data;
      if (!data || typeof data !== 'object' || !('anchorId' in data) || (data.anchorId !== null && typeof data.anchorId !== 'string')) {
        throw new Error('Invalid participation marker.');
      }
      anchorId = data.anchorId;
    } catch (cause) {
      if (visit === forVisit) anchorError = cause instanceof Error ? cause.message : String(cause);
    }
  }

  $effect(() => {
    const forVisit = visit;
    if (connection.ready && !document.hidden && startedVisit !== forVisit) {
      startedVisit = forVisit;
      untrack(() => void loadAnchor(forVisit));
    }
  });

  async function requestRecap() {
    if (busy || anchorId === undefined) return;
    const forVisit = visit;
    busy = 'recap';
    error = notice = '';
    try {
      const response = await sessionRegistry.sendSurfaceCommand(sessionId, { type: 'request_recap', anchorId });
      if (forVisit !== visit) return;
      if (!response.success) throw new Error(response.error || 'Could not get your recap.');
      const data = response.data as SessionRecapResult | undefined;
      if (
        !data ||
        typeof data.text !== 'string' ||
        !Array.isArray(data.sources) ||
        (data.throughId !== null && typeof data.throughId !== 'string') ||
        !data.sources.every((source) => source && typeof source.label === 'string' && typeof source.entryId === 'string')
      )
        throw new Error('Invalid recap.');
      result = data;
    } catch (cause) {
      if (forVisit === visit) error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      if (forVisit === visit) busy = null;
    }
  }

  async function markCaughtUp() {
    if (busy || !result?.throughId) return;
    const throughId = result.throughId;
    busy = 'mark';
    error = notice = '';
    try {
      const response = await sessionRegistry.sendSurfaceCommand(sessionId, { type: 'mark_caught_up', throughId });
      if (!response.success) throw new Error(response.error || 'Could not mark you caught up.');
      markedThrough = throughId;
      notice = 'Marked caught up through this recap.';
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      busy = null;
    }
  }

  function toggle() {
    expanded = !expanded;
    if (expanded && !result) void requestRecap();
  }

  function showSource(entryId: string) {
    if (sessionRegistry.showTranscriptEntry(sessionId, entryId)) expanded = false;
    else notice = 'This source is not in the current transcript.';
  }
</script>

<svelte:document onvisibilitychange={handleVisibilityChange} />

{#if !hidden}
  <section class="border-border shrink-0 border-b px-3 py-1" aria-label="Personal recap">
    <div class="flex items-center justify-between">
      <button
        class="text-muted-foreground hover:text-foreground text-xs font-medium"
        aria-expanded={expanded}
        aria-controls={panelId}
        disabled={!result && !anchorError && (!connection.ready || anchorId === undefined)}
        onclick={toggle}
      >
        Catch me up
      </button>
      {#if expanded}<button class="text-muted-foreground hover:text-foreground text-xs" onclick={() => (expanded = false)}>Close recap</button>{/if}
    </div>
    <div id={panelId} hidden={!expanded} class="max-h-[38dvh] overflow-auto py-2 text-sm">
      <p class="text-muted-foreground mb-2 text-xs">Private recap · Only you can see this.</p>
      {#if anchorError}
        <p role="alert">{anchorError} Leave and reopen this session to try again.</p>
      {/if}
      {#if busy === 'recap'}
        <p role="status">Preparing your recap…</p>
      {:else if result}
        <p class="whitespace-pre-wrap">{result.text}</p>
        {#if result.sources.length}
          <ul aria-label="Recap sources" class="my-2 flex flex-wrap gap-x-3 gap-y-1">
            {#each result.sources as source, index (`${index}:${source.entryId}`)}
              <li><button class="text-primary underline" onclick={() => showSource(source.entryId)}>{source.label}</button></li>
            {/each}
          </ul>
        {/if}
        {#if result.throughId && markedThrough !== result.throughId}
          <button class="bg-secondary text-secondary-foreground mt-2 rounded px-3 py-1" disabled={busy !== null || !connection.ready} onclick={markCaughtUp}>
            {busy === 'mark' ? 'Marking…' : 'Mark caught up'}
          </button>
        {/if}
        <button class="mx-2 underline" disabled={busy !== null || !connection.ready || anchorId === undefined} onclick={requestRecap}>Refresh recap</button>
      {/if}
      {#if error}
        <p role="alert" class="text-destructive mt-1">{error}</p>
        {#if !result}<button class="underline" disabled={!connection.ready} onclick={requestRecap}>Try again</button>{/if}
      {/if}
      {#if notice}<p role="status">{notice}</p>{/if}
    </div>
  </section>
{/if}
