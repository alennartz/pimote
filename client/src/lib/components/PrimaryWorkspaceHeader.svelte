<script lang="ts">
  import type { RepoInfo, WorkspaceInfo } from '@pimote/shared';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import { showHome } from '#lib/home/navigation.svelte.js';
  import Star from '@lucide/svelte/icons/star';
  import X from '@lucide/svelte/icons/x';
  import ActionMenu, { type ActionItem } from '#lib/home/ActionMenu.svelte';
  import WorkspaceActivity from '#lib/home/WorkspaceActivity.svelte';
  import WorkspaceNatureIcon, { workspaceIconKind } from './WorkspaceNatureIcon.svelte';
  import { rotationGesture } from './rotation-gesture.js';

  let {
    workspace,
    expanded,
    searching,
    toggle,
    favorite,
    removeTag,
    items,
    menuVisible = $bindable(false),
  }: {
    workspace: WorkspaceInfo;
    expanded: boolean;
    searching: boolean;
    toggle: () => void;
    favorite: () => void;
    removeTag: (tag: string) => void;
    items: ActionItem[];
    menuVisible?: boolean;
  } = $props();
  const name = $derived(workspace.persona?.name ?? workspace.name);
  const iconKind = $derived(workspaceIconKind(workspace));
  const repos = $derived(workspace.repos ?? (workspace.repo ? [workspace.repo] : []));
  let rowActions: ActionMenu;
  const hasChips = $derived(workspace.archived || workspace.missing || workspace.hub?.representation === 'worktree' || repos.length || workspace.tags.length);
</script>

{#snippet branch(repo: RepoInfo)}
  <span
    class="branch bg-secondary text-muted-foreground inline-flex max-w-full items-center gap-1 rounded-full px-1.5 py-px text-[11px] {repo.missing
      ? 'bg-warning/10 text-foreground'
      : ''}"
    title={repo.missing ? `${repo.name} is missing on disk` : repo.path}
  >
    {#if !repo.missing}
      <span class="size-1.5 shrink-0 rounded-full {repo.dirty ? 'bg-warning' : 'bg-muted-foreground/40'}" title={repo.dirty ? 'Uncommitted changes' : 'Clean'}></span>
    {/if}
    {#if workspace.repos || !repo.branch}<span class="max-w-28 truncate">{repo.name}</span>{/if}
    {#if repo.missing}
      <span class="font-medium">missing</span>
    {:else}
      {#if repo.branch}<span class="max-w-36 truncate">{repo.branch}</span>{/if}
      {#if repo.ahead || repo.behind}<span>↑{repo.ahead}↓{repo.behind}</span>{/if}
    {/if}
  </span>
{/snippet}

<div class="group flex items-center" {@attach rotationGesture('row', (anchor) => rowActions.open(anchor))}>
  <!-- The disclosure button is also the keyboard equivalent for the surrounding chips. -->
  <div
    role="presentation"
    onclick={toggle}
    class="hover:bg-accent/60 relative flex min-h-[60px] min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-lg px-2 py-2 text-left select-none max-md:gap-1.5 max-md:px-0.5 max-md:py-3"
  >
    <div class="min-w-0 flex-1">
      <div class="flex flex-wrap items-center gap-x-2">
        <button
          type="button"
          class="flex min-w-0 cursor-pointer items-center gap-2.5 text-left text-sm max-md:gap-1.5 max-md:text-[15px]"
          title={workspace.missing ? 'Open — its source will create this workspace' : workspace.path}
          aria-expanded={workspace.missing ? undefined : expanded}
          data-home-result
        >
          <ChevronRight class="text-muted-foreground size-4 shrink-0 {expanded ? 'rotate-90' : ''}" />
          <WorkspaceNatureIcon kind={iconKind} class="text-muted-foreground size-4 shrink-0 max-md:size-5" />
          <span class="min-w-0 leading-5 wrap-anywhere">
            <span class="font-medium" class:opacity-70={workspace.archived} data-workspace-path={workspace.path}>{name}</span>
          </span>
        </button>
        {#if workspace.taskCount}
          <button
            type="button"
            class="text-primary hover:bg-primary/10 inline-flex min-h-7 cursor-pointer items-center rounded-md px-1.5 text-xs font-medium whitespace-nowrap underline underline-offset-4 max-md:min-h-9"
            aria-label="View {workspace.taskCount} {workspace.taskCount === 1 ? 'task' : 'tasks'} in {name}"
            onclick={(event) => {
              event.stopPropagation();
              showHome({ kind: 'tasks', primary: workspace.path });
            }}
          >
            {`${workspace.taskCount} ${workspace.taskCount === 1 ? 'task' : 'tasks'}`}
          </button>
        {/if}
      </div>
      <div class="ml-[52px] max-md:ml-12">
        {#if workspace.nature === 'persona' && workspace.persona?.description}
          <span class="text-muted-foreground mt-0.5 block text-xs wrap-anywhere" class:truncate={!expanded}>{workspace.persona.description}</span>
        {/if}
        {#if hasChips}
          <div class="chips mt-1 flex flex-wrap items-center gap-1" class:compact={!expanded && !searching}>
            {#if workspace.archived}<span class="bg-secondary text-muted-foreground rounded-full px-1.5 py-px text-[11px]">Archived</span>{/if}
            {#if workspace.missing}<span class="bg-warning/10 rounded-full px-1.5 py-px text-[11px]">Missing</span>{/if}
            {#if workspace.hub?.representation === 'worktree'}
              <span class="bg-secondary text-muted-foreground rounded-full px-1.5 py-px text-[11px]" title="Code members use nested detached worktrees here">
                worktree {iconKind}
              </span>
            {/if}
            {#each repos as repo (repo.path)}{@render branch(repo)}{/each}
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
    <WorkspaceActivity count={workspace.openSessionCount ?? workspace.activeSessionCount} users={workspace.openUsers} />
  </div>
  <button
    class="text-muted-foreground hover:bg-accent hover:text-foreground grid size-9 shrink-0 cursor-pointer place-items-center rounded-md max-md:size-11"
    title={workspace.favorite ? 'Unfavorite' : 'Favorite'}
    aria-label="{workspace.favorite ? 'Unfavorite' : 'Favorite'} {name}"
    onclick={favorite}
  >
    <Star class="size-3.5 {workspace.favorite ? 'fill-warning text-warning' : ''}" />
  </button>
  <ActionMenu bind:this={rowActions} label="Manage {name}" {items} bind:visible={menuVisible} />
</div>

<style>
  @media (max-width: 767px) {
    .compact {
      flex-wrap: nowrap;
      overflow: hidden;
      white-space: nowrap;
    }
    .compact .tag,
    .compact .branch + .branch {
      display: none;
    }
    .compact:has(.branch + .branch)::after {
      content: '…';
      font-size: 12px;
      color: var(--muted-foreground);
    }
  }
</style>
