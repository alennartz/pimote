<script lang="ts">
  import { formatForDisplay } from '@tanstack/svelte-hotkeys';
  import { onMount, untrack } from 'svelte';
  import type { AgentPath } from '@pimote/shared';
  import BackToWorkspaces from './BackToWorkspaces.svelte';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import Plus from '@lucide/svelte/icons/plus';
  import { Button } from '#lib/components/ui/button/index.js';
  import { openRotationLauncher } from '#lib/launcher/rotation-launcher.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { conversationRegistry, type TrackedSubagent } from '#lib/stores/conversation-registry.svelte.js';
  import { groupStatus, openQueueEntry, queuePhases, rotationView, type Entry } from './rotation-view.js';
  import { agentGrid, isActiveSubagent } from './agent-grid.js';
  import { LiveVisits, type Visit } from './live-visits.svelte.js';
  import RoamingGuests from './RoamingGuests.svelte';
  import AgentTile from './AgentTile.svelte';
  import { openAgentChat } from '#lib/open-agent-chat.js';

  const playback = new LiveVisits();
  onMount(() => playback.listen(() => view.entries));
  $effect(() => {
    const entries = view.entries;
    untrack(() => playback.retain(entries));
  });
  const visits = $derived(playback.byHost(rotation.snapshot.guestRuns));
  const view = $derived(rotationView());
  const queue = $derived(queuePhases.map((phase) => ({ label: groupStatus[phase].title, entries: view.groups[phase].filter((entry) => entry.row) })));
  const next = $derived(queue.find(({ entries }) => entries.length)?.entries[0]);
  const agents = $derived.by(() => {
    const active: { entry: Entry; nodes: TrackedSubagent[]; activeCount: number; guests: Visit[] }[] = [];
    for (const entry of view.entries.values()) {
      if (entry.row?.park || entry.archived) continue;
      const guests = visits.get(entry.id) ?? [];
      const nodes = conversationRegistry.subagentRoots[entry.id]?.nodes ?? [];
      const activeCount = nodes.filter(isActiveSubagent).length;
      if (entry.row?.phase === 'active' || activeCount || guests.length) active.push({ entry, nodes, activeCount, guests });
    }
    return active;
  });

  function openChat(rootConversationId: string, path: AgentPath) {
    rotation.select(rootConversationId);
    if (path.length) void openAgentChat(rootConversationId, path);
  }

  let width = $state(0);
  let height = $state(0);
  const mobile = $derived(isMobileViewport());
  const activeItems = $derived(rotation.snapshot.workItems?.filter((item) => item.state === 'active' && !item.park) ?? []);
  const count = $derived(agents.length + activeItems.length);
  const visiting = $derived(agents.some((agent) => agent.guests.length));
  const mobileQueue = $derived(mobile && count > 0);
  const children = $derived(agents.reduce((sum, agent) => sum + agent.activeCount, 0));

  const layout = $derived(
    agentGrid(count, width, height, {
      minWidth: width < 560 ? width : visiting ? 280 : height / count >= 96 ? 224 : 168,
      minHeight: visiting ? 242 : width < 560 ? 150 : 84,
    }),
  );
</script>

