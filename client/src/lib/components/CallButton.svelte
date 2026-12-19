<script lang="ts">
  import Mic from '@lucide/svelte/icons/mic';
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

  const label = $derived(inCall ? 'End voice call' : 'Start voice call');

  let disabled = $derived.by(() => {
    if (!sessionId) return true;
    const s = voiceCallStore.state;
    if (s.phase === 'idle') return false;
    // Allow ending a call bound to this session; disallow when another
    // session owns the call.
    return s.phase === 'ending' || s.sessionId !== sessionId;
  });

  async function onClick() {
    const id = sessionId;
    if (!id || disabled) return;
    const endCall = inCall;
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
    title={label}
    aria-label={label}
    onclick={() => void onClick()}
    {disabled}
  >
    <Mic class={inCall ? 'text-destructive size-4' : 'size-4'} />
  </button>
{:else}
  <button type="button" aria-label={label} onclick={() => void onClick()} {disabled}>
    <Mic class="text-muted-foreground size-[15px] shrink-0" aria-hidden="true" />
    {label}
  </button>
{/if}
