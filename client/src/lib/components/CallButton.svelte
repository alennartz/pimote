<script lang="ts">
  import Mic from '@lucide/svelte/icons/mic';
  import { tick } from 'svelte';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { voiceCallStore } from '#lib/stores/voice-call-store.js';

  interface Props {
    conversationId?: string;
    variant?: 'inline' | 'pane-row';
    /** Dismiss the containing pane before taking the call action. */
    onAction?: () => void;
  }

  let { conversationId, variant = 'inline', onAction }: Props = $props();

  const local = $derived(conversationId && !conversationId.startsWith('pending-') && (!conversationId.includes('~') || conversationId.startsWith(`${connection.serverId}~`)));

  let inCall = $derived.by(() => {
    if (!conversationId) return false;
    const state = voiceCallStore.state;
    return state.phase !== 'idle' && state.conversationId === conversationId;
  });

  const action = $derived.by(() => {
    const id = conversationId;
    if (!id) return { label: 'Start voice call' };

    const state = voiceCallStore.state;
    if (state.phase === 'idle') {
      return { label: 'Start voice call', run: () => voiceCallStore.startCall(id) };
    }
    if (state.conversationId !== id) return { label: 'Call in progress' };
    if (state.phase === 'ending') return { label: 'End voice call' };

    return {
      label: 'End voice call',
      run: () => {
        const current = voiceCallStore.state;
        return current.phase !== 'idle' && current.phase !== 'ending' && current.conversationId === id ? voiceCallStore.endCall() : undefined;
      },
    };
  });

  async function onClick() {
    const { run } = action;
    if (!run) return;
    if (onAction) {
      onAction();
      // Android needs the original click to launch the call activity.
      if (!voiceCallStore.phoneCall) await tick();
    }
    try {
      await run();
    } catch (error) {
      console.warn('[voice] Call action failed', error);
    }
  }
</script>

{#if local && variant === 'inline'}
  <button
    type="button"
    class="text-muted-foreground hover:text-foreground hover:bg-accent inline-flex size-8 items-center justify-center rounded-md transition-colors disabled:cursor-not-allowed disabled:opacity-40"
    title={action.label}
    aria-label={action.label}
    onclick={() => void onClick()}
    disabled={!action.run}
  >
    <Mic class={inCall ? 'text-destructive size-4' : 'size-4'} />
  </button>
{:else if local}
  <button type="button" aria-label={action.label} onclick={() => void onClick()} disabled={!action.run}>
    <Mic class="text-muted-foreground size-[15px] shrink-0" aria-hidden="true" />
    {action.label}
  </button>
{/if}
