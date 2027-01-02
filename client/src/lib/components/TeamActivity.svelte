<script lang="ts">
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import AgentTile from './AgentTile.svelte';
  import { rotationView } from './rotation-view.js';

  let { conversationId }: { conversationId: string } = $props();
  const runs = $derived(rotation.snapshot.guestRuns?.filter((run) => run.conversationId === conversationId) ?? []);
  const names = new Intl.ListFormat('en', { type: 'conjunction' });
  const status = $derived.by(() => {
    const parts = [];
    for (const queued of [false, true]) {
      const group = runs.filter((run) => !!run.queued === queued).map((run) => run.name);
      if (!group.length) continue;
      const who = group.length > 2 ? `${group[0]} and ${group.length - 1} others` : names.format(group);
      parts.push(`${who} ${group.length === 1 ? 'is' : 'are'} ${queued ? 'queued' : 'working'}…`);
    }
    return parts.join(' ');
  });

  let width = $state(0);
  let height = $state(0);
  let leftHeight = $state(0);
  let leftWidth = $state(0);
  const fitsRight = $derived(width >= 176 && height >= 136);
  const fitsLeft = $derived(leftWidth >= 176 && leftHeight >= 136);
  const entry = $derived(runs.length && !isMobileViewport() && (fitsRight || fitsLeft) ? rotationView().entries.get(conversationId) : undefined);
  const leftCapacity = $derived(fitsLeft ? Math.floor((leftHeight + 10) / 146) : 0);
  const left = $derived(fitsRight ? runs.filter((_, i) => i % 2 === 1 && i < leftCapacity * 2) : runs);
  const right = $derived(runs.filter((run) => !left.includes(run)));
</script>

<div
  role="status"
  class={entry || !runs.length ? 'sr-only' : 'text-muted-foreground mx-auto flex w-(--conversation-column) shrink-0 items-center gap-2.5 py-1.5 text-[13px] max-md:pr-12'}
>
  {#if runs.length}
    <span class="bg-status-streaming size-2 shrink-0 rounded-full motion-safe:animate-pulse"></span>
    <span class="line-clamp-2 wrap-anywhere">{status}</span>
  {/if}
</div>

{#snippet cards(items: typeof runs)}
  {#if entry}
    {#each items as teamRun (teamRun.agentId)}
      <AgentTile
        {entry}
        {teamRun}
        nodes={[]}
        onOpenChat={() => {
          if (teamRun.requestId) conversationRegistry.showTranscriptEntry(conversationId, teamRun.requestId);
        }}
      />
    {/each}
  {/if}
{/snippet}

{#if !isMobileViewport() && runs.length}
  <div class="rail right" bind:clientWidth={width} bind:clientHeight={height}>{@render cards(right)}</div>
  <div class="rail left" bind:clientHeight={leftHeight} bind:clientWidth={leftWidth}>{@render cards(left)}</div>
{/if}

<style>
  .rail {
    position: absolute;
    top: 14px;
    bottom: 14px;
    --gutter: calc((100% - var(--conversation-column)) / 2);
    width: clamp(0px, var(--gutter) - 34px, 380px);
    display: grid;
    grid-auto-rows: minmax(136px, 210px);
    grid-template-columns: minmax(0, 1fr);
    align-content: start;
    gap: 10px;
    overflow-y: auto;
    scrollbar-width: thin;
  }
  .rail:empty {
    pointer-events: none;
  }
  .right {
    left: calc(100% - var(--gutter) + 16px);
  }
  .left {
    right: calc(100% - var(--gutter) + 20px);
    width: clamp(0px, max(var(--gutter), var(--beside-queue-space, 0px)) - 34px, 380px);
    bottom: calc(24px + var(--beside-queue-height, 0px));
  }
</style>
