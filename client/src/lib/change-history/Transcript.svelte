<script lang="ts">
  import type { GetChangeTranscriptResponseData } from '@pimote/shared';
  import MessageList from '#lib/components/MessageList.svelte';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { projectDetachedTurns } from './turn-projection.js';

  let { conversationId, historyId, pointId, onReturn }: { conversationId: string; historyId: string; pointId: number; onReturn: () => void } = $props();

  type AvailableTranscript = Extract<GetChangeTranscriptResponseData, { kind: 'available' }>;
  let transcript = $state<AvailableTranscript | null>(null);
  let status = $state<'loading' | 'available' | 'unavailable'>('loading');

  function availableTranscript(data: unknown): AvailableTranscript | null {
    if (typeof data !== 'object' || data === null || !('kind' in data) || data.kind !== 'available') return null;
    const value = data as AvailableTranscript;
    if (
      typeof value.conversationId !== 'string' ||
      typeof value.entryId !== 'string' ||
      (value.branch !== 'current' && value.branch !== 'abandoned') ||
      !Array.isArray(value.messages) ||
      !value.messages.some((message) => message.entryId === value.entryId && message.display !== false)
    ) {
      return null;
    }
    return value;
  }

  $effect(() => {
    const rootId = conversationId;
    const selectedHistory = historyId;
    const selectedPoint = pointId;
    if (connection.status !== 'connected') {
      status = 'loading';
      transcript = null;
      return;
    }
    let cancelled = false;
    status = 'loading';
    transcript = null;
    void connection
      .send({ type: 'get_change_transcript', conversationId: rootId, historyId: selectedHistory, pointId: selectedPoint })
      .then((response) => {
        if (cancelled) return;
        const value = response.success ? availableTranscript(response.data) : null;
        transcript = value;
        status = value ? 'available' : 'unavailable';
      })
      .catch(() => {
        if (!cancelled) status = 'unavailable';
      });
    return () => {
      cancelled = true;
    };
  });

  const source = $derived.by(() => {
    if (!transcript) return null;
    const messages = [...transcript.messages];
    const messageKeys = messages.map((_, index) => `history-entry-${index}`);
    return { conversationId: transcript.conversationId, messages, messageKeys, toolExecutions: {}, ...projectDetachedTurns(messages, messageKeys) };
  });
</script>

<div class="transcript-page">
  <button type="button" class="back" onclick={onReturn}>Return to review</button>
  <header>
    <h1>Conversation transcript</h1>
    {#if transcript}
      <p>
        {transcript.branch === 'abandoned'
          ? 'Abandoned conversation branch · Active conversation unchanged'
          : transcript.conversationId !== conversationId
            ? 'Child conversation · Read-only'
            : 'Current conversation · Read-only'}
      </p>
    {/if}
  </header>
  {#if status === 'loading'}
    <p class="notice">Loading transcript…</p>
  {:else if status === 'unavailable' || !transcript || !source}
    <p role="alert" class="notice">Transcript anchor unavailable.</p>
  {:else}
    <MessageList readOnly {source} anchorEntryId={transcript.entryId} />
  {/if}
</div>

<style>
  .transcript-page {
    width: min(75rem, 100%);
    min-height: 0;
    height: 100%;
    margin: auto;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .back {
    align-self: flex-start;
    color: var(--primary);
    text-decoration: underline;
    text-underline-offset: 0.15em;
  }
  h1 {
    font-size: clamp(1.5rem, 3vw, 2rem);
    font-weight: 650;
    line-height: 1.2;
  }
  header p,
  .notice {
    color: var(--muted-foreground);
    font-size: 0.8125rem;
  }
</style>
