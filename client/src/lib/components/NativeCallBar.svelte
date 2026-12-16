<script lang="ts">
  import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
  import LoaderCircle from '@lucide/svelte/icons/loader-circle';
  import Mic from '@lucide/svelte/icons/mic';
  import MicOff from '@lucide/svelte/icons/mic-off';
  import PhoneCall from '@lucide/svelte/icons/phone-call';
  import PhoneOff from '@lucide/svelte/icons/phone-off';
  import X from '@lucide/svelte/icons/x';
  import type { NativeVoiceCallStore } from '#lib/stores/native-voice-call.svelte.js';

  let { calls, sessionId }: { calls: NativeVoiceCallStore; sessionId: string | null } = $props();
  const active = $derived(calls.active);
</script>

{#if active}
  {#key active.callId}
    <div role="group" aria-label="Voice call" class="border-status-connected/20 bg-status-connected/10 flex shrink-0 items-center gap-1 border-b px-2 text-sm font-medium">
      <button
        type="button"
        aria-label="Return to call"
        class="text-status-connected hover:bg-status-connected/10 flex min-h-11 flex-1 items-center gap-2 rounded-md px-2"
        onclick={active.show}
      >
        {#if active.phase === 'connecting'}
          <LoaderCircle class="size-4 animate-spin" /> Connecting…
        {:else}
          <PhoneCall class="size-4" /> Return to call
        {/if}
        <ArrowUpRight class="size-4" />
      </button>
      {#if sessionId && active.sessionId === sessionId}
        <button
          type="button"
          class="hover:bg-secondary flex h-11 min-w-11 items-center justify-center gap-1 rounded-md px-2"
          aria-label={active.muted ? 'Unmute microphone' : 'Mute microphone'}
          onclick={active.toggleMute}
        >
          {#if active.muted}
            <MicOff class="size-4" /> Muted
          {:else}
            <Mic class="size-4" />
          {/if}
        </button>
        <button type="button" class="text-destructive hover:bg-destructive/10 flex size-11 items-center justify-center rounded-md" aria-label="End voice call" onclick={active.end}>
          <PhoneOff class="size-5" />
        </button>
      {/if}
    </div>
  {/key}
{/if}
{#if calls.error}
  <div class="border-destructive/20 bg-destructive/10 text-destructive flex shrink-0 items-center gap-2 border-b pr-2 pl-4 text-sm" role="alert">
    <span class="flex-1">{calls.error}</span>
    <button type="button" class="flex size-11 items-center justify-center" aria-label="Dismiss call error" onclick={() => (calls.error = null)}>
      <X class="size-4" />
    </button>
  </div>
{/if}
