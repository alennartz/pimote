<script lang="ts" module>
  import type Settings from '@lucide/svelte/icons/settings';

  export interface Pane {
    key: string;
    label: string;
    subtitle: string;
    icon: typeof Settings;
    dirty?: boolean;
    select: () => void;
  }
  export interface PaneGroup {
    label: string;
    panes: Pane[];
    secondary?: boolean;
  }
</script>

<script lang="ts">
  import { Tabs } from 'bits-ui';
  import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Check from '@lucide/svelte/icons/check';
  import * as Menu from '#lib/components/ui/dropdown-menu/index.js';

  let { mobile, groups, current }: { mobile: boolean; groups: PaneGroup[]; current?: Pane } = $props();
  let expanded = $state(false);
  const extraActive = $derived(groups.some((group) => group.secondary && group.panes.some((pane) => pane.key === current?.key)));
  $effect(() => {
    if (extraActive) expanded = true;
  });
</script>

{#snippet marker()}
  <span class="bg-status-reconnecting size-1.5 shrink-0 rounded-full"><span class="sr-only">Unsaved changes</span></span>
{/snippet}

{#snippet entry(pane: Pane)}
  <pane.icon class="size-4 shrink-0" />
  <span class="min-w-0 truncate">{pane.label}</span>
  {#if pane.dirty}{@render marker()}{/if}
{/snippet}

{#if mobile}
  <Menu.Root>
    <Menu.Trigger
      type="button"
      class="hover:bg-surface-hover flex min-h-11 min-w-0 items-center justify-center gap-2 rounded-lg px-2 text-base font-semibold"
      aria-label={`Settings pane: ${current?.label ?? 'Settings'}${current?.dirty ? ', unsaved changes' : ''}`}
    >
      {#if current}{@render entry(current)}{:else}Settings{/if}
      <ChevronDown class="text-muted-foreground size-4 shrink-0" />
    </Menu.Trigger>
    <Menu.Content align="center" class="max-h-[min(74dvh,var(--bits-dropdown-menu-content-available-height))] w-[min(20rem,92vw)] overscroll-contain">
      {#each groups as group (group.label)}
        {#if group.panes.length}
          <Menu.Label>{group.label}</Menu.Label>
          {#each group.panes as pane (pane.key)}
            <Menu.Item onclick={pane.select} aria-current={current?.key === pane.key ? 'page' : undefined} class="gap-3">
              {@render entry(pane)}
              {#if current?.key === pane.key}<Check class="text-primary ml-auto size-4" />{/if}
            </Menu.Item>
          {/each}
        {/if}
      {/each}
    </Menu.Content>
  </Menu.Root>
{:else}
  <aside>
    <div class="heading"><SlidersHorizontal class="size-[1.125rem]" />Settings</div>
    <Tabs.Root
      orientation="vertical"
      activationMode="manual"
      value={current?.key ?? ''}
      onValueChange={(value) =>
        groups
          .flatMap((group) => group.panes)
          .find((pane) => pane.key === value)
          ?.select()}
    >
      <Tabs.List class="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1" aria-label="Settings files">
        {#each groups as group (group.label)}
          {#if group.panes.length}
            {#if group.secondary}
              <button type="button" class="group-title hover:text-foreground" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>
                {group.label} <span class="text-xs font-normal tabular-nums">{group.panes.length}</span>
                {#if group.panes.some((pane) => pane.dirty) && !expanded}{@render marker()}{/if}
                <ChevronRight class="ml-auto size-3.5 {expanded ? 'rotate-90' : ''}" />
              </button>
            {:else}
              <span class="group-title">{group.label}</span>
            {/if}
            {#if !group.secondary || expanded}
              {#each group.panes as pane (pane.key)}
                <Tabs.Trigger type="button" value={pane.key} title={pane.subtitle} class="pane" data-extra={group.secondary || undefined}>
                  {@render entry(pane)}
                </Tabs.Trigger>
              {/each}
            {/if}
          {/if}
        {/each}
      </Tabs.List>
    </Tabs.Root>
  </aside>
{/if}

<style>
  aside {
    flex: none;
    width: clamp(12rem, 21vw, 14rem);
    padding: 0 14px 24px;
    border-right: 1px solid var(--border);
    background: var(--settings-well);
    overflow-y: auto;
    scrollbar-width: thin;
  }
  .heading {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 24px 11px 12px;
    font-weight: 630;
    font-size: 1.125rem;
    letter-spacing: -0.03em;
  }
  .group-title {
    display: flex;
    align-items: center;
    gap: 7px;
    margin-top: 14px;
    padding: 6px 11px;
    color: var(--muted-foreground);
    font-size: 0.675rem;
    line-height: 1rem;
    font-weight: 620;
    letter-spacing: 0.065em;
    text-transform: uppercase;
  }
  button.group-title {
    cursor: pointer;
  }
  aside :global(.pane) {
    display: flex;
    align-items: center;
    min-width: 0;
    gap: 10px;
    padding: 10px 12px;
    border-radius: 9px;
    color: color-mix(in oklab, var(--foreground) 82%, var(--background));
    font-weight: 480;
    text-align: left;
    cursor: pointer;
    transition: background 130ms;
  }
  aside :global(.pane[data-extra]) {
    font-size: 0.8125rem;
  }
  aside :global(.pane svg) {
    color: var(--settings-quiet);
  }
  aside :global(.pane:hover) {
    background: var(--surface-hover);
  }
  aside :global(.pane[data-state='active']) {
    color: var(--foreground);
    font-weight: 600;
    background: color-mix(in oklab, var(--primary) 10%, var(--card));
    box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--primary) 16%, transparent);
  }
  aside :global(.pane[data-state='active'] svg) {
    color: var(--primary);
  }
</style>