{#if mobile && !count}
  <header data-conversation-navigation data-mobile-conversation-navigation class="pt-[max(env(safe-area-inset-top),0.25rem)] pl-1">
    <BackToWorkspaces />
  </header>
{/if}
<div class:monitor={count > 0} class="rotation-idle min-h-0 flex-1 text-sm">
  <header class="queue" data-conversation-navigation={mobileQueue || undefined} data-mobile-conversation-navigation={mobileQueue || undefined}>
    {#if mobileQueue}
      <BackToWorkspaces />
    {:else if !next}
      <CircleCheck class="text-status-connected shrink-0 {count ? 'size-4' : 'mx-auto size-9'}" />
    {/if}
    <div class="min-w-0 md:contents">
      <h1 class="font-semibold">{next ? 'Your queue' : 'You’re caught up'}</h1>
      {#if !count && next}
        <dl class="mx-auto my-5 grid max-w-xs grid-cols-3">
          {#each queue as { label, entries } (label)}
            <div class="flex flex-col-reverse gap-1">
              <dt class="text-muted-foreground text-xs">{label}</dt>
              <dd class="text-2xl font-semibold tabular-nums">{entries.length}</dd>
            </div>
          {/each}
        </dl>
      {:else}
        <p class="text-muted-foreground">
          {count}
          {activeItems.length ? (count === 1 ? 'work item' : 'work items') : count === 1 ? 'conversation' : 'conversations'}
          {#if children}<span class="max-[960px]:hidden">· {children} active {children === 1 ? 'subagent' : 'subagents'}</span>{/if}
        </p>
      {/if}
    </div>
    {#if !mobileQueue}
      {#if next}
        <Button class="h-11" variant={count ? 'ghost' : 'default'} onclick={() => openQueueEntry(next)}>Open next</Button>
      {:else if mobile}
        <Button class="h-11" variant={count ? 'ghost' : 'default'} onclick={openRotationLauncher}><Plus /> New…</Button>
      {:else}
        <button type="button" class="shortcut text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 rounded-md py-2 text-xs" onclick={openRotationLauncher}>
          <kbd class="bg-muted border-border rounded border px-1.5 py-0.5 font-mono">{formatForDisplay('Mod+K')}</kbd> to start something new
        </button>
      {/if}
    {/if}
  </header>
  <section class="agents relative" hidden={!count} aria-label="Active work" bind:clientWidth={width} bind:clientHeight={height} style:grid-template={layout.tracks}>
    {#each agents as { entry, nodes, guests }, i (entry.id)}
      <div class="tile" style:grid-column={`span ${layout.spans[i]}`}>
        <AgentTile {entry} {nodes} {guests} onOpenChat={(path) => openChat(entry.id, path)} />
      </div>
    {/each}
    {#each activeItems as item, i (item.id)}
      <div class="tile" style:grid-column={`span ${layout.spans[agents.length + i]}`}>
        <button
          type="button"
          class="bg-card hover:bg-accent flex size-full flex-col gap-1 overflow-hidden rounded-xl border p-4 text-left"
          aria-label={`Open ${item.title}`}
          onclick={() => rotation.openWork(item.id)}
        >
          <strong class="line-clamp-2 wrap-anywhere">{item.title}</strong>
          <span class="text-muted-foreground text-xs">{item.source} · Active</span>
          {#if item.description}<span class="line-clamp-4 wrap-anywhere">{item.description}</span>{/if}
        </button>
      </div>
    {/each}
    <RoamingGuests {playback} tiles={agents} />
  </section>
</div>

<style>
  .rotation-idle {
    overflow-y: auto;
    text-align: center;
  }
  .rotation-idle:not(.monitor) {
    width: min(100%, 468px);
    margin: auto;
    padding: 20px 14px;
    flex: 0 1 auto;
  }
  .rotation-idle:not(.monitor) h1 {
    margin: 12px 0 4px;
    font-size: 20px;
    line-height: 28px;
  }
  .rotation-idle:not(.monitor) p {
    margin-bottom: 16px;
  }
  .monitor {
    display: flex;
    flex-direction: column;
    text-align: left;
  }
  .monitor .queue {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 48px;
    padding: 0 16px;
    border-bottom: 1px solid var(--border);
  }
  .monitor p {
    font-size: 12px;
    white-space: nowrap;
  }
  @media (width >= 768px) {
    .monitor .queue :global(button:not(.shortcut)) {
      margin-left: auto;
    }
  }
  .monitor .shortcut {
    margin-left: 12px;
  }
  .agents:not([hidden]) {
    display: grid;
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    background: color-mix(in oklab, var(--surface-sunken) 55%, var(--background));
    border: 6px solid transparent;
    scrollbar-width: thin;
  }
  .tile {
    padding: 5px;
  }
  @media (width < 768px) {
    .monitor .queue {
      padding: max(env(safe-area-inset-top), 0.25rem) 6px 0 4px;
      gap: 4px;
      flex-shrink: 0;
    }
    .monitor h1 {
      line-height: 18px;
    }
    .agents {
      border-width: 4px;
    }
    .tile {
      padding: 3px;
    }
  }
</style>
