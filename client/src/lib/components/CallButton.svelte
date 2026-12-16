<script lang="ts">
  import Mic from '@lucide/svelte/icons/mic';
  import PhoneCall from '@lucide/svelte/icons/phone-call';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import MessageCircle from '@lucide/svelte/icons/message-circle';
  import { tick } from 'svelte';
  import { voiceCallStore } from '#lib/stores/voice-call-store.js';

  interface Props {
    sessionId?: string;
    variant?: 'inline' | 'pane-row';
    /** Dismiss the containing pane before taking the call action. */
    onAction?: () => void;
  }

  let { sessionId, variant = 'inline', onAction }: Props = $props();

  const action = $derived.by(() => {
    const id = sessionId;
    const { browser, native } = voiceCallStore;
    if (!id) return { label: 'Start voice call', text: 'Start call' };
    const active = native?.active;
    if (active?.sessionId === id) return { label: 'Return to call', run: active.show, icon: PhoneCall };
    if (native?.startBlocked) return { label: native.startBlocked };
    if (browser && browser.state.phase !== 'idle') {
      if (browser.state.sessionId !== id) return { label: 'Call in progress' };
      return { label: 'End voice call', text: 'End call', run: () => (browser.state.sessionId === id ? browser.endCall() : undefined) };
    }
    return { label: 'Start voice call', text: 'Start call', run: () => voiceCallStore.startCall(id) };
  });

  async function onClick() {
    const { run } = action;
    if (!run) return;
    if (onAction) {
      onAction();
      await tick();
    }
    try {
      await run();
    } catch (error) {
      console.warn('[voice] Call action failed', error);
    }
  }
</script>

{#if variant === 'inline'}
  {@const Icon = action.icon ?? Mic}
  <button
    type="button"
    class="text-muted-foreground hover:text-foreground hover:bg-accent inline-flex size-8 items-center justify-center rounded-md transition-colors disabled:cursor-not-allowed disabled:opacity-40"
    title={action.label}
    aria-label={action.label}
    onclick={() => void onClick()}
    disabled={!action.run}
  >
    <Icon class="size-4" />
  </button>
{:else}
  <button
    type="button"
    class="hover:bg-surface-hover focus-visible:ring-ring flex min-h-13 w-full items-center gap-2 rounded-sm text-left text-sm outline-none focus-visible:ring-2 disabled:opacity-50"
    aria-label={action.label}
    onclick={() => void onClick()}
    disabled={!action.run}
  >
    <MessageCircle class="text-primary size-5 shrink-0" aria-hidden="true" />
    <span class="flex-1 font-medium">Voice call</span>
    <span class="text-primary text-sm font-medium">{action.text ?? action.label}</span>
    <ChevronRight class="text-primary size-4 shrink-0" aria-hidden="true" />
  </button>
{/if}
