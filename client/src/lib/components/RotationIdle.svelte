<script lang="ts">
  import { formatForDisplay } from '@tanstack/svelte-hotkeys';
  import type { AgentPath } from '@pimote/shared';
  import BackToWorkspaces from './BackToWorkspaces.svelte';
  import PaneToggle from './PaneToggle.svelte';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import Plus from '@lucide/svelte/icons/plus';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { openRotationLauncher } from '#lib/launcher/rotation-launcher.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { sessionRegistry, type TrackedSubagent } from '#lib/stores/session-registry.svelte.js';
  import { rotationView, type Entry } from './rotation-view.js';
  import { agentGrid, isActiveSubagent } from './agent-grid.js';
  import AgentTile from './AgentTile.svelte';
  import AgentTree from './AgentTree.svelte';
  import { openAgentChat } from '#lib/open-agent-chat.js';

  const view = $derived(rotationView());
  const drafts = $derived(view.groups.draft.filter((entry) => entry.row));
  const next = $derived(view.groups.waiting[0] ?? view.groups.done[0] ?? drafts[0]);
  const agents = $derived.by(() => {
    const active: { entry: Entry; nodes: TrackedSubagent[]; activeCount: number }[] = [];
    for (const entry of view.entries.values()) {
      if (entry.row?.park) continue;
      const nodes = sessionRegistry.subagentRoots[entry.id]?.nodes ?? [];
      const activeCount = nodes.filter(isActiveSubagent).length;
      if (entry.row?.phase === 'working' || activeCount) active.push({ entry, nodes, activeCount });
    }
    return active;
  });

  let tree = $state.raw<{ rootSessionId: string; trigger: HTMLButtonElement }>();
  let heading: HTMLHeadingElement;

  function openChat(rootSessionId: string, path: AgentPath) {
    rotation.select(rootSessionId);
    if (path.length) void openAgentChat(rootSessionId, path);
    tree = undefined;
  }

  let width = $state(0);
  let height = $state(0);
  const mobile = $derived(isMobileViewport());
  const count = $derived(agents.length);
  const mobileQueue = $derived(mobile && count > 0);
  const children = $derived(agents.reduce((sum, agent) => sum + agent.activeCount, 0));

  const layout = $derived(
    agentGrid(count, width, height, {
      minWidth: width < 560 ? width : height / count >= 96 ? 224 : 168,
      minHeight: width < 560 ? 150 : 84,
    }),
  );
</script>

{#if !mobile}
  <header class="flex min-h-14 shrink-0 items-center gap-2 border-b px-3 text-sm font-medium"><PaneToggle />Live overview</header>
{:else if !count}
  <header data-session-navigation data-mobile-session-navigation class="pt-[max(env(safe-area-inset-top),0.25rem)] pl-1">
    <BackToWorkspaces />
  </header>
{/if}
<div class:monitor={count > 0} class="rotation-idle min-h-0 flex-1 text-sm">
  <header class="queue" data-session-navigation={mobileQueue || undefined} data-mobile-session-navigation={mobileQueue || undefined}>
    {#if mobileQueue}
      <BackToWorkspaces />
    {:else if !next}
      <CircleCheck class="text-status-connected shrink-0 {count ? 'size-4' : 'mx-auto size-9'}" />
    {/if}
    <div class="min-w-0 md:contents">
      <h1 bind:this={heading} tabindex="-1" class="font-semibold">{next ? 'Your queue' : 'You’re caught up'}</h1>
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
          {#if children}<span class="max-[960px]:hidden">· {children} active {children === 1 ? 'subagent' : 'subagents'}</span>{/if}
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
          <AgentTile {entry} {nodes} onOpenChat={(path) => openChat(entry.id, path)} onOpenTree={(trigger) => (tree = { rootSessionId: entry.id, trigger })} />
        </div>
      {/each}
    </section>
  {/if}
</div>

{#if tree && sessionRegistry.isActiveSession(tree.rootSessionId)}
  {@const { rootSessionId, trigger } = tree}
  <Dialog.Root open onOpenChange={(open) => !open && (tree = undefined)}>
    <Dialog.Content
      class="flex max-w-none flex-col gap-0 overflow-hidden p-0 max-md:h-dvh max-md:max-h-none max-md:rounded-none max-md:pt-[env(safe-area-inset-top)] max-md:pb-[env(safe-area-inset-bottom)] sm:max-w-none md:max-w-[400px]"
      showCloseButton={!mobile}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        if (!sessionRegistry.viewedSessionId) (trigger.isConnected ? trigger : heading)?.focus({ preventScroll: true });
      }}
    >
      <div class="flex min-h-14 shrink-0 items-center gap-2 border-b px-3">
        <Dialog.Close aria-label="Back to Live overview" class="text-muted-foreground hover:bg-muted grid size-11 place-items-center rounded-md md:size-8">
          <ArrowLeft class="size-4" />
        </Dialog.Close>
        <Dialog.Title>All subagents</Dialog.Title>
      </div>
      <AgentTree {rootSessionId} onOpenChat={(path) => openChat(rootSessionId, path)} />
    </Dialog.Content>
  </Dialog.Root>
{/if}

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
