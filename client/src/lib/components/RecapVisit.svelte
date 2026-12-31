<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import type { ConversationRecapResult } from '@pimote/shared';
  import Lock from '@lucide/svelte/icons/lock';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import TextBlock from './TextBlock.svelte';
  import { recapDialog } from '#lib/stores/recap-dialog.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';

  let { conversationId, hidden = false }: { conversationId: string; hidden?: boolean } = $props();
  let anchorId = $state<string | null | undefined>(undefined);
  let anchorError = $state('');
  let error = $state('');
  let notice = $state('');
  let result = $state.raw<ConversationRecapResult | null>(null);
  let busy = $state<'recap' | 'mark' | null>(null);
  let expanded = $state(false);
  let markedThrough = $state<string | null>(null);
  let visit = $state(0);
  let startedVisit = -1;
  let eligible = $state(false);
  let requested = $state(false);
  let destroyed = false;

  onDestroy(() => {
    destroyed = true;
    recapDialog.setEligible(conversationId, false);
  });

  $effect(() => {
    if (recapDialog.take(conversationId)) requested = true;
  });

  $effect(() => {
    if (!requested || hidden || !connection.ready || (anchorId === undefined && !anchorError)) return;
    requested = false;
    if (!eligible) return;
    expanded = true;
    if (!result) untrack(() => void requestRecap());
  });

  function handleVisibilityChange() {
    if (document.hidden) return;
    visit++;
    anchorId = undefined;
    requested = eligible = false;
    recapDialog.setEligible(conversationId, false);
    anchorError = '';
    if (busy === 'recap') busy = null;
    if (!expanded) result = null;
    if (!result) expanded = false;
  }

  async function loadAnchor(forVisit: number) {
    try {
      const response = await conversationRegistry.sendSurfaceCommand(conversationId, { type: 'get_recap_anchor' });
      if (destroyed || visit !== forVisit) return;
      if (!response.success) throw new Error(response.error || 'Could not load your participation marker.');
      const data = response.data;
      if (!data || typeof data !== 'object' || !('anchorId' in data) || (data.anchorId !== null && typeof data.anchorId !== 'string')) {
        throw new Error('Invalid participation marker.');
      }
      eligible = 'eligible' in data && data.eligible === true;
      recapDialog.setEligible(conversationId, eligible);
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
    if (busy || !eligible || anchorId === undefined) return;
    const forVisit = visit;
    busy = 'recap';
    error = notice = '';
    try {
      const response = await conversationRegistry.sendSurfaceCommand(conversationId, { type: 'request_recap', anchorId });
      if (forVisit !== visit) return;
      if (!response.success) throw new Error(response.error || 'Could not get your recap.');
      const data = response.data as ConversationRecapResult | undefined;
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
      const response = await conversationRegistry.sendSurfaceCommand(conversationId, { type: 'mark_caught_up', throughId });
      if (!response.success) throw new Error(response.error || 'Could not mark you caught up.');
      if (destroyed) return;
      recapDialog.setEligible(conversationId, false);
      markedThrough = throughId;
      notice = 'Marked caught up through this recap.';
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      busy = null;
    }
  }

  function showSource(entryId: string) {
    if (conversationRegistry.showTranscriptEntry(conversationId, entryId)) expanded = false;
    else notice = 'This source is not in the current transcript.';
  }
</script>

<svelte:document onvisibilitychange={handleVisibilityChange} />

{#if !hidden}
  <Dialog.Root bind:open={expanded}>
    <Dialog.Content class="flex max-h-[min(80dvh,44rem)] flex-col gap-3 overflow-hidden sm:max-w-lg">
      <Dialog.Header class="pr-8">
        <Dialog.Title>Catch me up</Dialog.Title>
        <Dialog.Description class="flex items-center gap-1.5 text-xs"><Lock size={12} aria-hidden="true" />Only visible to you</Dialog.Description>
      </Dialog.Header>
      <div class="min-h-0 overflow-y-auto text-sm">
        {#if anchorError}
          <p role="alert">{anchorError} Leave and reopen this conversation to try again.</p>
        {/if}
        {#if busy === 'recap' || (!result && !anchorError && !error)}
          <p class="text-muted-foreground" role="status">Preparing your recap…</p>
        {:else if result}
          <TextBlock text={result.text} />
          {#if result.sources.length}
            <details class="text-muted-foreground mt-4 text-xs">
              <summary class="hover:text-foreground cursor-pointer">Sources ({result.sources.length})</summary>
              <ul aria-label="Recap sources" class="mt-2 flex flex-wrap gap-2">
                {#each result.sources as source, index (`${index}:${source.entryId}`)}
                  <li><button class="text-primary underline" onclick={() => showSource(source.entryId)}>{source.label}</button></li>
                {/each}
              </ul>
            </details>
          {/if}
        {/if}
        {#if error}
          <p role="alert" class="text-destructive mt-1">{error}</p>
        {/if}
        {#if notice}<p class="text-muted-foreground mt-2 text-xs" role="status">{notice}</p>{/if}
      </div>
      {#if result || error}
        <Dialog.Footer class="flex-row items-center justify-end py-2">
          <Button size="sm" variant="ghost" disabled={busy !== null || !connection.ready || !eligible || anchorId === undefined} onclick={requestRecap}>
            {result ? 'Refresh recap' : 'Try again'}
          </Button>
          {#if result?.throughId && markedThrough !== result.throughId}
            <Button size="sm" disabled={busy !== null || !connection.ready} onclick={markCaughtUp}>
              {busy === 'mark' ? 'Marking…' : 'Mark caught up'}
            </Button>
          {/if}
        </Dialog.Footer>
      {/if}
    </Dialog.Content>
  </Dialog.Root>
{/if}
