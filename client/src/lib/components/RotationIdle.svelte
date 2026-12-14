<script lang="ts">
  import { formatForDisplay } from '@tanstack/svelte-hotkeys';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import Plus from '@lucide/svelte/icons/plus';
  import { Button } from '#lib/components/ui/button/index.js';
  import { openRotationLauncher } from '#lib/launcher/rotation-launcher.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import type { SubagentNodeSnapshot } from '@pimote/shared';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { rotationView, type Entry, type Panel } from './rotation-view.js';
  import RotationGroups from './RotationGroups.svelte';
  import RotationPanel from './RotationPanel.svelte';
  import WorkingSession from './WorkingSession.svelte';

  let panel = $state<Panel | null>(null);
  const view = $derived(rotationView());
  const drafts = $derived(view.groups.draft.filter((entry) => entry.row));
  const next = $derived(view.groups.waiting[0] ?? view.groups.done[0] ?? drafts[0]);
  const agents = $derived.by(() => {
    const active: { entry: Entry; nodes: SubagentNodeSnapshot[] }[] = [];
    for (const entry of view.entries.values()) {
      if (entry.row?.park) continue;
      const nodes = (sessionRegistry.subagentRoots[entry.id]?.nodes ?? []).filter((node) => node.state === 'running' || node.state === 'waiting');
      if (entry.row?.phase === 'working' || nodes.length) active.push({ entry, nodes });
    }
    return active;
  });

  let width = $state(0);
  let height = $state(0);
  const mobile = $derived(isMobileViewport());
  const count = $derived(agents.length);
  const mobileQueue = $derived(mobile && count > 0);
  const children = $derived(agents.reduce((sum, agent) => sum + agent.nodes.length, 0));

  // Aim for landscape tiles. Give busier rows proportionally more height so
  // every agent gets the same area, even when the last row has fewer tiles.
  const layout = $derived.by(() => {
    if (width < 560) {
      return { tracks: `repeat(${count}, minmax(150px, 1fr)) / minmax(0, 1fr)`, spans: agents.map(() => 1) };
    }
    const minWidth = height / count >= 96 ? 224 : 168;
    const minRows = Math.ceil(count / Math.max(1, Math.floor(width / minWidth)));
    const idealRows = count === 2 && width >= height ? 1 : Math.round(Math.sqrt((1.4 * count * height) / Math.max(width, 1)));
    const rows = Math.max(1, minRows, Math.min(count, idealRows, Math.floor(height / 84)));
    const short = Math.floor(count / rows);
    const long = Math.ceil(count / rows);
    const sizes = Array.from({ length: rows }, (_, i) => (i < count % rows ? long : short));
    // A common column grid keeps tiles keyed (and focused) across resizes.
    const columns = short === long ? long : short * long;
    return {
      tracks: `${sizes.map((n) => `minmax(84px, ${n}fr)`).join(' ')} / repeat(${columns}, minmax(0, 1fr))`,
      spans: sizes.flatMap((size) => Array<number>(size).fill(columns / size)),
    };
  });
</script>

{#snippet backButton()}
  <button
    type="button"
    class="back text-muted-foreground hover:text-foreground grid size-11 shrink-0 place-items-center"
    aria-label="Back to dashboard"
    onclick={() => sessionRegistry.goHome()}
  >
    <ArrowLeft class="size-5" />
  </button>
{/snippet}

{#if mobile && !count}
  <header data-session-navigation data-mobile-session-navigation class="pt-[max(env(safe-area-inset-top),0.25rem)] pl-1">
    {@render backButton()}
  </header>
{/if}
<div class:monitor={count > 0} class="rotation-idle min-h-0 flex-1 text-sm">
  <header class="queue" data-session-navigation={mobileQueue || undefined} data-mobile-session-navigation={mobileQueue || undefined}>
    {#if mobileQueue}
      {@render backButton()}
    {:else if !next}
      <CircleCheck class="text-status-connected shrink-0 {count ? 'size-4' : 'mx-auto size-9'}" />
    {/if}
    <div class="min-w-0 md:contents">
      <h1 class="font-semibold">{next ? 'Your queue' : 'You’re caught up'}</h1>
      {#if !count && next}
        <dl class="mx-auto my-5 grid max-w-xs grid-cols-3">
          {#each [['Waiting', view.groups.waiting.length], ['Done', view.groups.done.length], ['Drafts', drafts.length]] as [label, total] (label)}
            <div class="flex flex-col-reverse gap-1">
              <dt class="text-muted-foreground text-xs">{label}</dt>
              <dd class="text-2xl font-semibold tabular-nums">{total}</dd>
            </div>
          {/each}
        </dl>
      {:else}
        <p class="text-muted-foreground">
          {count}
          {count === 1 ? 'session' : 'sessions'}
          {#if children}<span class="max-[960px]:hidden">· {children} {children === 1 ? 'subagent' : 'subagents'}</span>{/if}
        </p>
      {/if}
    </div>
    {#if !mobileQueue}
      {#if next}
        <Button class="h-11" variant={count ? 'ghost' : 'default'} onclick={() => rotation.select(next.id)}>Open next</Button>
      {:else if mobile}
        <Button class="h-11" variant={count ? 'ghost' : 'default'} onclick={openRotationLauncher}><Plus /> New…</Button>
      {:else}
        <button type="button" class="shortcut text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 rounded-md py-2 text-xs" onclick={openRotationLauncher}>
          <kbd class="bg-muted border-border rounded border px-1.5 py-0.5 font-mono">{formatForDisplay('Mod+K')}</kbd> to start something new
        </button>
      {/if}
    {/if}
  </header>
  {#if count}
    <section class="agents" aria-label="Working agents" bind:clientWidth={width} bind:clientHeight={height} style:grid-template={layout.tracks}>
      {#each agents as { entry, nodes }, i (entry.id)}
        <div class="tile" style:grid-column={`span ${layout.spans[i]}`}>
          <WorkingSession {entry} {nodes} />
        </div>
      {/each}
    </section>
  {/if}
  {#if view.groups.parked.length}
    <div class="parked border-border border-t text-left">
      <RotationGroups {view} groups={['parked']} surface="bg-background" menu={(entry, anchor) => (panel = { kind: 'actions', id: entry.id, anchor })} />
    </div>
  {/if}
</div>
<RotationPanel {view} bind:panel />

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
  .parked {
    margin-top: 20px;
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
  .agents {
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
  .monitor .parked {
    margin: 0;
    padding: 0 8px 8px;
    max-height: 24%;
    overflow-y: auto;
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
