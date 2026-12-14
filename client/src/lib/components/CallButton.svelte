<script lang="ts">
  import Mic from '@lucide/svelte/icons/mic';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import MessageCircle from '@lucide/svelte/icons/message-circle';
  import { tick } from 'svelte';
  import { voiceCallStore } from '#lib/stores/voice-call-store.js';

  interface Props {
    sessionId?: string;
    variant?: 'inline' | 'pane-row';
    /** Dismiss the containing pane before starting or ending a call. */
    onAction?: () => void;
  }

  let { sessionId, variant = 'inline', onAction }: Props = $props();

  let inCall = $derived.by(() => {
    if (!sessionId) return false;
    const s = voiceCallStore.state;
    return s.phase !== 'idle' && s.sessionId === sessionId;
  });

  let disabled = $derived.by(() => {
    if (!sessionId) return true;
    const s = voiceCallStore.state;
    if (s.phase === 'idle') return false;
    // Allow ending a call bound to this session; disallow when another
    // session owns the call.
    return s.sessionId !== sessionId;
  });

  async function onClick() {
    const id = sessionId;
    if (!id || disabled) return;
    const endCall = variant === 'pane-row' && inCall;
    if (onAction) {
      onAction();
      await tick();
    }
    if (endCall) {
      await voiceCallStore.endCall().catch((err) => {
        console.warn('[voice] endCall failed', err);
      });
    } else {
      await voiceCallStore.startCall(id).catch((err) => {
        console.warn('[voice] startCall failed', err);
      });
    }
  }
</script>

{#if variant === 'inline'}
  <button
    type="button"
    class="text-muted-foreground hover:text-foreground hover:bg-accent inline-flex size-8 items-center justify-center rounded-md transition-colors disabled:cursor-not-allowed disabled:opacity-40"
    title="Start voice call"
    aria-label="Start voice call"
    onclick={() => void onClick()}
    {disabled}
  >
    <Mic class="size-4" />
  </button>
{:else}
  <button
    type="button"
    class="hover:bg-surface-hover focus-visible:ring-ring flex min-h-13 w-full items-center gap-2 rounded-sm text-left text-sm outline-none focus-visible:ring-2 disabled:opacity-50"
    aria-label={inCall ? 'End voice call' : 'Start voice call'}
    onclick={() => void onClick()}
    {disabled}
  >
    <MessageCircle class="text-primary size-5 shrink-0" aria-hidden="true" />
    <span class="flex-1 font-medium">Voice call</span>
    <span class="text-primary text-sm font-medium">{inCall ? 'End call' : 'Start call'}</span>
    <ChevronRight class="text-primary size-4 shrink-0" aria-hidden="true" />
  </button>
{/if}
