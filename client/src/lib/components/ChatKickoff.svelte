<script lang="ts">
  import type { ChatKickoff } from '@pimote/shared';
  import { observeCountdown } from '#lib/countdown.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import Pause from '@lucide/svelte/icons/pause';
  import Play from '@lucide/svelte/icons/play';
  import SkipForward from '@lucide/svelte/icons/skip-forward';
  import CountdownTrack from './CountdownTrack.svelte';

  let { kickoff, conversationId }: { kickoff: ChatKickoff; conversationId: string } = $props();
  const timeId = $props.id();
  const countdown = observeCountdown(() => kickoff);
  let sending = $state(false);
  let failure = $state<string>();
  const heldAtZero = $derived(kickoff.held && countdown.seconds === 0);
  const manualHeld = $derived(kickoff.manualHeld ?? kickoff.held);
  const holdAction = $derived(manualHeld ? 'Resume' : 'Hold');
  const error = $derived(failure ?? kickoff.error);

  async function control(action: 'hold' | 'run') {
    if (sending) return;
    sending = true;
    failure = undefined;
    try {
      const response = await conversationRegistry.sendSurfaceCommand(conversationId, action === 'run' ? { type: 'run_chat_now' } : { type: 'set_chat_hold', held: !manualHeld });
      if (!response.success) failure = response.error ?? 'Could not update kickoff';
    } catch (error) {
      failure = error instanceof Error ? error.message : 'Could not update kickoff';
    } finally {
      sending = false;
    }
  }
</script>

<div class="ml-auto flex max-w-full flex-col items-end gap-2">
  {#if error}<p class="bg-background border-border text-destructive max-w-64 rounded-lg border px-3 py-2 text-xs shadow-lg" role="alert">{error}</p>{/if}
  <div role="group" aria-label="Kickoff controls" class="flex items-center gap-2">
    {#if !heldAtZero}
      <button
        type="button"
        class="bg-secondary text-secondary-foreground hover:bg-accent border-border flex h-11 min-w-11 items-center justify-center gap-1 rounded-lg border px-2 disabled:opacity-50 md:h-7"
        aria-label={holdAction}
        aria-describedby={timeId}
        title={holdAction}
        disabled={sending || !connection.ready}
        onpointerdown={(event) => event.preventDefault()}
        onclick={() => void control('hold')}
      >
        {#if manualHeld}<Play class="size-4 md:size-3" aria-hidden="true" />{:else}<Pause class="size-4 md:size-3" aria-hidden="true" />{/if}
        <span class="text-xs max-[360px]:hidden">{holdAction}</span>
        <span id={timeId} class="text-xs leading-none tabular-nums">{countdown.seconds}s</span>
      </button>
    {/if}
    <button
      type="button"
      class="bg-primary text-primary-foreground hover:bg-primary/80 flex h-11 min-w-11 items-center justify-center gap-1 rounded-lg px-2 disabled:opacity-50 md:h-7"
      aria-label="Run now"
      title="Run now"
      disabled={sending || !connection.ready}
      onpointerdown={(event) => event.preventDefault()}
      onclick={() => void control('run')}
    >
      {#if heldAtZero}<Play class="size-5 md:size-3" aria-hidden="true" />{:else}<SkipForward class="size-5 md:size-3" aria-hidden="true" />{/if}
      <span class="text-xs max-[360px]:hidden">Run now</span>
    </button>
  </div>
</div>

<CountdownTrack fraction={countdown.fraction} held={kickoff.held} />
