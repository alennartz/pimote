<script lang="ts">
  import type { ChatKickoff } from '@pimote/shared';
  import { observeCountdown } from '#lib/countdown.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import Pause from '@lucide/svelte/icons/pause';
  import Play from '@lucide/svelte/icons/play';
  import SkipForward from '@lucide/svelte/icons/skip-forward';
  import CountdownTrack from './CountdownTrack.svelte';

  let { kickoff, sessionId }: { kickoff: ChatKickoff; sessionId: string } = $props();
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
      const response = await sessionRegistry.sendSurfaceCommand(sessionId, action === 'run' ? { type: 'run_chat_now' } : { type: 'set_chat_hold', held: !manualHeld });
      if (!response.success) failure = response.error ?? 'Could not update kickoff';
    } catch (error) {
      failure = error instanceof Error ? error.message : 'Could not update kickoff';
    } finally {
      sending = false;
    }
  }
</script>

<div class="flex flex-col items-end gap-2 max-md:absolute max-md:right-3 max-md:bottom-3 max-md:z-10 max-md:max-w-[calc(100%-4rem)] md:ml-auto">
  {#if error}<p class="bg-background border-border text-destructive max-w-64 rounded-lg border px-3 py-2 text-xs shadow-lg" role="alert">{error}</p>{/if}
  <div role="group" aria-label="Kickoff controls" class="flex flex-col items-end gap-2 md:flex-row">
    {#if !heldAtZero}
      <button
        type="button"
        class="bg-secondary text-secondary-foreground hover:bg-accent border-border flex h-12 min-w-12 flex-col items-center justify-center gap-0.5 rounded-full border px-2 disabled:opacity-50 max-md:shadow-lg md:h-7 md:flex-row md:gap-1 md:rounded-lg"
        aria-label={holdAction}
        aria-describedby={timeId}
        title={holdAction}
        disabled={sending || !connection.ready}
        onpointerdown={(event) => event.preventDefault()}
        onclick={() => void control('hold')}
      >
        {#if manualHeld}<Play class="size-4 md:size-3" aria-hidden="true" />{:else}<Pause class="size-4 md:size-3" aria-hidden="true" />{/if}
        <span class="hidden text-xs md:inline">{holdAction}</span>
        <span id={timeId} class="text-xs leading-none tabular-nums">{countdown.seconds}s</span>
      </button>
    {/if}
    <button
      type="button"
      class="bg-primary text-primary-foreground hover:bg-primary/80 flex h-11 min-w-11 items-center justify-center gap-1.5 rounded-full px-2 disabled:opacity-50 max-md:shadow-lg md:h-7 md:gap-1 md:rounded-lg"
      aria-label="Run now"
      title="Run now"
      disabled={sending || !connection.ready}
      onpointerdown={(event) => event.preventDefault()}
      onclick={() => void control('run')}
    >
      {#if heldAtZero}<Play class="size-5 md:size-3" aria-hidden="true" />{:else}<SkipForward class="size-5 md:size-3" aria-hidden="true" />{/if}
      <span class="hidden text-xs md:inline">Run now</span>
    </button>
  </div>
</div>

<CountdownTrack fraction={countdown.fraction} held={kickoff.held} />
