<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import type { WorkspaceInfo } from '@pimote/shared';
  import Folder from '@lucide/svelte/icons/folder';
  import FolderOpen from '@lucide/svelte/icons/folder-open';
  import Menu from '@lucide/svelte/icons/menu';
  import X from '@lucide/svelte/icons/x';
  import WorkspaceNatureIcon, { workspaceIconKind } from '#lib/components/WorkspaceNatureIcon.svelte';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import Workspace from './Workspace.svelte';

  let {
    initial,
    setup,
    onClose,
    onSessionSelect,
  }: {
    initial?: WorkspaceInfo;
    setup?: { primary: string; stack?: string; back: () => void };
    onClose: () => void;
    onSessionSelect?: () => void;
  } = $props();
  let selected = $state(untrack(() => setup?.primary ?? initial?.path));
  let browsing = $state(untrack(() => !initial && !setup));
  let busy = $state(false);
  const workspaces = $derived(workspaceStore.visibleWorkspaces);
  // A launcher hit can be outside Home’s loaded window or current search.
  const primary = $derived(workspaces.find((workspace) => workspace.path === selected) ?? (setup ? { path: setup.primary } : workspaces[0]));
  onMount(() => void workspaceStore.ensureLoaded());
  const closed = new SvelteSet<string>();

  interface Directory {
    path: string;
    children: Directory[];
    items: WorkspaceInfo[];
  }

  function directories(rows: WorkspaceInfo[], roots: string[]): Directory {
    const tree: Directory = { path: '', children: [], items: [] };
    for (const row of [...rows].sort((a, b) => a.path.localeCompare(b.path))) {
      const parent = row.path.slice(0, row.path.lastIndexOf('/'));
      const root = roots.find((path) => parent === path || parent.startsWith(`${path}/`)) ?? parent;
      let dir = tree;
      const parts = [root, ...parent.slice(root.length).split('/')].filter(Boolean);
      for (const part of parts) {
        const path = dir === tree ? part : `${dir.path}/${part}`;
        let child = dir.children.find((entry) => entry.path === path);
        if (!child) {
          child = { path, children: [], items: [] };
          dir.children.push(child);
        }
        dir = child;
      }
      dir.items.push(row);
    }
    return tree;
  }

  const tree = $derived(directories(workspaces, workspaceStore.roots));

  function sessionSelected() {
    onClose();
    onSessionSelect?.();
  }
</script>

{#snippet branches(dir: Directory)}
  {#each dir.children as child (child.path)}
    {@const collapsed = closed.has(child.path)}
    <button
      class="text-muted-foreground hover:bg-accent flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left font-medium"
      title={child.path}
      aria-expanded={!collapsed}
      onclick={() => (collapsed ? closed.delete(child.path) : closed.add(child.path))}
    >
      {#if collapsed}<Folder class="size-5 shrink-0" />{:else}<FolderOpen class="size-5 shrink-0" />{/if}
      <span class="truncate">{child.path.split('/').at(-1) || '/'}</span>
    </button>
    {#if !collapsed}
      <div class="border-border ml-4 border-l pl-1">{@render branches(child)}</div>
    {/if}
  {/each}
  {#each dir.items as workspace (workspace.path)}
    <button
      class="hover:bg-accent flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left text-base md:text-sm {primary?.path === workspace.path
        ? 'bg-primary/10 text-primary'
        : ''}"
      title={workspace.path}
      aria-current={primary?.path === workspace.path ? 'page' : undefined}
      disabled={busy}
      onclick={() => {
        selected = workspace.path;
        browsing = false;
      }}
    >
      <WorkspaceNatureIcon kind={workspaceIconKind(workspace)} class="size-5 shrink-0" />
      <span class="min-w-0 flex-1 truncate">{workspace.persona?.name ?? workspace.name}</span>
      {#if workspace.taskCount}<span class="text-muted-foreground text-xs">{workspace.taskCount}</span>{/if}
    </button>
  {/each}
{/snippet}

<Dialog.Root
  open
  onOpenChange={(open) => {
    if (!open) onClose();
  }}
>
  <Dialog.Content
    class="flex h-dvh max-h-dvh max-w-full flex-col gap-0 overflow-hidden rounded-none p-0 sm:max-w-full md:h-[90dvh] md:max-w-[min(74rem,95vw)] md:rounded-2xl"
    showCloseButton={false}
    escapeKeydownBehavior={busy ? 'ignore' : 'close'}
    interactOutsideBehavior={busy ? 'ignore' : 'close'}
  >
    <header class="flex shrink-0 items-center gap-2 border-b px-2 pt-[env(safe-area-inset-top)] md:pl-5">
      <Button
        class="size-11 md:hidden"
        variant="ghost"
        aria-label="Browse workspaces"
        disabled={busy}
        aria-expanded={browsing}
        onclick={() => (setup ? setup.back() : (browsing = !browsing))}
      >
        <Menu class="size-5" />
      </Button>
      <Dialog.Title class="flex-1 py-4 text-lg font-semibold tracking-tight">Workspaces</Dialog.Title>
      <Button class="size-11" variant="ghost" aria-label="Close workspaces" disabled={busy} onclick={onClose}><X class="size-5" /></Button>
    </header>
    <div class="flex min-h-0 flex-1">
      <nav
        class="bg-muted/30 w-full overflow-y-auto overscroll-contain p-3 pb-[max(1rem,env(safe-area-inset-bottom))] md:w-64 md:shrink-0 md:border-r {browsing
          ? ''
          : 'max-md:hidden'}"
        aria-label="Workspaces"
      >
        {#if workspaceStore.query}<p class="text-muted-foreground p-2 break-words">Matches for “{workspaceStore.query}”</p>{/if}
        {@render branches(tree)}
        {#if workspaceStore.more}
          <Button variant="ghost" class="text-primary min-h-11 w-full" disabled={workspaceStore.loading} onclick={() => workspaceStore.fetchNextWindow()}>
            Load more workspaces
          </Button>
        {/if}
      </nav>
      <div class="min-w-0 flex-1 {browsing ? 'max-md:hidden' : ''}">
        {#if primary}
          {#key primary.path}
            <Workspace {primary} {setup} bind:busy onSessionSelect={sessionSelected} />
          {/key}
        {:else}
          <p class="text-muted-foreground p-5">No workspaces available.</p>
        {/if}
      </div>
    </div>
  </Dialog.Content>
</Dialog.Root>
