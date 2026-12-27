<script lang="ts">
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import { openUsersLabel } from '#lib/home/open-users.js';
  import type { WorkspaceInfo } from '@pimote/shared';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import NewSessionButton from '#lib/home/NewSessionButton.svelte';
  import Star from '@lucide/svelte/icons/star';
  import X from '@lucide/svelte/icons/x';
  import ActionMenu, { type ActionItem } from '#lib/home/ActionMenu.svelte';
  import WorkspaceNatureIcon, { workspaceIconKind } from './WorkspaceNatureIcon.svelte';
  import { rotationGesture } from './rotation-gesture.js';

  let {
    workspace,
    expanded,
    searching,
    control,
    count,
    contextOnly,
    toggle,
    startSession,
    removeTag,
    items,
    menuVisible = $bindable(false),
  }: {
    workspace: WorkspaceInfo;
    expanded: boolean;
    searching: boolean;
    control: HTMLButtonAttributes;
    count: number;
    contextOnly: boolean;
    toggle: () => void;
    startSession: () => void;
    removeTag: (tag: string) => void;
    items: ActionItem[];
    menuVisible?: boolean;
  } = $props();
  const name = $derived(workspace.persona?.name ?? workspace.name);
  const iconKind = $derived(workspaceIconKind(workspace));
  const showOpen = $derived(!contextOnly && !searching && workspace.openSessionCount);
  const openUsers = $derived(openUsersLabel(workspace.openUsers));
  let rowActions: ActionMenu;
  const hasChips = $derived(workspace.archived || workspace.hub?.representation === 'worktree' || workspace.tags.length);
</script>

<div class="group flex items-center" {@attach rotationGesture('row', (anchor) => rowActions.open(anchor))}>
  <!-- The disclosure button is also the keyboard equivalent for the surrounding chips. -->
  <div
    role="presentation"
    onclick={toggle}
    class="hover:bg-accent/60 flex min-h-9 min-w-0 flex-1 cursor-pointer items-center rounded-lg px-1 py-1.5 text-left select-none max-md:min-h-11"
  >
    <div class="min-w-0 flex-1">
      <button
        {...control}
        type="button"
        class="flex w-full min-w-0 cursor-pointer items-center gap-1.5 text-left text-sm max-md:text-[15px]"
        title={workspace.missing ? 'Open — its source will create this workspace' : workspace.path}
        aria-expanded={workspace.missing ? undefined : expanded}
        data-home-result={contextOnly ? undefined : true}
      >
        <ChevronRight class="text-muted-foreground size-4 shrink-0 {expanded ? 'rotate-90' : ''}" />
        <WorkspaceNatureIcon kind={iconKind} class="text-muted-foreground size-4 shrink-0 max-md:size-5" />
        <span class="min-w-0 flex-1">
          <span class="flex items-baseline gap-1.5 leading-5">
            <span class="min-w-0 font-semibold wrap-anywhere" class:opacity-70={workspace.archived} data-workspace-path={workspace.path}>{name}</span>
            {#if workspace.favorite}<Star aria-label="Favorite" class="fill-warning text-warning size-3 shrink-0" />{/if}
            {#if workspace.missing}<span class="text-muted-foreground shrink-0 text-[11px]">Missing</span>{/if}
          </span>
          {#if (!expanded && count) || showOpen}
            <span class="text-muted-foreground mt-0.5 flex items-center gap-1.5 text-xs">
              {#if !expanded && count}
                <span class="bg-status-active/10 text-status-active rounded px-1 text-[11px]">{count} task{count === 1 ? '' : 's'}</span>
              {/if}
              {#if showOpen}
                <span title="{workspace.openSessionCount} open sessions in this checkout">{workspace.openSessionCount} open</span>
                <span class="min-w-0 flex-1 truncate" title={openUsers}>{openUsers}</span>
              {/if}
            </span>
          {/if}
        </span>
      </button>
      <div class="ml-11 max-md:ml-12">
        {#if workspace.nature === 'persona' && workspace.persona?.description}
          <span class="text-muted-foreground mt-0.5 block text-xs wrap-anywhere" class:truncate={!expanded}>{workspace.persona.description}</span>
        {/if}
        {#if hasChips}
          <div class="chips mt-1 flex flex-wrap items-center gap-1" class:compact={!expanded && !searching}>
            {#if workspace.archived}<span class="bg-secondary text-muted-foreground rounded-full px-1.5 py-px text-[11px]">Archived</span>{/if}
            {#if workspace.hub?.representation === 'worktree'}
              <span class="bg-secondary text-muted-foreground rounded-full px-1.5 py-px text-[11px]" title="Code members use nested detached worktrees here">
                worktree {iconKind}
              </span>
            {/if}
            {#each workspace.tags as tag (tag)}
              {@const removable = workspace.userTags?.includes(tag) === true}
              <span
                class="tag bg-secondary text-muted-foreground inline-flex min-w-0 items-center gap-0.5 rounded-full px-1.5 py-px text-[11px] wrap-anywhere"
                title={removable ? `Tag: ${tag}` : `Tag from a workspace source: ${tag}`}
              >
                {tag}
                {#if removable}
                  <button
                    class="hover:text-destructive -mr-0.5 cursor-pointer rounded-full p-0.5 max-md:p-1.5"
                    aria-label="Remove tag {tag}"
                    onclick={(event) => {
                      event.stopPropagation();
                      removeTag(tag);
                    }}
                  >
                    <X class="size-3" />
                  </button>
                {/if}
              </span>
            {/each}
          </div>
        {/if}
      </div>
    </div>
  </div>
  {#if !workspace.missing && !workspace.archived}
    <NewSessionButton {name} durable={workspace.persona?.durable} onclick={startSession} />
  {/if}
  <ActionMenu class="size-8 max-md:h-11 max-md:w-9" bind:this={rowActions} label="Manage {name}" {items} bind:visible={menuVisible} />
</div>

<style>
  @media (max-width: 767px) {
    .compact {
      flex-wrap: nowrap;
      overflow: hidden;
      white-space: nowrap;
    }
    .compact .tag {
      display: none;
    }
  }
</style>
