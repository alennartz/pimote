<script lang="ts">
  import type { ChatKickoff } from '@pimote/shared';
  import { observeCountdown } from '$lib/countdown.svelte.js';
  import { connection } from '$lib/stores/connection.svelte.js';
  import { sessionRegistry } from '$lib/stores/session-registry.svelte.js';
  import Pause from '@lucide/svelte/icons/pause';
  import Play from '@lucide/svelte/icons/play';
  import SkipForward from '@lucide/svelte/icons/skip-forward';

  let { kickoff, sessionId }: { kickoff: ChatKickoff; sessionId: string } = $props();
  const timeId = $props.id();
  const countdown = observeCountdown(() => kickoff);
  let sending = $state(false);
  let failure = $state<string>();
  const heldAtZero = $derived(kickoff.held && countdown.seconds === 0);
  const holdAction = $derived(kickoff.held ? 'Resume' : 'Hold');
  const error = $derived(failure ?? kickoff.error);

  async function control(action: 'hold' | 'run') {
    if (sending) return;
    sending = true;
    failure = undefined;
    try {
      const response = await sessionRegistry.sendSurfaceCommand(sessionId, action === 'run' ? { type: 'run_chat_now' } : { type: 'set_chat_hold', held: !kickoff.held });
      if (!response.success) failure = response.error ?? 'Could not update kickoff';
    } catch (error) {
      failure = error instanceof Error ? error.message : 'Could not update kickoff';
    } finally {
      sending = false;
    }
  }
</script>

<div class="bg-muted h-[2px] w-full shrink-0 overflow-hidden" aria-hidden="true">
  <div
    class="bg-primary h-full w-full origin-left transition-transform duration-[80ms] ease-linear motion-reduce:transition-none"
    style:transform={`scaleX(${countdown.fraction})`}
  ></div>
</div>

<div class="absolute right-3 bottom-3 z-10 flex max-w-[calc(100%-4rem)] flex-col items-end gap-2">
  {#if error}<p class="bg-background border-border text-destructive max-w-64 rounded-lg border px-3 py-2 text-xs shadow-lg" role="alert">{error}</p>{/if}
  <div role="group" aria-label="Kickoff controls" class="flex flex-col items-end gap-2 md:flex-row">
    {#if !heldAtZero}
      <button
        type="button"
        class="bg-secondary text-secondary-foreground hover:bg-accent border-border flex h-12 min-w-12 flex-col items-center justify-center gap-0.5 rounded-full border px-2 shadow-lg disabled:opacity-50 md:h-9 md:flex-row md:gap-1.5 md:rounded-lg md:px-3"
        aria-label={holdAction}
        aria-describedby={timeId}
        title={holdAction}
        disabled={sending || !connection.ready}
        onpointerdown={(event) => event.preventDefault()}
        onclick={() => void control('hold')}
      >
        {#if kickoff.held}<Play class="size-4" aria-hidden="true" />{:else}<Pause class="size-4" aria-hidden="true" />{/if}
        <span class="hidden text-sm md:inline">{holdAction}</span>
        <span id={timeId} class="text-xs leading-none tabular-nums">{countdown.seconds}s</span>
      </button>
    {/if}
    <button
      type="button"
      class="bg-primary text-primary-foreground hover:bg-primary/80 flex h-11 min-w-11 items-center justify-center gap-1.5 rounded-full px-2 shadow-lg disabled:opacity-50 md:h-9 md:rounded-lg md:px-3"
      aria-label="Run now"
      title="Run now"
      disabled={sending || !connection.ready}
      onpointerdown={(event) => event.preventDefault()}
      onclick={() => void control('run')}
    >
      {#if heldAtZero}<Play class="size-5 md:size-4" aria-hidden="true" />{:else}<SkipForward class="size-5 md:size-4" aria-hidden="true" />{/if}
      <span class="hidden text-sm md:inline">Run now</span>
    </button>
  </div>
</div>
